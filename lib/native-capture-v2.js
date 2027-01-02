'use strict';

const fs = require('node:fs');
const path = require('node:path');

const dllRelativePath = path.join('native', 'bin', 'win32-x64', 'suira_capture.dll');
const maxDimension = 16384;
const maxPixels = 40_000_000;
const minCoordinate = -0x80000000;
const maxCoordinate = 0x7fffffff;
let bindings;
let windowsBuffer;
let activeContext;
let contextUsers = 0;

function resolveDllPath() {
  if (process.platform !== 'win32' || process.arch !== 'x64') return null;
  const roots = [
    process.resourcesPath && path.join(process.resourcesPath, 'app.asar.unpacked'),
    path.join(__dirname, '..')
  ];
  return roots.filter(Boolean).map(root => path.join(root, dllRelativePath)).find(file => {
    return fs.statSync(file, { throwIfNoEntry: false })?.isFile();
  }) ?? null;
}

function loadBindings() {
  if (bindings) return bindings;
  const dll = resolveDllPath();
  if (!dll) throw new Error('suira_capture.dll is unavailable');
  const koffi = require('koffi');
  const library = koffi.load(dll);
  try {
    const monitor = koffi.struct(null, { x: 'int32_t', y: 'int32_t', width: 'int32_t', height: 'int32_t' });
    bindings = {
      create: library.func('void *suira_capture_create()'),
      destroy: library.func('void suira_capture_destroy(void *context)'),
      captureRegion: library.func('int suira_capture_region_bgra(void *context, int x, int y, int width, int height, uint8_t *out, size_t capacity)'),
      monitorCount: library.func('int suira_capture_monitor_count(void *context)'),
      monitorInfo: library.func('suira_capture_monitor_info', 'int', ['void *', 'int', koffi.out(koffi.pointer(monitor))]),
      captureMonitor: library.func('int suira_capture_monitor_bgra(void *context, int index, uint8_t *out, size_t capacity)'),
      enumWindows: library.func('int suira_enum_windows_json(uint32_t excludePid, char *out, int capacity)')
    };
  } catch (error) {
    library.unload();
    throw error;
  }
  return bindings;
}

function isAvailable() {
  try {
    loadBindings();
    return true;
  } catch {
    return false;
  }
}

function captureError(message) {
  const error = new Error(message);
  error.code = 'ERR_NATIVE_CAPTURE';
  return error;
}

function acquireContext(api) {
  if (!activeContext) activeContext = api.create();
  if (!activeContext) throw captureError('Could not create the native capture session');
  contextUsers++;
  return activeContext;
}

function releaseContext(api) {
  if (--contextUsers === 0) {
    api.destroy(activeContext);
    activeContext = null;
  }
}

function enumerateWindowsFast(excludePid = 0) {
  if (!Number.isInteger(excludePid) || excludePid < 0 || excludePid > 0xffffffff) {
    throw new RangeError('excludePid must be an unsigned 32-bit integer');
  }
  const api = loadBindings();
  // The C ABI bounds the result to 28 windows, each with up to 48 children.
  windowsBuffer ??= Buffer.allocUnsafe(256 * 1024);
  const size = api.enumWindows(excludePid, windowsBuffer, windowsBuffer.length);
  if (size < 0) throw captureError('Could not enumerate desktop windows');
  return JSON.parse(windowsBuffer.toString('utf8', 0, size));
}

function byteLength({ x, y, width, height }) {
  if (!Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || height < 1 || width > maxDimension || height > maxDimension || width * height > maxPixels ||
      !Number.isInteger(x) || !Number.isInteger(y) || x < minCoordinate || y < minCoordinate ||
      x > maxCoordinate - width || y > maxCoordinate - height) {
    throw new RangeError('Invalid native capture region');
  }
  return width * height * 4;
}

function backendFor(status) {
  if (status === 1) return 'dxgi';
  if (status === 2) return 'gdi';
  throw captureError('Could not capture desktop pixels');
}

// A single-screen overlay needs raw pixels, not a PNG round-trip. Keep the
// blocking DXGI work off Electron's event loop, with its own capture context.
async function captureSingleDisplay(display) {
  const api = loadBindings();
  const context = api.create();
  if (!context) return null;
  try {
    const info = {};
    if (api.monitorCount(context) !== 1 || api.monitorInfo(context, 0, info) !== 1) return null;
    const scale = display.scaleFactor || 1;
    if (Math.abs(display.bounds.width * scale - info.width) > 1 ||
        Math.abs(display.bounds.height * scale - info.height) > 1 ||
        info.width * info.height > 10000000) return null;
    const bgra = Buffer.alloc(byteLength(info));
    const status = await new Promise((resolve,reject) =>
      api.captureMonitor.async(context,0,bgra,bgra.length,(error,value)=>error ? reject(error) : resolve(value)));
    return {width:info.width,height:info.height,bgra,backend:backendFor(status)};
  } finally { api.destroy(context); }
}

function captureMonitorsBgra() {
  const api = loadBindings();
  const context = acquireContext(api);
  try {
    const count = api.monitorCount(context);
    if (count < 1) throw captureError('No desktop monitors are available');
    const frames = [];
    for (let index = 0; index < count; index++) {
      const info = {};
      if (api.monitorInfo(context, index, info) !== 1) throw captureError('Could not read desktop monitor geometry');
      const bgra = Buffer.allocUnsafe(byteLength(info));
      const backend = backendFor(api.captureMonitor(context, index, bgra, bgra.length));
      frames.push({ ...info, bgra, backend });
    }
    return frames;
  } finally {
    releaseContext(api);
  }
}

function createFastRegionCapture({ format = 'bgra' } = {}) {
  if (format !== 'bgra' && format !== 'rgba') throw new RangeError('Capture format must be bgra or rgba');
  const api = loadBindings();
  let context = acquireContext(api);
  return {
    captureBgra({ x, y, width, height, format: pixelFormat = format }) {
      if (!context) throw captureError('The native capture session has stopped');
      if (pixelFormat !== 'bgra' && pixelFormat !== 'rgba') throw new RangeError('Capture format must be bgra or rgba');
      const data = Buffer.allocUnsafe(byteLength({ x, y, width, height }));
      backendFor(api.captureRegion(context, x, y, width, height, data, data.length));
      if (pixelFormat === 'rgba') {
        for (let offset = 0; offset < data.length; offset += 4) {
          const blue = data[offset];
          data[offset] = data[offset + 2];
          data[offset + 2] = blue;
        }
      }
      return { width, height, data };
    },
    stop() {
      if (!context) return;
      context = null;
      releaseContext(api);
    }
  };
}

module.exports = { isAvailable, resolveDllPath, enumerateWindowsFast, captureSingleDisplay, captureMonitorsBgra, createFastRegionCapture };
