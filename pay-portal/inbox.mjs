import {readInboxSession} from './inbox-session.mjs';
import {mailbox,submitMail} from './smtp.mjs';
import {queryStats} from './analytics.mjs';
// The insert trigger makes the outbox durable even if waitUntil is interrupted.
export async function notify(env, id) {
  if (!env.FEEDBACK_TO || !env.FEEDBACK_MAIL) return;
  const db = env.FEEDBACK_DB;
  const claim = await db.prepare(
    'UPDATE feedback_work SET next_attempt=unixepoch()+300, attempts=attempts+1 ' +
    'WHERE id=? AND sent_at IS NULL AND next_attempt<=unixepoch() RETURNING attempts'
  ).bind(id).first();
  if (!claim) return;
  const item = await db.prepare('SELECT * FROM feedback WHERE id=?').bind(id).first();
  if (!item) return;
  const category = item.category === 'bug' ? '问题反馈' : '功能建议';
  try {
    const result = await env.FEEDBACK_MAIL.send({
      from: 'feedback@notify.suira.me',
      to: env.FEEDBACK_TO,
      subject: '随序 · ' + category + ' #' + id.slice(0,8),
      text: [
        '在管理页处理这条反馈', 'https://suira.me/inbox#' + id, '',
        '收到时间  ' + item.created_at + ' UTC',
        '随序版本  ' + (item.version || '未填写'),
        '联系邮箱  ' + (item.email || '未填写'),
        '反馈编号  ' + id, '', '以下是用户提交的原文，请谨慎打开其中的链接。', '', item.message
      ].join('\n')
    });
    if (!result?.messageId || result.permanentBounces?.length || result.suppressedRecipients?.length) throw Error();
  } catch {
    const delay = [60,300,900,3600,14400][claim.attempts-1];
    await db.prepare('UPDATE feedback_work SET next_attempt=unixepoch()+? WHERE id=? AND attempts=?')
      .bind(delay ?? null,id,claim.attempts).run();
    return;
  }
  await db.prepare('UPDATE feedback_work SET sent_at=CURRENT_TIMESTAMP,next_attempt=NULL WHERE id=?').bind(id).run();
}

export async function retryInbox(env) {
  const db = env.FEEDBACK_DB;
  await db.prepare('DELETE FROM inbox_sessions WHERE expires<=unixepoch()').run();
  await db.prepare('DELETE FROM inbox_email_codes WHERE issued<=unixepoch()-3600').run();
  await db.prepare('DELETE FROM inbox_codes WHERE expires<=unixepoch()').run();
  if (!env.FEEDBACK_TO || !env.FEEDBACK_MAIL) return;
  const due = await db.prepare('SELECT id FROM feedback_work WHERE next_attempt<=unixepoch() ORDER BY next_attempt LIMIT 8').all();
  for (const {id} of due.results) await notify(env,id);
}

const headers = {
  'Cache-Control':'private, no-store',
  'X-Robots-Tag':'noindex, nofollow',
  'X-Content-Type-Options':'nosniff',
  'Referrer-Policy':'no-referrer',
  'Content-Security-Policy':"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'"
};
const response = (status, data = {}, extra = {}) => Response.json(data,{status,headers:{...headers,...extra}});
const cookie = (token, lifetime) => ({
  'Set-Cookie':'__Host-inbox='+token+'; Path=/; Max-Age='+lifetime+'; HttpOnly; Secure; SameSite=Lax'
});

// The random browser secret never enters the database. A copied database
// alone cannot be used to check guesses for a short numeric code.
const otpCookie = '__Host-inbox-otp';
const otpLifetime = 300;
function browserSecret(request) {
  return request.headers.get('Cookie')?.match(/(?:^|;\s*)__Host-inbox-otp=([a-f0-9-]{36})(?:;|$)/)?.[1];
}
function sixDigits() {
  const n = new Uint32Array(1);
  do { crypto.getRandomValues(n); } while (n[0] >= 4294000000);
  return String(n[0] % 1000000).padStart(6,'0');
}

