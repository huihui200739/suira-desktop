'use strict';

(() => {
/**
 * Build a deterministic 256-color global palette:
 * - Indices 0..215: 6x6x6 RGB cube
 * - Indices 216..255: 40-step grayscale ramp
 */
function buildGlobalPalette() {
  const palette = new Uint8Array(256 * 3);
  let idx = 0;
  for (let r = 0; r < 6; r++) {
    for (let g = 0; g < 6; g++) {
      for (let b = 0; b < 6; b++) {
        palette[idx++] = Math.round((r * 255) / 5);
        palette[idx++] = Math.round((g * 255) / 5);
        palette[idx++] = Math.round((b * 255) / 5);
      }
    }
  }
  for (let i = 0; i < 40; i++) {
    const v = Math.round((i * 255) / 39);
    palette[idx++] = v;
    palette[idx++] = v;
    palette[idx++] = v;
  }
  return palette;
}

const GLOBAL_PALETTE = buildGlobalPalette();

function quantizeRgbaToIndices(rgba, pixelCount) {
  const out = new Uint8Array(pixelCount);
  for (let i = 0, p = 0; i < pixelCount; i++, p += 4) {
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
    if (maxC - minC <= 10) {
      const lum = (r * 77 + g * 150 + b * 29) >> 8;
      out[i] = 216 + Math.min(39, Math.round((lum * 39) / 255));
    } else {
      const ri = Math.round((r * 5) / 255);
      const gi = Math.round((g * 5) / 255);
      const bi = Math.round((b * 5) / 255);
      out[i] = ri * 36 + gi * 6 + bi;
    }
  }
  return out;
}

function expand(indices, rgba) {
  for (let i = 0, p = 0; i < indices.length; i++, p += 4) {
    const offset = indices[i] * 3;
    rgba[p] = GLOBAL_PALETTE[offset];
    rgba[p+1] = GLOBAL_PALETTE[offset+1];
    rgba[p+2] = GLOBAL_PALETTE[offset+2];
    rgba[p+3] = 255;
  }
}

const palette = { GLOBAL_PALETTE, quantizeRgbaToIndices, expand };
if (typeof module === 'object') module.exports = palette;
else window.SuiraGifPalette = palette;
})();
