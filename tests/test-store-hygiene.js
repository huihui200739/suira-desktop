'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { registerContentIpc } = require('../lib/content-ipc');
const { readImageFileDimensions } = require('../lib/image-dimensions');
const { SuiraStore } = require('../lib/store');

// Real 2 × 3 images covering the supported container headers.
const fixtures = {
  png: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAFElEQVR4nGOUNPJmYGBgYgADKAUAC0QAnCIV7VYAAAAASUVORK5CYII=',
  jpeg: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAADAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAABP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJYAeE//2Q==',
  vp8: 'UklGRjIAAABXRUJQVlA4ICYAAACQAQCdASoCAAMAAUAmJQBOl0AAjNAA/vmo78WxSG5nxC72MKAAAA==',
  vp8l: 'UklGRh4AAABXRUJQVlA4TBEAAAAvAYAAAAdQmWZ0qf+BiOh/AAA=',
  vp8x: 'UklGRlQAAABXRUJQVlA4WAoAAAAQAAAAAQAAAgAAQUxQSAcAAAAAlpaWlpaWAFZQOCAmAAAAkAEAnQEqAgADAAFAJiUATpdAAIzQAP75qO/FsUhuZ8Qu9jCgAAA=',
  gif: 'R0lGODdhAgADAIEAABkySwAAAAAAAAAAACwAAAAAAgADAAAIBgABCBwYEAA7',
  bmp: 'Qk1OAAAAAAAAADYAAAAoAAAAAgAAAAMAAAABABgAAAAAABgAAADEDgAAxA4AAAAAAAAAAAAASzIZSzIZAABLMhlLMhkAAEsyGUsyGQAA'
};

