'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const billing = require('../lib/calendar-billing');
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

    // 7. Syntax check on renderer desk module
    const deskSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'calendar-desk.js'), 'utf8');
    new Function(deskSrc);
    console.log('Calendar desk & billing checks passed.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
