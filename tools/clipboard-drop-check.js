'use strict';
// Run with Electron. Exercise real GlobalAlloc/GlobalLock and the production data copy,
// substituting the clipboard owner so tests never change the desktop clipboard.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { app } = require('electron');
app.setPath('userData', fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'suira-workspace-')));
const koffi = require('koffi');
const kernel = koffi.load('kernel32.dll');
const lock = kernel.func('void * __stdcall GlobalLock(uintptr_t memory)');
const unlock = kernel.func('int __stdcall GlobalUnlock(uintptr_t memory)');
const free = kernel.func('uintptr_t __stdcall GlobalFree(uintptr_t memory)');
let received;
let busy = false;
const user = {
  func(signature) {
    if (signature.includes('SetClipboardData')) return (format, handle) => {
      assert.equal(format, 15);
      received = handle;
      return handle;
    };
    if (signature.includes('OpenClipboard')) return () => !busy;
    assert.match(signature, /CloseClipboard|EmptyClipboard/);
    return () => 1;
  }
};
const bindings = { load: dll => dll === 'user32.dll' ? user : kernel };
const api = {};
const mod = { exports: api };
const source = fs.readFileSync(path.join(__dirname, '../lib/clipboard-file-list.js'), 'utf8');
vm.runInNewContext(source, { module: mod, Buffer, process, require: id => {
  assert.equal(id, 'koffi');
  return bindings;
}});
const handle = Buffer.alloc(8);
for (const n of [2, 10, 120]) {
  const paths = Array.from({length:n}, (_, i) => 'C:\\临时测试\\图片 ' + i + '.png');
  const count = 20 + 2 * (paths.join('\0').length + 2);
  mod.exports.copyFileList(handle, paths);
  const pointer = lock(received);
  const bytes = Buffer.from(koffi.decode(pointer, 'uint8_t', count));
  unlock(received);
  free(received);
  assert.equal(bytes.readUInt32LE(), 20);
  assert.equal(bytes.readUInt32LE(16), 1);
  assert.equal(bytes.subarray(20).toString('utf16le'), paths.join('\0') + '\0\0');
}
busy = true;
assert.throws(() => mod.exports.copyFileList(handle, ['a','b']), /占用/);
console.log('PASS Electron multi-image native memory copy, UTF-16 file order and busy clipboard');
app.exit(0);
