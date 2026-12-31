'use strict';

const { resolvePreviewResizeRequest } = require('./display-geometry');

function registerClipboardPreviewIpc({
  windowIpc,
  screen,
  Menu,
  panelNative,
  getWindow,
  getActiveState,
  nextRequestSeq,
  buildPayload,
  syncBounds,
  closePreview,
  getExpectedSize,
  setExpectedSize
}) {
  windowIpc.handle('clipboard-preview:data', () => buildPayload(nextRequestSeq(), 0));

  windowIpc.handle('clipboard-preview:navigate', async (_event, delta) => {
    const seq = nextRequestSeq();
    const step = Number(delta) < 0 ? -1 : 1;
    const result = await buildPayload(seq, step);
    if (result?.ok && !result.stale && result.item) syncBounds(result.item);
    return result;
  });

  let activePreviewDrag = null;
  let activePreviewDragCleanup = null;
  function stopPreviewDrag() {
    if (activePreviewDragCleanup) {
      try { activePreviewDragCleanup(); } catch {}
      activePreviewDragCleanup = null;
    }
    if (!activePreviewDrag) return false;
    const handle = activePreviewDrag;
    activePreviewDrag = null;
    return Boolean(handle.stop());
  }

  windowIpc.handle('clipboard-preview:close', (_event, expected) => {
    // An action can complete between the next request and its renderer notification.
    if (expected) {
      const active = getActiveState();
      if (expected.session !== active.session || expected.seq !== active.seq || expected.itemId !== active.itemId) {
        return { ok:false, stale:true };
      }
    }
    stopPreviewDrag();
    closePreview(true);
    return { ok: true };
  });

  if (typeof windowIpc.handleSync === 'function') {
    windowIpc.handleSync('clipboard-preview:drag-start', (event) => {
      const win = getWindow();
      if (!win || win.isDestroyed() || !win.isVisible() || event.sender !== win.webContents) return null;
      const bounds = win.getBounds();
      if (typeof panelNative?.startNativeDrag !== 'function') return { started: false, bounds };
      stopPreviewDrag();
      const onStop = () => { stopPreviewDrag(); };
      const handle = panelNative.startNativeDrag(win, {
        screen,
        expectedSize: () => getExpectedSize(),
        thresholdPx: 3,
        minVisiblePx: 48,
        onMoved: () => {
          if (!win.isDestroyed()) {
            try { win.webContents.send('clipboard-preview:drag-moved'); } catch {}
          }
        },
        onEnd: (moved) => {
          if (activePreviewDrag === handle) {
            activePreviewDrag = null;
            if (activePreviewDragCleanup) {
              try { activePreviewDragCleanup(); } catch {}
              activePreviewDragCleanup = null;
            }
          }
          if (!win.isDestroyed()) {
            try { win.webContents.send('clipboard-preview:drag-ended', Boolean(moved)); } catch {}
          }
        }
      });
      if (!handle) return { started: false, bounds };
      activePreviewDrag = handle;
      if (typeof win.on === 'function' && typeof win.removeListener === 'function') {
        win.on('hide', onStop);
        win.on('closed', onStop);
        activePreviewDragCleanup = () => {
          try { win.removeListener('hide', onStop); } catch {}
          try { win.removeListener('closed', onStop); } catch {}
        };
      }
      return { started: true, bounds };
    });
    windowIpc.handleSync('clipboard-preview:drag-end', (event) => {
      const win = getWindow();
      if (!win || event.sender !== win.webContents) return false;
      return stopPreviewDrag();
    });
  }

  windowIpc.on('clipboard-preview:move', (event, point) => {
    const win = getWindow();
    if (!win || win.isDestroyed() || !win.isVisible() || event.sender !== win.webContents) return;
    if (![point?.x, point?.y].every(Number.isFinite)) return;
    const x = Math.round(point.x);
    const y = Math.round(point.y);
    const area = screen.getDisplayNearestPoint({ x, y }).workArea;
    const expected = getExpectedSize();
    const cur = win.getBounds();
    const w = expected?.width || cur.width;
    const h = expected?.height || cur.height;
    const minVisX = Math.min(48, Math.max(24, w));
    const minVisY = Math.min(48, Math.max(24, h));
    const nx = Math.max(area.x - w + minVisX, Math.min(area.x + area.width - minVisX, x));
    const ny = Math.max(area.y, Math.min(area.y + area.height - minVisY, y));
    if (panelNative?.moveWindow) {
      const phys = screen.dipToScreenPoint ? screen.dipToScreenPoint({ x: nx, y: ny }) : { x: nx, y: ny };
      if (panelNative.moveWindow(win, Math.round(phys.x), Math.round(phys.y))) return;
    }
    win.setPosition(nx, ny);
    if (expected) {
      const after = win.getBounds();
      if (after.width !== expected.width || after.height !== expected.height) {
        win.setBounds({ x: after.x, y: after.y, width: expected.width, height: expected.height });
      }
    }
  });

  windowIpc.handle('clipboard-preview:resize', (event, payload) => {
    const win = getWindow();
    if (!win || win.isDestroyed() || !win.isVisible() || event.sender !== win.webContents) {
      return { ok: false, error: '预览窗口未打开' };
    }
    const currentBounds = win.getBounds();
    const area = screen.getDisplayMatching(currentBounds).workArea;
    const res = resolvePreviewResizeRequest({
      payload,
      activeState: getActiveState(),
      currentBounds,
      workArea: area,
      pad: 24
    });
    if (!res.ok) return res;
    setExpectedSize({ width: res.width, height: res.height });
    win.setBounds({ x: res.x, y: res.y, width: res.width, height: res.height });
    return res;
  });

  windowIpc.handle('clipboard-preview:context-menu', (event, payload) => {
    const win = getWindow();
    if (!win || win.isDestroyed() || !win.isVisible() || event.sender !== win.webContents || win.__contextMenuOpen) {
      return { ok: false, canceled: true };
    }
    const index = Math.max(0, Math.round(Number(payload?.index) || 0));
    const total = Math.max(1, Math.round(Number(payload?.total) || 1));
    return new Promise((resolve) => {
      let chosen = '';
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      const pick = (command) => () => { chosen = command; };
      const template = [
        { label: '复制图片', accelerator: 'CmdOrCtrl+C', click: pick('copy') },
        { label: '钉在桌面', accelerator: 'P', click: pick('pin') },
        { label: '改图', accelerator: 'E', click: pick('edit') },
        { label: '另存原图…', accelerator: 'CmdOrCtrl+S', click: pick('save') },
        { type: 'separator' },
        ...(total > 1 ? [
          { label: `上一条（${index + 1} / ${total}）`, enabled: index > 0, click: pick('prev') },
          { label: `下一条（${index + 1} / ${total}）`, enabled: index < total - 1, click: pick('next') },
          { type: 'separator' }
        ] : []),
        { label: '放大窗口', accelerator: '+', click: pick('zoom-in') },
        { label: '缩小窗口', accelerator: '-', click: pick('zoom-out') },
        { label: '原始 / 适应大小', accelerator: '0', click: pick('zoom-reset') },
        { type: 'separator' },
        { label: '关闭预览', accelerator: 'Esc', click: pick('close') }
      ];
      const menu = Menu.buildFromTemplate(template);
      const onClosed = () => done({ ok: false, canceled: true });
      win.once('closed', onClosed);
      win.__contextMenuOpen = true;
      menu.popup({
        window: win,
        callback: () => {
          win.removeListener('closed', onClosed);
          if (!win.isDestroyed() && chosen !== 'close') {
            try { win.focus(); } catch {}
          }
          setTimeout(() => {
            if (!win.isDestroyed()) win.__contextMenuOpen = false;
          }, 80);
          done(chosen ? { ok: true, command: chosen } : { ok: true, canceled: true, command: '' });
        }
      });
    });
  });
}

module.exports = { registerClipboardPreviewIpc };
