'use strict';

const INPUT_MOUSE = 0;
const MOUSEEVENTF_WHEEL = 0x0800;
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
    cachedWheelNative = {
      setCursorPos: user32.func('__stdcall', 'SetCursorPos', 'bool', ['int', 'int']),
      sendInput: user32.func('__stdcall', 'SendInput', 'uint32', ['uint32', 'void *', 'int'])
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

function sendWheelPulse({ x, y, wheelDelta = DEFAULT_WHEEL_DELTA, native, arch = process.arch } = {}) {
  const api = native || loadWheelNative();
  if (!api) return false;
  try {
    if (Number.isFinite(x) && Number.isFinite(y) && typeof api.setCursorPos === 'function') {
      api.setCursorPos(Math.round(x), Math.round(y));
    }
    const { buffer, stride } = buildWheelInputBuffer(wheelDelta, arch);
    const sent = Number(api.sendInput(1, buffer, stride)) || 0;
    return sent === 1;
  } catch {
    return false;
  }
}

class AutoWheelScroller {
  constructor(options = {}) {
    this.point = options.point || null;
    this.intervalMs = Math.max(80, Math.min(2000, Number(options.intervalMs) || DEFAULT_INTERVAL_MS));
    this.wheelDelta = Number.isFinite(options.wheelDelta) ? Math.trunc(options.wheelDelta) : DEFAULT_WHEEL_DELTA;
    this.maxStallPulses = Math.max(1, Math.floor(Number(options.maxStallPulses) || DEFAULT_MAX_STALL));
    this.maxFrames = Math.max(2, Math.floor(Number(options.maxFrames) || DEFAULT_MAX_FRAMES));
    this.sendPulse = typeof options.sendPulse === 'function' ? options.sendPulse : sendWheelPulse;
    this.canSendPulse = options.canSendPulse;
    this.onPulse = typeof options.onPulse === 'function' ? options.onPulse : async () => ({ advanced: false, frames: 0 });
    this.onDone = typeof options.onDone === 'function' ? options.onDone : () => {};
    this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : () => {};

    this.running = false;
    this.disposed = false;
    this.timer = null;
    this.generation = 0;
    this.stallCount = 0;
    this.pulses = 0;
  }

  start() {
    if (this.disposed) return false;
    if (this.running) return true;
    this.running = true;
    this.stallCount = 0;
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
    if (this.canSendPulse) {
      const allowed = await this.canSendPulse();
      if (!this.running || this.disposed || gen !== this.generation) return;
      if (!allowed) { this.stop('source-changed'); return; }
    }
    const sent = this.sendPulse({
      x: this.point?.x,
      y: this.point?.y,
      wheelDelta: this.wheelDelta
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
  DEFAULT_WHEEL_DELTA,
  DEFAULT_INTERVAL_MS,
  DEFAULT_MAX_STALL,
  DEFAULT_MAX_FRAMES,
  mouseInputLayout,
  loadWheelNative,
  buildWheelInputBuffer,
  sendWheelPulse,
  AutoWheelScroller
};
