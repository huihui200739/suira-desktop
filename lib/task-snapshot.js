'use strict';

/**
 * 工作现场胶囊（Resumable Task Context）引擎
 *
 * 将某个任务关联的桌面工作现场打包为持久化快照，并支持：
 * - captureContext(taskId)：保存当前活跃钉图窗口（图像/文本/屏幕坐标/置顶/穿透/透明度）、
 *   当前正在编辑的 Markdown 文档、以及任务关联的安全网页链接与本地目录；
 * - suspendContext(taskId)：更新保存现场快照后，一键关闭现场钉图窗口清空桌面；
 * - restoreContext(taskId)：经屏幕边界安全校验防越界后一键重建全部钉图、打开关联 Markdown 文档，
 *   并可选打开白名单安全协议（http/https）网页与已校验存在的本地目录。
 */

const fs = require('node:fs');
const path = require('node:path');

const MAX_PINS = 16;
const MAX_URLS = 16;
const MAX_FOLDERS = 16;
const MAX_DATA_URL_LEN = 4 * 1024 * 1024;

function cleanText(value, limit = 500) {
  return String(value ?? '').replace(/\u0000/g, '').trim().slice(0, limit);
}

/**
 * 严格校验仅允许无凭证的 http / https 网页链接，拒绝 javascript:/file:/cmd: 等协议。
 */
function isSafeHttpUrl(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000-\u001F\u007F]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    return Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function cleanBounds(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  const width = Number(raw.width);
  const height = Number(raw.height);
  if (![x, y, width, height].every(Number.isFinite)) return null;
  if (Math.abs(x) > 100000 || Math.abs(y) > 100000) return null;
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.max(80, Math.min(4000, Math.round(width))),
    height: Math.max(60, Math.min(4000, Math.round(height)))
  };
}

function cleanPinEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = raw.kind === 'text' ? 'text' : 'image';
  const bounds = cleanBounds(raw.bounds);
  if (!bounds) return null;
  const text = kind === 'text' ? cleanText(raw.text, 50000) : cleanText(raw.text, 2000);
  const url = typeof raw.url === 'string' ? raw.url.trim() : '';
  const safeUrl = (url.startsWith('file:///') && url.length <= 4096)
    || (url.length <= MAX_DATA_URL_LEN && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(url))
    ? url
    : '';
  const filePath = cleanText(raw.filePath, 4096);
  if (kind === 'image' && !safeUrl && !filePath) return null;
  if (kind === 'text' && !text) return null;
  const opacityNum = Number(raw.opacity);
  const opacity = Number.isFinite(opacityNum) ? Math.max(0.25, Math.min(1, Number(opacityNum.toFixed(2)))) : 1;
  return {
    kind,
    pinId: typeof raw.pinId === 'string' && /^[a-z0-9-]{1,80}$/i.test(raw.pinId) ? raw.pinId : '',
    url: kind === 'image' ? safeUrl : '',
    filePath,
    text,
    itemId: cleanText(raw.itemId, 120),
    bounds,
    alwaysOnTop: raw.alwaysOnTop !== false,
    passthrough: Boolean(raw.passthrough),
    opacity
  };
}

function cleanMarkdownDoc(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = cleanText(raw.id, 120);
  const filePath = cleanText(raw.filePath || raw.externalPath, 4096);
  if (!id && !filePath) return null;
  return {
    id,
    title: cleanText(raw.title || 'Markdown 文档', 160),
    filePath
  };
}

function summarizeSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return '未保存工作现场';
  const parts = [];
  const pinCount = Array.isArray(snapshot.pins) ? snapshot.pins.length : 0;
  const hasDoc = Boolean(snapshot.markdownDoc && (snapshot.markdownDoc.id || snapshot.markdownDoc.filePath));
  const urlCount = Array.isArray(snapshot.urls) ? snapshot.urls.length : 0;
  const folderCount = Array.isArray(snapshot.folders) ? snapshot.folders.length : 0;
  if (pinCount > 0) parts.push(`${pinCount} 张钉图`);
  if (hasDoc) parts.push('1 篇文档');
  if (urlCount > 0) parts.push(`${urlCount} 个链接`);
  if (folderCount > 0) parts.push(`${folderCount} 个目录`);
  if (!parts.length) return '已保存空现场（无钉图/文档/链接）';
  return `含 ${parts.join(' · ')}`;
}

