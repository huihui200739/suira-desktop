'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { SuiraStore, DEFAULT_SETTINGS, makeId } = require('./store');
const { SENSITIVE_FIELDS, KEY_BYTES, isEncrypted, encryptText, decryptText } = require('./crypto-store');
const { sortNotes } = require('./notes');

const SCHEMA_VERSION = 1;
const CONFIG_KEYS = [
  'recycle', 'settings', 'island', 'panelBindings', 'recipes', 'snippets', 'calendarSubs', 'calendarBilling', 'calendarQuotas',
  'appUsage', 'launcherLayout', 'launcherLayoutVersion', 'colorHistory', 'windowState', 'panelShortcutVersion', 'pendingImageCleanup'
];

const FTS_COLUMNS = "USING fts5(id UNINDEXED, title, text, tags, source_app, tokenize='unicode61')";

// Each entry maps the cache property to its SQLite column and encoding.
const TABLES = {
  items: [
    ['kind', 'kind TEXT'], ['title', 'title TEXT', 'secret'], ['text', 'text TEXT', 'secret'],
    ['filePath', 'file_path TEXT', 'secret'], ['thumbnail', 'thumbnail TEXT', 'secret'],
    ['imageNotes', 'image_notes TEXT', 'secret'],
    ['source', 'source_json TEXT', 'secretJson'], ['managedFileMethod', 'managed_file_method TEXT'],
    ['createdAt', 'created_at INTEGER'], ['updatedAt', 'updated_at INTEGER'],
    ['parentIds', 'parent_ids_json TEXT', 'json'], ['meta', 'meta_json TEXT', 'secretJson'],
    ['pinned', 'pinned INTEGER', 'bool'], ['decryptFailed', 'decrypt_failed INTEGER', 'optionalBool']
  ],
  tasks: [
    ['title', 'title TEXT', 'secret'], ['itemIds', 'item_ids_json TEXT', 'json'],
    ['recipeId', 'recipe_id TEXT'], ['progress', 'progress TEXT'], ['retentionPolicy', 'retention_policy TEXT'],
    ['createdAt', 'created_at INTEGER'], ['updatedAt', 'updated_at INTEGER'],
    ['archived', 'archived INTEGER', 'bool'], ['snapshot', 'snapshot_json TEXT', 'secretJson'],
    ['imageCaptions', 'image_captions_json TEXT', 'secretJson'],
    ['folderStyle', 'folder_style_json TEXT', 'json']
  ],
  notes: [
    ['title', 'title TEXT', 'secret'], ['customTitle', 'custom_title TEXT', 'secret'],
    ['text', 'text TEXT', 'secret'], ['filePath', 'file_path TEXT', 'secret'], ['kind', 'kind TEXT'],
    ['pinned', 'pinned INTEGER', 'bool'], ['createdAt', 'created_at INTEGER'], ['updatedAt', 'updated_at INTEGER'],
    ['details', 'meta_json TEXT', 'noteDetails'], ['richText', 'rich_text TEXT', 'secret'],
    ['decryptFailed', 'decrypt_failed INTEGER', 'optionalBool']
  ],
  executions: [
    ['jobId', 'job_id TEXT'], ['actionId', 'action_id TEXT'], ['inputIds', 'input_ids_json TEXT', 'json'],
    ['outputIds', 'output_ids_json TEXT', 'json'], ['status', 'status TEXT'], ['error', 'error TEXT'],
    ['startedAt', 'started_at INTEGER'], ['finishedAt', 'finished_at INTEGER'], ['meta', 'meta_json TEXT', 'json']
  ]
};

function isSqliteAvailable() {
  try { return typeof require('node:sqlite').DatabaseSync === 'function'; }
  catch (error) {
    if (error.code === 'ERR_UNKNOWN_BUILTIN_MODULE') return false;
    throw error;
  }
}

function storePaths(input) {
  const resolved = path.resolve(input);
  if (path.extname(resolved).toLowerCase() === '.json') {
    return { dbPath: path.join(path.dirname(resolved), 'suira.db'), jsonPath: resolved };
  }
  if (path.extname(resolved).toLowerCase() === '.db') {
    return { dbPath: resolved, jsonPath: path.join(path.dirname(resolved), 'suira-data.json') };
  }
  return { dbPath: path.join(resolved, 'suira.db'), jsonPath: path.join(resolved, 'suira-data.json') };
}

