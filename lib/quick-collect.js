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
  function syncSession(){
    if(!session)return;
    if(!current())start('',0);
    else changed('session');
  }
  function destination() {
    const task = current();
    return { id:task?.id || '', title:task?.title || inbox };
  }
  function status() {
    const active=current();
    const recent=store.data.tasks.filter(open).sort((a,b)=>b.updatedAt-a.updatedAt);
    return {
      active:active ? {id:active.id,title:active.title,until:session.until} : null,
      recent:recent.slice(0,3).map(({id,title,folderStyle})=>({id,title,folderStyle}))
    };
  }
  function start(id,minutes) {
    if (id && (!open(store.getTask(id)) || ![0,10,30].includes(minutes))) throw Error('请选择未完成的任务和收集时长');
    clearTimeout(timer);
    session=id ? {id,until:minutes ? now()+minutes*60000 : 0} : null;
    if (session?.until) {
      timer=setTimeout(()=>start('',0),minutes*60000);
      timer.unref?.();
    }
    changed('session');
    return status();
  }
  function show(task, ids, suggestion, total, detail='') {
    const actions=[];
    if (ids.length) {
      if (suggestion) actions.push({id:'suggest',label:'改放 · '+suggestion.title.slice(0,9)});
      actions.push({id:'move',label:'改放'},{id:'undo',label:'撤销'});
      if (!suggestion && !current() && open(task)) actions.push({id:'continue',label:'连续收集'});
    }
    notify({
      title:(ids.length?'已收进':'已在')+'「'+task.title+'」',
      subtitle:ids.length ? (total>1?'新增 '+ids.length+' 项 · 重复 '+(total-ids.length)+' 项':detail) : '已跳过重复内容',
      type:'success',durationMs:7500,actions,
      context:{kind:'collection',taskId:task.id,ids,suggestion:suggestion?.id}
    });
  }
  async function material(input) {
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
    const existing=store.data.items.find(i=>i.kind===kind && !i.decryptFailed && !i.meta?.workspace &&
      i.text===body && (!url || !i.meta?.collectionUrl || i.meta.collectionUrl===url));
    if(existing){
      if(url&&!existing.meta.collectionUrl)Object.assign(existing.meta,meta);
      return existing;
    }
    const row=store.addItem({kind,text:body,title:files?.title||input.title||text.slice(0,48),source,
      filePath:files?.filePath,meta:files?{paths:input.files}:meta});
    if(!row||!store.getItem(row.id))throw Error('素材库已满，请清理后重试');
    return row;
  }
  function collect(inputs, {taskId,temporary=false}={}) {
    const target=taskId||(!temporary&&current()?.id);
    return serial(async()=>{
      if(!Array.isArray(inputs)||!inputs.length) throw Error('没有可收集的内容');
      if(target&&!open(store.getTask(target)))throw Error('目标任务已关闭，请重新选择');
      const rows=[];
      for (const input of inputs) rows.push(await material(input));
      const existing=target?store.getTask(target):store.data.tasks.find(t=>open(t)&&t.title===inbox);
      if(target&&!open(existing))throw Error('目标任务已关闭，请重新选择');
      const task=existing||store.createTask(inbox);
      const ids=[...new Set(rows.map(i=>i.id))].filter(id=>!task.itemIds.includes(id));
      const previous=task.updatedAt;
      try {
        for(const id of ids)if(!store.addItemToTask(task.id,id))throw Error('有素材已失效，请重试');
        await store.save();
      } catch(error) {
        for(const id of ids)store.removeItemFromTask(task.id,id);
        task.updatedAt=previous;
        if(!existing&&!task.itemIds.length)store.deleteTask(task.id);
        throw error;
      }
      changed('items');
      const suggestion=ids.length&&!target&&store.getSettings().collectSuggest!==false ?
        recommend(store,rows[0].title+' '+rows[0].text,task.id):null;
      const first=inputs[0];
      const label=first.itemId && rows[0].source?.type==='screenshot'?'框选收集':first.source?.type==='selection'?'选区':first.source?.type==='clipboard'?'剪贴板':first.source?.acquisitionMethod==='island-drop'?'浮引岛':'';
      const kind={image:'图片',files:'文件',link:'链接',text:'文字'}[rows[0].kind];
      show(task,ids,suggestion,rows.length,label?label+' · '+kind:'');
      return {ok:true,taskId:task.id,title:task.title,count:ids.length,ids};
    });
  }
  async function act(action,ctx) {
    if(action==='continue'){
      const last=store.getTask(ctx.taskId);
      const id=open(last)&&last.title!==inbox ? last.id : await chooseTask({collect:true,minutes:10});
      if(!id)return {ok:false,canceled:true};
      await store.save();
      changed('items');
      start(id,10);
      notify({title:'连续收进「'+current().title+'」',subtitle:'10 分钟 · 可从托盘提前结束',type:'success',context:{kind:'collection',taskId:id}});
      return {ok:true};
    }
    const target=action==='move'?await chooseTask({collect:true,moving:true}):action==='suggest'?ctx.suggestion:'';
    if(action!=='undo'&&!target)return {ok:false,canceled:true};
    return serial(async()=>{
      const from=store.getTask(ctx.taskId), to=target&&store.getTask(target);
      if(!from||from.archived||!ctx.ids.every(id=>from.itemIds.includes(id)&&store.getItem(id)))throw Error('任务内容已变化');
      if(target&&!open(to))throw Error('目标任务已关闭');
      if(to===from){show(from,ctx.ids,null,ctx.ids.length);return {ok:true};}
      const added=to?ctx.ids.filter(id=>!to.itemIds.includes(id)):[];
      const before=[from,to].filter(Boolean).map(t=>[t,t.itemIds.slice(),t.updatedAt,t.imageCaptions]);
      try {
        for(const id of added)if(!store.addItemToTask(to.id,id))throw Error('素材已失效');
        for(const id of added)if(from.imageCaptions?.[id])to.imageCaptions={...to.imageCaptions,[id]:from.imageCaptions[id]};
        for(const id of ctx.ids)store.removeItemFromTask(from.id,id);
        await store.save();
      } catch(error) {
        for(const [t,ids,at,captions] of before){
          t.itemIds=ids;t.updatedAt=at;
          if(captions)t.imageCaptions=captions;
          else delete t.imageCaptions;
        }
        throw error;
      }
      changed('items');
      if(to)show(to,added,null,ctx.ids.length);
      else notify({title:'已从任务移出',subtitle:'素材库中的原件仍保留',type:'success',durationMs:2600});
      return {ok:true};
    });
  }
  return {collect,act,start,status,current,destination,syncSession,dispose:()=>clearTimeout(timer)};
}
module.exports={createQuickCollect,webUrl,recommend};
