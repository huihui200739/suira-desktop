'use strict';
const $=id=>document.getElementById(id);
let post,current,tasks=[],continuous=false,retryTimer,changing=false;
const tones={lake:'#79bffe',rose:'#f38abb',honey:'#eabb58',lilac:'#aa93f6',sea:'#5fbed1',
  sage:'#85b875',dusk:'#fb9579',mint:'#5ccdb0',ink:'#8595bb',pearl:'#bbc4d0'};
const message=text=>{$('msg').textContent=text;};
function toggle(open){
  $('choose').hidden=!open;
  $('target').setAttribute('aria-expanded',String(open));
  if(open){$('query').value='';render();$('query').focus();}
}
function render(){
  const term=$('query').value.trim().toLowerCase();
  const rows=tasks.filter(t=>t.title.toLowerCase().includes(term)).map(t=>{
    const b=document.createElement('button'),icon=document.createElement('i'),title=document.createElement('span');
    b.setAttribute('aria-current',String(current===t.id));
    b.title=title.textContent=t.title;
    icon.style.color=tones[t.tone];
    b.append(icon,title,t.id===current?'✓':'');
    b.onclick=()=>setTask({id:t.id});
    return b;
  });
  $('list').replaceChildren(...rows);
  $('create').disabled=!term;
}
async function loadTasks(){
  ({tasks,current,continuous}=await call('tasks'));
  const task=tasks.find(t=>t.id===current);
  $('target').querySelector('i').style.color=tones[task?.tone]||tones.pearl;
  $('target').querySelector('small').textContent=continuous?'连续收进':'收进';
  $('target').querySelector('span').textContent=task?task.title:'选择任务或新建';
  $('target').title=task?.title||'选择收集目标';
  $('controls').hidden=$('options').hidden=false;
  $('connection').classList.remove('off');
  $('connection').querySelector('span').textContent='已连接';
  toggle(!task);
}
async function setTask(data){
  if(changing)return;
  changing=true;
  try{
    const result=await call('target',data);
    if(!result.id)throw Error('任务未切换，请重新选择');
    await loadTasks();
    message(continuous?'已切换后续连续收集的任务':'');
  }catch(e){report(e);}
  finally{changing=false;}
}
$('target').onclick=() => toggle($('choose').hidden);
$('query').oninput=render;
$('query').onkeydown=e=>{
  if(e.isComposing)return;
  if(e.key==='Enter')($('list').querySelector('button')||$('create')).click();
  if(e.key==='Escape'){e.preventDefault();toggle(false);$('target').focus();}
};
$('create').onclick=()=>setTask({title:$('query').value.trim()});
$('x').onchange=async()=>{
  const enabled=$('x').checked;
  try{
    if(enabled){
      if(!await chrome.permissions.request({origins:xOrigins}))throw Error('未授权，仍可通过扩展图标收集');
    }else{
      const tabs=await chrome.tabs.query({url:xOrigins});
      await Promise.allSettled(tabs.map(t=>chrome.tabs.sendMessage(t.id,{type:'hideX'})));
      await chrome.permissions.remove({origins:xOrigins});
    }
    const result=await chrome.runtime.sendMessage({type:'syncX'});
    if(result?.error)throw Error(result.error);
    message(enabled?'已开启，点击帖子下的「随序」即可保存':'已关闭帖子下的按钮');
    if(enabled)await ensureButton();
    else $('xhint').textContent='';
  }catch(e){message(problem(e));}
  $('x').checked=await chrome.permissions.contains({origins:xOrigins});
};
const footer=document.querySelector('footer');
let partial=false,reading=false;
function selectionCount(){
  return partial?0:$('pictures').querySelectorAll('input:checked').length;
}
function updatePreview(){
  const body=$('body'),count=selectionCount();
  const text=body.value.trim();
  body.hidden=!partial&&!text&&!!(post.blocked||post.images.length)&&document.activeElement!==body;
  body.style.height='auto';
  body.style.height=body.scrollHeight+'px';
  const blocked=!partial&&post.blocked;
  const summary=[text&&Array.from(text).length+' 字',count&&count+' 张'+(post.video?'封面':'配图')].filter(Boolean);
  $('send').disabled=reading||blocked||!text&&!count;
  $('send').querySelector('span').textContent=partial?'收进选区':'收进任务';
  const warning=!partial&&(!post.video||blocked||count)&&post.warning;
  $('hint').textContent=warning||[...summary,'原文链接'].join(' · ');
  $('reread').hidden=!blocked;
}
function mode(part){
  partial=part;
  $('whole').setAttribute('aria-pressed',String(!part));
  $('part').setAttribute('aria-pressed',String(part));
  $('body').value=part?post.selection:post.text;
  $('pictures').hidden=part||!post.images.length;
  updatePreview();
}
function showPreview(){
  $('preview').hidden=footer.hidden=false;
  const host=new URL(post.url).hostname.replace(/^www\./,'');
  const social=host==='x.com'||host==='twitter.com';
  const date=new Date(post.date);
  const time=Number.isFinite(date.getTime())?date.toLocaleDateString('zh-CN',{year:'numeric',month:'short',day:'numeric'}):'';
  $('site').textContent=social?'𝕏':host[0].toUpperCase();
  $('site').classList.toggle('social',social);
  $('origin').textContent=social?(post.author||post.handle||'X 帖子'):(post.title||host);
  $('origin').title=post.url;
  $('byline').textContent=[social?post.handle!==post.author&&post.handle:post.author,host,time].filter(Boolean).join(' · ');
  $('part').disabled=!post.selection;
  $('modes').hidden=!post.selection;
  $('whole').textContent=social?'整条帖子':'网页正文';
  $('pictures').replaceChildren();
  post.images.forEach((src,index)=>{
    const label=document.createElement('label'),img=document.createElement('img'),check=document.createElement('input');
    img.referrerPolicy='no-referrer';
    img.src=src;
    img.alt='配图 '+(index+1);
    check.type='checkbox';
    check.checked=true;
    check.setAttribute('aria-label','保存配图 '+(index+1));
    check.onchange=updatePreview;
    label.append(img,check);
    $('pictures').append(label);
  });
  $('body').oninput=()=>{post[partial?'selection':'text']=$('body').value;updatePreview();};
  $('whole').onclick=()=>mode(false);
  $('part').onclick=()=>mode(true);
}
const activeTab=async()=> (await chrome.tabs.query({active:true,currentWindow:true}))[0];
const isX=tab=>xOrigins.some(o=>tab?.url?.startsWith(o.slice(0,-1)));
async function ensureButton(){
  const tab=await activeTab();
  if(!isX(tab))return;
  try{
    const target={tabId:tab.id};
    await chrome.scripting.executeScript({target,files:['extract.js','x.js']});
    const [{result}]=await chrome.scripting.executeScript({target,func:async()=>{
      await new Promise(resolve=>setTimeout(resolve,120));
      const live=[...document.querySelectorAll('[data-suira-action]')].some(h=>h.getBoundingClientRect().width>0);
      return {live,posts:globalThis.suiraTimeline.roots().length};
    }});
    $('xhint').textContent=result?.live?'':result?.posts?'按钮未加载，请刷新 X 标签页后重试。':'等待页面加载帖子…';
  }catch{$('xhint').textContent='按钮未加载，请检查扩展的网站访问权限并刷新页面。';}
}
async function readTab(tab,click){
  if(reading)return;
  reading=true;
  $('send').disabled=$('link').disabled=$('refresh').disabled=$('reread').disabled=true;
  const target={tabId:tab.id};
  try{
    await chrome.scripting.executeScript({target,files:['extract.js']});
    let result;
    for(let n=0;n<3;n++){
      [result]=await chrome.scripting.executeScript({target,func:intent=>globalThis.suiraExtract(intent),args:[click||null]});
      if(!result?.result?.blocked||n===2)break;
      await new Promise(resolve=>setTimeout(resolve,320));
    }
    if(!result?.result)throw Error();
    post=result.result;
    showPreview();
  }catch{
    post=null;
    $('preview').hidden=footer.hidden=true;
    message('当前网页无法读取，请刷新网页并检查扩展访问权限，或使用框选收集。');
    $('retry').textContent='重新读取';
    $('retry').hidden=false;
  }finally{
    reading=false;
    $('link').disabled=$('refresh').disabled=$('reread').disabled=false;
    if(post)mode(!!post.selection&&!click);
  }
}
async function prepare(){
  clearTimeout(retryTimer);
  post=null;
  $('preview').hidden=footer.hidden=$('account').hidden=true;
  await privateAccess;
  const {token}=await vault.get('token');
  $('retry').hidden=true;
  $('pair').hidden=!!token;
  $('connection').hidden=!token;
  if(!token){$('controls').hidden=$('options').hidden=true;return;}
  try{await loadTasks();}
  catch(e){
    if(!(e instanceof TypeError))throw e;
    $('connection').classList.add('off');
    $('connection').querySelector('span').textContent='未连接';
    message('请启动电脑上的随序，打开后会自动连接');
    $('retry').hidden=false;
    retryTimer=setTimeout(()=>prepare().catch(report),3000);
    return;
  }
  message('');
  $('x').checked=await chrome.permissions.contains({origins:xOrigins});
  const tab=await activeTab();
  const {intent,imageError}=await chrome.storage.session.get(['intent','imageError']);
  await chrome.storage.session.remove(['intent','imageError']);
  if(imageError)message(imageError);
  if(!/^https?:\/\//.test(tab?.url))return message(imageError||'已连接，请在要收集的网页上打开扩展');
  if($('x').checked&&isX(tab))await ensureButton();
  const click=intent?.tab===tab.id&&Date.now()-intent.at<15000?intent:null;
  await readTab(tab,click);
}
$('refresh').onclick=$('reread').onclick=async()=>{
  message('');
  const tab=await activeTab();
  if($('x').checked)await ensureButton();
  await readTab(tab,null);
};
$('connection').onclick=()=>{
  $('account').hidden=!$('account').hidden;
  $('connection').setAttribute('aria-expanded',String(!$('account').hidden));
};
document.addEventListener('click',event=>{
  if(!event.target.closest('header')){$('account').hidden=true;$('connection').setAttribute('aria-expanded','false');}
  if(!event.target.closest('#controls,footer'))toggle(false);
});
document.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&!$('account').hidden){event.preventDefault();$('connection').click();$('connection').focus();}
});
async function send(link){
  if(reading||!post||!link&&$('send').disabled)return;
  if(changing)return message('正在切换任务，请稍候');
  if(!current){toggle(true);return message('请选择收集任务');}
  const selected=link||partial?[]:post.images.filter((_,i)=>$('pictures').children[i].querySelector('input').checked);
  const payload={mode:link?'link':partial?'selection':'post',url:post.url,title:post.title,author:post.author,
    date:post.date,note:$('note').value,text:link?'':$('body').value,images:selected,taskId:current};
  footer.querySelectorAll('button').forEach(b=>b.disabled=true);
  $('refresh').disabled=$('reread').disabled=$('target').disabled=true;
  $('card').inert=$('modes').inert=true;
  toggle(false);
  message('正在收集…');
  try{
    const result=await submit(payload,message);
    message((result.noted?'已补充备注':result.count?'已收进':'已收过')+'「'+result.title+'」');
  }catch(e){await report(e);}
  finally{
    $('card').inert=$('modes').inert=false;
    $('refresh').disabled=$('reread').disabled=$('link').disabled=$('target').disabled=false;
    updatePreview();
  }
}
async function report(e){
  message(problem(e));
  if(!(await vault.get('token')).token){
    $('controls').hidden=$('preview').hidden=$('options').hidden=$('connection').hidden=footer.hidden=$('account').hidden=true;
    $('pair').hidden=false;
  }else $('retry').hidden=!!post;
}
$('pair').onsubmit=async e=>{
  e.preventDefault();
  try{
    const {token}=await call('pair',{code:$('code').value});
    await vault.set({token});
    $('code').value='';
    await prepare();
  }catch(error){report(error);}
};
$('disconnect').onclick=async()=>{
  try{await call('disconnect');}
  catch(e){if((await vault.get('token')).token)return report(e);}
  await vault.remove('token');
  location.reload();
};
$('note').oninput=event=>{
  const note=event.target;
  note.style.height='auto';
  note.style.height=note.scrollHeight+'px';
};
$('send').onclick=()=>send(false);
$('link').onclick=()=>send(true);
$('retry').onclick=()=>{message('');prepare().catch(report);};
prepare().catch(report);
