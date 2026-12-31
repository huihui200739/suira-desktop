'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { test } = require('node:test');
const { SuiraStore } = require('../lib/store');
const { SqliteSuiraStore, isSqliteAvailable } = require('../lib/sqlite-store');
const { decryptItem, decryptTask, decryptText, encryptItem, encryptText, generateKey } = require('../lib/crypto-store');
const { createManagedImages } = require('../lib/managed-images');

const KEY = generateKey();
const CODEC = {
  isReady: () => true,
  encode: item => encryptItem(KEY, item),
  decode: item => decryptItem(KEY, item),
  encodeTask: task => ({
    ...task,
    ...(task.title ? { title: encryptText(KEY, task.title, `${task.id}:title`) } : {}),
    ...(task.snapshot ? { snapshot: encryptText(KEY, JSON.stringify(task.snapshot), `${task.id}:snapshot`) } : {})
  }),
  decodeTask: task => decryptTask(KEY, task)
};
const OPTIONS = { codec: CODEC, getEncryptionKey: () => KEY };

async function fixture(t) {
  const parent = await fs.realpath(os.tmpdir());
  const directory = await fs.mkdtemp(path.join(parent, 'suira-sqlite-'));
  assert.equal(path.dirname(directory), parent);
  t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  return directory;
}

async function assertNoPlaintext(dbPath, ...secrets) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const bytes = await fs.readFile(dbPath + suffix).catch(error => {
      if (suffix && error.code === 'ENOENT') return null;
      throw error;
    });
    if (!bytes) continue;
    for (const secret of secrets) assert.equal(bytes.includes(Buffer.from(secret)), false, `${suffix || '.db'} contains a secret`);
  }
}

async function populate(store) {
  const item = store.addItem({ id: 'first-item', kind: 'text', title: 'Roadmap', text: 'résumé planning', filePath: 'fixture.md',
    thumbnail: 'thumbnail', source: { type: 'clipboard', appName: 'Writer', confidence: 'unknown' },
    parentIds: ['parent'], meta: { tags: ['Plan', 'PLAN', '中文'], recordId: 'fixture-record', shelfTitle: 'legacy' } });
  const link = store.addItem({ id: 'link-item', kind: 'link', text: 'https://example.org/', meta: { workspace: 'calendar' } });
  const task = store.createTask('Planning');
  store.addItemToTask(task.id, item.id);
  store.addItemToTask(task.id, link.id);
  store.updateTask(task.id, { recipeId: 'entry', progress: 'working', snapshot: { capturedAt: 123, suspended: true, urls: ['https://example.org/'] } });
  const note = store.createNote({ id: 'first-note', text: 'plain first line', pinned: true });
  store.updateNoteText(note.id, 'notes body', 'Custom note title', '<b>rich note content</b>');
  store.setNoteBounds(note.id, { x: 2, y: 3, width: 300, height: 250 });
  store.recordExecution({ id: 'first-exec', jobId: 'first-job', actionId: 'copy', inputIds: [item.id], outputIds: [link.id],
    status: 'done', startedAt: 50, finishedAt: 53, meta: { count: 1 } });
  await store.updateSettings({ theme: 'dark', maxItems: 2010, retentionDays: 90, shortcutClipboardBar: '', panelCompact: true });
  await store.updateIsland({ items: [{ id: 'island-item', path: 'fixture.txt' }], policy: 'move' });
  await store.setPanelConfiguration({ '2': { type: 'none' } }, { shortcutCapture: 'Alt+L' }, 5,
    [{ id: 'user.recipe-one', title: 'Copy', steps: [{ action: 'text.clean' }] }], { panelGuideSeen: true });
  await store.mutateRecipes((recipes, bindings) => {
    bindings['3'] = { type: 'none' };
    return { ok: true, count: recipes.length };
  });
  store.data.snippets = [{ id: 'snip', trigger: '/txt', body: 'sample snippet' }];
  store.data.colorHistory = [{ hex: '#ABCDEF', at: 50 }];
  store.data.settings.markdownFolders = ['notes'];
  store.recordAppLaunch('C:/Apps/Foo.exe');
  const subscription = await store.saveCalendarSub({ id: 'calendar', url: 'webcal://example.org/calendar.ics', name: '工作' });
  assert.equal(subscription.ok, true);
  await store.updateCalendarSub(subscription.subs[0].id, { name: '新日历' });
  store.setWindowState({ x: 15, y: 20, width: 650, height: 480, scaleFactor: 2, physicalWidth: 1300, physicalHeight: 960, maximized: true });
  await store.save();
  return { item, link, task, note };
}

