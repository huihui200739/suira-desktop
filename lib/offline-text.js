'use strict';

// Exact, whole-utterance equivalents avoid hallucinations on very little context.
// Never substitute words inside a longer sentence, code, or an OCR marker.
const locales = ['zh', 'en', 'ja', 'ko', 'fr', 'de', 'es', 'ru'];
const phrases = new Map();
for (const row of [
  ['你好', 'Hello', 'こんにちは', '안녕하세요', 'Bonjour', 'Hallo', 'Hola', 'Здравствуйте'],
  ['早上好', 'Good morning', 'おはようございます', '좋은 아침입니다', 'Bonjour', 'Guten Morgen', 'Buenos días', 'Доброе утро'],
  ['晚上好', 'Good evening', 'こんばんは', '안녕하세요', 'Bonsoir', 'Guten Abend', 'Buenas noches', 'Добрый вечер'],
  ['晚安', 'Good night', 'おやすみなさい', '안녕히 주무세요', 'Bonne nuit', 'Gute Nacht', 'Buenas noches', 'Спокойной ночи'],
  ['谢谢', 'Thank you', 'ありがとうございます', '감사합니다', 'Merci', 'Danke', 'Gracias', 'Спасибо'],
  ['不客气', "You're welcome", 'どういたしまして', '천만에요', 'De rien', 'Gern geschehen', 'De nada', 'Не за что'],
  ['对不起', "I'm sorry", 'ごめんなさい', '죄송합니다', 'Désolé', 'Es tut mir leid', 'Lo siento', 'Извините'],
  ['再见', 'Goodbye', 'さようなら', '안녕히 가세요', 'Au revoir', 'Auf Wiedersehen', 'Adiós', 'До свидания'],
  ['保存', 'Save', '保存', '저장', 'Enregistrer', 'Speichern', 'Guardar', 'Сохранить'],
  ['取消', 'Cancel', 'キャンセル', '취소', 'Annuler', 'Abbrechen', 'Cancelar', 'Отмена'],
  ['重试', 'Retry', '再試行', '다시 시도', 'Réessayer', 'Erneut versuchen', 'Reintentar', 'Повторить'],
  ['复制', 'Copy', 'コピー', '복사', 'Copier', 'Kopieren', 'Copiar', 'Копировать'],
  ['粘贴', 'Paste', '貼り付け', '붙여넣기', 'Coller', 'Einfügen', 'Pegar', 'Вставить']
]) {
  for (const word of row) {
    const key = word.toLowerCase();
    if (!phrases.has(key)) phrases.set(key, row);
  }
}
for (const [alias, key] of Object.entries({ hi: 'hello', thanks: 'thank you', 早安: 'good morning', ありがとう: 'thank you', bye: 'goodbye' })) {
  phrases.set(alias, phrases.get(key));
}
// Descriptions of meeting times are particularly vulnerable to AM/PM drift.
// Map only unambiguous Chinese scheduling clauses; never guess a time zone.
function meetingTime(text, target) {
  const match = text.match(/^(?:会议(?:将)?(?:在|于)?)?(今天|明天|后天)?(上午|下午|晚上|中午)([一二两三四五六七八九十]{1,3}|\d{1,2})点(半)?(?:开会|召开会议|举行会议|开始)[。.]?$/u);
  if (text.replace(/[。.]$/, '').endsWith('开始') && !text.startsWith('会议')) return '';
  if (!match || target === 'zh') return '';
  const [, day, period, raw, half] = match;
  const digits = ['一','二','三','四','五','六','七','八','九','十','十一','十二'];
  const h = Number(raw) || digits.indexOf(raw.replace('两', '二')) + 1;
  if (!h || h > 12 || (period === '中午' && h !== 12) || (h === 12 && period !== '中午')) return '';
  const time = (h + (period === '下午' || period === '晚上' ? 12 : 0)) + (half ? ':30' : ':00');
  const days = {
    en: ['today', 'tomorrow', 'the day after tomorrow'], ja: ['今日', '明日', '明後日'],
    ko: ['오늘', '내일', '모레'], de: ['heute', 'morgen', 'übermorgen'],
    fr: ["aujourd’hui", 'demain', 'après-demain'], es: ['hoy', 'mañana', 'pasado mañana'],
    ru: ['сегодня', 'завтра', 'послезавтра']
  };
  const when = day ? days[target][['今天','明天','后天'].indexOf(day)] : '';
  const label = when ? when + ' ' : '';
  return {
    en: 'The meeting is ' + label + 'at ' + time + '.',
    ja: when + time + 'から会議です。',
    ko: label + time + '에 회의가 있습니다.',
    de: 'Die Besprechung findet ' + label + 'um ' + time + ' Uhr statt.',
    fr: 'La réunion aura lieu ' + label + 'à ' + time.replace(':', ' h ') + '.',
    es: 'La reunión será ' + label + 'a las ' + time + '.',
    ru: 'Совещание состоится ' + label + 'в ' + time + '.'
  }[target];
}
// Only match complete requests. Terms are localized together with their
// surrounding grammar; approximate word-level substitutions are unsafe.
function businessRequest(text, target) {
  if (target === 'zh') return '';
  const deadline = text.match(/^请(?:在|于)?(?:星期|周)([一二三四五六日天])(?:之)?前回复[。.]?$/u);
  if (deadline) {
    const i = '一二三四五六日'.indexOf(deadline[1].replace('天', '日'));
    return {
      en: 'Please reply before ' + 'Monday Tuesday Wednesday Thursday Friday Saturday Sunday'.split(' ')[i] + '.',
      ja: '月火水木金土日'[i] + '曜日より前にご返信ください。',
      ko: '월화수목금토일'[i] + '요일 전에 답변해 주세요.',
      de: 'Bitte antworten Sie vor ' + 'Montag Dienstag Mittwoch Donnerstag Freitag Samstag Sonntag'.split(' ')[i] + '.',
      fr: 'Merci de répondre avant ' + 'lundi mardi mercredi jeudi vendredi samedi dimanche'.split(' ')[i] + '.',
      es: 'Por favor, responde antes del ' + 'lunes martes miércoles jueves viernes sábado domingo'.split(' ')[i] + '.',
      ru: 'Пожалуйста, ответьте до ' + 'понедельника вторника среды четверга пятницы субботы воскресенья'.split(' ')[i] + '.'
    }[target];
  }
  const send = text.match(/^请(?:将|把)这(?:份|个)(文件|报告|合同|文档|表格)(?:发|发送)给我[。.]?$/u);
  if (send) {
    const i = ['文件','报告','合同','文档','表格'].indexOf(send[1]);
    return {
      en: 'Please send me this ' + 'file report contract document table'.split(' ')[i] + '.',
      ja: 'この' + 'ファイル 報告書 契約書 文書 表'.split(' ')[i] + 'を送ってください。',
      ko: '이 ' + '파일을 보고서를 계약서를 문서를 표를'.split(' ')[i] + ' 저에게 보내 주세요.',
      de: 'Bitte senden Sie mir ' + ['diese Datei','diesen Bericht','diesen Vertrag','dieses Dokument','diese Tabelle'][i] + '.',
      fr: 'Veuillez m’envoyer ce ' + 'fichier rapport contrat document tableau'.split(' ')[i] + '.',
      es: 'Por favor, envíame ' + ['este archivo','este informe','este contrato','este documento','esta tabla'][i] + '.',
      ru: 'Пожалуйста, отправьте мне ' + ['этот файл','этот отчёт','этот договор','этот документ','эту таблицу'][i] + '.'
    }[target];
  }
  return '';
}

