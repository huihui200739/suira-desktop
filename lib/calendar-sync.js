'use strict';

const crypto = require('node:crypto');
const dns = require('node:dns').promises;
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { parseIcs } = require('./ics-parser');

const MAX_ICS_BYTES = 2 * 1024 * 1024;
const { fetchWithRetry, getKeepAliveAgents, isTransientHttpStatus, isTransientNetworkError, computeBackoffMs } = require('./net-resilience');

const DEFAULT_TIMEOUT_MS = 10000;
const SYNC_INTERVAL_MS = 30 * 60 * 1000;

function ipv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let val = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    val = ((val << 8) | n) >>> 0;
  }
  return val;
}

function ipv4InCidr(ipInt, baseStr, prefix) {
  const base = ipv4ToInt(baseStr);
  if (base === null) return false;
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return ((ipInt & mask) >>> 0) === ((base & mask) >>> 0);
}

const PRIVATE_IPV4_CIDRS = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
];

function ipv6ToBigInt(rawIp) {
  const ip = String(rawIp || '').split('%')[0].toLowerCase();
  if (!net.isIPv6(ip)) return null;
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side) => {
    if (!side) return [];
    const tokens = side.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = ipv4ToInt(tok);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };
  const left = parseSide(halves[0]);
  const right = halves.length === 2 ? parseSide(halves[1]) : [];
  if (!left || !right) return null;
  let groups;
  if (halves.length === 1) {
    if (left.length !== 8) return null;
    groups = left;
  } else {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array(missing).fill(0), ...right];
  }
  let res = 0n;
  for (const g of groups) res = (res << 16n) | BigInt(g);
  return res;
}

function ipv6InCidr(val, baseStr, prefix) {
  const base = ipv6ToBigInt(baseStr);
  if (base === null) return false;
  const shift = BigInt(128 - prefix);
  return (val >> shift) === (base >> shift);
}

const RESERVED_IPV6_CIDRS = [
  ['::', 128],
  ['::1', 128],
  ['::ffff:0:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8]
];

function isPrivateIp(ip) {
  if (!ip || typeof ip !== 'string') return true;
  const clean = ip.trim().replace(/^\[|\]$/g, '').split('%')[0];
  if (net.isIPv4(clean)) {
    const v4 = ipv4ToInt(clean);
    if (v4 === null) return true;
    return PRIVATE_IPV4_CIDRS.some(([base, prefix]) => ipv4InCidr(v4, base, prefix));
  }
  if (net.isIPv6(clean)) {
    const v6 = ipv6ToBigInt(clean);
    if (v6 === null) return true;
    // IPv4-mapped IPv6 (::ffff:0:0/96): delegate to IPv4 CIDR rules.
    if (ipv6InCidr(v6, '::ffff:0:0', 96)) {
      const v4 = Number(v6 & 0xffffffffn) >>> 0;
      return PRIVATE_IPV4_CIDRS.some(([base, prefix]) => ipv4InCidr(v4, base, prefix));
    }
    if (RESERVED_IPV6_CIDRS.some(([base, prefix]) => ipv6InCidr(v6, base, prefix))) return true;
    // Only Global Unicast 2000::/3 is publicly routable.
    if (!ipv6InCidr(v6, '2000::', 3)) return true;
    return false;
  }
  return true;
}

function normalizeSubscriptionUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed || trimmed.length > 2048) return { ok: false, error: '请输入有效的日历订阅地址' };
  const normalized = trimmed.replace(/^webcal:\/\//i, 'https://');
  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    return { ok: false, error: '日历订阅地址格式无效' };
  }
  if (!['https:', 'http:'].includes(parsed.protocol)) {
    return { ok: false, error: '仅支持 https:// 或 webcal:// 日历订阅地址' };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return { ok: false, error: '不允许订阅本地回环或内网地址' };
  }
  if (net.isIP(host) && isPrivateIp(host)) {
    return { ok: false, error: '不允许订阅内网 IP 地址' };
  }
  return { ok: true, url: parsed.toString(), parsed, host };
}

async function resolveVerifiedPublicAddress(hostname, lookupImpl, deadlineMs) {
  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) throw new Error('拒绝访问内网地址');
    return { address: hostname, family: net.isIP(hostname) };
  }
  const remaining = Math.max(200, deadlineMs - Date.now());
  const lookupPromise = lookupImpl(hostname, { all: true });
  const records = await Promise.race([
    lookupPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('订阅域名解析超时')), remaining))
  ]);
  const list = Array.isArray(records) ? records : [records];
  if (!list.length) throw new Error('无法解析订阅域名');
  for (const rec of list) {
    if (!rec?.address || isPrivateIp(rec.address)) {
      throw new Error('订阅域名解析到内网或保留地址，已阻止');
    }
  }
  return { address: list[0].address, family: list[0].family || net.isIP(list[0].address) || 4 };
}

/**
 * Direct pinned-IP HTTP/HTTPS request preserving original hostname for TLS SNI/cert validation,
 * forbidding redirects, and streaming with strict 2 MiB cutoff.
 */
