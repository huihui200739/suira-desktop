'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const {
  WinOcrWorker,
  postProcessOcrText,
  isCjkChar,
  normalizeTextWithMap,
  projectTokensToNormalized
} = require('./win-ocr');
const { PaddleOcrEngine } = require('./paddle-ocr');
const ENGINE_VERSION = 'ppocr-v4+winrt';
const DEFAULT_IDLE_MS = 5 * 60 * 1000;
const inflate = promisify(zlib.inflate);

async function cleanupLegacyTessdataCache(cachePath) {
  if (typeof cachePath !== 'string' || !path.isAbsolute(cachePath)) return;
  const target = path.resolve(cachePath);
  if (path.basename(target) !== 'tessdata-cache') return;
  try {
    if ((await fsp.lstat(target)).isDirectory()) {
      await fsp.rm(target, { recursive: true, force: true });
    }
  } catch { /* Cleanup must not interfere with startup or recognition. */ }
}

function hashFile(filePath) {
  return fsp.readFile(filePath).then((buffer) => crypto.createHash('sha1').update(buffer).digest('hex'));
}

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_OCR_DIM = 16384;
const MAX_OCR_PIXELS = 40_000_000;
const PNG_CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const PNG_DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
const ADAM7_PASSES = [
  { x0: 0, y0: 0, dx: 8, dy: 8 },
  { x0: 4, y0: 0, dx: 8, dy: 8 },
  { x0: 0, y0: 4, dx: 4, dy: 8 },
  { x0: 2, y0: 0, dx: 4, dy: 4 },
  { x0: 0, y0: 2, dx: 2, dy: 4 },
  { x0: 1, y0: 0, dx: 2, dy: 2 },
  { x0: 0, y0: 1, dx: 1, dy: 2 }
];
const PNG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function pngCrc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i += 1) c = PNG_CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function readPngData(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 33 || !buffer.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('图片不是有效的 PNG 格式');
  }
  let offset = 8, sawIhdr = false, sawPlte = false, sawIdatEnd = false, sawIend = false;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idatChunks = [];
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    if (length > 0x7fffffff) throw new Error('PNG 数据块长度无效');
    for (let i = 0; i < 4; i += 1) {
      const b = buffer[offset + 4 + i];
      if (!((b >= 65 && b <= 90) || (b >= 97 && b <= 122))) throw new Error('PNG 数据块类型无效');
    }
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    const next = offset + 12 + length;
    if (next > buffer.length) throw new Error('PNG 图片数据已截断');
    if (pngCrc32(buffer, offset + 4, offset + 8 + length) !== buffer.readUInt32BE(offset + 8 + length)) {
      throw new Error('PNG 数据块校验失败');
    }
    if (idatChunks.length > 0 && type !== 'IDAT') sawIdatEnd = true;
    if (type === 'IHDR') {
      if (offset !== 8 || sawIhdr || length !== 13) throw new Error('PNG 文件头无效');
      width = buffer.readUInt32BE(offset + 8);
      height = buffer.readUInt32BE(offset + 12);
      bitDepth = buffer[offset + 16];
      colorType = buffer[offset + 17];
      const compression = buffer[offset + 18], filter = buffer[offset + 19];
      interlace = buffer[offset + 20];
      if (width < 1 || height < 1 || width > MAX_OCR_DIM || height > MAX_OCR_DIM || width * height > MAX_OCR_PIXELS) {
        throw new Error('图片尺寸超出识别上限');
      }
      if (!PNG_DEPTHS[colorType]?.includes(bitDepth) || compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
        throw new Error('PNG 编码参数无效');
      }
      sawIhdr = true;
    } else if (!sawIhdr) {
      throw new Error('PNG 文件头缺失');
    } else if (type === 'PLTE') {
      if (sawPlte || idatChunks.length > 0 || colorType === 0 || colorType === 4) {
        throw new Error('PNG 调色板块位置或类型无效');
      }
      const entries = length / 3;
      const maxEntries = colorType === 3 ? (1 << bitDepth) : 256;
      if (length === 0 || length % 3 !== 0 || entries > maxEntries) {
        throw new Error('PNG 调色板条目数无效');
      }
      sawPlte = true;
    } else if (type === 'IDAT') {
      if (sawIdatEnd) throw new Error('PNG 图像数据块不连续');
      idatChunks.push(buffer.subarray(offset + 8, offset + 8 + length));
    } else if (type === 'IEND') {
      if (length !== 0 || next !== buffer.length) throw new Error('PNG 结束块无效或存在尾部多余数据');
      sawIend = true;
      offset = next;
      break;
    } else if ((buffer[offset + 4] & 0x20) === 0) {
      throw new Error('PNG 包含未知关键数据块');
    }
    offset = next;
  }
  if (!sawIhdr || !idatChunks.length || !sawIend || (colorType === 3 && !sawPlte)) {
    throw new Error('PNG 图片结构不完整');
  }
  return { compressed: Buffer.concat(idatChunks), width, height, bitDepth, colorType, interlace };
}

