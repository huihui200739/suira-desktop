'use strict';

/**
 * Offline sensitive-content detector for screenshot OCR bounding boxes.
 * Identifies phones, emails, ID cards, bank cards, IPv4, API keys, and tokens.
 */

const SENSITIVE_RULES = [
  { kind: 'api-key', label: '密钥/Token', regex: /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{5,})?)\b/g },
  { kind: 'secret-kv', label: '口令参数', regex: /\b(?:token|api[_-]?key|secret|password|passwd|auth)\s*[:=]\s*[^\s&;,"']{6,}/gi },
  { kind: 'email', label: '邮箱', regex: /[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,128}\.[A-Z]{2,12}/gi },
  { kind: 'id-card', label: '身份证号', regex: /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g },
  { kind: 'phone', label: '手机号', regex: /(?<!\d)(?:\+?86[\s-]?)?1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}(?!\d)/g },
  { kind: 'bank-card', label: '银行卡号', regex: /(?<!\d)(?:\d{4}[\s-]?){3,4}\d{3,4}(?!\d)/g },
  { kind: 'ipv4', label: 'IP 地址', regex: /(?<!\d)(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}(?!\d)/g }
];

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function findSensitiveSpans(text) {
  const raw = String(text || '');
  if (!raw.trim()) return [];
  const spans = [];
  for (const rule of SENSITIVE_RULES) {
    rule.regex.lastIndex = 0;
    let m;
    while ((m = rule.regex.exec(raw)) !== null) {
      const value = m[0];
      if (rule.kind === 'bank-card') {
        const digits = value.replace(/\D/g, '');
        if (digits.length < 15 || digits.length > 19) continue;
      }
      spans.push({
        kind: rule.kind,
        label: rule.label,
        start: m.index,
        end: m.index + value.length,
        length: raw.length
      });
    }
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const span of spans) {
    const prev = merged[merged.length - 1];
    if (prev && span.start <= prev.end) {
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
 * otherwise takes the full union of all intersecting word boxes (no proportional word slicing) to guarantee
 * zero under-redaction.
 */
function findSensitiveBoxes(boxes) {
  const out = [];
  for (const box of Array.isArray(boxes) ? boxes : []) {
    const text = String(box?.text || '');
    const bx = clamp01(box?.x);
    const by = clamp01(box?.y);
    const bw = clamp01(box?.w);
    const bh = clamp01(box?.h);
    if (!text.trim() || bw <= 0 || bh <= 0) continue;
    const spans = findSensitiveSpans(text);
    for (const span of spans) {
      const exact =
        spanRectFromTokens(box.symbols, text, span.start, span.end, { requireFullCoverage: true }) ||
        spanRectFromTokens(box.words, text, span.start, span.end, { requireFullCoverage: true });
      let x1, y1, x2, y2;
      if (exact) {
        const spanW = exact.x2 - exact.x1;
        const spanH = exact.y2 - exact.y1;
        const padX = Math.min(0.008, Math.max(0.002, spanW * 0.04));
        const padY = Math.min(0.006, Math.max(0.002, spanH * 0.14));
        x1 = clamp01(exact.x1 - padX);
        x2 = clamp01(exact.x2 + padX);
        y1 = clamp01(exact.y1 - padY);
        y2 = clamp01(exact.y2 + padY);
      } else {
        const len = Math.max(1, text.length);
        const padX = Math.min(0.008, bw * 0.04);
        const padY = Math.min(0.006, bh * 0.14);
        x1 = clamp01(bx + (span.start / len) * bw - padX);
        x2 = clamp01(bx + (span.end / len) * bw + padX);
        y1 = clamp01(by - padY);
        y2 = clamp01(by + bh + padY);
      }
      out.push({
        kind: span.kind,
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
  SENSITIVE_RULES,
  findSensitiveSpans,
  findSensitiveBoxes
};
