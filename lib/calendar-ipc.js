'use strict';
const fsp=require('node:fs/promises');
const calendarSync=require('./calendar-sync');
const calendarBilling=require('./calendar-billing');
const calendarQuota=require('./calendar-quota');
const { fitWorkArea } = require('./window-resize');
const {parseIcs}=require('./ics-parser');

function computeCalendarModeBounds(mode, area, currentBounds) {
  const safeMode = ['desk', 'lunar', 'pin'].includes(mode) ? mode : 'desk';
  const a = area && Number.isFinite(area.width) && Number.isFinite(area.height)
    ? area
    : { x: 0, y: 0, width: 1440, height: 900 };

  let targetW, targetH, minWidth, minHeight;
  if (safeMode === 'pin') {
    targetW = Math.min(292, Math.max(264, a.width - 24));
    targetH = Math.min(184, Math.max(166, a.height - 40));
    minWidth = Math.min(264, targetW);
    minHeight = Math.min(166, targetH);
  } else if (safeMode === 'lunar') {
    targetW = Math.min(980, Math.max(760, a.width - 32));
    targetH = Math.min(700, Math.max(560, a.height - 40));
    minWidth = Math.min(760, targetW);
    minHeight = Math.min(560, targetH);
  } else {
    targetW = Math.min(440, Math.max(390, a.width - 24));
    targetH = Math.min(690, Math.max(520, a.height - 40));
    minWidth = Math.min(390, targetW);
    minHeight = Math.min(520, targetH);
  }

  let x, y;
  if (currentBounds && Number.isFinite(currentBounds.x) && Number.isFinite(currentBounds.y) && Number.isFinite(currentBounds.width)) {
    // Anchor top-right so mode-switch buttons stay directly under the cursor.
    x = Math.round(currentBounds.x + currentBounds.width - targetW);
    y = Math.round(currentBounds.y);
  } else if (safeMode === 'desk') {
    x = Math.round(a.x + Math.max(12, (a.width - targetW) * 0.72));
    y = Math.round(a.y + Math.max(12, (a.height - targetH) / 2));
  } else {
    x = Math.round(a.x + Math.max(12, (a.width - targetW) / 2));
    y = Math.round(a.y + Math.max(12, (a.height - targetH) / 2));
  }

  const fitted = fitWorkArea({ x, y, width: targetW, height: targetH }, a, 12);
  return { ...fitted, minWidth, minHeight, mode: safeMode };
}

