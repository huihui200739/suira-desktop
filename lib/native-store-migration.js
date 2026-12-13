'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { decryptText, KeyVault } = require('./crypto-store');
const { SqliteSuiraStore } = require('./sqlite-store');

const SCHEMA_VERSION = '1';
const SOURCE_JSON_HASH = 'source_json_sha256';
const SOURCE_KEY_HASH = 'source_key_sha256';
const ENCRYPTED_FIELDS = {
  items: [
    ['title', 'title'], ['text', 'text'], ['file_path', 'filePath'], ['thumbnail', 'thumbnail'],
    ['source_json', 'source'], ['meta_json', 'meta']
  ],
  tasks: [['title', 'title'], ['snapshot_json', 'snapshot']],
  notes: [
    ['title', 'title'], ['custom_title', 'customTitle'], ['text', 'text'], ['file_path', 'filePath'],
    ['meta_json', 'details'], ['rich_text', 'richText']
  ]
};
const JSON_FIELDS = new Set(['source', 'meta', 'snapshot', 'details']);

class MigrationStagingStore extends SqliteSuiraStore {
  async sweepStaleTempFiles() {}
}

function profilePaths(profileDir) {
  if (typeof profileDir !== 'string' || !profileDir.trim()) throw new TypeError('A profile directory is required');
  const directory = path.resolve(profileDir);
  return {
    directory,
    legacyJson: path.join(directory, 'suira-data.json'),
    legacyKey: path.join(directory, 'suira-data.key'),
    database: path.join(directory, 'suira.db'),
    nativeKey: path.join(directory, 'suira-store.key')
  };
}

