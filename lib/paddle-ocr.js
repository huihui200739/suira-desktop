'use strict';

/**
 * Local offline PP-OCRv4 (PaddleOCR via ONNX Runtime) engine wrapper.
 *
 * Uses @gutenye/ocr-node + @gutenye/ocr-models (bundled PP-OCRv4 det/rec models)
 * completely offline with zero network calls and zero temp files.
 * Maps detected 4-point polygons back to exact normalized (0..1) image coordinates,
 * compensating for both optional small-crop padding and Detection's fit:'contain' resize.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { startJob } = require('./job-process');
const { postProcessOcrText } = require('./win-ocr');

const PADDLE_OCR_ENGINE = 'paddle-ppocr-v4-onnx';
const SUPPORTED_LANGS = new Set(['chi_sim', 'chi_tra', 'eng', 'zh-hans', 'zh-hant', 'zh-cn', 'zh-tw', 'en']);
// Cap CNN input size so 4K/5K screenshots stay well under memory budget while keeping normal UI captures untouched.
const MAX_DETECT_LONG_SIDE = 1440;
const MAX_DETECT_PIXELS = 1_100_000;
const RECOGNITION_TIMEOUT_MS = 30_000;
const DISPOSE_GRACE_MS = 500;
const WORKER_EXIT_TIMEOUT_MS = 1000;

function toUnpackedPath(targetPath) {
  return String(targetPath || '').replace(/([\\/])app\.asar(?=[\\/])/i, '$1app.asar.unpacked');
}

function resolveBundledModelPaths({ baseDir = __dirname, resourcesPath = process.resourcesPath } = {}) {
  const dirs = [];
  // 1. Package export (handles standard Node / hoisted layouts)
  try {
    const entry = require.resolve('@gutenye/ocr-models/node');
    dirs.push(toUnpackedPath(path.join(path.dirname(entry), 'assets')));
  } catch { /* ignore */ }
  // 2. Packaged Electron app.asar.unpacked path
  if (resourcesPath) {
    dirs.push(path.join(resourcesPath, 'app.asar.unpacked', 'node_modules', '@gutenye', 'ocr-models', 'assets'));
  }
  // 3. Direct repo node_modules relative to lib/
  dirs.push(toUnpackedPath(path.join(baseDir, '..', 'node_modules', '@gutenye', 'ocr-models', 'assets')));

  for (const assetsDir of dirs) {
    if (!assetsDir) continue;
    const detectionPath = path.join(assetsDir, 'ch_PP-OCRv4_det_infer.onnx');
    const recognitionPath = path.join(assetsDir, 'ch_PP-OCRv4_rec_infer.onnx');
    const dictionaryPath = path.join(assetsDir, 'ppocr_keys_v1.txt');
    if (fs.existsSync(detectionPath) && fs.existsSync(recognitionPath) && fs.existsSync(dictionaryPath)) {
      return { detectionPath, recognitionPath, dictionaryPath };
    }
  }
  return null;
}

function canHandleLangs(langs) {
  const parts = String(langs || 'chi_sim+eng')
    .split('+')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!parts.length) return true;
  return parts.every((p) => SUPPORTED_LANGS.has(p) || p.startsWith('en'));
}

function sampleCornerBg(rgba, width, height) {
  const corners = [
    0,
    (width - 1) * 4,
    ((height - 1) * width) * 4,
    ((height - 1) * width + (width - 1)) * 4
  ];
  let r = 0, g = 0, b = 0;
  for (const off of corners) {
    r += rgba[off];
    g += rgba[off + 1];
    b += rgba[off + 2];
  }
  return [Math.round(r / 4), Math.round(g / 4), Math.round(b / 4)];
}

/**
 * Adds seamless border padding, mild 2x bilinear upscale for very small crops,
 * and sharp box-area downscale for oversized (e.g. 4K) images so DBNet stays
 * accurate and bounded in memory.
 */
