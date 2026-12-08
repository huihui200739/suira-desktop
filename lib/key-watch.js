'use strict';

/**
 * 按住型唤起（momentary）的按键边沿侦测客户端。
 *
 * 背景：Electron 的 globalShortcut 只在按下时回调，拿不到「松开」，所以
 * 「按住显示、松手收起」由进程内 DLL 侦测。兼容后端轮询按键状态，
 * 再由 Node 侧解析 stdout 的边沿事件：
 *
 *   READY           助手编译完 P/Invoke、即将开始轮询
 *   DOWN            全部目标键第一次同时按下的上升沿（只报一次）
 *   UP              任一目标键松开的下降沿（只报一次）
 *   ERROR <原因>    致命错误，助手随后退出
 *
 * 协议与 assets/key-watch.ps1 严格对应；助手脚本路径、spawn 实现都可注入，
 * 因此本模块不依赖 Electron，也能在测试里用伪造子进程完整覆盖状态机。
 */

const { spawn, execFile } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { createHash, randomUUID } = require('node:crypto');
const nativeInputBridge = require('./native-input-bridge');

/** 等待 READY 的上限。首次 Start-Process 含 Add-Type 编译，实测约 0.4–1.5s。 */
const READY_TIMEOUT = 5000;
/** stop() 后等待子进程退出的宽限时间，超时再强制结束。 */
const STOP_GRACE = 2000;

/**
 * 修饰键名 -> 虚拟键码（Windows VK）。
 *
 * CommandOrControl 在 win32 上等价于 Control（与 Electron 语义一致）；
 * Command/Cmd/Meta 在 Windows 上按 Super（Win 键）处理，便于跨平台键位
 * 记录直接复用。
 */
const MODIFIER_VK = {
  control: 0x11,
  ctrl: 0x11,
  alt: 0x12,
  shift: 0x10,
  super: 0x5b,
  commandorcontrol: 0x11,
  command: 0x5b,
  cmd: 0x5b,
  meta: 0x5b
};

/**
 * 主键名 -> 虚拟键码。字母/数字/F 键另有规则，不在此表中。
 * 符号部分用 VK_OEM_* 对应的 Windows 虚拟键码（与物理键位绑定，
 * 具体字符取决于当前键盘布局，见交付说明中的已知限制）。
 */
const MAIN_KEY_VK = {
  minus: 0xbd,
  plus: 0xbb,
  equal: 0xbb,
  space: 0x20,
  tab: 0x09,
  enter: 0x0d,
  return: 0x0d,
  esc: 0x1b,
  escape: 0x1b,
  up: 0x26,
  arrowup: 0x26,
  down: 0x28,
  arrowdown: 0x28,
  left: 0x25,
  arrowleft: 0x25,
  right: 0x27,
  arrowright: 0x27,
  backspace: 0x08,
  delete: 0x2e,
  del: 0x2e,
  insert: 0x2d,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pagedown: 0x22,
  '-': 0xbd,
  '=': 0xbb,
  ',': 0xbc,
  '.': 0xbe,
  '/': 0xbf,
  ';': 0xba,
  "'": 0xde,
  '[': 0xdb,
  '\\': 0xdc,
  ']': 0xdd,
  '`': 0xc0
};

/** F1–F24 的 VK 起点（0x70 = F1）。 */
const F_KEY_BASE = 0x70;

/**
 * 解析主键名（非修饰键）为 VK。
 * @param {string} part
 * @returns {number|null} 无法识别时返回 null
 */
function resolveMainKey(part) {
  const lower = part.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(MAIN_KEY_VK, lower)) return MAIN_KEY_VK[lower];

  if (part.length === 1) {
    const code = part.charCodeAt(0);
    if (code >= 0x61 && code <= 0x7a) return 0x41 + (code - 0x61); // a-z
    if (code >= 0x41 && code <= 0x5a) return 0x41 + (code - 0x41); // A-Z
    if (code >= 0x30 && code <= 0x39) return 0x30 + (code - 0x30); // 0-9
  }

  const fn = /^f(2[0-4]|1[0-9]|[1-9])$/i.exec(part);
  if (fn) return F_KEY_BASE + (Number(fn[1]) - 1);

  return null;
}

