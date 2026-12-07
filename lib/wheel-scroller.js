'use strict';

const INPUT_MOUSE = 0;
const MOUSEEVENTF_WHEEL = 0x0800;
const WM_MOUSEWHEEL = 0x020A;
const DEFAULT_WHEEL_DELTA = -240;
const DEFAULT_INTERVAL_MS = 280;
const DEFAULT_MAX_STALL = 4;
const DEFAULT_MAX_FRAMES = 60;

let cachedWheelNative = undefined;

function loadWheelNative() {
  if (cachedWheelNative !== undefined) return cachedWheelNative;
  if (process.platform !== 'win32') {
    cachedWheelNative = null;
    return null;
  }
  try {
    const koffi = require('koffi');
    const user32 = koffi.load('user32.dll');
    const POINT = koffi.struct({ x: 'int32', y: 'int32' });
    const outFn = typeof koffi.out === 'function' ? koffi.out : (v) => v;
    cachedWheelNative = {
      sendInput: user32.func('__stdcall', 'SendInput', 'uint32', ['uint32', 'void *', 'int']),
      getCursorPos: user32.func('__stdcall', 'GetCursorPos', 'int', [outFn(koffi.pointer(POINT))]),
      windowFromPoint: user32.func('__stdcall', 'WindowFromPoint', 'uintptr_t', [POINT]),
      getRootWindow: user32.func('__stdcall', 'GetAncestor', 'uintptr_t', ['uintptr_t', 'uint32']),
      postMessage: user32.func('__stdcall', 'PostMessageW', 'int', ['uintptr_t', 'uint32', 'uintptr_t', 'intptr_t']),
      getWindowPid: user32.func('__stdcall', 'GetWindowThreadProcessId', 'uint32', ['uintptr_t', 'uint32 *']),
      isWindow: user32.func('__stdcall', 'IsWindow', 'int', ['uintptr_t'])
    };
    return cachedWheelNative;
  } catch {
    cachedWheelNative = null;
    return null;
  }
}

function mouseInputLayout(arch = process.arch) {
  const is32 = arch === 'ia32';
  return { stride: is32 ? 28 : 40, unionOffset: is32 ? 4 : 8 };
}

function buildWheelInputBuffer(wheelDelta = DEFAULT_WHEEL_DELTA, arch = process.arch) {
  const { stride, unionOffset } = mouseInputLayout(arch);
  const delta = Math.trunc(Number(wheelDelta) || DEFAULT_WHEEL_DELTA);
  const buffer = Buffer.alloc(stride);
  buffer.writeUInt32LE(INPUT_MOUSE, 0);
  buffer.writeInt32LE(0, unionOffset); // dx
  buffer.writeInt32LE(0, unionOffset + 4); // dy
  buffer.writeInt32LE(delta, unionOffset + 8); // mouseData (signed wheel delta)
  buffer.writeUInt32LE(MOUSEEVENTF_WHEEL, unionOffset + 12); // dwFlags
  buffer.writeUInt32LE(0, unionOffset + 16); // time
  return { buffer, stride, delta };
}

function makeWheelWParam(wheelDelta = DEFAULT_WHEEL_DELTA) {
  const delta = Math.max(-32768, Math.min(32767, Math.trunc(Number(wheelDelta) || DEFAULT_WHEEL_DELTA)));
  return (((delta & 0xffff) << 16) >>> 0);
}

function makeScreenLParam(x, y) {
  const lx = Math.round(Number(x) || 0) & 0xffff;
  const ly = Math.round(Number(y) || 0) & 0xffff;
  // Signed 32-bit value for intptr_t LPARAM
  return ((ly << 16) | lx) | 0;
}

function parseHwnd(raw) {
  if (typeof raw === 'bigint') return raw > 0n ? raw : 0n;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return BigInt(Math.trunc(raw));
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const val = BigInt(raw.trim());
    return val > 0n ? val : 0n;
  }
  return 0n;
}

function isAllowedTargetHwnd(api, candidate, ownerPid, expectedPid, targetHwnd) {
  if (!candidate || candidate <= 0n) return false;
  if (api.isWindow && !api.isWindow(candidate)) return false;
  const expectedHwnd = parseHwnd(targetHwnd);
  if (expectedHwnd) {
    if (typeof api.getRootWindow === 'function') {
      if (parseHwnd(api.getRootWindow(candidate, 2)) !== expectedHwnd) return false;
    } else if (candidate !== expectedHwnd) {
      return false;
    }
  }
  if ((ownerPid || expectedPid) && typeof api.getWindowPid !== 'function') return false;
  if (ownerPid || expectedPid) {
    const pidBuf = Buffer.alloc(4);
    api.getWindowPid(candidate, pidBuf);
    const pid = pidBuf.readUInt32LE(0);
    if (!pid) return false;
    if (ownerPid && pid === ownerPid) return false;
    if (expectedPid && pid !== expectedPid) return false;
  }
  return true;
}