async function requestOtp(request, env, hash, email, ctx) {
  const owner = env.INBOX_OWNER?.trim().toLowerCase();
  if (!owner || !env.FEEDBACK_MAIL) return response(503);
  if (typeof email !== 'string' || email.length > 254) return response(400);
  const nonce = crypto.randomUUID();
  // Check the same global cooldown for all addresses. The email comparison
  // and delivery happen outside the response path, including for unknown users.
  const blocked = await env.FEEDBACK_DB.prepare(
    'SELECT count(*) AS n FROM inbox_email_codes WHERE issued>unixepoch()-3600 ' +
    'HAVING count(*)>=8 OR max(issued)>unixepoch()-60'
  ).first();
  if (blocked) return response(429);
  const job = deliverOtp(request,env,hash,email,owner,nonce);
  if (ctx) ctx.waitUntil(job);
  else await job;
  return response(200,{ok:true},{
    'Set-Cookie':otpCookie+'='+nonce+'; Path=/; Max-Age='+otpLifetime+'; HttpOnly; Secure; SameSite=Strict'
  });
}

async function deliverOtp(request,env,hash,email,owner,nonce) {
  if (email.trim().toLowerCase() !== owner) return;
  const db = env.FEEDBACK_DB;
  const code = sixDigits();
  const challenge = await hash('otp:'+owner+':'+nonce);
  const proof = await hash('email:'+nonce+':'+code);
  const issued = await db.prepare(
    'INSERT INTO inbox_email_codes(challenge,proof,issued,remaining) SELECT ?,?,unixepoch(),0 ' +
    'WHERE NOT EXISTS (SELECT 1 FROM inbox_email_codes WHERE issued>unixepoch()-60) ' +
    'AND (SELECT count(*) FROM inbox_email_codes WHERE issued>unixepoch()-3600)<8 RETURNING issued'
  ).bind(challenge,proof).first();
  if (!issued) return;
  try {
    const sent = await env.FEEDBACK_MAIL.send({
      from:'feedback@notify.suira.me', to:owner, subject:'随序 · 反馈管理登录验证码',
      text:['登录验证码：'+code,'','请在发起登录的浏览器中输入，5 分钟内有效，只能使用一次。',
        '请勿转发或向他人提供验证码。如果你没有发起登录，请忽略这封邮件。'].join('\n')
    });
    if (!sent?.messageId || sent.permanentBounces?.length || sent.suppressedRecipients?.length) throw Error();
  } catch {
    await db.prepare("UPDATE inbox_email_codes SET used=1,proof='' WHERE challenge=?").bind(challenge).run();
    console.warn('Inbox login mail could not be delivered');
    return;
  }
  // Accept attempts only after the provider has accepted the message.
  await db.prepare('UPDATE inbox_email_codes SET remaining=5 WHERE challenge=? AND used=0').bind(challenge).run();
  const previous = browserSecret(request);
  if (previous) await db.prepare("UPDATE inbox_email_codes SET used=1,proof='' WHERE challenge=?")
    .bind(await hash('otp:'+owner+':'+previous)).run();
}

async function redeemOtp(request, env, hash, otp) {
  const nonce = browserSecret(request);
  const owner = env.INBOX_OWNER?.trim().toLowerCase();
  if (!owner || !nonce || typeof otp !== 'string' || !/^[0-9]{6}$/.test(otp)) return false;
  const proof = await hash('email:'+nonce+':'+otp);
  // Consume the attempt and the successful code in one atomic update.
  const attempt = await env.FEEDBACK_DB.prepare(
    "UPDATE inbox_email_codes SET remaining=remaining-1, used=(proof=?), " +
    "proof=CASE WHEN proof=? OR remaining=1 THEN '' ELSE proof END " +
    'WHERE challenge=? AND used=0 AND remaining>0 AND issued>unixepoch()-? RETURNING used'
  ).bind(proof,proof,await hash('otp:'+owner+':'+nonce),otpLifetime).first();
  return attempt?.used === 1;
}

