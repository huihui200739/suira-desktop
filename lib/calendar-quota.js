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
      { id: 'w_short', kind: 'rolling', label: '5小时窗口', enabled: true, durationHours: 5 },
      { id: 'w_week', kind: 'rolling', label: '每周额度', enabled: true, durationHours: 168 },
      { id: 'w_month', kind: 'monthly', label: '每月充值/重置', enabled: false, monthlyDay: 1 }
    ]
  },
  {
    id: 'chatgpt_100',
    provider: 'chatgpt',
    label: 'ChatGPT $100 档（无5h）',
    planLabel: '$100 · 无5h',
    windows: [
      { id: 'w_short', kind: 'rolling', label: '5小时窗口', enabled: false, durationHours: 5 },
      { id: 'w_week', kind: 'rolling', label: '每周额度', enabled: true, durationHours: 168 },
      { id: 'w_month', kind: 'monthly', label: '每月充值/重置', enabled: true, monthlyDay: 1 }
    ]
  },
  {
    id: 'claude_pro',
    provider: 'claude',
    label: 'Claude Pro / Max',
    planLabel: 'Claude · 5h+周',
    windows: [
      { id: 'w_short', kind: 'rolling', label: '5小时窗口', enabled: true, durationHours: 5 },
      { id: 'w_week', kind: 'rolling', label: '每周额度', enabled: true, durationHours: 168 },
      { id: 'w_month', kind: 'monthly', label: '每月充值/重置', enabled: false, monthlyDay: 1 }
    ]
  },
  {
    id: 'cursor_pro',
    provider: 'cursor',
    label: 'Cursor / 按月额度',
    planLabel: '按月重置',
    windows: [
      { id: 'w_short', kind: 'rolling', label: '短周期限制', enabled: false, durationHours: 5 },
      { id: 'w_week', kind: 'rolling', label: '每周额度', enabled: false, durationHours: 168 },
      { id: 'w_month', kind: 'monthly', label: '每月充值/重置', enabled: true, monthlyDay: 1 }
    ]
  },
  {
    id: 'gemini_pro',
    provider: 'gemini',
    label: 'Gemini 高级版',
    planLabel: '24h 窗口',
    windows: [
      { id: 'w_short', kind: 'rolling', label: '24小时额度', enabled: true, durationHours: 24 },
      { id: 'w_week', kind: 'rolling', label: '每周额度', enabled: false, durationHours: 168 },
      { id: 'w_month', kind: 'monthly', label: '每月充值/重置', enabled: false, monthlyDay: 1 }
    ]
  },
  {
    id: 'custom',
    provider: 'custom',
    label: '完全自定义',
    planLabel: '自定义规则',
    windows: [
      { id: 'w_short', kind: 'rolling', label: '短周期窗口', enabled: true, durationHours: 5 },
      { id: 'w_week', kind: 'rolling', label: '每周额度', enabled: false, durationHours: 168 },
      { id: 'w_month', kind: 'monthly', label: '每月充值/重置', enabled: false, monthlyDay: 1 }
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

function cleanPercent(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, n));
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
  const remainingPercent = cleanPercent(raw.remainingPercent);
  return { id, kind, label, enabled, durationHours, monthlyDay, resetAt, triggeredAt, remainingPercent };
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
      cleanWindow({ id: 'w_short', kind: 'rolling', label: '5小时窗口', enabled: true, durationHours: 5 }, 0),
      cleanWindow({ id: 'w_week', kind: 'rolling', label: '每周额度', enabled: true, durationHours: 168 }, 1)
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

// =========================================================================
// Offline OCR Quota Screenshot Parser (Codex / ChatGPT / Claude / Cursor / Gemini)
// =========================================================================
const MONTH_MAP = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12
};

