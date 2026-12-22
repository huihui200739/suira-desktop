(() => {
  const $ = id => document.getElementById(id);
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const num = n => Number(n || 0).toLocaleString('zh-CN');
  const error = message => {
    $('error').textContent = message;
    $('error').hidden = !message;
  };
  async function api(action, body = {}) {
    const res = await fetch('/api/inbox/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store'
    });
    if (res.status === 401 && action !== 'login') {
      location.reload();
      throw Error('登录已过期');
    }
    if (!res.ok) throw Error(({
      401: '验证码错误或已失效，请核对后重试。',
      429: '请求过于频繁，请稍后再试。',
      503: '服务暂时不可用，请稍后重试。',
      409: '这条反馈已有变化，请先复制备注，再刷新页面。'
    })[res.status] || '操作失败，请稍后重试。');
    return res.json();
  }
  window.addEventListener('pageshow', e => { if (e.persisted) location.reload(); });
  const code = location.hash.match(/^#login=([a-f0-9]{64})$/)?.[1];
  if (code) history.replaceState(null, '', '/inbox');

  if ($('login')) {
    const email = $('email'), otp = $('otp'), button = $('sign-in'), resend = $('resend');
    let busy = false, deadline = 0, timer;
    function forget() { try { sessionStorage.removeItem('inbox-request'); } catch {} }
    const updateResend = () => {
      const seconds = Math.ceil((deadline - Date.now()) / 1000);
      resend.disabled = busy || seconds > 0;
      resend.textContent = seconds > 0 ? seconds + ' 秒后重发' : '重新发送';
      if (seconds <= 0) clearInterval(timer);
    };
    function stage(verify) {
      $('code-row').hidden = $('change-email').hidden = !verify;
      email.readOnly = verify;
      otp.disabled = !verify;
      otp.value = '';
      button.textContent = verify ? '登录' : '获取验证码';
      if (verify) {
        clearInterval(timer);
        timer = setInterval(updateResend, 1000);
        updateResend();
        otp.focus();
      } else {
        clearInterval(timer);
        email.focus();
      }
    }
    async function submit(action, data) {
      if (busy) return;
      error('');
      busy = true;
      const send = action === 'send-code';
      button.disabled = resend.disabled = $('change-email').disabled = true;
      email.readOnly = true;
      button.textContent = send ? '正在发送…' : '正在登录…';
      try {
        await api(action, data);
        if (!send) {
          forget();
          location.reload();
          return;
        }
        deadline = Date.now() + 60000;
        try { sessionStorage.setItem('inbox-request', JSON.stringify({ email: email.value, deadline })); } catch {}
        stage(true);
      } catch (err) {
        error(err.message);
        if (!send && !otp.disabled) otp.select();
      } finally {
        busy = false;
        button.disabled = $('change-email').disabled = false;
        button.textContent = otp.disabled ? '获取验证码' : '登录';
        email.readOnly = !otp.disabled;
        updateResend();
      }
    }
    $('login').onsubmit = e => {
      e.preventDefault();
      if (otp.disabled) submit('send-code', { email: email.value.trim() });
      else submit('login', { otp: otp.value });
    };
    resend.onclick = () => submit('send-code', { email: email.value.trim() });
    $('change-email').onclick = () => { error(''); forget(); stage(false); };
    if (code) submit('login', { key: code });
    else {
      try {
        const pending = JSON.parse(sessionStorage.getItem('inbox-request'));
        if (pending?.deadline + 240000 > Date.now()) {
          deadline = pending.deadline;
          email.value = pending.email;
          stage(true);
        } else forget();
      } catch { forget(); }
    }
    return;
  }

  function node(tag, text, style) {
    const el = document.createElement(tag);
    el.textContent = text;
    if (style) el.className = style;
    return el;
  }
  function svgEl(tag, attrs = {}) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  }

  // ---------- Feedback inbox state & helpers ----------
  const labels = { new: '待处理', active: '处理中', done: '已解决' };
  const title = item => item.category === 'bug' ? '问题反馈' : '功能建议';
  const formatTime = raw => new Date(raw.replace(' ', 'T') + 'Z').toLocaleString('zh-CN', { hour12: false });
  const shortTime = raw => new Date(raw.replace(' ', 'T') + 'Z').toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Shanghai'
  });
  const date = item => formatTime(item.created_at);

  let current, status = '', page = 0, requestNo = 0, timer, saving = false;
  let activeTab = 'overview', feedbackLoaded = false;
  let statsRange = 14, statsSeq = 0;

  const dirty = () => current && ($('reply').value.trim() || current.note !== $('note').value || current.status !== $('status').value);
  const leave = () => !saving && (!dirty() || confirm('放弃未发送的回复和未保存的备注？'));
  window.addEventListener('beforeunload', e => { if (dirty()) { e.preventDefault(); e.returnValue = true; } });

  function syncBadge(pendingCount) {
    const badge = $('fb-badge');
    const jump = $('jump-pending');
    const n = Number(pendingCount) || 0;
    if (badge) {
      badge.textContent = n > 99 ? '99+' : String(n);
      badge.hidden = n <= 0;
    }
    if (jump) {
      jump.textContent = n > 0 ? n + ' 条待处理反馈 ›' : '查看反馈 ›';
      jump.hidden = false;
    }
  }

  let smtp = false, nonce, threadSeq = 0, listTop = 0;
  function compose() {
    if (!current?.email) return;
    $('mail-app').href = 'mailto:' + encodeURIComponent(current.email).replace('%40', '@') +
      '?subject=' + encodeURIComponent('随序 · 反馈回复 #' + current.id.slice(0, 8)) + '&body=' + encodeURIComponent($('reply').value);
    $('send').disabled = !smtp || saving || !$('reply').value.trim();
  }
  const states = { accepted: 'QQ 邮箱已接收', failed: '发送失败', unknown: '结果未知，请核实后再发', pending: '等待确认，请勿重复发送' };
  async function historyFor(item) {
    const seq = ++threadSeq;
    try {
      const data = await api('history', { id: item.id });
      if (seq !== threadSeq || item !== current) return;
      $('thread').replaceChildren(...data.items.map(row => {
        const section = node('details', '');
        section.append(node('summary', states[row.state] + ' · ' + date(row)), node('p', row.body));
        return section;
      }));
    } catch { if (seq === threadSeq && item === current) $('thread').textContent = '回复记录暂时无法加载'; }
  }
  $('reply').oninput = () => { nonce = crypto.randomUUID(); compose(); };
  $('send').onclick = async () => {
    if (saving || !smtp || !current?.email || !$('reply').value.trim()) return;
    if (!confirm('确认用管理员 QQ 邮箱发送给 ' + current.email + '？\n\n' + $('reply').value.trim())) return;
    saving = true;
    clearTimeout(timer);
    ++requestNo;
    for (const el of $('detail').elements) el.disabled = true;
    $('result').textContent = '正在发送…';
    try {
      const { state } = await api('reply', { id: current.id, text: $('reply').value.trim(), nonce });
      $('result').textContent = states[state];
      if (state === 'accepted') $('reply').value = '';
      if (state !== 'unknown') nonce = crypto.randomUUID();
    } catch (e) { $('result').textContent = e.message + ' 请先核对回复记录。'; }
    finally {
      saving = false;
      for (const el of $('detail').elements) el.disabled = false;
      compose();
      historyFor(current);
    }
  };
  $('back').onclick = () => {
    if (!leave()) return;
    document.body.classList.remove('reading');
    show(null);
    window.scrollTo(0, listTop);
  };
  function show(item, scroll = false) {
    current = item;
    $('empty').hidden = !!item;
    $('detail').hidden = !item;
    for (const b of $('items').children) b.setAttribute('aria-pressed', String(b.dataset.id === item?.id));
    if (!item) { document.body.classList.remove('reading'); return; }
    if (scroll) {
      listTop = window.scrollY;
      document.body.classList.add('reading');
      if (innerWidth <= 760) window.scrollTo(0, 0);
    }
    nonce = crypto.randomUUID();
    $('thread').replaceChildren();
    $('reply').value = '';
    $('reply-box').hidden = !item.email;
    $('result').textContent = smtp ? '' : '尚未配置 QQ 邮箱授权码，可用邮件应用发送。';
    if (item.email) { compose(); historyFor(item); }
    $('type').textContent = title(item);
    $('type').className = item.category;
    $('date').textContent = date(item);
    for (const field of ['message', 'version', 'id']) $(field).textContent = item[field] || '未填写';
    $('address').textContent = '未填写';
    if (item.email) {
      const link = node('a', item.email);
      link.href = 'mailto:' + encodeURIComponent(item.email).replace('%40', '@');
      $('address').replaceChildren(link);
    }
    const stopped = !item.sent_at && item.next_attempt == null;
    $('delivery').textContent = item.sent_at ? '已发送' : stopped ? (item.attempts ? '发送失败' : '未发送') : (item.attempts ? '等待重试' : '等待发送');
    $('retry').hidden = !stopped;
    $('note').value = item.note;
    $('status').value = item.status;
    $('saved').textContent = '';
  }
  async function load(preferred, saved = false) {
    clearTimeout(timer);
    const seq = ++requestNo;
    error('');
    const q = $('search').value.trim();
    try {
      const data = await api('list', { page, status, category: $('category').value, q });
      if (seq !== requestNo || (!saved && dirty())) return;
      feedbackLoaded = true;
      syncBadge(data.counts?.new || 0);
      if (page && !data.items.length) { page--; return load(preferred, saved); }
      for (const button of $('filters').children) {
        const value = button.dataset.status;
        button.setAttribute('aria-pressed', String(status === value));
        button.querySelector('b').textContent = value ? data.counts[value] || 0 : Object.values(data.counts).reduce((a, b) => a + b, 0);
      }
      $('items').replaceChildren();
      for (const item of data.items) {
        const button = node('button', '');
        button.dataset.id = item.id;
        const line = node('div', '', 'line');
        line.append(node('span', title(item), item.category), node('small', labels[item.status]));
        button.append(line, node('strong', item.message), node('time', date(item)));
        button.onclick = () => { if ((current?.id !== item.id || !document.body.classList.contains('reading')) && leave()) show(item, true); };
        $('items').append(button);
      }
      if (!data.items.length) $('items').append(node('p', q || status || $('category').value ? '没有匹配的反馈' : '暂时没有新反馈'));
      $('mail-warning').hidden = data.mailConfigured !== false;
      $('info').textContent = saved ? '处理结果已保存。' : '';
      $('total').textContent = '共 ' + data.total + ' 条 · 第 ' + (page + 1) + ' 页';
      $('prev').disabled = !page;
      $('next').disabled = (page + 1) * 20 >= data.total;
      smtp = !!data.smtp;
      const selected = data.items.find(item => item.id === preferred);
      show(selected || data.items[0], !!selected && !document.body.classList.contains('reading') && !!preferred);
    } catch (err) { if (seq === requestNo) error(err.message); }
  }
  function reset() { current = null; $('detail').hidden = true; page = 0; load(); }
  for (const b of $('filters').children) b.onclick = () => { if (leave()) { status = b.dataset.status; reset(); } };
  let previousCategory = '';
  $('category').onchange = () => { if (leave()) reset(); else $('category').value = previousCategory; previousCategory = $('category').value; };
  $('search').oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { if (leave()) reset(); }, 300);
  };
  for (const [id, delta] of [['prev', -1], ['next', 1]]) $(id).onclick = () => { if (leave()) { current = null; page += delta; load(); } };
  $('reload').onclick = () => { if (leave()) { const id = current?.id; current = null; load(id); } };
  $('logout').onclick = async () => {
    if (!leave()) return;
    try { await api('logout'); current = null; location.replace('/inbox'); } catch (e) { error(e.message); }
  };
  async function change(action) {
    if (!current || saving || (action === 'retry' && !leave())) return;
    const id = current.id;
    saving = true;
    clearTimeout(timer);
    ++requestNo;
    $('saved').className = '';
    for (const el of $('detail').elements) el.disabled = true;
    try {
      const result = await api(action, { id, status: $('status').value, note: $('note').value, revision: current.revision });
      if (action === 'save') Object.assign(current, { revision: result.revision, note: $('note').value, status: $('status').value });
      const draft = $('reply').value;
      if (draft && action === 'save') {
        const button = Array.from($('items').children).find(b => b.dataset.id === id);
        if (button) button.querySelector('small').textContent = labels[current.status];
      } else await load(id, action === 'save');
      if (current?.id === id) $('saved').textContent = action === 'save' ? '已保存' : '已重新请求发送';
    } catch (e) { $('saved').className = 'error'; $('saved').textContent = e.message; }
    finally { saving = false; for (const el of $('detail').elements) el.disabled = false; compose(); }
  }
  $('detail').onsubmit = e => { e.preventDefault(); change('save'); };
  $('retry').onclick = () => change('retry');

  // ---------- Overview dashboard rendering ----------
  const PAGE_NAMES = {
    '/': '官网首页',
    '/releases.html': '更新日志',
    '/feedback.html': '问题反馈与建议',
    '/privacy.html': '隐私与联网说明'
  };
  const EVENT_KINDS = {
    'web:download': { text: '官网访客', cls: 'ev-dl' },
    'test:download': { text: '内部测试', cls: 'ev-test' },
    'unmatched:download': { text: '未匹配访问', cls: 'ev-other' },
    download: { text: '历史未分类', cls: 'ev-other' },
    activate_promo: { text: '赠码激活', cls: 'ev-promo' },
    activate_paid: { text: '买断激活', cls: 'ev-paid' }
  };

  function setDelta(el, todayVal, yestVal) {
    const diff = Number(todayVal || 0) - Number(yestVal || 0);
    if (todayVal === 0 && yestVal === 0) {
      el.textContent = '昨日 0';
      el.className = 'delta';
    } else if (diff > 0) {
      el.textContent = '+' + num(diff) + ' 较昨日';
      el.className = 'delta delta-up';
    } else if (diff < 0) {
      el.textContent = num(diff) + ' 较昨日';
      el.className = 'delta delta-down';
    } else {
      el.textContent = '持平昨日';
      el.className = 'delta';
    }
  }

  function makeBarSvg(percent, fillClass) {
    const svg = svgEl('svg', { viewBox: '0 0 100 6', preserveAspectRatio: 'none', class: 'meter', 'aria-hidden': 'true' });
    svg.append(svgEl('rect', { x: 0, y: 0, width: 100, height: 6, rx: 3, class: 'meter-bg' }));
    if (percent > 0) {
      svg.append(svgEl('rect', { x: 0, y: 0, width: Math.max(3, Math.min(100, percent)), height: 6, rx: 3, class: fillClass }));
    }
    return svg;
  }

  function renderRankList(container, items, fillClass, emptyText, rightFormatter) {
    container.replaceChildren();
    if (!items.length) {
      container.append(node('p', emptyText, 'empty-note'));
      return;
    }
    const maxVal = Math.max(1, ...items.map(it => it.value));
    for (const item of items) {
      const row = node('div', '', 'rank-row');
      const top = node('div', '', 'rank-top');
      top.append(node('span', item.label, 'rank-name'), node('b', rightFormatter(item), 'rank-val'));
      row.append(top, makeBarSvg((item.value / maxVal) * 100, fillClass));
      container.append(row);
    }
  }

  function renderDeviceBar(devices) {
    const wrap = $('device-bar');
    const summary = $('device-summary');
    const desktop = Number(devices?.desktop || 0);
    const mobile = Number(devices?.mobile || 0);
    const total = desktop + mobile;
    wrap.replaceChildren();
    if (!total) {
      summary.textContent = '暂无设备数据';
      wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    const dPct = Math.round((desktop / total) * 100);
    const mPct = 100 - dPct;
    summary.textContent = '电脑 ' + dPct + '% · 手机 ' + mPct + '%';

    const svg = svgEl('svg', { viewBox: '0 0 100 8', preserveAspectRatio: 'none', class: 'device-svg', 'aria-hidden': 'true' });
    svg.append(svgEl('rect', { x: 0, y: 0, width: 100, height: 8, rx: 4, class: 'meter-bg' }));
    if (dPct > 0) svg.append(svgEl('rect', { x: 0, y: 0, width: dPct, height: 8, rx: 4, class: 'meter-blue' }));
    if (mPct > 0) svg.append(svgEl('rect', { x: dPct, y: 0, width: mPct, height: 8, rx: 4, class: 'meter-teal' }));
    const meta = node('div', '', 'device-meta');
    meta.append(
      node('span', '电脑端 ' + num(desktop) + ' 人次'),
      node('span', '手机端 ' + num(mobile) + ' 人次')
    );
    wrap.append(svg, meta);
  }

  function renderChart(series) {
    const stage = $('trend-chart');
    const readout = $('chart-readout');
    stage.replaceChildren();
    if (!series || !series.length) {
      stage.append(node('p', '暂无趋势数据', 'empty-note'));
      return;
    }

    const W = 720, H = 224;
    const padL = 38, padR = 14, padT = 18, padB = 30;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const maxVal = Math.max(4, ...series.map(d => Math.max(d.pv || 0, d.uv || 0, d.dlUv || 0)));
    const niceMax = maxVal <= 10 ? Math.ceil(maxVal / 2) * 2 : Math.ceil(maxVal / 5) * 5;
    const stepX = plotW / series.length;
    const xCenter = i => padL + stepX * (i + 0.5);
    const yPos = v => padT + plotH - (Math.min(niceMax, Math.max(0, v)) / niceMax) * plotH;

    const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'trend-svg', role: 'img', 'aria-label': '访问与下载每日趋势图' });
    const defs = svgEl('defs');
    const grad = svgEl('linearGradient', { id: 'uv-area-grad', x1: '0', y1: '0', x2: '0', y2: '1' });
    grad.append(svgEl('stop', { offset: '0%', class: 'grad-start' }), svgEl('stop', { offset: '100%', class: 'grad-end' }));
    defs.append(grad);
    svg.append(defs);

    for (let tick = 0; tick <= 4; tick++) {
      const val = Math.round((niceMax / 4) * tick);
      const y = yPos(val);
      svg.append(svgEl('line', { x1: padL, y1: y, x2: W - padR, y2: y, class: tick === 0 ? 'axis-line' : 'grid-line' }));
      const label = svgEl('text', { x: padL - 8, y: y + 4, 'text-anchor': 'end', class: 'axis-text' });
      label.textContent = String(val);
      svg.append(label);
    }

    const pvBarW = Math.max(6, Math.min(20, stepX * 0.48));
    const dlBarW = Math.max(4, Math.min(12, stepX * 0.28));

    const highlightGroup = svgEl('g');
    const barGroup = svgEl('g');
    const uvCoords = [];

    series.forEach((d, i) => {
      const cx = xCenter(i);
      const pvH = d.pv > 0 ? Math.max(3, (d.pv / niceMax) * plotH) : 0;
      if (pvH > 0) {
        barGroup.append(svgEl('rect', {
          x: cx - pvBarW / 2, y: padT + plotH - pvH, width: pvBarW, height: pvH, rx: 3, class: 'bar-pv'
        }));
      }
      const dlH = d.dlUv > 0 ? Math.max(4, (d.dlUv / niceMax) * plotH) : 0;
      if (dlH > 0) {
        barGroup.append(svgEl('rect', {
          x: cx - dlBarW / 2, y: padT + plotH - dlH, width: dlBarW, height: dlH, rx: 3, class: 'bar-dl'
        }));
      }
      uvCoords.push([cx, yPos(d.uv || 0)]);
    });

    svg.append(highlightGroup, barGroup);

    if (uvCoords.length > 1) {
      const lineD = uvCoords.map(([x, y], idx) => (idx === 0 ? 'M' : 'L') + x.toFixed(1) + ' ' + y.toFixed(1)).join(' ');
      const areaD = lineD + ` L${uvCoords[uvCoords.length - 1][0].toFixed(1)} ${(padT + plotH).toFixed(1)} L${uvCoords[0][0].toFixed(1)} ${(padT + plotH).toFixed(1)} Z`;
      svg.append(svgEl('path', { d: areaD, class: 'uv-area' }));
      svg.append(svgEl('path', { d: lineD, class: 'uv-line' }));
    }

    const dots = uvCoords.map(([x, y]) => {
      const c = svgEl('circle', { cx: x, cy: y, r: series.length > 16 ? 2.6 : 3.5, class: 'uv-dot' });
      svg.append(c);
      return c;
    });

    const labelStep = series.length > 16 ? 5 : series.length > 9 ? 2 : 1;
    series.forEach((d, i) => {
      if (i === 0 || i === series.length - 1 || i % labelStep === 0) {
        const t = svgEl('text', { x: xCenter(i), y: H - 8, 'text-anchor': 'middle', class: 'axis-text' });
        t.textContent = d.day.slice(5);
        svg.append(t);
      }
    });

    const activeBand = svgEl('rect', { x: 0, y: padT, width: Math.max(12, stepX * 0.78), height: plotH, rx: 6, class: 'active-band' });
    highlightGroup.append(activeBand);

    function selectDay(idx) {
      const d = series[idx];
      if (!d) return;
      activeBand.setAttribute('x', String(xCenter(idx) - Math.max(12, stepX * 0.78) / 2));
      dots.forEach((dot, i) => dot.setAttribute('class', i === idx ? 'uv-dot is-active' : 'uv-dot'));
      const act = (d.actPaid || 0) + (d.actPromo || 0);
      readout.textContent = `${d.day} · 访客 ${num(d.uv)} 人 · 浏览 ${num(d.pv)} 次 · 下载 ${num(d.dlUv)} 人（${num(d.dl)} 次）${act ? ' · Pro 激活 ' + num(act) : ''}`;
    }

    const hitGroup = svgEl('g');
    series.forEach((_d, i) => {
      const hit = svgEl('rect', {
        x: padL + stepX * i, y: padT, width: stepX, height: plotH + padB, class: 'hit-col'
      });
      hit.addEventListener('pointerenter', () => selectDay(i));
      hit.addEventListener('click', () => selectDay(i));
      hitGroup.append(hit);
    });
    svg.append(hitGroup);
    stage.append(svg);
    selectDay(series.length - 1);
  }

  function renderEvents(events) {
    const list = $('recent-events');
    list.replaceChildren();
    if (!events || !events.length) {
      list.append(node('p', '暂时还没有下载或激活动态，有新记录会实时出现在这里。', 'empty-note'));
      return;
    }
    for (const ev of events) {
      const row = node('div', '', 'event-row');
      const kind = EVENT_KINDS[ev.kind] || { text: ev.kind, cls: 'ev-dl' };
      const left = node('div', '', 'event-main');
      left.append(node('span', kind.text, 'ev-pill ' + kind.cls), node('strong', ev.label || '—'));
      if (ev.meta) left.append(node('small', ev.meta, 'ev-meta'));
      row.append(left, node('time', shortTime(ev.created_at)));
      list.append(row);
    }
  }

  let selectedGroup = 'web', downloads, displayedRange;
  const groupButtons = $('download-groups').querySelectorAll('button');
  function renderDownloads() {
    if (!downloads) return;
    for (const button of groupButtons) {
      const key = button.dataset.group;
      const { dl, dlUv } = downloads[key];
      button.setAttribute('aria-pressed', String(selectedGroup === key));
      button.querySelector('strong').textContent = num(dlUv) + ' 人次 · ' + num(dl) + ' 次';
      if (selectedGroup === key) $('installers-total').textContent = button.firstChild.textContent + ' · 安装包下载分布';
    }
    renderRankList(
      $('list-installers'),
      downloads[selectedGroup].installers.map(it => ({ label: it.name, value: it.dlUv, dl: it.dl })),
      'meter-green', '该来源在所选周期内暂无下载记录',
      it => num(it.value) + ' 人次 / ' + num(it.dl) + ' 次'
    );
  }
  for (const button of groupButtons) {
    button.onclick = () => {
      selectedGroup = button.dataset.group;
      renderDownloads();
    };
  }

  async function loadStats() {
    const seq = ++statsSeq;
    const errEl = $('stats-error');
    errEl.hidden = true;
    $('reload-stats').disabled = true;
    try {
      const data = await api('stats', { range: statsRange });
      if (seq !== statsSeq) return;
      if (!data.ready) throw Error('统计暂不可用，请刷新重试或检查 D1 统计表。');
      syncBadge(data.feedback?.new || 0);

      const { today, yesterday, range, total } = data.summary;
      $('stats-meta').textContent = '统计日期 ' + data.today + '（北京时间）· 核心指标已排除测试下载';

      $('kpi-uv-today').textContent = num(today.uv);
      setDelta($('kpi-uv-delta'), today.uv, yesterday.uv);
      $('kpi-uv-sub').textContent = '今日浏览 ' + num(today.pv) + ' · 累计浏览 ' + num(total.pv);

      $('kpi-dl-today').textContent = num(today.dlUv);
      setDelta($('kpi-dl-delta'), today.dlUv, yesterday.dlUv);
      $('kpi-dl-sub').textContent = '今日下载 ' + num(today.dl) + ' 次 · 累计 ' + num(total.dl) + ' 次';

      $('kpi-conv-label').textContent = '近 ' + data.days + ' 天下载转化率';
      $('kpi-conv-rate').textContent = range.uv ? (100 * range.dlUv / range.uv).toFixed(1) + '%' : '—';
      $('kpi-conv-sub').textContent = '下载 ' + num(range.dlUv) + ' / 访客 ' + num(range.uv) + ' 人次';

      const totalAct = (total.actPaid || 0) + (total.actPromo || 0);
      const todayAct = (today.actPaid || 0) + (today.actPromo || 0);
      $('kpi-act-total').textContent = num(totalAct);
      $('kpi-act-sub').textContent = '买断 ' + num(total.actPaid) + ' · 赠码 ' + num(total.actPromo) + ' · 今日 +' + num(todayAct) + '\n近 ' + data.days + ' 天扫码意向 ' + num(range.checkout);

      renderChart(data.series);

      $('download-period').textContent = '近 ' + data.days + ' 天 · 按下载开始统计，点击来源查看版本';
      displayedRange = data.days;
      downloads = data.downloads;
      renderDownloads();
      $('legacy-note').hidden = !range.legacyPv && !range.legacyUv;
      $('legacy-note').textContent = '同期另有旧版访客 ' + num(range.legacyUv) + ' 人次、浏览 ' +
        num(range.legacyPv) + ' 次，未计入官网指标。';

      renderDeviceBar(data.devices);
      renderRankList(
        $('list-sources'),
        (data.sources || []).map(it => ({ label: it.name, value: it.count })),
        'meter-blue',
        '近 ' + data.days + ' 天暂无来源记录',
        it => num(it.value) + ' 人次'
      );

      $('pages-total').textContent = '近 ' + data.days + ' 天 ' + num(range.pv) + ' 次';
      renderRankList(
        $('list-pages'),
        (data.pages || []).map(it => ({ label: PAGE_NAMES[it.name] || it.name, value: it.count })),
        'meter-indigo',
        '近 ' + data.days + ' 天暂无浏览记录',
        it => num(it.value) + ' 次'
      );

      renderEvents(data.events);
    } catch (err) {
      if (seq === statsSeq) {
        if (displayedRange && displayedRange !== statsRange) {
          statsRange = displayedRange;
          syncRange();
        }
        errEl.textContent = err.message;
        errEl.hidden = false;
      }
    } finally {
      if (seq === statsSeq) $('reload-stats').disabled = false;
    }
  }

  function switchTab(tab, opts = {}) {
    if (tab !== activeTab && activeTab === 'feedback' && !leave()) return;
    activeTab = tab;
    document.body.classList.remove('reading');
    $('panel-overview').hidden = tab !== 'overview';
    $('panel-feedback').hidden = tab !== 'feedback';
    for (const btn of $('mode-tabs').children) {
      btn.setAttribute('aria-pressed', String(btn.dataset.tab === tab));
    }
    if (tab === 'overview') {
      loadStats();
    } else if (opts.filterStatus !== undefined) {
      status = opts.filterStatus;
      reset();
    } else if (!feedbackLoaded || opts.preferred) {
      load(opts.preferred);
    }
  }

  for (const btn of $('mode-tabs').children) {
    btn.onclick = () => switchTab(btn.dataset.tab);
  }
  function syncRange() {
    for (const b of $('range-switch').children) b.setAttribute('aria-pressed', String(Number(b.dataset.range) === statsRange));
  }
  for (const btn of $('range-switch').children) {
    btn.onclick = () => {
      const next = Number(btn.dataset.range);
      if (next === statsRange) return;
      statsRange = next;
      syncRange();
      loadStats();
    };
  }
  $('reload-stats').onclick = () => loadStats();
  $('jump-pending').onclick = () => switchTab('feedback', { filterStatus: 'new' });

  const id = location.hash.slice(1);
  if (/^[a-f0-9-]{36}$/.test(id)) {
    $('search').value = id;
    history.replaceState(null, '', '/inbox');
    switchTab('feedback', { preferred: id });
  } else {
    switchTab('overview');
  }
})();
