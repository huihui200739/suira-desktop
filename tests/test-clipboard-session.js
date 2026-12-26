'use strict';
const assert=require('node:assert/strict');const {clipboardTarget,currentPasteTarget}=require('../lib/clipboard-session');
const owner=10,A={hwnd:'101',pid:20,processStartedAt:100,title:'聊天 A'},B={hwnd:'202',pid:30,processStartedAt:200,title:'ChatGPT 当前聊天'},self={hwnd:'303',pid:owner};
const a=clipboardTarget(A,owner),b=clipboardTarget(B,owner);
assert.equal(a.hwnd,'101');assert.equal(b.hwnd,'202');
assert.equal(clipboardTarget(self,owner),null,'自己的窗口不能回退到历史窗口');
assert.equal(clipboardTarget(null,owner),null,'查询失败不能复用旧目标');
assert.equal(clipboardTarget(self,owner,b).hwnd,'202','面板到历史条的本次交接保持当前聊天');
assert.equal(clipboardTarget(B,owner,a).hwnd,'202','实际前台覆盖面板目标');
assert.equal(currentPasteTarget(B,owner,a,true).hwnd,'202','提交时已切到 B，使用 B');
assert.equal(currentPasteTarget(self,owner,b,true).hwnd,'202','历史条临时获焦时使用本次目标');
assert.equal(currentPasteTarget(self,owner,a,false),null,'过期历史条不能沿用旧目标');
assert.equal(currentPasteTarget(null,owner,a,true),null);
console.log('PASS 剪贴板每次绑定当前窗口，面板交接、窗口切换与过期会话不复用旧目标');

