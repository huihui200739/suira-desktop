'use strict';

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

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
    if (dir === clipboardRoot || (storageRoot && dir === storageRoot && /^img-[a-z0-9]+-[a-f0-9]{8}\.png$/i.test(name))) {
      return /^img-[a-z0-9]+-[a-f0-9]{8}\.png$/i.test(name) && item.id + '.png' === path.basename(item.filePath);
    }
    if (dir !== captureRoot && dir !== storageRoot) return false;
    if (source === 'screen-capture') return /^capture-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.png$/i.test(name);
    if (source === 'long-capture') return /^long-[a-z0-9]+-[a-f0-9]{8}\.png$/i.test(name);
    if (source === 'image-edit') return /^edited-[a-z0-9]+-[a-f0-9]{8}\.png$/i.test(name);
    if (dir === storageRoot) return /^(?:capture-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z|long-[a-z0-9]+-[a-f0-9]{8}|edited-[a-z0-9]+-[a-f0-9]{8})\.png$/i.test(name);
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

  return { owned, reclaim, keyFor, resolve, storageDirectory: storageRootPath };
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

module.exports = { createManagedImages, resolveStorageDirectory, verifyWritableDirectory };
