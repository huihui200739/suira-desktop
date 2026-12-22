import { readInboxSession } from './inbox-session.mjs';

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

// Explicit test headers only classify this request. They confer no inbox privileges.
async function testSource(request, db, hash) {
  if (request.headers.get('X-Suira-Test') === '1') return '脚本标记';
  const { session } = await readInboxSession(request, db, hash);
  return session ? '管理台登录' : '';
}

function dailyStatement(db, day, metric, dim = '', unique = null) {
  const condition = unique
    ? 'WHERE NOT EXISTS (SELECT 1 FROM site_uniques WHERE day=? AND scope=? AND visitor=?) '
    : '';
  return db.prepare(
    'INSERT INTO site_daily(day,metric,dim,count) SELECT ?,?,?,1 ' + condition +
    'ON CONFLICT(day,metric,dim) DO UPDATE SET count=count+1'
  ).bind(day, metric, dim, ...(unique ? [day, unique.scope, unique.visitor] : []));
}

// Check first, then claim in the same D1 transaction. Concurrent starts cannot double-count UV.
function uniqueStatements(db, day, visitor, scope, dimensions) {
  return [
    ...dimensions.map(([metric, dim]) => dailyStatement(db, day, metric, dim, { scope, visitor })),
    db.prepare('INSERT OR IGNORE INTO site_uniques(day,scope,visitor) VALUES (?,?,?)').bind(day, scope, visitor)
  ];
}

async function bumpDaily(db, day, metric, dim) {
  await dailyStatement(db, day, metric, dim).run();
}

async function claimUnique(db, day, scope, visitor) {
  const row = await db.prepare(
    'INSERT OR IGNORE INTO site_uniques(day,scope,visitor) VALUES (?,?,?) RETURNING visitor'
  ).bind(day, scope, visitor).first();
  return Boolean(row?.visitor);
}

function eventStatement(db, kind, label = '', meta = '') {
  return db.prepare(
    'INSERT INTO site_events(kind,label,meta) VALUES (?,?,?)'
  ).bind(kind, String(label || '').slice(0, 80), String(meta || '').slice(0, 64));
}

export async function recordVisit(request, env, hash) {
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  const origin = request.headers.get('Origin');
  const url = new URL(request.url);
  if (origin && origin !== url.origin) return new Response(null, { status: 403 });
  if (!env?.FEEDBACK_DB) return new Response(null, { status: 204 });

  const ua = request.headers.get('User-Agent') || '';
  if (!ua || BOT_PATTERN.test(ua) || await testSource(request, env.FEEDBACK_DB, hash)) {
    return new Response(null, { status: 204 });
  }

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
    await db.batch([
      dailyStatement(db, day, 'web:pv', page),
      ...uniqueStatements(db, day, visitor, 'web:uv', [
        ['web:uv', ''], ['web:ref', source], ['web:device', device]
      ])
    ]);
  } catch { /* Analytics must never fail page views. */ }

  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}

export async function recordDownload(request, installer, env, hash) {
  if (!env?.FEEDBACK_DB || !installer) return;
  const ua = request.headers.get('User-Agent') || '';
  const day = beijingDay();
  const db = env.FEEDBACK_DB;
  try {
    const test = await testSource(request, db, hash);
    if (!test && (!ua || BOT_PATTERN.test(ua))) return;
    const visitor = await visitorFingerprint(request, day, hash);
    // Only a prior visit on this Beijing day can qualify as a website conversion.
    const visited = !test && await db.prepare(
      "SELECT 1 FROM site_uniques WHERE day=? AND scope='web:uv' AND visitor=?"
    ).bind(day, visitor).first();
    const group = test ? 'test' : visited ? 'web' : 'unmatched';
    const device = detectDevice(ua) === 'mobile' ? '手机端' : '电脑端';
    await db.batch([
      dailyStatement(db, day, group + ':dl', installer),
      ...uniqueStatements(db, day, visitor, group + ':dl:' + installer, [[group + ':dl_uv', installer]]),
      ...uniqueStatements(db, day, visitor, group + ':dl_all', [[group + ':dl_uv_all', '']]),
      eventStatement(db, group + ':download', installer, test || device)
    ]);
  } catch { /* Never interrupt download delivery. */ }
}

