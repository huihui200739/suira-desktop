'use strict';

const { handleOptions, sendJson } = require('../lib/http');

const RECOVERY_DISABLED = Object.freeze({
  ok: false,
  code: 'EMAIL_RECOVERY_UNAVAILABLE',
  message: '邮箱绑定与找回暂不可用。请保存付款后显示的许可证密钥。'
});

function disabledEmailRecoveryHandler(req, res) {
  if (handleOptions(req, res)) return;
  return sendJson(res, 410, RECOVERY_DISABLED);
}

module.exports = {
  bindEmailHandler: disabledEmailRecoveryHandler,
  recoverHandler: disabledEmailRecoveryHandler,
  disabledEmailRecoveryHandler
};
