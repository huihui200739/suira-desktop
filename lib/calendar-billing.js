'use strict';

const crypto = require('node:crypto');

const MAX_BILLING_ITEMS = 100;

const VALID_CURRENCIES = new Set(['CNY', 'USD', 'HKD', 'EUR', 'JPY']);
const VALID_CYCLES = new Set(['monthly', 'yearly', 'quarterly']);
const CURRENCY_SYMBOLS = { CNY: '¥', USD: '$', HKD: 'HK$', EUR: '€', JPY: '¥' };
// Reference rates used only when summarizing mixed-currency subscriptions.
const TO_CNY_RATE = { CNY: 1, USD: 7.2, HKD: 0.92, EUR: 7.8, JPY: 0.048 };

const BRAND_CATALOG = [
  { id: 'cursor', label: 'Cursor', aliases: ['cursor', 'anysphere'], defaultCurrency: 'USD', defaultAmount: 20 },
  { id: 'claude', label: 'Claude', aliases: ['claude', 'anthropic'], defaultCurrency: 'USD', defaultAmount: 20 },
  { id: 'chatgpt', label: 'ChatGPT', aliases: ['chatgpt', 'openai'], defaultCurrency: 'USD', defaultAmount: 20 },
  { id: 'notion', label: 'Notion', aliases: ['notion'], defaultCurrency: 'USD', defaultAmount: 10 },
  { id: 'figma', label: 'Figma', aliases: ['figma'], defaultCurrency: 'USD', defaultAmount: 12 },
  { id: 'github', label: 'GitHub', aliases: ['github', 'copilot'], defaultCurrency: 'USD', defaultAmount: 10 },
  { id: 'icloud', label: 'iCloud+', aliases: ['icloud', 'apple one', 'apple storage', '云存储'], defaultCurrency: 'CNY', defaultAmount: 21 },
  { id: 'spotify', label: 'Spotify', aliases: ['spotify'], defaultCurrency: 'CNY', defaultAmount: 15 },
  { id: 'netflix', label: 'Netflix', aliases: ['netflix', '奈飞', '网飞'], defaultCurrency: 'CNY', defaultAmount: 58 },
  { id: 'youtube', label: 'YouTube', aliases: ['youtube', 'yt premium'], defaultCurrency: 'CNY', defaultAmount: 30 },
  { id: 'bilibili', label: 'B站大会员', aliases: ['bilibili', 'b站', '哔哩哔哩', '大会员'], defaultCurrency: 'CNY', defaultAmount: 25 },
  { id: 'qqvideo', label: '腾讯视频', aliases: ['腾讯视频', '超级影视', 'wetv'], defaultCurrency: 'CNY', defaultAmount: 25 },
  { id: 'iqiyi', label: '爱奇艺', aliases: ['爱奇艺', 'iqiyi'], defaultCurrency: 'CNY', defaultAmount: 25 },
  { id: 'netease', label: '网易云音乐', aliases: ['网易云', '黑胶vip', 'netease music'], defaultCurrency: 'CNY', defaultAmount: 15 },
  { id: 'baidu', label: '网盘会员', aliases: ['百度网盘', '夸克网盘', '阿里云盘', '115网盘', '网盘'], defaultCurrency: 'CNY', defaultAmount: 25 },
  { id: 'wps', label: 'WPS 会员', aliases: ['wps', '金山办公', '稻壳'], defaultCurrency: 'CNY', defaultAmount: 15 },
  { id: 'aliyun', label: '云服务器', aliases: ['阿里云', '腾讯云', 'cloudflare', 'vercel', 'vps', '服务器', '域名'], defaultCurrency: 'CNY', defaultAmount: 30 },
  { id: 'adobe', label: 'Adobe', aliases: ['adobe', 'creative cloud', 'photoshop'], defaultCurrency: 'CNY', defaultAmount: 88 },
  { id: 'rent', label: '房租/账单', aliases: ['房租', '房贷', '宽带', '话费', '水电', '物业', '信用卡', '还款'], defaultCurrency: 'CNY', defaultAmount: 0 },
  { id: 'custom', label: '自定义', aliases: [], defaultCurrency: 'CNY', defaultAmount: 0 }
];

const VALID_BRANDS = new Set(BRAND_CATALOG.map((b) => b.id));

function makeBillingId() {
  return 'bill_' + crypto.randomBytes(6).toString('hex');
}

