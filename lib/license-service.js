'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const os = require('node:os');

const deviceName = os.hostname();
let deviceHash;
const PRO_TRIAL_LIMIT = 3;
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

function portalBase() {
  return process.env.SUIRA_LICENSE_API_BASE?.replace(/\/+$/, '') || 'https://suira-pay.3101187471.workers.dev';
}

function normalizeLicenseKey(raw) {
  const key = typeof raw === 'string' ? raw.trim() : '';
  if (!/^[a-zA-Z0-9._:@-]{3,128}$/.test(key)) return '';
  return /^suira-/i.test(key) ? key.toUpperCase() : key;
}

function extractProtocolKey(input) {
  for (const raw of Array.isArray(input) ? input : [input]) {
    if (typeof raw !== 'string' || !/^suira:\/\/activate\?/i.test(raw)) continue;
    const query = new URLSearchParams(raw.slice(raw.indexOf('?') + 1).split('#', 1)[0]);
    for (const name of ['key', 'licenseKey', 'buyerId']) {
      const key = normalizeLicenseKey(query.get(name));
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
  return typeof saved?.licenseKey === 'string' && Boolean(saved.licenseKey)
    && typeof saved.licenseToken === 'string' && saved.licenseToken.startsWith('SL1.')
    && (!saved.deviceHash || saved.deviceHash === getDeviceHash());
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

async function post(action, payload) {
  const response = await fetch(`${portalBase()}/api/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(15000)
  });
  return await response.json();
}

// purchase.consult is read-only. A valid local SL1 credential remains
// authoritative when the portal is unavailable or the order cannot be checked.
async function verify(store) {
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

async function activate(store, rawKey) {
  const key = normalizeLicenseKey(rawKey);
  if (!key) return { ok: true, activated: false, code: 'INVALID_KEY', message: '请输入正确的许可证密钥（例如 SUIRA-XXXX-XXXX-XXXX）。' };
  const hash = getDeviceHash();
  let reply;
  try {
    reply = await post('activate', { licenseKey: key, deviceHash: hash, deviceName });
  } catch {
    return { ok: false, activated: false, code: 'NETWORK_ERROR', message: '无法连接授权服务器，请检查网络连接。' };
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
  const licenseKey = readSettings(store).license?.licenseKey;
  if (licenseKey) {
    try { await post('deactivate', { licenseKey, deviceHash: getDeviceHash() }); }
    catch { /* Clear the local license even if the portal is unavailable. */ }
  }
  await store.updateSettings({ license: null });
  return { ok: true, deactivated: true, activated: false, plan: 'free' };
}

module.exports = { normalizeLicenseKey, extractProtocolKey, getStatus, activate, deactivate, buildBuyUrl,
  PRO_FEATURES, PRO_TRIAL_LIMIT, getTrialSummary, consumeTrial, verify };