/**
 * 把 Electron 风格的加速键（如 "CommandOrControl+Alt+Space"）解析为 VK 列表。
 *
 * 纯 Node 实现、不依赖 Electron，主进程在注册 globalShortcut 的同时可以把
 * 同一个字符串交给 KeyWatchProbe 做按住侦测，避免两套键位格式。
 *
 * 规则：
 * - 至少一个修饰键 + 恰好一个主键；
 * - 修饰键按出现顺序去重；主键追加在末尾；
 * - 未知按键返回 `不支持的按键 <名字>`。
 *
 * @param {string} accelerator
 * @returns {{ok:boolean, error:string, vks:number[]}}
 */
function parseAcceleratorToVk(accelerator) {
  const text = String(accelerator == null ? '' : accelerator).trim();
  if (!text) return { ok: false, error: '快捷键不能为空', vks: [] };

  const parts = text.split('+').map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return { ok: false, error: '快捷键不能为空', vks: [] };

  const vks = [];
  const seen = new Set();
  const addUnique = (vk) => {
    if (seen.has(vk)) return;
    seen.add(vk);
    vks.push(vk);
  };

  let modifierCount = 0;
  let mainVk = null;

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(MODIFIER_VK, lower)) {
      modifierCount += 1;
      addUnique(MODIFIER_VK[lower]);
      continue;
    }
    const vk = resolveMainKey(part);
    if (vk == null) return { ok: false, error: '不支持的按键 ' + part, vks: [] };
    if (mainVk != null) return { ok: false, error: '只支持一个主键', vks: [] };
    mainVk = vk;
  }

  if (modifierCount === 0) return { ok: false, error: '快捷键至少需要一个修饰键', vks: [] };
  if (mainVk == null) return { ok: false, error: '快捷键缺少主键', vks: [] };

  addUnique(mainVk);
  return { ok: true, error: '', vks };
}

/**
 * 解析助手脚本路径。
 *
 * 打包后脚本位于 asar 外部（build.asarUnpack），因此需要把
 * `app.asar/` 替换为 `app.asar.unpacked/`；PowerShell 无法读取 asar 内部文件。
 */
function resolveScriptPath() {
  const raw = path.join(__dirname, '..', 'assets', 'key-watch.ps1');
  const unpacked = raw.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
  if (unpacked !== raw && fs.existsSync(unpacked)) return unpacked;
  return raw;
}

/* ---------- 轻量原生宿主（替代常驻 PowerShell） ---------- */

/** 编译产物文件名；放在 userData 下，可复用到下一次启动。 */
const NATIVE_HOST_NAME = 'key-watch-host.exe';

function isAppNativeHost(executable, name) {
  const { dir, base } = path.parse(executable);
  // Packaged helpers use the plain name; the development cache adds a source hash.
  return path.basename(dir).toLowerCase() === 'native-hosts' &&
    new RegExp(`^${name}(?:-[a-f0-9]{64})?\\.exe$`, 'i').test(base);
}

/**
 * 找到系统自带的 C# 编译器（.NET Framework 4.x）。
 * 找不到返回空串 —— 调用方回退到 PowerShell，功能不受影响。
 * @param {object} [env] 注入测试用环境变量
 * @param {object} [fsImpl] 注入测试用 fs
 * @returns {string}
 */
function findCsc(env = process.env, fsImpl = fs) {
  const windir = env.WINDIR || env.SystemRoot || 'C:\\Windows';
  const candidates = [
    path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
  ];
  for (const candidate of candidates) {
    try {
      if (fsImpl.existsSync(candidate)) return candidate;
    } catch { /* 继续试下一个 */ }
  }
  return '';
}

/** 用 csc 编译一次，产物小于 1KB 视为失败（防止半截文件被当成可用）。 */
function compileNativeHost({ sourcePath, targetPath, cscPath, references = [] }) {
  return new Promise((resolve) => {
    execFile(
      cscPath,
      ['/nologo', '/target:winexe', '/optimize+', ...references.map(name=>'/reference:'+name), '/out:' + targetPath, sourcePath],
      { windowsHide: true, timeout: 30000 },
      (error, stdout, stderr) => {
        if (error) {
          resolve({ ok: false, error: String(stdout || stderr || error.message).trim().slice(0, 1500) });
          return;
        }
        try {
          const stat = fs.statSync(targetPath);
          resolve(stat.size > 1024 ? { ok: true, error: '' } : { ok: false, error: '编译器没有产出可执行文件' });
        } catch (err) {
          resolve({ ok: false, error: err.message });
        }
      }
    );
  });
}

