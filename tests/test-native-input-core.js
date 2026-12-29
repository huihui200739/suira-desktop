'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { Worker } = require('node:worker_threads');
const bridge = require('../lib/native-input-bridge');

const root = path.resolve(__dirname, '..');
const inputDll = bridge.resolveDllPath();

function readJson(fn, ...args) {
  const out = Buffer.alloc(65536);
  const length = fn(...args, out, out.length);
  assert.ok(length > 0 && length < out.length);
  assert.equal(out[length], 0);
  return JSON.parse(out.toString('utf8', 0, length));
}

function bindWindows(koffi) {
  const user32 = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');
  const entry = koffi.struct({ size: 'uint32_t', usage: 'uint32_t', id: 'uint32_t', owner: 'uint32_t',
    basePriority: 'int32_t', deltaPriority: 'int32_t', flags: 'uint32_t' });
  const threadEntry = koffi.inout(koffi.pointer(entry));
  const processHandle = kernel32.func('void *GetCurrentProcess()')();
  const getCount = kernel32.func('int GetProcessHandleCount(void *process, _Out_ uint32_t *count)');
  const snapshot = kernel32.func('intptr_t CreateToolhelp32Snapshot(uint32_t flags, uint32_t pid)');
  const first = kernel32.func('Thread32First', 'int', ['intptr_t', threadEntry]);
  const next = kernel32.func('Thread32Next', 'int', ['intptr_t', threadEntry]);
  const close = kernel32.func('int CloseHandle(intptr_t handle)');
  return {
    dpi: user32.func('intptr_t SetThreadDpiAwarenessContext(intptr_t context)'),
    create: user32.func('uint64_t CreateWindowExW(uint32_t ex, str16 className, str16 title, uint32_t style, int x, int y, int w, int h, uint64_t parent, uint64_t menu, uint64_t instance, void *param)'),
    destroy: user32.func('int DestroyWindow(uint64_t hwnd)'),
    resources() {
      const handles = [0];
      assert.equal(getCount(processHandle, handles), 1);
      const threadIds = [];
      const handle = snapshot(4, 0); // TH32CS_SNAPTHREAD
      assert.notEqual(Number(handle), -1);
      try {
        const row = { size: koffi.sizeof(entry) };
        for (let found = first(handle, row); found; found = next(handle, row)) {
          if (row.owner === process.pid) threadIds.push(row.id);
          row.size = koffi.sizeof(entry);
        }
      } finally { close(handle); }
      return { handles: handles[0], threads: threadIds.sort((a, b) => a - b) };
    }
  };
}