function isCursorOverTarget(api, rect, ownerPid, expectedPid, targetHwnd) {
  if (!api?.getCursorPos || !api.windowFromPoint || !rect || !expectedPid) return false;
  const cursor = { x: 0, y: 0 };
  if (!api.getCursorPos(cursor)) return false;
  if (cursor.x < rect.x || cursor.x > rect.x + rect.width ||
      cursor.y < rect.y || cursor.y > rect.y + rect.height) return false;
  const hit = parseHwnd(api.windowFromPoint(cursor));
  return isAllowedTargetHwnd(api, hit, ownerPid, expectedPid, targetHwnd);
}

/**
 * Sends a mouse wheel scroll pulse to the target capture region WITHOUT EVER moving
 * the user's physical mouse cursor (no SetCursorPos).
 *
 * Strategy:
 * 1. Primary (cursor-free): Resolve target HWND at (x, y) via WindowFromPoint and post
 *    WM_MOUSEWHEEL directly. Use explicit targetHwnd only when point hit-testing is unavailable.
 * 2. Fallback (only while the cursor is over the captured target window):
 *    SendInput(MOUSEEVENTF_WHEEL) without touching cursor position.
 */
function sendWheelPulse({
  x,
  y,
  wheelDelta = DEFAULT_WHEEL_DELTA,
  targetHwnd = null,
  targetPid = 0,
  captureRect = null,
  ownerPid = process.pid,
  preferSendInput = false,
  native,
  arch = process.arch
} = {}) {
  const api = native || loadWheelNative();
  if (!api) return false;
  try {
    const expectedPid = Number(targetPid) > 0 ? Math.trunc(Number(targetPid)) : 0;
    // SendInput uses the user's actual cursor, so confirm the window beneath it.
    if (preferSendInput && typeof api.sendInput === 'function' &&
        isCursorOverTarget(api, captureRect, ownerPid, expectedPid, targetHwnd)) {
      const { buffer, stride } = buildWheelInputBuffer(wheelDelta, arch);
      if ((Number(api.sendInput(1, buffer, stride)) || 0) === 1) return true;
    }

    // Primary cursor-free WM_MOUSEWHEEL path: never touches user's cursor!
    if (typeof api.postMessage === 'function') {
      let hwnd = 0n;
      const canHitTestPoint = Number.isFinite(x) && Number.isFinite(y) &&
        typeof api.windowFromPoint === 'function';
      if (canHitTestPoint) {
        const hit = parseHwnd(api.windowFromPoint({ x: Math.round(x), y: Math.round(y) }));
        if (isAllowedTargetHwnd(api, hit, ownerPid, expectedPid, targetHwnd)) hwnd = hit;
      } else {
        const fallbackHwnd = parseHwnd(targetHwnd);
        if (isAllowedTargetHwnd(api, fallbackHwnd, ownerPid, expectedPid, targetHwnd)) hwnd = fallbackHwnd;
      }
      if (hwnd > 0n) {
        const wParam = makeWheelWParam(wheelDelta);
        const lParam = makeScreenLParam(x, y);
        const posted = Boolean(api.postMessage(hwnd, WM_MOUSEWHEEL, wParam, lParam));
        if (posted) return true;
      }
    }

    // A failed PostMessage may fall back only while the target owns the cursor position.
    if (typeof api.sendInput === 'function' &&
        isCursorOverTarget(api, captureRect, ownerPid, expectedPid, targetHwnd)) {
      const { buffer, stride } = buildWheelInputBuffer(wheelDelta, arch);
      const sent = Number(api.sendInput(1, buffer, stride)) || 0;
      return sent === 1;
    }
    return false;
  } catch {
    return false;
  }
}