function validatePngPixels({ width, height, bitDepth, colorType, interlace }, raw) {
  const channels = PNG_CHANNELS[colorType];
  if (interlace === 0) {
    const rowBytes = 1 + Math.ceil((width * channels * bitDepth) / 8);
    if (raw.length !== height * rowBytes) throw new Error('PNG 像素数据长度不匹配');
    for (let y = 0; y < height; y += 1) {
      if (raw[y * rowBytes] > 4) throw new Error('PNG 扫描行滤镜字节无效');
    }
  } else {
    let pos = 0;
    for (const pass of ADAM7_PASSES) {
      if (width <= pass.x0 || height <= pass.y0) continue;
      const passW = Math.ceil((width - pass.x0) / pass.dx);
      const passH = Math.ceil((height - pass.y0) / pass.dy);
      const rowBytes = 1 + Math.ceil((passW * channels * bitDepth) / 8);
      for (let y = 0; y < passH; y += 1) {
        if (pos + rowBytes > raw.length) throw new Error('PNG 交错像素数据长度不匹配');
        if (raw[pos] > 4) throw new Error('PNG 扫描行滤镜字节无效');
        pos += rowBytes;
      }
    }
    if (pos !== raw.length) throw new Error('PNG 交错像素数据长度不匹配');
  }
}

function validatePngBuffer(buffer) {
  const png = readPngData(buffer);
  let raw;
  try {
    raw = zlib.inflateSync(png.compressed);
  } catch {
    throw new Error('PNG 图像压缩数据已损坏');
  }
  validatePngPixels(png, raw);
}

async function validatePngBufferAsync(buffer) {
  const png = readPngData(buffer);
  const raw = await inflate(png.compressed).catch(() => {
    throw new Error('PNG 图像压缩数据已损坏');
  });
  validatePngPixels(png, raw);
}

