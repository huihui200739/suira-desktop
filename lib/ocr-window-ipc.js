'use strict';

/**
 * 独立「提取文字结果」左图右文对照编辑窗控制器。
 *
 * 从截图覆盖层点「小窗」或按 Tab 时，无损承接原图、识别坐标框与文本/译文，
 * 弹出可拖动、可缩放、可置顶的独立对照编辑窗口。
 */

const path = require('node:path');
const { validatePngBuffer } = require('./ocr');

const MAX_DATA_URL_BYTES = 24 * 1024 * 1024;
const MAX_TEXT_CHARS = 200000;
const MAX_BOXES = 1200;

function isValidPngDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') return false;
  const prefix = 'data:image/png;base64,';
  if (!dataUrl.startsWith(prefix) || dataUrl.length <= prefix.length + 16 || dataUrl.length > MAX_DATA_URL_BYTES) {
    return false;
  }
  try {
    const buffer = Buffer.from(dataUrl.slice(prefix.length), 'base64');
    validatePngBuffer(buffer);
    return true;
  } catch {
    return false;
  }
}

function sanitizeColorEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const safeCss = (v) => (typeof v === 'string' && v.length <= 64 && /^rgba?\([\d.,\s]+\)$/.test(v.trim()) ? v.trim() : '');
  const bgCss = safeCss(raw.bgCss);
  const inkCss = safeCss(raw.inkCss);
  const borderCss = safeCss(raw.borderCss);
  if (!bgCss || !inkCss) return null;
  return {
    bgCss,
    inkCss,
    borderCss: borderCss || inkCss,
    isDark: Boolean(raw.isDark)
  };
}

function sanitizeBoxes(rawBoxes) {
  if (!Array.isArray(rawBoxes)) return [];
  const out = [];
  for (const b of rawBoxes) {
    if (out.length >= MAX_BOXES) break;
    if (!b || typeof b !== 'object') continue;
    const x = Number(b.x);
    const y = Number(b.y);
    const w = Number(b.w);
    const h = Number(b.h);
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) continue;
    const text = String(b.text ?? '').replace(/\u0000/g, '').slice(0, 2000);
    if (!text.trim()) continue;
    const translated = String(b.translated ?? '').replace(/\u0000/g, '').slice(0, 4000);
    const colors = sanitizeColorEntry(b.colors);
    const cx = Math.max(0, Math.min(0.999, x));
    const cy = Math.max(0, Math.min(0.999, y));
    const cw = Math.max(0.001, Math.min(1 - cx, w));
    const ch = Math.max(0.001, Math.min(1 - cy, h));
    let translatedRect;
    if (b.translatedRect && typeof b.translatedRect === 'object') {
      const rx = Number(b.translatedRect.x);
      const ry = Number(b.translatedRect.y);
      const rw = Number(b.translatedRect.w);
      const rh = Number(b.translatedRect.h);
      const rlh = Number(b.translatedRect.lineH);
      if ([rx, ry, rw, rh].every(Number.isFinite) && rw > 0 && rh > 0) {
        const crx = Math.max(0, Math.min(0.999, rx));
        const cry = Math.max(0, Math.min(0.999, ry));
        translatedRect = {
          x: crx,
          y: cry,
          w: Math.max(0.001, Math.min(1 - crx, rw)),
          h: Math.max(0.001, Math.min(1 - cry, rh)),
          ...(Number.isFinite(rlh) && rlh > 0 ? { lineH: Math.max(0.001, Math.min(1, rlh)) } : {})
        };
      }
    }
    const translatedMerged = b.translatedMerged === true;
    out.push({
      x: cx,
      y: cy,
      w: cw,
      h: ch,
      text,
      translated,
      ...(translatedRect ? { translatedRect } : {}),
      ...(translatedMerged ? { translatedMerged: true } : {}),
      ...(colors ? { colors } : {})
    });
  }
  return out;
}

