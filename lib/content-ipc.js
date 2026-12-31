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

async function fillCardDetails(item, failedDimensionPaths, dimensionCache) {
  const filePath = item.filePath;
  const before = JSON.stringify(item.meta || {});
  const details = { ...(dimensionCache.get(filePath) || {}) };
  if (Object.keys(details).length) Object.assign(item.meta ??= {}, details);
  const needsByteSize = !Number.isFinite(item.meta?.byteSize);
  const needsDimensions = !item.meta?.width || !item.meta?.height;
  if (!needsByteSize && !needsDimensions || failedDimensionPaths.has(filePath)) return before !== JSON.stringify(item.meta);

  if (needsByteSize) {
    const original = await fsp.stat(filePath).catch(() => null);
    if (!original?.isFile()) {
      rememberFailure(failedDimensionPaths, filePath);
      return before !== JSON.stringify(item.meta || {});
    }
    details.byteSize = original.size;
  }
  if (needsDimensions) {
    const size = await readImageFileDimensions(filePath).catch(() => null);
    if (size) Object.assign(details, size);
    else rememberFailure(failedDimensionPaths, filePath);
  }
  dimensionCache.set(filePath, details);
  if (dimensionCache.size>512) dimensionCache.delete(dimensionCache.keys().next().value);
  if (item.filePath !== filePath) return false;
  Object.assign(item.meta ??= {}, details);
  return before !== JSON.stringify(item.meta);
}