test('旧任务升级后可独立装饰，改名、重启与重置不改变正文或活动顺序', async t => {
  let store;
  t.after(() => store?.dispose());
  const dir = await fixture(t);
  store = new SqliteSuiraStore(dir, OPTIONS);
  const first = store.createTask('早期任务');
  const note = store.createNote({text:'不要改动正文'}, {taskId:first.id});
  const other = store.createTask('其他任务');
  await store.save();
  const filename = store.dbPath;
  await store.dispose();
  // Recreate the shipped v1 table without the optional style column.
  const db = new (require('node:sqlite').DatabaseSync)(filename);
  try { db.exec('ALTER TABLE tasks DROP COLUMN folder_style_json'); }
  finally { db.close(); }
  store = new SqliteSuiraStore(dir, OPTIONS);
  const decorate = async (style, id = first.id) => {
    const handlers = new Map();
    require('../lib/task-ipc').registerTaskIpc({
      store, handle:(channel,fn) => handlers.set(channel,fn), onChange() {}
    });
    return handlers.get('tasks:decorate')(null, {id,style});
  };
  const style = { tone:'lake', sticker:'whale', finish:'stamp' };
  assert.equal((await decorate(style, 'absent')).ok,false);
  for (const invalid of [{tone:'bad'}, {sticker:'../foo'}, {finish:'__proto__'}, {sticker:['fox']}]) {
    assert.equal((await decorate({...style,...invalid})).ok,false);
  }
  assert.equal(store.getTask(first.id).folderStyle,undefined);
  assert.equal((await decorate({...style,html:'discard'})).ok,true);
  assert.equal(store.getTask(first.id).updatedAt,first.updatedAt);
  assert.equal(store.getTask(other.id).folderStyle,undefined);
  store.updateTask(first.id,{title:'工作集'});
  await store.save();
  await store.dispose();
  store = new SqliteSuiraStore(dir, OPTIONS);
  assert.deepEqual(store.getTask(first.id).folderStyle,style);
  assert.equal(store.getTask(first.id).title,'工作集');
  assert.equal(store.getNote(note.id).text,'不要改动正文');
  assert.equal((await decorate(null)).ok,true);
  await store.dispose();
  store = new SqliteSuiraStore(dir, OPTIONS);
  assert.equal(store.getTask(first.id).folderStyle,undefined);
  assert.deepEqual(store.getTask(first.id).itemIds,['note:' + note.id]);
});