function sanitizeOcrWindowPayload(payload = {}) {
  const hasRawDataUrl = payload?.dataUrl !== undefined && payload?.dataUrl !== null && payload?.dataUrl !== '';
  const dataUrl = typeof payload?.dataUrl === 'string' ? payload.dataUrl : '';
  const validImage = isValidPngDataUrl(dataUrl);
  if (hasRawDataUrl && !validImage) {
    return { ok: false, error: '截图图片数据无效，无法打开提取文字窗口' };
  }
  const text = String(payload?.text ?? '').replace(/\u0000/g, '').slice(0, MAX_TEXT_CHARS);
  const translatedText = String(payload?.translatedText ?? '').replace(/\u0000/g, '').slice(0, MAX_TEXT_CHARS);
  const boxes = validImage ? sanitizeBoxes(payload?.boxes) : [];
  if (!validImage && payload?.closeOverlay !== false) {
    return { ok: false, error: '缺少有效的截图图片，无法切换到对照小窗' };
  }
  if (!validImage && !text.trim()) {
    return { ok: false, error: '缺少可展示的有效图片或识别文字' };
  }
  const width = Math.max(1, Math.min(16384, Math.round(Number(payload?.width) || 0) || 1));
  const height = Math.max(1, Math.min(16384, Math.round(Number(payload?.height) || 0) || 1));
  const mode = payload?.mode === 'translate' ? 'translate' : 'live';
  const rawTarget = String(payload?.targetLang || '').trim().toLowerCase();
  const targetLang = ['zh', 'en', 'ja', 'ko'].includes(rawTarget) ? rawTarget : '';
  return {
    ok: true,
    data: {
      dataUrl: validImage ? dataUrl : '',
      width,
      height,
      text,
      translatedText,
      boxes,
      mode,
      targetLang
    }
  };
}

