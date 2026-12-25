'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const billing = require('../lib/calendar-billing');
const quota = require('../lib/calendar-quota');
const { computeCalendarModeBounds } = require('../lib/calendar-ipc');
const { SuiraStore } = require('../lib/store');

// 1. cleanBillingItem & brand auto-detection
{
  assert.equal(billing.cleanBillingItem(null), null);
  assert.equal(billing.cleanBillingItem({ name: '   ' }), null);

  const item = billing.cleanBillingItem({
    name: 'Cursor Pro',
    amount: 20,
    currency: 'usd',
    cycle: 'monthly',
    day: 31,
    remindDays: 2,
    paidMonths: ['2026-12', '2026-12', 'bad-format']
  });
  assert.equal(item.brand, 'cursor');
  assert.equal(item.currency, 'USD');
  assert.equal(item.day, 31);
  assert.deepEqual(item.paidMonths, ['2026-12']);
}

// 2. occurrencesInMonth handles month-end clamping, yearly, quarterly, paused
{
  const items = [
    billing.cleanBillingItem({ id: 'm1', name: 'Notion', amount: 72, cycle: 'monthly', day: 31 }),
    billing.cleanBillingItem({ id: 'y1', name: '阿里云年费', amount: 360, cycle: 'yearly', month: 2, day: 15 }),
    billing.cleanBillingItem({ id: 'q1', name: '季卡', amount: 60, cycle: 'quarterly', month: 1, day: 10 }),
    billing.cleanBillingItem({ id: 'p1', name: '已暂停', amount: 30, cycle: 'monthly', day: 5, paused: true })
  ];

  // Feb 2027 (28 days): monthly day 31 clamps to 28, yearly month=2 matches, quarterly month=1 skips Feb, paused skipped
  const feb = billing.occurrencesInMonth(items, 2027, 2);
  assert.equal(feb.length, 2);
  assert.equal(feb.find((x) => x.id === 'm1').dueDay, 28);
  assert.equal(feb.find((x) => x.id === 'y1').dueDay, 15);

  // Apr 2027: quarterly month=1 matches Apr (1, 4, 7, 10)
  const apr = billing.occurrencesInMonth(items, 2027, 4);
  assert.ok(apr.some((x) => x.id === 'q1'));
  assert.ok(!apr.some((x) => x.id === 'y1'));
}

// 3. Offline OCR receipt parser
{
  const p1 = billing.parseBillingFromText('Apple Store 自动续费通知\nClaude Pro\n实付 ¥145.00\n每月26日扣费', new Date(2026, 11, 24));
  assert.equal(p1.ok, true);
  assert.equal(p1.draft.brand, 'claude');
  assert.equal(p1.draft.amount, 145);
  assert.equal(p1.draft.currency, 'CNY');
  assert.equal(p1.draft.cycle, 'monthly');
  assert.equal(p1.draft.day, 26);
  assert.equal(p1.confidence, 3);

  const p2 = billing.parseBillingFromText('Receipt from Cursor\nPro Plan $20.00 / month\nBilled on 2026-12-25', new Date(2026, 11, 24));
  assert.equal(p2.draft.brand, 'cursor');
  assert.equal(p2.draft.currency, 'USD');
  assert.equal(p2.draft.amount, 20);
  assert.equal(p2.draft.day, 25);

  const p3 = billing.parseBillingFromText('哔哩哔哩大会员包年续费 148元 1月10日自动扣款', new Date(2026, 11, 24));
  assert.equal(p3.draft.brand, 'bilibili');
  assert.equal(p3.draft.cycle, 'yearly');
  assert.equal(p3.draft.amount, 148);
  assert.equal(p3.draft.month, 1);
  assert.equal(p3.draft.day, 10);
}

