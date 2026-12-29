'use strict';
const api=window.suira.collection;
function theme(state){if(state?.theme)document.documentElement.dataset.theme=state.theme;}
window.suira.theme.state().then(theme);
window.suira.theme.onChanged(theme);
const el=id=>document.getElementById(id);
let state, timer, serial=0;
const kind={image:'图片',files:'文件',text:'文字',link:'链接',note:'速记',post:'帖子'};
async function control(action,data){
  const result=await api.control(action,data);
  if(result?.error)el('count').title=result.error;
}
// Request only visible thumbnails. Large batches never transfer every image at once.
const observer=new IntersectionObserver(entries=>{
  for(const {target,isIntersecting} of entries){
    if(!isIntersecting)continue;
    observer.unobserve(target);
    api.control('thumbnail',{batch:state.summary.started,id:target.dataset.id}).then(src=>{
      if(typeof src==='string'&&/^data:image\/(?:png|jpeg|webp);base64,/i.test(src))target.src=src;
      else target.remove();
    }).catch(()=>target.remove());
  }
});
function review(batch){
  observer.disconnect();
  const items=batch.entries;
  const counts={};
  for(const e of items)counts[e.kind]=(counts[e.kind]||0)+1;
  el('stats').textContent=[Math.max(1,Math.ceil((batch.ended-batch.started)/60000))+' 分钟',
    items.length+' 项',...Object.keys(counts).map(k=>(kind[k]||'其他')+' '+counts[k]),'重复 '+batch.duplicates+' 项'].join(' · ');
  const checks=new Set();
  const remove=el('remove');
  remove.disabled=true;
  remove.title='仅从对应任务移出，不删除素材原件';
  remove.textContent='移出所选';
  let confirm=false;
  remove.onclick=()=>{
    if(!confirm){confirm=true;remove.textContent='确认从任务移出 '+checks.size+' 项';return;}
    control('remove',{batch:batch.started,entries:Array.from(checks,e=>({id:e.id,taskId:e.taskId}))});
  };
  const list=document.querySelector('section');
  list.replaceChildren(...items.map(e=>{
    const row=document.createElement('label'),box=document.createElement('input');
    box.type='checkbox';
    box.onchange=()=>{
      if(box.checked)checks.add(e);else checks.delete(e);
      remove.disabled=!checks.size;
      confirm=false;
      remove.textContent=checks.size?'移出所选 ('+checks.size+')':'移出所选';
    };
    const title=document.createElement('span'),info=document.createElement('small'),view=document.createElement('button');
    title.textContent=title.title=e.title;
    info.textContent=[kind[e.kind]||'素材',e.task||'已移除',e.detail].filter(Boolean).join(' · ');
    info.title=info.textContent;
    view.textContent='查看任务';
    view.onclick=()=>control('view',e.taskId);
    row.append(box);
    if(['image','post'].includes(e.kind)){
      const img=document.createElement('img');
      img.dataset.id=e.id;img.alt='';
      row.append(img);observer.observe(img);
    }
    title.append(info);row.append(title,view);return row;
  }));
  if(!items.length)list.textContent='本批没有新增内容';
  el('continue').onclick=()=>api.session(batch.id,10);
}
async function refresh(){
  const n=++serial;
  const next=await api.status();
  if(n!==serial)return;
  state=next;
  clearInterval(timer);
  const a=state.active;
  document.querySelector('header').hidden=!a;
  document.querySelector('main').hidden=!!a;
  if(!a){if(state.summary)review(state.summary);return;}
  const small=state.mode==='small';
  document.body.classList.toggle('small',small);
  el('size').textContent=small?'＋':'−';
  el('size').title=small?'展开':'收起';
  el('switch').dataset.paint=state.tone;
  el('switch').querySelector('b').textContent=a.title;
  el('switch').title='收进「'+a.title+'」 · 点击更换后续任务';
  el('count').textContent=a.count+' 项';
  el('count').title='已跳过 '+a.duplicates+' 项重复内容';
  el('pause').hidden=!a.auto;
  el('pause').textContent=small?(a.paused?'恢复':'暂停'):(a.paused?'恢复自动收集':'暂停自动收集');
  el('pause').title=a.paused?'自动收集已暂停，点击恢复':'正在收集外部复制内容，点击暂停。随手收集和框选收集不受影响';
  const tick=()=>{
    const s=Math.max(0,Math.ceil((a.until-Date.now())/1000));
    el('extend').disabled=!a.until;
    el('extend').title=a.until?'延长 10 分钟，最多剩余 60 分钟':'直到手动结束';
    el('extend').textContent=a.until?Math.floor(s/60)+':'+String(s%60).padStart(2,'0')+' ＋':'手动';
  };
  tick();if(a.until)timer=setInterval(tick,1000);
}
for(const key of ['switch','size','extend','pause','close'])el(key).onclick=()=>control(key);
el('stop').onclick=()=>api.session('',0);
document.onkeydown=e=>{if(e.key==='Escape')control(state.active?'size':'close');};
api.onChanged(refresh);
refresh();
