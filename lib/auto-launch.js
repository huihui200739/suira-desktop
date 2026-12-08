'use strict';

/**
 * Cross-platform login-item (auto-launch) controller for Electron.
 *
 * - Supports both packaged builds and unpackaged dev runs (passing appRoot so
 *   Electron boots Suira instead of the default Electron welcome screen).
 * - Quotes Windows args containing whitespace or quotes so HKCU\...\Run parses
 *   paths cleanly.
 * - Supports silent background start (`--background` on Windows / `openAsHidden`
 *   on macOS) so login startup stays in the tray without stealing focus.
 */

const path = require('node:path');

const SUPPORTED_PLATFORMS = new Set(['win32', 'darwin']);

function quoteWinArg(arg) {
  const value = String(arg || '');
  if (!value) return '""';
  if (/^".*"$/.test(value)) return value;
  if (!/[\s"]/.test(value)) return value;
  // Escape internal quotes and trailing backslashes for Windows command-line parsing
  const escaped = value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

function buildLoginItemPayload({
  platform = process.platform,
  isPackaged = false,
  execPath = process.execPath,
  appRoot = path.resolve(__dirname, '..'),
  enabled = false,
  silent = true
} = {}) {
  const rawArgs = [];
  if (!isPackaged && appRoot) {
    rawArgs.push(path.resolve(appRoot));
  }
  if (silent) {
    rawArgs.push('--background');
  }
  const args = platform === 'win32' ? rawArgs.map(quoteWinArg) : rawArgs;
  const payload = {
    openAtLogin: Boolean(enabled),
    path: String(execPath || ''),
    args
  };
  if (platform === 'darwin') {
    payload.openAsHidden = Boolean(silent);
  }
  return payload;
}

function createAutoLaunchController({
  app,
  platform = process.platform,
  execPath = process.execPath,
  appRoot = path.resolve(__dirname, '..')
} = {}) {
  const supported = SUPPORTED_PLATFORMS.has(platform)
    && Boolean(app && typeof app.setLoginItemSettings === 'function' && typeof app.getLoginItemSettings === 'function');

  function makePayload(enabled, silent) {
    return buildLoginItemPayload({
      platform,
      isPackaged: Boolean(app?.isPackaged),
      execPath,
      appRoot,
      enabled,
      silent
    });
  }

  function query(silent = true) {
    if (!supported) {
      return { supported: false, openAtLogin: false, disabledBySystem: false, wasOpenedAtLogin: false, wasOpenedAsHidden: false };
    }
    const check = makePayload(true, silent);
    try {
      const info = platform === 'win32'
        ? app.getLoginItemSettings({ path: check.path, args: check.args })
        : app.getLoginItemSettings();
      const openAtLogin = Boolean(info?.openAtLogin);
      // On Windows 10/11, if the user disabled the startup entry in Task Manager,
      // `executableWillLaunchAtLogin` is false even while the Run registry key exists.
      const disabledBySystem = platform === 'win32'
        && openAtLogin
        && info?.executableWillLaunchAtLogin === false;
      return {
        supported: true,
        openAtLogin,
        disabledBySystem,
        wasOpenedAtLogin: Boolean(info?.wasOpenedAtLogin),
        wasOpenedAsHidden: Boolean(info?.wasOpenedAsHidden)
      };
    } catch {
      return { supported: true, openAtLogin: false, disabledBySystem: false, wasOpenedAtLogin: false, wasOpenedAsHidden: false };
    }
  }

  function status({ silent = true } = {}) {
    if (!supported) {
      return { supported: false, enabled: false, disabledBySystem: false };
    }
    // Check current silent variant first, then fallback to non-silent variant on Windows
    // so toggling silent mode or reading legacy entries still reflects actual OS state.
    const primary = query(silent);
    if (primary.openAtLogin || platform !== 'win32') {
      return {
        supported: true,
        enabled: primary.openAtLogin,
        disabledBySystem: primary.disabledBySystem
      };
    }
    const alt = query(!silent);
    return {
      supported: true,
      enabled: alt.openAtLogin,
      disabledBySystem: alt.disabledBySystem
    };
  }

  function apply({ enabled, silent = true } = {}) {
    if (!supported) {
      return { ok: false, error: '当前系统暂不支持应用内配置开机自启' };
    }
    const wantEnabled = Boolean(enabled);
    const wantSilent = silent !== false;
    try {
      if (platform === 'win32') {
        // When disabling (or switching silent flag), clear the opposite args variant first
        // so Windows Registry never retains duplicate or stale Run entries.
        const opposite = makePayload(false, !wantSilent);
        try {
          app.setLoginItemSettings(opposite);
        } catch { /* ignore clearing absent opposite entry */ }
      }
      const target = makePayload(wantEnabled, wantSilent);
      app.setLoginItemSettings(target);
      const after = query(wantSilent);
      if (wantEnabled && !after.openAtLogin) {
        return { ok: false, error: '未能写入系统开机启动项，请检查安全软件或系统权限设置' };
      }
      if (!wantEnabled && after.openAtLogin) {
        return { ok: false, error: '未能移除系统开机启动项，请检查安全软件或系统权限设置' };
      }
      return {
        ok: true,
        enabled: after.openAtLogin,
        silent: wantSilent,
        disabledBySystem: after.disabledBySystem
      };
    } catch (error) {
      return { ok: false, error: `配置开机自启失败：${error?.message || '未知错误'}` };
    }
  }

  function sync({ enabled, silent = true } = {}) {
    if (!supported || !enabled) return { ok: true, skipped: true };
    const current = status({ silent });
    // Respect Windows Task Manager manual disable instead of silently re-enabling behind the user's back.
    if (current.disabledBySystem) {
      return { ok: true, disabledBySystem: true };
    }
    return apply({ enabled: true, silent });
  }

  function openedHiddenAtLogin() {
    if (!supported) return false;
    const info = query(true);
    return Boolean(info.wasOpenedAtLogin && info.wasOpenedAsHidden);
  }

  return { supported, status, apply, sync, openedHiddenAtLogin };
}

module.exports = {
  quoteWinArg,
  buildLoginItemPayload,
  createAutoLaunchController
};
