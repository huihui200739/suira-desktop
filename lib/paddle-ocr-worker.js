'use strict';

const { createRequire } = require('node:module');
const { parentPort, workerData } = require('node:worker_threads');
const port = parentPort || process;
let modelPaths = workerData?.models;
if (!parentPort) process.once('disconnect',()=>process.exit());
function reply(message) {
  if (parentPort) parentPort.postMessage(message);
  else if (process.connected) process.send({...message,peak:process.resourceUsage().maxRSS});
}
const fs = require('node:fs');
const { PNG } = require('pngjs');
const {
  PADDLE_OCR_ENGINE,
  prepareRgbaInput,
  restoreSpacesFromPixels,
  buildNormalizedBoxes,
  resolveBundledModelPaths
} = require('./paddle-ocr');

let ocr;
const sessions = [];
let recognitionPatched = false;
let activeDictionary = null;
let activeLineImages = [];
let activeLineIndex = 0;
let activeSpansByBoxKey = new Map();

function boxCoordKey(pts) {
  if (!Array.isArray(pts) || pts.length < 4) return '';
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const pt of pts) {
    const px = Number(pt?.[0]);
    const py = Number(pt?.[1]);
    if (!Number.isFinite(px) || !Number.isFinite(py)) return '';
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
  }
  return `${Math.round(minX)},${Math.round(minY)},${Math.round(maxX)},${Math.round(maxY)}`;
}

function patchRecognitionSpacing(requireFromOcr, dictionaryPath) {
  if (recognitionPatched) return;
  try {
    const requireFromCommon = createRequire(requireFromOcr.resolve('@gutenye/ocr-common'));
    const { Recognition } = requireFromCommon('./models/Recognition.js');
    if (!Recognition?.prototype?.run || !Recognition?.prototype?.decodeText) return;
    activeDictionary = [...fs.readFileSync(dictionaryPath, 'utf8').split('\n'), ' '];
    const origRun = Recognition.prototype.run;
    const origDecode = Recognition.prototype.decodeText;
    Recognition.prototype.run = async function (lineImages, opts) {
      activeLineImages = Array.isArray(lineImages) ? lineImages : [];
      activeLineIndex = 0;
      activeSpansByBoxKey = new Map();
      const result = await origRun.call(this, lineImages, opts);
      if (Array.isArray(result)) {
        for (const item of result) {
          const key = boxCoordKey(item?.box);
          const meta = key ? activeSpansByBoxKey.get(key) : null;
          if (meta && meta.text === item.text && meta.wordSpans.length) {
            item.wordSpans = meta.wordSpans;
          }
        }
      }
      activeLineImages = [];
      activeSpansByBoxKey = new Map();
      return result;
    };
    Recognition.prototype.decodeText = function (output) {
      const lineItem = activeLineImages[activeLineIndex++];
      const origLines = origDecode.call(this, output);
      if (!activeDictionary || !lineItem?.image || !origLines?.[0] || !output?.dims || output.dims.length < 3) {
        return origLines;
      }
      const predLen = output.dims[2];
      const totalSteps = output.dims[1];
      const chars = [];
      let prev = -1;
      for (let t = 0; t < totalSteps; t += 1) {
        let bestIdx = 0;
        let bestVal = -Infinity;
        const base = t * predLen;
        for (let c = 0; c < predLen; c += 1) {
          const v = output.data[base + c];
          if (v > bestVal) {
            bestVal = v;
            bestIdx = c;
          }
        }
        if (bestIdx !== 0 && bestIdx !== prev) {
          const ch = activeDictionary[bestIdx - 1];
          if (ch !== undefined) chars.push({ ch, t });
        }
        prev = bestIdx;
      }
      if (chars.length) {
        const restored = restoreSpacesFromPixels(lineItem.image, chars, totalSteps);
        if (restored.text) {
          origLines[0].text = restored.text;
          const key = boxCoordKey(lineItem.box);
          if (key) activeSpansByBoxKey.set(key, restored);
        }
      }
      return origLines;
    };
    recognitionPatched = true;
  } catch { /* Fall back to default decoder if internal module layout changes. */ }
}

async function releaseSessions() {
  ocr = null;
  const results = await Promise.allSettled(sessions.splice(0).map(async (session) => session.release()));
  const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
  if (errors.length) throw new AggregateError(errors, 'PP-OCRv4 模型会话释放失败');
}

async function loadOcr() {
  const models = modelPaths || resolveBundledModelPaths();
  if (!models) throw new Error('缺少离线 PP-OCRv4 模型文件');

  const { default: Ocr } = require('@gutenye/ocr-node');
  const requireFromOcr = createRequire(require.resolve('@gutenye/ocr-node'));
  patchRecognitionSpacing(requireFromOcr, models.dictionaryPath);
  const { InferenceSession } = requireFromOcr('onnxruntime-node');
  // Guten OCR stores the detection and recognition sessions in private fields.
  // Capture both as Ocr.create builds them, including any created before a load failure.
  const createSession = InferenceSession.create;
  InferenceSession.create = async function (...args) {
    const session = await createSession.apply(this, args);
    sessions.push(session);
    return session;
  };
  try {
    ocr = await Ocr.create({
      models,
      onnxOptions: { executionProviders: ['cpu'], enableCpuMemArena: false, enableMemPattern: false }
    });
  } catch (error) {
    await releaseSessions().catch(() => {});
    throw error;
  } finally {
    InferenceSession.create = createSession;
  }
}

async function recognize(bytes, langs) {
  let png;
  try {
    png = PNG.sync.read(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  } catch (error) {
    throw new Error('图片不是有效的 PNG 格式', { cause: error });
  }
  const prep = prepareRgbaInput(png);
  if (!ocr) await loadOcr();
  const result = await ocr.detect({ data: prep.data, width: prep.width, height: prep.height });
  return { ...buildNormalizedBoxes(result, prep, png), engine: PADDLE_OCR_ENGINE, langs, cached: false };
}

let queue = Promise.resolve();
port.on('message', ({ id, type, bytes, langs, models }) => {
  modelPaths ||= models;
  queue = queue.then(async () => {
    try {
      const result = type === 'dispose' ? await releaseSessions() : await recognize(bytes, langs);
      reply({ id, result });
    } catch (error) {
      reply({ id, error });
    }
  });
});
