'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Worker, workerData, parentPort, isMainThread } = require('node:worker_threads');

const WATCH_KEYS = 1;
const WATCH_POINTER = 2;
const EVENT_DOWN = 1;
const EVENT_UP = 2;
const EVENT_UP_TAINT = 3;
const EVENT_POINTER = 4;
const POINTER_DOWN = 1;
const POLL_STOPPED = -1;
const INFINITE = 0xffffffff;
const foregroundErrors = {
  '-1': 'target-changed', '-2': 'input-changed', '-3': 'foreground-changed',
  '-4': 'focus-failed', '-5': 'target-unresponsive', '-6': 'modifiers-held', '-7': 'not-owned'
};

let native;

function resolveDllPath() {
  return path.join(__dirname, '..', 'native', 'bin', 'win32-x64', 'suira_input.dll')
    .replace(/([\\/])app\.asar([\\/])/i, '$1app.asar.unpacked$2');
}

function loadNative() {
  if (native) return native;
  const koffi = require('koffi');
  // The polling thread only marshals a fixed-size event, never image buffers.
  if (!isMainThread) koffi.config({ sync_stack_size: 1024 * 1024, sync_heap_size: 128 * 1024 });
  const dll = koffi.load(resolveDllPath());
  native = {
    start: dll.func('void *suira_input_start(uint32_t watches, const uint32_t *keys, uint32_t count, const uint32_t *excluded, uint32_t excludeCount, _Out_ uint32_t *win32Error)'),
    interrupt: dll.func('void suira_input_interrupt(void *handle)'),
    stop: dll.func('void suira_input_stop(void *handle)'),
    poll: dll.func('int suira_input_poll_event(void *handle, void *event, uint32_t timeoutMs)'),
    snapshot: dll.func('int suira_fg_snapshot_json(uint64_t hwnd, void *out, int capacity)'),
    atPoint: dll.func('int suira_fg_at_point_json(int x, int y, void *out, int capacity)'),
    focus: dll.func('int suira_fg_focus(uint64_t hwnd, uint32_t pid, int64_t startedAt)'),
    paste: dll.func('int suira_fg_paste(uint64_t hwnd, uint32_t pid, int64_t startedAt, uint32_t ownerPid, uint64_t expectedFocusHwnd)'),
    place: dll.func('int suira_fg_place_own(uint64_t hwnd, uint32_t ownerPid, int x, int y, int w, int h)'),
    address: koffi.address
  };
  return native;
}

function isAvailable() {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !fs.existsSync(resolveDllPath())) return false;
  try { return Boolean(loadNative()); } catch { return false; }
}

function windowNumber(value) {
  const text = String(value);
  if (!/^\d{1,20}$/.test(text) || (typeof value === 'number' && !Number.isSafeInteger(value))) return null;
  const hwnd = BigInt(text);
  return hwnd <= 0xffffffffffffffffn ? hwnd : null;
}

function pidNumber(pid) { return Number.isInteger(pid) && pid > 0 && pid <= 0xffffffff; }
function coordinate(n) { return Number.isInteger(n) && n >= -0x80000000 && n <= 0x7fffffff; }

function foregroundReply(code) {
  if (code === 1) return { ok: true };
  const error = foregroundErrors[code];
  return error ? { ok: false, error } : { ok: false };
}

function callAsync(fn, ...args) {
  return new Promise((resolve, reject) => {
    fn.async(...args, (error, value) => error ? reject(error) : resolve(value));
  });
}

async function readSnapshot(fn, args) {
  let out = Buffer.alloc(4096);
  let size = await callAsync(fn, ...args, out, out.length);
  if (size < 0) {
    out = Buffer.alloc(-size);
    size = await callAsync(fn, ...args, out, out.length);
  }
  if (size <= 0 || size >= out.length) return null;
  const { ok, ...snapshot } = JSON.parse(out.toString('utf8', 0, size));
  return ok ? snapshot : null;
}

function createNativeForegroundAdapter({ ownerPid = process.pid } = {}) {
  let ready = false;
  let disposed = false;
  let generation = 0;
  let pending = Promise.resolve();
  const start = async () => (ready = !disposed && isAvailable());
  const stop = () => { ready = false; generation++; };
  const run = async (operation, fallback) => {
    if (!ready && !await start()) return fallback;
    const current = generation;
    const result = pending.then(async () => {
      if (current !== generation) return fallback;
      try {
        const value = await operation();
        return current === generation ? value : fallback;
      } catch {
        return fallback;
      }
    });
    pending = result;
    return result;
  };
  const targetArgs = target => {
    const hwnd = windowNumber(target?.hwnd);
    return hwnd && pidNumber(target.pid) && Number.isSafeInteger(target.processStartedAt) && target.processStartedAt > 0
      ? [hwnd, target.pid, target.processStartedAt] : null;
  };

  async function query(hwnd = '', point = null) {
    if (point) {
      if (!coordinate(point.x) || !coordinate(point.y)) return null;
      return run(() => readSnapshot(native.atPoint, [point.x, point.y]), null);
    }
    const handle = hwnd === '' ? 0n : windowNumber(hwnd);
    return handle === null ? null : run(() => readSnapshot(native.snapshot, [handle]), null);
  }

  async function placeOwn(hwnd, rect, resize = false) {
    const handle = windowNumber(hwnd);
    if (!handle || !pidNumber(ownerPid) || !coordinate(rect?.x) || !coordinate(rect?.y) ||
        (resize && ![rect.width, rect.height].every(value => coordinate(value) && value > 0))) {
      return { ok: false, error: '无效窗口位置' };
    }
    return run(async () => foregroundReply(await callAsync(native.place, handle, ownerPid, rect.x, rect.y,
      resize ? rect.width : -1, resize ? rect.height : -1)), { ok: false });
  }

  return {
    isAvailable, isReady: () => ready, start, stop,
    dispose() { disposed = true; stop(); },
    query, queryAt: point => point ? query('', point) : Promise.resolve(null),
    placeOwn, placeOwnWindow: placeOwn,
    async focusTo(target) {
      const args = targetArgs(target);
      if (!args) return { ok: false, error: '目标无效' };
      return run(async () => foregroundReply(await callAsync(native.focus, ...args)), { ok: false });
    },
    async pasteTo(target, { stayInForeground = false } = {}) {
      const args = targetArgs(target);
      if (!args || !pidNumber(ownerPid)) return { ok: false, error: '目标无效' };
      const expected = stayInForeground ? windowNumber(target.focusHwnd) : 0n;
      if (stayInForeground && !expected) return { ok: false, error: '原输入控件不可用' };
      return run(async () => foregroundReply(await callAsync(native.paste, ...args, ownerPid, expected)), { ok: false });
    }
  };
}