async function smoke() {
  const koffi = require('koffi');
  const dll = koffi.load(inputDll);
  const snapshot = dll.func('int suira_fg_snapshot_json(uint64_t hwnd, void *out, int capacity)');
  const focus = dll.func('int suira_fg_focus(uint64_t hwnd, uint32_t pid, int64_t startedAt)');
  const paste = dll.func('int suira_fg_paste(uint64_t hwnd, uint32_t pid, int64_t startedAt, uint32_t ownerPid, uint64_t expected)');
  const place = dll.func('int suira_fg_place_own(uint64_t hwnd, uint32_t ownerPid, int x, int y, int w, int h)');
  const start = dll.func('void *suira_input_start(uint32_t watches, const uint32_t *keys, uint32_t count, const uint32_t *excluded, uint32_t excludedCount, _Out_ uint32_t *win32Error)');
  const poll = dll.func('int suira_input_poll_event(void *handle, void *event, uint32_t timeoutMs)');
  const interrupt = dll.func('void suira_input_interrupt(void *handle)');
  const stop = dll.func('void suira_input_stop(void *handle)');
  const win = bindWindows(koffi);

  assert.equal(bridge.isAvailable(), true);
  const foreground = readJson(snapshot, 0);
  assert.equal(typeof foreground.ok, 'boolean');
  assert.ok(snapshot(0, Buffer.alloc(1), 1) < -1);
  assert.deepEqual(readJson(snapshot, 1), { ok: false });
  const title = 'Suira 测试 "\\\n';
  const previousDpi = win.dpi(-4); // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
  assert.ok(previousDpi);
  const hwnd = win.create(0, 'STATIC', title, 0x80000000, 0, 0, 100, 80, 0, 0, 0, null);
  let own;
  try {
    assert.ok(hwnd, 'could not create an invisible test window');
    own = readJson(snapshot, hwnd);
    assert.equal(own.ok, true);
    assert.equal(own.hwnd, String(hwnd));
    assert.equal(own.pid, process.pid);
    assert.equal(own.title, title);
    assert.equal(own.elevated, false);
    assert.ok(own.processStartedAt > 0 && own.processName && own.bounds && own.normalSize);
    assert.equal(focus(0, process.pid, own.processStartedAt), -1);
    assert.equal(focus(hwnd, process.pid + 1, own.processStartedAt), -1);
    assert.equal(paste(1, process.pid, own.processStartedAt, process.pid, 0), -1);
    assert.equal(paste(hwnd, process.pid + 1, own.processStartedAt, process.pid, 0), -1);
    assert.equal(paste(hwnd, process.pid, own.processStartedAt + 1, process.pid, 0), -1);
    assert.equal(paste(hwnd, process.pid, own.processStartedAt, process.pid, 1), -2);
    assert.equal(place(hwnd, process.pid + 1, 13, 23, 120, 90), -7);
    assert.equal(place(hwnd, process.pid, 13, 23, 120, 90), 1);
    assert.deepEqual(readJson(snapshot, hwnd).bounds, { x: 13, y: 23, width: 120, height: 90 });
  } finally {
    if (hwnd) win.destroy(hwnd);
    win.dpi(previousDpi);
  }
  console.log(`PASS UTF-8 snapshots, mismatched HWND/PID/timestamp/focus, own-window placement (foreground ${foreground.ok ? 'available' : 'unavailable'})`);

  const error = [0];
  const debug = (...args) => { if (process.env.SUIRA_TEST_DEBUG) console.error(...args); };
  debug('invalid start');
  assert.equal(start(1, null, 0, null, 0, error), null);
  assert.equal(error[0], 87);
  const baseline = win.resources();
  debug('baseline', baseline);
  let slowest = 0;
  for (let i = 0; i < 8; i++) {
    const began = performance.now();
    const combined = start(3, [0xfe], 1, [0x11], 1, error);
    debug('combined', i, combined, error);
    assert.ok(combined, `combined hook failed: Win32 ${error[0]}`);
    let second, inspectionMs = 0;
    try {
      second = start(1, [0xfe], 1, null, 0, error);
      debug('second', i, second, error);
      assert.ok(second, `second subscription failed: Win32 ${error[0]}`);
      // Toolhelp enumerates threads across the entire machine. Keep the leak and
      // shared-thread assertions, but measure the hook lifecycle independently.
      const inspectionStart = performance.now();
      const active = win.resources();
      inspectionMs = performance.now() - inspectionStart;
      debug('resources', active);
      assert.equal(active.threads.length, baseline.threads.length + 1);
      const event = Buffer.alloc(16);
      assert.equal(poll(second, event, 0), 0);
      assert.equal(poll(second, event, 2), 0);
      interrupt(combined);
      assert.equal(poll(combined, event, 0xffffffff), -1);
    } finally {
      debug('stopping', i);
      stop(combined);
      if (second) stop(second);
    }
    slowest = Math.max(slowest, performance.now() - began - inspectionMs);
  }
  assert.ok(slowest < 200, `native lifecycle took ${slowest.toFixed(2)} ms`);
  assert.deepEqual(win.resources(), baseline);
  console.log(`PASS 8 native hook lifecycles, one shared thread, no leftover handles or threads (max ${slowest.toFixed(2)} ms)`);

  const adapter = bridge.createNativeForegroundAdapter({ ownerPid: process.pid });
  assert.equal(await adapter.start(), true);
  const currentWindow = await adapter.query();
  if (currentWindow) assert.match(currentWindow.hwnd, /^\d+$/);
  assert.equal(await adapter.query('1'), null);
  assert.equal(await adapter.queryAt({ x: 0x80000000, y: 0 }), null);
  assert.deepEqual(await adapter.focusTo(own), { ok: false, error: 'target-changed' });
  assert.deepEqual(await adapter.pasteTo(own), { ok: false, error: 'target-changed' });
  adapter.dispose();
  assert.equal(await adapter.start(), false);

  // Warm Node's worker support before checking the adapter lifecycle.
  await new Promise((resolve, reject) => new Worker('', { eval: true }).once('exit', resolve).once('error', reject));
  const warnings = [];
  const key = bridge.createNativeKeyWatchAdapter({ vkCodes: [0xfe], onError: message => warnings.push(message) });
  const pointer = bridge.createNativePointerWatchAdapter({ onError: message => warnings.push(message) });
  const began = performance.now();
  try {
    assert.deepEqual(await Promise.all([key.start(), pointer.start()]), [{ ok: true, error: '' }, true]);
    assert.equal(key.status, 'watching');
    assert.equal(pointer.status, 'watching');
    assert.deepEqual(await key.start(), { ok: true, error: '' });
  } finally { await Promise.all([key.stop(), pointer.stop()]); }
  const elapsed = performance.now() - began;
  assert.ok(elapsed < 200, `worker lifecycle took ${elapsed.toFixed(2)} ms`);
  const canceled = pointer.start();
  const stopped = pointer.stop();
  assert.equal(await canceled, false);
  await stopped;
  assert.equal(pointer.status, 'stopped');
  assert.deepEqual(warnings, []);
  console.log(`PASS foreground adapter, key/pointer worker startup and shutdown, immediate cancel (workers ${elapsed.toFixed(2)} ms)`);
}

if (process.argv.includes('--child')) {
  smoke().catch(error => { console.error(error); process.exitCode = 1; });
} else if (process.platform !== 'win32' || process.arch !== 'x64') {
  console.log('SKIP native input requires Windows x64');
} else {
  const build = spawnSync(process.execPath, ['tools/build-native.js', '--target=input'], { cwd: root, stdio: 'inherit' });
  assert.ifError(build.error);
  assert.equal(build.status, 0);
  const bytes = fs.statSync(inputDll).size;
  assert.ok(bytes > 0 && bytes < 200 * 1024, `DLL size: ${bytes} bytes`);
  console.log(`PASS DLL compiled (${(bytes / 1024).toFixed(2)} KiB)`);
  const child = spawnSync(process.execPath, [__filename, '--child'], { stdio: 'inherit', timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0);
  console.log('PASS Node child exited cleanly');
}
