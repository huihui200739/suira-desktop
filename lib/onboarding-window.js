'use strict';

/**
 * Frameless, transparent desktop-stage Onboarding window controller.
 * Created strictly on demand (first run or user replay) and destroyed on close
 * so background memory stays zero after setup finishes.
 */

const path = require('node:path');
const { blockNavigation } = require('./window-ipc');

const appRoot = path.resolve(__dirname, '..');
const STAGE_WIDTH = 796;
const STAGE_HEIGHT = 604;

function createOnboardingWindowController({ windowIpc, screen, report }) {
  let win = null;
  let revealTimer = null;

  function clearRevealTimer() {
    if (revealTimer) {
      clearTimeout(revealTimer);
      revealTimer = null;
    }
  }

  function isOpen() {
    return Boolean(win && !win.isDestroyed());
  }

  function computeBounds() {
    const point = screen?.getCursorScreenPoint?.() || { x: 0, y: 0 };
    const display = screen?.getDisplayNearestPoint?.(point) || screen?.getPrimaryDisplay?.();
    const area = display?.workArea || { x: 0, y: 0, width: 1280, height: 800 };
    const width = Math.min(STAGE_WIDTH, Math.max(540, area.width - 24));
    const height = Math.min(STAGE_HEIGHT, Math.max(460, area.height - 24));
    const x = Math.round(area.x + (area.width - width) / 2);
    const y = Math.round(area.y + (area.height - height) / 2);
    return { x, y, width, height };
  }

  function open({ replay = false } = {}) {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized?.()) win.restore();
      win.show();
      win.focus();
      return { ok: true, reused: true };
    }
    const bounds = computeBounds();
    const created = windowIpc.create('onboarding', {
      ...bounds,
      show: false,
      frame: false,
      thickFrame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: false,
      backgroundColor: '#00000000',
      title: '欢迎使用随序',
      webPreferences: {
        preload: path.join(appRoot, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false
      }
    });
    win = created;
    created.setMenuBarVisibility(false);
    blockNavigation(created.webContents);

    let revealed = false;
    const reveal = () => {
      if (revealed || created.isDestroyed()) return;
      revealed = true;
      clearRevealTimer();
      created.show();
      created.focus();
    };
    created.once('ready-to-show', reveal);
    clearRevealTimer();
    revealTimer = setTimeout(reveal, 1800);
    if (revealTimer.unref) revealTimer.unref();

    created.on('closed', () => {
      clearRevealTimer();
      if (win === created) win = null;
    });

    const query = replay ? { replay: '1' } : undefined;
    created.loadFile(path.join(appRoot, 'src', 'onboarding.html'), query ? { query } : undefined)
      .catch((error) => {
        report?.('warn', 'onboarding-window-load', error);
        if (!created.isDestroyed()) created.destroy();
      });

    return { ok: true, reused: false };
  }

  function close() {
    clearRevealTimer();
    if (win && !win.isDestroyed()) {
      const target = win;
      win = null;
      target.destroy();
    }
    return { ok: true };
  }

  function dispose() {
    close();
  }

  return { open, close, dispose, isOpen, STAGE_WIDTH, STAGE_HEIGHT };
}

module.exports = { createOnboardingWindowController, STAGE_WIDTH, STAGE_HEIGHT };