function registerContentIpc({ shelfAccess, handle, store, removalUndo, broadcast, classifyText, thumbnailFor, shell, dialog, senderWindow }) {
  const failedThumbnailPaths = new Set();
  const failedDimensionPaths = new Set();
  const pendingDimensionItems = new WeakSet();
  const pendingThumbnailItems = new WeakSet();
  const dimensionCache = new Map();
  const persisted = require('./thumbnail-store').createThumbnailStore(store);
  function releasePreviews() {
    thumbnailCache.clear();
    dimensionCache.clear();
    failedDimensionPaths.clear();
    failedThumbnailPaths.clear();
    // New captures arrive with inline previews too. The managed original
    // is authoritative; external records may have no other usable preview.
    for (const row of store.data?.items || []) {
      if (row.thumbnail && store.managedImages?.owned(row)) row.thumbnail='';
    }
  }
  store.previews={release:releasePreviews,clear(){releasePreviews();persisted.clear();}};

  const thumbnailCache = require('./clipboard-image-cache').createByteBoundedCache(96, 8 * 1024 * 1024);
  let scheduled = false;
  let enrichmentRunning = false;
  const enrichmentQueue = [];
  handle('content:undo-remove', ({ sender }, token) => removalUndo.undo(sender, token));
  const runImageEnrichment = async () => {
    if (enrichmentRunning) return;
    enrichmentRunning = true;
    let changed = false;
    let metadataChanged = false;
    try {
      while (enrichmentQueue.length) {
        const batch = enrichmentQueue.splice(0, IMAGE_BATCH_SIZE);
        const detailsResults = await Promise.all(batch.map(task => task.details
          ? fillCardDetails(task.item, failedDimensionPaths, dimensionCache)
          : Promise.resolve(false)));
        for (let index = 0; index < batch.length; index++) {
          const task = batch[index];
          const detailsChanged = detailsResults[index];
          const hadThumbnail = Boolean(task.item.thumbnail);
          if (task.thumbnail && task.item.filePath === task.filePath && !hadThumbnail) {
            try {
              const thumbnail = thumbnailCache.get(task.filePath) || await persisted.load(task.item,thumbnailFor);
              if (thumbnail && task.item.filePath === task.filePath) {
                thumbnailCache.set(task.filePath, thumbnail, Buffer.byteLength(thumbnail));
                task.item.thumbnail = thumbnail;
              }
              else rememberFailure(failedThumbnailPaths, task.filePath);
            } catch { rememberFailure(failedThumbnailPaths, task.filePath); }
            await yieldToEventLoop();
          }
          changed = detailsChanged || Boolean(task.item.thumbnail) !== hadThumbnail || changed;
          metadataChanged = detailsChanged || metadataChanged;
          pendingDimensionItems.delete(task.item);
          pendingThumbnailItems.delete(task.item);
        }
      }
      if (metadataChanged) await store.save().catch(() => {});
      if (changed) broadcast('content:changed', { imageMetadata: true });
    } finally {
      enrichmentRunning = false;
      if (enrichmentQueue.length) setImmediate(() => { runImageEnrichment().catch(() => {}); });
    }
  };
  const scheduleImageEnrichment = (items, options = {}) => {
    const thumbnailOffset = Math.max(0, Math.floor(Number(options.thumbnailOffset) || 0));
    const thumbnailLimit = Math.max(0, Math.min(THUMBNAIL_LIMIT * 5, Math.floor(Number(options.thumbnailLimit) || 12)));
    const requestedThumbnailIds = Array.isArray(options.thumbnailIds)
      ? new Set(options.thumbnailIds.slice(0, 300).map(id => String(id)))
      : null;
    let restored = false;
    const thumbnailPaths = new Set(requestedThumbnailIds
      ? items.filter(item => item.kind === 'image' && item.filePath && requestedThumbnailIds.has(item.id)).map(item => item.filePath)
      : items.slice(thumbnailOffset, thumbnailOffset + thumbnailLimit)
        .filter(item => item.kind === 'image' && item.filePath).map(item => item.filePath));
    for (const item of items) {
      if (item.kind !== 'image' || !item.filePath) continue;
      const filePath = item.filePath;
      const details = (!Number.isFinite(item.meta?.byteSize) || !item.meta?.width || !item.meta?.height) &&
        !failedDimensionPaths.has(filePath) && !pendingDimensionItems.has(item);
      if (!item.thumbnail && thumbnailPaths.has(filePath)) {
        const cached = thumbnailCache.get(filePath);
        if (cached) { item.thumbnail = cached; restored = true; }
      }
      const thumbnail = thumbnailPaths.has(filePath) && !item.thumbnail &&
        !failedThumbnailPaths.has(filePath) && !pendingThumbnailItems.has(item);
      if (!details && !thumbnail) continue;
      if (details) pendingDimensionItems.add(item);
      if (thumbnail) pendingThumbnailItems.add(item);
      enrichmentQueue.push({ item, filePath, details, thumbnail });
    }
    // Thumbnail-only requests return no rows. Cache hits also need to refresh the shelf.
    if (restored && options.thumbnailsOnly) broadcast('content:changed', { imageMetadata: true });
    if (enrichmentQueue.length && !scheduled && !enrichmentRunning) {
      scheduled = true;
      setTimeout(() => { scheduled=false; runImageEnrichment().catch(() => {}); }, 80);
    }
  };
  require('./collection').registerCollection({handle,store,dialog,broadcast,senderWindow,enrich:scheduleImageEnrichment});
  handle('content:list', (_event, options) => {
    const request = options || {};
    if (request.thumbnailsOnly === true && Array.isArray(request.thumbnailIds)) {
      const ids = new Set(request.thumbnailIds.slice(0, 300));
      const rows=store.data?.items || store.listItems(request);
      scheduleImageEnrichment(rows.filter(item=>!item.meta?.workspace && ids.has(item.id)), request);
      return [];
    }
    const pro=shelfAccess?.(_event);
    if (typeof pro==='boolean') {
      const rows=store.listItems({limit:pro?(request.extended?500:120):100,excludeWorkspace:true});
      scheduleImageEnrichment(rows,request);
      return request.shelf ? {pro,items:rows} : rows;
    }
    // The panel shows at most one fresh item. Avoid sending 30 full bodies or
    // queuing thumbnail and metadata work for unrelated records on each open.
    if (request.recentContext === true) {
      const item = require('../src/panel-context').recentItem(store.listItems({limit:30}));
      if (!item) return [];
      scheduleImageEnrichment([item]);
      return [item];
    }
    const items = store.listItems(request);
    scheduleImageEnrichment(items, request);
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
  let imageNoteQueue = Promise.resolve();
  handle('content:set-image-notes', (_event, payload) => {
    const run = async () => {
      const item = typeof payload?.id === 'string' && store.getItem(payload.id);
      if (item?.kind !== 'image' || item.decryptFailed || item.meta?.workspace) {
        return { ok: false, error: '图片不存在或无法批注' };
      }
      const previous = item.imageNotes || '';
      if (payload.previous !== previous) return { ok: false, error: '批注已更改，请重新打开图片' };
      const { notes } = payload;
      const invalid = { ok: false, error: '批注内容或位置无效' };
      if (!Array.isArray(notes) || notes.length > 60) return invalid;
      const clean = [];
      for (const note of notes) {
        const { x, y, w, h, text, intent } = note || {};
        if (intent !== undefined && !['key', 'question', 'todo'].includes(intent)) return invalid;
        if (![x,y,w,h].every(n => Number.isFinite(n) && n >= 0 && n <= 1) ||
            x + w > 1 || y + h > 1 || Boolean(w) !== Boolean(h) ||
            typeof text !== 'string' || text.length > 500 || !text.trim()) return invalid;
        clean.push({ x, y, w, h, text: text.trim(), ...(intent ? { intent } : {}) });
      }
      const next = clean.length ? JSON.stringify(clean) : '';
      const updated = item.updatedAt;
      item.imageNotes = next;
      item.updatedAt = Date.now();
      try { await store.save(); }
      catch (error) {
        item.imageNotes = previous;
        item.updatedAt = updated;
        throw error;
      }
      broadcast('content:changed', { itemId: item.id });
      return { ok: true, imageNotes: next };
    };
    const next = imageNoteQueue.then(run);
    imageNoteQueue = next.catch(() => {});
    return next;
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