function licenseSettingsAccess(db) {
  const read = db.prepare("SELECT value_json FROM kv_config WHERE key = 'settings'");
  const write = db.prepare("INSERT OR REPLACE INTO kv_config(key, value_json) VALUES ('settings', ?)");
  const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'kv_meta' AND type = 'table'");
  const getSettings = () => JSON.parse(read.get()?.value_json ?? '{}');
  const mutate = operation => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const settings = getSettings();
      const result = operation(settings, patch => {
        write.run(JSON.stringify({ ...settings, ...patch }));
        if (Object.hasOwn(patch, 'license') && hasMeta.get()) {
          db.exec(`INSERT OR REPLACE INTO kv_meta(key, value)
            SELECT 'revision', coalesce((SELECT value FROM kv_meta WHERE key = 'revision'), '0') + 1`);
        }
      });
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  return { getSettings, mutate };
}

function openLicenseSettingsStore(profileDir) {
  const { DatabaseSync } = require('node:sqlite');
  const { dbPath } = storePaths(profileDir);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL');
    db.exec('CREATE TABLE IF NOT EXISTS kv_config(key TEXT PRIMARY KEY, value_json TEXT NOT NULL)');
    const { getSettings, mutate } = licenseSettingsAccess(db);
    return {
      getSettings,
      mutateLicenseSettings: mutate,
      updateSettings: patch => mutate((_settings, updateSettings) => updateSettings(patch)),
      close: () => db.close()
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

// Reuse the legacy loader's normalizers without scheduling any legacy writes or cleanup.
class LegacyReader extends SuiraStore {
  async save() {}
  async sweepStaleTempFiles() {}
}

function noteDetails(note) {
  return { bounds: note.bounds, meta: note.meta };
}

function sameValue(left, right) {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left)) {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index++) if (!sameValue(left[index], right[index])) return false;
    return true;
  }
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every(key => Object.hasOwn(right, key) && sameValue(left[key], right[key]));
}

function snapshot(record) {
  return JSON.parse(JSON.stringify(record));
}

function sameItem(item, old) {
  return item.kind === old.kind && item.title === old.title && item.text === old.text &&
    item.filePath === old.filePath && item.thumbnail === old.thumbnail && item.managedFileMethod === old.managedFileMethod &&
    item.imageNotes === old.imageNotes && item.createdAt === old.createdAt && item.updatedAt === old.updatedAt && item.pinned === old.pinned &&
    item.decryptFailed === old.decryptFailed && sameValue(item.parentIds, old.parentIds) &&
    sameValue(item.source, old.source) && sameValue(item.meta, old.meta);
}

