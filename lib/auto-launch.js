'use strict';

/**
 * Cross-platform login-item (auto-launch) controller for Electron 45+.
 *
 * - Uses the named HKCU Run and StartupApproved values on Windows and
 *   Electron's login-item API on macOS.
 * - Resolves NSIS portable launcher path via `PORTABLE_EXECUTABLE_FILE` and refuses
 *   transient temp-directory packaged executables that vanish on exit.
 * - Reads the named Windows values directly to verify the complete command line,
 *   detect a moved portable executable and observe Task Manager changes.
 * - Preserves Windows Task Manager disable state (`enabled: false`) when only updating
 *   `--background`, handles macOS `requires-approval` accurately, and hides the silent
 *   option on macOS (where Electron 45 removed `openAsHidden` / `wasOpenedAsHidden`).
 */

const os = require('node:os');
const path = require('node:path');

const SUPPORTED_PLATFORMS = new Set(['win32', 'darwin']);
const DEFAULT_APP_ID = 'com.suira.desktop';
const HKEY_CURRENT_USER = 0x80000001;
const KEY_QUERY_VALUE = 0x0001;
const KEY_SET_VALUE = 0x0002;
const REG_SZ = 1;
const REG_BINARY = 3;
const ERROR_SUCCESS = 0;
const ERROR_FILE_NOT_FOUND = 2;
const MAX_RUN_COMMAND_LENGTH = 260;
const REG_RUN_PATH = 'Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const REG_APPROVED_PATH = 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';

function normalizePath(value, platform = process.platform) {
  const str = String(value || '').trim();
  if (!str) return '';
  return platform === 'win32' ? path.win32.normalize(str).toLowerCase() : path.normalize(str);
}

function isInsideDir(targetPath, parentDir, platform = process.platform) {
  const target = normalizePath(targetPath, platform);
  const parent = normalizePath(parentDir, platform);
  if (!target || !parent) return false;
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;
  return target.startsWith(prefix);
}

/**
 * Splits a Windows command-line string following Microsoft CommandLineToArgvW rules.
 */
function splitWindowsCommandLine(commandLine) {
  const str = String(commandLine || '');
  const argv = [];
  let i = 0;
  const n = str.length;
  while (i < n) {
    while (i < n && (str[i] === ' ' || str[i] === '\t')) i++;
    if (i >= n) break;
    let token = '';
    let inQuotes = false;
    while (i < n) {
      let slashes = 0;
      while (i < n && str[i] === '\\') { slashes++; i++; }
      if (i < n && str[i] === '"') {
        if (slashes % 2 === 0) {
          token += '\\'.repeat(slashes / 2);
          if (inQuotes && i + 1 < n && str[i + 1] === '"') {
            token += '"';
            i += 2;
          } else {
            inQuotes = !inQuotes;
            i++;
          }
        } else {
          token += '\\'.repeat((slashes - 1) / 2) + '"';
          i++;
        }
      } else {
        token += '\\'.repeat(slashes);
        if (i >= n || (!inQuotes && (str[i] === ' ' || str[i] === '\t'))) break;
        token += str[i];
        i++;
      }
    }
    argv.push(token);
  }
  return argv;
}

let regApiCache = undefined;
function getWinRegApi() {
  if (regApiCache !== undefined) return regApiCache;
  if (process.platform !== 'win32') {
    regApiCache = null;
    return null;
  }
  try {
    const ffi = require('koffi');
    const adv = ffi.load('advapi32.dll');
    regApiCache = {
      open: adv.func('__stdcall', 'RegOpenKeyExW', 'long', ['uintptr_t', 'str16', 'uint32', 'uint32', ffi.out(ffi.pointer('uintptr_t'))]),
      create: adv.func('__stdcall', 'RegCreateKeyExW', 'long', ['uintptr_t', 'str16', 'uint32', 'uintptr_t', 'uint32', 'uint32', 'uintptr_t', ffi.out(ffi.pointer('uintptr_t')), 'uintptr_t']),
      query: adv.func('__stdcall', 'RegQueryValueExW', 'long', ['uintptr_t', 'str16', 'uintptr_t', ffi.out(ffi.pointer('uint32')), 'uint8 *', ffi.inout(ffi.pointer('uint32'))]),
      setVal: adv.func('__stdcall', 'RegSetValueExW', 'long', ['uintptr_t', 'str16', 'uint32', 'uint32', 'uint8 *', 'uint32']),
      delVal: adv.func('__stdcall', 'RegDeleteValueW', 'long', ['uintptr_t', 'str16']),
      close: adv.func('__stdcall', 'RegCloseKey', 'long', ['uintptr_t'])
    };
  } catch {
    regApiCache = null;
  }
  return regApiCache;
}

function queryRegValue(api, subKey, valueName) {
  const handleOut = [0];
  const openRc = api.open(HKEY_CURRENT_USER, subKey, 0, KEY_QUERY_VALUE, handleOut);
  if (openRc === ERROR_FILE_NOT_FOUND) return { ok: true, exists: false, type: 0, buffer: null };
  if (openRc !== ERROR_SUCCESS) return { ok: false, error: `RegOpenKeyExW(${subKey}) failed: ${openRc}` };
  const handle = handleOut[0];
  try {
    const typeOut = [0];
    const sizeOut = [0];
    const probeRc = api.query(handle, valueName, 0, typeOut, null, sizeOut);
    if (probeRc === ERROR_FILE_NOT_FOUND) return { ok: true, exists: false, type: 0, buffer: null };
    if (probeRc !== ERROR_SUCCESS) return { ok: false, error: `RegQueryValueExW probe failed: ${probeRc}` };
    // Read again even if the probe found an empty value. A concurrent update can
    // change it before the read, and RegQueryValueExW will report ERROR_MORE_DATA.
    const size = Math.max(1, Number(sizeOut[0]) || 0);
    const buf = Buffer.alloc(size);
    sizeOut[0] = size;
    const readRc = api.query(handle, valueName, 0, typeOut, buf, sizeOut);
    if (readRc === ERROR_FILE_NOT_FOUND) return { ok: true, exists: false, type: 0, buffer: null };
    if (readRc !== ERROR_SUCCESS) return { ok: false, error: `RegQueryValueExW read failed: ${readRc}` };
    const rawSize = Number(sizeOut[0]);
    const actualSize = Number.isFinite(rawSize) ? Math.max(0, Math.min(size, rawSize)) : size;
    return { ok: true, exists: true, type: typeOut[0], buffer: buf.subarray(0, actualSize) };
  } finally {
    try { api.close(handle); } catch {}
  }
}

/**
 * Read-only query of HKCU Run + StartupApproved\Run for a specific registry value name.
 * Detects entries even if a portable executable was moved/upgraded to a new path.
 */
function readWindowsLoginItem(appId = DEFAULT_APP_ID, apiOverride = null) {
  const api = apiOverride || getWinRegApi();
  if (!api) {
    return { ok: false, error: '无法加载 Windows 注册表读取接口（advapi32.dll）' };
  }
  try {
    const runVal = queryRegValue(api, REG_RUN_PATH, String(appId));
    if (!runVal.ok) return { ok: false, error: runVal.error };
    const approvedVal = queryRegValue(api, REG_APPROVED_PATH, String(appId));
    if (!approvedVal.ok) return { ok: false, error: approvedVal.error };
    const approvedExists = Boolean(approvedVal.exists);
    // Task Manager records a disabled Run item with an odd state byte (e.g. 0x03 or 0x07).
    const approvedDisabled = approvedVal.type === REG_BINARY
      && Boolean(approvedVal.buffer?.length && (approvedVal.buffer[0] & 1));
    const approvedType = approvedExists ? Number(approvedVal.type) : null;
    const approvedHex = approvedExists && approvedVal.buffer ? approvedVal.buffer.toString('hex') : null;
    if (!runVal.exists) {
      return {
        ok: true,
        exists: false,
        commandLine: '',
        path: '',
        args: [],
        runType: null,
        runHex: null,
        approvedExists,
        approvedDisabled,
        approvedType,
        approvedHex,
        disabledBySystem: false
      };
    }
    const runType = Number(runVal.type);
    const runHex = runVal.buffer ? runVal.buffer.toString('hex') : '';
    const commandLine = runVal.buffer
      ? runVal.buffer.toString('utf16le').replace(/\u0000+$/, '')
      : '';
    const tokens = splitWindowsCommandLine(commandLine);
    const entryPath = tokens[0] || '';
    const entryArgs = tokens.slice(1);
    return {
      ok: true,
      exists: true,
      commandLine,
      path: entryPath,
      args: entryArgs,
      runType,
      runHex,
      approvedExists,
      approvedDisabled,
      approvedType,
      approvedHex,
      disabledBySystem: approvedDisabled
    };
  } catch (error) {
    return { ok: false, error: error?.message || '读取 Windows 启动项注册表失败' };
  }
}

function formatWindowsArg(arg) {
  const s = String(arg ?? '');
  if (s.length > 0 && !/[ \t"]/.test(s)) return s;
  let out = '"';
  let slashes = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '\\') {
      slashes += 1;
    } else if (ch === '"') {
      out += '\\'.repeat(slashes * 2 + 1) + '"';
      slashes = 0;
    } else {
      if (slashes > 0) {
        out += '\\'.repeat(slashes);
        slashes = 0;
      }
      out += ch;
    }
  }
  if (slashes > 0) out += '\\'.repeat(slashes * 2);
  out += '"';
  return out;
}

function setRegValue(api, subKey, valueName, regType, buffer) {
  const handleOut = [0];
  const openRc = api.create(HKEY_CURRENT_USER, subKey, 0, 0, 0, KEY_SET_VALUE, 0, handleOut, 0);
  if (openRc !== ERROR_SUCCESS) return { ok: false, error: `RegCreateKeyExW(${subKey}) failed: ${openRc}` };
  const handle = handleOut[0];
  try {
    const dataPtr = buffer.length > 0 ? buffer : null;
    const setRc = api.setVal(handle, String(valueName), 0, regType, dataPtr, buffer.length);
    if (setRc !== ERROR_SUCCESS) return { ok: false, error: `RegSetValueExW(${valueName}) failed: ${setRc}` };
    return { ok: true };
  } finally {
    try { api.close(handle); } catch {}
  }
}

