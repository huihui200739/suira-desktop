'use strict';

const crypto = require('node:crypto');

const MAX_QUOTA_ACCOUNTS = 60;
const VALID_PROVIDERS = new Set(['chatgpt', 'claude', 'cursor', 'gemini', 'github', 'custom']);
const VALID_KINDS = new Set(['rolling', 'monthly']);

const QUOTA_PRESETS = [
  {
    id: 'chatgpt_plus',
    provider: 'chatgpt',
    label: 'ChatGPT Plus ($20)',
    planLabel: 'Plus · 5h+周',
    windows: [
      { id: 'w_5h', kind: 'rolling', label: '5小时窗口', enabled: true, durationHours: 5 },
      { id: 'w_7d', kind: 'rolling', label: '每周额度', enabled: true, durationHours: 168 },
      { id: 'w_mo', kind: 'monthly', label: '每月充值/重置', enabled: false, monthlyDay: 1 }
    ]
  },
  {
    id: 'chatgpt_100',
    provider: 'chatgpt',
    label: 'ChatGPT $100 档（无5h）',
    planLabel: '$100 · 无5h',
    windows: [
      { id: 'w_5h', kind: 'rolling', label: '5小时窗口', enabled: false, durationHours: 5 },
      { id: 'w_7d', kind: 'rolling', label: '每周额度', enabled: true, durationHours: 168 },
      { id: 'w_mo', kind: 'monthly', label: '每月充值/重置', enabled: true, monthlyDay: 1 }
    ]
  },
  {
    id: 'claude_pro',
    provider: 'claude',
    label: 'Claude Pro / Max',
    planLabel: 'Claude · 5h+周',
    windows: [
      { id: 'w_5h', kind: 'rolling', label: '5小时窗口', enabled: true, durationHours: 5 },
      { id: 'w_7d', kind: 'rolling', label: '每周额度', enabled: true, durationHours: 168 },
      { id: 'w_mo', kind: 'monthly', label: '每月充值/重置', enabled: false, monthlyDay: 1 }
    ]
  },
  {
    id: 'cursor_pro',
    provider: 'cursor',
    label: 'Cursor / 按月额度',
    planLabel: '按月重置',
    windows: [
      { id: 'w_5h', kind: 'rolling', label: '短周期限制', enabled: false, durationHours: 5 },
      { id: 'w_7d', kind: 'rolling', label: '每周额度', enabled: false, durationHours: 168 },
      { id: 'w_mo', kind: 'monthly', label: '每月充值/重置', enabled: true, monthlyDay: 1 }
    ]
  },
  {
    id: 'gemini_pro',
    provider: 'gemini',
    label: 'Gemini 高级版',
    planLabel: '日限 + 月度',
    windows: [
      { id: 'w_24h', kind: 'rolling', label: '24小时额度', enabled: true, durationHours: 24 },
      { id: 'w_7d', kind: 'rolling', label: '每周额度', enabled: false, durationHours: 168 },
      { id: 'w_mo', kind: 'monthly', label: '每月充值/重置', enabled: false, monthlyDay: 1 }
    ]
  },
  {
    id: 'custom',
    provider: 'custom',
    label: '完全自定义',
    planLabel: '自定义规则',
    windows: [
      { id: 'w_5h', kind: 'rolling', label: '短周期窗口', enabled: true, durationHours: 5 },
      { id: 'w_7d', kind: 'rolling', label: '每周额度', enabled: false, durationHours: 168 },
      { id: 'w_mo', kind: 'monthly', label: '每月充值/重置', enabled: false, monthlyDay: 1 }
    ]
  }
];