function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function cleanPaidMonths(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const key = String(raw || '').trim();
    if (/^\d{4}-\d{2}$/.test(key) && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out.slice(-36);
}

function cleanBillingItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name || '').trim().slice(0, 60);
  if (!name) return null;
  const rawAmount = Number(raw.amount);
  const amount = Number.isFinite(rawAmount) && rawAmount >= 0
    ? Math.round(Math.min(999999, rawAmount) * 100) / 100
    : 0;
  const currency = VALID_CURRENCIES.has(String(raw.currency || '').toUpperCase())
    ? String(raw.currency).toUpperCase()
    : 'CNY';
  const cycle = VALID_CYCLES.has(raw.cycle) ? raw.cycle : 'monthly';
  const brand = VALID_BRANDS.has(raw.brand) ? raw.brand : detectBrand(name);
  const now = new Date();
  const day = clampInt(raw.day, 1, 31, now.getDate());
  const month = clampInt(raw.month, 1, 12, now.getMonth() + 1);
  const remindDays = clampInt(raw.remindDays, 0, 7, 2);
  const createdAt = Number.isFinite(Number(raw.createdAt)) && Number(raw.createdAt) > 0
    ? Number(raw.createdAt)
    : Date.now();
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0
    ? Number(raw.updatedAt)
    : createdAt;
  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 64) : makeBillingId(),
    name,
    brand,
    amount,
    currency,
    cycle,
    day,
    month,
    remindDays,
    paused: Boolean(raw.paused),
    paidMonths: cleanPaidMonths(raw.paidMonths),
    note: String(raw.note || '').trim().slice(0, 160),
    createdAt,
    updatedAt
  };
}

function detectBrand(text) {
  const lower = String(text || '').toLowerCase();
  if (!lower) return 'custom';
  for (const item of BRAND_CATALOG) {
    if (item.id === 'custom') continue;
    if (item.aliases.some((alias) => lower.includes(alias))) return item.id;
  }
  return 'custom';
}

function daysInMonth(year, month1To12) {
  return new Date(year, month1To12, 0).getDate();
}

function monthKey(year, month1To12) {
  return `${year}-${String(month1To12).padStart(2, '0')}`;
}