function registerCalendarIpc({
  windowIpc,
  store,
  workspace,
  broadcast,
  dialog,
  senderWindow,
  getMainWindow,
  getCalendarWindow,
  screen,
  captureBillingOcr,
  report
}) {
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

  // Route 1: Subscription Billing CRUD + Local OCR Receipt Parser
  windowIpc.handle('workspace:calendar-billing-list', () => ({
    ok: true,
    items: store.getCalendarBilling()
  }));
  windowIpc.handle('workspace:calendar-billing-save', async (_event, payload) => {
    const res = await store.saveCalendarBillingItem(payload);
    if (res?.ok) {
      broadcast('workspace:changed', { type: 'calendar-billing' });
    }
    return res;
  });
  windowIpc.handle('workspace:calendar-billing-remove', async (_event, id) => {
    const items = await store.removeCalendarBillingItem(String(id || ''));
    broadcast('workspace:changed', { type: 'calendar-billing' });
    return { ok: true, items };
  });

  // Multi-account AI Quota Reset CRUD
  windowIpc.handle('workspace:calendar-quota-list', () => ({
    ok: true,
    accounts: store.getCalendarQuotas()
  }));
  windowIpc.handle('workspace:calendar-quota-save', async (_event, payload) => {
    const res = await store.saveCalendarQuotaAccount(payload);
    if (res?.ok) {
      broadcast('workspace:changed', { type: 'calendar-quota' });
    }
    return res;
  });
  windowIpc.handle('workspace:calendar-quota-remove', async (_event, id) => {
    const accounts = await store.removeCalendarQuotaAccount(String(id || ''));
    broadcast('workspace:changed', { type: 'calendar-quota' });
    return { ok: true, accounts };
  });
  windowIpc.handle('workspace:calendar-quota-parse', (_event, text) => {
    return calendarQuota.parseQuotaFromText(String(text || ''), store.getCalendarQuotas());
  });
  windowIpc.handle('workspace:calendar-quota-capture', async (event) => {
    if (typeof captureBillingOcr !== 'function') {
      return { ok: false, error: '截图识额度暂不可用' };
    }
    const win = senderWindow(event) || getCalendarWindow?.();
    const res = await captureBillingOcr(win);
    if (!res?.ok) return res || { ok: false, canceled: true };
    const parsed = calendarQuota.parseQuotaFromText(res.text || '', store.getCalendarQuotas());
    return { ok: true, text: res.text || '', ...parsed };
  });
  windowIpc.handle('workspace:calendar-billing-parse', (_event, text) => {
    return calendarBilling.parseBillingFromText(String(text || ''));
  });
  windowIpc.handle('workspace:calendar-billing-capture', async (event) => {
    if (typeof captureBillingOcr !== 'function') {
      return { ok: false, error: '截图识账单暂不可用' };
    }
    const win = senderWindow(event) || getCalendarWindow?.();
    const res = await captureBillingOcr(win);
    if (!res?.ok) return res || { ok: false, canceled: true };
    const parsed = calendarBilling.parseBillingFromText(res.text || '');
    return { ok: true, text: res.text || '', ...parsed };
  });

  // 2-State Window Morphing (desk 440x690 <-> pin 292x184) + lunar inline preference
  windowIpc.handle('workspace:calendar-window-mode-get', (event) => {
    const win = senderWindow(event) || getCalendarWindow?.();
    const mode = (win && ['desk', 'pin'].includes(win.__calendarMode)) ? win.__calendarMode : 'desk';
    const showLunar = Boolean(store.getSettings()?.calendarShowLunar);
    return { ok: true, mode, showLunar, isStandalone: Boolean(win && win.__tool === 'calendar') };
  });
  windowIpc.handle('workspace:calendar-window-mode', async (event, requestedMode) => {
    const safeMode = requestedMode === 'pin' ? 'pin' : 'desk';
    const win = senderWindow(event) || getCalendarWindow?.();
    if (!win || win.isDestroyed() || win.__tool !== 'calendar') {
      return { ok: true, mode: safeMode, isStandalone: false };
    }
    try {
      if (win.isMaximized()) win.unmaximize();
      const currentBounds = win.getBounds();
      const display = screen?.getDisplayMatching
        ? screen.getDisplayMatching(currentBounds)
        : screen?.getPrimaryDisplay?.();
      const area = display?.workArea || { x: 0, y: 0, width: 1440, height: 900 };
      const target = computeCalendarModeBounds(safeMode, area, currentBounds);
      // Update base minimum BEFORE resizing so prepareDesktopWindow's drag-end fit()
      // never snaps the compact pin widget back to desk minimum dimensions!
      win.__baseMinimumSize = [target.minWidth, target.minHeight];
      win.__stableNormalSize = null;
      win.__stableNormalPhysical = null;
      win.setMinimumSize(target.minWidth, target.minHeight);
      if (safeMode === 'pin') {
        win.__calendarPrePinTop = win.isAlwaysOnTop();
        win.setAlwaysOnTop(true, 'floating');
        win.setResizable(false);
      } else {
        win.setResizable(true);
        if (win.__calendarMode === 'pin') {
          win.setAlwaysOnTop(Boolean(win.__calendarPrePinTop));
        }
      }
      win.setBounds({ x: target.x, y: target.y, width: target.width, height: target.height }, false);
      win.__calendarMode = safeMode;
      return {
        ok: true,
        mode: safeMode,
        isStandalone: true,
        bounds: { x: target.x, y: target.y, width: target.width, height: target.height },
        alwaysOnTop: win.isAlwaysOnTop()
      };
    } catch (error) {
      report?.(error);
      return { ok: false, error: error.message || '切换日历窗口形态失败' };
    }
  });

  const calendarSubTimer = setInterval(() => {
    const subs = store?.getCalendarSubs() || [];
    if (!subs.length) return;
    for (const sub of subs) syncCalendarSubscription(sub).catch(report);
  }, calendarSync.SYNC_INTERVAL_MS);
  if (calendarSubTimer.unref) calendarSubTimer.unref();
  return () => { closed=true; clearInterval(calendarSubTimer); };
}
module.exports={registerCalendarIpc, computeCalendarModeBounds};
