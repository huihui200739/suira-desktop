'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { deflateSync } = require('node:zlib');
const { performance } = require('node:perf_hooks');

const { KeyVault, decryptText, encryptText, generateKey } = require('../lib/crypto-store');
const { SqliteSuiraStore } = require('../lib/sqlite-store');
const { buildTools } = require('../tools/build-native');

const root = path.resolve(__dirname, '..');

function buildDll(directory) {
  const toolchain = buildTools();
  const dll = path.join(directory, 'suira_store.dll');
  const response = path.join(directory, 'compile.rsp');
  const args = ['/nologo', '/LD', '/MT', '/O2', '/std:c++20', '/EHsc', '/W4', '/WX', '/utf-8',
    '/DNDEBUG', '/DSUIRA_STORE_DLL', `/I${path.join(root, 'native', 'include')}`, '/Fonative_store.obj',
    path.join(root, 'native', 'src', 'native_store.cpp'),
    '/link', '/MACHINE:X64', '/INCREMENTAL:NO', '/OUT:suira_store.dll', '/IMPLIB:suira_store.lib',
    'winsqlite3.lib', 'bcrypt.lib', 'crypt32.lib'];
  fs.writeFileSync(response, '\uFEFF' + args.map(arg => /\s/.test(arg) ? `"${arg}"` : arg).join(' '), 'utf16le');
  const result = spawnSync(toolchain.cl, [`@${response}`], {
    cwd: directory, env: toolchain.env, encoding: 'utf8', windowsHide: true
  });
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 0, output);
  assert.doesNotMatch(output, /\bwarning\s+(?:C|LNK|D)\d+/i);
  console.log(`DLL ${fs.statSync(dll).size} bytes, /W4 /WX: 0 warnings`);
  return dll;
}

function pngChunk(tag, data) {
  const body = Buffer.concat([Buffer.from(tag, 'ascii'), data]);
  let crc = 0xffffffff;
  for (const byte of body) {
    crc ^= byte;
    for (let bit = 0; bit < 8; ++bit) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, body, checksum]);
}

