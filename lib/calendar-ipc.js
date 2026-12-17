'use strict';
const fsp=require('node:fs/promises');
const calendarSync=require('./calendar-sync');
const {parseIcs}=require('./ics-parser');

function registerCalendarIpc({windowIpc,store,workspace,broadcast,dialog,senderWindow,getMainWindow,report}) {
  let closed=false;
  const running=new Map();
  function syncCalendarSubscription(sub) {
    const key=JSON.stringify([sub.id,sub.url]);
    if (!running.has(key)) {
      const task=syncOne(sub).finally(()=>running.delete(key));
      running.set(key,task);
    }
    return running.get(key);
  }
  windowIpc.handle('workspace:calendar-import-ics', async (event) => {
    const owner = senderWindow(event) || getMainWindow();
    const picked = await dialog.showOpenDialog(owner, {
      title: '导入日历 (.ics)',
      properties: ['openFile'],
      filters: [{ name: 'iCalendar 日历文件', extensions: ['ics'] }]
    });
    if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
    try {
      const raw = await fsp.readFile(picked.filePaths[0], 'utf8');
      const parsed = parseIcs(raw);
      if (parsed.truncated) throw Error('日程过多，请分批导入');
      if (!parsed.length) return { ok: false, error: '文件中未找到有效的日程条目' };
      const existing = workspace.list('calendar');
      const seen = new Set(existing.map(ev => `${ev.meta?.date || ''}|${ev.meta?.time || ''}|${ev.title || ''}`));
      const unique = new Set(parsed.map(ev => [ev.date,ev.time,ev.title].join('|')).filter(sig => !seen.has(sig)));
      if (unique.size + existing.length > 1000) throw Error('导入后将超过 1000 条，请先整理日程');
      let imported = 0;
      for (const ev of parsed) {
        const sig = `${ev.date}|${ev.time}|${ev.title}`;
        if (seen.has(sig)) continue;
        seen.add(sig);
        workspace.save('calendar', ev);
        imported += 1;
      }
      await store.save();
      broadcast('workspace:changed', { type: 'calendar' });
      broadcast('panel:changed');
      return { ok: true, imported, total: parsed.length };
    } catch (error) {
      return { ok: false, error: error.message || '导入 .ics 失败' };
    }
  });
  async function syncOne(sub) {
    // Use direct DNS-pinned Node HTTP/HTTPS (no fetchImpl) to prevent DNS rebinding SSRF.
    const fetched = await calendarSync.fetchRemoteIcs(sub.url);
    const stillExists = !closed && store.getCalendarSubs().some(s => s.id === sub.id && s.url === sub.url);
    if (!stillExists) return { ok: false, id: sub.id, canceled: true, error: '订阅已移除' };
    if (!fetched.ok) {
      await store.updateCalendarSub(sub.id, { lastError: fetched.error });
      return { ok: false, id: sub.id, error: fetched.error };
    }
    const { synced, removedDuplicates, failed, added, updatedCount, skipped, error } = calendarSync.applySyncedEventsToWorkspace(workspace, sub.id, fetched.events);
    const updated = await store.updateCalendarSub(sub.id, {
      ...(failed ? {} : {lastSyncedAt: Date.now()}), lastError: error, eventCount: synced
    });
    if (!updated) return { ok: false, id: sub.id, canceled: true, error: '订阅已移除' };
    if (synced > 0 || removedDuplicates > 0 || fetched.events.canceled?.length) {
      broadcast('workspace:changed', { type: 'calendar' });
      broadcast('panel:changed');
    }
    return { ok: !failed, partial: !!(failed && synced), id: sub.id, synced, added, updatedCount, skipped, failed, error };
  }
  windowIpc.handle('workspace:calendar-subs-list', () => ({ ok: true, subs: store.getCalendarSubs() }));
  windowIpc.handle('workspace:calendar-subs-add', async (_event, payload) => {
    const clean = calendarSync.cleanSubscription(payload);
    if (!clean) return { ok: false, error: '请输入有效的 https:// 或 webcal:// 日历订阅地址' };
    const saved = await store.saveCalendarSub(clean);
    if (!saved?.ok) return { ok: false, error: saved?.error || '保存订阅失败' };
    const savedSub = store.getCalendarSubs().find(s => s.url === clean.url) || clean;
    const syncRes = await syncCalendarSubscription(savedSub);
    return { ok: true, subs: store.getCalendarSubs(), sync: syncRes };
  });
  windowIpc.handle('workspace:calendar-subs-remove', async (_event, id) => {
    const subs = await store.removeCalendarSub(String(id || ''));
    return { ok: true, subs };
  });
  windowIpc.handle('workspace:calendar-subs-sync', async (_event, id) => {
    const subs = store.getCalendarSubs();
    const targets = id ? subs.filter(s => s.id === id) : subs;
    const results = [];
    for (const sub of targets) {
      results.push(await syncCalendarSubscription(sub));
    }
    return { ok: true, subs: store.getCalendarSubs(), results };
  });
  const calendarSubTimer = setInterval(() => {
    const subs = store?.getCalendarSubs() || [];
    if (!subs.length) return;
    for (const sub of subs) syncCalendarSubscription(sub).catch(report);
  }, calendarSync.SYNC_INTERVAL_MS);
  if (calendarSubTimer.unref) calendarSubTimer.unref();
  return () => { closed=true; clearInterval(calendarSubTimer); };
}
module.exports={registerCalendarIpc};