test('多图说明按任务加密，保留原图引用，移除与还原时跟随图片', async t => {
  let store;
  t.after(() => store?.dispose());
  const dir = await fixture(t);
  store = new SqliteSuiraStore(dir, OPTIONS);
  const handlers = new Map();
  require('../lib/task-ipc').registerTaskIpc({
    handle: (name, fn) => handlers.set(name, fn), store, workspace:require('../lib/workspace').createWorkspace(store),
    onChange() {}, broadcast() {}, copyText() {}
  });
  const run = (name, payload) => handlers.get('tasks:' + name)(null, payload);
  const taskId = store.createTask('图册').id;
  const other = store.createTask('复用').id;
  const ids = ['位置','构图'].map(title => store.addItem({kind:'image',title}).id);
  const images = ids.map(imageId => ({imageId}));
  const text = '图册说明-私有-2026';
  assert.equal((await run('collect',{taskId,images:[...images,{imageId:'missing'}],text})).ok,false);
  assert.deepEqual(store.getTask(taskId).itemIds,[]);
  assert.ok((await run('collect',{taskId,images,text})).ok);
  assert.deepEqual(store.getTask(taskId).itemIds,ids);
  assert.equal(store.listNotes().length,0);
  assert.ok((await run('collect',{taskId:other,imageId:ids[0],text:'另一条说明'})).ok);
  const rows = await run('list');
  assert.equal(rows.find(row=>row.id===other).items[0].caption,'另一条说明');
  assert.deepEqual(rows.find(row=>row.id===taskId).items.map(i=>i.caption),[text,text]);
  assert.equal((await run('copy-text',{taskId,itemIds:[ids[0]]})).text,text);
  const doc = await run('compose',{taskId,itemIds:ids});
  assert.ok(store.getItem(doc.id).text.includes(text));
  await assertNoPlaintext(store.dbPath,text,'另一条说明');
  await store.dispose();
  store = new SqliteSuiraStore(dir, OPTIONS);
  assert.equal(store.getTask(taskId).imageCaptions[ids[0]],text);
  const removed = store.detachItem(ids[0]);
  assert.equal(store.getTask(other).imageCaptions,undefined);
  store.restoreDetachedItem(removed);
  assert.equal(store.getTask(other).imageCaptions[ids[0]],'另一条说明');
  store.removeItemFromTask(taskId,ids[0]);
  assert.equal(store.getTask(taskId).imageCaptions[ids[0]],undefined);
});

test('任务按 ID 引用速记与文档，重启、编辑、移出和多选整理保持一致', async t => {
  let store;
  t.after(() => store?.dispose());
  const dir = await fixture(t);
  store = new SqliteSuiraStore(dir, OPTIONS);
  const workspace = require('../lib/workspace').createWorkspace(store);
  const handlers = new Map();
  require('../lib/task-ipc').registerTaskIpc({
    handle: (name, fn) => handlers.set(name, fn), store, workspace,
    onChange() {}, broadcast() {}, copyText() {}
  });
  const run = (name, payload) => handlers.get('tasks:' + name)(null, payload);
  assert.equal((await run('collect', {taskId:'foreign',text:'无效任务'})).ok, false);
  assert.equal((await run('collect', {taskId:'',text:'',image:'data:text/html;base64,Zg=='})).ok, false);
  assert.equal(store.data.tasks.length, 0);
  const loose = Array.from({length:200}, (_,i) => store.createNote({text:'保留 ' + i}));
  const { taskId } = await run('collect', {taskId:'',text:'我的想法'});
  assert.equal(store.listNotes().length,201);
  assert.ok(loose.every(n => store.getNote(n.id)));
  const note = store.getNote(store.getTask(taskId).itemIds[0].slice(5));
  const ref = 'note:' + note.id;
  assert.deepEqual(store.getTask(taskId).itemIds,[ref]);
  assert.equal(store.data.items.length,0);
  store.updateNoteText(note.id,'改过的想法');
  assert.equal((await run('list'))[0].items[0].text,'改过的想法');
  await run('collect', {taskId:'',text:'https://example.com'});
  assert.equal(store.data.tasks.length,1);
  const linkId = store.getTask(taskId).itemIds[1];
  assert.equal(store.getItem(linkId).kind,'link');
  assert.equal((await run('compose', {taskId,itemIds:['foreign']})).ok,false);
  const draft = await run('compose',{taskId,itemIds:[linkId,ref]});
  const item = store.getItem(draft.id);
  assert.ok(item.text.indexOf('改过的想法') < item.text.indexOf('https://example.com'));
  assert.deepEqual(item.meta.sourceNoteIds,[note.id]);
  workspace.save('markdown',{id:item.id,title:'独立文稿',text:'定稿'});
  await store.save();
  await store.dispose();
  store = new SqliteSuiraStore(dir, OPTIONS);
  assert.equal(store.listNotes().length,201);
  assert.deepEqual(store.getItem(item.id).meta.sourceNoteIds,[note.id]);
  assert.equal(store.listTasks()[0].items[0].text,'改过的想法');
  assert.equal(store.listTasks()[0].items.at(-1).text,'定稿');
  store.removeItemFromTask(taskId,ref);
  assert.equal(store.getNote(note.id).text,'改过的想法');
  store.addItemToTask(taskId,ref);
  store.deleteNote(note.id);
  assert.equal(store.listTasks()[0].items.length,2);
  assert.equal(store.getItem(item.id).text,'定稿');
});

