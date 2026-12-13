'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { SqliteSuiraStore } = require('../lib/sqlite-store');
const { KeyVault, decryptTask, decryptText, encryptItem, encryptText, generateKey } = require('../lib/crypto-store');
const { SuiraStore } = require('../lib/store');
const { migrateElectronProfile } = require('../lib/native-store-migration');

const FIXTURE_KEY = generateKey();
const CODEC = {
  isReady: () => true,
  encode: item => encryptItem(FIXTURE_KEY, item),
  decode: item => require('../lib/crypto-store').decryptItem(FIXTURE_KEY, item),
  encodeTask: task => ({
    ...task,
    ...(task.title ? { title: encryptText(FIXTURE_KEY, task.title, `${task.id}:title`) } : {}),
    ...(task.snapshot ? { snapshot: encryptText(FIXTURE_KEY, JSON.stringify(task.snapshot), `${task.id}:snapshot`) } : {})
  }),
  decodeTask: task => decryptTask(FIXTURE_KEY, task)
};

function makeKeyVault(options = {}) {
  const wrappedPrefix = 'fixture-dpapi:';
  return new KeyVault({
    protect: async key => Buffer.from(`${wrappedPrefix}${key.toString('base64')}`),
    unprotect: async wrapped => {
      const value = wrapped.toString('utf8');
      if (!value.startsWith(wrappedPrefix)) throw new Error('fixture wrapper mismatch');
      return Buffer.from(value.slice(wrappedPrefix.length), 'base64');
    },
    ...options
  });
}

async function makeProfile(t, key = FIXTURE_KEY) {
  const root = await fs.realpath(os.tmpdir());
  const directory = await fs.mkdtemp(path.join(root, 'suira-native-migration-'));
  assert.equal(path.dirname(directory), root);
  t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 3 }));

  const jsonPath = path.join(directory, 'suira-data.json');
  const keyPath = path.join(directory, 'suira-data.key');
  const protectedKey = await makeKeyVault().protect(key);
  await fs.writeFile(keyPath, protectedKey.toString('base64'));

  const legacy = new SuiraStore(jsonPath, { codec: CODEC });
  legacy.addItem({ id: 'fixture-item', title: 'SYNTHETIC_PRIVATE_TITLE', text: 'SYNTHETIC_PRIVATE_BODY',
    filePath: 'C:/fixture/SYNTHETIC_PRIVATE_PATH.txt', source: { type: 'clipboard', appName: 'SYNTHETIC_PRIVATE_APP' },
    meta: { tags: ['migration-fixture'], note: 'SYNTHETIC_PRIVATE_META' } });
  const task = legacy.createTask('SYNTHETIC_PRIVATE_TASK');
  legacy.updateTask(task.id, { snapshot: { capturedAt: 123, suspended: true,
    urls: ['https://example.org/SYNTHETIC_PRIVATE_SNAPSHOT'] } });
  const note = legacy.createNote({ id: 'fixture-note', text: 'SYNTHETIC_PRIVATE_NOTE' });
  legacy.updateNoteText(note.id, 'SYNTHETIC_PRIVATE_NOTE_BODY', 'SYNTHETIC_PRIVATE_NOTE_TITLE', '<p>SYNTHETIC_PRIVATE_RICH</p>');
  await legacy.updateSettings({ theme: 'dark', encryptContent: true });
  await legacy.save();
  await legacy.dispose();
  return { directory, jsonPath, keyPath };
}

async function assertNoPlaintext(databasePath, secrets) {
  for (const suffix of ['', '-wal', '-shm']) {
    const bytes = await fs.readFile(databasePath + suffix).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!bytes) continue;
    for (const secret of secrets) assert.equal(bytes.includes(Buffer.from(secret)), false, `${suffix || '.db'} contains plaintext`);
  }
}

