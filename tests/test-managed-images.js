'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { SuiraStore } = require('../lib/store');
const { createManagedImages, migrateManagedImages, resolveStorageDirectory, verifyWritableDirectory } = require('../lib/managed-images');
const { createRemovalUndo } = require('../lib/removal-undo');

async function run() {
  const owner = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(owner, 'suira-reclaim-'));
  try {
    const captures = path.join(root, 'captures');
    const clipboard = path.join(root, 'clipboard-images');
    const dataPath = path.join(root, 'suira-data.json');
    await fs.mkdir(captures);
    await fs.mkdir(clipboard);
    const source = { type: 'screenshot', acquisitionMethod: 'screen-capture' };
    const filePath = path.join(captures, 'capture-2026-01-01T01-02-03-004Z.png');
    const external = path.join(root, path.basename(filePath));
    await fs.writeFile(filePath, 'managed');
    await fs.writeFile(external, 'external');
    const open = () => new SuiraStore(dataPath, { managedImages: createManagedImages({ captures, clipboard }) });
    let store = open();
    const a = store.addItem({ kind: 'image', filePath, source });
    const b = store.addItem({ kind: 'image', filePath, source: { acquisitionMethod: 'clipboard-image-update' }, managedFileMethod: 'screen-capture' });
    const c = store.addItem({ kind: 'image', filePath: external, source });
    await store.save();
    store.removeItem(a.id);
    await store.save();
    assert.equal(await fs.readFile(filePath, 'utf8'), 'managed', 'Shared reference is retained');
    const pending = store.detachItem(b.id);
    const release = store.holdImage(pending.item);
    store.removeItem(c.id);
    await store.save();
    assert.equal(await fs.readFile(filePath, 'utf8'), 'managed', 'Undo owns a reference');
    assert.deepEqual(JSON.parse(await fs.readFile(dataPath, 'utf8')).pendingImageCleanup.map(item => item.id), [b.id]);
    assert.equal(store.restoreDetachedItem(pending), true);
    release();
    await store.save();
    assert.equal(await fs.readFile(filePath, 'utf8'), 'managed', 'Undo restores the record before releasing the file');

    store = open();
    const detached = store.detachItem(b.id);
    store.holdImage(detached.item);
    await store.save();
    store = open();
    await store.save();
    await assert.rejects(fs.stat(filePath), { code: 'ENOENT' });
    assert.equal(await fs.readFile(external, 'utf8'), 'external');

    await fs.writeFile(filePath, 'expired');
    const expired = store.addItem({ kind: 'image', filePath, source, createdAt: 1 });
    const rename = fs.rename;
    try {
      fs.rename = async () => { throw Object.assign(new Error('fixture write failure'), { code: 'EIO' }); };
      await assert.rejects(store.save(), /fixture write failure/);
    } finally { fs.rename = rename; }
    assert.equal(store.getItem(expired.id), null, 'Retention prunes the metadata');
    assert.equal(await fs.readFile(filePath, 'utf8'), 'expired', 'Failed metadata write must leave image intact');
    assert.ok(!(await fs.readdir(root)).some(name => name.endsWith('.tmp')));
    await store.save();
    await assert.rejects(fs.stat(filePath), { code: 'ENOENT' });

    await fs.writeFile(filePath, 'undo queue image');
    const queued = store.addItem({ kind: 'image', filePath, source });
    const task = store.createTask('Image task');
    store.addItemToTask(task.id, queued.id);
    let changes = 0;
    const saveErrors = [];
    const undo = createRemovalUndo({ store, onChange: () => changes++, onSaveError: error => saveErrors.push(error) });
    const sender = {};
    const first = await undo.remove(sender, queued.id);
    assert.equal(first.taskCount, 1);
    assert.equal((await undo.undo({}, first.token)).expired, true, 'Tokens are scoped to the originating window');
    assert.equal(await fs.readFile(filePath, 'utf8'), 'undo queue image');
    assert.deepEqual(await undo.undo(sender, first.token), { ok: true });
    assert.deepEqual(store.getTask(task.id).itemIds, [queued.id]);
    const evicted = await undo.remove(sender, queued.id);
    for (let index = 0; index < 10; index++) {
      const item = store.addItem({ kind: 'text', text: `queue ${index}` });
      assert.equal((await undo.remove(sender, item.id)).ok, true);
    }
    await store.save();
    assert.equal((await undo.undo(sender, evicted.token)).expired, true);
    await assert.rejects(fs.stat(filePath), { code: 'ENOENT' });
    assert.deepEqual(saveErrors, []);
    assert.equal(changes, 13);

    // Custom imageStorageDir resolution, real write probe & IPC registration guard
    const customDir = path.join(root, 'custom-images');
    await fs.mkdir(customDir);
    assert.equal(resolveStorageDirectory({ imageStorageDir: '', userDataDir: root }), path.join(root, 'images'));
    assert.equal(resolveStorageDirectory({ imageStorageDir: customDir, userDataDir: root }), customDir);
    assert.equal(resolveStorageDirectory({ imageStorageDir: path.join(root, 'missing-dir'), userDataDir: root }), path.join(root, 'images'));
    const probeOk = await verifyWritableDirectory(customDir);
    assert.equal(probeOk.ok, true);
    assert.equal(probeOk.dir, customDir);
    assert.deepEqual(await fs.readdir(customDir), [], 'Write probe must clean up its temporary file');
    const createdDir = path.join(root, 'created-images');
    const probeCreate = await verifyWritableDirectory(createdDir, { createIfMissing: true });
    assert.equal(probeCreate.ok, true);
    assert.equal((await fs.stat(createdDir)).isDirectory(), true);
    assert.equal((await verifyWritableDirectory(path.join(root, 'not-created'))).ok, false);
    assert.equal((await verifyWritableDirectory(external)).ok, false);
    assert.equal((await verifyWritableDirectory('relative/dir')).ok, false);
    const mainSrc = await fs.readFile(path.join(__dirname, '..', 'main.js'), 'utf8');
    assert.ok(mainSrc.includes("windowIpc.handle('settings:pick-image-dir'"), 'main.js must register settings:pick-image-dir');
    assert.ok(mainSrc.includes("windowIpc.handle('settings:open-image-dir'"), 'main.js must register settings:open-image-dir');
    assert.ok(mainSrc.includes('migrateManagedImages') && mainSrc.includes('migration: committed.migration'), 'directory IPC returns a migration summary after its transaction');

    const migrationRoot = path.join(root, 'migration');
    const oldCaptures = path.join(migrationRoot, 'captures');
    const oldClipboard = path.join(migrationRoot, 'clipboard-images');
    const defaultImages = path.join(migrationRoot, 'images');
    const oldCustom = path.join(migrationRoot, 'old-custom');
    const newCustom = path.join(migrationRoot, 'new-custom');
    for (const dir of [oldCaptures, oldClipboard, defaultImages, oldCustom, newCustom]) await fs.mkdir(dir, { recursive: true });
    const createManager = configured => createManagedImages({
      captures: oldCaptures, clipboard: oldClipboard, imageStorageDir: configured, userDataDir: migrationRoot
    });
    const migrationStore = new SuiraStore(path.join(migrationRoot, 'store.json'), { managedImages: createManager('') });
    const capturePath = path.join(oldCaptures, 'capture-2026-02-03T04-05-06-007Z.png');
    const clipboardId = 'img-migrate-a1b2c3d4';
    const clipboardPath = path.join(oldClipboard, `${clipboardId}.jpg`);
    const unreferencedPath = path.join(oldCaptures, 'capture-2026-02-04T04-05-06-007Z.png');
    await fs.writeFile(capturePath, 'capture-bytes');
    await fs.writeFile(clipboardPath, 'clipboard-bytes');
    await fs.writeFile(unreferencedPath, 'orphan-bytes');
    const captureItem = migrationStore.addItem({ kind: 'image', filePath: capturePath, source: { type: 'screenshot' } });
    const clipboardItem = migrationStore.addItem({ id: clipboardId, kind: 'image', filePath: clipboardPath, source: { acquisitionMethod: 'clipboard-image-update' } });
    await migrationStore.save();
    const initialManager = migrationStore.managedImages;
    const nextManager = createManager(newCustom);
    const moved = await migrateManagedImages({
      store: migrationStore, targetDirectory: newCustom, settingValue: newCustom,
      owns: initialManager.owned, sourceRoots: initialManager.roots,
      isReferenced: initialManager.isReferenced, managedImages: nextManager
    });
    assert.equal(moved.moved, 2, 'each referenced image is counted once');
    assert.equal(migrationStore.getItem(captureItem.id).filePath, path.join(newCustom, path.basename(capturePath)));
    assert.equal(migrationStore.getItem(clipboardItem.id).filePath, path.join(newCustom, path.basename(clipboardPath)));
    assert.deepEqual(await fs.readFile(path.join(newCustom, path.basename(capturePath)), 'utf8'), 'capture-bytes');
    await assert.rejects(fs.stat(capturePath), { code: 'ENOENT' });
    assert.equal(await fs.readFile(unreferencedPath, 'utf8'), 'orphan-bytes', 'unreferenced managed files are left alone');
    assert.equal(migrationStore.getSettings().imageStorageDir, newCustom);
    assert.equal(migrationStore.managedImages, nextManager);
    assert.equal(nextManager.owned({ id: clipboardId, kind: 'image', filePath: path.join(newCustom, `${clipboardId} (2).jpg`) }), true, 'collision-renamed clipboard image remains managed for a later directory change');

    // Resetting from a custom directory migrates managed captures back to the default images folder.
    const customCapture = path.join(newCustom, 'capture-2026-03-04T05-06-07-008Z.png');
    await fs.writeFile(customCapture, 'custom-capture');
    const customItem = migrationStore.addItem({ kind: 'image', filePath: customCapture, source: { acquisitionMethod: 'screen-capture' } });
    await migrationStore.save();
    const beforeReset = createManager(newCustom);
    const resetManager = createManager('');
    const reset = await migrateManagedImages({
      store: migrationStore, targetDirectory: defaultImages, settingValue: '',
      owns: item => beforeReset.owned(item) || createManager('').owned(item),
      sourceRoots: [...beforeReset.roots, ...createManager('').roots],
      isReferenced: beforeReset.isReferenced, managedImages: resetManager
    });
    assert.equal(reset.moved, 3, 'reset also migrates the two files in the previous custom directory');
    assert.equal(migrationStore.getSettings().imageStorageDir, '');
    assert.equal(migrationStore.getItem(customItem.id).filePath, path.join(defaultImages, path.basename(customCapture)));
    await assert.rejects(fs.stat(customCapture), { code: 'ENOENT' });

    // Existing target names are never overwritten; the migrated file gets a safe suffix.
    const collisionSource = path.join(oldCaptures, 'capture-2026-04-05T06-07-08-009Z.png');
    await fs.writeFile(collisionSource, 'source-collision');
    await fs.writeFile(path.join(oldCustom, path.basename(collisionSource)), 'existing-destination');
    const collisionItem = migrationStore.addItem({ kind: 'image', filePath: collisionSource, source: { acquisitionMethod: 'screen-capture' } });
    await migrationStore.save();
    const collisionManager = createManager(oldCustom);
    const collision = await migrateManagedImages({
      store: migrationStore, targetDirectory: oldCustom, settingValue: oldCustom,
      owns: item => resetManager.owned(item), sourceRoots: resetManager.roots,
      isReferenced: resetManager.isReferenced, managedImages: collisionManager
    });
    const collisionTarget = path.join(oldCustom, 'capture-2026-04-05T06-07-08-009Z (2).png');
    assert.equal(collision.moved, 4, 'the next directory becomes the owner for prior default images too');
    assert.equal(migrationStore.getItem(collisionItem.id).filePath, collisionTarget);
    assert.equal(await fs.readFile(path.join(oldCustom, path.basename(collisionSource)), 'utf8'), 'existing-destination');
    assert.equal(await fs.readFile(collisionTarget, 'utf8'), 'source-collision');
    await assert.rejects(fs.stat(collisionSource), { code: 'ENOENT' });

    // A failed store commit restores all in-memory state and removes only newly copied files.
    const rollbackSource = path.join(oldCaptures, 'capture-2026-05-06T07-08-09-010Z.png');
    await fs.writeFile(rollbackSource, 'rollback-bytes');
    const rollbackItem = migrationStore.addItem({ kind: 'image', filePath: rollbackSource, source: { acquisitionMethod: 'screen-capture' } });
    await migrationStore.save();
    const rollbackManager = createManager(oldCustom);
    const previousSettings = migrationStore.data.settings;
    const previousManagedImages = migrationStore.managedImages;
    const sourcePathsBeforeCopyFailure = new Map(migrationStore.data.items.map(item => [item.id, item.filePath]));
    const copyFile = fs.copyFile;
    let copyAttempts = 0;
    try {
      fs.copyFile = async (...args) => {
        copyAttempts++;
        if (copyAttempts === 1) {
          migrationStore.data.settings = { ...migrationStore.data.settings, theme: 'dark' };
          await migrationStore.save();
        }
        if (copyAttempts === 2) {
          await fs.writeFile(args[1], 'partial-copy');
          throw Object.assign(new Error('injected copy failure'), { code: 'EIO' });
        }
        return copyFile(...args);
      };
      await assert.rejects(migrateManagedImages({
        store: migrationStore, targetDirectory: newCustom, settingValue: newCustom,
        owns: rollbackManager.owned, sourceRoots: rollbackManager.roots,
        isReferenced: rollbackManager.isReferenced, managedImages: createManager(newCustom)
      }), /injected copy failure/);
    } finally { fs.copyFile = copyFile; }
    assert.equal(copyAttempts, 2);
    assert.deepEqual(new Map(migrationStore.data.items.map(item => [item.id, item.filePath])), sourcePathsBeforeCopyFailure);
    assert.equal((await fs.readdir(newCustom)).length, 0, 'partial-copy rollback removes only files created in this attempt');
    assert.equal(await fs.readFile(rollbackSource, 'utf8'), 'rollback-bytes');
    const save = migrationStore.save.bind(migrationStore);
    let saveCalls=0;
    migrationStore.save = async () => {
      if (++saveCalls===1) return save();
      assert.equal(migrationStore.getSettings().imageStorageDir,newCustom);
      assert.equal(path.dirname(rollbackItem.filePath),newCustom);
      throw new Error('injected metadata commit failure');
    };
    await assert.rejects(migrateManagedImages({
      store: migrationStore, targetDirectory: newCustom, settingValue: newCustom,
      owns: rollbackManager.owned, sourceRoots: rollbackManager.roots,
      isReferenced: rollbackManager.isReferenced, managedImages: createManager(newCustom)
    }), /injected metadata commit failure/);
    migrationStore.save = save;
    assert.equal(migrationStore.getItem(rollbackItem.id).filePath, rollbackSource);
    assert.equal(migrationStore.data.settings.imageStorageDir, previousSettings.imageStorageDir);
    assert.equal(migrationStore.data.settings.theme, 'dark', 'rollback preserves unrelated settings changed during the copy phase');
    assert.equal(migrationStore.managedImages, previousManagedImages);
    assert.equal(await fs.readFile(rollbackSource, 'utf8'), 'rollback-bytes');
    assert.equal((await fs.readdir(newCustom)).length, 0, 'rollback removes files copied during the failed transaction');

    // External paths are not considered managed, even when the basename resembles a capture.
    const outside = path.join(root, 'external-managed-looking.png');
    await fs.writeFile(outside, 'external-bytes');
    const externalItem = migrationStore.addItem({ kind: 'image', filePath: outside, source: { acquisitionMethod: 'screen-capture' } });
    await migrationStore.save();
    const beforeExternal = createManager(oldCustom);
    const externalSummary = await migrateManagedImages({
      store: migrationStore, targetDirectory: newCustom, settingValue: newCustom,
      owns: beforeExternal.owned, sourceRoots: beforeExternal.roots,
      isReferenced: beforeExternal.isReferenced, managedImages: createManager(newCustom)
    });
    assert.ok(externalSummary.moved > 0, 'managed images migrate normally during the directory switch');
    assert.ok(externalSummary.skipped >= 1, 'the external record is explicitly skipped');
    assert.equal(migrationStore.getItem(externalItem.id).filePath, outside);
    assert.equal(await fs.readFile(outside, 'utf8'), 'external-bytes');
    // A concurrently removed record must not lose its original or leave an orphaned copy.
    const raceRoot = path.join(root, 'race');
    const racing = migrationStore.getItem(customItem.id);
    const oldPath = racing.filePath;
    const raceStore = {data:{items:[racing],settings:{}}, async save(){ this.data.items=[]; }};
    await assert.rejects(migrateManagedImages({
      store: raceStore,targetDirectory:raceRoot,owns:()=>true,sourceRoots:[newCustom]
    }), /图片记录在迁移期间发生变化/);
    assert.equal(await fs.readFile(oldPath,'utf8'),'custom-capture');
    assert.deepEqual(await fs.readdir(raceRoot),[]);

    // Exercise the real SQLite writer, including its encrypted record comparison and restart.
    const {openLibrary}=require('../lib/library-backup');
    const key=require('../lib/crypto-store').generateKey();
    const dbDir=path.join(root,'sqlite');
    await fs.mkdir(dbDir);
    const dataFile=path.join(dbDir,'suira-data.json');
    let db=openLibrary(dataFile,{key,managedImages:createManager(newCustom)});
    try {
      const record=db.addItem({kind:'image',filePath:oldPath,source:{acquisitionMethod:'screen-capture'}});
      const deleted=db.addItem({kind:'image',filePath:oldPath,source:{acquisitionMethod:'screen-capture'}});
      db.recycle.remember('items',db.detachItem(deleted.id).item);
      await db.save();
      const result=await migrateManagedImages({
        store:db,targetDirectory:raceRoot,owns:db.managedImages.owned,sourceRoots:[newCustom],
        isReferenced:file=>db.recycle.referencedFiles().includes(file),managedImages:createManager(raceRoot)
      });
      assert.equal(result.moved,1);
      assert.equal(await fs.readFile(oldPath,'utf8'),'custom-capture');
      await db.dispose();
      db=openLibrary(dataFile,{key,managedImages:createManager(raceRoot)});
      assert.equal(db.getSettings().imageStorageDir,raceRoot);
      assert.equal(db.getItem(record.id).filePath,path.join(raceRoot,path.basename(oldPath)));
      await db.recycle.change(db.recycle.list()[0].token);
      assert.equal(await fs.readFile(db.getItem(deleted.id).filePath,'utf8'),'custom-capture');
    } finally {await db.dispose();}
    console.log('PASS managed-image migration: referenced paths, reset, collision, rollback and external-path safety');
    console.log('PASS managed images: shared reference, restart, retention, failed commit, external original, window-scoped undo, queue eviction, write probe and custom storage directory');
  } finally {
    assert.equal(path.dirname(path.resolve(root)), owner);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
