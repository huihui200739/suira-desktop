'use strict';

const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { SqliteSuiraStore, isSqliteAvailable } = require('../lib/sqlite-store');
const { createManagedImages, resolveStorageDirectory } = require('../lib/managed-images');
const { generateKey } = require('../lib/crypto-store');

async function run() {
  assert.equal(isSqliteAvailable(), true, 'SQLite is required for image storage persistence');
  const parent = await fsp.realpath(os.tmpdir());
  const root = await fsp.mkdtemp(path.join(parent, 'suira-image-storage-'));
  const captures = path.join(root, 'captures');
  const clipboard = path.join(root, 'clipboard-images');
  const custom = path.join(root, 'custom-images');
  const oldDirectory = path.join(root, 'legacy-images');
  const missing = path.join(root, 'missing-images');
  await Promise.all([captures, clipboard, custom, oldDirectory].map(directory => fsp.mkdir(directory)));
  const key = generateKey();
  const options = { managedImages: createManagedImages({ captures, clipboard, userDataDir: root, imageStorageDir: custom }), key };
  let store;
  try {
    const images = options.managedImages;
    const customFile = images.resolve('capture-2026-12-10T01-02-03-004Z.png');
    await fsp.writeFile(customFile, 'custom image');
    store = new SqliteSuiraStore(root, options);
    const item = store.addItem({
      id: 'custom-image', kind: 'image', title: '自定义目录图片', filePath: customFile,
      source: { type: 'screenshot', acquisitionMethod: 'screen-capture' }
    });
    await store.updateSettings({ imageStorageDir: custom });
    await store.save();
    await store.dispose();
    store = new SqliteSuiraStore(root, options);
    assert.equal(store.getSettings().imageStorageDir, custom);
    assert.equal(store.getItem(item.id).filePath, customFile);
    assert.equal(await fsp.readFile(customFile, 'utf8'), 'custom image');

    const legacyFile = path.join(oldDirectory, 'capture-2026-12-09T01-02-03-004Z.png');
    await fsp.writeFile(legacyFile, 'legacy image');
    const legacy = store.addItem({
      id: 'legacy-image', kind: 'image', title: '旧目录图片', filePath: legacyFile,
      source: { type: 'screenshot', acquisitionMethod: 'screen-capture' }
    });
    await store.save();
    await store.updateSettings({ imageStorageDir: custom });
    await store.save();
    await store.dispose();
    store = new SqliteSuiraStore(root, options);
    assert.equal(store.getItem(legacy.id).filePath, legacyFile);
    assert.equal(await fsp.readFile(legacyFile, 'utf8'), 'legacy image');

    const fallback = createManagedImages({ captures, clipboard, userDataDir: root, imageStorageDir: missing });
    assert.equal(fallback.storageDirectory, path.join(root, 'images'));
    assert.equal(resolveStorageDirectory({ userDataDir: root, imageStorageDir: '' }), path.join(root, 'images'));
    assert.throws(() => fallback.resolve('../outside.png'), /不能离开存储目录/);
    const fileInsteadOfDirectory = path.join(root, 'not-a-directory');
    await fsp.writeFile(fileInsteadOfDirectory, 'file');
    const rejected = createManagedImages({ captures, clipboard, userDataDir: root, imageStorageDir: fileInsteadOfDirectory });
    assert.equal(rejected.storageDirectory, path.join(root, 'images'));
    await store.dispose();
    store = null;

    const build = spawnSync(process.execPath, [path.join(__dirname, '..', 'tools', 'build-native.js'), '--target=host'], {
      cwd: path.join(__dirname, '..'), encoding: 'utf8', windowsHide: true, timeout: 120_000
    });
    if (process.platform === 'win32' && process.arch === 'x64') {
      assert.equal(build.status, 0, build.stderr || build.stdout);
      assert.match(build.stdout, /host: (?:built|up to date)/);
    }
    console.log('PASS image storage: custom directory, fallback, legacy paths, SQLite reopen, traversal rejection and native host build');
  } finally {
    if (store) await store.dispose().catch(() => {});
    assert.equal(path.dirname(path.resolve(root)), parent);
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
