'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {EventEmitter}=require('node:events');
const {setTimeout:wait}=require('node:timers/promises');
const {openLibrary,restoreMissing}=require('../lib/library-backup');
const {beginSession,createRecoveryCenter}=require('../lib/recovery-center');
const {watchEnvironment,observeFailures}=require('../lib/desktop-lifecycle');
const {createDesktopUpdate}=require('../lib/desktop-update');
const {generateKey}=require('../lib/crypto-store');
const {checkSamples}=require('../tools/desktop-budget');

async function test(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'suira-recovery-'));
  const key=generateKey(),logs=[];
  const report=(level,event)=>logs.push(event);
  let at=Date.now(),store,center;
  const open=()=>openLibrary(path.join(root,'suira-data.json'),{key});
  const start=()=>createRecoveryCenter({store,key,report,version:'1',now:()=>at});
  try {
    assert.equal((await beginSession(root,report)).interrupted,false);
    store=open();
    const item=store.addItem({kind:'text',text:'synthetic recovery text'});
    center=start();
    await center.start();
    await center.tick();
    assert.equal((await center.status()).points.length,0);
    await center.configure(true);
    await Promise.all([center.tick(),center.tick()]);
    assert.equal((await center.status()).points.length,1);
    for(let i=0;i<9;i++){at+=86400000;await center.tick();}
    const points=(await center.status()).points;
    assert.equal(points.length,7);
    const file=path.join(root,'recovery',points[0].name);
    assert.ok(!(await fs.readFile(file,'utf8')).includes(item.text));
    await fs.writeFile(file,'corrupt');
    await assert.rejects(center.read(points[0].name));
    await assert.rejects(center.read('../suira.db'));
    store.removeItem(item.id);
    await store.save();
    const archive=await center.read(points[1].name);
    assert.equal(await restoreMissing(store,archive),1);
    assert.equal(await restoreMissing(store,archive),0);
    assert.equal(store.getItem(item.id).text,item.text);
    for(let i=0;i<3;i++){at++;await center.beforeUpdate();}
    assert.equal((await center.status()).points.length,9);
    await center.stop();
    await store.dispose();
    const session=await beginSession(root,report);
    assert.equal(session.interrupted,true);
    store=open();
    center=start();
    assert.equal((await center.status()).rolledBack,true);
    assert.equal((await center.status()).enabled,true);
    await center.start();
    await center.configure(false);
    at+=86400000;
    await center.tick();
    assert.equal((await center.status()).points[0].at,at-86400000);
    const engine=new EventEmitter();
    const win={isDestroyed:()=>false,__allowClose:false};
    let prepared=false;
    const updater=createDesktopUpdate({app:{getVersion:()=>'1',isPackaged:true},factory:()=>engine,
      workspaces:new Map([['test',win]]),windows:()=>[win],flush:async()=>{},flushNotes:async()=>{},
      busy:()=>false,calendarPending:async()=>false,recovery:center,report,broadcast(){},setPrepared:value=>prepared=value});
    engine.checkForUpdates=async()=>{throw Object.assign(Error('offline'),{code:'ENETUNREACH'});};
    updater.supported=()=>true;
    assert.equal((await updater.check()).phase,'error');
    engine.checkForUpdates=async()=>engine.emit('update-available',{version:'2'});
    assert.equal((await updater.check()).phase,'available');
    engine.quitAndInstall=()=>{assert.ok(prepared);throw Error('install failed');};
    updater.set({phase:'ready'});
    await updater.install();
    assert.equal(prepared,false);
    assert.equal(win.__allowClose,false);
    assert.equal((await start().status()).rolledBack,false);
    engine.quitAndInstall=()=>engine.emit('error',Error('updater error'));
    await updater.install();
    assert.equal(prepared,false);
    assert.equal(updater.snapshot().phase,'error');

    const powerMonitor=new EventEmitter(),screen=new EventEmitter(),events=[];
    const stop=watchEnvironment({screen,powerMonitor,report,delay:1,
      positionPanel:()=>events.push('panel'),positionIsland:()=>events.push('island'),
      positionPins:()=>events.push('pins'),
      save:()=>events.push('save'),resume:()=>events.push('resume')});
    powerMonitor.emit('suspend');
    screen.emit('display-removed');screen.emit('display-added');screen.emit('display-metrics-changed');
    powerMonitor.emit('resume');
    await wait(15);stop();
    assert.deepEqual(events,['save','resume','panel','island','pins']);
    assert.equal(screen.listenerCount('display-added'),0);
    const app=new EventEmitter(),proc=new EventEmitter();
    observeFailures({app,process:proc,report});
    app.emit('render-process-gone',null,null,{reason:'crashed'});
    proc.emit('uncaughtExceptionMonitor',Error(),'unhandledRejection');
    assert.deepEqual(logs.slice(-2),['render-process-gone','main-rejection']);
    const rows=Array.from({length:61},()=>({mb:60,privateMB:160,processes:3,cpu:0.3,eventLoopMaxMs:111}));
    assert.deepEqual(checkSamples(rows),[]);
    for(const row of rows.slice(-10))row.privateMB+=100;
    assert.ok(checkSamples(rows).includes('private memory growth'));
    await center.stop();
    const commit=store._commitRows;
    store._commitRows=()=>{throw Error('disk full');};
    const failed=store.save();
    await Promise.all([assert.rejects(failed),assert.rejects(store.dispose())]);
    store._commitRows=commit;
    await store.save();
    await store.dispose();
    await session.finish();
    const clean=await beginSession(root,report);
    assert.equal(clean.interrupted,false);
    await clean.finish();
    console.log('PASS recovery, rotation, verification, rollback, retry, environment events and resource budgets');
  } finally {
    await center?.stop();
    await store?.dispose().catch(()=>{});
    assert.equal(path.dirname(root),path.resolve(os.tmpdir()));
    await fs.rm(root,{recursive:true,force:true,maxRetries:3});
  }
}
test().catch(error=>{console.error(error);process.exitCode=1;});
