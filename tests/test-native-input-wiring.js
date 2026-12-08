'use strict';

const assert = require('node:assert/strict');
const { createHook } = require('node:async_hooks');
const { ChildProcess } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const bridge = require('../lib/native-input-bridge');
const { ForegroundProbe } = require('../lib/foreground-probe');
const { KeyWatchProbe } = require('../lib/key-watch');
const { IslandPointerProbe } = require('../lib/island-wake');

const keyOptions = { accelerator: 'Control+Alt+F24' };

async function checkNative() {
  const attempts = [];
  const spawn = ChildProcess.prototype.spawn;
  const windows = require('koffi').load('user32.dll');
  const createWindow = windows.func('uint64_t CreateWindowExW(uint32_t ex, str16 className, str16 title, uint32_t style, int x, int y, int w, int h, uint64_t parent, uint64_t menu, uint64_t instance, void *param)');
  const destroyWindow = windows.func('int DestroyWindow(uint64_t hwnd)');
  const peekMessage = windows.func('int PeekMessageW(void *message, uint64_t hwnd, uint32_t first, uint32_t last, uint32_t remove)');
  const hwnd = createWindow(0, 'STATIC', 'Suira 原生输入测试', 0x80000000, 0, 0, 100, 80, 0, 0, 0, null);
  assert.ok(hwnd, 'could not create an invisible test window');
  // Node has no Win32 message loop to service sent messages from the FFI thread.
  const message = Buffer.alloc(48);
  const pump = setInterval(() => peekMessage(message, 0, 0, 0, 0), 5);
  ChildProcess.prototype.spawn = function (options) {
    attempts.push(options.file);
    throw new Error(`Unexpected child process: ${options.file}`);
  };

  const errors = [];
  const foreground = new ForegroundProbe({ onWarn: message => errors.push(message) });
  const key = new KeyWatchProbe({ ...keyOptions, onError: message => errors.push(message) });
  const pointer = new IslandPointerProbe({ onError: message => errors.push(message) });
  try {
    assert.equal(foreground.isAvailable(), true);
    assert.equal(foreground.isReady(), false);
    const startAll = () => Promise.all([foreground.start(), key.start(), pointer.start()]);
    const started = [true, { ok: true, error: '' }, true];
    assert.deepEqual(await Promise.all([startAll(), startAll()]), [started, started]);
    assert.equal(foreground.usingNative, true);
    assert.equal(foreground.isReady(), true);
    assert.equal(key.ready, true);
    assert.equal(key.status, 'watching');
    assert.equal(pointer.status, 'watching');
    for (const probe of [foreground, key, pointer]) assert.equal(probe.child, null);

    const current = await foreground.query();
    if (current) assert.match(current.hwnd, /^[1-9]\d*$/);
    const target = await foreground.query(String(hwnd));
    assert.equal(target?.hwnd, String(hwnd));
    assert.equal(target.pid, process.pid);
    assert.equal(target.title, 'Suira 原生输入测试');
    assert.equal(typeof target.elevated, 'boolean');
    assert.ok(target.processStartedAt > 0 && target.processName && target.bounds && target.normalSize);
    assert.equal(await foreground.query('0'), null);
    assert.equal(await foreground.queryAt({ x: 0x80000000, y: 0 }), null);
    const hit = await foreground.queryAt({ x: 0, y: 0 });
    if (hit) assert.match(hit.hwnd, /^[1-9]\d*$/);
    const stale = { ...target, processStartedAt: target.processStartedAt + 1 };
    assert.deepEqual(await foreground.focusTo(stale), { ok: false, error: 'target-changed' });
    assert.deepEqual(await foreground.pasteTo(stale, { stayInForeground: true }), { ok: false, error: '原输入控件不可用' });
    assert.deepEqual(await foreground.pasteTo(stale), { ok: false, error: 'target-changed' });
    assert.deepEqual(await foreground.placeOwnWindow('1', { x: 0, y: 0 }), { ok: false, error: 'not-owned' });
    const bounds = { x: 12, y: 24, width: 120, height: 90 };
    assert.deepEqual(await foreground.placeOwnWindow(String(hwnd), bounds, true), { ok: true });
    assert.deepEqual((await foreground.query(String(hwnd)))?.bounds, bounds);

    const pending = foreground.query(String(hwnd));
    await Promise.all([foreground.stop(), key.stop(), pointer.stop()]);
    assert.equal(await pending, null);
    assert.equal(foreground.isReady(), false);
    assert.equal(foreground.usingNative, false);
    assert.equal(key.status, 'stopped');
    assert.equal(pointer.status, 'stopped');
    assert.equal((await foreground.query(String(hwnd)))?.hwnd, String(hwnd));
    assert.deepEqual(await key.update('Alt+F24'), { ok: true, error: '' });
    assert.equal(await pointer.start(), true);
    await Promise.all([foreground.stop(), key.stop(), pointer.stop()]);

    const restarting = startAll();
    await Promise.all([foreground.stop(), key.stop(), pointer.stop()]);
    assert.deepEqual(await restarting, [false, { ok: false, error: '键位侦测助手已停止' }, false]);
    assert.deepEqual(await startAll(), started);
    foreground.dispose();
    assert.equal(await foreground.start(), false);
    assert.equal(await foreground.query(String(hwnd)), null);
    assert.deepEqual(errors, []);
    assert.deepEqual(attempts, []);
    console.log(`PASS Windows x64 DLL: all three probes started, stopped and restarted in-process, 0 spawn attempts (foreground ${current ? 'available' : 'unavailable'})`);
  } finally {
    try {
      foreground.dispose();
      await Promise.all([key.stop(), pointer.stop()]);
    } finally {
      clearInterval(pump);
      destroyWindow(hwnd);
      ChildProcess.prototype.spawn = spawn;
    }
  }
}

