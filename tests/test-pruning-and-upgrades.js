'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log('  PASS  ' + name);
    passed += 1;
  } catch (error) {
    console.error('  FAIL  ' + name + ' -> ' + (error?.stack || error?.message || error));
    failed += 1;
  }
}

function httpRequest(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks)
      }));
    });
    req.on('error', reject);
  });
}

(async () => {
  console.log('\n== 1. 彻底移除像素伙伴 companion ==');

  await test('companion 源码、样式与精灵图文件已彻底删除', () => {
    assert.equal(fs.existsSync(path.join(ROOT, 'src', 'companion.js')), false);
    assert.equal(fs.existsSync(path.join(ROOT, 'src', 'companion.css')), false);
    assert.equal(fs.existsSync(path.join(ROOT, 'src', 'art', 'companion-courier.png')), false);
  });

  await test('所有 HTML 页面与工具脚本均无 companion 加载与资产残留', () => {
    const srcFiles = fs.readdirSync(path.join(ROOT, 'src')).filter((f) => f.endsWith('.html'));
    for (const file of srcFiles) {
      const content = fs.readFileSync(path.join(ROOT, 'src', file), 'utf8');
      assert.equal(/companion\.(js|css)/i.test(content), false, `${file} 仍引用 companion`);
    }
    for (const script of ['tools/panel-shot.js', 'tools/notes-check.js', 'tools/clipboardbar-check.js', 'src/liquid-glass.css', 'src/theme.css']) {
      const content = fs.readFileSync(path.join(ROOT, script), 'utf8');
      assert.equal(/companion/i.test(content), false, `${script} 仍残留 companion 引用`);
    }
    const { SuiraStore } = require('../lib/store');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-prune-store-'));
    try {
      const store = new SuiraStore(path.join(tmpDir, 'd.json'));
      const settings = store.getSettings();
      assert.equal('companionEnabled' in settings, false);
      assert.equal('companionStyle' in settings, false);
      assert.equal('companionSize' in settings, false);
      assert.equal('companionMotion' in settings, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  console.log('\n== 2. 移除速记记账弹窗并新增「升格为文档」==');

  await test('速记本已移除 note-ledger 与弹窗并新增 #note-promote-md', () => {
    const html = fs.readFileSync(path.join(ROOT, 'src', 'notes.html'), 'utf8');
    const css = fs.readFileSync(path.join(ROOT, 'src', 'notes.css'), 'utf8');
    const js = fs.readFileSync(path.join(ROOT, 'src', 'notes.js'), 'utf8');
    assert.equal(/note-ledger/i.test(html), false);
    assert.equal(/note-ledger/i.test(css), false);
    assert.equal(/note-ledger/i.test(js), false);
    assert.ok(html.includes('id="note-promote-md"'));
    assert.ok(html.includes('升格为文档'));
    assert.ok(js.includes("workspace.save('markdown'"));
    assert.ok(js.includes("workspace.open('markdown')"));
  });

  await test('IPC 策略仅允许速记窗口向 markdown 工作台升格文档（禁止越权访问 calendar）', async () => {
    const { createWindowBoundary } = require('../lib/window-ipc');
    const ipcMain = new EventEmitter();
    const handlers = new Map();
    ipcMain.handle = (ch, fn) => handlers.set(ch, fn);
    const srcDir = path.join(ROOT, 'src');
    const boundary = createWindowBoundary({
      ipcMain,
      srcDir,
      BrowserWindow: class { constructor() { this.webContents = {}; } }
    });
    const notesWin = boundary.create('notes', {});
    notesWin.webContents.mainFrame = { url: pathToFileURL(path.join(srcDir, 'notes.html')).href };

    let savedPayload = null;
    let openedType = '';
    boundary.handle('workspace:save', (_e, type, payload) => { savedPayload = { type, payload }; return { ok: true }; });
    boundary.handle('workspace:open', (_e, type) => { openedType = type; return { ok: true }; });

    const event = { sender: notesWin.webContents, senderFrame: notesWin.webContents.mainFrame };
    boundary.handle('workspace:open-link', () => ({ ok: true }));
    const openLink = url => handlers.get('workspace:open-link')(event, url);
    assert.equal((await openLink('https://example.org/notes')).ok, true);
    for (const url of ['suira-image://item', 'file:///C:/test', 'javascript:alert(1)', 'https://user:pass@example.org']) {
      assert.equal((await openLink(url)).code, 'IPC_FORBIDDEN');
    }
    const okSave = await handlers.get('workspace:save')(event, 'markdown', { title: '会议纪要', text: '# 会议纪要' });
    assert.equal(okSave.ok, true);
    assert.equal(savedPayload.type, 'markdown');
    const okOpen = await handlers.get('workspace:open')(event, 'markdown');
    assert.equal(okOpen.ok, true);
    assert.equal(openedType, 'markdown');

    const deniedSave = await handlers.get('workspace:save')(event, 'calendar', { title: '越权' });
    assert.equal(deniedSave.ok, false);
    assert.equal(deniedSave.code, 'IPC_FORBIDDEN');
  });

  console.log('\n== 3. 原生 SendInput 短语展开 ==');

  await test('lib/snippet-expander.js 已淘汰 powershell.exe 与 SendKeys', () => {
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'snippet-expander.js'), 'utf8');
    assert.equal(/powershell\.exe|SendKeys::SendWait|Windows\.Forms/i.test(src), false);
    assert.ok(src.includes('native-key-sender'));
  });

  await test('native-key-sender 正确构造 x64 40 字节对齐 INPUT 数组、释放干扰修饰键并执行 HWND 校验', async () => {
    const {
      INPUT_KEYBOARD,
      KEYEVENTF_EXTENDEDKEY,
      KEYEVENTF_KEYUP,
      VK_BACK,
      VK_SHIFT,
      VK_CONTROL,
      VK_V,
      VK_LEFT,
      buildExpansionInputBuffer,
      sendExpansionKeys
    } = require('../lib/native-key-sender');

    // 1. Validate x64 40-byte aligned struct layout
    const built = buildExpansionInputBuffer({
      backspaceCount: 3,
      cursorBack: 2,
      releaseModifiers: [VK_SHIFT],
      mapVirtualKey: (vk) => (vk === VK_V ? 0x2f : vk === VK_BACK ? 0x0e : 0x1d),
      arch: 'x64'
    });
    // 1 modifier up + 3*2 backspaces + 4 Ctrl+V + 2*2 left arrows = 15 events
    assert.equal(built.stride, 40);
    assert.equal(built.count, 15);
    assert.equal(built.buffer.length, 15 * 40);

    const readEv = (i) => ({
      type: built.buffer.readUInt32LE(i * 40),
      vk: built.buffer.readUInt16LE(i * 40 + 8),
      scan: built.buffer.readUInt16LE(i * 40 + 10),
      flags: built.buffer.readUInt32LE(i * 40 + 12)
    });
    // First event releases held Shift
    assert.deepEqual(readEv(0), { type: INPUT_KEYBOARD, vk: VK_SHIFT, scan: 0x1d, flags: KEYEVENTF_KEYUP });
    // Backspace down/up
    assert.equal(readEv(1).vk, VK_BACK);
    assert.equal(readEv(1).flags, 0);
    assert.equal(readEv(2).vk, VK_BACK);
    assert.equal(readEv(2).flags, KEYEVENTF_KEYUP);
    // Ctrl+V sequence starts at index 1 + 6 = 7
    assert.equal(readEv(7).vk, VK_CONTROL);
    assert.equal(readEv(7).flags, 0);
    assert.equal(readEv(8).vk, VK_V);
    assert.equal(readEv(8).flags, 0);
    assert.equal(readEv(9).vk, VK_V);
    assert.equal(readEv(9).flags, KEYEVENTF_KEYUP);
    assert.equal(readEv(10).vk, VK_CONTROL);
    assert.equal(readEv(10).flags, KEYEVENTF_KEYUP);
    // Extended Left arrow at index 11..14
    assert.equal(readEv(11).vk, VK_LEFT);
    assert.equal(readEv(11).flags, KEYEVENTF_EXTENDEDKEY);
    assert.equal(readEv(12).vk, VK_LEFT);
    assert.equal(readEv(12).flags, KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP);

    // 2. Validate HWND guard blocks mismatched foreground window with 0 SendInput calls
    let calls = 0;
    const mismatchOk = await sendExpansionKeys(4, 1, '12345', {
      arch: 'x64',
      native: {
        getForegroundWindow: () => 99999n,
        getAsyncKeyState: () => 0,
        mapVirtualKey: () => 0,
        sendInput: () => { calls += 1; return 0; }
      }
    });
    assert.equal(mismatchOk, false);
    assert.equal(calls, 0);

    // 3. Validate matching HWND dispatches SendInput in <15ms
    let sentArgs = null;
    const t0 = performance.now();
    const matchOk = await sendExpansionKeys(5, 2, '12345', {
      arch: 'x64',
      native: {
        getForegroundWindow: () => 12345n,
        getAsyncKeyState: (vk) => (vk === VK_SHIFT ? -32768 : 0),
        mapVirtualKey: () => 1,
        sendInput: (n, buf, cbSize) => { sentArgs = { n, len: buf.length, cbSize }; return n; }
      }
    });
    const elapsedMs = performance.now() - t0;
    assert.equal(matchOk, true);
    assert.equal(sentArgs.cbSize, 40);
    assert.equal(sentArgs.n, 1 + 10 + 4 + 4);
    assert.equal(sentArgs.len, sentArgs.n * 40);
    assert.ok(elapsedMs < 15, `native SendInput 展开耗时 ${elapsedMs.toFixed(2)}ms 超出 15ms 预算`);
  });

  console.log('\n== 4. 日历默认激活待办视图与会议链接一键打开 ==');

  await test('日历默认激活 todo 待办视图且保留倒数日入口，支持提取 https:// 会议链接', () => {
    const wsJs = fs.readFileSync(path.join(ROOT, 'src', 'workspace.js'), 'utf8');
    assert.match(wsJs, /let\s+agendaMode\s*=\s*'todo'/);
    assert.ok(wsJs.includes('<button data-agenda="todo" class="is-active" aria-pressed="true">'));
    assert.ok(wsJs.includes('<button data-agenda="countdown" aria-pressed="false">'));
    assert.ok(wsJs.includes('data-open-url='));
    assert.ok(wsJs.includes('打开链接'));

    const { extractEventMeetingUrl } = require('../lib/workspace');
    assert.equal(
      extractEventMeetingUrl({ meta: { location: '腾讯会议 https://meeting.tencent.com/dm/abc123456。' }, text: '' }),
      'https://meeting.tencent.com/dm/abc123456'
    );
    assert.equal(
      extractEventMeetingUrl({ meta: { location: '302 会议室' }, text: '请提前入会：https://vc.feishu.cn/j/987654321，带上文档' }),
      'https://vc.feishu.cn/j/987654321'
    );
    assert.equal(
      extractEventMeetingUrl({ meta: { location: '线下咖啡厅' }, text: '无链接备注' }),
      ''
    );

    const ipcSrc = fs.readFileSync(path.join(ROOT, 'lib', 'window-ipc.js'), 'utf8');
    assert.match(ipcSrc, /calendar:\s*`[^`]*workspace:open-link/);
  });

  console.log('\n== 5. 长截图自动平滑滚动拼接 ==');

  await test('自动滚动只在鼠标下仍是截图目标窗口时发送系统滚轮', async () => {
    const { sendWheelPulse } = require('../lib/wheel-scroller');
    const sent = [];
    const posted = [];
    const native = {
      getCursorPos: point => { point.x = 600; point.y = 450; return 1; },
      windowFromPoint: point => point.x === 600 ? 77777n : 12345n,
      getWindowPid: (hwnd, buffer) => { buffer.writeUInt32LE(hwnd === 12345n ? 4242 : 9999, 0); return 1; },
      isWindow: () => 1,
      postMessage: hwnd => { posted.push(hwnd); return 1; },
      sendInput: () => { sent.push(true); return 1; }
    };
    const options = {
      x: 500, y: 400, targetHwnd: '12345', targetPid: 4242, ownerPid: 1000,
      captureRect: { x: 100, y: 100, width: 800, height: 600 }, native
    };
    assert.equal(sendWheelPulse({ ...options, preferSendInput: true }), true);
    assert.deepEqual(posted, [12345n]);
    assert.equal(sent.length, 0, 'other application under cursor must not receive SendInput');

    native.postMessage = () => 0;
    assert.equal(sendWheelPulse(options), false);
    assert.equal(sent.length, 0, 'failed PostMessage must not enable SendInput on another application');

    native.windowFromPoint = () => 12345n;
    assert.equal(sendWheelPulse({ ...options, preferSendInput: true }), true);
    assert.equal(sent.length, 1, 'the captured target under cursor may receive SendInput');
  });

  await test('wheel-scroller 正确构造 40 字节 MOUSEINPUT 滚轮脉冲并在连续 4 次无位移后自动收尾', async () => {
    const {
      INPUT_MOUSE,
      MOUSEEVENTF_WHEEL,
      WM_MOUSEWHEEL,
      buildWheelInputBuffer,
      sendWheelPulse,
      AutoWheelScroller
    } = require('../lib/wheel-scroller');

    const { buffer, stride } = buildWheelInputBuffer(-240, 'x64');
    assert.equal(stride, 40);
    assert.equal(buffer.length, 40);
    assert.equal(buffer.readUInt32LE(0), INPUT_MOUSE);
    assert.equal(buffer.readInt32LE(16), -240);
    assert.equal(buffer.readUInt32LE(20), MOUSEEVENTF_WHEEL);

    // 验证 sendWheelPulse 默认走不抢鼠标的 WM_MOUSEWHEEL，绝不调用 SetCursorPos；
    // 命中其他无关进程窗口时拒绝发送；光标在选区外不误发 SendInput
    const postedMsgs = [];
    let sendInputCalls = 0;
    const wheelOk = sendWheelPulse({
      x: 500,
      y: 400,
      wheelDelta: -240,
      targetHwnd: '12345',
      targetPid: 4242,
      captureRect: { x: 100, y: 100, width: 800, height: 600 },
      native: {
        windowFromPoint: () => 98765n,
        getWindowPid: (_h, buf) => { buf.writeUInt32LE(4242, 0); return 1; },
        getRootWindow: () => 12345n,
        postMessage: (hwnd, msg, wp, lp) => { postedMsgs.push({ hwnd, msg, wp, lp }); return 1; },
        getCursorPos: (pt) => { pt.x = 10; pt.y = 10; return 1; },
        sendInput: () => { sendInputCalls += 1; return 1; }
      }
    });
    assert.equal(wheelOk, true);
    assert.equal(postedMsgs.length, 1);
    assert.equal(postedMsgs[0].hwnd, 98765n);
    assert.equal(postedMsgs[0].msg, WM_MOUSEWHEEL);
    assert.equal(sendInputCalls, 0);

    // 焦点异步校验期间若其他进程覆盖探测点，不得回退到已捕获的旧句柄
    let foregroundHwnd = 12345n;
    let hitHwnd = 12345n;
    const raceMsgs = [];
    const raceScroller = new AutoWheelScroller({
      point: { x: 500, y: 400 },
      targetHwnd: '12345',
      targetPid: 4242,
      canSendPulse: async () => {
        assert.equal(foregroundHwnd, 12345n);
        await Promise.resolve();
        foregroundHwnd = 77777n;
        hitHwnd = 77777n;
        return true;
      },
      sendPulse: options => sendWheelPulse({
        ...options,
        ownerPid: 1000,
        native: {
          windowFromPoint: () => hitHwnd,
          getWindowPid: (hwnd, buffer) => {
            buffer.writeUInt32LE(hwnd === 12345n ? 4242 : 9999, 0);
            return 1;
          },
          isWindow: () => 1,
          postMessage: hwnd => { raceMsgs.push(hwnd); return 1; }
        }
      }),
      onPulse: async () => ({ stopped: true })
    });
    raceScroller.running = true;
    raceScroller.generation = 1;
    await raceScroller._tick(1);
    assert.equal(foregroundHwnd, 77777n);
    assert.deepEqual(raceMsgs, []);

    // 同进程的另一个顶层窗口覆盖探测点时，PID 相同也不能代替目标句柄校验。
    const sameProcessMessages = [];
    const sameProcessResult = sendWheelPulse({
      x: 500,
      y: 400,
      targetHwnd: '12345',
      targetPid: 4242,
      ownerPid: 1000,
      native: {
        windowFromPoint: () => 77777n,
        getWindowPid: (_hwnd, buffer) => { buffer.writeUInt32LE(4242, 0); return 1; },
        isWindow: () => 1,
        getRootWindow: hwnd => hwnd,
        postMessage: hwnd => { sameProcessMessages.push(hwnd); return 1; }
      }
    });
    assert.equal(sameProcessResult, false);
    assert.deepEqual(sameProcessMessages, []);

    const childWindowMessages = [];
    const childWindowResult = sendWheelPulse({
      x: 500,
      y: 400,
      targetHwnd: '12345',
      targetPid: 4242,
      ownerPid: 1000,
      native: {
        windowFromPoint: () => 77778n,
        getWindowPid: (_hwnd, buffer) => { buffer.writeUInt32LE(4242, 0); return 1; },
        isWindow: () => 1,
        getRootWindow: hwnd => hwnd === 77778n ? 12345n : hwnd,
        postMessage: hwnd => { childWindowMessages.push(hwnd); return 1; }
      }
    });
    assert.equal(childWindowResult, true);
    assert.deepEqual(childWindowMessages, [77778n]);

    // 若回退句柄已被系统复用给其他进程（PID 不符），则绝不发送滚轮消息
    const recycledMsgs = [];
    const recycledOk = sendWheelPulse({
      x: 500,
      y: 400,
      wheelDelta: -240,
      targetHwnd: '12345',
      targetPid: 4242,
      captureRect: { x: 100, y: 100, width: 800, height: 600 },
      native: {
        windowFromPoint: () => 77777n,
        getWindowPid: (_h, buf) => { buf.writeUInt32LE(9999, 0); return 1; },
        isWindow: () => 1,
        postMessage: (hwnd, msg) => { recycledMsgs.push({ hwnd, msg }); return 1; }
      }
    });
    assert.equal(recycledOk, false);
    assert.equal(recycledMsgs.length, 0);

    // 2 advancing frames followed by 4 stalled frames -> auto-done with reason 'bottom'
    let pulseCalls = 0;
    let donePayload = null;
    const states = [];
    const scroller = new AutoWheelScroller({
      point: { x: 500, y: 400 },
      intervalMs: 80,
      wheelDelta: -240,
      maxStallPulses: 4,
      maxFrames: 20,
      sendPulse: (args) => {
        assert.equal(args.x, 500);
        assert.equal(args.y, 400);
        assert.equal(args.wheelDelta, -240);
        pulseCalls += 1;
        return true;
      },
      onPulse: async () => {
        if (pulseCalls <= 2) return { advanced: true, frames: pulseCalls + 1 };
        return { advanced: false, frames: 3 };
      },
      onDone: (info) => { donePayload = info; },
      onStateChange: (active) => { states.push(active); }
    });

    assert.equal(scroller.start(), true);
    await new Promise((resolve) => {
      const check = () => (donePayload ? resolve() : setTimeout(check, 20));
      setTimeout(check, 20);
    });
    assert.equal(scroller.running, false);
    assert.equal(pulseCalls, 6); // 2 advanced + 4 stalled
    assert.equal(donePayload.reason, 'bottom');
    assert.deepEqual(states, [true, false]);

    // Verify dispose prevents any further ticks
    const before = pulseCalls;
    scroller.dispose();
    assert.equal(scroller.start(), false);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(pulseCalls, before);

    // Verify LongCaptureSession autoScrolling stops on pause/stop
    const { LongCaptureSession } = require('../lib/long-capture-session');
    let autoStopped = 0;
    const frame = { width: 120, height: 240, data: Buffer.alloc(120 * 240 * 4) };
    const session = new LongCaptureSession({
      first: frame,
      target: { hwnd: '1', pid: 1 },
      capture: async () => frame,
      current: async () => ({ hwnd: '1', pid: 1 }),
      onAutoScrollStop: () => { autoStopped += 1; },
      auto: false
    });
    session.setAutoScrolling(true);
    assert.equal(session.state().autoScrolling, true);
    session.pause();
    assert.equal(session.state().autoScrolling, false);
    assert.equal(autoStopped, 1);
    await session.stop();
  });

  await test('长截图关闭时立即销毁滚轮；在途的窗口校验不能补发脉冲', async () => {
    const { AutoWheelScroller } = require('../lib/wheel-scroller');
    let release, checked;
    const pending = new Promise(resolve => { release = resolve; });
    const entered = new Promise(resolve => { checked = resolve; });
    let sent = 0;
    const scroller = new AutoWheelScroller({
      canSendPulse: () => { checked(); return pending; },
      sendPulse: () => { sent++; return true; }
    });
    scroller.start();
    const tick = scroller._tick(scroller.generation);
    await entered;
    scroller.dispose();
    assert.equal(scroller.running, false);
    assert.equal(scroller.timer, null);
    release(true);
    await tick;
    assert.equal(sent, 0);

    const blocked = new AutoWheelScroller({ canSendPulse: async () => false, sendPulse: () => { sent++; } });
    blocked.start();
    await blocked._tick(blocked.generation);
    assert.equal(blocked.running, false);
    assert.equal(sent, 0);
  });

  await test('长截图控制条与 IPC 已接入 longCapture:toggleAutoScroll', () => {
    const html = fs.readFileSync(path.join(ROOT, 'src', 'long-capture.html'), 'utf8');
    const js = fs.readFileSync(path.join(ROOT, 'src', 'long-capture.js'), 'utf8');
    const preload = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');
    const winIpc = fs.readFileSync(path.join(ROOT, 'lib', 'window-ipc.js'), 'utf8');
    assert.ok(html.includes('id="long-autoscroll"'));
    assert.ok(js.includes('toggleAutoScroll'));
    assert.ok(preload.includes('longCapture:toggleAutoScroll'));
    assert.ok(winIpc.includes('longCapture:toggleAutoScroll'));
  });

  console.log('\n== 6. 局域网扫码互传升级为一级入口与双向原图/文件直传 ==');

  await test('lan-share 已加入 TOOLBOX_TOOLS、PANEL_ACTIONS、panel-actions、tool-art 与剪贴板条', async () => {
    const { TOOLBOX_TOOLS, PANEL_ACTIONS } = require('../lib/keybindings');
    const { createPanelActions } = require('../lib/panel-actions');
    const toolArt = require('../src/tool-art');

    assert.ok(TOOLBOX_TOOLS.some((t) => t.id === 'lan-share' && t.implemented));
    assert.ok(PANEL_ACTIONS['lan-share'] && PANEL_ACTIONS['lan-share'].implemented);
    assert.equal(toolArt.has('lan-share'), true);
    assert.ok(toolArt.render('lan-share').includes('<svg'));

    let lanOpened = 0;
    const pa = createPanelActions({
      store: { listItems: () => [] },
      actions: {},
      openLanShare: async () => { lanOpened += 1; return { ok: true }; }
    });
    const res = await pa.run('lan-share');
    assert.deepEqual(res, { ok: true, closePanel: true });
    assert.equal(lanOpened, 1);

    const barHtml = fs.readFileSync(path.join(ROOT, 'src', 'clipboardbar.html'), 'utf8');
    assert.ok(barHtml.includes('id="bar-lan-share"'));
  });

  await test('LanTransferServer 支持电脑→手机原图/文件流式下载、Token 鉴权与防路径穿越', async () => {
    const { LanTransferServer, renderMobilePage } = require('../lib/lan-transfer');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-lan-bi-'));
    const sampleFilePath = path.join(tmpDir, '季度方案.txt');
    const sampleContent = Buffer.from('随序双向局域网互传测试文件内容-2026', 'utf8');
    fs.writeFileSync(sampleFilePath, sampleContent);
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

    const server = new LanTransferServer({
      uploadDir: path.join(tmpDir, 'uploads'),
      getPcText: async () => '来自电脑剪贴板的会议纪要'
    });
    try {
      const started = await server.start('127.0.0.1');
      assert.equal(started.ok, true);
      const base = `http://127.0.0.1:${started.port}`;
      const tok = server.token;

      const imgMeta = server.shareImage({ id: 'shot1', name: '高清截图.png', buffer: fakePng, mime: 'image/png' });
      const fileMeta = server.shareFile({ id: 'doc1', name: '季度方案.txt', filePath: sampleFilePath });
      assert.equal(imgMeta.kind, 'image');
      assert.equal(fileMeta.kind, 'file');

      // 1. Missing/bad token rejected with 403
      const deniedList = await httpRequest(`${base}/api/shared-items?token=wrong`);
      assert.equal(deniedList.status, 403);
      const deniedDl = await httpRequest(`${base}/api/download/shot1?token=wrong`);
      assert.equal(deniedDl.status, 403);

      // 2. Valid token lists shared items without leaking local filePath
      const listRes = await httpRequest(`${base}/api/shared-items?token=${tok}`);
      assert.equal(listRes.status, 200);
      const listJson = JSON.parse(listRes.body.toString('utf8'));
      assert.equal(listJson.ok, true);
      assert.equal(listJson.pcText, '来自电脑剪贴板的会议纪要');
      assert.equal(listJson.items.length, 2);
      assert.equal(JSON.stringify(listJson).includes(tmpDir), false, '不得向手机暴露本机绝对路径');

      // 3. Download original PNG (inline preview & attachment)
      const imgInline = await httpRequest(`${base}/api/download/shot1?token=${tok}&inline=1`);
      assert.equal(imgInline.status, 200);
      assert.equal(imgInline.headers['content-type'], 'image/png');
      assert.equal(imgInline.headers['x-content-type-options'], 'nosniff');
      assert.match(imgInline.headers['content-disposition'], /^inline;/);
      assert.equal(imgInline.body.equals(fakePng), true);

      // 4. Download local file stream
      const fileDl = await httpRequest(`${base}/api/download/doc1?token=${tok}`);
      assert.equal(fileDl.status, 200);
      assert.match(fileDl.headers['content-type'], /^text\/plain/);
      assert.match(fileDl.headers['content-disposition'], /^attachment;/);
      assert.equal(fileDl.body.equals(sampleContent), true);

      // 5. Path traversal attempts blocked with 400
      for (const evil of ['..%2F..%2Fpackage.json', '..%5cpackage.json', 'a/b', '../secret']) {
        const res = await httpRequest(`${base}/api/download/${evil}?token=${tok}`);
        assert.ok([400, 404].includes(res.status), `路径穿越 ${evil} 返回状态码 ${res.status}`);
        assert.notEqual(res.status, 200);
      }

      // 6. Mobile page renders both PC shared section & multi-file upload
      const pageHtml = renderMobilePage(tok);
      assert.ok(pageHtml.includes('/api/shared-items'));
      assert.ok(pageHtml.includes('type="file" multiple'));
      assert.ok(pageHtml.includes('下载原图'));
    } finally {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  console.log(`\n========== ${passed} 通过 / ${failed} 失败 ==========`);
  if (failed > 0) process.exit(1);
})();