function dateKeyFromParts(year, month1To12, day) {
  return `${year}-${String(month1To12).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function occursInMonth(item, year, month1To12) {
  if (!item || item.paused) return false;
  if (item.cycle === 'monthly') return true;
  if (item.cycle === 'yearly') return item.month === month1To12;
  if (item.cycle === 'quarterly') {
    const startMonth = item.month || 1;
    return (((month1To12 - startMonth) % 3) + 3) % 3 === 0;
  }
  return true;
}

function occurrencesInMonth(items, year, month1To12) {
  const maxDay = daysInMonth(year, month1To12);
  const mKey = monthKey(year, month1To12);
  const result = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!occursInMonth(item, year, month1To12)) continue;
    const dueDay = Math.min(item.day || 1, maxDay);
    const paid = Array.isArray(item.paidMonths) && item.paidMonths.includes(mKey);
    const cnyEquivalent = Math.round(item.amount * (TO_CNY_RATE[item.currency] || 1) * 100) / 100;
    result.push({
      ...item,
      dueDay,
      dueDate: dateKeyFromParts(year, month1To12, dueDay),
      monthKey: mKey,
      paid,
      cnyEquivalent
    });
  }
  return result.sort((a, b) => a.dueDay - b.dueDay || b.cnyEquivalent - a.cnyEquivalent);
}

/**
 * Compute upcoming renewal reminders for active subscriptions.
 * Triggers once per billing occurrence when within 0..remindDays before dueDate.
 */
function dueBillingReminders(items, nowMs, notified) {
  const now = new Date(nowMs);
  const todayStart = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const due = [];

  // Check current month and next month (for cross-month reminders like Dec 30 -> Jan 1)
  const checks = [
    [now.getFullYear(), now.getMonth() + 1],
    now.getMonth() === 11 ? [now.getFullYear() + 1, 1] : [now.getFullYear(), now.getMonth() + 2]
  ];

  for (const [year, month] of checks) {
    const occs = occurrencesInMonth(items, year, month);
    for (const occ of occs) {
      if (occ.paid || !occ.remindDays || occ.remindDays <= 0) continue;
      const targetStart = Date.UTC(year, month - 1, occ.dueDay);
      const daysUntil = Math.round((targetStart - todayStart) / 86400000);
      if (daysUntil < 0 || daysUntil > occ.remindDays) continue;
      const key = `bill:${occ.id}:${occ.dueDate}:${daysUntil === 0 ? 'today' : 'advance'}`;
      if (notified && notified.has(key)) continue;
      const sym = CURRENCY_SYMBOLS[occ.currency] || '¥';
      due.push({
        key,
        id: occ.id,
        name: occ.name,
        dueDate: occ.dueDate,
        daysUntil,
        amountText: `${sym}${occ.amount.toFixed(2)}`,
        title: daysUntil === 0
          ? `今日扣费提醒 · ${occ.name}`
          : daysUntil === 1
            ? `明天续费提醒 · ${occ.name}`
            : `${daysUntil} 天后续费提醒 · ${occ.name}`,
        body: `${sym}${occ.amount.toFixed(2)} · 扣费日 ${occ.dueDate}${occ.note ? ' · ' + occ.note : '，不需要请记得取消'}`
      });
    }
  }
  return due.sort((a, b) => a.daysUntil - b.daysUntil);
}

/**
 * Parse subscription bill fields from OCR or pasted receipt text.
 * Runs 100% locally with zero network calls.
 */
function parseBillingFromText(rawText, nowDate = new Date()) {
  const text = String(rawText || '').replace(/\r/g, '\n').trim();
  const compact = text.replace(/\s+/g, ' ');
  const lower = compact.toLowerCase();

  // 1. Detect brand & friendly default name
  const brand = detectBrand(compact);
  const brandInfo = BRAND_CATALOG.find((b) => b.id === brand) || BRAND_CATALOG[BRAND_CATALOG.length - 1];
  let name = '';
  if (brand !== 'custom') {
    const planMatch = compact.match(/(?:pro|plus|max|premium|ultra|team|vip|svip|超级影视|大会员|黑胶\s*vip|200gb|2tb|50gb)/i);
    name = planMatch && !brandInfo.label.toLowerCase().includes(planMatch[0].toLowerCase())
      ? `${brandInfo.label} ${planMatch[0].trim()}`
      : brandInfo.label;
  } else {
    // Fallback: pick first concise non-empty line without only symbols/numbers
    const firstLine = text
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length >= 2 && l.length <= 40 && !/^[¥$￥\d.,\s:/-]+$/.test(l));
    name = firstLine ? firstLine.slice(0, 32) : '订阅服务';
  }

  // 2. Detect currency & amount
  let currency = brandInfo.defaultCurrency || 'CNY';
  let amount = 0;
  const amountPatterns = [
    { re: /(?:HK\$|HKD)\s*(\d{1,6}(?:[.,]\d{1,2})?)/i, cur: 'HKD' },
    { re: /(?:US\$|\$|USD)\s*(\d{1,6}(?:[.,]\d{1,2})?)/i, cur: 'USD' },
    { re: /(?:€|EUR)\s*(\d{1,6}(?:[.,]\d{1,2})?)/i, cur: 'EUR' },
    { re: /(?:¥|￥|RMB|CNY)\s*(\d{1,6}(?:[.,]\d{1,2})?)/i, cur: 'CNY' },
    { re: /(\d{1,6}(?:\.\d{1,2})?)\s*(?:美元|美金|USD)/i, cur: 'USD' },
    { re: /(\d{1,6}(?:\.\d{1,2})?)\s*(?:港币|港元|HKD)/i, cur: 'HKD' },
    { re: /(?:实付|扣款|金额|续费|支付|合计|总计|price|total|amount)[^\d]{0,10}(\d{1,6}(?:\.\d{1,2})?)/i, cur: null },
    { re: /(\d{1,6}(?:\.\d{1,2})?)\s*(?:元|块|人民币)/i, cur: 'CNY' }
  ];
  for (const { re, cur } of amountPatterns) {
    const m = compact.match(re);
    if (m) {
      const val = Number(m[1].replace(',', '.'));
      if (Number.isFinite(val) && val > 0) {
        amount = Math.round(val * 100) / 100;
        if (cur) currency = cur;
        break;
      }
    }
  }
  if (!amount && brandInfo.defaultAmount > 0) {
    amount = brandInfo.defaultAmount;
  }

  // 3. Detect billing cycle
  let cycle = 'monthly';
  if (/(?:包年|每年|年费|年卡|一年|yearly|annual|per\s*year|\/yr|\/year)/i.test(lower)) {
    cycle = 'yearly';
  } else if (/(?:每季|季卡|季度|quarterly|3\s*months)/i.test(lower)) {
    cycle = 'quarterly';
  }

  // 4. Detect billing day & month
  let day = nowDate.getDate();
  let month = nowDate.getMonth() + 1;
  let dayMatched = false;

  const isoDate = compact.match(/(?:20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
  const cnMonthDay = compact.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/);
  const everyMonthDay = compact.match(/(?:每月|每期|扣费日|还款日)[^\d]{0,6}(\d{1,2})\s*[日号]?/);
  const dayOnly = compact.match(/(\d{1,2})\s*[日号](?:扣款|扣费|续费|自动续费|到期)/);

  if (everyMonthDay) {
    day = clampInt(everyMonthDay[1], 1, 31, day);
    dayMatched = true;
  } else if (isoDate) {
    month = clampInt(isoDate[1], 1, 12, month);
    day = clampInt(isoDate[2], 1, 31, day);
    dayMatched = true;
  } else if (cnMonthDay) {
    month = clampInt(cnMonthDay[1], 1, 12, month);
    day = clampInt(cnMonthDay[2], 1, 31, day);
    dayMatched = true;
  } else if (dayOnly) {
    day = clampInt(dayOnly[1], 1, 31, day);
    dayMatched = true;
  }

  const confidence = (brand !== 'custom' ? 1 : 0) + (amount > 0 ? 1 : 0) + (dayMatched ? 1 : 0);

  return {
    ok: Boolean(text),
    confidence,
    rawText: text.slice(0, 600),
    draft: {
      name: name.slice(0, 60),
      brand,
      amount,
      currency,
      cycle,
      day,
      month,
      remindDays: 2,
      paused: false,
      note: text ? '来自账单识别' : ''
    }
  };
}

module.exports = {
  MAX_BILLING_ITEMS,
  BRAND_CATALOG,
  CURRENCY_SYMBOLS,
  TO_CNY_RATE,
  cleanBillingItem,
  detectBrand,
  occursInMonth,
  occurrencesInMonth,
  dueBillingReminders,
  parseBillingFromText
};