test('兼容 SuiraStore 的读写、直接修改、排序、配置和撤销', async t => {
  const directory = await fixture(t);
  assert.equal(isSqliteAvailable(), true);
  let store = new SqliteSuiraStore(directory, OPTIONS);
  try {
    assert.ok(store instanceof SuiraStore);
    const { item, link, note, task } = await populate(store);
    assert.deepEqual(item.meta.tags, ['Plan', '中文']);
    assert.equal(Object.hasOwn(item.meta, 'shelfTitle'), false);
    assert.equal(store.findItemByRecordId('fixture-record'), item);
    assert.equal(store.listItems({ query: 'SUMÉ' })[0], item);
    assert.deepEqual(store.listItems({ excludeWorkspace: true, kinds: ['link'] }), []);
    assert.equal(store.searchItems('resume write')[0], item);
    assert.equal(store.searchItems('plan')[0], item);
    assert.equal(store.listTasks({ query: 'planning' })[0].items.length, 2);
    assert.equal(store.latestNote().id, note.id);
    const detached = store.detachItem(item.id);
    assert.deepEqual(detached.memberships, [{ taskId: task.id, index: 0 }]);
    assert.deepEqual(task.itemIds, [link.id]);
    await store.save();
    assert.equal(store.searchItems('resume').length, 0);
    assert.equal(store.restoreDetachedItem(detached), true);
    assert.equal(store.restoreDetachedItem(detached), false);
    assert.deepEqual(task.itemIds, [item.id, link.id]);
    const expired = store.addItem({ id: 'old', text: 'expired', createdAt: 1 });
    assert.equal(store.getItem(expired.id), null);
    const pinned = store.addItem({ id: 'pinned-old', text: 'still pinned', pinned: true, createdAt: 1 });
    assert.equal(store.prune().length, 0);
    assert.equal(store.getItem(pinned.id), pinned);

    store.updateItem(item.id, { text: 'edited body' });
    store.touchItem(item.id);
    item.pinned = true;
    item.meta.tags.push('new-tag');
    store.toggleNotePin(note.id);
    store.removeItemFromTask(task.id, link.id);
    store.recordExecution({ id: 'last-exec', status: 'failed', error: 'fixture error' });
    await store.save();
    const expected = JSON.parse(JSON.stringify(store.data));
    await store.dispose();
    store = new SqliteSuiraStore(directory, OPTIONS);
    assert.deepEqual(store.data, expected);
    assert.equal(store.getItem(item.id).pinned, true);
    assert.equal(store.searchItems('new tag')[0].id, item.id);
    assert.equal(store.searchItems('resume').length, 0);
    assert.equal(store.listExecutions(1)[0].id, 'last-exec');
    assert.equal(store.getNote(note.id).richText, '<b>rich note content</b>');
    assert.equal(store.getIsland().policy, 'move');
    assert.deepEqual(store.getPanelBindings(), { '2': { type: 'none' }, '3': { type: 'none' } });
    assert.equal(store.data.recipes[0].id, 'user.recipe-one');
    assert.equal(store.getSettings().shortcutClipboardBar, '');
    assert.equal(store.getAppUsage()['c:/apps/foo.exe'].count, 1);
    assert.equal(store.getWindowState().physicalWidth, 1300);
    assert.equal(store.deleteTask(task.id).id, task.id);
    assert.equal(store.deleteNote(note.id).id, note.id);
    assert.equal(store.removeItem(item.id).id, item.id);
    await store.removeCalendarSub(store.getCalendarSubs()[0].id);
    await store.dispose();
    store = new SqliteSuiraStore(directory, OPTIONS);
    assert.equal(store.getTask(task.id), null);
    assert.equal(store.getNote(note.id), null);
    assert.equal(store.getItem(item.id), null);
    assert.deepEqual(store.getCalendarSubs(), []);
    assert.deepEqual(store.searchItems('edited'), []);
  } finally {
    await store.dispose();
  }
});

