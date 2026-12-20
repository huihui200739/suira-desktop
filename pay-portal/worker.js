const DEFAULT_OUT_PRODUCT_ID = 'DIRECT_afb4dc262986303788566930c717598c';
const DEFAULT_GATEWAY = 'https://openapi.alipay.com/gateway.do';
const MAX_DEVICES = 2;

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store'
  };
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders()
    }
  });
}

function stripPemToBytes(raw) {
  const cleaned = String(raw || '')
    .replace(/\\n/g, '\n')
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes) {
  let binary = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) binary += String.fromCharCode(arr[i]);
  return btoa(binary);
}

function formatChinaTimestamp(date = new Date()) {
  const cn = new Date(date.getTime() + 8 * 3_600_000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${cn.getUTCFullYear()}-${pad(cn.getUTCMonth() + 1)}-${pad(cn.getUTCDate())} ${pad(cn.getUTCHours())}:${pad(cn.getUTCMinutes())}:${pad(cn.getUTCSeconds())}`;
}

function buildSignContent(params) {
  return Object.keys(params)
    .filter((k) => k !== 'sign' && params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
}

function extractResponseSource(rawText, responseKey) {
  const needle = `"${responseKey}"`;
  const keyIndex = rawText.indexOf(needle);
  if (keyIndex < 0) return '';
  const colonIndex = rawText.indexOf(':', keyIndex + needle.length);
  if (colonIndex < 0) return '';
  let start = colonIndex + 1;
  while (start < rawText.length && /\s/.test(rawText[start])) start++;
  if (rawText[start] !== '{') return '';

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < rawText.length; i++) {
    const ch = rawText[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return rawText.slice(start, i + 1);
    }
  }
  return '';
}

function pickFirstLink(obj, keys, allowAlipays = true) {
  if (!obj || typeof obj !== 'object') return '';
  const pattern = allowAlipays ? /^(https?|alipays):\/\//i : /^https?:\/\//i;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && pattern.test(val.trim())) return val.trim();
  }
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') {
      const nested = pickFirstLink(val, keys, allowAlipays);
      if (nested) return nested;
    }
  }
  return '';
}

function extractQrPayLink(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const parsed = new URL(s);
    if (parsed.hostname.endsWith('mobilecodec.alipay.com')) {
      const code = parsed.searchParams.get('code');
      if (code && /^[a-zA-Z0-9_-]{6,64}$/.test(code)) {
        return `https://qr.alipay.com/${code}`;
      }
    }
  } catch {}
  return s;
}

function sanitizeBuyerId(raw) {
  let cleaned = String(raw || '').trim();
  if (/^suira-/i.test(cleaned)) cleaned = cleaned.toUpperCase();
  if (!cleaned || !/^[a-zA-Z0-9._:@-]{3,128}$/.test(cleaned)) {
    const err = new Error('许可证密钥格式无效（应为 SUIRA-XXXX-XXXX-XXXX 或有效用户 ID）');
    err.code = 'INVALID_BUYER_ID';
    throw err;
  }
  return cleaned;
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

function sanitizeEmail(raw) {
  const cleaned = String(raw || '').trim().toLowerCase();
  if (!cleaned) return '';
  if (cleaned.length > 160 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned)) {
    const err = new Error('邮箱格式无效');
    err.code = 'INVALID_EMAIL';
    throw err;
  }
  return cleaned;
}

function toBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function sha256Bytes(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return new Uint8Array(digest);
}

