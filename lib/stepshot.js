'use strict';

/**
 * StepShot · 步骤捕手核心引擎
 *
 * 100% 本地优先、纯 Node + pngjs 图像合成：
 * - 监听全局鼠标左键点击并抓取瞬时屏幕帧与前台窗口标题；
 * - 在点击坐标处绘制双层高亮聚光圆环 + 实心递增序号圆章（自动适配多屏/DPI 并防边界裁切）；
 * - 支持录后编辑步骤说明、删除误点、拖拽/移动调整顺序（自动重编号并重绘序号圆章）；
 * - 支持一键导出结构化图文 Markdown SOP 教程，以及纵向拼接高清步骤长图 PNG。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { PNG } = require('pngjs');
const { InputTelemetryWatcher } = require('./input-telemetry');

/* ---------- 5×7 位图字体（用于纯 Node PNG 序号章与步骤标题条） ---------- */

const FONT_5X7 = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  'A': ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  'B': ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  'C': ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  'D': ['11100', '10010', '10001', '10001', '10001', '10010', '11100'],
  'E': ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  'F': ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  'G': ['01110', '10001', '10000', '10111', '10001', '10001', '01110'],
  'H': ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  'I': ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  'J': ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  'K': ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  'L': ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  'M': ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  'N': ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  'O': ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  'P': ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  'Q': ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  'R': ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  'S': ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  'T': ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  'U': ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  'V': ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  'W': ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  'X': ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  'Y': ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  'Z': ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
  ':': ['00000', '00100', '00100', '00000', '00100', '00100', '00000'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  '#': ['01010', '11111', '01010', '01010', '11111', '01010', '00000'],
  '/': ['00001', '00010', '00100', '00100', '01000', '10000', '00000']
};

/* ---------- 基础 RGBA 像素绘制工具 ---------- */

function blendPixel(data, width, height, x, y, r, g, b, alpha) {
  if (x < 0 || y < 0 || x >= width || y >= height || alpha <= 0) return;
  const idx = (y * width + x) * 4;
  const a = Math.max(0, Math.min(1, alpha));
  const inv = 1 - a;
  data[idx] = Math.round(r * a + data[idx] * inv);
  data[idx + 1] = Math.round(g * a + data[idx + 1] * inv);
  data[idx + 2] = Math.round(b * a + data[idx + 2] * inv);
  data[idx + 3] = Math.min(255, Math.round(255 * (a + (data[idx + 3] / 255) * inv)));
}

function fillRect(data, width, height, x0, y0, w, h, r, g, b, alpha = 1) {
  const sx = Math.max(0, Math.floor(x0));
  const sy = Math.max(0, Math.floor(y0));
  const ex = Math.min(width, Math.ceil(x0 + w));
  const ey = Math.min(height, Math.ceil(y0 + h));
  for (let y = sy; y < ey; y += 1) {
    for (let x = sx; x < ex; x += 1) {
      blendPixel(data, width, height, x, y, r, g, b, alpha);
    }
  }
}

function fillCircle(data, width, height, cx, cy, radius, r, g, b, alpha = 1) {
  const minX = Math.max(0, Math.floor(cx - radius - 1.5));
  const maxX = Math.min(width - 1, Math.ceil(cx + radius + 1.5));
  const minY = Math.max(0, Math.floor(cy - radius - 1.5));
  const maxY = Math.min(height - 1, Math.ceil(cy + radius + 1.5));
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      if (d <= radius - 0.5) {
        blendPixel(data, width, height, x, y, r, g, b, alpha);
      } else if (d < radius + 0.8) {
        const cov = Math.max(0, Math.min(1, (radius + 0.8 - d) / 1.3));
        blendPixel(data, width, height, x, y, r, g, b, alpha * cov);
      }
    }
  }
}

function strokeRing(data, width, height, cx, cy, radius, thickness, r, g, b, alpha = 1) {
  const half = thickness / 2;
  const outer = radius + half + 1.2;
  const minX = Math.max(0, Math.floor(cx - outer));
  const maxX = Math.min(width - 1, Math.ceil(cx + outer));
  const minY = Math.max(0, Math.floor(cy - outer));
  const maxY = Math.min(height - 1, Math.ceil(cy + outer));
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const dist = Math.abs(Math.hypot(x + 0.5 - cx, y + 0.5 - cy) - radius);
      if (dist <= half - 0.4) {
        blendPixel(data, width, height, x, y, r, g, b, alpha);
      } else if (dist < half + 0.9) {
        const cov = Math.max(0, Math.min(1, (half + 0.9 - dist) / 1.3));
        blendPixel(data, width, height, x, y, r, g, b, alpha * cov);
      }
    }
  }
}