function parsePercentNear(lines, idx) {
  const chunk = [lines[idx] || '', lines[idx + 1] || ''].join(' ');
  const remZh = chunk.match(/(?:剩余|可用)\s*(\d{1,3})\s*%/);
  if (remZh) return cleanPercent(remZh[1]);
  const remEn = chunk.match(/(\d{1,3})\s*%\s*(?:left|remaining)/i);
  if (remEn) return cleanPercent(remEn[1]);
  const usedZh = chunk.match(/(?:已用|已使用)\s*(\d{1,3})\s*%/);
  if (usedZh) return cleanPercent(100 - Number(usedZh[1]));
  const usedEn = chunk.match(/(\d{1,3})\s*%\s*used/i);
  if (usedEn) return cleanPercent(100 - Number(usedEn[1]));
  const bare = (lines[idx] || '').match(/(\d{1,3})\s*%/);
  if (bare) return cleanPercent(bare[1]);
  const bareNext = (lines[idx + 1] || '').match(/^\s*(?:剩余|可用)?\s*(\d{1,3})\s*%\s*$/);
  if (bareNext) return cleanPercent(bareNext[1]);
  return null;
}

function parseResetTimestamp(compact, nowDate) {
  const nowMs = nowDate.getTime();
  const baseYear = nowDate.getFullYear();

  const buildLocal = (y, m, d, hh, mm) => {
    const dt = new Date(y, m - 1, d, hh, mm, 0, 0);
    return Number.isFinite(dt.getTime()) ? dt.getTime() : null;
  };

  const to24h = (hh, ampm) => {
    let h = Number(hh);
    if (!ampm) return h;
    const low = ampm.toLowerCase();
    if (low === 'pm' && h < 12) h += 12;
    if (low === 'am' && h === 12) h = 0;
    return h;
  };

  // 1. Full Chinese/ISO date + time: "2026年12月29日 21:12" or "2026-12-29 21:12"
  const fullDt = compact.match(/(20\d{2})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*[日号]?\s*(?:[T\s,]+)?(\d{1,2})\s*[:：]\s*(\d{2})/);
  if (fullDt) {
    return buildLocal(Number(fullDt[1]), Number(fullDt[2]), Number(fullDt[3]), Number(fullDt[4]), Number(fullDt[5]));
  }

  // 2. Chinese month-day + time (handles wrapped lines like "将于 12月29日\n21:12 重置")
  const cnMdTime = compact.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]\s*(\d{1,2})\s*[:：]\s*(\d{2})/);
  if (cnMdTime) {
    const m = Number(cnMdTime[1]), d = Number(cnMdTime[2]), hh = Number(cnMdTime[3]), mm = Number(cnMdTime[4]);
    let ts = buildLocal(baseYear, m, d, hh, mm);
    // Year rollover (e.g. Dec 28 -> Jan 3 next year)
    if (ts && ts < nowMs - 12 * 3600000) {
      ts = buildLocal(baseYear + 1, m, d, hh, mm);
    }
    return ts;
  }

  // 3. English month-day + time: "Dec 29, 9:12 PM" / "Dec 29 at 21:12"
  const enMdTime = compact.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*,?\s*(?:at\s*)?|\s+)(\d{1,2})\s*[:：]\s*(\d{2})\s*(am|pm)?/i);
  if (enMdTime) {
    const m = MONTH_MAP[enMdTime[1].toLowerCase()];
    const d = Number(enMdTime[2]);
    const hh = to24h(enMdTime[3], enMdTime[5]);
    const mm = Number(enMdTime[4]);
    let ts = buildLocal(baseYear, m, d, hh, mm);
    if (ts && ts < nowMs - 12 * 3600000) {
      ts = buildLocal(baseYear + 1, m, d, hh, mm);
    }
    return ts;
  }

  // 4. Relative duration: "3小时24分后重置" / "Resets in 3h 24m" / "2天5小时后"
  const relZh = compact.match(/(?:(\d{1,2})\s*天\s*)?(?:(\d{1,2})\s*(?:个)?小时\s*)?(?:(\d{1,2})\s*分(?:钟)?)?\s*后\s*(?:重置|恢复|重试)/);
  if (relZh && (relZh[1] || relZh[2] || relZh[3])) {
    const mins = (Number(relZh[1] || 0) * 1440) + (Number(relZh[2] || 0) * 60) + Number(relZh[3] || 0);
    if (mins > 0) return nowMs + mins * 60000;
  }
  const relEn = compact.match(/resets?\s+in\s+(?:(\d{1,2})\s*d(?:ays?)?\s*)?(?:(\d{1,2})\s*h(?:ours?|rs?)?\s*)?(?:(\d{1,2})\s*m(?:in(?:s|utes?)?)?)?/i);
  if (relEn && (relEn[1] || relEn[2] || relEn[3])) {
    const mins = (Number(relEn[1] || 0) * 1440) + (Number(relEn[2] || 0) * 60) + Number(relEn[3] || 0);
    if (mins > 0) return nowMs + mins * 60000;
  }

  // 5. Time-only reset: "将于 21:12 重置" / "明天 03:40" / "resets at 9:12 PM"
  const timeOnly = compact.match(/(?:将于|明天|今天|resets?\s*(?:at)?|后重试)\s*(?:(明天|tomorrow)\s*)?(\d{1,2})\s*[:：]\s*(\d{2})\s*(am|pm)?/i);
  if (timeOnly) {
    const hh = to24h(timeOnly[2], timeOnly[4]);
    const mm = Number(timeOnly[3]);
    const dt = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate(), hh, mm, 0, 0);
    if (timeOnly[1] || dt.getTime() <= nowMs) dt.setDate(dt.getDate() + 1);
    return dt.getTime();
  }

  return null;
}