function requestPinnedIcs(parsedUrl, pinned, deadlineMs) {
  return new Promise((resolve, reject) => {
    const mod = parsedUrl.protocol === 'https:' ? https : http;
    const remaining = Math.max(200, deadlineMs - Date.now());
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const cleanHost = parsedUrl.hostname.replace(/^\[|\]$/g, '');
    const isIpHost = Boolean(net.isIP(cleanHost));
    const agents = getKeepAliveAgents();
    const req = mod.request({
      protocol: parsedUrl.protocol,
      hostname: cleanHost,
      port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: 'GET',
      agent: parsedUrl.protocol === 'https:' ? agents.httpsAgent : agents.httpAgent,
      family: pinned.family,
      servername: (parsedUrl.protocol === 'https:' && !isIpHost) ? cleanHost : undefined,
      headers: {
        Host: parsedUrl.host,
        Accept: 'text/calendar, text/plain;q=0.9, */*;q=0.1',
        'User-Agent': 'Suira-CalendarSync/1.0'
      },
      lookup: (_host, opts, cb) => {
        if (typeof opts === 'function') {
          opts(null, pinned.address, pinned.family);
          return;
        }
        if (opts && opts.all) {
          cb(null, [{ address: pinned.address, family: pinned.family }]);
          return;
        }
        cb(null, pinned.address, pinned.family);
      }
    }, (res) => {
      const code = Number(res.statusCode) || 0;
      if (code >= 300 && code < 400) {
        res.resume();
        done(new Error('订阅地址不支持重定向'));
        return;
      }
      if (code < 200 || code >= 300) {
        res.resume();
        done(Object.assign(new Error(`订阅源返回状态码 ${code || '未知'}`), { statusCode: code }));
        return;
      }
      const chunks = [];
      let totalBytes = 0;
      res.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_ICS_BYTES) {
          res.destroy();
          req.destroy();
          done(new Error('订阅日历体积超过 2MB 上限'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => done(null, Buffer.concat(chunks).toString('utf8')));
      res.on('error', (err) => done(err));
    });
    const timer = setTimeout(() => {
      req.destroy();
      done(new Error('订阅请求超时'));
    }, remaining);
    if (timer.unref) timer.unref();
    req.on('error', (err) => done(err));
    req.end();
  });
}

async function readBoundedFetchText(res, maxBytes) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error('订阅日历体积超过 2MB 上限');
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('订阅日历体积超过 2MB 上限');
  return text;
}

