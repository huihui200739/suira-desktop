'use strict';

const { getConfig, queryChargeProduct } = require('../lib/alipay-nowpay');
const { handleOptions, sendJson, formatError } = require('../lib/http');

module.exports = async function handler(req, res) {
  if (handleOptions(req, res)) return;
  const cfg = getConfig();
  if (!cfg.configured) {
    return sendJson(res, 200, {
      ok: true,
      configured: false,
      outProductId: cfg.outProductId,
      capabilityStatus: 'UNCONFIGURED',
      enabled: false,
      billingMode: 'ONE_TIME',
      fallbackProduct: {
        name: '随序 SUIRA Pro（一次性买断）',
        priceYuan: '1.00',
        billingMode: 'ONE_TIME'
      },
      message: '尚未在服务端环境变量中配置 ALIPAY_APP_ID / ALIPAY_PRIVATE_KEY'
    });
  }

  try {
    const result = await queryChargeProduct();
    return sendJson(res, 200, {
      ok: result.ok,
      configured: true,
      outProductId: result.outProductId,
      capabilityStatus: result.capabilityStatus,
      enabled: result.enabled,
      billingMode: result.billingMode,
      verified: result.verified,
      code: result.code,
      msg: result.msg,
      subCode: result.subCode,
      subMsg: result.subMsg,
      product: result.data
    });
  } catch (err) {
    return sendJson(res, 500, formatError(err));
  }
};