function pngFixture() {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(2, 4);
  header[8] = 8;
  header[9] = 6;
  const pixels = Buffer.from([
    0, 255, 0, 0, 255, 0, 255, 0, 128,
    0, 0, 0, 255, 255, 255, 255, 255, 0
  ]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(pixels)), pngChunk('IEND', Buffer.alloc(0))
  ]);
}
function bindDll(library, koffi) {
  const bind = (name, result, ...args) => library.func(`suira_store_${name}`, result, args);
  const error = bind('last_error', 'str');
  const free = bind('free', 'void', 'void *');
  const open = bind('open', 'void *', 'str16', 'uint8_t *', 'int');
  const ownedString = koffi.disposable('SuiraOwnedString', 'str', free);
  const addText = bind('add_text', ownedString, 'void *', 'str', 'str', 'str', 'str');
  const addImage = bind('add_image', ownedString, 'void *', 'str', 'str', 'str', 'str');
  const addPng = bind('add_png', ownedString, 'void *', 'str', 'uint8_t *', 'size_t', 'str');
  const list = bind('list_json', ownedString, 'void *', 'str', 'str', 'int');
  const get = bind('get_json', ownedString, 'void *', 'str');
  const getSettings = bind('get_settings', ownedString, 'void *');
  const updateSettings = bind('update_settings', ownedString, 'void *', 'str');
  const encrypt = bind('encrypt_envelope', ownedString, 'uint8_t *', 'char *', 'size_t', 'char *', 'size_t');
  const decrypt = bind('decrypt_envelope', 'void *', 'uint8_t *', 'str', 'char *', 'size_t',
    koffi.out(koffi.pointer('size_t')));
  const loadKey = bind('load_dpapi_key', 'int', 'str16', 'uint8_t *');
  const selectWorkspaceKey = bind('select_workspace_key', 'int', 'str16', 'uint8_t *', 'int');

  function json(value) {
    assert.ok(value, error());
    return JSON.parse(value);
  }

  return {
    open(dbPath, key, encryptContent = 1) {
      const store = open(dbPath, key, encryptContent);
      assert.ok(store, error());
      return store;
    },
    tryOpen: open,
    close: bind('close', 'void', 'void *'),
    error,
    count: bind('count', 'int64_t', 'void *'),
    addText: (store, title, text, kind = 'text', source = {}) => json(addText(store, title, text, kind, JSON.stringify(source))),
    addImage: (store, title, filePath, meta, source) => json(addImage(store, title, filePath, JSON.stringify(meta), JSON.stringify(source))),
    addPng: (store, title, bytes, source = {}) => json(addPng(store, title, bytes, bytes.length, JSON.stringify(source))),
    tryAddPng: (store, title, bytes, source = {}) => addPng(store, title, bytes, bytes.length, JSON.stringify(source)),
    list: (store, kind = '', query = '', limit = 80) => json(list(store, kind, query, limit)),
    get(store, id) {
      const value = get(store, id);
      if (value) return json(value);
      assert.equal(error(), '');
      return null;
    },
    remove: bind('remove', 'int', 'void *', 'str'),
    togglePin: bind('toggle_pin', 'int', 'void *', 'str'),
    settings: store => json(getSettings(store)),
    patch: (store, patch) => json(updateSettings(store, JSON.stringify(patch))),
    tryPatch: updateSettings,
    loadKey(keyPath) {
      const out = Buffer.alloc(32);
      assert.equal(loadKey(keyPath, out), 1, error());
      return out;
    },
    tryLoadKey: loadKey,
    selectWorkspaceKey(profileDir, allowCreate = 0) {
      const out = Buffer.alloc(32, 0xff);
      const status = selectWorkspaceKey(profileDir, out, Number(allowCreate));
      assert.notEqual(status, -1, error());
      return { status, key: out };
    },
    encrypt(key, plaintext, aad) {
      const payload = Buffer.from(plaintext);
      const auth = Buffer.from(aad);
      return json(encrypt(key, payload, payload.length, auth, auth.length));
    },
    decrypt(key, envelope, aad) {
      const auth = Buffer.from(aad);
      const length = [0];
      const pointer = decrypt(key, JSON.stringify(envelope), auth, auth.length, length);
      if (!pointer) return null;
      try {
        return length[0] ? Buffer.from(koffi.decode(pointer, 'uint8_t', Number(length[0]))).toString('utf8') : '';
      } finally {
        free(pointer);
      }
    }
  };
}

