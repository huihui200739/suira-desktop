'use strict';

const crypto = require('node:crypto');

const LICENSE_KEY_PATTERN = /^[a-zA-Z0-9._:@-]{3,128}$/;

function normalizePromoKey(raw) {
  let cleaned = String(raw || '').trim();
  if (!cleaned) return '';
  if (/^suira-/i.test(cleaned)) cleaned = cleaned.toUpperCase();
  return LICENSE_KEY_PATTERN.test(cleaned) ? cleaned : '';
}

function parsePromoLicenseKeys(raw = process.env.PROMO_LICENSE_KEYS) {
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
    const normalized = normalizePromoKey(entry);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    keys.push(normalized);
  }
  return keys;
}

function hasPromoLicenseKeys(raw = process.env.PROMO_LICENSE_KEYS) {
  return parsePromoLicenseKeys(raw).length > 0;
}

function sha256Buffer(value) {
  return crypto.createHash('sha256').update(`suira-promo-v1:${value}`, 'utf8').digest();
}

function isPromoLicenseKey(candidate, raw = process.env.PROMO_LICENSE_KEYS) {
  const normalized = normalizePromoKey(candidate);
  if (!normalized) return false;
  const keys = parsePromoLicenseKeys(raw);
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