async function fetchRemoteIcs(rawUrl, { fetchImpl = null, lookupImpl = dns.lookup, timeoutMs = DEFAULT_TIMEOUT_MS, skipDnsCheck = false, maxRetries = 2 } = {}) {
  const checked = normalizeSubscriptionUrl(rawUrl);
  if (!checked.ok) return checked;
  const deadlineMs = Date.now() + Math.max(500, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
  let pinned = null;
  if (!skipDnsCheck) {
    try {
      pinned = await resolveVerifiedPublicAddress(checked.host, lookupImpl, deadlineMs);
    } catch (error) {
      return { ok: false, error: error.message || '域名安全校验失败' };
    }
  }
  try {
    let text;
    if (typeof fetchImpl === 'function') {
      const res = await fetchWithRetry(fetchImpl, checked.url, {
        method: 'GET',
        redirect: 'error',
        headers: { Accept: 'text/calendar, text/plain;q=0.9, */*;q=0.1' }
      }, {
        maxRetries,
        timeoutMs: Math.max(200, deadlineMs - Date.now()),
        baseDelayMs: 120
      });
      if (!res || !res.ok || res.redirected) {
        return { ok: false, error: `订阅源返回状态码 ${res?.status || '未知'}` };
      }
      text = await readBoundedFetchText(res, MAX_ICS_BYTES);
    } else {
      const totalAttempts = Math.max(1, 1 + Math.max(0, Number(maxRetries) || 0));
      let lastErr = null;
      for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
        try {
          text = await requestPinnedIcs(checked.parsed, pinned || { address: checked.host, family: 4 }, deadlineMs);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          const retryable = attempt < totalAttempts - 1 && (
            isTransientHttpStatus(err?.statusCode) || isTransientNetworkError(err)
          );
          if (!retryable) throw err;
          const delay = computeBackoffMs(attempt, { baseDelayMs: 120, maxDelayMs: 1500 });
          if (Date.now() + delay >= deadlineMs) throw err;
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
      if (lastErr) throw lastErr;
    }
    if (!/BEGIN:VCALENDAR/i.test(text)) {
      return { ok: false, error: '返回内容不是有效的 ICS 日历格式' };
    }
    const events = parseIcs(text);
    return { ok: true, url: checked.url, events };
  } catch (error) {
    return { ok: false, error: error?.name === 'AbortError' ? '订阅请求超时' : (error?.message || '拉取订阅失败') };
  }
}

function cleanSubscription(input) {
  if (!input || typeof input !== 'object') return null;
  const checked = normalizeSubscriptionUrl(input.url);
  if (!checked.ok) return null;
  const id = typeof input.id === 'string' && /^calsub-[a-zA-Z0-9_-]{1,60}$/.test(input.id)
    ? input.id
    : `calsub-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const name = String(input.name || checked.host).trim().slice(0, 60) || checked.host;
  return {
    id,
    name,
    url: checked.url,
    lastSyncedAt: Number(input.lastSyncedAt) || 0,
    lastError: String(input.lastError || '').slice(0, 200),
    eventCount: Number(input.eventCount) || 0
  };
}

function normalizeIcsUidKey(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length <= 160) return s;
  const hash = crypto.createHash('sha256').update(s).digest('hex').slice(0, 48);
  return `${s.slice(0, 111)}#${hash}`;
}

function mergeSyncedEvents(existingItems, subId, parsedEvents) {
  const existing = Array.isArray(existingItems) ? existingItems : [];
  const byKey = new Map();
  for (const item of existing) {
    const itemSubId = item?.meta?.sourceSubId || item?.sourceSubId;
    const rawUid = item?.meta?.icsUid || item?.icsUid;
    const itemUid = normalizeIcsUidKey(rawUid);
    if (item && itemSubId === subId && itemUid && !byKey.has(itemUid)) {
      byKey.set(itemUid, item);
    }
  }
  const deduped = new Map();
  for (const ev of parsedEvents || []) {
    const uid = normalizeIcsUidKey(ev.uid || `${ev.date}|${ev.time || ''}|${ev.title}`);
    if (!uid) continue;
    const prev = byKey.get(uid);
    const prevDone = prev?.meta ? Boolean(prev.meta.done) : Boolean(prev?.done);
    const prevCategory = prev?.meta?.category || prev?.category;
    const prevPriority = prev?.meta?.priority || prev?.priority;
    deduped.set(uid, {
      ...(prev ? { id: prev.id } : {}),
      title: ev.title,
      text: ev.notes || '',
      date: ev.date,
      time: ev.time || '',
      location: ev.location || '',
      done: prevDone,
      ...(prevCategory ? { category: prevCategory } : {}),
      ...(prevPriority ? { priority: prevPriority } : {}),
      sourceSubId: subId,
      icsUid: uid
    });
  }
  return [...deduped.values()];
}

function findDuplicateSyncedIds(existingItems, subId) {
  const existing = Array.isArray(existingItems) ? existingItems : [];
  const kept = new Set();
  const duplicateIds = [];
  for (const item of existing) {
    const itemSubId = item?.meta?.sourceSubId || item?.sourceSubId;
    const rawUid = item?.meta?.icsUid || item?.icsUid;
    const itemUid = normalizeIcsUidKey(rawUid);
    if (!item || itemSubId !== subId || !itemUid) continue;
    if (kept.has(itemUid)) {
      if (item.id) duplicateIds.push(item.id);
    } else {
      kept.add(itemUid);
    }
  }
  return duplicateIds;
}

function applySyncedEventsToWorkspace(workspace, subId, parsedEvents) {
  const existing = workspace.list('calendar');
  const duplicateIds = findDuplicateSyncedIds(existing, subId);
  let failed = parsedEvents.truncated ? 1 : 0, added = 0, updatedCount = 0;
  let reason = failed ? '日程超出单次同步上限' : '';
  let removedDuplicates = 0;
  for (const dupId of duplicateIds) {
    try {
      workspace.remove('calendar', dupId);
      removedDuplicates += 1;
    } catch (e) { failed++; reason = e.message; }
  }
  // Retain local notes on explicitly canceled events, but stop their reminders.
  const canceled = new Set((parsedEvents.canceled || []).map(normalizeIcsUidKey));
  if (canceled.size) for (const item of existing) {
    const meta = item.meta || {};
    if (meta.sourceSubId !== subId || !meta.icsUid || meta.done) continue;
    const series = meta.icsUid.replace(/@\d{8}(?:T\d{6}Z?)?$/, '');
    if (!canceled.has(meta.icsUid) && !canceled.has(series)) continue;
    try {
      workspace.save('calendar',{...meta,id:item.id,title:item.title,text:item.text,done:true});
    } catch (e) { failed++; reason=e.message; }
  }
  const merged = mergeSyncedEvents(existing, subId, parsedEvents);
  let synced = 0;
  for (const ev of merged) {
    try {
      workspace.save('calendar', ev);
      synced += 1;
      if (ev.id) updatedCount++; else added++;
    } catch (e) { failed++; reason = e.message; }
  }
  const skipped = parsedEvents.length - merged.length;
  const error = failed ? '已同步 ' + synced + ' 条，失败 ' + failed + ' 项：' + reason : '';
  return { synced, removedDuplicates, failed, added, updatedCount, skipped, error };
}

module.exports = {
  MAX_ICS_BYTES,
  SYNC_INTERVAL_MS,
  isPrivateIp,
  normalizeSubscriptionUrl,
  normalizeIcsUidKey,
  findDuplicateSyncedIds,
  applySyncedEventsToWorkspace,
  fetchRemoteIcs,
  cleanSubscription,
  mergeSyncedEvents
};
