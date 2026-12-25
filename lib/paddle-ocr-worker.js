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
const { PNG } = require('pngjs');
const {
  PADDLE_OCR_ENGINE,
  prepareRgbaInput,
  buildNormalizedBoxes,
  resolveBundledModelPaths
} = require('./paddle-ocr');

let ocr;
const sessions = [];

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
