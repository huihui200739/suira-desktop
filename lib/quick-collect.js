'use strict';
const { filesItemFields } = require('./clipboard-capture');
const { shouldExcludeCapture } = require('./clipboard-guard');

const open = task => task && !task.archived && task.progress !== 'done';
const inbox = '临时收集';
function webUrl(raw) {
  if (!raw || typeof raw !== 'string' || raw.length > 8192) return '';
  try {
    const u = new URL(raw);
    return /^https?:$/.test(u.protocol) && !u.username && !u.password ? u.href : '';
  } catch { return ''; }
}

// On-device nearest-neighbour classifier. Character pairs also work for unspaced Chinese.
// A weak or ambiguous match never changes where anything is saved.
function terms(value) {
  const tokens = new Set();
  for (const word of String(value || '').toLowerCase().slice(0,600).match(/[a-z0-9]{2,}|[\u3400-\u9fff]+/g) || []) {
    if (/^[a-z0-9]/.test(word)) tokens.add(word);
    else for (let i=1;i<word.length;i++) tokens.add(word.slice(i-1,i+1));
  }
  return tokens;
}
function recommend(store, text, except) {
  const query = terms(text);
  if (!query.size) return null;
  const samples = store.data.tasks.filter(t => open(t) && t.id !== except && t.title !== inbox)
    .sort((a,b)=>b.updatedAt-a.updatedAt).slice(0,32);
  const byId = new Map(store.data.items.map(i=>[i.id,i]));
  const scores = samples.map(task => {
    const title = terms(task.title);
    const overlap = set => [...set].filter(t=>query.has(t)).length;
    let score = title.size ? overlap(title) / title.size : 0;
    for (const id of task.itemIds.slice(-6)) {
      const item = byId.get(id) || store.taskNote?.(id);
      if (!item || item.decryptFailed) continue;
      const words = terms(item.title+' '+item.text);
      const hits = overlap(words);
      if (hits >= 2) score = Math.max(score, hits/Math.sqrt(query.size*words.size));
    }
    return {task,score};
  }).sort((a,b)=>b.score-a.score);
  return scores[0]?.score >= .36 && scores[0].score-(scores[1]?.score||0) >= .1 ? scores[0].task : null;
}

