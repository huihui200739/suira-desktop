// A short-lived, capture-protected window. It never handles global keys.
'use strict';
const path=require('node:path');
function createCollectionBar({windowIpc,screen,root,stop}){
  let win,mode='';
  function close(){
    mode='';
    if(win&&!win.isDestroyed())win.destroy();
    win=null;
  }
  function show(next){
    const fresh=!win||win.isDestroyed();
    const review=next==='review';
    const {x,y,width,height}=screen.getDisplayNearestPoint(fresh?screen.getCursorScreenPoint():win.getBounds()).workArea;
    const w=Math.min(width,review?452:next==='small'?222:442);
    const h=Math.min(height,review?494:56);
    if(fresh){
      win=windowIpc.create('collectionBar',{width:w,height:h,x:x+Math.round((width-w)/2),y:y+24,
        show:false,frame:false,resizable:false,skipTaskbar:true,alwaysOnTop:true,
        webPreferences:{preload:path.join(root,'preload.js'),spellcheck:false}});
      win.setContentProtection(true);
      const created=win;
      created.once('closed',()=>{
        if(created!==win)return;
        win=null;
        const collecting=mode!=='review';
        mode='';
        if(collecting)stop();
      });
      created.once('ready-to-show',()=>{
        if(created===win)mode==='review'?created.show():created.showInactive();
      });
      created.webContents.once('render-process-gone',()=>{if(created===win)created.destroy();});
      created.loadFile(path.join(root,'src','collection-bar.html')).catch(()=>{if(created===win)created.destroy();});
    }
    const b=win.getBounds();
    mode=next;
    win.setBounds({x:Math.max(x,Math.min(x+width-w,b.x+Math.round((b.width-w)/2))),
      y:Math.max(y,Math.min(y+height-h,b.y)),width:w,height:h});
    if(!fresh){
      if(review)win.show();
      win.webContents.send('collect:changed');
    }
  }
  function sync(active){
    if(active&&(!win||mode==='review'))show('bar');
    if(!active&&mode&&mode!=='review')close();
  }
  return {show,close,sync,mode:()=>mode};
}
module.exports={createCollectionBar};
