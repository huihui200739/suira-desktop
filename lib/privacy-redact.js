'use strict';

/**
 * Offline sensitive-content detector for screenshot OCR bounding boxes.
 * Identifies phones, labeled names, emails, ID cards, bank cards, IPv4, API keys, and tokens.
 */

const PRIVACY_CATEGORIES = [
  { id: 'phone', label: '电话', defaultEnabled: true },
  { id: 'name', label: '姓名', defaultEnabled: false },
  { id: 'email', label: '邮箱', defaultEnabled: true },
  { id: 'id', label: '证件', defaultEnabled: true },
  { id: 'secret', label: '密钥/IP', defaultEnabled: true }
];

const NAME_PLACEHOLDER_RE = /^(?:未填写|未填|暂无|无|必填|选填|请输入|请填写|未知|匿名|保密|先生|女士|小姐|测试|管理员|用户|默认|姓名|联系人|收件人|寄件人|null|none|n\/a|unknown|admin|user|test|name)$/i;

const SENSITIVE_RULES = [
  { kind: 'api-key', category: 'secret', label: '密钥/Token', regex: /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{5,})?)\b/g },
  { kind: 'secret-kv', category: 'secret', label: '口令参数', regex: /\b(?:token|api[_-]?key|secret|password|passwd|auth)\s*[:=]\s*[^\s&;,"']{6,}/gi },
  { kind: 'email', category: 'email', label: '邮箱', regex: /[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,128}\.[A-Z]{2,12}/gi },
  { kind: 'id-card', category: 'id', label: '身份证号', regex: /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g },
  { kind: 'phone', category: 'phone', label: '手机号', regex: /(?<!\d)(?:\+?86[\s-]?)?1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}(?!\d)/g },
  { kind: 'landline', category: 'phone', label: '电话号码', regex: /(?<!\d)(?:0\d{2,3}[\s-]\d{7,8}|400[\s-]?\d{3}[\s-]?\d{4})(?!\d)/g },
  { kind: 'bank-card', category: 'id', label: '银行卡号', regex: /(?<!\d)(?:\d{4}[\s-]?){3,4}\d{3,4}(?!\d)/g },
  { kind: 'ipv4', category: 'secret', label: 'IP 地址', regex: /(?<!\d)(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}(?!\d)/g },
  {
    kind: 'name',
    category: 'name',
    label: '姓名',
    valueGroup: 1,
    regex: /(?:真实姓名|联系人|收件人|寄件人|收货人|发件人|开户人|持卡人|申请人|签收人|法定代表人|法人|户名|姓名|Full\s*Name|Contact|Name)\s*[:：]\s*((?:[\u4e00-\u9fa5]{1,4}[·•][\u4e00-\u9fa5]{1,5}|[\u4e00-\u9fa5]{2,4}?)(?=$|[\s,，;；。|\/()（）【】\d]|电话|手机|邮箱|地址|证件|身份|微信|公司|部门|职位|性别|年龄|备注)|[A-Za-z][A-Za-z.'-]{1,18}(?:\s+[A-Za-z][A-Za-z.'-]{1,18}){0,2}(?=$|[\s,，;；。|\/()（）【】]))/gi
  }
];

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function findSensitiveSpans(text, options = {}) {
  const raw = String(text || '');
  if (!raw.trim()) return [];
  const allowed = options?.categories
    ? new Set(Array.from(options.categories, (c) => String(c)))
    : null;
  const spans = [];
  for (const rule of SENSITIVE_RULES) {
    if (allowed && !allowed.has(rule.category)) continue;
    rule.regex.lastIndex = 0;
    let m;
    while ((m = rule.regex.exec(raw)) !== null) {
      let value = m[0];
      let start = m.index;
      if (rule.valueGroup && typeof m[rule.valueGroup] === 'string') {
        const sub = m[rule.valueGroup].trim();
        if (!sub) continue;
        const rel = m[0].lastIndexOf(sub);
        if (rel < 0) continue;
        start = m.index + rel;
        value = sub;
      }
      if (rule.kind === 'bank-card') {
        const digits = value.replace(/\D/g, '');
        if (digits.length < 15 || digits.length > 19) continue;
      }
      if (rule.kind === 'name') {
        if (NAME_PLACEHOLDER_RE.test(value)) continue;
      }
      spans.push({
        kind: rule.kind,
        category: rule.category,
        label: rule.label,
        start,
        end: start + value.length,
        length: raw.length
      });
    }
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const span of spans) {
    const prev = merged[merged.length - 1];
    if (prev && span.start < prev.end) {
      if (span.end > prev.end) prev.end = span.end;
    } else {
      merged.push({ ...span });
    }
  }
  return merged;
}

