'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');

const WM_CLIPBOARDUPDATE = 0x031d;
const WM_QUIT = 0x0012;
const WM_CLOSE = 0x0010;

function watchWindowsClipboard(win, onChange, options) {
  if (typeof win === 'function') return watchWindowsClipboardHeadless(win, onChange);
  if (win == null) return watchWindowsClipboardHeadless(onChange, options);

  const ffi = require('koffi');
  const user32 = ffi.load('user32.dll');
  const add = user32.func('__stdcall', 'AddClipboardFormatListener', 'int', ['uintptr_t']);
  const remove = user32.func('__stdcall', 'RemoveClipboardFormatListener', 'int', ['uintptr_t']);
  const handle = win.getNativeWindowHandle();
  const hwnd = handle.length === 8 ? handle.readBigUInt64LE() : handle.readUInt32LE();
  win.hookWindowMessage(WM_CLIPBOARDUPDATE, onChange);
  if (!add(hwnd)) {
    win.unhookWindowMessage(WM_CLIPBOARDUPDATE);
    throw new Error('Windows 未能注册剪贴板通知');
  }
  return () => {
    if (win.isDestroyed()) return;
    remove(hwnd);
    win.unhookWindowMessage(WM_CLIPBOARDUPDATE);
  };
}

async function watchWindowsClipboardHeadless(onChange, { onError } = {}) {
  if (process.platform !== 'win32') throw new Error('原生剪贴板监听仅支持 Windows');

  // Let concurrently started hotkey subscriptions attach their native pump.
  await new Promise(resolve => setImmediate(resolve));
  const shared = require('./native-input-bridge').subscribeClipboard(onChange,onError);
  if (shared) return shared;
  const user32 = require('koffi').load('user32.dll');
  const postQuit = user32.func('__stdcall', 'PostThreadMessageW', 'int', ['uint32', 'uint32', 'uintptr_t', 'intptr_t']);
  const postClose = user32.func('__stdcall', 'PostMessageW', 'int', ['uintptr_t', 'uint32', 'uintptr_t', 'intptr_t']);
  const worker = new Worker(path.join(__dirname, 'windows-clipboard-worker.js'), {
    // The message pump posts notifications, never clipboard images or text.
    resourceLimits: { stackSizeMb: 2, maxYoungGenerationSizeMb: 2 }
  });
  let ready;
  let failure;
  let stopping;
  let exited = false;
  const exit = new Promise(resolve => worker.once('exit', resolve));

  function wake() {
    if (ready && !exited) {
      return postQuit(ready.threadId, WM_QUIT, 0, 0) || postClose(BigInt(ready.hwnd), WM_CLOSE, 0, 0);
    }
    return false;
  }

  function dispose() {
    if (stopping) return stopping;
    if (exited) return exit;
    worker.ref();
    const timeout = wake() ? setTimeout(() => { void worker.terminate(); }, 250) : null;
    if (!timeout) void worker.terminate();
    stopping = exit.finally(() => clearTimeout(timeout));
    return stopping;
  }

  return new Promise((resolve, reject) => {
    worker.on('message', message => {
      if (message.type === 'ready') {
        ready = message;
        // Node joins workers at shutdown, so wake the blocking native call before teardown.
        process.once('beforeExit', dispose);
        process.on('exit', wake);
        worker.postMessage('listen');
        worker.unref();
        resolve(Object.assign(dispose, { hwnd: message.hwnd, threadId: message.threadId }));
      } else if (message.type === 'change') {
        if (!stopping) onChange();
      } else if (message.type === 'error') {
        failure = new Error(message.message);
      }
    });
    worker.on('error', error => { failure = error; });
    worker.once('exit', code => {
      exited = true;
      process.removeListener('beforeExit', dispose);
      process.removeListener('exit', wake);
      const error = failure || new Error(`Windows 剪贴板监听线程退出（${code}）`);
      if (!ready) reject(error);
      else if (!stopping) onError?.(error);
    });
  });
}

watchWindowsClipboard.headless = true;
watchWindowsClipboardHeadless.headless = true;

module.exports = { watchWindowsClipboard, watchWindowsClipboardHeadless };
