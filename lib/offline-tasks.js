'use strict';
const { detectLang } = require('../src/translate-language');
const manifest = require('./offline-models.json');
const { translatePhrase, compactNotice, preservesFacts, splitTranslationSegments } = require('./offline-text');
const modelNames = Object.fromEntries(Object.entries(manifest).map(([id, value]) => [id, value.model]));
const languages = { zh: '中文', en: '英文', ja: '日文', ko: '韩文', fr: '法文', de: '德文', es: '西班牙文', ru: '俄文' };
const prompts = {
  summarize: { label: 'AI 总结', prompt: '将原文压缩为一句中文摘要，必须保留原文中的具体日期、时间、地点和任务。保持原文时态，禁止编造。' },
  rewrite: { label: 'AI 改写', prompt: '请用礼貌的书面中文润色原文，必须保留时间、数量、人物、否定和条件，禁止改变事实。' },
  explain: { label: 'AI 解释', prompt: '用清楚的中文解释下面的内容，区分已知事实与合理推测。' },
  reply: { label: 'AI 写回复', prompt: '你是收件人。用第一人称礼貌回复对方，不能重复问题，不能承诺未知事实。' }
};

// OCR overlay markers and line breaks must never enter the tokenizer.
async function translationLines(text, translate, options = {}) {
  const singleSentence = Boolean(options?.singleSentence);
  const target = String(options?.target || '');
  const cjkTarget = target === 'zh' || target === 'ja';
  const lines = [];
  for (const line of text.split(/\r?\n/)) {
    const [, prefix, body, tail] = line.match(/^(\s*(?:⟪§+\d+⟫\s*)?)(.*?)(\s*)$/su);
    if (!/\p{L}/u.test(body)) { lines.push(line); continue; }
    const parts = splitTranslationSegments(body, { singleSentence, maxChars: options?.maxChars || 180 });
    const segments = [];
    for (const part of parts) {
      const result = (await translate(part)).replace(/\s*\r?\n\s*/g, ' ').trim();
      if (!result) throw Error('empty translation');
      segments.push(result);
    }
    let joined = '';
    for (const seg of segments) {
      if (!joined) {
        joined = seg;
      } else if (cjkTarget && /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]$/u.test(joined)) {
        joined += seg;
      } else {
        joined += ' ' + seg;
      }
    }
    lines.push(prefix + joined + tail);
  }
  return lines.join('\n');
}

// The action registry owns typed writing, including retries. Voice commands
// use the unmetered engine internally and debit only the voice window's quota.
function createMeteredWriter(ai, checkTrial) {
  return async (mode, text, options) => {
    const blocked = await checkTrial({ checkOnly: true });
    if (blocked) return blocked;
    const result = await ai(mode, text, options);
    if (!result?.ok) return result;
    if (result.cancelled || !result.text?.trim()) return { ok: false, cancelled: Boolean(result.cancelled), error: '没有生成有效内容' };
    if (options?.signal?.aborted) return { ok: false, cancelled: true };
    // Only the store's atomic consume decides who gets the final result.
    return await checkTrial() || result;
  };
}

