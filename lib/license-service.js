'use strict';

const { execFileSync } = require('node:child_process');
const { createHash, createPublicKey, verify: cryptoVerify } = require('node:crypto');
const os = require('node:os');
const { dailyGrant } = require('./daily-grant');

const deviceName = os.hostname();
let deviceHash;
const DEFAULT_PORTAL_BASES = Object.freeze([
  'https://suira.me',
  'https://suira-pay.3101187471.workers.dev'
]);
const OFFLINE_SIGNING_DOMAIN = 'suira-offline-v1:';
const CLOCK_ROLLBACK_TOLERANCE_MS = 5 * 60 * 1000;
const DEFAULT_OFFLINE_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEAF9Wx0lv1FQpAo5Gy72RuXHiuxQHL+eIiTQPFBYOv/VI=',
  '-----END PUBLIC KEY-----'
].join('\n');
let cachedOfflinePublicKeyPem = '';
let cachedOfflinePublicKeyObj = null;
let processClockFloorMs = Date.now();
const PRO_FEATURES = Object.freeze({
  voice: { label: '语音输入', limit: 5 },
  writing: { label: 'AI 写作', limit: 5 }
});
const FREE_AUTOMATION_LIMITS = Object.freeze({
  recipes: 2,
  snippets: 5
});
const trialWrites = new WeakMap();

function getDeviceHash() {
  if (deviceHash) return deviceHash;
  let machineGuid = deviceName;
  if (process.platform === 'win32') {
    try {
      const output = execFileSync('reg.exe', [
        'query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64'
      ], { encoding: 'utf8', windowsHide: true });
      machineGuid = output.match(/\bMachineGuid\s+REG_SZ\s+([^\r\n]+)/i)?.[1].trim() || machineGuid;
    } catch { /* Use the host name when the registry value is unavailable. */ }
  }
  deviceHash = createHash('sha256').update(`suira-device-v1:${machineGuid}`).digest('hex').slice(0, 32);
  return deviceHash;
}

function parseBaseUrls(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const seen = new Set();
  const urls = [];
  for (const part of raw.split(/[\s,;]+/)) {
    const cleaned = part.trim().replace(/\/+$/, '');
    if (!cleaned || !/^https?:\/\/[^/\s]+/i.test(cleaned) || seen.has(cleaned)) continue;
    seen.add(cleaned);
    urls.push(cleaned);
  }
  return urls;
}

function portalBases() {
  const fromEnv = [
    ...parseBaseUrls(process.env.SUIRA_LICENSE_API_BASE),
    ...parseBaseUrls(process.env.SUIRA_LICENSE_API_BASES)
  ];
  if (fromEnv.length) return [...new Set(fromEnv)];
  return [...DEFAULT_PORTAL_BASES];
}

function portalBase() {
  return portalBases()[0];
}

function getOfflinePublicKey() {
  const pem = (process.env.SUIRA_OFFLINE_LICENSE_PUBLIC_KEY || DEFAULT_OFFLINE_PUBLIC_KEY_PEM)
    .replace(/\\n/g, '\n')
    .trim();
  if (pem !== cachedOfflinePublicKeyPem || !cachedOfflinePublicKeyObj) {
    cachedOfflinePublicKeyObj = createPublicKey(pem);
    cachedOfflinePublicKeyPem = pem;
  }
  return cachedOfflinePublicKeyObj;
}

function normalizeLicenseKey(raw) {
  const key = typeof raw === 'string' ? raw.trim() : '';
  if (!/^[a-zA-Z0-9._:@-]{3,128}$/.test(key)) return '';
  return /^suira-/i.test(key) ? key.toUpperCase() : key;
}

function normalizeOfflineLicenseToken(raw) {
  if (typeof raw !== 'string') return '';
  const compact = raw.replace(/\s+/g, '');
  if (!/^SO1\.[A-Za-z0-9_-]{8,512}\.[A-Za-z0-9_-]{80,100}$/.test(compact)) return '';
  return compact;
}

function isOfflineLicenseInput(raw) {
  return typeof raw === 'string' && /^SO1\./.test(raw.trim());
}

