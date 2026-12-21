(() => {
  const $ = id => document.getElementById(id);
  const error = message => {
    $('error').textContent = message;
    $('error').hidden = !message;
  };
  async function api(action, body = {}) {
    const res = await fetch('/api/inbox/' + action, {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body), cache:'no-store'
    });
    if (res.status === 401 && action !== 'login') {
      location.reload();
      throw Error('登录已过期');
    }
    if (!res.ok) throw Error(({401:'验证码错误或已失效，请核对后重试。',429:'请求过于频繁，请稍后再试。',503:'服务暂时不可用，请稍后重试。',409:'这条反馈已有变化，请先复制备注，再刷新页面。'})[res.status] || '操作失败，请稍后重试。');
    return res.json();
  }
  window.addEventListener('pageshow', e => { if (e.persisted) location.reload(); });
  const code = location.hash.match(/^#login=([a-f0-9]{64})$/)?.[1];
  if (code) history.replaceState(null,'','/inbox');
  if ($('login')) {
    const email=$('email'), otp=$('otp'), button=$('sign-in'), resend=$('resend');
    let busy=false, deadline=0, timer;
    function forget() { try { sessionStorage.removeItem('inbox-request'); } catch {} }
    const updateResend = () => {
      const seconds=Math.ceil((deadline-Date.now())/1000);
      resend.disabled=busy || seconds>0;
      resend.textContent=seconds>0 ? seconds+' 秒后重发' : '重新发送';
      if (seconds<=0) clearInterval(timer);
    };
    function stage(verify) {
      $('code-row').hidden=$('change-email').hidden=!verify;
      email.readOnly=verify;
      otp.disabled=!verify;
      otp.value='';
      button.textContent=verify?'登录':'获取验证码';
      if (verify) {
        clearInterval(timer);
        timer=setInterval(updateResend,1000);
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
      busy=true;
      const send=action==='send-code';
      button.disabled=resend.disabled=$('change-email').disabled=true;
      email.readOnly=true;
      button.textContent=send?'正在发送…':'正在登录…';
      try {
        await api(action,data);
        if (!send) {
          forget();
          location.reload();
          return;
        }
        deadline=Date.now()+60000;
        try { sessionStorage.setItem('inbox-request',JSON.stringify({email:email.value,deadline})); } catch {}
        stage(true);
      } catch(err) {
        error(err.message);
        if (!send && !otp.disabled) otp.select();
      } finally {
        busy=false;
        button.disabled=$('change-email').disabled=false;
        button.textContent=otp.disabled?'获取验证码':'登录';
        email.readOnly=!otp.disabled;
        updateResend();
      }
    }
    $('login').onsubmit = e => {
      e.preventDefault();
      if (otp.disabled) submit('send-code',{email:email.value.trim()});
      else submit('login',{otp:otp.value});
    };
    resend.onclick=()=>submit('send-code',{email:email.value.trim()});
    $('change-email').onclick=()=>{error(''); forget(); stage(false);};
    if (code) submit('login',{key:code});
    else {
      try {
        const pending=JSON.parse(sessionStorage.getItem('inbox-request'));
        if (pending?.deadline+240000>Date.now()) {
          deadline=pending.deadline;
          email.value=pending.email;
          stage(true);
        } else forget();
      } catch { forget(); }
    }
    return;
  }

  const labels = {new:'待处理',active:'处理中',done:'已解决'};
  const title = item => item.category === 'bug' ? '问题反馈' : '功能建议';
  const date = item => new Date(item.created_at.replace(' ','T')+'Z').toLocaleString('zh-CN',{hour12:false});
  let current, status='', page=0, requestNo=0, timer, saving=false;
  const dirty = () => current && ($('reply').value.trim() || current.note !== $('note').value || current.status !== $('status').value);
  const leave = () => !saving && (!dirty() || confirm('放弃未发送的回复和未保存的备注？'));
  window.addEventListener('beforeunload', e => { if (dirty()) { e.preventDefault(); e.returnValue=true; } });
  function node(tag, text, style) {
    const el=document.createElement(tag);
    el.textContent=text;
    if (style) el.className=style;
    return el;
  }
  let smtp=false, nonce, threadSeq=0, listTop=0;
  function compose() {
    if (!current?.email) return;
    $('mail-app').href='mailto:'+encodeURIComponent(current.email).replace('%40','@')+
      '?subject='+encodeURIComponent('随序 · 反馈回复 #'+current.id.slice(0,8))+'&body='+encodeURIComponent($('reply').value);
    $('send').disabled=!smtp || saving || !$('reply').value.trim();
  }
  const states={accepted:'QQ 邮箱已接收',failed:'发送失败',unknown:'结果未知，请核实后再发',pending:'等待确认，请勿重复发送'};
  async function historyFor(item) {
    const seq=++threadSeq;
    try {
      const data=await api('history',{id:item.id});
      if (seq!==threadSeq || item!==current) return;
      $('thread').replaceChildren(...data.items.map(row=>{
        const section=node('details','');
        section.append(node('summary',states[row.state]+' · '+date(row)),node('p',row.body));
        return section;
      }));
    } catch { if (seq===threadSeq && item===current) $('thread').textContent='回复记录暂时无法加载'; }
  }
  $('reply').oninput=()=>{nonce=crypto.randomUUID();compose();};
  $('send').onclick=async()=>{
    if (saving || !smtp || !current?.email || !$('reply').value.trim()) return;
    if (!confirm('确认用管理员 QQ 邮箱发送给 '+current.email+'？\n\n'+$('reply').value.trim())) return;
    saving=true;
    clearTimeout(timer);
    ++requestNo;
    for (const el of $('detail').elements) el.disabled=true;
    $('result').textContent='正在发送…';
    try {
      const {state}=await api('reply',{id:current.id,text:$('reply').value.trim(),nonce});
      $('result').textContent=states[state];
      if (state==='accepted') $('reply').value='';
      if (state!=='unknown') nonce=crypto.randomUUID();
    } catch (e) { $('result').textContent=e.message+' 请先核对回复记录。'; }
    finally {
      saving=false;
      for (const el of $('detail').elements) el.disabled=false;
      compose();
      historyFor(current);
    }
  };
  $('back').onclick=()=>{
    if (!leave()) return;
    document.body.classList.remove('reading');
    show(null);
    window.scrollTo(0,listTop);
  };
  function show(item, scroll=false) {
    current=item;
    $('empty').hidden=!!item;
    $('detail').hidden=!item;
    for (const b of $('items').children) b.setAttribute('aria-pressed',String(b.dataset.id===item?.id));
    if (!item) { document.body.classList.remove('reading'); return; }
    if (scroll) {
      listTop=window.scrollY;
      document.body.classList.add('reading');
      if (innerWidth<=760) window.scrollTo(0,0);
    }
    nonce=crypto.randomUUID();
    $('thread').replaceChildren();
    $('reply').value='';
    $('reply-box').hidden=!item.email;
    $('result').textContent=smtp?'':'尚未配置 QQ 邮箱授权码，可用邮件应用发送。';
    if (item.email) { compose(); historyFor(item); }
    $('type').textContent=title(item);
    $('type').className=item.category;
    $('date').textContent=date(item);
    for (const field of ['message','version','id']) $(field).textContent=item[field] || '未填写';
    $('address').textContent='未填写';
    if (item.email) {
      const link=node('a',item.email);
      link.href='mailto:'+encodeURIComponent(item.email).replace('%40','@');
      $('address').replaceChildren(link);
    }
    const stopped=!item.sent_at && item.next_attempt==null;
    $('delivery').textContent=item.sent_at ? '已发送' : stopped ? (item.attempts ? '发送失败' : '未发送') : (item.attempts ? '等待重试' : '等待发送');
    $('retry').hidden=!stopped;
    $('note').value=item.note;
    $('status').value=item.status;
    $('saved').textContent='';
  }
  async function load(preferred, saved=false) {
    clearTimeout(timer);
    const seq=++requestNo;
    error('');
    const q=$('search').value.trim();
    try {
      const data=await api('list',{page,status,category:$('category').value,q});
      if (seq!==requestNo || (!saved && dirty())) return;
      if (page && !data.items.length) { page--; return load(preferred,saved); }
      for (const button of $('filters').children) {
        const value=button.dataset.status;
        button.setAttribute('aria-pressed',String(status===value));
        button.querySelector('b').textContent=value ? data.counts[value] || 0 : Object.values(data.counts).reduce((a,b)=>a+b,0);
      }
      $('items').replaceChildren();
      for (const item of data.items) {
        const button=node('button','');
        button.dataset.id=item.id;
        const line=node('div','','line');
        line.append(node('span',title(item),item.category),node('small',labels[item.status]));
        button.append(line,node('strong',item.message),node('time',date(item)));
        button.onclick=()=>{ if ((current?.id!==item.id || !document.body.classList.contains("reading")) && leave()) show(item,true); };
        $('items').append(button);
      }
      if (!data.items.length) $('items').append(node('p',q || status || $('category').value ? '没有匹配的反馈' : '暂时没有新反馈'));
      $('mail-warning').hidden=data.mailConfigured!==false;
      $('info').textContent=saved?'处理结果已保存。':'';
      $('total').textContent='共 '+data.total+' 条 · 第 '+(page+1)+' 页';
      $('prev').disabled=!page;
      $('next').disabled=(page+1)*20>=data.total;
      smtp=!!data.smtp;
      const selected=data.items.find(item=>item.id===preferred);
      show(selected || data.items[0],!!selected && !document.body.classList.contains('reading') && !!preferred);
    } catch(err) { if (seq===requestNo) error(err.message); }
  }
  function reset() { current=null; $('detail').hidden=true; page=0; load(); }
  for (const b of $('filters').children) b.onclick=()=>{ if(leave()){ status=b.dataset.status; reset(); } };
  let previousCategory='';
  $('category').onchange=()=>{ if(leave()) reset(); else $('category').value=previousCategory; previousCategory=$('category').value; };
  $('search').oninput=()=>{
    clearTimeout(timer);
    timer=setTimeout(()=>{ if(leave()) reset(); },300);
  };
  for (const [id,delta] of [['prev',-1],['next',1]]) $(id).onclick=()=>{ if(leave()){ current=null; page+=delta; load(); } };
  $('reload').onclick=()=>{ if(leave()){ const id=current?.id; current=null; load(id); } };
  $('logout').onclick=async()=>{
    if (!leave()) return;
    try { await api('logout'); current=null; location.replace('/inbox'); } catch (e) { error(e.message); }
  };
  async function change(action) {
    if (!current || saving || (action==='retry' && !leave())) return;
    const id=current.id;
    saving=true;
    clearTimeout(timer);
    ++requestNo;
    $('saved').className='';
    for (const el of $('detail').elements) el.disabled=true;
    try {
      const result=await api(action,{id,status:$('status').value,note:$('note').value,revision:current.revision});
      if (action==='save') Object.assign(current,{revision:result.revision,note:$('note').value,status:$('status').value});
      const draft=$('reply').value;
      if (draft && action==='save') {
        const button=Array.from($('items').children).find(b=>b.dataset.id===id);
        if (button) button.querySelector('small').textContent=labels[current.status];
      } else await load(id,action==='save');
      if (current?.id===id) $('saved').textContent=action==='save'?'已保存':'已重新请求发送';
    } catch(e) { $('saved').className='error'; $('saved').textContent=e.message; }
    finally { saving=false; for (const el of $('detail').elements) el.disabled=false; compose(); }
  }
  $('detail').onsubmit=e=>{e.preventDefault();change('save');};
  $('retry').onclick=()=>change('retry');
  const id=location.hash.slice(1);
  if (/^[a-f0-9-]{36}$/.test(id)) { $('search').value=id; history.replaceState(null,'','/inbox'); }
  load(id);
})();