function drawGlowHalo(data, width, height, cx, cy, innerR, outerR, r, g, b, maxAlpha) {
  const minX = Math.max(0, Math.floor(cx - outerR - 1));
  const maxX = Math.min(width - 1, Math.ceil(cx + outerR + 1));
  const minY = Math.max(0, Math.floor(cy - outerR - 1));
  const maxY = Math.min(height - 1, Math.ceil(cy + outerR + 1));
  const span = Math.max(1, outerR - innerR);
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      if (d >= innerR && d <= outerR) {
        const t = 1 - (d - innerR) / span;
        blendPixel(data, width, height, x, y, r, g, b, maxAlpha * t * t);
      }
    }
  }
}

function drawBitmapText(data, width, height, text, startX, startY, scale, r, g, b, alpha = 1) {
  const str = String(text || '').toUpperCase();
  const s = Math.max(1, Math.round(scale));
  const charAdvance = 6 * s;
  let cursorX = Math.round(startX);
  const topY = Math.round(startY);
  for (let i = 0; i < str.length; i += 1) {
    const glyph = FONT_5X7[str[i]] || FONT_5X7[' '];
    for (let row = 0; row < 7; row += 1) {
      const bits = glyph[row];
      for (let col = 0; col < 5; col += 1) {
        if (bits[col] !== '1') continue;
        fillRect(data, width, height, cursorX + col * s, topY + row * s, s, s, r, g, b, alpha);
      }
    }
    cursorX += charAdvance;
  }
}

function measureBitmapText(text, scale) {
  const str = String(text || '');
  const s = Math.max(1, Math.round(scale));
  if (!str.length) return { width: 0, height: 7 * s };
  return { width: (str.length * 6 - 1) * s, height: 7 * s };
}

/* ---------- 坐标映射与点击聚光序号绘制 ---------- */

/**
 * 将屏幕坐标（支持多屏偏移与 DPI 缩放）安全映射到目标 PNG 像素坐标，
 * 并自动选择防裁切的序号圆章摆放位置。
 */
function mapClickToImageCoords({
  x = 0,
  y = 0,
  imgWidth,
  imgHeight,
  displayBounds = null,
  scaleFactor = 1,
  badgeRadius = 17
}) {
  const w = Math.max(1, Number(imgWidth) || 1);
  const h = Math.max(1, Number(imgHeight) || 1);
  let px = Number(x);
  let py = Number(y);
  if (!Number.isFinite(px)) px = w / 2;
  if (!Number.isFinite(py)) py = h / 2;

  if (displayBounds && Number.isFinite(displayBounds.width) && displayBounds.width > 0
      && Number.isFinite(displayBounds.height) && displayBounds.height > 0) {
    const ox = Number(displayBounds.x) || 0;
    const oy = Number(displayBounds.y) || 0;
    const sx = w / displayBounds.width;
    const sy = h / displayBounds.height;
    px = (px - ox) * sx;
    py = (py - oy) * sy;
  } else if (Number.isFinite(scaleFactor) && scaleFactor > 0 && scaleFactor !== 1) {
    px *= scaleFactor;
    py *= scaleFactor;
  }

  px = Math.max(0, Math.min(w - 1, Math.round(px)));
  py = Math.max(0, Math.min(h - 1, Math.round(py)));

  const margin = Math.min(Math.floor(Math.min(w, h) / 2), badgeRadius + 4);
  const offset = Math.round(badgeRadius * 1.45);
  // 首选右上角，靠近右边缘自动左翻，靠近顶边缘自动下翻
  let bx = px + offset;
  let by = py - offset;
  if (bx + badgeRadius + 3 > w) bx = px - offset;
  if (by - badgeRadius - 3 < 0) by = py + offset;
  bx = Math.max(margin, Math.min(w - margin - 1, Math.round(bx)));
  by = Math.max(margin, Math.min(h - margin - 1, Math.round(by)));

  return { clickX: px, clickY: py, badgeX: bx, badgeY: by };
}

/**
 * 在原始截图 PNG Buffer 上绘制双层高亮聚光圆环 + 实心递增序号圆章。
 * 不修改输入 Buffer。
 */