export async function inbox(request, env, hash, ctx) {
  const {origin,pathname} = new URL(request.url);
  if (origin !== 'https://suira.me') return response(404);
  const db = env.FEEDBACK_DB;
  const page = pathname === '/inbox';
  if (page && request.method !== 'GET') return response(405);
  if (!page && (request.method !== 'POST' || request.headers.get('Origin') !== origin ||
      request.headers.get('Content-Type') !== 'application/json')) return response(403);
  const action = pathname.slice('/api/inbox/'.length);
  const {digest, session} = await readInboxSession(request, db, hash);
  if (page) {
    return new Response(session ? view : login, {headers:{...headers,'Content-Type':'text/html; charset=utf-8'}});
  }
  if (action === 'logout') {
    if (digest) await db.prepare('DELETE FROM inbox_sessions WHERE digest=?').bind(digest).run();
    return response(200,{ok:true},cookie('',0));
  }
  if (action === 'login' || action === 'send-code') {
    const key = request.headers.get('CF-Connecting-IP');
    if (!key || !(await env.INBOX_LIMIT.limit({key})).success) return response(429);
  } else if (!session) return response(401);
  const bytes = Number(request.headers.get('content-length'));
  if (bytes > 16384 || !request.body) return response(413);
  let body;
  try {
    const reader = request.body.getReader();
    const buffer = new Uint8Array(16384);
    let offset = 0;
    while (true) {
      const {done,value} = await reader.read();
      if (done) break;
      if (offset + value.length > buffer.length) { await reader.cancel(); return response(413); }
      buffer.set(value,offset);
      offset += value.length;
    }
    body = JSON.parse(new TextDecoder().decode(buffer.subarray(0,offset)));
  } catch { return response(400); }
  if (!body || typeof body !== 'object') return response(400);
  if (action === 'send-code') return requestOtp(request,env,hash,body.email,ctx);
  if (action === 'login') {
    if (body.otp !== undefined) {
      if (!await redeemOtp(request,env,hash,body.otp)) return response(401);
    } else {
      if (typeof body.key !== 'string' || !/^[a-f0-9]{64}$/.test(body.key)) return response(401);
      const code = await db.prepare('DELETE FROM inbox_codes WHERE digest=? AND expires>unixepoch() RETURNING digest')
        .bind(await hash(body.key)).first();
      if (!code) return response(401);
    }
    const value = crypto.randomUUID(), lifetime = 14*24*60*60;
    await db.prepare('INSERT INTO inbox_sessions(digest,expires) VALUES (?,unixepoch()+?)').bind(await hash('session:'+value),lifetime).run();
    if (session) await db.prepare('DELETE FROM inbox_sessions WHERE digest=?').bind(digest).run();
    return response(200,{ok:true},cookie(value,lifetime));
  }
  const statuses = ['new','active','done'];
  if (action === 'stats') {
    const range = body.range === undefined ? 14 : Number(body.range);
    if (![7,14,30].includes(range)) return response(400);
    return response(200, await queryStats(env, range));
  }
  if (action === 'list') {
    const {q='', status='', category='', page=0} = body;
    if (typeof q !== 'string' || q.length>120 || (status && !statuses.includes(status)) ||
        (category && !['bug','idea'].includes(category)) || !Number.isInteger(page) || page<0 || page>100000) return response(400);
    const filter = " FROM feedback f JOIN feedback_work w USING(id) WHERE (?='' OR w.status=?) " +
      "AND (?='' OR category=?) AND (?='' OR instr(lower(f.id||' '||message||' '||coalesce(email,'')||' '||note),lower(?))>0)";
    const args = [status,status,category,category,q,q];
    const rows = await db.prepare('SELECT f.*,w.status,w.note,w.revision,w.attempts,w.sent_at,w.next_attempt'+filter+
      ' ORDER BY created_at DESC,f.rowid DESC LIMIT 20 OFFSET ?').bind(...args,page*20).all();
    const count = await db.prepare('SELECT COUNT(*) AS total'+filter).bind(...args).first();
    const totals = await db.prepare('SELECT status,COUNT(*) AS n FROM feedback_work GROUP BY status').all();
    return response(200,{smtp:Boolean(env.QQ_SMTP_AUTH && env.INBOX_OWNER),mailConfigured:Boolean(env.FEEDBACK_TO && env.FEEDBACK_MAIL),items:rows.results,total:count.total,counts:Object.fromEntries(totals.results.map(r=>[r.status,r.n]))});
  }
  const {id, status, note, revision} = body;
  if (typeof id !== 'string' || id.length!==36) return response(400);
  if (action === 'history') {
    const rows=await db.prepare('SELECT created_at,body,state FROM inbox_replies WHERE feedback_id=? ORDER BY rowid DESC LIMIT 30').bind(id).all();
    return response(200,{items:rows.results});
  }
  if (action === 'reply') {
    if (!env.QQ_SMTP_AUTH || !env.INBOX_OWNER) return response(503);
    const {text,nonce}=body;
    if (typeof text!=='string' || !text.trim() || text.length>3000 || !/^[a-f0-9-]{36}$/.test(nonce) ||
        typeof nonce!=='string' || !/^[a-f0-9-]{36}$/.test(id)) return response(400);
    const item=await db.prepare('SELECT email FROM feedback WHERE id=?').bind(id).first();
    if (!mailbox(item?.email)) return response(422);
    const claim=await db.prepare(
      "INSERT OR IGNORE INTO inbox_replies(nonce,feedback_id,body,state) SELECT ?,?,?,'pending' " +
      "WHERE NOT EXISTS(SELECT 1 FROM inbox_replies WHERE feedback_id=? AND created_at>datetime('now','-30 seconds')) " +
      "AND (SELECT count(*) FROM inbox_replies WHERE created_at>datetime('now','-1 hour'))<60 RETURNING nonce"
    ).bind(nonce,id,text.trim(),id).first();
    if (!claim) return response(429);
    const state=await submitMail({from:env.INBOX_OWNER,auth:env.QQ_SMTP_AUTH,to:item.email,id,text:text.trim()});
    await db.prepare('UPDATE inbox_replies SET state=? WHERE nonce=?').bind(state,nonce).run();
    return response(200,{state});
  }
  if (action === 'save') {
    if (!statuses.includes(status) || typeof note !== 'string' || note.length>2000 || !Number.isInteger(revision)) return response(400);
    const row = await db.prepare('UPDATE feedback_work SET status=?,note=?,revision=revision+1 WHERE id=? AND revision=? RETURNING revision')
      .bind(status,note.trim(),id,revision).first();
    return row ? response(200,row) : response(409);
  }
  if (action === 'retry') {
    const row = await db.prepare('UPDATE feedback_work SET attempts=0,next_attempt=unixepoch() WHERE id=? AND sent_at IS NULL AND next_attempt IS NULL RETURNING id')
      .bind(id).first();
    if (!row) return response(409);
    await notify(env,id);
    return response(200,{ok:true});
  }
  return response(404);
}