/**
 * 确保原生按键侦测宿主可用（首次编译，之后直接复用）。
 *
 * PowerShell 版助手常驻约 73MB 私有 + 7.7MB conhost、READY 要 2.5s；
 * 同协议的 5KB 原生宿主约 9MB、无 conhost、READY 19ms。功能完全一致。
 * 编译失败（系统裁剪了 .NET Framework、被安全软件拦截等）返回 null，
 * 调用方继续用 PowerShell 版，行为不变。
 *
 * @param {{sourcePath:string, targetPath:string, cscPath?:string, references?:string[], onError?:(message:string)=>void}} options
 * @returns {Promise<string|null>} 可执行文件路径，或 null
 */
async function ensureNativeHost(options = {}) {
  const { sourcePath, targetPath, cscPath = '', references = [], onError = () => {}, exact = false } = options;
  if (!sourcePath || !targetPath) return null;
  const compiler = cscPath || findCsc();
  try {
    const { dir, name } = path.parse(targetPath);
    const hash = createHash('sha256').update(await fsp.readFile(sourcePath))
      .update(JSON.stringify([compiler, references, '/target:winexe', '/optimize+'])).digest('hex');
    const output = exact ? targetPath : path.join(dir, `${name}-${hash}.exe`);
    const usable = async () => {
      const stat = await fsp.lstat(output).catch(() => null);
      return stat?.isFile() && stat.size > 1024;
    };
    if (exact || !await usable()) {
      if (!compiler) throw Error('未找到 Windows .NET Framework C# 编译器');
      await fsp.mkdir(dir, { recursive: true });
      const temporary = path.join(dir, `${name}-${randomUUID()}.tmp.exe`);
      try {
        const result = await compileNativeHost({ sourcePath, targetPath: temporary, cscPath: compiler, references });
        if (!result.ok) throw Error(result.error);
        try { await fsp.rename(temporary, output); }
        catch (error) { if (exact || !await usable()) throw error; }
      } finally {
        await fsp.rm(temporary, { force: true }).catch(error => console.warn('无法清除组件临时文件:', error.code));
      }
    }
    if (!exact) {
      const names = await fsp.readdir(dir);
      await Promise.all(names.filter(file => file !== path.basename(output) && file.startsWith(`${name}-`) && /^[a-f0-9]{64}\.exe$/.test(file.slice(name.length + 1)))
        .map(file => fsp.unlink(path.join(dir, file)).catch(error => {
          if (!['ENOENT', 'EPERM', 'EBUSY', 'EACCES'].includes(error.code)) console.warn('无法清除过期组件:', error.code);
        })));
    }
    return output;
  } catch (error) {
    onError(error.message);
    return null;
  }
}

/**
 * 按住型按键边沿侦测探针。
 *
 * 状态机：
 *
 *   idle ──start()──> starting ──READY──> watching ──stop()──> stopped
 *                        │                   │
 *                        └── 超时/ERROR/退出 ─┴──> error
 *
 * - `started` 后重复调用 start() 幂等返回成功；
 * - spawn 失败、5 秒内未收到 READY、收到 ERROR 行、子进程异常退出都进入
 *   error 并回调 onError；
 * - 若异常发生时正处于按住状态，会先补一次 onUp，避免面板卡在显示状态；
 * - `stop()` 之后不再触发任何 onDown/onUp；`update()` 等价于 stop + start。
 */