function registerOcrWindowIpc({
  prepareWindow,
  windowIpc,
  screen,
  nativeImage,
  writeClipboardText,
  writeClipboardImage,
  addTextToShelf,
  closeCaptureOverlay,
  srcDir
}) {
  let ocrWin = null;
  let ocrWinReady = false;
  let ocrWinLoadPromise = null;
  let currentData = null;
  let lastSentSeq = 0;
  let pinned = false;
  let openSeq = 0;

  function computeWindowBounds() {
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const width = Math.max(680, Math.min(980, Math.round(area.width * 0.72)));
    const height = Math.max(440, Math.min(640, Math.round(area.height * 0.72)));
    const x = Math.round(area.x + (area.width - width) / 2);
    const y = Math.round(area.y + (area.height - height) / 2);
    return { x, y, width, height };
  }

  function finishOverlayHandoff(rawPayload) {
    if (rawPayload?.closeOverlay !== false && typeof closeCaptureOverlay === 'function') {
      try { closeCaptureOverlay(); } catch {}
    }
  }

  function deliverDataToWindow(win) {
    if (!win || win.isDestroyed() || !currentData) return false;
    if (currentData.seq > lastSentSeq) {
      win.webContents.send('ocr-window:data', { ...currentData, pinned });
      lastSentSeq = currentData.seq;
    }
    return true;
  }

  async function openWindow(rawPayload = {}) {
    const cleaned = sanitizeOcrWindowPayload(rawPayload);
    if (!cleaned.ok) return cleaned;
    const nextData = { ...cleaned.data, seq: ++openSeq };

    if (ocrWin && !ocrWin.isDestroyed()) {
      currentData = nextData;
      if (!ocrWinReady && ocrWinLoadPromise) {
        const targetWin = ocrWin;
        const loadResult = await ocrWinLoadPromise;
        if (!loadResult?.ok || ocrWin !== targetWin || !ocrWinReady || targetWin.isDestroyed()) {
          return { ok: false, error: loadResult?.error || '无法打开提取文字结果窗口' };
        }
        try {
          if (targetWin.isMinimized()) targetWin.restore();
          targetWin.show();
          targetWin.focus();
          deliverDataToWindow(targetWin);
        } catch (error) {
          return { ok: false, error: error.message || '无法更新提取文字结果窗口' };
        }
        finishOverlayHandoff(rawPayload);
        return { ok: true };
      }
      try {
        if (ocrWin.isMinimized()) ocrWin.restore();
        ocrWin.show();
        ocrWin.focus();
        deliverDataToWindow(ocrWin);
      } catch (error) {
        return { ok: false, error: error.message || '无法更新提取文字结果窗口' };
      }
      finishOverlayHandoff(rawPayload);
      return { ok: true };
    }

    const previousData = currentData;
    currentData = nextData;
    lastSentSeq = 0;
    const bounds = computeWindowBounds();
    const win = windowIpc.create('ocrWindow', {
      ...bounds,
      minWidth: 680,
      minHeight: 420,
      frame: false,
      thickFrame: false,
      transparent: true,
      roundedCorners: true,
      show: false,
      backgroundColor: '#00000000',
      title: '随序 · 提取文字结果',
      alwaysOnTop: pinned,
      webPreferences: {
        preload: path.join(srcDir, '..', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false
      }
    });
    prepareWindow?.(win);
    ocrWin = win;
    ocrWinReady = false;
    win.setMenuBarVisibility(false);
    win.on('closed', () => {
      if (ocrWin === win) {
        ocrWin = null;
        ocrWinReady = false;
        ocrWinLoadPromise = null;
        currentData = null;
        lastSentSeq = 0;
      }
    });

    const loadTask = (async () => {
      try {
        await win.loadFile(path.join(srcDir, 'ocr-window.html'));
        if (ocrWin !== win || win.isDestroyed()) {
          return { ok: false, error: '提取文字结果窗口已关闭' };
        }
        ocrWinReady = true;
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
        deliverDataToWindow(win);
        return { ok: true };
      } catch (error) {
        if (ocrWin === win) {
          ocrWin = null;
          ocrWinReady = false;
          currentData = previousData;
          lastSentSeq = 0;
        }
        if (!win.isDestroyed()) win.destroy();
        return { ok: false, error: error.message || '无法打开提取文字结果窗口' };
      } finally {
        if (ocrWinLoadPromise === loadTask) {
          ocrWinLoadPromise = null;
        }
      }
    })();

    ocrWinLoadPromise = loadTask;
    const result = await loadTask;
    if (!result.ok) return result;
    finishOverlayHandoff(rawPayload);
    return { ok: true };
  }

  windowIpc.handle('ocr-window:open', (_event, payload) => openWindow(payload || {}));

  windowIpc.handle('ocr-window:data', () => {
    if (!currentData) return { ok: false, error: '当前没有识别结果' };
    return { ok: true, ...currentData, pinned };
  });

  windowIpc.handle('ocr-window:pin', (_event, nextPinned) => {
    pinned = Boolean(nextPinned);
    if (ocrWin && !ocrWin.isDestroyed()) {
      ocrWin.setAlwaysOnTop(pinned, 'floating');
    }
    return { ok: true, pinned };
  });

  windowIpc.handle('ocr-window:copy-text', async (_event, rawText) => {
    const text = String(rawText ?? '').replace(/\u0000/g, '').slice(0, MAX_TEXT_CHARS);
    if (!text.trim()) return { ok: false, error: '没有可复制的文字' };
    try {
      await writeClipboardText(text);
      return { ok: true, length: text.length };
    } catch (error) {
      return { ok: false, error: error?.message || '复制失败' };
    }
  });

  windowIpc.handle('ocr-window:copy-image', async (_event, rawDataUrl) => {
    const dataUrl = typeof rawDataUrl === 'string' ? rawDataUrl : '';
    if (!isValidPngDataUrl(dataUrl)) {
      return { ok: false, error: '图片数据无效' };
    }
    try {
      const img = nativeImage.createFromDataURL(dataUrl);
      if (img.isEmpty()) return { ok: false, error: '图片解码失败' };
      await writeClipboardImage(img);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error?.message || '复制图片失败' };
    }
  });

  windowIpc.handle('ocr-window:to-shelf', async (_event, payload = {}) => {
    const text = String(payload?.text ?? '').replace(/\u0000/g, '').trim().slice(0, MAX_TEXT_CHARS);
    if (!text) return { ok: false, error: '没有可加入任务的文字' };
    if (typeof addTextToShelf !== 'function') return { ok: false, error: '任务接口未就绪' };
    try {
      return await addTextToShelf({
        text,
        title: String(payload?.title || '提取文字').trim().slice(0, 120) || '提取文字',
        source: payload?.translated ? 'translate' : 'ocr'
      });
    } catch (error) {
      return { ok: false, error: error?.message || '加入任务失败' };
    }
  });

  return {
    open: openWindow,
    getWindow: () => ocrWin,
    cleanup: () => {
      if (ocrWin && !ocrWin.isDestroyed()) ocrWin.destroy();
      ocrWin = null;
      ocrWinReady = false;
      ocrWinLoadPromise = null;
      currentData = null;
      lastSentSeq = 0;
    }
  };
}

module.exports = {
  sanitizeOcrWindowPayload,
  sanitizeBoxes,
  registerOcrWindowIpc
};