function createLocalTasks({ root, models, runJob, startJob, beforeLoad }) {
  // One CPU model at a time. Bound the queue to avoid keeping stale typing jobs.
  let tail = Promise.resolve(), waiting = 0;
  const workerPath = require.resolve('./offline-worker');
  let recording;
  function takeRecording() {
    const state = recording;
    recording = undefined;
    if (!state) return;
    clearTimeout(state.timer);
    return state.worker;
  }
  function cancelRecording() {
    return takeRecording()?.terminate();
  }
  function prepareVoice(language) {
    if (!startJob || recording || waiting || !models.ready('voice')) return;
    const state = recording = { windows: 0, tails: 0 };
    const release = () => { if (recording === state) void cancelRecording(); };
    state.timer = setTimeout(release, 125000);
    state.timer.unref();
    // Load Whisper during this recording only. A different job takes priority.
    void models.verify('voice').then(valid => {
      if (!valid || recording !== state || waiting) return release();
      beforeLoad?.();
      const worker = state.worker = startJob(workerPath, { voice: true });
      worker.once('error', release);
      worker.once('exit', release);
      worker.postMessage({ prepare: 'voice', language, root: models.rootFor?.('voice') || root });
    }).catch(release);
  }
  // This can only warm an existing, verified recording. No text is returned
  // before normal transcription checks the allowance and consumes it once.
  function primeVoice(pcm, tail=false) {
    if (!(pcm instanceof ArrayBuffer) || pcm.byteLength%2) return false;
    const state = recording;
    try {
      if (!state?.worker) return false;
      if (tail) {
        if (pcm.byteLength < 6*32000 || pcm.byteLength > 28*32000 || state.tails>=20) return false;
        state.tails++;
      } else {
        if (pcm.byteLength!==30*32000 || state.windows>=5) return false;
        state.windows++;
      }
      state.worker.postMessage({ prepare: 'window', pcm, tail });
      return true;
    } catch { return false; }
    finally { new Uint8Array(pcm).fill(0); }
  }
  async function execute(id, payload, signal) {
    if (waiting >= 4) return { ok: false, error: '本机正在处理其他任务，请稍后重试' };
    waiting++;
    const task = tail.then(async () => {
      try {
        if (signal?.aborted) return { ok: false, cancelled: true };
        if (id !== 'voice' && recording) await cancelRecording();
        if (!await models.verify(id)) return { ok: false, error: '请在设置的「AI 与语音」中导入、下载或修复' + models.label(id) };
        if (signal?.aborted) return { ok: false, cancelled: true };
        const fast = payload.mode === 'summarize' ? compactNotice(payload.text)
          : payload.mode === 'translate' && payload.text === payload.text.trim() ? translatePhrase(payload.text, payload.target) : '';
        if (fast) return { ok: true, text: fast, provider: 'local', model: id === 'ai' && payload.mode === 'summarize' ? '本机要点提取' : '本机短语表' };
        const prepared = id === 'voice' ? takeRecording() : undefined;
        if (!prepared) beforeLoad?.();
        return await runJob(workerPath, { root: models.rootFor?.(id) || root, id, ...payload }, { signal, prepared, timeoutMs: 240000 });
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
      const audio = bytes.byteOffset || bytes.byteLength !== bytes.buffer.byteLength
        ? Uint8Array.from(bytes) : bytes;
      try { return await execute('voice', { pcm: audio.buffer, language }, signal); }
      finally { if (audio !== bytes) audio.fill(0); }
    } finally { bytes.fill(0); }
  }
  async function ai(mode, text, { signal } = {}) {
    if (!Object.hasOwn(prompts, mode)) return { ok: false, error: '未知 AI 动作' };
    if (typeof text !== 'string' || !text.trim() || text.length > 6000) return { ok: false, error: '请提供 1 至 6000 个字符，长文可分段操作' };
    const result = await execute('ai', { mode, text }, signal);
    if (result.ok && ['summarize', 'rewrite'].includes(mode) && !preservesFacts(text, result.text)) {
      return { ok: false, error: '结果可能改变时间、数量或限制，已保留原文。请分段重试。' };
    }
    return result;
  }
  async function translate(text, { source = 'auto', target = 'zh', signal } = {}) {
    if (typeof text !== 'string' || !text.trim() || text.length > 200000) return { ok: false, error: '请提供 1 至 20 万个字符' };
    if (!Object.hasOwn(languages, target) || (source !== 'auto' && !Object.hasOwn(languages, source))) return { ok: false, error: '不支持该语言' };
    const from = source === 'auto' ? detectLang(text) : source;
    const pair = from === 'en' && target === 'zh' || from === 'zh' && target === 'en';
    const primaryId = models.ready('ai') || !pair || !models.ready(from) ? 'ai' : from;
    let result = await execute(primaryId, { mode: 'translate', target, text }, signal);
    if (!result.ok && !result.cancelled && primaryId === 'ai' && pair && models.ready(from)) {
      result = await execute(from, { mode: 'translate', target, text }, signal);
    }
    return result.ok ? { ...result, rawText: result.text, from, to: target, providerLabel: '本机离线' } : result;
  }
  return { ai, translate, transcribe, prepareVoice, primeVoice, cancelRecording, busy: () => !!(waiting || recording) };
}

module.exports = { languages, prompts, modelNames, translationLines, createLocalTasks, createMeteredWriter };