function verifyWorkspaceKeyProtection(native, directory) {
  const freshProfile = path.join(directory, 'workspace-key-fresh');
  const fresh = native.selectWorkspaceKey(freshProfile, true);
  assert.equal(fresh.status, 1, 'a new profile creates one workspace key');
  assert.notDeepEqual(fresh.key, Buffer.alloc(32));
  assert.deepEqual(native.selectWorkspaceKey(freshProfile).key, fresh.key);
  assert.equal(native.selectWorkspaceKey(freshProfile).status, 0);
  assert.equal(fs.existsSync(path.join(freshProfile, 'suira-data.key')), false);

  const legacyProfile = path.join(directory, 'workspace-key-legacy');
  fs.mkdirSync(legacyProfile);
  fs.writeFileSync(path.join(legacyProfile, 'suira-data.json'), '{"version":1,"items":[]}');
  fs.writeFileSync(path.join(legacyProfile, 'suira-data.key'), 'synthetic legacy key fixture');
  const legacy = native.selectWorkspaceKey(legacyProfile, true);
  assert.equal(legacy.status, 4, 'unmigrated JSON blocks creation of a native key');
  assert.deepEqual(legacy.key, Buffer.alloc(32));
  assert.equal(native.tryOpen(path.join(legacyProfile, 'suira.db'), null, 1), null);
  assert.match(native.error(), /not been migrated/i);
  assert.equal(fs.existsSync(path.join(legacyProfile, 'suira.db')), false);
  assert.equal(fs.existsSync(path.join(legacyProfile, 'suira-store.key')), false);

  const invalidProfile = path.join(directory, 'workspace-key-invalid');
  fs.mkdirSync(invalidProfile);
  const invalidKeyPath = path.join(invalidProfile, 'suira-store.key');
  fs.writeFileSync(invalidKeyPath, 'invalid native key fixture');
  const invalidKeyFile = fs.readFileSync(invalidKeyPath);
  const invalid = native.selectWorkspaceKey(invalidProfile, true);
  assert.equal(invalid.status, 3);
  assert.deepEqual(invalid.key, Buffer.alloc(32));
  assert.deepEqual(fs.readFileSync(invalidKeyPath), invalidKeyFile);

  const mismatchProfile = path.join(directory, 'workspace-key-mismatch');
  const selected = native.selectWorkspaceKey(mismatchProfile, true);
  assert.equal(selected.status, 1);
  const databasePath = path.join(mismatchProfile, 'suira.db');
  const store = native.open(databasePath, selected.key);
  try {
    native.addText(store, 'Synthetic key-check fixture', 'Synthetic body retained on mismatch');
  } finally {
    native.close(store);
  }
  const keyPath = path.join(mismatchProfile, 'suira-store.key');
  const savedKeyPath = path.join(mismatchProfile, 'saved-fixture.key');
  fs.renameSync(keyPath, savedKeyPath);
  const databaseBytes = fs.readFileSync(databasePath);
  const missing = native.selectWorkspaceKey(mismatchProfile, true);
  assert.equal(missing.status, 2, 'an existing database never creates a replacement key');
  assert.deepEqual(missing.key, Buffer.alloc(32));
  assert.equal(fs.existsSync(keyPath), false);
  assert.equal(native.tryOpen(databasePath, null, 1), null);
  assert.match(native.error(), /key is unavailable/i);
  assert.deepEqual(fs.readFileSync(databasePath), databaseBytes);
  fs.renameSync(savedKeyPath, keyPath);
  const differentProfile = path.join(directory, 'workspace-key-different');
  const different = native.selectWorkspaceKey(differentProfile, true);
  assert.equal(different.status, 1);
  fs.copyFileSync(path.join(differentProfile, 'suira-store.key'), path.join(mismatchProfile, 'suira-store.key'));

  const selectedWrongKey = native.selectWorkspaceKey(mismatchProfile);
  assert.deepEqual(selectedWrongKey.key, different.key);
  assert.equal(native.tryOpen(databasePath, selectedWrongKey.key, 1), null);
  assert.match(native.error(), /key does not match/i);
  assert.deepEqual(fs.readFileSync(databasePath), databaseBytes);
  const retained = native.open(databasePath, selected.key);
  try {
    assert.equal(native.count(retained), 1, 'wrong-key startup preserved the original library');
  } finally {
    native.close(retained);
  }
  console.log('Native startup key selection blocks legacy, invalid, and mismatched-key profiles');
}

function verifyCrypto(native, key) {
  const aad = 'item-原生🔐:text';
  for (const [secret, context] of [
    ['加密正文：随序 🚀 “引号”\n含零字节\0末尾', aad], ['', aad], ['', ''], ['随序', '']
  ]) {
    const fromNode = encryptText(key, secret, context);
    assert.equal(native.decrypt(key, fromNode, context), secret);
    assert.equal(native.decrypt(key, fromNode, context + '!'), null);
    assert.equal(native.decrypt(key, { ...fromNode, tag: Buffer.alloc(16).toString('base64') }, context), null);
    const fromNative = native.encrypt(key, secret, context);
    assert.deepEqual(Object.keys(fromNative), Object.keys(fromNode));
    assert.equal(decryptText(key, fromNative, context), secret);
  }
  console.log('AES-256-GCM Node ↔ C++ passed (UTF-8, empty input, wrong AAD, tampered tag)');
}

