'use strict';
importScripts('client.js');
// Unpacked builds only. The desktop commits manifest.json last. Never load
// code or version information from a website, a tab message or the network.
const updateAlarm='suira-local-version';
let operations=0, reloading=false;
async function duringCollection(work){
  operations++;
  try{return await work();}
  finally{operations--;}
}
async function checkLocalUpdate(){
  if(operations||reloading)return;
  try{
    const current=chrome.runtime.getManifest();
    const response=await fetch(chrome.runtime.getURL('manifest.json'),{cache:'no-store'});
    const next=await response.json();
    if(next.name!==current.name||next.version===current.version||!/^\d+\.\d+\.\d+$/.test(next.version))return;
    const parts=current.version.split('.').map(Number);
    if(!(next.version.split('.').map((n,i)=>Number(n)-parts[i]).find(n=>n)>0))return;
    const views=await self.clients.matchAll({type:'window',includeUncontrolled:true});
    if(operations||reloading||views.length)return;
    reloading=true;
    chrome.runtime.reload();
  }catch{reloading=false;} // A later idle check can retry a locked or incomplete file.
}
if(chrome.alarms){
  chrome.alarms.onAlarm.addListener(alarm=>{
    if(alarm.name===updateAlarm)checkLocalUpdate();
  });
  chrome.alarms.get(updateAlarm).then(alarm=>{
    if(!alarm)return chrome.alarms.create(updateAlarm,{periodInMinutes:5});
  }).catch(()=>{});
}
chrome.runtime.onStartup.addListener(checkLocalUpdate);
const scriptId='suira-x-collect';
let syncing=Promise.resolve();
function syncX(){
  syncing=syncing.then(updateX,updateX);
  return syncing;
}
async function updateX(){
  const [registered]=await chrome.scripting.getRegisteredContentScripts({ids:[scriptId]});
  const enabled=await chrome.permissions.contains({origins:xOrigins});
  const files=['extract.js','x.js'];
  if(enabled&&!registered)await chrome.scripting.registerContentScripts([{id:scriptId,matches:xOrigins,js:files}]);
  if(!enabled&&registered)await chrome.scripting.unregisterContentScripts({ids:[scriptId]});
  if(enabled){
    const tabs=await chrome.tabs.query({url:xOrigins});
    const results=await Promise.allSettled(tabs.map(tab=>chrome.scripting.executeScript({target:{tabId:tab.id},files})));
    if(results.some((r,i)=>r.status==='rejected'&&tabs[i].active))throw Error('请刷新 X 页面再试');
  }
}
chrome.runtime.onInstalled.addListener(async()=>{
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({id:'post',title:'收集整条帖子到随序…',
    contexts:['page','selection','image','link'],documentUrlPatterns:['http://*/*','https://*/*']});
  chrome.contextMenus.create({id:'picture',title:'收集这张图片到随序',
    contexts:['image'],documentUrlPatterns:['https://*/*']});
  await syncX().catch(()=>{});
});
chrome.runtime.onStartup.addListener(()=>syncX().catch(()=>{}));
// A browser permission prompt may close the popup before its callback runs.
chrome.permissions.onAdded.addListener(()=>syncX().catch(()=>{}));
chrome.permissions.onRemoved.addListener(()=>syncX().catch(()=>{}));
async function direct(post){
  const target=await call('pick');
  if(!target.id)return {canceled:true};
  const result=await submit({...post,taskId:target.id});
  return {ok:true,title:result.title,duplicate:!result.count&&!result.repaired,failed:result.missing.length};
}
// Read a truncated timeline card only after an explicit click. Never navigate
// the user's feed or close a tab the user has taken over.
async function readDetail(url,article){
  const target=new URL(url);
  if(!xOrigins.some(o=>url.startsWith(o.slice(0,-1)))||!/^\/\w+\/status\/\d+$/.test(target.pathname)||target.search||target.hash)throw Error('请打开原帖后重试');
  const tab=await chrome.tabs.create({url,active:false});
  const same=value=>{
    if(!value)return false;
    const u=new URL(value);
    return u.origin===target.origin&&u.pathname===target.pathname;
  };
  let taken=false;
  const activated=info=>{if(info.tabId===tab.id)taken=true;};
  chrome.tabs.onActivated.addListener(activated);
  try{
    const deadline=Date.now()+15000;
    let previous;
    while(!taken&&Date.now()<deadline){
      await new Promise(resolve=>setTimeout(resolve,400));
      const current=await chrome.tabs.get(tab.id);
      if(!same(current.url))continue;
      const [answer]=await chrome.scripting.executeScript({target:{tabId:tab.id},
        func:()=>globalThis.suiraExtract?.()}).catch(()=>[]);
      const data=answer?.result;
      if(!data||data.blocked||data.loading||!same(data.url)||article&&!data.article)continue;
      if(data.overflow)throw Error('超过 64 张配图，请在扩展中选择配图');
      if(previous?.text===data.text&&previous.images.length===data.images.length&&
        previous.images.every((src,i)=>src===data.images[i])){
        return data;
      }
      previous=data;
    }
    throw Error('未读到完整内容，请打开原帖后再收集');
  }finally{
    const current=await chrome.tabs.get(tab.id).catch(()=>null);
    if(!taken&&current&&!current.active&&same(current.pendingUrl||current.url))await chrome.tabs.remove(tab.id).catch(()=>{});
    chrome.tabs.onActivated.removeListener(activated);
  }
}
chrome.contextMenus.onClicked.addListener(async(info,tab)=>{
  if(!tab?.id)return;
  if(info.menuItemId==='picture'){
    try{
      await duringCollection(()=>direct({url:info.pageUrl,title:tab.title,mode:'image',text:'',images:[info.srcUrl]}));
      return;
    }catch(error){
      await chrome.storage.session.set({imageError:problem(error)});
      await chrome.action.openPopup();
      return;
    }
  }
  if(info.menuItemId!=='post')return;
  await chrome.storage.session.set({intent:{tab:tab.id,at:Date.now(),src:info.srcUrl,href:info.linkUrl}});
  await chrome.action.openPopup();
});
chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
  if(sender.id!==chrome.runtime.id)return;
  if(sender.url===chrome.runtime.getURL('popup.html')&&msg?.type==='syncX'){
    syncX().then(()=>reply({ok:true}),()=>reply({error:'请刷新 X 页面再试'}));
    return true;
  }
  if(sender.url===chrome.runtime.getURL('popup.html')&&msg?.type==='detail'){
    duringCollection(()=>readDetail(msg.url,msg.article)).then(reply,e=>reply({error:problem(e)}));
    return true;
  }
  if(sender.url===chrome.runtime.getURL('popup.html')&&msg?.type==='submit'){
    duringCollection(()=>submit(msg.payload,progress=>chrome.runtime.sendMessage({progress}).catch(()=>{}),msg.tab,msg.prepared))
      .then(reply,e=>reply({error:problem(e)}));
    return true;
  }
  if(!sender.tab||sender.frameId!==0||!xOrigins.some(o=>sender.url?.startsWith(o.slice(0,-1)))||msg?.type!=='post')return;
  const post=msg.post;
  if(!post||typeof post.url!=='string'||!post.url.startsWith(new URL(sender.url).origin+'/')||
    !/\/status\/\d+(?:$|[/?#])/.test(post.url)||!Array.isArray(post.images)||
    post.images.length>64||post.images.some(src=>typeof src!=='string'||!src.startsWith('https://pbs.twimg.com/'))){
    reply({error:'请打开扩展核对配图'});return;
  }
  duringCollection(async()=>{
    const enabled=await chrome.permissions.contains({origins:xOrigins});
    if(!enabled)throw Error('请在扩展中开启 X 收集按钮');
    const {url,text,images,offsets,title,author,date}=msg.detail?await readDetail(post.url,msg.article):post;
    return direct({url,text,images,offsets,title,author,date,mode:'post'});
  }).then(reply,e=>reply({error:problem(e)}));
  return true;
});