function translatePhrase(text, target) {
  const match = /^([^\r\n。！.!]{1,40})([。！.!]?)$/u.exec(text);
  if (!match) return '';
  const word = phrases.get(match[1].trim().toLowerCase())?.[locales.indexOf(target)];
  if (!word) return meetingTime(text, target) || businessRequest(text, target);
  const suffix = !match[2] ? '' : /[!！]/.test(match[2]) ? '!' : '.';
  return word + (['ja','zh'].includes(target) ? suffix.replace('.', '。').replace('!', '！') : suffix);
}

function brokenTranslation(input, output, target) {
  if (!output || /([。！？!?])(?:\s*\1){3,}/u.test(output) || /(.{3,24})(?:\s*\1){3,}/u.test(output)) return true;
  if (/\p{L}/u.test(input) && !/\p{L}/u.test(output)) return true;
  const script = { zh: /\p{Script=Han}/u, ja: /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u,
    ko: /\p{Script=Hangul}/u, ru: /\p{Script=Cyrillic}/u }[target] || /\p{Script=Latin}/u;
  if (/\p{L}/u.test(output) && !script.test(output)) {
    // Unchanged acronyms and technical identifiers may be valid translations.
    return !(input === output && /^[A-Z0-9_.:/-]+$/.test(input));
  }
  if (target === 'ja' && /\p{Script=Han}/u.test(input) && input.length > 6 && !/[ぁ-んァ-ン]/.test(output)) return true;
  return false;
}