async function verifyDpapi(native, directory) {
  const nodePath = path.join(directory, 'Node 密钥', 'suira-data.key');
  const nodeVault = new KeyVault();
  const nodeResult = await nodeVault.loadOrCreate(nodePath);
  assert.equal(nodeResult.ok, true, nodeResult.error);
  assert.equal(nodeResult.created, true);
  assert.deepEqual(native.loadKey(nodePath), nodeVault.key);

  const nativePath = path.join(directory, 'C++ 密钥', 'suira-data.key');
  const nativeKey = native.loadKey(nativePath);
  const nativeVault = new KeyVault();
  const nativeResult = await nativeVault.loadOrCreate(nativePath);
  assert.equal(nativeResult.ok, true, nativeResult.error);
  assert.equal(nativeResult.created, false);
  assert.deepEqual(nativeVault.key, nativeKey);
  assert.deepEqual(native.loadKey(nativePath), nativeKey);

  const invalidPath = path.join(directory, 'invalid.key');
  fs.writeFileSync(invalidPath, 'not a DPAPI key');
  const invalid = Buffer.alloc(32, 0xff);
  assert.equal(native.tryLoadKey(invalidPath, invalid), 0);
  assert.deepEqual(invalid, Buffer.alloc(32));
  assert.equal(fs.readFileSync(invalidPath, 'utf8'), 'not a DPAPI key');
  console.log('CurrentUser DPAPI key file Node ↔ C++ passed');
  return nativeKey;
}

function assertNoPlaintext(file, secrets, requireWal = true) {
  for (const suffix of ['', '-wal']) {
    const candidate = file + suffix;
    if (suffix && !requireWal && !fs.existsSync(candidate)) continue;
    const bytes = fs.readFileSync(candidate);
    if (requireWal) assert.ok(bytes.length > 0, candidate);
    for (const secret of secrets) {
      assert.equal(bytes.includes(Buffer.from(secret)), false, `${suffix || 'DB'} contains plaintext: ${secret}`);
    }
  }
}

async function verifyDatabase(native, key, directory) {
  const dbPath = path.join(directory, '互通数据', 'suira.db');
  const secrets = {
    text: '私密剪贴板正文 🔐 cpp-clipboard-14673',
    title: '秘密标题 cpp-title-19225',
    imageTitle: '秘密截图 cpp-image-64375',
    imagePath: 'C:/私密截图/cpp-hidden-image-12345.png',
    app: '秘密来源 cpp-app-63459',
    tag: 'cpp-hidden-tag'
  };
  const source = { type: 'clipboard', appId: 'fixture', appName: secrets.app,
    windowTitle: '测试窗口', acquisitionMethod: '', confidence: 'certain' };
  const nativeStore = native.open(dbPath, key);
  let nodeStore;
  try {
    const text = native.addText(nativeStore, secrets.title, secrets.text, 'text', source);
    const image = native.addImage(nativeStore, secrets.imageTitle, secrets.imagePath,
      { tags: [secrets.tag], detail: { emoji: '🧪' } }, source);
    assert.equal(native.count(nativeStore), 2);
    assert.equal(native.togglePin(nativeStore, text.id), 1, native.error());
    text.pinned = true;
    assert.deepEqual(native.list(nativeStore, '', '', 1), [text]);
    assert.deepEqual(native.list(nativeStore, 'image', 'CPP-HIDDEN-IMAGE'), [image]);
    assert.deepEqual(native.list(nativeStore, 'text', '  CPP-APP  '), [text]);
    assert.deepEqual(native.list(nativeStore, 'text', 'no match'), []);

    assert.deepEqual(native.settings(nativeStore), { encryptContent: true });
    assert.deepEqual(native.patch(nativeStore, { theme: 'dark', extra: { first: true }, voiceModel: '模型🎤' }),
      { encryptContent: true, theme: 'dark', extra: { first: true }, voiceModel: '模型🎤' });
    assert.deepEqual(native.patch(nativeStore, { extra: { second: false }, nullable: null, '键"名': [1, true] }),
      { encryptContent: true, theme: 'dark', voiceModel: '模型🎤', extra: { second: false }, nullable: null, '键"名': [1, true] });
    assert.equal(native.tryPatch(nativeStore, '{"encryptContent":false}'), null);
    assert.match(native.error(), /encryption mode/);
    assert.equal(native.tryOpen(dbPath, key, 0), null);
    assert.match(native.error(), /Encryption mode/);

    assertNoPlaintext(dbPath, Object.values(secrets));
    nodeStore = new SqliteSuiraStore(dbPath, { key });
    assert.deepEqual(nodeStore.getItem(text.id), text);
    assert.deepEqual(nodeStore.getItem(image.id), image);
    assert.equal(nodeStore.getSettings().theme, 'dark');
    assert.deepEqual(nodeStore.getSettings().extra, { second: false });
    assert.equal(nodeStore.getSettings().nullable, null);
    assert.equal(nodeStore.db.prepare('SELECT count(*) AS count FROM main.items_fts').get().count, 0);
    assert.equal(nodeStore.searchItems('clipboard').at(0)?.id, text.id);
    nodeStore.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    assertNoPlaintext(dbPath, Object.values(secrets), false);

    const fromNode = nodeStore.addItem({
      title: 'Node 标题 🐈', text: 'Node 内容“正文”👋\n第二行', kind: 'link',
      thumbnail: 'node-encrypted-thumbnail-49272',
      filePath: 'C:/fixture/node.md', source, parentIds: [text.id],
      meta: { tags: ['Node'], array: [null, 1, true] }
    });
    await nodeStore.updateSettings({ theme: 'light', panelCompact: true });
    assert.deepEqual(native.get(nativeStore, fromNode.id), fromNode);
    assert.deepEqual(native.list(nativeStore, 'link', 'NODE.MD'), [fromNode]);
    assert.equal(native.settings(nativeStore).theme, 'light');
    assert.equal(native.settings(nativeStore).panelCompact, true);
    assertNoPlaintext(dbPath, [...Object.values(secrets), fromNode.title, fromNode.text, fromNode.thumbnail]);

    assert.equal(native.tryOpen(dbPath, generateKey(), 1), null);
    assert.match(native.error(), /key does not match/i);
    assert.equal(native.tryOpen(dbPath, null, 1), null);
    assert.match(native.error(), /key is unavailable/i);

    const stale = nodeStore.addItem({ text: '这条快照写入必须失败' });
    assert.equal(native.togglePin(nativeStore, text.id), 0, native.error());
    assert.equal(native.remove(nativeStore, image.id), 1, native.error());
    assert.equal(native.remove(nativeStore, image.id), 0, native.error());
    assert.equal(native.get(nativeStore, image.id), null);
    assert.equal(native.togglePin(nativeStore, image.id), -1);
    assert.equal(native.error(), '');
    await assert.rejects(nodeStore.save(), /数据库已被另一实例修改/);
    nodeStore.load();
    assert.equal(nodeStore.getItem(stale.id), null);
    assert.equal(nodeStore.getItem(image.id), null);
    assert.equal(nodeStore.getItem(text.id).pinned, false);
    await nodeStore.save();
    console.log('Encrypted SQLite/WAL C++ ↔ Node passed (0 plaintext matches in DB/WAL)');
  } finally {
    try {
      if (nodeStore) await nodeStore.dispose();
    } finally {
      native.close(nativeStore);
    }
  }
}

