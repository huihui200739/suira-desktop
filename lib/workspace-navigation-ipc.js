'use strict';
const crypto=require('node:crypto');

function registerWorkspaceNavigation({
  windowIpc,store,workspace,markdownFiles,BrowserWindow,dialog,workspaceWindows,cancelWorkspaceClose,activeDocuments,shell,isSafeHttpUrl,readClipboardText
}) {
  windowIpc.handle('workspace:confirm-calendar-close',async(event,count)=>{
    const win=BrowserWindow.fromWebContents(event.sender);
    if(win!==workspaceWindows.get('calendar')||!Number.isSafeInteger(count)||count<1)return {ok:false};
    const result=await dialog.showMessageBox(win,{type:'warning',buttons:['继续编辑','放弃并关闭'],defaultId:0,cancelId:0,noLink:true,message:`还有 ${count} 条日程未保存`,detail:'关闭后，未保存的日程会丢失。'});
    if(result.response===1)return {ok:true};
    cancelWorkspaceClose(win);
    return {ok:false,canceled:true};
  });
  windowIpc.handle('workspace:confirm-close',async(event,id)=>{
    const item=store.getItem(String(id));
    if(item?.meta?.workspace!=='markdown'||!item.meta.externalPath||crypto.createHash('sha256').update(item.text).digest('hex')===item.meta.externalTextHash)return {ok:true};
    const result=await dialog.showMessageBox(BrowserWindow.fromWebContents(event.sender),{type:'question',buttons:['保存到原文件','保留草稿并关闭','取消'],defaultId:0,cancelId:2,noLink:true,message:'此文件有尚未写回原位置的修改',detail:item.meta.externalPath});
    if(result.response===2){cancelWorkspaceClose(BrowserWindow.fromWebContents(event.sender));return {ok:false,canceled:true};}
    if(result.response===0){try{await markdownFiles.save(item.id);}catch(error){return {ok:false,error:error.message};}}
    return {ok:true};
  });
  windowIpc.handle('workspace:opened-file',event=>{const win=BrowserWindow.fromWebContents(event.sender);const id=win?.__openedDoc||'';if(win)win.__openedDoc='';return id;});
  windowIpc.handle('workspace:save-file',async(_event,id)=>{try{return {ok:true,...await markdownFiles.save(String(id))};}catch(error){return {ok:false,error:error.message};}});
  windowIpc.handle('workspace:preview-images', async (event, id, references) => {
    const active = activeDocuments.get(event.sender.id);
    if (!active || active.id !== id) return [];
    const images = await markdownFiles.previewImages(id, references);
    return activeDocuments.get(event.sender.id) === active ? images : [];
  });
  windowIpc.handle('workspace:open-link', async (_event,url) => {
    if(/^suira-image:\/\/[-\w]+$/.test(String(url))){const item=store.getItem(String(url).slice(14));if(item?.kind!=='image'||!item.filePath)return {ok:false,error:'截图已被清理'};const error=await shell.openPath(item.filePath);return error?{ok:false,error}:{ok:true};}
    if(!isSafeHttpUrl(url))return {ok:false,error:'只能打开 http(s) 链接'};
    await shell.openExternal(url);return {ok:true};
  });
  windowIpc.handle('workspace:clipboard', async()=>({ok:true,text:(await readClipboardText()).slice(0,200000)}));
  windowIpc.handle('workspace:list', (_event,type) => workspace.list(type));
  windowIpc.handle('workspace:recent',async(_event,action,id)=>{
    if(!['clear','open'].includes(action))return {ok:false,error:'无效操作'};
    const items=workspace.list('markdown');
    const now=Date.now();
    for(const item of items){
      if(action==='clear'){item.meta.recentHidden=true;}
      else if(item.id===id){item.meta.recentHidden=false;item.meta.openedAt=now;}
    }
    await store.save();return {ok:true,openedAt:now};
  });
}
module.exports={registerWorkspaceNavigation};
