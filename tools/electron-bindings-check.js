'use strict';

// Separate Electron profile; real preload, IPC, store and pointer events.
// External launches, OS hotkeys and clipboard capture are stubbed only here;
// the test cannot take over the user's real hotkeys or launch external content.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const net = require('node:net'), assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { connect } = require('./runtime-client');
const root = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-bindings-'));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let child;
const sockets = [];
async function until(fn) {
  for(let n=0;n<100;n++){try{const value=await fn();if(value)return value;}catch{}await wait(100);}
  throw Error('等待独立 Electron 测试实例超时');
}
(async()=>{
  const exe=[process.env.SUIRA_ELECTRON,'C:\\suira-electron\\electron.exe',path.join(os.homedir(),'suira-electron-dist','electron.exe'),path.join(root,'node_modules/electron/dist/electron.exe')].filter(Boolean).find(fs.existsSync);
  assert.ok(exe,'需要 Electron');
  const server=net.createServer();await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=server.address().port;await new Promise(resolve=>server.close(resolve));
  const entry=path.join(tmp,'app.js'),sample=path.join(tmp,'sample.txt'),logFile=path.join(tmp,'result.json');
  const bigFolder=path.join(tmp,'桌面大文件夹'),nestedFolder=path.join(bigFolder,'子目录'),exeNamedFolder=path.join(tmp,'工具包.exe');
  fs.mkdirSync(nestedFolder,{recursive:true});fs.mkdirSync(exeNamedFolder,{recursive:true});
  fs.writeFileSync(path.join(nestedFolder,'leaf.txt'),'nested leaf');
  fs.writeFileSync(sample,'isolated fixture');
  fs.mkdirSync(path.join(tmp,'profile'),{recursive:true});
  fs.writeFileSync(path.join(tmp,'profile','suira-data.json'),JSON.stringify({version:1,items:[],tasks:[],executions:[],panelBindings:{C:{type:'file',target:sample,name:'旧文件'}},settings:{shortcutCapture:'Alt+C',shortcutClipboardBar:'Alt+V'}}));
  fs.writeFileSync(entry,`const {app,clipboard,shell,dialog,ipcMain,globalShortcut}=require('electron');
    app.setPath('userData',${JSON.stringify(path.join(tmp,'profile'))});
    clipboard.read=async()=>[];clipboard.readText=async()=>'';
    const registered=new Map();globalShortcut.register=(key,handler)=>{if(key==='Alt+Y')return false;registered.set(key,handler);return true;};globalShortcut.unregister=key=>registered.delete(key);globalShortcut.unregisterAll=()=>registered.clear();globalShortcut.isRegistered=key=>registered.has(key);
    const evidence={opens:[],pickerParents:[],pickerOptions:[]};const save=()=>require('fs').writeFileSync(${JSON.stringify(logFile)},JSON.stringify(evidence));
    shell.openPath=async target=>{evidence.opens.push(target);save();return '';};
    let pickStep=0;
    dialog.showOpenDialog=async(parent,options)=>{
      evidence.pickerParents.push(Boolean(parent&&!parent.isDestroyed()&&parent.getTitle().includes('动作面板')));
      evidence.pickerOptions.push({title:options?.title,buttonLabel:options?.buttonLabel,properties:options?.properties,hasFilters:Object.prototype.hasOwnProperty.call(options||{},'filters')});
      save();
      pickStep+=1;
      await new Promise(resolve=>setTimeout(resolve,80));
      if(options?.properties?.includes('openDirectory')){
        return {canceled:false,filePaths:[pickStep===2?${JSON.stringify(bigFolder)}:${JSON.stringify(sample)}]};
      }
      return {canceled:true,filePaths:[]};
    };
    require(${JSON.stringify(path.join(root,'main.js'))});`);
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
  const log=fs.openSync(path.join(tmp,'app.log'),'w');
  child=spawn(exe,[entry,`--remote-debugging-port=${port}`],{env,windowsHide:true,stdio:['ignore',log,log]});fs.closeSync(log);
  async function client(suffix){const c=await until(()=>connect(port,t=>t.url.endsWith(suffix)));sockets.push(c.ws);await until(()=>c.evaluate('Boolean(window.suira?.panel?.state)'));return c;}
  const main=await client('/index.html');
  const initial=await main.evaluate('window.suira.panel.state()');
  assert.equal(initial.keys.find(k=>k.key==='C').actionId,'capture');
  assert.equal(initial.keys.find(k=>k.key==='V').actionId,'clipboard');
  assert.equal(initial.keys.find(k=>k.key==='X').actionId,'text-clean');
  assert.equal(initial.keys.find(k=>k.key==='Z').label,'旧文件');
  console.log('PASS  旧 Z/X/V 数据迁移到 C/V/X，目标键的自定义文件保留');
  await main.evaluate('window.suira.quick.show()');
  const panel=await client('/quickpanel.html');
  await until(()=>panel.evaluate(`document.querySelectorAll('.key').length===38`));await wait(200);
  await main.evaluate('window.suira.quick.show()');
  await until(()=>panel.evaluate('!document.hidden&&document.hasFocus()'));
  await panel.evaluate(`window.__inputTrace=[];for(const t of ['pointerdown','pointermove','pointerup','pointercancel','lostpointercapture'])document.addEventListener(t,e=>window.__inputTrace.push([t,e.target.closest?.('[data-key]')?.dataset.key,e.clientX,e.clientY]));window.addEventListener('error',e=>window.__inputTrace.push(['error',e.message]));true`);
  assert.equal(await panel.evaluate(`typeof window.suira.panel.moveBinding`),'function');
  const keyPoint=char=>panel.evaluate(`(()=>{const e=[...document.querySelectorAll('.key')].find(b=>b.dataset.key===${JSON.stringify(char)});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
  const from=await keyPoint('C'),to=await keyPoint('R');
  await panel.send('Input.dispatchMouseEvent',{type:'mouseMoved',...from});
  await panel.send('Input.dispatchMouseEvent',{type:'mousePressed',...from,button:'left',buttons:1,clickCount:1});
  for(let n=1;n<=5;n++)await panel.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:from.x+(to.x-from.x)*n/5,y:from.y+(to.y-from.y)*n/5,button:'left',buttons:1});
  await panel.send('Input.dispatchMouseEvent',{type:'mouseReleased',...to,button:'left',buttons:0,clickCount:1});
  await wait(200);
  if(!await panel.evaluate(`document.querySelector('[data-key="R"]').dataset.action==='capture'`))console.log('INPUT-DIAGNOSTICS',await panel.evaluate(`({trace:window.__inputTrace,hidden:document.hidden,focus:document.hasFocus(),toast:document.getElementById('toast').textContent,drag:document.getElementById('panel').className})`));
  await until(()=>panel.evaluate(`document.querySelector('[data-key="R"]').dataset.action==='capture'`));
  const layout=await panel.evaluate('window.suira.panel.state()');
  assert.equal(layout.keys.find(k=>k.key==='C').state,'unbound');
  assert.equal(layout.keys.find(k=>k.key==='R').actionId,'capture');
  assert.equal((await main.evaluate('window.suira.shortcuts.get()')).bindings.capture,'Alt+R');
  const collision=await panel.evaluate(`window.suira.panel.moveBinding({fromKey:'R',toKey:'Y'})`);
  assert.equal(collision.ok,false);
  assert.equal((await main.evaluate('window.suira.shortcuts.get()')).bindings.capture,'Alt+R');
  assert.equal((await panel.evaluate('window.suira.panel.state()')).keys.find(k=>k.key==='R').actionId,'capture');
  const blocked=await panel.evaluate(`window.suira.panel.moveBinding({fromKey:'R',toKey:'X'})`);
  assert.equal(blocked.ok,false);
  const bound=await panel.evaluate(`window.suira.panel.setBinding({key:'Q',binding:{type:'file',target:${JSON.stringify(sample)},name:'示例文件'}})`);
  assert.equal(bound.ok,true);
  const moved=await panel.evaluate(`window.suira.panel.moveBinding({fromKey:'Q',toKey:'E'})`);
  assert.equal(moved.ok,true);
  const opened=await panel.evaluate(`window.suira.panel.run('binding:E')`);
  assert.equal(opened.ok,true);
  assert.deepEqual(JSON.parse(fs.readFileSync(logFile,'utf8')).opens,[sample]);
  await main.evaluate('window.suira.quick.show()');await wait(100);
  const picked=await panel.evaluate(`window.suira.panel.pickPath({type:'file'})`);
  assert.equal(picked.canceled,true);
  const badPick=await panel.evaluate(`window.suira.panel.pickPath({type:{bad:true}})`);
  assert.equal(badPick.ok,false);
  const [pickedFolder,concurrentPick]=await panel.evaluate(`Promise.all([window.suira.panel.pickPath({type:'folder',defaultPath:${JSON.stringify(tmp)}}),window.suira.panel.pickPath({type:'folder'})])`);
  assert.equal(pickedFolder.ok,true);
  assert.equal(pickedFolder.path,path.resolve(bigFolder));
  assert.equal(concurrentPick.ok,false);
  assert.match(concurrentPick.error,/请先完成/);
  const pickedInvalidFolder=await panel.evaluate(`window.suira.panel.pickPath({type:'folder'})`);
  assert.equal(pickedInvalidFolder.ok,false);
  assert.match(pickedInvalidFolder.error,/文件夹/);
  const listed=await panel.evaluate(`window.suira.panel.listFolders({dirPath:${JSON.stringify(tmp)}})`);
  assert.equal(listed.ok,true);
  assert.ok(listed.folders.some(item=>item.name==='桌面大文件夹'&&item.path===path.resolve(bigFolder)));
  assert.equal(listed.folders.some(item=>item.name==='sample.txt'),false);
  const resolved=await panel.evaluate(`window.suira.panel.resolveFolder(${JSON.stringify(`"${bigFolder}"`)})`);
  assert.equal(resolved.ok,true);
  assert.equal(resolved.path,path.resolve(bigFolder));
  const rejectedFileAsFolder=await panel.evaluate(`window.suira.panel.setBinding({key:'W',binding:{type:'folder',target:${JSON.stringify(sample)}}})`);
  assert.equal(rejectedFileAsFolder.ok,false);
  assert.match(rejectedFileAsFolder.error,/文件夹/);
  const bindFolder=await panel.evaluate(`window.suira.panel.setBinding({key:'W',binding:{type:'folder',target:${JSON.stringify(exeNamedFolder)}}})`);
  assert.equal(bindFolder.ok,true);
  const openFolder=await panel.evaluate(`window.suira.panel.run('binding:W')`);
  assert.equal(openFolder.ok,true);
  fs.rmSync(exeNamedFolder,{recursive:true,force:true});
  fs.writeFileSync(exeNamedFolder,'replaced by file');
  const replacedRun=await panel.evaluate(`window.suira.panel.run('binding:W')`);
  assert.equal(replacedRun.ok,false);
  assert.match(replacedRun.error,/文件夹/);
  const finalEvidence=JSON.parse(fs.readFileSync(logFile,'utf8'));
  assert.deepEqual(finalEvidence.pickerParents,[true,true,true]);
  assert.deepEqual(finalEvidence.pickerOptions[1].properties,['openDirectory']);
  assert.equal(finalEvidence.pickerOptions[1].buttonLabel,'绑定此文件夹');
  assert.equal(finalEvidence.pickerOptions[1].hasFilters,false);
  assert.deepEqual(finalEvidence.opens,[sample,exeNamedFolder]);
  console.log('PASS  真实 Electron 左键移动、preload / IPC、新键模型、占位保护、大文件夹直接绑定/浏览/弹窗校验及执行');

  // Recreate the process, with the same isolated profile, to verify persistence.
  for(const ws of sockets)ws.close();sockets.length=0;
  child.kill();await new Promise(resolve=>child.once('exit',resolve));
  const secondLog=fs.openSync(path.join(tmp,'reopened.log'),'w');
  child=spawn(exe,[entry,`--remote-debugging-port=${port}`],{env,windowsHide:true,stdio:['ignore',secondLog,secondLog]});fs.closeSync(secondLog);
  const reopened=await client('/index.html');
  const persisted=await until(()=>reopened.evaluate('window.suira.panel.state()'));
  assert.equal(persisted.keys.find(k=>k.key==='C').state,'unbound');
  assert.equal(persisted.keys.find(k=>k.key==='R').actionId,'capture');
  assert.equal(persisted.keys.find(k=>k.key==='Q').state,'unbound');
  assert.equal(persisted.keys.find(k=>k.key==='E').label,'示例文件');
  console.log('PASS  重启独立进程后，内置动作和自定义绑定的新旧键位全部保留');
  assert.equal((await reopened.evaluate('window.suira.shortcuts.get()')).bindings.capture,'Alt+R');
  assert.equal((await reopened.evaluate(`window.suira.shortcuts.set({name:'clipboardBar',accelerator:'Control+K'})`)).ok,true);
  assert.equal((await reopened.evaluate('window.suira.panel.state()')).keys.find(k=>k.key==='K').actionId,'clipboard');
  assert.equal((await reopened.evaluate(`window.suira.shortcuts.restoreDefault({name:'clipboardBar'})`)).ok,true);
  assert.equal((await reopened.evaluate(`window.suira.shortcuts.set({name:'capture',accelerator:'Alt+V'})`)).ok,true);
  const swapped=await reopened.evaluate('window.suira.shortcuts.get()');
  assert.equal(swapped.bindings.capture,'Alt+V');assert.equal(swapped.bindings.clipboardBar,'Alt+R');
  const swappedPanel=await reopened.evaluate('window.suira.panel.state()');
  assert.equal(swappedPanel.keys.find(k=>k.key==='V').actionId,'capture');assert.equal(swappedPanel.keys.find(k=>k.key==='R').actionId,'clipboard');
  assert.equal((await reopened.evaluate(`window.suira.shortcuts.restoreDefault()`)).ok,true);
  const defaults=await reopened.evaluate('window.suira.panel.state()');
  assert.equal(defaults.keys.find(k=>k.key==='C').actionId,'capture');assert.equal(defaults.keys.find(k=>k.key==='V').actionId,'clipboard');
  const rejectedDirect=await reopened.evaluate(`window.suira.settings.update({shortcutCapture:'Alt+K'})`);
  assert.equal(rejectedDirect.ok,false);
  assert.equal((await reopened.evaluate('window.suira.shortcuts.get()')).bindings.capture,'Alt+C');
  assert.equal((await reopened.evaluate(`window.suira.shortcuts.set({name:'capture',accelerator:'Alt+F'})`)).ok,true);
  assert.equal((await reopened.evaluate('window.suira.panel.state()')).keys.find(k=>k.key==='F').actionId,'capture');
  assert.equal((await reopened.evaluate(`window.suira.shortcuts.restoreDefault({name:'capture'})`)).ok,true);
  assert.equal((await reopened.evaluate(`window.suira.shortcuts.clear({name:'capture'})`)).ok,true);
  assert.equal((await reopened.evaluate(`window.suira.shortcuts.set({name:'clipboardBar',accelerator:'Alt+2'})`)).ok,true);
  console.log('PASS  改键、C/V 批量交换、单项与全部恢复默认、清除组合键均与面板同步');
  for(const ws of sockets)ws.close();sockets.length=0;
  child.kill();await new Promise(resolve=>child.once('exit',resolve));
  const thirdLog=fs.openSync(path.join(tmp,'third.log'),'w');
  child=spawn(exe,[entry,`--remote-debugging-port=${port}`],{env,windowsHide:true,stdio:['ignore',thirdLog,thirdLog]});fs.closeSync(thirdLog);
  const again=await client('/index.html');
  const actual=await until(()=>again.evaluate('window.suira.shortcuts.get()'));
  assert.equal(actual.bindings.capture||'','');assert.equal(actual.status.capture.cleared,true);
  assert.equal(actual.bindings.clipboardBar,'Alt+2');
  assert.equal((await again.evaluate('window.suira.panel.state()')).keys.find(k=>k.key==='2').actionId,'clipboard');
  console.log('PASS  再次重启后剪贴板保留 Alt+2，已清除的截图组合键不复活');
  const duplicateLog=fs.openSync(path.join(tmp,'duplicate.log'),'w');
  const duplicate=spawn(exe,[entry],{env,windowsHide:true,stdio:['ignore',duplicateLog,duplicateLog]});fs.closeSync(duplicateLog);
  let exitCode;
  try { exitCode=await Promise.race([new Promise(resolve=>duplicate.once('exit',resolve)),wait(4000).then(()=>null)]); }
  finally { if(duplicate.exitCode===null)duplicate.kill(); }
  assert.equal(exitCode,0,'重复启动应在 ready 前正常退出，不能弹出主进程错误');
  console.log('PASS  重复启动正常交回主实例，不再调用未就绪的快捷键服务');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{
  for(const ws of sockets)ws.close();
  if(child&&child.exitCode===null){const exited=new Promise(resolve=>child.once('exit',resolve));child.kill();await exited;}
  await wait(300);
  try{fs.rmSync(tmp,{recursive:true,force:true});}catch{}
});