function fakeChild(reply) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.setEncoding = child.stderr.setEncoding = () => {};
  child.stdout.destroy = child.stderr.destroy = () => {};
  child.stdin = Object.assign(new EventEmitter(), { writable: true, end() {}, destroy() {}, write: reply });
  child.kill = () => queueMicrotask(() => child.emit('exit', 0));
  return child;
}

async function checkLegacy() {
  let foregroundSpawns = 0;
  const child = fakeChild(command => {
    assert.equal(command, 'ping\n');
    queueMicrotask(() => child.stdout.emit('data', '{"ok":true}\n'));
  });
  const foreground = new ForegroundProbe({ spawn: file => {
    assert.equal(file, 'powershell.exe');
    foregroundSpawns++;
    return child;
  } });
  const key = new KeyWatchProbe({ ...keyOptions, nativeHost: 'key-fixture.exe', spawn: file => {
    assert.equal(file, 'key-fixture.exe');
    const fixture = fakeChild();
    queueMicrotask(() => fixture.stdout.emit('data', 'READY\n'));
    return fixture;
  } });
  const pointer = new IslandPointerProbe({ executable: 'pointer-fixture.exe', spawn: file => {
    assert.equal(file, 'pointer-fixture.exe');
    const fixture = fakeChild();
    queueMicrotask(() => fixture.stdout.emit('data', 'READY\n'));
    return fixture;
  } });
  try {
    assert.deepEqual(await Promise.all([foreground.start(), key.start(), pointer.start()]),
      [true, { ok: true, error: '' }, true]);
    assert.equal(foregroundSpawns, 1);
    for (const probe of [foreground, key, pointer]) assert.ok(probe.child);
  } finally {
    foreground.dispose();
    await Promise.all([key.stop(), pointer.stop()]);
  }

  const legacyForeground = new ForegroundProbe({ useNative: false });
  try {
    assert.equal(await legacyForeground.start(), true);
    const legacyChild = legacyForeground.child;
    assert.ok(legacyChild);
    const closed = once(legacyChild, 'close', { signal: AbortSignal.timeout(3000) });
    let scheduled = 0;
    const hook = createHook({ init(_id, type) { if (type === 'Timeout') scheduled++; } }).enable();
    try { legacyForeground.dispose(); } finally { hook.disable(); }
    await closed;
    assert.equal(scheduled, 0);
    assert.ok(legacyChild.stdin.destroyed && legacyChild.stdout.destroyed && legacyChild.stderr.destroyed);
    assert.equal(legacyForeground.isReady(), false);
  } finally { legacyForeground.dispose(); }

  const isAvailable = bridge.isAvailable;
  const legacyKey = new KeyWatchProbe({ ...keyOptions, useNative: false });
  const noDll = new ForegroundProbe();
  const noPointer = new IslandPointerProbe();
  bridge.isAvailable = () => false;
  try {
    assert.equal(await noDll.start(), true);
    assert.ok(noDll.child);
    assert.equal(await noPointer.start(), false);
    assert.equal(noPointer.status, 'error');
    assert.equal(noPointer.child, null);
  } finally {
    bridge.isAvailable = isAvailable;
    noDll.dispose();
    await noPointer.stop();
  }
  try {
    assert.deepEqual(await legacyKey.start(), { ok: true, error: '' });
    assert.ok(legacyKey.child);
  } finally { await legacyKey.stop(); }
  console.log('PASS All three spawn overrides, DLL-unavailable fallback and explicit PowerShell opt-out with child and pipe cleanup');
}

