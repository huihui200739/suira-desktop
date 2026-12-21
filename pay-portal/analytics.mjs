const ALLOWED_PAGES = new Set(['/', '/releases.html', '/feedback.html', '/privacy.html']);
const BOT_PATTERN = /bot|crawl|spider|slurp|mediapartners|headless|lighthouse|pagespeed|curl|wget|python-requests|go-http-client|postman|insomnia|uptime|monitor/i;
const MOBILE_PATTERN = /Android|iPhone|iPad|iPod|Mobile|HarmonyOS|MicroMessenger.*Mobile/i;

export function beijingDay(ms = Date.now()) {
  return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

export function recentDays(days, nowMs = Date.now()) {
  const count = Math.max(1, Math.min(90, Number(days) || 14));
  const out = [];
  for (let i = count - 1; i >= 0; i--) {
    out.push(beijingDay(nowMs - i * 86400 * 1000));
  }
  return out;
}

export function normalizePage(raw) {
  if (typeof raw !== 'string') return '';
  let path = raw.trim().split(/[?#]/)[0];
  if (!path || path === '/index.html') path = '/';
  return ALLOWED_PAGES.has(path) ? path : '';
}

export function normalizeSource(rawRef, ua = '') {
  if (/MicroMessenger/i.test(ua)) return '微信内打开';
  if (/\bQQ\/|\bMQQBrowser/i.test(ua)) return 'QQ 内打开';
  if (typeof rawRef === 'string' && rawRef.trim()) {
    try {
      const host = new URL(rawRef.trim()).hostname.toLowerCase().replace(/^www\./, '');
      if (host && host !== 'suira.me' && host !== 'suira-pay.3101187471.workers.dev') {
        if (host.includes('weixin') || host.includes('wechat')) return '微信来源';
        if (host === 't.co' || host.endsWith('x.com') || host.endsWith('twitter.com')) return 'X / Twitter';
        if (host.endsWith('zhihu.com')) return '知乎';
        if (host.endsWith('bilibili.com')) return 'B 站';
        if (host.endsWith('xiaohongshu.com')) return '小红书';
        if (host.endsWith('v2ex.com')) return 'V2EX';
        if (host.endsWith('baidu.com')) return '百度搜索';
        if (host.endsWith('bing.com')) return '必应搜索';
        if (host.endsWith('google.com') || host.startsWith('google.')) return 'Google 搜索';
        if (host.endsWith('github.com')) return 'GitHub';
        return host.slice(0, 48);
      }
    } catch { /* ignore malformed referrer */ }
  }
  return '直接访问';
}

export function detectDevice(ua = '') {
  return MOBILE_PATTERN.test(ua) ? 'mobile' : 'desktop';
}

export async function visitorFingerprint(request, day, hash) {
  const ip = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() || 'unknown';
  const ua = (request.headers.get('User-Agent') || '').slice(0, 200);
  const digest = await hash(`suira-analytics-v1:${day}:${ip}:${ua}`);
  return digest.slice(0, 24);
}

async function bumpDaily(db, day, metric, dim = '', delta = 1) {
  await db.prepare(
    'INSERT INTO site_daily(day,metric,dim,count) VALUES (?,?,?,?) ' +
    'ON CONFLICT(day,metric,dim) DO UPDATE SET count=count+excluded.count'
  ).bind(day, metric, dim, delta).run();
}

async function claimUnique(db, day, scope, visitor) {
  const row = await db.prepare(
    'INSERT OR IGNORE INTO site_uniques(day,scope,visitor) VALUES (?,?,?) RETURNING visitor'
  ).bind(day, scope, visitor).first();
  return Boolean(row?.visitor);
}

async function logEvent(db, kind, label = '', meta = '') {
  await db.prepare(
    'INSERT INTO site_events(kind,label,meta) VALUES (?,?,?)'
  ).bind(kind, String(label || '').slice(0, 80), String(meta || '').slice(0, 64)).run();
}

export async function recordVisit(request, env, hash) {
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  const origin = request.headers.get('Origin');
  const url = new URL(request.url);
  if (origin && origin !== url.origin) return new Response(null, { status: 403 });
  if (!env?.FEEDBACK_DB) return new Response(null, { status: 204 });

  const ua = request.headers.get('User-Agent') || '';
  if (BOT_PATTERN.test(ua)) return new Response(null, { status: 204 });

  let body = {};
  try {
    const text = await request.text();
    if (text.length > 2048) return new Response(null, { status: 413 });
    body = text ? JSON.parse(text) : {};
  } catch {
    return new Response(null, { status: 400 });
  }

  const page = normalizePage(body?.page || '/');
  if (!page) return new Response(null, { status: 400 });

  const day = beijingDay();
  const db = env.FEEDBACK_DB;
  const visitor = await visitorFingerprint(request, day, hash);
  const source = normalizeSource(body?.ref || '', ua);
  const device = detectDevice(ua);

  try {
    await bumpDaily(db, day, 'pv', page);
    const isNewUv = await claimUnique(db, day, 'uv', visitor);
    if (isNewUv) {
      await bumpDaily(db, day, 'uv', '');
      await bumpDaily(db, day, 'ref', source);
      await bumpDaily(db, day, 'device', device);
    }
  } catch { /* Analytics must never fail page views. */ }

  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}

export async function recordDownload(request, installer, env, hash) {
  if (!env?.FEEDBACK_DB || !installer) return;
  const ua = request.headers.get('User-Agent') || '';
  if (BOT_PATTERN.test(ua)) return;
  const day = beijingDay();
  const db = env.FEEDBACK_DB;
  const visitor = await visitorFingerprint(request, day, hash);
  const device = detectDevice(ua) === 'mobile' ? '手机端' : 'Windows / 电脑端';
  try {
    await bumpDaily(db, day, 'dl', installer);
    const isNewDl = await claimUnique(db, day, 'dl:' + installer, visitor);
    if (isNewDl) {
      await bumpDaily(db, day, 'dl_uv', installer);
    }
    const isNewOverallDl = await claimUnique(db, day, 'dl_all', visitor);
    if (isNewOverallDl) {
      await bumpDaily(db, day, 'dl_uv_all', '');
    }
    await logEvent(db, 'download', installer, device);
  } catch { /* Never interrupt download delivery. */ }
}

export async function recordActivation(env, { promo, maskedKey, deviceName }) {
  if (!env?.FEEDBACK_DB) return;
  const day = beijingDay();
  const db = env.FEEDBACK_DB;
  const dim = promo ? 'promo' : 'paid';
  try {
    await bumpDaily(db, day, 'act', dim);
    await logEvent(db, promo ? 'activate_promo' : 'activate_paid', maskedKey || 'Pro 激活', String(deviceName || 'Windows PC').slice(0, 32));
  } catch { /* Never interrupt activation. */ }
}

export async function recordCheckout(env, buyerId, hash) {
  if (!env?.FEEDBACK_DB || !buyerId) return;
  const day = beijingDay();
  const db = env.FEEDBACK_DB;
  try {
    const token = (await hash(`suira-checkout-v1:${day}:${buyerId}`)).slice(0, 24);
    const claimed = await claimUnique(db, day, 'checkout', token);
    if (claimed) {
      await bumpDaily(db, day, 'checkout', '');
    }
  } catch { /* Never interrupt checkout. */ }
}

export async function pruneAnalytics(env) {
  if (!env?.FEEDBACK_DB) return;
  const db = env.FEEDBACK_DB;
  const cutoffDay = beijingDay(Date.now() - 45 * 86400 * 1000);
  try {
    await db.prepare('DELETE FROM site_uniques WHERE day<?').bind(cutoffDay).run();
    await db.prepare(
      'DELETE FROM site_events WHERE id NOT IN (SELECT id FROM site_events ORDER BY id DESC LIMIT 200)'
    ).run();
  } catch { /* Tables may not exist before migration. */ }
}

function emptyBucket() {
  return { pv: 0, uv: 0, dl: 0, dlUv: 0, actPaid: 0, actPromo: 0, checkout: 0 };
}

export async function queryStats(env, rangeDays = 14) {
  const days = [7, 14, 30].includes(Number(rangeDays)) ? Number(rangeDays) : 14;
  const dayList = recentDays(days);
  const startDay = dayList[0];
  const today = dayList[dayList.length - 1];
  const yesterday = beijingDay(Date.now() - 86400 * 1000);

  const seriesMap = new Map(dayList.map((d) => [d, { day: d, ...emptyBucket() }]));
  const todayStats = emptyBucket();
  const yesterdayStats = emptyBucket();
  const rangeStats = emptyBucket();
  const totalStats = emptyBucket();
  const pageMap = new Map();
  const sourceMap = new Map();
  const devices = { desktop: 0, mobile: 0 };
  const installerRange = new Map();
  const installerTotal = new Map();
  let events = [];
  let feedbackCounts = { new: 0, active: 0, done: 0, total: 0 };
  let ready = true;

  const db = env.FEEDBACK_DB;
  try {
    const fb = await db.prepare('SELECT status, COUNT(*) AS n FROM feedback_work GROUP BY status').all();
    for (const row of fb.results || []) {
      if (row.status in feedbackCounts) feedbackCounts[row.status] = Number(row.n) || 0;
      feedbackCounts.total += Number(row.n) || 0;
    }
  } catch {}

  try {
    const allTotals = await db.prepare(
      'SELECT metric, dim, SUM(count) AS total FROM site_daily GROUP BY metric, dim'
    ).all();
    for (const row of allTotals.results || []) {
      const n = Number(row.total) || 0;
      if (row.metric === 'pv') totalStats.pv += n;
      else if (row.metric === 'uv') totalStats.uv += n;
      else if (row.metric === 'dl') {
        totalStats.dl += n;
        const entry = installerTotal.get(row.dim) || { name: row.dim, dl: 0, dlUv: 0 };
        entry.dl += n;
        installerTotal.set(row.dim, entry);
      } else if (row.metric === 'dl_uv') {
        const entry = installerTotal.get(row.dim) || { name: row.dim, dl: 0, dlUv: 0 };
        entry.dlUv += n;
        installerTotal.set(row.dim, entry);
      } else if (row.metric === 'dl_uv_all') {
        totalStats.dlUv += n;
      } else if (row.metric === 'act') {
        if (row.dim === 'promo') totalStats.actPromo += n;
        else totalStats.actPaid += n;
      } else if (row.metric === 'checkout') {
        totalStats.checkout += n;
      }
    }

    const minQueryDay = startDay < yesterday ? startDay : yesterday;
    const rangeRows = await db.prepare(
      'SELECT day, metric, dim, count FROM site_daily WHERE day>=?'
    ).bind(minQueryDay).all();

    for (const row of rangeRows.results || []) {
      const n = Number(row.count) || 0;
      const inRange = row.day >= startDay;
      const seriesItem = seriesMap.get(row.day);
      const targets = [];
      if (seriesItem) targets.push(seriesItem);
      if (inRange) targets.push(rangeStats);
      if (row.day === today) targets.push(todayStats);
      if (row.day === yesterday) targets.push(yesterdayStats);

      if (row.metric === 'pv') {
        for (const t of targets) t.pv += n;
        if (inRange) pageMap.set(row.dim, (pageMap.get(row.dim) || 0) + n);
      } else if (row.metric === 'uv') {
        for (const t of targets) t.uv += n;
      } else if (row.metric === 'ref' && inRange) {
        sourceMap.set(row.dim, (sourceMap.get(row.dim) || 0) + n);
      } else if (row.metric === 'device' && inRange) {
        if (row.dim === 'mobile') devices.mobile += n;
        else devices.desktop += n;
      } else if (row.metric === 'dl') {
        for (const t of targets) t.dl += n;
        if (inRange) {
          const entry = installerRange.get(row.dim) || { name: row.dim, dl: 0, dlUv: 0 };
          entry.dl += n;
          installerRange.set(row.dim, entry);
        }
      } else if (row.metric === 'dl_uv' && inRange) {
        const entry = installerRange.get(row.dim) || { name: row.dim, dl: 0, dlUv: 0 };
        entry.dlUv += n;
        installerRange.set(row.dim, entry);
      } else if (row.metric === 'dl_uv_all') {
        for (const t of targets) t.dlUv += n;
      } else if (row.metric === 'act') {
        for (const t of targets) {
          if (row.dim === 'promo') t.actPromo += n;
          else t.actPaid += n;
        }
      } else if (row.metric === 'checkout') {
        for (const t of targets) t.checkout += n;
      }
    }

    const recentEv = await db.prepare(
      'SELECT created_at, kind, label, meta FROM site_events ORDER BY id DESC LIMIT 20'
    ).all();
    events = recentEv.results || [];
  } catch {
    ready = false;
  }

  const sortTop = (map, limit = 8) => [...map.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);

  const installers = [...installerTotal.values()]
    .map((item) => {
      const r = installerRange.get(item.name);
      return {
        name: item.name,
        totalDl: item.dl,
        totalDlUv: item.dlUv,
        rangeDl: r?.dl || 0,
        rangeDlUv: r?.dlUv || 0
      };
    })
    .sort((a, b) => b.totalDlUv - a.totalDlUv || b.totalDl - a.totalDl);

  return {
    ready,
    today,
    days,
    summary: {
      today: todayStats,
      yesterday: yesterdayStats,
      range: rangeStats,
      total: totalStats
    },
    series: dayList.map((d) => seriesMap.get(d)),
    pages: sortTop(pageMap, 8),
    sources: sortTop(sourceMap, 8),
    devices,
    installers,
    events,
    feedback: feedbackCounts
  };
}
