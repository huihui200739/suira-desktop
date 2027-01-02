'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');
const recorderExport = require('./recorder-export');
const { InputTelemetryWatcher } = require('./input-telemetry');

function registerRecorderIpc({
  windowIpc, isPro=()=>false, voiceReady=()=>false, transcribe,
  desktopCapturer,
  dialog,
  shell,
  app,
  screen,
  panelNative,
  desktopIcons,
  store,
  addIslandPaths,
  resolveHudHost,
  srcDir
}) {
  let recorderWindow = null;
  let hudWatcher = null;
  let cursorPollTimer = null;
  const videoJobs = require('./video-job').createVideoJobs(windowIpc, srcDir);

  function normalizedBounds(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const x = Number(value.x);
    const y = Number(value.y);
    const width = Number(value.width);
    const height = Number(value.height);
    if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0 || width > 32768 || height > 32768) return null;
    return { x, y, width, height };
  }

  function modeBounds(mode, sourceBounds) {
    let display = null;
    try {
      if (sourceBounds && typeof screen?.getDisplayMatching === 'function') display = screen.getDisplayMatching(sourceBounds);
    } catch {}
    if (!display) {
      try { display = screen?.getPrimaryDisplay?.() || null; } catch {}
    }
    const area = display?.workArea || display?.bounds || { x: 0, y: 0, width: 1280, height: 800 };
    const x0 = Number.isFinite(Number(area.x)) ? Number(area.x) : 0;
    const y0 = Number.isFinite(Number(area.y)) ? Number(area.y) : 0;
    const areaWidth = Math.max(1, Number(area.width) || 1280);
    const areaHeight = Math.max(1, Number(area.height) || 800);
    const requested = mode === 'recording' ? { width: 460, height: 92 } : mode === 'review' ? { width: 1000, height: 720 } : { width: 620, height: 382 };
    const width = Math.max(1, Math.min(requested.width, areaWidth));
    const height = Math.max(1, Math.min(requested.height, areaHeight));
    const centeredX = x0 + Math.round((areaWidth - width) / 2);
    const desiredY = mode === 'setup'
      ? y0 + areaHeight - height - Math.min(72, Math.max(16, Math.round(areaHeight * 0.08)))
      : mode === 'recording' ? y0 + 18 : y0 + Math.round((areaHeight - height) / 2);
    const x = Math.max(x0, Math.min(x0 + areaWidth - width, centeredX));
    const y = Math.max(y0, Math.min(y0 + areaHeight - height, desiredY));
    return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height), areaWidth, areaHeight };
  }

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
    const initial = modeBounds('setup', null);
    const win = windowIpc.create('recorder', {
      x: initial.x,
      y: initial.y,
      width: initial.width,
      height: initial.height,
      minWidth: Math.min(480, initial.areaWidth),
      minHeight: Math.min(310, initial.areaHeight),
      alwaysOnTop: false,
      skipTaskbar: true,
      show: false,
      hasShadow: false,
      thickFrame: false,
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
    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) win.show();
    });
    win.webContents.on?.('render-process-gone', () => desktopIcons?.endRecording());
    win.on('closed', () => {
      desktopIcons?.endRecording();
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

  windowIpc.handle('recorder:set-mode', async (event, payload = {}) => {
    const mode = payload?.mode;
    if (!['setup', 'recording', 'review'].includes(mode)) return { ok: false, error: '无效的录屏窗口状态' };
    if (!recorderWindow || recorderWindow.isDestroyed() || event?.sender !== recorderWindow.webContents) {
      return { ok: false, error: '录屏窗口不可用' };
    }
    if (mode !== 'recording') desktopIcons?.endRecording();
    else if (payload.hideIcons === true) {
      const result = await desktopIcons?.beginRecording();
      if (!result?.ok) return { ok: false, error: result?.error || '无法隐藏桌面图标' };
      if (event.sender !== recorderWindow?.webContents) return { ok: false, error: '录屏已取消' };
    }
    const sourceBounds = normalizedBounds(payload?.sourceBounds);
    const bounds = modeBounds(mode, sourceBounds);
    const minSizes = { setup: [480, 310], recording: [400, 88], review: [640, 460] };
    const [minWidth, minHeight] = minSizes[mode];
    try {
      recorderWindow.setMinimumSize?.(Math.min(minWidth, bounds.areaWidth), Math.min(minHeight, bounds.areaHeight));
      recorderWindow.setAlwaysOnTop?.(mode === 'recording', mode === 'recording' ? 'floating' : 'normal');
      if (typeof recorderWindow.setBounds === 'function') recorderWindow.setBounds({ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }, true);
      else {
        recorderWindow.setSize?.(bounds.width, bounds.height);
        recorderWindow.setPosition?.(bounds.x, bounds.y, true);
      }
      if (mode === 'recording') recorderWindow.show?.();
      recorderWindow.focus?.();
      // Only the live controls must stay out of the recording.
      const exclude = mode === 'recording';
      if (!panelNative?.setExcludeFromCapture?.(recorderWindow, exclude)) {
        recorderWindow.setContentProtection?.(exclude);
      }
      return { ok: true, mode, bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height } };
    } catch (error) {
      desktopIcons?.endRecording();
      return { ok: false, error: error?.message || '切换录屏窗口状态失败' };
    }
  });

  const directory = () => store?.getSettings().recordingDirectory || app.getPath('videos');
  windowIpc.handle('recorder:directory', async (event, pick) => {
    if (!recorderWindow || event.sender !== recorderWindow.webContents) return { ok: false };
    if (pick === true) {
      const result = await dialog.showOpenDialog(recorderWindow, {
        title: '选择录屏保存位置', defaultPath: directory(), properties: ['openDirectory','createDirectory']
      });
      if (!result.canceled && result.filePaths?.[0]) {
        await store.updateSettings({ recordingDirectory: result.filePaths[0] });
      }
    }
    return { ok: true, path: directory() };
  });

  windowIpc.handle('recorder:sources', async (_event, screensOnly) => {
    try {
      const sources = await desktopCapturer.getSources({
        types: screensOnly === true ? ['screen'] : ['screen', 'window'],
        thumbnailSize: { width: 0, height: 0 }
      });
      const displays = screen?.getAllDisplays ? screen.getAllDisplays() : [];
      const primaryDisplay = screen?.getPrimaryDisplay?.() || null;
      const primaryBounds = primaryDisplay?.bounds || null;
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
        const primary = kind === 'screen' && primaryDisplay?.id != null && String(primaryDisplay.id) === String(s.display_id || '');
        return { id: s.id, name: s.name, kind, bounds, primary };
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

  windowIpc.handle('recorder:access',()=>({pro:isPro(),voice:voiceReady()}));
  windowIpc.handle('recorder:save', async (_event, payload) => {
    const requestedFormat = String(payload?.format || 'webm').toLowerCase();
    if (!['webm', 'gif', 'mp4'].includes(requestedFormat)) {
      return { ok: false, error: '不支持的录屏导出格式' };
    }

    if ((payload?.advanced || payload?.speech || (requestedFormat==='gif' && Number(payload?.gif?.delayCs)<4)) && !isPro()) {
      return {ok:false,error:'高帧率和自动字幕需要 Pro'};
    }
    let finalBuf = null;
    if (requestedFormat === 'gif') {
      const gif = payload?.gif;
      const checkedGif = recorderExport.validateGifFrames({
        width: gif?.width,
        height: gif?.height,
        indexed: gif?.indexed === true,
        changes: gif?.changes, paletteBase64: gif?.paletteBase64,
        framesBase64: gif?.framesBase64
      });
      if (!checkedGif.ok) return checkedGif;
      const controller = new AbortController();
      const cancel = () => controller.abort();
      _event.sender?.once?.('destroyed',cancel);
      try {
        finalBuf = await recorderExport.encodeGifAsync({
          signal:controller.signal,
          width: checkedGif.width,
          height: checkedGif.height,
          indexed: gif.indexed === true,
          delayCs: gif.delayCs || 10,
          changes: gif.changes, paletteBase64: gif.paletteBase64,
          framesBase64: gif.framesBase64
        });
      } catch (error) {
        return { ok: false, error: 'GIF 编码失败：' + (error?.message || '未知错误') };
      } finally { _event.sender?.removeListener?.('destroyed',cancel); }
    } else {
      if (!(payload?.bytes instanceof ArrayBuffer) || payload.bytes.byteLength > recorderExport.MAX_VIDEO_BYTES) {
        return { ok: false, error: '录屏数据无效或超过 100MB 限制' };
      }
      const sourceFormat = payload.sourceFormat;
      if (!['webm', 'mp4'].includes(sourceFormat)) return { ok: false, error: '录屏源格式无效' };
      const rawBuf = Buffer.from(payload.bytes);
      const valid = recorderExport.validateRecordingBuffer(rawBuf, sourceFormat);
      if (!valid.ok) return valid;
      if (payload.edit != null) {
        const result = await videoJobs.run(_event.sender, {
          bytes: payload.bytes, format: requestedFormat, edit: payload.edit, advanced: payload.advanced === true
        });
        if (!result.ok) return result;
        finalBuf = result.buffer;
        if (result.format !== requestedFormat) {
          const converted = await recorderExport.remuxWebmToMp4(finalBuf);
          if (!converted.ok) return converted;
          finalBuf = converted.buffer;
        }
      } else if (requestedFormat !== sourceFormat) {
        return { ok: false, error: '转码需要提供视频区间' };
      } else {
        finalBuf = rawBuf;
      }
    }

    const name = 'Suira-Record-' + Date.now() + '.' + requestedFormat;
    const filePath = path.join(directory(), name);
    try {
      await fsp.writeFile(filePath, finalBuf, { flag: 'wx' });
    } catch {
      return { ok:false, error:'无法写入录屏目录，请更换保存位置或检查磁盘空间' };
    }
    let subtitle='';
    if (payload?.speech && requestedFormat!=='gif') {
      try {
        if (!recorderWindow?.isDestroyed()) recorderWindow?.webContents.send('recorder:progress', 'subtitles');
        const text=await require('./record-captions').captions(payload.speech,transcribe,store?.getSettings()?.voiceLanguage || 'zh');
        if (text) {
          await fsp.writeFile(filePath.slice(0,-requestedFormat.length)+'srt','\uFEFF'+text+'\r\n',{flag:'wx'});
          subtitle='已生成同名 SRT 字幕';
        } else subtitle='未检测到讲解人声，未生成字幕';
      } catch {subtitle='视频已保存，生成字幕失败，请检查语音包与可用内存';}
    }
    try { await addIslandPaths([filePath]); } catch { /* file is already saved */ }
    shell.showItemInFolder(filePath);
    return { ok: true, filePath, name, subtitle, format: requestedFormat };
  });

  return {
    open: openRecorderWindow,
    cleanup: () => {
      videoJobs.cancel();
      desktopIcons?.endRecording();
      stopHudWatcher();
      if (recorderWindow && !recorderWindow.isDestroyed()) {
        try { recorderWindow.setAlwaysOnTop?.(false); } catch {}
      }
    },
    getWindow: () => recorderWindow
  };
}

module.exports = { registerRecorderIpc };
