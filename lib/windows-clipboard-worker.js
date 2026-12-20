'use strict';

const { parentPort } = require('node:worker_threads');

const WM_CLIPBOARDUPDATE = 0x031d;
const WM_CLOSE = 0x0010;

async function listen() {
  const ffi = require('koffi');
  // This dedicated message pump only receives a window message and sequence ID.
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

listen()
  .catch(error => parentPort.postMessage({ type: 'error', message: error.message }))
  .finally(() => parentPort.close());