test('启动台旧布局只整理一次，手动拖动后重启仍保留顺序和文件夹', async t => {
  const directory = await fixture(t);
  const folder = {name:'工作',paths:['Excel.lnk','Word.lnk']};
  const manual = ['Git Bash.lnk',folder,'微信.lnk'];
  let store = new SqliteSuiraStore(directory, OPTIONS);
  try {
    store.data.launcherLayout = manual;
    await store.save();
    await store.dispose();
    store = new SqliteSuiraStore(directory, OPTIONS);
    assert.equal(store.needsLauncherSort(),true);
    await store.setLauncherLayout([folder,'微信.lnk','Git Bash.lnk']);
    await store.setLauncherLayout(manual);
    await store.dispose();
    store = new SqliteSuiraStore(directory, OPTIONS);
    assert.equal(store.needsLauncherSort(),false);
    assert.deepEqual(store.getLauncherLayout(),manual);
  } finally { await store.dispose(); }
});

test('旧数据库升级后按图片独立保存批注，校验越界和过期写入，落盘加密', async t => {
  const directory = await fixture(t);
  let store = new SqliteSuiraStore(directory, OPTIONS);
  const handlers = {};
  const register = () => require('../lib/content-ipc').registerContentIpc({
    store, handle: (key, fn) => { handlers[key] = fn; }, broadcast() {}
  });
  const note = { x: .1, y: .2, w: .5, h: .1, text: 'PRIVATE_PIXEL_NOTE_873451' };
  try {
    const item = store.addItem({ kind: 'image', title: '截图' });
    const other = store.addItem({ kind: 'image', title: '另一张图' });
    const text = store.addItem({ kind: 'text', text: '文字' });
    await store.save();
    store.db.exec('ALTER TABLE items DROP COLUMN image_notes');
    await store.dispose();
    store = new SqliteSuiraStore(directory, OPTIONS);
    register();
    const write = (notes, previous = '', id = item.id) => handlers['content:set-image-notes']({}, { id, notes, previous });
    for (const bad of [{ intent: 'unknown' }, { x: NaN }, { w: 1 }, { h: 0 }, { y: -1 }, { text: ' ' }, { text: 'a'.repeat(501) }]) {
      assert.equal((await write([{ ...note, ...bad }])).ok, false);
    }
    assert.equal((await write(Array(61).fill(note))).ok, false);
    assert.equal((await write([note], '', text.id)).ok, false);
    const entries = [note, { ...note, intent: 'question' }];
    const result = await write(entries);
    assert.ok(result.ok);
    assert.equal((await write([])).ok, false);
    await assertNoPlaintext(store.dbPath, note.text);
    await store.dispose();
    store = new SqliteSuiraStore(directory, OPTIONS);
    register();
    assert.deepEqual(JSON.parse(store.getItem(item.id).imageNotes), entries);
    assert.ok(!store.getItem(other.id).imageNotes);
    assert.ok((await write([], result.imageNotes)).ok);
    assert.equal(store.getItem(item.id).imageNotes, '');
  } finally { await store.dispose(); }
});