export async function recordActivation(env, { promo, maskedKey, deviceName }) {
  if (!env?.FEEDBACK_DB) return;
  const day = beijingDay();
  const db = env.FEEDBACK_DB;
  const dim = promo ? 'promo' : 'paid';
  try {
    await bumpDaily(db, day, 'act', dim);
    await eventStatement(db, promo ? 'activate_promo' : 'activate_paid', maskedKey || 'Pro 激活', String(deviceName || 'Windows PC').slice(0, 32)).run();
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
  return { pv: 0, uv: 0, dl: 0, dlUv: 0, actPaid: 0, actPromo: 0, checkout: 0, legacyPv: 0, legacyUv: 0 };
}

function addMetric(bucket, { metric, dim, count }) {
  const n = Number(count);
  switch (metric) {
    case 'web:pv': bucket.pv += n; break;
    case 'web:uv': bucket.uv += n; break;
    case 'web:dl': bucket.dl += n; break;
    case 'web:dl_uv_all': bucket.dlUv += n; break;
    case 'act': bucket[dim === 'promo' ? 'actPromo' : 'actPaid'] += n; break;
    case 'checkout': bucket.checkout += n; break;
    case 'pv': bucket.legacyPv += n; break;
    case 'uv': bucket.legacyUv += n; break;
  }
}

export async function queryStats(env, rangeDays = 14) {
  const days = [7, 14, 30].includes(Number(rangeDays)) ? Number(rangeDays) : 14;
  const dayList = recentDays(days);
  const startDay = dayList[0];
  const today = dayList[dayList.length - 1];
  const yesterday = dayList[dayList.length - 2];

  const seriesMap = new Map(dayList.map((d) => [d, { day: d, ...emptyBucket() }]));
  const rangeStats = emptyBucket();
  const totalStats = emptyBucket();
  const pageMap = new Map();
  const sourceMap = new Map();
  const devices = { desktop: 0, mobile: 0 };
  const downloads = Object.fromEntries(['web', 'test', 'unmatched', 'legacy'].map(group => [
    group, { dl: 0, dlUv: 0, installers: new Map() }
  ]));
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
    // Read one snapshot so a concurrent visit cannot appear in just one card.
    const [totals, rangeRows, recentEv] = await db.batch([
      db.prepare('SELECT metric, dim, SUM(count) AS count FROM site_daily WHERE day<=? GROUP BY metric, dim').bind(today),
      db.prepare('SELECT day, metric, dim, count FROM site_daily WHERE day BETWEEN ? AND ?').bind(startDay, today),
      db.prepare('SELECT created_at, kind, label, meta FROM site_events WHERE created_at>=? ORDER BY id DESC LIMIT 20')
        .bind(new Date(Date.parse(startDay + 'T00:00:00+08:00')).toISOString().slice(0, 19).replace('T', ' '))
    ]);
    for (const row of totals.results) addMetric(totalStats, row);
    for (const row of rangeRows.results) {
      addMetric(seriesMap.get(row.day), row);
      addMetric(rangeStats, row);

      const n = Number(row.count);
      if (row.metric === 'web:pv') pageMap.set(row.dim, (pageMap.get(row.dim) || 0) + n);
      if (row.metric === 'web:ref') sourceMap.set(row.dim, (sourceMap.get(row.dim) || 0) + n);
      if (row.metric === 'web:device') devices[row.dim === 'mobile' ? 'mobile' : 'desktop'] += n;

      // Unprefixed rows predate attribution. Never guess their origin from a version or device.
      const match = /^(?:(web|test|unmatched):)?(dl|dl_uv|dl_uv_all)$/.exec(row.metric);
      if (!match) continue;
      const group = downloads[match[1] || 'legacy'];
      if (match[2] === 'dl_uv_all') {
        group.dlUv += n;
      } else {
        const entry = group.installers.get(row.dim) || { name: row.dim, dl: 0, dlUv: 0 };
        if (match[2] === 'dl') {
          group.dl += n;
          entry.dl += n;
        } else entry.dlUv += n;
        group.installers.set(row.dim, entry);
      }
    }

    events = recentEv.results || [];
  } catch {
    ready = false;
  }

  const sortTop = (map, limit = 8) => [...map.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);

  for (const group of Object.values(downloads)) {
    group.installers = [...group.installers.values()].sort((a, b) => b.dlUv - a.dlUv || b.dl - a.dl);
  }

  return {
    ready,
    today,
    days,
    summary: {
      today: seriesMap.get(today),
      yesterday: seriesMap.get(yesterday),
      range: rangeStats,
      total: totalStats
    },
    series: dayList.map((d) => seriesMap.get(d)),
    pages: sortTop(pageMap, 8),
    sources: sortTop(sourceMap, 8),
    devices,
    downloads,
    events,
    feedback: feedbackCounts
  };
}