function prepareRgbaInput(png) {
  const origW = png.width;
  const origH = png.height;
  const minDim = Math.min(origW, origH);
  const maxDim = Math.max(origW, origH);
  const origPixels = origW * origH;
  let scale = 1;
  if (maxDim > MAX_DETECT_LONG_SIDE || origPixels > MAX_DETECT_PIXELS) {
    const bySide = MAX_DETECT_LONG_SIDE / maxDim;
    const byPixels = Math.sqrt(MAX_DETECT_PIXELS / origPixels);
    scale = Math.min(1, bySide, byPixels);
  } else if (minDim < 96 && maxDim <= 640) {
    scale = 2;
  }
  const pad = 16;
  const drawW = Math.max(1, Math.round(origW * scale));
  const drawH = Math.max(1, Math.round(origH * scale));
  const scaleX = drawW / origW;
  const scaleY = drawH / origH;
  const outW = drawW + pad * 2;
  const outH = drawH + pad * 2;
  const out = Buffer.allocUnsafe(outW * outH * 4);
  const [bgR, bgG, bgB] = sampleCornerBg(png.data, origW, origH);

  for (let i = 0; i < out.length; i += 4) {
    out[i] = bgR;
    out[i + 1] = bgG;
    out[i + 2] = bgB;
    out[i + 3] = 255;
  }

  if (drawW === origW && drawH === origH) {
    const rowBytes = origW * 4;
    for (let y = 0; y < origH; y++) {
      const srcOff = y * rowBytes;
      const dstOff = ((y + pad) * outW + pad) * 4;
      png.data.copy(out, dstOff, srcOff, srcOff + rowBytes);
    }
  } else if (scale < 1) {
    // Area/box average downsampling preserves thin anti-aliased strokes on 4K UI screenshots.
    const invScaleX = origW / drawW;
    const invScaleY = origH / drawH;
    for (let dy = 0; dy < drawH; dy++) {
      const sy0 = dy * invScaleY;
      const sy1 = Math.min(origH, (dy + 1) * invScaleY);
      const iy0 = Math.floor(sy0);
      const iy1 = Math.min(origH - 1, Math.max(iy0, Math.ceil(sy1) - 1));
      const outRow = (dy + pad) * outW + pad;
      for (let dx = 0; dx < drawW; dx++) {
        const sx0 = dx * invScaleX;
        const sx1 = Math.min(origW, (dx + 1) * invScaleX);
        const ix0 = Math.floor(sx0);
        const ix1 = Math.min(origW - 1, Math.max(ix0, Math.ceil(sx1) - 1));
        let r = 0, g = 0, b = 0, count = 0;
        for (let sy = iy0; sy <= iy1; sy++) {
          const rowOff = sy * origW;
          for (let sx = ix0; sx <= ix1; sx++) {
            const off = (rowOff + sx) * 4;
            r += png.data[off];
            g += png.data[off + 1];
            b += png.data[off + 2];
            count++;
          }
        }
        const dst = (outRow + dx) * 4;
        const inv = count > 0 ? 1 / count : 1;
        out[dst] = Math.round(r * inv);
        out[dst + 1] = Math.round(g * inv);
        out[dst + 2] = Math.round(b * inv);
        out[dst + 3] = 255;
      }
    }
  } else {
    for (let dy = 0; dy < drawH; dy++) {
      const sy = ((dy + 0.5) / scaleY) - 0.5;
      const y0 = Math.max(0, Math.min(origH - 1, Math.floor(sy)));
      const y1 = Math.max(0, Math.min(origH - 1, y0 + 1));
      const fy = Math.max(0, Math.min(1, sy - y0));
      const row0 = y0 * origW;
      const row1 = y1 * origW;
      const outRow = (dy + pad) * outW + pad;
      for (let dx = 0; dx < drawW; dx++) {
        const sx = ((dx + 0.5) / scaleX) - 0.5;
        const x0 = Math.max(0, Math.min(origW - 1, Math.floor(sx)));
        const x1 = Math.max(0, Math.min(origW - 1, x0 + 1));
        const fx = Math.max(0, Math.min(1, sx - x0));
        const i00 = (row0 + x0) * 4;
        const i10 = (row0 + x1) * 4;
        const i01 = (row1 + x0) * 4;
        const i11 = (row1 + x1) * 4;
        const w00 = (1 - fx) * (1 - fy);
        const w10 = fx * (1 - fy);
        const w01 = (1 - fx) * fy;
        const w11 = fx * fy;
        const dst = (outRow + dx) * 4;
        out[dst] = Math.round(png.data[i00] * w00 + png.data[i10] * w10 + png.data[i01] * w01 + png.data[i11] * w11);
        out[dst + 1] = Math.round(png.data[i00 + 1] * w00 + png.data[i10 + 1] * w10 + png.data[i01 + 1] * w01 + png.data[i11 + 1] * w11);
        out[dst + 2] = Math.round(png.data[i00 + 2] * w00 + png.data[i10 + 2] * w10 + png.data[i01 + 2] * w01 + png.data[i11 + 2] * w11);
        out[dst + 3] = 255;
      }
    }
  }

  return { data: out, width: outW, height: outH, origW, origH, scale, scaleX, scaleY, pad };
}

