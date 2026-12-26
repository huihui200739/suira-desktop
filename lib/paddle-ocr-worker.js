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
  recropLineFromOriginal,
  groupRecognizedLinesSafe,
  buildNormalizedBoxes,
  resolveBundledModelPaths
} = require('./paddle-ocr');

let ocr;
const sessions = [];
let recognitionPatched = false;
let activeDictionary = null;
let currentPng = null;
let currentPrep = null;
let currentResW = 0;
let currentResH = 0;

function patchRecognitionSpacing(requireFromOcr, dictionaryPath) {
  if (recognitionPatched) return;
  try {
    const requireFromCommon = createRequire(requireFromOcr.resolve('@gutenye/ocr-common'));
    const { Detection } = requireFromCommon('./models/Detection.js');
    const { Recognition } = requireFromCommon('./models/Recognition.js');
    const { ImageRaw } = requireFromOcr('./ImageRaw.js');
    if (!Detection?.prototype?.run || !Recognition?.prototype?.run || !Recognition?.prototype?.decodeText) return;
    activeDictionary = [...fs.readFileSync(dictionaryPath, 'utf8').split('\n'), ' '];

    const origDetRun = Detection.prototype.run;
    Detection.prototype.run = async function (...args) {
      const out = await origDetRun.apply(this, args);
      currentResW = Number(out?.resizedImageWidth) || 0;
      currentResH = Number(out?.resizedImageHeight) || 0;
      return out;
    };

    const origDecode = Recognition.prototype.decodeText;
    Recognition.prototype.run = async function (lineImages, { onnxOptions = {} } = {}) {
      const list = Array.isArray(lineImages) ? lineImages : [];
      const allBoxes = list.map((li) => li?.box);
      const prepared = list.map((li) => {
        const sharper = currentPng && currentPrep
          ? recropLineFromOriginal(currentPng, li?.box, currentPrep, currentResW, currentResH, allBoxes)
          : null;
        if (sharper) {
          return {
            box: li.box,
            image: new ImageRaw({ data: sharper.data, width: sharper.width, height: sharper.height }),
            cropBounds: { origX0: sharper.origX0, origY0: sharper.origY0, origX1: sharper.origX1, origY1: sharper.origY1 }
          };
        }
        return { box: li.box, image: li.image, cropBounds: null };
      });

      const modelDatas = await Promise.all(
        prepared.map(async (entry) => {
          const resized = await entry.image.resize({ height: 48 });
          return this.imageToInput(resized, {});
        })
      );

      const recognized = [];
      for (let i = 0; i < modelDatas.length; i += 1) {
        const entry = prepared[i];
        const output = await this.runModel({ modelData: modelDatas[i], onnxOptions });
        const origLines = origDecode.call(this, output);
        const line = origLines?.[0];
        if (!line) continue;
        let wordSpans = [];
        if (activeDictionary && output?.dims && output.dims.length >= 3) {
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
            const restored = restoreSpacesFromPixels(entry.image, chars, totalSteps);
            if (restored.text) {
              line.text = restored.text;
              wordSpans = restored.wordSpans;
            }
          }
        }
        if (Number(line.mean) >= 0.5 && line.text) {
          recognized.push({
            mean: line.mean,
            text: line.text,
            box: entry.box,
            ...(wordSpans.length ? { wordSpans } : {}),
            ...(entry.cropBounds ? { cropBounds: entry.cropBounds } : {})
          });
        }
      }
      return groupRecognizedLinesSafe(recognized);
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
  currentPng = png;
  currentPrep = prep;
  currentResW = prep.width;
  currentResH = prep.height;
  let result;
  try {
    result = await ocr.detect({ data: prep.data, width: prep.width, height: prep.height });
  } finally {
    currentPng = null;
    currentPrep = null;
    currentResW = 0;
    currentResH = 0;
  }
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
