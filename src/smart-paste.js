'use strict';

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.SuiraSmartPaste = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  const TRACKING_PARAMS = new Set([
    'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id', 'utm_name',
    'fbclid', 'gclid', 'dclid', 'msclkid', 'yclid', 'mc_cid', 'mc_eid',
    'spm', 'spm_id_from', 'vd_source', 'share_source', 'share_medium', 'share_plat',
    'share_session_id', 'share_tag', 'share_from', 'from_spmid', 'buvid', 'mid',
    'xsec_token', 'xsec_source', 'xhsshare', 'appuid', 'apptime', 'igshid', 'si',
    'ref', 'ref_src', 'ref_url', 's', 't', 'feature', '_hsenc', '_hsmi', 'mkt_tok'
  ]);

  function purifyUrl(rawText) {
    const text = String(rawText || '').trim();
    if (!text || text.length > 4096) return null;
    const urlMatch = text.match(/https?:\/\/[^\s<>"'\u3000-\u303f\uff00-\uff65]+/i);
    if (!urlMatch) return null;
    const rawUrl = urlMatch[0].replace(/[.,;!?)\]}]+$/g, '');
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return null;
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    const removedParams = [];
    for (const key of [...parsed.searchParams.keys()]) {
      const lower = key.toLowerCase();
      if (lower.startsWith('utm_') || TRACKING_PARAMS.has(lower)) {
        parsed.searchParams.delete(key);
        removedParams.push(key);
      }
    }
    const cleanUrl = parsed.toString();
    const hadShareWrapper = text !== rawUrl;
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

  function inspectJwt(text) {
    if (!/^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/.test(text)) return null;
    const [h, p] = text.split('.');
    try {
      const header = JSON.parse(decodeBase64Url(h));
      const payload = JSON.parse(decodeBase64Url(p));
      if (!header || typeof header !== 'object' || !payload || typeof payload !== 'object') return null;
      const exp = Number(payload.exp);
      let expLabel = '';
      if (Number.isFinite(exp) && exp > 0) {
        const expMs = exp * 1000;
        expLabel = expMs < Date.now() ? '已过期' : `有效至 ${formatDateTime(new Date(expMs))}`;
      }
      const summary = [header.alg ? `JWT ${header.alg}` : 'JWT', payload.sub ? `sub=${payload.sub}` : '', expLabel].filter(Boolean).join(' · ');
      return {
        type: 'jwt',
        badge: 'JWT',
        summary,
        decoded: JSON.stringify({ header, payload }, null, 2)
      };
    } catch {
      return null;
    }
  }

  function formatDateTime(date) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function inspectTimestamp(text) {
    if (!/^\d{10}$|^\d{13}$/.test(text)) return null;
    const num = Number(text);
    const ms = text.length === 10 ? num * 1000 : num;
    if (ms < 946684800000 || ms > 4102444800000) return null; // 2000 ~ 2100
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
    if (parts.every(p => /^\d+$/.test(p))) return null; // avoid matching 5 plain numbers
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
        decoded: JSON.stringify(parsed, null, 2)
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
        decoded: text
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
    PasteStack
  };
});
