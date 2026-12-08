'use strict';

const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {performance} = require('node:perf_hooks');
const {frameDifference, matchFrames} = require('../lib/long-capture');
const {isAvailable, matchFramesNative} = require('../lib/long-capture-simd');

if (process.platform !== 'win32' || process.arch !== 'x64') {
  console.log('SKIP suira_stitch.dll requires Windows x64');
  process.exit(0);
}

const root = path.join(__dirname, '..');
const source = 'native/src/simd_stitch.cpp';
const dll = path.join(root, 'native', 'bin', 'win32-x64', 'suira_stitch.dll');

function buildIfStale() {
  const built = fs.statSync(dll, {throwIfNoEntry: false});
  if (built && built.mtimeMs >= fs.statSync(path.join(root, source)).mtimeMs) return;

  const localVcvars = 'D:\\develop\\vs2022\\community\\VC\\Auxiliary\\Build\\vcvars64.bat';
  const visualStudio = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  let vcvars = process.env.SUIRA_VCVARS64;
  if (!vcvars && fs.existsSync(localVcvars)) vcvars = localVcvars;
  if (!vcvars && !process.env.VCToolsInstallDir && fs.existsSync(visualStudio)) {
    const install = spawnSync(visualStudio, [
      '-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
      '-property', 'installationPath',
    ], {encoding: 'utf8'}).stdout?.trim();
    if (install) vcvars = path.join(install, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
  }
  assert.ok(vcvars || process.env.VCToolsInstallDir, 'Run from a Visual Studio x64 developer prompt or set SUIRA_VCVARS64');

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-stitch-'));
  const output = path.join(temp, 'suira_stitch.dll');
  const obj = path.join(temp, 'simd_stitch.obj');
  try {
    const compile = `cl.exe /nologo /LD /O2 /std:c++20 /EHsc /MT /DNDEBUG /Fo"${obj}" /Fe"${output}" "${source}" /link /IMPLIB:"${path.join(temp, 'suira_stitch.lib')}"`;
    const command = vcvars ? `call "${vcvars}" && ${compile}` : compile;
    const result = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${command}"`], {
      cwd: root, stdio: 'inherit', windowsVerbatimArguments: true,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, 'Failed to compile suira_stitch.dll');
    fs.mkdirSync(path.dirname(dll), {recursive: true});
    fs.copyFileSync(output, dll);
  } finally {
    for (const file of fs.readdirSync(temp)) fs.unlinkSync(path.join(temp, file));
    fs.rmdirSync(temp);
  }
}

function makeFrame(offset, {
  width = 1920, height = 1080, header = 0, footer = 0, sidebar = 0, seed = 0, repeat = false,
} = {}) {
  const data = Buffer.allocUnsafe(width * height * 4);
  for (let y = 0; y < height; ++y) {
    for (let x = 0; x < width; ++x) {
      const fixed = y < header || y >= height - footer || x < sidebar;
      const row = fixed ? y : y + offset;
      let red, green, blue;
      if (repeat) {
        const stripe = row % 20;
        red = stripe * 11;
        green = stripe * 7;
        blue = x & 255;
      } else {
        const card = Math.floor(row / 83);
        const cardY = row % 83;
        const lane = Math.floor(x / 320);
        const ink = (Math.imul(card + seed, 7919) ^ Math.imul(x >> 3, 104729) ^ Math.imul(cardY, 2654435761)) >>> 0;
        const text = cardY > 8 && cardY < 65 && cardY % 16 < 7 && (ink & 7) > 2;
        const tint = ((card * 7 + lane * 11 + seed * 17) & 31);
        const shade = fixed ? 150 + (ink & 31) : text ? 35 + (ink & 63) : 220 + tint;
        red = shade;
        green = shade - (ink >>> 8 & 15);
        blue = shade - (ink >>> 16 & 15);
      }
      const index = (y * width + x) * 4;
      data[index] = red;
      data[index + 1] = green;
      data[index + 2] = blue;
      data[index + 3] = 255;
    }
  }
  return {width, height, data};
}

function pointChanges(frame, x1, y1, x2, y2, step = 1) {
  const data = Buffer.from(frame.data);
  for (let y = y1; y < y2; y += step) {
    for (let x = x1; x < x2; x += step) {
      const index = (y * frame.width + x) * 4;
      for (let channel = 0; channel < 3; ++channel) data[index + channel] ^= 255;
    }
  }
  return {...frame, data};
}

function withSimd(enabled, callback) {
  const original = process.env.SUIRA_DISABLE_SIMD_STITCH;
  process.env.SUIRA_DISABLE_SIMD_STITCH = enabled ? '0' : '1';
  try {
    return callback();
  } finally {
    if (original === undefined) delete process.env.SUIRA_DISABLE_SIMD_STITCH;
    else process.env.SUIRA_DISABLE_SIMD_STITCH = original;
  }
}