class KeyWatchProbe {
  /**
   * @param {object} options
   * @param {string} options.accelerator Electron 风格加速键
   * @param {number} [options.pollMs=25] 助手轮询间隔
   * @param {string} [options.scriptPath] 助手脚本路径，默认 assets/key-watch.ps1
   * @param {string} [options.powershell='powershell.exe'] PowerShell 可执行文件
   * @param {()=>void} [options.onDown] 全部目标键按下的上升沿
   * @param {()=>void} [options.onUp] 任一目标键松开的下降沿
   * @param {(message:string)=>void} [options.onError] 错误（stderr 也走这里）
   * @param {(event:string,error?:Error)=>void} [options.onDiagnostic] 本地诊断事件
   * @param {Function} [options.spawnImpl] 测试注入的 spawn 实现
   * @param {boolean} [options.useNative] 设为 false 时使用兼容后端
   * @param {string[]} [options.extraArgs] 追加到助手命令行的参数（测试注入 -SelfTest 用）
   * @param {number} [options.readyTimeoutMs=5000] READY 超时，测试可缩短
   * @param {number} [options.stopGraceMs=2000] 退出宽限，测试可缩短
   */
  constructor(options = {}) {
    this.accelerator = options.accelerator || '';
    this.vkCodes = Array.isArray(options.vkCodes)
      ? options.vkCodes.map(Number).filter(vk => Number.isInteger(vk) && vk >= 1 && vk <= 254)
      : null;
    this.excludeVkCodes = Array.isArray(options.excludeVkCodes)
      ? options.excludeVkCodes.map(Number).filter(vk => Number.isInteger(vk) && vk >= 1 && vk <= 254)
      : [];
    const pollMs = Number(options.pollMs);
    this.pollMs = Number.isFinite(pollMs) && pollMs > 0 ? Math.round(pollMs) : 25;
    const defaultScript = resolveScriptPath();
    this.scriptPath = options.scriptPath || defaultScript;
    this.powershell = options.host || options.powershell || 'powershell.exe';
    this.nativeHost = options.nativeHost || '';
    this.onDown = options.onDown || (() => {});
    this.onUp = options.onUp || (() => {});
    this.onError = options.onError || (() => {});
    this.onDiagnostic = options.onDiagnostic || (() => {});
    this.spawnImpl = options.spawnImpl || options.spawn || spawn;
    this.extraArgs = Array.isArray(options.extraArgs) ? options.extraArgs.slice() : [];
    this.useNative = options.useNative !== false && !options.spawnImpl && !options.spawn &&
      !options.host && !options.powershell && !this.extraArgs.length &&
      path.resolve(this.scriptPath) === defaultScript &&
      (!this.nativeHost || isAppNativeHost(this.nativeHost, 'key-watch-host'));
    this.nativeAdapter = null;
    this.readyTimeoutMs = Number(options.readyTimeoutMs) > 0 ? Number(options.readyTimeoutMs) : READY_TIMEOUT;
    this.stopGraceMs = Number(options.stopGraceMs) > 0 ? Number(options.stopGraceMs) : STOP_GRACE;
    this.autoRestart = Boolean(options.autoRestart);
    this.maxRestarts = Number.isFinite(Number(options.maxRestarts)) ? Math.max(0, Number(options.maxRestarts)) : 5;
    this.restartBaseMs = Number(options.restartBaseMs) > 0 ? Number(options.restartBaseMs) : 400;
    this.healthyResetMs = Number(options.healthyResetMs) > 0 ? Number(options.healthyResetMs) : 30000;
    this.onRestart = options.onRestart || (() => {});

    this._status = 'idle';
    this.child = null;
    this.ready = false;
    this._down = false;
    this.buffer = '';
    this._readyTimer = null;
    this._restartTimer = null;
    this._healthyTimer = null;
    this._restartAttempts = 0;
    this._starting = null;
    this._startResolve = null;
  }

  /** @returns {'idle'|'starting'|'watching'|'error'|'stopped'} */
  get status() {
    return this._status;
  }

  /** 回调抛错不能拖垮侦测循环。 */
  _call(handler, ...args) {
    if (typeof handler !== 'function') return;
    try {
      const result = handler(...args);
      if (result && typeof result.then === 'function') {
        Promise.resolve(result).catch(error => this.onDiagnostic('key-watch-callback', error));
      }
    } catch (error) {
      this.onDiagnostic('key-watch-callback', error);
    }
  }

  _cleanup(action) {
    try { return action(); } catch (error) {
      this.onDiagnostic('key-watch-cleanup', error);
    }
  }

  _clearReadyTimer() {
    if (this._readyTimer) {
      clearTimeout(this._readyTimer);
      this._readyTimer = null;
    }
  }

