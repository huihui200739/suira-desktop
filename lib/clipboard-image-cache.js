'use strict';

/**
 * Bounded async image loader & byte-capped LRU caches for clipboard preview and image paste.
 * Prevents main-thread PNG re-encoding stalls and bounds memory under large or growing files.
 */

const path = require('node:path');
const fsp = require('node:fs/promises');

const PREVIEW_IMAGE_MIMES = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon'
});

const PREVIEW_RAW_MAX_BYTES = 32 * 1024 * 1024;
const PREVIEW_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const CLIPBOARD_NATIVE_CACHE_MAX_BYTES = 48 * 1024 * 1024;
const CLIPBOARD_NATIVE_MAX_DECODED_BYTES = 48 * 1024 * 1024;

function createByteBoundedCache(maxEntries, maxBytes) {
  const map = new Map();
  let totalBytes = 0;
  return {
    get size() { return map.size; },
    get bytes() { return totalBytes; },
    get(key) {
      if (!map.has(key)) return undefined;
      const entry = map.get(key);
      map.delete(key);
      map.set(key, entry);
      return entry.value;
    },
    delete(key) {
      const entry = map.get(key);
      if (!entry) return;
      totalBytes -= entry.bytes;
      map.delete(key);
    },
    clear() {
      map.clear();
      totalBytes = 0;
    },
    trimToBytes(targetBytes) {
      const cap = Math.max(0, Number(targetBytes) || 0);
      while (totalBytes > cap && map.size > 0) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) break;
        this.delete(oldestKey);
      }
    },
    set(key, value, bytes) {
      const size = Math.max(0, Number(bytes) || 0);
      this.delete(key);
      if (size > maxBytes) return;
      map.set(key, { value, bytes: size });
      totalBytes += size;
      while (map.size > maxEntries || totalBytes > maxBytes) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) break;
        this.delete(oldestKey);
      }
    }
  };
}

async function readFileBounded(filePath, maxBytes, limitError = '图片体积超出限制') {
  const fh = await fsp.open(filePath, 'r');
  try {
    const stat = await fh.stat();
    if (!stat.isFile()) throw new Error('原图片不存在或已被清理');
    if (stat.size <= 0) throw new Error('图片内容为空');
    if (stat.size > maxBytes) throw new Error(limitError);
    const chunks = [];
    let total = 0;
    const chunkSize = 256 * 1024;
    while (true) {
      const want = Math.min(chunkSize, maxBytes - total + 1);
      const buf = Buffer.allocUnsafe(want);
      const { bytesRead } = await fh.read(buf, 0, want, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) throw new Error(limitError);
      chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
    if (total <= 0) throw new Error('图片内容为空');
    return { stat, buffer: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total) };
  } finally {
    await fh.close().catch(() => {});
  }
}

