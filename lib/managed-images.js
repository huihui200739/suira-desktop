'use strict';

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { setImmediate: yieldToEventLoop } = require('node:timers/promises');

const keyFor = file => {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return '';
  const normalized = path.normalize(file);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};

const absolutePath = file => {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return '';
  return path.normalize(file);
};

function resolveStorageDirectory({ imageStorageDir = '', storageDirectory = '', userDataDir = '' } = {}) {
  const configured = absolutePath(imageStorageDir || storageDirectory);
  if (configured) {
    try {
      if (fsSync.statSync(configured).isDirectory()) return configured;
    } catch {
      // Missing or non-directory custom paths use the stable default below.
    }
  }
  const dataRoot = absolutePath(userDataDir);
  return dataRoot ? path.join(dataRoot, 'images') : '';
}

function createManagedImages({ captures, clipboard, imageStorageDir = '', storageDirectory = '', userDataDir = '', references = () => [] }) {
  const captureRoot = keyFor(captures);
  const clipboardRoot = keyFor(clipboard);
  const storageRootPath = resolveStorageDirectory({ imageStorageDir, storageDirectory, userDataDir });
  const storageRoot = keyFor(storageRootPath);
  const roots = new Set([captureRoot, clipboardRoot, storageRoot].filter(Boolean));

  function owned(item) {
    if (item?.kind !== 'image') return false;
    const file = keyFor(item.filePath);
    if (!file) return false;
    const name = path.basename(file);
    const source = item.managedFileMethod || item.source?.acquisitionMethod;
    const dir = path.dirname(file);
    const managedImageName = /^img-[a-z0-9]+-[a-f0-9]{8}(?: \(\d+\))?\.(?:png|jpe?g|webp|gif|bmp)$/i;
    if (dir === clipboardRoot || (storageRoot && dir === storageRoot && managedImageName.test(name))) {
      const stem = path.basename(item.filePath, path.extname(item.filePath)).toLowerCase();
      return managedImageName.test(name) && (stem === String(item.id).toLowerCase() ||
        new RegExp(`^${String(item.id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(\\d+\\)$`, 'i').test(stem));
    }
    if (dir !== captureRoot && dir !== storageRoot) return false;
    if (source === 'screen-capture' && /^capture-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.png$/i.test(name)) return true;
    if (source === 'long-capture' && /^long-[a-z0-9]+-[a-f0-9]{8}(?: \(\d+\))?\.png$/i.test(name)) return true;
    if (source === 'image-edit' && /^edited-[a-z0-9]+-[a-f0-9]{8}(?: \(\d+\))?\.png$/i.test(name)) return true;
    if (dir === captureRoot || dir === storageRoot) {
      return /^(?:capture-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z|long-[a-z0-9]+-[a-f0-9]{8}|edited-[a-z0-9]+-[a-f0-9]{8})(?: \(\d+\))?\.png$/i.test(name);
    }
    return false;
  }

  async function reclaim(file, isReferenced) {
    const fileKey = keyFor(file);
    const dir = path.dirname(fileKey);
    if (!roots.has(dir)) return true;
    const inUse = () => isReferenced(fileKey) || references().some(value => keyFor(value) === fileKey);
    if (inUse()) return false;
    try {
      const [realDir, info] = await Promise.all([fs.realpath(path.dirname(file)), fs.lstat(file)]);
      if (keyFor(realDir) !== dir || !info.isFile()) return true;
      if (inUse()) return false;
      await fs.unlink(file);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return true;
      throw error;
    }
  }

  function isReferenced(file) {
    const fileKey = keyFor(file);
    return Boolean(fileKey && references().some(value => keyFor(value) === fileKey));
  }

  function resolve(file, fallbackRoot = storageRootPath || captures) {
    if (typeof file !== 'string' || !file) return '';
    if (path.isAbsolute(file)) return path.normalize(file);
    const root = absolutePath(fallbackRoot);
    if (!root) return file;
    const candidate = path.resolve(root, file);
    const relative = path.relative(root, candidate);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error('图片路径不能离开存储目录');
    }
    return candidate;
  }

  return { owned, reclaim, keyFor, resolve, isReferenced, storageDirectory: storageRootPath, roots: [...roots] };
}



