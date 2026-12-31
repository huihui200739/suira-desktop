'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { captureNative } = require('./native-capture');
const { StepShotSession, exportStepShotMarkdown, exportStepShotLongImage } = require('./stepshot');

function registerStepShotIpc({
  windowIpc, isPro=()=>false,
  desktopCapturer,
  dialog,
  shell,
  app,
  screen,
  nativeImage,
  writeClipboardImage,
  foregroundProbe,
  readyCaptureHost,
  resolveHudHost,
  openMarkdownSop,
  toastToUser,
  srcDir
}) {
  let stepWindow = null;
  let session = null;

  function sendToStepWindow(channel, payload) {
    if (stepWindow && !stepWindow.isDestroyed()) {
      stepWindow.webContents.send(channel, payload);
    }
  }

  async function captureDisplayFrameAt(point) {
    const displays = screen?.getAllDisplays ? screen.getAllDisplays() : [];
    const targetDisplay = screen.getDisplayNearestPoint(point);
    const bounds = targetDisplay.bounds;
    const scaleFactor = Number(targetDisplay.scaleFactor) || 1;

    // 优先使用原生高分采集器，失败时平滑回退到 Electron desktopCapturer
    if (process.platform === 'win32' && typeof readyCaptureHost === 'function') {
      try {
        const exe = await readyCaptureHost();
        if (exe) {
          const frames = await captureNative(exe);
          const pixel = screen.dipToScreenPoint(point);
          const best = frames.find(frame => pixel.x >= frame.x && pixel.x < frame.x + frame.width
            && pixel.y >= frame.y && pixel.y < frame.y + frame.height);
          if (best?.dataUrl?.startsWith('data:image/png;base64,')) {
            const buffer = Buffer.from(best.dataUrl.slice('data:image/png;base64,'.length), 'base64');
            return { buffer, displayBounds: bounds, scaleFactor };
          }
        }
      } catch { /* fallback to desktopCapturer */ }
    }

    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: {
        width: Math.max(1, Math.round(bounds.width * scaleFactor)),
        height: Math.max(1, Math.round(bounds.height * scaleFactor))
      },
      fetchWindowIcons: false
    });
    const matched = sources.find(s => String(s.display_id) === String(targetDisplay.id))
      || (displays.length === 1 && sources.length === 1 ? sources[0] : null);
    if (!matched || matched.thumbnail.isEmpty()) {
      throw new Error('无法采集当前屏幕画面');
    }
    return {
      buffer: matched.thumbnail.toPNG(),
      displayBounds: bounds,
      scaleFactor
    };
  }

  function ensureSession() {
    if (session) return session;
    session = new StepShotSession({
      userDataDir: app.getPath('userData'),
      resolveHost: resolveHudHost,
      captureFrame: captureDisplayFrameAt,
      toScreenPoint: point => screen.screenToDipPoint?.(point) || point,
      getForegroundWindow: point => foregroundProbe.queryAt(screen.dipToScreenPoint?.(point) || point),
      getIgnoreBounds: () => (stepWindow && !stepWindow.isDestroyed() && stepWindow.isVisible() ? stepWindow.getBounds() : null),
      onStep: (step, status) => {
        sendToStepWindow('stepshot:step', { step, status });
      },
      onStatus: (status) => {
        sendToStepWindow('stepshot:status', status);
        if (stepWindow && !stepWindow.isDestroyed()) {
          stepWindow.setAlwaysOnTop(Boolean(status.recording), 'floating');
        }
      },
      onError: (message) => {
        sendToStepWindow('stepshot:error', { error: String(message || '步骤捕获出错') });
      }
    });
    return session;
  }

  async function openStepShotWindow(sender) {
    if (stepWindow && !stepWindow.isDestroyed()) {
      stepWindow.show();
      stepWindow.focus();
      return { ok: true };
    }
    const win = windowIpc.create('stepshot', {
      width: 780,
      height: 600,
      minWidth: 520,
      minHeight: 420,
      title: '随序 · StepShot 步骤捕手',
      alwaysOnTop: false,
      webPreferences: {
        preload: path.join(srcDir, '..', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });
    stepWindow = win;
    win.setMenuBarVisibility(false);
    win.on('closed', () => {
      if (stepWindow !== win) return;
      stepWindow = null;
      session?.stop();
    });
    try {
      await win.loadFile(path.join(srcDir, 'stepshot.html'));
      return { ok: true };
    } catch (error) {
      if (stepWindow === win) stepWindow = null;
      if (!win.isDestroyed()) win.destroy();
      return { ok: false, error: error.message || '无法打开步骤捕手窗口' };
    }
  }

  windowIpc.handle('stepshot:open', event => openStepShotWindow(event.sender));
  windowIpc.handle('stepshot:state', () => {
    const s = ensureSession();
    return {
      ok: true,
      status: s.getStatus(),
      steps: s.getSteps({ includeDataUrl: true })
    };
  });
  windowIpc.handle('stepshot:start', async event => {
    const s = ensureSession();
    const res = await s.start();
    if (res.ok && stepWindow && !stepWindow.isDestroyed()) {
      stepWindow.setAlwaysOnTop(true, 'floating');
    }
    return { ...res, steps: s.getSteps({ includeDataUrl: true }) };
  });
  windowIpc.handle('stepshot:stop', () => {
    const s = ensureSession();
    const res = s.stop();
    if (stepWindow && !stepWindow.isDestroyed()) {
      stepWindow.setAlwaysOnTop(false);
      stepWindow.show();
      stepWindow.focus();
    }
    return { ...res, steps: s.getSteps({ includeDataUrl: true }) };
  });
  windowIpc.handle('stepshot:update-step', (_event, payload) => {
    const s = ensureSession();
    const res = s.updateStepCaption(payload?.id ?? payload?.index, payload?.caption);
    return { ...res, steps: s.getSteps({ includeDataUrl: true }) };
  });
  windowIpc.handle('stepshot:delete-step', (_event, payload) => {
    const s = ensureSession();
    const res = s.deleteStep(payload?.id ?? payload?.index);
    return { ...res, status: s.getStatus(), steps: s.getSteps({ includeDataUrl: true }) };
  });
  windowIpc.handle('stepshot:restore-step', () => {
    const s = ensureSession();
    const res = s.restoreStep();
    return { ...res, status: s.getStatus(), steps: s.getSteps({ includeDataUrl: true }) };
  });
  windowIpc.handle('stepshot:move-step', (_event, payload) => {
    const s = ensureSession();
    const res = s.moveStep(payload?.fromIndex, payload?.toIndex);
    return { ...res, steps: s.getSteps({ includeDataUrl: true }) };
  });
  windowIpc.handle('stepshot:clear', () => {
    const s = ensureSession();
    s.clear();
    return { ok: true, status: s.getStatus(), steps: [] };
  });
  // Only a completed output costs quota. Serialize the four output paths so
  // simultaneous exports cannot both pass the last remaining check.
  let exporting = false;
  function handleExport(channel, run) {
    windowIpc.handle(channel, async (event, payload) => {
      if (exporting) return { ok: false, error: '正在导出上一次的步骤图' };
      exporting = true;
      try {
        return await run(event, payload);
      } finally {
        exporting = false;
      }
    });
  }
  handleExport('stepshot:pdf', async event => {
    if (!isPro()) return {ok:false,error:'高级模板与 PDF 导出需要 Pro'};
    if (!ensureSession().steps.length || event.sender!==stepWindow?.webContents) return {ok:false,error:'请先捕获步骤'};
    const picked=await dialog.showSaveDialog(stepWindow,{title:'导出步骤指南',defaultPath:'随序操作指南.pdf',
      filters:[{name:'PDF',extensions:['pdf']}]});
    if (picked.canceled || !picked.filePath) return {ok:false,canceled:true};
    try {
      const pdf=await event.sender.printToPDF({pageSize:'A4',printBackground:true});
      await fs.writeFile(picked.filePath,pdf);
      shell.showItemInFolder(picked.filePath);
      return {ok:true};
    } catch { return {ok:false,error:'PDF 导出失败，请检查保存位置'}; }
  });
  handleExport('stepshot:export-markdown', async (_event, payload = {}) => {
    const s = ensureSession();
    if (!s.steps.length) return { ok: false, error: '还没有捕获任何步骤' };
    const title = String(payload?.title || '操作步骤指南').trim().slice(0, 120) || '操作步骤指南';
    const safeName = title.replace(/[\\/:*?"<>|]/g, '_') || 'StepShot-SOP';
    const picked = await dialog.showSaveDialog(stepWindow && !stepWindow.isDestroyed() ? stepWindow : null, {
      title: '导出 Markdown 图文 SOP',
      defaultPath: path.join(app.getPath('documents'), `${safeName}.md`),
      filters: [{ name: 'Markdown 文档', extensions: ['md'] }]
    });
    if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
    const exported = await exportStepShotMarkdown(s.steps, {
      title,
      outputFile: picked.filePath,
      imageUrlMode: 'relative'
    });
    if (exported.ok && exported.filePath) {
      shell.showItemInFolder(exported.filePath);
      toastToUser?.(`已生成 ${exported.stepCount} 步图文 SOP 教程`, 'info');
    }
    return exported;
  });
  handleExport('stepshot:open-in-markdown', async (_event, payload = {}) => {
    const s = ensureSession();
    if (!s.steps.length) return { ok: false, error: '还没有捕获任何步骤' };
    const fallbackTitle = `步骤教程 · ${new Date().toLocaleDateString('zh-CN')}`;
    const title = String(payload?.title || '').trim().slice(0, 120) || fallbackTitle;
    const root = path.join(app.getPath('userData'), 'stepshot-assets');
    await fs.mkdir(root, { recursive: true });
    const outDir = await fs.mkdtemp(path.join(root, 'sop-'));
    const exported = await exportStepShotMarkdown(s.steps, {
      title,
      outputDir: outDir,
      imageUrlMode: 'relative'
    });
    if (!exported.ok) return exported;
    if (typeof openMarkdownSop === 'function') {
      const opened = await openMarkdownSop({ filePath: exported.filePath });
      return { ...exported, ...opened };
    }
    return exported;
  });
  handleExport('stepshot:copy-long-image', async (_event, payload = {}) => {
    const s = ensureSession();
    if (!s.steps.length) return { ok: false, error: '还没有捕获任何步骤' };
    const stitched = await exportStepShotLongImage(s.steps, {
      title: payload?.title,
      maxWidth: payload?.maxWidth || 1200
    });
    if (!stitched.ok) return stitched;
    const img = nativeImage.createFromBuffer(stitched.buffer);
    if (img.isEmpty()) return { ok: false, error: '步骤长图生成失败' };
    await writeClipboardImage(img);
    toastToUser?.(`已复制 ${stitched.stepCount} 步高清步骤长图`, 'info');
    return { ok: true, width: stitched.width, height: stitched.height, stepCount: stitched.stepCount };
  });
  handleExport('stepshot:export-long-image', async (_event, payload = {}) => {
    const s = ensureSession();
    if (!s.steps.length) return { ok: false, error: '还没有捕获任何步骤' };
    const title = String(payload?.title || '步骤长图').trim().slice(0, 120) || '步骤长图';
    const safeName = title.replace(/[\\/:*?"<>|]/g, '_') || 'StepShot-Guide';
    const picked = await dialog.showSaveDialog(stepWindow && !stepWindow.isDestroyed() ? stepWindow : null, {
      title: '保存高清步骤长图',
      defaultPath: path.join(app.getPath('pictures'), `${safeName}.png`),
      filters: [{ name: 'PNG 图片', extensions: ['png'] }]
    });
    if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
    const stitched = await exportStepShotLongImage(s.steps, {
      title,
      outputFile: picked.filePath,
      maxWidth: payload?.maxWidth || 1200
    });
    if (stitched.ok && stitched.filePath) {
      shell.showItemInFolder(stitched.filePath);
      toastToUser?.(`已保存步骤长图 (${stitched.width}×${stitched.height})`, 'info');
    }
    return {
      ok: stitched.ok,
      error: stitched.error,
      width: stitched.width,
      height: stitched.height,
      stepCount: stitched.stepCount,
      filePath: stitched.filePath
    };
  });

  return {
    open: openStepShotWindow,
    getSession: () => session,
    cleanup: () => {
      session?.dispose();
      session = null;
    }
  };
}

module.exports = { registerStepShotIpc };