function createQuickCollect({store, image, notify, changed, chooseTask, now=Date.now}) {
  let session, timer, tail=Promise.resolve();
  function serial(fn) {
    const result = tail.then(fn);
    tail = result.catch(()=>{});
    return result;
  }
  function current() {
    if (!session || (session.until && session.until<=now())) return null;
    const t=store.getTask(session.id);
    return open(t) ? t : null;
  }
  let base='', summary, token=0;
  function syncSession(){
    for(const batch of [session,summary].filter(Boolean)){
      const memberships=new Map();
      batch.entries=batch.entries.filter(e=>{
        if(!memberships.has(e.taskId))memberships.set(e.taskId,new Set(store.getTask(e.taskId)?.itemIds));
        return memberships.get(e.taskId).has(e.id);
      });
    }
    if(base&&!open(store.getTask(base)))base='';
    if(session&&!current())stop();
    else changed('session');
  }
  function destination() {
    const t=current()||store.getTask(base);
    return open(t)?{id:t.id,title:t.title}:{id:'',title:inbox};
  }
  // A single gesture asks before writing. Only an explicit continuous session
  // can bypass the chooser. Capture snapshots keep the target seen at mouse-down.
  function gesture(){
    const t=current();
    return t?{id:t.id,title:t.title}:{ask:true,id:destination().id};
  }
  async function resolveGesture(target,label){
    if(!target.ask)return target.id;
    return chooseTask({collect:true,currentId:target.id,label});
  }
  function status(review=false){
    const t=current(), recent=store.data.tasks.filter(open).sort((a,b)=>b.updatedAt-a.updatedAt);
    const active=t?{id:t.id,title:t.title,until:session.until,count:session.entries.length,
      auto:session.auto,paused:session.paused,duplicates:session.duplicates}:null;
    const result={active,hasSummary:!!summary,destination:destination(),recent:recent.slice(0,3).map(({id,title,folderStyle})=>({id,title,folderStyle}))};
    if(review&&summary)result.summary={...summary,canContinue:!!open(store.getTask(summary.id)),entries:summary.entries.map(e=>{
      const item=store.getItem(e.id)||store.taskNote?.(e.id);
      const task=store.getTask(e.taskId);
      const size=item?.meta?.width&&item.meta.height?item.meta.width+' × '+item.meta.height:'';
      return {...e,title:item?.title||item?.text?.slice(0,48)||'内容已移除',task:task?.title,
        detail:[size,task?.imageCaptions?.[e.id]?.slice(0,80)].filter(Boolean).join(' · ')};
    })};
    return result;
  }
  function thumbnail(batch,id){
    if(!summary||batch!==summary.started||!summary.entries.some(e=>e.id===id))return '';
    const row=store.getItem(id);
    const image=row?.kind==='image'?row:store.getItem(row?.meta?.collectionPhotos?.[0]);
    return image?.kind==='image'?image.thumbnail||'':'';
  }
  function stop(){
    if(!session)return status();
    clearTimeout(timer);
    summary={...session,ended:now()};
    session=null; token++;
    changed('session');
    notify({title:'连续收集结束 · '+summary.entries.length+' 项',type:'success',
      subtitle:Math.max(1,Math.ceil((summary.ended-summary.started)/60000))+' 分钟 · 跳过重复 '+summary.duplicates+' 项',
      actions:[{id:'review',label:'查看本批'}],context:{kind:'review',batch:summary.started},durationMs:9000});
    return status();
  }
  function arm(){
    clearTimeout(timer);
    if(session.until){
      timer=setTimeout(stop,Math.max(0,session.until-now()));
      timer.unref?.();
    }
    changed('session');
  }
  function start(id,minutes,auto=false){
    if(!id)return stop();
    if(!open(store.getTask(id))||![0,10,30].includes(minutes)||(!minutes&&auto))throw Error('请选择未完成的任务和收集时长');
    if(session)stop();
    token++;
    session={id,started:now(),until:minutes?now()+minutes*60000:0,auto,paused:false,entries:[],duplicates:0};
    arm();
    return status();
  }
  function select(id){
    if((id||session)&&!open(store.getTask(id)))throw Error('请选择未完成的任务');
    if(current())session.id=id;
    else base=id;
    token++;
    changed('session');
    return status();
  }
  function adjust(command){
    if(!current())throw Error('连续收集已结束');
    if(command==='extend'&&session.until)session.until=Math.min(now()+3600000,session.until+600000);
    if(command==='pause'&&session.auto){session.paused=!session.paused;token++;}
    arm();
    return status();
  }
  const automatic=()=>current()&&session.auto&&!session.paused?token:0;
  function track(taskId,ids,total=ids.length){
    if(current()?.id!==taskId)return;
    session.duplicates+=total-ids.length;
    for(const id of ids){
      const item=store.getItem(id);
      session.entries.push({taskId,id,kind:item?.meta?.collectionPost?'post':item?.kind||'note'});
    }
    // The following tasks:changed broadcast publishes the batch and task in one pass.
  }
  function show(task,ids,suggestion,total,detail='',original=ids[0],undo=null,repaired=false){
    const item=store.getItem(original);
    const actions=[];
    if(suggestion)actions.push({id:'suggest',label:'改放 · '+suggestion.title.slice(0,8)});
    if(original&&total===1)actions.push({id:'note',label:task.imageCaptions?.[original]?'编辑备注':'备注'});
    if(!undo||undo.type!=='move')actions.push({id:ids.length?'move':'also',label:ids.length?'改放':'另存到'});
    if(ids.length||undo)actions.push({id:'undo',label:'撤销'});
    if(!suggestion&&!current()&&open(task)&&!undo)actions.push({id:'continue',label:'连续收集'});
    const preview=store.getSettings().collectPrivate?null:{
      text:(item?.kind==='image'?[item.meta?.width,item.meta?.height].filter(Boolean).join(' × '):item?.meta?.collectionPost?item.title:item?.text||item?.title||'').slice(0,120),
      thumbnail:item?.thumbnail||(item?.meta?.collectionPhotos?.length?store.getItem(item.meta.collectionPhotos[0])?.thumbnail:null)};
    notify({title:(undo?.type==='note'?'备注已更新 · ':undo?.type==='move'?'已改放到':ids.length?'已收进':repaired?'已更新':'已在')+'「'+task.title+'」',
      subtitle:ids.length||undo||repaired?(total>1?'新增 '+ids.length+' 项 · 重复 '+(total-ids.length)+' 项':detail):
        '重复内容 · 原件 '+new Date(item?.createdAt||now()).toLocaleString('zh-CN'),
      preview,type:'success',durationMs:7500,actions,
      context:{kind:'collection',taskId:task.id,ids,original,suggestion:suggestion?.id,undo}});
  }
  // A retry can fill holes in an earlier download. Never discard already saved images.
  function retryPhotos(old,meta){
    const missing=meta.collectionMissing,prior=old.collectionMissing||[];
    const size=meta.collectionPhotos.length+missing.length;
    if(size!==old.collectionPhotos.length+prior.length)return null;
    const photos=[],offsets=[],holes=[];
    for(let i=0,a=0,b=0;i<size;i++){
      const left=prior.includes(i)?-1:a++,right=missing.includes(i)?-1:b++;
      if(left<0&&right<0){holes.push(i);continue;}
      if(left>=0&&right>=0&&old.collectionPhotos[left]!==meta.collectionPhotos[right])return null;
      const source=left>=0?old:meta,index=left>=0?left:right;
      photos.push(source.collectionPhotos[index]);
      offsets.push(source.collectionOffsets?.[index]);
    }
    return {...old,collectionPhotos:photos,collectionMissing:holes,
      collectionOffsets:offsets.every((n,i)=>Number.isInteger(n)&&(!i||n>=offsets[i-1]))?offsets:undefined};
  }
  async function material(input,repairs) {
    if (input.itemId) {
      const row=store.getItem(input.itemId);
      if (!row || row.decryptFailed) throw Error('素材已失效');
      return row;
    }
    const text=String(input.text||'').replace(/\0/g,'').trim();
    if(text.length>200000) throw Error('内容超过 20 万字，请分段收集');
    const url=webUrl(input.url);
    const source={type:'user',acquisitionMethod:'quick-collect',confidence:'certain',...input.source};
    const guard=shouldExcludeCapture({text,processName:source.appName,windowTitle:source.windowTitle,excludeSensitive:store.getSettings().pauseSensitive});
    if(guard.excluded) throw Error('已跳过可能敏感的内容');
    const meta=url ? {collectionUrl:url,collectionAuthor:String(input.author||'').slice(0,120)} : {};
    if(input.post){
      meta.collectionMissing=input.post.missing||[];
      meta.collectionMediaKey=input.post.mediaKey;
      meta.collectionOffsets=input.post.offsets;
      meta.collectionPost=true;
      meta.collectionDate=input.post.date;
      meta.collectionPhotos=[];
      for(const picture of input.pictures){
        const photo=await image(input.decode?input.decode(picture):picture,source,'帖子配图');
        if(!photo)throw Error('配图保存失败');
        meta.collectionPhotos.push(photo.id);
      }
      const candidates=store.data.items.filter(i=>i.meta?.collectionPost&&i.meta.collectionUrl===url&&i.text===text&&!i.decryptFailed);
      for(const same of candidates){
        if(meta.collectionMediaKey&&meta.collectionMediaKey===same.meta.collectionMediaKey&&
          (meta.collectionMissing.length||same.meta.collectionMissing?.length)){
          const merged=retryPhotos(same.meta,meta);
          if(!merged)continue;
          if(merged.collectionMissing.length<(same.meta.collectionMissing?.length||0))repairs.push({same,merged,old:same.meta});
          return same;
        }
        if(!meta.collectionMissing.length&&!same.meta.collectionMissing?.length&&
          JSON.stringify(meta.collectionPhotos)===JSON.stringify(same.meta.collectionPhotos)){
          if(!same.meta.collectionOffsets&&meta.collectionOffsets)repairs.push({same,merged:{...same.meta,...meta},old:same.meta});
          return same;
        }
      }
    }
    if(input.image) {
      const item=await image(input.image,source,input.title||'收集的图片');
      if(!item)throw Error('图片无法保存');
      if(url&&!item.meta.collectionUrl)Object.assign(item.meta,meta);
      return item;
    }
    if(input.files?.length>64)throw Error('每次最多收集 64 个文件');
    const files=input.files?.length ? filesItemFields(input.files) : null;
    if(!files?.filePath&&!text)throw Error('请先选中文字或复制图片、链接、文件');
    const kind=files?'files':(!/\s/.test(text)&&webUrl(text)?'link':'text');
    const body=files?files.text:text;
    const existing=!input.post&&store.data.items.find(i=>!i.meta?.collectionPost && i.kind===kind && !i.decryptFailed && !i.meta?.workspace &&
      i.text===body && (!url || !i.meta?.collectionUrl || i.meta.collectionUrl===url));
    if(existing){
      if(url&&!existing.meta.collectionUrl)Object.assign(existing.meta,meta);
      return existing;
    }
    const row=store.addItem({kind,text:body,title:files?.title||input.title||text.slice(0,48),source,
      filePath:files?.filePath,meta:files?{paths:input.files}:meta});
    if(!row||!store.getItem(row.id))throw Error('素材库已满，请清理后重试');
    if(meta.collectionPhotos?.some(id=>!store.getItem(id))){
      store.removeItem(row.id);
      throw Error('素材库空间不足，未能保留全部配图');
    }
    return row;
  }
  function collect(inputs, {taskId,temporary=false,autoToken}={}) {
    const target=taskId||(!temporary&&destination().id);
    const batch=current()&&session;
    return serial(async()=>{
      if(!Array.isArray(inputs)||!inputs.length) throw Error('没有可收集的内容');
      if(target&&!open(store.getTask(target)))throw Error('目标任务已关闭，请重新选择');
      if(autoToken&&automatic()!==autoToken)return {canceled:true};
      const rows=[],repairs=[];
      for (const input of inputs) rows.push(await material(input,repairs));
      if(autoToken&&automatic()!==autoToken)return {canceled:true};
      const existing=target?store.getTask(target):store.data.tasks.find(t=>open(t)&&t.title===inbox);
      if(target&&!open(existing))throw Error('目标任务已关闭，请重新选择');
      const task=existing||store.createTask(inbox);
      const ids=[...new Set(rows.map(i=>i.id))].filter(id=>!task.itemIds.includes(id));
      const previous=task.updatedAt,captions=task.imageCaptions;
      const extra=inputs.length===1&&!ids.length?inputs[0].note?.trim().slice(0,20000):'';
      const old=captions?.[rows[0].id]||'';
      const append=extra&&extra!==old&&!old.endsWith('\n'+extra);
      const value=append?[old,extra].filter(Boolean).join('\n'):old;
      if(value.length>20000)throw Error('合并备注超过 2 万字，请缩短备注');
      try {
        for(const repair of repairs)repair.same.meta=repair.merged;
        for(const id of ids)if(!store.addItemToTask(task.id,id))throw Error('有素材已失效，请重试');
        if(append){
          task.imageCaptions={...captions,[rows[0].id]:value};
          task.updatedAt=now();
        }
        rows.forEach((row,i)=>{
          const note=inputs[i].note?.trim().slice(0,20000);
          if(note&&ids.includes(row.id))task.imageCaptions={...task.imageCaptions,[row.id]:note};
        });
        await store.save();
        const saved=store.getTask(task.id);
        if(!saved||rows.some(row=>!saved.itemIds.includes(row.id)||!store.getItem(row.id)||
          row.meta?.collectionPhotos?.some(id=>!store.getItem(id))))throw Error('收集内容已变化，请重试');
      } catch(error) {
        for(const repair of repairs)repair.same.meta=repair.old;
        for(const id of ids)store.removeItemFromTask(task.id,id);
        task.updatedAt=previous;task.imageCaptions=captions;
        if(!existing&&!task.itemIds.length)store.deleteTask(task.id);
        throw error;
      }
      if(batch&&batch===session)track(task.id,ids,rows.length);
      changed('items');
      const suggestion=ids.length&&task.title===inbox&&!current()&&store.getSettings().collectSuggest!==false ?
        recommend(store,rows[0].title+' '+rows[0].text,task.id):null;
      const first=inputs[0];
      const label=first.source?.type==='screenshot'||first.itemId && rows[0].source?.type==='screenshot'?'框选收集':first.source?.type==='selection'?'选区':first.source?.type==='clipboard'?'剪贴板':first.source?.acquisitionMethod==='island-drop'?'浮引岛':'';
      const kind={image:'图片',files:'文件',link:'链接',text:'文字'}[rows[0].kind];
      const missing=rows[0].meta?.collectionMissing;
      const detail=missing?.length?missing.length+' 张配图未收进':repairs.length?'已更新配图':'整条帖子';
      show(task,ids,suggestion,rows.length,first.post?detail:label?label+' · '+kind:'',ids[0]||rows[0].id,append?{type:'note',old,value}:null,!!repairs.length);
      return {ok:true,taskId:task.id,title:task.title,count:ids.length,missing,repaired:!!repairs.length,noted:!!append,ids};
    });
  }
  async function act(action,ctx) {
    if(action==='continue'){
      const last=store.getTask(ctx.taskId);
      const id=open(last)&&last.title!==inbox ? last.id : await chooseTask({collect:true,minutes:10,currentId:ctx.taskId});
      if(!id)return {ok:false,canceled:true};
      await store.save();
      changed('items');
      start(id,10);
      notify({title:'连续收进「'+current().title+'」',subtitle:'10 分钟 · 可从托盘提前结束',type:'success',context:{kind:'collection',taskId:id}});
      return {ok:true};
    }
    if(action==='undo'&&!ctx.undo&&!ctx.ids?.length)return {ok:false,canceled:true};
    const original=ctx.original||ctx.ids[0];
    const previous=store.getTask(ctx.taskId);
    const editing=action==='note';
    const undo=action==='undo'&&ctx.undo;
    const note=previous?.imageCaptions?.[original]||'';
    const choice=editing?await chooseTask({note,currentId:ctx.taskId}):
      ['move','also'].includes(action)?await chooseTask({collect:true,moving:action==='move',currentId:ctx.taskId}):
      action==='suggest'?ctx.suggestion:undo?.type==='move'?undo.from:null;
    if(action!=='undo'&&!choice){
      if(previous)show(previous,ctx.ids,null,ctx.ids.length||1,'',original,ctx.undo);
      return {ok:false,canceled:true};
    }
    return serial(async()=>{
      const from=store.getTask(ctx.taskId);
      const to=!editing&&choice&&store.getTask(choice);
      const ids=ctx.ids.length?ctx.ids:[original];
      if(!from||from.archived||!ids.every(id=>from.itemIds.includes(id)&&store.getItem(id)))throw Error('任务内容已变化');
      if(!editing&&choice&&!open(to))throw Error('目标任务已关闭');
      if(to===from){show(from,ctx.ids,null,ids.length,'',original,ctx.undo);return {ok:true};}
      if(editing||undo?.type==='note'){
        const before=from.imageCaptions,old=before?.[original]||'',time=from.updatedAt;
        const value=editing?choice.note.trim().slice(0,20000):undo.old;
        if(old!==(editing?note:undo.value))throw Error('备注已变化，请重新编辑');
        from.imageCaptions={...before,[original]:value};
        if(!value)delete from.imageCaptions[original];
        from.updatedAt=now();
        try{await store.save();}catch(error){from.imageCaptions=before;from.updatedAt=time;throw error;}
        changed('items');
        if(editing)show(from,[],null,1,'',original,{type:'note',old,value});
        else notify({title:'已撤销备注修改',type:'success'});
        return {ok:true};
      }
      const restoring=undo?.type==='move';
      const added=to?ids.filter(id=>!to.itemIds.includes(id)):[];
      const removed=restoring?undo.added:action==='also'?[]:ids;
      const positions=ids.map(id=>({id,index:from.itemIds.indexOf(id),caption:from.imageCaptions?.[id]}));
      if(restoring&&added.length!==ids.length)throw Error('原任务内容已变化');
      const before=[from,to].filter(Boolean).map(t=>[t,t.itemIds.slice(),t.updatedAt,t.imageCaptions]);
      try {
        for(const id of added)if(!store.addItemToTask(to.id,id))throw Error('素材已失效');
        if(restoring){
          to.itemIds=to.itemIds.filter(id=>!added.includes(id));
          for(const entry of undo.positions.sort((a,b)=>a.index-b.index)){
            to.itemIds.splice(entry.index,0,entry.id);
            if(entry.caption)to.imageCaptions={...to.imageCaptions,[entry.id]:entry.caption};
          }
        }else for(const id of added)if(from.imageCaptions?.[id])to.imageCaptions={...to.imageCaptions,[id]:from.imageCaptions[id]};
        for(const id of removed)store.removeItemFromTask(from.id,id);
        await store.save();
      } catch(error) {
        for(const [t,list,at,captions] of before){
          t.itemIds=list;t.updatedAt=at;t.imageCaptions=captions;
        }
        throw error;
      }
      const displaced=[];
      for(const s of [session,summary].filter(Boolean)){
        if(restoring)for(const d of undo.displaced||[])if(d.batch===s.started)s.entries.push(d.entry);
        s.entries=s.entries.filter(e=>{
          if(e.taskId!==from.id||!removed.includes(e.id))return true;
          if(!added.includes(e.id)){
            if(to)displaced.push({batch:s.started,entry:{...e}});
            return false;
          }
          e.taskId=to.id;return true;
        });
      }
      changed('items');
      if(restoring)notify({title:'已撤销改放 · '+to.title,type:'success'});
      else if(to)show(to,action==='also'?added:ids,null,ids.length,'',original,action==='also'?null:{type:'move',from:from.id,added,positions,displaced});
      else notify({title:'已从任务移出',subtitle:'素材库中的原件仍保留',type:'success',durationMs:2600});
      return {ok:true};
    });
  }
  function removeBatch(batch,indices){
    return serial(async()=>{
      if(!summary||batch!==summary.started||!Array.isArray(indices))throw Error('本批已更新');
      const selected=new Set(indices.map(i=>JSON.stringify([i.taskId,i.id])));
      const entries=summary.entries.filter(e=>selected.has(JSON.stringify([e.taskId,e.id])));
      const backup=new Map();
      for(const e of entries){
        const task=store.getTask(e.taskId);
        if(!task?.itemIds.includes(e.id))continue;
        if(!backup.has(task))backup.set(task,{itemIds:task.itemIds,updatedAt:task.updatedAt,imageCaptions:task.imageCaptions});
        store.removeItemFromTask(task.id,e.id);
      }
      try{await store.save();}catch(error){for(const [task,data] of backup)Object.assign(task,data);throw error;}
      if(summary.started===batch)summary.entries=summary.entries.filter(e=>!entries.includes(e));
      changed('items');
    });
  }
  return {collect,act,start,gesture,resolveGesture,status,current,destination,syncSession,select,adjust,automatic,track,thumbnail,reviewSize:()=>summary?.entries.length||0,removeBatch,dispose:()=>clearTimeout(timer)};
}
module.exports={createQuickCollect,webUrl,recommend};