function annotateStepPng(pngBuffer, options = {}) {
  if (!Buffer.isBuffer(pngBuffer) || pngBuffer.length < 24) {
    throw new Error('无效的 PNG 截图数据');
  }
  const png = PNG.sync.read(pngBuffer);
  const { width, height, data } = png;
  const stepNumber = Math.max(1, Math.round(Number(options.stepNumber) || 1));
  const numText = String(stepNumber);

  // 根据图像分辨率自适应标注尺寸，同时兼容小图单测与 4K 高分屏
  const minSide = Math.min(width, height);
  const k = Math.max(0.55, Math.min(1.6, minSide / 720));
  const ringRadius = Math.max(10, Math.round(20 * k));
  const ringThick = Math.max(2, Math.round(3.5 * k));
  const haloOuter = Math.max(ringRadius + 8, Math.round(36 * k));
  const textScale = Math.max(1, Math.round(2 * k));
  const textDim = measureBitmapText(numText, textScale);
  const badgeRadius = Math.max(11, Math.round(Math.max(16 * k, textDim.width / 2 + 7 * k)));

  const { clickX, clickY, badgeX, badgeY } = mapClickToImageCoords({
    x: options.x,
    y: options.y,
    imgWidth: width,
    imgHeight: height,
    displayBounds: options.displayBounds || null,
    scaleFactor: options.scaleFactor || 1,
    badgeRadius
  });

  // 1. 双层聚光圆环：外层柔和暖红光晕 + 白色对比描边 + 主高亮圆环 + 中心微点
  drawGlowHalo(data, width, height, clickX, clickY, ringRadius * 0.6, haloOuter, 255, 77, 79, 0.42);
  strokeRing(data, width, height, clickX, clickY, ringRadius, ringThick + 3, 255, 255, 255, 0.92);
  strokeRing(data, width, height, clickX, clickY, ringRadius, ringThick, 239, 68, 68, 0.98);
  strokeRing(data, width, height, clickX, clickY, Math.max(6, Math.round(ringRadius * 0.56)), Math.max(1.5, ringThick * 0.55), 255, 197, 61, 0.9);
  fillCircle(data, width, height, clickX, clickY, Math.max(2.5, 3.6 * k), 239, 68, 68, 0.96);

  // 2. 递增序号实心圆章：柔和投影 + 白色外圈 + 醒目红色实心圆 + 白色数字
  fillCircle(data, width, height, badgeX + 1.5, badgeY + 2, badgeRadius + 1.5, 15, 23, 42, 0.34);
  fillCircle(data, width, height, badgeX, badgeY, badgeRadius + Math.max(1.8, 2.4 * k), 255, 255, 255, 0.98);
  fillCircle(data, width, height, badgeX, badgeY, badgeRadius, 229, 72, 77, 1);

  const tx = Math.round(badgeX - textDim.width / 2);
  const ty = Math.round(badgeY - textDim.height / 2);
  drawBitmapText(data, width, height, numText, tx, ty, textScale, 255, 255, 255, 1);

  return {
    buffer: PNG.sync.write(png),
    width,
    height,
    clickX,
    clickY,
    badgeX,
    badgeY
  };
}

/* ---------- 默认文案生成 ---------- */

