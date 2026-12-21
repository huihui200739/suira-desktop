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
    if (!res.ok) throw Error(({401:'登录码无效或已过期，请重新打开反馈管理',429:'请稍等一分钟再试',409:'这条反馈已有变化，请先复制备注，再刷新页面。'})[res.status] || '操作失败，请稍后重试。');
    return res.json();
  }
  window.addEventListener('pageshow', e => { if (e.persisted) location.reload(); });
  const code = location.hash.match(/^#login=([a-f0-9]{64})$/)?.[1];
  if (code) history.replaceState(null,'','/inbox');
  if ($('login')) {
    $('login').onsubmit = async e => {
      e.preventDefault();
      const button = $('login').querySelector('button');
      button.disabled = true;
      try { await api('login',{key:$('key').value.trim()}); location.reload(); }
      catch (err) { error(err.message); button.disabled=false; }
    };
    if (code) { $('key').value=code; $('login').requestSubmit(); }
    return;
  }

  const labels = {new:'待处理',active:'处理中',done:'已解决'};
  const title = item => item.category === 'bug' ? '问题反馈' : '功能建议';
  const date = item => new Date(item.created_at.replace(' ','T')+'Z').toLocaleString('zh-CN',{hour12:false});
  let current, status='', page=0, requestNo=0, timer, saving=false;
  const dirty = () => current && (current.note !== $('note').value || current.status !== $('status').value);
  const leave = () => !saving && (!dirty() || confirm('放弃还没有保存的处理记录？'));
  window.addEventListener('beforeunload', e => { if (dirty()) { e.preventDefault(); e.returnValue=true; } });
  function node(tag, text, style) {
    const el=document.createElement(tag);
    el.textContent=text;
    if (style) el.className=style;
    return el;
  }
  function show(item, scroll=false) {
    current=item;
    $('empty').hidden=!!item;
    $('detail').hidden=!item;
    for (const b of $('items').children) b.setAttribute('aria-pressed',String(b.dataset.id===item?.id));
    if (!item) return;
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
    if (scroll && innerWidth<=760) $('detail').scrollIntoView({block:'start'});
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
        button.onclick=()=>{ if (current?.id!==item.id && leave()) show(item,true); };
        $('items').append(button);
      }
      if (!data.items.length) $('items').append(node('p',q || status || $('category').value ? '没有匹配的反馈' : '暂时没有新反馈'));
      $('mail-warning').hidden=data.mailConfigured!==false;
      $('info').textContent=saved?'处理结果已保存。':'';
      $('total').textContent='共 '+data.total+' 条 · 第 '+(page+1)+' 页';
      $('prev').disabled=!page;
      $('next').disabled=(page+1)*20>=data.total;
      show(data.items.find(item=>item.id===preferred) || data.items[0]);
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
      await load(id,action==='save');
      if (current?.id===id) $('saved').textContent=action==='save'?'已保存':'已重新请求发送';
    } catch(e) { $('saved').className='error'; $('saved').textContent=e.message; }
    finally { saving=false; for (const el of $('detail').elements) el.disabled=false; }
  }
  $('detail').onsubmit=e=>{e.preventDefault();change('save');};
  $('retry').onclick=()=>change('retry');
  const id=location.hash.slice(1);
  if (/^[a-f0-9-]{36}$/.test(id)) { $('search').value=id; history.replaceState(null,'','/inbox'); }
  load(id);
})();
