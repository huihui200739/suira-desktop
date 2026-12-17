'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const root = path.join(__dirname, '..');
const source = path.join(root, 'native', 'src', 'dxgi_capture.cpp');
const dll = path.join(root, 'native', 'bin', 'win32-x64', 'suira_capture.dll');

function buildIfNeeded() {
  const binary = fs.statSync(dll, { throwIfNoEntry: false });
  if (binary && binary.mtimeMs >= fs.statSync(source).mtimeMs) return;

  const vswhere = path.join(process.env['ProgramFiles(x86)'], 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  const installed = spawnSync(vswhere, [
    '-latest', '-version', '[17.0,18.0)', '-products', '*',
    '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'
  ], { encoding: 'utf8', windowsHide: true }).stdout?.trim();
  const installedVcvars = installed && path.join(installed, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
  const vcvars = process.env.SUIRA_VCVARS64 || [installedVcvars,
    'D:\\develop\\vs2022\\community\\VC\\Auxiliary\\Build\\vcvars64.bat'
  ].find(file => file && fs.existsSync(file));
  assert.ok(vcvars && fs.existsSync(vcvars), 'VS 2022 vcvars64.bat was not found. Set SUIRA_VCVARS64.');

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-dxgi-build-'));
  try {
    fs.copyFileSync(source, path.join(temp, 'dxgi_capture.cpp'));
    const command = [
      'call "%SUIRA_TEST_VCVARS64%"',
      'cl.exe /nologo /W4 /WX /O2 /std:c++20 /EHsc /MT /DNDEBUG /LD dxgi_capture.cpp',
      '/link /OUT:suira_capture.dll d3d11.lib dxgi.lib dwmapi.lib user32.lib gdi32.lib'
    ];
    const build = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', command[0] + ' && ' + command.slice(1).join(' ')], {
      cwd: temp,
      env: { ...process.env, SUIRA_TEST_VCVARS64: vcvars },
      shell: false,
      windowsVerbatimArguments: true,
      windowsHide: true,
      stdio: 'inherit'
    });
    if (build.error) throw build.error;
    assert.equal(build.status, 0, 'suira_capture.dll build failed');
    fs.mkdirSync(path.dirname(dll), { recursive: true });
    fs.copyFileSync(path.join(temp, 'suira_capture.dll'), dll);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function desktopApi(koffi) {
  const user32 = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');
  return {
    openInputDesktop: user32.func('void *OpenInputDesktop(uint32_t flags, bool inherit, uint32_t access)'),
    closeDesktop: user32.func('bool CloseDesktop(void *desktop)'),
    threadDesktop: user32.func('void *GetThreadDesktop(uint32_t threadId)'),
    objectInfo: user32.func('bool GetUserObjectInformationW(void *object, int index, void *out, uint32_t size, uint32_t *needed)'),
    guiResources: user32.func('uint32_t GetGuiResources(void *process, uint32_t flags)'),
    processWindowStation: user32.func('void *GetProcessWindowStation()'),
    createWindow: user32.func('void *CreateWindowExW(uint32_t exStyle, str16 className, str16 title, uint32_t style, int x, int y, int width, int height, void *parent, void *menu, void *instance, void *param)'),
    destroyWindow: user32.func('bool DestroyWindow(void *window)'),
    currentThread: kernel32.func('uint32_t GetCurrentThreadId()'),
    currentProcess: kernel32.func('void *GetCurrentProcess()'),
    processHandleCount: kernel32.func('bool GetProcessHandleCount(void *process, _Out_ uint32_t *count)')
  };
}

function interactiveDesktop(api) {
  const stationFlags = Buffer.alloc(12);
  if (!api.objectInfo(api.processWindowStation(), 1, stationFlags, stationFlags.length, null) ||
      (stationFlags.readUInt32LE(8) & 1) === 0) return false; // UOI_FLAGS, WSF_VISIBLE
  const input = api.openInputDesktop(0, false, 0x0001); // DESKTOP_READOBJECTS
  if (!input) return false;
  const name = desktop => {
    const buffer = Buffer.alloc(512);
    if (!api.objectInfo(desktop, 2, buffer, buffer.length, null)) return null; // UOI_NAME
    return buffer.toString('utf16le').split('\0', 1)[0];
  };
  try {
    const inputName = name(input);
    return inputName !== null && inputName === name(api.threadDesktop(api.currentThread()));
  } finally {
    assert.ok(api.closeDesktop(input));
  }
}

function measure(action, count) {
  const samples = [];
  let value;
  for (let index = 0; index < count; index++) {
    const start = performance.now();
    value = action();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return { value, median: samples[Math.floor(count / 2)], max: samples.at(-1) };
}

function timing({ median, max }) {
  return `median ${median.toFixed(2)} ms, max ${max.toFixed(2)} ms`;
}

function assertRect(rect) {
  for (const key of ['id', 'x', 'y', 'width', 'height']) assert.ok(Number.isSafeInteger(rect[key]), key);
  assert.ok(rect.width >= 16 && rect.height >= 16);
}

function testWindowEnumeration(enumerate, api, koffi, interactive) {
  const cold = measure(() => enumerate(0), 1);
  const result = measure(() => enumerate(0), 30);
  assert.ok(cold.max < 100 && result.max < 100, `Window enumeration exceeded 100 ms (cold ${cold.max.toFixed(2)} ms, ${timing(result)})`);
  assert.ok(Array.isArray(result.value) && result.value.length <= 28);
  for (const window of result.value) {
    assertRect(window);
    assert.ok(Array.isArray(window.children) && window.children.length <= 48);
    const possibleParents = new Set([window.id, ...window.children.map(child => child.id)]);
    const bounds = new Set([`${window.x},${window.y},${window.width},${window.height}`]);
    for (const child of window.children) {
      assertRect(child);
      assert.ok(possibleParents.has(child.parent) && child.parent !== child.id);
      assert.ok(child.x >= window.x && child.y >= window.y);
      assert.ok(child.x + child.width <= window.x + window.width);
      assert.ok(child.y + child.height <= window.y + window.height);
      const key = `${child.x},${child.y},${child.width},${child.height}`;
      assert.ok(!bounds.has(key));
      bounds.add(key);
    }
  }
  assert.throws(() => enumerate(-1), RangeError);
  assert.throws(() => enumerate(0x1_0000_0000), RangeError);
  console.log(`Windows (${result.value.length}): cold ${cold.max.toFixed(2)} ms, ${timing(result)}`);
  if (!interactive) return;

  const visiblePopup = 0x90000000; // WS_VISIBLE | WS_POPUP
  const childStyle = 0x50000000; // WS_VISIBLE | WS_CHILD
  const windows = [];
  const create = (exStyle, style, x, y, width, height, parent = null) => {
    const window = api.createWindow(exStyle, 'STATIC', 'Suira DXGI test', style, x, y, width, height,
      parent, null, null, null);
    assert.ok(window, 'Could not create test window');
    windows.push(window);
    return window;
  };
  try {
    const rootWindow = create(0x08000008, visiblePopup, 40, 40, 160, 120); // WS_EX_NOACTIVATE | WS_EX_TOPMOST
    const duplicate = create(0, childStyle, 0, 0, 160, 120, rootWindow);
    const clipped = create(0, childStyle, 135, 15, 50, 35, duplicate);
    const hidden = create(0, childStyle & ~0x10000000, 20, 20, 40, 30, rootWindow);
    const clickThrough = create(0x08080028, visiblePopup, 0, 0, 80, 80);
    const id = handle => Number(koffi.address(handle));
    const list = enumerate(0);
    const found = list.find(window => window.id === id(rootWindow));
    assert.ok(found, 'Visible synthetic window was not enumerated');
    assert.deepEqual(found.children.map(child => child.id), [id(clipped)]);
    assert.equal(found.children[0].parent, found.id);
    assert.equal(found.children[0].x + found.children[0].width, found.x + found.width);
    assert.ok(!found.children.some(child => child.id === id(hidden)));
    assert.ok(!list.some(window => window.id === id(clickThrough)));
    assert.ok(!enumerate(process.pid).some(window => window.id === found.id));
  } finally {
    for (const window of windows.reverse()) assert.ok(api.destroyWindow(window));
  }
}

function validatePixels(buffer, width, height, allowBlack) {
  assert.ok(Buffer.isBuffer(buffer));
  assert.equal(buffer.length, width * height * 4);
  let color = 0;
  for (let offset = 0; offset < buffer.length; offset += 4) {
    assert.equal(buffer[offset + 3], 255, 'Pixel alpha');
    color |= buffer[offset] | buffer[offset + 1] | buffer[offset + 2];
  }
  if (!allowBlack) assert.ok(color, 'Interactive desktop returned an all-black frame');
  return color !== 0;
}

function testInvalidRegion(region) {
  for (const [x, y, width, height] of [
    [0, 0, 0, 1], [0, 0, 1, -1], [0, 0, 16385, 1], [0, 0, 1, 16385], [0, 0, 8000, 5001],
    [0x7fffffff, 0, 1, 1], [0, -0x80000001, 1, 1], [0, 0, 1.5, 1], [NaN, 0, 1, 1]
  ]) assert.throws(() => region.captureBgra({ x, y, width, height }), RangeError);
}

function testNativeArguments(koffi) {
  const lib = koffi.load(dll);
  const create = lib.func('void *suira_capture_create()');
  const destroy = lib.func('void suira_capture_destroy(void *context)');
  const capture = lib.func('int suira_capture_region_bgra(void *context, int x, int y, int width, int height, uint8_t *out, size_t capacity)');
  const enumerate = lib.func('int suira_enum_windows_json(uint32_t excludePid, char *out, int capacity)');
  const context = create();
  assert.ok(context);
  try {
    const buffer = Buffer.alloc(4, 0xa5);
    for (const [x, y, width, height, size] of [
      [0, 0, 0, 1, 4], [0, 0, 1, -1, 4], [0, 0, 16385, 1, 4], [0, 0, 1, 16385, 4],
      [0, 0, 8000, 5001, 160032000], [0, 0, 1, 1, 3], [0x7fffffff, 0, 1, 1, 4]
    ]) assert.equal(capture(context, x, y, width, height, buffer, size), -1);
    assert.equal(capture(context, 0, 0, 1, 1, null, 4), -1);
    assert.equal(capture(null, 0, 0, 1, 1, buffer, 4), -1);
    assert.deepEqual(buffer, Buffer.alloc(4, 0xa5));
    assert.equal(enumerate(0, buffer, 1), -2);
    assert.deepEqual(buffer.subarray(1), Buffer.alloc(3, 0xa5));
  } finally {
    destroy(context);
    lib.unload();
  }
}

function checkCapture(action, interactive) {
  try {
    return action();
  } catch (error) {
    if (interactive || error.code !== 'ERR_NATIVE_CAPTURE') throw error;
    console.log(`Non-interactive desktop: ${error.message}`);
    return null;
  }
}

function testCapture(capture, interactive) {
  const region = capture.createFastRegionCapture();
  let box = { x: 0, y: 0, width: 64, height: 64 };
  try {
    testInvalidRegion(region);
    const monitors = checkCapture(() => measure(capture.captureMonitorsBgra, 4), interactive);
    if (monitors) {
      const frames = monitors.value;
      assert.ok(frames.length > 0);
      const monitorNames = [];
      let nonBlack = false;
      for (const { x, y, width, height, bgra, backend } of frames) {
        for (const value of [x, y, width, height]) assert.ok(Number.isInteger(value));
        assert.ok(width > 0 && height > 0);
        assert.ok(backend === 'dxgi' || backend === 'gdi');
        nonBlack = validatePixels(bgra, width, height, true) || nonBlack;
        monitorNames.push(`${width}x${height} at ${x},${y} (${backend})`);
      }
      if (interactive) assert.ok(nonBlack, 'All interactive monitor frames were black');
      console.log(`Monitors: ${monitorNames.join(', ')}; ${timing(monitors)}`);
      const { x, y, width, height, bgra } = frames[0];
      // Put the region on content already observed, when the desktop has non-black pixels.
      let pixel = 0;
      while (pixel < width * height && !(bgra[pixel * 4] | bgra[pixel * 4 + 1] | bgra[pixel * 4 + 2])) pixel++;
      if (pixel === width * height) pixel = 0;
      const regionWidth = Math.min(width, 641), regionHeight = Math.min(height, 361);
      box = {
        x: x + Math.min(pixel % width, width - regionWidth),
        y: y + Math.min(Math.floor(pixel / width), height - regionHeight),
        width: regionWidth, height: regionHeight
      };
    }
    const frames = checkCapture(() => measure(() => region.captureBgra(box), 25), interactive);
    if (frames) {
      const { width, height, data } = frames.value;
      assert.equal(width, box.width);
      assert.equal(height, box.height);
      validatePixels(data, width, height, !interactive);
      const rgba = region.captureBgra({ ...box, format: 'rgba' });
      validatePixels(rgba.data, width, height, !interactive);
      console.log(`Region ${width}x${height}: ${timing(frames)}`);
    }
  } finally {
    region.stop();
    region.stop();
  }
  assert.throws(() => region.captureBgra(box), { code: 'ERR_NATIVE_CAPTURE' });
  return box;
}

function testResourceCleanup(capture, api, box, interactive) {
  const processHandle = api.currentProcess();
  const snapshot = () => {
    const handles = [0];
    assert.ok(api.processHandleCount(processHandle, handles));
    return { gdi: api.guiResources(processHandle, 0), user: api.guiResources(processHandle, 1), handles: handles[0] };
  };
  const stableSnapshot = () => {
    // Graphics driver handles can close on a different thread after Release().
    // Observe both endpoints over the same time window instead of one scheduler tick.
    const wait = new Int32Array(new SharedArrayBuffer(4));
    const samples = Array.from({ length: 5 }, () => {
      Atomics.wait(wait, 0, 0, 20);
      return snapshot();
    });
    return Object.fromEntries(Object.keys(samples[0]).map(key => [key,
      Math.min(...samples.map(sample => sample[key]))]));
  };
  const exercise = () => {
    const first = capture.createFastRegionCapture();
    let second;
    try {
      second = capture.createFastRegionCapture({ format: 'rgba' });
      checkCapture(() => first.captureBgra(box), interactive);
      first.stop();
      checkCapture(() => second.captureBgra(box), interactive);
    } finally {
      first.stop();
      second?.stop();
    }
  };
  // Let the per-process graphics runtime finish lazy initialization under parallel test load.
  for (let cycle = 0; cycle < 20; cycle++) exercise();
  const before = stableSnapshot();
  const cycles = process.argv.includes('--stress') ? 1000 : 20;
  for (let cycle = 0; cycle < cycles; cycle++) {
    exercise();
  }
  const after = stableSnapshot();
  for (const key of Object.keys(before)) assert.ok(after[key] <= before[key], `${key} leaked: ${before[key]} -> ${after[key]}`);
  console.log(`${cycles} create/capture/stop cycles: GDI ${before.gdi} -> ${after.gdi}, USER ${before.user} -> ${after.user}, process handles ${before.handles} -> ${after.handles}`);
}

if (process.platform !== 'win32' || process.arch !== 'x64') {
  console.log('DXGI capture requires Windows x64; skipped');
} else {
  buildIfNeeded();
  const koffi = require('koffi');
  const capture = require('../lib/native-capture-v2');
  assert.equal(capture.resolveDllPath(), dll);
  assert.ok(capture.isAvailable());
  console.log(`DLL: ${(fs.statSync(dll).size / 1024).toFixed(1)} KiB`);
  const api = desktopApi(koffi);
  const interactive = interactiveDesktop(api);
  console.log(`Desktop: ${interactive ? 'interactive' : 'locked or headless'}`);
  testWindowEnumeration(capture.enumerateWindowsFast, api, koffi, interactive);
  testNativeArguments(koffi);
  const box = testCapture(capture, interactive);
  testResourceCleanup(capture, api, box, interactive);
  console.log('DXGI capture tests passed');
}
