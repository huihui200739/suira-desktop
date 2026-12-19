'use strict';

// The downloader is deliberately outside this process. Inference never fetches.
globalThis.fetch = async () => { throw Error('离线推理禁止联网'); };
const { pipeline, env } = require('@huggingface/transformers');
const { modelNames, languages, prompts, translationLines } = require('./offline-tasks');
env.allowRemoteModels = false;
env.useFSCache = false;
env.useBrowserCache = false;
env.allowLocalModels = true;

async function infer({ root, id, mode, pcm, text, target, language }) {
  env.localModelPath = root;
  const task = id === 'voice' ? 'automatic-speech-recognition' : id === 'ai' ? 'text-generation' : 'translation';
  const pipe = await pipeline(task, modelNames[id], {
    dtype: 'q8', device: 'cpu', local_files_only: true,
    session_options: { intraOpNumThreads: Math.min(4, require('node:os').availableParallelism()), interOpNumThreads: 1 }
  });
  try {
    if (id === 'voice') {
      const raw = new Int16Array(pcm);
      const samples = Float32Array.from(raw, n => n / 32768);
      raw.fill(0);
      try {
        const result = await pipe(samples, { chunk_length_s: 30, stride_length_s: 5, task: 'transcribe', language: language === 'en' ? 'en' : 'zh' });
        const simplify = require('opencc-js').Converter({ from: 'tw', to: 'cn' });
        return simplify(result.text.trim());
      } finally { samples.fill(0); }
    }
    async function generate(instruction, input) {
      const messages = [
        { role: 'system', content: '你是专业文字助手。只输出最终结果，不要解释过程。' },
        { role: 'user', content: instruction + '\n原文：' + input + '\n/no_think' }
      ];
      const prompt = pipe.tokenizer.apply_chat_template(messages, {
        tokenize: false, add_generation_prompt: true, enable_thinking: false
      });
      const [answer] = await pipe(prompt, { max_new_tokens: 512, do_sample: false, return_full_text: false });
      const output = answer.generated_text.replace(/^[\s\S]*?<\/think>/i, '').trim();
      if (!output || output.includes('<think>')) throw Error('empty');
      return output;
    }
    if (mode !== 'translate') return await generate(prompts[mode].prompt, text);
    return await translationLines(text, async input => {
      if (id === 'ai') return generate('把原文翻译为' + languages[target] + '，只返回' + languages[target] + '译文。', input);
      const [result] = await pipe(input, { max_new_tokens: 480, num_beams: 1, do_sample: false });
      return result.translation_text.trim();
    });
  } finally { await pipe.dispose(); }
}

process.once('disconnect', () => process.exit());
process.once('message', async payload => {
  let result;
  try {
    const text = await infer(payload);
    result = text ? { ok: true, text, provider: 'local', model: modelNames[payload.id] }
      : { ok: false, error: '没有识别到有效内容，请重试' };
  } catch (err) {
    if (process.env.SUIRA_MODEL_TEST === '1') console.error(err);
    result = { ok: false, error: '本地模型运行失败，请检查可用内存或重新校验模型包' };
  }
  if (process.connected) process.send({ result, peak: process.resourceUsage().maxRSS }, () => process.disconnect());
});
