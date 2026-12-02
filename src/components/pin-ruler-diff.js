'use strict';

/**
 * CleanShot/Figma-grade Pixel Ruler (Alt hover 4-way edge spacing + Alt drag 2-point measure)
 * and Overlay Diff engine (Diff highlight / Split curtain / Onion skin) for Pin windows.
 */
(function initPinRulerDiff(root) {
  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  function visiblePixelDelta(rgbaA, idxA, rgbaB, idxB) {
    const aA = rgbaA[idxA + 3];
    const aB = rgbaB[idxB + 3];
    const alphaDelta = Math.abs(aA - aB);
    const fA = aA / 255;
    const fB = aB / 255;
    return (
      Math.abs(rgbaA[idxA] * fA - rgbaB[idxB] * fB) +
      Math.abs(rgbaA[idxA + 1] * fA - rgbaB[idxB + 1] * fB) +
      Math.abs(rgbaA[idxA + 2] * fA - rgbaB[idxB + 2] * fB) +
      alphaDelta
    );
  }

  /**
   * Scans outward in 4 directions from (ix, iy) on an RGBA pixel buffer to locate
   * visual edges (detecting both drift from start pixel and sharp 1px step borders, including alpha).
   */
  function scanFourWayEdges(rgba, width, height, ix, iy, { threshold = 48 } = {}) {
    if (
      !rgba ||
      !Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || height < 1 ||
      rgba.length < width * height * 4 ||
      !Number.isFinite(ix) || !Number.isFinite(iy)
    ) {
      return null;
    }
    const cx = clamp(Math.round(ix), 0, width - 1);
    const cy = clamp(Math.round(iy), 0, height - 1);
    const idxAt = (x, y) => (y * width + x) * 4;
    const baseIdx = idxAt(cx, cy);
    const stepThreshold = Math.max(24, Math.round(threshold * 0.78));

    const isEdge = (nx, ny, prevX, prevY) => {
      const nIdx = idxAt(nx, ny);
      if (visiblePixelDelta(rgba, nIdx, rgba, baseIdx) > threshold) return true;
      const pIdx = idxAt(prevX, prevY);
      return visiblePixelDelta(rgba, nIdx, rgba, pIdx) > stepThreshold;
    };

    let left = cx;
    while (left > 0 && !isEdge(left - 1, cy, left, cy)) left -= 1;
    let right = cx;
    while (right < width - 1 && !isEdge(right + 1, cy, right, cy)) right += 1;
    let top = cy;
    while (top > 0 && !isEdge(cx, top - 1, cx, top)) top -= 1;
    let bottom = cy;
    while (bottom < height - 1 && !isEdge(cx, bottom + 1, cx, bottom)) bottom += 1;

    return {
      cx,
      cy,
      left,
      right,
      top,
      bottom,
      distLeft: cx - left,
      distRight: right - cx,
      distTop: cy - top,
      distBottom: bottom - cy,
      spanW: right - left + 1,
      spanH: bottom - top + 1
    };
  }

  function measureTwoPoints(p1, p2) {
    const dx = Math.round(p2.x - p1.x);
    const dy = Math.round(p2.y - p1.y);
    const width = Math.abs(dx);
    const height = Math.abs(dy);
    const distance = Math.round(Math.hypot(dx, dy) * 10) / 10;
    return { dx, dy, width, height, distance };
  }

  /**
   * Computes pixel-by-pixel differences between image A and image B over the union of valid pixels.
   * Cells outside both images are left transparent and excluded from diff totals.
   * Distinguishes `exactMatch` (0 visible delta) from `withinTolerance` (all deltas <= tolerance).
   */
  function computePixelDiff(rgbaA, wA, hA, rgbaB, wB, hB, { tolerance = 18, maxPixels = 25_000_000 } = {}) {
    const validA = Number.isInteger(wA) && Number.isInteger(hA) && wA > 0 && hA > 0 && rgbaA && rgbaA.length >= wA * hA * 4;
    const validB = Number.isInteger(wB) && Number.isInteger(hB) && wB > 0 && hB > 0 && rgbaB && rgbaB.length >= wB * hB * 4;
    if (!validA || !validB) {
      return {
        width: 0,
        height: 0,
        totalPixels: 0,
        diffPixels: 0,
        exactDiffPixels: 0,
        diffPercent: 0,
        exactMatch: false,
        withinTolerance: false,
        rgba: new Uint8ClampedArray(0),
        error: '图片像素缓冲无效'
      };
    }
    const width = Math.max(wA, wB);
    const height = Math.max(hA, hB);
    if (width * height > maxPixels) {
      return {
        width: 0,
        height: 0,
        totalPixels: 0,
        diffPixels: 0,
        exactDiffPixels: 0,
        diffPercent: 0,
        exactMatch: false,
        withinTolerance: false,
        rgba: new Uint8ClampedArray(0),
        error: '对比画布像素超出安全上限'
      };
    }
    const out = new Uint8ClampedArray(width * height * 4);
    const limit = Math.max(0, Number(tolerance) || 0) * 3;
    let unionPixels = 0;
    let diffPixels = 0;
    let exactDiffPixels = 0;

    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const outIdx = (y * width + x) * 4;
        const inA = x < wA && y < hA;
        const inB = x < wB && y < hB;
        if (!inA && !inB) {
          continue;
        }
        unionPixels += 1;
        if (!inA || !inB) {
          diffPixels += 1;
          exactDiffPixels += 1;
          out[outIdx] = 235;
          out[outIdx + 1] = 52;
          out[outIdx + 2] = 128;
          out[outIdx + 3] = 225;
          continue;
        }
        const iA = (y * wA + x) * 4;
        const iB = (y * wB + x) * 4;
        const delta = visiblePixelDelta(rgbaA, iA, rgbaB, iB);

        if (delta > 0.001) exactDiffPixels += 1;
        if (delta > limit) {
          diffPixels += 1;
          const boost = Math.min(255, 165 + Math.round(delta / 4));
          out[outIdx] = boost;
          out[outIdx + 1] = 36;
          out[outIdx + 2] = 112;
          out[outIdx + 3] = 235;
        } else {
          const lum = Math.round(0.299 * rgbaA[iA] + 0.587 * rgbaA[iA + 1] + 0.114 * rgbaA[iA + 2]);
          const muted = Math.round(lum * 0.55 + 48);
          out[outIdx] = muted;
          out[outIdx + 1] = muted;
          out[outIdx + 2] = muted;
          out[outIdx + 3] = 245;
        }
      }
    }

    const diffPercent = unionPixels ? Math.round((diffPixels / unionPixels) * 10000) / 100 : 0;
    const sameDims = wA === wB && hA === hB;
    return {
      width,
      height,
      totalPixels: unionPixels,
      diffPixels,
      exactDiffPixels,
      diffPercent,
      exactMatch: exactDiffPixels === 0 && sameDims,
      withinTolerance: diffPixels === 0 && sameDims,
      rgba: out
    };
  }

  function drawPill(ctx, text, cx, cy, viewW, viewH, { bg, fg }) {
    ctx.save();
    ctx.font = '600 11px "MiSans VF", "Segoe UI", sans-serif';
    const tw = Math.ceil(ctx.measureText(text).width);
    const pw = tw + 12;
    const ph = 18;
    const px = clamp(Math.round(cx - pw / 2), 4, Math.max(4, viewW - pw - 4));
    const py = clamp(Math.round(cy - ph / 2), 4, Math.max(4, viewH - ph - 4));
    const r = 5;
    ctx.beginPath();
    ctx.moveTo(px + r, py);
    ctx.arcTo(px + pw, py, px + pw, py + ph, r);
    ctx.arcTo(px + pw, py + ph, px, py + ph, r);
    ctx.arcTo(px, py + ph, px, py, r);
    ctx.arcTo(px, py, px + pw, py, r);
    ctx.closePath();
    ctx.fillStyle = bg;
    ctx.fill();
    ctx.fillStyle = fg;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, px + pw / 2, py + ph / 2 + 0.5);
    ctx.restore();
  }

  function drawRulerOverlay(ctx, { fit, dims, edges, dragMeasure, cursor, viewW, viewH, colors }) {
    if (!ctx || !fit || !dims) return;
    const accent = colors.accent;
    const pillBg = colors.pillBg;
    const pillFg = colors.pillFg;
    const fillTint = colors.fillTint;
    const cap = 5;

    ctx.save();
    if (dragMeasure) {
      const sx = fit.x + (dragMeasure.start.x / dims.w) * fit.w;
      const sy = fit.y + (dragMeasure.start.y / dims.h) * fit.h;
      const ex = fit.x + (dragMeasure.end.x / dims.w) * fit.w;
      const ey = fit.y + (dragMeasure.end.y / dims.h) * fit.h;
      const rx = Math.min(sx, ex);
      const ry = Math.min(sy, ey);
      const rw = Math.abs(ex - sx);
      const rh = Math.abs(ey - sy);

      ctx.fillStyle = fillTint;
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(ex, ey);
      ctx.stroke();

      for (const [px, py] of [[sx, sy], [ex, ey]]) {
        ctx.beginPath();
        ctx.arc(px, py, 3.5, 0, Math.PI * 2);
        ctx.fillStyle = accent;
        ctx.fill();
      }
      const m = measureTwoPoints(dragMeasure.start, dragMeasure.end);
      drawPill(ctx, `${m.width} × ${m.height} · ${m.distance}px`, (sx + ex) / 2, Math.max(16, ry - 14), viewW, viewH, { bg: pillBg, fg: pillFg });
      ctx.restore();
      return;
    }

    if (!edges || !cursor) {
      ctx.restore();
      return;
    }
    const x1 = fit.x + (edges.left / dims.w) * fit.w;
    const x2 = fit.x + ((edges.right + 1) / dims.w) * fit.w;
    const y1 = fit.y + (edges.top / dims.h) * fit.h;
    const y2 = fit.y + ((edges.bottom + 1) / dims.h) * fit.h;
    const cx = cursor.x;
    const cy = cursor.y;

    // Subtle bounded highlight box
    ctx.fillStyle = fillTint;
    ctx.fillRect(x1, y1, Math.max(1, x2 - x1), Math.max(1, y2 - y1));

    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    // Horizontal span + end caps
    ctx.moveTo(x1, cy); ctx.lineTo(x2, cy);
    ctx.moveTo(x1, cy - cap); ctx.lineTo(x1, cy + cap);
    ctx.moveTo(x2, cy - cap); ctx.lineTo(x2, cy + cap);
    // Vertical span + end caps
    ctx.moveTo(cx, y1); ctx.lineTo(cx, y2);
    ctx.moveTo(cx - cap, y1); ctx.lineTo(cx + cap, y1);
    ctx.moveTo(cx - cap, y2); ctx.lineTo(cx + cap, y2);
    ctx.stroke();

    // Directional spacing pills when there is room
    if (x2 - x1 >= 34) {
      drawPill(ctx, `${edges.spanW}px`, (x1 + x2) / 2, cy - 14, viewW, viewH, { bg: pillBg, fg: pillFg });
    }
    if (y2 - y1 >= 34) {
      drawPill(ctx, `${edges.spanH}px`, cx + 26, (y1 + y2) / 2, viewW, viewH, { bg: pillBg, fg: pillFg });
    }
    // Corner summary HUD with 4-way edge distances
    drawPill(
      ctx,
      `${edges.spanW}×${edges.spanH} · ↑${edges.distTop} ↓${edges.distBottom} ←${edges.distLeft} →${edges.distRight}`,
      viewW / 2,
      16,
      viewW,
      viewH,
      { bg: pillBg, fg: pillFg }
    );
    ctx.restore();
  }

  /**
   * Parses image dimensions directly from raw file header bytes (PNG, JPEG, GIF, WebP, BMP)
   * without decoding pixels, enabling fail-closed resolution budget checks before full reads.
   */
  function parseImageHeaderDims(bytes) {
    if (!bytes || bytes.length < 18) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // PNG: 89 50 4E 47 0D 0A 1A 0A ... IHDR
    if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
        bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52) {
      return { w: view.getUint32(16, false), h: view.getUint32(20, false) };
    }
    // GIF: GIF87a / GIF89a
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
      return { w: view.getUint16(6, true), h: view.getUint16(8, true) };
    }
    // JPEG: scan SOF0..SOF3/SOF5..SOF7/SOF9..SOF11/SOF13..SOF15
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
      let off = 2;
      while (off + 9 < bytes.length) {
        if (bytes[off] !== 0xff) break;
        const marker = bytes[off + 1];
        if (marker === 0xd9 || marker === 0xda) break;
        const len = (bytes[off + 2] << 8) | bytes[off + 3];
        if (len < 2 || off + 2 + len > bytes.length) break;
        if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
            (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
          return { h: (bytes[off + 5] << 8) | bytes[off + 6], w: (bytes[off + 7] << 8) | bytes[off + 8] };
        }
        off += 2 + len;
      }
      return null;
    }
    // BMP: 'BM' — distinguish 12-byte BITMAPCOREHEADER (16-bit dims) vs >=40-byte BITMAPINFOHEADER+ (32-bit dims)
    if (bytes[0] === 0x42 && bytes[1] === 0x4d && bytes.length >= 22) {
      const dibSize = view.getUint32(14, true);
      if (dibSize === 12) {
        return { w: view.getUint16(18, true), h: view.getUint16(20, true) };
      }
      if (dibSize >= 40 && bytes.length >= 26) {
        return { w: Math.abs(view.getInt32(18, true)), h: Math.abs(view.getInt32(22, true)) };
      }
      return null;
    }
    // WebP: RIFF....WEBP (VP8X / VP8L / VP8 )
    if (bytes.length >= 30 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
      const tag = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
      if (tag === 'VP8X') {
        const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
        const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
        return { w, h };
      }
      if (tag === 'VP8L' && bytes[20] === 0x2f) {
        const bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
        return { w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1 };
      }
      if (tag === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
        return { w: view.getUint16(26, true) & 0x3fff, h: view.getUint16(28, true) & 0x3fff };
      }
    }
    return null;
  }

  const api = {
    scanFourWayEdges,
    measureTwoPoints,
    computePixelDiff,
    drawRulerOverlay,
    parseImageHeaderDims
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SuiraPinRuler = api;
})(typeof window !== 'undefined' ? window : globalThis);