// Exercise the actual IPC and paste decision with fake foreground/clipboard boundaries.
async function testBatchPaste() {
  const path = require('node:path');
  const source = require('node:fs').readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const paste = source.slice(source.indexOf('async function tryReturnToTarget('), source.indexOf('async function focusWindowForReturn('));
  const ipc = source.slice(source.indexOf("  windowIpc.handle('clipboard-bar:send-images'"), source.indexOf("  windowIpc.handle('clipboard-bar:copy-text'"));
  let send, written, current = A, busy = false, hides = 0, pastes = 0;
  const win = { isVisible: () => true, isDestroyed: () => false, webContents: {} };
  const file = id => path.resolve('test-' + id + '.png');
  const sandbox = {
    windowIpc: { handle(channel, fn) { send = fn; } },
    clipboardBarWindow: win, clipboardShowRevision: 3, clipboardSessionTarget: a, clipboardClickTarget: null,
    process: { pid: owner }, path, fsp: { stat: async () => ({ isFile: () => true, size: 123 }) },
    store: { getSettings: () => ({}), getItem: id => ({ kind:'image', filePath:file(id) }) },
    currentPasteTarget, decideCommit: require('../lib/return-target').decideCommit,
    queryForeground: async () => self,
    islandModel: { isShelfablePath: path.isAbsolute },
    panelNative: { foreground: () => self, allowForeground() {} },
    foregroundProbe: {
      start: async () => {}, query: async () => current,
      pasteTo: async target => { assert.equal(target.hwnd, A.hwnd); pastes++; return { ok:true }; }
    },
    writeClipboardFileList(bar, files) {
      if (busy) throw Error('剪贴板正被占用');
      written = Array.from(files);
    },
    hideClipboardBar: () => hides++
  };
  require('node:vm').runInNewContext(paste + '\n' + ipc, sandbox);
  const request = () => send({sender:win.webContents}, ['b','a','b']);
  const first = request();
  assert.equal((await request()).ok, false, 'ignore double click while originals are being checked');
  assert.equal((await first).pasted, true);
  assert.deepEqual(written, [file('b'),file('a')]);
  assert.equal(hides, 1);
  current = B;
  const mismatch = await request();
  assert.equal(mismatch.copied, true);
  assert.equal(mismatch.canPaste, false);
  assert.equal(hides, 1, 'keep the manual paste hint visible');
  busy = true;
  assert.match((await request()).error, /占用/);
  assert.equal(pastes, 1);
  assert.equal(win.__pastingHistory, false);
  const bytes = Buffer.from('verified fixture');
  const item = {kind:'image',filePath:file('a')};
  const single = () => sandbox.tryReturnToTarget(item, 'return-and-paste', {clipboardBar:win, target:a, revision:3});
  Object.assign(sandbox, {
    hashBuffer() {},
    readStoredPng: async () => bytes,
    loadClipboardNativeImage: async () => { throw Error('should not decode indexed PNG'); },
    writeClipboardImage: async (image, options) => {
      if (!options.beforeWrite()) throw Error('stale');
      assert.equal(image, null);
      assert.equal(options.png, bytes);
    }
  });
  current = A;
  assert.equal((await single()).pasted, true);
  busy = false;
  for (const processName of ['Weixin', 'WeChat.exe']) {
    current = {...A, processName};
    written = null;
    assert.equal((await single()).pasted, true);
    assert.deepEqual(written, [item.filePath], 'WeChat accepts a single original file');
  }
  written = null;
  await sandbox.tryReturnToTarget(item, 'copy-only', {clipboardBar:win, target:a, revision:3});
  assert.equal(written, null, 'manual copy still uses PNG');
  current = {...B, processName:'Weixin'};
  assert.equal((await single()).canPaste, false);
  assert.equal(written, null, 'a swapped target cannot receive file paths');
  current = B;
  assert.equal((await single()).canPaste, false);
  sandbox.readStoredPng = async () => { sandbox.clipboardShowRevision++; return bytes; };
  assert.equal((await single()).copyFailed, true);
  assert.equal(pastes, 4);
  const handlers = new Map();
  let focused = true, copied;
  const workbench = { webContents:{}, isDestroyed:()=>false, isFocused:()=>focused };
  Object.assign(sandbox, {
    windowIpc:{handle:(name, fn)=>handlers.set(name,fn)},
    mainWindow:workbench, quickWindow:null, clipboardPreviewWindow:null, overlayWindow:null,
    textToolWindows:new Map(), hideQuickPanel(){},
    showMain(page, target) {
      assert.equal(page, 'library');
      workbench.__pasteTarget = target;
      sandbox.clipboardSessionTarget = null; // bar loses focus during handoff
    },
    writeClipboardText:async text=>{ copied=text; },
    store:{getSettings:()=>({pasteAfterCopy:false}),getItem:()=>({kind:'text',text:'Alpha'})}
  });
  const register = name => {
    const start = source.indexOf("  windowIpc.handle('" + name + "'");
    require('node:vm').runInNewContext(source.slice(start, source.indexOf('\n  });', start)+6), sandbox);
  };
  register('quick:show-main');
  register('return:commit');
  const open = () => handlers.get('quick:show-main')({sender:win.webContents},'library');
  const commit = intent => handlers.get('return:commit')({sender:workbench.webContents},{itemId:'alpha',intent});
  current = A;
  sandbox.clipboardSessionTarget = a;
  assert.ok((await open()).ok);
  assert.equal(workbench.__pasteTarget,a);
  assert.equal((await commit('copy-only')).canPaste,false);
  assert.equal(copied,'Alpha');
  assert.equal((await commit('return-and-paste')).pasted,true);
  current = B;
  assert.equal((await commit('return-and-paste')).canPaste,false);
  current = null;
  assert.equal((await commit('return-and-paste')).canPaste,false);
  sandbox.foregroundProbe.query = async () => { focused = false; return A; };
  assert.equal((await commit('return-and-paste')).canPaste,false);
  sandbox.clipboardClickTarget = Promise.resolve(a);
  const stale = open();
  sandbox.clipboardShowRevision++;
  assert.equal((await stale).ok,false);
  assert.equal(pastes,5);
  console.log('PASS history to library preserves explicit paste only for the current focused session');
  console.log('PASS single image reuses PNG, checks target and rejects stale windows');
  console.log('PASS multi-image IPC handles double click, preserves order and keeps failed paste visible');
}
testBatchPaste().catch(error => { console.error(error); process.exitCode=1; });