function deleteRegValue(api, subKey, valueName) {
  const handleOut = [0];
  const openRc = api.open(HKEY_CURRENT_USER, subKey, 0, KEY_SET_VALUE, handleOut);
  if (openRc === ERROR_FILE_NOT_FOUND) return { ok: true, deleted: false };
  if (openRc !== ERROR_SUCCESS) return { ok: false, error: `RegOpenKeyExW(${subKey}) failed: ${openRc}` };
  const handle = handleOut[0];
  try {
    const delRc = api.delVal(handle, String(valueName));
    if (delRc === ERROR_FILE_NOT_FOUND) return { ok: true, deleted: false };
    if (delRc !== ERROR_SUCCESS) return { ok: false, error: `RegDeleteValueW(${valueName}) failed: ${delRc}` };
    return { ok: true, deleted: true };
  } finally {
    try { api.close(handle); } catch {}
  }
}

function buildWindowsRunCommandLine(execPath, args = []) {
  const parts = [`"${String(execPath || '').replace(/"/g, '')}"`];
  for (const arg of (Array.isArray(args) ? args : [])) {
    parts.push(formatWindowsArg(arg));
  }
  return parts.join(' ');
}

/**
 * Writes ONLY HKCU\Run[appId] (REG_SZ) using KEY_SET_VALUE without touching
 * HKCU\StartupApproved\Run, making silent-arg updates and moved-path repairs
 * completely race-free against concurrent Windows Task Manager actions.
 */
function writeWindowsRunValue(appId = DEFAULT_APP_ID, commandLine = '', apiOverride = null) {
  const api = apiOverride || getWinRegApi();
  if (!api || typeof api.create !== 'function' || typeof api.setVal !== 'function') {
    return { ok: false, error: '无法加载 Windows 注册表写入接口（advapi32.dll）' };
  }
  try {
    const runBuf = Buffer.from(`${String(commandLine)}\0`, 'utf16le');
    return setRegValue(api, REG_RUN_PATH, String(appId), REG_SZ, runBuf);
  } catch (error) {
    return { ok: false, error: error?.message || '写入 Windows 启动项注册表失败' };
  }
}

/**
 * Deletes only HKCU\Run[appId] with KEY_SET_VALUE so disabling an entry removes
 * its command before clearing the corresponding StartupApproved value.
 */
function deleteWindowsRunValue(appId = DEFAULT_APP_ID, apiOverride = null) {
  const api = apiOverride || getWinRegApi();
  if (!api || typeof api.delVal !== 'function') {
    return { ok: false, error: '无法加载 Windows 注册表写入接口（advapi32.dll）' };
  }
  try {
    return deleteRegValue(api, REG_RUN_PATH, String(appId));
  } catch (error) {
    return { ok: false, error: error?.message || '删除 Windows 启动项注册表失败' };
  }
}

function deleteWindowsStartupApproval(appId = DEFAULT_APP_ID, apiOverride = null) {
  const api = apiOverride || getWinRegApi();
  if (!api || typeof api.delVal !== 'function') {
    return { ok: false, error: '无法加载 Windows 注册表写入接口（advapi32.dll）' };
  }
  try {
    return deleteRegValue(api, REG_APPROVED_PATH, String(appId));
  } catch (error) {
    return { ok: false, error: error?.message || '删除 Windows 启动项审批记录失败' };
  }
}

/**
 * Crash-safe & lossless Windows registry restore:
 * - Preserves exact registry value types (REG_SZ / REG_EXPAND_SZ / REG_BINARY) and raw byte buffers
 *   (including empty REG_SZ and 0-byte REG_BINARY).
 * - When `options.runOnly` is true: modifies ONLY HKCU\Run[appId] and NEVER touches StartupApproved,
 *   so rolling back Run-only mutations (silent toggle / startup sync) can never overwrite concurrent
 *   Windows Task Manager changes even if reading StartupApproved fails.
 * - When restoring an existing Run entry (full): writes StartupApproved FIRST (preventing a crash
 *   window where a disabled entry becomes runnable), then writes HKCU\Run verbatim.
 * - When restoring an absent Run entry (full): deletes HKCU\Run FIRST, then restores/deletes StartupApproved.
 */
function restoreWindowsLoginItem(appId = DEFAULT_APP_ID, prevSnap = null, optionsOrApi = null, extraOptions = {}) {
  const isApiOverride = Boolean(optionsOrApi && typeof optionsOrApi === 'object' && typeof optionsOrApi.open === 'function');
  const apiOverride = isApiOverride ? optionsOrApi : (optionsOrApi?.apiOverride || null);
  const runOnly = isApiOverride
    ? Boolean(extraOptions?.runOnly)
    : Boolean(optionsOrApi?.runOnly ?? extraOptions?.runOnly);
  const api = apiOverride || getWinRegApi();
  if (!api || typeof api.create !== 'function' || typeof api.setVal !== 'function' || typeof api.delVal !== 'function') {
    return { ok: false, error: '无法加载 Windows 注册表写入接口（advapi32.dll）' };
  }
  if (!prevSnap || typeof prevSnap !== 'object') {
    return { ok: false, error: '无效的启动项快照' };
  }
  try {
    const name = String(appId);
    const makeApprovedBuffer = () => {
      if (
        typeof prevSnap.approvedHex === 'string'
        && prevSnap.approvedHex.length % 2 === 0
        && /^[0-9a-f]*$/i.test(prevSnap.approvedHex)
      ) {
        return Buffer.from(prevSnap.approvedHex, 'hex');
      }
      return Buffer.from(
        (prevSnap.disabledBySystem || prevSnap.approvedDisabled)
          ? '030000000000000000000000'
          : '020000000000000000000000',
        'hex'
      );
    };
    const approvedType = typeof prevSnap.approvedType === 'number' && Number.isInteger(prevSnap.approvedType)
      ? prevSnap.approvedType
      : REG_BINARY;
    const syncApproved = () => (
      prevSnap.approvedExists
        ? setRegValue(api, REG_APPROVED_PATH, name, approvedType, makeApprovedBuffer())
        : deleteRegValue(api, REG_APPROVED_PATH, name)
    );

    if (prevSnap.exists) {
      if (!runOnly) {
        // Step 1: Write/sync StartupApproved FIRST so Run never appears without its disabled record.
        const appRes = syncApproved();
        if (!appRes.ok) return appRes;
      }
      // Step 2: Write exact original registry type & bytes verbatim to HKCU\Run.
      const runType = typeof prevSnap.runType === 'number' && Number.isInteger(prevSnap.runType)
        ? prevSnap.runType
        : REG_SZ;
      let runBuf;
      if (
        typeof prevSnap.runHex === 'string'
        && prevSnap.runHex.length % 2 === 0
        && /^[0-9a-f]*$/i.test(prevSnap.runHex)
      ) {
        runBuf = Buffer.from(prevSnap.runHex, 'hex');
      } else if (typeof prevSnap.rawCommandLine === 'string') {
        runBuf = Buffer.from(`${prevSnap.rawCommandLine}\0`, 'utf16le');
      } else {
        const cmdLine = buildWindowsRunCommandLine(prevSnap.rawPath, prevSnap.rawArgs);
        runBuf = Buffer.from(`${cmdLine}\0`, 'utf16le');
      }
      const runRes = setRegValue(api, REG_RUN_PATH, name, runType, runBuf);
      if (!runRes.ok) return runRes;
      return { ok: true };
    }

    // Restoring absent Run: delete Run FIRST, then (unless runOnly) restore/delete StartupApproved.
    const delRunRes = deleteRegValue(api, REG_RUN_PATH, name);
    if (!delRunRes.ok) return delRunRes;
    if (!runOnly) {
      const appRes = syncApproved();
      if (!appRes.ok) return appRes;
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message || '恢复 Windows 启动项注册表失败' };
  }
}

function resolveLaunchExecPath({
  platform = process.platform,
  isPackaged = false,
  execPath = process.execPath,
  env = process.env,
  tmpDir = os.tmpdir()
} = {}) {
  const portableFile = typeof env?.PORTABLE_EXECUTABLE_FILE === 'string'
    ? env.PORTABLE_EXECUTABLE_FILE.trim()
    : '';
  if (isPackaged && portableFile) {
    return {
      ok: true,
      execPath: platform === 'win32' ? path.win32.resolve(portableFile) : path.resolve(portableFile),
      isPortable: true
    };
  }
  const resolved = String(execPath || '').trim();
  if (isPackaged && platform === 'win32' && resolved && isInsideDir(resolved, tmpDir, platform)) {
    return {
      ok: false,
      execPath: resolved,
      reason: '当前从临时解包目录运行，退出后程序会被清理，无法直接配置开机自启'
    };
  }
  return { ok: true, execPath: resolved, isPortable: false };
}

function buildLoginItemPayload({
  platform = process.platform,
  isPackaged = false,
  execPath = process.execPath,
  appRoot = path.resolve(__dirname, '..'),
  appId = DEFAULT_APP_ID,
  enabled = false,
  startupApproved = true,
  silent = true,
  rawPath = null,
  rawArgs = null
} = {}) {
  if (platform === 'darwin') {
    return { openAtLogin: Boolean(enabled) };
  }
  let args;
  if (Array.isArray(rawArgs)) {
    args = rawArgs.map((a) => String(a));
  } else {
    args = [];
    if (!isPackaged && appRoot) {
      args.push(platform === 'win32' ? path.win32.resolve(appRoot) : path.resolve(appRoot));
    }
    if (silent) {
      args.push('--background');
    }
  }
  const payload = {
    openAtLogin: Boolean(enabled),
    path: String(rawPath != null ? rawPath : (execPath || '')),
    args
  };
  if (platform === 'win32') {
    if (appId) payload.name = String(appId);
    if (enabled) payload.enabled = Boolean(startupApproved);
  }
  return payload;
}