// In a short Chinese notice, condense the original clauses without predicting
// a new date, participant or amount. Leave questions and free prose to Qwen.
function compactNotice(text) {
  if (text.length > 240 || /[?？“”「」]/.test(text) || !/(?:周[一二三四五六日天]|星期|[今明昨后]天|\d+月|\d+[:：点日号])/.test(text)) return '';
  const lines = text.trim().split(/[。\n；]+/u).map(s => s.trim()).filter(Boolean);
  if (lines.length < 2 || lines.length > 5 || !lines.some(s => /请|务必|截止|需要|不得|禁止|必须/.test(s))) return '';
  const clauses = lines.map(s => s.replace(/^(?:各位同事[，,]|大家好[，,]|温馨提示[：:]|通知[：:])\s*/u, '')
    .replace(/^请(?=各组|大家|各位|于|在|提前|务必)/u, '')
    .replace(/(点半?|\d{1,2}:\d{2})召开([\p{Script=Han}]{0,6}会议)[，,]/u, '$1$2：'));
  const result = [...new Set(clauses)].filter(Boolean).join('；') + '。';
  return result.length < text.trim().length && preservesFacts(text, result) ? result : '';
}

// Conservative safeguards for generated summaries and rewrites. Keep the
// source private and let the user retry rather than silently changing a fact.
function preservesFacts(source, output) {
  const normalize = s => s.normalize('NFKC').replace(/\s+/gu, '').replace(/星期/g, '周').replace(/礼拜/g, '周');
  const facts = s => normalize(s).match(/(?:[+-]?\d+(?:[.,:]\d+)*(?:%|万元|元|天|小时|分钟|点|月|日|号|人|份|个)?)|(?:周[一二三四五六日天])|(?:[今明昨后]天|本周|下周|上午|下午|中午|晚上)|(?:[一二两三四五六七八九十百千]+(?:点半?|万元|元|天|小时|分钟|月|日|号|人|份|个))|(?:不得|禁止|不能|无需|不要|未完成|取消|延期|请勿|不允许|不再|尚未|未经|严禁|无法|不应|不超过|不低于|不高于|不早于|不晚于|最迟|至少|至多|最多|仅限|不可|未获)/gu) || [];
  const before = facts(source), after = facts(output);
  return before.join('|') === after.join('|');
}
const ABBREV_END_RE = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|No|Fig|Eq|Vol|Inc|Ltd|Co|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.$/i;
const LIST_NUM_ONLY_RE = /^(?:[•●▪◦·◆‧]|[-*+]|(?:\d{1,3}|[A-Za-z]|[一二三四五六七八九十]+)[.、)）]|[（(]\d+[）)])$/;

function splitLongClause(text, maxChars = 220) {
  const s = String(text || '').trim();
  if (!s) return [];
  if (s.length <= maxChars) return [s];
  const chars = Array.from(s);
  const parts = [];
  while (chars.length) {
    if (chars.length <= maxChars) {
      const piece = chars.splice(0, chars.length).join('').trim();
      if (piece) parts.push(piece);
      break;
    }
    // Balance chunk sizes near the natural midpoint so we never leave a tiny 3-word orphan tail.
    const numChunks = Math.ceil(chars.length / maxChars);
    const ideal = Math.min(maxChars, Math.ceil(chars.length / numChunks));
    const minCut = Math.max(40, Math.floor(ideal * 0.6));
    const maxCut = Math.min(maxChars, Math.ceil(ideal * 1.25), chars.length - 40);
    let cut = -1;
    const findBest = (re) => {
      let best = -1;
      let bestDist = Infinity;
      for (let n = minCut; n <= maxCut; n += 1) {
        if (re.test(chars[n - 1])) {
          const dist = Math.abs(n - ideal);
          if (dist < bestDist) { bestDist = dist; best = n; }
        }
      }
      return best;
    };
    cut = findBest(/[;；:：]/);
    if (cut < 0) cut = findBest(/[,，]/);
    if (cut < 0) cut = findBest(/\s/);
    if (cut < 0) cut = ideal;
    const piece = chars.splice(0, cut).join('').trim();
    if (piece) parts.push(piece);
  }
  return parts;
}

/**
 * Splits a paragraph or line on real sentence boundaries without breaking numbered list
 * prefixes ("1. Audit..."), abbreviations ("e.g."), or filenames ("AGENTS.md").
 */
