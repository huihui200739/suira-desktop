'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { setImmediate: yieldToEventLoop } = require('node:timers/promises');
const { historyCleanup } = require('./history-cleanup');
const { readImageFileDimensions } = require('./image-dimensions');
const { sanitizeTags } = require('../src/clipboard-color');

const THUMBNAIL_LIMIT = 12;
const IMAGE_BATCH_SIZE = 4;
const FAILED_PATH_LIMIT = 512;

function rememberFailure(paths, filePath) {
  paths.add(filePath);
  if (paths.size > FAILED_PATH_LIMIT) paths.delete(paths.values().next().value);
}

async function fillCardDetails(item, nativeImage, failedDimensionPaths) {
  const { filePath } = item;
  if (failedDimensionPaths.has(filePath)) return;
  const details = {};
  if (!Number.isFinite(item.meta?.byteSize)) {
    const original = await fsp.stat(filePath).catch(() => null);
    if (!original?.isFile()) {
      rememberFailure(failedDimensionPaths, filePath);
      return;
    }
    details.byteSize = original.size;
  }
  if (!item.meta?.width || !item.meta?.height) {
    let size = await readImageFileDimensions(filePath);
    if (!size && !failedDimensionPaths.has(filePath) && item.filePath === filePath) {
      try {
        const image = nativeImage.createFromPath(filePath);
        if (!image.isEmpty()) size = image.getSize();
      } catch {}
      if (!size) rememberFailure(failedDimensionPaths, filePath);
    }
    if (size) Object.assign(details, size);
  }
  if (item.filePath === filePath) Object.assign(item.meta ??= {}, details);
}

function registerContentIpc({ handle, store, removalUndo, broadcast, classifyText, thumbnailFor, nativeImage, shell }) {
  const failedThumbnailPaths = new Set();
  const failedDimensionPaths = new Set();
  handle('content:undo-remove', ({ sender }, token) => removalUndo.undo(sender, token));
  handle('content:list', async (_event, options) => {
    const items = store.listItems(options || {});
    const images = items.filter(item => item.kind === 'image' && item.filePath);
    // 图片条目若缺缩略图（旧数据或生成失败），按需补齐，避免列表出现空白卡
    let attempted = 0;
    for (const item of images) {
      if (item.thumbnail || failedThumbnailPaths.has(item.filePath)) continue;
      let thumbnail;
      try { thumbnail = thumbnailFor(item.filePath); } catch {}
      if (thumbnail) item.thumbnail = thumbnail;
      else rememberFailure(failedThumbnailPaths, item.filePath);
      attempted++;
      if (attempted === THUMBNAIL_LIMIT) break;
      if (attempted % IMAGE_BATCH_SIZE === 0) await yieldToEventLoop();
    }
    if (options?.cardDetails === true) {
      // 补齐旧条目的原图信息，进程内缓存成功结果，无需迁移或写盘。
      const incomplete = images.filter(item =>
        (!Number.isFinite(item.meta?.byteSize) || !item.meta?.width || !item.meta?.height) &&
        !failedDimensionPaths.has(item.filePath));
      for (let offset = 0; offset < incomplete.length; offset += IMAGE_BATCH_SIZE) {
        const batch = incomplete.slice(offset, offset + IMAGE_BATCH_SIZE);
        await Promise.all(batch.map(item => fillCardDetails(item, nativeImage, failedDimensionPaths)));
      }
    }
    return items;
  });
  handle('content:get', (_event, id) => store.getItem(String(id || '')));
  handle('content:add-text', async (_event, payload) => {
    const value = String(payload?.text || '').trim();
    if (!value) return { ok: false, error: '文字为空' };
    const item = store.addItem({
      kind: classifyText(value),
      title: payload?.title || value.slice(0, 42),
      text: value,
      source: { type: payload?.source || 'user', acquisitionMethod: 'manual', confidence: 'certain' }
    });
    await store.save();
    broadcast('content:changed', { itemId: item.id });
    return { ok: true, item };
  });
  handle('content:remove', async ({ sender }, id) => {
    const key = String(id || '');
    if (store.getItem(key)?.meta?.workspace) return { ok: false, error: '请在原工具中删除' };
    return removalUndo.remove(sender, key);
  });
  handle('content:toggle-pin', async (_event, id) => {
    const item = store.getItem(String(id || ''));
    if (!item) return { ok: false };
    item.pinned = !item.pinned;
    await store.save();
    broadcast('content:changed');
    return { ok: true, pinned: item.pinned };
  });
  let tagSaveQueue = Promise.resolve();
  handle('content:set-tags', (_event, payload) => {
    const run = async () => {
      const item = store.getItem(String(payload?.id || ''));
      if (!item || item.meta?.workspace) return { ok: false, error: '内容不存在或不支持标签' };
      const tags = sanitizeTags(payload?.tags);
      const hadMeta = item.meta && typeof item.meta === 'object';
      const prevTags = hadMeta && Object.prototype.hasOwnProperty.call(item.meta, 'tags') ? [...item.meta.tags] : undefined;
      const prevUpdated = item.updatedAt;
      if (!hadMeta) item.meta = {};
      if (tags.length) item.meta.tags = tags;
      else delete item.meta.tags;
      item.updatedAt = Date.now();
      try {
        await store.save();
      } catch (error) {
        if (prevTags === undefined) delete item.meta.tags;
        else item.meta.tags = prevTags;
        item.updatedAt = prevUpdated;
        throw error;
      }
      broadcast('content:changed');
      return { ok: true, tags };
    };
    const next = tagSaveQueue.catch(() => {}).then(run);
    tagSaveQueue = next.catch(() => {});
    return next;
  });

  /**
   * 打开某条内容的来源原图。
   * 识别结果（kind=text, meta.originItemId）指向它由哪张图片生成；
   * 图片本身没有 originItemId，直接开自己。
   */
  handle('content:open-original', async (_event, id) => {
    const item = store.getItem(String(id || ''));
    if (!item) return { ok: false, error: '内容不存在或已被清理' };
    const sourceId = item.meta?.originItemId || '';
    const source = sourceId ? store.getItem(sourceId) : item;
    const target = source || item;
    if (!target.filePath) return { ok: false, error: '这条内容没有来源图片' };
    if (!fs.existsSync(target.filePath)) return { ok: false, error: '原图文件已被移动或删除' };
    // 优先交给系统默认看图程序；失败再退到资源管理器定位
    const error = await shell.openPath(target.filePath);
    if (error) {
      shell.showItemInFolder(target.filePath);
      return { ok: true, fallback: true, message: '无法用默认程序打开，已在资源管理器中定位' };
    }
    return { ok: true };
  });

  // 清空剪贴板来源的内容（保留固定项与任务内引用）
  handle('content:clear-clipboard', async () => {
    const plan = historyCleanup(store.data.items, store.data.tasks);
    const items=plan.removed;
    const snapshots = items.map(item => store.detachItem(item.id)).filter(Boolean);
    try { await store.save(); }
    catch (error) {
      for (const snapshot of snapshots) store.restoreDetachedItem(snapshot);
      throw error;
    }
    broadcast('content:changed');
    return { ok: true, removed: items.length, protected: plan.protectedCount };
  });
}

module.exports = { registerContentIpc };