function findOwnUserLaunchItems(info, { appId, execPath, platform = process.platform }) {
  if (!Array.isArray(info?.launchItems)) return null;
  const targetName = String(appId || '').toLowerCase();
  const targetPath = normalizePath(execPath, platform);
  const byName = targetName
    ? info.launchItems.filter(
        (item) => item && item.scope === 'user' && String(item.name || '').toLowerCase() === targetName
      )
    : [];
  if (byName.length > 0) return byName;
  if (targetName) {
    return info.launchItems.filter(
      (item) => item && item.scope === 'user' && !item.name && normalizePath(item.path, platform) === targetPath
    );
  }
  return info.launchItems.filter(
    (item) => item && item.scope === 'user' && normalizePath(item.path, platform) === targetPath
  );
}

function formatStatusNotice({
  platform,
  disabledBySystem,
  orphanedDisabled = false,
  requiresApproval,
  pathMismatch = false
}) {
  if (platform === 'win32' && orphanedDisabled) {
    return '系统开机启动项已缺失且残留任务管理器禁用记录，请先关闭再重新开启「开机自动启动」以重新创建。';
  }
  if (platform === 'win32' && disabledBySystem && pathMismatch) {
    return '已在 Windows 任务管理器「启动应用」中被禁用，且启动项指向旧程序路径，请先关闭再重新开启「开机自动启动」以更新为当前位置。';
  }
  if (platform === 'win32' && disabledBySystem) {
    return '已在 Windows 任务管理器「启动应用」中被禁用，请到任务管理器重新启用随序。';
  }
  if (platform === 'win32' && pathMismatch) {
    return '当前系统开机启动项仍指向旧程序路径，请先关闭再重新开启「开机自动启动」以更新为当前程序位置。';
  }
  if (platform === 'darwin' && requiresApproval) {
    return '已在系统登记开机启动项，请前往「系统设置 → 通用 → 登录项」批准随序。';
  }
  return '';
}

