'use strict';
// 独立外部窗口 + 真实前台探针/GDI 区域采集。测试窗口保持可见，避免 Windows
// 拒绝后台激活时截到其他应用；每次启动后立即校验源 PID。
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),net=require('node:net'),assert=require('node:assert/strict'),{spawn}=require('node:child_process');
const {connect}=require('./runtime-client');
const root=path.resolve(__dirname,'..'),tmp=fs.mkdtempSync(path.join(os.tmpdir(),'suira-long-capture-'));
const executable=[process.env.SUIRA_ELECTRON,'C:\\suira-electron\\electron.exe',path.join(root,'node_modules/electron/dist/electron.exe')].filter(Boolean).find(fs.existsSync);
const wait=ms=>new Promise(r=>setTimeout(r,ms)),children=[],sockets=[];
async function port(){const s=net.createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p;}
async function until(fn,label){let error;for(let n=0;n<150;n++){try{const v=await fn();if(v)return v;}catch(e){error=e;}await wait(100);}throw Error(label||error?.message||'状态超时');}
async function launch(file,p){assert.ok(executable,'Set SUIRA_ELECTRON or install Electron');const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;const fd=fs.openSync(file+'.log','w');const c=spawn(executable,[file,'--remote-debugging-port='+p,'--user-data-dir='+path.join(tmp,path.basename(file)==='app.js'?'profile':'source-profile')],{cwd:root,env,windowsHide:true,stdio:['ignore',fd,fd]});children.push(c);fs.closeSync(fd);}
async function page(p,select){const client=await until(()=>connect(p,select));sockets.push(client.ws);return client;}
(async()=>{
  const ap=await port(),fp=await port(),entry=path.join(tmp,'app.js'),fixture=path.join(tmp,'fixture.js');
  const trace=path.join(tmp,'trace.jsonl');
  const profile=new (require('../lib/store').SuiraStore)(path.join(tmp,'profile','suira-data.json'));
  await profile.updateSettings({recordClipboard:false, panelGuideSeen:true});
  await profile.dispose();
  fs.writeFileSync(entry,`const fs=require('node:fs');const {app,clipboard,globalShortcut}=require('electron');app.setPath('userData',${JSON.stringify(path.join(tmp,'profile'))});clipboard.read=async()=>[];clipboard.readText=async()=>'';const register=globalShortcut.register.bind(globalShortcut),unregister=globalShortcut.unregister.bind(globalShortcut);globalShortcut.register=(key,callback)=>{if(key!=='Return')return true;const ok=register(key,callback);log('enter',{ok});return ok;};globalShortcut.unregister=key=>{if(key==='Return')unregister(key)};globalShortcut.unregisterAll=()=>{};
  const log=(type,data={})=>fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify({type,...data})+'\\n');
  const probe=require(${JSON.stringify(path.join(root,'lib/foreground-probe'))});probe.ForegroundProbe.prototype.focusTo=async()=>{throw Error('长截图不应强制激活窗口')};
  const start=require(${JSON.stringify(path.join(root,'lib/long-capture-start'))}),original=start.longCaptureTarget;start.longCaptureTarget=async options=>{const target=await original(options);if(target.pid!==Number(fs.readFileSync(${JSON.stringify(path.join(tmp,'source-pid'))},'utf8')))throw Error('测试源被其他窗口遮挡');log('target',{pid:target.pid});return target};
  const native=require(${JSON.stringify(path.join(root,'lib/native-capture'))}),capture=native.captureNative;native.captureNative=async(...args)=>{log('desktop');return capture(...args)};
  require(${JSON.stringify(path.join(root,'main.js'))});`);
  fs.writeFileSync(fixture,`const {app,BrowserWindow,ipcMain}=require('electron');app.setPath('userData',${JSON.stringify(path.join(tmp,'fixture-profile'))});let win;app.whenReady().then(async()=>{win=new BrowserWindow({title:'SUIRA Native Scroll Fixture',x:100,y:100,width:900,height:700,useContentSize:true,frame:true,show:false,alwaysOnTop:true,webPreferences:{nodeIntegration:true,contextIsolation:false}});await win.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent('<style>body{margin:0;font:18px/1.8 Arial;background:white;color:black}header{height:50px;background:lightblue}p{height:70px;border-bottom:1px solid #999}</style><header>Native scrolling fixture</header>'+Array.from({length:80},(_,i)=>'<p>Row '+i+' '+(i*7919).toString(16)+' real GDI scrolling screenshot</p>').join('')));win.show();win.moveTop();win.focus();});ipcMain.handle('focus',()=>{win.show();win.moveTop();win.focus();return win.getContentBounds()});`);
  await launch(entry,ap);const main=await page(ap,t=>t.url.endsWith('/index.html'));await until(()=>main.evaluate('Boolean(window.suira?.longCapture)'));
  await wait(1500);await launch(fixture,fp);fs.writeFileSync(path.join(tmp,'source-pid'),String(children[1].pid));const source=await page(fp,t=>t.type==='page');
  await until(()=>source.evaluate(`document.readyState==='complete'&&Boolean(document.querySelector('header'))`));
  const bounds=await until(()=>source.evaluate(`require('electron').ipcRenderer.invoke('focus')`));await wait(250);
  for(const entry of ['toolbar','panel']) {
    await source.evaluate(`scrollTo(0,200);require('electron').ipcRenderer.invoke('focus')`);await wait(200);
    const desktopBefore=fs.existsSync(trace)?fs.readFileSync(trace,'utf8').split('\n').filter(l=>l.includes('"desktop"')).length:0;
    const startedAt=Date.now();const capture=await main.evaluate(entry==='toolbar'?`window.suira.capture.start({intent:'copy'})`:`window.suira.panel.run('long-capture')`);assert.equal(capture.ok,true);
    if(entry==='panel'){assert.equal(fs.existsSync(trace)?fs.readFileSync(trace,'utf8').split('\n').filter(l=>l.includes('"desktop"')).length:0,desktopBefore,'直接长截图不调用整屏采集');console.log('透明框选入口耗时',Date.now()-startedAt,'ms');}
    const overlay=await page(ap,t=>t.url.endsWith(entry==='toolbar'?'/overlay.html':'/long-picker.html'));await until(()=>overlay.evaluate(entry==='toolbar'?'Boolean(state.image)':'window.__longPickerState?.ready'));
    const rect={x:bounds.x+60,y:bounds.y+90,width:480,height:380};
    await overlay.send('Input.dispatchMouseEvent',{type:'mousePressed',x:rect.x,y:rect.y,button:'left',buttons:1,clickCount:1});
    await overlay.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:rect.x+rect.width,y:rect.y+rect.height,button:'left',buttons:1});
    await overlay.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:rect.x+rect.width,y:rect.y+rect.height,button:'left',buttons:0,clickCount:1});
    if(entry==='toolbar')await overlay.evaluate(`document.querySelector('[data-action="long"]').click(),true`);
    const hud=await page(ap,t=>t.url.endsWith('/long-capture.html'));const initial=await until(()=>hud.evaluate('window.suira.longCapture.state()'));assert.equal(initial.frames,1);const targetRecords=fs.readFileSync(trace,'utf8').trim().split('\n').map(JSON.parse).filter(r=>r.type==='target');assert.equal(targetRecords.at(-1).pid,children[1].pid,'测试源被其他窗口遮挡，不能把其他应用当成测试页');
    assert.equal(initial.canAutoScroll,false,'隔离免费配置不可启动自动滚动');
    assert.equal((await hud.evaluate('window.suira.longCapture.toggleAutoScroll()')).code,'PRO_REQUIRED');
    await until(()=>hud.evaluate('document.getElementById("long-autoscroll").classList.contains("is-pro-only")'));
    assert.equal(await hud.evaluate('document.querySelector(".hud-row").scrollWidth<=document.querySelector(".hud-row").clientWidth'),true);
    assert.equal((await hud.evaluate('window.suira.longCapture.state()')).autoScrolling,false);
    await hud.evaluate("document.querySelector('#long-pause').click();true");
    await until(()=>hud.evaluate(`document.body.classList.contains('is-paused') &&
      document.getElementById('long-pause-label').textContent==='继续' && !document.querySelector('#long-pause').ariaBusy`));
    assert.ok((await hud.evaluate('window.suira.longCapture.state()')).paused);
    await hud.evaluate("document.querySelector('#long-pause').click();true");
    await until(()=>hud.evaluate(`!document.body.classList.contains('is-paused') &&
      document.getElementById('long-pause-label').textContent==='暂停' && !document.querySelector('#long-pause').ariaBusy`));
    assert.equal((await hud.evaluate('window.suira.longCapture.state()')).paused,false);
    await wait(650);await source.evaluate('scrollTo(0,100)');let last;const stitched=await until(async()=>{const s=last=await hud.evaluate('window.suira.longCapture.state()');return s.frames>1?s:null;},'原生采集应在滚动后产生第二段').catch(e=>{console.log('Last state:',JSON.stringify(last));throw e;});assert.ok(stitched.height>initial.height);
    await source.evaluate('scrollTo(0,200)');await wait(900);assert.equal((await hud.evaluate('window.suira.longCapture.state()')).height,stitched.height,'回到已截内容不重复追加');
    await source.evaluate('scrollTo(0,300)');await until(async()=>(await hud.evaluate('window.suira.longCapture.state()')).height>stitched.height,'转向下滚动应继续追加');
    console.log('PASS',entry,'真实入口 → 选区保留/前台交接 → GDI 滚动拼接，尺寸',initial.height,'→',stitched.height);
    await hud.evaluate(`setTimeout(()=>window.suira.longCapture.command('cancel'),40),true`);
    await until(async()=>!(await(await fetch('http://127.0.0.1:'+ap+'/json/list')).json()).some(t=>t.url.endsWith('/long-capture.html')));
  }
  const targets=fs.readFileSync(trace,'utf8').trim().split('\n').map(JSON.parse).filter(r=>r.type==='target');assert.equal(targets.length,2);const enters=fs.readFileSync(trace,'utf8').trim().split('\n').map(JSON.parse).filter(r=>r.type==='enter');assert.equal(enters.length,2);assert.ok(enters.every(r=>r.ok),'Windows 必须实际注册全局回车完成');assert.ok(targets.every(r=>r.pid===children[1].pid),'实际采集源必须是外部测试窗口');
  console.log('PASS 外部带标题栏窗口；后台激活不可用仍可采集；两个入口取消后均关闭原生采集');
})().catch(error=>{console.error(error);for(const name of ['app.js.log','fixture.js.log'])if(fs.existsSync(path.join(tmp,name)))console.error(fs.readFileSync(path.join(tmp,name),'utf8').slice(-1400));process.exitCode=1;}).finally(async()=>{for(const ws of sockets)ws.close();for(const c of children)if(c.exitCode===null)c.kill();await wait(600);try{fs.rmSync(tmp,{recursive:true,force:true});}catch{}});
