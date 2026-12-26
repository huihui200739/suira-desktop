'use strict';

const fs = require('node:fs');
const path = require('node:path');

const UNAVAILABLE = 'WIN_OCR_NATIVE_UNAVAILABLE';
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const DLL_PATH = ['native', 'bin', 'win32-x64', 'suira_winocr.dll'];
const SIMPLIFIED = ['zh-Hans-CN', 'zh-Hans', 'zh-CN'];
const TRADITIONAL = ['zh-Hant-TW', 'zh-Hant-HK', 'zh-Hant', 'zh-TW', 'zh-HK'];
const CJK_TAGS = new Map([
  ...['chi_sim', 'zh-hans', 'zh-cn'].map((key) => [key, SIMPLIFIED]),
  ...['chi_tra', 'zh-hant', 'zh-tw', 'zh-hk'].map((key) => [key, TRADITIONAL]),
  ...['jpn', 'ja'].map((key) => [key, ['ja-JP', 'ja']]),
  ...['kor', 'ko'].map((key) => [key, ['ko-KR', 'ko']])
]);

function unavailable(message, cause) {
  return Object.assign(new Error(message, { cause }), { code: UNAVAILABLE });
}

function resolveDll({ resourcesPath = process.resourcesPath, baseDir = __dirname, existsSync = fs.existsSync } = {}) {
  const local = path.join(baseDir, '..', ...DLL_PATH);
  const inAsar = /([\\/])app\.asar(?=[\\/])/i;
  const candidates = [local.replace(inAsar, '$1app.asar.unpacked')];
  if (resourcesPath) candidates.push(path.join(resourcesPath, 'app.asar.unpacked', ...DLL_PATH));
  return candidates.find((candidate) => existsSync(candidate));
}

function isEnglish(tag) {
  return tag === 'eng' || tag.startsWith('en');
}

function preferredTags(spec) {
  const normalized = spec.trim().toLowerCase();
  if (!normalized) return [...SIMPLIFIED, 'zh-Hant-TW', 'zh-Hant', 'en-US', 'en'];
  const parts = normalized.split('+').map((part) => part.trim()).filter(Boolean);
  if (parts.length === 2) {
    const nonEnglish = parts.filter((part) => !isEnglish(part));
    return nonEnglish.length === 1 ? CJK_TAGS.get(nonEnglish[0]) || [] : [];
  }
  if (parts.length !== 1) return [];
  const [tag] = parts;
  return CJK_TAGS.get(tag) || (isEnglish(tag) ? ['en-US', 'en-GB', 'en'] : [tag]);
}

function selectLanguage(languages, spec) {
  for (const tag of preferredTags(spec)) {
    const match = languages.find((candidate) => candidate.toLowerCase().startsWith(tag.toLowerCase()));
    if (match) return match;
  }
  if (!spec.trim()) return '';
  throw new Error(`language-unavailable:${spec.trim()}`);
}

function nativeCall(fn, ...args) {
  return new Promise((resolve, reject) => fn.async(...args, (error, result) => {
    if (error) reject(error);
    else resolve(result);
  }));
}

const clamp = (value) => Math.min(1, Math.max(0, value));
const round = (value) => Math.round(value * 1e5) / 1e5;