function createAutoLaunchController({
  app,
  platform = process.platform,
  execPath = process.execPath,
  appRoot = path.resolve(__dirname, '..'),
  appId = DEFAULT_APP_ID,
  env = process.env,
  tmpDir = os.tmpdir(),
  readNamedEntry = null,
  writeRunValue = null,
  deleteRunValue = null,
  deleteStartupApproval = null,
  restoreWinEntry = null
} = {}) {
  const apiReady = SUPPORTED_PLATFORMS.has(platform)
    && Boolean(app && typeof app.setLoginItemSettings === 'function' && typeof app.getLoginItemSettings === 'function');
  const resolvedExec = resolveLaunchExecPath({
    platform,
    isPackaged: Boolean(app?.isPackaged),
    execPath,
    env,
    tmpDir
  });
  const supported = apiReady && resolvedExec.ok;
  const unsupportedReason = !apiReady
    ? '当前系统暂不支持应用内配置开机自启'
    : (resolvedExec.ok ? '' : resolvedExec.reason);
  const silentSupported = supported && platform === 'win32';

  function makePayload(enabled, silent, startupApproved = true, overrides = {}) {
    return buildLoginItemPayload({
      platform,
      isPackaged: Boolean(app?.isPackaged),
      execPath: resolvedExec.execPath,
      appRoot,
      appId,
      enabled,
      startupApproved,
      silent,
      ...overrides
    });
  }

  function readDirectWinEntry() {
    if (platform !== 'win32' || typeof readNamedEntry !== 'function') return null;
    try {
      const res = readNamedEntry(appId);
      if (!res || typeof res !== 'object') {
        return { ok: false, error: 'Windows 注册表读取器不可用' };
      }
      if (!res.ok) return res;
      const approvedDisabled = typeof res.approvedDisabled === 'boolean'
        ? res.approvedDisabled
        : Boolean(res.disabledBySystem);
      const approvedExists = typeof res.approvedExists === 'boolean'
        ? res.approvedExists
        : approvedDisabled;
      return {
        ...res,
        approvedExists,
        approvedDisabled,
        disabledBySystem: Boolean(res.exists && approvedDisabled)
      };
    } catch (error) {
      return { ok: false, error: error?.message || '读取系统启动项失败' };
    }
  }

  function queryStrict(silent = true, overrides = {}) {
    if (!supported) {
      return {
        ok: true,
        supported: false,
        silentSupported: false,
        openAtLogin: false,
        registered: false,
        hasOwnEntry: false,
        disabledBySystem: false,
        requiresApproval: false
      };
    }
    const check = makePayload(true, silent, true, overrides);
    try {
      const info = platform === 'win32'
        ? app.getLoginItemSettings({ path: check.path, args: check.args })
        : app.getLoginItemSettings();
      if (platform === 'win32') {
        // Electron 45's `openAtLogin` checks the FULL command line (including `--background`),
        // whereas `launchItems[].args` uses Chromium GetArgs() which omits `--` switches.
        const ownItems = findOwnUserLaunchItems(info, { appId, execPath: check.path, platform });
        const hasOwnEntry = ownItems !== null ? ownItems.length > 0 : Boolean(info?.openAtLogin);
        const exactMatch = Boolean(info?.openAtLogin) && (ownItems === null || hasOwnEntry);
        const disabledBySystem = ownItems !== null
          ? (hasOwnEntry && ownItems.every((item) => item.enabled === false))
          : (exactMatch && info?.executableWillLaunchAtLogin === false);
        return {
          ok: true,
          supported: true,
          silentSupported: true,
          openAtLogin: exactMatch,
          registered: exactMatch || hasOwnEntry,
          hasOwnEntry,
          disabledBySystem,
          requiresApproval: false
        };
      }
      const openAtLogin = Boolean(info?.openAtLogin);
      const requiresApproval = info?.status === 'requires-approval';
      const registered = openAtLogin || requiresApproval;
      return {
        ok: true,
        supported: true,
        silentSupported: false,
        openAtLogin,
        registered,
        hasOwnEntry: registered,
        disabledBySystem: false,
        requiresApproval
      };
    } catch (error) {
      return {
        ok: false,
        supported: true,
        silentSupported,
        openAtLogin: false,
        registered: false,
        hasOwnEntry: false,
        disabledBySystem: false,
        requiresApproval: false,
        error: error?.message || '读取系统启动项失败'
      };
    }
  }

  /**
   * Takes a reliable snapshot of current OS login-item state before any write.
   * On Windows, checks the named HKCU registry entry (when reader provided) so moved
   * portable executables still detect old-path entries and Task Manager disable state.
   */
  function snapshot({ silent = true } = {}) {
    if (!supported) {
      return {
        ok: true,
        supported: false,
        silentSupported: false,
        exists: false,
        silentVariant: null,
        approvedExists: null,
        approvedDisabled: null,
        disabledBySystem: false,
        requiresApproval: false,
        rawPath: null,
        rawArgs: null
      };
    }
    const direct = readDirectWinEntry();
    if (direct && !direct.ok) {
      return { ok: false, error: direct.error };
    }
    if (direct && direct.ok) {
      const hasBg = Array.isArray(direct.args) && direct.args.some((a) => String(a) === '--background');
      return {
        ok: true,
        supported: true,
        silentSupported: true,
        exists: Boolean(direct.exists),
        silentVariant: direct.exists ? hasBg : null,
        approvedExists: Boolean(direct.approvedExists),
        approvedDisabled: Boolean(direct.approvedDisabled),
        approvedType: direct.approvedExists && typeof direct.approvedType === 'number' ? direct.approvedType : null,
        approvedHex: direct.approvedExists && typeof direct.approvedHex === 'string' ? direct.approvedHex : null,
        disabledBySystem: Boolean(direct.exists && direct.disabledBySystem),
        requiresApproval: false,
        rawPath: direct.exists ? direct.path : null,
        rawArgs: direct.exists ? [...direct.args] : null,
        rawCommandLine: direct.exists && typeof direct.commandLine === 'string' ? direct.commandLine : null,
        runType: direct.exists && typeof direct.runType === 'number' ? direct.runType : null,
        runHex: direct.exists && typeof direct.runHex === 'string' ? direct.runHex : null
      };
    }

    const primary = queryStrict(silent);
    if (!primary.ok) return { ok: false, error: primary.error };
    if (platform !== 'win32') {
      return {
        ok: true,
        supported: true,
        silentSupported: false,
        exists: primary.registered,
        silentVariant: null,
        approvedExists: null,
        approvedDisabled: null,
        disabledBySystem: false,
        requiresApproval: primary.requiresApproval,
        rawPath: null,
        rawArgs: null
      };
    }
    const alt = queryStrict(!silent);
    if (!alt.ok) return { ok: false, error: alt.error };
    const exists = Boolean(primary.openAtLogin || alt.openAtLogin || primary.hasOwnEntry || alt.hasOwnEntry);
    const silentVariant = primary.openAtLogin ? Boolean(silent) : (alt.openAtLogin ? Boolean(!silent) : null);
    const disabledBySystem = primary.openAtLogin
      ? primary.disabledBySystem
      : (alt.openAtLogin ? alt.disabledBySystem : Boolean(primary.disabledBySystem || alt.disabledBySystem));
    return {
      ok: true,
      supported: true,
      silentSupported: true,
      exists,
      silentVariant,
      approvedExists: null,
      approvedDisabled: null,
      disabledBySystem,
      requiresApproval: false,
      rawPath: null,
      rawArgs: null
    };
  }

  function status({ silent = true } = {}) {
    if (!supported) {
      return {
        supported: false,
        silentSupported: false,
        enabled: false,
        disabledBySystem: false,
        requiresApproval: false,
        reason: unsupportedReason,
        notice: unsupportedReason
      };
    }
    const snap = snapshot({ silent });
    if (!snap.ok) {
      return {
        supported: true,
        silentSupported,
        enabled: false,
        disabledBySystem: false,
        requiresApproval: false,
        readError: snap.error,
        notice: ''
      };
    }
    const disabledBySystem = Boolean(snap.exists && snap.disabledBySystem);
    const orphanedDisabled = Boolean(!snap.exists && snap.approvedDisabled);
    const target = platform === 'win32' ? makePayload(true, silent !== false, true) : null;
    const pathMismatch = Boolean(
      platform === 'win32'
      && snap.exists
      && snap.rawPath !== null
      && normalizePath(snap.rawPath, 'win32') !== normalizePath(target.path, 'win32')
    );
    return {
      supported: true,
      silentSupported,
      enabled: snap.exists,
      disabledBySystem,
      orphanedDisabled,
      pathMismatch,
      requiresApproval: snap.requiresApproval,
      notice: formatStatusNotice({
        platform,
        disabledBySystem,
        orphanedDisabled,
        requiresApproval: snap.requiresApproval,
        pathMismatch
      })
    };
  }

  function apply({
    enabled,
    silent = true,
    preserveDisabled = false,
    startupApproved: explicitApproved,
    rawPath = null,
    rawArgs = null
  } = {}) {
    if (!supported) {
      return { ok: false, error: unsupportedReason };
    }
    const wantEnabled = Boolean(enabled);
    const wantSilent = silent !== false;
    let osMutated = false;
    try {
      let startupApproved = typeof explicitApproved === 'boolean' ? explicitApproved : true;
      const overrides = rawPath != null || Array.isArray(rawArgs) ? { rawPath, rawArgs } : {};
      const useDirectRunWrite = Boolean(
        wantEnabled
        && platform === 'win32'
        && typeof explicitApproved !== 'boolean'
        && preserveDisabled
        && typeof writeRunValue === 'function'
      );
      const useDirectWindowsToggle = platform === 'win32'
        && typeof deleteStartupApproval === 'function'
        && typeof deleteRunValue === 'function'
        && typeof writeRunValue === 'function'
        && (typeof explicitApproved !== 'boolean' || explicitApproved);

      if (wantEnabled && platform === 'win32' && typeof explicitApproved !== 'boolean' && preserveDisabled && !useDirectRunWrite) {
        const before = snapshot({ silent: wantSilent });
        if (!before.ok) {
          return { ok: false, osMutated: false, error: `无法读取当前系统启动项状态，已取消修改：${before.error}` };
        }
        if (before.disabledBySystem || before.approvedDisabled) startupApproved = false;
      }

      const target = makePayload(wantEnabled, wantSilent, startupApproved, overrides);
      const cmdLine = wantEnabled && platform === 'win32' ? buildWindowsRunCommandLine(target.path, target.args) : null;
      if (cmdLine && cmdLine.length > MAX_RUN_COMMAND_LENGTH) {
        return { ok: false, osMutated: false, error: '程序路径太长，无法设置开机自启。请将随序移到路径更短的位置后重试。' };
      }

      // Remove Run before the approval record. Electron 45's disable call deletes them in reverse order.
      if (!wantEnabled && platform === 'win32' && typeof deleteRunValue === 'function') {
        const delRun = deleteRunValue(appId);
        if (!delRun || typeof delRun !== 'object' || !delRun.ok) {
          return {
            ok: false,
            osMutated: false,
            error: `未能移除系统开机启动项：${delRun?.error || '无法删除注册表启动项'}`
          };
        }
        if (delRun.deleted) osMutated = true;
      }

      if (useDirectRunWrite || (wantEnabled && useDirectWindowsToggle)) {
        if (useDirectRunWrite) {
          const live = snapshot({ silent: wantSilent });
          if (!live.ok) return { ok: false, osMutated, error: `无法读取当前系统启动项状态：${live.error}` };
          if (!live.exists && live.approvedDisabled) {
            return {
              ok: true, skipped: true, disabledBySystem: true,
              notice: formatStatusNotice({ platform, orphanedDisabled: true })
            };
          }
        }
        const writeRes = writeRunValue(appId, cmdLine);
        if (!writeRes || typeof writeRes !== 'object' || !writeRes.ok) {
          return {
            ok: false,
            osMutated,
            error: `未能写入系统开机启动项：${writeRes?.error || '请检查安全软件或系统权限设置'}`
          };
        }
        osMutated = true;
      }

      if (!useDirectRunWrite && useDirectWindowsToggle) {
        const deleted = deleteStartupApproval(appId);
        if (!deleted?.ok) {
          return { ok: false, osMutated, error: `未能清除系统启动项审批记录：${deleted?.error || '请检查系统权限设置'}` };
        }
        osMutated ||= deleted.deleted === true;
      } else if (!useDirectRunWrite) {
        osMutated = true;
        app.setLoginItemSettings(target);
      }

      // When a read-only HKCU registry reader is configured on Windows, verify directly against it.
      // This uses KEY_QUERY_VALUE (never breaks when HKCU\Run denies KEY_ALL_ACCESS to Electron),
      // sees exact case-sensitive args, and detects orphaned StartupApproved entries.
      const directAfter = readDirectWinEntry();
      if (directAfter !== null) {
        if (!directAfter.ok) {
          const verb = wantEnabled ? '状态' : '移除状态';
          return { ok: false, osMutated, readbackFailed: true, error: `无法验证系统开机启动项${verb}：${directAfter.error}` };
        }
        if (wantEnabled) {
          const targetArgs = Array.isArray(target.args) ? target.args : [];
          const directArgs = Array.isArray(directAfter.args) ? directAfter.args : [];
          const directMatchesTarget = directAfter.exists
            && normalizePath(directAfter.path, 'win32') === normalizePath(target.path, 'win32')
            && directArgs.length === targetArgs.length
            && directArgs.every((v, i) => String(v) === String(targetArgs[i]));
          if (!directMatchesTarget) {
            return { ok: false, osMutated, error: '未能写入系统开机启动项，请检查安全软件或系统权限设置' };
          }
          const disabledBySystem = Boolean(directAfter.disabledBySystem);
          if (!useDirectRunWrite && !startupApproved && !disabledBySystem) {
            return { ok: false, osMutated, error: '未能保留系统启动项禁用状态，请检查安全软件或系统权限设置' };
          }
          return {
            ok: true,
            enabled: true,
            silent: wantSilent,
            disabledBySystem,
            requiresApproval: false,
            notice: formatStatusNotice({ platform, disabledBySystem, requiresApproval: false })
          };
        }
        if (directAfter.exists || directAfter.approvedExists) {
          return { ok: false, osMutated, error: '未能移除系统开机启动项，请检查安全软件或系统权限设置' };
        }
        return {
          ok: true,
          enabled: false,
          silent: wantSilent,
          disabledBySystem: false,
          requiresApproval: false,
          notice: ''
        };
      }

      const after = queryStrict(wantSilent, overrides);
      if (!after.ok) {
        return { ok: false, osMutated, readbackFailed: true, error: `无法验证系统开机启动项状态：${after.error}` };
      }

      if (wantEnabled) {
        if (platform === 'darwin') {
          if (!after.registered) {
            return { ok: false, osMutated, error: '未能写入系统开机启动项，请检查系统登录项权限设置' };
          }
          return {
            ok: true,
            enabled: true,
            silent: false,
            disabledBySystem: false,
            requiresApproval: after.requiresApproval,
            notice: formatStatusNotice({ platform, disabledBySystem: false, requiresApproval: after.requiresApproval })
          };
        }
        if (!after.openAtLogin) {
          return { ok: false, osMutated, error: '未能写入系统开机启动项，请检查安全软件或系统权限设置' };
        }
        const disabledBySystem = Boolean(after.disabledBySystem);
        if (!startupApproved && !disabledBySystem) {
          return { ok: false, osMutated, error: '未能保留系统启动项禁用状态，请检查安全软件或系统权限设置' };
        }
        return {
          ok: true,
          enabled: true,
          silent: wantSilent,
          disabledBySystem,
          requiresApproval: false,
          notice: formatStatusNotice({ platform, disabledBySystem, requiresApproval: false })
        };
      }

      // Disabling fallback (macOS or Windows without direct registry reader).
      if (platform === 'win32') {
        const afterAlt = queryStrict(!wantSilent);
        if (!afterAlt.ok) {
          return { ok: false, osMutated, readbackFailed: true, error: `无法验证系统开机启动项移除状态：${afterAlt.error}` };
        }
        if (after.openAtLogin || after.hasOwnEntry || afterAlt.openAtLogin || afterAlt.hasOwnEntry) {
          return { ok: false, osMutated, error: '未能移除系统开机启动项，请检查安全软件或系统权限设置' };
        }
      } else if (after.registered) {
        return { ok: false, osMutated, error: '未能移除系统开机启动项，请检查系统登录项设置' };
      }

      return {
        ok: true,
        enabled: false,
        silent: wantSilent,
        disabledBySystem: false,
        requiresApproval: false,
        notice: ''
      };
    } catch (error) {
      return { ok: false, osMutated, error: `配置开机自启失败：${error?.message || '未知错误'}` };
    }
  }

  function restore(prevSnap, fallbackSilent = true, { runOnly = false } = {}) {
    if (!supported || !prevSnap || !prevSnap.ok) return { ok: false };
    const silentVal = typeof prevSnap.silentVariant === 'boolean' ? prevSnap.silentVariant : fallbackSilent;
    if (platform === 'darwin') {
      const current = queryStrict();
      if (!current.ok) return current;
      // System Settings owns approval. Only restore whether the service is registered.
      if (current.registered === Boolean(prevSnap.exists)) return { ok: true };
      return apply({ enabled: prevSnap.exists, silent: silentVal });
    }
    if (platform === 'win32' && typeof restoreWinEntry === 'function') {
      const directRes = restoreWinEntry(appId, prevSnap, { runOnly: Boolean(runOnly) });
      if (!directRes || typeof directRes !== 'object' || !directRes.ok) {
        return { ok: false, error: directRes?.error || '恢复系统启动项注册表失败' };
      }
      const afterRestore = snapshot({ silent: silentVal });
      if (!afterRestore.ok) {
        return { ok: false, error: '系统启动项未能验证恢复状态' };
      }
      if (runOnly) {
        if (!runSnapshotsEqual(afterRestore, prevSnap)) {
          return { ok: false, error: '系统启动项未能完全恢复到修改前状态' };
        }
        return { ok: true };
      }
      if (!snapshotsEqual(afterRestore, prevSnap)) {
        return { ok: false, error: '系统启动项未能完全恢复到修改前状态' };
      }
      return { ok: true };
    }
    const res = apply({
      enabled: Boolean(prevSnap.exists),
      silent: silentVal,
      startupApproved: !prevSnap.disabledBySystem,
      rawPath: prevSnap.rawPath,
      rawArgs: prevSnap.rawArgs
    });
    if (!res.ok) return res;
    const afterRestore = snapshot({ silent: silentVal });
    if (!afterRestore.ok || !snapshotsEqual(afterRestore, prevSnap)) {
      return { ok: false, error: '系统启动项未能完全恢复到修改前状态' };
    }
    return res;
  }

  function planSync({ enabled, silent = true } = {}) {
    if (!supported || !enabled) return { ok: true, skip: true, result: { ok: true, skipped: true } };
    const current = snapshot({ silent });
    if (!current.ok) return { ok: false, error: current.error };
    if (!current.exists && current.approvedDisabled) {
      return { ok: true, skip: true, result: { ok: true, skipped: true, disabledBySystem: true } };
    }
    if (platform === 'darwin' && current.exists) {
      return { ok: true, skip: true, result: { ok: true, skipped: true, requiresApproval: current.requiresApproval } };
    }
    if (platform === 'win32' && current.exists && current.rawPath !== null) {
      const target = makePayload(true, silent !== false, true);
      const targetArgs = Array.isArray(target.args) ? target.args : [];
      const currentArgs = Array.isArray(current.rawArgs) ? current.rawArgs : [];
      const alreadySynced = normalizePath(current.rawPath, 'win32') === normalizePath(target.path, 'win32')
        && currentArgs.length === targetArgs.length
        && currentArgs.every((v, i) => String(v) === String(targetArgs[i]));
      if (alreadySynced) {
        return {
          ok: true,
          skip: true,
          result: { ok: true, skipped: true, enabled: true, disabledBySystem: current.disabledBySystem }
        };
      }
    } else if (current.disabledBySystem) {
      return { ok: true, skip: true, result: { ok: true, skipped: true, disabledBySystem: true } };
    }
    const preserveDisabled = Boolean(platform === 'win32' && current.exists && current.disabledBySystem);
    return { ok: true, skip: false, current, startupApproved: !preserveDisabled };
  }

  function sync({ enabled, silent = true } = {}) {
    const plan = planSync({ enabled, silent });
    if (!plan.ok) return { ok: false, error: plan.error };
    if (plan.skip) return plan.result;
    const { current } = plan;
    const hasNativeRunOnly = platform === 'win32' && typeof writeRunValue === 'function' && typeof restoreWinEntry === 'function';
    const res = apply({
      enabled: true,
      silent,
      preserveDisabled: true
    });
    if (!res.ok) {
      let errMsg = res.error;
      let restoreFailed = false;
      if (res.osMutated) {
        const afterFail = snapshot({ silent });
        const matches = afterFail.ok && (
          hasNativeRunOnly
            ? runSnapshotsEqual(afterFail, current)
            : snapshotsEqual(afterFail, current)
        );
        if (!matches) {
          const restored = hasNativeRunOnly
            ? restore(current, silent, { runOnly: true })
            : (afterFail.ok
              ? restore(mergeLiveDisableIntoSnap(current, afterFail), silent)
              : { ok: false, error: afterFail.error });
          if (!restored?.ok) {
            restoreFailed = true;
            errMsg = `${errMsg}（系统启动项状态可能已部分变更且自动恢复失败，请检查系统启动项设置）`;
          }
        }
      }
      return { ok: false, error: errMsg, restoreFailed };
    }
    return res;
  }

  function shouldStartHidden(argv = process.argv) {
    return Array.isArray(argv) && argv.includes('--background');
  }

  return {
    supported,
    silentSupported,
    hasNativeRestore: platform === 'win32' && typeof restoreWinEntry === 'function',
    hasNativeRunOnly: platform === 'win32' && typeof writeRunValue === 'function' && typeof restoreWinEntry === 'function',
    unsupportedReason,
    execPath: resolvedExec.execPath,
    snapshot,
    status,
    apply,
    restore,
    planSync,
    sync,
    shouldStartHidden
  };
}

