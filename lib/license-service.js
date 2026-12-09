'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const os = require('node:os');

const deviceName = os.hostname();
let deviceHash;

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

function getStatus(store, pendingKey = '') {
  const saved = store.getSettings().license ?? {};
  const hash = getDeviceHash();
  const activated = typeof saved.licenseKey === 'string' && Boolean(saved.licenseKey)
    && typeof saved.licenseToken === 'string' && saved.licenseToken.startsWith('SL1.')
    && (!saved.deviceHash || saved.deviceHash === hash);
  return {
    activated, plan: activated ? 'pro' : 'free',
    licenseKey: activated ? saved.licenseKey : '', maskedKey: activated ? maskKey(saved.licenseKey) : '',
    deviceHash: hash, deviceName,
    maxDevices: Number.isInteger(saved.maxDevices) ? saved.maxDevices : 2,
    activeDevices: activated ? (Number.isInteger(saved.activeDevices) ? saved.activeDevices : 1) : 0,
    issuedAt: activated ? (saved.issuedAt ?? '') : '', buyUrl: buildBuyUrl(), pendingKey
  };
}

async function post(action, payload) {
  const response = await fetch(`${portalBase()}/api/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(15000)
  });
  return await response.json();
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
  const licenseKey = store.getSettings().license?.licenseKey;
  if (licenseKey) {
    try { await post('deactivate', { licenseKey, deviceHash: getDeviceHash() }); }
    catch { /* Clear the local license even if the portal is unavailable. */ }
  }
  await store.updateSettings({ license: null });
  return { ok: true, deactivated: true, activated: false, plan: 'free' };
}

module.exports = { normalizeLicenseKey, extractProtocolKey, getStatus, activate, deactivate, buildBuyUrl };
