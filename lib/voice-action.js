'use strict';

/**
 * Voice-to-Action intent detector & executor.
 * Requires explicit command framing referencing target content (e.g. "把这段翻译成英文",
 * "帮我总结这段", "随序，改写一下") so normal dictation ("翻译工作今天结束") NEVER
 * triggers clipboard reading or local AI/translation calls.
 */

const VOICE_COMMAND_RULES = [
  {
    mode: 'translate',
    pattern: /^(?:随序[，,\s]*)?(?:请|帮我)?(?:把(?:这段|这个|这里|选中的|图里的?)?(?:话|文字|内容|句子)?)(?:翻译|译)(?:成|为)?(?:英文|英语|中文|汉语|日语|日文|韩语|法语|德语)?$/i
  },
  {
    mode: 'translate',
    pattern: /^(?:随序[，,\s]*|帮我)(?:翻译|译)(?:一下)?(?:这段|这个|选中的|剪贴板|图里的?)?(?:话|文字|内容)?(?:成|为)?(?:英文|英语|中文|汉语|日语|日文|韩语|法语|德语)?$/i
  },
  {
    mode: 'summarize',
    pattern: /^(?:随序[，,\s]*|帮我)?(?:把(?:这段|这个|这里|选中的|图里的?)(?:话|文字|内容)?)?(?:总结|概括|提炼要点|归纳|整理成要点)(?:一下)?(?:这段|这个|选中的|图里的?)?(?:话|文字|内容)?$/i,
    requireExplicitCue: true
  },
  {
    mode: 'rewrite',
    pattern: /^(?:随序[，,\s]*|帮我)?(?:把(?:这段|这个|这里|选中的|图里的?)(?:话|文字|内容|表格)?)?(?:改写|润色|改得?更正式|改得?更简洁|优化表达|转成\s*markdown|转为\s*markdown|整理成表格|整理格式)(?:一下|一点)?(?:这段|这个|选中的|图里的?)?(?:话|文字|内容|表格)?$/i,
    requireExplicitCue: true
  },
  {
    mode: 'explain',
    pattern: /^(?:随序[，,\s]*|帮我)?(?:把(?:这段|这个|这里|选中的|图里的?)(?:话|代码|报错|内容)?)?(?:解释|说明|讲讲|分析)(?:一下)?(?:这段|这个|选中的|图里的?)?(?:话|代码|报错|内容)?$/i,
    requireExplicitCue: true
  },
  {
    mode: 'reply',
    pattern: /^(?:随序[，,\s]*|帮我)(?:写(?:一个|条|段)?回复|拟个回复|回复一下)(?:这段|这个|这条)?$/i
  }
];

const EXPLICIT_CUE_RE = /(?:随序|帮我|把这段|把这个|把这里|把选中|把图里|这段|这个|选中|图里|剪贴板)/i;

function resolveTargetLanguage(instruction) {
  const s = String(instruction || '');
  if (/英/i.test(s)) return 'en';
  if (/日/i.test(s)) return 'ja';
  if (/韩/i.test(s)) return 'ko';
  if (/法/i.test(s)) return 'fr';
  if (/德/i.test(s)) return 'de';
  if (/中|汉/i.test(s)) return 'zh';
  return 'zh';
}

function detectVoiceCommand(transcript) {
  const text = String(transcript || '').trim().replace(/[。！？.!?]+$/, '');
  if (!text || text.length > 64) return { isCommand: false, mode: '', instruction: text };
  for (const rule of VOICE_COMMAND_RULES) {
    if (rule.requireExplicitCue && !EXPLICIT_CUE_RE.test(text)) continue;
    if (rule.pattern.test(text)) {
      return { isCommand: true, mode: rule.mode, instruction: text };
    }
  }
  return { isCommand: false, mode: '', instruction: text };
}

async function runVoiceAction({ transcript, contextText, runAi, runTranslate, signal }) {
  const intent = detectVoiceCommand(transcript);
  const context = String(contextText || '').trim();
  if (!intent.isCommand) {
    return { handled: false, text: String(transcript || '').trim(), mode: '' };
  }
  if (!context) {
    return { handled: true, ok: false, error: '未检测到选中文本或剪贴板文本，请先选中或复制要处理的内容', text: '', mode: intent.mode };
  }
  if (signal?.aborted) {
    return { handled: true, ok: false, cancelled: true, error: '已取消语音指令', text: '', mode: intent.mode };
  }
  if (intent.mode === 'translate') {
    if (typeof runTranslate !== 'function') {
      return { handled: true, ok: false, error: '翻译服务尚未就绪', text: '', mode: 'translate' };
    }
    const target = resolveTargetLanguage(intent.instruction);
    const res = await runTranslate(context, target, { signal });
    if (res?.cancelled || signal?.aborted) {
      return { handled: true, ok: false, cancelled: true, error: '已取消语音翻译', text: '', mode: 'translate', target };
    }
    if (res?.ok !== false && res?.text) {
      return { handled: true, ok: true, text: String(res.text).trim(), mode: 'translate', target };
    }
    return { handled: true, ok: false, error: res?.error || '语音翻译失败', text: '', mode: 'translate', target };
  }
  if (typeof runAi === 'function') {
    const aiMode = ['summarize', 'rewrite', 'explain', 'reply'].includes(intent.mode) ? intent.mode : 'rewrite';
    const promptInput = aiMode === 'rewrite' ? `指令：${intent.instruction}\n\n待处理内容：\n${context}` : context;
    const res = await runAi(aiMode, promptInput, { signal });
    if (res?.cancelled || signal?.aborted) {
      return { handled: true, ok: false, cancelled: true, error: '已取消语音指令', text: '', mode: aiMode };
    }
    if (res?.ok !== false && res?.text) return { handled: true, ok: true, text: String(res.text).trim(), mode: aiMode };
    return { handled: true, ok: false, error: res?.error || 'AI 处理失败', text: '', mode: aiMode };
  }
  return { handled: true, ok: false, error: 'AI 处理服务尚未就绪', text: '', mode: intent.mode };
}

module.exports = { detectVoiceCommand, runVoiceAction, resolveTargetLanguage };