function normalizeDeviceHashList(payload) {
  const candidates = [];
  if (Array.isArray(payload?.deviceHashes)) candidates.push(...payload.deviceHashes);
  if (typeof payload?.deviceHash === 'string' && payload.deviceHash.trim()) candidates.push(payload.deviceHash);
  const seen = new Set();
  const list = [];
  for (const item of candidates) {
    const cleaned = String(item || '').trim().toLowerCase();
    if (!cleaned || !/^[a-z0-9_-]{8,128}$/.test(cleaned) || seen.has(cleaned)) continue;
    seen.add(cleaned);
    list.push(cleaned);
  }
  return list;
}

function verifyOfflineLicenseToken(raw, expectedDeviceHash = getDeviceHash(), options = {}) {
  const token = normalizeOfflineLicenseToken(raw);
  if (!token) {
    return { valid: false, code: 'INVALID_OFFLINE_LICENSE', message: '离线激活码格式无效，请完整复制以 SO1. 开头的激活码。' };
  }
  const [, body, sig] = token.split('.');
  let signatureOk = false;
  try {
    const publicKey = options.publicKey || getOfflinePublicKey();
    signatureOk = cryptoVerify(
      null,
      Buffer.from(`${OFFLINE_SIGNING_DOMAIN}${body}`, 'utf8'),
      publicKey,
      Buffer.from(sig, 'base64url')
    );
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) {
    return { valid: false, code: 'INVALID_OFFLINE_SIGNATURE', message: '离线激活码签名校验失败，请确认已完整复制且未被修改。' };
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, code: 'INVALID_OFFLINE_PAYLOAD', message: '离线激活码内容损坏，无法解析。' };
  }
  const licenseKey = normalizeLicenseKey(payload?.key);
  if (!payload || payload.v !== 1 || payload.plan !== 'pro' || !licenseKey) {
    return { valid: false, code: 'INVALID_OFFLINE_PAYLOAD', message: '离线激活码缺少有效的 Pro 授权字段。' };
  }

  const boundDevices = normalizeDeviceHashList(payload);
  const unbound = payload.unbound === true && boundDevices.length === 0;
  if (!unbound && boundDevices.length === 0) {
    return { valid: false, code: 'UNBOUND_OFFLINE_LICENSE', message: '该离线激活码缺少设备绑定声明，已拒绝激活。' };
  }

  const targetDevice = typeof expectedDeviceHash === 'string' ? expectedDeviceHash.trim().toLowerCase() : '';
  if (boundDevices.length > 0 && targetDevice && !boundDevices.includes(targetDevice)) {
    return { valid: false, code: 'DEVICE_MISMATCH', message: '该离线激活码已绑定其他电脑，无法在当前设备使用。' };
  }

  const rawNow = typeof options.now === 'number' ? options.now : Date.now();
  const clockFloorMs = Number.isFinite(options.clockFloorMs) ? options.clockFloorMs : 0;
  const effectiveNow = Math.max(rawNow, clockFloorMs);
  const issuedAt = typeof payload.issuedAt === 'string' ? payload.issuedAt.trim() : '';
  const issuedMs = issuedAt ? Date.parse(issuedAt) : NaN;
  const expiresAt = typeof payload.expiresAt === 'string' ? payload.expiresAt.trim() : '';
  if (expiresAt) {
    const expiresMs = Date.parse(expiresAt);
    if (!Number.isFinite(expiresMs)) {
      return { valid: false, code: 'INVALID_OFFLINE_PAYLOAD', message: '离线激活码过期时间格式无效。' };
    }
    if (Number.isFinite(issuedMs) && rawNow + CLOCK_ROLLBACK_TOLERANCE_MS < issuedMs) {
      return { valid: false, code: 'CLOCK_ROLLBACK_DETECTED', message: '检测到本机系统时间早于许可证签发时间，请校准系统时钟后再试。' };
    }
    if (clockFloorMs > 0 && rawNow + CLOCK_ROLLBACK_TOLERANCE_MS < clockFloorMs) {
      return { valid: false, code: 'CLOCK_ROLLBACK_DETECTED', message: '检测到本机系统时间回拨，离线限时许可证无法继续使用，请校准系统时钟。' };
    }
    if (effectiveNow > expiresMs) {
      return { valid: false, code: 'OFFLINE_LICENSE_EXPIRED', message: '该离线激活码已过期，请联系获取新的激活码。' };
    }
  }

  const maxDevices = unbound ? 0 : boundDevices.length;
  const grant = typeof payload.grant === 'string' && payload.grant.trim() ? payload.grant.trim() : 'offline';
  return {
    valid: true,
    token,
    licenseKey,
    maxDevices,
    unbound,
    seatEnforced: !unbound,
    boundDevices,
    deviceHash: boundDevices[0] || '',
    issuedAt,
    expiresAt,
    observedNowMs: effectiveNow,
    grant,
    note: typeof payload.note === 'string' ? payload.note.trim() : ''
  };
}