  _clearRestartTimers() {
    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
    if (this._healthyTimer) {
      clearTimeout(this._healthyTimer);
      this._healthyTimer = null;
    }
  }

  _scheduleRestart(gen) {
    if (!this.autoRestart || this._restartAttempts >= this.maxRestarts) return;
    if (this._status === 'stopped' || gen !== (this._gen || 0)) return;
    const attempt = this._restartAttempts + 1;
    this._restartAttempts = attempt;
    const delay = Math.min(10000, this.restartBaseMs * Math.pow(2, attempt - 1));
    this._clearRestartTimers();
    this._restartTimer = setTimeout(() => {
      this._restartTimer = null;
      if (this._status === 'stopped' || gen !== (this._gen || 0)) return;
      this._status = 'idle';
      this._call(this.onRestart, { attempt, delay });
      this.start().then((res) => {
        if (!res?.ok && this._status !== 'stopped' && gen === (this._gen || 0)) {
          this._scheduleRestart(gen);
        }
      }).catch(() => {});
    }, delay);
    if (this._restartTimer.unref) this._restartTimer.unref();
  }

  _resolveStart(result) {
    const resolve = this._startResolve;
    this._startResolve = null;
    if (resolve) resolve(result);
  }

  /** 进入 error：结束子进程、兑现等待中的 start()、通知调用方。 */
  _fail(message) {
    if (this._status === 'stopped' || this._status === 'error') return;
    const wasWatching = this._status === 'watching';
    const wasDown = this._down;
    const child = this.child;
    const gen = this._gen || 0;

    this._status = 'error';
    this.ready = false;
    this._down = false;
    this.buffer = '';
    this._clearReadyTimer();
    if (this._healthyTimer) {
      clearTimeout(this._healthyTimer);
      this._healthyTimer = null;
    }
    this.child = null;
    this.stopNative();

    if (child) {
      this._cleanup(() => child.kill());
      this._closePipes(child);
    }
    this._resolveStart({ ok: false, error: message });
    if (wasDown) this._call(this.onUp, { tainted: true });
    this._call(this.onError, message);
    if (wasWatching && this.autoRestart) {
      this._scheduleRestart(gen);
    }
  }

  /** 组装助手命令行，供 Lead 对照协议与测试断言。 */
  _buildArgs(vks) {
    const excludeArgs = this.excludeVkCodes.length ? ['-ExcludeVkCodes', this.excludeVkCodes.join(',')] : [];
    if (this.nativeHost) {
      // 原生宿主只认键码与轮询间隔，没有 -File/-ExecutionPolicy 这些 PowerShell 参数
      return ['-VkCodes', vks.join(','), ...excludeArgs, '-PollMs', String(this.pollMs)].concat(this.extraArgs);
    }
    return [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', this.scriptPath,
      '-VkCodes', vks.join(','),
      ...excludeArgs,
      '-PollMs', String(this.pollMs)
    ].concat(this.extraArgs);
  }

  /**
   * 启动助手并等待 READY。
   *
   * 若配置了原生宿主却起不来（被杀毒软件拦截、产物损坏等），自动退回
   * PowerShell 版助手再试一次 —— 功能优先，省内存是次要目标。
   * @returns {Promise<{ok:boolean, error:string}>}
   */
  async start() {
    if (this._status === 'watching' && (this.child || this.nativeAdapter)) return { ok: true, error: '' };
    if (this._starting) return this._starting;
    const gen = (this._gen = (this._gen || 0) + 1);
    const useNative = process.platform === 'win32' && this.useNative && nativeInputBridge.isAvailable();
    const first = await this._startOnce(useNative);
    if (first.ok || useNative || !this.nativeHost || this._gen !== gen || this._status === 'stopped') return first;
    this.nativeHost = '';
    this._status = 'idle';
    this.onDiagnostic('key-watch-native-fallback');
    if (this._gen !== gen || this._status === 'stopped') return first;
    return this._startOnce();
  }