/**
 * Maps PP-OCRv4 detection polygons back from resizedImage (fit:'contain') -> padded input -> original (0..1).
 */
function buildNormalizedBoxes(detectResult, prep, png) {
  const texts = Array.isArray(detectResult?.texts) ? detectResult.texts : [];
  const resW = Number(detectResult?.resizedImageWidth) || prep.width;
  const resH = Number(detectResult?.resizedImageHeight) || prep.height;
  // Detection.js resizes inputImage using sharp fit:'contain' into (resW, resH)
  const containScale = Math.min(resW / prep.width, resH / prep.height);
  const containW = prep.width * containScale;
  const containH = prep.height * containScale;
  const containPadX = (resW - containW) / 2;
  const containPadY = (resH - containH) / 2;

  const rawBoxes = [];
  for (const item of texts) {
    const clean = postProcessOcrText(item?.text || '');
    if (!clean) continue;
    const score = Number(item?.mean);
    // Drop ultra-low-confidence non-text noise (e.g. avatar edges or icons)
    if (Number.isFinite(score) && score < 0.45 && clean.length <= 2) continue;
    const pts = Array.isArray(item?.box) ? item.box : [];
    if (pts.length < 4) continue;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const pt of pts) {
      const px = Number(pt?.[0]);
      const py = Number(pt?.[1]);
      if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    if (![minX, minY, maxX, maxY].every(Number.isFinite) || maxX <= minX || maxY <= minY) continue;

    // Undo fit:'contain' then undo prepareRgbaInput pad & scale
    const inX0 = (minX - containPadX) / containScale;
    const inY0 = (minY - containPadY) / containScale;
    const inX1 = (maxX - containPadX) / containScale;
    const inY1 = (maxY - containPadY) / containScale;

    const sx = prep.scaleX || prep.scale || 1;
    const sy = prep.scaleY || prep.scale || 1;
    const origX0 = (inX0 - prep.pad) / sx;
    const origY0 = (inY0 - prep.pad) / sy;
    const origX1 = (inX1 - prep.pad) / sx;
    const origY1 = (inY1 - prep.pad) / sy;

    const nx0 = Math.max(0, Math.min(1, origX0 / prep.origW));
    const ny0 = Math.max(0, Math.min(1, origY0 / prep.origH));
    const nx1 = Math.max(0, Math.min(1, origX1 / prep.origW));
    const ny1 = Math.max(0, Math.min(1, origY1 / prep.origH));
    if (nx1 <= nx0 || ny1 <= ny0) continue;

    rawBoxes.push({
      text: clean,
      // The recognizer separates merged table cells before CJK cleanup.
      rawText: item.text,
      score: Number.isFinite(score) ? score : 0.95,
      x: Math.round(nx0 * 100000) / 100000,
      y: Math.round(ny0 * 100000) / 100000,
      w: Math.max(0.002, Math.round((nx1 - nx0) * 100000) / 100000),
      h: Math.max(0.002, Math.round((ny1 - ny0) * 100000) / 100000)
    });
  }

  if (png) require('./ocr-symbols').restoreSymbols(png, rawBoxes);
  // Sort in visual reading order (top-to-bottom rows, left-to-right within each row)
  rawBoxes.sort((a, b) => {
    const midA = a.y + a.h / 2;
    const midB = b.y + b.h / 2;
    const tol = Math.min(a.h, b.h) * 0.55;
    if (Math.abs(midA - midB) > tol) return midA - midB;
    return a.x - b.x;
  });

  // Group boxes on the exact same horizontal line when joining full text, while preserving
  // individual boxes for accurate spotlight/table layout.
  const rows = [];
  for (const box of rawBoxes) {
    const midY = box.y + box.h / 2;
    let placed = false;
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      const tol = Math.max(row.h, box.h) * 0.5;
      if (Math.abs(midY - row.midY) <= tol) {
        row.items.push(box);
        placed = true;
        break;
      }
    }
    if (!placed) rows.push({ midY, h: box.h, items: [box] });
  }

  const lines = rows.map((row) => {
    row.items.sort((a, b) => a.x - b.x);
    return row.items.map((it) => it.text).join(' ');
  });

  const boxes = rawBoxes.map(({ text, x, y, w, h }) => ({ text, x, y, w, h }));
  const avgConf = rawBoxes.length
    ? Math.round((rawBoxes.reduce((sum, b) => sum + b.score, 0) / rawBoxes.length) * 100)
    : 0;

  return {
    text: lines.join('\n'),
    confidence: avgConf,
    boxes,
    blocks: rawBoxes.map((b) => ({
      text: b.text,
      confidence: Math.round(b.score * 100),
      bbox: { x: b.x, y: b.y, w: b.w, h: b.h }
    }))
  };
}