// 4. Billing renewal reminders (including cross-month & paid/muted skip)
{
  const items = [
    billing.cleanBillingItem({ id: 'b1', name: 'Cursor Pro', amount: 144, cycle: 'monthly', day: 1, remindDays: 2 }),
    billing.cleanBillingItem({ id: 'b2', name: '已付项', amount: 25, cycle: 'monthly', day: 31, remindDays: 2, paidMonths: ['2026-12'] }),
    billing.cleanBillingItem({ id: 'b3', name: '静音项', amount: 20, cycle: 'monthly', day: 31, remindDays: 0 })
  ];
  const notified = new Map();
  const dec30 = new Date(2026, 11, 30, 10, 0, 0).getTime();
  const due = billing.dueBillingReminders(items, dec30, notified);
  assert.equal(due.length, 1);
  assert.equal(due[0].id, 'b1');
  assert.equal(due[0].daysUntil, 2);
  assert.match(due[0].title, /2 天后续费提醒/);

  // Deduplication once notified
  notified.set(due[0].key, dec30);
  assert.equal(billing.dueBillingReminders(items, dec30, notified).length, 0);
}

// 5. 3-State Calendar Window Bounds across 1080p@125%, 1080p@150%, and 2K
{
  const area125 = { x: 0, y: 0, width: 1536, height: 816 };
  const desk = computeCalendarModeBounds('desk', area125, null);
  assert.equal(desk.width, 440);
  assert.equal(desk.height, 690);
  assert.ok(desk.x >= 12 && desk.x + desk.width <= area125.width - 12);

  // Morph desk -> lunar preserves top-right anchor inside workArea
  const lunar = computeCalendarModeBounds('lunar', area125, desk);
  assert.equal(lunar.width, 980);
  assert.equal(lunar.height, 700);
  assert.equal(lunar.x + lunar.width, desk.x + desk.width);

  // Morph lunar -> pin shrinks cleanly to 292x184
  const pin = computeCalendarModeBounds('pin', area125, lunar);
  assert.equal(pin.width, 292);
  assert.equal(pin.height, 184);
  assert.equal(pin.x + pin.width, lunar.x + lunar.width);

  // Compact 1080p@150% screen (height=672): desk height clamps safely inside workArea!
  const area150 = { x: 0, y: 0, width: 1280, height: 672 };
  const desk150 = computeCalendarModeBounds('desk', area150, null);
  assert.ok(desk150.height <= area150.height - 24, `desk height ${desk150.height} must fit 1080p@150%`);
}