// Keep the inbox markup out of the public asset directory.
function shell(content) {
  const loggedIn = content !== form;
  return `<!doctype html><html lang="zh-CN"><head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>产品管理台 · 随序</title><link rel="icon" href="/icon.png">
  <link rel="stylesheet" href="/inbox.css?v=5"><script defer src="/inbox.js?v=5"></script></head>
  <body><header><div class="header-brand"><a href="/"><img src="/icon.png" width="32" height="32" alt="">随序</a>
  <span>产品管理台</span></div>${loggedIn ? `<nav id="mode-tabs" class="mode-tabs" aria-label="管理模块">
    <button type="button" data-tab="overview" aria-pressed="true">数据概览</button>
    <button type="button" data-tab="feedback" aria-pressed="false">反馈收件箱 <b id="fb-badge" hidden></b></button>
  </nav><button id="logout">退出登录</button>` : ''}</header>
  <main>${content}</main></body></html>`;
}
const form = `<form id="login" method="post" action="/inbox">
  <img src="/icon.png" alt="" width="48" height="48">
  <h1>登录产品管理台</h1>
  <p>请使用绑定的管理员 QQ 邮箱。</p>
  <label for="email">管理员邮箱</label>
  <input type="email" name="email" id="email" autocomplete="email" inputmode="email" autocapitalize="none" spellcheck="false" required maxlength="254" placeholder="请输入 QQ 邮箱">
  <div id="code-row" hidden>
    <label for="otp">邮箱验证码</label>
    <div class="otp-box">
      <input type="text" id="otp" autocomplete="one-time-code" inputmode="numeric" maxlength="6" pattern="[0-9]{6}" disabled required placeholder="6 位数字">
      <button id="resend" type="button">重新发送</button>
    </div>
    <small role="status">验证码 5 分钟内有效。未收到请核对邮箱或查看垃圾箱。</small>
  </div>
  <p role="alert" id="error" hidden></p>
  <button class="primary" id="sign-in">获取验证码</button>
  <button type="button" id="change-email" hidden>修改邮箱</button>
  <noscript>请启用 JavaScript 后再登录。</noscript>
</form>`;
export const login = shell(form);
export const view = shell(`<div id="panel-overview" class="panel-overview">
    <div class="title overview-head">
      <div>
        <h1>产品数据概览</h1>
        <small id="stats-meta">按北京时间实时统计 · 无追踪 Cookie</small>
      </div>
      <div class="overview-controls">
        <div id="range-switch" class="range-switch" role="group" aria-label="统计周期">
          <button type="button" data-range="7" aria-pressed="false">近 7 天</button>
          <button type="button" data-range="14" aria-pressed="true">近 14 天</button>
          <button type="button" data-range="30" aria-pressed="false">近 30 天</button>
        </div>
        <button type="button" id="reload-stats">刷新</button>
      </div>
    </div>
    <p role="alert" id="stats-error" hidden></p>
    <section class="kpi-grid" aria-label="核心指标">
      <div class="kpi-card">
        <div class="kpi-top"><span>今日访客（UV）</span><em id="kpi-uv-delta" class="delta"></em></div>
        <strong id="kpi-uv-today" class="kpi-num">—</strong>
        <small id="kpi-uv-sub">今日浏览 — · 累计浏览 —</small>
      </div>
      <div class="kpi-card kpi-card--green">
        <div class="kpi-top"><span>今日官网下载人数</span><em id="kpi-dl-delta" class="delta"></em></div>
        <strong id="kpi-dl-today" class="kpi-num">—</strong>
        <small id="kpi-dl-sub">今日开始 — 次</small>
      </div>
      <div class="kpi-card">
        <div class="kpi-top"><span id="kpi-conv-label">近 14 天下载转化</span></div>
        <strong id="kpi-conv-rate" class="kpi-num">—</strong>
        <small id="kpi-conv-sub">同日下载访客 / 官网访客</small>
      </div>
      <div class="kpi-card kpi-card--accent">
        <div class="kpi-top"><span>Pro 累计激活</span><button type="button" id="jump-pending" class="mini-link" hidden></button></div>
        <strong id="kpi-act-total" class="kpi-num">—</strong>
        <small id="kpi-act-sub">买断 — · 赠码 — · 今日 +—</small>
      </div>
    </section>

    <section class="card download-card" aria-label="下载来源">
      <div class="card-head"><h2>下载来源</h2><small id="download-period"></small></div>
      <div id="download-groups" role="group" aria-label="选择来源查看安装包分布">
        <button type="button" data-group="web" aria-pressed="true">官网访客<strong>—</strong></button>
        <button type="button" data-group="test" aria-pressed="false">内部测试<strong>—</strong></button>
        <button type="button" data-group="unmatched" aria-pressed="false">未匹配访问<strong>—</strong></button>
        <button type="button" data-group="legacy" aria-pressed="false">历史未分类<strong>—</strong></button>
      </div>
      <div class="download-detail">
        <div>
          <h3 id="installers-total">安装包下载分布</h3>
          <div id="list-installers" class="rank-list"></div>
        </div>
        <div class="count-guide">
          <h3>如何区分测试下载</h3>
          <p>在当前登录的浏览器中<a href="/" target="_blank" rel="noopener">打开官网测试</a>，访问和下载均不计入用户指标。自动化脚本可加请求头 <code>X-Suira-Test: 1</code>。</p>
          <p>官网转化只统计当天先访问再下载的访客。直链等无法匹配的下载和旧记录单列。按北京时间每日去重，跨日按人次累加。</p>
          <p id="legacy-note" hidden></p>
        </div>
      </div>
    </section>

    <section class="card chart-card" aria-label="访问与下载趋势">
      <div class="card-head">
        <div>
          <h2>访问与下载趋势</h2>
          <small id="chart-readout">悬停或点按柱条查看当日明细</small>
        </div>
        <div class="legend" aria-hidden="true">
          <span><i class="dot dot-uv"></i>访客 UV</span>
          <span><i class="dot dot-dl"></i>官网访客下载</span>
          <span><i class="dot dot-pv"></i>浏览 PV</span>
        </div>
      </div>
      <div id="trend-chart" class="chart-stage"></div>
    </section>

    <section class="breakdown-grid" aria-label="细项分布">
      <div class="card">
        <div class="card-head"><h2>访问来源与设备</h2><small id="device-summary"></small></div>
        <div id="device-bar" class="device-bar"></div>
        <div id="list-sources" class="rank-list"></div>
      </div>
      <div class="card">
        <div class="card-head"><h2>热门访问页面</h2><small id="pages-total"></small></div>
        <div id="list-pages" class="rank-list"></div>
      </div>
    </section>

    <section class="card events-card" aria-label="最近动态">
      <div class="card-head"><h2>最近动态</h2><small>最近 20 条下载与 Pro 激活记录 · 北京时间</small></div>
      <div id="recent-events" class="events-list"></div>
    </section>
  </div>

  <div id="panel-feedback" hidden>
    <div class="title"><h1>反馈收件箱</h1><button id="reload">刷新</button></div>
    <nav id="filters" aria-label="按处理状态筛选">
      <button data-status="" aria-pressed="true">全部 <b></b></button>
      <button data-status="new">待处理 <b></b></button>
      <button data-status="active">处理中 <b></b></button>
      <button data-status="done">已解决 <b></b></button>
    </nav>
    <div class="tools">
      <input id="search" type="search" maxlength="120" placeholder="搜索反馈、邮箱、编号或备注" aria-label="搜索">
      <select id="category" aria-label="按类型筛选"><option value="">全部类型</option><option value="bug">问题反馈</option><option value="idea">功能建议</option></select>
    </div>
    <p role="alert" id="error" hidden></p><p id="mail-warning" hidden>收件邮箱尚未配置。新反馈会保存在这里，启用邮件后自动补发。</p><p role="status" id="info"></p>
    <div class="columns">
      <section aria-label="反馈列表">
        <div id="items"></div><div id="pages"><button id="prev">上一页</button><small id="total"></small><button id="next">下一页</button></div>
      </section>
      <article>
        <p id="empty">选择左侧反馈，查看详情与处理记录。</p>
        <form id="detail" hidden>
          <button type="button" id="back">‹　反馈列表</button><div class="line"><strong id="type"></strong><time id="date"></time></div>
          <p id="message"></p>
          <dl><dt>联系邮箱</dt><dd id="address"></dd><dt>随序版本</dt><dd id="version"></dd>
            <dt>反馈编号</dt><dd id="id"></dd><dt>邮件通知</dt><dd><span id="delivery"></span> <button type="button" id="retry" hidden>重新通知</button></dd></dl>
          <div id="reply-box" hidden>
            <label for="reply">回复用户</label>
            <textarea id="reply" rows="4" maxlength="3000" placeholder="写下回复，仅发送这里的内容"></textarea>
            <div class="line"><a id="mail-app">用邮件应用打开 ↗</a><button type="button" class="primary" id="send">发送邮件</button></div>
            <p id="result" role="status"></p>
            <div id="thread"></div>
          </div>
          <label for="note">内部备注</label><textarea maxlength="2000" rows="4" placeholder="记录复现步骤或跟进结果，仅团队可见" id="note"></textarea>
          <div class="line"><select id="status" aria-label="处理状态"><option value="new">待处理</option><option value="active">处理中</option><option value="done">已解决</option></select>
            <button class="primary" id="save">保存处理结果</button></div>
          <p role="status" id="saved"></p>
        </form>
      </article>
    </div>
  </div>`);