function makeQuotaId(prefix = 'quota') {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function cleanWindow(raw, idx) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = VALID_KINDS.has(raw.kind) ? raw.kind : 'rolling';
  const defaultLabel = kind === 'monthly' ? '每月充值/重置' : (idx === 0 ? '5小时窗口' : '每周额度');
  const label = String(raw.label || defaultLabel).trim().slice(0, 24) || defaultLabel;
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 40) : `w_${idx + 1}`;
  const enabled = raw.enabled !== false;
  const durationHours = kind === 'rolling'
    ? Math.max(0.5, Math.min(744, Math.round((Number(raw.durationHours) || 5) * 10) / 10))
    : 0;
  const monthlyDay = kind === 'monthly' ? clampInt(raw.monthlyDay, 1, 31, 1) : 1;
  const rawReset = Number(raw.resetAt);
  const resetAt = kind === 'rolling' && Number.isFinite(rawReset) && rawReset > 0 ? Math.round(rawReset) : null;
  const rawTriggered = Number(raw.triggeredAt);
  const triggeredAt = Number.isFinite(rawTriggered) && rawTriggered > 0 ? Math.round(rawTriggered) : null;
  return { id, kind, label, enabled, durationHours, monthlyDay, resetAt, triggeredAt };
}

function cleanQuotaAccount(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name || '').trim().slice(0, 60);
  if (!name) return null;
  const provider = VALID_PROVIDERS.has(raw.provider) ? raw.provider : 'chatgpt';
  const planLabel = String(raw.planLabel || '').trim().slice(0, 32);
  const rawWindows = Array.isArray(raw.windows) ? raw.windows : [];
  const windows = rawWindows.map(cleanWindow).filter(Boolean).slice(0, 4);
  if (!windows.length) {
    windows.push(
      cleanWindow({ id: 'w_5h', kind: 'rolling', label: '5小时窗口', enabled: true, durationHours: 5 }, 0),
      cleanWindow({ id: 'w_7d', kind: 'rolling', label: '每周额度', enabled: true, durationHours: 168 }, 1)
    );
  }
  const now = Date.now();
  const createdAt = Number.isFinite(Number(raw.createdAt)) && Number(raw.createdAt) > 0 ? Number(raw.createdAt) : now;
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0 ? Number(raw.updatedAt) : createdAt;
  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 64) : makeQuotaId(),
    name,
    provider,
    planLabel,
    loggedIn: Boolean(raw.loggedIn),
    remindOnReset: raw.remindOnReset !== false,
    note: String(raw.note || '').trim().slice(0, 160),
    windows,
    createdAt,
    updatedAt
  };
}

function evaluateAccountState(account, nowMs = Date.now()) {
  const activeCooldowns = [];
  for (const w of account?.windows || []) {
    if (!w.enabled || w.kind !== 'rolling' || !w.resetAt) continue;
    const remainingMs = w.resetAt - nowMs;
    if (remainingMs > 0) {
      activeCooldowns.push({ ...w, remainingMs });
    }
  }
  activeCooldowns.sort((a, b) => a.remainingMs - b.remainingMs);
  return {
    cooling: activeCooldowns.length > 0,
    nearestReset: activeCooldowns[0] || null,
    activeCooldowns
  };
}

/**
 * Compute accounts whose rolling quota cooldown just finished within the last 15 minutes
 * so Windows native notifications alert the user immediately when an account is ready again.
 */
function dueQuotaResetNotifications(accounts, nowMs, notified) {
  const due = [];
  const lookbackMs = 15 * 60 * 1000;
  for (const acc of Array.isArray(accounts) ? accounts : []) {
    if (!acc || acc.remindOnReset === false) continue;
    for (const w of acc.windows || []) {
      if (!w.enabled || w.kind !== 'rolling' || !w.resetAt) continue;
      if (w.resetAt > nowMs || w.resetAt < nowMs - lookbackMs) continue;
      const key = `quota:${acc.id}:${w.id}:${w.resetAt}`;
      if (notified && notified.has(key)) continue;
      due.push({
        key,
        accountId: acc.id,
        windowId: w.id,
        resetAt: w.resetAt,
        title: `⚡ 额度已重置 · ${acc.name}`,
        body: `${w.label} 已恢复满血${acc.loggedIn ? '（当前已登录）' : '，现在可以切回这个账号使用了'}`
      });
    }
  }
  return due.sort((a, b) => a.resetAt - b.resetAt);
}

module.exports = {
  MAX_QUOTA_ACCOUNTS,
  QUOTA_PRESETS,
  cleanQuotaAccount,
  evaluateAccountState,
  dueQuotaResetNotifications
};