function extractProtocolKey(input) {
  for (const raw of Array.isArray(input) ? input : [input]) {
    if (typeof raw !== 'string' || !/^suira:\/\/activate\?/i.test(raw)) continue;
    const query = new URLSearchParams(raw.slice(raw.indexOf('?') + 1).split('#', 1)[0]);
    for (const name of ['key', 'licenseKey', 'buyerId']) {
      const value = query.get(name);
      const offline = normalizeOfflineLicenseToken(value);
      if (offline) return offline;
      const key = normalizeLicenseKey(value);
      if (key) return key;
    }
  }
  return '';
}

function maskKey(key) {
  return key.length < 10 ? key : `${key.slice(0, 10)}••••${key.slice(-4)}`;
}

function buildBuyUrl(hintKey, base = portalBase()) {
  const key = normalizeLicenseKey(hintKey);
  return `${base}/${key ? `?key=${encodeURIComponent(key)}` : ''}#checkout`;
}

// Probe only the public endpoint, never a key, before opening the browser.
async function reachableBuyUrl(hintKey, request = getFetchImpl()) {
  const bases = portalBases();
  for (const base of bases.length > 1 ? bases : []) {
    try {
      const reply = await request(base + '/api/health', {
        redirect: 'error', signal: AbortSignal.timeout(2400)
      });
      if (reply.ok && (await reply.json()).ok === true) return buildBuyUrl(hintKey, base);
    } catch { /* A network failure on one hostname should not block checkout. */ }
  }
  return buildBuyUrl(hintKey);
}

function getClockFloorMs(settings = {}, now = Date.now(), useProcessFloor = true) {
  if (useProcessFloor) processClockFloorMs = Math.max(processClockFloorMs, now);
  return Math.max(
    useProcessFloor ? processClockFloorMs : 0,
    Number(settings?.license?.clockFloorMs) || 0
  );
}

function isActivated(saved = {}, settings = null, now = Date.now(), useProcessFloor = true) {
  if (typeof saved?.licenseKey !== 'string' || !saved.licenseKey) return false;
  if (typeof saved?.licenseToken !== 'string') return false;
  const currentDevice = getDeviceHash();
  if (saved.deviceHash && saved.deviceHash !== currentDevice) return false;
  if (saved.licenseToken.startsWith('SL1.')) return true;
  if (saved.licenseToken.startsWith('SO1.')) {
    const floor = getClockFloorMs(settings || { license: saved }, now, useProcessFloor);
    const checked = verifyOfflineLicenseToken(saved.licenseToken, currentDevice, { now, clockFloorMs: floor });
    return checked.valid && checked.licenseKey === saved.licenseKey;
  }
  return false;
}

function localDay(now) {
  const date = new Date(now);
  return date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
}

function quotaDay(store, settings, now) {
  const grant = dailyGrant(store);
  if (grant) return grant.readDay(settings.proTrials) || grant.starterDay(settings.proTrials);
  // Standalone builds retain daily allowances. Never refill on date rollback.
  return Math.max(localDay(now), Number(settings.proTrials?.latestDay) || 0);
}