test('加密内容只进入内存 FTS，数据库、WAL 和共享内存没有明文', async t => {
  const directory = await fixture(t);
  const secret = 'TOP_SECRET_CLIPBOARD_TOKEN_98765';
  const title = 'SECRET_DISPLAY_TITLE_546829';
  const plainBeforeSwitch = 'LEGACY_PLAINTEXT_620401';
  let store = new SqliteSuiraStore(directory, OPTIONS);
  try {
    const item = store.addItem({ id: 'encrypted', title, text: secret, meta: { nested: { content: secret } },
      source: { appName: title, windowTitle: secret } });
    await store.save();
    assert.equal(store.db.prepare('SELECT count(*) AS count FROM main.items_fts').get().count, 0);
    assert.equal(store.db.prepare('SELECT count(*) AS count FROM temp.items_fts').get().count, 1);
    assert.equal(decryptText(KEY, JSON.parse(store.db.prepare('SELECT text FROM items WHERE id = ?').get(item.id).text), `${item.id}:text`), secret);
    assert.ok((await fs.stat(store.dbPath + '-wal')).size > 0);
    assert.ok((await fs.stat(store.dbPath + '-shm')).size > 0);
    await assertNoPlaintext(store.dbPath, secret, title);
    store.db.exec('PRAGMA main.wal_checkpoint(TRUNCATE)');
    await assertNoPlaintext(store.dbPath, secret, title);
    await store.dispose();
    store = new SqliteSuiraStore(directory, OPTIONS);
    assert.equal(store.getItem(item.id).text, secret);
    assert.equal(store.getItem(item.id).title, title);
    assert.equal(store.searchItems('CLIPBOARD TOKEN')[0].id, item.id);
    await store.updateSettings({ encryptContent: false });
    assert.equal(store.db.prepare('SELECT count(*) AS count FROM main.items_fts').get().count, 1);
    store.addItem({ id: 'plain', title: plainBeforeSwitch, text: plainBeforeSwitch });
    const deleted = store.addItem({ id: 'deleted', text: 'OLD_DELETED_PLAINTEXT_25190' });
    await store.save();
    store.removeItem(deleted.id);
    await store.save();
    assert.equal(store.searchItems('legacy plaintext')[0].id, 'plain');
    await store.updateSettings({ encryptContent: true });
    assert.equal(store.db.prepare('PRAGMA main.journal_mode').get().journal_mode, 'wal');
    assert.equal(store.db.prepare('SELECT count(*) AS count FROM main.items_fts').get().count, 0);
    assert.equal(store.searchItems('legacy plaintext')[0].id, 'plain');
    await assertNoPlaintext(store.dbPath, secret, title, plainBeforeSwitch, 'OLD_DELETED_PLAINTEXT_25190');
  } finally {
    await store.dispose();
  }
  t.diagnostic('WAL 截断前后均扫描了 SQLite 主文件及存在的 WAL、SHM 和回滚日志');
});

test('旧 JSON 原子迁移，逐字段匹配，原文件保持原样', async t => {
  const directory = await fixture(t);
  const jsonPath = path.join(directory, 'suira-data.json');
  const legacy = new SuiraStore(jsonPath, OPTIONS);
  await populate(legacy);
  await legacy.dispose();
  const original = await fs.readFile(jsonPath);
  const expected = new SuiraStore(jsonPath, { codec: CODEC }).data;
  const wrongKey = Buffer.alloc(32, 7);
  assert.throws(() => new SqliteSuiraStore(jsonPath, { key: wrongKey }), /无法读取本地数据/);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(directory, 'suira.db'));
  try {
    assert.equal(db.prepare('SELECT count(*) AS count FROM items').get().count, 0);
    assert.equal(db.prepare("SELECT value FROM kv_meta WHERE key = 'migrated_from_json'").get(), undefined);
  } finally {
    db.close();
  }
  let store = new SqliteSuiraStore(jsonPath, OPTIONS);
  try {
    assert.deepEqual(store.data, expected);
    assert.deepEqual(await fs.readFile(jsonPath), original);
    assert.equal(store.db.prepare("SELECT value FROM kv_meta WHERE key = 'migrated_from_json'").get().value, jsonPath);
    assert.equal(store.migrateFromJson(jsonPath), false);
    await assertNoPlaintext(store.dbPath, 'résumé planning', 'Custom note title', 'rich note content');
    await store.dispose();
    await fs.writeFile(jsonPath, 'invalid JSON after successful migration');
    store = new SqliteSuiraStore(jsonPath, OPTIONS);
    assert.deepEqual(store.data, expected);
  } finally {
    await store.dispose();
  }
});

