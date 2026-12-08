'use strict';

/**
 * 前台窗口查询客户端。
 *
 * Electron 不暴露「当前前台窗口」的 Win32 句柄，而「放回原处」必须在唤起
 * 面板前记录目标窗口。优先调用进程内 DLL，兼容路径通过 stdin/stdout
 * 与独立助手或 PowerShell 通信。
 */

const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const nativeInputBridge = require('./native-input-bridge');

const QUERY_TIMEOUT = 1200;
const STARTUP_GRACE = 4000;

function probeError(message, code) {
  return Object.assign(new Error(message), { code });
}

/**
 * 解析辅助脚本路径。
 *
 * 打包后脚本位于 asar 外部（build.asarUnpack），因此需要把
 * `app.asar/` 替换为 `app.asar.unpacked/`；PowerShell 无法读取 asar 内部文件。
 */
function resolveScriptPath() {
  const raw = path.join(__dirname, '..', 'assets', 'foreground-helper.ps1');
  const unpacked = raw.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
  if (unpacked !== raw && fs.existsSync(unpacked)) return unpacked;
  return raw;
}

class ForegroundProbe {
  constructor(options = {}) {
    const defaultScript = resolveScriptPath();
    this.scriptPath = options.scriptPath || defaultScript;
    this.host = options.host || 'powershell.exe';
    this.spawn = options.spawn || spawn;
    this.nativeHost = options.nativeHost || '';
    this.nativeHostReady = options.nativeHostReady || null;
    this.useNative = options.useNative !== false && !options.preferLegacy &&
      !options.host && !options.spawn && !options.nativeHost && path.resolve(this.scriptPath) === defaultScript;
    this.usingNative = false;
    this.nativeAdapter = null;
    this.child = null;
    this.ready = false;
    this.pending = [];
    this.buffer = '';
    this.starting = null;
    this.disposed = false;
    this.onWarn = options.onWarn || (() => {});
  }

  isAvailable() {
    return process.platform === 'win32' &&
      ((this.useNative && nativeInputBridge.isAvailable()) || fs.existsSync(this.scriptPath));
  }

  /**
   * 后端是否就绪。
   * 用于区分「顺手查询」和「为了查询专门拉起一个 80MB 的 PowerShell」：
   * 剪贴板来源标注这类可选的上下文信息不该付这个代价。
   */
  isReady() {
    return this.ready && (this.usingNative || Boolean(this.child));
  }

  /** 启动窗口查询后端（幂等）。 */
  async start() {
    if (this.disposed || !this.isAvailable()) return false;
    if (this.isReady()) return true;
    if (this.starting) return this.starting;

    const starting = (async () => {
      if (this.useNative && nativeInputBridge.isAvailable()) {
        const adapter = nativeInputBridge.createNativeForegroundAdapter();
        this.nativeAdapter = adapter;
        const ready = await adapter.start().catch(error => {
          if (this.nativeAdapter === adapter) this.onWarn('前台窗口 DLL 启动失败:', error);
          return false;
        });
        if (this.nativeAdapter !== adapter) return false;
        if (ready) {
          this.usingNative = true;
          this.ready = true;
          return true;
        }
        this.stopNative();
        if (!fs.existsSync(this.scriptPath)) return false;
      }
      if (this.nativeHostReady) {
        try {
          this.nativeHost = await this.nativeHostReady || '';
        } catch (error) {
          this.nativeHost = '';
          this.onWarn('前台窗口原生助手不可用:', error);
        }
      }
      if (this.disposed) return false;
      return new Promise((resolve) => {
        let settled = false;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          resolve(value);
        };

        let child;
        try {
          child = this.nativeHost ? this.spawn(this.nativeHost, [String(process.pid)], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }) : this.spawn(this.host, [
            '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
            '-File', this.scriptPath, '-ParentPid', String(process.pid)
          ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        } catch (error) {
          this.onWarn('无法启动前台窗口查询助手:', error);
          finish(false);
          return;
        }

        this.child = child;
        child.stdin.on('error', error => {
          if (this.child !== child) return;
          this.onWarn('前台窗口助手通信失败:', error);
          this.stopChild();
          finish(false);
        });
        child.stdout.setEncoding('utf8');
        // 所有回调都先确认"我还是当前那个 child"：stop() 之后旧进程的 exit
        // 是异步来的，如果不判身份，它会把刚拉起的新进程状态一起清掉。
        child.stdout.on('data', (chunk) => { if (this.child === child) this.handleData(chunk); });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => {
          if (this.child === child && String(chunk).trim()) this.onWarn('前台窗口助手输出了错误信息');
        });
        child.on('error', (error) => {
          if (this.child !== child) return;
          this.onWarn('前台窗口助手错误:', error);
          this.teardown();
          finish(false);
        });
        child.on('exit', () => {
          if (this.child !== child) return;
          const message = '前台窗口助手意外退出';
          this.onWarn(message, probeError(message, 'ERR_FOREGROUND_EXIT'));
          this.teardown();
          finish(false);
        });

        // stdin 会缓冲命令；启动完成即响应，无需固定睡 4 秒。
        this.send('ping', (result) => {
          this.ready = Boolean(result && result.ok);
          finish(this.ready);
        }, () => finish(false), STARTUP_GRACE);
      });
    })().finally(() => {
      if (this.starting === starting) this.starting = null;
    });