test('migrates encrypted legacy data into the native filenames and preserves both legacy files', async t => {
  const profile = await makeProfile(t);
  const exitedProcess = spawnSync(process.execPath, ['-e', ''], { timeout: 15000 });
  assert.equal(exitedProcess.status, 0);
  assert.throws(() => process.kill(exitedProcess.pid, 0), { code: 'ESRCH' });
  const retainedTemp = `${profile.jsonPath}.${exitedProcess.pid}.tmp`;
  await fs.writeFile(retainedTemp, 'synthetic legacy temp fixture');
  const originalJson = await fs.readFile(profile.jsonPath);
  const originalKey = await fs.readFile(profile.keyPath);
  const result = await migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault });
  const databasePath = path.join(profile.directory, 'suira.db');
  const nativeKeyPath = path.join(profile.directory, 'suira-store.key');

  assert.equal(result.status, 'migrated');
  assert.deepEqual(await fs.readFile(profile.jsonPath), originalJson);
  assert.deepEqual(await fs.readFile(profile.keyPath), originalKey);
  assert.deepEqual(await fs.readFile(nativeKeyPath), originalKey);
  assert.equal(await fs.readFile(retainedTemp, 'utf8'), 'synthetic legacy temp fixture');

  const nativeVault = makeKeyVault();
  assert.equal((await nativeVault.loadExisting(nativeKeyPath)).ok, true);
  let store = new SqliteSuiraStore(databasePath, { key: nativeVault.key });
  try {
    assert.equal(store.getItem('fixture-item').text, 'SYNTHETIC_PRIVATE_BODY');
    assert.equal(store.getItem('fixture-item').title, 'SYNTHETIC_PRIVATE_TITLE');
    assert.equal(store.getItem('fixture-item').decryptFailed, undefined);
    assert.equal(store.data.tasks[0].snapshot.urls[0], 'https://example.org/SYNTHETIC_PRIVATE_SNAPSHOT');
    assert.equal(store.data.tasks[0].title, 'SYNTHETIC_PRIVATE_TASK');
    assert.equal(store.data.notes[0].richText, '<p>SYNTHETIC_PRIVATE_RICH</p>');
    assert.equal(store.data.notes[0].decryptFailed, undefined);
    assert.equal(store.getSettings().theme, 'dark');
    assert.equal(store.db.prepare('SELECT count(*) AS count FROM items').get().count, 1);
    assert.equal(store.db.prepare('SELECT count(*) AS count FROM tasks').get().count, 1);
    assert.equal(store.db.prepare('SELECT count(*) AS count FROM notes').get().count, 1);
    assert.equal(store.db.prepare("SELECT value FROM kv_meta WHERE key = 'migrated_from_json'").get().value, profile.jsonPath);
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    await store.dispose();
  }
  const metadata = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const getMeta = metadata.prepare('SELECT value FROM kv_meta WHERE key = ?');
    assert.equal(getMeta.get('source_json_sha256').value,
      crypto.createHash('sha256').update(originalJson).digest('hex'));
    assert.equal(getMeta.get('source_key_sha256').value,
      crypto.createHash('sha256').update(originalKey).digest('hex'));
  } finally {
    metadata.close();
  }
  await assertNoPlaintext(databasePath, [
    'SYNTHETIC_PRIVATE_TITLE', 'SYNTHETIC_PRIVATE_BODY', 'SYNTHETIC_PRIVATE_PATH',
    'SYNTHETIC_PRIVATE_APP', 'SYNTHETIC_PRIVATE_META', 'SYNTHETIC_PRIVATE_TASK',
    'SYNTHETIC_PRIVATE_SNAPSHOT', 'SYNTHETIC_PRIVATE_NOTE_BODY', 'SYNTHETIC_PRIVATE_NOTE_TITLE',
    'SYNTHETIC_PRIVATE_RICH'
  ]);

  assert.equal((await migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault })).status, 'already-migrated');
  await fs.rm(nativeKeyPath);
  assert.equal((await migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault })).status, 'recovered-native-key');
  assert.deepEqual(await fs.readFile(nativeKeyPath), originalKey);
});