function trialStatus(settings, featureId, pro, day) {
  const { label, limit } = PRO_FEATURES[featureId];
  const count = settings.proTrials?.[featureId];
  // Legacy lifetime counters have no date. Start the daily plan at full allowance.
  const used = !pro && !day ? limit : !pro && count?.day === day && Number.isInteger(count.used)
    ? Math.max(0, Math.min(count.used, limit)) : 0;
  return { featureId, label, used, limit, remaining: pro ? null : limit - used };
}

function readSettings(store) {
  return store.getLicenseSettings?.() ?? store.getSettings();
}

function persistOfflineClockFloor(store, saved, nextFloor, force = false) {
  if (!saved || typeof saved.licenseToken !== 'string' || !saved.licenseToken.startsWith('SO1.') || !saved.expiresAt) {
    return;
  }
  const prevFloor = Number(saved.clockFloorMs) || 0;
  if (!(nextFloor > prevFloor)) return;
  if (!force && nextFloor < prevFloor + 60000) return;
  try {
    if (typeof store?.mutateLicenseSettings === 'function') {
      store.mutateLicenseSettings((current, updateSettings) => {
        const curLicense = current?.license;
        if (!curLicense || curLicense.licenseToken !== saved.licenseToken) return;
        const curFloor = Number(curLicense.clockFloorMs) || 0;
        if (nextFloor <= curFloor) return;
        updateSettings({ license: { ...curLicense, clockFloorMs: nextFloor } });
      });
    } else if (typeof store?.updateSettings === 'function') {
      Promise.resolve(store.updateSettings({ license: { ...saved, clockFloorMs: nextFloor } })).catch(() => {});
    }
  } catch { /* Never fail a read-only status check if the store is read-only or closing. */ }
}

function getTrialSummary(store) {
  const settings = readSettings(store);
  const now = Date.now();
  const pro = isActivated(settings.license, settings, now);
  const floor = getClockFloorMs(settings, now, true);
  persistOfflineClockFloor(store, settings.license, Math.max(now, floor), !pro);
  return Object.fromEntries(Object.keys(PRO_FEATURES).map(id => [id, trialStatus(settings, id, pro, quotaDay(store, settings, now))]));
}

async function consumeTrial(store, featureId, { checkOnly = false } = {}) {
  if (typeof featureId !== 'string' || !Object.hasOwn(PRO_FEATURES, featureId)) return { allowed: true, pro: false, featureId };
  const grant = dailyGrant(store);
  if (grant) {
    const state = readSettings(store);
    if (!isActivated(state.license, state)) {
      const day = quotaDay(store, state, Date.now());
      const pending = grant.refresh(false, !day);
      if (!day || !trialStatus(state, featureId, false, day).remaining) await pending;
    }
  }
  const consume = (settings, updateSettings) => {
    const now = Date.now();
    const pro = isActivated(settings.license, settings, now);
    const saved = settings.license;
    const nextFloor = getClockFloorMs(settings, now, true);
    const shouldPersistFloor = Boolean(
      saved?.licenseToken?.startsWith('SO1.')
      && saved.expiresAt
      && nextFloor > (Number(saved.clockFloorMs) || 0)
      && (!pro || nextFloor >= (Number(saved.clockFloorMs) || 0) + 60000)
    );
    const day = quotaDay(store, settings, now);
    const status = trialStatus(settings, featureId, pro, day);
    if (!pro && !day) return {
      allowed: false, pro, ...status, code: 'GRANT_REQUIRED',
      message: grant?.error() || '请联网自动领取今日免费额度'
    };
    if (pro) {
      if (shouldPersistFloor) {
        const write = updateSettings({ license: { ...saved, clockFloorMs: nextFloor } });
        return write?.then ? write.then(() => ({ allowed: true, pro, ...status })) : { allowed: true, pro, ...status };
      }
      return { allowed: true, pro, ...status };
    }
    if (!status.remaining) {
      if (day === -1) return { allowed: false, pro, ...status, code: 'GRANT_REQUIRED',
        message: '首次离线额度已用完，请联网同步每日额度。' };
      const blocked = { allowed: false, pro, exhausted: true, code: 'PRO_TRIAL_EXHAUSTED', ...status,
        message: `「${status.label}」今天的 ${status.limit} 次免费额度已用完。明天零点恢复，升级 Pro 可不限次数使用。` };
      if (shouldPersistFloor) {
        const write = updateSettings({ license: { ...saved, clockFloorMs: nextFloor } });
        return write?.then ? write.then(() => blocked) : blocked;
      }
      return blocked;
    }
    if (checkOnly) return { allowed: true, pro, ...status };
    status.used++;
    status.remaining--;
    const result = { allowed: true, pro, trial: true, ...status,
      message: `${status.label} · 今日剩余 ${status.remaining}/${status.limit} 次，明天零点恢复` };
    if (day === -1) result.message = status.label + ' · 首次离线剩余 ' + status.remaining + ' 次，联网后同步';
    const patch = { proTrials: { ...settings.proTrials, latestDay: day, [featureId]: { day, used: status.used } } };
    if (shouldPersistFloor) patch.license = { ...saved, clockFloorMs: nextFloor };
    const write = updateSettings(patch);
    return write?.then ? write.then(() => result) : result;
  };
  if (store.mutateLicenseSettings) return store.mutateLicenseSettings(consume);
  const write = Promise.resolve(trialWrites.get(store)).catch(() => {}).then(() =>
    consume(store.getSettings(), patch => store.updateSettings(patch)));
  trialWrites.set(store, write);
  return write;
}