function createClipboardImageLoader({ nativeImage, maxRawBytes = PREVIEW_RAW_MAX_BYTES } = {}) {
  const previewCache = createByteBoundedCache(8, PREVIEW_CACHE_MAX_BYTES);
  const nativeCache = createByteBoundedCache(8, CLIPBOARD_NATIVE_CACHE_MAX_BYTES);

  async function readImagePreviewDataUrl(filePath) {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxRawBytes) {
      throw new Error('图片体积超出预览限制');
    }
    const cacheKey = `${filePath}:${stat.mtimeMs}:${stat.size}`;
    const cached = previewCache.get(cacheKey);
    if (cached) return cached;
    const mime = PREVIEW_IMAGE_MIMES[path.extname(filePath).toLowerCase()];
    const { stat: openedStat, buffer } = await readFileBounded(filePath, maxRawBytes, '图片体积超出预览限制');
    const finalKey = `${filePath}:${openedStat.mtimeMs}:${buffer.length}`;
    if (mime) {
      const url = `data:${mime};base64,${buffer.toString('base64')}`;
      previewCache.set(finalKey, url, url.length);
      return url;
    }
    const decoded = nativeImage.createFromBuffer(buffer);
    if (decoded.isEmpty()) throw new Error('图片读取失败');
    const url = decoded.toDataURL();
    if (url) previewCache.set(finalKey, url, url.length);
    return url;
  }

  // Reuse the bytes originally indexed by the store. Changed files and
  // unverified formats go through the normal native decoder instead.
  async function readStoredPng(item, hashBuffer) {
    const { filePath, meta } = item;
    if (!meta?.hash || !/\.png$/i.test(filePath)) return null;
    const { buffer } = await readFileBounded(filePath, maxRawBytes, '图片体积超出粘贴限制')
      .catch(error => {
        if (['ENOENT', 'ENOTDIR'].includes(error.code)) throw new Error('原图片不存在或已被清理');
        throw error;
      });
    if (buffer.length < 45 || buffer.readUInt32BE(0) !== 0x89504e47 ||
        buffer.readUInt32BE(4) !== 0x0d0a1a0a || buffer.readUInt32BE(12) !== 0x49484452 ||
        buffer.readUInt32BE(buffer.length - 8) !== 0x49454e44 ||
        buffer.readUInt32BE(16) !== meta.width || buffer.readUInt32BE(20) !== meta.height ||
        hashBuffer(buffer) !== meta.hash) return null;
    return buffer;
  }

  async function loadClipboardNativeImage(filePath) {
    if (!filePath) throw new Error('原图片不存在或已被清理');
    let stat;
    try {
      stat = await fsp.stat(filePath);
    } catch {
      throw new Error('原图片不存在或已被清理');
    }
    if (!stat.isFile()) throw new Error('原图片不存在或已被清理');
    if (stat.size <= 0 || stat.size > maxRawBytes) {
      throw new Error('图片体积超出粘贴限制');
    }
    const cacheKey = `${filePath}:${stat.mtimeMs}:${stat.size}`;
    const cached = nativeCache.get(cacheKey);
    if (cached) {
      if (!cached.isEmpty()) return cached;
      nativeCache.delete(cacheKey);
    }
    let opened;
    try {
      opened = await readFileBounded(filePath, maxRawBytes, '图片体积超出粘贴限制');
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        throw new Error('原图片不存在或已被清理');
      }
      throw error;
    }
    const image = nativeImage.createFromBuffer(opened.buffer);
    if (image.isEmpty()) throw new Error('图片读取失败');
    const dim = image.getSize();
    const decodedBytes = Math.max(opened.buffer.length, Math.max(0, dim.width) * Math.max(0, dim.height) * 4);
    if (decodedBytes <= CLIPBOARD_NATIVE_MAX_DECODED_BYTES) {
      const finalKey = `${filePath}:${opened.stat.mtimeMs}:${opened.buffer.length}`;
      nativeCache.set(finalKey, image, decodedBytes);
    }
    return image;
  }

  function trim({ previewMaxBytes = 0, nativeMaxBytes = 0 } = {}) {
    previewCache.trimToBytes(previewMaxBytes);
    nativeCache.trimToBytes(nativeMaxBytes);
  }

  function clear() {
    previewCache.clear();
    nativeCache.clear();
  }

  function stats() {
    return {
      previewEntries: previewCache.size,
      previewBytes: previewCache.bytes,
      nativeEntries: nativeCache.size,
      nativeBytes: nativeCache.bytes
    };
  }

  return {
    previewCache,
    nativeCache,
    trim,
    clear,
    stats,
    readImagePreviewDataUrl,
    readStoredPng,
    loadClipboardNativeImage
  };
}

module.exports = {
  PREVIEW_IMAGE_MIMES,
  PREVIEW_RAW_MAX_BYTES,
  PREVIEW_CACHE_MAX_BYTES,
  CLIPBOARD_NATIVE_CACHE_MAX_BYTES,
  CLIPBOARD_NATIVE_MAX_DECODED_BYTES,
  createByteBoundedCache,
  readFileBounded,
  createClipboardImageLoader
};
