'use strict';

/**
 * Mini Screen Studio spring-physics camera & post-record trim engine (SuiraStudioCamera).
 * Drives silky damped cursor glide, Screen-Studio-style click Auto-Zoom, cursor trail,
 * and deterministic post-recording trim math for WebM / MP4 / GIF export.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.SuiraStudioCamera = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  const STUDIO_BACKGROUNDS = {
    mist: { label: '雾白柔和', tokenA: '--paper-soft', tokenB: '--paper-sink' },
    pine: { label: '青岚松风', tokenA: '--jade-3', tokenB: '--jade-9' },
    amber: { label: '琥珀暖光', tokenA: '--accent-3', tokenB: '--accent-6' },
    midnight: { label: '墨夜曜影', tokenA: '--slate-11', tokenB: '--slate-12' },
    none: { label: '纯净无边', tokenA: '', tokenB: '' }
  };

  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  function stepSpring(state, target, dtSec, { stiffness = 140 } = {}) {
    // Exact critically damped motion. A missed frame advances the same curve.
    const dt = clamp(Number(dtSec) || 0, 0, 0.25);
    const speed = Math.sqrt(stiffness);
    const offset = state.value - target;
    const slope = state.velocity + speed * offset;
    const decay = Math.exp(-speed * dt);
    state.value = target + (offset + slope * dt) * decay;
    state.velocity = (state.velocity - speed * slope * dt) * decay;
    if (Math.abs(target - state.value) < 0.0005 && Math.abs(state.velocity) < 0.0005) {
      state.value = target;
      state.velocity = 0;
    }
    return state.value;
  }

  function createStudioCamera({ zoomFactor = 1.22, holdMs = 2500 } = {}) {
    const state = {
      zoomFactor: clamp(Number(zoomFactor) || 1.6, 1.15, 2.5),
      holdMs: Math.max(600, Number(holdMs) || 2000),
      cursorX: { value: 0.5, velocity: 0 },
      cursorY: { value: 0.5, velocity: 0 },
      camX: { value: 0.5, velocity: 0 },
      camY: { value: 0.5, velocity: 0 },
      zoom: { value: 1, velocity: 0 },
      targetCursorX: 0.5,
      targetCursorY: 0.5,
      targetCamX: 0.5,
      targetCamY: 0.5,
      targetZoom: 1,
      zoomUntil: 0,
      hasCursor: false,
      trail: [],
      ripples: []
    };

    function setZoomFactor(factor) {
      state.zoomFactor = clamp(Number(factor) || 1.6, 1.15, 2.5);
    }

    function onMove(nx, ny, nowMs = Date.now()) {
      const x = clamp(Number(nx) || 0, 0.01, 0.99);
      const y = clamp(Number(ny) || 0, 0.01, 0.99);
      if (!state.hasCursor) {
        state.cursorX.value = x;
        state.cursorY.value = y;
        state.hasCursor = true;
      }
      state.targetCursorX = x;
      state.targetCursorY = y;
      // Gently pan zoomed camera when cursor moves outside inner dead-zone
      if (state.targetZoom > 1.02) {
        const margin = 0.29 / state.targetZoom;
        const nextX = clamp(state.targetCamX, x - margin, x + margin);
        const nextY = clamp(state.targetCamY, y - margin, y + margin);
        if (nextX !== state.targetCamX || nextY !== state.targetCamY) {
          state.targetCamX = nextX;
          state.targetCamY = nextY;
          state.zoomUntil = Math.max(state.zoomUntil, nowMs + 1100);
        }
      }
    }

    function onClick(nx, ny, nowMs = Date.now(), { autoZoom = true } = {}) {
      const x = clamp(Number(nx) || 0.5, 0.04, 0.96);
      const y = clamp(Number(ny) || 0.5, 0.04, 0.96);
      onMove(x, y, nowMs);
      state.ripples.push({ nx: x, ny: y, start: nowMs, duration: 560 });
      if (state.ripples.length > 8) state.ripples.shift();
      if (autoZoom) {
        if (state.zoom.value < 1.005) {
          state.camX = { value:x, velocity:0 };
          state.camY = { value:y, velocity:0 };
        }
        if (state.zoom.value < 1.005 || Math.abs(x-state.targetCamX)>.23) state.targetCamX=x;
        if (state.zoom.value < 1.005 || Math.abs(y-state.targetCamY)>.23) state.targetCamY=y;
        state.targetZoom = state.zoomFactor;
        state.zoomUntil = nowMs + state.holdMs;
      }
    }

    function step(dtSec, nowMs = Date.now(), { autoZoom = true } = {}) {
      if (!autoZoom || nowMs > state.zoomUntil) {
        state.targetZoom = 1;
        // Keep the same focal point on the way out.
      }
      const cx = stepSpring(state.cursorX, state.targetCursorX, dtSec, { stiffness: 210 });
      const cy = stepSpring(state.cursorY, state.targetCursorY, dtSec, { stiffness: 210 });
      const camX = stepSpring(state.camX, state.targetCamX, dtSec, { stiffness: 46 });
      const camY = stepSpring(state.camY, state.targetCamY, dtSec, { stiffness: 46 });
      const z = clamp(stepSpring(state.zoom, state.targetZoom, dtSec, { stiffness: 45 }), 1, 2.6);

      if (state.hasCursor) {
        const last = state.trail[state.trail.length - 1];
        if (!last || Math.hypot(cx - last.x, cy - last.y) > 0.0025) {
          state.trail.push({ x: cx, y: cy, ts: nowMs });
          if (state.trail.length > 10) state.trail.shift();
        }
      }
      state.trail = state.trail.filter(pt => nowMs - pt.ts < 220);
      state.ripples = state.ripples.filter(r => nowMs - r.start < r.duration);

      return {
        cursorX: cx,
        cursorY: cy,
        camX,
        camY,
        zoom: z,
        hasCursor: state.hasCursor,
        trail: state.trail,
        ripples: state.ripples
      };
    }

    function computeCrop(vw, vh) {
      const z = clamp(state.zoom.value, 1, 2.6);
      const sw = vw / z;
      const sh = vh / z;
      // Anchor the clicked point throughout the transition, including at screen edges.
      const sx = clamp(state.camX.value, 0, 1) * (vw - sw);
      const sy = clamp(state.camY.value, 0, 1) * (vh - sh);
      return { sx, sy, sw, sh, zoom: z };
    }

    function reset() {
      state.cursorX = { value: 0.5, velocity: 0 };
      state.cursorY = { value: 0.5, velocity: 0 };
      state.camX = { value: 0.5, velocity: 0 };
      state.camY = { value: 0.5, velocity: 0 };
      state.zoom = { value: 1, velocity: 0 };
      state.targetZoom = 1;
      state.zoomUntil = 0;
      state.targetCamX = state.targetCamY = state.targetCursorX = state.targetCursorY = 0.5;
      state.hasCursor = false;
      state.trail = [];
      state.ripples = [];
    }

    return { setZoomFactor, onMove, onClick, step, computeCrop, reset };
  }

  function parseFiniteNumber(val, fallback) {
    if (val === null || val === undefined || typeof val === 'boolean') return fallback;
    if (typeof val === 'string' && val.trim() === '') return fallback;
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
  }

  function roundCentis(val) {
    return Math.round(val * 100) / 100;
  }

  function normalizeTrimRange(durationSec, startSec, endSec, minSpanSec = 0.3, options = {}) {
    const rawDur = Math.max(0, parseFiniteNumber(durationSec, 0));
    if (rawDur <= 0) return { start: 0, end: 0, span: 0 };
    const dur = rawDur >= 0.01 ? roundCentis(rawDur) : rawDur;
    const spanMin = Math.min(dur, Math.max(0, parseFiniteNumber(minSpanSec, 0.3)));
    const rawStart = parseFiniteNumber(startSec, 0);
    const rawEnd = parseFiniteNumber(endSec, dur);
    const activeHandle = options && typeof options === 'object' ? options.activeHandle : undefined;

    let start;
    let end;
    if (activeHandle === 'start') {
      end = clamp(rawEnd, spanMin, dur);
      start = clamp(rawStart, 0, Math.max(0, end - spanMin));
    } else if (activeHandle === 'end') {
      start = clamp(rawStart, 0, Math.max(0, dur - spanMin));
      end = clamp(rawEnd, Math.min(dur, start + spanMin), dur);
    } else {
      start = clamp(rawStart, 0, Math.max(0, dur - spanMin));
      end = clamp(rawEnd, Math.min(dur, start + spanMin), dur);
    }

    start = roundCentis(start);
    end = roundCentis(end);
    if (end > dur) end = dur;
    if (start < 0) start = 0;
    if (end - start < spanMin - 1e-9) {
      if (activeHandle === 'start') {
        start = Math.max(0, roundCentis(end - spanMin));
      } else {
        end = Math.min(dur, roundCentis(start + spanMin));
      }
    }
    if (start > end) {
      if (activeHandle === 'start') start = end;
      else end = start;
    }
    return { start, end, span: Math.max(0, roundCentis(end - start)) };
  }

  function sliceGifFramesForTrim(frames, fps, startSec, endSec) {
    if (!Array.isArray(frames) || !frames.length) return [];
    const rate = Math.max(1, Number(fps) || 10);
    const totalDur = frames.length / rate;
    const range = normalizeTrimRange(totalDur, startSec, endSec, 1 / rate);
    const startIdx = clamp(Math.floor(range.start * rate), 0, frames.length - 1);
    const endIdx = clamp(Math.ceil(range.end * rate), startIdx + 1, frames.length);
    return frames.slice(startIdx, endIdx);
  }

  return {
    STUDIO_BACKGROUNDS,
    stepSpring,
    createStudioCamera,
    normalizeTrimRange,
    sliceGifFramesForTrim
  };
});