async function testDirectory(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'suira-hygiene-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

test('startup sweeps both temp-name formats after the owning process exits', async t => {
  const root = await testDirectory(t);
  const child = spawnSync(process.execPath, ['-e', ''], { timeout: 15000 });
  assert.equal(child.status, 0);
  assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
  const dataName = 'suira-data.json';
  const dataPath = path.join(root, dataName);
  const deadFiles = [`${dataName}.${child.pid}.tmp`, `${dataName}.${child.pid}.1.tmp`];
  const retained = [`${dataName}.${process.pid}.1.tmp`, `${dataName}.${process.ppid}.tmp`,
    `other.json.${child.pid}.tmp`, `${dataName}.other.tmp`];
  for (const name of [...deadFiles, ...retained]) await fs.writeFile(path.join(root, name), 'fixture');
  await fs.mkdir(path.join(root, `${dataName}.${child.pid}.2.tmp`));
  await fs.writeFile(dataPath, '{}');

  const startupSweep = Promise.withResolvers();
  class ObservedStore extends SuiraStore {
    sweepStaleTempFiles() {
      const sweep = super.sweepStaleTempFiles();
      sweep.then(startupSweep.resolve, startupSweep.reject);
      return sweep;
    }
  }
  new ObservedStore(dataPath);
  await nextTurn();
  await startupSweep.promise;
  assert.deepEqual((await fs.readdir(root)).sort(),
    [dataName, `${dataName}.${child.pid}.2.tmp`, ...retained].sort());
  assert.equal(await fs.readFile(dataPath, 'utf8'), '{}');
  await new SuiraStore(path.join(root, 'missing', dataName)).sweepStaleTempFiles();
});

test('temp sweep preserves inaccessible owners and skips locked files', async t => {
  const root = await testDirectory(t);
  const dataPath = path.join(root, 'suira-data.json');
  const denied = `${dataPath}.1.tmp`;
  const reusedOld = `${dataPath}.4.tmp`;
  const locked = `${dataPath}.2.tmp`;
  const orphan = `${dataPath}.3.tmp`;
  for (const file of [denied, reusedOld, locked, orphan]) await fs.writeFile(file, 'fixture');
  const old = new Date(Date.now() - 60_000);
  const ancient = new Date(Date.now() - 25 * 60 * 60 * 1000);
  await fs.utimes(denied, old, old);
  await fs.utimes(reusedOld, ancient, ancient);

  const kill = process.kill;
  const unlink = fs.unlink;
  process.kill = (pid, signal) => {
    if (signal !== 0 || pid < 1 || pid > 4) return kill(pid, signal);
    throw Object.assign(new Error('fixture PID probe'), { code: pid === 1 || pid === 4 ? 'EPERM' : 'ESRCH' });
  };
  fs.unlink = file => {
    if (file !== locked) return unlink(file);
    return Promise.reject(Object.assign(new Error('fixture unlink failure'), { code: 'EBUSY' }));
  };
  try {
    await SuiraStore.prototype.sweepStaleTempFiles.call({ dataPath });
    assert.deepEqual((await fs.readdir(root)).sort(), [path.basename(denied), path.basename(locked)]);
  } finally {
    process.kill = kill;
    fs.unlink = unlink;
  }
});

test('save coalesces queued writes and removes the failed snapshot temp file', async t => {
  const root = await testDirectory(t);
  const dataPath = path.join(root, 'suira-data.json');
  const store = new SuiraStore(dataPath);
  const first = store.addItem({ text: 'first' });
  await store.save();

  const rename = fs.rename;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const attempts = [];
  fs.rename = async (temp, target) => {
    if (target !== dataPath) return rename(temp, target);
    attempts.push(temp);
    if (attempts.length === 1) {
      entered.resolve();
      await release.promise;
      throw Object.assign(new Error('fixture rename failure'), { code: 'EIO' });
    }
    return rename(temp, target);
  };
  try {
    const failed = assert.rejects(store.save(), /fixture rename failure/);
    await entered.promise;
    const onDisk = JSON.parse(await fs.readFile(dataPath, 'utf8'));
    assert.deepEqual(onDisk.items.map(item => item.id), [first.id]);
    const second = store.addItem({ text: 'second' });
    const queued = store.save();
    const third = store.addItem({ text: 'third' });
    assert.equal(store.save(), queued);
    release.resolve();
    await Promise.all([failed, queued]);
    assert.equal(attempts.length, 2);
    assert.notEqual(attempts[0], attempts[1]);
    const saved = JSON.parse(await fs.readFile(dataPath, 'utf8'));
    assert.deepEqual(new Set(saved.items.map(item => item.id)), new Set([first.id, second.id, third.id]));
    assert.deepEqual(await fs.readdir(root), ['suira-data.json']);
  } finally {
    release.resolve();
    fs.rename = rename;
  }
});

test('image dimensions come from bounded headers across PNG, JPEG, WebP, GIF and BMP', async t => {
  const root = await testDirectory(t);
  for (const [format, base64] of Object.entries(fixtures)) {
    const filePath = path.join(root, format);
    const image = Buffer.from(base64, 'base64');
    await fs.writeFile(filePath, image);
    assert.deepEqual(await readImageFileDimensions(filePath), { width: 2, height: 3 }, format);
    await fs.writeFile(filePath, image.subarray(0, 12));
    assert.equal(await readImageFileDimensions(filePath), null, `truncated ${format}`);
  }
  const jpeg = Buffer.from(fixtures.jpeg, 'base64');
  const sof = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
  for (const marker of [0xc1, 0xc2]) {
    jpeg[sof + 1] = marker;
    await fs.writeFile(path.join(root, 'jpeg'), jpeg);
    assert.deepEqual(await readImageFileDimensions(path.join(root, 'jpeg')), { width: 2, height: 3 });
  }
  const appSegment = Buffer.alloc(65537);
  appSegment.set([0xff, 0xe1, 0xff, 0xff]);
  await fs.writeFile(path.join(root, 'large-jpeg'), Buffer.concat([jpeg.subarray(0, 2), appSegment, jpeg.subarray(2)]));
  assert.equal(await readImageFileDimensions(path.join(root, 'large-jpeg')), null);
  await fs.writeFile(path.join(root, 'invalid'), 'not an image');
  assert.equal(await readImageFileDimensions(path.join(root, 'invalid')), null);
  assert.equal(await readImageFileDimensions(path.join(root, 'missing')), null);
});

function listHandler(items, thumbnailFor, nativeImage) {
  const handlers = new Map();
  registerContentIpc({
    handle: (key, handler) => handlers.set(key, handler),
    store: { listItems: () => items, save: async () => {} },
    thumbnailFor,
    nativeImage
  });
  return handlers.get('content:list');
}

test('panel requests only the current context, leaving ordinary lists intact', () => {
  const now = Date.now();
  const image = {kind:'image',source:{type:'screenshot'},createdAt:now-1000};
  const items = [
    {source:{type:'clipboard'},createdAt:now,meta:{workspace:true}},
    {source:{type:'user'},createdAt:now},
    image,
    {source:{type:'clipboard'},createdAt:now-2500}
  ];
  const list = listHandler(items, assert.fail);
  assert.deepEqual(list({}, {recentContext:true}), [image]);
  assert.deepEqual(list({}, {}), items);
  assert.deepEqual(listHandler([{...image,createdAt:now-61000}],assert.fail)({}, {recentContext:true}), []);
});

test('content:list returns immediately and enriches original dimensions asynchronously', async t => {
  const root = await testDirectory(t);
  const filePath = path.join(root, 'image.png');
  const png = Buffer.from(fixtures.png, 'base64');
  await fs.writeFile(filePath, png);
  const item = { kind: 'image', filePath, thumbnail: 'cached' };
  const fallbackPath = path.join(root, 'other');
  await fs.writeFile(fallbackPath, 'custom');
  const fallback = { kind: 'image', filePath: fallbackPath, thumbnail: 'cached', meta: { byteSize: 6 } };
  const decoded = [];
  const list = listHandler([item, fallback], assert.fail, {
    createFromPath(file) {
      decoded.push(file);
      return { isEmpty: () => false, getSize: () => ({ width: 7, height: 9 }) };
    }
  });
  const first = list(null, { cardDetails: true });
  assert.equal(Array.isArray(first), true, 'content:list returns immediately without waiting for disk probes');
  assert.deepEqual(item.meta, undefined, 'metadata enrichment does not block the first response');
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.deepEqual(item.meta, { byteSize: png.length, width: 2, height: 3 });
  assert.deepEqual(fallback.meta, { byteSize: 6 }, 'invalid image data does not trigger a nativeImage full decode');
  assert.deepEqual(decoded, [], 'dimension enrichment reads headers, never decodes the full original');
  await fs.writeFile(filePath, 'changed');
  const second = list(null, { cardDetails: true });
  assert.equal(Array.isArray(second), true);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.deepEqual(item.meta, { byteSize: png.length, width: 2, height: 3 }, 'successful header details are cached in-process');
  assert.deepEqual(decoded, []);
});

test('content:list defers and caps thumbnail work, yielding and skipping failed paths', async t => {
  const root = await testDirectory(t);
  const items = Array.from({ length: 15 }, (_, i) => ({ kind: 'image', filePath: path.join(root, String(i)) }));
  const attempted = [];
  const list = listHandler(items, filePath => {
    attempted.push(path.basename(filePath));
    if (path.basename(filePath) === '0') throw Error('unreadable');
    return 'thumbnail';
  });
  const first = list(null);
  assert.equal(attempted.length, 0, 'thumbnail generation does not delay content:list');
  await new Promise(resolve => setTimeout(resolve, 220));
  assert.equal(attempted.length, 12);
  assert.deepEqual(items.slice(0, 12).filter(item => item.thumbnail).length, 11);
  await list(null, { thumbnailOffset: 12, thumbnailLimit: 3 });
  await new Promise(resolve => setTimeout(resolve, 160));
  assert.deepEqual(attempted, Array.from({ length: 15 }, (_, index) => String(index)));
  assert.equal(items.filter(item => item.thumbnail).length, 14);
  assert.equal(first.length, items.length);
  assert.deepEqual(list(null,{thumbnailsOnly:true,thumbnailIds:['absent']}),[],
    'thumbnail prefetch does not send all records to the renderer');
});