test('a bad source key fails without publishing or changing source files', async t => {
  const wrongKey = crypto.randomBytes(32);
  const profile = await makeProfile(t, wrongKey);
  const originalJson = await fs.readFile(profile.jsonPath);
  const originalKey = await fs.readFile(profile.keyPath);
  await fs.writeFile(profile.keyPath, (await makeKeyVault().protect(crypto.randomBytes(32))).toString('base64'));

  const badSourceKey = await fs.readFile(profile.keyPath);
  await assert.rejects(migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault }));
  assert.deepEqual(await fs.readFile(profile.jsonPath), originalJson);
  assert.deepEqual(await fs.readFile(profile.keyPath), badSourceKey);
  await assert.rejects(fs.stat(path.join(profile.directory, 'suira.db')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(profile.directory, 'suira-store.key')), { code: 'ENOENT' });
  assert.deepEqual((await fs.readdir(profile.directory)).sort(), ['suira-data.json', 'suira-data.key']);
  assert.notDeepEqual(originalKey, badSourceKey);
});

test('malformed legacy JSON fails closed and leaves target paths absent', async t => {
  const profile = await makeProfile(t);
  const originalKey = await fs.readFile(profile.keyPath);
  await fs.writeFile(profile.jsonPath, '{ malformed fixture');
  const originalJson = await fs.readFile(profile.jsonPath);

  await assert.rejects(migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault }));
  assert.deepEqual(await fs.readFile(profile.jsonPath), originalJson);
  assert.deepEqual(await fs.readFile(profile.keyPath), originalKey);
  await assert.rejects(fs.stat(path.join(profile.directory, 'suira.db')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(profile.directory, 'suira-store.key')), { code: 'ENOENT' });
  assert.deepEqual((await fs.readdir(profile.directory)).sort(), ['suira-data.json', 'suira-data.key']);
});

test('a key publish failure leaves a verified database that a later run can finish', async t => {
  const profile = await makeProfile(t);
  const databasePath = path.join(profile.directory, 'suira.db');
  const nativeKeyPath = path.join(profile.directory, 'suira-store.key');
  const link = fs.link;
  fs.link = async (source, target) => {
    if (target === nativeKeyPath) throw Object.assign(new Error('fixture key publish failure'), { code: 'EIO' });
    return link(source, target);
  };
  try {
    await assert.rejects(migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault }), /fixture key publish failure/);
  } finally {
    fs.link = link;
  }

  assert.ok((await fs.stat(databasePath)).isFile());
  await assert.rejects(fs.stat(nativeKeyPath), { code: 'ENOENT' });
  assert.equal((await migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault })).status, 'recovered-native-key');
  assert.deepEqual(await fs.readFile(nativeKeyPath), await fs.readFile(profile.keyPath));
});

test('a source change at database publication is detected and cannot complete migration', async t => {
  const profile = await makeProfile(t);
  const databasePath = path.join(profile.directory, 'suira.db');
  const nativeKeyPath = path.join(profile.directory, 'suira-store.key');
  const originalJson = await fs.readFile(profile.jsonPath);
  const link = fs.link;
  fs.link = async (source, target) => {
    const result = await link(source, target);
    if (target === databasePath) await fs.appendFile(profile.jsonPath, '\n');
    return result;
  };
  try {
    await assert.rejects(
      migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault }),
      /source changed|fingerprints/i
    );
  } finally {
    fs.link = link;
  }

  assert.deepEqual(await fs.readFile(profile.jsonPath), Buffer.concat([originalJson, Buffer.from('\n')]));
  await assert.rejects(fs.stat(nativeKeyPath), { code: 'ENOENT' });
  const committedDatabase = await fs.readFile(databasePath);
  await assert.rejects(
    migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault }),
    /fingerprints/i
  );
  assert.deepEqual(await fs.readFile(databasePath), committedDatabase);
  await assert.rejects(fs.stat(nativeKeyPath), { code: 'ENOENT' });
});

test('a source change while the snapshot is being imported prevents database publication', async t => {
  const profile = await makeProfile(t);
  const databasePath = path.join(profile.directory, 'suira.db');
  const nativeKeyPath = path.join(profile.directory, 'suira-store.key');
  let changed = false;
  const keyVaultFactory = () => makeKeyVault({
    unprotect: async wrapped => {
      if (!changed) {
        changed = true;
        await fs.appendFile(profile.jsonPath, '\n');
      }
      const value = wrapped.toString('utf8');
      if (!value.startsWith('fixture-dpapi:')) throw new Error('fixture wrapper mismatch');
      return Buffer.from(value.slice('fixture-dpapi:'.length), 'base64');
    }
  });

  await assert.rejects(
    migrateElectronProfile(profile.directory, { keyVaultFactory }),
    /source changed/i
  );
  await assert.rejects(fs.stat(databasePath), { code: 'ENOENT' });
  await assert.rejects(fs.stat(nativeKeyPath), { code: 'ENOENT' });
  assert.deepEqual((await fs.readdir(profile.directory)).sort(), ['suira-data.json', 'suira-data.key']);
});

