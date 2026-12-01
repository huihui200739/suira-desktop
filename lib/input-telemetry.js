'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const keyWatch = require('./key-watch');

function resolveSourcePath() {
  const raw = path.join(__dirname, '..', 'assets', 'input-hud-host.cs');
  const unpacked = raw.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
  if (unpacked !== raw && fs.existsSync(unpacked)) return unpacked;
  return raw;
}

class InputTelemetryWatcher {
  constructor(options = {}) {
    this.mode = options.mode === 'expander' ? 'expander' : 'hud';
    this.pollMs = Number(options.pollMs) || 20;
    this.skipKeys = Boolean(options.skipKeys);
    this.skipClicks = Boolean(options.skipClicks);
    this.readyTimeoutMs = Math.max(500, Number(options.readyTimeoutMs) || 5000);
    this.userDataDir = options.userDataDir || '';
    this.resolveHost = typeof options.resolveHost === 'function' ? options.resolveHost : null;
    this.spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;
    this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
    this.onError = typeof options.onError === 'function' ? options.onError : () => {};
    this.child = null;
    this.buffer = '';
    this.starting = false;
    this.startGen = 0;
    this._readySettle = null;
  }

  _detachChild(child) {
    if (!child) return;
    try { child.stdout?.removeAllListeners('data'); } catch {}
    try { child.removeAllListeners('error'); child.on('error', () => {}); } catch {}
    try { child.stdin?.removeAllListeners?.('error'); child.stdin?.on?.('error', () => {}); } catch {}
    try { child.removeAllListeners('exit'); } catch {}
    try { child.removeAllListeners('close'); } catch {}
  }

  _killChild(child) {
    if (!child) return;
    this._detachChild(child);
    try { child.stdin?.end('quit\n'); } catch {}
    setTimeout(() => {
      try { if (!child.killed) child.kill(); } catch {}
    }, 300);
  }

  async start() {
    if (this.child || this.starting || process.platform !== 'win32') return false;
    this.starting = true;
    const gen = ++this.startGen;
    try {
      let exePath = null;
      if (this.resolveHost) {
        exePath = await this.resolveHost();
      } else if (this.userDataDir) {
        const sourcePath = resolveSourcePath();
        const targetPath = path.join(this.userDataDir, 'native-hosts', 'input-hud-host.exe');
        exePath = await keyWatch.ensureNativeHost({ sourcePath, targetPath, onError: this.onError });
      }
      if (gen !== this.startGen || !exePath) return false;
      const args = ['-Mode', this.mode, '-PollMs', String(this.pollMs)];
      if (this.mode === 'hud' && this.skipKeys) args.push('-SkipKeys');
      if (this.mode === 'hud' && this.skipClicks) args.push('-SkipClicks');

      const child = this.spawnImpl(exePath, args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
      if (gen !== this.startGen) {
        this._killChild(child);
        return false;
      }
      this.child = child;
      this.buffer = '';
      child.stdout?.setEncoding?.('utf8');

      return await new Promise((resolve) => {
        let settled = false;
        const settle = (ok) => {
          if (settled) return;
          settled = true;
          clearTimeout(readyTimer);
          if (this._readySettle === settle) this._readySettle = null;
          if (!ok && this.child === child) {
            this.child = null;
            this.buffer = '';
            this._killChild(child);
          }
          resolve(ok);
        };
        this._readySettle = settle;
        const readyTimer = setTimeout(() => {
          this.onError('telemetry host ready timeout');
          settle(false);
        }, this.readyTimeoutMs);
        if (readyTimer.unref) readyTimer.unref();

        child.stdout?.on('data', (chunk) => {
          if (this.child !== child || gen !== this.startGen) return;
          this._handleChunk(chunk, child, gen, () => settle(true));
        });
        child.on('error', (err) => {
          if (this.child === child) {
            this.child = null;
            this.buffer = '';
          }
          this._detachChild(child);
          this.onError(err?.message || 'telemetry error');
          settle(false);
        });
        child.on('exit', () => {
          if (this.child === child) {
            this.child = null;
            this.buffer = '';
          }
          this._detachChild(child);
          settle(false);
        });
      });
    } catch (error) {
      this.onError(error?.message || 'telemetry start failed');
      return false;
    } finally {
      if (gen === this.startGen) this.starting = false;
    }
  }

  _handleChunk(chunk, child, gen, onReady) {
    if (this.child !== child || gen !== this.startGen) return;
    this.buffer += String(chunk || '');
    if (this.buffer.length > 16384) this.buffer = this.buffer.slice(-4096);
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() || '';
    for (const raw of lines) {
      if (this.child !== child || gen !== this.startGen) return;
      const line = raw.trim();
      if (!line) continue;
      if (line === 'READY') {
        if (typeof onReady === 'function') onReady();
        continue;
      }
      if (line.startsWith('CLICK ')) {
        const [, xs, ys] = line.split(' ');
        const x = Number(xs);
        const y = Number(ys);
        if (Number.isFinite(x) && Number.isFinite(y)) this.onEvent({ type: 'click', x, y, ts: Date.now() });
      } else if (line.startsWith('KEY ')) {
        const label = line.slice(4).trim();
        if (label) this.onEvent({ type: 'key', label, ts: Date.now() });
      } else if (line.startsWith('CHAR ')) {
        const rest = line.slice(5);
        const m = /^(\d+) (.)$/.exec(rest);
        if (m) {
          this.onEvent({ type: 'char', hwnd: m[1], ch: m[2], ts: Date.now() });
        } else if (rest.length === 1) {
          this.onEvent({ type: 'char', hwnd: '', ch: rest, ts: Date.now() });
        }
      } else if (line === 'BS') {
        this.onEvent({ type: 'bs', ts: Date.now() });
      } else if (line === 'RESET') {
        this.onEvent({ type: 'reset', ts: Date.now() });
      }
    }
  }

  stop() {
    this.startGen += 1;
    this.starting = false;
    const settle = this._readySettle;
    this._readySettle = null;
    const child = this.child;
    this.child = null;
    this.buffer = '';
    if (settle) settle(false);
    this._killChild(child);
  }
}

module.exports = { InputTelemetryWatcher };
