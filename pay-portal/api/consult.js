'use strict';

const { getConfig, consultPurchase, createPurchaseLink, sanitizeBuyerId } = require('../lib/alipay-nowpay');
const { isPromoLicenseKey } = require('../lib/promo-licenses');
const { handleOptions, sendJson, readBody, getQuery, inferPublicBaseUrl, formatError } = require('../lib/http');

function extractQrPayLink(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const parsed = new URL(s);
    if (parsed.hostname.endsWith('mobilecodec.alipay.com')) {
      const code = parsed.searchParams.get('code');
      if (code && /^[a-zA-Z0-9_-]{6,64}$/.test(code)) return `https://qr.alipay.com/${code}`;
    }
  } catch {}
  return s;
}

module.exports = async function handler(req, res) {
  if (handleOptions(req, res)) return;
  const cfg = getConfig();
  const query = getQuery(req);
  const body = await readBody(req);
  const externalBuyerId = body.externalBuyerId || query.externalBuyerId || query.buyerId || '';
  const wantLink = body.createLinkIfNeeded !== false && query.createLinkIfNeeded !== '0';

  try {
    let normalizedInput = String(externalBuyerId || '').trim();
    if (/^suira-/i.test(normalizedInput)) normalizedInput = normalizedInput.toUpperCase();
    const buyerId = sanitizeBuyerId(normalizedInput);
    if (!buyerId) {
      const err = new Error('缺少有效的 externalBuyerId');
      err.code = 'INVALID_BUYER_ID';
      throw err;
    }

    if (isPromoLicenseKey(buyerId)) {
      return sendJson(res, 200, {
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
      return sendJson(res, 503, {
        ok: false,
        configured: false,
        code: 'ALIPAY_NOT_CONFIGURED',
        message: '请先在服务端配置 ALIPAY_APP_ID、ALIPAY_PRIVATE_KEY 和 ALIPAY_PUBLIC_KEY'
      });
    }

    const baseUrl = inferPublicBaseUrl(req, cfg.publicBaseUrl);
    const callbackUrl = baseUrl
      ? `${baseUrl}/?paid=1&buyerId=${encodeURIComponent(buyerId)}`
      : '';

    const consult = await consultPurchase({ externalBuyerId: buyerId, callbackUrl });
    let purchaseQrCode = consult.purchaseQrCode;
    let purchaseUrl = consult.purchaseUrl;
    let outRequestNo = '';

    // 如果 purchase.consult 返回 PURCHASE_REQUIRED 但未直接附带购买链接，自动调用 purchase.create 兜底
    if (consult.purchaseRequired && !purchaseQrCode && !purchaseUrl && wantLink) {
      const created = await createPurchaseLink({ externalBuyerId, callbackUrl });
      if (created.ok && (created.purchaseQrCode || created.purchaseUrl)) {
        purchaseQrCode = created.purchaseQrCode;
        purchaseUrl = created.purchaseUrl;
        outRequestNo = created.outRequestNo;
      }
    }

    return sendJson(res, 200, {
      ok: consult.ok,
      configured: true,
      outProductId: consult.outProductId,
      externalBuyerId: consult.externalBuyerId,
      decision: consult.decision,
      allowed: consult.allowed,
      purchaseRequired: consult.purchaseRequired,
      denied: consult.denied,
      purchaseQrCode,
      purchaseQrText: extractQrPayLink(purchaseQrCode),
      purchaseUrl,
      outRequestNo,
      verified: consult.verified,
      code: consult.code,
      msg: consult.msg,
      subCode: consult.subCode,
      subMsg: consult.subMsg,
      raw: consult.data
    });
  } catch (err) {
    const status = err?.code === 'INVALID_BUYER_ID' ? 400 : 500;
    return sendJson(res, status, formatError(err));
  }
};
