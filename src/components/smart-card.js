'use strict';

/**
 * Unified Smart Content Card renderer (SuiraSmartCard).
 * Provides Raycast / Paste-grade structured previews:
 * - Color swatches with 1-click HEX / RGB / HSL copy chips
 * - Lightweight multi-language syntax highlighting (JSON, JS/TS, Python, HTML, CSS, SQL, Shell)
 *   built via safe DOM nodes (zero innerHTML) + language badge + line-count folding
 * - URL domain cards with deterministic monogram badge, hostname, path summary & clean-URL copy
 * - Local file path cards with semantic category badge, byte size, parent folder & 1-click reveal
 * - Image dimension & QR metadata badges
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.SuiraSmartCard = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, (root) => {
  function formatColorResult(r, g, b, alpha = 1) {
    const cr = Math.max(0, Math.min(255, Math.round(r)));
    const cg = Math.max(0, Math.min(255, Math.round(g)));
    const cb = Math.max(0, Math.min(255, Math.round(b)));
    const hexByte = (n) => n.toString(16).padStart(2, '0').toUpperCase();
    const rn = cr / 255, gn = cg / 255, bn = cb / 255;
    const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
    let h = 0, s = 0;
    const l = (max + min) / 2;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
      else if (max === gn) h = (bn - rn) / d + 2;
      else h = (rn - gn) / d + 4;
      h *= 60;
    }
    const hasAlpha = Number.isFinite(alpha) && alpha < 0.999;
    const aRound = Math.round(Math.max(0, Math.min(1, alpha)) * 100) / 100;
    const upperHex = '#' + hexByte(cr) + hexByte(cg) + hexByte(cb) + (hasAlpha ? hexByte(Math.round(alpha * 255)) : '');
    const rgbStr = hasAlpha ? `rgba(${cr}, ${cg}, ${cb}, ${aRound})` : `rgb(${cr}, ${cg}, ${cb})`;
    const hslStr = hasAlpha
      ? `hsla(${Math.round(h)}, ${Math.round(s * 100)}%, ${Math.round(l * 100)}%, ${aRound})`
      : `hsl(${Math.round(h)}, ${Math.round(s * 100)}%, ${Math.round(l * 100)}%)`;
    return {
      type: 'color',
      badge: '色值',
      hex: upperHex,
      rgb: rgbStr,
      hsl: hslStr,
      summary: `${upperHex} · ${rgbStr}`
    };
  }

  function hslToRgb(hDeg, sPct, lPct) {
    const h = (((hDeg % 360) + 360) % 360) / 360;
    const s = Math.max(0, Math.min(100, sPct)) / 100;
    const l = Math.max(0, Math.min(100, lPct)) / 100;
    if (s === 0) {
      const v = l * 255;
      return [v, v, v];
    }
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    const hue2rgb = (t) => {
      let tt = t;
      if (tt < 0) tt += 1;
      if (tt > 1) tt -= 1;
      if (tt < 1 / 6) return p + (q - p) * 6 * tt;
      if (tt < 1 / 2) return q;
      if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
      return p;
    };
    return [hue2rgb(h + 1 / 3) * 255, hue2rgb(h) * 255, hue2rgb(h - 1 / 3) * 255];
  }

  function parseColorSwatch(raw) {
    const text = String(raw || '').trim();
    if (!text || text.length > 64) return null;
    if (root?.SuiraClipboardColor?.parseColor) {
      const parsed = root.SuiraClipboardColor.parseColor(text);
      if (parsed && parsed.hex) {
        return {
          type: 'color',
          badge: '色值',
          hex: parsed.hex,
          rgb: parsed.rgb,
          hsl: parsed.hsl,
          summary: `${parsed.hex} · ${parsed.rgb}`
        };
      }
    }
    const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(text);
    if (hexMatch) {
      let hex = hexMatch[1];
      if (hex.length === 3 || hex.length === 4) hex = hex.split('').map(c => c + c).join('');
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      return formatColorResult(r, g, b, a);
    }
    const rgbMatch = /^rgba?\(\s*(\d{1,3}(?:\.\d+)?%?)\s*[,\s]\s*(\d{1,3}(?:\.\d+)?%?)\s*[,\s]\s*(\d{1,3}(?:\.\d+)?%?)(?:\s*[,/]\s*([01]?(?:\.\d+)?%?))?\s*\)$/i.exec(text);
    if (rgbMatch) {
      const parseChan = (s) => (s.endsWith('%') ? (parseFloat(s) / 100) * 255 : parseFloat(s));
      const r = parseChan(rgbMatch[1]), g = parseChan(rgbMatch[2]), b = parseChan(rgbMatch[3]);
      const rawA = rgbMatch[4];
      const a = rawA == null ? 1 : (rawA.endsWith('%') ? parseFloat(rawA) / 100 : parseFloat(rawA));
      if ([r, g, b].every(v => Number.isFinite(v) && v >= 0 && v <= 255) && Number.isFinite(a) && a >= 0 && a <= 1) {
        return formatColorResult(r, g, b, a);
      }
    }
    const hslMatch = /^hsla?\(\s*([+-]?\d+(?:\.\d+)?)(?:deg)?\s*[,\s]\s*(\d+(?:\.\d+)?)%\s*[,\s]\s*(\d+(?:\.\d+)?)%(?:\s*[,/]\s*([01]?(?:\.\d+)?%?))?\s*\)$/i.exec(text);
    if (hslMatch) {
      const h = parseFloat(hslMatch[1]), s = parseFloat(hslMatch[2]), l = parseFloat(hslMatch[3]);
      const rawA = hslMatch[4];
      const a = rawA == null ? 1 : (rawA.endsWith('%') ? parseFloat(rawA) / 100 : parseFloat(rawA));
      if ([h, s, l].every(Number.isFinite) && s >= 0 && s <= 100 && l >= 0 && l <= 100 && Number.isFinite(a) && a >= 0 && a <= 1) {
        const [r, g, b] = hslToRgb(h, s, l);
        return formatColorResult(r, g, b, a);
      }
    }
    return null;
  }

  function formatBytes(size) {
    const n = Number(size) || 0;
    if (n <= 0) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function parseUrlCard(raw) {
    const text = String(raw || '').trim();
    if (!/^https?:\/\/\S+$/i.test(text)) return null;
    try {
      const u = new URL(text);
      const host = u.hostname.replace(/^www\./i, '');
      const segs = host.split('.').filter(Boolean);
      const rootName = segs.length >= 2 ? segs[segs.length - 2] : (segs[0] || 'W');
      const monogram = rootName.slice(0, 2).toUpperCase();
      const pathSummary = (u.pathname && u.pathname !== '/' ? u.pathname : '') + (u.search ? u.search.slice(0, 36) : '');
      const purified = root?.SuiraSmartPaste?.purifyUrl?.(text);
      const cleanUrl = purified?.cleanUrl || text;
      const cleaned = cleanUrl !== text;
      return {
        type: 'url',
        badge: host.slice(0, 24),
        monogram,
        domain: host,
        url: text,
        cleanUrl,
        cleaned,
        pathSummary: pathSummary ? pathSummary.slice(0, 56) : '/',
        summary: pathSummary ? `${host}${pathSummary.slice(0, 36)}` : host,
        actionLabel: cleaned ? '净化链接' : '复制域名',
        actionText: cleaned ? cleanUrl : host
      };
    } catch {
      return null;
    }
  }

  function looksLikeCssLinear(probe) {
    let idx = probe.indexOf('{');
    let checks = 0;
    while (idx > 0 && checks < 8) {
      checks += 1;
      const close = probe.indexOf('}', idx + 1);
      if (close < 0) return false;
      const body = probe.slice(idx + 1, close);
      if (body.includes(':')) {
        const lineStart = probe.lastIndexOf('\n', idx - 1) + 1;
        const header = probe.slice(lineStart, idx).trim();
        if (header.length >= 1 && header.length <= 120 && /^[.#@a-z*:[\]]/i.test(header)) {
          return true;
        }
      }
      idx = probe.indexOf('{', close + 1);
    }
    return false;
  }

  function countLinesFast(str) {
    let n = 1;
    for (let i = 0; i < str.length; i += 1) {
      if (str.charCodeAt(i) === 10) n += 1;
    }
    return n;
  }

  function detectCodeLanguage(raw) {
    const text = String(raw || '').trim();
    if (!text || text.length < 8) return null;
    const lineCount = countLinesFast(text);
    // Bound all regex / structural checks to a 4 KB prefix so 200 KB clipboard items never stall UI.
    const probe = text.length > 4096 ? text.slice(0, 4096) : text;
    if (text.length <= 65536 && ((text.startsWith('{') && text.endsWith('}')) || (text.startsWith('[') && text.endsWith(']')))) {
      try {
        JSON.parse(text);
        return { lang: 'JSON', lineCount };
      } catch {}
    }
    if (/^\s*(SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|WITH)\b/i.test(probe) && /\b(FROM|INTO|SET|TABLE|VALUES)\b/i.test(probe)) {
      return { lang: 'SQL', lineCount };
    }
    if (/^\s*(?:<!doctype\s+html|<html|<div|<section|<svg|<template)\b/i.test(probe) && /<\/[a-z][\w-]*>/i.test(probe)) {
      return { lang: 'HTML', lineCount };
    }
    if (/(?:^|\n)\s*(?:def |class |import |from \w+ import |async def )/.test(probe) && /:\s*(?:\n|$)/.test(probe)) {
      return { lang: 'Python', lineCount };
    }
    if (/(?:^|\n)\s*(?:const |let |var |function |async function |export |import |interface |type |class )/.test(probe)
      || (lineCount >= 2 && /=>\s*\{|\breturn\b|console\.\w+\(/.test(probe))) {
      const isTs = /\b(?:interface|type|readonly|implements)\b|:\s*(?:string|number|boolean|Promise<)/.test(probe);
      return { lang: isTs ? 'TS' : 'JS', lineCount };
    }
    if (lineCount >= 2 && looksLikeCssLinear(probe)) {
      return { lang: 'CSS', lineCount };
    }
    if (/^(?:\$\s+|#!\/bin\/|git |npm |pnpm |yarn |docker |kubectl |curl |powershell )/i.test(probe)) {
      return { lang: 'Shell', lineCount };
    }
    return null;
  }

  const CODE_KEYWORDS = new Set([
    'const', 'let', 'var', 'function', 'return', 'async', 'await', 'if', 'else', 'for', 'while', 'switch',
    'case', 'break', 'continue', 'try', 'catch', 'finally', 'throw', 'new', 'class', 'extends', 'import',
    'export', 'from', 'default', 'interface', 'type', 'true', 'false', 'null', 'undefined', 'None', 'True',
    'False', 'def', 'elif', 'pass', 'with', 'as', 'in', 'not', 'and', 'or', 'lambda', 'yield',
    'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'INNER', 'ON', 'GROUP', 'ORDER', 'BY', 'LIMIT', 'INSERT',
    'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE', 'AS', 'AND', 'OR', 'NOT', 'NULL'
  ]);

  /**
   * Single-pass linear-time tokenizer for syntax highlighting without regex catastrophic backtracking.
   */
  function tokenizeCode(text, lang = 'JS') {
    const src = String(text || '');
    const tokens = [];
    const len = src.length;
    let i = 0;
    const push = (type, value) => {
      if (!value) return;
      if (tokens.length && tokens[tokens.length - 1].type === type) {
        tokens[tokens.length - 1].value += value;
      } else {
        tokens.push({ type, value });
      }
    };

    while (i < len) {
      const ch = src[i];
      const next = src[i + 1] || '';

      // Line comments // or # or --
      if ((ch === '/' && next === '/') || (ch === '#' && (lang === 'Python' || lang === 'Shell')) || (ch === '-' && next === '-' && lang === 'SQL')) {
        let end = src.indexOf('\n', i);
        if (end < 0) end = len;
        push('com', src.slice(i, end));
        i = end;
        continue;
      }
      // Block comments /* ... */
      if (ch === '/' && next === '*') {
        let end = src.indexOf('*/', i + 2);
        end = end < 0 ? len : end + 2;
        push('com', src.slice(i, end));
        i = end;
        continue;
      }
      // Strings ", ', `
      if (ch === '"' || ch === "'" || ch === '`') {
        let j = i + 1;
        while (j < len) {
          if (src[j] === '\\') { j += 2; continue; }
          if (src[j] === ch) { j += 1; break; }
          j += 1;
        }
        const rawStr = src.slice(i, j);
        // JSON / object property key detection ("key":)
        let k = j;
        while (k < len && (src[k] === ' ' || src[k] === '\t')) k += 1;
        push(ch === '"' && src[k] === ':' ? 'key' : 'str', rawStr);
        i = j;
        continue;
      }
      // Numbers
      if (ch >= '0' && ch <= '9' && (i === 0 || !/[A-Za-z0-9_$]/.test(src[i - 1]))) {
        let j = i + 1;
        while (j < len && /[0-9a-fA-FxX._]/.test(src[j])) j += 1;
        push('num', src.slice(i, j));
        i = j;
        continue;
      }
      // Identifiers & Keywords
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i + 1;
        while (j < len && /[A-Za-z0-9_$-]/.test(src[j])) j += 1;
        const word = src.slice(i, j);
        if (CODE_KEYWORDS.has(word) || (lang === 'SQL' && CODE_KEYWORDS.has(word.toUpperCase()))) {
          push('kw', word);
        } else if (src[j] === '(') {
          push('fn', word);
        } else if (lang === 'CSS' && src[j] === ':') {
          push('key', word);
        } else {
          push('plain', word);
        }
        i = j;
        continue;
      }
      push('plain', ch);
      i += 1;
    }
    return tokens;
  }

  function renderHighlightedCode(text, { lang = 'JS', maxLines = 18, compact = false } = {}) {
    if (typeof document === 'undefined') return null;
    const raw = String(text || '');
    const allLines = raw.split(/\r?\n/);
    const truncated = allLines.length > maxLines;
    const slice = truncated ? allLines.slice(0, maxLines).join('\n') : raw;
    const pre = document.createElement('pre');
    pre.className = compact ? 'smart-code-pre is-compact' : 'smart-code-pre';
    const code = document.createElement('code');
    const tokens = tokenizeCode(slice, lang);
    for (const tok of tokens) {
      if (tok.type === 'plain') {
        code.append(document.createTextNode(tok.value));
      } else {
        const span = document.createElement('span');
        span.className = `tok-${tok.type}`;
        span.textContent = tok.value;
        code.append(span);
      }
    }
    pre.append(code);
    return { node: pre, totalLines: allLines.length, shownLines: Math.min(allLines.length, maxLines), truncated };
  }

  function classifyFileCategory(ext) {
    const e = String(ext || '').toLowerCase();
    if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'bmp', 'ico'].includes(e)) return '图片';
    if (['mp4', 'webm', 'mov', 'mkv', 'avi'].includes(e)) return '视频';
    if (['mp3', 'wav', 'flac', 'm4a', 'ogg'].includes(e)) return '音频';
    if (['zip', '7z', 'rar', 'tar', 'gz'].includes(e)) return '压缩包';
    if (['js', 'ts', 'jsx', 'tsx', 'py', 'go', 'rs', 'java', 'c', 'cpp', 'css', 'html', 'json', 'md', 'yml', 'yaml', 'sql', 'ps1', 'sh'].includes(e)) return '代码';
    if (['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt'].includes(e)) return '文档';
    return '文件';
  }

  function describeItem(item) {
    if (!item || typeof item !== 'object') return null;
    if (item.kind === 'image') {
      const w = Number(item.meta?.width || item.width || 0);
      const h = Number(item.meta?.height || item.height || 0);
      const sizeStr = formatBytes(item.meta?.byteSize || item.meta?.size || item.size);
      return {
        type: 'image',
        badge: w && h ? `图片 ${w}×${h}` : '图片',
        summary: [item.meta?.qrText ? '含二维码' : (w && h ? `${w} × ${h} px` : '截图素材'), sizeStr].filter(Boolean).join(' · ')
      };
    }
    if (item.kind === 'files' || item.kind === 'file' || item.filePath || Array.isArray(item.meta?.paths) || Array.isArray(item.filePaths)) {
      const list = Array.isArray(item.meta?.paths) && item.meta.paths.length
        ? item.meta.paths
        : (Array.isArray(item.filePaths) && item.filePaths.length
          ? item.filePaths
          : (item.filePath ? [item.filePath] : []));
      const firstPath = String(list[0] || '');
      const normalized = firstPath.replace(/\\/g, '/');
      const parts = normalized.split('/').filter(Boolean);
      const name = parts.pop() || item.title || '文件';
      const parentDir = parts.slice(-2).join('/') || '';
      const ext = name.includes('.') ? name.split('.').pop().toUpperCase() : 'FILE';
      const sizeStr = formatBytes(item.meta?.byteSize || item.meta?.size || item.size);
      const countTag = list.length > 1 ? `等 ${list.length} 个文件` : sizeStr;
      return {
        type: 'file',
        badge: list.length > 1 ? `${list.length} 文件` : ext.slice(0, 6),
        category: classifyFileCategory(ext),
        fileName: name,
        parentDir,
        filePath: firstPath,
        count: list.length,
        sizeLabel: sizeStr,
        summary: [name, countTag].filter(Boolean).join(' · ')
      };
    }
    const text = String(item.text || '').trim();
    if (!text) return null;
    const color = parseColorSwatch(text);
    if (color) return color;
    const urlCard = parseUrlCard(text);
    if (urlCard) return urlCard;
    const codeInfo = detectCodeLanguage(text);
    if (codeInfo) {
      return {
        type: 'code',
        lang: codeInfo.lang,
        lineCount: codeInfo.lineCount,
        badge: `${codeInfo.lang} · ${codeInfo.lineCount} 行`,
        summary: '',
        actionLabel: '复制代码',
        actionText: text
      };
    }
    const smart = root?.SuiraSmartPaste?.inspectContent?.(text) || null;
    return smart;
  }

  function buildMetaNode(desc, { onCopy = null, onRevealFile = null } = {}) {
    if (!desc || typeof document === 'undefined') return null;
    const wrap = document.createElement('div');
    wrap.className = `smart-card-meta smart-card-${desc.type || 'info'}`;
    if (desc.type === 'url' && desc.monogram) {
      const fav = document.createElement('span');
      fav.className = 'smart-url-monogram';
      fav.textContent = desc.monogram;
      wrap.append(fav);
    }
    const badge = document.createElement('span');
    badge.className = 'smart-card-badge';
    badge.textContent = desc.badge || '';
    const summary = document.createElement('span');
    summary.className = 'smart-card-summary';
    summary.textContent = desc.summary || '';
    wrap.append(badge, summary);

    if (desc.type === 'color' && typeof onCopy === 'function') {
      for (const [label, val] of [['HEX', desc.hex], ['RGB', desc.rgb], ['HSL', desc.hsl]]) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'smart-card-chip';
        btn.textContent = label;
        btn.title = val;
        btn.onclick = (e) => { e.stopPropagation(); onCopy(val, label); };
        wrap.append(btn);
      }
    } else if (desc.type === 'file' && typeof onRevealFile === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'smart-card-chip';
      btn.textContent = '定位文件夹';
      btn.onclick = (e) => { e.stopPropagation(); onRevealFile(desc); };
      wrap.append(btn);
    } else if (desc.actionLabel && desc.actionText && typeof onCopy === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'smart-card-chip';
      btn.textContent = desc.actionLabel;
      btn.onclick = (e) => { e.stopPropagation(); onCopy(desc.actionText, desc.actionLabel); };
      wrap.append(btn);
    }
    return wrap;
  }

  /**
   * Builds a rich preview DOM block for Clipboard Split Pane / Workbench Detail / Smart Card.
   */
  function renderRichPreview(item, { onCopy = null, onOpenUrl = null, onRevealFile = null } = {}) {
    if (!item || typeof document === 'undefined') return null;
    const desc = describeItem(item);
    if (!desc) return null;

    if (desc.type === 'code') {
      const box = document.createElement('div');
      box.className = 'smart-rich-code';
      const head = document.createElement('div');
      head.className = 'smart-rich-head';
      const badge = document.createElement('span');
      badge.className = 'smart-card-badge';
      badge.textContent = desc.badge;
      head.append(badge);
      let expanded = false;
      const bodyWrap = document.createElement('div');
      const renderBody = () => {
        bodyWrap.replaceChildren();
        const rendered = renderHighlightedCode(item.text || '', { lang: desc.lang, maxLines: expanded ? 200 : 14 });
        if (rendered?.node) bodyWrap.append(rendered.node);
        return rendered;
      };
      const first = renderBody();
      if (first?.truncated) {
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'smart-card-chip';
        toggle.textContent = `展开全部 ${first.totalLines} 行`;
        toggle.onclick = (e) => {
          e.stopPropagation();
          expanded = !expanded;
          renderBody();
          toggle.textContent = expanded ? '收起代码' : `展开全部 ${first.totalLines} 行`;
        };
        head.append(toggle);
      }
      box.append(head, bodyWrap);
      return box;
    }

    if (desc.type === 'url') {
      const box = document.createElement('div');
      box.className = 'smart-rich-url';
      const fav = document.createElement('span');
      fav.className = 'smart-url-avatar';
      fav.textContent = desc.monogram;
      const info = document.createElement('div');
      info.className = 'smart-url-info';
      const hostEl = document.createElement('b');
      hostEl.textContent = desc.domain;
      const pathEl = document.createElement('small');
      pathEl.textContent = desc.pathSummary;
      const acts = document.createElement('div');
      acts.className = 'smart-rich-actions';
      if (typeof onOpenUrl === 'function') {
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'smart-card-chip is-primary';
        openBtn.textContent = '打开链接';
        openBtn.onclick = (e) => { e.stopPropagation(); onOpenUrl(desc.url); };
        acts.append(openBtn);
      }
      if (typeof onCopy === 'function') {
        const domBtn = document.createElement('button');
        domBtn.type = 'button';
        domBtn.className = 'smart-card-chip';
        domBtn.textContent = desc.cleaned ? '复制净化链接' : '复制域名';
        domBtn.onclick = (e) => { e.stopPropagation(); onCopy(desc.cleaned ? desc.cleanUrl : desc.domain, domBtn.textContent); };
        acts.append(domBtn);
      }
      info.append(hostEl, pathEl, acts);
      box.append(fav, info);
      return box;
    }

    if (desc.type === 'file') {
      const box = document.createElement('div');
      box.className = 'smart-rich-file';
      const icon = document.createElement('span');
      icon.className = 'smart-file-badge';
      icon.textContent = desc.badge;
      const info = document.createElement('div');
      info.className = 'smart-file-info';
      const nameEl = document.createElement('b');
      nameEl.textContent = desc.fileName;
      const subEl = document.createElement('small');
      subEl.textContent = [desc.category, desc.sizeLabel, desc.parentDir].filter(Boolean).join(' · ');
      const acts = document.createElement('div');
      acts.className = 'smart-rich-actions';
      if (typeof onRevealFile === 'function') {
        const revBtn = document.createElement('button');
        revBtn.type = 'button';
        revBtn.className = 'smart-card-chip is-primary';
        revBtn.textContent = '定位文件夹';
        revBtn.onclick = (e) => { e.stopPropagation(); onRevealFile(desc); };
        acts.append(revBtn);
      }
      if (desc.filePath && typeof onCopy === 'function') {
        const pathBtn = document.createElement('button');
        pathBtn.type = 'button';
        pathBtn.className = 'smart-card-chip';
        pathBtn.textContent = '复制路径';
        pathBtn.onclick = (e) => { e.stopPropagation(); onCopy(desc.filePath, '路径'); };
        acts.append(pathBtn);
      }
      info.append(nameEl, subEl, acts);
      box.append(icon, info);
      return box;
    }

    if (desc.type === 'color') {
      const box = document.createElement('div');
      box.className = 'smart-rich-color';
      const sw = document.createElement('span');
      sw.className = 'smart-color-block';
      sw.style.setProperty('--swatch-fill', desc.hex);
      const info = document.createElement('div');
      info.className = 'smart-color-info';
      const codeEl = document.createElement('b');
      codeEl.textContent = desc.hex;
      const subEl = document.createElement('small');
      subEl.textContent = `${desc.rgb} · ${desc.hsl}`;
      const acts = document.createElement('div');
      acts.className = 'smart-rich-actions';
      if (typeof onCopy === 'function') {
        for (const [label, val] of [['HEX', desc.hex], ['RGB', desc.rgb], ['HSL', desc.hsl]]) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'smart-card-chip';
          btn.textContent = label;
          btn.onclick = (e) => { e.stopPropagation(); onCopy(val, label); };
          acts.append(btn);
        }
      }
      info.append(codeEl, subEl, acts);
      box.append(sw, info);
      return box;
    }

    return null;
  }

  return {
    parseColorSwatch,
    parseUrlCard,
    detectCodeLanguage,
    tokenizeCode,
    renderHighlightedCode,
    formatBytes,
    describeItem,
    buildMetaNode,
    renderRichPreview
  };
});