class AutoWheelScroller {
  constructor(options = {}) {
    this.point = options.point || null;
    this.targetHwnd = options.targetHwnd || null;
    this.targetPid = Number(options.targetPid) || 0;
    this.captureRect = options.captureRect || null;
    this.intervalMs = Math.max(80, Math.min(2000, Number(options.intervalMs) || DEFAULT_INTERVAL_MS));
    this.wheelDelta = Number.isFinite(options.wheelDelta) ? Math.trunc(options.wheelDelta) : DEFAULT_WHEEL_DELTA;
    this.maxStallPulses = Math.max(1, Math.floor(Number(options.maxStallPulses) || DEFAULT_MAX_STALL));
    this.maxFrames = Math.max(2, Math.floor(Number(options.maxFrames) || DEFAULT_MAX_FRAMES));
    this.sendPulse = typeof options.sendPulse === 'function' ? options.sendPulse : sendWheelPulse;
    this.canSendPulse = options.canSendPulse;
    this.shouldYield = typeof options.shouldYield === 'function' ? options.shouldYield : null;
    this.onPulse = typeof options.onPulse === 'function' ? options.onPulse : async () => ({ advanced: false, frames: 0 });
    this.onDone = typeof options.onDone === 'function' ? options.onDone : () => {};
    this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : () => {};

    this.running = false;
    this.disposed = false;
    this.timer = null;
    this.generation = 0;
    this.stallCount = 0;
    this.pulses = 0;
    this.preferSendInput = false;
  }

  start() {
    if (this.disposed) return false;
    if (this.running) return true;
    this.running = true;
    this.stallCount = 0;
    this.preferSendInput = false;
    this.generation += 1;
    this.onStateChange(true);
    this._schedule(this.generation, 40);
    return true;
  }

  stop(reason = 'manual') {
    const wasRunning = this.running;
    this.running = false;
    this.generation += 1;
    clearTimeout(this.timer);
    this.timer = null;
    if (wasRunning) this.onStateChange(false, reason);
    return true;
  }

  dispose() {
    this.disposed = true;
    this.stop('disposed');
  }

  _schedule(gen, delay = this.intervalMs) {
    clearTimeout(this.timer);
    if (!this.running || this.disposed || gen !== this.generation) return;
    this.timer = setTimeout(() => {
      this._tick(gen).catch(() => {
        if (gen === this.generation) this.stop('error');
      });
    }, delay);
    if (this.timer.unref) this.timer.unref();
  }

  async _tick(gen) {
    if (!this.running || this.disposed || gen !== this.generation) return;
    if (this.shouldYield && this.shouldYield()) {
      this.stop('user-yield');
      return;
    }
    if (this.canSendPulse) {
      const allowed = await this.canSendPulse();
      if (!this.running || this.disposed || gen !== this.generation) return;
      if (!allowed) { this.stop('source-changed'); return; }
    }
    const sent = this.sendPulse({
      x: this.point?.x,
      y: this.point?.y,
      wheelDelta: this.wheelDelta,
      targetHwnd: this.targetHwnd,
      targetPid: this.targetPid,
      captureRect: this.captureRect,
      preferSendInput: this.preferSendInput
    });
    this.pulses += 1;
    if (!sent) {
      this.stop('inject-failed');
      return;
    }

    const step = (await this.onPulse({ pulses: this.pulses })) || {};
    if (!this.running || this.disposed || gen !== this.generation) return;

    if (step.limitReached || (Number(step.frames) || 0) >= this.maxFrames) {
      this.stop('limit');
      this.onDone({ reason: 'limit', pulses: this.pulses, frames: Number(step.frames) || 0 });
      return;
    }

    if (step.stopped) {
      this.stop('session-stopped');
      return;
    }

    if (step.advanced) {
      this.stallCount = 0;
    } else {
      this.stallCount += 1;
      // If first WM_MOUSEWHEEL pulse didn't move the page, try non-intrusive SendInput
      // (which still ONLY fires if the user's cursor is already inside captureRect, never moving it).
      if (this.stallCount === 1 && !this.preferSendInput) {
        this.preferSendInput = true;
      }
    }

    if (this.stallCount >= this.maxStallPulses) {
      this.stop('bottom');
      this.onDone({ reason: 'bottom', pulses: this.pulses, frames: Number(step.frames) || 0 });
      return;
    }

    this._schedule(gen, this.intervalMs);
  }
}

module.exports = {
  INPUT_MOUSE,
  MOUSEEVENTF_WHEEL,
  WM_MOUSEWHEEL,
  DEFAULT_WHEEL_DELTA,
  DEFAULT_INTERVAL_MS,
  DEFAULT_MAX_STALL,
  DEFAULT_MAX_FRAMES,
  mouseInputLayout,
  buildWheelInputBuffer,
  makeWheelWParam,
  makeScreenLParam,
  loadWheelNative,
  sendWheelPulse,
  AutoWheelScroller
};