async function fileState(filePath) {
  try {
    const info = await fs.lstat(filePath);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Expected a regular file at ${filePath}`);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function existingProfile(paths) {
  try {
    const info = await fs.lstat(paths.directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Profile path must be a real directory');
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function sameFileVersion(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

async function readStableBytes(filePath) {
  const pathBefore = await fs.lstat(filePath, { bigint: true });
  if (!pathBefore.isFile() || pathBefore.isSymbolicLink()) throw new Error(`Expected a regular file at ${filePath}`);

  const handle = await fs.open(filePath, 'r');
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || !sameFileVersion(pathBefore, before)) {
      throw new Error(`Source changed while opening ${path.basename(filePath)}`);
    }
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    const pathAfter = await fs.lstat(filePath, { bigint: true });
    if (!after.isFile() || !pathAfter.isFile() || pathAfter.isSymbolicLink() ||
        !sameFileVersion(before, after) || !sameFileVersion(after, pathAfter) || BigInt(bytes.length) !== after.size) {
      throw new Error(`Source changed while reading ${path.basename(filePath)}`);
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

function fingerprint(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

async function stableSnapshot(filePath) {
  const bytes = await readStableBytes(filePath);
  const confirmation = await readStableBytes(filePath);
  if (!bytes.equals(confirmation)) throw new Error(`Source changed while snapshotting ${path.basename(filePath)}`);
  return { bytes, fingerprint: fingerprint(bytes) };
}

async function snapshotSources(paths) {
  const [json, key] = await Promise.all([
    stableSnapshot(paths.legacyJson), stableSnapshot(paths.legacyKey)
  ]);
  return { json, key };
}

async function assertSourcesUnchanged(paths, snapshots) {
  const current = await snapshotSources(paths);
  if (current.json.fingerprint !== snapshots.json.fingerprint ||
      current.key.fingerprint !== snapshots.key.fingerprint) {
    throw new Error('Legacy source changed during migration or no longer matches the committed snapshot');
  }
}

async function writePrivateFile(filePath, content) {
  const handle = await fs.open(filePath, 'wx', 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.rm(filePath, { force: true }).catch(() => {});
    throw error;
  }
  await handle.close();
}

async function writeTempFile(targetPath, content) {
  const tempPath = `${targetPath}.${crypto.randomUUID()}.tmp`;
  await writePrivateFile(tempPath, content);
  return tempPath;
}

function safeEqual(left, right) {
  return Buffer.isBuffer(left) && Buffer.isBuffer(right) && left.length === right.length &&
    crypto.timingSafeEqual(left, right);
}

function readMigrationRecord(databasePath, expectedLegacyPath) {
  let database;
  try {
    database = new DatabaseSync(databasePath, { readOnly: true });
    const integrity = database.prepare('PRAGMA integrity_check').all();
    if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') {
      throw new Error('SQLite integrity check failed');
    }

    const tableNames = new Set(database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .map(row => row.name));
    const requiredTables = ['kv_meta', 'kv_config', 'items', 'tasks', 'notes', 'executions', 'items_fts'];
    if (requiredTables.some(name => !tableNames.has(name))) {
      throw new Error('Required native database tables are missing');
    }
    for (const [table, requiredColumns] of Object.entries({
      items: ['id', 'encrypted', ...ENCRYPTED_FIELDS.items.map(([column]) => column)],
      tasks: ['id', 'encrypted', ...ENCRYPTED_FIELDS.tasks.map(([column]) => column)],
      notes: ['id', 'encrypted', ...ENCRYPTED_FIELDS.notes.map(([column]) => column)]
    })) {
      const columns = new Set(database.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
      if (requiredColumns.some(column => !columns.has(column))) throw new Error(`Native database table ${table} is incompatible`);
    }

    const metadata = new Map(database.prepare('SELECT key, value FROM kv_meta').all()
      .map(row => [row.key, row.value]));
    if (metadata.get('schema_version') !== SCHEMA_VERSION ||
        metadata.get('migrated_from_json') !== path.resolve(expectedLegacyPath) ||
        !['0', '1'].includes(metadata.get('encrypt_content')) ||
        !/^[a-f0-9]{64}$/.test(metadata.get(SOURCE_JSON_HASH) || '') ||
        !/^[a-f0-9]{64}$/.test(metadata.get(SOURCE_KEY_HASH) || '')) {
      throw new Error('Migration marker or source fingerprints are missing or incompatible');
    }

    return {
      sourceJsonFingerprint: metadata.get(SOURCE_JSON_HASH),
      sourceKeyFingerprint: metadata.get(SOURCE_KEY_HASH),
      encryptContent: metadata.get('encrypt_content')
    };
  } catch (error) {
    if (error.message === 'Existing native database is not a completed migration and will not be replaced') throw error;
    throw new Error('Existing native database is corrupt, incompatible, or not a completed migration and will not be replaced', {
      cause: error
    });
  } finally {
    database?.close();
  }
}

function verifyEncryptedContent(databasePath, key, encryptContent) {
  let database;
  try {
    database = new DatabaseSync(databasePath, { readOnly: true });
    for (const [table, fields] of Object.entries(ENCRYPTED_FIELDS)) {
      const columns = ['id', 'encrypted', ...fields.map(([column]) => column)];
      for (const row of database.prepare(`SELECT ${columns.join(', ')} FROM ${table}`).all()) {
        if (encryptContent === '1' && row.encrypted !== 1) {
          throw new Error(`Unencrypted ${table} record found in an encrypted migration`);
        }
        if (row.encrypted !== 1) continue;
        for (const [column, field] of fields) {
          const stored = row[column];
          if (stored == null || stored === '') continue;
          const envelope = JSON.parse(stored);
          const plaintext = decryptText(key, envelope, `${row.id}:${field}`);
          if (JSON_FIELDS.has(field)) {
            const decoded = JSON.parse(plaintext);
            if (field === 'snapshot' && (!decoded || typeof decoded !== 'object')) {
              throw new Error('Encrypted task snapshot has an incompatible value');
            }
          }
        }
      }
    }
  } catch (error) {
    throw new Error('Native database encrypted records could not be verified with the source key', { cause: error });
  } finally {
    database?.close();
  }
}

function verifyMigrationDatabase(databasePath, paths, snapshots, key) {
  const record = readMigrationRecord(databasePath, paths.legacyJson);
  if (record.sourceJsonFingerprint !== snapshots.json.fingerprint ||
      record.sourceKeyFingerprint !== snapshots.key.fingerprint) {
    throw new Error('Legacy source fingerprints do not match the completed migration');
  }
  verifyEncryptedContent(databasePath, key, record.encryptContent);
  return record;
}

function createKeyVault(options) {
  return options.keyVaultFactory ? options.keyVaultFactory() : new KeyVault(options.keyVaultOptions);
}

async function readKey(keyPath, options) {
  const vault = createKeyVault(options);
  const result = await vault.loadExisting(keyPath);
  if (!result.ok || !vault.isReady()) throw new Error(result.error || 'Existing data key is unavailable');
  return {
    key: Buffer.from(vault.key),
    storageFormat: result.storageFormat,
    stored: result.stored,
    vault
  };
}

async function nativeKeyText(sourceKey) {
  if (sourceKey.storageFormat === 'dpapi') return sourceKey.stored;
  const wrapped = await sourceKey.vault.protect(sourceKey.key);
  if (!Buffer.isBuffer(wrapped) || !wrapped.length) throw new Error('Could not protect the native store key');
  return wrapped.toString('base64');
}

async function removeSqliteSidecars(databasePath) {
  await Promise.all(['-wal', '-shm', '-journal'].map(suffix =>
    fs.rm(databasePath + suffix, { force: true }).catch(() => {})));
}

async function publishNoReplace(tempPath, targetPath) {
  await fs.link(tempPath, targetPath);
}

async function verifyNativeKey(keyPath, expectedKey, options) {
  const existing = await readKey(keyPath, options);
  if (existing.storageFormat !== 'dpapi' || !safeEqual(existing.key, expectedKey)) {
    throw new Error('Native and legacy data keys do not match');
  }
}

async function publishKeyOrVerify(keyText, targetPath, expectedKey, options) {
  const tempPath = await writeTempFile(targetPath, keyText);
  try {
    try {
      await publishNoReplace(tempPath, targetPath);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    await verifyNativeKey(targetPath, expectedKey, options);
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => {});
  }
}

async function writeSnapshotWorkspace(paths, snapshots) {
  const directory = await fs.mkdtemp(path.join(paths.directory, '.suira-migration-'));
  const jsonPath = path.join(directory, 'suira-data.json');
  const keyPath = path.join(directory, 'suira-data.key');
  try {
    await writePrivateFile(jsonPath, snapshots.json.bytes);
    await writePrivateFile(keyPath, snapshots.key.bytes);
    return { directory, jsonPath, keyPath, databasePath: path.join(directory, 'suira.db') };
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

function setMigrationMetadata(store, paths, snapshots) {
  store.db.exec('BEGIN IMMEDIATE');
  try {
    store._writeMeta.run('migrated_from_json', path.resolve(paths.legacyJson));
    store._writeMeta.run(SOURCE_JSON_HASH, snapshots.json.fingerprint);
    store._writeMeta.run(SOURCE_KEY_HASH, snapshots.key.fingerprint);
    store.db.exec('COMMIT');
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
}

async function buildStagingDatabase(stage, paths, snapshots, sourceKey) {
  let store;
  try {
    store = new MigrationStagingStore(stage.databasePath, { key: sourceKey.key });
    if (store._readMeta.get('migrated_from_json')?.value !== path.resolve(stage.jsonPath)) {
      throw new Error('Legacy data was not committed to the staging database');
    }
    setMigrationMetadata(store, paths, snapshots);
    const checkpoint = store.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    if (checkpoint?.busy) throw new Error('Could not checkpoint the staging database');
    const journalMode = store.db.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode;
    if (journalMode !== 'delete') throw new Error('Could not finalize the staging database');
    await store.dispose();
    store = null;
  } finally {
    if (store) await store.dispose().catch(() => {});
  }
  await removeSqliteSidecars(stage.databasePath);
  return verifyMigrationDatabase(stage.databasePath, paths, snapshots, sourceKey.key);
}

async function migrateElectronProfile(profileDir, options = {}) {
  const assertMigrationActive = () => {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error ? options.signal.reason : new Error('Profile migration was aborted');
    }
    options.assertLockHeld?.();
  };
  assertMigrationActive();
  const paths = profilePaths(profileDir);
  if (!await existingProfile(paths)) return { status: 'legacy-missing', paths };

  const [legacyJsonExists, legacyKeyExists, databaseExists, nativeKeyExists] = await Promise.all([
    fileState(paths.legacyJson), fileState(paths.legacyKey), fileState(paths.database), fileState(paths.nativeKey)
  ]);
  const sidecars = await Promise.all(['-wal', '-shm', '-journal'].map(suffix => fileState(paths.database + suffix)));

  if (!legacyJsonExists && !legacyKeyExists) {
    if (databaseExists || nativeKeyExists || sidecars.some(Boolean)) {
      throw new Error('Legacy source is required to verify or recover the native database');
    }
    return { status: 'legacy-missing', paths };
  }
  if (!legacyJsonExists || !legacyKeyExists) throw new Error('Legacy JSON and key must both exist');

  assertMigrationActive();
  const snapshots = await snapshotSources(paths);
  assertMigrationActive();
  const stage = await writeSnapshotWorkspace(paths, snapshots);
  let sourceKey;
  try {
    sourceKey = await readKey(stage.keyPath, options);
    const keyText = await nativeKeyText(sourceKey);
    assertMigrationActive();

    if (databaseExists) {
      verifyMigrationDatabase(paths.database, paths, snapshots, sourceKey.key);
      if (nativeKeyExists) {
        await verifyNativeKey(paths.nativeKey, sourceKey.key, options);
        await assertSourcesUnchanged(paths, snapshots);
        assertMigrationActive();
        return { status: 'already-migrated', paths };
      }

      await assertSourcesUnchanged(paths, snapshots);
      assertMigrationActive();
      await publishKeyOrVerify(keyText, paths.nativeKey, sourceKey.key, options);
      await assertSourcesUnchanged(paths, snapshots);
      assertMigrationActive();
      return { status: 'recovered-native-key', paths };
    }

    if (nativeKeyExists) {
      throw new Error('Native store key exists without its database and will not be replaced');
    }
    if (sidecars.some(Boolean)) throw new Error('SQLite sidecar exists without its database; migration stopped');

    await buildStagingDatabase(stage, paths, snapshots, sourceKey);
    await assertSourcesUnchanged(paths, snapshots);
    assertMigrationActive();
    let databasePublished = false;
    try {
      await publishNoReplace(stage.databasePath, paths.database);
      databasePublished = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      verifyMigrationDatabase(paths.database, paths, snapshots, sourceKey.key);
    }
    await assertSourcesUnchanged(paths, snapshots);
    assertMigrationActive();
    await publishKeyOrVerify(keyText, paths.nativeKey, sourceKey.key, options);
    verifyMigrationDatabase(paths.database, paths, snapshots, sourceKey.key);
    await assertSourcesUnchanged(paths, snapshots);
    assertMigrationActive();
    return { status: databasePublished ? 'migrated' : 'already-migrated', paths };
  } finally {
    sourceKey?.key.fill(0);
    await fs.rm(stage.directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

module.exports = { migrateElectronProfile };