function getStatus(store, pendingKey = '', options = {}) {
  const settings = readSettings(store);
  const saved = settings.license ?? {};
  const hash = getDeviceHash();
  const hasCustomNow = typeof options.now === 'number';
  const now = hasCustomNow ? options.now : Date.now();
  const activated = isActivated(saved, settings, now, !hasCustomNow);
  if (typeof saved.licenseToken === 'string' && saved.licenseToken.startsWith('SO1.') && saved.expiresAt) {
    const floor = getClockFloorMs(settings, now, !hasCustomNow);
    persistOfflineClockFloor(store, saved, Math.max(now, floor), !activated);
  }
  const base = {
    ...(dailyGrant(store) && !activated ? { quotaMode: quotaDay(store, settings, now) === -1 ? 'starter' : 'signed' } : {}),
    activated, plan: activated ? 'pro' : 'free',
    licenseKey: activated ? saved.licenseKey : '', maskedKey: activated ? maskKey(saved.licenseKey) : '',
    deviceHash: hash, deviceName,
    maxDevices: activated && Number.isInteger(saved.maxDevices) ? saved.maxDevices : (Number.isInteger(saved.maxDevices) && saved.maxDevices > 0 ? saved.maxDevices : 2),
    activeDevices: activated ? (Number.isInteger(saved.activeDevices) ? saved.activeDevices : 1) : 0,
    issuedAt: activated ? (saved.issuedAt ?? '') : '', buyUrl: buildBuyUrl(), pendingKey,
    trials: Object.fromEntries(Object.keys(PRO_FEATURES).map(id => [id, trialStatus(settings, id, activated, quotaDay(store, settings, now))]))
  };
  if (activated && typeof saved.licenseToken === 'string' && saved.licenseToken.startsWith('SO1.')) {
    base.offlineGrant = true;
    base.offlineUnbound = Boolean(saved.offlineUnbound);
    if (saved.expiresAt) base.expiresAt = saved.expiresAt;
  }
  return base;
}

function getFetchImpl() {
  if (process.versions?.electron) {
    try {
      const electron = require('electron');
      if (electron?.app?.isReady?.() && typeof electron?.net?.fetch === 'function') {
        return electron.net.fetch.bind(electron.net);
      }
    } catch { /* Fallback to global fetch outside Electron main process. */ }
  }
  return globalThis.fetch;
}

async function postToBase(base, action, payload, timeoutMs = 15000) {
  const fetchImpl = getFetchImpl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${base}/api/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      redirect: 'error', body: JSON.stringify(payload),
      signal: controller.signal
    });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    if (!json || typeof json !== 'object') {
      const err = new Error(`授权服务器返回了非 JSON 响应 (HTTP ${response.status})`);
      err.status = response.status;
      throw err;
    }
    return { status: response.status, json };
  } finally {
    clearTimeout(timer);
  }
}

