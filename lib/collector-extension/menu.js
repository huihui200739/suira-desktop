'use strict';
chrome.runtime.onInstalled.addListener(()=>{
  chrome.contextMenus.create({id:'post',title:'收集整条帖子到随序…',
    contexts:['page','selection','image','link'],documentUrlPatterns:['http://*/*','https://*/*']});
});
chrome.contextMenus.onClicked.addListener(async(info,tab)=>{
  if(info.menuItemId!=='post'||!tab?.id)return;
  await chrome.storage.session.set({intent:{tab:tab.id,at:Date.now(),src:info.srcUrl,href:info.linkUrl}});
  await chrome.action.openPopup();
});