function splitTranslationSegments(body, { singleSentence = false, maxChars = 180 } = {}) {
  const source = String(body || '').trim();
  if (!source) return [];
  if (!singleSentence && source.length <= maxChars) return [source];

  const sentences = [];
  let start = 0;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const isSentenceEnd = ch === '。' || ch === '！' || ch === '？' || ch === '.' || ch === '!' || ch === '?';
    if (!isSentenceEnd) continue;
    let end = i + 1;
    while (end < source.length && /["”’')\]】》」』]/.test(source[end])) end += 1;
    const isCjkEnd = ch === '。' || ch === '！' || ch === '？';
    const nextWs = end < source.length && /\s/.test(source[end]);
    if (!isCjkEnd && !nextWs) continue;
    const candidate = source.slice(start, end).trim();
    if (!candidate) continue;
    if (ch === '.' && (LIST_NUM_ONLY_RE.test(candidate) || ABBREV_END_RE.test(candidate))) {
      continue;
    }
    if (!isCjkEnd) {
      let nextNonWs = end;
      while (nextNonWs < source.length && /\s/.test(source[nextNonWs])) nextNonWs += 1;
      if (nextNonWs >= source.length) {
        i = end - 1;
        continue;
      }
      if (!/[A-Z0-9\u4e00-\u9fff"“'(\[•●-]/.test(source[nextNonWs])) {
        continue;
      }
    }
    sentences.push(candidate);
    start = end;
    while (start < source.length && /\s/.test(source[start])) start += 1;
    i = start - 1;
  }
  const tail = source.slice(start).trim();
  if (tail) sentences.push(tail);
  if (!sentences.length) return splitLongClause(source, maxChars);

  if (singleSentence) {
    const out = [];
    for (const sentence of sentences) {
      out.push(...splitLongClause(sentence, Math.max(220, maxChars)));
    }
    return out;
  }

  const packed = [];
  let buf = '';
  for (const sentence of sentences) {
    for (const part of splitLongClause(sentence, maxChars)) {
      if (!buf) {
        buf = part;
      } else if (buf.length + 1 + part.length <= maxChars) {
        buf += ' ' + part;
      } else {
        packed.push(buf);
        buf = part;
      }
    }
  }
  if (buf) packed.push(buf);
  return packed;
}

/**
 * Works around opus-mt-en-zh tokenization edge cases (notably dropping "20%" -> "").
 */
function prepareOfflineTranslationInput(text, { modelId = '', target = '' } = {}) {
  let out = String(text || '');
  if (modelId === 'en' && target === 'zh') {
    out = out.replace(/(\d+(?:\.\d+)?)[ \t]*%/g, '$1 percent');
  }
  return out;
}

/**
 * Cleans up CJK spacing and punctuation glitches produced by lightweight offline MT models
 * while preserving URLs, filenames, numbers, and sentence-ending punctuation.
 */
function polishOfflineTranslationOutput(text, { source = '', target = '', modelId = '' } = {}) {
  let out = String(text || '').trim();
  if (!out) return '';
  if (modelId === 'ai') {
    out = out.replace(/^(?:译文|翻译|中文译文|Translation)\s*[:：]\s*/i, '').trim();
    const srcTrim = String(source || '').trim();
    if (!/^["“「『]/.test(srcTrim) && /^"[^"]+"$/.test(out)) {
      out = out.slice(1, -1).trim();
    }
  }
  if (target === 'zh') {
    out = out.replace(/([\u3400-\u9fff\u3000-\u303f\uff00-\uffef])[ \t]+(?=[\u3400-\u9fff\u3000-\u303f\uff00-\uffef])/gu, '$1');
    out = out.replace(/(?<=[\u3400-\u9fff])[ \t]*,[ \t]*/gu, '，');
    out = out.replace(/(?<=[A-Za-z0-9%])[ \t]*,[ \t]*(?=[\u3400-\u9fff])/gu, '，');
    out = out.replace(/(?<=[\u3400-\u9fff])[ \t]*;[ \t]*/gu, '；');
    out = out.replace(/(?<=[\u3400-\u9fff])[ \t]*:[ \t]*(?!\/\/)/gu, '：');
    out = out.replace(/(?<=[\u3400-\u9fff])[ \t]*\?[ \t]*/gu, '？');
    out = out.replace(/(?<=[\u3400-\u9fff])[ \t]*![ \t]*/gu, '！');
    out = out.replace(/[ \t]+([，。；：！？])/gu, '$1');
    out = out.replace(/[ \t]{2,}/g, ' ').trim();
    const srcTrim = String(source || '').trim();
    if (srcTrim && !/[。！？.!?：:；;”"'）)]$/.test(out)) {
      if (/[.。]$/.test(srcTrim) && !LIST_NUM_ONLY_RE.test(srcTrim)) out += '。';
      else if (/[!！]$/.test(srcTrim)) out += '！';
      else if (/[?？]$/.test(srcTrim)) out += '？';
    }
  }
  return out;
}

module.exports = {
  translatePhrase,
  brokenTranslation,
  compactNotice,
  preservesFacts,
  splitTranslationSegments,
  prepareOfflineTranslationInput,
  polishOfflineTranslationOutput
};
