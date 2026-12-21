'use strict';

const crypto = require('node:crypto');

const LICENSE_KEY_PATTERN = /^[a-zA-Z0-9._:@-]{3,128}$/;

function normalizePromoKey(raw) {
  let cleaned = String(raw || '').trim();
  if (!cleaned) return '';
  if (/^suira-/i.test(cleaned)) cleaned = cleaned.toUpperCase();
  return LICENSE_KEY_PATTERN.test(cleaned) ? cleaned : '';
}

const PROMO_ENV_KEY_PATTERN = /^PROMO_LICENSE_KEYS(_[A-Z0-9_]+)?$/;

function parsePromoLicenseKeys(rawOrEnv = process.env) {
  let rawValues = [];
  if (rawOrEnv && typeof rawOrEnv === 'object' && !Array.isArray(rawOrEnv)) {
    for (const [envName, envVal] of Object.entries(rawOrEnv)) {
      if (PROMO_ENV_KEY_PATTERN.test(envName) && typeof envVal === 'string' && envVal.trim()) {
        rawValues.push(envVal);
      }
    }
  } else {
    const single = String(rawOrEnv || '').trim();
    if (single) rawValues.push(single);
  }
  if (!rawValues.length) return [];

  const seen = new Set();
  const keys = [];
  for (const raw of rawValues) {
    const input = String(raw || '').trim();
    if (!input) continue;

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

    for (const entry of entries) {
      const normalized = normalizePromoKey(entry);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      keys.push(normalized);
    }
  }
  return keys;
}

function hasPromoLicenseKeys(rawOrEnv = process.env) {
  return parsePromoLicenseKeys(rawOrEnv).length > 0;
}

function sha256Buffer(value) {
  return crypto.createHash('sha256').update(`suira-promo-v1:${value}`, 'utf8').digest();
}

function isPromoLicenseKey(candidate, rawOrEnv = process.env) {
  const normalized = normalizePromoKey(candidate);
  if (!normalized) return false;
  const keys = parsePromoLicenseKeys(rawOrEnv);
  if (!keys.length) return false;

  const targetDigest = sha256Buffer(normalized);
  let matched = false;
  for (const key of keys) {
    if (crypto.timingSafeEqual(targetDigest, sha256Buffer(key))) {
      matched = true;
    }
  }
  return matched;
}

module.exports = {
  normalizePromoKey,
  parsePromoLicenseKeys,
  hasPromoLicenseKeys,
  isPromoLicenseKey
};
