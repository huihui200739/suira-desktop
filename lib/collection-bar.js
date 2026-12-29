// A short-lived, capture-protected window. It never handles global keys.
'use strict';
const path=require('node:path');
function createCollectionBar({windowIpc,screen,root,stop,reviewSize}){
  let win,mode='';
  function close(){
    mode='';
    if(win&&!win.isDestroyed())win.destroy();
    win=null;
  }
  function show(next){
    const fresh=!win||win.isDestroyed();
    const review=next==='review';
    const display=fresh?screen.getDisplayNearestPoint(screen.getCursorScreenPoint()):screen.getDisplayMatching(win.getBounds());
    const {x,y,width,height}=display.workArea;
    const w=Math.min(width,review?464:next==='small'?294:498);
    const h=Math.min(height,review?204+Math.min(5,Math.max(2,reviewSize()))*61:80);
    if(fresh){
      win=windowIpc.create('collectionBar',{width:w,height:h,x:x+Math.round((width-w)/2),y:y+(review?Math.round((height-h)/2):16),
        transparent:true,backgroundColor:'#00000000',hasShadow:false,thickFrame:false,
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
    const modeBefore=mode;
    mode=next;
    // Keep the fold button under the pointer. When leaving review, centre the new strip.
    const left=modeBefore==='review'?x+Math.round((width-w)/2):b.x+b.width-w;
    win.setBounds({x:Math.max(x,Math.min(x+width-w,left)),
      y:Math.max(y,Math.min(y+height-h,!review&&modeBefore==='review'?y+16:b.y)),width:w,height:h});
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