function runSnapshotsEqual(a, b) {
  if (!a?.ok || !b?.ok) return false;
  if (Boolean(a.exists) !== Boolean(b.exists)) return false;
  if (a.silentVariant !== b.silentVariant) return false;
  if ((a.runType ?? null) !== (b.runType ?? null)) return false;
  if ((a.runHex ?? null) !== (b.runHex ?? null)) return false;
  if ((a.rawCommandLine ?? null) !== (b.rawCommandLine ?? null)) return false;
  if (normalizePath(a.rawPath, 'win32') !== normalizePath(b.rawPath, 'win32')) return false;
  const argsA = Array.isArray(a.rawArgs) ? a.rawArgs : [];
  const argsB = Array.isArray(b.rawArgs) ? b.rawArgs : [];
  if (argsA.length !== argsB.length) return false;
  return argsA.every((v, i) => String(v) === String(argsB[i]));
}

function snapshotsEqual(a, b) {
  if (!a?.ok || !b?.ok) return false;
  if (Boolean(a.exists) !== Boolean(b.exists)) return false;
  if (Boolean(a.disabledBySystem) !== Boolean(b.disabledBySystem)) return false;
  if (Boolean(a.requiresApproval) !== Boolean(b.requiresApproval)) return false;
  if (a.approvedExists !== b.approvedExists) return false;
  if (a.approvedDisabled !== b.approvedDisabled) return false;
  if ((a.approvedType ?? null) !== (b.approvedType ?? null)) return false;
  if ((a.approvedHex ?? null) !== (b.approvedHex ?? null)) return false;
  if (a.silentVariant !== b.silentVariant) return false;
  if ((a.runType ?? null) !== (b.runType ?? null)) return false;
  if ((a.runHex ?? null) !== (b.runHex ?? null)) return false;
  if ((a.rawCommandLine ?? null) !== (b.rawCommandLine ?? null)) return false;
  if (normalizePath(a.rawPath, 'win32') !== normalizePath(b.rawPath, 'win32')) return false;
  const argsA = Array.isArray(a.rawArgs) ? a.rawArgs : [];
  const argsB = Array.isArray(b.rawArgs) ? b.rawArgs : [];
  if (argsA.length !== argsB.length) return false;
  return argsA.every((v, i) => String(v) === String(argsB[i]));
}

function serializeSnapshot(snap) {
  return {
    ok: true,
    exists: Boolean(snap?.exists),
    silentVariant: typeof snap?.silentVariant === 'boolean' ? snap.silentVariant : null,
    approvedExists: typeof snap?.approvedExists === 'boolean' ? snap.approvedExists : null,
    approvedDisabled: typeof snap?.approvedDisabled === 'boolean' ? snap.approvedDisabled : null,
    approvedType: typeof snap?.approvedType === 'number' && Number.isInteger(snap.approvedType) ? snap.approvedType : null,
    approvedHex: typeof snap?.approvedHex === 'string' ? snap.approvedHex : null,
    disabledBySystem: Boolean(snap?.disabledBySystem),
    requiresApproval: Boolean(snap?.requiresApproval),
    rawPath: typeof snap?.rawPath === 'string' ? snap.rawPath : null,
    rawArgs: Array.isArray(snap?.rawArgs) ? snap.rawArgs.map((a) => String(a)) : null,
    rawCommandLine: typeof snap?.rawCommandLine === 'string' ? snap.rawCommandLine : null,
    runType: typeof snap?.runType === 'number' && Number.isInteger(snap.runType) ? snap.runType : null,
    runHex: typeof snap?.runHex === 'string' ? snap.runHex : null
  };
}

function sameExactArgs(a, b) {
  const argsA = Array.isArray(a) ? a : [];
  const argsB = Array.isArray(b) ? b : [];
  return argsA.length === argsB.length && argsA.every((v, i) => String(v) === String(argsB[i]));
}

function mergeLiveDisableIntoSnap(prevSnap, liveSnap) {
  if (!prevSnap || !liveSnap?.ok) return prevSnap;
  const prevDisabled = Boolean(prevSnap.disabledBySystem || prevSnap.approvedDisabled);
  const liveDisabled = Boolean(liveSnap.disabledBySystem || liveSnap.approvedDisabled);
  if (prevDisabled === liveDisabled) return prevSnap;
  return {
    ...prevSnap,
    disabledBySystem: Boolean(prevSnap.exists && liveDisabled),
    approvedExists: Boolean(liveSnap.approvedExists),
    approvedDisabled: Boolean(liveSnap.approvedDisabled),
    approvedType: liveSnap.approvedExists ? (liveSnap.approvedType ?? prevSnap.approvedType ?? null) : null,
    approvedHex: liveSnap.approvedExists ? (liveSnap.approvedHex ?? prevSnap.approvedHex ?? null) : null
  };
}

/**
 * Serializes all auto-launch mutations (settings UI & tray menu) and keeps
 * OS login-item state crash-safe and atomic with local store persistence via
 * a unified Write-Ahead Transaction Log (`launchAtLoginTx`).
 */
