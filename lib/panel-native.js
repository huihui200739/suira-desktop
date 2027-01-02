'use strict';
// A local, synchronous HWND snapshot keeps UI invocation independent of the
// foreground helper's startup/FIFO queue. No hooks or clipboard access.
function createPanelNative({platform=process.platform,load=()=>require('koffi')}={}){
 let api,attempted=false;
 const initialize=()=>{if(attempted)return api;attempted=true;if(platform!=='win32')return null;try{
  const ffi=load(),user=ffi.load('user32.dll'),kernel=ffi.load('kernel32.dll'),dwm=ffi.load('dwmapi.dll');
  const guiThreadInfo=ffi.struct({size:'uint32',flags:'uint32',active:'uintptr_t',focus:'uintptr_t',capture:'uintptr_t',menu:'uintptr_t',moveSize:'uintptr_t',caret:'uintptr_t',left:'int32',top:'int32',right:'int32',bottom:'int32'});
  api={guiThreadInfoSize:ffi.sizeof(guiThreadInfo),gui:user.func('__stdcall','GetGUIThreadInfo','int',['uint32',ffi.inout(ffi.pointer(guiThreadInfo))]),allowForeground:user.func('__stdcall','AllowSetForegroundWindow','int',['uint32']),foreground:user.func('__stdcall','GetForegroundWindow','uintptr_t',[]),pid:user.func('__stdcall','GetWindowThreadProcessId','uint32',['uintptr_t','uint32 *']),open:kernel.func('__stdcall','OpenProcess','uintptr_t',['uint32','int','uint32']),times:kernel.func('__stdcall','GetProcessTimes','int',['uintptr_t','uint64 *','uint64 *','uint64 *','uint64 *']),close:kernel.func('__stdcall','CloseHandle','int',['uintptr_t']),attribute:dwm.func('__stdcall','DwmSetWindowAttribute','long',['uintptr_t','uint32','int *','uint32'])};
  try{
   const point=ffi.struct({x:'int32',y:'int32'}),rect=ffi.struct({left:'int32',top:'int32',right:'int32',bottom:'int32'});
   const outFn=typeof ffi.out==='function'?ffi.out:v=>v;
   api.cursorPos=user.func('__stdcall','GetCursorPos','int',[outFn(ffi.pointer(point))]);
   api.windowRect=user.func('__stdcall','GetWindowRect','int',['uintptr_t',outFn(ffi.pointer(rect))]);
   api.setWindowPos=user.func('__stdcall','SetWindowPos','int',['uintptr_t','uintptr_t','int','int','int','int','uint32']);
   api.windowStyle=user.func('__stdcall','GetWindowLongW','int32',['uintptr_t','int']);
   api.currentThreadId=kernel.func('__stdcall','GetCurrentThreadId','uint32',[]);
   api.attachThreadInput=user.func('__stdcall','AttachThreadInput','int',['uint32','uint32','int']);
   api.setForeground=user.func('__stdcall','SetForegroundWindow','int',['uintptr_t']);
   api.bringToTop=user.func('__stdcall','BringWindowToTop','int',['uintptr_t']);
   api.setActive=user.func('__stdcall','SetActiveWindow','uintptr_t',['uintptr_t']);
   api.showWindow=user.func('__stdcall','ShowWindow','int',['uintptr_t','int']);
   api.getClassName=user.func('__stdcall','GetClassNameW','int',['uintptr_t','uint16 *','int']);
   api.getShellWindow=user.func('__stdcall','GetShellWindow','uintptr_t',[]);
   api.isHungAppWindow=user.func('__stdcall','IsHungAppWindow','int',['uintptr_t']);
   api.getSystemMetrics=user.func('__stdcall','GetSystemMetrics','int',['int']);
   api.loadImage=user.func('__stdcall','LoadImageW','uintptr_t',['uintptr_t','str16','uint32','int','int','uint32']);
   api.sendMessage=user.func('__stdcall','SendMessageW','uintptr_t',['uintptr_t','uint32','uintptr_t','uintptr_t']);
   api.setClassLong=user.func('__stdcall',process.arch==='ia32'?'SetClassLongW':'SetClassLongPtrW','uintptr_t',['uintptr_t','int','uintptr_t']);
   api.setWindowDisplayAffinity=user.func('__stdcall','SetWindowDisplayAffinity','int',['uintptr_t','uint32']);
   api.getAsyncKeyState=user.func('__stdcall','GetAsyncKeyState','int16',['int']);
   try{
    const winmm=ffi.load('winmm.dll');
    api.timeBeginPeriod=winmm.func('__stdcall','timeBeginPeriod','uint32',['uint32']);
    api.timeEndPeriod=winmm.func('__stdcall','timeEndPeriod','uint32',['uint32']);
   }catch{/* High-resolution multimedia timer is optional. */}
  }catch{/* Optional window-move helpers; Electron fallback remains available. */}
 }catch{api=null;}return api;};
 const hwndOf=win=>{const buffer=win.getNativeWindowHandle();return buffer.length===8?buffer.readBigUInt64LE():buffer.readUInt32LE();};
 const DESKTOP_CLASSES=new Set(['Progman','WorkerW','Shell_TrayWnd','Shell_SecondaryTrayWnd','#32769']);
 const cachedIcons=new Map();
 const resolveNativeIcons=(native,iconPath)=>{
  if(!native?.loadImage||typeof iconPath!=='string'||!/\.ico$/i.test(iconPath))return null;
  if(cachedIcons.has(iconPath))return cachedIcons.get(iconPath);
  const bigW=native.getSystemMetrics?Math.max(32,native.getSystemMetrics(11)):32;
  const bigH=native.getSystemMetrics?Math.max(32,native.getSystemMetrics(12)):32;
  const smallW=native.getSystemMetrics?Math.max(16,native.getSystemMetrics(49)):16;
  const smallH=native.getSystemMetrics?Math.max(16,native.getSystemMetrics(50)):16;
  const big=native.loadImage(0,iconPath,1,bigW,bigH,0x0010);
  const small=native.loadImage(0,iconPath,1,smallW,smallH,0x0010);
  if(!big&&!small)return null;
  const entry={big:big||small,small:small||big};
  cachedIcons.set(iconPath,entry);
  return entry;
 };
 const classNameOf=(native,hwnd)=>{
  if(!native?.getClassName||!hwnd)return '';
  try{
   const buf=Buffer.alloc(128*2);
   const len=native.getClassName(hwnd,buf,128);
   return len>0?buf.toString('utf16le',0,len*2):'';
  }catch{return '';}
 };
 return {
  allowForeground(pid){if(!Number.isSafeInteger(pid)||pid<=0||pid>=0xffffffff)return false;try{const native=initialize();return Boolean(native&&native.allowForeground(pid));}catch{return false;}},
  foreground({ withFocus = false } = {}){const native=initialize();if(!native)return null;let handle;try{const hwnd=native.foreground(),pid=Buffer.alloc(4);if(!hwnd)return null;const thread=native.pid(hwnd,pid);const className=classNameOf(native,hwnd);handle=native.open(0x1000,0,pid.readUInt32LE());if(!handle)return null;const created=Buffer.alloc(8);if(!native.times(handle,created,Buffer.alloc(8),Buffer.alloc(8),Buffer.alloc(8)))return null;const started=Number((created.readBigUInt64LE()-116444736000000000n)/10000n);const snapshot={hwnd:String(hwnd),pid:pid.readUInt32LE(),processStartedAt:started,processName:'',title:'',className,isDesktop:DESKTOP_CLASSES.has(className)};if(withFocus&&thread){const info={size:native.guiThreadInfoSize};if(native.gui(thread,info)&&String(native.foreground())===snapshot.hwnd)snapshot.focusHwnd=String(info.focus||'');}return snapshot;}catch{return null;}finally{if(handle)api.close(handle);}},
  isDesktopForeground(){try{const native=initialize();if(!native)return false;const hwnd=native.foreground();if(!hwnd)return true;return DESKTOP_CLASSES.has(classNameOf(native,hwnd));}catch{return false;}},
  forceForeground(win){try{const native=initialize();if(!native?.setForeground)return false;const hwnd=hwndOf(win);if(!hwnd)return false;native.allowForeground(process.pid);if(native.showWindow)native.showWindow(hwnd,5);if(native.bringToTop)native.bringToTop(hwnd);if(native.setForeground(hwnd)){if(native.setActive)native.setActive(hwnd);return true;}const fg=native.foreground();const fgIsDesktop=!fg||DESKTOP_CLASSES.has(classNameOf(native,fg));if(!fgIsDesktop)return false;const attachWin=fg||(native.getShellWindow?native.getShellWindow():0);if(!attachWin||(native.isHungAppWindow&&native.isHungAppWindow(attachWin)))return false;const curThread=native.currentThreadId?native.currentThreadId():0;const fgPid=Buffer.alloc(4);const fgThread=native.pid(attachWin,fgPid);let attached=false;try{if(curThread&&fgThread&&fgThread!==curThread&&native.attachThreadInput){attached=Boolean(native.attachThreadInput(curThread,fgThread,1));}if(native.bringToTop)native.bringToTop(hwnd);const ok=Boolean(native.setForeground(hwnd));if(native.setActive)native.setActive(hwnd);return ok;}finally{if(attached&&native.attachThreadInput)native.attachThreadInput(curThread,fgThread,0);}}catch{return false;}},
  disableTransitions(win){try{const native=initialize();return Boolean(native&&native.attribute(hwndOf(win),3,[1],4)===0);}catch{return false;}},
  disableWindowBorder(win){try{const native=initialize();if(!native?.attribute||!win||win.isDestroyed?.())return false;const hwnd=hwndOf(win);if(!hwnd)return false;const noBorder=native.attribute(hwnd,34,[0xfffffffe|0],4)===0;const noRound=native.attribute(hwnd,33,[1],4)===0;return noBorder||noRound;}catch{return false;}},
  isWindowMoveSizeActive(){try{const native=initialize();if(!native?.gui)return false;const info={size:native.guiThreadInfoSize};if(!native.gui(0,info))return false;return Boolean((info.flags&0x2)!==0||info.moveSize);}catch{return false;}},
  foregroundRect(){try{const native=initialize();if(!native?.foreground||!native?.windowRect)return null;const hwnd=native.foreground();if(!hwnd)return null;const rect={left:0,top:0,right:0,bottom:0};return native.windowRect(hwnd,rect)?{hwnd:String(hwnd),x:rect.left,y:rect.top,width:rect.right-rect.left,height:rect.bottom-rect.top}:null;}catch{return null;}},
  cursorPos(){try{const native=initialize();if(!native?.cursorPos)return null;const point={x:0,y:0};return native.cursorPos(point)?{x:point.x,y:point.y}:null;}catch{return null;}},
  windowRect(win){try{const native=initialize();if(!native?.windowRect)return null;const rect={left:0,top:0,right:0,bottom:0};return native.windowRect(hwndOf(win),rect)?{x:rect.left,y:rect.top,width:rect.right-rect.left,height:rect.bottom-rect.top}:null;}catch{return null;}},
  syncTopmost(win, enabled) {
    try {
      const native = initialize();
      if (!native?.windowStyle || !native.setWindowPos) return false;
      const hwnd = hwndOf(win);
      const matches = () => Boolean(native.windowStyle(hwnd, -20) & 8) === enabled;
      if (matches()) return true;
      // HWND_TOPMOST / HWND_NOTOPMOST. Keep size, position, activation and owner order.
      const level = BigInt.asUintN(process.arch === 'ia32' ? 32 : 64, enabled ? -1n : -2n);
      return Boolean(native.setWindowPos(hwnd, level, 0, 0, 0, 0, 0x0213)) && matches();
    } catch { return false; }
  },
  moveWindow(win,x,y){if(!Number.isSafeInteger(x)||!Number.isSafeInteger(y))return false;try{const native=initialize();if(!native?.setWindowPos)return false;return Boolean(native.setWindowPos(hwndOf(win),0,x,y,0,0,0x0615));}catch{return false;}},
  setCompactBounds(win,screen,bounds) {
   try {
    const native=initialize();
    if(!native?.setWindowPos || !screen?.dipToScreenPoint)return false;
    // Converting an enclosing rect rounds both edges outwards at fractional DPI.
    // Scale the size independently so an odd origin cannot widen the button.
    const {x,y}=screen.dipToScreenPoint({x:bounds.x,y:bounds.y});
    const scale=screen.getDisplayMatching(bounds).scaleFactor;
    const width=Math.round(bounds.width*scale),height=Math.round(bounds.height*scale);
    if(![x,y,width,height].every(Number.isSafeInteger)||width<1||height<1)return false;
    // Like moveWindow, skip WM_WINDOWPOSCHANGING (Windows enforces a caption
    // minimum even for a frameless pin). Allow resizing, keep focus and Z order.
    return Boolean(native.setWindowPos(hwndOf(win),0,x,y,width,height,0x0614));
   } catch { return false; }
  },
  isVirtualKeyDown(vk) {
    try { return Boolean(initialize()?.getAsyncKeyState(vk) & 0x8000); }
    catch { return false; }
  },
  isPrimaryMouseDown(){try{const native=initialize();if(!native?.getAsyncKeyState)return false;const swapped=native.getSystemMetrics?Boolean(native.getSystemMetrics(23)):false;const vk=swapped?0x02:0x01;return (native.getAsyncKeyState(vk)&0x8000)!==0;}catch{return false;}},
  startNativeDrag(win,{screen,expectedSize,applyBounds,thresholdPx=4,minVisiblePx=40,onMoved,onEnd}={}){
   let hiResTimer=false,native=null;
   try{
    native=initialize();
    if(!native?.setWindowPos||!native?.cursorPos||!native?.windowRect||!native?.getAsyncKeyState)return null;
    if(!win||win.isDestroyed?.())return null;
    const swapped=native.getSystemMetrics?Boolean(native.getSystemMetrics(23)):false;
    const vk=swapped?0x02:0x01;
    if((native.getAsyncKeyState(vk)&0x8000)===0)return null;
    const hwnd=hwndOf(win);
    if(!hwnd)return null;
    const startCur={x:0,y:0};
    if(!native.cursorPos(startCur))return null;
    const startRect={left:0,top:0,right:0,bottom:0};
    if(!native.windowRect(hwnd,startRect))return null;
    const winW=Math.max(1,startRect.right-startRect.left);
    const winH=Math.max(1,startRect.bottom-startRect.top);
    const displays=screen?.getAllDisplays?screen.getAllDisplays():[];
    const areas=displays.map(d=>{
     const wa=d.workArea||d.bounds;
     const phys=screen?.dipToScreenRect?screen.dipToScreenRect(null,wa):wa;
     return {x:phys.x,y:phys.y,width:phys.width,height:phys.height,scale:Number(d.scaleFactor)||1};
    });
    const mixedDpi=areas.some(area=>area.scale!==areas[0].scale);
    const grabX=(startCur.x-startRect.left)/winW,grabY=(startCur.y-startRect.top)/winH;
    const liveRect={...startRect};
    let width=winW,height=winH;
    const clampToAreas=(nx,ny)=>{
     if(!areas.length)return {x:nx,y:ny};
     const cx=nx+width/2,cy=ny+height/2;
     let best=areas[0],bestDist=Infinity;
     for(const a of areas){
      if(cx>=a.x&&cx<=a.x+a.width&&cy>=a.y&&cy<=a.y+a.height){best=a;break;}
      const dx=Math.max(a.x-cx,0,cx-(a.x+a.width));
      const dy=Math.max(a.y-cy,0,cy-(a.y+a.height));
      const dist=dx*dx+dy*dy;
      if(dist<bestDist){bestDist=dist;best=a;}
     }
     const padX=Math.min(Math.round(minVisiblePx*best.scale),Math.max(24,width));
     const padY=Math.min(Math.round(minVisiblePx*best.scale),Math.max(24,height));
     return {
      x:Math.max(best.x-width+padX,Math.min(best.x+best.width-padX,nx)),
      y:Math.max(best.y,Math.min(best.y+best.height-padY,ny))
     };
    };
    // Raise Windows timer resolution from 15.6ms (64Hz) to 1ms so the 4ms drag loop
    // actually runs at ~225-250Hz without beat-frequency stutter on 60/120/144/165Hz displays.
    if(native.timeBeginPeriod){
     try{hiResTimer=native.timeBeginPeriod(1)===0;}catch{hiResTimer=false;}
    }
    const threshSq=thresholdPx*thresholdPx;
    let moved=false,stopped=false,lastX=startCur.x,lastY=startCur.y;
    const cur={x:0,y:0};
    const restoreSize=()=>{
     const target=typeof expectedSize==='function'?expectedSize():expectedSize;
     if(!target||!win||win.isDestroyed?.()||typeof win.getBounds!=='function'||typeof win.setBounds!=='function')return;
     try{
      const b=win.getBounds();
      if(b.width!==target.width||b.height!==target.height){
       const bounds={x:b.x,y:b.y,width:target.width,height:target.height};
       if(applyBounds)applyBounds(win,bounds);
       else win.setBounds(bounds);
      }
     }catch{}
    };
    // Windows can rescale the HWND a tick after the pointer crosses a seam.
    // Preserve the fractional grab point even when the mouse has stopped.
    const followResize=()=>{
     if(!mixedDpi||!moved||!native.windowRect(hwnd,liveRect))return false;
     const w=liveRect.right-liveRect.left,h=liveRect.bottom-liveRect.top;
     if(w<1||h<1||(w===width&&h===height))return false;
     width=w;height=h;
     return true;
    };
    const place=()=>{
     const pos=clampToAreas(lastX-Math.round(grabX*width),lastY-Math.round(grabY*height));
     native.setWindowPos(hwnd,0,pos.x,pos.y,0,0,0x0615);
    };
    const stop=()=>{
     if(stopped)return moved;
     stopped=true;
     clearInterval(timer);
     if(hiResTimer&&native.timeEndPeriod){
      hiResTimer=false;
      try{native.timeEndPeriod(1);}catch{}
     }
     if(moved){
      restoreSize();
      if(!win.isDestroyed?.()&&win.isVisible?.()&&followResize())place();
     }
     try{onEnd?.(moved);}catch{}
     return moved;
    };
    const tick=()=>{
     if(stopped||!win||win.isDestroyed?.()||(typeof win.isVisible==='function'&&!win.isVisible())){stop();return;}
     if((native.getAsyncKeyState(vk)&0x8000)===0){stop();return;}
     if(!native.cursorPos(cur))return;
     const resized=followResize();
     if(!resized&&cur.x===lastX&&cur.y===lastY)return;
     const dx=cur.x-startCur.x,dy=cur.y-startCur.y;
     if(!moved){
      if(dx*dx+dy*dy<threshSq)return;
      moved=true;
      try{onMoved?.();}catch{}
     }
     lastX=cur.x;lastY=cur.y;
     place();
    };
    const timer=setInterval(tick,4);
    if(timer.unref)timer.unref();
    return {stop,hasMoved:()=>moved};
   }catch{
    if(hiResTimer&&native?.timeEndPeriod){try{native.timeEndPeriod(1);}catch{}}
    return null;
   }
  },
  applyWindowIcon(win,iconPath){try{const native=initialize();if(!native?.sendMessage||!win||win.isDestroyed?.())return false;const icons=resolveNativeIcons(native,iconPath);if(!icons)return false;const hwnd=hwndOf(win);if(!hwnd)return false;if(icons.small){native.sendMessage(hwnd,0x0080,0,icons.small);native.sendMessage(hwnd,0x0080,2,icons.small);}if(icons.big)native.sendMessage(hwnd,0x0080,1,icons.big);if(native.setClassLong){if(icons.big)native.setClassLong(hwnd,-14,icons.big);if(icons.small)native.setClassLong(hwnd,-34,icons.small);}return true;}catch{return false;}},
  setExcludeFromCapture(win,exclude=true){try{const native=initialize();if(!native?.setWindowDisplayAffinity||!win||win.isDestroyed?.())return false;const hwnd=hwndOf(win);if(!hwnd)return false;return Boolean(native.setWindowDisplayAffinity(hwnd,exclude?0x00000011:0));}catch{return false;}}
 };
}
module.exports={createPanelNative};
