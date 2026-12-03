'use strict';

const INPUT_KEYBOARD = 1;
const KEYEVENTF_EXTENDEDKEY = 0x0001;
const KEYEVENTF_KEYUP = 0x0002;

const VK_BACK = 0x08;
const VK_SHIFT = 0x10;
const VK_CONTROL = 0x11;
const VK_MENU = 0x12;
const VK_LEFT = 0x25;
const VK_V = 0x56;
const VK_LWIN = 0x5b;
const VK_RWIN = 0x5c;

const EXTENDED_VKS = new Set([VK_LEFT, VK_LWIN, VK_RWIN]);
const INTERFERING_MODIFIERS = [VK_SHIFT, VK_MENU, VK_LWIN, VK_RWIN, VK_CONTROL];

let cachedNative = undefined;

function loadNativeUser32() {
  if (cachedNative !== undefined) return cachedNative;
  if (process.platform !== 'win32') {
    cachedNative = null;
    return null;
  }
  try {
    const koffi = require('koffi');
    const user32 = koffi.load('user32.dll');
    cachedNative = {
      getForegroundWindow: user32.func('__stdcall', 'GetForegroundWindow', 'uintptr_t', []),
      getAsyncKeyState: user32.func('__stdcall', 'GetAsyncKeyState', 'short', ['int']),
      mapVirtualKey: user32.func('__stdcall', 'MapVirtualKeyW', 'uint32', ['uint32', 'uint32']),
      sendInput: user32.func('__stdcall', 'SendInput', 'uint32', ['uint32', 'void *', 'int']),
      getClipboardSequenceNumber: user32.func('__stdcall', 'GetClipboardSequenceNumber', 'uint32', [])
    };
    return cachedNative;
  } catch {
    cachedNative = null;
    return null;
  }
}

function inputLayout(arch = process.arch) {
  const is32 = arch === 'ia32';
  return { stride: is32 ? 28 : 40, unionOffset: is32 ? 4 : 8 };
}

function writeKeyboardInput(buffer, index, { vk, scan = 0, keyUp = false, extended = EXTENDED_VKS.has(vk) }, arch = process.arch) {
  const { stride, unionOffset } = inputLayout(arch);
  const at = index * stride;
  const flags = (extended ? KEYEVENTF_EXTENDEDKEY : 0) | (keyUp ? KEYEVENTF_KEYUP : 0);
  buffer.writeUInt32LE(INPUT_KEYBOARD, at);
  buffer.writeUInt16LE(vk & 0xffff, at + unionOffset);
  buffer.writeUInt16LE(scan & 0xffff, at + unionOffset + 2);
  buffer.writeUInt32LE(flags >>> 0, at + unionOffset + 4);
  buffer.writeUInt32LE(0, at + unionOffset + 8);
}

function buildExpansionEvents({ backspaceCount = 0, cursorBack = 0, releaseModifiers = [] } = {}) {
  const bs = Math.max(0, Math.min(48, Math.floor(Number(backspaceCount) || 0)));
  const left = Math.max(0, Math.min(200, Math.floor(Number(cursorBack) || 0)));
  const events = [];

  for (const vk of releaseModifiers) {
    events.push({ vk, keyUp: true, extended: EXTENDED_VKS.has(vk) });
  }
  for (let i = 0; i < bs; i += 1) {
    events.push({ vk: VK_BACK, keyUp: false, extended: false });
    events.push({ vk: VK_BACK, keyUp: true, extended: false });
  }
  events.push({ vk: VK_CONTROL, keyUp: false, extended: false });
  events.push({ vk: VK_V, keyUp: false, extended: false });
  events.push({ vk: VK_V, keyUp: true, extended: false });
  events.push({ vk: VK_CONTROL, keyUp: true, extended: false });

  for (let i = 0; i < left; i += 1) {
    events.push({ vk: VK_LEFT, keyUp: false, extended: true });
    events.push({ vk: VK_LEFT, keyUp: true, extended: true });
  }
  return events;
}

function buildExpansionInputBuffer({ backspaceCount = 0, cursorBack = 0, releaseModifiers = [], mapVirtualKey = () => 0, arch = process.arch } = {}) {
  const events = buildExpansionEvents({ backspaceCount, cursorBack, releaseModifiers });
  const { stride } = inputLayout(arch);
  const buffer = Buffer.alloc(stride * events.length);
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    const scan = typeof mapVirtualKey === 'function' ? Number(mapVirtualKey(ev.vk, 0)) || 0 : 0;
    writeKeyboardInput(buffer, i, { ...ev, scan }, arch);
  }
  return { buffer, count: events.length, stride, events };
}

function sendExpansionKeysSync(backspaceCount, cursorBack = 0, expectedHwnd = '', options = {}) {
  const native = options.native || loadNativeUser32();
  if (!native) return false;
  const arch = options.arch || process.arch;
  const expected = /^\d+$/.test(String(expectedHwnd || '')) ? String(expectedHwnd) : '';
  if (expected && expected !== '0') {
    let fg = '';
    try { fg = String(native.getForegroundWindow()); } catch { return false; }
    if (fg !== expected) return false;
  }

  const releaseModifiers = [];
  if (typeof native.getAsyncKeyState === 'function') {
    for (const vk of INTERFERING_MODIFIERS) {
      try {
        if ((native.getAsyncKeyState(vk) & 0x8000) !== 0) releaseModifiers.push(vk);
      } catch {}
    }
  }

  const { buffer, count, stride } = buildExpansionInputBuffer({
    backspaceCount,
    cursorBack,
    releaseModifiers,
    mapVirtualKey: native.mapVirtualKey,
    arch
  });
  if (!count) return true;

  // Final microsecond HWND check right before SendInput dispatch.
  if (expected && expected !== '0') {
    let fg = '';
    try { fg = String(native.getForegroundWindow()); } catch { return false; }
    if (fg !== expected) return false;
  }

  try {
    const sent = Number(native.sendInput(count, buffer, stride)) || 0;
    return sent === count;
  } catch {
    return false;
  }
}

async function sendExpansionKeys(backspaceCount, cursorBack = 0, expectedHwnd = '', options = {}) {
  if (!options.native && process.platform !== 'win32') return false;
  return sendExpansionKeysSync(backspaceCount, cursorBack, expectedHwnd, options);
}

module.exports = {
  INPUT_KEYBOARD,
  KEYEVENTF_EXTENDEDKEY,
  KEYEVENTF_KEYUP,
  VK_BACK,
  VK_SHIFT,
  VK_CONTROL,
  VK_MENU,
  VK_LEFT,
  VK_V,
  VK_LWIN,
  VK_RWIN,
  INTERFERING_MODIFIERS,
  inputLayout,
  loadNativeUser32,
  buildExpansionEvents,
  buildExpansionInputBuffer,
  sendExpansionKeysSync,
  sendExpansionKeys
};