function createAutoLaunchCoordinator({
  getAutoLaunch,
  getStore,
  getPublicSettings,
  broadcast,
  refreshTrayMenu,
  onSyncError
}) {
  let chain = Promise.resolve();
  let lastSyncError = '';
  const enqueue = (task) => {
    const run = chain.then(task, task);
    chain = run.catch(() => {});
    return run;
  };
  const safeSettings = () => (typeof getPublicSettings === 'function' ? getPublicSettings() : undefined);

  async function recoverPendingTx(store, { notifySyncError = true } = {}) {
    const current = store.getSettings();
    const tx = current.launchAtLoginTx;
    if (!tx || typeof tx !== 'object' || !tx.prevSnap) {
      return { ok: true, hadPending: false };
    }
    const reportFail = (msg, detail) => {
      if (notifySyncError) {
        lastSyncError = msg;
        const safe = safeSettings();
        broadcast?.('settings:changed', safe);
        refreshTrayMenu?.();
        onSyncError?.(msg, detail || { ok: false, error: msg });
        return { ok: false, hadPending: true, error: msg, settings: safe };
      }
      return { ok: false, hadPending: true, error: msg, settings: safeSettings() };
    };

    const ctrl = getAutoLaunch();
    if (!ctrl.supported) {
      return reportFail(ctrl.unsupportedReason || '当前系统暂不支持恢复开机自启状态');
    }
    const cur = ctrl.snapshot({ silent: tx.prevSilent });
    if (!cur.ok) {
      return reportFail(cur.error || '无法读取系统开机启动项以恢复未完成事务', cur);
    }

    const commitRecovery = async (patch) => {
      try {
        await store.updateSettings({ ...patch, launchAtLoginTx: null });
      } catch (error) {
        return reportFail(`保存开机自启恢复结果失败：${error?.message || '未知错误'}`);
      }
      lastSyncError = '';
      const safe = safeSettings();
      broadcast?.('settings:changed', safe);
      refreshTrayMenu?.();
      return { ok: true, hadPending: true, recovered: true, settings: safe };
    };

    // Case 1: OS was never modified before crash (exact prevSnap intact) -> clear tx with ZERO OS writes!
    // If this was an interrupted startup sync() (e.g. moved portable path or missing Run), signal
    // sync() to immediately finish the repair in this same startup pass!
    if (snapshotsEqual(cur, tx.prevSnap)) {
      const res = await commitRecovery({});
      if (res.ok && tx.isSync) return { ...res, needsPostRecoverySync: true };
      return res;
    }

    // Only an explicit toggle owns changes to StartupApproved.
    const runOnly = tx.runOnly ?? (ctrl.hasNativeRunOnly && tx.prevEnabled && tx.targetEnabled && tx.prevSnap.exists);
    if (runOnly) {
      if (!ctrl.hasNativeRunOnly) return reportFail('无法仅恢复 Windows 开机启动命令');
      if (!tx.prevSnap.exists && (cur.disabledBySystem || cur.approvedDisabled)) return commitRecovery({});
      if (!runSnapshotsEqual(cur, tx.prevSnap)) {
        const restored = ctrl.restore(tx.prevSnap, tx.prevSilent, { runOnly: true });
        if (!restored?.ok) return reportFail(restored?.error || '恢复未完成的开机自启修改失败');
      }
      const res = await commitRecovery({});
      if (res.ok && tx.isSync) return { ...res, needsPostRecoverySync: true };
      return res;
    }
    // Case 2: Disable already removed Run & StartupApproved before crash -> roll forward to OFF
    // (preserving any launchAtLoginSilent submitted in the same transaction!).
    if (!tx.targetEnabled && !cur.exists && !cur.approvedExists) {
      const rollForwardPatch = { launchAtLogin: false };
      if (tx.hasSilent || tx.targetSilent !== tx.prevSilent) {
        rollForwardPatch.launchAtLoginSilent = tx.targetSilent;
      }
      return commitRecovery(rollForwardPatch);
    }
    // Case 3: Orphaned disabled StartupApproved was lost while no Run exists:
    // When native restore is configured, restore the exact orphaned disabled StartupApproved;
    // if writing is temporarily denied, KEEP launchAtLoginTx on disk so later sync() retries!
    if (!tx.prevSnap.exists && tx.prevSnap.approvedDisabled && !cur.exists && !cur.approvedExists) {
      if (ctrl.hasNativeRestore) {
        const restoredOrphan = ctrl.restore(tx.prevSnap, tx.prevSilent);
        if (restoredOrphan?.ok) {
          return commitRecovery({});
        }
        return reportFail(restoredOrphan?.error || '恢复原系统禁用审批记录失败', restoredOrphan);
      }
      return commitRecovery({ launchAtLogin: false });
    }
    // Case 4: Pre-write had no Run entry, yet an uncommitted Run/Approved remains:
    // - If a startup repair created Run and the user explicitly disabled it in Task Manager
    //   before the crash (whether Run still exists OR a failed rollback left an orphaned disabled
    //   StartupApproved record), preserve the new Task Manager disable instead of deleting it!
    // - If pre-write had an orphaned StartupApproved and native restore is available, restore it
    //   (deletes Run FIRST then restores StartupApproved); if that fails, KEEP launchAtLoginTx on disk!
    if (!tx.prevSnap.exists) {
      if (tx.runOnly == null && tx.prevEnabled && tx.targetEnabled
        && !tx.prevSnap.approvedDisabled && (cur.disabledBySystem || cur.approvedDisabled)) {
        return commitRecovery({});
      }
      if (tx.prevSnap.approvedExists && ctrl.hasNativeRestore) {
        const restoredOrphan = ctrl.restore(tx.prevSnap, tx.prevSilent);
        if (restoredOrphan?.ok) {
          const res = await commitRecovery({});
          if (res.ok && tx.isSync && tx.prevEnabled && !tx.prevSnap.approvedDisabled) {
            return { ...res, needsPostRecoverySync: true };
          }
          return res;
        }
        return reportFail(restoredOrphan?.error || '恢复原系统审批记录失败', restoredOrphan);
      }
      const cleaned = ctrl.apply({ enabled: false, silent: tx.prevSilent });
      if (!cleaned.ok) {
        return reportFail(cleaned.error || '清理未完成的开机自启项失败', cleaned);
      }
      // Preserve launchAtLogin=true when an interrupted startup repair was recreating a missing
      // Run entry (prevEnabled=true with no disabled approval record) instead of turning it off,
      // and signal sync() to immediately finish repairing Run in the same startup pass!
      if (tx.prevEnabled && !tx.prevSnap.approvedDisabled) {
        const res = await commitRecovery({});
        if (res.ok && tx.targetEnabled) return { ...res, needsPostRecoverySync: true };
        return res;
      }
      return commitRecovery({ launchAtLogin: false });
    }
    // For full transactions, restore the pre-write registration. Older Electron-only
    // transactions did not record whether the update was a toggle.
    const restoreSnap = (tx.runOnly == null && tx.prevEnabled && tx.targetEnabled)
      ? mergeLiveDisableIntoSnap(tx.prevSnap, cur)
      : tx.prevSnap;
    if (snapshotsEqual(cur, restoreSnap)) {
      const res = await commitRecovery({});
      if (res.ok && tx.isSync) return { ...res, needsPostRecoverySync: true };
      return res;
    }
    const restored = ctrl.restore(restoreSnap, tx.prevSilent);
    if (restored?.ok) {
      const res = await commitRecovery({});
      if (res.ok && tx.isSync) return { ...res, needsPostRecoverySync: true };
      return res;
    }
    // Only allow functional fallback when native Windows restore is NOT configured (e.g. Electron-only
    // fallback unable to recreate an explicit 0x02 enabled StartupApproved), and ONLY when raw Run data matches.
    if (tx.prevSnap.silentVariant !== null && !ctrl.hasNativeRestore) {
      const afterR = ctrl.snapshot({ silent: tx.prevSilent });
      const functionallyRestoredEnabled = afterR.ok
        && afterR.exists
        && !tx.prevSnap.disabledBySystem
        && !afterR.disabledBySystem
        && (afterR.runType ?? null) === (tx.prevSnap.runType ?? null)
        && (afterR.runHex ?? null) === (tx.prevSnap.runHex ?? null)
        && (afterR.rawCommandLine ?? null) === (tx.prevSnap.rawCommandLine ?? null)
        && normalizePath(afterR.rawPath, 'win32') === normalizePath(tx.prevSnap.rawPath, 'win32')
        && sameExactArgs(afterR.rawArgs, tx.prevSnap.rawArgs);
      if (functionallyRestoredEnabled) {
        return commitRecovery({});
      }
    }
    return reportFail(restored?.error || '恢复未完成的开机自启修改失败');
  }

  function update(patch) {
    return enqueue(async () => {
      const store = getStore();
      if (!store) return { ok: false, error: '配置尚未就绪' };
      const incoming = patch && typeof patch === 'object' ? patch : {};
      const hasEnabled = Object.hasOwn(incoming, 'launchAtLogin');
      const hasSilent = Object.hasOwn(incoming, 'launchAtLoginSilent');
      if (hasEnabled && typeof incoming.launchAtLogin !== 'boolean') {
        return { ok: false, error: '开机自启参数无效', settings: safeSettings() };
      }
      if (hasSilent && typeof incoming.launchAtLoginSilent !== 'boolean') {
        return { ok: false, error: '静默启动参数无效', settings: safeSettings() };
      }

      // Always recover any pending unrecovered WAL transaction BEFORE starting a new update,
      // so a retry can never treat lingering uncommitted OS state as the baseline prevSnap!
      if (store.getSettings().launchAtLoginTx) {
        const pendingRec = await recoverPendingTx(store, { notifySyncError: false });
        if (!pendingRec.ok) {
          const safe = safeSettings();
          broadcast?.('settings:changed', safe);
          refreshTrayMenu?.();
          return {
            ok: false,
            error: `上次开机自启变更尚未恢复，请稍后重试：${pendingRec.error}`,
            settings: safe
          };
        }
      }

      const ctrl = getAutoLaunch();
      const current = store.getSettings();
      const prevEnabled = Boolean(current.launchAtLogin);
      const prevSilent = current.launchAtLoginSilent !== false;
      const nextEnabled = hasEnabled ? incoming.launchAtLogin : prevEnabled;
      const nextSilent = hasSilent ? incoming.launchAtLoginSilent : prevSilent;
      const shouldTouchOs = hasEnabled || (nextEnabled && ctrl.silentSupported);

      if (!shouldTouchOs) {
        try {
          await store.updateSettings(incoming);
        } catch (error) {
          const safe = safeSettings();
          broadcast?.('settings:changed', safe);
          refreshTrayMenu?.();
          return { ok: false, error: `保存开机自启设置失败：${error?.message || '未知错误'}`, settings: safe };
        }
        lastSyncError = '';
        const safe = safeSettings();
        broadcast?.('settings:changed', safe);
        refreshTrayMenu?.();
        return { ok: true, settings: safe, applied: null };
      }

      if (!ctrl.supported) {
        refreshTrayMenu?.();
        return { ok: false, error: ctrl.unsupportedReason || '当前系统暂不支持开机自启', settings: safeSettings() };
      }
      const prevSnap = ctrl.snapshot({ silent: prevSilent });
      if (!prevSnap.ok) {
        refreshTrayMenu?.();
        return { ok: false, error: `无法读取当前系统启动项状态：${prevSnap.error}`, settings: safeSettings() };
      }

      // When only toggling silent while Windows has no Run entry and only an orphaned disabled
      // StartupApproved record, save the preference without mutating the registry.
      if (!hasEnabled && !prevSnap.exists && prevSnap.approvedDisabled) {
        try {
          await store.updateSettings(incoming);
        } catch (error) {
          const safe = safeSettings();
          broadcast?.('settings:changed', safe);
          refreshTrayMenu?.();
          return { ok: false, error: `保存开机自启设置失败：${error?.message || '未知错误'}`, settings: safe };
        }
        lastSyncError = '';
        const safe = safeSettings();
        broadcast?.('settings:changed', safe);
        refreshTrayMenu?.();
        return { ok: true, settings: safe, applied: { ok: true, skipped: true, disabledBySystem: true } };
      }

      // Phase 1 (WAL): Persist transaction intent + exact pre-write snapshot BEFORE touching OS.
      // Verify the persisted snapshot is lossless before mutating the registry.
      let effectivePrevSnap = prevSnap;
      const tx = {
        prevEnabled,
        prevSilent,
        hasSilent,
        runOnly: !hasEnabled && ctrl.hasNativeRunOnly ? true : (hasEnabled ? false : null),
        targetEnabled: nextEnabled,
        targetSilent: nextSilent,
        prevSnap: serializeSnapshot(effectivePrevSnap)
      };
      try {
        await store.updateSettings({ launchAtLoginTx: tx });
      } catch (error) {
        const safe = safeSettings();
        broadcast?.('settings:changed', safe);
        refreshTrayMenu?.();
        return { ok: false, error: `保存开机自启设置失败：${error?.message || '未知错误'}`, settings: safe };
      }
      const storedTx = store.getSettings().launchAtLoginTx;
      if (!storedTx || !snapshotsEqual(storedTx.prevSnap, effectivePrevSnap)) {
        try { await store.updateSettings({ launchAtLoginTx: null }); } catch {}
        const safe = safeSettings();
        broadcast?.('settings:changed', safe);
        refreshTrayMenu?.();
        return { ok: false, error: '无法完整记录当前系统启动项快照，已取消修改', settings: safe };
      }

      // Guard against concurrent Windows Task Manager disable occurring during async WAL disk I/O
      // when only updating the silent flag (!hasEnabled): refresh prevSnap & WAL so neither apply()
      // nor a subsequent rollback can wipe out the fresh disable record.
      if (!hasEnabled) {
        const liveBeforeApply = ctrl.snapshot({ silent: prevSilent });
        if (!liveBeforeApply.ok) {
          try { await store.updateSettings({ launchAtLoginTx: null }); } catch {}
          const safe = safeSettings();
          broadcast?.('settings:changed', safe);
          refreshTrayMenu?.();
          return { ok: false, error: `无法读取当前系统启动项状态：${liveBeforeApply.error}`, settings: safe };
        }
        const merged = mergeLiveDisableIntoSnap(effectivePrevSnap, liveBeforeApply);
        if (merged !== effectivePrevSnap) {
          effectivePrevSnap = merged;
          if (!liveBeforeApply.exists && liveBeforeApply.approvedDisabled) {
            try {
              await store.updateSettings({ ...incoming, launchAtLoginTx: null });
            } catch (error) {
              try { await store.updateSettings({ launchAtLoginTx: null }); } catch {}
              const safe = safeSettings();
              broadcast?.('settings:changed', safe);
              refreshTrayMenu?.();
              return { ok: false, error: `保存开机自启设置失败：${error?.message || '未知错误'}`, settings: safe };
            }
            lastSyncError = '';
            const safe = safeSettings();
            broadcast?.('settings:changed', safe);
            refreshTrayMenu?.();
            return { ok: true, settings: safe, applied: { ok: true, skipped: true, disabledBySystem: true } };
          }
          try {
            await store.updateSettings({
              launchAtLoginTx: { ...tx, prevSnap: serializeSnapshot(effectivePrevSnap) }
            });
          } catch (error) {
            try { await store.updateSettings({ launchAtLoginTx: null }); } catch {}
            const safe = safeSettings();
            broadcast?.('settings:changed', safe);
            refreshTrayMenu?.();
            return { ok: false, error: `保存开机自启设置失败：${error?.message || '未知错误'}`, settings: safe };
          }
        }
      }

      // Phase 2: Apply OS login-item mutation.
      const applied = ctrl.apply({
        enabled: nextEnabled,
        silent: nextSilent,
        preserveDisabled: !hasEnabled
      });
      if (!applied.ok) {
        let errMsg = applied.error;
        let canClearTx = false;
        let resetLocalOff = false;

        if (!applied.osMutated) {
          canClearTx = true;
        } else {
          const afterFail = ctrl.snapshot({ silent: prevSilent });
          const matchesPreWrite = afterFail.ok && (
            (!hasEnabled && ctrl.hasNativeRunOnly)
              ? runSnapshotsEqual(afterFail, effectivePrevSnap)
              : snapshotsEqual(afterFail, effectivePrevSnap)
          );
          if (matchesPreWrite) {
            canClearTx = true;
          } else {
            let restored = null;
            if (!hasEnabled && ctrl.hasNativeRunOnly) {
              restored = ctrl.restore(effectivePrevSnap, prevSilent, { runOnly: true });
            } else if (!hasEnabled) {
              restored = afterFail.ok
                ? ctrl.restore(mergeLiveDisableIntoSnap(effectivePrevSnap, afterFail), prevSilent)
                : { ok: false, error: afterFail.error };
            } else {
              restored = ctrl.restore(effectivePrevSnap, prevSilent);
            }
            if (restored?.ok) {
              canClearTx = true;
            } else {
              // Only settle/clear WAL on unrecoverable orphaned disabled StartupApproved when native
              // Windows restore is NOT available; with native restore, keep launchAtLoginTx on disk
              // so next startup sync() can restore the exact orphaned record once write access recovers!
              const afterRestore = ctrl.snapshot({ silent: prevSilent });
              const orphanConfirmedClean = !ctrl.hasNativeRestore
                && !effectivePrevSnap.exists
                && effectivePrevSnap.approvedDisabled
                && afterRestore.ok
                && !afterRestore.exists
                && !afterRestore.approvedExists;
              if (orphanConfirmedClean) {
                canClearTx = true;
                if (prevEnabled) {
                  resetLocalOff = true;
                  errMsg = `${errMsg}（原系统禁用记录已丢失且自动恢复失败，已将本地开机自启重置为关闭以避免下次启动自动启用）`;
                } else {
                  errMsg = `${errMsg}（系统启动项状态可能已部分变更且自动恢复失败，请检查系统启动项设置）`;
                }
              } else if (!nextEnabled && !effectivePrevSnap.exists && effectivePrevSnap.approvedExists && !afterRestore.ok) {
                // Disabling an orphaned StartupApproved where readback still failed:
                // keep launchAtLoginTx on disk so next startup sync() finishes safely without re-enabling.
                errMsg = `${errMsg}（未能确认系统审批记录状态，系统将在下次启动时继续校验并保持关闭）`;
              } else {
                // Keep launchAtLoginTx on disk so next startup sync() can retry cleanup/restore
                // once registry permissions or readback recover!
                errMsg = `${errMsg}（系统启动项状态可能已部分变更且自动恢复失败，请检查系统启动项设置）`;
              }
            }
          }
        }

        if (canClearTx) {
          const patchAfterFail = resetLocalOff
            ? { launchAtLogin: false, launchAtLoginTx: null }
            : { launchAtLoginTx: null };
          try {
            await store.updateSettings(patchAfterFail);
          } catch {
            // If clearing tx fails (ENOSPC), launchAtLoginTx remains on disk and next boot sync()
            // will safely inspect OS state and reconcile without re-enabling disabled entries.
          }
        }
        const safe = safeSettings();
        broadcast?.('settings:changed', safe);
        refreshTrayMenu?.();
        return { ok: false, error: errMsg, settings: safe };
      }

      // Phase 3: Commit final settings and clear WAL atomically.
      try {
        await store.updateSettings({ ...incoming, launchAtLoginTx: null });
      } catch (error) {
        let errMsg = `保存开机自启设置失败：${error?.message || '未知错误'}`;
        let restored = null;
        if (!hasEnabled && ctrl.hasNativeRunOnly) {
          // Run-only rollback: never opens or modifies StartupApproved, so concurrent Task Manager
          // actions are 100% preserved even if reading StartupApproved fails!
          restored = ctrl.restore(effectivePrevSnap, prevSilent, { runOnly: true });
        } else if (!hasEnabled) {
          const liveBeforeRollback = ctrl.snapshot({ silent: prevSilent });
          if (!liveBeforeRollback.ok) {
            // Fail closed: never overwrite unknown live StartupApproved with stale prevSnap!
            restored = { ok: false, error: liveBeforeRollback.error };
          } else {
            const rollbackSnap = mergeLiveDisableIntoSnap(effectivePrevSnap, liveBeforeRollback);
            restored = ctrl.restore(rollbackSnap, prevSilent);
          }
        } else {
          restored = ctrl.restore(effectivePrevSnap, prevSilent);
        }
        if (restored?.ok) {
          try {
            await store.updateSettings({ launchAtLoginTx: null });
          } catch {}
        } else {
          errMsg = `${errMsg}（系统启动项回滚失败，请检查系统启动项设置）`;
          const afterRestore = ctrl.snapshot({ silent: prevSilent });
          if (
            !ctrl.hasNativeRestore
            && !effectivePrevSnap.exists
            && effectivePrevSnap.approvedDisabled
            && afterRestore.ok
            && !afterRestore.exists
            && !afterRestore.approvedExists
          ) {
            try {
              await store.updateSettings(
                prevEnabled ? { launchAtLogin: false, launchAtLoginTx: null } : { launchAtLoginTx: null }
              );
            } catch {}
          }
          // Otherwise keep launchAtLoginTx on disk so next boot sync() can retry recovery!
        }
        const safe = safeSettings();
        broadcast?.('settings:changed', safe);
        refreshTrayMenu?.();
        return { ok: false, error: errMsg, settings: safe };
      }

      lastSyncError = '';
      const safe = safeSettings();
      broadcast?.('settings:changed', safe);
      refreshTrayMenu?.();
      return { ok: true, settings: safe, applied };
    });
  }

  function sync() {
    return enqueue(async () => {
      const store = getStore();
      if (!store) return { ok: true, skipped: true };
      const current = store.getSettings();
      if (current.launchAtLoginTx && typeof current.launchAtLoginTx === 'object' && current.launchAtLoginTx.prevSnap) {
        const hadTx = current.launchAtLoginTx;
        const rec = await recoverPendingTx(store, { notifySyncError: true });
        if (!rec.ok) return rec;
        const afterRecSettings = store.getSettings();
        const ctrlAfterRec = getAutoLaunch();
        const postSnap = afterRecSettings.launchAtLogin === true
          ? ctrlAfterRec.snapshot({ silent: afterRecSettings.launchAtLoginSilent !== false })
          : null;
        const shouldContinueSync = Boolean(
          rec.needsPostRecoverySync
          || (
            hadTx.prevEnabled
            && hadTx.targetEnabled
            && !hadTx.prevSnap.exists
            && !hadTx.prevSnap.approvedDisabled
            && afterRecSettings.launchAtLogin === true
            && postSnap?.ok
            && !postSnap.exists
            && !postSnap.approvedDisabled
          )
        );
        if (!shouldContinueSync) {
          return rec;
        }
      }

      const freshCurrent = store.getSettings();
      if (freshCurrent.launchAtLogin !== true) {
        lastSyncError = '';
        return { ok: true, skipped: true };
      }
      const ctrl = getAutoLaunch();
      const silent = freshCurrent.launchAtLoginSilent !== false;
      const plan = ctrl.planSync({ enabled: true, silent });
      if (!plan.ok) {
        lastSyncError = plan.error || '读取系统开机启动项失败';
        const safe = safeSettings();
        broadcast?.('settings:changed', safe);
        refreshTrayMenu?.();
        onSyncError?.(lastSyncError, plan);
        return { ok: false, error: lastSyncError, settings: safe };
      }
      if (plan.skip) {
        lastSyncError = '';
        return { ...plan.result, settings: safeSettings() };
      }

      // Persist the original Run value before startup repair. Recovery can restore it
      // after a crash or a failed rollback, while preserving the live approval state.
      const prevSnap = plan.current;
      const syncTx = {
        prevEnabled: true,
        prevSilent: silent,
        hasSilent: false,
        isSync: true,
        runOnly: ctrl.hasNativeRunOnly ? true : null,
        targetEnabled: true,
        targetSilent: silent,
        prevSnap: serializeSnapshot(prevSnap)
      };
      try {
        await store.updateSettings({ launchAtLoginTx: syncTx });
      } catch (error) {
        lastSyncError = `保存开机自启同步事务日志失败：${error?.message || '未知错误'}`;
        const safe = safeSettings();
        broadcast?.('settings:changed', safe);
        refreshTrayMenu?.();
        onSyncError?.(lastSyncError, { ok: false, error: lastSyncError });
        return { ok: false, error: lastSyncError, settings: safe };
      }
      const storedSyncTx = store.getSettings().launchAtLoginTx;
      if (!storedSyncTx || !snapshotsEqual(storedSyncTx.prevSnap, prevSnap)) {
        try { await store.updateSettings({ launchAtLoginTx: null }); } catch {}
        lastSyncError = '无法完整记录当前系统启动项快照，已取消自动同步';
        const safe = safeSettings();
        broadcast?.('settings:changed', safe);
        refreshTrayMenu?.();
        onSyncError?.(lastSyncError, { ok: false, error: lastSyncError });
        return { ok: false, error: lastSyncError, settings: safe };
      }

      // Re-check after WAL I/O so an orphaned Task Manager disable prevents recreating Run.
      let effectiveSyncPrev = prevSnap;
      const liveBeforeSyncApply = ctrl.snapshot({ silent });
      if (!liveBeforeSyncApply.ok) {
        try { await store.updateSettings({ launchAtLoginTx: null }); } catch {}
        lastSyncError = liveBeforeSyncApply.error || '读取系统开机启动项失败';
        const safe = safeSettings();
        broadcast?.('settings:changed', safe);
        refreshTrayMenu?.();
        onSyncError?.(lastSyncError, liveBeforeSyncApply);
        return { ok: false, error: lastSyncError, settings: safe };
      }
      if (!snapshotsEqual(liveBeforeSyncApply, prevSnap)) {
        const nowDisabled = Boolean(liveBeforeSyncApply.disabledBySystem || liveBeforeSyncApply.approvedDisabled);
        const wasDisabled = Boolean(prevSnap.disabledBySystem || prevSnap.approvedDisabled);
        if (nowDisabled && !liveBeforeSyncApply.exists) {
          try { await store.updateSettings({ launchAtLoginTx: null }); } catch {}
          lastSyncError = '';
          const safe = safeSettings();
          broadcast?.('settings:changed', safe);
          refreshTrayMenu?.();
          return { ok: true, skipped: true, disabledBySystem: true, settings: safe };
        }
        if (nowDisabled !== wasDisabled) {
          effectiveSyncPrev = liveBeforeSyncApply;
          try {
            await store.updateSettings({
              launchAtLoginTx: { ...syncTx, prevSnap: serializeSnapshot(effectiveSyncPrev) }
            });
          } catch (error) {
            try { await store.updateSettings({ launchAtLoginTx: null }); } catch {}
            lastSyncError = `保存开机自启同步事务日志失败：${error?.message || '未知错误'}`;
            const safe = safeSettings();
            broadcast?.('settings:changed', safe);
            refreshTrayMenu?.();
            onSyncError?.(lastSyncError, { ok: false, error: lastSyncError });
            return { ok: false, error: lastSyncError, settings: safe };
          }
          // Re-check synchronously after the second WAL write: if only an orphaned disabled
          // record remains, skip writing Run altogether!
          const liveAfterSecondWal = ctrl.snapshot({ silent });
          if (!liveAfterSecondWal.ok) {
            try { await store.updateSettings({ launchAtLoginTx: null }); } catch {}
            lastSyncError = liveAfterSecondWal.error || '读取系统开机启动项失败';
            const safe = safeSettings();
            broadcast?.('settings:changed', safe);
            refreshTrayMenu?.();
            onSyncError?.(lastSyncError, liveAfterSecondWal);
            return { ok: false, error: lastSyncError, settings: safe };
          }
          if (!liveAfterSecondWal.exists && liveAfterSecondWal.approvedDisabled) {
            try { await store.updateSettings({ launchAtLoginTx: null }); } catch {}
            lastSyncError = '';
            const safe = safeSettings();
            broadcast?.('settings:changed', safe);
            refreshTrayMenu?.();
            return { ok: true, skipped: true, disabledBySystem: true, settings: safe };
          }
        }
      }

      const applied = ctrl.apply({
        enabled: true,
        silent,
        preserveDisabled: true
      });
      if (!applied.ok) {
        let errMsg = applied.error;
        let restoreFailed = false;
        let canClearTx = false;
        if (!applied.osMutated) {
          canClearTx = true;
        } else {
          const afterFail = ctrl.snapshot({ silent });
          const matchesPreWrite = afterFail.ok && (
            ctrl.hasNativeRunOnly
              ? runSnapshotsEqual(afterFail, effectiveSyncPrev)
              : snapshotsEqual(afterFail, effectiveSyncPrev)
          );
          if (matchesPreWrite) {
            canClearTx = true;
          } else {
            const restored = ctrl.hasNativeRunOnly
              ? ctrl.restore(effectiveSyncPrev, silent, { runOnly: true })
              : (afterFail.ok
                ? ctrl.restore(mergeLiveDisableIntoSnap(effectiveSyncPrev, afterFail), silent)
                : { ok: false, error: afterFail.error });
            if (restored?.ok) {
              canClearTx = true;
            } else {
              restoreFailed = true;
              const afterRestore = ctrl.snapshot({ silent });
              if (
                !ctrl.hasNativeRestore
                && !effectiveSyncPrev.exists
                && afterRestore.ok
                && !afterRestore.exists
                && !afterRestore.approvedExists
              ) {
                canClearTx = true;
              }
              errMsg = `${errMsg}（系统启动项状态可能已部分变更且自动恢复失败，请检查系统启动项设置）`;
            }
          }
        }
        if (canClearTx) {
          try { await store.updateSettings({ launchAtLoginTx: null }); } catch {}
        }
        lastSyncError = errMsg || '同步系统开机启动项失败';
        const safe = safeSettings();
        broadcast?.('settings:changed', safe);
        refreshTrayMenu?.();
        onSyncError?.(lastSyncError, { ok: false, error: lastSyncError, restoreFailed });
        return { ok: false, error: lastSyncError, restoreFailed, settings: safe };
      }

      try {
        await store.updateSettings({ launchAtLoginTx: null });
      } catch (error) {
        let errMsg = `保存开机自启同步完成状态失败：${error?.message || '未知错误'}`;
        let restored = null;
        if (ctrl.hasNativeRunOnly) {
          restored = ctrl.restore(effectiveSyncPrev, silent, { runOnly: true });
        } else {
          const liveBeforeRollback = ctrl.snapshot({ silent });
          restored = liveBeforeRollback.ok
            ? ctrl.restore(mergeLiveDisableIntoSnap(effectiveSyncPrev, liveBeforeRollback), silent)
            : { ok: false, error: liveBeforeRollback.error };
        }
        if (restored?.ok) {
          try { await store.updateSettings({ launchAtLoginTx: null }); } catch {}
        } else {
          errMsg = `${errMsg}（系统启动项回滚失败，请检查系统启动项设置）`;
        }
        lastSyncError = errMsg;
        const safe = safeSettings();
        broadcast?.('settings:changed', safe);
        refreshTrayMenu?.();
        onSyncError?.(lastSyncError, { ok: false, error: lastSyncError });
        return { ok: false, error: lastSyncError, settings: safe };
      }

      lastSyncError = '';
      const safe = safeSettings();
      broadcast?.('settings:changed', safe);
      refreshTrayMenu?.();
      return { ...applied, settings: safe };
    });
  }

  return {
    update,
    sync,
    getLastSyncError: () => lastSyncError
  };
}

module.exports = {
  splitWindowsCommandLine,
  readWindowsLoginItem,
  writeWindowsRunValue,
  deleteWindowsRunValue,
  deleteWindowsStartupApproval,
  restoreWindowsLoginItem,
  resolveLaunchExecPath,
  buildLoginItemPayload,
  createAutoLaunchController,
  createAutoLaunchCoordinator
};
