'use strict';
const fs=require('fs'),path=require('path'),os=require('os'),net=require('net'),assert=require('assert/strict'),{spawn,execFileSync}=require('child_process');
const {connect,electronForTests}=require('./runtime-client'),{ensureNativeHost}=require('../lib/key-watch');
const root=path.resolve(__dirname,'..'),tmp=fs.mkdtempSync(path.join(os.tmpdir(),'suira-workspace-')),control=path.join(tmp,'control.json');let child;const sockets=[];
const surface=(process.argv.find(v=>v.startsWith('--surface='))||'--surface=panel').split('=')[1];
const suffix={panel:'/quickpanel.html',main:'/index.html',calendar:'tool=calendar',markdown:'tool=markdown',clipboard:'/clipboardbar.html',note:'/notes.html'}[surface];assert.ok(suffix,'Unknown surface');
const wait=ms=>new Promise(r=>setTimeout(r,ms));async function until(fn){for(let n=0;n<150;n++){try{const v=await fn();if(v)return v;}catch{}await wait(80);}throw Error('Composition check timeout');}
(async()=>{
 const profile = path.join(tmp, 'profile');
 const {SuiraStore} = require('../lib/store');
 const store = new SuiraStore(path.join(profile, 'suira-data.json'));
 await store.updateSettings({panelGuideSeen:true, globalShortcutsEnabled:false, recordClipboard:false});
 if (surface === 'clipboard') require('./search-flow-check').seed(store, store.createTask('交付安排'));
 await store.save();
 const output = process.env.SUIRA_COMPOSITION_DIR;
 if (output) fs.mkdirSync(output, {recursive:true});
 const s=net.createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const port=s.address().port;await new Promise(r=>s.close(r));fs.writeFileSync(control,'{}');
 const entry=path.join(tmp,'app.js');fs.writeFileSync(entry,`const fs=require('fs'),{app,BrowserWindow,screen,ipcMain,clipboard,globalShortcut}=require('electron');app.setPath('userData',${JSON.stringify(path.join(tmp,'profile'))});clipboard.read=async()=>[];clipboard.readText=async()=>'';globalShortcut.register=()=>true;globalShortcut.unregister=()=>{};globalShortcut.unregisterAll=()=>{};let bg;const material=require(require('path').join(process.cwd(),'lib/window-material')).createWindowMaterial();const handle=ipcMain.handle.bind(ipcMain);ipcMain.handle=(name,fn)=>handle(name,name==='app:info'?async(...args)=>{let q=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().includes(${JSON.stringify(suffix)}));const command=JSON.parse(fs.readFileSync(${JSON.stringify(control)},'utf8'));fs.writeFileSync(${JSON.stringify(control)},'{}');if(q&&command.color){if(!bg)bg=new BrowserWindow({frame:false,show:false,skipTaskbar:true,alwaysOnTop:true,bounds:q.getBounds()});if(true){bg.setBounds(q.getBounds());await bg.loadURL('data:text/html,'+encodeURIComponent('<style>html,body{margin:0;width:100%;height:100%;background:'+command.color+'}</style>'+(command.stripes?'<div style="position:absolute;left:0;top:0;width:100%;height:100%;background:repeating-linear-gradient(90deg,black 0px 2px,white 2px 4px)"></div>':command.pattern?'<div style="position:absolute;left:120px;top:140px;width:75%;height:65%;background:white;color:#222;font:18px Arial;padding:20px">Demo messages<br><br>Project documents &nbsp; Application shortcuts<hr>Planning a new project<br><br>Sample conversation &nbsp; File preview<hr>Meeting notes and tasks<br><br>Temporary document list<hr>Unread messages &nbsp; 12:30</div>':'')));bg.__stripes=command.stripes;}bg.showInactive();q.show();q.focus();}if(q&&command.destroy){q.destroy();q=null;}if(q&&Object.hasOwn(command,'blur'))material.apply(q,command.blur&&require(require('path').join(process.cwd(),'lib/window-material')).shouldEnableBlur({radius:q.__surfaceRadius}));if(q&&command.hide)q.hide();return {...await fn(...args),handle:q?.getNativeWindowHandle().readBigUInt64LE().toString(),nativeBlur:Boolean(q?.__nativeBlur),logicalWidth:q?.getBounds().width,rect:q?screen.dipToScreenRect(q,q.getBounds()):null,sample:q?screen.dipToScreenPoint({x:q.getBounds().x+20,y:q.getBounds().y+Math.round(q.getBounds().height/2)}):null};}:fn);require(${JSON.stringify(path.join(root,'main.js'))});`);
 const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;const fd=fs.openSync(path.join(tmp,'app.log'),'w');child=spawn(electronForTests(),[entry,'--user-data-dir='+profile,'--remote-debugging-port='+port],{cwd:root,env,windowsHide:false,stdio:['ignore',fd,fd]});fs.closeSync(fd);
 const main=await until(()=>connect(port,t=>t.url.endsWith('/index.html')));sockets.push(main.ws);await until(()=>main.evaluate('Boolean(window.suira)'));if(surface==='panel')await main.evaluate('window.suira.quick.show()');else if(['calendar','markdown'].includes(surface))await main.evaluate('window.suira.workspace.open('+JSON.stringify(surface)+')');else if(surface==='clipboard')await main.evaluate('window.suira.clipboardBar.show()');else if(surface==='note')await main.evaluate('window.suira.notes.create()');
 let panel=await until(()=>connect(port,t=>t.url.includes(suffix)));sockets.push(panel.ws);await until(()=>panel.evaluate('Boolean(window.suira)'));if(surface==='panel'){await until(()=>panel.evaluate('document.querySelectorAll(".key").length===38'));assert.equal(await panel.evaluate("document.getElementById('panel-guide').open"),false,'Guide is already completed in this profile');}await panel.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:5,y:120});
 const source=path.join(tmp,'pixel.cs');fs.writeFileSync(source,'using System;using System.Drawing;using System.Drawing.Imaging;using System.Runtime.InteropServices;class Pixel{[DllImport("gdi32.dll")]static extern IntPtr CreateRectRgn(int a,int b,int c,int d);[DllImport("gdi32.dll")]static extern bool DeleteObject(IntPtr r);[DllImport("user32.dll")]static extern int GetWindowRgn(IntPtr w,IntPtr r);[DllImport("gdi32.dll")]static extern bool PtInRegion(IntPtr r,int x,int y);[DllImport("gdi32.dll")]static extern int GetRgnBox(IntPtr r,out Rect b);struct Rect{public int l,t,r,b;}[DllImport("user32.dll")]static extern bool GetWindowRect(IntPtr w,out Rect r);[DllImport("gdi32.dll")]static extern bool BitBlt(IntPtr d,int dx,int dy,int w,int h,IntPtr s,int sx,int sy,uint flags);[DllImport("user32.dll")]static extern IntPtr GetDC(IntPtr w);[DllImport("user32.dll")]static extern int ReleaseDC(IntPtr w,IntPtr d);[DllImport("gdi32.dll")]static extern uint GetPixel(IntPtr d,int x,int y);[DllImport("user32.dll")]static extern bool SetProcessDpiAwarenessContext(IntPtr c);static void Main(string[] args){SetProcessDpiAwarenessContext(new IntPtr(-4));if(args[0]=="rect"){Rect r;var hwnd=new IntPtr(long.Parse(args[1]));GetWindowRect(hwnd,out r);var region=CreateRectRgn(0,0,0,0);if(GetWindowRgn(hwnd,region)==0)throw new Exception("Missing native corner region");int w=r.r-r.l,h=r.b-r.t;var points=new System.Collections.Generic.List<int[]>();for(int y=2;y<36;y++)for(int x=2;x<36;x++){int[] xs={x,w-1-x,x,w-1-x},ys={y,y,h-1-y,h-1-y};for(int i=0;i<4;i++)if(!PtInRegion(region,xs[i],ys[i]))points.Add(new int[]{xs[i],ys[i]});}DeleteObject(region);Console.WriteLine(new System.Web.Script.Serialization.JavaScriptSerializer().Serialize(new {rect=new int[]{r.l,r.t,w,h},points=points}));return;}IntPtr d=GetDC(IntPtr.Zero);uint p=GetPixel(d,int.Parse(args[0]),int.Parse(args[1]));ReleaseDC(IntPtr.Zero,d);Console.WriteLine((p&255)+","+((p>>8)&255)+","+((p>>16)&255));if(args.Length==7){int x=int.Parse(args[3]),y=int.Parse(args[4]),w=int.Parse(args[5]),h=int.Parse(args[6]);using(Bitmap b=new Bitmap(w,h)){using(Graphics g=Graphics.FromImage(b)){IntPtr source=GetDC(IntPtr.Zero),destination=g.GetHdc();try{if(!BitBlt(destination,0,0,w,h,source,x,y,0x40CC0020))throw new Exception("Snapshot failed");}finally{g.ReleaseHdc(destination);ReleaseDC(IntPtr.Zero,source);}}b.Save(args[2],ImageFormat.Png);}}}}');
 const pixel=await ensureNativeHost({sourcePath:source,targetPath:path.join(tmp,'pixel.exe'),references:['System.Drawing.dll','System.Web.Extensions.dll']});assert.ok(pixel);

 if (surface === 'clipboard') {
   await until(()=>panel.evaluate('Boolean(document.querySelector(".bar-card"))'));
   await panel.evaluate(`(()=>{const input=document.getElementById('bar-search');input.focus();input.value='交付';input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
   await until(()=>panel.evaluate('document.querySelectorAll(".bar-card .search-hit").length===7'));
 }
 const {PNG}=require('pngjs'),version=require('../package.json').version,scenes=[];
 const luminance=rgb=>{const s=rgb.map(v=>{v/=255;return v<=.04045?v/12.92:Math.pow((v+.055)/1.055,2.4);});return .2126*s[0]+.7152*s[1]+.0722*s[2];};
 for(const theme of ['light','dark'])for(const wallpaper of [
  {name:'light',color:'#e2e8f0'}, {name:'dark',color:'#17202b'}, {name:'busy',color:'#546886',pattern:true}
 ]){
   await main.evaluate('window.suira.settings.update('+JSON.stringify({theme})+')');
   fs.writeFileSync(control,JSON.stringify({...wallpaper,destroy:surface==='panel'}));
   await main.evaluate('window.suira.app.info()');await wait(180);
   if(surface==='panel'){
     await main.evaluate('window.suira.quick.show()');panel=await until(()=>connect(port,t=>t.url.endsWith('/quickpanel.html')));sockets.push(panel.ws);
     await until(()=>panel.evaluate('document.visibilityState==="visible" && document.querySelectorAll(".key").length===38 && Boolean(document.documentElement.dataset.panelPrepared)'));
   }
   await wait(240);
   const facts=await panel.evaluate('(()=>{const root=getComputedStyle(document.documentElement);const point=selector=>{const e=document.querySelector(selector);if(!e)return null;const r=e.getBoundingClientRect();return {x:r.x+r.width*.08,y:r.y+r.height*.5};};const cap=document.querySelector(".key[data-key=T] .key-face")?.getBoundingClientRect();const chosen=document.querySelector(".panel-modes .shared-selection")?.getBoundingClientRect();const active=document.querySelector(".panel-modes [aria-pressed=true], .panel-modes .is-active");return {rim:cap?{x:cap.x+cap.width/2,y:cap.y}:null,ink:active?getComputedStyle(active).color.match(/[0-9.]+/g).slice(0,3).map(Number):null,width:innerWidth,base:{x:12,y:innerHeight*.5},key:point(".key[data-key=T] .key-face"),selected:chosen?{x:chosen.x+chosen.width*.5,y:chosen.y+3}:null,floating:root.getPropertyValue("--floating-surface").trim(),accent:root.getPropertyValue("--accent-9").trim(),capTop:getComputedStyle(document.getElementById("panel")||document.documentElement).getPropertyValue("--cap-top").trim(),capBottom:getComputedStyle(document.getElementById("panel")||document.documentElement).getPropertyValue("--cap-bottom").trim()};})()');
   if(surface==='panel')facts.caption=await panel.evaluate(`(()=>{
     const label=document.querySelector('.key[data-key=T] .key-name');
     const r=label.getBoundingClientRect();
     return {ink:getComputedStyle(label).color.match(/[0-9.]+/g).slice(0,3).map(Number),
       bg:{x:r.left-3,y:r.top+r.height/2},material:document.documentElement.dataset.glassMode};
   })()`);
   const info=await main.evaluate('window.suira.app.info()'),file=path.join(output || path.join(root,'docs/product'),'composition-'+version+'-'+theme+'-'+wallpaper.name+'.png');
   const physical=point=>({x:Math.round(point.x*info.rect.width/facts.width),y:Math.round(point.y*info.rect.width/facts.width)});
   const base=physical(facts.base);
   execFileSync(pixel,[String(info.rect.x+base.x),String(info.rect.y+base.y),file,...['x','y','width','height'].map(key=>String(info.rect[key]))],{windowsHide:true,stdio:'ignore'});
   const png=PNG.sync.read(fs.readFileSync(file));
   const sample=point=>{const p=physical(point),offset=(Math.max(0,Math.min(png.height-1,p.y))*png.width+Math.max(0,Math.min(png.width-1,p.x)))*4;return [...png.data.subarray(offset,offset+3)];};
   const pixels={base:sample(facts.base),key:facts.key?sample(facts.key):null,selected:facts.selected?sample(facts.selected):null};
   const brightness=Object.fromEntries(Object.entries(pixels).filter(([,rgb])=>rgb).map(([key,rgb])=>[key,luminance(rgb)]));
   const proof={theme,wallpaper:wallpaper.name,nativeBlur:info.nativeBlur,pixels,brightness,tokens:facts,screenshot:path.relative(root,file).replaceAll('\\','/')};
   scenes.push(proof);console.log('SCENE '+theme+'/'+wallpaper.name+' '+JSON.stringify({pixels,brightness}));
   if(surface==='panel'){
     // Dark key faces can be darker than the wallpaper. The illuminated rim must still define the key.
     const rim=Math.max(...[0,.5,1,1.5,2].map(dy=>luminance(sample({x:facts.rim.x,y:facts.rim.y+dy}))));
     assert.ok(rim-brightness.base>.025,'Key rim must separate from the desktop');
     assert.ok(brightness.selected>brightness.key,'Active tab must be raised above the key layer');
     const bg=luminance(sample(facts.caption.bg)), caption=luminance(facts.caption.ink);
     proof.captionContrast=Number(((Math.max(bg,caption)+.05)/(Math.min(bg,caption)+.05)).toFixed(2));
     assert.ok(proof.captionContrast>=4.5,'Action name contrast on '+theme+'/'+wallpaper.name+' is '+proof.captionContrast);
     const ink=luminance(facts.ink);
     assert.ok((Math.max(ink,brightness.selected)+.05)/(Math.min(ink,brightness.selected)+.05)>=4.5,'Selected label needs 4.5:1 contrast on the actual surface');
   }
 }
 if(surface==='panel' && scenes.at(-1).tokens.caption.material==='liquid'){
   // Exercise live changes on the same window and respect a forced solid system theme.
   for(const panelMaterial of ['clear','soft','solid','liquid']){
     assert.ok((await main.evaluate('window.suira.settings.update('+JSON.stringify({panelMaterial})+')')).ok);
     await until(()=>panel.evaluate('document.documentElement.dataset.glassMode==='+JSON.stringify(panelMaterial)));
   }
   console.log('PASS panel material changes on the same window');
 }
 fs.writeFileSync(path.join(output || path.join(root,'docs'),'composition-'+version+'.json'),JSON.stringify({version,surface,note:'Synthetic backgrounds are displayed behind the test surface. Desktop wallpaper and user profiles are unchanged.',scenes},null,2)+'\n');
 console.log('PASS '+surface+' on three native desktop backgrounds in light and dark UI');

})().catch(e=>{console.error(e.message);process.exitCode=1;}).finally(async()=>{sockets.forEach(s=>s.close());child?.kill();await wait(500);if(path.dirname(path.resolve(tmp))!==path.resolve(os.tmpdir()))throw Error('Unsafe cleanup');fs.rmSync(tmp,{recursive:true,force:true,maxRetries:4,retryDelay:300});});
