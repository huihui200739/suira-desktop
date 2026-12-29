'use strict';
importScripts('client.js');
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
chrome.contextMenus.onClicked.addListener(async(info,tab)=>{
  if(!tab?.id)return;
  if(info.menuItemId==='picture'){
    try{
      await direct({url:info.pageUrl,title:tab.title,mode:'image',text:'',images:[info.srcUrl]});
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
  if(sender.url===chrome.runtime.getURL('popup.html')&&msg?.type==='submit'){
    submit(msg.payload,progress=>chrome.runtime.sendMessage({progress}).catch(()=>{}),msg.tab,msg.prepared)
      .then(reply,e=>reply({error:problem(e)}));
    return true;
  }
  if(!sender.tab||sender.frameId!==0||!xOrigins.some(o=>sender.url?.startsWith(o.slice(0,-1)))||msg?.type!=='post')return;
  const post=msg.post;
  if(!post||typeof post.url!=='string'||!post.url.startsWith(new URL(sender.url).origin+'/')||
    !/\/status\/\d+(?:$|[/?#])/.test(post.url)||!Array.isArray(post.images)||
    post.images.length>20||post.images.some(src=>typeof src!=='string'||!src.startsWith('https://pbs.twimg.com/'))){
    reply({error:'请打开扩展核对配图'});return;
  }
  chrome.permissions.contains({origins:xOrigins}).then(enabled=>{
    if(!enabled)throw Error('请在扩展中开启 X 收集按钮');
    return direct({...post,mode:'post'});
  }).then(reply,e=>reply({error:problem(e)}));
  return true;
});