async function checkNativeCallbacks() {
  const createKey = bridge.createNativeKeyWatchAdapter;
  const createPointer = bridge.createNativePointerWatchAdapter;
  let keyCallbacks;
  let pointerCallbacks;
  let stops = 0;
  bridge.createNativeKeyWatchAdapter = options => {
    keyCallbacks = options;
    return { start: async () => ({ ok: true, error: '' }), stop: () => { stops++; } };
  };
  bridge.createNativePointerWatchAdapter = options => {
    pointerCallbacks = options;
    return { start: async () => true, stop: () => { stops++; } };
  };
  const events = [];
  const key = new KeyWatchProbe({ vkCodes: [18], excludeVkCodes: [17, 1],
    onDown: () => events.push('down'), onUp: info => events.push(info), onError: message => events.push(message) });
  const pointer = new IslandPointerProbe({ useNative: true, executable: 'fixture.exe',
    spawn: () => assert.fail('useNative: true must override the pointer fixture'),
    onPointer: point => { events.push(point); if (!point.down) throw new Error('pointer callback failed'); },
    onError: message => events.push(message) });
  try {
    assert.deepEqual(await key.start(), { ok: true, error: '' });
    assert.equal(await pointer.start(), true);
    assert.deepEqual(keyCallbacks.vkCodes, [18]);
    assert.deepEqual(keyCallbacks.excludeVkCodes, [17, 1]);
    keyCallbacks.onDown();
    keyCallbacks.onUp({ tainted: false });
    keyCallbacks.onDown();
    keyCallbacks.onUp({ tainted: true });
    keyCallbacks.onDown();
    keyCallbacks.onError('key hook failed');
    keyCallbacks.onDown();
    const drag = { x: -640, y: -38, down: true };
    const released = { ...drag, down: false };
    pointerCallbacks.onPointer(drag);
    pointerCallbacks.onPointer(released);
    pointerCallbacks.onPointer(drag);
    assert.deepEqual(events, ['down', { tainted: false }, 'down', { tainted: true },
      'down', { tainted: true }, 'key hook failed', drag, released, 'pointer callback failed']);
    assert.equal(key.status, 'error');
    assert.equal(pointer.status, 'error');
    assert.equal(stops, 2);
    console.log('PASS Native callbacks: regular and tainted key release, pointer coordinates, error cleanup and stale event suppression');
  } finally {
    bridge.createNativeKeyWatchAdapter = createKey;
    bridge.createNativePointerWatchAdapter = createPointer;
    await Promise.all([key.stop(), pointer.stop()]);
  }
}

async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    console.log('SKIP native input wiring requires Windows x64');
    return;
  }
  if (fs.existsSync(bridge.resolveDllPath())) {
    assert.equal(bridge.isAvailable(), true, 'suira_input.dll exists but could not load');
    await checkNative();
    await checkNativeCallbacks();
  } else {
    console.log(`SKIP DLL not built (${path.basename(bridge.resolveDllPath())})`);
  }
  await checkLegacy();
}

main().catch(error => { console.error(error); process.exitCode = 1; });