class PaddleOcrEngine {
  constructor(options = {}) {
    this.models = options.models || null;
    this.timeoutMs = options.timeoutMs ?? RECOGNITION_TIMEOUT_MS;
    this.createWorker = options.createWorker || startJob;
    this.worker = null;
    this.retiring = null;
    this.stopping = null;
    this.queue = Promise.resolve();
    this.generation = 0;
    this.nextRequestId = 0;
  }

  canHandle(langs) {
    return canHandleLangs(langs);
  }

  startWorker() {
    const thread = this.createWorker(path.join(__dirname, 'paddle-ocr-worker.js'), {
      workerData: { models: this.models }
    });
    const worker = { thread, pending: new Map() };
    const fail = (error) => {
      if (this.worker === worker) this.worker = null;
      for (const finish of worker.pending.values()) finish(error);
    };
    thread.on('error', fail);
    thread.on('exit', (code) => {
      if (this.retiring === worker) this.retiring = null;
      fail(new Error(`PP-OCRv4 识别线程已退出（${code}）`));
    });
    thread.on('message', ({ id, result, error }) => {
      worker.pending.get(id)?.(error, result);
    });
    this.worker = worker;
    return worker;
  }

  request(worker, message, timeoutMs, transferList = []) {
    worker.thread.ref();
    const id = ++this.nextRequestId;
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        clearTimeout(timer);
        worker.pending.delete(id);
        if (!worker.pending.size) worker.thread.unref();
        if (error) reject(error);
        else resolve(result);
      };
      const timer = setTimeout(() => {
        finish(Object.assign(new Error('PP-OCRv4 识别线程响应超时'), { code: 'OCR_WORKER_TIMEOUT' }));
      }, timeoutMs);
      worker.pending.set(id, finish);
      try {
        worker.thread.postMessage({ id, ...message }, transferList);
      } catch (error) {
        finish(error);
      }
    });
  }

  recognizeBuffer(buffer, langs = 'chi_sim+eng') {
    const generation = this.generation;
    const run = this.queue.then(async () => {
      if (this.stopping) await this.stopping;
      if (generation !== this.generation) throw new Error('PP-OCRv4 识别已停止');
      if (this.retiring) throw new Error('PP-OCRv4 识别线程仍在退出');
      // Transfer a dedicated buffer so fallback engines can still use the original PNG.
      const bytes = new Uint8Array(buffer.byteLength);
      bytes.set(buffer);
      const worker = this.worker || this.startWorker();
      try {
        return await this.request(worker, { type: 'recognize', bytes, langs }, this.timeoutMs, [bytes.buffer]);
      } catch (error) {
        if (error.code === 'OCR_WORKER_TIMEOUT' && this.worker === worker) this.stopWorker(worker);
        throw error;
      } finally {
        if (this.createWorker === startJob && this.worker === worker) await this.stopWorker(worker);
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  async recognizeFile(filePath, langs = 'chi_sim+eng') {
    const buffer = await fsp.readFile(filePath);
    return this.recognizeBuffer(buffer, langs);
  }

  stopWorker(worker) {
    this.worker = null;
    this.retiring = worker;
    for (const finish of worker.pending.values()) finish(new Error('PP-OCRv4 识别已停止'));
    this.stopping = (async () => {
      await this.request(worker, { type: 'dispose' }, DISPOSE_GRACE_MS).catch(() => {});
      // A native call may delay thread exit even after termination has been requested.
      let timer;
      try {
        await Promise.race([
          worker.thread.terminate(),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('PP-OCRv4 识别线程未能及时退出')), WORKER_EXIT_TIMEOUT_MS);
          })
        ]);
      } finally {
        clearTimeout(timer);
        worker.thread.unref();
        this.stopping = null;
      }
    })();
    // A timeout can start disposal before any caller awaits it.
    this.stopping.catch(() => {});
    return this.stopping;
  }

  dispose() {
    this.generation += 1;
    if (this.worker) return this.stopWorker(this.worker);
    return this.stopping || Promise.resolve();
  }
}

module.exports = {
  PaddleOcrEngine,
  PADDLE_OCR_ENGINE,
  canHandleLangs,
  prepareRgbaInput,
  buildNormalizedBoxes,
  resolveBundledModelPaths
};
