'use strict';
const api=window.suira.collection;
const {icon,folder}=window.CollectionSurface;
const el=id=>document.getElementById(id);
let state,timer,serial=0,signature,reviewStarted;
const pending=new Set();
const kind={image:'图片',files:'文件',text:'文字',link:'链接',note:'速记',post:'帖子'};
async function control(action,data){
  if(pending.has(action))return;
  pending.add(action);
  try{await api.control(action,data);}finally{pending.delete(action);}
}
// Request only visible thumbnails. Large batches never transfer every image at once.
const observer=new IntersectionObserver(entries=>{
  for(const {target,isIntersecting} of entries){
    if(!isIntersecting)continue;
    observer.unobserve(target);
    if(!target.isConnected||!state?.summary)continue;
    api.control('thumbnail',{batch:state.summary.started,id:target.dataset.id}).then(src=>{
      target.onerror=()=>target.remove();
      if(typeof src==='string'&&/^data:image\/(?:png|jpeg|webp);base64,/i.test(src))target.src=src;
      else target.remove();
    }).catch(()=>target.remove());
  }
});
function review(batch){
  const key=JSON.stringify(batch);
  if(signature===key)return;
  signature=key;
  observer.disconnect();
  const items=batch.entries;
  const counts={};
  for(const e of items)counts[e.kind]=(counts[e.kind]||0)+1;
  el('total').textContent=items.length+' 项';
  el('stats').textContent=[Math.max(1,Math.ceil((batch.ended-batch.started)/60000))+' 分钟',
    ...Object.keys(counts).map(k=>(kind[k]||'其他')+' '+counts[k]),batch.duplicates?'已跳过 '+batch.duplicates+' 项重复内容':''].filter(Boolean).join('　·　');
  const list=document.querySelector('section');
  const sameBatch=reviewStarted===batch.started;
  const selected=new Set(sameBatch?Array.from(list.querySelectorAll('input:checked'),box=>box.value):[]);
  const offset=sameBatch?list.scrollTop:0;
  reviewStarted=batch.started;
  const checks=new Set();
  const remove=el('remove');
  remove.classList.remove('confirm');
  remove.disabled=true;
  remove.title='仅从对应任务移出，不删除素材原件';
  remove.textContent='移出所选';
  let confirm=false;
  remove.onclick=()=>{
    if(!confirm){confirm=true;remove.classList.add('confirm');remove.textContent='确认从任务移出 '+checks.size+' 项';return;}
    control('remove',{batch:batch.started,entries:Array.from(checks,e=>({id:e.id,taskId:e.taskId}))});
  };
  list.replaceChildren(...items.map(e=>{
    const row=document.createElement('label'),box=document.createElement('input');
    box.type='checkbox';
    box.value=JSON.stringify([e.taskId,e.id]);
    if(selected.has(box.value)){box.checked=true;checks.add(e);}
    box.onchange=()=>{
      if(box.checked)checks.add(e);else checks.delete(e);
      remove.disabled=!checks.size;
      confirm=false;remove.classList.remove('confirm');
      remove.textContent=checks.size?'移出所选 ('+checks.size+')':'移出所选';
    };
    const title=document.createElement('span'),info=document.createElement('small'),view=document.createElement('button');
    const name=document.createElement('b');
    name.className='name';
    name.textContent=title.title=e.title;
    info.className='detail';
    title.className='copy';
    title.append(name);
    row.dataset.paint=batch.art?.[e.taskId]?.tone||'pearl';
    info.textContent=[kind[e.kind]||'素材',e.task||'已移除',e.detail].filter(Boolean).join(' · ');
    info.title=info.textContent;
    view.className='round';
    view.title='查看任务「'+e.task+'」';
    view.setAttribute('aria-label',view.title);
    view.append(icon('chevron_right'));
    view.onclick=()=>control('view',e.taskId);
    const media=document.createElement('span');
    media.className='media';
    const type=Object.hasOwn(kind,e.kind)?e.kind:'inbox';
    media.append(icon(type==='post'?'link':type==='text'?'text_lines':type));
    row.append(box,media);
    if(['image','post'].includes(e.kind)){
      const img=document.createElement('img');
      img.dataset.id=e.id;img.alt='';
      media.append(img);observer.observe(img);
    }
    title.append(info);row.append(title,view);return row;
  }));
  if(!items.length){
    const empty=document.createElement('p');
    empty.className='empty';
    empty.append(icon('inbox'),'本批没有新增内容');
    list.append(empty);
  }
  list.scrollTop=offset;
  if(checks.size){
    remove.disabled=false;
    remove.textContent='移出所选 ('+checks.size+')';
  }
  const resume=el('continue');
  resume.replaceChildren(icon('play'),batch.canContinue?'继续 10 分钟':'选任务继续');
  resume.title=batch.canContinue?'继续收集 10 分钟':'原任务已完成或移除，选择其他任务继续收集 10 分钟';
  resume.onclick=async()=>{
    if(resume.disabled)return;
    resume.disabled=true;
    try{await api.session(batch.canContinue?batch.id:'pick',10);}
    finally{resume.disabled=false;}
  };
}
async function refresh(){
  const n=++serial;
  const next=await api.status();
  if(n!==serial)return;
  const prior=state?.active;
  if(next.active){signature=undefined;reviewStarted=undefined;}
  state=next;
  clearInterval(timer);
  const a=state.active;
  document.querySelector('header').hidden=!a;
  document.querySelector('main').hidden=!!a;
  if(!a){if(state.summary)review(state.summary);return;}
  const small=state.mode==='small';
  document.body.classList.toggle('small',small);
  const size=el('size'),count=el('count'),pause=el('pause');
  if(size.dataset.mode!==state.mode){
    const changed=Boolean(size.dataset.mode);
    size.dataset.mode=state.mode;
    size.setAttribute('aria-expanded', String(!small));
    size.replaceChildren(icon(small?'expand':'fold'));
    if(changed)size.firstElementChild.classList.add('icon-reveal');
    size.title=small?'展开':'收起';
    size.setAttribute('aria-label',size.title);
  }
  folder(el('switch').querySelector('i'),state.art);
  if(a.title!==prior?.title)el('switch').querySelector('b').textContent=a.title;
  el('switch').title='收进「'+a.title+'」 · 点击更换后续任务';
  if(prior?.count!==a.count)count.textContent=a.count+' 项';
  count.dataset.copy=a.auto?(a.paused?'paused':'active'):'manual';
  count.title=(a.auto?(a.paused?'自动收集已暂停':'自动收集中'):'仅主动收集')+' · 已跳过 '+a.duplicates+' 项重复内容';
  if(prior&&prior.count<a.count)count.classList.add('bump');
  pause.hidden=!a.auto;
  if(a.auto&&(!prior?.auto||prior.paused!==a.paused)){
    pause.replaceChildren(icon(a.paused?'play':'pause'));
    pause.setAttribute('aria-pressed',String(a.paused));
    pause.title=a.paused?'恢复自动收集':'暂停自动收集，仍可主动收集';
    pause.setAttribute('aria-label',pause.title);
  }
  const tick=()=>{
    const s=Math.max(0,Math.ceil((a.until-Date.now())/1000));
    el('extend').disabled=!a.until;
    el('extend').setAttribute('aria-label',a.until?'延长收集时间 10 分钟':'直到手动结束');
    el('extend').title=a.until?'延长 10 分钟，最多剩余 60 分钟':'直到手动结束';
    el('extend').querySelector('span').textContent=a.until?String(Math.floor(s/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0'):'手动';
  };
  tick();if(a.until&&!small)timer=setInterval(tick,1000);
}
for(const key of ['switch','size','extend','pause','close'])el(key).onclick=()=>control(key);
el('count').onanimationend=()=>el('count').classList.remove('bump');
el('stop').onclick=()=>api.session('',0);
document.onkeydown=e=>{if(e.key==='Escape'&&!e.repeat&&state)control(state.active?'size':'close');};
// A switch can change both the session and a task. Read the latest state once per frame.
let scheduled=false;
api.onChanged(()=>{
  if(scheduled)return;
  scheduled=true;
  requestAnimationFrame(()=>{scheduled=false;refresh();});
});
refresh();