test('completed migration rejects changed, missing, and unverifiable legacy sources', async t => {
  const profile = await makeProfile(t);
  const result = await migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault });
  assert.equal(result.status, 'migrated');
  const databasePath = path.join(profile.directory, 'suira.db');
  const nativeKeyPath = path.join(profile.directory, 'suira-store.key');
  const originalJson = await fs.readFile(profile.jsonPath);
  const originalKey = await fs.readFile(profile.keyPath);
  const databaseBytes = await fs.readFile(databasePath);
  const nativeKeyBytes = await fs.readFile(nativeKeyPath);

  await fs.appendFile(profile.jsonPath, '\n');
  await assert.rejects(
    migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault }),
    /fingerprints/i
  );
  await fs.writeFile(profile.jsonPath, originalJson);

  await fs.writeFile(profile.keyPath, (await makeKeyVault().protect(crypto.randomBytes(32))).toString('base64'));
  await assert.rejects(
    migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault }),
    /fingerprints/i
  );
  await fs.writeFile(profile.keyPath, originalKey);

  await fs.rm(profile.jsonPath);
  await assert.rejects(
    migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault }),
    /both exist|verify or recover/i
  );
  await fs.mkdir(profile.jsonPath);
  await assert.rejects(migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault }));

  await fs.rm(profile.jsonPath, { recursive: true });
  await fs.writeFile(profile.jsonPath, originalJson);
  assert.deepEqual(await fs.readFile(databasePath), databaseBytes);
  assert.deepEqual(await fs.readFile(nativeKeyPath), nativeKeyBytes);
});

test('recovery with an incorrect but loadable key does not publish a native key', async t => {
  const profile = await makeProfile(t);
  await migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault });
  const databasePath = path.join(profile.directory, 'suira.db');
  const nativeKeyPath = path.join(profile.directory, 'suira-store.key');
  const originalDatabase = await fs.readFile(databasePath);
  const originalJson = await fs.readFile(profile.jsonPath);
  const originalSourceKey = await fs.readFile(profile.keyPath);
  await fs.rm(nativeKeyPath);

  await fs.rm(profile.jsonPath);
  await assert.rejects(
    migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault }),
    /both exist/i
  );
  await assert.rejects(fs.stat(nativeKeyPath), { code: 'ENOENT' });
  await fs.writeFile(profile.jsonPath, originalJson);

  const incorrectKeyVaultFactory = () => makeKeyVault({
    unprotect: async () => crypto.randomBytes(32)
  });
  await assert.rejects(
    migrateElectronProfile(profile.directory, { keyVaultFactory: incorrectKeyVaultFactory }),
    /encrypted records could not be verified/i
  );
  assert.deepEqual(await fs.readFile(profile.keyPath), originalSourceKey);
  assert.deepEqual(await fs.readFile(databasePath), originalDatabase);
  await assert.rejects(fs.stat(nativeKeyPath), { code: 'ENOENT' });

  assert.equal((await migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault })).status,
    'recovered-native-key');
});

test('a corrupt completed database is retained and never reported as migrated', async t => {
  const profile = await makeProfile(t);
  await migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault });
  const databasePath = path.join(profile.directory, 'suira.db');
  const nativeKeyPath = path.join(profile.directory, 'suira-store.key');
  const corruptDatabase = Buffer.from('synthetic corrupt sqlite database');
  const nativeKey = await fs.readFile(nativeKeyPath);
  await fs.writeFile(databasePath, corruptDatabase);

  await assert.rejects(
    migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault }),
    /corrupt|incompatible|completed migration/i
  );
  assert.deepEqual(await fs.readFile(databasePath), corruptDatabase);
  assert.deepEqual(await fs.readFile(nativeKeyPath), nativeKey);
});

