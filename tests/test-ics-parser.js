'use strict';

const assert = require('node:assert/strict');
const { parseIcs, findNextUpcomingEvent } = require('../lib/ics-parser');
const { isNoiseShortcut, sortAppsByUsage } = require('../lib/app-index');

let passed = 0;
function t(name, fn) {
  fn();
  passed += 1;
  console.log('  PASS ', name);
}

console.log('\n== ICS 日历解析与提醒 ==');

t('解析带折行、转义符与全天/定时事件的 .ics', () => {
  const ics = [
    'BEGIN:VCALENDAR',
    'BEGIN:VEVENT',
    'UID:evt-1',
    'SUMMARY:产品评审\\, 会议',
    'DTSTART:20261201T143000',
    'LOCATION:3F 会议室',
    'DESCRIPTION:第一行\\n第二',
    ' 行续写',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'SUMMARY:版本发布日',
    'DTSTART;VALUE=DATE:20261205',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
  const events = parseIcs(ics);
  assert.equal(events.length, 2);
  assert.equal(events[0].title, '产品评审, 会议');
  assert.equal(events[0].date, '2026-12-01');
  assert.equal(events[0].time, '14:30');
  assert.equal(events[0].location, '3F 会议室');
  assert.equal(events[0].notes, '第一行\n第二行续写');
  assert.equal(events[1].date, '2026-12-05');
  assert.equal(events[1].time, '');
});

t('UTC Z 时间在不同非 UTC 时区下正确换算本地日期与时间（含跨日）', () => {
  const ics = [
    'BEGIN:VCALENDAR',
    'BEGIN:VEVENT',
    'SUMMARY:跨日 UTC 会议',
    'DTSTART:20261201T203000Z',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
  const shanghai = parseIcs(ics, { tzOffsetMinutes: 480 });
  assert.equal(shanghai[0].date, '2026-12-02');
  assert.equal(shanghai[0].time, '04:30');
  const ny = parseIcs(ics, { tzOffsetMinutes: -300 });
  assert.equal(ny[0].date, '2026-12-01');
  assert.equal(ny[0].time, '15:30');
});

t('findNextUpcomingEvent 精确挑出今日最近未完成日程', () => {
  const now = new Date(2026, 11, 1, 14, 0, 0);
  const events = [
    { id: '1', title: '已结束', meta: { date: '2026-12-01', time: '10:00', done: false } },
    { id: '2', title: '已完成', meta: { date: '2026-12-01', time: '14:10', done: true } },
    { id: '3', title: '下午评审', meta: { date: '2026-12-01', time: '14:25', done: false } },
    { id: '4', title: '晚间同步', meta: { date: '2026-12-01', time: '19:00', done: false } }
  ];
  const next = findNextUpcomingEvent(events, now);
  assert.ok(next);
  assert.equal(next.id, '3');
  assert.equal(next.minutesUntil, 25);
});

console.log('\n== 应用启动台去噪与高频排序 ==');

t('自动过滤系统辅助、卸载、帮助、手册等噪音快捷方式', () => {
  assert.equal(isNoiseShortcut('Uninstall Foo'), true);
  assert.equal(isNoiseShortcut('Python 3.12 Manuals'), true);
  assert.equal(isNoiseShortcut('Narrator'), true);
  assert.equal(isNoiseShortcut('放大镜'), true);
  assert.equal(isNoiseShortcut('Visual Studio Code'), false);
  assert.equal(isNoiseShortcut('微信'), false);
});

t('sortAppsByUsage 按启动频次优先于最近使用时间置顶常用应用', () => {
  const apps = [
    { name: 'A', filePath: 'C:\\a.lnk' },
    { name: 'B', filePath: 'C:\\b.lnk' },
    { name: 'C', filePath: 'C:\\c.lnk' },
    { name: 'D', filePath: 'C:\\d.lnk' }
  ];
  const sorted = sortAppsByUsage(apps, {
    'c:\\c.lnk': { count: 5, lastUsed: 100 },
    'c:\\b.lnk': { count: 5, lastUsed: 200 },
    'c:\\d.lnk': { count: 9, lastUsed: 50 }
  });
  assert.deepEqual(sorted.map(a => a.name), ['D', 'B', 'C', 'A']);
  assert.equal(sorted[0].frequent, true);
  assert.equal(sorted[3].frequent, false);
});

console.log(`\n========== ${passed} 通过 / 0 失败 ==========`);
