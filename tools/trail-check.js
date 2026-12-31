'use strict';
// Isolated, fictional trace data. Real Electron + real actions, no user clipboard/network.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),net=require('node:net'),assert=require('node:assert/strict'),{spawn}=require('node:child_process');
const {SuiraStore}=require('../lib/store'),{connect}=require('./runtime-client');
const root=path.resolve(__dirname,'..'),version=require('../package.json').version,tmp=fs.mkdtempSync(path.join(os.tmpdir(),'suira-workspace-')),sockets=[];let child;
const wait=ms=>new Promise(r=>setTimeout(r,ms));async function until(fn){let last;for(let n=0;n<150;n++){try{const v=await fn();if(v)return v;}catch(e){last=e;}await wait(40);}throw last||Error('Trace state timed out');}
(async()=>{
 const profile=path.join(tmp,'profile'),store=new SuiraStore(path.join(profile,'suira-data.json'));await store.updateSettings({recordClipboard:false,globalShortcutsEnabled:false,panelGuideSeen:true});const now=Date.now();
 for(const item of [
  {id:'image',kind:'image',title:'界面评审截图',createdAt:now-3600000},
  {id:'ocr',kind:'text',title:'截图文字',text:'让 收 集 更 连 贯\n\n保 留 清 楚 的 内 容 层 次',parentIds:['image'],createdAt:now-3500000},
  {id:'clean',kind:'text',title:'整理后的评审要点',text:'让收集更连贯\n保留清楚的内容层次',parentIds:['ocr'],createdAt:now-3400000},
  {id:'meeting',kind:'text',title:'项目会议记录',text:'周五讨论下一版体验，整理已收集的参考。',createdAt:now-4000000},
  {id:'retry',kind:'text',title:'待整理的笔记',text:'  记下想法  \n\n\n继续下一步  ',createdAt:now-3000000},
  {id:'poster',kind:'image',title:'活动海报',createdAt:now-5000},
  {id:'gone-output',kind:'text',title:'已保留的派生内容',text:'原内容已清理',parentIds:['gone-content'],createdAt:now-4000}
 ])store.addItem(item);
 const add=(id,actionId,inputIds,outputIds,status,ago,duration,error='')=>store.recordExecution({id,actionId,inputIds,outputIds,status,startedAt:now-ago,finishedAt:status==='running'?0:now-ago+duration,error});
 add('ocr1','ocr.local',['image'],['ocr'],'done',3600000,1180);add('clean1','text.clean',['ocr'],['clean'],'done',3500000,82);add('translate1','text.translate',['clean'],[],'failed',3400000,210,'目标语言与原文相同，请换一个目标语言');add('translate2','text.translate',['clean'],[],'failed',3300000,160,'目标语言与原文相同，请换一个目标语言');add('copy1','output.copy',['clean'],[],'done',3200000,31);
 add('meeting-copy','output.copy',['meeting'],[],'done',4200000,28);add('retry1','text.clean',['retry'],[],'failed',3800000,50,'整理暂时未完成，请重试');add('poster-ocr','ocr.local',['poster'],[],'running',1500,0);add('gone','text.clean',['gone-content'],[],'failed',7200000,20,'原内容已被清理');await store.save();
 const server=net.createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;await new Promise(r=>server.close(r));
 const entry=path.join(tmp,'app.js');fs.writeFileSync(entry,`const {app,clipboard,globalShortcut}=require('electron');app.setPath('userData',${JSON.stringify(profile)});app.getVersion=()=>${JSON.stringify(version)};clipboard.read=async()=>[];clipboard.readText=async()=>'';clipboard.writeText=()=>{};globalShortcut.register=()=>true;globalShortcut.unregister=()=>{};globalShortcut.unregisterAll=()=>{};require(${JSON.stringify(path.join(root,'main.js'))});`);
 const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;const fd=fs.openSync(path.join(tmp,'app.log'),'w');child=spawn('C:/suira-electron/electron.exe',[entry,'--remote-debugging-port='+port],{cwd:root,env,windowsHide:true,stdio:['ignore',fd,fd]});fs.closeSync(fd);
 const main=await until(()=>connect(port,t=>t.url.endsWith('/index.html')));sockets.push(main.ws);const ev=main.evaluate;
 await until(()=>ev('Boolean(window.suira)&&document.documentElement.classList.contains("liquid-ui")'));
 await ev('window.__traceErrors=[];addEventListener("error",e=>window.__traceErrors.push(e.message));document.querySelector("[data-page=library]").click();true');
 await until(()=>ev('Boolean(document.querySelector("[data-preview=image]"))'));
 assert.equal(await ev('Boolean(document.querySelector("[data-page=trail],#page-trail"))'),false,'History has no standalone navigation');
 for (const id of ['image','clean','retry','gone-output']) {
   await ev('openPreview('+JSON.stringify(id)+')');
   await until(()=>ev('!document.getElementById("preview").hidden'));
   assert.equal(await ev('Boolean(document.querySelector("#preview-trail, #content-trail, [data-trace-retry]") || window.SuiraTrailView)'),false);
   await ev('document.getElementById("preview-close").click()');
 }
 assert.ok((await ev('window.suira.executions.list(50)')).some(e=>e.id==='retry1'));
 assert.ok((await ev('window.suira.executions.retry("retry1")')).ok);
 assert.equal((await ev('window.suira.content.get("retry")')).text,'  记下想法  \n\n\n继续下一步  ');
 assert.deepEqual(await ev('window.__traceErrors'),[]);
 console.log('PASS no processing history in previews, execution retry preserves original text');
})().catch(e=>{console.error(e);if(fs.existsSync(path.join(tmp,'app.log')))console.error(fs.readFileSync(path.join(tmp,'app.log'),'utf8').slice(-1000));process.exitCode=1;}).finally(async()=>{sockets.forEach(s=>s.close());if(child&&child.exitCode===null){const done=new Promise(r=>child.once('exit',r));child.kill();await done;}await wait(250);if(path.dirname(tmp)!==path.resolve(os.tmpdir()))throw Error('Unsafe test cleanup');fs.rmSync(tmp,{recursive:true,force:true,maxRetries:4,retryDelay:150});});