test('an unsupported native schema version is retained and blocks migration', async t => {
  const profile = await makeProfile(t);
  await migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault });
  const databasePath = path.join(profile.directory, 'suira.db');
  const nativeKeyPath = path.join(profile.directory, 'suira-store.key');
  const database = new DatabaseSync(databasePath);
  try {
    database.prepare("UPDATE kv_meta SET value = '99' WHERE key = 'schema_version'").run();
  } finally {
    database.close();
  }
  const incompatibleDatabase = await fs.readFile(databasePath);
  const nativeKey = await fs.readFile(nativeKeyPath);

  await assert.rejects(
    migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault }),
    /incompatible|completed migration/i
  );
  assert.deepEqual(await fs.readFile(databasePath), incompatibleDatabase);
  assert.deepEqual(await fs.readFile(nativeKeyPath), nativeKey);
});

test('missing legacy files do not create an empty native library', async t => {
  const root = await fs.realpath(os.tmpdir());
  const directory = await fs.mkdtemp(path.join(root, 'suira-native-migration-empty-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 3 }));

  assert.equal((await migrateElectronProfile(directory, { keyVaultFactory: makeKeyVault })).status, 'legacy-missing');
  assert.deepEqual(await fs.readdir(directory), []);
});

test('concurrent startup attempts publish one database and keep the same key', async t => {
  const profile = await makeProfile(t);
  const results = await Promise.all([
    migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault }),
    migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault })
  ]);
  const statuses = results.map(result => result.status).sort();

  assert.ok(statuses.includes('migrated'));
  assert.ok(statuses.every(status => ['migrated', 'already-migrated', 'recovered-native-key'].includes(status)));
  assert.deepEqual(await fs.readFile(path.join(profile.directory, 'suira-store.key')),
    await fs.readFile(profile.keyPath));
  const unexpected = (await fs.readdir(profile.directory)).filter(name => name.includes('.stage.') || name.endsWith('.tmp'));
  assert.deepEqual(unexpected, []);
  assert.equal((await migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault })).status, 'already-migrated');
});

test('an existing unmarked database is retained and blocks migration', async t => {
  const profile = await makeProfile(t);
  const databasePath = path.join(profile.directory, 'suira.db');
  const existing = Buffer.from('synthetic pre-existing target database');
  await fs.writeFile(databasePath, existing);

  await assert.rejects(migrateElectronProfile(profile.directory, { keyVaultFactory: makeKeyVault }), /will not be replaced/);
  assert.deepEqual(await fs.readFile(databasePath), existing);
  await assert.rejects(fs.stat(path.join(profile.directory, 'suira-store.key')), { code: 'ENOENT' });
});

test('legacy safeStorage keys are rewrapped with the existing DPAPI protector without modifying the legacy key', async t => {
  const profile = await makeProfile(t);
  const originalJson = await fs.readFile(profile.jsonPath);
  const sourceKey = Buffer.from('safeStorage:fixture-ciphertext').toString('base64');
  const legacyKeyFile = `safeStorage:${sourceKey}`;
  await fs.writeFile(profile.keyPath, legacyKeyFile);
  const keyVaultFactory = () => makeKeyVault({
    safeStorage: {
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => 'dpapi',
      decryptStringAsync: async () => ({ result: FIXTURE_KEY.toString('base64') })
    }
  });

  assert.equal((await migrateElectronProfile(profile.directory, { keyVaultFactory })).status, 'migrated');
  assert.equal(await fs.readFile(profile.keyPath, 'utf8'), legacyKeyFile);
  const nativeKeyPath = path.join(profile.directory, 'suira-store.key');
  assert.notEqual(await fs.readFile(nativeKeyPath, 'utf8'), legacyKeyFile);
  const nativeVault = makeKeyVault();
  assert.equal((await nativeVault.loadExisting(nativeKeyPath)).ok, true);
  assert.deepEqual(nativeVault.key, FIXTURE_KEY);
  assert.deepEqual(await fs.readFile(profile.jsonPath), originalJson);
});
