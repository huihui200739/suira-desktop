'use strict';

const { InputTelemetryWatcher } = require('./input-telemetry');
const { expandSnippetDetailed } = require('./snippets-scripts');
const { loadNativeUser32, sendExpansionKeys } = require('./native-key-sender');

const MAX_BUFFER = 48;

function defaultGetClipboardSequence() {
  if (process.platform !== 'win32') return 0;
  const native = loadNativeUser32();
  if (!native?.getClipboardSequenceNumber) return 0;
  try { return Number(native.getClipboardSequenceNumber()) || 0; } catch { return 0; }
}

class SnippetExpanderService {
  constructor(options = {}) {
    this.getSnippets = options.getSnippets || (() => []);
    this.isEnabled = options.isEnabled || (() => false);
    this.getForeground = options.getForeground || (() => null);
    this.resolveForeground = typeof options.resolveForeground === 'function' ? options.resolveForeground : null;
    this.isBlockedForeground = options.isBlockedForeground || (() => false);
    this.readClipboard = options.readClipboard || (async () => '');
    this.writeClipboard = options.writeClipboard || (async () => {});
    this.getClipboardSequence = typeof options.getClipboardSequence === 'function'
      ? options.getClipboardSequence
      : defaultGetClipboardSequence;
    this.sendKeys = typeof options.sendKeys === 'function' ? options.sendKeys : sendExpansionKeys;
    this.createWatcher = typeof options.createWatcher === 'function'
      ? options.createWatcher
      : (opts) => new InputTelemetryWatcher(opts);
    this.userDataDir = options.userDataDir || '';
    this.resolveHost = typeof options.resolveHost === 'function' ? options.resolveHost : null;
    this.onExpanded = options.onExpanded || (() => {});
    this.allowExpansion = options.allowExpansion || (() => true);
    this.watcher = null;
    this.buffer = '';
    this.bufferHwnd = '';
    this.busy = false;
  }

  async sync() {
    const snippets = this.getSnippets() || [];
    const want = Boolean(this.isEnabled()) && snippets.length > 0;
    if (!want) {
      this.stop();
      return false;
    }
    if (this.watcher) return true;
    this.buffer = '';
    this.bufferHwnd = '';
    const watcher = this.createWatcher({
      mode: 'expander',
      pollMs: 18,
      userDataDir: this.userDataDir,
      resolveHost: this.resolveHost,
      onEvent: (ev) => this._onEvent(ev)
    });
    this.watcher = watcher;
    const ok = await watcher.start();
    if (!ok) {
      if (this.watcher === watcher) {
        this.watcher = null;
        this.buffer = '';
        this.bufferHwnd = '';
      }
      watcher.stop();
    } else if (this.watcher !== watcher) {
      watcher.stop();
      return false;
    }
    return ok;
  }

  stop() {
    if (this.watcher) {
      const w = this.watcher;
      this.watcher = null;
      w.stop();
    }
    this.buffer = '';
    this.bufferHwnd = '';
  }

  async _onEvent(ev) {
    if (this.busy || !ev) return;
    if (ev.type === 'reset') {
      this.buffer = '';
      this.bufferHwnd = '';
      return;
    }
    if (ev.type === 'bs') {
      this.buffer = this.buffer.slice(0, -1);
      if (!this.buffer) this.bufferHwnd = '';
      return;
    }
    if (ev.type !== 'char' || !ev.ch) return;
    const evHwnd = ev.hwnd ? String(ev.hwnd) : String(this.getForeground()?.hwnd || '');
    if (!evHwnd) {
      this.buffer = '';
      this.bufferHwnd = '';
      return;
    }
    if (this.bufferHwnd && this.bufferHwnd !== evHwnd) {
      this.buffer = '';
    }
    this.bufferHwnd = evHwnd;
    this.buffer = (this.buffer + ev.ch).slice(-MAX_BUFFER);

    const snippets = this.getSnippets() || [];
    if (!snippets.length) return;
    const hit = snippets.find(s => s?.trigger && this.buffer.endsWith(s.trigger));
    if (!hit) return;

    const targetHwnd = this.bufferHwnd;
    this.buffer = '';
    this.bufferHwnd = '';

    this.busy = true;
    let previousClip = '';
    let expandedText = '';
    let wroteClip = false;
    let seqAfterWrite = 0;
    try {
      const fgNow = this.getForeground();
      if (!fgNow || String(fgNow.hwnd) !== targetHwnd) return;
      const resolvedFg = this.resolveForeground ? await this.resolveForeground(fgNow) : fgNow;
      if (!resolvedFg || String(resolvedFg.hwnd || fgNow.hwnd) !== targetHwnd) return;
      if (await this.isBlockedForeground(resolvedFg)) return;

      // Re-verify foreground right before reading/writing clipboard so there is no async window
      // where the user could copy new text between reading previousClip and overwriting it.
      const recheckFg = this.getForeground();
      if (!recheckFg || String(recheckFg.hwnd) !== targetHwnd) return;
      const resolvedRecheck = this.resolveForeground ? await this.resolveForeground(recheckFg) : recheckFg;
      if (!resolvedRecheck || await this.isBlockedForeground(resolvedRecheck)) return;
      if (!await this.allowExpansion()) return;

      previousClip = String(await this.readClipboard() || '');
      // Synchronously verify foreground window is still the target after clipboard read
      // (clipboard read may retry asynchronously on empty/busy clipboard) before overwriting it.
      const fgBeforeWrite = this.getForeground();
      if (!fgBeforeWrite || String(fgBeforeWrite.hwnd) !== targetHwnd) return;
      const { text, cursorBack } = expandSnippetDetailed(hit.body, { clipboard: previousClip });
      expandedText = text;

      await this.writeClipboard(text);
      wroteClip = true;
      seqAfterWrite = Number(this.getClipboardSequence()) || 0;
      const sent = await this.sendKeys(hit.trigger.length, cursorBack, targetHwnd);
      if (sent) this.onExpanded(hit);
    } finally {
      if (wroteClip) {
        setTimeout(async () => {
          try {
            // Only restore previous clipboard when Windows sequence number proves we still own it.
            // If sequence number is unavailable (0), skip restore rather than risking clobbering user copies.
            if (seqAfterWrite > 0 && Number(this.getClipboardSequence()) === seqAfterWrite) {
              await this.writeClipboard(previousClip);
            }
          } catch {}
          this.busy = false;
        }, 220);
      } else {
        this.busy = false;
      }
    }
  }
}

module.exports = { SnippetExpanderService, sendExpansionKeys };