function buildDefaultCaption(index, windowTitle, clickX, clickY) {
  const title = String(windowTitle || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
  if (title) return `步骤 ${index}：在「${title}」中点击操作`;
  return `步骤 ${index}：在坐标 (${Math.round(clickX)}, ${Math.round(clickY)}) 点击操作`;
}

function updateCaptionIndexPrefix(caption, oldIndex, newIndex) {
  const text = String(caption || '');
  const prefix = new RegExp(`^步骤\\s*${oldIndex}\\s*([：:])`);
  if (prefix.test(text)) {
    return text.replace(prefix, `步骤 ${newIndex}$1`);
  }
  return text;
}

/* ---------- StepShotSession 录制会话管理 ---------- */

class StepShotSession {
  constructor(options = {}) {
    this.captureFrame = typeof options.captureFrame === 'function' ? options.captureFrame : null;
    this.getForegroundWindow = typeof options.getForegroundWindow === 'function' ? options.getForegroundWindow : async () => null;
    this.createWatcher = typeof options.createWatcher === 'function' ? options.createWatcher : null;
    this.userDataDir = options.userDataDir || '';
    this.resolveHost = typeof options.resolveHost === 'function' ? options.resolveHost : null;
    this.onStep = typeof options.onStep === 'function' ? options.onStep : () => {};
    this.onStatus = typeof options.onStatus === 'function' ? options.onStatus : () => {};
    this.onError = typeof options.onError === 'function' ? options.onError : () => {};
    this.ownPid = Number.isInteger(options.ownPid) ? options.ownPid : process.pid;
    this.ignoreOwnPid = options.ignoreOwnPid !== false;
    this.toScreenPoint = options.toScreenPoint || (point => point);
    this.getIgnoreBounds = typeof options.getIgnoreBounds === 'function' ? options.getIgnoreBounds : () => null;
    this.minIntervalMs = Number.isFinite(options.minIntervalMs) ? Math.max(0, Number(options.minIntervalMs)) : 220;
    this.maxSteps = Math.max(1, Math.min(200, Number(options.maxSteps) || 60));

    this.state = 'idle'; // 'idle' | 'recording' | 'review'
    this.lastDeleted = null;
    this.steps = [];
    this.watcher = null;
    this.lastClickTs = 0;
    this.startedAt = 0;
    this._busy = false;
    this.generation = 0;
  }

  get isRecording() {
    return this.state === 'recording';
  }

  _setState(next) {
    this.state = next;
    this.onStatus(this.getStatus());
  }

  getStatus() {
    return {
      state: this.state,
      recording: this.state === 'recording',
      stepCount: this.steps.length,
      canRestore: Boolean(this.lastDeleted) && !this.isRecording,
      startedAt: this.startedAt
    };
  }

  async start() {
    if (this.state === 'recording') return { ok: true, alreadyRunning: true, ...this.getStatus() };
    if (this.watcher) return { ok: false, error: '正在启动步骤捕手' };
    if (this.steps.length >= this.maxSteps) return { ok: false, error: '已到步骤上限，请先导出或删除步骤' };
    const generation = ++this.generation;
    this.startedAt = Date.now();
    this.lastClickTs = 0;
    const watcherOpts = {
      mode: 'hud',
      pollMs: 20,
      skipKeys: true,
      skipClicks: false,
      userDataDir: this.userDataDir,
      resolveHost: this.resolveHost,
      onEvent: (ev) => {
        if (ev?.type === 'click' && generation === this.generation) {
          const point = this.toScreenPoint({ x: ev.x, y: ev.y });
          this.recordClick({ ...point, ts: ev.ts || Date.now() }).catch((err) => {
            if (generation === this.generation) this.onError(err?.message || '捕获步骤失败');
          });
        }
      },
      onError: (msg) => { if (generation === this.generation) this.onError(msg); }
    };
    const watcher = this.watcher = this.createWatcher ? this.createWatcher(watcherOpts) : new InputTelemetryWatcher(watcherOpts);
    const ok = await watcher.start();
    if (generation !== this.generation) return { ok: false, canceled: true, ...this.getStatus() };
    if (!ok) {
      this.stop();
      return { ok: false, error: '无法启动全局点击监听（需要 Windows 原生输入组件）' };
    }
    this.lastDeleted = null;
    this._setState('recording');
    return { ok: true, ...this.getStatus() };
  }

  stop() {
    this.generation++;
    if (this.watcher) {
      try { this.watcher.stop(); } catch {}
      this.watcher = null;
    }
    this._setState(this.steps.length ? 'review' : 'idle');
    return { ok: true, ...this.getStatus() };
  }

  _pointInIgnoreBounds(x, y) {
    const rect = this.getIgnoreBounds();
    if (!rect || !Number.isFinite(rect.width) || !Number.isFinite(rect.height)) return false;
    return x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height;
  }

  /**
   * 捕获一次点击步骤（实时监听与单元测试共用主链路）。
   */
  async recordClick(click = {}) {
    if (this.state !== 'recording' && !click.force) {
      return { ok: false, ignored: true, reason: 'not-recording' };
    }
    if (this.steps.length >= this.maxSteps) {
      return { ok: false, ignored: true, reason: 'max-steps' };
    }
    const ts = Number(click.ts) || Date.now();
    if (this.minIntervalMs > 0 && this.lastClickTs > 0 && (ts - this.lastClickTs) < this.minIntervalMs) {
      return { ok: false, ignored: true, reason: 'debounced' };
    }
    if (this._busy) {
      return { ok: false, ignored: true, reason: 'busy' };
    }
    const x = Number(click.x);
    const y = Number(click.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return { ok: false, error: '点击坐标无效' };
    }
    if (!click.force && this._pointInIgnoreBounds(x, y)) {
      return { ok: false, ignored: true, reason: 'ignored-window' };
    }

    const generation = this.generation;
    this._busy = true;
    this.lastClickTs = ts;
    try {
      let fg = null;
      if (click.windowTitle !== undefined || click.pid !== undefined) {
        fg = { title: String(click.windowTitle || ''), pid: Number(click.pid) || 0 };
      } else {
        try { fg = await this.getForegroundWindow({ x, y }); } catch { fg = null; }
      }
      if (!click.force && this.ignoreOwnPid && fg?.pid && fg.pid === this.ownPid) {
        return { ok: false, ignored: true, reason: 'own-window' };
      }

      if (generation !== this.generation) return { ok: false, canceled: true };
      let rawPng = Buffer.isBuffer(click.frameBuffer) ? click.frameBuffer : null;
      let displayBounds = click.displayBounds || null;
      let scaleFactor = Number(click.scaleFactor) || 1;

      if (!rawPng) {
        if (!this.captureFrame) throw new Error('未配置屏幕抓取器');
        const captured = await this.captureFrame({ x, y });
        if (Buffer.isBuffer(captured)) {
          rawPng = captured;
        } else if (captured && Buffer.isBuffer(captured.buffer)) {
          rawPng = captured.buffer;
          displayBounds = captured.displayBounds || displayBounds;
          scaleFactor = Number(captured.scaleFactor) || scaleFactor;
        } else {
          throw new Error('抓取屏幕帧失败');
        }
      }

      if (generation !== this.generation) return { ok: false, canceled: true };
      const index = this.steps.length + 1;
      const annotated = annotateStepPng(rawPng, {
        x,
        y,
        stepNumber: index,
        displayBounds,
        scaleFactor
      });
      const windowTitle = String(fg?.title || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120);
      const step = {
        id: `step-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
        index,
        x,
        y,
        clickX: annotated.clickX,
        clickY: annotated.clickY,
        badgeX: annotated.badgeX,
        badgeY: annotated.badgeY,
        displayBounds,
        scaleFactor,
        width: annotated.width,
        height: annotated.height,
        windowTitle,
        caption: buildDefaultCaption(index, windowTitle, annotated.clickX, annotated.clickY),
        rawPng,
        annotatedPng: annotated.buffer,
        timestamp: ts
      };
      this.steps.push(step);
      this.onStep(this._serializeStep(step, true), this.getStatus());
      if (this.isRecording && this.steps.length >= this.maxSteps) this.stop();
      return { ok: true, step };
    } finally {
      this._busy = false;
    }
  }

  _findIndex(idOrIndex) {
    if (typeof idOrIndex === 'number' && Number.isInteger(idOrIndex)) {
      if (idOrIndex >= 0 && idOrIndex < this.steps.length) return idOrIndex;
      return -1;
    }
    return this.steps.findIndex((s) => s.id === String(idOrIndex || ''));
  }

  _reindexAndRerender() {
    for (let i = 0; i < this.steps.length; i += 1) {
      const step = this.steps[i];
      const nextIndex = i + 1;
      if (step.index === nextIndex) continue;
      const oldIndex = step.index;
      step.index = nextIndex;
      step.caption = updateCaptionIndexPrefix(step.caption, oldIndex, nextIndex);
      if (Buffer.isBuffer(step.rawPng)) {
        const annotated = annotateStepPng(step.rawPng, {
          x: step.x,
          y: step.y,
          stepNumber: nextIndex,
          displayBounds: step.displayBounds,
          scaleFactor: step.scaleFactor
        });
        step.annotatedPng = annotated.buffer;
        step.clickX = annotated.clickX;
        step.clickY = annotated.clickY;
        step.badgeX = annotated.badgeX;
        step.badgeY = annotated.badgeY;
      }
    }
  }

  updateStepCaption(idOrIndex, caption) {
    const idx = this._findIndex(idOrIndex);
    if (idx < 0) return { ok: false, error: '步骤不存在' };
    const clean = String(caption ?? '').replace(/\u0000/g, '').trim().slice(0, 500);
    if (!clean) return { ok: false, error: '步骤说明不能为空' };
    this.steps[idx].caption = clean;
    return { ok: true, step: this._serializeStep(this.steps[idx], false) };
  }

  deleteStep(idOrIndex) {
    const idx = this._findIndex(idOrIndex);
    if (idx < 0) return { ok: false, error: '步骤不存在' };
    const [removed] = this.steps.splice(idx, 1);
    this.lastDeleted = { idx, removed };
    this._reindexAndRerender();
    if (!this.steps.length && this.state === 'review') this._setState('idle');
    else this.onStatus(this.getStatus());
    return { ok: true, removedId: removed.id, stepCount: this.steps.length };
  }

  restoreStep() {
    if (!this.lastDeleted || this.isRecording || this.steps.length >= this.maxSteps) {
      return { ok: false, error: '没有可恢复的步骤' };
    }
    const { idx, removed } = this.lastDeleted;
    this.steps.splice(idx, 0, removed);
    this.lastDeleted = null;
    this._reindexAndRerender();
    this._setState('review');
    return { ok: true, restoredId: removed.id };
  }

  moveStep(fromIndex, toIndex) {
    const from = Number(fromIndex);
    const to = Number(toIndex);
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= this.steps.length || to < 0 || to >= this.steps.length) {
      return { ok: false, error: '目标序号越界' };
    }
    if (from === to) return { ok: true, changed: false };
    const [moved] = this.steps.splice(from, 1);
    this.steps.splice(to, 0, moved);
    this._reindexAndRerender();
    return { ok: true, changed: true, stepCount: this.steps.length };
  }

  clear() {
    if (this.watcher) this.stop();
    this.lastDeleted = null;
    this.steps = [];
    this.lastClickTs = 0;
    if (this.state !== 'recording') this._setState('idle');
    else this.onStatus(this.getStatus());
    return { ok: true };
  }

  _serializeStep(step, includeDataUrl = false) {
    return {
      id: step.id,
      index: step.index,
      x: step.x,
      y: step.y,
      clickX: step.clickX,
      clickY: step.clickY,
      width: step.width,
      height: step.height,
      windowTitle: step.windowTitle,
      caption: step.caption,
      timestamp: step.timestamp,
      ...(includeDataUrl && Buffer.isBuffer(step.annotatedPng)
        ? { previewDataUrl: `data:image/png;base64,${step.annotatedPng.toString('base64')}` }
        : {})
    };
  }

  getSteps({ includeDataUrl = false } = {}) {
    return this.steps.map((step) => this._serializeStep(step, includeDataUrl));
  }

  dispose() {
    this.stop();
    this.steps = [];
    this.lastDeleted = null;
  }
}

/* ---------- 导出器 1：结构化 Markdown 图文 SOP 教程 ---------- */

function sanitizeSlug(title) {
  const cleaned = String(title || 'stepshot-sop')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);
  return cleaned || 'stepshot-sop';
}

function escapeMdAlt(text) {
  return String(text || '').replace(/[\[\]\r\n]/g, ' ').trim();
}

async function exportStepShotMarkdown(steps, options = {}) {
  const list = Array.isArray(steps) ? steps.filter((s) => s && Buffer.isBuffer(s.annotatedPng)) : [];
  if (!list.length) {
    return { ok: false, error: '没有可导出的步骤，请先录制至少一步操作' };
  }
  const title = String(options.title || '操作步骤指南（SOP）').trim().slice(0, 120) || '操作步骤指南（SOP）';
  const slug = sanitizeSlug(title);
  const nowStr = options.generatedAt || new Date().toLocaleString('zh-CN');
  const imageUrlMode = ['relative', 'fileUrl', 'dataUrl'].includes(options.imageUrlMode) ? options.imageUrlMode : 'relative';

  let filePath = options.outputFile ? path.resolve(String(options.outputFile)) : '';
  let outputDir = options.outputDir ? path.resolve(String(options.outputDir)) : (filePath ? path.dirname(filePath) : '');
  if (!filePath && outputDir) {
    filePath = path.join(outputDir, `${slug}.md`);
  }

  if (outputDir) await fsp.mkdir(outputDir, { recursive: true });
  const assetsDir = outputDir ? await fsp.mkdtemp(path.join(outputDir, `${slug}-assets-`)) : '';
  const assetsFolderName = path.basename(assetsDir);
  const imagePaths = [];

  const lines = [
    `# ${title}`,
    '',
    `> 由 随序 StepShot 自动生成 · 共 **${list.length}** 步 · ${nowStr}`,
    ''
  ];

  for (let i = 0; i < list.length; i += 1) {
    const step = list[i];
    const num = i + 1;
    const pad = String(num).padStart(2, '0');
    const caption = String(step.caption || `步骤 ${num}`).trim();
    const imgName = `step-${pad}.png`;
    let imgRef = '';

    if (assetsDir) {
      const targetImg = path.join(assetsDir, imgName);
      await fsp.writeFile(targetImg, step.annotatedPng);
      imagePaths.push(targetImg);
      if (imageUrlMode === 'fileUrl') {
        imgRef = pathToFileURL(targetImg).href;
      } else if (imageUrlMode === 'dataUrl') {
        imgRef = `data:image/png;base64,${step.annotatedPng.toString('base64')}`;
      } else {
        imgRef = `./${encodeURIComponent(assetsFolderName).replace(/[()]/g, c => c === '(' ? '%28' : '%29')}/${imgName}`;
      }
    } else {
      imgRef = `data:image/png;base64,${step.annotatedPng.toString('base64')}`;
    }

    lines.push(`## ${caption}`);
    if (step.windowTitle) {
      lines.push('', `- **窗口**：${step.windowTitle}`);
    }
    lines.push('', `![${escapeMdAlt(caption)}](${imgRef})`, '');
  }

  const markdown = lines.join('\n');
  if (filePath) {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await fsp.writeFile(filePath, markdown, 'utf8');
  }

  return {
    ok: true,
    title,
    markdown,
    filePath,
    assetsDir,
    imagePaths,
    stepCount: list.length
  };
}

/* ---------- 导出器 2：高清步骤长图纵向拼接 PNG ---------- */

function resizePngBilinear(srcPng, targetW, targetH) {
  if (srcPng.width === targetW && srcPng.height === targetH) return srcPng;
  const dst = new PNG({ width: targetW, height: targetH });
  const xRatio = srcPng.width / targetW;
  const yRatio = srcPng.height / targetH;
  for (let y = 0; y < targetH; y += 1) {
    const sy = Math.min(srcPng.height - 1, Math.max(0, (y + 0.5) * yRatio - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(srcPng.height - 1, y0 + 1);
    const fy = sy - y0;
    for (let x = 0; x < targetW; x += 1) {
      const sx = Math.min(srcPng.width - 1, Math.max(0, (x + 0.5) * xRatio - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(srcPng.width - 1, x0 + 1);
      const fx = sx - x0;
      const i00 = (y0 * srcPng.width + x0) * 4;
      const i10 = (y0 * srcPng.width + x1) * 4;
      const i01 = (y1 * srcPng.width + x0) * 4;
      const i11 = (y1 * srcPng.width + x1) * 4;
      const out = (y * targetW + x) * 4;
      for (let c = 0; c < 4; c += 1) {
        const top = srcPng.data[i00 + c] * (1 - fx) + srcPng.data[i10 + c] * fx;
        const bot = srcPng.data[i01 + c] * (1 - fx) + srcPng.data[i11 + c] * fx;
        dst.data[out + c] = Math.round(top * (1 - fy) + bot * fy);
      }
    }
  }
  return dst;
}

function blitPng(dst, src, destX, destY) {
  for (let y = 0; y < src.height; y += 1) {
    const dy = destY + y;
    if (dy < 0 || dy >= dst.height) continue;
    const srcRow = y * src.width * 4;
    const dstRow = (dy * dst.width + destX) * 4;
    src.data.copy(dst.data, dstRow, srcRow, srcRow + src.width * 4);
  }
}

async function exportStepShotLongImage(steps, options = {}) {
  const list = Array.isArray(steps) ? steps.filter((s) => s && Buffer.isBuffer(s.annotatedPng)) : [];
  if (!list.length) {
    return { ok: false, error: '没有可拼接的步骤图片' };
  }

  const maxWidth = Math.max(240, Math.min(2400, Number(options.maxWidth) || 1200));
  const outerPad = Math.max(12, Math.min(48, Number(options.padding) || 24));
  const cardGap = Math.max(12, Math.min(40, Number(options.cardGap) || 20));
  const headerH = Math.max(32, Number(options.headerHeight) || 44);
  const bannerH = 52;
  const footerH = 34;

  const dimensions = list.map(step => ({ width: step.annotatedPng.readUInt32BE(16), height: step.annotatedPng.readUInt32BE(20) }));
  const naturalMaxImgW = Math.max(...dimensions.map(d => d.width));
  const targetImgMaxW = Math.max(160, Math.min(naturalMaxImgW, maxWidth - outerPad * 2 - 2));
  const canvasW = targetImgMaxW + outerPad * 2 + 2;

  const cards = dimensions.map(({ width, height }, i) => {
    const scale = Math.min(1, targetImgMaxW / width);
    const drawW = Math.max(1, Math.round(width * scale));
    const drawH = Math.max(1, Math.round(height * scale));
    return { index: i + 1, drawW, drawH, cardH: headerH + drawH + 10 };
  });

  const totalCardsH = cards.reduce((sum, c) => sum + c.cardH, 0) + Math.max(0, cards.length - 1) * cardGap;
  const canvasH = bannerH + outerPad + totalCardsH + outerPad + footerH;
  if (canvasW * canvasH > 48_000_000) {
    return { ok: false, error: '步骤长图总像素超出安全上限，请减少步骤或缩小宽度' };
  }

  const out = new PNG({ width: canvasW, height: canvasH });
  // 背景底色：柔和浅灰 #F4F6F9
  fillRect(out.data, canvasW, canvasH, 0, 0, canvasW, canvasH, 244, 246, 249, 1);

  // 顶部标题栏：深墨色 #18181B
  fillRect(out.data, canvasW, canvasH, 0, 0, canvasW, bannerH, 24, 24, 27, 1);
  drawBitmapText(out.data, canvasW, canvasH, `SUIRA STEPSHOT - ${cards.length} STEPS`, outerPad, Math.round((bannerH - 14) / 2), 2, 255, 255, 255, 0.96);

  let curY = bannerH + outerPad;
  const cardX = outerPad;
  const cardW = canvasW - outerPad * 2;

  for (const card of cards) {
    // 卡片外边框与白色底面
    fillRect(out.data, canvasW, canvasH, cardX, curY, cardW, card.cardH, 217, 221, 228, 1);
    fillRect(out.data, canvasW, canvasH, cardX + 1, curY + 1, cardW - 2, card.cardH - 2, 255, 255, 255, 1);

    // 步骤头栏
    fillRect(out.data, canvasW, canvasH, cardX + 1, curY + 1, cardW - 2, headerH - 1, 249, 250, 251, 1);
    fillRect(out.data, canvasW, canvasH, cardX + 1, curY + headerH, cardW - 2, 1, 228, 231, 236, 1);

    const badgeCx = cardX + 24;
    const badgeCy = curY + Math.round(headerH / 2);
    fillCircle(out.data, canvasW, canvasH, badgeCx, badgeCy, 13, 229, 72, 77, 1);
    const numStr = String(card.index);
    const numDim = measureBitmapText(numStr, 2);
    drawBitmapText(
      out.data, canvasW, canvasH, numStr,
      Math.round(badgeCx - numDim.width / 2),
      Math.round(badgeCy - numDim.height / 2),
      2, 255, 255, 255, 1
    );
    drawBitmapText(
      out.data, canvasW, canvasH, `STEP ${card.index}`,
      cardX + 46,
      Math.round(badgeCy - 7),
      2, 28, 32, 36, 0.95
    );

    // 居中嵌入标注后的截图
    const imgX = cardX + 1 + Math.floor((cardW - 2 - card.drawW) / 2);
    const imgY = curY + headerH + 5;
    const png = PNG.sync.read(list[card.index - 1].annotatedPng);
    blitPng(out, resizePngBilinear(png, card.drawW, card.drawH), imgX, imgY);

    curY += card.cardH + cardGap;
  }

  // 底部水印条
  const footerY = canvasH - footerH;
  const footText = 'GENERATED BY SUIRA STEPSHOT';
  const footDim = measureBitmapText(footText, 1);
  drawBitmapText(
    out.data, canvasW, canvasH, footText,
    Math.round((canvasW - footDim.width) / 2),
    Math.round(footerY + (footerH - footDim.height) / 2),
    1, 113, 113, 122, 0.85
  );

  const buffer = PNG.sync.write(out);
  const filePath = options.outputFile ? path.resolve(String(options.outputFile)) : '';
  if (filePath) {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await fsp.writeFile(filePath, buffer);
  }

  return {
    ok: true,
    buffer,
    width: canvasW,
    height: canvasH,
    stepCount: cards.length,
    filePath
  };
}

module.exports = {
  StepShotSession,
  annotateStepPng,
  mapClickToImageCoords,
  buildDefaultCaption,
  exportStepShotMarkdown,
  exportStepShotLongImage
};
