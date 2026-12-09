'use strict';

const { getConfig, createPurchaseLink } = require('../lib/alipay-nowpay');
const { handleOptions, sendJson, readBody, getQuery, inferPublicBaseUrl, formatError } = require('../lib/http');

module.exports = async function handler(req, res) {
  if (handleOptions(req, res)) return;
  const cfg = getConfig();
  if (!cfg.configured) {
    return sendJson(res, 503, {
      ok: false,
      configured: false,
      code: 'ALIPAY_NOT_CONFIGURED',
      message: '请先在服务端配置 ALIPAY_APP_ID、ALIPAY_PRIVATE_KEY 和 ALIPAY_PUBLIC_KEY'
    });
  }

  try {
    const query = getQuery(req);
    const body = await readBody(req);
    const externalBuyerId = body.externalBuyerId || query.externalBuyerId || query.buyerId || '';
    const outRequestNo = body.outRequestNo || query.outRequestNo || '';
    const skuId = body.skuId || query.skuId || '';
    const baseUrl = inferPublicBaseUrl(req, cfg.publicBaseUrl);
    const callbackUrl = baseUrl
      ? `${baseUrl}/?paid=1&buyerId=${encodeURIComponent(String(externalBuyerId).trim())}`
      : '';

    const created = await createPurchaseLink({ externalBuyerId, callbackUrl, outRequestNo, skuId });
    return sendJson(res, 200, {
      ok: created.ok,
      configured: true,
      outProductId: created.outProductId,
      externalBuyerId: created.externalBuyerId,
      outRequestNo: created.outRequestNo,
      purchaseQrCode: created.purchaseQrCode,
      purchaseUrl: created.purchaseUrl,
      verified: created.verified,
      code: created.code,
      msg: created.msg,
      subCode: created.subCode,
      subMsg: created.subMsg,
      raw: created.data
    });
  } catch (err) {
    const status = err?.code === 'INVALID_BUYER_ID' ? 400 : 500;
    return sendJson(res, status, formatError(err));
  }
};