async function post(action, payload) {
  const bases = portalBases();
  let lastError = null;
  let lastServerReply = null;
  for (let i = 0; i < bases.length; i++) {
    const base = bases[i];
    try {
      const { status, json } = await postToBase(base, action, payload);
      if (status >= 500 && i < bases.length - 1) {
        lastServerReply = json;
        continue;
      }
      return json;
    } catch (err) {
      lastError = err;
    }
  }
  if (lastServerReply) return lastServerReply;
  const reason = lastError?.cause?.code || lastError?.code || lastError?.name || lastError?.message || 'UNKNOWN';
  console.warn(`[license] /api/${action} failed across ${bases.length} endpoint(s): ${reason}`);
  throw lastError || new Error('License portal request failed');
}

// purchase.consult is read-only. A valid local SL1/SO1 credential remains
// authoritative when the portal is unavailable or the order cannot be checked.
async function verify(store, options = {}) {
  const settings = readSettings(store);
  const saved = settings.license ?? {};
  if (typeof saved.licenseToken === 'string' && saved.licenseToken.startsWith('SO1.')) {
    const hasCustomNow = typeof options.now === 'number';
    const now = hasCustomNow ? options.now : Date.now();
    const floor = getClockFloorMs(settings, now, !hasCustomNow);
    const checked = verifyOfflineLicenseToken(saved.licenseToken, getDeviceHash(), { now, clockFloorMs: floor });
    if (saved.expiresAt && Math.max(now, floor) > (Number(saved.clockFloorMs) || 0)) {
      const nextFloor = Math.max(now, floor);
      await store.updateSettings({ license: { ...saved, clockFloorMs: nextFloor } });
    }
    const local = getStatus(store);
    if (!checked.valid || checked.licenseKey !== saved.licenseKey) {
      return {
        ...local,
        activated: false,
        plan: 'free',
        ok: false,
        verified: false,
        online: false,
        offline: true,
        code: checked.code || 'INVALID_OFFLINE_LICENSE',
        message: checked.message || '离线许可证核验失败。'
      };
    }
    return {
      ...local,
      ok: true,
      verified: true,
      online: false,
      offline: true,
      message: checked.unbound
        ? '离线通用赠码签名核验通过，本机 Pro 权益有效。'
        : '离线 Pro 许可证签名与设备绑定核验通过，本机 Pro 权益有效。'
    };
  }
  const local = getStatus(store);
  if (!local.activated) return { ...local, ok: true, verified: false, online: false };
  try {
    const reply = await post('consult', {
      externalBuyerId: local.licenseKey,
      createLinkIfNeeded: false,
      deviceHash: local.deviceHash,
      deviceName: local.deviceName
    });
    const verified = reply?.allowed === true;
    return {
      ...local,
      ok: verified,
      verified,
      online: true,
      activeDevices: Number.isInteger(reply?.activeDevices) ? reply.activeDevices : local.activeDevices,
      maxDevices: Number.isInteger(reply?.maxDevices) ? reply.maxDevices : local.maxDevices,
      message: verified ? '许可证权益已核验，本机 Pro 权益有效。'
        : '线上订单状态暂未确认，本机已保留离线 Pro 权益。'
    };
  } catch {
    return {
      ...local,
      ok: true,
      verified: false,
      online: false,
      offline: true,
      message: '当前无法连接授权服务器，本机已保留离线 Pro 权益。'
    };
  }
}

