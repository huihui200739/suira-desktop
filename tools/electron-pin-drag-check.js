'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const { connect } = require('./runtime-client');

// Use desktop input on the dedicated Windows release runner and for explicit local tests.
// Local npm test otherwise sends window-local input without moving the user's mouse.
const root = path.resolve(__dirname, '..');
const nativeMouse = process.argv.includes('--native-mouse') ||
  (process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true');
const forcedDpi = process.env.SUIRA_TEST_DPI || (nativeMouse ? '' : '1');
const waitFor = async (probe, message) => {
  for (let i = 0; i < 80; i++) {
    const result = await probe();
    if (result) return result;
    await wait(50);
  }
  throw Error(message);
};

function windowsMouse() {
  const ffi = require('koffi');
  const user = ffi.load('user32.dll');
  const setDpiContext = user.func('intptr_t __stdcall SetThreadDpiAwarenessContext(intptr_t context)');
  const previousDpi = setDpiContext(-4); // PER_MONITOR_AWARE_V2: cursor coordinates are physical pixels.
  assert.ok(previousDpi, '不能切换测试鼠标的 DPI 坐标系');
  const point = ffi.struct({ x: 'int32', y: 'int32' });
  const getCursor = user.func('__stdcall', 'GetCursorPos', 'int', [ffi.out(ffi.pointer(point))]);
  const setCursor = user.func('int __stdcall SetCursorPos(int x, int y)');
  const button = user.func('void __stdcall mouse_event(uint32 flags, uint32 dx, uint32 dy, uint32 data, uintptr_t extraInfo)');
  const saved = {};
  assert.ok(getCursor(saved), '需要可交互的 Windows 桌面');
  let pressed = false;
  return {
    move(x, y) { assert.ok(setCursor(x, y), '不能移动桌面鼠标'); },
    down() { button(2, 0, 0, 0, 0); pressed = true; },
    up() { button(4, 0, 0, 0, 0); pressed = false; },
    close() { if (pressed) this.up(); this.move(saved.x, saved.y); setDpiContext(previousDpi); }
  };
}

async function checkPinModes(pin) {
  const modes = {
    'ocr-btn':'menu-ocr', 'live-text-btn':'menu-live', 'in-place-translate-btn':'menu-translate',
    'diff-btn':'menu-diff', 'passthrough-btn':'passthrough-item'
  };
  const click = id => pin.evaluate(`document.getElementById('${id}').click()`);
  const check = async active => {
    await waitFor(() => pin.evaluate(`Object.entries(${JSON.stringify(modes)}).every(([id, item]) => {
      const button = document.getElementById(id), option = document.getElementById(item);
      const enabled = id === ${JSON.stringify(active)};
      return button.getAttribute('aria-pressed') === String(enabled) &&
        option.getAttribute('role') === 'menuitemcheckbox' && option.getAttribute('aria-checked') === String(enabled) &&
        button.classList.contains('is-active') === enabled && option.classList.contains('is-active') === enabled;
    })`), '钉图模式与菜单状态不一致 ' + active);
  };
  await check(null);
  await click('ocr-btn');
  await check('ocr-btn');
  await click('more');
  await click('menu-ocr');
  await check(null);
  for (const id of ['live-text-btn', 'in-place-translate-btn', 'diff-btn']) {
    await click('more');
    await click(modes[id]);
    await check(id);
  }
  await click('more');
  await pin.send('Input.dispatchKeyEvent', {type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  assert.equal(await pin.evaluate('document.getElementById("more").getAttribute("aria-expanded")'), 'false');
  await check('diff-btn');
  await click('passthrough-btn');
  await check('passthrough-btn');
  await click('passthrough-unlock');
  await check(null);
  console.log('PASS 钉图五个模式的按钮、菜单、互斥切换和 Esc 退出菜单');

  await pin.evaluate('pinApi.resize(80,60)');
  await waitFor(() => pin.evaluate('innerWidth===80 && innerHeight===60'), '最小钉图尺寸未就绪');
  await click('more');
  await waitFor(() => pin.evaluate(`(() => {
    const menu = document.getElementById('pin-menu');
    const labels = [...menu.querySelectorAll('.pin-menu-label')].filter(el => el.offsetWidth);
    return innerWidth>=255 && innerHeight>=200 && !menu.hidden && menu.scrollWidth<=menu.clientWidth &&
      labels.length>=15 && labels.every(el=>el.scrollWidth<=el.clientWidth);
  })()`), '最小钉图菜单被裁切');
  await click('menu-ocr');
  await check('ocr-btn');
  await waitFor(() => pin.evaluate('innerWidth===80 && innerHeight===60'), '执行菜单操作后未还原尺寸');
  await click('ocr-btn');
  await pin.evaluate('pinApi.resize(320,200)');
  await waitFor(() => pin.evaluate('innerWidth===320 && innerHeight===200'), '未恢复拖动测试尺寸');
  console.log('PASS 最小钉图菜单完整显示，执行提字操作后恢复原尺寸');
}

async function run() {
  const exe = [process.env.SUIRA_ELECTRON, 'C:\\suira-electron\\electron.exe', path.join(os.homedir(), 'suira-electron-dist', 'electron.exe'), require('electron')].find(file => file && fs.existsSync(file));
  assert.ok(exe, '需要 Electron');
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  const tempRoot = fs.realpathSync(os.tmpdir());
  const temp = fs.mkdtempSync(path.join(tempRoot, 'suira-pin-drag-'));
  let child, pin, mouse;
  try {
    const entry = path.join(temp, 'pin-test-app.cjs');
    const origin = path.join(temp, 'origin.json');
    fs.writeFileSync(entry, `
      const { app, BrowserWindow, ipcMain, screen, nativeImage } = require('electron');
      const { createWindowBoundary } = require(${JSON.stringify(path.join(root, 'lib/window-ipc.js'))});
      const { createPinWindows } = require(${JSON.stringify(path.join(root, 'lib/pin-windows.js'))});
      const { createPanelNative } = require(${JSON.stringify(path.join(root, 'lib/panel-native.js'))});
      app.setPath('userData', ${JSON.stringify(path.join(temp, 'profile'))});
      app.whenReady().then(() => {
        const windowIpc = createWindowBoundary({ ipcMain, BrowserWindow, srcDir: ${JSON.stringify(path.join(root, 'src'))} });
        const panelNative = createPanelNative();
        // CDP presses are local to the test window. A physical click elsewhere
        // must not cause this gesture to follow the desktop cursor.
        if (!${nativeMouse}) panelNative.startNativeDrag = () => null;
        const pins = createPinWindows({ windowIpc, BrowserWindow, screen, nativeImage, app, panelNative,
          findImage: () => null, onClosed: () => {}, prepareFloatingSurface: () => {}, toastToUser: () => {},
          writeClipboardText: async () => {},
          recognizePinImage: async () => ({ text: 'OCR-OK', boxes: [{text:'OCR-OK',x:.1,y:.2,w:.4,h:.1}] }),
          translatePinText: async () => ({ text:'译文' }),
          readClipboardImage: async () => ({ok:true,dataUrl:png.toDataURL()}) });
        pins.registerIpc();
        windowIpc.handle('actions:list', () => []);
        const { x, y } = screen.getPrimaryDisplay().workArea;
        const png = nativeImage.createFromBitmap(Buffer.alloc(320 * 200 * 4, 255), { width: 320, height: 200 });
        const win = pins.create(png.toDataURL(), { width: 320, height: 200 }, null,
          { bounds: { x: x + 80, y: y + 80, width: 320, height: 200 } });
        // Exercise a real hidden BrowserWindow with simulated display events.
        // Keep the synthetic remaining area inside the physical work area.
        if (!${nativeMouse}) {
          const { EventEmitter } = require('node:events');
          const { watchEnvironment } = require(${JSON.stringify(path.join(root,'lib/desktop-lifecycle.js'))});
          const fs = require('node:fs');
          const trigger = ${JSON.stringify(path.join(temp,'disconnect'))};
          const output = ${JSON.stringify(path.join(temp,'recovered.json'))};
          const layout = new EventEmitter();
          const watch = setInterval(() => {
            if (!fs.existsSync(trigger)) return;
            clearInterval(watch);
            const area = screen.getPrimaryDisplay().workArea;
            const remaining = {x:area.x+area.width-380, y:area.y, width:380, height:area.height};
            win.hide();
            win.setBounds({x:area.x+8,y:area.y+12,width:320,height:200});
            const before = win.getBounds();
            const stop = watchEnvironment({
              screen:layout,powerMonitor:new EventEmitter(),positionPanel:()=>{},positionIsland:()=>{},
              report:(_level,_name,error)=>{throw error;},
              positionPins:()=>{
                pins.recoverDisplays([{workArea:remaining}]);
                const hidden = !win.isVisible();
                win.showInactive();
                setTimeout(()=>{
                  fs.writeFileSync(output,JSON.stringify({before,remaining,hidden,after:win.getBounds()}));
                  stop();
                },100);
              }
            });
            layout.emit('display-removed');
            layout.emit('display-metrics-changed');
          },50);
        }
        // Local CDP input goes directly to the web view. Keep physical mouse
        // moves from releasing pointer capture between simulated drag steps.
        if (!${nativeMouse}) win.setIgnoreMouseEvents(true);
        win.webContents.once('did-finish-load', () => {
          if (process.platform === 'win32') {
            const user = require(${JSON.stringify(path.join(root,'node_modules/koffi'))}).load('user32.dll');
            const style = user.func('__stdcall','GetWindowLongW','int32',['uintptr_t','int']);
            const topmost = () => Boolean(style(win.getNativeWindowHandle().readBigUInt64LE(),-20) & 8);
            const initial = topmost();
            pins.toggleVisibility();
            pins.toggleVisibility();
            const restored = topmost();
            // Reproduce a lost OS flag independently of Windows focus timing.
            pins.toggleVisibility();
            const pos = user.func('__stdcall','SetWindowPos','int',['uintptr_t','uintptr_t','int','int','int','int','uint32']);
            pos(win.getNativeWindowHandle().readBigUInt64LE(), BigInt.asUintN(64,-2n), 0,0,0,0,0x0213);
            const dropped = !topmost();
            const requested = pins.getSnapshots()[0].alwaysOnTop;
            pins.toggleVisibility();
            require('node:fs').writeFileSync(${JSON.stringify(path.join(temp,'topmost.json'))},JSON.stringify({initial,restored,dropped,requested,recovered:topmost()}));
          }
          win.focus();
          require('node:fs').writeFileSync(${JSON.stringify(origin)}, JSON.stringify(panelNative.windowRect(win)));
        });
      });
    `);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const args = [entry, '--user-data-dir='+path.join(temp,'profile'), `--remote-debugging-port=${port}`];
    // CDP can drive an occluded fixture while Chromium freezes screenX/Y.
    // Keep its renderer live for the same coordinate checks as a visible drag.
    if (!nativeMouse && process.platform === 'win32') args.push('--disable-backgrounding-occluded-windows', '--disable-features=CalculateNativeWinOcclusion');
    if (forcedDpi) args.push(`--force-device-scale-factor=${forcedDpi}`);
    child = spawn(exe, args, { env, stdio: 'inherit' });
    pin = await waitFor(() => connect(port, target => target.url.endsWith('/pin.html')).catch(() => null), '测试钉图未打开');
    await waitFor(() => pin.evaluate('document.getElementById("pin-image")?.naturalWidth === 320'), '测试图片未加载');
    if (process.platform === 'win32') {
      const record = path.join(temp,'topmost.json');
      await waitFor(() => fs.existsSync(record),'缺少原生置顶状态');
      assert.deepEqual(JSON.parse(fs.readFileSync(record,'utf8')),{initial:true,restored:true,dropped:true,requested:true,recovered:true},'WS_EX_TOPMOST must survive hide and restore');
    }
    const dpi = await pin.evaluate('devicePixelRatio');
    if (forcedDpi) assert.equal(dpi, Number(forcedDpi));
    if (nativeMouse) {
      await pin.evaluate('window.__nativeDragEndCount = 0; window.pinApi.onDragEnded(() => { window.__nativeDragEndCount += 1; })');
    }
    const bounds = () => pin.evaluate('window.pinApi.bounds()');
    await pin.evaluate('window.pinApi.resize(320, 200)');
    await waitFor(async () => Math.abs((await bounds()).width - 320) <= 1, '钉图初始尺寸未就绪');
    const original = await bounds();
    if (!nativeMouse) await checkPinModes(pin);
    let physical;
    if (nativeMouse) {
      physical = JSON.parse(await waitFor(() => fs.existsSync(origin) && fs.readFileSync(origin, 'utf8'), '没拿到测试窗口的物理坐标'));
      assert.ok(physical, '需要 Windows 原生窗口坐标');
      mouse = windowsMouse();
    }
    const sendMouse = (type, x, y, down) => pin.send('Input.dispatchMouseEvent', {
      type, x, y, button: type === 'mouseMoved' && !down ? 'none' : 'left', buttons: down ? 1 : 0,
      clickCount: type === 'mouseMoved' ? 0 : 1
    });
    async function gesture(before, steps, checkWhileHeld) {
      const x = Math.round(before.width / 2), y = Math.round(before.height / 2);
      const absX = dx => Math.round(physical.x + (before.x - original.x + x + dx) * dpi);
      const absY = dy => Math.round(physical.y + (before.y - original.y + y + dy) * dpi);
      if (mouse) {
        mouse.move(absX(0), absY(0)); await wait(50); mouse.down();
      } else {
        await sendMouse('mouseMoved', x, y, false);
        await sendMouse('mousePressed', x, y, true);
      }
      await wait(50);
      let last = { x: 0, y: 0 };
      try {
        for (const step of steps) {
          if (mouse) mouse.move(absX(step.x), absY(step.y));
          else {
            // CDP targets the web view. The native mouse path covers leaving it.
            const nextX = x + step.x - last.x, nextY = y + step.y - last.y;
            assert.ok(nextX >= 0 && nextX < before.width && nextY >= 0 && nextY < before.height,
              `CDP drag step is outside the view: ${nextX},${nextY}`);
            await sendMouse('mouseMoved', nextX, nextY, true);
          }
          last = step;
          if (mouse) await wait(80);
          else if (checkWhileHeld) {
            await checkWhileHeld(last);
            // The next CDP step uses coordinates relative to the moved view.
            // BrowserWindow.getBounds() can update before Chromium's screen origin.
            await waitFor(() => pin.evaluate(`(() => {
              const rect = window.pinApi.bounds();
              return Math.abs(screenX - rect.x) <= 1 && Math.abs(screenY - rect.y) <= 1;
            })()`), '钉图渲染窗口坐标未同步');
          }
        }
        if (mouse && checkWhileHeld) await checkWhileHeld(last);
      } finally {
        if (mouse) mouse.up();
        else await sendMouse('mouseReleased', x, y, false);
      }
    }
    async function checkDrag(label, steps) {
      const before = await bounds();
      const dragEndCount = nativeMouse ? await pin.evaluate('window.__nativeDragEndCount') : 0;
      await gesture(before, steps, async last => {
        let actual;
        const after = await waitFor(async () => {
          const current = await bounds();
          actual = { x: current.x - before.x, y: current.y - before.y };
          return Math.abs(actual.x - last.x) <= 1 && Math.abs(actual.y - last.y) <= 1 && current;
        }, `${label}按住拖动：期望 ${JSON.stringify(last)}`).catch(error => {
          throw Error(`${error.message}，实际 ${JSON.stringify(actual)}`);
        });
        assert.ok(Math.abs(after.width - before.width) <= 1 && Math.abs(after.height - before.height) <= 1,
          `${label}不能被拖大：${JSON.stringify({ before, after })}`);
      });
      if (nativeMouse) {
        await waitFor(() => pin.evaluate(`window.__nativeDragEndCount > ${dragEndCount}`), `${label}原生拖动未结束`);
      }
    }
    const dragSteps = mouse ? [[18, 12], [190, 110]] : [[18, 12], [110, 55], [190, 110]];
    const steps = direction => dragSteps.map(([x, y]) => ({ x: direction * x, y: direction * y }));
    await checkDrag('图片钉图', steps(1));
    await checkDrag('图片钉图再次拖动', steps(-1));
    {
      // 回归：连续拖动后不应被误判为双击收起；且按住拖动期间滚轮缩放，松手后必须保留新尺寸而不回退
      assert.equal(await pin.evaluate('document.body.classList.contains("is-collapsed")'), false, '连续拖动后钉图不应误收起');
      const beforeZoomDrag = await bounds();
      assert.ok(Math.abs(beforeZoomDrag.width - original.width) <= 1 && Math.abs(beforeZoomDrag.height - original.height) <= 1,
        `缩放回归开始前钉图应保持展开尺寸：${JSON.stringify(beforeZoomDrag)}`);
      await gesture(beforeZoomDrag, [{ x: 18, y: 12 }, { x: 70, y: 40 }], async last => {
        let actual;
        await waitFor(async () => {
          const current = await bounds();
          actual = { x: current.x - beforeZoomDrag.x, y: current.y - beforeZoomDrag.y };
          return Math.abs(actual.x - last.x) <= 1 && Math.abs(actual.y - last.y) <= 1;
        }, '缩放前拖动未到位').catch(error => {
          throw Error(`${error.message}，期望 ${JSON.stringify(last)}，实际 ${JSON.stringify(actual)}`);
        });
        if (last.x === 70) {
          await pin.evaluate('document.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true, cancelable: true }))');
          await waitFor(async () => {
            const current = await bounds();
            return Math.abs(current.width - 352) <= 2 && Math.abs(current.height - 220) <= 2;
          }, '按住拖动时滚轮放大未生效');
        }
      });
      await wait(120);
      const afterRelease = await bounds();
      assert.ok(Math.abs(afterRelease.width - 352) <= 2 && Math.abs(afterRelease.height - 220) <= 2,
        `拖动期间滚轮缩放松手后不应回退：${JSON.stringify(afterRelease)}`);
      await pin.evaluate('document.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, bubbles: true, cancelable: true }))');
      await waitFor(async () => {
        const current = await bounds();
        return Math.abs(current.width - original.width) <= 1 && Math.abs(current.height - original.height) <= 1;
      }, '测试后恢复原始尺寸失败');
    }
    // 回归：拖完立刻主动双击（两次静止按压、无等待保护窗口）应立即收起钉图
    {
      const beforeDbl = await bounds();
      const dx = 28, dy = 16;
      const cx = Math.round(beforeDbl.width / 2) + dx;
      const cy = Math.round(beforeDbl.height / 2) + dy;
      if (mouse) {
        const absX = Math.round(physical.x + (beforeDbl.x - original.x + cx) * dpi);
        const absY = Math.round(physical.y + (beforeDbl.y - original.y + cy) * dpi);
        mouse.move(absX, absY); await wait(30);
        mouse.down(); await wait(20); mouse.up(); await wait(40);
        mouse.down(); await wait(20); mouse.up();
      } else {
        await sendMouse('mouseMoved', cx, cy, false);
        await sendMouse('mousePressed', cx, cy, true);
        await sendMouse('mouseReleased', cx, cy, false);
        await pin.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', buttons: 1, clickCount: 2 });
        await pin.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', buttons: 0, clickCount: 2 });
      }
      await waitFor(async () => Math.abs((await bounds()).height - 32) <= 1, '拖完立刻主动双击未收起钉图');
    }
    await checkDrag('收起的钉图', [{ x: 18, y: 8 }, { x: 44, y: 16 }, { x: 70, y: 25 }]);
    assert.ok(await pin.evaluate('document.body.classList.contains("is-collapsed")'), '拖动松手不能误展开');
    const collapsed = await bounds();
    await gesture(collapsed, []);
    const restored = await waitFor(async () => {
      const current = await bounds();
      return Math.abs(current.height - original.height) <= 1 && current;
    }, '点击收起条未展开');
    const expected = { ...original, x: collapsed.x, y: collapsed.y };
    for (const key of Object.keys(expected)) assert.ok(Math.abs(restored[key] - expected[key]) <= 1, '展开应保留新位置并恢复原尺寸');
    // 回归：拖动钉图后进入提字模式，原地双击应正常触发整图识别而不被旧拖动标记吞掉
    await checkDrag('提字前拖动钉图', [{ x: 18, y: 12 }, { x: 40, y: 24 }]);
    await pin.evaluate('document.getElementById("ocr-btn").click()');
    await waitFor(() => pin.evaluate('!document.getElementById("pin-ocr-overlay").hidden'), '未进入提字模式');
    {
      const cur = await bounds();
      const cx = Math.round(cur.width / 2), cy = Math.round(cur.height / 2);
      if (mouse) {
        const absX = Math.round(physical.x + (cur.x - original.x + cx) * dpi);
        const absY = Math.round(physical.y + (cur.y - original.y + cy) * dpi);
        mouse.move(absX, absY); await wait(30);
        mouse.down(); await wait(20); mouse.up(); await wait(40);
        mouse.down(); await wait(20); mouse.up();
      } else {
        await sendMouse('mouseMoved', cx, cy, false);
        await sendMouse('mousePressed', cx, cy, true);
        await sendMouse('mouseReleased', cx, cy, false);
        await pin.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', buttons: 1, clickCount: 2 });
        await pin.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', buttons: 0, clickCount: 2 });
      }
      await waitFor(() => pin.evaluate('!document.getElementById("pin-ocr-result").hidden && document.getElementById("pin-ocr-text").value === "OCR-OK"'), '拖动后进入提字模式原地双击未触发整图识别');
    }
    console.log(`PASS 钉图连续拖动、尺寸不变、收起拖动不误展开、点击恢复（${mouse ? 'Windows 鼠标' : 'Electron 鼠标事件'}，DPI ${dpi}）`);
    if (!nativeMouse) {
      fs.writeFileSync(path.join(temp,'disconnect'),'');
      const output = path.join(temp,'recovered.json');
      await waitFor(()=>fs.existsSync(output),'模拟拔屏后未处理钉图位置');
      const {before,after,remaining,hidden}=JSON.parse(fs.readFileSync(output,'utf8'));
      assert.ok(hidden && before.x+before.width<remaining.x,'确认测试窗隐藏并且原位置已离屏');
      assert.ok(Math.abs(after.x-remaining.x)<=1 && Math.abs(after.y-before.y)<=1 &&
        Math.abs(after.width-before.width)<=1 && Math.abs(after.height-before.height)<=1,JSON.stringify({after,before,remaining}));
      console.log('PASS 模拟拔屏后真实钉图保持隐藏，恢复时位置可见且尺寸稳定');
    }
  } finally {
    try { mouse?.close(); } finally { pin?.ws.close(); }
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const done = new Promise(resolve => child.once('exit', resolve));
      child.kill();
      await done;
    }
    await wait(300);
    const resolved = fs.realpathSync(temp);
    assert.equal(path.dirname(resolved), tempRoot);
    assert.ok(path.basename(resolved).startsWith('suira-pin-drag-'));
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
