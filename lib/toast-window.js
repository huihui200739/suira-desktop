'use strict';

/**
 * Frameless, non-focus-stealing desktop Actionable Toast window manager.
 * Displays bottom-right screenshot previews and action errors without taking focus.
 */

const path = require('node:path');

const appRoot = path.resolve(__dirname, '..');
const PREVIEW_SHADOW_INSET = 22;
const PREVIEW_EXIT_MS = 175;
const COMPACT_ACTION_WIDTH = 226;
const COMPACT_ACTION_HEIGHT = 38;
const COMPACT_ACTION_GAP = 8;

function createToastWindowController({ windowIpc, screen, onAction, onDismiss, startDrag }) {
  let toastWin = null;
  let active = null;
  let seq = 0;
  let exitTimer = null;

  function applyShape(win, entry, hovered = false) {
    if (process.platform === 'win32') win.setShape(hovered ? entry.hoverShape : entry.shape);
  }

  function clearActive(reason) {
    const entry = active;
    if (entry?.timer) clearTimeout(entry.timer);
    active = null;
    if (entry) onDismiss?.(entry.context, reason);
  }

  function cancelExit() {
    clearTimeout(exitTimer);
    exitTimer = null;
  }

  function scheduleExpiry(entry) {
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    const delay = Math.max(0, Math.min(entry.remainingMs, entry.hardExpiresAt - Date.now()));
    entry.expiresAt = Date.now() + delay;
    entry.timer = setTimeout(() => {
      if (active === entry) hide();
    }, delay);
  }

  function ensureWindow() {
    if (toastWin && !toastWin.isDestroyed()) return toastWin;
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const width = 388;
    const height = 112;
    const x = Math.round(area.x + area.width - width - 16);
    const y = Math.round(area.y + area.height - height - 16);
    const win = windowIpc.create('toast', {
      x, y, width, height,
      show: false,
      frame: false,
      thickFrame: false,
      hasShadow: false,
      transparent: true,
      resizable: false,
      focusable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      backgroundColor: '#00000000',
      title: '随序 · 快捷反馈',
      webPreferences: {
        preload: path.join(appRoot, 'toast-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false
      }
    });
    win.setAlwaysOnTop(true, 'floating');
    win.__loaded = win.loadFile(path.join(appRoot, 'src', 'toast-overlay.html'));
    win.__loaded.catch(() => {});
    win.setMenuBarVisibility(false);
    win.on('closed', () => {
      if (toastWin === win) {
        toastWin = null;
        cancelExit();
        clearActive('closed');
      }
    });
    toastWin = win;
    return win;
  }

  function hide({ immediate = false, reason = 'dismiss' } = {}) {
    const entry = active;
    const win = toastWin;
    clearActive(reason);
    if (!win || win.isDestroyed() || (!entry && !immediate)) return;
    cancelExit();
    const revision = ++seq;
    const finish = () => {
      if (seq !== revision || active || win.isDestroyed()) return;
      exitTimer = null;
      win.webContents.send('toast:show', null);
      win.hide();
    };
    if (immediate || !entry?.preview) { finish(); return; }
    win.webContents.send('toast:show', { id: entry.id, exiting: true });
    exitTimer = setTimeout(finish, PREVIEW_EXIT_MS);
  }

  async function show({ title, subtitle = '', type = 'info', preview = null, actions = [], durationMs = 5200, context = null } = {}) {
    const win = ensureWindow();
    cancelExit();
    const id = `toast-${++seq}`;
    const safeActions = Array.isArray(actions)
      ? actions.slice(0, 3).map((a) => ({
          id: String(a.id || ''),
          label: String(a.label || ''),
          primary: Boolean(a.primary),
          countdown: Boolean(a.countdown)
        })).filter((a) => a.id)
      : [];
    const effectiveDuration = Math.max(1200, Number(durationMs) || (safeActions.length ? 5200 : 2800));
    clearActive();
    const now = Date.now();
    const entry = {
      id,
      context,
      allowedActions: new Set(safeActions.map((a) => a.id)),
      remainingMs: effectiveDuration,
      paused: false,
      expiresAt: now + effectiveDuration,
      hardExpiresAt: now + Math.max(effectiveDuration * 4, 60000),
      timer: null,
      shape: [],
      hoverShape: []
    };
    active = entry;
    const area = (screen.getAllDisplays?.().find(display => display.id === context?.displayId)
      || screen.getDisplayNearestPoint(screen.getCursorScreenPoint())).workArea;
    const image = preview?.src && preview.width > 0 && preview.height > 0 ? preview : null;
    let width = 388;
    let height = subtitle ? 118 : 102;
    let layout = null;
    if (image) {
      const longShot = Boolean(image.isLong || (image.width >= 180 && image.height >= 500 && image.height / image.width >= 1.85));
      entry.preview = true;
      let imageWidth;
      let imageHeight;
      let compact = false;
      if (longShot) {
        imageWidth = 244;
        imageHeight = 188;
        compact = false;
      } else {
        const scale = Math.min(244 / image.width, 160 / image.height, Math.max(1, 144 / Math.max(image.width, image.height)));
        imageWidth = Math.max(1, Math.round(image.width * scale));
        imageHeight = Math.max(1, Math.round(image.height * scale));
        compact = imageWidth < 144 || imageHeight < 104;
      }
      const toolbarHeight = compact ? (COMPACT_ACTION_HEIGHT + COMPACT_ACTION_GAP) : 0;
      const contentWidth = compact ? Math.max(imageWidth, COMPACT_ACTION_WIDTH) : imageWidth;
      width = contentWidth + PREVIEW_SHADOW_INSET * 2;
      height = imageHeight + toolbarHeight + PREVIEW_SHADOW_INSET * 2;
      layout = {
        src: image.src,
        width: imageWidth,
        height: imageHeight,
        compact,
        inset: PREVIEW_SHADOW_INSET,
        toolbarHeight,
        ...(longShot ? {
          isLong: true,
          origWidth: image.width,
          origHeight: image.height,
          frames: Number(image.frames) || 0
        } : {})
      };
      if (compact) {
        const cardLeft = width - PREVIEW_SHADOW_INSET - imageWidth;
        const cardTop = PREVIEW_SHADOW_INSET + toolbarHeight;
        const imageBounds = {
          x: cardLeft - PREVIEW_SHADOW_INSET,
          y: cardTop - PREVIEW_SHADOW_INSET,
          width: imageWidth + PREVIEW_SHADOW_INSET * 2,
          height: imageHeight + PREVIEW_SHADOW_INSET * 2
        };
        const toolbarBounds = {
          x: width - COMPACT_ACTION_WIDTH - PREVIEW_SHADOW_INSET * 2,
          y: 0,
          width: COMPACT_ACTION_WIDTH + PREVIEW_SHADOW_INSET * 2,
          height: PREVIEW_SHADOW_INSET + toolbarHeight
        };
        entry.shape = [imageBounds];
        entry.hoverShape = [imageBounds, toolbarBounds];
      }
    }
    const edgeMargin = image ? Math.max(2, 16 - PREVIEW_SHADOW_INSET) : 16;
    const x = Math.round(area.x + area.width - width - edgeMargin);
    const y = Math.round(area.y + area.height - height - edgeMargin);
    try { await win.__loaded; } catch {
      if (active === entry) clearActive('load-failed');
      return { ok: false };
    }
    if (active !== entry || win.isDestroyed()) return { ok: false, stale: true };
    win.setBounds({ x, y, width, height });
    applyShape(win, entry);
    scheduleExpiry(entry);
    win.webContents.send('toast:show', {
      id,
      title: String(title || ''),
      subtitle: String(subtitle || ''),
      type,
      preview: layout,
      actions: safeActions,
      durationMs: effectiveDuration
    });
    if (!win.isVisible()) win.showInactive();
    return { ok: true, id };
  }

  function registerIpc() {
    windowIpc.handle('toast:action', async (_event, payload) => {
      const id = String(payload?.id || '');
      const actionId = String(payload?.actionId || '');
      if (!active || !id || id !== active.id) return { ok: false, stale: true };
      const now = Date.now();
      if (now > active.hardExpiresAt || (!active.paused && now > active.expiresAt)) {
        hide();
        return { ok: false, expired: true, error: '操作提示已过期' };
      }
      if (!actionId || !active.allowedActions.has(actionId)) {
        return { ok: false, error: '当前提示不支持该操作' };
      }
      const ctx = active.context;
      hide({ reason: actionId });
      if (typeof onAction === 'function') {
        try {
          const res = await onAction(actionId, ctx);
          if (res && res.ok === false && !res.canceled && !active) {
            show({
              title: String(res.error || '执行动作失败'),
              type: 'error',
              durationMs: 3200
            }).catch(() => {});
          }
          return res ?? { ok: true };
        } catch (error) {
          const msg = error?.message || '执行动作失败';
          if (!active) {
            show({ title: msg, type: 'error', durationMs: 3200 }).catch(() => {});
          }
          return { ok: false, error: msg };
        }
      }
      return { ok: true };
    });
    windowIpc.on('toast:hover', (_event, payload) => {
      const id = String(payload?.id || '');
      if (!active || active.dragging || !id || id !== active.id) return;
      const hovering = Boolean(payload?.hovering);
      const now = Date.now();
      if (now > active.hardExpiresAt) {
        hide();
        return;
      }
      if (hovering && !active.paused) {
        applyShape(toastWin, active, true);
        active.remainingMs = Math.max(0, active.expiresAt - now);
        if (active.timer) { clearTimeout(active.timer); active.timer = null; }
        active.paused = true;
        active.expiresAt = active.hardExpiresAt;
        active.timer = setTimeout(() => {
          if (active && active.id === id) hide();
        }, Math.max(0, active.hardExpiresAt - now));
      } else if (!hovering && active.paused) {
        applyShape(toastWin, active);
        active.paused = false;
        if (active.remainingMs <= 0) {
          hide();
          return;
        }
        scheduleExpiry(active);
      }
    });
    windowIpc.on('toast:dismiss', (_event, payload) => {
      if (!active || (payload?.id && payload.id !== active.id)) return;
      hide();
    });
    windowIpc.on('toast:drag', (event, payload) => {
      const entry = active;
      const now = Date.now();
      if (!entry?.preview || entry.id !== payload?.id || event.sender !== toastWin?.webContents || entry.dragging) return;
      if (now > entry.hardExpiresAt || (!entry.paused && now > entry.expiresAt)) { hide(); return; }
      entry.dragging = true;
      if (!entry.paused) entry.remainingMs = Math.max(0, entry.expiresAt - now);
      clearTimeout(entry.timer);
      try { startDrag?.(event.sender, entry.context); }
      finally {
        entry.dragging = false;
        if (active === entry) {
          entry.paused = false;
          entry.remainingMs = Math.max(1200, entry.remainingMs);
          applyShape(toastWin, entry);
          scheduleExpiry(entry);
        }
      }
    });
  }

  function dispose() {
    cancelExit();
    clearActive();
    if (toastWin && !toastWin.isDestroyed()) toastWin.destroy();
    toastWin = null;
  }

  return { show, hide, registerIpc, dispose };
}

module.exports = { createToastWindowController };