test('托管图片保留共享引用、撤销持有和重启后回收', async t => {
  const directory = await fixture(t);
  const captures = path.join(directory, 'captures');
  await fs.mkdir(captures);
  const managedImages = createManagedImages({ captures, clipboard: path.join(directory, 'clipboard-images') });
  const name = 'capture-2026-01-01T01-02-03-004Z.png';
  const filePath = path.join(captures, name);
  const externalPath = path.join(directory, name);
  const source = { acquisitionMethod: 'screen-capture' };
  await fs.writeFile(filePath, 'managed');
  await fs.writeFile(externalPath, 'external');
  let store = new SqliteSuiraStore(directory, { ...OPTIONS, managedImages });
  try {
    const first = store.addItem({ kind: 'image', filePath, source, thumbnail: 'discard on disk' });
    const second = store.addItem({ kind: 'image', filePath, source });
    const external = store.addItem({ kind: 'image', filePath: externalPath, source });
    await store.save();
    assert.equal(store.db.prepare('SELECT thumbnail FROM items WHERE id = ?').get(first.id).thumbnail, '');
    store.removeItem(first.id);
    await store.save();
    assert.equal(await fs.readFile(filePath, 'utf8'), 'managed');
    const detached = store.detachItem(second.id);
    const release = store.holdImage(detached.item);
    store.removeItem(external.id);
    await store.save();
    assert.equal(store.hasPendingImageCleanup(), true);
    assert.equal(await fs.readFile(filePath, 'utf8'), 'managed');
    store.restoreDetachedItem(detached);
    release();
    await store.save();
    assert.equal(store.hasPendingImageCleanup(), false);
    store.holdImage(store.removeItem(second.id));
    await store.save();
    await store.dispose();
    store = new SqliteSuiraStore(directory, { ...OPTIONS, managedImages });
    assert.equal(store.hasPendingImageCleanup(), true);
    await store.save();
    assert.equal(store.hasPendingImageCleanup(), false);
    await assert.rejects(fs.stat(filePath), { code: 'ENOENT' });
    assert.equal(await fs.readFile(externalPath, 'utf8'), 'external');
  } finally {
    await store.dispose();
  }
});

test('进程未关闭连接时保留提交，回滚未提交的 WAL 变更', async t => {
  const directory = await fixture(t);
  const child = spawnSync(process.execPath, ['-e', `
    const { SqliteSuiraStore } = require(process.argv[1]);
    (async () => {
      const store = new SqliteSuiraStore(process.argv[2], { key: Buffer.alloc(32, 9) });
      store.addItem({ id: 'committed', text: 'survives sudden exit' });
      await store.save();
      store.db.exec("PRAGMA cache_size = 5; BEGIN IMMEDIATE; UPDATE items SET title = hex(randomblob(500000)) WHERE id = 'committed'");
      process.exit(27);
    })().catch(error => { console.error(error); process.exit(1); });
  `, require.resolve('../lib/sqlite-store'), directory], { encoding: 'utf8', timeout: 15000 });
  assert.equal(child.status, 27, child.error?.message || child.stderr);
  assert.ok((await fs.stat(path.join(directory, 'suira.db-wal'))).size > 0);
  const store = new SqliteSuiraStore(directory, { key: Buffer.alloc(32, 9) });
  try {
    assert.equal(store.getItem('committed').text, 'survives sudden exit');
    assert.equal(store.getItem('committed').title, '文字');
    assert.equal(store.searchItems('sudden')[0].id, 'committed');
    assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal((await fs.readdir(directory)).some(name => name.endsWith('.tmp')), false);
  } finally {
    await store.dispose();
  }
});