function runWatchWorker(handle) {
  const { poll } = loadNative();
  const event = Buffer.alloc(16);
  parentPort.postMessage({ ready: true });
  for (;;) {
    const result = poll(handle, event, INFINITE);
    if (result === POLL_STOPPED) return;
    if (result !== 1) throw new Error('原生输入事件队列异常');
    parentPort.postMessage({ type: event.readUInt32LE(0), x: event.readInt32LE(4),
      y: event.readInt32LE(8), flags: event.readUInt32LE(12) });
  }
}

function keyCodes(codes) {
  return Array.isArray(codes)
    ? [...new Set(codes.map(Number).filter(vk => Number.isInteger(vk) && vk >= 1 && vk <= 254))] : [];
}

function createWatchAdapter(watches, options) {
  let status = 'idle';
  let current = null;
  let down = false;
  const keys = watches === WATCH_KEYS;
  const result = (ok, error = '') => keys ? { ok, error } : ok;

  function call(handler, ...args) {
    if (typeof handler !== 'function') return;
    try { Promise.resolve(handler(...args)).catch(() => {}); } catch {}
  }

  function fail(state, message) {
    status = 'error';
    state?.resolve(result(false, message));
    if (state) native.interrupt(state.handle);
    if (down) { down = false; call(options.onUp, { tainted: true }); }
    call(options.onError, message);
  }

  async function start() {
    if (current) {
      if (status === 'watching' || status === 'starting') return current.started;
      await current.exited;
      if (status !== 'stopped' && status !== 'error') return result(false);
      if (current) return start();
    }
    let handle;
    try {
      if (!isAvailable()) throw new Error('原生输入组件不可用');
      const target = keyCodes(options.vkCodes);
      const excluded = keyCodes(options.excludeVkCodes);
      if (keys && !target.length) throw new Error('未配置需要侦测的按键');
      const error = [0];
      handle = native.start(watches, target.length ? target : null, target.length,
        excluded.length ? excluded : null, excluded.length, error);
      if (!handle) throw new Error(`原生输入侦测启动失败 (Win32 ${error[0]})`);
      const worker = new Worker(__filename, {
        workerData: { suiraInputHandle: native.address(handle) },
        // This worker only blocks on a native event and copies a 16-byte record.
        resourceLimits: { stackSizeMb: 2, maxYoungGenerationSizeMb: 2 }
      });
      const state = { handle };
      state.started = new Promise(resolve => { state.resolve = resolve; });
      state.exited = new Promise(resolve => {
        worker.once('exit', code => {
          native.stop(handle);
          current = null;
          resolve();
          if (status === 'starting' || status === 'watching') fail(null, `原生输入侦测已退出 (${code})`);
          state.resolve(result(false));
        });
      });
      current = state;
      status = 'starting';
      worker.once('error', error => {
        if (status === 'starting' || status === 'watching') fail(state, error.message);
      });
      worker.on('message', event => {
        if (status === 'starting' && event.ready) {
          status = 'watching';
          state.resolve(result(true));
        } else if (status === 'watching') {
          switch (event.type) {
            case EVENT_DOWN: down = true; call(options.onDown); break;
            case EVENT_UP:
            case EVENT_UP_TAINT: down = false; call(options.onUp, { tainted: event.type === EVENT_UP_TAINT }); break;
            case EVENT_POINTER: call(options.onPointer, { x: event.x, y: event.y, down: Boolean(event.flags & POINTER_DOWN) }); break;
          }
        }
      });
      return state.started;
    } catch (error) {
      if (handle) native.stop(handle);
      fail(null, error.message);
      return result(false, error.message);
    }
  }

  return {
    get status() { return status; },
    get ready() { return status === 'watching'; },
    start,
    stop() {
      const state = current;
      status = 'stopped';
      down = false;
      if (!state) return Promise.resolve();
      native.interrupt(state.handle);
      state.resolve(result(false));
      return state.exited;
    }
  };
}

function createNativeKeyWatchAdapter(options = {}) { return createWatchAdapter(WATCH_KEYS, options); }
function createNativePointerWatchAdapter(options = {}) { return createWatchAdapter(WATCH_POINTER, options); }

if (!isMainThread && workerData?.suiraInputHandle) runWatchWorker(workerData.suiraInputHandle);

module.exports = { isAvailable, resolveDllPath, createNativeForegroundAdapter,
  createNativeKeyWatchAdapter, createNativePointerWatchAdapter };