function spanRectFromTokens(tokens, text, spanStart, spanEnd, { requireFullCoverage = false } = {}) {
  if (!Array.isArray(tokens) || !tokens.length) return null;
  let minX = 1, minY = 1, maxX = 0, maxY = 0;
  let matched = false;
  const covered = requireFullCoverage ? new Uint8Array(Math.max(0, spanEnd - spanStart)) : null;
  for (const tok of tokens) {
    const start = Number(tok?.start);
    const end = Number(tok?.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    if (start >= spanEnd || end <= spanStart) continue;
    const tx = clamp01(tok?.x);
    const ty = clamp01(tok?.y);
    const tw = clamp01(tok?.w);
    const th = clamp01(tok?.h);
    if (tw <= 0 || th <= 0) continue;
    // Always take full intersecting token boxes (never slice proportionally inside a word box)
    // so wide/variable glyphs cannot leave edges uncovered.
    minX = Math.min(minX, tx);
    minY = Math.min(minY, ty);
    maxX = Math.max(maxX, clamp01(tx + tw));
    maxY = Math.max(maxY, clamp01(ty + th));
    matched = true;
    if (covered) {
      const ovStart = Math.max(spanStart, Math.floor(start));
      const ovEnd = Math.min(spanEnd, Math.ceil(end));
      for (let i = ovStart; i < ovEnd; i++) covered[i - spanStart] = 1;
    }
  }
  if (!matched || maxX <= minX || maxY <= minY) return null;
  if (covered) {
    for (let i = spanStart; i < spanEnd; i++) {
      if (/\s/.test(text[i])) continue;
      if (!covered[i - spanStart]) return null;
    }
  }
  return { x1: minX, y1: minY, x2: maxX, y2: maxY };
}

/**
 * Given OCR boxes [{ text, x, y, w, h, words?, symbols? }] (normalized 0..1), compute sub-rects to blur.
 * Uses exact symbol coordinates ONLY when symbols fully cover every non-whitespace character of the span;
 * otherwise uses the full union of intersecting word boxes when words fully cover the span;
 * when neither symbol nor word boxes fully cover the span, conservatively masks the full line box
 * instead of guessing horizontal offsets by character count (avoiding under-redaction).
 */
function findSensitiveBoxes(boxes, options = {}) {
  const out = [];
  for (const box of Array.isArray(boxes) ? boxes : []) {
    const text = String(box?.text || '');
    const bx = clamp01(box?.x);
    const by = clamp01(box?.y);
    const bw = clamp01(box?.w);
    const bh = clamp01(box?.h);
    if (!text.trim() || bw <= 0 || bh <= 0) continue;
    const spans = findSensitiveSpans(text, options);
    for (const span of spans) {
      const exact =
        spanRectFromTokens(box.symbols, text, span.start, span.end, { requireFullCoverage: true }) ||
        spanRectFromTokens(box.words, text, span.start, span.end, { requireFullCoverage: true });
      const target = exact || { x1: bx, y1: by, x2: clamp01(bx + bw), y2: clamp01(by + bh) };
      const spanW = target.x2 - target.x1;
      const spanH = target.y2 - target.y1;
      const padX = Math.min(0.008, Math.max(0.002, spanW * 0.04));
      const padY = Math.min(0.006, Math.max(0.002, spanH * 0.14));
      const x1 = clamp01(target.x1 - padX);
      const x2 = clamp01(target.x2 + padX);
      const y1 = clamp01(target.y1 - padY);
      const y2 = clamp01(target.y2 + padY);
      out.push({
        kind: span.kind,
        category: span.category,
        label: span.label,
        x: x1,
        y: y1,
        w: Math.max(0.005, x2 - x1),
        h: Math.max(0.005, y2 - y1)
      });
    }
  }
  return out;
}

module.exports = {
  PRIVACY_CATEGORIES,
  SENSITIVE_RULES,
  findSensitiveSpans,
  findSensitiveBoxes
};
