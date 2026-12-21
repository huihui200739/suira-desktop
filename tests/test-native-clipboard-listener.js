'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { createClipboardHistory } = require('../lib/clipboard-history');
const { watchWindowsClipboard, watchWindowsClipboardHeadless } = require('../lib/windows-clipboard-events');

async function testNativeListener() {
  const ffi = require('koffi');
  const user32 = ffi.load('user32.dll');
  const isWindow = user32.func('__stdcall', 'IsWindow', 'int', ['uintptr_t']);
  const findWindow = user32.func('__stdcall', 'FindWindowExW', 'uintptr_t', ['uintptr_t', 'uintptr_t', 'str16', 'str16']);
  const postMessage = user32.func('__stdcall', 'PostMessageW', 'int', ['uintptr_t', 'uint32', 'uintptr_t', 'intptr_t']);
  const changes = new EventEmitter();
  const portsBefore = process.getActiveResourcesInfo().filter(type => type === 'MessagePort').length;
  const hwndMessage = BigInt.asUintN(ffi.sizeof('uintptr_t') * 8, -3n);
  const shutdownTimes = [];
  for (const start of [watchWindowsClipboardHeadless, watchWindowsClipboard, onChange => watchWindowsClipboard(null, onChange)]) {
    const dispose = await start(() => changes.emit('change'));
    try {
      const hwnd = BigInt(dispose.hwnd);
      assert.ok(hwnd > 0n && isWindow(hwnd), 'ready 必须返回有效窗口句柄');
      assert.ok(dispose.threadId > 0, 'ready 必须返回 Win32 线程 ID');
      let found = 0n;
      do { found = BigInt(findWindow(hwndMessage, found, 'STATIC', 'SuiraClipboardListener')); }
      while (found && found !== hwnd);
      assert.equal(found, hwnd, '必须能通过 HWND_MESSAGE 找到消息窗口');

      const update = once(changes, 'change', { signal: AbortSignal.timeout(1000) });
      const keepAlive = setTimeout(() => {}, 1100);
      // 只向测试创建的 HWND 投递通知，保留用户当前剪贴板内容。
      try {
        assert.equal(postMessage(hwnd, 0x031d, 0, 0), 1);
        await update;
      } finally {
        clearTimeout(keepAlive);
      }
    } finally {
      const start = performance.now();
      assert.equal(await dispose(), 0, '监听线程应正常退出');
      const elapsed = performance.now() - start;
      assert.ok(elapsed < 500, '监听线程应在 500 ms 内退出');
      shutdownTimes.push(elapsed);
      assert.equal(isWindow(BigInt(dispose.hwnd)), 0, '退出后 HWND 应销毁');
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(process.getActiveResourcesInfo().filter(type => type === 'MessagePort').length, portsBefore);
    }
  }
  const bridge = require('../lib/native-input-bridge');
  if (bridge.isAvailable()) {
    const pointer = bridge.createNativePointerWatchAdapter();
    assert.equal(await pointer.start(), true);
    const portCount = () => process.getActiveResourcesInfo().filter(type => type === 'MessagePort').length;
    const beforeClipboard = portCount();
    let stop;
    const keepAlive = setTimeout(() => {}, 2000);
    try {
      stop = await watchWindowsClipboardHeadless(() => changes.emit('shared'));
      assert.equal(portCount(), beforeClipboard, '不为剪贴板创建第二个 Worker');
      const notified = once(changes,'shared',{signal:AbortSignal.timeout(1500)});
      await pointer.stop();
      assert.equal(postMessage(BigInt(stop.hwnd),0x031d,0,0),1);
      await notified;
      assert.equal(await pointer.start(),true);
      await stop();
      assert.equal(pointer.status,'watching');
    } finally {
      clearTimeout(keepAlive);
      await stop?.();
      await pointer.stop();
    }
  }
  const child = spawnSync(process.execPath, ['-e', `
    require(${JSON.stringify(require.resolve('../lib/windows-clipboard-events'))})
      .watchWindowsClipboardHeadless(() => {}).then(() => console.log('ready')).catch(error => {
        console.error(error);
        process.exitCode = 1;
      });
  `], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  if (child.error) throw new Error(`独立进程未能退出：${child.error.message}\n${child.stdout}\n${child.stderr}`);
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /ready/);

  let windows = 0;
  const history = createClipboardHistory({ ...historyOptions(), createListenerWindow: () => { ++windows; } });
  try {
    await history.start();
    assert.deepEqual(history.status(), { mode: 'native' });
    assert.equal(windows, 0, '默认原生监听不应创建 BrowserWindow');
  } finally {
    await history.stop();
  }
  console.log(`PASS Windows 消息窗口收发通知、退出时销毁 HWND，最慢 ${Math.ceil(Math.max(...shutdownTimes))} ms，空闲监听允许进程自然退出`);
}