test('事务失败可重试，旧实例无法覆盖已提交的新设置', async t => {
  const directory = await fixture(t);
  const store = new SqliteSuiraStore(directory, OPTIONS);
  let stale;
  try {
    const item = store.addItem({ id: 'rollback', title: 'original', text: 'stable body' });
    await store.save();
    stale = new SqliteSuiraStore(directory, OPTIONS);
    const oldText = store.db.prepare('SELECT text FROM items WHERE id = ?').get(item.id).text;
    store.db.exec("CREATE TRIGGER reject_updates BEFORE UPDATE ON items BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
    store.updateItem(item.id, { title: 'revised' });
    await assert.rejects(store.save(), /fixture failure/);
    assert.equal(store.searchItems('original')[0].id, item.id);
    assert.equal(store.searchItems('revised').length, 0);
    store.db.exec('DROP TRIGGER reject_updates');
    await store.save();
    assert.equal(store.searchItems('revised')[0].id, item.id);
    assert.equal(store.db.prepare('SELECT text FROM items WHERE id = ?').get(item.id).text, oldText);
    await assert.rejects(stale.updateSettings({ encryptContent: false }), /另一实例/);
    assert.equal(stale.getSettings().encryptContent, true);
    stale.load();
    assert.equal(stale.getItem(item.id).title, 'revised');
  } finally {
    await stale?.dispose().catch(() => {});
    await store.dispose();
  }
});

test('2000 条记录后，100 次加密增量写入只写各自的新条目', async t => {
  const directory = await fixture(t);
  const json = new SuiraStore(path.join(directory, 'benchmark.json'), OPTIONS);
  const sqlite = new SqliteSuiraStore(path.join(directory, 'sqlite'), OPTIONS);
  const initial = 2000;
  const writes = 100;
  const payload = index => ({ id: `benchmark-${index}`, title: `Clipboard ${index}`,
    text: `Clipboard fixture ${index}: ${'repeated café and 中文 content. '.repeat(5)}` });
  async function seed(store) {
    store.data.settings.maxItems = initial + writes;
    for (let index = 0; index < initial; index++) store.addItem(payload(index));
    await store.save();
  }
  async function measure(store) {
    const start = performance.now();
    for (let index = initial; index < initial + writes; index++) {
      store.addItem(payload(index));
      await store.save();
    }
    return (performance.now() - start) / writes;
  }
  try {
    await seed(sqlite);
    await seed(json);
    sqlite.db.exec(`
      CREATE TEMP TABLE item_writes(op TEXT);
      CREATE TEMP TRIGGER count_inserts AFTER INSERT ON main.items BEGIN INSERT INTO item_writes VALUES ('insert'); END;
      CREATE TEMP TRIGGER count_updates AFTER UPDATE ON main.items BEGIN INSERT INTO item_writes VALUES ('update'); END;
      CREATE TEMP TRIGGER count_deletes AFTER DELETE ON main.items BEGIN INSERT INTO item_writes VALUES ('delete'); END;
    `);
    const sqliteAvgMs = await measure(sqlite);
    const jsonAvgMs = await measure(json);
    const speedup = jsonAvgMs / sqliteAvgMs;
    const counts = sqlite.db.prepare('SELECT op, count(*) AS count FROM item_writes GROUP BY op').all();
    assert.deepEqual(counts.map(row => ({ ...row })), [{ op: 'insert', count: writes }]);
    assert.equal(sqlite.data.items.length, initial + writes);
    assert.ok(sqliteAvgMs < jsonAvgMs);
    t.diagnostic(`jsonAvgMs=${jsonAvgMs.toFixed(4)} sqliteAvgMs=${sqliteAvgMs.toFixed(4)} speedup=${speedup.toFixed(2)}x`);
  } finally {
    await sqlite.dispose();
    await json.dispose();
  }
});
