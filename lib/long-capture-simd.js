'use strict';

const path = require('node:path');
const {existsSync} = require('node:fs');

const dllRelativePath = path.join('native', 'bin', 'win32-x64', 'suira_stitch.dll');
let match;

function isAvailable() {
  if (match !== undefined) return match !== null;
  match = null;
  if (process.platform !== 'win32' || process.arch !== 'x64') return false;

  const local = path.join(__dirname, '..', dllRelativePath)
    .replace(/([\\/])app\.asar(?=[\\/])/i, '$1app.asar.unpacked');
  const candidates = new Set([local]);
  if (process.resourcesPath) {
    candidates.add(path.join(process.resourcesPath, 'app.asar.unpacked', dllRelativePath));
    candidates.add(path.join(process.resourcesPath, dllRelativePath));
  }

  try {
    const koffi = require('koffi');
    const result = koffi.struct({
      status: 'int', shift: 'int', top: 'int', bottom: 'int', score: 'double', rivalScore: 'double',
    });
    for (const dllPath of candidates) {
      if (!existsSync(dllPath)) continue;
      try {
        const library = koffi.load(dllPath);
        match = library.func('suira_match_frames', 'int', [
          'const uint8_t *', 'const uint8_t *', 'int', 'int', 'int', 'int', 'int',
          koffi.out(koffi.pointer(result)),
        ]);
        return true;
      } catch {
        // A failed load may have a second candidate in the packaged resources.
      }
    }
  } catch {
    // Koffi is optional for frame matching.
  }
  return false;
}

function matchFramesNative(previous, current, bands) {
  const {width, height, data} = previous;
  if (width !== current.width || height !== current.height) return {status: 'size-changed'};
  const top = bands?.top ?? 0;
  const bottom = bands?.bottom ?? 0;
  if (!Number.isInteger(width) || width < 25 || width > 16384 ||
      !Number.isInteger(height) || height < 1 || height > 16384 || width * height > 40_000_000 ||
      !(data instanceof Uint8Array) || !(current.data instanceof Uint8Array) ||
      data.length !== width * height * 4 || current.data.length !== data.length ||
      !Number.isInteger(top) || !Number.isInteger(bottom) ||
      top < 0 || bottom < 0 || top + bottom > height || !isAvailable()) return null;

  const result = {};
  try {
    if (!match(data, current.data, width, height, bands ? 1 : 0, top, bottom, result)) return null;
  } catch {
    return null;
  }
  switch (result.status) {
    case 1: return {status: 'duplicate'};
    case 2: return {status: 'unmatched', score: Number.isNaN(result.score) ? undefined : result.score};
    case 3: return {status: 'ambiguous', score: result.score, rivalScore: result.rivalScore};
    case 4: return {status: 'matched', shift: result.shift, top: result.top, bottom: result.bottom, score: result.score};
    default: return null;
  }
}

module.exports = {isAvailable, matchFramesNative};
