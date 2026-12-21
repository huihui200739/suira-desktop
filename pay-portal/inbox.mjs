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

export async function inbox(request, env, hash) {
  const {origin,pathname} = new URL(request.url);
  if (origin !== 'https://suira.me') return response(404);
  const db = env.FEEDBACK_DB;
  const page = pathname === '/inbox';
  if (page && request.method !== 'GET') return response(405);
  if (!page && (request.method !== 'POST' || request.headers.get('Origin') !== origin ||
      request.headers.get('Content-Type') !== 'application/json')) return response(403);
  const action = pathname.slice('/api/inbox/'.length);
  const token = request.headers.get('Cookie')?.match(/(?:^|;\s*)__Host-inbox=([a-f0-9-]{36})(?:;|$)/)?.[1];
  const digest = token && await hash('session:' + token);
  const session = digest && await db.prepare('SELECT 1 FROM inbox_sessions WHERE digest=? AND expires>unixepoch()').bind(digest).first();
  if (page) {
    return new Response(session ? view : login, {headers:{...headers,'Content-Type':'text/html; charset=utf-8'}});
  }
  if (action === 'logout') {
    if (digest) await db.prepare('DELETE FROM inbox_sessions WHERE digest=?').bind(digest).run();
    return response(200,{ok:true},cookie('',0));
  }
  if (action === 'login') {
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
  if (action === 'login') {
    if (typeof body.key !== 'string' || !/^[a-f0-9]{64}$/.test(body.key)) return response(401);
    const code = await db.prepare('DELETE FROM inbox_codes WHERE digest=? AND expires>unixepoch() RETURNING digest')
      .bind(await hash(body.key)).first();
    if (!code) return response(401);
    const value = crypto.randomUUID(), lifetime = 14*24*60*60;
    await db.prepare('INSERT INTO inbox_sessions(digest,expires) VALUES (?,unixepoch()+?)').bind(await hash('session:'+value),lifetime).run();
    if (session) await db.prepare('DELETE FROM inbox_sessions WHERE digest=?').bind(digest).run();
    return response(200,{ok:true},cookie(value,lifetime));
  }
  const statuses = ['new','active','done'];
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
    return response(200,{mailConfigured:Boolean(env.FEEDBACK_TO && env.FEEDBACK_MAIL),items:rows.results,total:count.total,counts:Object.fromEntries(totals.results.map(r=>[r.status,r.n]))});
  }
  const {id, status, note, revision} = body;
  if (typeof id !== 'string' || id.length!==36) return response(400);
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
  return `<!doctype html><html lang="zh-CN"><head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>反馈管理 · 随序</title><link rel="icon" href="/icon.png">
  <link rel="stylesheet" href="/inbox.css"><script defer src="/inbox.js"></script></head>
  <body><header><a href="/"><img src="/icon.png" width="32" height="32" alt="">随序</a>
  <span>反馈管理</span>${content === form ? '' : '<button id="logout">退出登录</button>'}</header>
  <main>${content}</main></body></html>`;
}
const form = `<form id="login">
  <img src="/icon.png" alt="" width="52" height="52"><h1>登录反馈管理</h1>
  <p>仅限随序团队成员访问。请在项目的 pay-portal 文件夹双击「打开反馈管理」，即可在本机登录。</p>
  <label for="key">一次性登录码</label>
  <input type="password" id="key" required autocomplete="one-time-code" maxlength="100" placeholder="输入一次性登录码">
  <p role="alert" id="error" hidden></p><button class="primary">登录</button>
</form>`;
export const login = shell(form);
export const view = shell(`<div class="title"><h1>反馈收件箱</h1><button id="reload">刷新</button></div>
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
        <div class="line"><strong id="type"></strong><time id="date"></time></div>
        <p id="message"></p>
        <dl><dt>联系邮箱</dt><dd id="address"></dd><dt>随序版本</dt><dd id="version"></dd>
          <dt>反馈编号</dt><dd id="id"></dd><dt>邮件通知</dt><dd><span id="delivery"></span> <button type="button" id="retry" hidden>重新通知</button></dd></dl>
        <label for="note">内部备注</label><textarea maxlength="2000" rows="4" placeholder="记录复现步骤或跟进结果，仅团队可见" id="note"></textarea>
        <div class="line"><select id="status" aria-label="处理状态"><option value="new">待处理</option><option value="active">处理中</option><option value="done">已解决</option></select>
          <button class="primary" id="save">保存处理结果</button></div>
        <p role="status" id="saved"></p>
      </form>
    </article>
  </div>`);
