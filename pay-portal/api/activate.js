'use strict';

const crypto = require('node:crypto');
const { getConfig, consultPurchase, sanitizeBuyerId } = require('../lib/alipay-nowpay');
const { isPromoLicenseKey } = require('../lib/promo-licenses');
const { handleOptions, sendJson, readBody, getQuery, formatError } = require('../lib/http');

const MAX_DEVICES = 2;
const seatStore = new Map();

function normalizeKey(raw) {
  let cleaned = String(raw || '').trim();
  if (/^suira-/i.test(cleaned)) cleaned = cleaned.toUpperCase();
  return sanitizeBuyerId(cleaned);
}

function sanitizeDeviceHash(raw) {
  const cleaned = String(raw || '').trim().toLowerCase();
  if (!cleaned) return '';
  if (!/^[a-z0-9_-]{8,128}$/.test(cleaned)) {
    const err = new Error('设备标识格式无效');
    err.code = 'INVALID_DEVICE_HASH';
    throw err;
  }
  return cleaned;
}

function signLicenseToken(payload, secretMaterial) {
  const key = crypto.createHash('sha256').update(`suira-license-v1:${secretMaterial}`, 'utf8').digest();
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', key).update(body, 'utf8').digest('base64url');
  return `SL1.${body}.${sig}`;
}

function maskLicenseKey(key) {
  if (!key || key.length < 10) return key || '';
  return `${key.slice(0, 10)}••••${key.slice(-4)}`;
}

async function activateHandler(req, res) {
  if (handleOptions(req, res)) return;
  const cfg = getConfig();
  try {
    const input = { ...getQuery(req), ...(await readBody(req)) };
    const licenseKey = normalizeKey(input.licenseKey || input.externalBuyerId || input.buyerId || '');
    if (!licenseKey) {
      return sendJson(res, 400, { ok: false, activated: false, code: 'INVALID_BUYER_ID', message: '请输入许可证密钥' });
    }
    const deviceHash = sanitizeDeviceHash(input.deviceHash || '');
    const deviceName = String(input.deviceName || 'Windows PC').trim().slice(0, 64) || 'Windows PC';
    const promo = isPromoLicenseKey(licenseKey);
    const signingSecret = process.env.LICENSE_SIGNING_SECRET || cfg.privateKeyRaw;
    let verified = true;

    if (promo) {
      if (!signingSecret) {
        return sendJson(res, 503, { ok: false, configured: false, code: 'LICENSE_SIGNING_NOT_CONFIGURED', message: '服务端尚未配置许可证签名密钥' });
      }
    } else {
      if (!cfg.configured) {
        return sendJson(res, 503, { ok: false, configured: false, code: 'ALIPAY_NOT_CONFIGURED', message: '服务端尚未配置支付宝密钥' });
      }
      const consult = await consultPurchase({ externalBuyerId: licenseKey });
      if (!consult.ok || !consult.allowed) {
        return sendJson(res, 200, {
          ok: true,
          activated: false,
          decision: consult.decision || 'PURCHASE_REQUIRED',
          licenseKey,
          maskedKey: maskLicenseKey(licenseKey),
          maxDevices: MAX_DEVICES,
          message: '该许可证密钥尚未完成买断，请先扫码支付后再激活。'
        });
      }
      verified = consult.verified;
    }

    const nowIso = new Date().toISOString();
    let devices = seatStore.get(licenseKey) || [];
    if (deviceHash) {
      const existing = devices.find((d) => d.hash === deviceHash);
      if (existing) {
        existing.lastSeenAt = nowIso;
        existing.name = deviceName;
      } else if (devices.length >= MAX_DEVICES) {
        return sendJson(res, 200, {
          ok: true,
          activated: false,
          code: 'DEVICE_LIMIT_REACHED',
          decision: 'ALLOW',
          licenseKey,
          maskedKey: maskLicenseKey(licenseKey),
          maxDevices: MAX_DEVICES,
          activeDevices: devices.length,
          seatEnforced: true,
          devices: devices.map((d) => ({ name: d.name, activatedAt: d.activatedAt })),
          message: `一份授权最多可用于 ${MAX_DEVICES} 台电脑，当前已达上限。请先在旧设备解绑后再激活。`
        });
      } else {
        devices = [...devices, { hash: deviceHash, name: deviceName, activatedAt: nowIso, lastSeenAt: nowIso }];
        seatStore.set(licenseKey, devices);
      }
    }

    const tokenPayload = {
      v: 1,
      plan: 'pro',
      key: licenseKey,
      deviceHash: deviceHash || 'web',
      maxDevices: MAX_DEVICES,
      issuedAt: nowIso
    };
    if (promo) tokenPayload.grant = 'promo';
    const licenseToken = signLicenseToken(tokenPayload, signingSecret);

    return sendJson(res, 200, {
      ok: true,
      activated: true,
      decision: 'ALLOW',
      plan: 'pro',
      licenseKey,
      maskedKey: maskLicenseKey(licenseKey),
      licenseToken,
      maxDevices: MAX_DEVICES,
      activeDevices: devices.length || (deviceHash ? 1 : 0),
      seatEnforced: true,
      devices: devices.map((d) => ({ name: d.name, activatedAt: d.activatedAt })),
      verified,
      ...(promo ? { grantType: 'promo' } : {}),
      issuedAt: nowIso
    });
  } catch (err) {
    const status = err?.code && err.code.startsWith('INVALID_') ? 400 : 500;
    return sendJson(res, status, formatError(err));
  }
}

async function deactivateHandler(req, res) {
  if (handleOptions(req, res)) return;
  try {
    const input = { ...getQuery(req), ...(await readBody(req)) };
    const licenseKey = normalizeKey(input.licenseKey || input.externalBuyerId || '');
    const deviceHash = sanitizeDeviceHash(input.deviceHash || '');
    if (!licenseKey) {
      return sendJson(res, 400, { ok: false, deactivated: false, code: 'INVALID_BUYER_ID', message: '缺少许可证密钥' });
    }
    const devices = seatStore.get(licenseKey) || [];
    const next = deviceHash ? devices.filter((d) => d.hash !== deviceHash) : devices;
    seatStore.set(licenseKey, next);
    return sendJson(res, 200, {
      ok: true,
      deactivated: true,
      licenseKey,
      activeDevices: next.length,
      maxDevices: MAX_DEVICES
    });
  } catch (err) {
    const status = err?.code && err.code.startsWith('INVALID_') ? 400 : 500;
    return sendJson(res, status, formatError(err));
  }
}

module.exports = activateHandler;
module.exports.activateHandler = activateHandler;
module.exports.deactivateHandler = deactivateHandler;
module.exports._resetSeats = () => seatStore.clear();
