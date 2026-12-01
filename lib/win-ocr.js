'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { compactCapture } = require('../src/text-spacing');

const WIN_OCR_ENGINE = 'windows-winrt-ocr';

function isInsideAsar(targetPath) {
  return /[\\/]app\.asar(?=[\\/]|$)/i.test(String(targetPath || ''));
}

function toUnpackedPath(targetPath) {
  return String(targetPath || '').replace(/([\\/])app\.asar(?=[\\/])/i, '$1app.asar.unpacked');
}

function resolveHelperScript(customPath, { resourcesPath = process.resourcesPath, baseDir = __dirname, existsSync = fs.existsSync } = {}) {
  const candidates = [];
  if (customPath) {
    if (isInsideAsar(customPath)) candidates.push(toUnpackedPath(customPath));
    else candidates.push(customPath);
  }
  const relative = path.join(baseDir, '..', 'assets', 'win-ocr-helper.ps1');
  if (isInsideAsar(relative)) {
    candidates.push(toUnpackedPath(relative));
  }
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'app.asar.unpacked', 'assets', 'win-ocr-helper.ps1'));
  }
  if (!isInsideAsar(relative)) {
    candidates.push(relative);
  }
  for (const candidate of candidates) {
    if (candidate && !isInsideAsar(candidate) && existsSync(candidate)) return candidate;
  }
  return '';
}

/**
 * Clean up common OCR formatting glitches (especially CJK/WinRT spacing & fullwidth dots around numbers)
 * while preserving deliberate line breaks and ASCII spacing.
 */
function postProcessOcrText(raw) {
  let text = compactCapture(String(raw || ''));
  if (!text) return '';
  // Use horizontal whitespace ([ \t]) only so line breaks are never collapsed across lines.
  text = text.replace(/(\d)[ \t]*[．｡][ \t]*(\d)/g, '$1.$2');
  text = text.replace(/^(\d{1,3})[ \t]*[．｡][ \t]*/gm, '$1. ');
  // Clean horizontal spaces around CJK fullwidth parentheses & inside ASCII punctuation pairs
  text = text.replace(/[ \t]+([（【《「『])/g, '$1');
  text = text.replace(/([（【《「『(\[])[ \t]+/g, '$1');
  text = text.replace(/[ \t]+([）】》」』)\]])/g, '$1');
  // Collapse accidental horizontal spaces before Chinese time units ("· 9 小时" -> "· 9小时")
  text = text.replace(/(\d)[ \t]+(小时|分钟|秒|天|周|个月|年)/g, '$1$2');
  return text.trim();
}

class WinOcrWorker {
  constructor(options = {}) {
    this.scriptPath = options.scriptPath || '';
    this.timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 12000;
    this.spawnFn = typeof options.spawn === 'function' ? options.spawn : spawn;
    this.child = null;
    this.readyPromise = null;
    this.pending = new Map();
    this.seq = 0;
    this.language = '';
    this.unavailable = options.forceAvailable ? false : process.platform !== 'win32';
  }

  _pendingCountFor(child) {
    let count = 0;
    for (const entry of this.pending.values()) {
      if (entry.child === child) count += 1;
    }
    return count;
  }

