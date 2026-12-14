'use strict';

const { getConfig } = require('../lib/alipay-nowpay');
const { hasPromoLicenseKeys } = require('../lib/promo-licenses');
const { handleOptions, sendJson } = require('../lib/http');

module.exports = async function handler(req, res) {
  if (handleOptions(req, res)) return;
  const cfg = getConfig();
  sendJson(res, 200, {
    ok: true,
    service: 'suira-pay-portal',
    configured: cfg.configured,
    hasAppId: Boolean(cfg.appId),
    hasPrivateKey: Boolean(cfg.privateKeyRaw),
    hasAlipayPublicKey: Boolean(cfg.alipayPublicKeyRaw),
    hasPromoKeys: hasPromoLicenseKeys(),
    outProductId: cfg.outProductId,
    gateway: cfg.gateway
  });
};
