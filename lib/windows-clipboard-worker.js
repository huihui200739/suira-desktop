'use strict';

const { parentPort, workerData } = require('node:worker_threads');

const WM_CLIPBOARDUPDATE = 0x031d;
const WM_CLOSE = 0x0010;

async function listen({wake, flag} = {}) {
  const ffi = require('koffi');
  // Only notification metadata crosses the worker boundary.
  ffi.config({ sync_stack_size: 1024 * 1024, sync_heap_size: 128 * 1024 });
  const user32 = ffi.load('user32.dll');
  const kernel32 = ffi.load('kernel32.dll');
  const point = ffi.struct('POINT', { x: 'int32', y: 'int32' });
  const msg = ffi.struct('MSG', {
    hwnd: 'uintptr_t', message: 'uint32', wParam: 'uintptr_t', lParam: 'intptr_t',
    time: 'uint32', pt: point, lPrivate: 'uint32'
  });
  const pointerSize = ffi.sizeof('uintptr_t');
  // MSG includes lPrivate and aligns WPARAM after the 32-bit message field.
  if (ffi.sizeof(msg) !== (pointerSize === 8 ? 48 : 32) || ffi.offsetof(msg, 'wParam') !== pointerSize * 2) {
    throw new Error('Windows 剪贴板监听的 MSG 结构布局不匹配');
  }
  const hwndMessage = BigInt.asUintN(pointerSize * 8, -3n);

  const createWindow = user32.func('__stdcall', 'CreateWindowExW', 'uintptr_t', [
    'uint32', 'str16', 'str16', 'uint32', 'int32', 'int32', 'int32', 'int32',
    'uintptr_t', 'uintptr_t', 'uintptr_t', 'void *'
  ]);
  const destroyWindow = user32.func('__stdcall', 'DestroyWindow', 'int', ['uintptr_t']);
  const addListener = user32.func('__stdcall', 'AddClipboardFormatListener', 'int', ['uintptr_t']);
  const removeListener = user32.func('__stdcall', 'RemoveClipboardFormatListener', 'int', ['uintptr_t']);
  const getMessage = user32.func('int __stdcall GetMessageW(_Out_ MSG *msg, uintptr_t hwnd, uint32 min, uint32 max)');
  const getThreadId = kernel32.func('__stdcall', 'GetCurrentThreadId', 'uint32', []);
  const getLastError = kernel32.func('__stdcall', 'GetLastError', 'uint32', []);

  const hwnd = createWindow(0, 'STATIC', 'SuiraClipboardListener', 0, 0, 0, 0, 0, hwndMessage, 0, 0, null);
  if (!hwnd) throw new Error(`Windows 未能创建剪贴板监听窗口（${getLastError()}）`);

  try {
    if (wake) {
      // One sleeping thread can service both input DLL wakeups and the
      // message-only window. The parent subscribes to clipboard events on demand.
      const wait = user32.func('uint32 __stdcall MsgWaitForMultipleObjectsEx(uint32 count, const uintptr_t *handles, uint32 ms, uint32 mask, uint32 flags)');
      const peek = user32.func('int __stdcall PeekMessageW(_Out_ MSG *msg, uintptr_t hwnd, uint32 min, uint32 max, uint32 remove)');
      const handles = [wake];
      parentPort.postMessage({ type:'ready', hwnd:String(hwnd), threadId:getThreadId() });
      const message = {};
      while (!Atomics.load(flag,0)) {
        const rc = wait(1, handles, 0xffffffff, 0x04ff, 4); // QS_ALLINPUT, MWMO_INPUTAVAILABLE
        if (rc > 1) throw new Error('原生输入事件等待失败');
        if (Atomics.load(flag,0)) break;
        if (rc === 0) parentPort.postMessage('drain');
        else {
          let changed = false;
          for (let n=0; n<32 && peek(message,0,0,0,1); n++) {
            if (message.message === 0x12 || (message.hwnd === hwnd && message.message === WM_CLOSE)) return;
            if (message.hwnd === hwnd && message.message === WM_CLIPBOARDUPDATE) changed = true;
          }
          if (changed) parentPort.postMessage('change');
        }
      }
      return;
    }
    if (!addListener(hwnd)) throw new Error(`Windows 未能注册剪贴板通知（${getLastError()}）`);
    try {
      // Wait until the parent has the thread ID and can wake GetMessageW during shutdown.
      const listening = new Promise(resolve => parentPort.once('message', resolve));
      parentPort.postMessage({ type: 'ready', hwnd: String(hwnd), threadId: getThreadId() });
      await listening;
      const message = {};
      while (true) {
        const result = getMessage(message, 0, 0, 0);
        if (result < 0) throw new Error(`Windows 未能读取剪贴板通知（${getLastError()}）`);
        if (result === 0 || (message.hwnd === hwnd && message.message === WM_CLOSE)) break;
        if (message.hwnd === hwnd && message.message === WM_CLIPBOARDUPDATE) {
          parentPort.postMessage({ type: 'change' });
        }
      }
    } finally {
      removeListener(hwnd);
    }
  } finally {
    destroyWindow(hwnd);
  }
}

listen(workerData || {})
  .catch(error => parentPort.postMessage({ type: 'error', message: error.message }))
  .finally(() => parentPort.close());