async function sha256Hex(text) {
  const bytes = await sha256Bytes(text);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqualBytes(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function parsePromoLicenseKeys(raw) {
  const input = String(raw || '').trim();
  if (!input) return [];
  let entries = [];
  if (input.startsWith('[')) {
    try {
      const parsed = JSON.parse(input);
      if (Array.isArray(parsed)) entries = parsed;
    } catch {
      entries = [];
    }
  }
  if (!entries.length) {
    entries = input.split(/[\s,;]+/);
  }
  const seen = new Set();
  const keys = [];
  for (const entry of entries) {
    let cleaned = String(entry || '').trim();
    if (!cleaned) continue;
    if (/^suira-/i.test(cleaned)) cleaned = cleaned.toUpperCase();
    if (!/^[a-zA-Z0-9._:@-]{3,128}$/.test(cleaned) || seen.has(cleaned)) continue;
    seen.add(cleaned);
    keys.push(cleaned);
  }
  return keys;
}

async function isPromoLicenseKey(candidate, rawPromoKeys) {
  const keys = parsePromoLicenseKeys(rawPromoKeys);
  if (!keys.length) return false;
  let normalized = String(candidate || '').trim();
  if (/^suira-/i.test(normalized)) normalized = normalized.toUpperCase();
  if (!/^[a-zA-Z0-9._:@-]{3,128}$/.test(normalized)) return false;

  const targetDigest = await sha256Bytes(`suira-promo-v1:${normalized}`);
  let matched = false;
  for (const key of keys) {
    const candidateDigest = await sha256Bytes(`suira-promo-v1:${key}`);
    if (timingSafeEqualBytes(targetDigest, candidateDigest)) matched = true;
  }
  return matched;
}

async function signLicenseToken(payload, secretMaterial) {
  const enc = new TextEncoder();
  const keyHash = await crypto.subtle.digest('SHA-256', enc.encode(`suira-license-v1:${secretMaterial}`));
  const hmacKey = await crypto.subtle.importKey('raw', keyHash, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const body = toBase64Url(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign('HMAC', hmacKey, enc.encode(body));
  return `SL1.${body}.${toBase64Url(new Uint8Array(sig))}`;
}

function maskLicenseKey(key) {
  if (!key || key.length < 10) return key || '';
  return `${key.slice(0, 10)}••••${key.slice(-4)}`;
}

async function signRsa2Web(content, rawPrivateKey) {
  const key = await crypto.subtle.importKey(
    'pkcs8',
    stripPemToBytes(rawPrivateKey),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(content));
  return bytesToBase64(new Uint8Array(sig));
}

async function verifyAlipayWeb(rawText, responseKey, signature, rawPublicKey) {
  if (!rawPublicKey) return { verified: false, skipped: true };
  if (!signature) return { verified: false, skipped: false, reason: '响应缺少 sign 字段' };
  const source = extractResponseSource(rawText, responseKey);
  if (!source) return { verified: false, skipped: false, reason: `未找到 ${responseKey} 响应体` };
  const key = await crypto.subtle.importKey(
    'spki',
    stripPemToBytes(rawPublicKey),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );
  const sigBytes = stripPemToBytes(signature);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sigBytes, new TextEncoder().encode(source));
  return { verified: ok, skipped: false, reason: ok ? '' : '支付宝响应验签失败，请核对 ALIPAY_PUBLIC_KEY' };
}

function getEnvConfig(env) {
  const appId = String(env.ALIPAY_APP_ID || '').trim();
  const privateKey = String(env.ALIPAY_PRIVATE_KEY || '').trim();
  const publicKey = String(env.ALIPAY_PUBLIC_KEY || '').trim();
  const outProductId = String(env.ALIPAY_OUT_PRODUCT_ID || DEFAULT_OUT_PRODUCT_ID).trim() || DEFAULT_OUT_PRODUCT_ID;
  const gateway = String(env.ALIPAY_GATEWAY || DEFAULT_GATEWAY).trim() || DEFAULT_GATEWAY;
  return { appId, privateKey, publicKey, outProductId, gateway, configured: Boolean(appId && privateKey) };
}

async function execAlipay(method, bizContent, env) {
  const cfg = getEnvConfig(env);
  if (!cfg.configured) {
    const err = new Error('支付宝服务端尚未配置 ALIPAY_APP_ID 或 ALIPAY_PRIVATE_KEY');
    err.code = 'ALIPAY_NOT_CONFIGURED';
    throw err;
  }
  const cleanBiz = {};
  for (const [k, v] of Object.entries(bizContent || {})) {
    if (v !== undefined && v !== null && v !== '') cleanBiz[k] = v;
  }
  const params = {
    app_id: cfg.appId,
    method,
    format: 'JSON',
    charset: 'utf-8',
    sign_type: 'RSA2',
    timestamp: formatChinaTimestamp(),
    version: '1.0',
    biz_content: JSON.stringify(cleanBiz)
  };
  params.sign = await signRsa2Web(buildSignContent(params), cfg.privateKey);

  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) form.set(k, v);

  const res = await fetch(cfg.gateway, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8', Accept: 'application/json' },
    body: form.toString()
  });
  const rawText = await res.text();
  if (!res.ok) throw new Error(`支付宝网关 HTTP ${res.status}`);

  const parsed = JSON.parse(rawText);
  const responseKey = `${method.replace(/\./g, '_')}_response`;
  const data = parsed[responseKey] || parsed.error_response;
  if (!data) throw new Error(`支付宝响应缺少 ${responseKey}`);

  const verify = await verifyAlipayWeb(rawText, responseKey, parsed.sign, cfg.publicKey);
  if (cfg.publicKey && !verify.verified && parsed[responseKey]) {
    throw new Error(verify.reason || '支付宝响应验签失败');
  }

  return {
    ok: data.code === '10000',
    code: data.code || '',
    msg: data.msg || '',
    subCode: data.sub_code || '',
    subMsg: data.sub_msg || '',
    verified: verify.verified,
    data
  };
}

async function readInput(request, url) {
  const query = Object.fromEntries(url.searchParams.entries());
  let body = {};
  if (request.method === 'POST') {
    try { body = await request.json(); } catch { body = {}; }
  }
  return { ...query, ...body };
}

// The namespace is addressed by an opaque per-day device digest. Only a
// random installation identifier is retained, with automatic expiry.
export class DailyGrant {
  constructor(state) { this.state = state; }
  async fetch(request) {
    const installation = await request.text();
    return this.state.blockConcurrencyWhile(async () => {
      const storage = this.state.storage;
      const owner = await storage.get('owner');
      if (owner && owner !== installation) return new Response(null, { status: 409 });
      if (!owner) {
        await storage.setAlarm(Date.now() + 26 * 3600000);
        await storage.put('owner', installation);
      }
      return new Response(null, { status: 204 });
    });
  }
  async alarm() { await this.state.storage.deleteAll(); }
}

async function dailyGrant(request, env) {
  if (request.method !== 'POST') return jsonResponse({ ok: false }, 405);
  if (!env.DAILY_GRANTS || !env.DAILY_SIGNING_KEY) return jsonResponse({ ok: false }, 503);
  if (Number(request.headers.get('Content-Length')) > 512) return jsonResponse({ ok: false }, 413);
  const body = await request.json().catch(() => null);
  if (!body || Object.keys(body).length !== 2 || typeof body.subject !== 'string' ||
      !/^[a-f0-9]{64}$/.test(body.subject) || typeof body.installation !== 'string' ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(body.installation)) {
    return jsonResponse({ ok: false }, 400);
  }
  const { subject, installation } = body;
  const time = Date.now();
  const day = Math.floor((time + 8 * 3600000) / 86400000);
  const key = await crypto.subtle.importKey('pkcs8', stripPemToBytes(env.DAILY_SIGNING_KEY), 'Ed25519', false, ['sign']);
  const id = env.DAILY_GRANTS.idFromName(day + ':' + subject);
  const grant = await env.DAILY_GRANTS.get(id).fetch('https://internal/claim', { method: 'POST', body: installation });
  if (!grant.ok) return jsonResponse({ ok: false }, grant.status === 409 ? 409 : 503);
  const message = new TextEncoder().encode('suira-daily-v1:' + subject + ':' + installation + ':' + time);
  const signature = bytesToBase64(await crypto.subtle.sign('Ed25519', key, message));
  return jsonResponse({ time, signature });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (request.method === 'OPTIONS' && pathname.startsWith('/api/')) {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const cfg = getEnvConfig(env);

    if (pathname === '/api/daily-grant') {
      try { return await dailyGrant(request, env); }
      catch { return jsonResponse({ ok: false }, 503); }
    }

    if (pathname === '/api/health') {
      return jsonResponse({
        ok: true,
        service: 'suira-pay-portal-cf',
        configured: cfg.configured,
        hasAppId: Boolean(cfg.appId),
        hasPrivateKey: Boolean(cfg.privateKey),
        hasAlipayPublicKey: Boolean(cfg.publicKey),
        hasLicenseKv: Boolean(env.SUIRA_LICENSES),
        dailyGrantsConfigured: Boolean(env.DAILY_GRANTS && env.DAILY_SIGNING_KEY),
        hasPromoKeys: parsePromoLicenseKeys(env.PROMO_LICENSE_KEYS).length > 0,
        maxDevices: MAX_DEVICES,
        outProductId: cfg.outProductId,
        gateway: cfg.gateway
      });
    }

    if (pathname === '/api/product') {
      if (!cfg.configured) {
        return jsonResponse({
          ok: true,
          configured: false,
          outProductId: cfg.outProductId,
          capabilityStatus: 'UNCONFIGURED',
          enabled: false,
          billingMode: 'ONE_TIME',
          message: '尚未在 Cloudflare Workers 变量中配置 ALIPAY_APP_ID / ALIPAY_PRIVATE_KEY'
        });
      }
      try {
        const res = await execAlipay('alipay.aipay.nowpaydirect.charge.query', { out_product_id: cfg.outProductId }, env);
        const capabilityStatus = res.data.capability_status || res.data.capabilityStatus || '';
        return jsonResponse({
          ok: res.ok,
          configured: true,
          outProductId: cfg.outProductId,
          capabilityStatus,
          enabled: capabilityStatus === 'ENABLED',
          billingMode: res.data.billing_mode || res.data.billingMode || 'ONE_TIME',
          verified: res.verified,
          code: res.code,
          msg: res.msg,
          subCode: res.subCode,
          subMsg: res.subMsg,
          product: res.data
        });
      } catch (err) {
        return jsonResponse({ ok: false, code: err.code || 'INTERNAL_ERROR', message: err.message }, 500);
      }
    }

    if (pathname === '/api/consult') {
      try {
        const input = await readInput(request, url);
        const buyerId = sanitizeBuyerId(input.externalBuyerId || input.buyerId || '');
        if (await isPromoLicenseKey(buyerId, env.PROMO_LICENSE_KEYS)) {
          return jsonResponse({
            ok: true,
            configured: true,
            outProductId: cfg.outProductId,
            externalBuyerId: buyerId,
            decision: 'ALLOW',
            allowed: true,
            purchaseRequired: false,
            denied: false,
            purchaseQrCode: '',
            purchaseQrText: '',
            purchaseUrl: '',
            outRequestNo: '',
            verified: true,
            grantType: 'promo',
            code: '10000',
            msg: 'Success',
            subCode: '',
            subMsg: '',
            raw: { decision: 'ALLOW', source: 'promo' }
          });
        }
        if (!cfg.configured) {
          return jsonResponse({ ok: false, configured: false, code: 'ALIPAY_NOT_CONFIGURED', message: '请先配置 ALIPAY_APP_ID 与 ALIPAY_PRIVATE_KEY' }, 503);
        }
        const callbackUrl = url.protocol === 'https:' ? `${url.origin}/?paid=1&buyerId=${encodeURIComponent(buyerId)}` : '';
        const res = await execAlipay('alipay.aipay.nowpaydirect.purchase.consult', {
          out_product_id: cfg.outProductId,
          external_buyer_id: buyerId,
          callback_url: callbackUrl
        }, env);
        const decision = String(res.data.decision || res.data.access_decision || '').toUpperCase();
        let purchaseQrCode = pickFirstLink(res.data, ['purchase_qr_code', 'purchaseQrCode', 'qr_code', 'qrCode'], false);
        let purchaseUrl = pickFirstLink(res.data, ['purchase_url', 'purchaseUrl', 'checkout_url', 'pay_url', 'url'], true);
        let outRequestNo = '';
        if (res.ok && decision === 'PURCHASE_REQUIRED' && !purchaseQrCode && !purchaseUrl && input.createLinkIfNeeded !== false) {
          outRequestNo = `suira_${Date.now()}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
          const created = await execAlipay('alipay.aipay.nowpaydirect.purchase.create', {
            out_request_no: outRequestNo,
            out_product_id: cfg.outProductId,
            external_buyer_id: buyerId,
            callback_url: callbackUrl
          }, env);
          if (created.ok) {
            purchaseQrCode = pickFirstLink(created.data, ['purchase_qr_code', 'purchaseQrCode', 'qr_code', 'qrCode'], false);
            purchaseUrl = pickFirstLink(created.data, ['purchase_url', 'purchaseUrl', 'checkout_url', 'pay_url', 'url'], true);
          }
        }
        return jsonResponse({
          ok: res.ok,
          configured: true,
          outProductId: cfg.outProductId,
          externalBuyerId: buyerId,
          decision,
          allowed: res.ok && decision === 'ALLOW',
          purchaseRequired: res.ok && decision === 'PURCHASE_REQUIRED',
          denied: res.ok && decision === 'DENY',
          purchaseQrCode,
          purchaseQrText: extractQrPayLink(purchaseQrCode),
          purchaseUrl,
          outRequestNo,
          verified: res.verified,
          code: res.code,
          msg: res.msg,
          subCode: res.subCode,
          subMsg: res.subMsg,
          raw: res.data
        });
      } catch (err) {
        return jsonResponse({ ok: false, code: err.code || 'INTERNAL_ERROR', message: err.message }, err.code === 'INVALID_BUYER_ID' ? 400 : 500);
      }
    }

    if (pathname === '/api/purchase') {
      if (!cfg.configured) {
        return jsonResponse({ ok: false, configured: false, code: 'ALIPAY_NOT_CONFIGURED', message: '请先配置 ALIPAY_APP_ID 与 ALIPAY_PRIVATE_KEY' }, 503);
      }
      try {
        const input = await readInput(request, url);
        const buyerId = sanitizeBuyerId(input.externalBuyerId || input.buyerId || '');
        const outRequestNo = String(input.outRequestNo || '').trim() || `suira_${Date.now()}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const callbackUrl = url.protocol === 'https:' ? `${url.origin}/?paid=1&buyerId=${encodeURIComponent(buyerId)}` : '';
        const res = await execAlipay('alipay.aipay.nowpaydirect.purchase.create', {
          out_request_no: outRequestNo,
          out_product_id: cfg.outProductId,
          external_buyer_id: buyerId,
          sku_id: input.skuId || '',
          callback_url: callbackUrl
        }, env);
        const purchaseQrCode = pickFirstLink(res.data, ['purchase_qr_code', 'purchaseQrCode', 'qr_code', 'qrCode'], false);
        return jsonResponse({
          ok: res.ok,
          configured: true,
          outProductId: cfg.outProductId,
          externalBuyerId: buyerId,
          outRequestNo,
          purchaseQrCode,
          purchaseQrText: extractQrPayLink(purchaseQrCode),
          purchaseUrl: pickFirstLink(res.data, ['purchase_url', 'purchaseUrl', 'checkout_url', 'pay_url', 'url'], true),
          verified: res.verified,
          code: res.code,
          msg: res.msg,
          subCode: res.subCode,
          subMsg: res.subMsg,
          raw: res.data
        });
      } catch (err) {
        return jsonResponse({ ok: false, code: err.code || 'INTERNAL_ERROR', message: err.message }, err.code === 'INVALID_BUYER_ID' ? 400 : 500);
      }
    }

    if (pathname === '/api/activate') {
      try {
        const input = await readInput(request, url);
        const licenseKey = sanitizeBuyerId(input.licenseKey || input.externalBuyerId || input.buyerId || '');
        const deviceHash = sanitizeDeviceHash(input.deviceHash || '');
        const deviceName = String(input.deviceName || 'Windows PC').trim().slice(0, 64) || 'Windows PC';
        const email = sanitizeEmail(input.email || '');
        const promo = await isPromoLicenseKey(licenseKey, env.PROMO_LICENSE_KEYS);
        const signingSecret = env.LICENSE_SIGNING_SECRET || cfg.privateKey;
        let verified = true;

        if (promo) {
          if (!signingSecret) {
            return jsonResponse({ ok: false, configured: false, code: 'LICENSE_SIGNING_NOT_CONFIGURED', message: '服务端尚未配置许可证签名密钥' }, 503);
          }
        } else {
          if (!cfg.configured) {
            return jsonResponse({ ok: false, configured: false, code: 'ALIPAY_NOT_CONFIGURED', message: '服务端尚未配置支付宝密钥' }, 503);
          }
          const res = await execAlipay('alipay.aipay.nowpaydirect.purchase.consult', {
            out_product_id: cfg.outProductId,
            external_buyer_id: licenseKey
          }, env);
          const decision = String(res.data.decision || res.data.access_decision || '').toUpperCase();
          if (!res.ok || decision !== 'ALLOW') {
            return jsonResponse({
              ok: true,
              activated: false,
              decision: decision || 'PURCHASE_REQUIRED',
              licenseKey,
              maskedKey: maskLicenseKey(licenseKey),
              maxDevices: MAX_DEVICES,
              message: decision === 'DENY'
                ? '该许可证当前不可用，请核对订单状态。'
                : '该许可证密钥尚未完成买断，请先扫码支付后再激活。'
            });
          }
          verified = res.verified;
        }

        const kv = env.SUIRA_LICENSES;
        const nowIso = new Date().toISOString();
        let activeDevices = deviceHash ? 1 : 0;
        let seatEnforced = false;
        let boundDevices = [];

        if (kv && deviceHash) {
          seatEnforced = true;
          const recordKey = `lic:${licenseKey}`;
          const existing = (await kv.get(recordKey, 'json')) || { devices: [], email: '' };
          const devices = Array.isArray(existing.devices) ? existing.devices : [];
          const found = devices.find((d) => d && d.hash === deviceHash);
          if (found) {
            found.lastSeenAt = nowIso;
            if (deviceName) found.name = deviceName;
          } else if (devices.length >= MAX_DEVICES) {
            return jsonResponse({
              ok: true,
              activated: false,
              code: 'DEVICE_LIMIT_REACHED',
              decision: 'ALLOW',
              licenseKey,
              maskedKey: maskLicenseKey(licenseKey),
              maxDevices: MAX_DEVICES,
              activeDevices: devices.length,
              seatEnforced: true,
              devices: devices.map((d) => ({ name: d.name || 'Windows PC', activatedAt: d.activatedAt || '' })),
              message: `一份授权最多可用于 ${MAX_DEVICES} 台电脑，当前已达上限。请先在旧设备解绑后再激活。`
            });
          } else {
            devices.push({ hash: deviceHash, name: deviceName, activatedAt: nowIso, lastSeenAt: nowIso });
          }
          const nextEmail = email || existing.email || '';
          await kv.put(recordKey, JSON.stringify({ devices, email: nextEmail, updatedAt: nowIso }));
          if (nextEmail) {
            const emailHash = await sha256Hex(nextEmail);
            await kv.put(`email:${emailHash}`, JSON.stringify({ licenseKey, updatedAt: nowIso }));
          }
          activeDevices = devices.length;
          boundDevices = devices.map((d) => ({ name: d.name || 'Windows PC', activatedAt: d.activatedAt || '' }));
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
        const licenseToken = await signLicenseToken(tokenPayload, signingSecret);
        return jsonResponse({
          ok: true,
          activated: true,
          decision: 'ALLOW',
          plan: 'pro',
          licenseKey,
          maskedKey: maskLicenseKey(licenseKey),
          licenseToken,
          maxDevices: MAX_DEVICES,
          activeDevices,
          seatEnforced,
          devices: boundDevices,
          verified,
          ...(promo ? { grantType: 'promo' } : {}),
          issuedAt: nowIso
        });
      } catch (err) {
        const status = err.code && err.code.startsWith('INVALID_') ? 400 : 500;
        return jsonResponse({ ok: false, activated: false, code: err.code || 'INTERNAL_ERROR', message: err.message }, status);
      }
    }

    if (pathname === '/api/deactivate') {
      try {
        const input = await readInput(request, url);
        const licenseKey = sanitizeBuyerId(input.licenseKey || input.externalBuyerId || '');
        const deviceHash = sanitizeDeviceHash(input.deviceHash || '');
        const kv = env.SUIRA_LICENSES;
        let activeDevices = 0;
        if (kv && deviceHash) {
          const recordKey = `lic:${licenseKey}`;
          const existing = await kv.get(recordKey, 'json');
          if (existing && Array.isArray(existing.devices)) {
            const nextDevices = existing.devices.filter((d) => d && d.hash !== deviceHash);
            activeDevices = nextDevices.length;
            await kv.put(recordKey, JSON.stringify({
              devices: nextDevices,
              email: existing.email || '',
              updatedAt: new Date().toISOString()
            }));
          }
        }
        return jsonResponse({ ok: true, deactivated: true, licenseKey, activeDevices, maxDevices: MAX_DEVICES });
      } catch (err) {
        const status = err.code && err.code.startsWith('INVALID_') ? 400 : 500;
        return jsonResponse({ ok: false, deactivated: false, code: err.code || 'INTERNAL_ERROR', message: err.message }, status);
      }
    }

    if (pathname === '/api/bind-email') {
      return jsonResponse({
        ok: false,
        code: 'EMAIL_RECOVERY_UNAVAILABLE',
        message: '邮箱绑定与找回暂不可用。请保存付款后显示的许可证密钥。'
      }, 410);
    }

    if (pathname === '/api/recover') {
      return jsonResponse({
        ok: false,
        code: 'EMAIL_RECOVERY_UNAVAILABLE',
        message: '邮箱绑定与找回暂不可用。请保存付款后显示的许可证密钥。'
      }, 410);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not Found', { status: 404 });
  }
};
