'use strict';

// The downloader is deliberately outside this process. Inference never fetches.
globalThis.fetch = async () => { throw Error('离线推理禁止联网'); };
const { pipeline, env } = require('@huggingface/transformers');
const { modelNames, prompts, translationLines } = require('./offline-tasks');
const { translatePhrase, brokenTranslation, prepareOfflineTranslationInput, polishOfflineTranslationOutput } = require('./offline-text');
env.allowRemoteModels = false;
// Transformers.js passes a local path to ONNX in this mode instead of
// allocating another JS copy of every weight. Both paths are the verified root.
env.useFSCache = true;
env.useBrowserCache = false;
env.allowLocalModels = true;

async function loadModel({ root, id }) {
  env.localModelPath = env.cacheDir = root;
  if (id === 'voice') return require('./whisper-stages').loadDictation(root, modelNames.voice);
  const task = id === 'ai' ? 'text-generation' : 'translation';
  return pipeline(task, modelNames[id], {
    dtype: 'q8', device: 'cpu', local_files_only: true,
    session_options: {
      graphOptimizationLevel: 'basic',
      intraOpNumThreads: Math.min(4, require('node:os').availableParallelism()), interOpNumThreads: 1 }
  });
}

// Prime the small matrix operator during recording. Its first use otherwise
// creates a session on the stop-to-text path. Never feed dummy audio to ASR.
let prepared, preparedLanguage, receiving = false, converter;
let revision=0, finalKey, hasPause=false;
function simplifySpeech(text) {
  if (!/[^\x00-\x7f]/.test(text)) return text;
  converter ??= require('opencc-js/t2cn').Converter({ from: 'tw', to: 'cn' });
  return converter(text);
}
async function prepareSpeech(root, language) {
  const pipe = await loadModel({ root, id: 'voice' });
  if (receiving) return pipe;
  const { Tensor, matmul } = require('@huggingface/transformers');
  const zero = new Tensor('float32', [0], [1, 1]);
  try { (await matmul(zero, zero)).dispose(); }
  catch { /* Optional warmup must not discard a loaded pipeline. */ }
  finally { zero.dispose(); }
  // Preload the local dictionary only for Chinese while the user is still speaking.
  if (!receiving && language !== 'en') {
    try { simplifySpeech('語'); } catch { /* Retry normal conversion on the real text. */ }
  }
  // Drop tokenizer JSON and dictionary construction buffers before audio arrives.
  if (!receiving) global.gc?.();
  return pipe;
}
async function infer({ root, id, mode, pcm, text, target, language }) {
  const pipe = (id === 'voice' && await prepared) || await loadModel({ root, id });
  try {
    if (id === 'voice') {
      const { CHUNK_SECONDS, stageDictation, toSamples } = require('./whisper-stages');
      const samples = toSamples(pcm);
      pcm.transfer?.(0);
      try {
        stageDictation(pipe, samples.length,language==='en'?'en':'zh');
        const {loopingTail,repetitive}=require('./speech-guard');
        let loop=false;
        const stop=rows=>rows.map(ids=>{ if (loopingTail(ids)) loop=true; return loop; });
        const result = await pipe(samples, { stopping_criteria:[stop], chunk_length_s: CHUNK_SECONDS, stride_length_s: 5, task: 'transcribe', language: language === 'en' ? 'en' : 'zh' });
        if (loop || repetitive(result.text)) return '';
        if (language === 'en') return result.text.trim();
        return simplifySpeech(result.text.trim());
      } finally { samples.fill(0); }
    }
    async function generate(instruction, input, translation = false) {
      const messages = translation ? [
        { role: 'system', content: instruction },
        { role: 'user', content: input }
      ] : [
        { role: 'system', content: '你是专业文字助手。只输出最终结果，不要解释过程。' },
        { role: 'user', content: instruction + '\n原文：' + input + '\n/no_think' }
      ];
      const prompt = pipe.tokenizer.apply_chat_template(messages, {
        tokenize: false, add_generation_prompt: true, enable_thinking: false
      });
      const maxNewTokens = translation
        ? Math.min(512, Math.max(96, Math.ceil(input.length * 2.5) + 48))
        : 512;
      const genOpts = translation
        ? { max_new_tokens: maxNewTokens, do_sample: false, repetition_penalty: 1.08, return_full_text: false }
        : { max_new_tokens: maxNewTokens, do_sample: false, return_full_text: false };
      const [answer] = await pipe(prompt, genOpts);
      const output = answer.generated_text.replace(/^[\s\S]*?<\/think>/i, '').trim();
      if (!output || output.includes('<think>')) throw Error('empty');
      return output;
    }
    if (mode !== 'translate') return await generate(prompts[mode].prompt, text);
    return await translationLines(text, async input => {
      const phrase = translatePhrase(input, target);
      if (phrase) return phrase;
      let output;
      if (id === 'ai') {
        const name = { en: 'English', zh: 'Simplified Chinese', ja: 'Japanese', ko: 'Korean', de: 'German',
          fr: 'French', ru: 'Russian', es: 'Spanish' }[target];
        const instruction = target === 'zh'
          ? '你是精准翻译引擎。将用户给的原文自然准确地翻译为简体中文。保留代码、文件名、路径、URL、产品专名、数字和百分比，不要解释、不要加多余引号、不要重复原文，只输出译文。'
          : 'Translate accurately and naturally into ' + name + '. Preserve code, file paths, URLs, product names, times, numbers, and percentages. Return only the translation without explanation.';
        const framed = target === 'zh'
          ? '请将以下内容翻译为简体中文（仅输出译文）：\n' + input
          : 'Translate the following text into ' + name + ' (output translation only):\n' + input;
        output = await generate(instruction, framed, true);
        output = polishOfflineTranslationOutput(output, { source: input, target, modelId: 'ai' });
        if (brokenTranslation(input, output, target)) {
          const retryFramed = target === 'zh'
            ? '把这句话翻成中文，不要保留整句英文：\n' + input
            : 'Translate every word into ' + name + ':\n' + input;
          output = await generate(instruction, retryFramed, true);
          output = polishOfflineTranslationOutput(output, { source: input, target, modelId: 'ai' });
        }
      } else {
        const prepared = prepareOfflineTranslationInput(input, { modelId: id, target });
        const [result] = await pipe(prepared, { max_new_tokens: Math.min(480, prepared.length * 4 + 24), num_beams: 2, do_sample: false });
        output = polishOfflineTranslationOutput(result.translation_text, { source: input, target, modelId: id });
      }
      if (brokenTranslation(input, output, target)) throw Error('translation-quality');
      return output;
    }, { singleSentence: id !== 'ai', target, maxChars: id === 'ai' ? 360 : 180 });
  } finally { await pipe.dispose(); }
}