async function verifyPlainDatabase(native, directory) {
  const dbPath = path.join(directory, 'plain', 'suira.db');
  const nodeStore = new SqliteSuiraStore(dbPath);
  let store;
  try {
    await nodeStore.updateSettings({ encryptContent: false });
    store = native.open(dbPath, null, 0);
    const item = native.addImage(store, 'Plain FTS fixture', 'C:/fixture/plain.png', { tags: ['willow'] }, {});
    const pngBytes = pngFixture();
    const defaultScreenshot = native.addPng(store, 'Native screenshot fixture', pngBytes,
      { type: 'capture', acquisitionMethod: 'test-fixture' });
    assert.equal(defaultScreenshot.kind, 'image');
    assert.deepEqual(defaultScreenshot.meta, { width: 2, height: 2 });
    assert.equal(path.resolve(defaultScreenshot.filePath),
      path.resolve(path.dirname(dbPath), 'images', path.basename(defaultScreenshot.filePath)));
    assert.deepEqual(fs.readFileSync(defaultScreenshot.filePath), pngBytes);
    nodeStore.load();
    assert.deepEqual(nodeStore.getItem(defaultScreenshot.id), defaultScreenshot);

    const customImageDir = path.join(directory, '自定义截图目录');
    fs.mkdirSync(customImageDir, { recursive: true });
    await nodeStore.updateSettings({ imageStorageDir: customImageDir });
    const customScreenshot = native.addPng(store, 'Configured image directory fixture', pngBytes);
    assert.equal(path.resolve(customScreenshot.filePath),
      path.resolve(customImageDir, path.basename(customScreenshot.filePath)));
    assert.deepEqual(fs.readFileSync(customScreenshot.filePath), pngBytes);
    const filesBeforeInvalid = fs.readdirSync(customImageDir).length;
    assert.equal(native.tryAddPng(store, 'Invalid PNG', Buffer.from('not a png')), null);
    assert.match(native.error(), /supported PNG/i);
    assert.equal(fs.readdirSync(customImageDir).length, filesBeforeInvalid);
    nodeStore.load();
    assert.deepEqual(nodeStore.getItem(customScreenshot.id), customScreenshot);
    nodeStore.load();
    assert.deepEqual(nodeStore.searchItems('willow'), [item]);
    assert.equal(native.remove(store, item.id), 1, native.error());
    nodeStore.load();
    assert.deepEqual(nodeStore.searchItems('willow'), []);
  } finally {
    if (store) native.close(store);
    await nodeStore.dispose();
  }
  console.log('Unencrypted SQLite persistent FTS add/remove passed');
}