    this.starting = starting;
    return starting;
  }

  handleData(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      const waiter = this.pending.shift();
      if (!waiter) continue;
      clearTimeout(waiter.timer);
      let parsed = null;
      try {
        parsed = JSON.parse(line);
      } catch {
        const message = '前台窗口助手返回了无效数据';
        this.onWarn(message, probeError(message, 'ERR_FOREGROUND_PROTOCOL'));
      }
      waiter.resolve(parsed);
    }
  }

  send(command, resolve, reject, timeout = QUERY_TIMEOUT) {
    if (!this.child || !this.child.stdin.writable) {
      if (reject) reject(new Error('助手未运行'));
      else resolve(null);
      return;
    }
    const timer = setTimeout(() => {
      const index = this.pending.findIndex((entry) => entry.timer === timer);
      if (index >= 0) this.pending.splice(index, 1);
      const message = '前台窗口助手响应超时';
      this.onWarn(message, probeError(message, 'ETIMEDOUT'));
      resolve(null);
      // FIFO 协议超时后丢掉连接，不能把迟到的响应交给下一次请求。
      this.stopChild();
    }, timeout);
    this.pending.push({ resolve, timer });
    try {
      this.child.stdin.write(command + '\n');
    } catch (error) {
      clearTimeout(timer);
      const index = this.pending.findIndex((entry) => entry.timer === timer);
      if (index >= 0) this.pending.splice(index, 1);
      this.onWarn('前台窗口助手命令发送失败:', error);
      resolve(null);
      this.stopChild();
    }
  }

  /**
   * 查询当前前台窗口。
   * @returns {Promise<object|null>} 形如 {hwnd, pid, processName, processStartedAt, title}
   */
  async query(hwnd = '', point = null) {
    if (this.disposed || !this.isAvailable()) return null;
    const handle = String(hwnd);
    if (handle && !/^\d+$/.test(handle)) return null;
    if (point && (!Number.isSafeInteger(point.x) || !Number.isSafeInteger(point.y))) return null;

    const runOnce = async () => {
      if (!this.ready) {
        const ok = await this.start();
        if (!ok) return null;
      }
      if (this.usingNative) {
        // The DLL reserves HWND zero for an implicit foreground query.
        if (!point && /^0+$/.test(handle)) return null;
        return point ? this.nativeAdapter.queryAt(point) : this.nativeAdapter.query(hwnd);
      }
      return new Promise((resolve) => {
        this.send(point ? `at ${point.x} ${point.y}` : handle ? `get ${handle}` : 'get', (result) => {
          if (!result || result.ok !== true) { resolve(null); return; }
          resolve({
            hwnd: String(result.hwnd),
            pid: Number(result.pid),
            processName: String(result.processName || ''),
            processStartedAt: Number(result.processStartedAt) || 0,
            title: String(result.title || ''),
            elevated: Boolean(result.elevated),
            ...(result.bounds ? { bounds: result.bounds } : {}),
            ...(result.normalSize ? { normalSize: result.normalSize } : {})
          });
        });
      });
    };

    const wasReady = this.ready && Boolean(this.child);
    const first = await runOnce();
    if (first || !wasReady || this.disposed || this.child) return first;
    // Helper died unexpectedly mid-query: transparently relaunch once.
    return runOnce();
  }

  queryAt(point){return this.query('',point);}
  async placeOwnWindow(hwnd,rect,resize=false) {
    if(!/^\d+$/.test(String(hwnd))||![rect?.x,rect?.y].every(Number.isSafeInteger)||
      (resize&&![rect.width,rect.height].every(value=>Number.isSafeInteger(value)&&value>0)))return {ok:false,error:'无效窗口位置'};
    if(!this.ready&&!await this.start())return {ok:false,error:'窗口组件未就绪'};
    if(this.usingNative)return this.nativeAdapter.placeOwnWindow(hwnd,rect,resize);
    return new Promise(resolve=>this.send(`place ${hwnd} ${rect.x} ${rect.y} ${resize?rect.width:-1} ${resize?rect.height:-1}`,result=>resolve(result||{ok:false})));
  }
  async focusTo(target) {
    if(!this.ready&&!await this.start())return {ok:false,error:'助手未就绪'};
    if(this.usingNative)return this.nativeAdapter.focusTo(target);
    if(!this.nativeHost)return {ok:false,error:'原生窗口组件未就绪'};
    if(!/^\d+$/.test(String(target?.hwnd))||!Number.isSafeInteger(target?.pid)||!Number.isSafeInteger(target?.processStartedAt))return {ok:false,error:'目标无效'};
    return new Promise(resolve=>this.send(`focus ${target.hwnd} ${target.pid} ${target.processStartedAt}`,r=>resolve(r||{ok:false})));
  }

  async pasteTo(target, { stayInForeground = false } = {}) {
    if (!this.ready && !await this.start()) return { ok: false, error: '助手未就绪' };
    if (this.usingNative) return this.nativeAdapter.pasteTo(target, { stayInForeground });
    if (!this.nativeHost) return { ok: false, unsupported: true };
    if (!/^\d+$/.test(String(target?.hwnd)) || !Number.isSafeInteger(target?.pid) || !Number.isSafeInteger(target?.processStartedAt)) return { ok: false, error: '目标无效' };
    if (stayInForeground && !/^[1-9]\d*$/.test(String(target.focusHwnd))) return { ok: false, error: '原输入控件不可用' };
    const mode = stayInForeground ? ` ${target.focusHwnd}` : '';
    return new Promise(resolve => this.send(`paste ${target.hwnd} ${target.pid} ${target.processStartedAt} ${process.pid}${mode}`, result => resolve(result || { ok: false, error: '助手未响应' })));
  }

  teardown() {
    this.ready = false;
    this.child = null;
    this.buffer = '';
    for (const waiter of this.pending) {
      clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
    this.pending = [];
  }

  /**
   * 放掉常驻进程但保持可用：下次 query() 会重新拉起。
   *
   * 前台查询只在"唤起面板"那一刻需要，长时间没人用的时候没必要
   * 让一个 80MB 级别的常驻助手一直挂在后台。
   */
  stop() {
    if (this.nativeAdapter) {
      this.stopNative();
      this.starting = null;
      return;
    }
    if (this.starting) return;
    this.stopChild();
    this.ready = false;
  }

  dispose() {
    this.disposed = true;
    this.stopNative();
    this.stopChild();
  }

  stopNative() {
    this.nativeAdapter?.dispose();
    this.nativeAdapter = null;
    this.usingNative = false;
    this.ready = false;
  }

  stopChild() {
    const child = this.child;
    this.teardown();
    if (!child) return;
    // Terminate the ChildProcess handle, never look up a possibly reused PID.
    try { child.kill(); } catch (error) {
      this.onWarn('前台窗口助手未能立即退出:', error);
    } finally {
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
  }
}

module.exports = { ForegroundProbe, QUERY_TIMEOUT, resolveScriptPath };