process.once('disconnect', () => process.exit());
process.on('message', async function receive(payload) {
  if (payload.prepare === 'voice' && !prepared) {
    preparedLanguage=payload.language==='en'?'en':'zh';
    prepared = prepareSpeech(payload.root, payload.language).catch(() => null);
    return;
  }
  if (payload.prepare === 'window' && prepared) {
    // Chain preparations so stop waits for any in-flight encoder run. A failed
    // speculative run leaves the normal transcription path available.
    hasPause ||= payload.tail===true;
    const current = ++revision;
    const obsolete = key => receiving ? key !== finalKey : current !== revision;
    prepared = prepared.then(async pipe => {
      const { primeWindow, toSamples } = require('./whisper-stages');
      if (!pipe) return null;
      try { await pipe.prepareWindows?.(); }
      catch {
        await pipe.dispose().catch(()=>{});
        new Uint8Array(payload.pcm).fill(0);
        return null; // full recording is still available to infer()
      }
      const samples = toSamples(payload.pcm);
      payload.pcm.transfer?.(0);
      // Only the isolated dictation process has this hook. Reclaim previous
      // tensors and model-loading scratch between windows, never on the UI.
      if (!receiving) global.gc?.();
      try { await primeWindow(pipe, samples,preparedLanguage,payload.tail ? obsolete : undefined); }
      catch { /* A cache miss will be recomputed from the original recording. */ }
      finally {
        samples.fill(0);
        if (!receiving) global.gc?.();
      }
      return pipe;
    });
    return;
  }
  receiving = true;
  if (hasPause && payload.id==='voice') finalKey=require('./whisper-stages').lastWindowKey(payload.pcm);
  process.removeListener('message', receive);
  let result;
  try {
    const text = await infer(payload);
    result = text ? { ok: true, text, provider: 'local', model: modelNames[payload.id] }
      : { ok: false, error: '没有识别到有效内容，请重试' };
  } catch (err) {
    if (process.env.SUIRA_MODEL_TEST === '1') console.error(err);
    result = { ok: false, error: err.message==='repeated-speech' ? '检测到重复噪声，请重试' : err.message === 'translation-quality' ? '译文可能有误，请补充上下文后重试' : '本地模型运行失败，请检查可用内存或重新校验模型包' };
  }
  if (process.connected) process.send({ result, peak: process.resourceUsage().maxRSS }, () => process.disconnect());
});