  /** 单次启动尝试（start 的实体，含原生宿主回退逻辑复用）。 */
  async _startOnce(useNative = false) {
    if (this._starting) return this._starting;

    const parsed = this.vkCodes && this.vkCodes.length
      ? { ok: true, error: '', vks: this.vkCodes }
      : parseAcceleratorToVk(this.accelerator);
    if (!parsed.ok) {
      this._status = 'error';
      this._call(this.onError, parsed.error);
      return { ok: false, error: parsed.error };
    }

    this._status = 'starting';
    this.ready = false;
    this._down = false;
    this.buffer = '';

    if (useNative) return this._startNative(parsed.vks);

    this._starting = new Promise((resolve) => {
      this._startResolve = resolve;

      let child;
      try {
        child = this.spawnImpl(this.nativeHost || this.powershell, this._buildArgs(parsed.vks), {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe']
        });
      } catch (error) {
        // spawn 同步抛错（例如 powershell 不存在）
        this._status = 'error';
        this._clearReadyTimer();
        this._startResolve = null;
        const message = '无法启动键位侦测助手: ' + error.message;
        this._call(this.onError, message);
        resolve({ ok: false, error: message });
        return;
      }

      this.child = child;
      child.stdin?.on('error', error => {
        if (this.child === child) this._fail('键位侦测助手通信失败: ' + error.message);
      });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => this._handleData(child, chunk));

      // stderr 只作为错误信息转发，不改变状态机：PowerShell 的警告很多
      if (child.stderr) {
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => {
          if (this.child !== child) return;
          const text = String(chunk).trim();
          if (text) this._call(this.onError, text.slice(0, 400));
        });
      }

      child.on('error', (error) => {
        if (this.child !== child) return;
        this._fail('键位侦测助手错误: ' + error.message);
      });

      child.on('exit', (code, signal) => {
        if (this.child !== child) return;
        this.child = null;
        this._closePipes(child);
        this._fail('键位侦测助手已退出（code=' + code + ', signal=' + signal + '）');
      });

      this._waitForReady();
    }).finally(() => {
      this._starting = null;
    });

    return this._starting;
  }

  _startNative(vkCodes) {
    const adapter = nativeInputBridge.createNativeKeyWatchAdapter({
      vkCodes,
      excludeVkCodes: this.excludeVkCodes,
      onDown: () => { if (this.nativeAdapter === adapter) this._handleDown(); },
      onUp: info => { if (this.nativeAdapter === adapter) this._handleUp(info); },
      onError: message => { if (this.nativeAdapter === adapter) this._fail(message); }
    });
    this.nativeAdapter = adapter;
    const starting = new Promise(resolve => { this._startResolve = resolve; }).finally(() => {
      if (this._starting === starting) this._starting = null;
    });
    this._starting = starting;
    this._waitForReady();
    adapter.start().then(result => {
      if (this.nativeAdapter !== adapter) return;
      if (result.ok) this._markReady();
      else this._fail(result.error);
    }).catch(error => {
      if (this.nativeAdapter === adapter) this._fail(error.message);
    });
    return starting;
  }

  _waitForReady() {
    this._readyTimer = setTimeout(() => {
      this._readyTimer = null;
      if (this._status === 'starting') {
        this._fail('键位侦测助手启动超时（' + this.readyTimeoutMs + 'ms 内未收到 READY）');
      }
    }, this.readyTimeoutMs);
  }

  stopNative() {
    const adapter = this.nativeAdapter;
    if (!adapter) return;
    this.nativeAdapter = null;
    this._starting = null;
    return adapter.stop();
  }

  /** 按行拼接 stdout；行不完整时留在 buffer 里等下一块数据。 */
  _handleData(child, chunk) {
    if (this.child !== child) return;
    if (this._status === 'stopped' || this._status === 'error') return;

    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) this._handleLine(line);
      if (this._status === 'stopped' || this._status === 'error') return;
    }

    // 助手协议逐行输出；异常情况下也不让缓冲无限增长
    if (this.buffer.length > 8192) this.buffer = this.buffer.slice(-8192);
  }

  /** 未知行一律忽略（PowerShell 欢迎信息、编码提示等）。 */
  _handleLine(line) {
    if (line === 'READY') {
      this._markReady();
      return;
    }

    if (line === 'DOWN') {
      this._handleDown();
      return;
    }

    if (line === 'UP' || line === 'UP TAINT') {
      this._handleUp({ tainted: line === 'UP TAINT' });
      return;
    }

    if (line.indexOf('ERROR') === 0) {
      const message = line.slice(5).trim() || '键位侦测助手报告错误';
      this._fail(message);
    }
  }

  _markReady() {
    if (this._status !== 'starting') return;
    this.ready = true;
    this._status = 'watching';
    this._clearReadyTimer();
    if (this.autoRestart && this._restartAttempts > 0) {
      if (this._healthyTimer) clearTimeout(this._healthyTimer);
      this._healthyTimer = setTimeout(() => {
        this._healthyTimer = null;
        if (this._status === 'watching') this._restartAttempts = 0;
      }, this.healthyResetMs);
      if (this._healthyTimer.unref) this._healthyTimer.unref();
    }
    this._resolveStart({ ok: true, error: '' });
  }

  _handleDown() {
    if (this._status !== 'watching' || this._down) return;
    this._down = true;
    this._call(this.onDown);
  }

  _handleUp(info) {
    if (this._status !== 'watching' || !this._down) return;
    this._down = false;
    this._call(this.onUp, info);
  }

  /**
   * 停止助手：关 stdin + SIGTERM，宽限期内没退就强制结束。
   * 停止后不再触发 onDown/onUp；可重复调用。
   * @returns {Promise<void>}
   */
  async stop() {
    this._gen = (this._gen || 0) + 1;
    const child = this.child;

    this._status = 'stopped';
    this.ready = false;
    this._down = false;
    this.buffer = '';
    this._clearReadyTimer();
    this._clearRestartTimers();
    this._restartAttempts = 0;
    this._resolveStart({ ok: false, error: '键位侦测助手已停止' });
    this.child = null;

    if (!child) return this.stopNative();

    // 先挂 exit 监听再发信号，避免子进程在二者之间退出导致白等宽限期
    const exited = new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (didExit) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        child.off('exit', onExit);
        resolve(didExit);
      };
      const onExit = () => finish(true);
      timer = setTimeout(() => finish(false), this.stopGraceMs);
      // 不 unref：stop() 的等待本身需要事件循环存续；子进程退出即清掉。
      child.once('exit', onExit);
    });

    this._cleanup(() => child.stdin?.end());
    this._cleanup(() => child.kill('SIGTERM'));

    if (!await exited) {
      this.onDiagnostic('key-watch-stop-timeout');
      this._cleanup(() => child.kill('SIGKILL'));
    }
    this._closePipes(child);
  }

  _closePipes(child) {
    for (const pipe of [child.stdin, child.stdout, child.stderr]) {
      this._cleanup(() => pipe?.destroy());
    }
  }

  /**
   * 换键：先校验新键，再用它重启助手。旧键在启动新助手前已停止。
   * 校验失败时不动当前正在运行的助手。
   * @param {string} accelerator
   * @returns {Promise<{ok:boolean, error:string}>}
   */
  async update(accelerator) {
    const parsed = parseAcceleratorToVk(accelerator);
    if (!parsed.ok) return { ok: false, error: parsed.error };

    await this.stop();
    this.accelerator = String(accelerator);
    this._status = 'idle';
    return this.start();
  }
}

const ALT_PEEK_VK_CODES = Object.freeze([0x12]);
const ALT_PEEK_EXCLUDE_VK_CODES = Object.freeze([
  0x01, 0x02, 0x04,
  0x11, 0x10, 0x5b, 0x5c, 0x09, 0x1b, 0x20, 0x0d, 0x08, 0x2e,
  0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2c, 0x2d,
  0xba, 0xbb, 0xbc, 0xbd, 0xbe, 0xbf, 0xc0, 0xdb, 0xdc, 0xdd, 0xde,
  ...Array.from({ length: 12 }, (_, i) => 0x70 + i),
  ...Array.from({ length: 10 }, (_, i) => 0x30 + i),
  ...Array.from({ length: 26 }, (_, i) => 0x41 + i)
]);

module.exports = {
  MODIFIER_VK,
  MAIN_KEY_VK,
  READY_TIMEOUT,
  STOP_GRACE,
  NATIVE_HOST_NAME,
  ALT_PEEK_VK_CODES,
  ALT_PEEK_EXCLUDE_VK_CODES,
  isAppNativeHost,
  findCsc,
  ensureNativeHost,
  parseAcceleratorToVk,
  resolveScriptPath,
  KeyWatchProbe
};
