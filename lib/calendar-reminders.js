'use strict';

const { dueBillingReminders } = require('./calendar-billing');
const { dueQuotaResetNotifications } = require('./calendar-quota');

function dueEvents(events, now, notified) {
  const start = new Date(now).setSeconds(0, 0);
  const due = [];
  for (const [key, time] of notified) {
    if (!String(key).startsWith('bill:') && !String(key).startsWith('quota:') && time < start - 900000) notified.delete(key);
  }
  for (const event of events) {
    const { date, time, done } = event.meta || event;
    if (done || !time || !date) continue;
    const at = new Date(date + 'T' + time).getTime();
    const key = JSON.stringify([event.id, date, time]);
    if (!Number.isFinite(at) || notified.has(key) || at < start - 900000 || at > start + 600000) continue;
    due.push({ key, at, time, title: event.title, minutes: (at - start) / 60000 });
  }
  return due.sort((a,b) => a.at - b.at);
}

function startReminders({ list, listBilling, listQuotas, Notification, open, powerMonitor, report }) {
  const notified = new Map();
  function check() {
    if (!Notification.isSupported()) return;
    const now = Date.now();
    for (const event of dueEvents(list(), now, notified)) {
      try {
        const note = new Notification({
          title: event.minutes < 0 ? '日程已开始' : event.minutes <= 1 ? '日程即将开始' : event.minutes + ' 分钟后日程提醒',
          body: event.time + ' · ' + event.title
        });
        note.on('click', open);
        note.on('failed', () => notified.delete(event.key));
        note.show();
        notified.set(event.key, event.at);
      } catch (error) { report(error); }
    }
    if (typeof listBilling === 'function') {
      for (const bill of dueBillingReminders(listBilling(), now, notified)) {
        try {
          const note = new Notification({ title: bill.title, body: bill.body });
          note.on('click', open);
          note.on('failed', () => notified.delete(bill.key));
          note.show();
          notified.set(bill.key, now);
        } catch (error) { report(error); }
      }
    }
    if (typeof listQuotas === 'function') {
      for (const q of dueQuotaResetNotifications(listQuotas(), now, notified)) {
        try {
          const note = new Notification({ title: q.title, body: q.body });
          note.on('click', open);
          note.on('failed', () => notified.delete(q.key));
          note.show();
          notified.set(q.key, now);
        } catch (error) { report(error); }
      }
    }
  }
  check();
  powerMonitor.on('resume', check);
  const timer = setInterval(check, 60000);
  timer.unref();
  return () => { clearInterval(timer); powerMonitor.removeListener('resume', check); };
}
module.exports = { dueEvents, startReminders };