function historyOptions() {
  return {
    clipboard: { read: async () => [{ types: [] }], availableFormats: () => [] },
    isEnabled: () => true,
    sequenceNumber: () => 0,
    onDiagnostic: () => {}
  };
}

async function testHistoryWatcherSelection() {
  let windows = 0;
  let destroyed = 0;
  let stopped = 0;
  const win = { isDestroyed: () => false, destroy: () => { ++destroyed; } };
  const createListenerWindow = () => { ++windows; return win; };
  function watchHeadless(onChange) {
    assert.equal(typeof onChange, 'function');
    return () => { ++stopped; };
  }
  watchHeadless.headless = true;
  const headless = createClipboardHistory({ ...historyOptions(), createListenerWindow, watchNative: watchHeadless });
  await headless.start();
  assert.deepEqual(headless.status(), { mode: 'native' });
  assert.equal(windows, 0);
  await headless.stop();
  assert.equal(stopped, 1);

  const watchWindow = (window, onChange) => {
    assert.equal(window, win);
    assert.equal(typeof onChange, 'function');
    return () => { ++stopped; };
  };
  const fallback = createClipboardHistory({
    ...historyOptions(), createListenerWindow,
    watchNativeHeadless: async () => { throw new Error('headless failed'); },
    watchNative: watchWindow
  });
  await fallback.start();
  assert.deepEqual(fallback.status(), { mode: 'native' });
  await fallback.stop();
  assert.deepEqual([windows, stopped, destroyed], [1, 2, 1]);

  const legacy = createClipboardHistory({ ...historyOptions(), createListenerWindow, watchNative: watchWindow });
  await legacy.start();
  await legacy.stop();
  assert.deepEqual([windows, stopped, destroyed], [2, 3, 2]);

  const polling = createClipboardHistory({
    ...historyOptions(), createListenerWindow,
    watchNativeHeadless: async () => { throw new Error('headless failed'); },
    watchNative: async () => { throw new Error('window failed'); }
  });
  await polling.start();
  assert.deepEqual(polling.status(), { mode: 'polling', error: 'window failed' });
  await polling.stop();
  assert.deepEqual([windows, destroyed], [3, 3]);

  let finishStart;
  const pending = createClipboardHistory({
    ...historyOptions(), createListenerWindow,
    watchNativeHeadless: () => new Promise(resolve => { finishStart = resolve; })
  });
  const starting = pending.start();
  await pending.stop();
  finishStart(() => { ++stopped; });
  await starting;
  assert.deepEqual(pending.status(), { mode: 'off' });
  assert.deepEqual([windows, stopped], [3, 4]);
  console.log('PASS 剪贴板历史优先使用原生监听，兼容窗口监听、轮询回退和启动期间停用');
}

async function main() {
  await testHistoryWatcherSelection();
  if (process.platform === 'win32') await testNativeListener();
  else console.log('SKIP Windows 原生剪贴板监听');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
