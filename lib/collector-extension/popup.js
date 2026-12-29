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
  $('target').querySelector('span').textContent=task?(continuous?'连续收进 · ':'收进 · ')+task.title:'选择任务或新建';
  $('target').title=task?.title||'选择收集目标';
  $('controls').hidden=false;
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
    message(enabled?'已开启，在 X 帖子下点击「随序」试试':'已关闭帖子下的按钮');
  }catch(e){message(problem(e));}
  $('x').checked=await chrome.permissions.contains({origins:xOrigins});
};
let partial=false;
function mode(part){
  partial=part;
  $('whole').setAttribute('aria-pressed',String(!part));
  $('part').setAttribute('aria-pressed',String(part));
  $('body').value=part?post.selection:post.text;
  $('pictures').hidden=part;
  $('hint').textContent=part?'只保存所选文字和来源。':post.warning||'只保存预览内容，长帖请先展开。可取消勾选配图。';
}

async function prepare(){
  clearTimeout(retryTimer);
  post=null;
  $('preview').hidden=true;
  await privateAccess;
  const {token}=await vault.get('token');
  $('retry').hidden=true;
  $('pair').hidden=!!token;
  $('disconnect').hidden=!token;
  if(!token){$('controls').hidden=true;return;}
  try{await loadTasks();}
  catch(e){
    if(!(e instanceof TypeError))throw e;
    message('请启动电脑上的随序，打开后会自动连接');
    $('retry').hidden=false;
    retryTimer=setTimeout(()=>prepare().catch(report),3000);
    return;
  }
  message('');
  $('x').checked=await chrome.permissions.contains({origins:xOrigins});
  const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
  const {intent,imageError}=await chrome.storage.session.get(['intent','imageError']);
  await chrome.storage.session.remove(['intent','imageError']);
  if(imageError)message(imageError);
  if(!/^https?:\/\//.test(tab.url))return message(imageError||'已连接，请在要收集的网页上打开扩展');
  const click=intent?.tab===tab.id&&Date.now()-intent.at<15000?intent:null;
  const target={tabId:tab.id};
  try{
    await chrome.scripting.executeScript({target,files:['extract.js']});
    const [result]=await chrome.scripting.executeScript({target,func:intent=>globalThis.suiraExtract(intent),args:[click]});
    post=result.result;
  }catch{return message('已连接，当前页面不允许读取，可使用框选收集');}
  if(!post)return message('未读取到内容，请刷新网页');
  $('preview').hidden=false;
  $('origin').textContent=[...new Set([post.title,post.author,post.date,post.url].filter(Boolean))].join(' · ');
  $('part').disabled=!post.selection;
  mode(!!post.selection&&!click);
  $('body').placeholder='可补充文字，留空保存链接';
  $('pictures').replaceChildren();
  post.images.forEach((src,index)=>{
    const label=document.createElement('label'),img=document.createElement('img'),check=document.createElement('input');
    img.referrerPolicy='no-referrer';
    img.src=src;
    img.alt='配图 '+(index+1);
    check.type='checkbox';
    check.checked=true;
    check.setAttribute('aria-label','保存配图 '+(index+1));
    label.append(img,check);
    $('pictures').append(label);
  });
  $('body').oninput=()=>{post[partial?'selection':'text']=$('body').value;};
  $('whole').onclick=()=>mode(false);
  $('part').onclick=()=>mode(true);
}
async function send(link){
  if(changing)return message('正在切换任务，请稍候');
  if(!current){toggle(true);return message('请选择收集任务');}
  const selected=link||partial?[]:post.images.filter((_,i)=>$('pictures').children[i].querySelector('input').checked);
  const payload={mode:link?'link':partial?'selection':'post',url:post.url,title:post.title,author:post.author,
    date:post.date,note:$('note').value,text:link?'':$('body').value,images:selected,taskId:current};
  $('send').disabled=$('link').disabled=$('target').disabled=true;
  toggle(false);
  message('正在收集…');
  try{
    const result=await submit(payload,message);
    message((result.noted?'已补充备注':result.count?'已收进':'已收过')+'「'+result.title+'」');
  }catch(e){await report(e);}
  finally{$('send').disabled=$('link').disabled=$('target').disabled=false;}
}
async function report(e){
  message(problem(e));
  if(!(await vault.get('token')).token){
    $('controls').hidden=$('preview').hidden=$('disconnect').hidden=true;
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
$('send').onclick=()=>send(false);
$('link').onclick=()=>send(true);
$('retry').onclick=()=>{message('');prepare().catch(report);};
prepare().catch(report);
