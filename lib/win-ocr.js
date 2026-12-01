'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { compactCapture } = require('../src/text-spacing');

const WIN_OCR_ENGINE = 'windows-winrt-ocr';

function resolveHelperScript(customPath) {
  if (customPath && fs.existsSync(customPath)) return customPath;
  const candidates = [
    path.join(__dirname, '..', 'assets', 'win-ocr-helper.ps1'),
    process.resourcesPath ? path.join(process.resourcesPath, 'app.asar.unpacked', 'assets', 'win-ocr-helper.ps1') : ''
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || '';
}

/**
 * Clean up common OCR formatting glitches (especially CJK/WinRT spacing & fullwidth dots around numbers)
 * while preserving deliberate line breaks and ASCII spacing.
 */
function postProcessOcrText(raw) {
  let text = compactCapture(String(raw || ''));
  if (!text) return '';
  // Normalize fullwidth decimal/list periods next to digits: "6 ． 2" / "6．2" -> "6.2", "2 ． 用" -> "2. 用"
  text = text.replace(/(\d)\s*[．｡]\s*(\d)/g, '$1.$2');
  text = text.replace(/^(\d{1,3})\s*[．｡]\s*/gm, '$1. ');
  // Clean spaces around CJK fullwidth parentheses & inside ASCII punctuation pairs
  text = text.replace(/\s+([（【《「『])/g, '$1');
  text = text.replace(/([（【《「『(\[])\s+/g, '$1');
  text = text.replace(/\s+([）】》」』)\]])/g, '$1');
  // Collapse accidental spaces around middle dot in Chinese UI metadata ("· 9 小时" -> "· 9小时")
  text = text.replace(/(\d)\s+(小时|分钟|秒|天|周|个月|年)/g, '$1$2');
  return text.trim();
}

class WinOcrWorker {
  constructor(options = {}) {
    this.scriptPath = options.scriptPath || '';
    this.timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 12000;
    this.child = null;
    this.readyPromise = null;
    this.buffer = '';
    this.pending = new Map();
    this.seq = 0;
    this.language = '';
    this.unavailable = process.platform !== 'win32';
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
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
      );
      child.unref();
      child.stdin?.unref?.();
      child.stderr?.unref?.();
      this.child = child;
      this.buffer = '';
      let settled = false;
      const startTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.kill();
          reject(new Error('Windows OCR 启动超时'));
        }
      }, 8000);
      if (startTimer.unref) startTimer.unref();

      const onLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try { msg = JSON.parse(trimmed); } catch { return; }
        if (!settled && Object.prototype.hasOwnProperty.call(msg, 'ready')) {
          settled = true;
          clearTimeout(startTimer);
          if (this.pending.size === 0) child.stdout?.unref?.();
          if (msg.ready) {
            this.language = String(msg.language || 'zh-Hans-CN');
            resolve(this.language);
          } else {
            this.unavailable = true;
            this.kill();
            reject(new Error(msg.error || 'Windows OCR 无可用语言包'));
          }
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.ok) entry.resolve(msg);
          else entry.reject(new Error(msg.error || 'Windows OCR 识别失败'));
        }
      };

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        this.buffer += chunk;
        let idx;
        while ((idx = this.buffer.indexOf('\n')) >= 0) {
          const line = this.buffer.slice(0, idx);
          this.buffer = this.buffer.slice(idx + 1);
          onLine(line);
        }
      });

      const failAll = (reason) => {
        clearTimeout(startTimer);
        if (!settled) {
          settled = true;
          reject(new Error(reason));
        }
        for (const [id, entry] of this.pending.entries()) {
          clearTimeout(entry.timer);
          entry.reject(new Error(reason));
          this.pending.delete(id);
        }
        if (this.child === child) {
          this.child = null;
          this.readyPromise = null;
        }
      };

      child.once('error', (err) => failAll(err.message || 'Windows OCR 进程启动失败'));
      child.once('exit', (code) => failAll(`Windows OCR 进程已退出 (${code ?? 'null'})`));
    });
    return this.readyPromise;
  }

  async recognizeFile(filePath) {
    await this.ensureStarted();
    if (!this.child || this.child.exitCode !== null) throw new Error('Windows OCR 未就绪');
    const id = `r${++this.seq}`;
    this.child.stdout?.ref?.();
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        if (this.pending.size === 0) this.child?.stdout?.unref?.();
        reject(new Error('Windows OCR 识别超时'));
      }, this.timeoutMs);
      if (timer.unref) timer.unref();
      this.pending.set(id, {
        resolve: (val) => { if (this.pending.size === 0) this.child?.stdout?.unref?.(); resolve(val); },
        reject: (err) => { if (this.pending.size === 0) this.child?.stdout?.unref?.(); reject(err); },
        timer
      });
      try {
        this.child.stdin.write(JSON.stringify({ id, path: path.resolve(filePath) }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        if (this.pending.size === 0) this.child?.stdout?.unref?.();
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

  async recognizeBuffer(buffer) {
    const tmpFile = path.join(os.tmpdir(), `suira-ocr-buf-${process.pid}-${crypto.randomBytes(6).toString('hex')}.png`);
    await fsp.writeFile(tmpFile, buffer);
    try {
      return await this.recognizeFile(tmpFile);
    } finally {
      await fsp.rm(tmpFile, { force: true }).catch(() => {});
    }
  }

  kill() {
    const child = this.child;
    this.child = null;
    this.readyPromise = null;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Windows OCR 已停止'));
      this.pending.delete(id);
    }
    if (child && child.exitCode === null) {
      try { child.stdin.end('quit\n'); } catch {}
      try { child.kill(); } catch {}
    }
  }
}

module.exports = { WinOcrWorker, WIN_OCR_ENGINE, postProcessOcrText };