const UI_NOISE_RE = /(使用额度|已用完|重置|升级订阅|添加额度|获取更多|即时聊天|等待|用量上限|每周限额|每周用量|管理用量|已达到|使用上限|升级套餐|充值额度|后重试|新聊天|资料空间|代码审查|插件|更多|展开显示|最近|完全访问|剩余|额度[:：]?|resets?|usage\s*limit|weekly\s*limit|add\s*credits?|manage\s*usage|upgrade|remaining|credits?[:：]?|5\s*-?\s*hour|5\s*小时|gpt-\d|codex|claude|cursor)/i;

function cleanCandidateName(line) {
  let s = String(line || '').trim();
  // Strip trailing status icons like "!", "⚙", "⚙️", "•", "|"
  s = s.replace(/[\s!！?？⚙️⚙•·|丨\\/]+$/g, '').trim();
  // Strip leading circular avatar initials like "QP Quan Pham" -> "Quan Pham"
  s = s.replace(/^[A-Z0-9]{1,2}\s+(?=[A-Z\u4e00-\u9fa5])/, '').trim();
  // Strip leading lone icon symbols
  s = s.replace(/^[^A-Za-z0-9\u4e00-\u9fa5]+/, '').trim();
  return s;
}

function extractAccountName(lines) {
  // 1. Email address anywhere has highest precision
  for (const line of lines) {
    const email = line.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    if (email) return email[0];
  }

  // 2. Look specifically right after "管理用量" / "Manage usage" (Codex / ChatGPT popup footer)
  const manageIdx = lines.findIndex((l) => /管理用量|manage\s*usage/i.test(l));
  if (manageIdx >= 0) {
    for (let i = manageIdx + 1; i < Math.min(lines.length, manageIdx + 4); i++) {
      const cleaned = cleanCandidateName(lines[i]);
      if (cleaned.length >= 2 && cleaned.length <= 40 && !UI_NOISE_RE.test(cleaned) && !/^\d+[%:：\d\s]*$/.test(cleaned)) {
        return cleaned;
      }
    }
  }

  // 3. Scan from bottom up for a clean person/account name (Latin full name like "Quan Pham" or concise handle)
  for (let i = lines.length - 1; i >= 0; i--) {
    const cleaned = cleanCandidateName(lines[i]);
    if (!cleaned || cleaned.length < 2 || cleaned.length > 36) continue;
    if (UI_NOISE_RE.test(cleaned)) continue;
    if (/^\d+[\d\s.:：/%-]*$/.test(cleaned)) continue;
    if (/^[A-Za-z][A-Za-z0-9._-]*(?:\s+[A-Za-z][A-Za-z0-9._-]*){0,2}$/.test(cleaned)) {
      return cleaned;
    }
  }

  return '';
}

