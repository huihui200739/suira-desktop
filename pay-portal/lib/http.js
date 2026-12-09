'use strict';

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res, statusCode, payload) {
  setCors(res);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

function handleOptions(req, res) {
  if (req.method === 'OPTIONS') {
    setCors(res);
    res.statusCode = 204;
    res.end();
    return true;
  }
  return false;
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body.trim()) {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
  if (req.method === 'GET' || req.method === 'HEAD') return {};
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 64 * 1024) raw = raw.slice(0, 64 * 1024);
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function getQuery(req) {
  if (req.query && typeof req.query === 'object') return req.query;
  const host = req.headers?.host || 'localhost';
  const url = new URL(req.url || '/', `http://${host}`);
  const out = {};
  for (const [k, v] of url.searchParams.entries()) out[k] = v;
  return out;
}

function inferPublicBaseUrl(req, configuredBase = '') {
  if (configuredBase && /^https:\/\//i.test(configuredBase)) return configuredBase.replace(/\/+$/, '');
  const proto = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim();
  const host = String(req.headers?.['x-forwarded-host'] || req.headers?.host || '').split(',')[0].trim();
  if (proto === 'https' && host && !/^(localhost|127\.0\.0\.1)(:|$)/i.test(host)) {
    return `https://${host}`;
  }
  return '';
}

function formatError(err) {
  return {
    ok: false,
    code: err?.code || 'INTERNAL_ERROR',
    message: err?.message || '服务暂时不可用'
  };
}

module.exports = {
  setCors,
  sendJson,
  handleOptions,
  readBody,
  getQuery,
  inferPublicBaseUrl,
  formatError
};
