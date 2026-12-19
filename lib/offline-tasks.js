'use strict';
const { detectLang } = require('../src/translate-language');
const manifest = require('./offline-models.json');
const modelNames = Object.fromEntries(Object.entries(manifest).map(([id, value]) => [id, value.model]));
const languages = { zh: '中文', en: '英文', ja: '日文', ko: '韩文', fr: '法文', de: '德文', es: '西班牙文', ru: '俄文' };
const prompts = {
  summarize: { label: 'AI 总结', prompt: '将原文压缩为一句中文摘要，必须保留原文中的具体日期、时间、地点和任务。保持原文时态，禁止编造。' },
  rewrite: { label: 'AI 改写', prompt: '请用礼貌的书面中文润色原文，必须保留时间、数量、人物、否定和条件，禁止改变事实。' },
  explain: { label: 'AI 解释', prompt: '用清楚的中文解释下面的内容，区分已知事实与合理推测。' },
  reply: { label: 'AI 写回复', prompt: '你是收件人。用第一人称礼貌回复对方，不能重复问题，不能承诺未知事实。' }
};

// OCR overlay markers and line breaks must never enter the tokenizer.
async function translationLines(text, translate) {
  const lines = [];
  for (const line of text.split(/\r?\n/)) {
    const [, prefix, body, tail] = line.match(/^(\s*(?:⟪§+\d+⟫\s*)?)(.*?)(\s*)$/su);
    if (!/\p{L}/u.test(body)) { lines.push(line); continue; }
    const chars = Array.from(body);
    const segments = [];
    while (chars.length) {
      let cut = Math.min(180, chars.length);
      if (cut < chars.length) {
        for (let n = cut; n > 80; n--) {
          if (/[。！？.!?\s]/u.test(chars[n - 1])) { cut = n; break; }
        }
      }
      const part = chars.splice(0, cut).join('').trim();
      if (!part) continue;
      const result = (await translate(part)).replace(/\s*\r?\n\s*/g, ' ').trim();
      if (!result) throw Error('empty translation');
      segments.push(result);
    }
    lines.push(prefix + segments.join(' ') + tail);
  }
  return lines.join('\n');
}

function createLocalTasks({ root, models, runJob }) {
  // One CPU model at a time. Bound the queue to avoid keeping stale typing jobs.
  let tail = Promise.resolve(), waiting = 0;
  async function execute(id, payload, signal) {
    if (waiting >= 4) return { ok: false, error: '本机正在处理其他任务，请稍后重试' };
    waiting++;
    const task = tail.then(async () => {
      try {
        if (signal?.aborted) return { ok: false, cancelled: true };
        if (!await models.verify(id)) return { ok: false, error: '请在设置的「AI 与语音」中导入、下载或修复' + models.label(id) };
        return await runJob(require.resolve('./offline-worker'), { root, id, ...payload }, { signal, timeoutMs: 240000 });
      } catch (error) {
        return { ok: false, cancelled: Boolean(signal?.aborted), error: error.message };
      } finally { waiting--; }
    });
    tail = task.catch(() => {});
    return task;
  }
  async function transcribe({ pcm, signal, language }) {
    if (!(pcm instanceof ArrayBuffer || ArrayBuffer.isView(pcm))) return { ok: false, error: '无效的录音' };
    const bytes = pcm instanceof ArrayBuffer ? new Uint8Array(pcm) : new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    try {
      if (!bytes.length || bytes.length % 2 || bytes.length > 120 * 32000) return { ok: false, error: '录音应在两分钟以内' };
      const audio = bytes.slice();
      try { return await execute('voice', { pcm: audio.buffer, language }, signal); }
      finally { audio.fill(0); }
    } finally { bytes.fill(0); }
  }
  async function ai(mode, text, { signal } = {}) {
    if (!Object.hasOwn(prompts, mode)) return { ok: false, error: '未知 AI 动作' };
    if (typeof text !== 'string' || !text.trim() || text.length > 6000) return { ok: false, error: '请提供 1 至 6000 个字符，长文可分段操作' };
    return execute('ai', { mode, text }, signal);
  }
  async function translate(text, { source = 'auto', target = 'zh', signal } = {}) {
    if (typeof text !== 'string' || !text.trim() || text.length > 200000) return { ok: false, error: '请提供 1 至 20 万个字符' };
    if (!Object.hasOwn(languages, target) || (source !== 'auto' && !Object.hasOwn(languages, source))) return { ok: false, error: '不支持该语言' };
    const from = source === 'auto' ? detectLang(text) : source;
    const pair = from === 'en' && target === 'zh' || from === 'zh' && target === 'en';
    const id = pair && (models.ready(from) || !models.ready('ai')) ? from : 'ai';
    const result = await execute(id, { mode: 'translate', target, text }, signal);
    return result.ok ? { ...result, rawText: result.text, from, to: target, providerLabel: '本机离线' } : result;
  }
  return { ai, translate, transcribe };
}

module.exports = { languages, prompts, modelNames, translationLines, createLocalTasks };