function cleanTaskSnapshot(input) {
  if (!input || typeof input !== 'object') return null;
  const capturedAt = Number(input.capturedAt);
  if (!Number.isFinite(capturedAt) || capturedAt <= 0) return null;

  const pins = Array.isArray(input.pins)
    ? input.pins.map(cleanPinEntry).filter(Boolean).slice(0, MAX_PINS)
    : [];
  const markdownDoc = cleanMarkdownDoc(input.markdownDoc);

  const urlSet = new Set();
  const urls = [];
  for (const raw of (Array.isArray(input.urls) ? input.urls : [])) {
    const candidate = typeof raw === 'string' ? raw.trim() : String(raw?.url || '').trim();
    if (!isSafeHttpUrl(candidate)) continue;
    const href = new URL(candidate).href;
    if (urlSet.has(href)) continue;
    urlSet.add(href);
    urls.push(href);
    if (urls.length >= MAX_URLS) break;
  }

  const folderSet = new Set();
  const folders = [];
  for (const raw of (Array.isArray(input.folders) ? input.folders : [])) {
    const fp = cleanText(typeof raw === 'string' ? raw : raw?.path, 4096);
    if (!path.isAbsolute(fp) || /[\r\n]/.test(fp) || /^[\\/]{2}/.test(fp)) continue;
    const key = fp.toLowerCase();
    if (folderSet.has(key)) continue;
    folderSet.add(key);
    folders.push(fp);
    if (folders.length >= MAX_FOLDERS) break;
  }

  const snapshot = {
    version: 1,
    capturedAt: Math.round(capturedAt),
    suspended: Boolean(input.suspended),
    pins,
    markdownDoc,
    urls,
    folders
  };
  snapshot.summary = summarizeSnapshot(snapshot);
  return snapshot;
}

/**
 * 屏幕边界安全校验：防止拔掉副屏或分辨率变化后恢复的窗口飘到屏幕外不可见。
 */
function clampBoundsToDisplays(bounds, displays = []) {
  const safe = cleanBounds(bounds) || { x: 80, y: 80, width: 320, height: 240 };
  const areas = (Array.isArray(displays) ? displays : [])
    .map((d) => d?.workArea || d?.bounds || d)
    .filter((a) => a && Number.isFinite(a.x) && Number.isFinite(a.y) && Number.isFinite(a.width) && Number.isFinite(a.height) && a.width >= 100 && a.height >= 100);
  if (!areas.length) return safe;

  const cx = safe.x + safe.width / 2;
  const cy = safe.y + safe.height / 2;

  // 选择包含中心点或距离中心点最近的显示器工作区
  let target = areas[0];
  let bestDist = Infinity;
  for (const area of areas) {
    const clampedX = Math.max(area.x, Math.min(area.x + area.width, cx));
    const clampedY = Math.max(area.y, Math.min(area.y + area.height, cy));
    const dist = Math.hypot(cx - clampedX, cy - clampedY);
    if (dist < bestDist) {
      bestDist = dist;
      target = area;
    }
  }

  const width = Math.max(80, Math.min(safe.width, Math.max(120, Math.round(target.width - 24))));
  const height = Math.max(60, Math.min(safe.height, Math.max(100, Math.round(target.height - 24))));
  const x = Math.max(target.x, Math.min(target.x + target.width - width, safe.x));
  const y = Math.max(target.y, Math.min(target.y + target.height - height, safe.y));

  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height)
  };
}

/**
 * 从任务条目中提取关联的网页链接与本地目录。
 */
