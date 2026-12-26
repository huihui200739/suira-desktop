'use strict';
// Real product pages, disposable encrypted profile and synthetic test backing only.
// No desktop image or user data is captured. Screenshots demonstrate CSS contrast,
// not DWM background composition (covered by native-glass-live-check.js).
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),net=require('node:net'),assert=require('node:assert/strict'),{spawn}=require('node:child_process');
const {connect}=require('./runtime-client'),{SuiraStore}=require('../lib/store');
const root=path.resolve(__dirname,'..'),version=require('../package.json').version;
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'suira-workspace-')),sockets=[];
let child;const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){let last;for(let i=0;i<160;i++){try{const v=await fn();if(v)return v;}catch(e){last=e;}await wait(80);}throw last||Error('Glass controls not ready');}
const parse=s=>{
 const srgb=s.match(/^color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)$/);
 if(srgb)return [...srgb.slice(1,4).map(n=>Number(n)*255),Number(srgb[4]??1)];
 const m=s.match(/rgba?\(([^)]+)\)/);assert.ok(m,'Expected computed RGB: '+s);const a=m[1].split(',').map(Number);return [...a.slice(0,3),a[3]??1];};
const blend=(front,back)=>[...front.slice(0,3).map((v,i)=>v*front[3]+back[i]*(1-front[3])),1];
const luminance=c=>c.slice(0,3).map(v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4;}).reduce((n,v,i)=>n+v*[.2126,.7152,.0722][i],0);
const contrast=(a,b)=>{const x=luminance(a),y=luminance(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);};
(async()=>{
 const profile=path.join(tmp,'profile'),store=new SuiraStore(path.join(profile,'suira-data.json'));
 await store.updateSettings({recordClipboard:false,globalShortcutsEnabled:false,panelGuideSeen:true,panelMaterial:'clear'});
 const item=store.addItem({kind:'text',title:'周末拍摄清单',text:'相机、电池、路线图\n出发前检查天气',source:{type:'user'}});await store.save();
 const server=net.createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;await new Promise(r=>server.close(r));
 const entry=path.join(tmp,'app.js');fs.writeFileSync(entry,`const {app,clipboard,globalShortcut}=require('electron');app.setPath('userData',${JSON.stringify(profile)});app.getVersion=()=>${JSON.stringify(version)};clipboard.read=async()=>[];clipboard.readText=async()=>'';globalShortcut.register=()=>true;globalShortcut.unregister=()=>{};globalShortcut.unregisterAll=()=>{};require(${JSON.stringify(path.join(root,'main.js'))});`);
 const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;const log=fs.openSync(path.join(tmp,'app.log'),'w');child=spawn('C:\\suira-electron\\electron.exe',[entry,'--remote-debugging-port='+port],{cwd:root,env,windowsHide:true,stdio:['ignore',log,log]});fs.closeSync(log);
 const page=async suffix=>{const c=await until(()=>connect(port,t=>t.url.includes(suffix)));sockets.push(c.ws);await until(()=>c.evaluate(suffix==='/notes.html' ? 'Boolean(window.suira && document.body)' : 'Boolean(window.suira && document.documentElement?.dataset.glassBackend)'));return c;};
 const main=await page('/index.html');await until(()=>main.evaluate('Boolean(window.WorkspaceUI)'));
 const proof={version,syntheticBacking:true,userDataCaptured:false,checks:[],contrast:[]};
 const style=async(c,selector)=>c.evaluate(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});if(!n)throw Error('Missing '+${JSON.stringify(selector)});const s=getComputedStyle(n);return {background:s.backgroundColor,image:s.backgroundImage,color:s.color,border:s.borderColor,shadow:s.boxShadow,display:s.display};})()`);
 const prepare=async(c,theme)=>{await c.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme}]});await c.send('Emulation.setDeviceMetricsOverride',{width:1360,height:900,deviceScaleFactor:1,mobile:false});await c.evaluate(`document.body.style.setProperty('background',${JSON.stringify(theme==='light'?'#000':'#fff')},'important');true`);await wait(100);
  // Background Electron windows can pause CSS transitions between the two themes.
  await c.evaluate('document.getAnimations().filter(a=>a instanceof CSSTransition).forEach(a=>a.finish());true');
 };
 const shot=async(c,name)=>{if(process.argv.includes('--no-shots'))return;const s=await c.send('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(root,'docs/product',`glass-controls-${version}-${name}.png`),Buffer.from(s.data,'base64'));};
 await prepare(main,'light');
 assert.equal((await style(main,'#task-detail')).image,'none','Empty task view has no giant white plate');
 assert.equal((await style(main,'#shelf-first')).display,'none','One primary task creation action');
 assert.equal(parse((await style(main,'.titlebar')).background)[3],1,'Workbench navigation has a stable matte backing');
 await shot(main,'workbench');
 const secondary=(await style(main,'#shelf-import')).image;
 assert.equal(secondary,'none','Workbench actions use the shared paper surface');
 const task=await main.evaluate('window.suira.tasks.create("周末拍摄").then(r=>r.task)');
 await main.evaluate(`window.suira.tasks.addItem({taskId:${JSON.stringify(task.id)},itemId:${JSON.stringify(item.id)}})`);
 await main.evaluate('document.querySelector("[data-page=library]").click();true');
 await until(()=>main.evaluate('Boolean(document.querySelector(".shelf-card-actions button"))'));
 assert.equal((await style(main,'.shelf-card-actions button')).image,secondary,'Actual content-card actions match the shared control surface');
 assert.equal((await style(main,'.chip:not(.is-active)')).image,secondary);
 const active=await style(main,'.chip.is-active');assert.notEqual(active.background,active.color,'Selected filters retain readable ink');
 for(const selector of ['.number-input','.shortcut-input','[data-glass-setting]'])assert.equal((await style(main,selector)).image,secondary,selector+' uses shared material');
 proof.checks.push('Empty workbench hierarchy','Title bar backing','Task content actions','Library filters','Settings fields');
 await main.evaluate('window.suira.workspace.open("markdown")');const md=await page('tool=markdown');await until(()=>md.evaluate('Boolean(document.querySelector("#welcome-open"))'));
 for(const theme of ['light','dark']){
  await prepare(md,theme);
  const primary=await style(md,'#welcome-open');
  assert.ok(contrast(parse(primary.color),parse(primary.background)) >= 4.5, theme+' readable welcome action '+primary.color+' on '+primary.background);
  // Composite the minimum tint over the least favourable desktop for each theme.
  const floor=await style(md,'#md-empty'),scene=await style(md,'.glass-scene');
  const desktop=theme==='light'?[0,0,0,1]:[255,255,255,1];
  const back=blend(parse(floor.background),blend(parse(scene.background),desktop));
  for(const selector of ['.md-start-intro h1','.md-start-intro p','#md-paste']){
   const s=await style(md,selector),ratio=contrast(parse(s.color),back);assert.ok(ratio>=4.5,theme+' '+selector+' contrast '+ratio.toFixed(2));proof.contrast.push({theme,selector,ratio:+ratio.toFixed(2)});
  }
  assert.equal((await style(md,'#md-paste')).shadow,'none','Text action has no clipped button edge');
  assert.equal(await md.evaluate('getComputedStyle(document.querySelector("#md-paste")).borderTopWidth'),'0px');
  await md.send('Emulation.setFocusEmulationEnabled',{enabled:true});
  await md.evaluate('document.getElementById("welcome-new").focus();true');
  for(const type of ['keyDown','keyUp']) await md.send('Input.dispatchKeyEvent',{type,key:'Tab',code:'Tab',windowsVirtualKeyCode:9,modifiers:8});
  assert.equal(await md.evaluate('document.activeElement.id'),'welcome-open');
  assert.equal(await md.evaluate('getComputedStyle(document.activeElement).outlineStyle'),'solid','Keyboard focus remains visible');
  await shot(md,'markdown-'+theme);
 }
 await main.evaluate('window.suira.workspace.open("calendar")');const calendar=await page('tool=calendar');await until(()=>calendar.evaluate('Boolean(document.querySelector("#cd-add-ev-btn"))'));
 await prepare(calendar,'light');const add=await style(calendar,'#cd-add-ev-btn');
 assert.ok(contrast(parse(add.color),parse(add.background))>=4.5,'Readable event action');
 const selected=await style(calendar,'.cd-seg-btn.is-active');
 assert.notEqual(selected.color,(await style(calendar,'.cd-seg-btn:not(.is-active)')).color,'Selected calendar tab has a distinct accent');
 proof.checks.push('Markdown primary/secondary/text actions','Light-on-dark and dark-on-light reading contrast','Keyboard focus','Calendar add and segmented actions');
 await main.evaluate('window.suira.clipboardBar.show()');const clipboard=await page('/clipboardbar.html');
 await main.evaluate('window.suira.notes.create()');const note=await page('/notes.html');
 for(const c of [main,md,calendar,clipboard,note])assert.equal(await c.evaluate('document.querySelectorAll(".glass-scene > *").length'),0,'Live background contains no image');
 proof.checks.push('Five reading/collection windows have no static background');
 if(!process.argv.includes('--no-shots'))fs.writeFileSync(path.join(root,'docs',`glass-controls-${version}.json`),JSON.stringify(proof,null,2)+'\n');
 console.log('PASS shared glass controls and reading contrast',JSON.stringify(proof));
})().catch(e=>{console.error(e);if(fs.existsSync(path.join(tmp,'app.log')))console.error(fs.readFileSync(path.join(tmp,'app.log'),'utf8').slice(-1000));process.exitCode=1;}).finally(async()=>{sockets.forEach(s=>s.close());if(child&&child.exitCode===null){const done=new Promise(r=>child.once('exit',r));child.kill();await done;}await wait(250);if(path.dirname(path.resolve(tmp))!==path.resolve(os.tmpdir()))throw Error('Unsafe cleanup');fs.rmSync(tmp,{recursive:true,force:true,maxRetries:4,retryDelay:200});});
