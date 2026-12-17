'use strict';
// Exercise the actual Electron main process in a disposable profile. Never collect clipboard/input.
const fs=require('node:fs');
const path=require('node:path');
const {spawn}=require('node:child_process');
const root=path.resolve(__dirname,'..');

if (!process.versions.electron) {
  const {resolveElectronExe}=require('./dev-start');
  const base=path.join(root,'.workbuddy');
  fs.mkdirSync(base,{recursive:true});
  const dir=fs.mkdtempSync(path.join(base,'soak-'));
  const profile=path.join(dir,'profile');
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(profile,'suira-data.json'),JSON.stringify({
    settings:{globalShortcutsEnabled:false,recordClipboard:false,altHoldPeek:false,panelGuideSeen:true},
    items:[{id:'soak',title:'随序稳定性',kind:'text',text:'synthetic',pinned:true,createdAt:Date.now()}]
  }));
  const fd=fs.openSync(path.join(dir,'runtime.log'),'wx');
  const env={...process.env};
  delete env.ELECTRON_RUN_AS_NODE;
  const child=spawn(resolveElectronExe(),[__filename,'--background','--user-data-dir='+profile,
    ...(process.argv.includes('--smoke')?['--smoke']:[])],{cwd:root,env,windowsHide:true,detached:true,stdio:['ignore',fd,fd]});
  fs.closeSync(fd);
  console.log(JSON.stringify({pid:child.pid,dir}));
  if (process.argv.includes('--smoke')) child.once('exit',code=>{
    if(code!==0){process.exitCode=code||1;return;}
    const records=fs.readFileSync(path.join(dir,'samples.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
    const summary=records.at(-1);
    console.log(summary);
    if(!summary.passed)process.exitCode=1;
  });
  else child.unref();
} else {
  const electron=require('electron');
  const {app}=electron;
  const profile=app.commandLine.getSwitchValue('user-data-dir');
  const dir=path.dirname(profile);
  if (path.dirname(dir)!==path.join(root,'.workbuddy') || !/^soak-[a-z0-9]+$/i.test(path.basename(dir)) ||
      path.basename(profile)!=='profile') throw Error('Expected a fresh test profile');
  app.setPath('userData',profile);
  const smoke=process.argv.includes('--smoke');
  const started=Date.now();
  const limit=smoke?17000:86400000;
  const write=state=>fs.appendFileSync(path.join(dir,'samples.jsonl'),JSON.stringify({at:new Date(),...state})+'\n');
  require('../lib/island-wake').IslandPointerProbe.prototype.start=async()=>false;
  const clipboard=require('../lib/clipboard-history');
  const create=clipboard.createClipboardHistory;
  clipboard.createClipboardHistory=deps=>({...create(deps),start:async()=>{}});
  const library=require('../lib/library-backup');
  const open=library.openLibrary;
  let store,completed=false;
  library.openLibrary=(...args)=>(store=open(...args));
  const trayPrototype=electron.Tray.prototype;
  trayPrototype.setToolTip=function(){};
  trayPrototype.setContextMenu=function(){this.destroy();};
  const {monitorEventLoopDelay}=require('node:perf_hooks');
  const delays=monitorEventLoopDelay({resolution:100});
  delays.enable();
  const readings=[];
  let samples=0,peak=0,gaps=0,previous=started;
  const interval=smoke?2000:60000;
  function sample() {
    if (!store || !store.getItem('soak')) throw Error('Fixture unavailable');
    const metrics=app.getAppMetrics();
    const privateMB=Math.round(metrics.reduce((sum,p)=>sum+(p.memory.privateBytes||0),0)/1024);
    const mb=Math.round(metrics.reduce((sum,p)=>sum+p.memory.workingSetSize,0)/1024);
    peak=Math.max(mb,peak);
    if (samples && Date.now()-previous>interval*2.5) gaps++;
    previous=Date.now();
    const eventLoopMaxMs=Math.round(delays.max/1e6);
    delays.reset();
    const reading={samples:++samples,mb,privateMB,peak,gaps,eventLoopMaxMs,processes:metrics.length,byType:metrics.map(p=>[p.type,Math.round(p.memory.workingSetSize/1024)]),
      cpu:metrics.reduce((sum,p)=>sum+Math.max(0,p.cpu.percentCPUUsage),0),displays:electron.screen.getAllDisplays().map(d=>[d.size.width,d.size.height,d.scaleFactor])};
    readings.push(reading);
    write(reading);
  }
  process.on('uncaughtExceptionMonitor',err=>write({failure:err.name,code:err.code}));
  app.on('quit',(_event,code)=>{
    const issues=require('./desktop-budget').checkSamples(readings);
    write({finished:completed,passed:completed && code===0 && !issues.length && samples>=(smoke?3:1440),issues,code,samples,peak,gaps,elapsedMs:Date.now()-started});
  });
  write({started:true,pid:process.pid,limit,interval});
  require('../main');
  app.whenReady().then(()=>{
    const tick=()=>{
      try { sample(); }
      catch(error) {write({failure:error.message});app.exit(1);return;}
      if (Date.now()-started>=limit) {completed=true;app.quit();return;}
      setTimeout(tick,interval);
    };
    if(smoke)setTimeout(()=>write({startupMB:Math.round(app.getAppMetrics().reduce((sum,p)=>sum+p.memory.workingSetSize,0)/1024)}),3000);
    setTimeout(tick,smoke?11000:10000);
  });
}
