'use strict';

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.SuiraSmartPaste = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  const GLOBAL_TRACKING_PARAMS = new Set([
    'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id', 'utm_name',
    'fbclid', 'gclid', 'dclid', 'msclkid', 'yclid', 'mc_cid', 'mc_eid',
    'spm', 'spm_id_from', 'vd_source', 'share_source', 'share_medium', 'share_plat',
    'share_session_id', 'share_tag', 'share_from', 'from_spmid', 'buvid', 'mid',
    'xsec_token', 'xsec_source', 'xhsshare', 'appuid', 'apptime', 'igshid', 'si',
    'ref_src', 'ref_url', 'feature', '_hsenc', '_hsmi', 'mkt_tok'
  ]);

  // Ambiguous short parameters only stripped on specific platforms where they are trackers
  const HOST_TRACKING_PARAMS = [
    { host: /(^|\.)(twitter\.com|x\.com)$/i, params: new Set(['s', 't', 'ref']) },
    { host: /(^|\.)(bilibili\.com|b23\.tv)$/i, params: new Set(['p_from', 'share_copy_link']) },
    { host: /(^|\.)(amazon\.[a-z.]+)$/i, params: new Set(['ref', 'ref_', 'tag']) }
  ];

  const MAX_PREVIEW_CHARS = 12000;
  const MAX_PREVIEW_DEPTH = 10;

  function trimUnbalancedTrailingPunct(urlStr) {
    let s = urlStr;
    const pairs = { ')': '(', ']': '[', '}': '{' };
    while (s.length > 0) {
      const last = s[s.length - 1];
      if (/[.,;!?]/.test(last)) {
        s = s.slice(0, -1);
        continue;
      }
      if (pairs[last]) {
        const open = pairs[last];
        let opens = 0;
        let closes = 0;
        for (let i = 0; i < s.length; i++) {
          if (s[i] === open) opens++;
          else if (s[i] === last) closes++;
        }
        if (closes > opens) {
          s = s.slice(0, -1);
          continue;
        }
      }
      break;
    }
    return s;
  }

  function shouldStripParam(host, key) {
    const lower = key.toLowerCase();
    if (lower.startsWith('utm_') || GLOBAL_TRACKING_PARAMS.has(lower)) return true;
    for (const rule of HOST_TRACKING_PARAMS) {
      if (rule.host.test(host) && rule.params.has(lower)) return true;
    }
    return false;
  }

  function filterQueryPreserveEncoding(rawSearch, host) {
    if (!rawSearch || rawSearch === '?') return { search: '', removed: [] };
    const body = rawSearch.slice(1);
    const segments = body.split('&');
    const kept = [];
    const removed = [];
    for (const seg of segments) {
      if (!seg) continue;
      const eq = seg.indexOf('=');
      const rawKey = eq >= 0 ? seg.slice(0, eq) : seg;
      let decodedKey = rawKey;
      try { decodedKey = decodeURIComponent(rawKey.replace(/\+/g, ' ')); } catch {}
      if (shouldStripParam(host, decodedKey)) {
        removed.push(decodedKey);
      } else {
        kept.push(seg);
      }
    }
    return { search: kept.length ? '?' + kept.join('&') : '', removed };
  }

  function purifyUrl(rawText) {
    const text = String(rawText || '').trim();
    if (!text || text.length > 4096) return null;

    // Share the same URL boundary extraction for both bare URLs and share text
    // (stripping trailing CJK punctuation, curly quotes & ellipsis before balanced-paren trimming).
    const urlMatch = text.match(/https?:\/\/[^\s<>"'\u2018\u2019\u201c\u201d\u2026\u3000-\u303f\uff00-\uff65]+/i);
    if (!urlMatch) return null;
    const rawUrl = trimUnbalancedTrailingPunct(urlMatch[0]);
    const hadShareWrapper = text !== rawUrl;

    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return null;
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;

    const { search: newSearch, removed: removedParams } = filterQueryPreserveEncoding(parsed.search, parsed.hostname);
    let cleanUrl = rawUrl;
    if (removedParams.length > 0) {
      const qIdx = rawUrl.indexOf('?');
      const hIdx = rawUrl.indexOf('#');
      const base = qIdx >= 0 ? rawUrl.slice(0, qIdx) : (hIdx >= 0 ? rawUrl.slice(0, hIdx) : rawUrl);
      const hash = hIdx >= 0 ? rawUrl.slice(hIdx) : '';
      cleanUrl = `${base}${newSearch}${hash}`;
    }

    const dirty = removedParams.length > 0 || hadShareWrapper;
    return {
      dirty,
      rawUrl,
      cleanUrl,
      host: parsed.hostname,
      removedParams,
      hadShareWrapper
    };
  }

  function decodeBase64Url(segment) {
    const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(padded, 'base64').toString('utf8');
    }
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
    return new TextDecoder('utf-8').decode(bytes);
  }

  function formatDateTime(date) {
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function boundedFormatJson(value, maxDepth = MAX_PREVIEW_DEPTH, maxChars = MAX_PREVIEW_CHARS) {
    let budget = maxChars;
    let truncated = false;

    function prune(node, depth) {
      if (budget <= 0) { truncated = true; return '…'; }
      if (node === null || typeof node !== 'object') {
        const s = typeof node === 'string' && node.length > 400 ? node.slice(0, 400) + '…' : node;
        budget -= String(s).length + 4;
        return s;
      }
      if (depth >= maxDepth) {
        truncated = true;
        return Array.isArray(node) ? `[… ${node.length} 项]` : `{… ${Object.keys(node).length} 键}`;
      }
      if (Array.isArray(node)) {
        const out = [];
        const limit = Math.min(node.length, 60);
        for (let i = 0; i < limit; i++) {
          if (budget <= 0) { truncated = true; out.push(`… 其余 ${node.length - i} 项`); break; }
          out.push(prune(node[i], depth + 1));
        }
        if (node.length > limit) { truncated = true; out.push(`… 其余 ${node.length - limit} 项`); }
        return out;
      }
      const keys = Object.keys(node);
      const out = Object.create(null);
      const limit = Math.min(keys.length, 60);
      for (let i = 0; i < limit; i++) {
        if (budget <= 0) { truncated = true; out['…'] = `其余 ${keys.length - i} 键`; break; }
        const k = keys[i];
        budget -= k.length + 6;
        Object.defineProperty(out, k, { value: prune(node[k], depth + 1), enumerable: true, configurable: true, writable: true });
      }
      if (keys.length > limit) { truncated = true; out['…'] = `其余 ${keys.length - limit} 键`; }
      return out;
    }

    const pruned = prune(value, 0);
    let formatted = JSON.stringify(pruned, null, 2);
    if (formatted.length > maxChars) {
      formatted = formatted.slice(0, maxChars) + '\n…';
    } else if (truncated && !formatted.includes('…')) {
      formatted += '\n…';
    }
    return formatted;
  }

  function inspectJwt(text) {
    if (!/^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/.test(text)) return null;
    if (text.length > 16384) return null;
    const [h, p] = text.split('.');
    try {
      const header = JSON.parse(decodeBase64Url(h));
      const payload = JSON.parse(decodeBase64Url(p));
      if (!header || typeof header !== 'object' || !payload || typeof payload !== 'object') return null;
      const exp = Number(payload.exp);
      let expLabel = '';
      if (Number.isFinite(exp) && exp > 0) {
        const expMs = exp * 1000;
        const expDate = new Date(expMs);
        if (!Number.isNaN(expDate.getTime())) {
          const formatted = formatDateTime(expDate);
          expLabel = expMs < Date.now() ? '已过期' : (formatted ? `有效至 ${formatted}` : '');
        }
      }
      const summary = [header.alg ? `JWT ${header.alg}` : 'JWT', payload.sub ? `sub=${payload.sub}` : '', expLabel].filter(Boolean).join(' · ');
      return {
        type: 'jwt',
        badge: 'JWT',
        summary,
        decoded: boundedFormatJson({ header, payload })
      };
    } catch {
      return null;
    }
  }

  function inspectTimestamp(text) {
    if (!/^\d{10}$|^\d{13}$/.test(text)) return null;
    const num = Number(text);
    const ms = text.length === 10 ? num * 1000 : num;
    if (ms < 946684800000 || ms > 4102444800000) return null;
    const dt = new Date(ms);
    if (Number.isNaN(dt.getTime())) return null;
    const local = formatDateTime(dt);
    return {
      type: 'timestamp',
      badge: text.length === 10 ? '时间戳(秒)' : '时间戳(毫秒)',
      summary: local,
      decoded: `${local}\nISO: ${dt.toISOString()}`
    };
  }

  function inspectCron(text) {
    const parts = text.split(/\s+/);
    if (parts.length !== 5) return null;
    const fieldRe = /^(\*|\d+(-\d+)?(,\d+(-\d+)?)*)(\/\d+)?$/;
    if (!parts.every(p => fieldRe.test(p))) return null;
    if (parts.every(p => /^\d+$/.test(p))) return null;
    const [min, hour, dom, mon, dow] = parts;
    let desc = '';
    if (min.startsWith('*/') && hour === '*' && dom === '*' && mon === '*' && dow === '*') {
      desc = `每 ${min.slice(2)} 分钟执行`;
    } else if (/^\d+$/.test(min) && /^\d+$/.test(hour) && dom === '*' && mon === '*' && dow === '*') {
      desc = `每天 ${hour.padStart(2, '0')}:${min.padStart(2, '0')} 执行`;
    } else if (/^\d+$/.test(min) && hour.startsWith('*/') && dom === '*' && mon === '*' && dow === '*') {
      desc = `每 ${hour.slice(2)} 小时的第 ${min} 分执行`;
    } else {
      desc = `分:${min} 时:${hour} 日:${dom} 月:${mon} 周:${dow}`;
    }
    return {
      type: 'cron',
      badge: 'Cron',
      summary: desc,
      decoded: `${text}\n${desc}`
    };
  }

  function inspectUuid(text) {
    const m = /^[0-9a-f]{8}-[0-9a-f]{4}-([1-8])[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.exec(text);
    if (!m) return null;
    return {
      type: 'uuid',
      badge: `UUID v${m[1]}`,
      summary: text.toLowerCase(),
      decoded: text.toLowerCase()
    };
  }

  function inspectJson(text) {
    if (text.length < 2 || text.length > 100000) return null;
    const first = text[0];
    if (first !== '{' && first !== '[') return null;
    try {
      const parsed = JSON.parse(text);
      if (parsed === null || typeof parsed !== 'object') return null;
      const summary = Array.isArray(parsed)
        ? `数组 · ${parsed.length} 项`
        : `对象 · ${Object.keys(parsed).length} 键`;
      return {
        type: 'json',
        badge: 'JSON',
        summary,
        decoded: boundedFormatJson(parsed)
      };
    } catch {
      return null;
    }
  }

  function inspectContent(rawText) {
    const text = String(rawText || '').trim();
    if (!text) return null;
    const ts = inspectTimestamp(text);
    if (ts) return ts;
    const jwt = inspectJwt(text);
    if (jwt) return jwt;
    const uuid = inspectUuid(text);
    if (uuid) return uuid;
    const cron = inspectCron(text);
    if (cron) return cron;
    const json = inspectJson(text);
    if (json) return json;
    const url = purifyUrl(text);
    if (url) {
      return {
        type: url.dirty ? 'dirty-url' : 'url',
        badge: url.dirty ? '可净化链接' : url.host,
        summary: url.dirty ? `去 ${url.removedParams.length} 追踪参数${url.hadShareWrapper ? ' + 分享前缀' : ''}` : url.host,
        decoded: url.cleanUrl,
        actionLabel: url.dirty ? '净化并复制' : '',
        actionText: url.cleanUrl
      };
    }
    const lines = text.split(/\r?\n/);
    if (lines.length >= 3 && /[{};()=>]|function\s|const\s|import\s|def\s|class\s/.test(text)) {
      return {
        type: 'code',
        badge: `代码 · ${lines.length} 行`,
        summary: `${lines.length} 行代码片段`,
        decoded: text.slice(0, MAX_PREVIEW_CHARS)
      };
    }
    return null;
  }

  class PasteStack {
    constructor(max = 20) {
      this.max = max;
      this._queue = [];
    }
    push(item) {
      if (!item || !item.id) return false;
      if (this._queue.some(entry => entry.id === item.id)) return false;
      if (this._queue.length >= this.max) return false;
      this._queue.push(item);
      return true;
    }
    remove(id) {
      const idx = this._queue.findIndex(entry => entry.id === id);
      if (idx < 0) return false;
      this._queue.splice(idx, 1);
      return true;
    }
    toggle(item) {
      if (!item || !item.id) return false;
      if (this.indexOf(item.id) >= 0) {
        this.remove(item.id);
        return false;
      }
      return this.push(item);
    }
    shift() {
      return this._queue.shift() || null;
    }
    peek() {
      return this._queue[0] || null;
    }
    indexOf(id) {
      return this._queue.findIndex(entry => entry.id === id);
    }
    clear() {
      this._queue.length = 0;
    }
    items() {
      return this._queue.slice();
    }
    get size() {
      return this._queue.length;
    }
  }

  return {
    purifyUrl,
    inspectContent,
    boundedFormatJson,
    PasteStack
  };
});