function toHelperResult({ width, height, language, lines }) {
  const items = lines.map(({ text, words }) => {
    const x = words.length ? Math.min(...words.map((word) => word.x)) : 0;
    const y = words.length ? Math.min(...words.map((word) => word.y)) : 0;
    const right = words.length ? Math.max(...words.map((word) => word.x + word.w)) : 0;
    const bottom = words.length ? Math.max(...words.map((word) => word.y + word.h)) : 0;
    return { text: text.trim(), words, x, y, right, bottom, midY: (y + bottom) / 2, height: Math.max(1, bottom - y) };
  }).sort((a, b) => a.y - b.y || a.x - b.x);

  // Match the helper's reading order for WinRT lines split into multiple fragments.
  const rows = [];
  for (const item of items) {
    const row = rows.findLast((row) => Math.abs(item.midY - row.midY) <= Math.max(row.height, item.height) * 0.52);
    if (row) row.items.push(item);
    else rows.push({ midY: item.midY, height: item.height, items: [item] });
  }

  function normalizedRect(x, y, right, bottom) {
    const left = clamp(x / width);
    const top = clamp(y / height);
    return { x: left, y: top, w: clamp(right / width) - left, h: clamp(bottom / height) - top };
  }

  const boxes = [];
  for (const row of rows) {
    row.items.sort((a, b) => a.x - b.x);
    const text = row.items.map((item) => item.text).filter(Boolean).join(' ');
    if (!text) continue;
    const rect = normalizedRect(
      row.items[0].x, Math.min(...row.items.map((item) => item.y)),
      Math.max(...row.items.map((item) => item.right)), Math.max(...row.items.map((item) => item.bottom))
    );
    const words = row.items.flatMap((item) => item.words.map(({ text, x, y, w, h }) => ({
      text, ...normalizedRect(x, y, x + w, y + h)
    })));
    boxes.push({ text, words, x: round(rect.x), y: round(rect.y), w: round(rect.w), h: round(rect.h) });
  }
  const texts = boxes.map((box) => box.text);
  return { language, width, height, lines: texts, boxes, text: texts.join('\n') };
}

let native;

function loadWinOcrNative() {
  if (native) return native;
  if (process.platform !== 'win32' || process.arch !== 'x64') return null;
  const dllPath = resolveDll();
  if (!dllPath) return null;

  try {
    const koffi = require('koffi');
    const dll = koffi.load(dllPath);
    const list = dll.func('int suira_winocr_list_languages(char *out, int capacity)');
    const recognize = dll.func('int suira_winocr_recognize_png(const uint8_t *png, uint32_t length, const char *tag, _Out_ void **out, _Out_ uint32_t *outLength)');
    const free = dll.func('void suira_winocr_free(void *ptr)');

    let languagesPromise;
    function listLanguages() {
      languagesPromise ??= (async () => {
        try {
          let buffer = Buffer.alloc(4096);
          let length = await nativeCall(list, buffer, buffer.length);
          if (length >= buffer.length) {
            buffer = Buffer.alloc(length + 1);
            length = await nativeCall(list, buffer, buffer.length);
          }
          if (length < 2 || length >= buffer.length) throw new Error('Invalid language list length');
          const languages = JSON.parse(buffer.toString('utf8', 0, length));
          if (!Array.isArray(languages) || !languages.every((tag) => typeof tag === 'string')) {
            throw new Error('Invalid language list');
          }
          return Object.freeze(languages);
        } catch (error) {
          throw unavailable('Windows OCR 原生语言列表读取失败', error);
        }
      })().catch((error) => {
        languagesPromise = null;
        throw error;
      });
      return languagesPromise;
    }

    async function recognizePng(buffer, tag) {
      if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > 0xffffffff) {
        throw new Error('无效的 PNG 数据');
      }
      const out = [null];
      const length = [0];
      let status;
      let result;
      try {
        status = await nativeCall(recognize, buffer, buffer.length, tag || null, out, length);
        if (!out[0] || !length[0]) throw new Error(`Missing OCR result (${status})`);
        result = JSON.parse(koffi.decode(out[0], 'char', length[0]));
        if ((status !== 0 && status !== 1) || result?.ok !== (status === 0)) {
          throw new Error(`Invalid OCR result (${status})`);
        }
      } catch (error) {
        throw unavailable('Windows OCR 原生调用失败', error);
      } finally {
        if (out[0]) free(out[0]);
      }
      if (!result.ok) throw new Error(result.error || 'Windows OCR 识别失败');
      return result;
    }

    native = {
      listLanguages,
      recognizePng,
      async recognizeBuffer(buffer, spec) {
        const languages = await listLanguages();
        const tag = selectLanguage(languages, String(spec || ''));
        return toHelperResult(await recognizePng(buffer, tag));
      }
    };
    return native;
  } catch (error) {
    throw unavailable('Windows OCR 原生组件加载失败', error);
  }
}

module.exports = {
  UNAVAILABLE,
  loadWinOcrNative,
  resolveDll,
  selectLanguage,
  isPngBuffer: (buffer) => Buffer.isBuffer(buffer) && buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
};