function readPngDimensions(buffer) {
  if (Buffer.isBuffer(buffer) && buffer.length >= 24 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  return { width: 0, height: 0 };
}

async function readPngFileDimensions(filePath) {
  let handle;
  try {
    handle = await fsp.open(filePath, 'r');
    const head = Buffer.alloc(24);
    const { bytesRead } = await handle.read(head, 0, 24, 0);
    return bytesRead >= 24 ? readPngDimensions(head) : { width: 0, height: 0 };
  } catch {
    return { width: 0, height: 0 };
  } finally {
    await handle?.close?.().catch(() => {});
  }
}

function normBbox(bb, imgW, imgH) {
  if (!bb || imgW <= 0 || imgH <= 0) return null;
  const [x0, y0, x1, y1] = [bb.x0, bb.y0, bb.x1, bb.y1].map(Number);
  if (![x0, y0, x1, y1].every(Number.isFinite) || x1 <= x0 || y1 <= y0) return null;
  return {
    x: Math.max(0, Math.min(1, x0 / imgW)),
    y: Math.max(0, Math.min(1, y0 / imgH)),
    w: Math.max(0.001, Math.min(1, (x1 - x0) / imgW)),
    h: Math.max(0.001, Math.min(1, (y1 - y0) / imgH))
  };
}

function buildLineBoxWithTokens(line, imgW, imgH) {
  const lineRect = normBbox(line?.bbox, imgW, imgH);
  const rawWords = Array.isArray(line?.words) ? line.words : [];
  if (rawWords.length && imgW > 0 && imgH > 0) {
    let rawText = '';
    const rawWordTokens = [];
    const rawSymTokens = [];
    let minX = 1, minY = 1, maxX = 0, maxY = 0;
    let prevRawX1 = null;
    for (const word of rawWords) {
      const wText = String(word?.text || '').trim();
      const wRect = normBbox(word?.bbox, imgW, imgH);
      if (!wText || !wRect) continue;
      if (rawText) {
        const lastCh = rawText[rawText.length - 1];
        const firstCh = wText[0];
        const rawX0 = Number(word.bbox.x0);
        const rawH = Math.max(1, Number(word.bbox.y1) - Number(word.bbox.y0));
        const tightJoin = prevRawX1 !== null && (rawX0 - prevRawX1) <= rawH * 0.2 && (/^[@._:/=-]$/.test(firstCh) || /^[@._:/=-]$/.test(lastCh));
        if (!tightJoin && !(isCjkChar(lastCh) && isCjkChar(firstCh))) {
          rawText += ' ';
        }
      }
      const start = rawText.length;
      rawText += wText;
      const end = rawText.length;
      rawWordTokens.push({ start, end, ...wRect });
      minX = Math.min(minX, wRect.x);
      minY = Math.min(minY, wRect.y);
      maxX = Math.max(maxX, wRect.x + wRect.w);
      maxY = Math.max(maxY, wRect.y + wRect.h);
      prevRawX1 = Number(word.bbox.x1);

      const rawSyms = Array.isArray(word?.symbols) ? word.symbols : [];
      if (rawSyms.length) {
        let symCursor = 0;
        const wordSyms = [];
        for (const sym of rawSyms) {
          const sText = String(sym?.text || '');
          if (!sText) continue;
          const relPos = wText.indexOf(sText, symCursor);
          if (relPos < 0) continue;
          const sRect = normBbox(sym?.bbox, imgW, imgH);
          if (sRect) {
            wordSyms.push({ start: start + relPos, end: start + relPos + sText.length, ...sRect });
          }
          symCursor = relPos + sText.length;
        }
        if (wordSyms.length) rawSymTokens.push(...wordSyms);
      }
    }
    if (rawText && rawWordTokens.length) {
      const normalized = normalizeTextWithMap(rawText);
      if (normalized.text) {
        const words = projectTokensToNormalized(rawWordTokens, normalized.map);
        const symbols = projectTokensToNormalized(rawSymTokens, normalized.map);
        const boxRect = lineRect || {
          x: minX,
          y: minY,
          w: Math.max(0.005, maxX - minX),
          h: Math.max(0.005, maxY - minY)
        };
        return {
          text: normalized.text,
          x: boxRect.x,
          y: boxRect.y,
          w: Math.max(0.005, boxRect.w),
          h: Math.max(0.005, boxRect.h),
          ...(words.length ? { words } : {}),
          ...(symbols.length ? { symbols } : {})
        };
      }
    }
  }
  const txt = postProcessOcrText(line?.text);
  if (!txt || !lineRect) return null;
  return {
    text: txt,
    x: lineRect.x,
    y: lineRect.y,
    w: Math.max(0.005, lineRect.w),
    h: Math.max(0.005, lineRect.h)
  };
}

function normalizeInjectedWorkerResult(data, langs, imgW, imgH) {
  const blocks = (data.blocks || []).map((block) => ({
    text: postProcessOcrText(block.text),
    confidence: Number(block.confidence) || 0,
    bbox: block.bbox || null
  })).filter((block) => block.text);
  const rawLines = [];
  if (Array.isArray(data.lines) && data.lines.length) {
    rawLines.push(...data.lines);
  } else if (Array.isArray(data.blocks)) {
    for (const block of data.blocks) {
      for (const para of (block?.paragraphs || [])) {
        for (const line of (para?.lines || [])) {
          if (line) rawLines.push(line);
        }
      }
    }
    if (!rawLines.length) {
      for (const block of blocks) {
        if (!block.text.includes('\n')) rawLines.push(block);
      }
    }
  }
  const boxes = (imgW > 0 && imgH > 0)
    ? rawLines.map((line) => buildLineBoxWithTokens(line, imgW, imgH)).filter(Boolean)
    : [];
  return {
    text: postProcessOcrText(data.text),
    confidence: Number(data.confidence) || 0,
    blocks,
    boxes,
    engine: ENGINE_VERSION,
    langs,
    cached: false
  };
}

class OcrService {
  constructor(options = {}) {
    this.ensureWorker = options.ensureWorker;
    this.injectedWorker = null;
    this.queue = Promise.resolve();
    this.resultCache = require('./clipboard-image-cache').createByteBoundedCache(80, 8 * 1024 * 1024);
    this.generation = 0;
    this.idleMs = Number.isFinite(options.idleMs) ? Math.max(0, options.idleMs) : DEFAULT_IDLE_MS;
    this.idleTimer = null;
    this.pending = 0;
    this.paddleOcr = options.paddleOcr ?? (options.usePaddleOcr !== false
      ? new PaddleOcrEngine({ models: options.paddleModels }) : null);
    this.winOcr = options.winOcr ?? (options.useWinOcr !== false && process.platform === 'win32'
      ? new WinOcrWorker({ scriptPath: options.winOcrScriptPath, onDiagnostic: options.onDiagnostic }) : null);
    if (options.cachePath) void cleanupLegacyTessdataCache(options.cachePath);
  }

  cancelIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  scheduleIdle() {
    this.cancelIdle();
    if ((!this.resultCache.size && !this.injectedWorker && !this.winOcr?.child && !this.paddleOcr?.worker) || this.idleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending === 0) this.terminate().catch(() => {});
    }, this.idleMs);
    this.idleTimer.unref();
  }

  canUsePaddleOcr(langs) {
    return !!this.paddleOcr && !this.paddleOcr.unavailable && this.paddleOcr.canHandle(langs);
  }

  canUseWinOcr(langs) {
    if (!this.winOcr || this.winOcr.unavailable) return false;
    const parts = String(langs || '').split('+').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (parts.length === 1) return true;
    // Windows WinRT CJK models (zh-Hans, zh-Hant, ja, ko) natively recognize both CJK and
    // Latin/English text.
    if (parts.length === 2) {
      const nonEng = parts.filter((p) => p !== 'eng' && !p.startsWith('en'));
      if (nonEng.length === 1 && ['chi_sim', 'zh-hans', 'zh-cn', 'chi_tra', 'zh-hant', 'zh-tw', 'zh-hk', 'jpn', 'ja', 'kor', 'ko'].includes(nonEng[0])) {
        return true;
      }
    }
    return false;
  }

  recognizeFile(filePath, langs = 'chi_sim+eng', options = {}) {
    return this.recognize('recognizeFile', filePath, langs, () => hashFile(filePath), options);
  }

  async recognizeBuffer(buffer, langs = 'chi_sim+eng', options = {}) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('图片数据为空');
    return this.recognize('recognizeBuffer', buffer, langs, async () => {
      await validatePngBufferAsync(buffer);
      return crypto.createHash('sha1').update(buffer).digest('hex');
    }, options);
  }

  async recognize(method, input, langs, getHash, options = {}) {
    this.cancelIdle();
    this.pending += 1;
    const generation = this.generation;
    const preferWordBoxes = Boolean(options?.preferWordBoxes);
    const checkActive = () => {
      if (generation !== this.generation) throw new Error('文字识别已停止');
    };
    const run = this.queue.then(async () => {
      checkActive();
      const key = `${await getHash()}|${langs}|${ENGINE_VERSION}${preferWordBoxes ? '|wb' : ''}`;
      checkActive();
      const cached = this.resultCache.get(key);
      if (cached) return { ...cached, cached: true };
      const result = this.ensureWorker
        ? await this.recognizeWithInjectedWorker(method, input, langs, checkActive)
        : await this.recognizeWithEngines(method, input, langs, checkActive, { preferWordBoxes });
      checkActive();
      this.resultCache.set(key, result, Buffer.byteLength(JSON.stringify(result)));
      return result;
    });
    this.queue = run.catch(() => {});
    try {
      return await run;
    } finally {
      this.pending -= 1;
      if (this.pending === 0) this.scheduleIdle();
    }
  }

  async recognizeWithInjectedWorker(method, input, langs, checkActive) {
    const worker = await this.ensureWorker(langs);
    try {
      checkActive();
    } catch (error) {
      await worker.terminate?.();
      throw error;
    }
    this.injectedWorker = worker;
    const result = await worker.recognize(input);
    const { width, height } = method === 'recognizeFile'
      ? await readPngFileDimensions(input) : readPngDimensions(input);
    return normalizeInjectedWorkerResult(result?.data || {}, langs, width, height);
  }

  async recognizeWithEngines(method, input, langs, checkActive, options = {}) {
    const engines = [];
    if (options?.preferWordBoxes) {
      if (this.canUseWinOcr(langs)) engines.push(this.winOcr);
      if (this.canUsePaddleOcr(langs)) engines.push(this.paddleOcr);
    } else {
      if (this.canUsePaddleOcr(langs)) engines.push(this.paddleOcr);
      if (this.canUseWinOcr(langs)) engines.push(this.winOcr);
    }
    let emptyResult;
    const errors = [];
    for (const engine of engines) {
      checkActive();
      try {
        const result = await engine[method](input, langs);
        if (result?.text) return result;
        if (result && !emptyResult) emptyResult = result;
      } catch (error) {
        errors.push(error);
      }
    }
    checkActive();
    if (emptyResult) return emptyResult;
    const message = engines.length
      ? '图片文字识别失败。请重试，或检查 Windows 是否已安装所选语言的 OCR 语言包。'
      : '当前没有可用的文字识别引擎。请切换识别语言，或检查 Windows 是否已安装对应的 OCR 语言包。';
    throw new Error(message, errors.length ? { cause: new AggregateError(errors) } : undefined);
  }

  async terminate() {
    this.resultCache.clear();
    this.cancelIdle();
    this.generation += 1;
    const worker = this.injectedWorker;
    this.injectedWorker = null;
    this.winOcr?.kill?.();
    await Promise.all([this.paddleOcr?.dispose?.(), worker?.terminate?.()]);
  }
}

module.exports = { OcrService, ENGINE_VERSION, validatePngBuffer, cleanupLegacyTessdataCache };