// 6. Store persistence round-trip for calendarBilling & calendarWindowMode (JSON + SQLite)
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-cal-bill-'));
  const filePath = path.join(dir, 'store.json');
  try {
    const store = new SuiraStore(filePath);
    assert.equal(store.getSettings().calendarWindowMode, 'desk');
    assert.equal(store.getSettings().calendarShowLunar, false);
    const saved = await store.saveCalendarBillingItem({ name: 'Spotify', amount: 15, day: 18, cycle: 'monthly' });
    assert.equal(saved.ok, true);
    assert.equal(saved.items.length, 1);
    await store.updateSettings({ calendarWindowMode: 'lunar', calendarShowLunar: true });

    const reloaded = new SuiraStore(filePath);
    assert.equal(reloaded.getSettings().calendarWindowMode, 'lunar');
    assert.equal(reloaded.getSettings().calendarShowLunar, true);
    assert.equal(reloaded.getCalendarBilling().length, 1);
    assert.equal(reloaded.getCalendarBilling()[0].brand, 'spotify');

    const afterRemove = await reloaded.removeCalendarBillingItem(saved.item.id);
    assert.equal(afterRemove.length, 0);

    // SQLite store round-trip if node:sqlite is available
    const sqliteMod = require('../lib/sqlite-store');
    if (sqliteMod.isSqliteAvailable && sqliteMod.isSqliteAvailable()) {
      const dbPath = path.join(dir, 'library.db');
      const sq = new sqliteMod.SqliteSuiraStore(dbPath);
      const sqSaved = await sq.saveCalendarBillingItem({ name: 'Cursor Pro', amount: 20, currency: 'USD', day: 25 });
      assert.equal(sqSaved.ok, true);
      await sq.updateSettings({ calendarWindowMode: 'desk' });
      await sq.dispose?.();

      const sq2 = new sqliteMod.SqliteSuiraStore(dbPath);
      assert.equal(sq2.getCalendarBilling().length, 1);
      assert.equal(sq2.getCalendarBilling()[0].brand, 'cursor');
      assert.equal(sq2.getSettings().calendarWindowMode, 'desk');
      await sq2.dispose?.();
    }

    // 7. Quota accounts: Plus (5h+weekly) vs $100 (no 5h, weekly+monthly), state & reset notifications
    {
      const now = Date.now();
      const plus1 = quota.cleanQuotaAccount({
        name: 'OpenAI #1',
        provider: 'chatgpt',
        planLabel: 'Plus · 5h+周',
        loggedIn: true,
        windows: [
          { id: 'w_short', kind: 'rolling', label: '5小时窗口', enabled: true, durationHours: 5, resetAt: now + 2 * 3600000 },
          { id: 'w_week', kind: 'rolling', label: '每周额度', enabled: true, durationHours: 168, resetAt: now + 96 * 3600000 }
        ]
      });
      const tier100 = quota.cleanQuotaAccount({
        name: 'OpenAI $100',
        provider: 'chatgpt',
        planLabel: '$100 · 无5h',
        loggedIn: true,
        windows: [
          { id: 'w_short', kind: 'rolling', label: '5小时窗口', enabled: false, durationHours: 5, resetAt: now + 3600000 },
          { id: 'w_week', kind: 'rolling', label: '每周额度', enabled: true, durationHours: 168, resetAt: null },
          { id: 'w_month', kind: 'monthly', label: '每月充值/重置', enabled: true, monthlyDay: 15 }
        ]
      });
      const stPlus = quota.evaluateAccountState(plus1, now);
      assert.equal(stPlus.cooling, true);
      assert.equal(stPlus.nearestReset.id, 'w_short');

      // Disabled 5h window on $100 tier must NOT mark account as cooling!
      const st100 = quota.evaluateAccountState(tier100, now);
      assert.equal(st100.cooling, false);

      // Reset notification triggers once right after resetAt passes
      const justReset = { ...plus1, windows: [{ ...plus1.windows[0], resetAt: now - 30000 }] };
      const notified = new Map();
      const due = quota.dueQuotaResetNotifications([justReset, tier100], now, notified);
      assert.equal(due.length, 1);
      assert.match(due[0].title, /额度已重置/);
      notified.set(due[0].key, now);
      assert.equal(quota.dueQuotaResetNotifications([justReset], now, notified).length, 0);

      // Store round-trip for 3 OpenAI Plus accounts (JSON + SQLite)
      const qSaved = await reloaded.saveCalendarQuotaAccount(plus1);
      assert.equal(qSaved.ok, true);
      const qReload = new SuiraStore(filePath);
      assert.equal(qReload.getCalendarQuotas().length, 1);
      assert.equal(qReload.getCalendarQuotas()[0].loggedIn, true);
      assert.equal(qReload.getCalendarQuotas()[0].windows[0].durationHours, 5);

      if (sqliteMod.isSqliteAvailable && sqliteMod.isSqliteAvailable()) {
        const dbPath2 = path.join(dir, 'library-quota.db');
        const sqq = new sqliteMod.SqliteSuiraStore(dbPath2);
        await sqq.saveCalendarQuotaAccount(plus1);
        await sqq.saveCalendarQuotaAccount(tier100);
        await sqq.dispose?.();
        const sqq2 = new sqliteMod.SqliteSuiraStore(dbPath2);
        assert.equal(sqq2.getCalendarQuotas().length, 2);
        assert.equal(sqq2.getCalendarQuotas()[1].windows[0].enabled, false);
        await sqq2.dispose?.();
      }
      // 7b. Offline OCR quota parser: exact Codex Chinese popup (Image 3 scenario!) + auto-matching existing account
      const codexPopupText = [
        '你的使用额度已用完，将于 12月29日',
        '21:12 重置',
        '升级订阅或添加额度，即可立即获得更多',
        '用量；也可以先开启新的即时聊天，等待',
        '用量重置。',
        '添加额度',
        '5 小时用量上限 剩余 78%',
        '每周限额 剩余 0%',
        '额度 额度：0',
        '管理用量',
        'QP Quan Pham !'
      ].join('\n');

      const parsedNew = quota.parseQuotaFromText(codexPopupText, [], new Date(2026, 11, 25, 23, 6));
      assert.equal(parsedNew.ok, true);
      assert.equal(parsedNew.detectedName, 'Quan Pham');
      assert.equal(parsedNew.draft.name, 'Quan Pham');
      assert.equal(parsedNew.draft.provider, 'chatgpt');
      assert.equal(parsedNew.draft.windows[0].enabled, true);
      assert.equal(parsedNew.draft.windows[0].remainingPercent, 78);
      assert.equal(parsedNew.draft.windows[0].resetAt, null);
      assert.equal(parsedNew.draft.windows[1].enabled, true);
      assert.equal(parsedNew.draft.windows[1].remainingPercent, 0);
      assert.ok(parsedNew.draft.windows[1].resetAt > Date.parse('2026-12-29T12:00:00'));
      const resetDt = new Date(parsedNew.draft.windows[1].resetAt);
      assert.equal(resetDt.getMonth() + 1, 12);
      assert.equal(resetDt.getDate(), 29);
      assert.equal(resetDt.getHours(), 21);
      assert.equal(resetDt.getMinutes(), 12);

      // Re-scanning the same account automatically matches existing Quan Pham record!
      const savedQuan = quota.cleanQuotaAccount(parsedNew.draft);
      const parsedUpdate = quota.parseQuotaFromText(codexPopupText, [savedQuan], new Date(2026, 11, 25, 23, 6));
      assert.equal(parsedUpdate.matchedAccountId, savedQuan.id);
      assert.equal(parsedUpdate.draft.id, savedQuan.id);

      // English Claude popup with relative reset time ("Resets in 2h 35m") & 5h hit 0%
      const claudeEn = quota.parseQuotaFromText(
        'Claude Pro\n5-hour limit 0% remaining\nResets in 2h 35m\nWeekly limit 64% left\nalice@example.com',
        [],
        new Date(2026, 11, 25, 10, 0)
      );
      assert.equal(claudeEn.draft.provider, 'claude');
      assert.equal(claudeEn.draft.name, 'alice@example.com');
      assert.equal(claudeEn.draft.windows[0].remainingPercent, 0);
      assert.ok(claudeEn.draft.windows[0].resetAt > new Date(2026, 11, 25, 12, 0).getTime());
      assert.equal(claudeEn.draft.windows[1].remainingPercent, 64);
      assert.equal(claudeEn.draft.windows[1].resetAt, null);

      // $100 tier screenshot with ONLY weekly limit (no 5h line)
      const tier100Ocr = quota.parseQuotaFromText(
        '每周限额 剩余 42%\n管理用量\nBob Chen',
        [],
        new Date(2026, 11, 25, 10, 0)
      );
      assert.equal(tier100Ocr.draft.name, 'Bob Chen');
      assert.equal(tier100Ocr.draft.windows[0].enabled, false);
      assert.equal(tier100Ocr.draft.windows[1].enabled, true);
      assert.equal(tier100Ocr.draft.windows[1].remainingPercent, 42);
    }

    // 8. Syntax check on renderer desk module
    const deskSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'calendar-desk.js'), 'utf8');
    new Function(deskSrc);
    console.log('Calendar desk, billing & quota checks passed.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