class SqliteSuiraStore extends SuiraStore {
  constructor(dataPath, options = {}) {
    const { dbPath, jsonPath } = storePaths(dataPath);
    super(jsonPath, { managedImages: options.managedImages, codec: options.codec });
    this.dbPath = dbPath;
    this._getEncryptionKey = options.getEncryptionKey || (() => options.key);
    this._persisted = Object.fromEntries(Object.keys(TABLES).map(table => [table, new Map()]));
    this._persistedKv = new Map();
    this._dirtyItems = new Set();
    this._deletedItems = new Set();
    this._dirtyTasks = new Set();
    this._deletedTasks = new Set();
    this._dirtyNotes = new Set();
    this._deletedNotes = new Set();
    this._dirtyExecutions = new Set();
    this._deletedExecutions = new Set();
    this._dirtyKv = new Set();
    this._observedItems = new WeakSet();
    this._possibleItemChanges = new WeakSet();

    if (!isSqliteAvailable()) throw new Error('当前运行环境不支持 SQLite');
    const { DatabaseSync } = require('node:sqlite');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA temp_store = MEMORY;
        PRAGMA foreign_keys = ON;
        PRAGMA secure_delete = ON;
      `);
      this._initializeSchema();
      this._licenseSettings = licenseSettingsAccess(this.db);
      if (!this.migrateFromJson(jsonPath)) this.load();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  _initializeSchema() {
    this.db.exec('CREATE TABLE IF NOT EXISTS kv_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this._readMeta = this.db.prepare('SELECT value FROM kv_meta WHERE key = ?');
    this._writeMeta = this.db.prepare('INSERT OR REPLACE INTO kv_meta(key, value) VALUES (?, ?)');
    const version = this._readMeta.get('schema_version')?.value;
    if (version !== undefined && Number(version) !== SCHEMA_VERSION) throw new Error(`不支持的 SQLite 数据版本 (${version})`);

    this._transaction(() => {
      this.db.exec('CREATE TABLE IF NOT EXISTS kv_config(key TEXT PRIMARY KEY, value_json TEXT NOT NULL)');
      for (const [table, fields] of Object.entries(TABLES)) {
        const encrypted = table === 'executions' ? '' : ', encrypted INTEGER NOT NULL';
        this.db.exec(`CREATE TABLE IF NOT EXISTS ${table}(
          id TEXT PRIMARY KEY NOT NULL, ${fields.map(([, ddl]) => ddl).join(', ')},
          position REAL NOT NULL${encrypted})`);
      }
      if (!this.db.prepare('PRAGMA table_info(items)').all().some(col => col.name === 'image_notes')) {
        this.db.exec('ALTER TABLE items ADD COLUMN image_notes TEXT');
      }
      if (!this.db.prepare('PRAGMA table_info(tasks)').all().some(col => col.name === 'image_captions_json')) {
        this.db.exec('ALTER TABLE tasks ADD COLUMN image_captions_json TEXT');
      }
      // Optional, non-content preset keys. Existing v1 rows use the default
      // artwork until explicitly styled. Older clients upsert named columns.
      if (!this.db.prepare('PRAGMA table_info(tasks)').all().some(col => col.name === 'folder_style_json')) {
        this.db.exec('ALTER TABLE tasks ADD COLUMN folder_style_json TEXT');
      }
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS items_pinned_updated ON items(pinned DESC, updated_at DESC);
        CREATE INDEX IF NOT EXISTS items_kind_updated ON items(kind, updated_at DESC);
        CREATE INDEX IF NOT EXISTS items_created ON items(created_at);
        CREATE VIRTUAL TABLE IF NOT EXISTS main.items_fts ${FTS_COLUMNS};
        CREATE VIRTUAL TABLE IF NOT EXISTS temp.items_fts ${FTS_COLUMNS};
      `);
      if (version === undefined) {
        this.db.exec("INSERT INTO main.items_fts(items_fts, rank) VALUES ('secure-delete', 1)");
        this._writeMeta.run('schema_version', String(SCHEMA_VERSION));
      }
    });

    this._rows = {};
    for (const [table, fields] of Object.entries(TABLES)) {
      const columns = ['id', ...fields.map(([, ddl]) => ddl.split(' ')[0]), 'position'];
      if (table !== 'executions') columns.push('encrypted');
      this._rows[table] = {
        all: this.db.prepare(`SELECT * FROM ${table} ORDER BY position, id`),
        upsert: this.db.prepare(`INSERT INTO ${table}(${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})
          ON CONFLICT(id) DO UPDATE SET ${columns.slice(1).map(column => `${column} = excluded.${column}`).join(', ')}`),
        move: this.db.prepare(`UPDATE ${table} SET position = ? WHERE id = ?`),
        remove: this.db.prepare(`DELETE FROM ${table} WHERE id = ?`)
      };
    }
    this._writeKv = this.db.prepare('INSERT OR REPLACE INTO kv_config(key, value_json) VALUES (?, ?)');
    this._fts = Object.fromEntries(['main', 'temp'].map(schema => [schema, {
      insert: this.db.prepare(`INSERT INTO ${schema}.items_fts(rowid, id, title, text, tags, source_app) VALUES (?, ?, ?, ?, ?, ?)`),
      remove: this.db.prepare(`DELETE FROM ${schema}.items_fts WHERE rowid = (SELECT rowid FROM items WHERE id = ?)`),
      find: this.db.prepare(`SELECT id FROM ${schema}.items_fts WHERE items_fts MATCH ? ORDER BY rank`)
    }]));
    this._itemRowid = this.db.prepare('SELECT rowid FROM items WHERE id = ?');
  }

  _transaction(write, exclusive = false) {
    this.db.exec(exclusive ? 'BEGIN EXCLUSIVE' : 'BEGIN IMMEDIATE');
    try {
      const result = write();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  _key() {
    const key = this._getEncryptionKey();
    return Buffer.isBuffer(key) && key.length === KEY_BYTES ? key : null;
  }

  isEncrypting() {
    return this.data.settings?.encryptContent !== false && Boolean(this._key() || this.codec?.isReady?.());
  }

  _encodeField(id, field, value, key) {
    if (value == null || value === '') return value;
    if (key) return JSON.stringify(encryptText(key, value, `${id}:${field}`));
    const codecField = [...SENSITIVE_FIELDS, 'snapshot'].includes(field) ? field : 'text';
    const codecId = codecField === field ? id : `${id}:${field}`;
    const envelope = codecField === 'snapshot'
      ? this.codec?.encodeTask?.({ id, snapshot: JSON.parse(value) })?.snapshot
      : this.codec?.encode?.({ id: codecId, [codecField]: value })?.[codecField];
    if (!isEncrypted(envelope)) throw new Error('数据加密密钥不可用');
    return JSON.stringify(envelope);
  }

  _decodeField(id, field, value, key) {
    const envelope = JSON.parse(value);
    if (key) return decryptText(key, envelope, `${id}:${field}`);
    const codecField = [...SENSITIVE_FIELDS, 'snapshot'].includes(field) ? field : 'text';
    const codecId = codecField === field ? id : `${id}:${field}`;
    if (codecField === 'snapshot') {
      const decoded = this.codec?.decodeTask?.({ id, snapshot: envelope })?.snapshot;
      if (!decoded || typeof decoded !== 'object') throw new Error('无法解密数据');
      return JSON.stringify(decoded);
    }
    const decoded = this.codec?.decode?.({ id: codecId, [codecField]: envelope, encrypted: true });
    if (typeof decoded?.[codecField] !== 'string' || decoded.decryptFailed) throw new Error('无法解密数据');
    return decoded[codecField];
  }

  _readRow(table, row, key) {
    const record = { id: row.id };
    const secrets = new Map();
    for (const [field, ddl, type] of TABLES[table]) {
      const raw = row[ddl.split(' ')[0]];
      if (raw === null) continue;
      const json = ['json', 'secretJson', 'noteDetails'].includes(type);
      const secret = ['secret', 'secretJson', 'noteDetails'].includes(type);
      let plain = raw;
      if (row.encrypted && secret && raw !== '') {
        try { plain = this._decodeField(row.id, field, raw, key); }
        catch {
          if (table !== 'tasks') record.decryptFailed = true;
          plain = null;
        }
        secrets.set(field, { plain, raw, failed: plain === null });
      }
      if (type === 'noteDetails') Object.assign(record, plain === null ? { bounds: null } : JSON.parse(plain));
      else if (type === 'bool') record[field] = Boolean(raw);
      else if (type === 'optionalBool') { if (raw) record[field] = true; }
      else if (plain !== null) record[field] = json ? JSON.parse(plain) : plain;
      else if (type === 'secret') record[field] = '';
    }
    if (table === 'items') {
      record.thumbnail ??= '';
      record.source ??= { type: 'unknown', confidence: 'unknown' };
      record.meta ??= {};
    }
    return { record, snapshot: snapshot(record), position: row.position, secrets };
  }

  _writeRow(table, record, position, encrypted, key, previous) {
    const secrets = new Map();
    const values = TABLES[table].map(([field, , type]) => {
      let value = type === 'noteDetails' ? noteDetails(record) : record[field];
      if (table === 'items' && field === 'thumbnail' && value && this.managedImages?.owned(record)) value = '';
      if (type === 'bool' || type === 'optionalBool') return Number(Boolean(value));
      const cached = previous?.secrets.get(field);
      const oldValue = type === 'noteDetails' && previous ? noteDetails(previous.snapshot) : previous?.snapshot[field];
      if (cached?.failed && sameValue(value, oldValue)) {
        if (!encrypted) throw new Error('部分数据无法解密，无法关闭内容加密');
        secrets.set(field, cached);
        return cached.raw;
      }
      if (value == null) return null;
      if (['json', 'secretJson', 'noteDetails'].includes(type)) value = JSON.stringify(value);
      if (encrypted && ['secret', 'secretJson', 'noteDetails'].includes(type)) {
        const raw = cached?.plain === value ? cached.raw : this._encodeField(record.id, field, value, key);
        secrets.set(field, { plain: value, raw });
        return raw;
      }
      return value;
    });
    this._rows[table].upsert.run(record.id, ...values, position, ...(table === 'executions' ? [] : [Number(encrypted)]));
    return { record, snapshot: snapshot(record), position, secrets };
  }

  _indexItem(schema, item) {
    this._fts[schema].insert.run(this._itemRowid.get(item.id).rowid, item.id, item.title || '', item.text || '',
      (item.meta?.tags || []).join(' '), item.source?.appName || '');
  }

  load() {
    // The base constructor establishes the cache and calls load before opening SQLite.
    if (!this.db) return this;
    if (this._closed || this._disposePromise) throw new Error('Data store is closed');
    try {
      const key = this._key();
      const next = { ...this.data };
      const persisted = {};
      let configs, mode, revision;
      this._transaction(() => {
        configs = this.db.prepare('SELECT key, value_json FROM kv_config').all();
        mode = this._readMeta.get('encrypt_content')?.value;
        revision = this._readMeta.get('revision')?.value;
        for (const [table, statements] of Object.entries(this._rows)) {
          const rows = statements.all.all().map(row => this._readRow(table, row, key));
          next[table] = rows.map(row => row.record);
          persisted[table] = new Map(rows.map(row => [row.record.id, row]));
        }
        this.db.exec('DELETE FROM temp.items_fts');
        if (mode === '1') for (const item of next.items) this._indexItem('temp', item);
      });
      next.notes = sortNotes(next.notes);
      for (const { key, value_json } of configs) {
        if (CONFIG_KEYS.includes(key) && key !== 'pendingImageCleanup') next[key] = JSON.parse(value_json);
      }
      next.settings = { ...DEFAULT_SETTINGS, ...next.settings };
      const cleanup = configs.find(row => row.key === 'pendingImageCleanup');
      const pending = cleanup ? JSON.parse(cleanup.value_json) : [];
      this.data = next;
      this._persisted = persisted;
      this._persistedKv = new Map(configs.map(row => [row.key, row.value_json]));
      this._persistedMode = mode === undefined ? undefined : mode === '1';
      this._revision = revision;
      this._removedImages.clear();
      this._unmanagedPending = this.managedImages ? [] : pending;
      if (this.managedImages) for (const item of pending) this.trackRemovedImage(item);
      for (const item of next.items) this._observeItem(item);
      this._possibleItemChanges = new WeakSet();
      this._clearDirty();
      // Reload replaces the rejected snapshot. Still await outstanding file cleanup.
      if (this._saveChain && !this._scheduledSave) this._saveChain=this._saveChain.catch(()=>{});
      this._loadError = null;
      return this;
    } catch (error) {
      this._loadError = new Error('无法读取本地数据，已停止加载以保护原文件。', { cause: error });
      throw this._loadError;
    }
  }

  _decodeLegacy(record, fields, task, key) {
    if (!record || !fields.some(field => isEncrypted(record[field]))) return record;
    const output = { ...record };
    if (key) {
      for (const field of fields) {
        if (!isEncrypted(record[field])) continue;
        const text = decryptText(key, record[field], `${record.id}:${field}`);
        output[field] = field === 'snapshot' ? JSON.parse(text) : text;
      }
      return output;
    }
    const decode = task ? this.codec?.decodeTask : this.codec?.decode;
    const decoded = decode?.call(this.codec, record);
    if (!decoded || decoded.decryptFailed || fields.some(field => isEncrypted(record[field]) &&
      (field === 'snapshot' ? !decoded[field] || typeof decoded[field] !== 'object' || isEncrypted(decoded[field]) : typeof decoded[field] !== 'string'))) {
      throw new Error('无法解密旧数据，原文件已保留');
    }
    // The legacy decoder represents a failed task-title decryption as an empty string.
    if (task && isEncrypted(record.title) && !decoded.title) throw new Error('无法解密旧任务标题，原文件已保留');
    return decoded;
  }

  migrateFromJson(jsonPath = this.dataPath) {
    if (this._disposePromise) throw new Error('Data store is closed');
    if (this._hasLibrary()) return false;
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return false;
      throw new Error('无法读取旧数据，原文件已保留', { cause: error });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('旧数据格式无效，原文件已保留');
    const key = this._key();
    const legacy = new LegacyReader(jsonPath, {
      codec: {
        decode: record => this._decodeLegacy(record, SENSITIVE_FIELDS, false, key),
        decodeTask: record => this._decodeLegacy(record, ['title', 'snapshot'], true, key)
      }
    });
    for (const table of Object.keys(TABLES)) {
      const ids = new Set(legacy.data[table].map(record => record.id));
      if (ids.size !== legacy.data[table].length) throw new Error(`旧数据中的 ${table} 存在重复编号，原文件已保留`);
    }
    const pending = Array.isArray(parsed.pendingImageCleanup) ? parsed.pendingImageCleanup : [];
    this.load();
    const previous = this.data;
    const previousPending = this._unmanagedPending;
    try {
      this.data = legacy.data;
      this._unmanagedPending = pending;
      const migrated = this._commitRows(() => {
        if (this._hasLibrary()) return false;
        this._writeMeta.run('migrated_from_json', path.resolve(jsonPath));
        return true;
      });
      this.load();
      return migrated !== false;
    } catch (error) {
      this.data = previous;
      this._unmanagedPending = previousPending;
      throw error;
    }
  }

  _hasLibrary() {
    return Boolean(this._readMeta.get('encrypt_content') || this._readMeta.get('migrated_from_json') ||
      this.db.prepare(`SELECT 1 FROM kv_config WHERE key != 'settings' OR json_remove(value_json, '$.license', '$.proTrials') != '{}'
        UNION ALL SELECT 1 FROM items UNION ALL SELECT 1 FROM tasks
        UNION ALL SELECT 1 FROM notes UNION ALL SELECT 1 FROM executions LIMIT 1`).get());
  }

  _clearDirty() {
    for (const set of [this._dirtyItems, this._deletedItems, this._dirtyTasks, this._deletedTasks,
      this._dirtyNotes, this._deletedNotes, this._dirtyExecutions, this._deletedExecutions, this._dirtyKv]) set.clear();
  }

  _observeItem(item) {
    if (this._observedItems.has(item)) return;
    this._observedItems.add(item);
    for (const [field, , type] of TABLES.items) {
      if (!Object.hasOwn(item, field)) continue;
      let value = item[field];
      const nested = type === 'secretJson' || type === 'json';
      Object.defineProperty(item, field, {
        configurable: true,
        enumerable: true,
        get: nested ? () => {
          this._possibleItemChanges.add(item);
          return value;
        } : () => value,
        set: next => {
          value = next;
          this._possibleItemChanges.add(item);
        }
      });
    }
  }

  _rowChanges(table, dirty, deleted, rewrite) {
    const persisted = this._persisted[table];
    const current = this.data[table];
    const changes = [];
    let position = -Infinity;
    let anchor = 0;
    let added = 0;
    for (let index = 0; index < current.length; index++) {
      const record = current[index];
      const old = persisted.get(record.id);
      if (!old) added++;
      let next = old?.position;
      if (!(next > position)) {
        // Leave existing positions alone when a new record is prepended or appended.
        anchor = Math.max(anchor, index + 1);
        while (anchor < current.length && !(persisted.get(current[anchor].id)?.position > position)) anchor++;
        const upper = persisted.get(current[anchor]?.id)?.position;
        if (position === -Infinity) next = (upper ?? 1) - (anchor - index);
        else if (upper === undefined) next = position + 1;
        else next = position + (upper - position) / (anchor - index + 1);
        if (!(next > position) || next === upper) return this._rebalanceRows(table, dirty, deleted, rewrite);
      }
      position = next;
      const possiblyChanged = table !== 'items' || old?.record !== record || this._possibleItemChanges.has(record);
      if (!old || possiblyChanged && !(table === 'items' ? sameItem(record, old.snapshot) : sameValue(record, old.snapshot))) dirty.add(record.id);
      if (rewrite || dirty.has(record.id) || old.position !== position) changes.push({ record, position, old });
    }
    if (persisted.size + added !== current.length) {
      const ids = new Set(current.map(record => record.id));
      for (const id of persisted.keys()) if (!ids.has(id)) deleted.add(id);
    }
    return changes;
  }

  _rebalanceRows(table, dirty, deleted, rewrite) {
    const persisted = this._persisted[table];
    const changes = [];
    const ids = new Set();
    for (const [index, record] of this.data[table].entries()) {
      ids.add(record.id);
      const old = persisted.get(record.id);
      const position = index + 1;
      if (!old || !sameValue(record, old.snapshot)) dirty.add(record.id);
      if (rewrite || dirty.has(record.id) || old.position !== position) changes.push({ record, position, old });
    }
    for (const id of persisted.keys()) if (!ids.has(id)) deleted.add(id);
    return changes;
  }

  _commitRows(beforeWrite) {
    this._clearDirty();
    const encrypted = this.data.settings?.encryptContent !== false;
    const key = encrypted ? this._key() : null;
    const modeChanged = encrypted !== this._persistedMode;
    const rewrite = this._persistedMode !== undefined && modeChanged;
    const groups = [
      ['items', this._dirtyItems, this._deletedItems], ['tasks', this._dirtyTasks, this._deletedTasks],
      ['notes', this._dirtyNotes, this._deletedNotes], ['executions', this._dirtyExecutions, this._deletedExecutions]
    ].map(([table, dirty, deleted]) => ({ table, dirty, deleted,
      changes: this._rowChanges(table, dirty, deleted, rewrite && table !== 'executions') }));
    const sweep = [...this._removedImages.entries()];
    const config = new Map();
    const recycleRevision=this.recycle?.revision;
    for (const key of CONFIG_KEYS) {
      if (key==='recycle' && this.recycle && recycleRevision===this._savedRecycleRevision) continue;
      const value = key === 'pendingImageCleanup' ? this._unmanagedPending?.length
        ? this._unmanagedPending : sweep.map(([, item]) => item) : this.data[key];
      const encoded = JSON.stringify(value ?? null);
      if (encoded !== this._persistedKv.get(key)) {
        this._dirtyKv.add(key);
        config.set(key, encoded);
      }
    }
    if (encrypted && !key && (!this.codec?.isReady?.() || !this.codec?.encode) &&
      groups.some(group => group.table !== 'executions' && group.changes.some(change => rewrite || group.dirty.has(change.record.id)))) {
      throw new Error('数据加密密钥不可用');
    }

    const schema = encrypted ? 'temp' : 'main';
    let revision = this._revision;
    const write = () => {
      if (beforeWrite && !beforeWrite()) return false;
      if (this._readMeta.get('revision')?.value !== this._revision) {
        throw new Error('数据库已被另一实例修改，请重新加载后再保存');
      }
      if (rewrite) this.db.exec('DELETE FROM main.items_fts; DELETE FROM temp.items_fts');
      for (const { table, deleted, dirty, changes } of groups) {
        for (const id of deleted) {
          if (table === 'items' && !rewrite) this._fts[schema].remove.run(id);
          this._rows[table].remove.run(id);
        }
        for (const change of changes) {
          const { record, position, old } = change;
          if (rewrite && table !== 'executions' || dirty.has(record.id)) {
            // UPSERT preserves rowid. Updating pin state, paths or dimensions leaves FTS intact.
            const prior=old?.snapshot;
            const reindex=table==='items' && (rewrite || !prior || record.title!==prior.title ||
              record.text!==prior.text || record.source?.appName!==prior.source?.appName ||
              !sameValue(record.meta?.tags,prior.meta?.tags));
            if (reindex && old && !rewrite) this._fts[schema].remove.run(record.id);
            change.saved = this._writeRow(table, record, position, encrypted, key, old);
            if (reindex) this._indexItem(schema, record);
          } else {
            this._rows[table].move.run(position, record.id);
            change.saved = { ...old, position };
          }
        }
      }
      for (const [key, value] of config) {
        if (key !== 'settings') {
          this._writeKv.run(key, value);
          continue;
        }
        const settings = JSON.parse(value);
        const latest = this.getLicenseSettings();
        for (const field of ['license', 'proTrials']) {
          if (Object.hasOwn(latest, field)) settings[field] = latest[field];
        }
        this._writeKv.run(key, JSON.stringify(settings));
      }
      if (beforeWrite) {
        for (const table of Object.keys(TABLES)) {
          const rows = this._rows[table].all.all();
          if (rows.length !== this.data[table].length) throw Error('迁移数量校验失败：'+table);
          for (const [index,row] of rows.entries()) {
            const decoded = this._readRow(table,row,key);
            const source = this.data[table][index];
            if (decoded.record.id !== source.id || [...decoded.secrets.values()].some(field => field.failed) ||
                ['title','text','filePath','imageNotes','richText','snapshot'].some(field => source[field] != null && !sameValue(decoded.record[field],source[field]))) {
              throw Error('迁移内容校验失败：'+table);
            }
          }
        }
      }
      if (modeChanged) this._writeMeta.run('encrypt_content', encrypted ? '1' : '0');
      revision = String(Number(revision || 0) + 1);
      this._writeMeta.run('revision', revision);
    };

    if (rewrite && encrypted) {
      if (this._readMeta.get('revision')?.value !== this._revision) {
        throw new Error('数据库已被另一实例修改，请重新加载后再保存');
      }
      // Leaving WAL checkpoints its plaintext frames and requires the other readers to finish.
      // An exclusive rollback-journal transaction then replaces the plaintext on disk.
      const { journal_mode } = this.db.prepare('PRAGMA main.journal_mode = DELETE').all()[0];
      if (journal_mode !== 'delete') throw new Error('无法切换加密模式，数据库正在使用');
      try { this._transaction(write, true); }
      finally { this.db.exec('PRAGMA main.journal_mode = WAL'); }
    } else if (beforeWrite || modeChanged || config.size || groups.some(group => group.changes.length || group.deleted.size)) {
      if (this._transaction(write) === false) return false;
    }
    for (const { table, deleted, changes } of groups) {
      const persisted = this._persisted[table];
      for (const id of deleted) persisted.delete(id);
      for (const { record, saved } of changes) {
        if (table === 'items') this._observeItem(record);
        persisted.set(record.id, saved);
      }
    }
    for (const [key, value] of config) this._persistedKv.set(key, value);
    this._savedRecycleRevision=recycleRevision;
    this._persistedMode = encrypted;
    this._revision = revision;
    this._clearDirty();
    return sweep;
  }

  save() {
    if (this._closed) return Promise.reject(new Error('Data store is closed'));
    if (this._loadError) return Promise.reject(this._loadError);
    if (this._scheduledSave) return this._scheduledSave;
    this._scheduledSave = this._saveChain.catch(() => {}).then(() => {
      this._scheduledSave = null;
      if (this._loadError) throw this._loadError;
      const sweep = this._commitRows();
      if (sweep.length) return this._reclaimImages(sweep);
    });
    this._saveChain = this._scheduledSave;
    return this._scheduledSave;
  }

  getLicenseSettings() {
    return this._licenseSettings.getSettings();
  }

  mutateLicenseSettings(operation) {
    return this._licenseSettings.mutate((settings, updateSettings) => {
      const wrappedUpdate = patch => {
        const currentRevision = this._readMeta.get('revision')?.value;
        updateSettings(patch);
        if (this._revision === currentRevision && Object.hasOwn(patch ?? {}, 'license')) {
          this._revision = this._readMeta.get('revision')?.value;
        }
      };
      return operation(settings, wrappedUpdate);
    });
  }

  async updateSettings(patch) {
    const { license, proTrials, ...otherSettings } = patch ?? {};
    if (Object.hasOwn(patch ?? {}, 'license') || Object.hasOwn(patch ?? {}, 'proTrials')) {
      this.mutateLicenseSettings((_settings, updateSettings) => {
        const protectedSettings = {};
        if (license !== undefined) protectedSettings.license = license;
        if (proTrials !== undefined) protectedSettings.proTrials = proTrials;
        updateSettings(protectedSettings);
      });
    }
    if (Object.keys(otherSettings).length) await super.updateSettings(otherSettings);
    return this.getSettings();
  }

  getSettings() {
    const settings = super.getSettings();
    if (!this._licenseSettings || this._closed) return settings;
    const { license, proTrials } = this.getLicenseSettings();
    if (license !== undefined) settings.license = license;
    if (proTrials !== undefined) settings.proTrials = proTrials;
    return settings;
  }

  async _reclaimImages(sweep) {
    const images = this.managedImages;
    const savedPaths = new Set(this.data.items.map(item => images.keyFor(item.filePath)).filter(Boolean));
    for (const [key, item] of sweep) {
      if (this._removedImages.get(key) !== item) continue;
      try {
        const done = savedPaths.has(key) || await images.reclaim(item.filePath, candidate => this._imageHolds.has(candidate) ||
          this.data.items.some(item => images.keyFor(item.filePath) === candidate));
        if (done && this._removedImages.get(key) === item) this._removedImages.delete(key);
      } catch (error) { console.warn('无法回收历史图片:', error.code); }
    }
  }

  dispose() {
    if (!this._disposePromise) {
      this._disposePromise = this._close().catch(error => {
        if (!this._closed) this._disposePromise = null;
        throw error;
      });
    }
    return this._disposePromise;
  }

  async _close() {
    let failed;
    // Keep the connection open if the final flush fails so quitting can be retried.
    while (true) {
      const config = this._configChain;
      await config;
      const tail = this._saveChain;
      failed = undefined;
      try { await tail; } catch (error) { failed = error; }
      if (config === this._configChain && tail === this._saveChain) break;
    }
    if (failed) throw failed;
    this.db.exec('PRAGMA main.wal_checkpoint(TRUNCATE)');
    this.db.close();
    this._closed = true;
  }

  prune() {
    const settings = this.data.settings;
    const items = this.data.items;
    if (items.length > settings.maxItems || this.data.executions.length > 500) return super.prune();
    const cutoff = Date.now() - settings.retentionDays * 86400000;
    for (const item of items) {
      if (!(item.createdAt >= cutoff) && !item.pinned) return super.prune();
    }
    return [];
  }

  // Full-text search is opt-in. listItems keeps its substring and file-path semantics.
  searchItems(query, options = {}) {
    const terms = String(query ?? '').match(/[\p{L}\p{N}\p{M}]+/gu);
    if (!terms) return this.listItems(options);
    const match = terms.map(term => `"${term}"*`).join(' AND ');
    const limit = Math.max(1, Math.min(500, Number(options.limit) || 80));
    const items = new Map(this.data.items.map(item => [item.id, item]));
    const kinds = Array.isArray(options.kinds) ? options.kinds : [];
    const schema = this._persistedMode ? 'temp' : 'main';
    return this._fts[schema].find.all(match).map(row => items.get(row.id)).filter(item => item &&
      (!kinds.length || kinds.includes(item.kind)) && (!options.excludeWorkspace || !item.meta?.workspace)).slice(0, limit);
  }
}

module.exports = { SqliteSuiraStore, SuiraStore: SqliteSuiraStore, DEFAULT_SETTINGS, makeId, isSqliteAvailable, openLicenseSettingsStore };