async function verifyEmptyEncryptedNodeDatabase(native, key, directory) {
  const dbPath = path.join(directory, 'empty-encrypted-node', 'suira.db');
  const nodeStore = new SqliteSuiraStore(dbPath, { key });
  try {
    await nodeStore.updateSettings({ theme: 'dark' });
  } finally {
    await nodeStore.dispose();
  }

  const nativeStore = native.open(dbPath, key, 1);
  try {
    assert.equal(native.count(nativeStore), 0);
  } finally {
    native.close(nativeStore);
  }
  assert.equal(native.tryOpen(dbPath, generateKey(), 1), null);
  assert.match(native.error(), /key does not match/i);
  console.log('Empty Node-created encrypted libraries open with their selected key and pin a verifier');
}

async function verifyNodeCreatedEncryptedRows(native, key, directory) {
  const dbPath = path.join(directory, 'encrypted-node-rows', 'suira.db');
  const nodeStore = new SqliteSuiraStore(dbPath, { key });
  let expected;
  try {
    expected = nodeStore.addItem({ title: 'Node-side fixture', text: 'Encrypted Node-side body', kind: 'text' });
    await nodeStore.save();
  } finally {
    await nodeStore.dispose();
  }

  const nativeStore = native.open(dbPath, key, 1);
  try {
    assert.deepEqual(native.get(nativeStore, expected.id), expected);
  } finally {
    native.close(nativeStore);
  }
  assert.equal(native.tryOpen(dbPath, generateKey(), 1), null);
  assert.match(native.error(), /key does not match/i);
  console.log('Native startup authenticates and reads existing Node-encrypted rows before writes');
}

function measureWrites(native, key, directory) {
  const dbPath = path.join(directory, 'benchmark', 'suira.db');
  const store = native.open(dbPath, key);
  try {
    const writes = 500;
    const start = performance.now();
    for (let i = 0; i < writes; i++) {
      native.addText(store, `剪贴板 ${i}`, `随序原生加密写入 📝 ${i}`);
    }
    const elapsed = performance.now() - start;
    assert.equal(native.count(store), writes);
    console.log(`${writes} incremental encrypted writes: ${elapsed.toFixed(3)} ms total, ${(elapsed / writes).toFixed(6)} ms/write (including C ABI and JSON decode)`);
  } finally {
    native.close(store);
  }
}

async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    console.log('原生存储测试需要 Windows x64');
    return;
  }
  const tempRoot = fs.realpathSync(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(tempRoot, 'suira-native-store-'));
  assert.equal(path.dirname(directory), tempRoot);
  let library;
  try {
    const koffi = require('koffi');
    library = koffi.load(buildDll(directory));
    const native = bindDll(library, koffi);
    const key = await verifyDpapi(native, directory);
    verifyWorkspaceKeyProtection(native, directory);
    verifyCrypto(native, key);
    await verifyDatabase(native, key, directory);
    await verifyEmptyEncryptedNodeDatabase(native, key, directory);
    await verifyNodeCreatedEncryptedRows(native, key, directory);
    await verifyPlainDatabase(native, directory);
    measureWrites(native, key, directory);
  } finally {
    if (library) library.unload();
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