  _resetChild(child, reason = 'Windows OCR 已重置') {
    if (this.child === child) {
      this.child = null;
      this.readyPromise = null;
    }
    for (const [id, entry] of this.pending.entries()) {
      if (entry.child !== child) continue;
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new Error(reason));
    }
    if (child && child.exitCode === null) {
      try { child.stdin?.end?.('quit\n'); } catch {}
      try { child.kill(); } catch {}
    }
  }

  ensureStarted() {
    if (this.unavailable) return Promise.reject(new Error('Windows OCR 不可用'));
    if (this.readyPromise && this.child && this.child.exitCode === null) return this.readyPromise;
    const script = resolveHelperScript(this.scriptPath);
    if (!script) {
      this.unavailable = true;
      return Promise.reject(new Error('缺少 Windows OCR 组件'));
    }
    this.readyPromise = new Promise((resolve, reject) => {
      const child = this.spawnFn(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
      );
      child.unref?.();
      child.stdin?.unref?.();
      child.stderr?.unref?.();
      this.child = child;
      let childBuffer = '';
      let settled = false;
      const startTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this._resetChild(child, 'Windows OCR 启动超时');
          reject(new Error('Windows OCR 启动超时'));
        }
      }, 8000);
      if (startTimer.unref) startTimer.unref();

      const onLine = (line) => {
        if (this.child !== child) return;
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try { msg = JSON.parse(trimmed); } catch { return; }
        if (!settled && Object.prototype.hasOwnProperty.call(msg, 'ready')) {
          settled = true;
          clearTimeout(startTimer);
          if (this._pendingCountFor(child) === 0) child.stdout?.unref?.();
          if (msg.ready) {
            this.language = String(msg.language || 'zh-Hans-CN');
            resolve(this.language);
          } else {
            this.unavailable = true;
            this._resetChild(child, msg.error || 'Windows OCR 无可用语言包');
            reject(new Error(msg.error || 'Windows OCR 无可用语言包'));
          }
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          if (entry.child !== child) return;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.ok) entry.resolve(msg);
          else entry.reject(new Error(msg.error || 'Windows OCR 识别失败'));
        }
      };

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        childBuffer += chunk;
        let idx;
        while ((idx = childBuffer.indexOf('\n')) >= 0) {
          const line = childBuffer.slice(0, idx);
          childBuffer = childBuffer.slice(idx + 1);
          onLine(line);
        }
      });

      const failChild = (reason) => {
        clearTimeout(startTimer);
        if (!settled) {
          settled = true;
          reject(new Error(reason));
        }
        if (this.child === child) {
          this.child = null;
          this.readyPromise = null;
        }
        for (const [id, entry] of this.pending.entries()) {
          if (entry.child !== child) continue;
          clearTimeout(entry.timer);
          this.pending.delete(id);
          entry.reject(new Error(reason));
        }
      };

      child.once('error', (err) => failChild(err.message || 'Windows OCR 进程启动失败'));
      child.once('exit', (code) => failChild(`Windows OCR 进程已退出 (${code ?? 'null'})`));
    });
    return this.readyPromise;
  }

  async recognizeFile(filePath, langs = 'chi_sim+eng') {
    await this.ensureStarted();
    const child = this.child;
    if (!child || child.exitCode !== null) throw new Error('Windows OCR 未就绪');
    const id = `r${++this.seq}`;
    child.stdout?.ref?.();
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error('Windows OCR 识别超时'));
        this._resetChild(child, 'Windows OCR 进程响应超时，已重置');
      }, this.timeoutMs);
      this.pending.set(id, {
        child,
        resolve: (val) => { if (this._pendingCountFor(child) === 0) child.stdout?.unref?.(); resolve(val); },
        reject: (err) => { if (this._pendingCountFor(child) === 0) child.stdout?.unref?.(); reject(err); },
        timer
      });
      try {
        child.stdin.write(JSON.stringify({ id, path: path.resolve(filePath), langs: String(langs || '') }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        if (this._pendingCountFor(child) === 0) child.stdout?.unref?.();
        this._resetChild(child, err.message || 'Windows OCR 写入失败');
        reject(err);
      }
    });
    const text = postProcessOcrText(result.text || '');
    return {
      text,
      confidence: text ? 96 : 0,
      blocks: (Array.isArray(result.lines) ? result.lines : [])
        .map((line) => ({ text: postProcessOcrText(line), confidence: 96, bbox: null }))
        .filter((b) => b.text),
      engine: `${WIN_OCR_ENGINE}(${result.language || this.language})`,
      langs: result.language || this.language,
      cached: false
    };
  }

  async recognizeBuffer(buffer, langs = 'chi_sim+eng') {
    const tmpFile = path.join(os.tmpdir(), `suira-ocr-buf-${process.pid}-${crypto.randomBytes(6).toString('hex')}.png`);
    await fsp.writeFile(tmpFile, buffer);
    try {
      return await this.recognizeFile(tmpFile, langs);
    } finally {
      await fsp.rm(tmpFile, { force: true }).catch(() => {});
    }
  }

  kill() {
    const child = this.child;
    if (child) {
      this._resetChild(child, 'Windows OCR 已停止');
    } else {
      this.readyPromise = null;
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(new Error('Windows OCR 已停止'));
      }
    }
  }
}

module.exports = { WinOcrWorker, WIN_OCR_ENGINE, postProcessOcrText, resolveHelperScript };
