'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');
const recorderExport = require('./recorder-export');
const { InputTelemetryWatcher } = require('./input-telemetry');

function registerRecorderIpc({
  windowIpc,
  requireTrial,
  desktopCapturer,
  dialog,
  shell,
  app,
  screen,
  panelNative,
  getMainWindow,
  addIslandPaths,
  resolveHudHost,
  srcDir
}) {
  let recorderWindow = null;
  let hudWatcher = null;
  let cursorPollTimer = null;

  function stopHudWatcher() {
    if (cursorPollTimer) {
      clearInterval(cursorPollTimer);
      cursorPollTimer = null;
    }
    if (hudWatcher) {
      hudWatcher.stop();
      hudWatcher = null;
    }
  }

  async function openRecorderWindow(sender) {
    if (recorderWindow && !recorderWindow.isDestroyed()) {
      recorderWindow.show();
      recorderWindow.focus();
      return { ok: true };
    }
    const blocked = requireTrial && await requireTrial(sender);
    if (blocked) return blocked;
    const win = windowIpc.create('recorder', {
      width: 880,
      height: 620,
      minWidth: 680,
      minHeight: 500,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      roundedCorners: true,
      title: '随序 · 轻量美化录屏',
      webPreferences: {
        preload: path.join(srcDir, '..', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false
      }
    });
    recorderWindow = win;
    win.setMenuBarVisibility(false);
    const excludeFromCapture = () => {
      if (win.isDestroyed()) return;
      // WDA_EXCLUDEFROMCAPTURE (0x11) hides the recorder window from screen capture
      // while keeping it visible on screen, preventing hall-of-mirrors recursion.
      const applied = Boolean(panelNative?.setExcludeFromCapture?.(win, true));
      if (!applied && typeof win.setContentProtection === 'function') {
        try { win.setContentProtection(true); } catch {}
      }
    };
    excludeFromCapture();
    win.on('ready-to-show', excludeFromCapture);
    win.on('show', excludeFromCapture);
    win.on('closed', () => {
      stopHudWatcher();
      if (recorderWindow === win) recorderWindow = null;
    });
    try {
      await win.loadFile(path.join(srcDir, 'recorder.html'));
      return { ok: true };
    } catch (error) {
      stopHudWatcher();
      if (recorderWindow === win) recorderWindow = null;
      if (!win.isDestroyed()) win.destroy();
      return { ok: false, error: error.message || '打开录屏窗口失败' };
    }
  }

  windowIpc.handle('recorder:open', event => openRecorderWindow(event.sender));

  windowIpc.handle('recorder:sources', async () => {
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 0, height: 0 }
      });
      const displays = screen?.getAllDisplays ? screen.getAllDisplays() : [];
      const primaryBounds = screen?.getPrimaryDisplay?.()?.bounds || null;
      const selfSourceId = recorderWindow && !recorderWindow.isDestroyed() && typeof recorderWindow.getMediaSourceId === 'function'
        ? String(recorderWindow.getMediaSourceId() || '')
        : '';
      const selfTitle = '随序 · 轻量美化录屏';
      const filtered = sources.filter(s => {
        const id = String(s.id || '');
        const kind = id.startsWith('screen:') ? 'screen' : 'window';
        if (kind === 'window') {
          if (selfSourceId && id === selfSourceId) return false;
          const title = String(s.name || '').trim();
          if (!title || title === selfTitle) return false;
        }
        return true;
      });
      const mapped = filtered.map(s => {
        const kind = String(s.id || '').startsWith('screen:') ? 'screen' : 'window';
        let bounds = null;
        if (kind === 'screen') {
          const matched = displays.find(d => String(d.id) === String(s.display_id || ''));
          const b = matched?.bounds || primaryBounds;
          if (b && b.width > 0 && b.height > 0) {
            bounds = { x: b.x, y: b.y, width: b.width, height: b.height };
          }
        }
        return { id: s.id, name: s.name, kind, bounds };
      });
      mapped.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'screen' ? -1 : 1));
      return { ok: true, sources: mapped };
    } catch (error) {
      return { ok: false, error: error.message || '读取屏幕源失败', sources: [] };
    }
  });

  windowIpc.handle('recorder:start-hud', async (_event, options = {}) => {
    stopHudWatcher();
    if (!recorderWindow || recorderWindow.isDestroyed()) return { ok: false };
    const sourceKind = options?.sourceKind === 'window' ? 'window' : 'screen';
    const rawBounds = options?.sourceBounds;
    const sourceBounds = rawBounds
      && Number.isFinite(Number(rawBounds.width)) && Number(rawBounds.width) > 0
      && Number.isFinite(Number(rawBounds.height)) && Number(rawBounds.height) > 0
      ? {
          x: Number(rawBounds.x) || 0,
          y: Number(rawBounds.y) || 0,
          width: Number(rawBounds.width),
          height: Number(rawBounds.height)
        }
      : null;
    const inSourceBounds = (pt) => !sourceBounds || (
      pt.x >= sourceBounds.x
      && pt.x <= sourceBounds.x + sourceBounds.width
      && pt.y >= sourceBounds.y
      && pt.y <= sourceBounds.y + sourceBounds.height
    );
    const wantKeys = Boolean(options?.keyHud);
    // Window capture lacks live HWND rect from desktopCapturer; only map pointer zoom on screen sources.
    const wantClicks = sourceKind === 'screen' && options?.clickZoom !== false;
    const wantCursor = sourceKind === 'screen' && options?.cursorFollow !== false && wantClicks;
    if (!wantKeys && !wantClicks) return { ok: true, watching: false };
    if (wantCursor && screen?.getCursorScreenPoint) {
      let lastX = null;
      let lastY = null;
      cursorPollTimer = setInterval(() => {
        if (!recorderWindow || recorderWindow.isDestroyed()) {
          stopHudWatcher();
          return;
        }
        try {
          const pt = screen.getCursorScreenPoint();
          if (!inSourceBounds(pt)) return;
          if (lastX !== null && Math.abs(pt.x - lastX) < 1 && Math.abs(pt.y - lastY) < 1) return;
          lastX = pt.x;
          lastY = pt.y;
          const bounds = sourceBounds || screen.getDisplayNearestPoint?.(pt)?.bounds || null;
          recorderWindow.webContents.send('recorder:hud-event', { type: 'move', x: pt.x, y: pt.y, bounds });
        } catch {}
      }, 33);
    }
    hudWatcher = new InputTelemetryWatcher({
      mode: 'hud',
      pollMs: 20,
      skipKeys: !wantKeys,
      skipClicks: !wantClicks,
      userDataDir: app.getPath('userData'),
      resolveHost: resolveHudHost,
      onEvent: (ev) => {
        if (!recorderWindow || recorderWindow.isDestroyed()) return;
        let bounds = null;
        if (ev.type === 'click') {
          const point = screen?.screenToDipPoint?.({ x: ev.x, y: ev.y }) || { x: ev.x, y: ev.y };
          ev = { ...ev, ...point };
          if (!inSourceBounds(point)) return;
          try {
            bounds = sourceBounds || screen?.getDisplayNearestPoint?.({ x: ev.x, y: ev.y })?.bounds || null;
          } catch {}
        }
        recorderWindow.webContents.send('recorder:hud-event', { ...ev, bounds });
      }
    });
    const ok = await hudWatcher.start();
    return { ok };
  });

  windowIpc.handle('recorder:stop-hud', () => {
    stopHudWatcher();
    return { ok: true };
  });

  windowIpc.handle('recorder:save', async (_event, payload) => {
    const requestedFormat = String(payload?.format || 'webm').toLowerCase();
    if (!['webm', 'gif', 'mp4'].includes(requestedFormat)) {
      return { ok: false, error: '不支持的录屏导出格式' };
    }

    let finalBuf = null;
    if (requestedFormat === 'gif') {
      const gif = payload?.gif;
      const checkedGif = recorderExport.validateGifFrames({
        width: gif?.width,
        height: gif?.height,
        framesBase64: gif?.framesBase64
      });
      if (!checkedGif.ok) return checkedGif;
      try {
        finalBuf = await recorderExport.encodeGifAsync({
          width: checkedGif.width,
          height: checkedGif.height,
          delayCs: gif.delayCs || 10,
          framesBase64: gif.framesBase64
        });
      } catch (error) {
        return { ok: false, error: 'GIF 编码失败：' + (error?.message || '未知错误') };
      }
    } else {
      const MAX_BYTES = recorderExport.MAX_VIDEO_BYTES;
      const MAX_B64 = Math.ceil(MAX_BYTES / 3) * 4 + 16;
      const b64 = typeof payload?.base64 === 'string' ? payload.base64.trim() : '';
      if (!b64 || b64.length > MAX_B64 || !/^[A-Za-z0-9+/]+=*$/.test(b64)) {
        return { ok: false, error: '录屏数据无效或超过 100MB 限制' };
      }
      const sourceFormat = String(payload?.sourceFormat || requestedFormat).toLowerCase();
      // Only allow same-container direct save or WebM -> MP4 transcoding
      const allowedPair = (sourceFormat === requestedFormat) || (requestedFormat === 'mp4' && sourceFormat === 'webm');
      if (!allowedPair) {
        return { ok: false, error: `不支持将 ${sourceFormat} 封装保存为 ${requestedFormat}` };
      }
      const rawBuf = Buffer.from(b64, 'base64');
      const valid = recorderExport.validateRecordingBuffer(rawBuf, sourceFormat);
      if (!valid.ok) return valid;

      if (requestedFormat === 'mp4' && sourceFormat === 'webm') {
        const converted = await recorderExport.remuxWebmToMp4(rawBuf);
        if (!converted.ok) return converted;
        finalBuf = converted.buffer;
      } else {
        finalBuf = rawBuf;
      }
    }

    const meta = {
      webm: { ext: 'webm', label: 'WebM 视频' },
      gif: { ext: 'gif', label: 'GIF 动图' },
      mp4: { ext: 'mp4', label: 'MP4 视频' }
    }[requestedFormat];

    const owner = recorderWindow && !recorderWindow.isDestroyed() ? recorderWindow : getMainWindow();
    const picked = await dialog.showSaveDialog(owner, {
      title: '保存美化录屏',
      defaultPath: path.join(app.getPath('downloads'), `Suira-Record-${Date.now()}.${meta.ext}`),
      filters: [{ name: meta.label, extensions: [meta.ext] }]
    });
    if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
    const chosenExt = path.extname(picked.filePath).toLowerCase();
    if (chosenExt !== `.${meta.ext}`) {
      return { ok: false, error: `保存文件扩展名必须为 .${meta.ext}` };
    }
    await fsp.writeFile(picked.filePath, finalBuf);
    await addIslandPaths([picked.filePath]);
    shell.showItemInFolder(picked.filePath);
    return { ok: true, filePath: picked.filePath, name: path.basename(picked.filePath), format: requestedFormat };
  });

  return {
    open: openRecorderWindow,
    cleanup: stopHudWatcher,
    getWindow: () => recorderWindow
  };
}

module.exports = { registerRecorderIpc };
