'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');
const recorderExport = require('./recorder-export');
const { InputTelemetryWatcher } = require('./input-telemetry');

function registerRecorderIpc({
  windowIpc,
  desktopCapturer,
  dialog,
  shell,
  app,
  screen,
  getMainWindow,
  addIslandPaths,
  resolveHudHost,
  srcDir
}) {
  let recorderWindow = null;
  let hudWatcher = null;

  function stopHudWatcher() {
    if (hudWatcher) {
      hudWatcher.stop();
      hudWatcher = null;
    }
  }

  windowIpc.handle('recorder:open', async () => {
    if (recorderWindow && !recorderWindow.isDestroyed()) {
      recorderWindow.show();
      recorderWindow.focus();
      return { ok: true };
    }
    const win = windowIpc.create('recorder', {
      width: 820,
      height: 580,
      minWidth: 600,
      minHeight: 440,
      title: '随序 · 轻量美化录屏',
      webPreferences: {
        preload: path.join(srcDir, '..', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });
    recorderWindow = win;
    win.setMenuBarVisibility(false);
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
  });

  windowIpc.handle('recorder:sources', async () => {
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 0, height: 0 }
      });
      return { ok: true, sources: sources.map(s => ({ id: s.id, name: s.name })) };
    } catch (error) {
      return { ok: false, error: error.message || '读取屏幕源失败', sources: [] };
    }
  });

  windowIpc.handle('recorder:start-hud', async (_event, options = {}) => {
    stopHudWatcher();
    if (!recorderWindow || recorderWindow.isDestroyed()) return { ok: false };
    const wantKeys = Boolean(options?.keyHud);
    const wantClicks = options?.clickZoom !== false;
    if (!wantKeys && !wantClicks) return { ok: true, watching: false };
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
        if (ev.type === 'click' && screen?.getDisplayNearestPoint) {
          try {
            bounds = screen.getDisplayNearestPoint({ x: ev.x, y: ev.y })?.bounds || null;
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
    cleanup: stopHudWatcher,
    getWindow: () => recorderWindow
  };
}

module.exports = { registerRecorderIpc };
