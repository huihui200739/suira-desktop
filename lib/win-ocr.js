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

function isCjkChar(ch) {
  return /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/.test(String(ch || ''));
}

/**
 * Apply OCR text normalization while preserving a character-level index map from each output
 * character back to the original index in rawText, keeping word/symbol bounding boxes aligned.
 */
function normalizeTextWithMap(rawText) {
  const raw = String(rawText || '');
  let chars = Array.from({ length: raw.length }, (_, idx) => ({ ch: raw[idx], orig: idx }));
  if (!chars.length) return { text: '', map: [] };

  const applyRegex = (regex, buildReplacement) => {
    const str = chars.map((c) => c.ch).join('');
    regex.lastIndex = 0;
    let m;
    let cursor = 0;
    const next = [];
    let changed = false;
    while ((m = regex.exec(str)) !== null) {
      if (m[0].length === 0) { regex.lastIndex += 1; continue; }
      changed = true;
      for (let i = cursor; i < m.index; i++) next.push(chars[i]);
      const repl = buildReplacement(m, chars);
      for (const item of repl) next.push(item);
      cursor = m.index + m[0].length;
    }
    if (!changed) return;
    for (let i = cursor; i < chars.length; i++) next.push(chars[i]);
    chars = next;
  };

  // Normalize fullwidth decimal/IP periods between digits ("192 ． 168" -> "192.168")
  applyRegex(/(\d)[ \t]*[．｡][ \t]*(?=\d)/g, (m, arr) => {
    const dotIdx = m.index + m[0].search(/[．｡]/);
    return [arr[m.index], { ch: '.', orig: arr[dotIdx].orig }];
  });
  // Normalize list numbering period at start of line ("2 ． 用" -> "2. 用")
  applyRegex(/^(\d{1,3})[ \t]*[．｡][ \t]*/gm, (m, arr) => {
    const out = [];
    for (let i = 0; i < m[1].length; i++) out.push(arr[m.index + i]);
    const dotIdx = m.index + m[0].search(/[．｡]/);
    out.push({ ch: '.', orig: arr[dotIdx].orig });
    out.push({ ch: ' ', orig: arr[dotIdx].orig });
    return out;
  });
  // Strip spaces between adjacent CJK chars (matching compactCapture)
  applyRegex(/([\u3000-\u303f\u4e00-\u9fff\uff00-\uffef])[ \t]+(?=[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef])/g, (m, arr) => [arr[m.index]]);
  // Clean horizontal spaces around CJK/ASCII parentheses, CJK punctuation, and inside quotes next to CJK
  applyRegex(/[ \t]+([（【《「『，。！？；：、])/g, (m, arr) => [arr[m.index + m[0].length - 1]]);
  applyRegex(/([（【《「『(\[])[ \t]+/g, (m, arr) => [arr[m.index]]);
  applyRegex(/[ \t]+([）】》」』)\]])/g, (m, arr) => [arr[m.index + m[0].length - 1]]);
  applyRegex(/([“"'])[ \t]+(?=[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef])/g, (m, arr) => [arr[m.index]]);
  applyRegex(/([\u3000-\u303f\u4e00-\u9fff\uff00-\uffef])[ \t]+([”"'])/g, (m, arr) => [arr[m.index], arr[m.index + m[0].length - 1]]);
  applyRegex(/(\d)[ \t]+(小时|分钟|秒|天|周|个月|年)/g, (m, arr) => {
    const out = [arr[m.index]];
    const unitStart = m.index + m[0].length - m[2].length;
    for (let i = 0; i < m[2].length; i++) out.push(arr[unitStart + i]);
    return out;
  });

  // On Latin-dominant lines without CJK ideographs (common when WinRT zh-Hans-CN reads English),
  // repair fullwidth punctuation, split-stroke "I", and obvious 0/O confusions inside English words.
  const fullStr = chars.map((c) => c.ch).join('');
  const latinCount = (fullStr.match(/[A-Za-z]/g) || []).length;
  const hanCount = (fullStr.match(/[\u3400-\u4e27\u4e29-\u9fff]/g) || []).length;
  if (latinCount >= 6 && hanCount === 0) {
    const fwMap = { '，': ',', '％': '%', '；': ';', '：': ':', '！': '!', '？': '?' };
    applyRegex(/[，％；：！？]/g, (m, arr) => [{ ch: fwMap[m[0]], orig: arr[m.index].orig }]);
    applyRegex(/(?<=[A-Za-z])—(?=[A-Za-z])/g, (m, arr) => [{ ch: '-', orig: arr[m.index].orig }]);
    applyRegex(/(^|[ \t])[丨|](?=[ \t]+[a-z]{2,}\b)/g, (m, arr) => {
      const out = [];
      if (m[1]) out.push(arr[m.index]);
      const barIdx = m.index + m[1].length;
      out.push({ ch: 'I', orig: arr[barIdx].orig });
      return out;
    });
    // Conservative 0 -> o inside English words (never touches hex hashes or numeric tokens like v2.0 / 0x10).
    applyRegex(/\b([A-Za-z]{1,6})0([a-z]{1,8})\b/g, (m, arr) => {
      const word = m[0];
      if (/^0x/i.test(word) || /^[0-9a-f]{6,}$/i.test(word)) return arr.slice(m.index, m.index + word.length);
      const out = arr.slice(m.index, m.index + word.length).map((c) => ({ ...c }));
      out[m[1].length].ch = 'o';
      return out;
    });
    applyRegex(/\b0(f|r|n)\b/g, (m, arr) => [{ ch: 'o', orig: arr[m.index].orig }, arr[m.index + 1]]);
    applyRegex(/\b([a-z]{2,})0\b/g, (m, arr) => {
      const out = arr.slice(m.index, m.index + m[0].length).map((c) => ({ ...c }));
      out[out.length - 1].ch = 'o';
      return out;
    });
    // Repair stray uppercase O in common lowercase English words (tO, dO, intO, fOr, befOre, COntext).
    applyRegex(/\b(t|d|int|f|bef)O([a-z]*)\b/g, (m, arr) => {
      const out = arr.slice(m.index, m.index + m[0].length).map((c) => ({ ...c }));
      out[m[1].length].ch = 'o';
      return out;
    });
    applyRegex(/\b(YO)(u)\b/g, (m, arr) => [
      { ch: 'y', orig: arr[m.index].orig },
      { ch: 'o', orig: arr[m.index + 1].orig },
      arr[m.index + 2]
    ]);
    applyRegex(/\b([A-Z])O([a-z]{2,})\b/g, (m, arr) => {
      const out = arr.slice(m.index, m.index + m[0].length).map((c) => ({ ...c }));
      out[1].ch = 'o';
      return out;
    });
  }

  // Trim leading/trailing whitespace
  let start = 0;
  let end = chars.length;
  while (start < end && /\s/.test(chars[start].ch)) start++;
  while (end > start && /\s/.test(chars[end - 1].ch)) end--;
  const trimmed = chars.slice(start, end);
  return {
    text: trimmed.map((c) => c.ch).join(''),
    map: trimmed.map((c) => c.orig)
  };
}

function projectTokensToNormalized(tokens, origMap, normalizedText = '') {
  if (!tokens.length || !origMap.length) return [];
  const projected = [];
  for (const tok of tokens) {
    let newStart = -1;
    let newEnd = -1;
    for (let k = 0; k < origMap.length; k++) {
      const origIdx = origMap[k];
      if (origIdx >= tok.start && origIdx < tok.end) {
        if (newStart < 0) newStart = k;
        newEnd = k + 1;
      }
    }
    if (newStart >= 0 && newEnd > newStart) {
      const sliced = normalizedText ? normalizedText.slice(newStart, newEnd) : tok.text;
      projected.push({
        start: newStart,
        end: newEnd,
        x: tok.x,
        y: tok.y,
        w: tok.w,
        h: tok.h,
        ...(tok.text ? { text: sliced } : {})
      });
    }
  }
  return projected;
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
  // Clean horizontal spaces around CJK fullwidth parentheses, punctuation & quotes adjacent to CJK
  text = text.replace(/[ \t]+([（【《「『，。！？；：、])/g, '$1');
  text = text.replace(/([（【《「『(\[])[ \t]+/g, '$1');
  text = text.replace(/[ \t]+([）】》」』)\]])/g, '$1');
  text = text.replace(/([“"'])[ \t]+(?=[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef])/g, '$1');
  text = text.replace(/([\u3000-\u303f\u4e00-\u9fff\uff00-\uffef])[ \t]+([”"'])/g, '$1$2');
  // Collapse accidental horizontal spaces before Chinese time units ("· 9 小时" -> "· 9小时")
  text = text.replace(/(\d)[ \t]+(小时|分钟|秒|天|周|个月|年)/g, '$1$2');
  return text.trim();
}

class WinOcrWorker {
  constructor(options = {}) {
    this.scriptPath = options.scriptPath || '';
    this.timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 12000;
    this.useNativeDll = options.useNativeDll !== false &&
      ![options.spawn, options.writeFile, options.rm].some((option) => typeof option === 'function');
    this.nativePending = new Set();
    this.spawnFn = typeof options.spawn === 'function' ? options.spawn : spawn;
    this.writeFileFn = typeof options.writeFile === 'function' ? options.writeFile : (target, data) => fsp.writeFile(target, data);
    this.rmFn = typeof options.rm === 'function' ? options.rm : (target, opts) => fsp.rm(target, opts);
    this.cleanupRetries = Number.isInteger(options.cleanupRetries) && options.cleanupRetries >= 0 ? options.cleanupRetries : 4;
    this.cleanupRetryDelayMs = Number.isFinite(options.cleanupRetryDelayMs) && options.cleanupRetryDelayMs >= 0 ? options.cleanupRetryDelayMs : 80;
    this.onDiagnostic = typeof options.onDiagnostic === 'function' ? options.onDiagnostic : null;
    this.child = null;
    this.readyPromise = null;
    this.pending = new Map();
    this.pendingCleanupDirs = new Set();
    this._inFlightCleanups = new Map();
    this.lastCleanupError = null;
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

  _cleanupTempPath(targetPath) {
    if (!targetPath) return Promise.resolve(true);
    if (this._inFlightCleanups.has(targetPath)) {
      return this._inFlightCleanups.get(targetPath);
    }
    this.pendingCleanupDirs.add(targetPath);
    const task = (async () => {
      let lastError = null;
      for (let attempt = 0; attempt <= this.cleanupRetries; attempt++) {
        try {
          await this.rmFn(targetPath, { recursive: true, force: true });
          this.pendingCleanupDirs.delete(targetPath);
          if (this.lastCleanupError?.dir === targetPath) this.lastCleanupError = null;
          return true;
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            this.pendingCleanupDirs.delete(targetPath);
            if (this.lastCleanupError?.dir === targetPath) this.lastCleanupError = null;
            return true;
          }
          lastError = err;
          const transient = !err?.code || ['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES'].includes(err.code);
          if (!transient || attempt === this.cleanupRetries) break;
          await new Promise((resolve) => {
            const t = setTimeout(resolve, this.cleanupRetryDelayMs * (attempt + 1));
            if (t.unref) t.unref();
          });
        }
      }
      this.lastCleanupError = { dir: targetPath, error: lastError };
      try { this.onDiagnostic?.('win-ocr-cleanup', lastError, { dir: targetPath }); } catch {}
      return false;
    })().finally(() => {
      if (this._inFlightCleanups.get(targetPath) === task) {
        this._inFlightCleanups.delete(targetPath);
      }
    });
    this._inFlightCleanups.set(targetPath, task);
    return task;
  }

  _cleanupTempDir(dir) {
    return this._cleanupTempPath(dir);
  }

  _retryLeftoverCleanupDirs() {
    for (const targetPath of [...this.pendingCleanupDirs]) {
      if (this.child?.__suiraTempDir === targetPath) continue;
      if (this._inFlightCleanups.has(targetPath)) continue;
      void this._cleanupTempPath(targetPath);
    }
  }

  _resetChild(child, reason = 'Windows OCR 已重置', { graceful = false } = {}) {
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
      if (graceful && child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
        try { child.stdin.end('quit\n'); } catch {}
      } else {
        try { child.stdin?.destroy?.(); } catch {}
      }
      try { child.kill(); } catch {}
    } else if (child?.__suiraTempDir && !child.__suiraCleanupStarted) {
      child.__suiraCleanupStarted = true;
      const dir = child.__suiraTempDir;
      void this._cleanupTempDir(dir).then((ok) => {
        if (ok && child.__suiraTempDir === dir) child.__suiraTempDir = '';
        child.__suiraCleanupStarted = false;
      });
    }
  }

  _disableNative(error) {
    this.useNativeDll = false;
    if (error) {
      try { this.onDiagnostic?.('win-ocr-native', error); } catch {}
    }
  }

  _loadNative() {
    if (this.unavailable || !this.useNativeDll) return null;
    try {
      const adapter = require('./win-ocr-native');
      const engine = adapter.loadWinOcrNative();
      return engine ? { adapter, engine } : null;
    } catch (error) {
      this._disableNative(error);
      return null;
    }
  }

  _runNative(operation) {
    const native = this._loadNative();
    if (!native) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const stop = (reason) => {
        clearTimeout(timer);
        this.nativePending.delete(stop);
        reject(new Error(reason));
      };
      const timer = setTimeout(() => stop('Windows OCR 识别超时'), this.timeoutMs);
      this.nativePending.add(stop);
      operation(native.engine, native.adapter).then((result) => {
        if (this.nativePending.has(stop)) resolve(result);
      }, (error) => {
        if (!this.nativePending.has(stop)) return;
        if (error?.code === native.adapter.UNAVAILABLE) {
          this._disableNative(error);
          resolve(null);
        } else {
          reject(error);
        }
      }).finally(() => {
        clearTimeout(timer);
        this.nativePending.delete(stop);
      });
    });
  }

  async ensureStarted() {
    const language = await this._runNative(async (engine, adapter) => {
      const languages = await engine.listLanguages();
      if (!languages.length) {
        throw Object.assign(new Error('Windows OCR 无可用语言包'), { code: adapter.UNAVAILABLE });
      }
      return adapter.selectLanguage(languages, '') || languages[0];
    });
    if (language) {
      this.language = language;
      return language;
    }
    return this._ensureHelperStarted();
  }

  _ensureHelperStarted() {
    if (this.unavailable) return Promise.reject(new Error('Windows OCR 不可用'));
    this._retryLeftoverCleanupDirs();
    if (this.readyPromise && this.child && this.child.exitCode === null) return this.readyPromise;
    const script = resolveHelperScript(this.scriptPath);
    if (!script) {
      this.unavailable = true;
      return Promise.reject(new Error('缺少 Windows OCR 组件'));
    }
    this.readyPromise = new Promise((resolve, reject) => {
      const childTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-winocr-'));
      let child;
      try {
        child = this.spawnFn(
          'powershell.exe',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script],
          {
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, SUIRA_OCR_TMPDIR: childTempDir }
          }
        );
      } catch (err) {
        void this._cleanupTempDir(childTempDir);
        this.readyPromise = null;
        reject(err);
        return;
      }
      child.__suiraTempDir = childTempDir;
      child.__suiraCleanupStarted = false;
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

      const failChild = (reason, { cleanupDir = false } = {}) => {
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
        if (cleanupDir && child.__suiraTempDir && !child.__suiraCleanupStarted) {
          child.__suiraCleanupStarted = true;
          const dir = child.__suiraTempDir;
          void this._cleanupTempDir(dir).then((ok) => {
            if (ok && child.__suiraTempDir === dir) child.__suiraTempDir = '';
            child.__suiraCleanupStarted = false;
          });
        }
      };

      // Attach stream error listeners immediately before any write so async EPIPE never becomes an uncaught exception.
      child.stdin?.on?.('error', (err) => {
        failChild(err?.message || 'Windows OCR 输入管道已断开');
        this._resetChild(child, err?.message || 'Windows OCR 输入管道已断开');
      });
      child.stdout?.on?.('error', (err) => {
        failChild(err?.message || 'Windows OCR 输出管道已断开');
        this._resetChild(child, err?.message || 'Windows OCR 输出管道已断开');
      });
      child.stderr?.on?.('error', () => {});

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

      child.once('error', (err) => failChild(err.message || 'Windows OCR 进程启动失败', { cleanupDir: true }));
      child.once('exit', (code) => failChild(`Windows OCR 进程已退出 (${code ?? 'null'})`, { cleanupDir: true }));
    });
    return this.readyPromise;
  }

  async recognizeFile(filePath, langs = 'chi_sim+eng') {
    const result = await this._runNative(async (engine, adapter) => {
      const buffer = await fsp.readFile(filePath);
      return adapter.isPngBuffer(buffer) ? engine.recognizeBuffer(buffer, langs) : null;
    });
    if (result) return this._formatNativeResult(result);
    return this._recognizeHelperFile(filePath, langs);
  }

  async _recognizeHelperFile(filePath, langs) {
    await this._ensureHelperStarted();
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
        if (!child.stdin || child.stdin.destroyed || child.stdin.writableEnded) {
          throw new Error('Windows OCR 输入管道不可用');
        }
        child.stdin.write(JSON.stringify({ id, path: path.resolve(filePath), langs: String(langs || '') }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        if (this._pendingCountFor(child) === 0) child.stdout?.unref?.();
        this._resetChild(child, err.message || 'Windows OCR 写入失败');
        reject(err);
      }
    });
    return this._formatResult(result);
  }

  _formatNativeResult(result) {
    this.language = result.language;
    return this._formatResult(result);
  }

  _formatResult(result) {
    const boxes = (Array.isArray(result.boxes) ? result.boxes : [])
      .map((b) => {
        const bx = Number(b?.x) || 0;
        const by = Number(b?.y) || 0;
        const bw = Number(b?.w) || 0;
        const bh = Number(b?.h) || 0;
        if (bw <= 0 || bh <= 0) return null;
        const rawWords = (Array.isArray(b?.words) ? b.words : [])
          .map((word) => ({
            text: String(word?.text || '').trim(),
            x: Number(word?.x),
            y: Number(word?.y),
            w: Number(word?.w),
            h: Number(word?.h)
          }))
          .filter((word) => word.text && [word.x, word.y, word.w, word.h].every(Number.isFinite) && word.w > 0 && word.h > 0);
        if (rawWords.length) {
          const imgW = Number(result.width) > 0 ? Number(result.width) : 0;
          const imgH = Number(result.height) > 0 ? Number(result.height) : 0;
          const aspect = imgW && imgH ? (imgH / imgW) : 0;
          const maxWordH = Math.max(...rawWords.map((w) => w.h));
          const tallHeights = rawWords.map((w) => w.h).filter((h) => h >= maxWordH * 0.55).sort((a, b) => a - b);
          const lineH = tallHeights.length ? tallHeights[tallHeights.length >> 1] : maxWordH;
          const charWidths = rawWords
            .filter((w) => /[A-Za-z0-9]/.test(w.text) && w.text.length >= 2)
            .map((w) => w.w / w.text.length)
            .sort((a, b) => a - b);
          const avgCharW = charWidths.length ? charWidths[charWidths.length >> 1] : 0;
          // Express line height in normalized X-units so gap thresholds stay aspect-ratio invariant.
          const lineHInX = aspect ? (lineH * aspect) : (avgCharW ? avgCharW * 1.65 : lineH);
          let rawText = '';
          const rawTokens = [];
          let prevRight = null;
          for (const word of rawWords) {
            if (rawText) {
              const lastCh = rawText[rawText.length - 1];
              const firstCh = word.text[0];
              const gap = prevRight !== null ? (word.x - prevRight) : Infinity;
              const tightPunct = gap <= lineHInX * 0.22 && (
                /^[@._:/=-]$/.test(firstCh) ||
                /^[@._:/=-]$/.test(lastCh) ||
                /^[,.;:!?%％)\]｝）】》」』，。；：！？'’"]$/.test(firstCh) ||
                /^[(\[｛（【《「『'"“‘]$/.test(lastCh)
              );
              // WinRT zh-Hans-CN often splits a single English word into adjacent fragments with tiny kerning gap.
              const tightIntraLatin = gap <= lineHInX * 0.18 && /[A-Za-z0-9'’]/.test(lastCh) && /[A-Za-z0-9'’]/.test(firstCh);
              if (!tightPunct && !tightIntraLatin && !(isCjkChar(lastCh) && isCjkChar(firstCh))) {
                rawText += ' ';
              }
            }
            const start = rawText.length;
            rawText += word.text;
            const end = rawText.length;
            rawTokens.push({ start, end, x: word.x, y: word.y, w: word.w, h: word.h, text: word.text });
            prevRight = word.x + word.w;
          }
          const normalized = normalizeTextWithMap(rawText);
          if (normalized.text) {
            const words = projectTokensToNormalized(rawTokens, normalized.map, normalized.text);
            return { text: normalized.text, x: bx, y: by, w: bw, h: bh, ...(words.length ? { words } : {}) };
          }
        }
        const cleanText = postProcessOcrText(b?.text || '');
        if (!cleanText) return null;
        return { text: cleanText, x: bx, y: by, w: bw, h: bh };
      })
      .filter(Boolean);
    const text = boxes.length ? boxes.map((b) => b.text).join('\n') : postProcessOcrText(result.text || '');
    return {
      text,
      confidence: text ? 96 : 0,
      boxes,
      blocks: (Array.isArray(result.lines) ? result.lines : [])
        .map((line, i) => ({ text: boxes[i]?.text || postProcessOcrText(line), confidence: 96, bbox: boxes[i] || null }))
        .filter((b) => b.text),
      engine: `${WIN_OCR_ENGINE}(${result.language || this.language})`,
      langs: result.language || this.language,
      cached: false
    };
  }

  async recognizeBuffer(buffer, langs = 'chi_sim+eng') {
    const result = await this._runNative(async (engine, adapter) => (
      adapter.isPngBuffer(buffer) ? engine.recognizeBuffer(buffer, langs) : null
    ));
    if (result) return this._formatNativeResult(result);
    const tmpFile = path.join(os.tmpdir(), `suira-ocr-buf-${process.pid}-${crypto.randomBytes(6).toString('hex')}.png`);
    try {
      await this.writeFileFn(tmpFile, buffer);
      return await this._recognizeHelperFile(tmpFile, langs);
    } finally {
      await this._cleanupTempPath(tmpFile);
    }
  }

  kill() {
    for (const stop of this.nativePending) stop('Windows OCR 已停止');
    const child = this.child;
    if (child) {
      this._resetChild(child, 'Windows OCR 已停止', { graceful: true });
    } else {
      this.readyPromise = null;
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(new Error('Windows OCR 已停止'));
      }
    }
    this._retryLeftoverCleanupDirs();
  }
}

module.exports = {
  WinOcrWorker,
  WIN_OCR_ENGINE,
  postProcessOcrText,
  resolveHelperScript,
  isCjkChar,
  normalizeTextWithMap,
  projectTokensToNormalized
};