function extractTaskReferences(taskItems = [], { isDirectory } = {}) {
  const urls = [];
  const folders = [];
  const checkDir = typeof isDirectory === 'function'
    ? isDirectory
    : (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

  for (const item of taskItems) {
    if (!item) continue;
    const text = String(item.text || '');
    const matches = text.match(/https?:\/\/[^\s<>"')\]]+/gi) || [];
    for (const m of matches) {
      if (isSafeHttpUrl(m)) urls.push(m);
    }
    if (item.filePath && checkDir(item.filePath)) {
      folders.push(item.filePath);
    } else if (item.kind === 'files' && item.text) {
      const lines = item.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      for (const line of lines) {
        if (checkDir(line)) folders.push(line);
      }
    }
  }
  return { urls, folders };
}

function createTaskSnapshotService(deps = {}) {
  const {
    store,
    getPinSnapshots = () => [],
    closePinWindows = () => 0,
    restorePinWindow = async () => null,
    getActiveMarkdownDoc = () => null,
    openMarkdownDoc = async () => false,
    closeMarkdownDoc = () => false,
    openExternalUrl = async () => {},
    openFolderPath = async () => '',
    getDisplays = () => [],
    isDirectory = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } },
    onChange = () => {}
  } = deps;

  async function captureContext(taskId, options = {}) {
    const task = store.getTask(String(taskId || ''));
    if (!task) return { ok: false, error: '任务不存在' };

    if (!task.snapshot && !deps.isPro?.() &&
        (store.data?.tasks || store.listTasks?.({includeArchived:true}) || []).filter(row=>row.snapshot).length>=3) {
      return {ok:false,proRequired:true,error:'免费版可保存 3 个工作现场。可更新已有现场，或升级 Pro 解除限制。'};
    }
    const taskItems = task.itemIds.map((id) => store.getItem(id)).filter(Boolean);
    const livePins = getPinSnapshots();
    const activeDoc = getActiveMarkdownDoc();
    const extracted = extractTaskReferences(taskItems, { isDirectory });

    const extraUrls = Array.isArray(options.urls) ? options.urls : [];
    const extraFolders = Array.isArray(options.folders) ? options.folders : [];

    if (options.suspended && task.snapshot?.suspended) {
      return { ok: true, task, snapshot: task.snapshot, summary: task.snapshot.summary, alreadySuspended: true };
    }
    const snapshot = cleanTaskSnapshot({
      capturedAt: Date.now(),
      suspended: Boolean(options.suspended),
      pins: Array.isArray(livePins) ? livePins : [],
      markdownDoc: options.markdownDoc || activeDoc || task.snapshot?.markdownDoc || null,
      urls: [...extracted.urls, ...extraUrls, ...(task.snapshot?.urls || [])],
      folders: [...extracted.folders, ...extraFolders, ...(task.snapshot?.folders || [])]
    });

    const updated = store.updateTask(task.id, { snapshot });
    await store.save();
    onChange();
    return {
      ok: true,
      task: updated,
      snapshot,
      summary: snapshot.summary
    };
  }

  async function suspendContext(taskId, options = {}) {
    const captured = await captureContext(taskId, { ...options, suspended: true });
    if (!captured.ok || captured.alreadySuspended) return captured;
    const closedPins = Number(closePinWindows(captured.snapshot.pins.map(pin => pin.pinId).filter(Boolean))) || 0;
    const closedDoc = Boolean(captured.snapshot.markdownDoc && closeMarkdownDoc(captured.snapshot.markdownDoc));
    return {
      ok: true,
      task: captured.task,
      snapshot: captured.snapshot,
      summary: captured.summary,
      closedPins,
      closedDoc
    };
  }

  async function restoreContext(taskId, options = {}) {
    const task = store.getTask(String(taskId || ''));
    if (!task) return { ok: false, error: '任务不存在' };
    const snapshot = cleanTaskSnapshot(task.snapshot);
    if (!snapshot) return { ok: false, error: '这个任务还没有保存过工作现场' };

    const displays = getDisplays();
    const livePinIds = new Set(getPinSnapshots().map(pin => pin.pinId).filter(Boolean));
    let restoredPins = 0;
    let restoredDoc = false;
    const openedUrls = [];
    const openedFolders = [];
    const skipped = [];

    for (const pin of snapshot.pins) {
      if (pin.pinId && livePinIds.has(pin.pinId)) continue;
      const safeBounds = clampBoundsToDisplays(pin.bounds, displays);
      try {
        const created = await restorePinWindow({ ...pin, bounds: safeBounds });
        if (created) restoredPins += 1;
        else skipped.push({ type: 'pin', reason: '无法重建钉图' });
      } catch (error) {
        skipped.push({ type: 'pin', reason: error?.message || '钉图恢复失败' });
      }
    }

    if (snapshot.markdownDoc && options.openDoc !== false) {
      try {
        restoredDoc = Boolean(await openMarkdownDoc(snapshot.markdownDoc));
      } catch (error) {
        skipped.push({ type: 'markdown', reason: error?.message || '文档恢复失败' });
      }
    }

    if (options.openReferences === true) {
      for (const url of snapshot.urls) {
        if (!isSafeHttpUrl(url)) {
          skipped.push({ type: 'url', target: url, reason: '已拦截不安全协议' });
          continue;
        }
        try {
          await openExternalUrl(url);
          openedUrls.push(url);
        } catch (error) {
          skipped.push({ type: 'url', target: url, reason: error?.message || '打开链接失败' });
        }
      }

      for (const folder of snapshot.folders) {
        const resolved = path.resolve(folder);
        if (!isDirectory(resolved)) {
          skipped.push({ type: 'folder', target: folder, reason: '目录不存在或不是有效文件夹' });
          continue;
        }
        try {
          const err = await openFolderPath(resolved);
          if (err) skipped.push({ type: 'folder', target: resolved, reason: String(err) });
          else openedFolders.push(resolved);
        } catch (error) {
          skipped.push({ type: 'folder', target: resolved, reason: error?.message || '打开目录失败' });
        }
      }
    }

    const nextSnapshot = { ...snapshot, suspended: false };
    store.updateTask(task.id, { snapshot: nextSnapshot });
    await store.save();
    onChange();

    return {
      ok: true,
      snapshot: nextSnapshot,
      restoredPins,
      restoredDoc,
      openedUrls,
      openedFolders,
      skipped
    };
  }

  return {
    captureContext,
    suspendContext,
    restoreContext
  };
}

module.exports = {
  isSafeHttpUrl,
  cleanTaskSnapshot,
  summarizeSnapshot,
  clampBoundsToDisplays,
  extractTaskReferences,
  createTaskSnapshotService
};