function imageNameWithSuffix(fileName, suffix) {
  const ext = path.extname(fileName);
  const base = path.basename(fileName, ext).replace(/ \(\d+\)$/, '');
  return `${base} (${suffix})${ext}`;
}

/**
 * Transactionally move only store-referenced, application-managed image files.
 * New files are copied and verified before any store path is changed. The store
 * snapshot is the commit point; source files are not removed before it succeeds.
 */
async function migrateManagedImages({
  store,
  targetDirectory,
  settingValue,
  owns = () => false,
  sourceRoots = [],
  isReferenced = () => false,
  managedImages,
  batchSize = 8
} = {}) {
  if (!store?.data || !Array.isArray(store.data.items)) throw new TypeError('Image migration requires a valid store');
  if (typeof targetDirectory !== 'string' || !path.isAbsolute(targetDirectory)) throw new TypeError('Invalid image migration target directory');

  const target = path.resolve(targetDirectory);
  await fs.mkdir(target, { recursive: true });
  const targetReal = keyFor(await fs.realpath(target));
  const roots = new Set();
  for (const root of sourceRoots) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) continue;
    const real = await fs.realpath(root).catch(() => '');
    if (real) roots.add(keyFor(real));
  }

  const summary = { moved: 0, skipped: 0, failed: 0 };
  const pathMap = new Map();
  const destinations = [];
  const reservedDestinations = new Set();
  const pathUpdates = new Map();
  const originalPaths = new Map();
  const previousSetting = store.data.settings?.imageStorageDir;
  const hadPreviousSetting = Object.prototype.hasOwnProperty.call(store.data.settings || {}, 'imageStorageDir');
  const managedImagesSnapshot = store.managedImages;
  const nextSetting = settingValue === '' ? '' : path.resolve(settingValue || target);
  const candidates = store.data.items.filter(item => item?.kind === 'image' && typeof item.filePath === 'string' && item.filePath);

  const destinationFor = async (source, startSequence = 1) => {
    const originalName = path.basename(source);
    let sequence = startSequence;
    while (true) {
      const name = sequence === 1 ? originalName : imageNameWithSuffix(originalName, sequence);
      const destination = path.join(target, name);
      const key = keyFor(destination);
      if (reservedDestinations.has(key)) {
        sequence++;
        continue;
      }
      try {
        await fs.lstat(destination);
        sequence++;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return destination;
      }
    }
  };

  let applying=false;
  try {
    let processed = 0;
    for (const [index, item] of candidates.entries()) {
      if (index && index % Math.max(1, batchSize) === 0) await yieldToEventLoop();
      const source = path.resolve(item.filePath);
      const sourceKey = keyFor(source);
      if (pathMap.has(sourceKey)) {
        originalPaths.set(item, item.filePath);
        pathUpdates.set(item, pathMap.get(sourceKey));
        continue;
      }
      if (!owns(item)) {
        summary.skipped++;
        continue;
      }
      let stat;
      let parentReal;
      try {
        const lstat = await fs.lstat(source);
        if (!lstat.isFile() || lstat.isSymbolicLink()) {
          summary.skipped++;
          continue;
        }
        [stat, parentReal] = await Promise.all([fs.stat(source), fs.realpath(path.dirname(source))]);
      } catch (error) {
        if (error.code === 'ENOENT') {
          summary.skipped++;
          continue;
        }
        throw error;
      }
      if (!roots.has(keyFor(parentReal))) {
        summary.skipped++;
        continue;
      }
      if (keyFor(parentReal) === targetReal) {
        summary.skipped++;
        continue;
      }

      let destination;
      let sequence = 1;
      while (true) {
        destination = await destinationFor(source, sequence);
        try {
          await fs.copyFile(source, destination, fsSync.constants.COPYFILE_EXCL);
          break;
        } catch (error) {
          if (error.code !== 'EEXIST') {
            // copyFile may leave a partial target after a disk or I/O error.
            await fs.unlink(destination).catch(() => {});
            throw error;
          }
          sequence++;
        }
      }
      destinations.push({ source, destination, stat });
      reservedDestinations.add(keyFor(destination));
      const [copied, sourceAfter] = await Promise.all([fs.stat(destination), fs.stat(source)]);
      if (!copied.isFile() || copied.size !== stat.size || sourceAfter.size !== stat.size || sourceAfter.mtimeMs !== stat.mtimeMs || sourceAfter.ino !== stat.ino) {
        throw new Error(`Image copy verification failed: ${path.basename(source)}`);
      }
      pathMap.set(sourceKey, destination);
      originalPaths.set(item, item.filePath);
      pathUpdates.set(item, destination);
      summary.moved++;
      processed++;
      if (processed % Math.max(1, batchSize) === 0) await yieldToEventLoop();
    }

    // Drain snapshots started by unrelated store operations during the copy phase.
    // The following path/settings mutation and save() then form one uninterrupted commit.
    await store.save();
    const active = new Set(store.data.items);
    for (const [item, original] of originalPaths) {
      if (!active.has(item) || item.filePath !== original) throw Error('图片记录在迁移期间发生变化，请重试');
    }
    applying=true;
    for (const [item, filePath] of pathUpdates) item.filePath = filePath;
    store.data.settings = { ...(store.data.settings || {}), imageStorageDir: nextSetting };
    if (managedImages) store.managedImages = managedImages;
    await store.save();
  } catch (error) {
    if (applying) for (const [item, filePath] of originalPaths) item.filePath = filePath;
    const currentSettings = { ...(store.data.settings || {}) };
    if (hadPreviousSetting) currentSettings.imageStorageDir = previousSetting;
    else delete currentSettings.imageStorageDir;
    store.data.settings = currentSettings;
    store.managedImages = managedImagesSnapshot;
    summary.failed++;
    let cleanupFailures = 0;
    for (const { destination } of destinations) {
      try { await fs.unlink(destination); }
      catch (cleanupError) { if (cleanupError.code !== 'ENOENT') cleanupFailures++; }
    }
    summary.failed += cleanupFailures;
    error.migration = { moved: 0, skipped: summary.skipped, failed: summary.failed };
    throw error;
  }

  const remaining = new Set(store.data.items.map(item=>keyFor(item.filePath)));
  for (const { source, stat } of destinations) {
    const sourceKey = keyFor(source);
    const current = await fs.lstat(source).catch(() => null);
    if (!current?.isFile() || current.ino!==stat.ino || current.size!==stat.size ||
        current.mtimeMs!==stat.mtimeMs || remaining.has(sourceKey) || isReferenced(source)) {
      summary.skipped++;
      continue;
    }
    try { await fs.unlink(source); }
    catch (error) {
      if (error.code !== 'ENOENT') summary.failed++;
    }
  }
  return summary;
}

