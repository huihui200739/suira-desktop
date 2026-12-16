'use strict';

const { execFileSync } = require('node:child_process');
const { createHash, createPublicKey, verify: cryptoVerify } = require('node:crypto');
const os = require('node:os');

const deviceName = os.hostname();
let deviceHash;
const PRO_TRIAL_LIMIT = 3;
const DEFAULT_PORTAL_BASES = Object.freeze([
  'https://suira-pay.3101187471.workers.dev'
]);
const OFFLINE_SIGNING_DOMAIN = 'suira-offline-v1:';
const DEFAULT_OFFLINE_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEAF9Wx0lv1FQpAo5Gy72RuXHiuxQHL+eIiTQPFBYOv/VI=',
  '-----END PUBLIC KEY-----'
].join('\n');
let cachedOfflinePublicKeyPem = '';
let cachedOfflinePublicKeyObj = null;
const PRO_FEATURES = Object.freeze({
  'long-capture': '长截图',
  'stepshot-recorder': '步骤图与轻量录屏',
  'lan-transfer': '局域网快传',
  'context-capsule': '工作现场胶囊',
  'keymap-pro': '键位海报名片与键位包',
  'translate-voice': '截图翻译与语音输入',
  'snippets-snap': '快捷短语与窗口排布'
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

  const boundDevice = typeof payload.deviceHash === 'string' ? payload.deviceHash.trim().toLowerCase() : '';
  const targetDevice = typeof expectedDeviceHash === 'string' ? expectedDeviceHash.trim().toLowerCase() : '';
  if (boundDevice && targetDevice && boundDevice !== targetDevice) {
    return { valid: false, code: 'DEVICE_MISMATCH', message: '该离线激活码已绑定其他电脑，无法在当前设备使用。' };
  }

  const now = typeof options.now === 'number' ? options.now : Date.now();
  const expiresAt = typeof payload.expiresAt === 'string' ? payload.expiresAt.trim() : '';
  if (expiresAt) {
    const expiresMs = Date.parse(expiresAt);
    if (!Number.isFinite(expiresMs) || now > expiresMs) {
      return { valid: false, code: 'OFFLINE_LICENSE_EXPIRED', message: '该离线激活码已过期，请联系获取新的激活码。' };
    }
  }

  const maxDevices = Number.isInteger(payload.maxDevices) && payload.maxDevices > 0 ? payload.maxDevices : 2;
  const issuedAt = typeof payload.issuedAt === 'string' ? payload.issuedAt.trim() : '';
  const grant = typeof payload.grant === 'string' && payload.grant.trim() ? payload.grant.trim() : 'offline';
  return {
    valid: true,
    token,
    licenseKey,
    maxDevices,
    issuedAt,
    expiresAt,
    deviceHash: boundDevice,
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

function buildBuyUrl(hintKey) {
  const key = normalizeLicenseKey(hintKey);
  return `${portalBase()}/${key ? `?key=${encodeURIComponent(key)}` : ''}#checkout`;
}

function isActivated(saved = {}) {
  if (typeof saved?.licenseKey !== 'string' || !saved.licenseKey) return false;
  if (typeof saved?.licenseToken !== 'string') return false;
  const currentDevice = getDeviceHash();
  if (saved.deviceHash && saved.deviceHash !== currentDevice) return false;
  if (saved.licenseToken.startsWith('SL1.')) return true;
  if (saved.licenseToken.startsWith('SO1.')) {
    const checked = verifyOfflineLicenseToken(saved.licenseToken, currentDevice);
    return checked.valid && checked.licenseKey === saved.licenseKey;
  }
  return false;
}

function trialStatus(settings, featureId, pro) {
  const count = settings.proTrials?.[featureId];
  const used = !pro && Number.isInteger(count) ? Math.max(0, Math.min(count, PRO_TRIAL_LIMIT)) : 0;
  return { featureId, label: PRO_FEATURES[featureId], used, limit: PRO_TRIAL_LIMIT, remaining: pro ? null : PRO_TRIAL_LIMIT - used };
}

function readSettings(store) {
  return store.getLicenseSettings?.() ?? store.getSettings();
}

function getTrialSummary(store) {
  const settings = readSettings(store);
  const pro = isActivated(settings.license);
  return Object.fromEntries(Object.keys(PRO_FEATURES).map(id => [id, trialStatus(settings, id, pro)]));
}

async function consumeTrial(store, featureId) {
  if (typeof featureId !== 'string' || !Object.hasOwn(PRO_FEATURES, featureId)) return { allowed: true, pro: false, featureId };
  const consume = (settings, updateSettings) => {
    const pro = isActivated(settings.license);
    const status = trialStatus(settings, featureId, pro);
    if (pro) return { allowed: true, pro, ...status };
    if (!status.remaining) {
      return { allowed: false, pro, exhausted: true, code: 'PRO_TRIAL_EXHAUSTED', ...status,
        message: `「${status.label}」${PRO_TRIAL_LIMIT} 次免费试用已用完，¥9.90 一次性买断随序 Pro 即可永久无限使用。` };
    }
    status.used++;
    status.remaining--;
    const result = { allowed: true, pro, trial: true, ...status,
      message: `${status.label} · 免费试用剩余 ${status.remaining} 次（激活 Pro 永久无限使用）` };
    const write = updateSettings({ proTrials: { ...settings.proTrials, [featureId]: status.used } });
    return write?.then ? write.then(() => result) : result;
  };
  if (store.mutateLicenseSettings) return store.mutateLicenseSettings(consume);
  const write = Promise.resolve(trialWrites.get(store)).catch(() => {}).then(() =>
    consume(store.getSettings(), patch => store.updateSettings(patch)));
  trialWrites.set(store, write);
  return write;
}

function getStatus(store, pendingKey = '') {
  const settings = readSettings(store);
  const saved = settings.license ?? {};
  const hash = getDeviceHash();
  const activated = isActivated(saved);
  return {
    activated, plan: activated ? 'pro' : 'free',
    licenseKey: activated ? saved.licenseKey : '', maskedKey: activated ? maskKey(saved.licenseKey) : '',
    deviceHash: hash, deviceName,
    maxDevices: Number.isInteger(saved.maxDevices) ? saved.maxDevices : 2,
    activeDevices: activated ? (Number.isInteger(saved.activeDevices) ? saved.activeDevices : 1) : 0,
    issuedAt: activated ? (saved.issuedAt ?? '') : '', buyUrl: buildBuyUrl(), pendingKey,
    trials: Object.fromEntries(Object.keys(PRO_FEATURES).map(id => [id, trialStatus(settings, id, activated)]))
  };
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
      body: JSON.stringify(payload),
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
async function verify(store) {
  const local = getStatus(store);
  if (!local.activated) return { ...local, ok: true, verified: false, online: false };
  const saved = readSettings(store).license ?? {};
  if (typeof saved.licenseToken === 'string' && saved.licenseToken.startsWith('SO1.')) {
    return {
      ...local,
      ok: true,
      verified: true,
      online: false,
      offline: true,
      message: '离线 Pro 许可证签名核验通过，本机 Pro 权益有效。'
    };
  }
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

async function activate(store, rawKey) {
  const hash = getDeviceHash();
  if (isOfflineLicenseInput(rawKey)) {
    const verified = verifyOfflineLicenseToken(rawKey, hash);
    if (!verified.valid) {
      return { ok: true, activated: false, code: verified.code, message: verified.message };
    }
    const status = {
      plan: 'pro',
      licenseKey: verified.licenseKey,
      maskedKey: maskKey(verified.licenseKey),
      maxDevices: verified.maxDevices,
      activeDevices: 1,
      issuedAt: verified.issuedAt
    };
    await store.updateSettings({
      license: { ...status, licenseToken: verified.token, deviceHash: hash, offlineGrant: true }
    });
    return { ok: true, activated: true, offline: true, ...status, message: '随序 Pro 离线许可证已激活' };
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

async function deactivate(store) {
  const saved = readSettings(store).license ?? {};
  const licenseKey = saved.licenseKey;
  const isOffline = typeof saved.licenseToken === 'string' && saved.licenseToken.startsWith('SO1.');
  if (licenseKey && !isOffline) {
    try { await post('deactivate', { licenseKey, deviceHash: getDeviceHash() }); }
    catch { /* Clear the local license even if the portal is unavailable. */ }
  }
  await store.updateSettings({ license: null });
  return { ok: true, deactivated: true, activated: false, plan: 'free' };
}

module.exports = { normalizeLicenseKey, normalizeOfflineLicenseToken, verifyOfflineLicenseToken,
  extractProtocolKey, getStatus, activate, deactivate, buildBuyUrl, portalBases,
  OFFLINE_SIGNING_DOMAIN, DEFAULT_OFFLINE_PUBLIC_KEY_PEM,
  PRO_FEATURES, PRO_TRIAL_LIMIT, getTrialSummary, consumeTrial, verify };
