'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Worker, isMainThread } = require('node:worker_threads');

const WATCH_KEYS = 1;
const WATCH_POINTER = 2;
const WATCH_TAP = 4;
const WATCH_ALT_SHORTCUT = 8;
const EVENT_DOWN = 1;
const EVENT_UP = 2;
const EVENT_UP_TAINT = 3;
const EVENT_POINTER = 4;
const POINTER_DOWN = 1;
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
    setWake: dll.func('void suira_input_set_wake(void *handle, void *event)'),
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

// All input subscriptions share a single sleeping thread. Only the main
// thread owns subscriptions, drains their queues and releases native handles.
let pump;
function inputPump() {
  if (pump) return pump;
  const kernel = require('koffi').load('kernel32.dll');
  const create = kernel.func('void* CreateEventW(void*, int, int, void*)');
  const signal = kernel.func('int SetEvent(void*)');
  const close = kernel.func('int CloseHandle(void*)');
  const wake = create(null, 0, 0, null);
  if (!wake) throw Error('无法创建输入通知');
  const flag = new Int32Array(new SharedArrayBuffer(4));
  let worker;
  try {
    worker = new Worker(path.join(__dirname, 'windows-clipboard-worker.js'), {
      workerData: { wake: native.address(wake), flag },
      resourceLimits: { stackSizeMb: 2, maxYoungGenerationSizeMb: 2 }
    });
  } catch (error) { close(wake); throw error; }
  const clients = new Set();
  const group = pump = { wake, clients, ready: false, attach(client) {
    worker.ref();
    clients.add(client);
  }, detach(client) {
    clients.delete(client);
    if (clients.size === 1 && group.clipboard && group.ready) worker.unref();
    if (clients.size || pump !== group) return;
    pump = undefined;
    Atomics.store(flag, 0, 1);
    signal(wake);
    return group.exited;
  }};
  const shutdown = () => { Atomics.store(flag,0,1); signal(wake); };
  process.once('exit', shutdown);
  let failure;
  worker.on('message', message => {
    if (message.type === 'error') { failure = message.message; return; }
    if (message === 'change') { group.clipboard?.(); return; }
    if (message.type === 'ready') {
      group.ready = true;
      group.window = message;
      if (clients.size === 1 && group.clipboard) worker.unref();
    }
    for (const client of [...clients]) client.drain();
  });
  worker.once('error', error => { failure = error.message; });
  group.exited = new Promise(resolve => worker.once('exit', code => {
    if (pump === group) pump = undefined;
    for (const client of [...clients]) client.fail(failure || '原生输入侦测已退出 (' + code + ')');
    process.removeListener('exit',shutdown);
    close(wake);
    resolve();
  }));
  return group;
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

  function close(state, error) {
    if (!state || current !== state) return;
    current = null;
    status = error ? 'error' : 'stopped';
    native.stop(state.handle);
    const exited = state.group.detach(state);
    state.resolve(result(false, error));
    const held = down;
    down = false;
    if (error && held) call(options.onUp, { tainted: true });
    if (error) call(options.onError, error);
    return exited;
  }

  async function start() {
    if (current) return current.started;
    let handle, group;
    try {
      if (!isAvailable()) throw new Error('原生输入组件不可用');
      const target = keyCodes(options.vkCodes);
      const excluded = keyCodes(options.excludeVkCodes);
      if (keys && !target.length) throw new Error('未配置需要侦测的按键');
      const error = [0];
      handle = native.start(keys && options.altShortcut ? watches | WATCH_ALT_SHORTCUT : keys && options.tap ? watches | WATCH_TAP : watches, target.length ? target : null, target.length,
        excluded.length ? excluded : null, excluded.length, error);
      if (!handle) throw new Error('原生输入侦测启动失败 (Win32 ' + error[0] + ')');
      group = inputPump();
      native.setWake(handle, group.wake);
    } catch (error) {
      if (handle) native.stop(handle);
      group?.detach(null);
      status = 'error';
      call(options.onError, error.message);
      return result(false, error.message);
    }
    const event = Buffer.alloc(16);
    const state = current = { handle, group, fail: message => close(state, message) };
    status = 'starting';
    state.started = new Promise(resolve => { state.resolve = resolve; });
    state.drain = () => {
      if (current !== state || !group.ready) return;
      if (status === 'starting') {
        status = 'watching';
        state.resolve(result(true));
      }
      while (current === state) {
        const rc = native.poll(handle, event, 0);
        if (!rc) break;
        if (rc !== 1) return state.fail('原生输入事件队列异常');
        const type = event.readUInt32LE(0), flags = event.readUInt32LE(12);
        switch (type) {
          case EVENT_DOWN: down = true; call(options.onDown, flags); break;
          case EVENT_UP:
          case EVENT_UP_TAINT:
            down = false;
            call(options.onUp, { tainted: type === EVENT_UP_TAINT, tick: flags });
            break;
          case EVENT_POINTER:
            call(options.onPointer, { x: event.readInt32LE(4), y: event.readInt32LE(8), down: Boolean(flags & POINTER_DOWN) });
            break;
        }
      }
    };
    group.attach(state);
    if (group.ready) queueMicrotask(state.drain);
    return state.started;
  }

  return {
    get status() { return status; },
    get ready() { return status === 'watching'; },
    start,
    async stop() {
      if (!current) { status = 'stopped'; return; }
      await close(current);
    }
  };
}

function createNativeKeyWatchAdapter(options = {}) { return createWatchAdapter(WATCH_KEYS, options); }
function createNativePointerWatchAdapter(options = {}) { return createWatchAdapter(WATCH_POINTER, options); }

function subscribeClipboard(onChange, onError) {
  const group = pump;
  if (!group || group.clipboard) return null;
  const user = require('koffi').load('user32.dll');
  const add = user.func('int __stdcall AddClipboardFormatListener(uintptr_t hwnd)');
  const remove = user.func('int __stdcall RemoveClipboardFormatListener(uintptr_t hwnd)');
  return new Promise((resolve,reject) => {
    let subscribed = false;
    const client = {
      fail(message) {
        group.clipboard = null;
        group.clients.delete(client);
        if (subscribed) onError?.(new Error(message));
        else reject(new Error(message));
      },
      drain() {
        if (subscribed || !group.ready) return;
        const hwnd = BigInt(group.window.hwnd);
        if (!add(hwnd)) {
          group.clipboard = null;
          group.detach(client);
          reject(new Error('Windows 未能注册剪贴板通知'));
          return;
        }
        subscribed = true;
        const dispose = async () => {
          if (!group.clients.has(client)) return 0;
          group.clipboard = null;
          remove(hwnd);
          await group.detach(client);
          return 0;
        };
        resolve(Object.assign(dispose,{ hwnd:group.window.hwnd, threadId:group.window.threadId }));
      }
    };
    group.clipboard = onChange;
    group.clients.add(client);
    client.drain();
  });
}

module.exports = { subscribeClipboard, isAvailable, resolveDllPath, createNativeForegroundAdapter,
  createNativeKeyWatchAdapter, createNativePointerWatchAdapter };