async function verifyWritableDirectory(dirPath, { createIfMissing = false } = {}) {
  if (typeof dirPath !== 'string' || !dirPath.trim() || dirPath.includes('\0') || !path.isAbsolute(dirPath)) {
    return { ok: false, error: '图片保存目录必须是有效的本地文件夹路径' };
  }
  const targetDir = path.normalize(dirPath);
  if (targetDir.startsWith('..')) {
    return { ok: false, error: '图片保存目录必须是有效的本地文件夹路径' };
  }
  try {
    if (createIfMissing) await fs.mkdir(targetDir, { recursive: true });
    const stat = await fs.stat(targetDir);
    if (!stat.isDirectory()) return { ok: false, error: '所选路径不是有效文件夹' };
  } catch {
    return { ok: false, error: '所选目录不存在或无法访问' };
  }
  const probe = path.join(targetDir, `.suira-write-probe-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`);
  let handle = null;
  try {
    handle = await fs.open(probe, 'wx');
  } catch {
    return { ok: false, error: '所选目录没有写入权限，请更换文件夹' };
  } finally {
    if (handle) await handle.close().catch(() => {});
    if (handle) await fs.unlink(probe).catch(() => {});
  }
  return { ok: true, dir: targetDir };
}

module.exports = { createManagedImages, migrateManagedImages, resolveStorageDirectory, verifyWritableDirectory };
