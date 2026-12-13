'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_OUT_PRODUCT_ID = 'DIRECT_afb4dc262986303788566930c717598c';
const DEFAULT_GATEWAY = 'https://openapi.alipay.com/gateway.do';

let envLoaded = false;

function loadLocalEnv() {
  if (envLoaded) return;
  envLoaded = true;
  const root = path.resolve(__dirname, '..');
  for (const name of ['.env.local', '.env']) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) continue;
    const raw = fs.readFileSync(file, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      val = val.replace(/\\n/g, '\n');
      if (!(key in process.env) || !process.env[key]) {
        process.env[key] = val;
      }
    }
  }
}

function wrapPem(rawKey, headerType) {
  const cleaned = String(rawKey || '').trim().replace(/\\n/g, '\n');
  if (!cleaned) return '';
  if (cleaned.includes('-----BEGIN ')) return cleaned;
  const body = cleaned.replace(/\s+/g, '');
  const lines = body.match(/.{1,64}/g) || [body];
  return `-----BEGIN ${headerType}-----\n${lines.join('\n')}\n-----END ${headerType}-----`;
}

function parsePrivateKey(rawKey) {
  const input = String(rawKey || '').trim();
  if (!input) throw new Error('缺少 ALIPAY_PRIVATE_KEY');
  const candidates = input.includes('-----BEGIN ')
    ? [input.replace(/\\n/g, '\n')]
    : [wrapPem(input, 'PRIVATE KEY'), wrapPem(input, 'RSA PRIVATE KEY')];
  let lastError;
  for (const pem of candidates) {
    try {
      return crypto.createPrivateKey({ key: pem, format: 'pem' });
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(`ALIPAY_PRIVATE_KEY 格式无效: ${lastError ? lastError.message : '无法解析'}`);
}

function parsePublicKey(rawKey) {
  const input = String(rawKey || '').trim();
  if (!input) return null;
  const pem = input.includes('-----BEGIN ') ? input.replace(/\\n/g, '\n') : wrapPem(input, 'PUBLIC KEY');
  return crypto.createPublicKey({ key: pem, format: 'pem' });
}

function formatChinaTimestamp(date = new Date()) {
  const utcMs = date.getTime() + date.getTimezoneOffset() * 60_000;
  const cn = new Date(utcMs + 8 * 3_600_000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${cn.getFullYear()}-${pad(cn.getMonth() + 1)}-${pad(cn.getDate())} ${pad(cn.getHours())}:${pad(cn.getMinutes())}:${pad(cn.getSeconds())}`;
}

function buildSignContent(params) {
  return Object.keys(params)
    .filter((key) => key !== 'sign' && params[key] !== undefined && params[key] !== null && params[key] !== '')
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join('&');
}

function signRsa2(content, privateKey) {
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(content, 'utf8');
  signer.end();
  return signer.sign(privateKey, 'base64');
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
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return rawText.slice(start, i + 1);
      }
    }
  }
  return '';
}

function verifyAlipayResponse(rawText, responseKey, signature, publicKey) {
  if (!publicKey) return { verified: false, skipped: false, reason: 'Missing ALIPAY_PUBLIC_KEY' };
  if (!signature) return { verified: false, skipped: false, reason: '响应缺少 sign 字段' };
  const source = extractResponseSource(rawText, responseKey);
  if (!source) return { verified: false, skipped: false, reason: `未找到 ${responseKey} 响应体` };
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(source, 'utf8');
  verifier.end();
  const ok = verifier.verify(publicKey, signature, 'base64');
  return { verified: ok, skipped: false, reason: ok ? '' : '支付宝响应验签失败' };
}

function getConfig(overrides = {}) {
  loadLocalEnv();
  const appId = String(overrides.appId ?? process.env.ALIPAY_APP_ID ?? '').trim();
  const privateKeyRaw = String(overrides.privateKey ?? process.env.ALIPAY_PRIVATE_KEY ?? '').trim();
  const alipayPublicKeyRaw = String(overrides.alipayPublicKey ?? process.env.ALIPAY_PUBLIC_KEY ?? '').trim();
  const outProductId = String(overrides.outProductId ?? process.env.ALIPAY_OUT_PRODUCT_ID ?? DEFAULT_OUT_PRODUCT_ID).trim() || DEFAULT_OUT_PRODUCT_ID;
  const gateway = String(overrides.gateway ?? process.env.ALIPAY_GATEWAY ?? DEFAULT_GATEWAY).trim() || DEFAULT_GATEWAY;
  const publicBaseUrl = String(overrides.publicBaseUrl ?? process.env.PUBLIC_BASE_URL ?? '').trim().replace(/\/+$/, '');
  return {
    appId,
    privateKeyRaw,
    alipayPublicKeyRaw,
    outProductId,
    gateway,
    publicBaseUrl,
    configured: Boolean(appId && privateKeyRaw)
  };
}

function sanitizeBuyerId(raw) {
  const cleaned = String(raw || '').trim();
  if (!cleaned) return '';
  if (!/^[a-zA-Z0-9._:@-]{3,128}$/.test(cleaned)) {
    const err = new Error('externalBuyerId 仅支持 3~128 位字母、数字及 . _ : @ - 字符');
    err.code = 'INVALID_BUYER_ID';
    throw err;
  }
  return cleaned;
}

function pickFirstLink(obj, keys, allowAlipays = true) {
  if (!obj || typeof obj !== 'object') return '';
  const pattern = allowAlipays ? /^(https?|alipays):\/\//i : /^https?:\/\//i;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && pattern.test(val.trim())) {
      return val.trim();
    }
  }
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') {
      const nested = pickFirstLink(val, keys, allowAlipays);
      if (nested) return nested;
    }
  }
  return '';
}

function extractPurchaseQrCode(payload) {
  return pickFirstLink(payload, [
    'purchase_qr_code',
    'purchaseQrCode',
    'qr_code',
    'qrCode'
  ], false);
}

function extractPurchaseUrl(payload) {
  return pickFirstLink(payload, [
    'purchase_url',
    'purchaseUrl',
    'checkout_url',
    'checkoutUrl',
    'pay_url',
    'payUrl',
    'hosted_purchase_url',
    'hostedPurchaseUrl',
    'order_url',
    'orderUrl',
    'entry_url',
    'entryUrl',
    'url'
  ], true);
}

async function execAlipayMethod(method, bizContent, overrides = {}) {
  const cfg = getConfig(overrides);
  if (!cfg.appId || !cfg.privateKeyRaw) {
    const err = new Error('支付宝服务端尚未配置 ALIPAY_APP_ID 或 ALIPAY_PRIVATE_KEY');
    err.code = 'ALIPAY_NOT_CONFIGURED';
    throw err;
  }

  if (!cfg.alipayPublicKeyRaw) {
    const err = new Error('Alipay response verification requires ALIPAY_PUBLIC_KEY');
    err.code = 'ALIPAY_PUBLIC_KEY_MISSING';
    throw err;
  }

  const privateKey = parsePrivateKey(cfg.privateKeyRaw);
  const publicKey = parsePublicKey(cfg.alipayPublicKeyRaw);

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
  params.sign = signRsa2(buildSignContent(params), privateKey);

  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    form.set(k, v);
  }

  const response = await fetch(cfg.gateway, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
      Accept: 'application/json'
    },
    body: form.toString()
  });

  const rawText = await response.text();
  if (!response.ok) {
    const err = new Error(`支付宝网关 HTTP ${response.status}`);
    err.code = 'ALIPAY_HTTP_ERROR';
    err.status = response.status;
    err.raw = rawText.slice(0, 600);
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    const err = new Error('支付宝网关返回了非 JSON 内容');
    err.code = 'ALIPAY_INVALID_JSON';
    err.raw = rawText.slice(0, 600);
    throw err;
  }

  const responseKey = `${method.replace(/\./g, '_')}_response`;
  const data = parsed[responseKey] || parsed.error_response;
  if (!data) {
    const err = new Error(`支付宝响应缺少 ${responseKey}`);
    err.code = 'ALIPAY_UNEXPECTED_RESPONSE';
    err.raw = parsed;
    throw err;
  }

  const verify = verifyAlipayResponse(rawText, responseKey, parsed.sign, publicKey);
  if (!verify.verified && parsed[responseKey]) {
    const err = new Error(verify.reason || '支付宝响应验签失败，请核对 ALIPAY_PUBLIC_KEY');
    err.code = 'ALIPAY_VERIFY_FAILED';
    throw err;
  }

  const gatewayOk = data.code === '10000';
  return {
    ok: gatewayOk,
    code: data.code || '',
    msg: data.msg || '',
    subCode: data.sub_code || '',
    subMsg: data.sub_msg || '',
    verified: verify.verified,
    data
  };
}

async function queryChargeProduct(overrides = {}) {
  const cfg = getConfig(overrides);
  const res = await execAlipayMethod(
    'alipay.aipay.nowpaydirect.charge.query',
    { out_product_id: cfg.outProductId },
    overrides
  );
  const capabilityStatus = res.data.capability_status || res.data.capabilityStatus || '';
  const billingMode = res.data.billing_mode || res.data.billingMode || 'ONE_TIME';
  return {
    ...res,
    outProductId: cfg.outProductId,
    capabilityStatus,
    enabled: capabilityStatus === 'ENABLED',
    billingMode
  };
}

async function consultPurchase({ externalBuyerId, callbackUrl = '', outProductId = '' }, overrides = {}) {
  const cfg = getConfig(overrides);
  const buyerId = sanitizeBuyerId(externalBuyerId);
  if (!buyerId) {
    const err = new Error('缺少有效的 externalBuyerId');
    err.code = 'INVALID_BUYER_ID';
    throw err;
  }
  const productId = outProductId || cfg.outProductId;
  const biz = {
    out_product_id: productId,
    external_buyer_id: buyerId
  };
  if (callbackUrl && /^https:\/\//i.test(callbackUrl)) {
    biz.callback_url = callbackUrl;
  }
  const res = await execAlipayMethod('alipay.aipay.nowpaydirect.purchase.consult', biz, overrides);
  const decision = String(res.data.decision || res.data.access_decision || '').toUpperCase();
  const purchaseQrCode = extractPurchaseQrCode(res.data);
  const purchaseUrl = extractPurchaseUrl(res.data);
  return {
    ...res,
    outProductId: productId,
    externalBuyerId: buyerId,
    decision,
    allowed: res.ok && decision === 'ALLOW',
    purchaseRequired: res.ok && decision === 'PURCHASE_REQUIRED',
    denied: res.ok && decision === 'DENY',
    purchaseQrCode,
    purchaseUrl
  };
}

async function createPurchaseLink({ externalBuyerId, callbackUrl = '', outRequestNo = '', skuId = '', outProductId = '' }, overrides = {}) {
  const cfg = getConfig(overrides);
  const buyerId = sanitizeBuyerId(externalBuyerId);
  if (!buyerId) {
    const err = new Error('缺少有效的 externalBuyerId');
    err.code = 'INVALID_BUYER_ID';
    throw err;
  }
  const productId = outProductId || cfg.outProductId;
  const requestNo = String(outRequestNo || '').trim() || `suira_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
  const biz = {
    out_request_no: requestNo,
    out_product_id: productId,
    external_buyer_id: buyerId
  };
  if (skuId) biz.sku_id = skuId;
  if (callbackUrl && /^https:\/\//i.test(callbackUrl)) {
    biz.callback_url = callbackUrl;
  }
  const res = await execAlipayMethod('alipay.aipay.nowpaydirect.purchase.create', biz, overrides);
  const purchaseQrCode = extractPurchaseQrCode(res.data);
  const purchaseUrl = extractPurchaseUrl(res.data);
  return {
    ...res,
    outProductId: productId,
    externalBuyerId: buyerId,
    outRequestNo: requestNo,
    purchaseQrCode,
    purchaseUrl
  };
}

module.exports = {
  DEFAULT_OUT_PRODUCT_ID,
  DEFAULT_GATEWAY,
  loadLocalEnv,
  getConfig,
  wrapPem,
  parsePrivateKey,
  parsePublicKey,
  formatChinaTimestamp,
  buildSignContent,
  signRsa2,
  extractResponseSource,
  verifyAlipayResponse,
  sanitizeBuyerId,
  extractPurchaseQrCode,
  extractPurchaseUrl,
  execAlipayMethod,
  queryChargeProduct,
  consultPurchase,
  createPurchaseLink
};
