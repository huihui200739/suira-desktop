'use strict';

/**
 * Voice-to-Action intent detector & executor.
 * Bridges spoken dictation with current clipboard / selection context.
 */

const VOICE_COMMAND_RULES = [
  { mode: 'translate', pattern: /^(?:把这段(?:话|文字)?|帮我)?(?:翻译|译)(?:成|为)?(?:英文|英语|中文|日语|日文|韩语|法语|德语)?/i },
  { mode: 'summarize', pattern: /^(?:帮我|把这段(?:话|文字)?)?(?:总结|概括|提炼要点|归纳一下)/i },
  { mode: 'rewrite', pattern: /^(?:帮我|把这段(?:话|文字)?)?(?:改写|润色|改得更正式|改得更简洁|优化表达)/i },
  { mode: 'explain', pattern: /^(?:帮我|把这段(?:话|代码)?)?(?:解释|说明一下|讲讲)/i },
  { mode: 'reply', pattern: /^(?:帮我)?(?:写(?:一个|条|段)?回复|拟个回复|回复一下)/i }
];

function detectVoiceCommand(transcript) {
  const text = String(transcript || '').trim();
  if (!text || text.length > 80) return { isCommand: false, mode: '', instruction: text };
  for (const rule of VOICE_COMMAND_RULES) {
    if (rule.pattern.test(text)) {
      return { isCommand: true, mode: rule.mode, instruction: text };
    }
  }
  return { isCommand: false, mode: '', instruction: text };
}

async function runVoiceAction({ transcript, contextText, runAi, runTranslate }) {
  const intent = detectVoiceCommand(transcript);
  const context = String(contextText || '').trim();
  if (!intent.isCommand || !context) {
    return { handled: false, text: String(transcript || '').trim(), mode: '' };
  }
  if (intent.mode === 'translate' && typeof runTranslate === 'function') {
    const target = /英/i.test(intent.instruction) ? 'en' : /日/i.test(intent.instruction) ? 'ja' : /韩/i.test(intent.instruction) ? 'ko' : 'zh';
    const res = await runTranslate(context, target);
    if (res?.text) return { handled: true, text: String(res.text).trim(), mode: 'translate' };
  }
  if (typeof runAi === 'function') {
    const aiMode = ['summarize', 'rewrite', 'explain', 'reply'].includes(intent.mode) ? intent.mode : 'rewrite';
    const promptInput = `指令：${intent.instruction}\n\n待处理内容：\n${context}`;
    const res = await runAi(aiMode, promptInput);
    if (res?.text) return { handled: true, text: String(res.text).trim(), mode: aiMode };
  }
  return { handled: false, text: String(transcript || '').trim(), mode: '' };
}

module.exports = { detectVoiceCommand, runVoiceAction };
