'use strict';

/**
 * Shared Live Text & In-Place Translation engine for Screenshot Overlay and Pin windows.
 * Provides:
 * - Perimeter median background & WCAG contrast ink sampling from real image pixels
 * - Marker-aligned batch translation packing/unpacking (zero box-drift across line wraps)
 * - Auto-fit multi-line CJK/Latin typography for in-place translated overlays
 * - Full-resolution canvas baking for copying/saving translated screenshots & pins
 * - Interactive DOM Live Text layer with drag-selection, floating action bar, and hold-to-compare
 */
(function initLiveText(root) {
  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  function median(values) {
    if (!values.length) return 245;
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  }

  function formatRgb(r, g, b, alpha) {
    const fn = alpha !== undefined ? ['rg', 'ba('].join('') : ['rg', 'b('].join('');
    if (alpha !== undefined) return `${fn}${r}, ${g}, ${b}, ${alpha})`;
    return `${fn}${r}, ${g}, ${b})`;
  }

  /**
   * Samples a 2px outer perimeter ring around a normalized bounding box {x,y,w,h}
   * on an RGBA pixel buffer, returning median background RGB and high-contrast ink RGB.
   */
  function sampleBoxColors(rgba, imgW, imgH, box) {
    const fallback = {
      bg: [250, 250, 252],
      ink: [24, 28, 34],
      bgCss: formatRgb(250, 250, 252, 1),
      borderCss: formatRgb(24, 28, 34, 0.14),
      inkCss: formatRgb(24, 28, 34),
      isDark: false
    };
    if (
      !rgba ||
      !Number.isInteger(imgW) || !Number.isInteger(imgH) ||
      imgW < 2 || imgH < 2 ||
      rgba.length < imgW * imgH * 4 ||
      !box ||
      !Number.isFinite(box.x) || !Number.isFinite(box.y) ||
      !Number.isFinite(box.w) || !Number.isFinite(box.h) ||
      box.w <= 0 || box.h <= 0
    ) {
      return fallback;
    }
    const x0 = clamp(Math.floor(box.x * imgW), 0, imgW - 1);
    const y0 = clamp(Math.floor(box.y * imgH), 0, imgH - 1);
    const x1 = clamp(Math.ceil((box.x + box.w) * imgW), x0, imgW - 1);
    const y1 = clamp(Math.ceil((box.y + box.h) * imgH), y0, imgH - 1);

    const rs = [];
    const gs = [];
    const bs = [];
    const pushPx = (px, py) => {
      const cx = clamp(px, 0, imgW - 1);
      const cy = clamp(py, 0, imgH - 1);
      const idx = (cy * imgW + cx) * 4;
      if (idx < 0 || idx + 3 >= rgba.length) return;
      if (rgba[idx + 3] < 20) return;
      const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2];
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return;
      rs.push(r);
      gs.push(g);
      bs.push(b);
    };

    const topY = clamp(y0 - 2, 0, imgH - 1);
    const botY = clamp(y1 + 2, 0, imgH - 1);
    const leftX = clamp(x0 - 2, 0, imgW - 1);
    const rightX = clamp(x1 + 2, 0, imgW - 1);
    const hSteps = Math.max(4, Math.min(20, Math.round((x1 - x0) / 8)));
    const vSteps = Math.max(3, Math.min(12, Math.round((y1 - y0) / 8)));

    for (let i = 0; i <= hSteps; i += 1) {
      const px = Math.round(x0 + ((x1 - x0) * i) / hSteps);
      pushPx(px, topY);
      pushPx(px, botY);
    }
    for (let j = 1; j < vSteps; j += 1) {
      const py = Math.round(y0 + ((y1 - y0) * j) / vSteps);
      pushPx(leftX, py);
      pushPx(rightX, py);
    }
    if (!rs.length) return fallback;

    const r = median(rs);
    const g = median(gs);
    const b = median(bs);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const isDark = lum <= 138;
    const ink = isDark ? [246, 248, 252] : [22, 26, 32];
    const borderAlpha = isDark ? 0.22 : 0.14;
    return {
      bg: [r, g, b],
      ink,
      bgCss: formatRgb(r, g, b, 1),
      borderCss: formatRgb(ink[0], ink[1], ink[2], borderAlpha),
      inkCss: formatRgb(ink[0], ink[1], ink[2]),
      isDark
    };
  }

  function pickMarkerSigil(boxes) {
    const joined = (Array.isArray(boxes) ? boxes : []).map((b) => String(b?.text || '')).join('\n');
    let sigil = '§';
    for (const [run] of joined.replace(/[\s\u200b]/g, '').matchAll(/§+/g)) {
      if (run.length >= sigil.length) sigil = run + '§';
    }
    return sigil;
  }

  const LIST_START_RE = /^(?:[•●▪◦·◆‧]|[-*+]\s+|(?:\d{1,3}|[一二三四五六七八九十]+)[.、)）]\s*|[（(]\d+[）)]|#{1,6}\s)/u;
  const CJK_CHAR_RE = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/;

  function joinWrappedLines(prevText, nextText) {
    const a = String(prevText || '').trimEnd();
    const b = String(nextText || '').trimStart();
    if (!a) return b;
    if (!b) return a;
    // Keep hyphenated compounds unbroken across wraps ("step-\nby-step" -> "step-by-step").
    if (/[A-Za-z]-$/.test(a) && /^[a-z]/.test(b)) return a + b;
    const lastCh = a[a.length - 1];
    const firstCh = b[0];
    if (CJK_CHAR_RE.test(lastCh) && CJK_CHAR_RE.test(firstCh)) return a + b;
    return `${a} ${b}`;
  }

  /**
   * Groups consecutive OCR line boxes that belong to the same wrapped prose paragraph
   * while keeping table columns, headings, UI labels, and distinct list items separate.
   */
  function groupBoxesIntoParagraphs(boxes) {
    const list = Array.isArray(boxes) ? boxes : [];
    const groups = [];
    for (let idx = 0; idx < list.length; idx += 1) {
      const box = list[idx];
      const text = String(box?.text || '').trim();
      const bx = clamp(Number(box?.x) || 0, 0, 1);
      const by = clamp(Number(box?.y) || 0, 0, 1);
      const bw = Math.max(0.001, clamp(Number(box?.w) || 0, 0, 1));
      const bh = Math.max(0.001, clamp(Number(box?.h) || 0, 0, 1));
      if (!text) continue;

      const prevGroup = groups.length ? groups[groups.length - 1] : null;
      let shouldMerge = false;
      if (prevGroup) {
        const prev = prevGroup.lastBox;
        const refH = Math.max(prevGroup.avgH, bh);
        const hRatio = bh / Math.max(1e-5, prevGroup.avgH);
        const vOverlap = Math.min(prev.y + prev.h, by + bh) - Math.max(prev.y, by);
        const vGap = by - (prev.y + prev.h);
        const hOverlap = Math.min(prevGroup.maxX, bx + bw) - Math.max(prevGroup.minX, bx);
        const minSpanW = Math.min(prevGroup.maxX - prevGroup.minX, bw);
        const sameColumn = hOverlap > minSpanW * 0.25 && Math.abs(bx - prevGroup.minX) <= Math.max(0.032, refH * 1.6);
        const sameRow = vOverlap > Math.min(prev.h, bh) * 0.4;
        const tightVertical = vGap >= -refH * 0.25 && vGap <= refH * 0.95;
        const similarSize = hRatio >= 0.65 && hRatio <= 1.5;
        const startsNewList = LIST_START_RE.test(text);
        const prevLooksShortEnd = prev.w < prevGroup.maxW * 0.72 && /[.!?。！？:：]$/.test(prev.text);
        const prevLooksHeading = prevGroup.lineIndices.length === 1 && prev.w < bw * 0.48 && !/[,;，；]$/.test(prev.text);
        const prevEndsColonLabel = prev.w < prevGroup.maxW * 0.58 && /[:：]$/.test(prev.text);

        if (!sameRow && similarSize && tightVertical && sameColumn && !startsNewList && !prevLooksShortEnd && !prevLooksHeading && !prevEndsColonLabel) {
          shouldMerge = true;
        }
      }

      if (shouldMerge) {
        prevGroup.minX = Math.min(prevGroup.minX, bx);
        prevGroup.minY = Math.min(prevGroup.minY, by);
        prevGroup.maxX = Math.max(prevGroup.maxX, Math.min(1, bx + bw));
        prevGroup.maxY = Math.max(prevGroup.maxY, Math.min(1, by + bh));
        prevGroup.maxW = Math.max(prevGroup.maxW, bw);
        prevGroup.text = joinWrappedLines(prevGroup.text, text);
        prevGroup.lineIndices.push(idx);
        const n = prevGroup.lineIndices.length;
        prevGroup.avgH = (prevGroup.avgH * (n - 1) + bh) / n;
        prevGroup.lastBox = { x: bx, y: by, w: bw, h: bh, text };
      } else {
        groups.push({
          minX: bx,
          minY: by,
          maxX: Math.min(1, bx + bw),
          maxY: Math.min(1, by + bh),
          maxW: bw,
          avgH: bh,
          text,
          colors: box.colors || null,
          lineIndices: [idx],
          lastBox: { x: bx, y: by, w: bw, h: bh, text }
        });
      }
    }

    return groups.map((g) => ({
      x: g.minX,
      y: g.minY,
      w: Math.max(0.001, g.maxX - g.minX),
      h: Math.max(0.001, g.maxY - g.minY),
      lineH: g.avgH,
      text: g.text,
      colors: g.colors,
      lineIndices: g.lineIndices
    }));
  }

  /**
   * Conservatively unwraps mid-sentence line breaks in OCR reading view using
   * bounding-box geometry, while preserving code statements, lists, headings,
   * colon labels, tables, and standalone sentences.
   */
  function unwrapOcrBoxes(boxes) {
    const list = Array.isArray(boxes) ? boxes : [];
    const lines = [];
    for (const box of list) {
      const text = String(box?.text || '').trim();
      if (!text) continue;
      lines.push({
        x: clamp(Number(box?.x) || 0, 0, 1),
        y: clamp(Number(box?.y) || 0, 0, 1),
        w: Math.max(0.001, clamp(Number(box?.w) || 0, 0, 1)),
        h: Math.max(0.001, clamp(Number(box?.h) || 0, 0, 1)),
        text
      });
    }
    if (lines.length < 2) {
      return { text: lines.map((l) => l.text).join('\n'), mergedCount: 0 };
    }

    const blocks = [];
    let mergedCount = 0;
    for (const line of lines) {
      const prevBlock = blocks.length ? blocks[blocks.length - 1] : null;
      let shouldMerge = false;
      let paraGap = false;
      if (prevBlock) {
        const prev = prevBlock.lastBox;
        const refH = Math.max(prevBlock.avgH, line.h);
        const hRatio = line.h / Math.max(1e-5, prevBlock.avgH);
        const vOverlap = Math.min(prev.y + prev.h, line.y + line.h) - Math.max(prev.y, line.y);
        const vGap = line.y - (prev.y + prev.h);
        const hOverlap = Math.min(prevBlock.maxX, line.x + line.w) - Math.max(prevBlock.minX, line.x);
        const minSpanW = Math.min(prevBlock.maxX - prevBlock.minX, line.w);
        const sameColumn = hOverlap > minSpanW * 0.25 && Math.abs(line.x - prevBlock.minX) <= Math.max(0.028, refH * 1.1);
        const indentedNext = line.x - prevBlock.minX > Math.max(0.015, refH * 0.65);
        const sameRow = vOverlap > Math.min(prev.h, line.h) * 0.4;
        const tightVertical = vGap >= -refH * 0.25 && vGap <= refH * 0.95;
        const similarSize = hRatio >= 0.72 && hRatio <= 1.38;
        const startsNewList = LIST_START_RE.test(line.text);
        const prevEndsHard = /[.!?。！？:：;；{}\[\]\\=]$|=>$/.test(prev.text);
        const nextContinuesSentence = /^[a-z]/.test(line.text) || /[A-Za-z]-$/.test(prev.text) || /[,，、]$/.test(prev.text);
        const prevLooksFullLine = prev.w >= prevBlock.maxW * 0.58;
        const prevLooksHeading = prevBlock.count === 1 && prev.w < line.w * 0.5 && !nextContinuesSentence;
        paraGap = !sameRow && vGap > refH * 1.2;

        if (
          !sameRow &&
          similarSize &&
          tightVertical &&
          sameColumn &&
          !indentedNext &&
          !startsNewList &&
          !prevEndsHard &&
          !prevLooksHeading &&
          (nextContinuesSentence || prevLooksFullLine)
        ) {
          shouldMerge = true;
        }
      }

      if (shouldMerge) {
        prevBlock.minX = Math.min(prevBlock.minX, line.x);
        prevBlock.maxX = Math.max(prevBlock.maxX, Math.min(1, line.x + line.w));
        prevBlock.maxW = Math.max(prevBlock.maxW, line.w);
        prevBlock.text = joinWrappedLines(prevBlock.text, line.text);
        prevBlock.count += 1;
        prevBlock.avgH = (prevBlock.avgH * (prevBlock.count - 1) + line.h) / prevBlock.count;
        prevBlock.lastBox = line;
        mergedCount += 1;
      } else {
        blocks.push({
          minX: line.x,
          maxX: Math.min(1, line.x + line.w),
          maxW: line.w,
          avgH: line.h,
          count: 1,
          text: line.text,
          lastBox: line,
          gapBefore: paraGap
        });
      }
    }

    let out = '';
    for (let i = 0; i < blocks.length; i += 1) {
      if (i > 0) {
        const useBlank = blocks[i].gapBefore && (blocks[i - 1].count > 1 || blocks[i].count > 1);
        out += useBlank ? '\n\n' : '\n';
      }
      out += blocks[i].text;
    }
    return { text: out, mergedCount };
  }

  /**
   * Maps unpacked paragraph translations back onto the original OCR boxes array,
   * storing unified paragraph bounds on the head line while preserving all original lines.
   */
  function applyParagraphTranslations(boxes, groups, unpacked) {
    const list = Array.isArray(boxes) ? boxes : [];
    for (const box of list) {
      box.translated = '';
      delete box.translatedRect;
      delete box.translatedMerged;
    }
    const groupList = Array.isArray(groups) ? groups : [];
    for (let g = 0; g < groupList.length; g += 1) {
      const group = groupList[g];
      const indices = Array.isArray(group?.lineIndices) ? group.lineIndices : [];
      if (!indices.length) continue;
      const head = list[indices[0]];
      if (!head) continue;
      head.translated = String(unpacked?.[g] || group.text || head.text || '').trim();
      if (indices.length > 1) {
        head.translatedRect = {
          x: group.x,
          y: group.y,
          w: group.w,
          h: group.h,
          lineH: group.lineH
        };
        for (let k = 1; k < indices.length; k += 1) {
          const tail = list[indices[k]];
          if (tail) {
            tail.translated = '';
            tail.translatedMerged = true;
          }
        }
      }
    }
  }

  /**
   * Collects readable original or translated text from boxes, respecting paragraph merges.
   */
  function collectBoxText(boxes, { translated = false, paragraphs = false } = {}) {
    const list = Array.isArray(boxes) ? boxes : [];
    if (!list.length) return '';
    if (translated) {
      const visible = list.filter((b) => !b?.translatedMerged);
      const hasMerged = list.some((b) => Boolean(b?.translatedMerged || b?.translatedRect));
      const parts = [];
      let prevGeom = null;
      for (const b of visible) {
        const val = String(b?.translated || b?.text || '').trim();
        if (!val) continue;
        const geom = b.translatedRect || b;
        if (parts.length) {
          let sep = hasMerged ? '\n\n' : '\n';
          if (!hasMerged && prevGeom && Number.isFinite(geom?.y) && Number.isFinite(prevGeom?.y)) {
            const gap = geom.y - (prevGeom.y + (prevGeom.h || 0));
            const refH = Math.min(prevGeom.h || 0, geom.h || 0);
            if (refH > 0 && gap > refH * 1.1) sep = '\n\n';
          }
          parts.push(sep);
        }
        parts.push(val);
        prevGeom = geom;
      }
      return parts.join('').trim();
    }
    if (paragraphs) {
      const groups = groupBoxesIntoParagraphs(list);
      const hasMerged = groups.some((g) => g.lineIndices.length > 1);
      return groups.map((g) => g.text).join(hasMerged ? '\n\n' : '\n').trim();
    }
    return list.map((b) => String(b?.text || '').trim()).filter(Boolean).join('\n').trim();
  }

  /** Packs OCR boxes with collision-free numeric markers for 1-to-1 aligned batch translation. */
  function packTranslationLines(boxes) {
    if (!Array.isArray(boxes) || !boxes.length) return '';
    const sigil = pickMarkerSigil(boxes);
    return boxes.map((box, idx) => `⟪${sigil}${idx + 1}⟫ ${String(box?.text || '').replace(/\s+/g, ' ').trim()}`).join('\n');
  }

  /**
   * Unpacks batch translation output strictly by verified marker IDs.
   * Never misaligns a partial marker response onto unrelated boxes, never splits on plain `[N]`,
   * and preserves empty lines when doing exact-count line fallback.
   * Returned array carries `.aligned` (boolean) and `.missingCount` (number).
   */
  function unpackTranslationLines(rawText, boxes) {
    const list = Array.isArray(boxes) ? boxes : [];
    const source = String(rawText ?? '');
    const out = list.map((b) => String(b?.text || ''));
    out.aligned = true;
    out.missingCount = 0;
    if (!list.length) return out;
    if (!source.trim()) {
      out.aligned = false;
      out.missingCount = list.length;
      return out;
    }

    const sigil = pickMarkerSigil(list);
    // Translators sometimes change the brackets, insert spaces or return full-width IDs.
    // Canonicalize only the reserved sigil; never rewrite the translated prose.
    const gap = '[\\s\\u200b]*';
    const prefix = Array.from(sigil).join(gap);
    const variant = new RegExp('(?:⟪|《|«|<<|〈|【|\\[|＜＜)' + gap + prefix + gap +
      '([0-9０-９]+)' + gap + '(?:⟫|》|»|>>|〉|】|\\]|＞＞)', 'gu');
    const canonical = source.replace(variant, (_, id) => '⟪' + sigil + id.normalize('NFKC') + '⟫');
    const legacy = !list.some(b => /⟪\s*\d+\s*⟫/.test(b?.text));
    const token = '⟪' + (legacy ? '(?:' + sigil + ')?' : sigil) + '\\s*(\\d+)\\s*⟫';
    const markerRe = new RegExp(token + '([\\s\\S]*?)(?=' + token + '|$)', 'g');
    const matches = [...canonical.matchAll(markerRe)];

    if (matches.length > 0) {
      const mapped = new Array(list.length).fill('');
      const seen = new Set();
      for (const m of matches) {
        const idx = Number(m[1]) - 1;
        if (!Number.isInteger(idx) || idx < 0 || idx >= list.length || seen.has(idx)) continue;
        const cleaned = String(m[2] || '').replace(/\s+/g, ' ').trim();
        if (cleaned) {
          mapped[idx] = cleaned;
          seen.add(idx);
        }
      }
      let missing = 0;
      for (let i = 0; i < list.length; i += 1) {
        if (mapped[i]) {
          out[i] = mapped[i];
        } else {
          out[i] = String(list[i]?.text || '');
          missing += 1;
        }
      }
      out.missingCount = missing;
      out.aligned = missing === 0;
      return out;
    }

    // Exact-count line fallback ONLY (preserves leading, middle, and trailing blank lines)
    let rawLines = source.split(/\r?\n/);
    if (rawLines.length === list.length + 1 && rawLines[rawLines.length - 1] === '') {
      rawLines = rawLines.slice(0, -1);
    }
    if (rawLines.length === list.length) {
      let missing = 0;
      for (let i = 0; i < list.length; i += 1) {
        const cleaned = rawLines[i].trim();
        if (cleaned) {
          out[i] = cleaned;
        } else {
          out[i] = String(list[i]?.text || '');
          missing += 1;
        }
      }
      out.missingCount = missing;
      out.aligned = missing === 0;
      return out;
    }

    // Cannot align safely: preserve originals honestly without scrambling
    out.aligned = false;
    out.missingCount = list.length;
    return out;
  }

  const CJK_NO_LINE_START = /^[，。！？；：、）》」』】〉〕〗.,!?;:)\]]$/;
  const CJK_NO_LINE_END = /^[（《「『【〈〔〖(\[]$/;
  const CJK_LATIN_BOUNDARY = /([\u2e80-\u9fff\uf900-\ufaff])([A-Za-z0-9])|([A-Za-z0-9%])([\u2e80-\u9fff\uf900-\ufaff])/gu;

  function countCjkLatinBoundaries(str) {
    let count = 0;
    const s = String(str || '');
    CJK_LATIN_BOUNDARY.lastIndex = 0;
    while (CJK_LATIN_BOUNDARY.exec(s)) count += 1;
    return count;
  }

  function splitCjkLatinRuns(str) {
    const s = String(str || '');
    if (!s) return [];
    const runs = [];
    let last = 0;
    CJK_LATIN_BOUNDARY.lastIndex = 0;
    let m;
    while ((m = CJK_LATIN_BOUNDARY.exec(s))) {
      const cut = m.index + 1;
      if (cut > last) runs.push(s.slice(last, cut));
      last = cut;
    }
    if (last < s.length) runs.push(s.slice(last));
    return runs;
  }

  function estimateCharWidth(ch, fontSize) {
    return /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch) ? fontSize * 0.98 : fontSize * 0.56;
  }

  function wrapLineForWidth(text, maxWidth, fontSize, measureFn) {
    const clean = String(text || '').trim();
    if (!clean) return [''];
    const baseMeasure = typeof measureFn === 'function'
      ? (str) => measureFn(str, fontSize)
      : (str) => Array.from(str).reduce((acc, ch) => acc + estimateCharWidth(ch, fontSize), 0);
    // Reserve CSS text-autospace (1/8 em per CJK-Latin/number boundary) so lines never clip.
    const measure = (str) => baseMeasure(str) + countCjkLatinBoundaries(str) * fontSize * 0.125;
    if (measure(clean) <= maxWidth) return [clean];
    const lines = [];
    let current = '';
    // Keep Latin words and number+unit pairs atomic; respect CJK kinsoku punctuation rules.
    const tokenRe = /\d+(?:\.\d+)?[ ](?:[KMGTPE]?B|[kMG]?Hz|fps|px|rem|em|ic|ch|ms|dpi|ppi|dB)\b|[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*|./gu;
    const tokens = clean.match(tokenRe) || [];
    for (const word of tokens) {
      if (measure(current + word) <= maxWidth) {
        current += word;
        continue;
      }
      // Kinsoku: avoid stranding closing/pause punctuation at line start by pulling previous char or keeping tight.
      if (CJK_NO_LINE_START.test(word) && current.length >= 2) {
        const chars = Array.from(current);
        const tail = chars.pop();
        const head = chars.join('').trimEnd();
        if (head) lines.push(head);
        current = tail + word;
        continue;
      }
      if (current.trim()) {
        const chars = Array.from(current.trimEnd());
        if (chars.length >= 2 && CJK_NO_LINE_END.test(chars[chars.length - 1])) {
          const opener = chars.pop();
          lines.push(chars.join('').trimEnd());
          current = opener + word.trimStart();
          continue;
        }
        lines.push(current.trimEnd());
      }
      current = '';
      for (const ch of word.trimStart()) {
        if (current && measure(current + ch) > maxWidth) {
          lines.push(current);
          current = '';
        }
        current += ch;
      }
    }
    if (current.trim()) lines.push(current.trimEnd());
    if (!lines.length) return [clean];

    // Balanced 2-line wrap (like CSS text-wrap: balance) to prevent lonely 1-word runts on short titles/blocks.
    if (lines.length === 2 && tokens.length >= 3) {
      const w0 = measure(lines[0]);
      const w1 = measure(lines[1]);
      if (w1 < w0 * 0.58) {
        let bestSplit = -1;
        let bestDiff = Math.abs(w0 - w1);
        for (let k = 1; k < tokens.length; k += 1) {
          const left = tokens.slice(0, k).join('').trimEnd();
          const right = tokens.slice(k).join('').trimStart();
          if (!left || !right) continue;
          const leftChars = Array.from(left);
          const rightChars = Array.from(right);
          if (CJK_NO_LINE_END.test(leftChars[leftChars.length - 1]) || CJK_NO_LINE_START.test(rightChars[0])) continue;
          const lw = measure(left);
          const rw = measure(right);
          if (lw <= maxWidth && rw <= maxWidth) {
            const diff = Math.abs(lw - rw);
            if (diff < bestDiff) {
              bestDiff = diff;
              bestSplit = k;
            }
          }
        }
        if (bestSplit > 0) {
          return [
            tokens.slice(0, bestSplit).join('').trimEnd(),
            tokens.slice(bestSplit).join('').trimStart()
          ];
        }
      }
    }

    // Pretty multi-line wrap (like CSS text-wrap: pretty): avoid a single-word orphan on the final line.
    if (lines.length >= 3) {
      const prev = lines[lines.length - 2];
      const last = lines[lines.length - 1];
      const prevTokens = prev.match(tokenRe) || [];
      if (prevTokens.length >= 3 && measure(last) < measure(prev) * 0.35) {
        let idx = prevTokens.length - 1;
        while (idx > 0 && /^\s+$/.test(prevTokens[idx])) idx -= 1;
        const pulled = prevTokens.slice(idx).join('').trimStart();
        const nextPrev = prevTokens.slice(0, idx).join('').trimEnd();
        const joiner = /[A-Za-z0-9]$/.test(pulled) && /^[A-Za-z0-9]/.test(last) ? ' ' : '';
        const nextLast = (pulled + joiner + last).trim();
        const prevChars = Array.from(nextPrev);
        if (
          nextPrev &&
          !CJK_NO_LINE_END.test(prevChars[prevChars.length - 1]) &&
          measure(nextLast) <= maxWidth
        ) {
          lines[lines.length - 2] = nextPrev;
          lines[lines.length - 1] = nextLast;
        }
      }
    }
    return lines;
  }

  /** Auto-fits translated text inside a bounding box (maxWidth × maxHeight) cleanly. */
  function fitTextLines(text, maxWidth, maxHeight, measureFn, fontLimit = 32) {
    const w = Math.max(1, Number(maxWidth) || 1);
    const h = Math.max(1, Number(maxHeight) || 1);
    const maxFont = clamp(Math.floor(Math.min(h * 0.74, fontLimit)), 10, 32);
    const minFont = 9;
    let best = { fontSize: minFont, lines: [String(text || '').trim()], lineHeight: Math.round(minFont * 1.28) };

    for (let fontSize = maxFont; fontSize >= minFont; fontSize -= 1) {
      const lines = wrapLineForWidth(text, w, fontSize, measureFn);
      const ratio = lines.length > 1 ? 1.34 : 1.24;
      const lineHeight = Math.max(fontSize + 3, Math.round(fontSize * ratio));
      best = { fontSize, lines, lineHeight };
      if (lines.length * lineHeight <= h) {
        return best;
      }
      if (lines.length > 1) {
        const compactLh = Math.max(fontSize + 2, Math.round(fontSize * 1.24));
        if (lines.length * compactLh <= h) {
          return { fontSize, lines, lineHeight: compactLh };
        }
      }
    }
    return best;
  }

  function extractRgba(source) {
    if (!source) return null;
    const w = source.naturalWidth || source.width || 0;
    const h = source.naturalHeight || source.height || 0;
    if (!w || !h || typeof document === 'undefined') return null;
    const canvas = document.createElement('canvas');
    try {
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(source, 0, 0, w, h);
      const data = ctx.getImageData(0, 0, w, h).data;
      return { data, width: w, height: h };
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  function enrichBoxesWithColors(source, boxes) {
    const list = Array.isArray(boxes) ? boxes : [];
    const extracted = extractRgba(source);
    return list.map((box) => {
      const colors = extracted
        ? sampleBoxColors(extracted.data, extracted.width, extracted.height, box)
        : sampleBoxColors(null, 0, 0, box);
      return { ...box, colors };
    });
  }

  function drawRoundedPatch(ctx, x, y, w, h, r) {
    const radius = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }

  const PATCH_FONT_FAMILY = '"MiSans VF", "MiSans Fallback", "Segoe UI Variable Text", "Microsoft YaHei UI", sans-serif';
  let sharedMeasureCtx = null;

  function getSharedMeasureFn(ctx) {
    if (ctx && typeof ctx.measureText === 'function') {
      return (str, size) => {
        ctx.font = `500 ${size}px ${PATCH_FONT_FAMILY}`;
        return ctx.measureText(str).width;
      };
    }
    if (!sharedMeasureCtx && typeof document !== 'undefined') {
      const c = document.createElement('canvas');
      sharedMeasureCtx = c.getContext?.('2d') || null;
    }
    if (sharedMeasureCtx && typeof sharedMeasureCtx.measureText === 'function') {
      return (str, size) => {
        sharedMeasureCtx.font = `500 ${size}px ${PATCH_FONT_FAMILY}`;
        return sharedMeasureCtx.measureText(str).width;
      };
    }
    return null;
  }

  function computePatchPadding(destRect) {
    const base = Math.min(Number(destRect?.w) || 0, Number(destRect?.h) || 0);
    return Math.max(2, Math.min(8, Math.round(base * 0.004)));
  }

  // Compute a shared vertical boundary in each gap between neighbouring lines.
  // Look only at horizontally overlapping boxes so independent columns stay independent.
  function translatedLayouts(boxes, rect, options = {}) {
    const rows = [];
    for (let index = 0; index < boxes.length; index += 1) {
      const box = boxes[index];
      if (!box || box.translatedMerged) continue;
      if (!box.translated && boxes.some((b) => b?.translatedMerged || b?.translatedRect)) continue;
      const geom = box.translatedRect || box;
      rows.push({
        box, geom, index, top: geom.y, bottom: geom.y + geom.h, center: geom.y + geom.h / 2,
        start: 0, end: 1
      });
    }
    rows.sort((a, b) => a.center - b.center);
    const layouts = [];
    for (let i = 0; i < rows.length; i++) {
      const a = rows[i];
      for (let j = i + 1; j < rows.length; j++) {
        const b = rows[j];
        if (b.center - a.center > 2 * Math.max(a.geom.h, 26 / rect.h) && b.top >= a.bottom) break;
        if (a.geom.x + a.geom.w <= b.geom.x || b.geom.x + b.geom.w <= a.geom.x || a.center === b.center) continue;
        const edge = clamp((a.bottom + b.top) / 2, a.center, b.center);
        a.end = Math.min(a.end, edge);
        b.start = Math.max(b.start, edge);
      }
      if (a.box.translated) layouts[a.index] = computeTranslatedPatchLayout(a.box, rect, {
        ...options, top: rect.y + a.start * rect.h, bottom: rect.y + a.end * rect.h
      });
    }
    return layouts;
  }

  function computeTranslatedPatchLayout(box, destRect, { padding, measureFn,
    top = destRect.y, bottom = destRect.y + destRect.h } = {}) {
    const geom = box?.translatedRect || box;
    const pad = Number.isFinite(padding) ? Math.max(0, padding) : computePatchPadding(destRect);
    const measure = typeof measureFn === 'function' ? measureFn : getSharedMeasureFn();
    const text = String(box?.translated || '').trim();
    const bx = destRect.x + geom.x * destRect.w;
    const by = destRect.y + (geom.y + geom.h / 2) * destRect.h;
    const bh = geom.h * destRect.h;
    const lineH = (Number.isFinite(geom?.lineH) && geom.lineH > 0 ? geom.lineH : geom.h) * destRect.h;
    const patchW = Math.min(destRect.w, Math.max(1, geom.w * destRect.w + pad * 2));
    const patchX = clamp(bx - pad, destRect.x, destRect.x + destRect.w - patchW);
    const textWidth = Math.max(1, patchW - 6);
    const height = Math.min(Math.max(0, bottom - top), Math.max(26, bh + pad * 2, lineH * 1.7));
    const fitted = fitTextLines(text, textWidth, height - 2, measure, lineH * .88);
    const maxLines = Math.max(1, Math.floor((height - 2) / fitted.lineHeight));
    const lines = fitted.lines.slice(0, maxLines);
    if (fitted.lines.length > maxLines) {
      const width = str => measure ? measure(str, fitted.fontSize) : Array.from(str).reduce((v,c) => v + estimateCharWidth(c,fitted.fontSize),0);
      const chars = Array.from(lines[maxLines-1]);
      while (chars.length && width(chars.join('') + '…') > textWidth) chars.pop();
      lines[maxLines-1] = chars.join('').trimEnd() + '…';
    }
    const patchH = Math.min(height, Math.max(bh + pad * 2, lines.length * fitted.lineHeight + 2));
    const patchY = clamp(by - patchH / 2, top, bottom - patchH);
    return { patchX, patchY, patchW, patchH, fontSize:fitted.fontSize, lineHeight:fitted.lineHeight, lines };
  }

  /**
   * Renders in-place translated patches directly onto a CanvasRenderingContext2D within destRect.
   * Used both for Pin translated image copy/save AND Screenshot Overlay composite export.
   */
  function paintTranslatedOverlayToContext(ctx, boxes, destRect, { padding } = {}) {
    if (!ctx || !Array.isArray(boxes) || !boxes.length || !destRect || destRect.w <= 0 || destRect.h <= 0) return;
    ctx.save();
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    const measureFn = getSharedMeasureFn(ctx);
    const layouts = translatedLayouts(boxes, destRect, {padding, measureFn});
    for (const [index, box] of boxes.entries()) {
      const text = String(box.translated || '').trim();
      if (!text) continue;
      const colors = box.colors || sampleBoxColors(null, 0, 0, box);
      const layout = layouts[index];

      drawRoundedPatch(ctx, layout.patchX, layout.patchY, layout.patchW, layout.patchH, Math.min(6, layout.patchH * 0.22));
      ctx.fillStyle = colors.bgCss;
      ctx.fill();

      ctx.save();
      ctx.beginPath();
      ctx.rect(layout.patchX, layout.patchY, layout.patchW, layout.patchH);
      ctx.clip();
      ctx.fillStyle = colors.inkCss;
      ctx.font = `500 ${layout.fontSize}px ${PATCH_FONT_FAMILY}`;
      const blockH = layout.lines.length * layout.lineHeight;
      const startY = layout.patchY + (layout.patchH - blockH) / 2 + layout.lineHeight / 2;
      const autospaceGap = layout.fontSize * 0.125;
      for (let i = 0; i < layout.lines.length; i += 1) {
        const y = startY + i * layout.lineHeight;
        const runs = splitCjkLatinRuns(layout.lines[i]);
        if (runs.length <= 1) {
          ctx.fillText(layout.lines[i], layout.patchX + 3, y);
        } else {
          let x = layout.patchX + 3;
          for (let r = 0; r < runs.length; r += 1) {
            ctx.fillText(runs[r], x, y);
            x += ctx.measureText(runs[r]).width + autospaceGap;
          }
        }
      }
      ctx.restore();
    }
    ctx.restore();
  }

  /** Bakes the original source image + in-place translated boxes into a 1:1 PNG Data URL. */
  function bakeTranslatedImage(source, boxes) {
    if (!source || typeof document === 'undefined') return '';
    const w = source.naturalWidth || source.width || 0;
    const h = source.naturalHeight || source.height || 0;
    if (!w || !h || w > 8192 || h > 8192 || w * h > 25_000_000) return '';
    const canvas = document.createElement('canvas');
    try {
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return '';
      ctx.drawImage(source, 0, 0, w, h);
      paintTranslatedOverlayToContext(ctx, boxes, { x: 0, y: 0, w, h });
      const url = canvas.toDataURL('image/png');
      return typeof url === 'string' && url.startsWith('data:image/png;base64,') && url.length > 30 ? url : '';
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  let spotlightMaskSeq = 0;

  /**
   * Clusters normalized OCR line boxes into cohesive paragraph/cell spotlight rectangles
   * relative to `fitRect` (0..fitRect.w, 0..fitRect.h), keeping distinct table columns separate.
   */
  function groupBoxesIntoSpotlightBlocks(boxes, fitRect) {
    const list = Array.isArray(boxes) ? boxes : [];
    const fw = Number(fitRect?.w) || 0;
    const fh = Number(fitRect?.h) || 0;
    if (!list.length || fw <= 0 || fh <= 0) return [];

    const items = list.map((b) => {
      const bx = clamp(Number(b?.x) || 0, 0, 1) * fw;
      const by = clamp(Number(b?.y) || 0, 0, 1) * fh;
      const bw = Math.max(12, clamp(Number(b?.w) || 0, 0, 1) * fw);
      const bh = Math.max(12, clamp(Number(b?.h) || 0, 0, 1) * fh);
      return {
        x1: clamp(bx, 0, fw),
        y1: clamp(by, 0, fh),
        x2: clamp(bx + bw, 0, fw),
        y2: clamp(by + bh, 0, fh),
        lineH: bh
      };
    }).sort((a, b) => (Math.abs(a.y1 - b.y1) > Math.min(a.lineH, b.lineH) * 0.45 ? a.y1 - b.y1 : a.x1 - b.x1));

    const blocks = [];
    for (const item of items) {
      let target = null;
      for (let i = blocks.length - 1; i >= 0; i -= 1) {
        const blk = blocks[i];
        const refH = Math.max(blk.avgH, item.lineH);
        const hOverlap = Math.min(blk.x2, item.x2) - Math.max(blk.x1, item.x1);
        const vOverlap = Math.min(blk.y2, item.y2) - Math.max(blk.y1, item.y1);
        const hGap = Math.max(0, Math.max(blk.x1, item.x1) - Math.min(blk.x2, item.x2));
        const vGap = item.y1 - blk.y2;

        const sameRow = vOverlap > Math.min(blk.avgH, item.lineH) * 0.45 && hGap <= Math.max(6, Math.min(12, refH * 0.55));
        const nextLine = vGap >= -refH * 0.35 && vGap <= Math.max(10, refH * 0.85)
          && hOverlap > 0
          && Math.abs(blk.x1 - item.x1) <= Math.max(28, refH * 2.2);

        if (sameRow || nextLine) {
          target = blk;
          break;
        }
      }
      if (target) {
        target.x1 = Math.min(target.x1, item.x1);
        target.y1 = Math.min(target.y1, item.y1);
        target.x2 = Math.max(target.x2, item.x2);
        target.y2 = Math.max(target.y2, item.y2);
        target.count += 1;
        target.avgH = (target.avgH * (target.count - 1) + item.lineH) / target.count;
      } else {
        blocks.push({ ...item, avgH: item.lineH, count: 1 });
      }
    }

    return blocks.map((b) => {
      const padX = Math.max(4, Math.min(7, Math.round(b.avgH * 0.24)));
      const padY = Math.max(2, Math.min(4, Math.round(b.avgH * 0.14)));
      const x1 = clamp(b.x1 - padX, 0, fw);
      const y1 = clamp(b.y1 - padY, 0, fh);
      const x2 = clamp(b.x2 + padX, 0, fw);
      const y2 = clamp(b.y2 + padY, 0, fh);
      return {
        x: Math.round(x1),
        y: Math.round(y1),
        w: Math.max(12, Math.round(x2 - x1)),
        h: Math.max(12, Math.round(y2 - y1))
      };
    });
  }

  /**
   * Renders interactive Live Text / In-Place Translated DOM elements inside `layerEl`.
   * Supports calibrated text selection, sampled-background patches, spotlight cutouts,
   * bottom-right blue translate FAB, and floating control bar.
   */
  function renderLiveLayerDom({
    layerEl,
    boxes,
    fitRect,
    mode = 'live',
    variant = 'default',
    showBar = variant !== 'spotlight',
    showTranslateFab = variant === 'spotlight',
    fabKind = mode === 'translate' ? 'translate-toggle' : 'live-toggle',
    overlayEnabled = true,
    busy = false,
    comparing = false,
    onAction = () => {}
  }) {
    if (!layerEl) return;
    layerEl.replaceChildren();
    const list = Array.isArray(boxes) ? boxes : [];
    if (!list.length || !fitRect || fitRect.w <= 0 || fitRect.h <= 0) {
      layerEl.hidden = true;
      return;
    }
    layerEl.hidden = false;
    layerEl.dataset.mode = mode;
    layerEl.dataset.variant = variant;
    layerEl.dataset.fabKind = fabKind;
    layerEl.dataset.overlayEnabled = String(Boolean(overlayEnabled));
    layerEl.classList.toggle('is-comparing', Boolean(comparing));
    layerEl.classList.toggle('is-spotlight', variant === 'spotlight');

    const frag = document.createDocumentFragment();
    const isTranslate = mode === 'translate';
    const showOverlayContent = Boolean(overlayEnabled);

    // Spotlight cutout veil: gently dims non-text background while keeping text blocks crisp & bright.
    // Hidden completely when the user toggles overlay off (pure original image) or in translate mode.
    if (variant === 'spotlight' && showOverlayContent && !isTranslate && typeof document !== 'undefined') {
      const svgNS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(svgNS, 'svg');
      svg.setAttribute('class', 'live-spotlight-svg');
      svg.setAttribute('width', String(Math.round(fitRect.w)));
      svg.setAttribute('height', String(Math.round(fitRect.h)));
      svg.setAttribute('viewBox', `0 0 ${Math.round(fitRect.w)} ${Math.round(fitRect.h)}`);
      svg.setAttribute('aria-hidden', 'true');
      svg.style.left = `${fitRect.x}px`;
      svg.style.top = `${fitRect.y}px`;
      svg.style.width = `${fitRect.w}px`;
      svg.style.height = `${fitRect.h}px`;

      const maskId = `suira-live-spotlight-${++spotlightMaskSeq}`;
      const defs = document.createElementNS(svgNS, 'defs');
      const mask = document.createElementNS(svgNS, 'mask');
      mask.setAttribute('id', maskId);
      const baseRect = document.createElementNS(svgNS, 'rect');
      baseRect.setAttribute('x', '0');
      baseRect.setAttribute('y', '0');
      baseRect.setAttribute('width', String(Math.round(fitRect.w)));
      baseRect.setAttribute('height', String(Math.round(fitRect.h)));
      baseRect.setAttribute('fill', 'white');
      mask.append(baseRect);

      const blocks = groupBoxesIntoSpotlightBlocks(list, fitRect);
      for (const blk of blocks) {
        const cut = document.createElementNS(svgNS, 'rect');
        cut.setAttribute('x', String(blk.x));
        cut.setAttribute('y', String(blk.y));
        cut.setAttribute('width', String(blk.w));
        cut.setAttribute('height', String(blk.h));
        cut.setAttribute('rx', '6');
        cut.setAttribute('ry', '6');
        cut.setAttribute('fill', 'black');
        mask.append(cut);
      }
      defs.append(mask);
      svg.append(defs);

      const veil = document.createElementNS(svgNS, 'rect');
      veil.setAttribute('class', 'live-spotlight-veil');
      veil.setAttribute('x', '0');
      veil.setAttribute('y', '0');
      veil.setAttribute('width', String(Math.round(fitRect.w)));
      veil.setAttribute('height', String(Math.round(fitRect.h)));
      veil.setAttribute('mask', `url(#${maskId})`);
      svg.append(veil);

      for (const blk of blocks) {
        const outline = document.createElementNS(svgNS, 'rect');
        outline.setAttribute('class', 'live-spotlight-outline');
        outline.setAttribute('x', String(blk.x + 0.5));
        outline.setAttribute('y', String(blk.y + 0.5));
        outline.setAttribute('width', String(Math.max(1, blk.w - 1)));
        outline.setAttribute('height', String(Math.max(1, blk.h - 1)));
        outline.setAttribute('rx', '6');
        outline.setAttribute('ry', '6');
        svg.append(outline);
      }
      frag.append(svg);
    }

    if (showOverlayContent) {
      const layouts = isTranslate ? translatedLayouts(list, fitRect) : [];
      for (let i = 0; i < list.length; i += 1) {
        const box = list[i];
        if (isTranslate && box.translatedMerged) continue;
        const left = fitRect.x + box.x * fitRect.w;
        const top = fitRect.y + box.y * fitRect.h;
        const width = Math.max(18, box.w * fitRect.w);
        const height = Math.max(14, box.h * fitRect.h);
        const span = document.createElement('span');
        span.className = 'live-text-box' + (isTranslate && box.translated ? ' is-translated' : '');
        span.dataset.index = String(i);

        if (isTranslate && box.translated) {
          const layout = layouts[i];
          span.style.fontFamily = PATCH_FONT_FAMILY;
          span.style.fontWeight = '500';
          span.style.fontKerning = 'normal';
          span.style.textAutospace = 'normal';
          span.style.textSpacingTrim = 'normal';
          span.style.lineBreak = 'strict';
          span.style.boxSizing = 'border-box';
          span.style.padding = '0 3px';
          span.style.border = 'none';
          span.style.display = 'flex';
          span.style.alignItems = 'center';
          span.style.overflow = 'hidden';
          span.style.left = `${layout.patchX}px`;
          span.style.top = `${layout.patchY}px`;
          span.style.width = `${layout.patchW}px`;
          span.style.height = `${layout.patchH}px`;
          span.style.fontSize = `${layout.fontSize}px`;
          span.style.lineHeight = `${layout.lineHeight}px`;
          span.style.whiteSpace = 'pre';
          if (box.colors) {
            span.style.setProperty('--live-bg', box.colors.bgCss);
            span.style.setProperty('--live-ink', box.colors.inkCss);
            span.style.setProperty('--live-border', box.colors.borderCss);
          }
          span.textContent = layout.lines.join('\n');
          span.title = `${box.translated}\n原文：${box.text}`;
        } else {
          const fontSize = clamp(Math.round(height * 0.76), 10, 30);
          span.style.left = `${left}px`;
          span.style.top = `${top}px`;
          span.style.width = `${width}px`;
          span.style.height = `${height}px`;
          span.style.fontSize = `${fontSize}px`;
          span.style.lineHeight = `${height}px`;
          span.textContent = box.text;
          span.title = '可直接划选复制';
        }
        frag.append(span);
      }
    }

    // Bottom-right circular FAB inside selection:
    // - In OCR mode (fabKind === 'live-toggle'): toggles text-selection spotlight ON/OFF (pure original image when OFF).
    // - In Translation mode (fabKind === 'translate-toggle'): toggles in-place translated overlay ON/OFF (pure original image when OFF).
    if (showTranslateFab && typeof document !== 'undefined') {
      const fab = document.createElement('button');
      fab.type = 'button';
      const isTranslateFab = fabKind === 'translate-toggle';
      const isOn = isTranslateFab ? (isTranslate && showOverlayContent) : showOverlayContent;
      const actionId = isTranslateFab ? 'toggle-translate' : 'toggle-live-overlay';
      fab.className = 'live-translate-fab'
        + (isOn ? ' is-active' : ' is-inactive')
        + (busy ? ' is-busy' : '');
      fab.dataset.liveAction = actionId;
      fab.setAttribute('aria-pressed', String(isOn));
      if (isTranslateFab) {
        fab.setAttribute('aria-label', isOn ? '隐藏译文，查看原图' : '显示原地译文');
        fab.title = isOn ? '点击切回原图（隐藏译文覆盖）' : '点击显示原地译文';
      } else {
        fab.setAttribute('aria-label', isOn ? '关闭文字圈选，查看原图' : '开启文字圈选，提取文字');
        fab.title = isOn ? '点击关闭文字圈选（查看原图）' : '点击开启文字圈选（提取文字）';
      }
      const fabSize = 34;
      const fabPad = fitRect.w < 120 || fitRect.h < 90 ? 6 : 12;
      const fabX = Math.max(fitRect.x + 4, Math.round(fitRect.x + fitRect.w - fabSize - fabPad));
      const fabY = Math.max(fitRect.y + 4, Math.round(fitRect.y + fitRect.h - fabSize - fabPad));
      fab.style.left = `${fabX}px`;
      fab.style.top = `${fabY}px`;
      fab.innerHTML = isTranslateFab
        ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6.5h9M8.5 4.5v2m-2.3 0c.7 2.8 2.5 5 5.1 6.4M11.3 6.5c-.8 3-2.8 5.2-5.6 6.6M13 19.5l3.2-8.5 3.3 8.5m-5.3-2.8h4.1"/></svg>'
        : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8m8 0h2.5A1.5 1.5 0 0 1 20 5.5V8m0 8v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16"/><path d="M8 9.5h8M8 12.5h6M8 15.5h4.5"/></svg>';
      fab.addEventListener('pointerdown', (e) => e.stopPropagation());
      fab.addEventListener('click', (e) => {
        e.stopPropagation();
        onAction(actionId);
      });
      frag.append(fab);
    }

    if (showBar) {
      // Sleek floating control bar pinned at top-center of the fitRect (used by Pin windows)
      const bar = document.createElement('div');
      bar.className = 'live-text-bar';
      bar.style.left = `${Math.max(8, Math.round(fitRect.x + fitRect.w / 2))}px`;
      bar.style.top = `${Math.max(8, Math.round(fitRect.y + 10))}px`;
      const addBtn = (id, label, title) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.dataset.liveAction = id;
        if (id === 'close') {
          btn.setAttribute('aria-label', label);
          btn.dataset.icon = 'dismiss';
          btn.innerHTML = root.suiraIcons.svg('dismiss');
        } else btn.textContent = label;
        if (title) btn.title = title;
        if (id === 'compare') {
          btn.addEventListener('pointerdown', (e) => {
            e.stopPropagation();
            layerEl.classList.add('is-comparing');
          });
          const release = () => layerEl.classList.remove('is-comparing');
          btn.addEventListener('pointerup', release);
          btn.addEventListener('pointerleave', release);
          btn.addEventListener('pointercancel', release);
        } else {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            onAction(id);
          });
        }
        bar.append(btn);
        return btn;
      };

      const badge = document.createElement('span');
      badge.className = 'live-text-badge';
      badge.textContent = isTranslate ? `原地译文 · ${list.length} 行` : `实况文本 · ${list.length} 行`;
      bar.append(badge);

      if (isTranslate) {
        addBtn('compare', '按住看原图', '按住临时隐藏译文层，对比原文');
        addBtn('copy-image', '复制译图', '将覆盖译文后的整张图片复制到剪贴板');
        addBtn('copy-all', '复制译文', '复制全部译文');
        addBtn('mode-live', '实况选字', '切回透明实况选字层');
      } else {
        addBtn('copy-selected', '复制选中', '复制当前划选的文字');
        addBtn('copy-all', '复制全部', '复制全部识别文字');
        addBtn('mode-translate', '原地翻译', '自动取底色原位覆盖译文');
      }
      addBtn('close', '关闭实况层', '关闭实况层 (Esc)');

      frag.append(bar);
    }

    layerEl.append(frag);
  }

  const api = {
    sampleBoxColors,
    groupBoxesIntoParagraphs,
    unwrapOcrBoxes,
    applyParagraphTranslations,
    collectBoxText,
    packTranslationLines,
    unpackTranslationLines,
    fitTextLines,
    computeTranslatedPatchLayout,
    translatedLayouts,
    enrichBoxesWithColors,
    paintTranslatedOverlayToContext,
    bakeTranslatedImage,
    groupBoxesIntoSpotlightBlocks,
    renderLiveLayerDom
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SuiraLiveText = api;
})(typeof window !== 'undefined' ? window : globalThis);