async function activate(store, rawKey, options = {}) {
  const hash = getDeviceHash();
  if (isOfflineLicenseInput(rawKey)) {
    const settings = readSettings(store);
    const hasCustomNow = typeof options.now === 'number';
    const now = hasCustomNow ? options.now : Date.now();
    const floor = getClockFloorMs(settings, now, !hasCustomNow);
    const verified = verifyOfflineLicenseToken(rawKey, hash, { now, clockFloorMs: floor });
    if (!verified.valid) {
      return { ok: true, activated: false, code: verified.code, message: verified.message };
    }
    const status = {
      plan: 'pro',
      licenseKey: verified.licenseKey,
      maskedKey: maskKey(verified.licenseKey),
      maxDevices: verified.maxDevices,
      activeDevices: 1,
      issuedAt: verified.issuedAt,
      offlineGrant: true,
      offlineUnbound: verified.unbound
    };
    const licenseRecord = { ...status, licenseToken: verified.token, deviceHash: hash };
    const priorFloor = Number(settings?.license?.clockFloorMs) || 0;
    if (verified.expiresAt || priorFloor > 0) {
      licenseRecord.clockFloorMs = Math.max(priorFloor, verified.observedNowMs);
    }
    if (verified.expiresAt) {
      licenseRecord.expiresAt = verified.expiresAt;
      status.expiresAt = verified.expiresAt;
    }
    await store.updateSettings({ license: licenseRecord });
    return {
      ok: true,
      activated: true,
      offline: true,
      ...status,
      message: verified.unbound ? '随序 Pro 离线通用赠码已激活' : '随序 Pro 离线许可证已激活（已绑定本机）'
    };
  }
  const key = normalizeLicenseKey(rawKey);
  if (!key) return { ok: true, activated: false, code: 'INVALID_KEY', message: '请输入正确的许可证密钥（SUIRA-XXXX-...）或离线激活码（SO1. 开头）。' };
  let reply;
  try {
    reply = await post('activate', { licenseKey: key, deviceHash: hash, deviceName });
  } catch {
    return {
      ok: false,
      activated: false,
      code: 'NETWORK_ERROR',
      message: '无法连接授权服务器，请检查网络或代理设置；也可粘贴离线激活码（SO1. 开头）直接激活。'
    };
  }
  const { activated, licenseToken, message, code } = reply ?? {};
  const licenseKey = normalizeLicenseKey(reply?.licenseKey) || key;
  const maxDevices = Number.isInteger(reply?.maxDevices) ? reply.maxDevices : 2;
  const activeDevices = Number.isInteger(reply?.activeDevices) ? reply.activeDevices : 1;
  if (activated !== true || typeof licenseToken !== 'string' || !licenseToken.startsWith('SL1.')) {
    return { ok: true, activated: false, code: code || 'NOT_ACTIVATED', maxDevices, activeDevices,
      message: message || '该许可证密钥尚未完成买断，请先完成支付后再激活。' };
  }
  const status = { plan: 'pro', licenseKey, maskedKey: maskKey(licenseKey), maxDevices, activeDevices, issuedAt: reply.issuedAt ?? '' };
  await store.updateSettings({ license: { ...status, licenseToken, deviceHash: hash } });
  return { ok: true, activated: true, ...status, message: '随序 Pro 许可证已激活' };
}

async function deactivate(store, options = {}) {
  const saved = readSettings(store).license ?? {};
  const licenseKey = saved.licenseKey;
  const isOffline = typeof saved.licenseToken === 'string' && saved.licenseToken.startsWith('SO1.');
  if (licenseKey && !isOffline) {
    try { await post('deactivate', { licenseKey, deviceHash: getDeviceHash() }); }
    catch { /* Clear the local license even if the portal is unavailable. */ }
  }
  const existingFloor = Number(saved.clockFloorMs) || 0;
  const nextLicense = existingFloor > 0
    ? { clockFloorMs: Math.max(existingFloor, typeof options.now === 'number' ? options.now : Date.now()) }
    : null;
  await store.updateSettings({ license: nextLicense });
  return { ok: true, deactivated: true, activated: false, plan: 'free' };
}

module.exports = { normalizeLicenseKey, normalizeOfflineLicenseToken, verifyOfflineLicenseToken,
  extractProtocolKey, getStatus, activate, deactivate, buildBuyUrl, reachableBuyUrl, portalBases,
  OFFLINE_SIGNING_DOMAIN, DEFAULT_OFFLINE_PUBLIC_KEY_PEM,
  PRO_FEATURES, FREE_AUTOMATION_LIMITS, getTrialSummary, consumeTrial, verify, getDeviceHash, isActivated };