function detectQuotaProvider(compact) {
  const lower = compact.toLowerCase();
  if (/claude|anthropic|sonnet|opus/.test(lower)) return 'claude';
  if (/cursor|fast\s*request/.test(lower)) return 'cursor';
  if (/gemini|google\s*ai/.test(lower)) return 'gemini';
  if (/github|copilot/.test(lower)) return 'github';
  if (/codex|openai|chatgpt|gpt|用量上限|每周限额|管理用量|添加额度/.test(lower)) return 'chatgpt';
  return 'custom';
}

/**
 * Parse AI quota popup / banner OCR text into a structured account update draft.
 * Automatically matches existing saved accounts by name or email to update in place.
 */
function parseQuotaFromText(rawText, existingAccounts = [], nowDate = new Date()) {
  const text = String(rawText || '').replace(/\r/g, '\n').trim();
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const compact = lines.join(' ');
  const nowMs = nowDate.getTime();

  const provider = detectQuotaProvider(compact);
  const detectedName = extractAccountName(lines);
  const resetAt = parseResetTimestamp(compact, nowDate);

  // Detect window lines & remaining percentages
  let hasShort = false;
  let shortDurationHours = 5;
  let shortPercent = null;
  let hasWeekly = false;
  let weeklyPercent = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/5\s*小时|5\s*-?\s*hour|5h/i.test(line)) {
      hasShort = true;
      shortDurationHours = 5;
      const p = parsePercentNear(lines, i);
      if (p !== null) shortPercent = p;
    } else if (/24\s*小时|每日限额|每日用量|daily\s*limit/i.test(line)) {
      hasShort = true;
      shortDurationHours = 24;
      const p = parsePercentNear(lines, i);
      if (p !== null) shortPercent = p;
    }
    if (/每周|周限额|周用量|weekly\s*limit|7\s*-?\s*day/i.test(line)) {
      hasWeekly = true;
      const p = parsePercentNear(lines, i);
      if (p !== null) weeklyPercent = p;
    }
  }

  // Credits / balance snippet (e.g. "额度：0")
  const creditMatch = compact.match(/(?:^|\s)(?:额度|credits?)\s*[:：]\s*(\$?\d+(?:\.\d+)?)/i);
  const creditNote = creditMatch ? `额度：${creditMatch[1]}` : '';

  // Match against existing accounts (case-insensitive exact or email/name containment)
  const norm = (s) => String(s || '').trim().toLowerCase();
  const targetNorm = norm(detectedName);
  let matched = null;
  if (targetNorm && Array.isArray(existingAccounts)) {
    matched = existingAccounts.find((a) => norm(a.name) === targetNorm)
      || existingAccounts.find((a) => norm(a.name).includes(targetNorm) || targetNorm.includes(norm(a.name)))
      || existingAccounts.find((a) => norm(a.note) && norm(a.note).includes(targetNorm));
  }

  // Decide which window owns resetAt
  let shortResetAt = null;
  let weekResetAt = null;
  if (resetAt && resetAt > nowMs) {
    const diffHours = (resetAt - nowMs) / 3600000;
    if (weeklyPercent === 0 && shortPercent !== 0) {
      hasWeekly = true;
      weekResetAt = resetAt;
    } else if (shortPercent === 0 && weeklyPercent !== 0) {
      hasShort = true;
      shortResetAt = resetAt;
    } else if (diffHours > shortDurationHours + 1) {
      hasWeekly = true;
      weekResetAt = resetAt;
    } else {
      hasShort = true;
      shortResetAt = resetAt;
    }
  }

  // If neither window explicitly matched in text, default to matched account's windows or ChatGPT Plus
  if (!hasShort && !hasWeekly) {
    if (matched) {
      const mShort = (matched.windows || []).find((w) => w.kind === 'rolling' && w.durationHours < 72);
      const mWeek = (matched.windows || []).find((w) => w.kind === 'rolling' && w.durationHours >= 72);
      hasShort = Boolean(mShort?.enabled);
      hasWeekly = Boolean(mWeek?.enabled);
    } else {
      hasShort = true;
      hasWeekly = true;
    }
  }

  const prevShort = (matched?.windows || []).find((w) => w.kind === 'rolling' && w.durationHours < 72);
  const prevWeek = (matched?.windows || []).find((w) => w.kind === 'rolling' && w.durationHours >= 72);
  const prevMonth = (matched?.windows || []).find((w) => w.kind === 'monthly');

  const shortWin = {
    id: prevShort?.id || 'w_short',
    kind: 'rolling',
    label: prevShort?.label || (shortDurationHours === 24 ? '24小时额度' : '5小时窗口'),
    enabled: hasShort,
    durationHours: prevShort?.durationHours || shortDurationHours,
    resetAt: shortResetAt !== null ? shortResetAt : (shortPercent !== null && shortPercent > 0 ? null : (prevShort?.resetAt || null)),
    remainingPercent: shortPercent !== null ? shortPercent : (prevShort?.remainingPercent ?? null)
  };

  const weekWin = {
    id: prevWeek?.id || 'w_week',
    kind: 'rolling',
    label: prevWeek?.label || '每周额度',
    enabled: hasWeekly,
    durationHours: prevWeek?.durationHours || 168,
    resetAt: weekResetAt !== null ? weekResetAt : (weeklyPercent !== null && weeklyPercent > 0 ? null : (prevWeek?.resetAt || null)),
    remainingPercent: weeklyPercent !== null ? weeklyPercent : (prevWeek?.remainingPercent ?? null)
  };

  const monthWin = prevMonth
    ? { ...prevMonth }
    : { id: 'w_month', kind: 'monthly', label: '每月充值/重置', enabled: false, monthlyDay: nowDate.getDate() };

  const inferredPlan = matched?.planLabel
    || (hasShort && hasWeekly ? 'Plus · 5h+周' : (!hasShort && hasWeekly ? '$100 · 无5h' : (shortDurationHours === 24 ? '24h 窗口' : '自定义')));

  const summaryParts = [];
  if (hasShort && shortPercent !== null) summaryParts.push(`${shortWin.label} 剩 ${shortPercent}%`);
  if (hasWeekly && weeklyPercent !== null) summaryParts.push(`${weekWin.label} 剩 ${weeklyPercent}%`);
  if (resetAt) {
    const d = new Date(resetAt);
    const pad = (n) => String(n).padStart(2, '0');
    summaryParts.push(`${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())} 重置`);
  }

  const confidence = (detectedName ? 1 : 0) + (shortPercent !== null || weeklyPercent !== null ? 1 : 0) + (resetAt ? 1 : 0);

  return {
    ok: Boolean(text),
    confidence,
    detectedName,
    matchedAccountId: matched?.id || '',
    matchedAccountName: matched?.name || '',
    summary: summaryParts.join(' · '),
    rawText: text.slice(0, 800),
    draft: {
      id: matched?.id || '',
      name: matched?.name || detectedName || (provider === 'chatgpt' ? 'OpenAI 账号' : 'AI 账号'),
      provider: matched?.provider || provider,
      planLabel: inferredPlan,
      loggedIn: true,
      remindOnReset: matched ? matched.remindOnReset !== false : true,
      note: creditNote || matched?.note || '来自截图自动识别',
      windows: [shortWin, weekWin, monthWin]
    }
  };
}

module.exports = {
  MAX_QUOTA_ACCOUNTS,
  QUOTA_PRESETS,
  cleanQuotaAccount,
  evaluateAccountState,
  dueQuotaResetNotifications,
  parseQuotaFromText
};