function check(name, previous, current, expected, bands) {
  const js = withSimd(false, () => matchFrames(previous, current, bands));
  for (const [key, value] of Object.entries(expected)) assert.equal(js[key], value, `${name} ${key}`);
  assert.deepEqual(matchFramesNative(previous, current, bands), js, name);
  assert.deepEqual(withSimd(true, () => matchFrames(previous, current, bands)), js, name);
  console.log(`PASS ${name}`);
}

function benchmark(name, previous, current) {
  const iterations = 20;
  const average = enabled => withSimd(enabled, () => {
    for (let i = 0; i < 4; ++i) matchFrames(previous, current);
    const start = performance.now();
    for (let i = 0; i < iterations; ++i) matchFrames(previous, current);
    return (performance.now() - start) / iterations;
  });
  const jsMs = average(false);
  const simdMs = average(true);
  console.log(`${name} (${iterations} iterations): jsMs=${jsMs.toFixed(3)} simdMs=${simdMs.toFixed(3)} speedup=${(jsMs / simdMs).toFixed(2)}x`);
}

buildIfStale();
assert.ok(isAvailable(), 'The built suira_stitch.dll must load via Koffi');
console.log(`suira_stitch.dll: ${fs.statSync(dll).size} bytes`);

const first = makeFrame(0);
const next = makeFrame(181);
check('1080p downward scroll', first, next, {status: 'matched', shift: 181});
check('1080p upward scroll', next, first, {status: 'matched', shift: -181});

const sticky = {header: 74, footer: 102};
const stickyFirst = makeFrame(0, sticky);
const stickyNext = makeFrame(227, sticky);
check('sticky header and footer detection', stickyFirst, stickyNext, {status: 'matched', shift: 227, top: 74, bottom: 102});
check('explicit bands', stickyNext, stickyFirst, {status: 'matched', shift: -227, top: 74, bottom: 102}, {top: 74, bottom: 102});
check('no candidates preserves undefined score', stickyFirst, stickyNext, {status: 'unmatched', score: undefined}, {top: 650, bottom: 400});

const columns = {sidebar: 687};
const sidebarFirst = makeFrame(0, columns);
const sidebarNext = makeFrame(151, columns);
check('fixed sidebar with moving feed', sidebarFirst, sidebarNext, {status: 'matched', shift: 151});
check('masked nonzero registration score', sidebarFirst,
  pointChanges(sidebarNext, 720, 248, 752, 412), {status: 'matched', shift: 151});
check('nonzero sparse score', first, pointChanges(next, 720, 248, 752, 412), {status: 'matched', shift: 181});

check('duplicate with changed alpha', first, {...first, data: Uint8Array.from(first.data, (value, i) => i % 4 === 3 ? 16 : value)},
  {status: 'duplicate'});
const hover = pointChanges(first, 232, 123, 351, 225);
assert.ok(frameDifference(first, hover) >= .0015);
check('settled with localized changes', first, hover, {status: 'duplicate'});
check('ambiguous repeating stripes', makeFrame(0, {repeat: true}), makeFrame(7, {repeat: true}), {status: 'ambiguous'});
const dark = {...first, data: Buffer.alloc(first.data.length)};
const light = {...first, data: Buffer.alloc(first.data.length, 255)};
check('unmatched different frames', dark, light, {status: 'unmatched', score: 80});
check('size changed', first, {...next, width: next.width - 1}, {status: 'size-changed'});
const small = {width: 120, height: 96, data: Buffer.alloc(120 * 96 * 4)};
const almostStill = pointChanges(pointChanges(small, 0, 0, 90, 1), 0, 3, 90, 4);
check('masked search with no usable overlap rows', small, almostStill, {status: 'unmatched', score: Infinity}, {});

for (let seed = 1; seed <= 16; ++seed) {
  const width = 100 + seed * 7;
  const height = 96 + seed * 9;
  const options = {width, height, seed, sidebar: seed % 2 ? 0 : width >> 1};
  const a = makeFrame(0, options);
  const b = pointChanges(makeFrame(seed + 5, options), width - 20, 44, width - 10, 56);
  const bands = seed % 3 ? undefined : {top: seed, bottom: seed * 2};
  const js = withSimd(false, () => matchFrames(a, b, bands));
  assert.deepEqual(matchFramesNative(a, b, bands), js, `varied shape ${seed}`);
}
console.log('PASS 16 varied dimensions, bands and sidebar widths');

const koffi = require('koffi');
const library = koffi.load(dll);
const diff = library.func('int suira_frame_difference(const uint8_t *a, const uint8_t *b, int width, int height, _Out_ double *outDiff)');
for (const image of [first, hover, next, light]) {
  const output = [0];
  assert.equal(diff(first.data, image.data, first.width, first.height, output), 1);
  assert.equal(output[0], frameDifference(first, image));
}
console.log('PASS frameDifference ABI');

benchmark('1920x1080', first, next);
benchmark('1920x1080 fixed sidebar', sidebarFirst, sidebarNext);
const large = {width: 2560, height: 1440};
const largeFirst = makeFrame(0, large);
const largeNext = makeFrame(219, large);
check('2.5K downward scroll', largeFirst, largeNext, {status: 'matched', shift: 219});
benchmark('2560x1440', largeFirst, largeNext);
