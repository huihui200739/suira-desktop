'use strict';

/**
 * Frameless, non-focus-stealing desktop Actionable Toast window manager.
 * Displays rich bottom-right cards with screenshot thumbnails and 1-click follow-up actions.
 */

const path = require('node:path');

const appRoot = path.resolve(__dirname, '..');

function createToastWindowController({ windowIpc, screen, prepareFloatingSurface, onAction }) {
  let toastWin = null;
  let active = null;
  let seq = 0;

  function clearActive() {
    if (active?.timer) clearTimeout(active.timer);
    active = null;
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
    if (typeof prepareFloatingSurface === 'function') prepareFloatingSurface(win);
    win.__loaded = win.loadFile(path.join(appRoot, 'src', 'toast-overlay.html'));
    win.__loaded.catch(() => {});
    win.setMenuBarVisibility(false);
    win.on('closed', () => {
      if (toastWin === win) {
        toastWin = null;
        clearActive();
      }
    });
    toastWin = win;
    return win;
  }

  function hide() {
    clearActive();
    if (toastWin && !toastWin.isDestroyed()) {
      toastWin.webContents.send('toast:show', null);
      toastWin.hide();
    }
  }

  async function show({ title, subtitle = '', type = 'info', thumbnail = '', actions = [], durationMs = 5200, context = null } = {}) {
    const win = ensureWindow();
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
      timer: null
    };
    active = entry;
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const width = 388;
    const height = subtitle ? 118 : 102;
    const x = Math.round(area.x + area.width - width - 16);
    const y = Math.round(area.y + area.height - height - 16);
    try { await win.__loaded; } catch {
      if (active === entry) clearActive();
      return { ok: false };
    }
    if (active !== entry || win.isDestroyed()) return { ok: false, stale: true };
    win.setBounds({ x, y, width, height });
    scheduleExpiry(entry);
    win.webContents.send('toast:show', {
      id,
      title: String(title || ''),
      subtitle: String(subtitle || ''),
      type,
      thumbnail,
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
      hide();
      if (typeof onAction === 'function') {
        try {
          const res = await onAction(actionId, ctx);
          if (res && res.ok === false && !active) {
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
      if (!active || !id || id !== active.id) return;
      const hovering = Boolean(payload?.hovering);
      const now = Date.now();
      if (now > active.hardExpiresAt) {
        hide();
        return;
      }
      if (hovering && !active.paused) {
        active.remainingMs = Math.max(0, active.expiresAt - now);
        if (active.timer) { clearTimeout(active.timer); active.timer = null; }
        active.paused = true;
        active.expiresAt = active.hardExpiresAt;
        active.timer = setTimeout(() => {
          if (active && active.id === id) hide();
        }, Math.max(0, active.hardExpiresAt - now));
      } else if (!hovering && active.paused) {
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
  }

  function dispose() {
    clearActive();
    if (toastWin && !toastWin.isDestroyed()) toastWin.destroy();
    toastWin = null;
  }

  return { show, hide, registerIpc, dispose };
}

module.exports = { createToastWindowController };
