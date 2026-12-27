'use strict';
// Run with Node. Only the disposable Electron child observes its own IPC and window lifecycle.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {setTimeout: wait} = require('node:timers/promises');
const root = path.resolve(__dirname, '..');
const rounds = Math.max(1, Math.min(15, Math.floor(Number(process.env.SUIRA_LAUNCH_ROUNDS)) || 4));
const repeats = Math.max(1,Math.min(40,Math.floor(Number(process.env.SUIRA_LAUNCH_REPEATS))||4));
const interval = Math.max(20,Math.min(1000,Number(process.env.SUIRA_REOPEN_MS)||150));

async function start() {
  const {spawnSync} = require('node:child_process');
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'suira-latency-'));
  const profile = path.join(tmp, 'profile');
  try {
    const {SuiraStore} = require('../lib/store');
    const store = new SuiraStore(path.join(profile, 'suira-data.json'));
    await store.updateSettings({recordClipboard:false, globalShortcutsEnabled:false, panelGuideSeen:true, selectionEnabled:false});
    require('./search-flow-check').seed(store, store.createTask('交付安排'));
    await store.save();
    const env = {...process.env, SUIRA_PROFILE_FILE:path.join(tmp, 'samples.json')};
    delete env.ELECTRON_RUN_AS_NODE;
    const measurements = [];
    const args = [__filename, '--user-data-dir='+profile];
    if (process.argv.includes('--gpu-raster')) args.push('--enable-gpu-rasterization');
    for (const restart of process.argv.includes('--restart') ? [false,true] : [false]) {
      if(restart) fs.unlinkSync(env.SUIRA_PROFILE_FILE);
      const child = spawnSync(require('./runtime-client').electronForTests(), args,
        {env, cwd:root, encoding:'utf8', timeout:120000 + 2*rounds*(repeats+1)*interval, windowsHide:true});
      if (child.error) throw child.error;
      assert.equal(child.status, 0, (child.stdout+child.stderr).slice(-1800));
      const rows = JSON.parse(fs.readFileSync(env.SUIRA_PROFILE_FILE));
      assert.equal(rows.length, 2 * rounds * (repeats+1));
      measurements.push(...rows.map(row => ({...row, restart})));
      console.log(restart?'restart':'fresh profile',rows[0].name,rows[0].ready+'ms',rows[0].gpu);
      const stats = times => {
        times.sort((a,b)=>a-b);
        const rank = p => times[Math.ceil(times.length*p)-1];
        return [rank(.5), rank(.95), rank(1)].join('/');
      };
      for (const name of ['quick','clipboardBar']) for (const cold of [true,false]) {
        const group = rows.filter(row=>row.name===name && Boolean(row.load)===cold);
        assert.equal(group.length,rounds*(cold?1:repeats));
        for (const row of group) {
          assert.equal(row.lists,cold?1:0,'Only fresh windows should fetch an unchanged list');
          assert.ok(row.updates <= (cold?1:0),'Unexpected update snapshot: '+JSON.stringify(row));
          assert.ok(row.settings <= (cold?1:0),'Unexpected settings reads: '+JSON.stringify(row));
          if(name==='clipboardBar') assert.ok(row.cards>0 && row.cards<=21);
          if(name==='quick' && cold) assert.equal(row.recentContext,true);
        }
        console.log(name, cold?'cold':'warm', group.length, 'median/p95/max (ms)', {
          reveal:stats(group.map(s=>s.reveal)), ready:stats(group.map(s=>s.ready)),
          links:group.reduce((n,s)=>n+s.links,0), longestLink:Math.max(...group.map(s=>s.longestLink||0)),
          lists:group.map(s=>s.lists), times:group.map(s=>s.ready)
        });
      }
    }
    if (process.env.SUIRA_LAUNCH_REPORT) fs.writeFileSync(process.env.SUIRA_LAUNCH_REPORT, JSON.stringify(measurements,null,2)+'\n');
  } finally {
    assert.equal(path.dirname(tmp),path.resolve(require('node:os').tmpdir()));
    assert.match(path.basename(tmp),/^suira-latency-\w+$/);
    fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5,retryDelay:250});
  }
}

function observe() {
  const {app, clipboard, globalShortcut, ipcMain, shell} = require('electron');
  const profile = app.commandLine.getSwitchValue('user-data-dir');
  assert.ok(profile && path.dirname(profile)===path.dirname(process.env.SUIRA_PROFILE_FILE));
  app.setPath('userData',profile);
  clipboard.read=()=>[];
  clipboard.readText=()=>'';
  globalShortcut.register=()=>false;
  let sample, start, target;
  const rows=[];
  // Measure system calls without recording any personal shortcut names or paths.
  const readShortcut=shell.readShortcutLink;
  shell.readShortcutLink=(...args)=>{
    const before=performance.now();
    try { return readShortcut.apply(shell,args); }
    finally {
      if(sample) {
        sample.links++;
        sample.longestLink=Math.max(sample.longestLink||0,Math.round(performance.now()-before));
      }
    }
  };
  const elapsed = () => Math.round(performance.now()-start);
  ipcMain.on('quick:prepared', event => {
    if (sample && target && !target.isDestroyed() && target.webContents===event.sender) sample.prepared=elapsed();
  });
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel,handler) => handle(channel,(event,...args)=>{
    if(sample && channel===sample.show) start=performance.now();
    if(sample && target && !target.isDestroyed() && event.sender===target.webContents) {
      if(channel==='content:list') {
        sample.lists++;
        sample.listAt=elapsed();
        if(sample.name==='quick') sample.recentContext=args[0]?.recentContext===true;
      }
      if(channel==='settings:get') sample.settings++;
      if(channel==='updates:state') sample.updates++;
    }
    const then=performance.now();
    const result=handler(event,...args);
    if(sample && target && !target.isDestroyed() && event.sender===target.webContents) {
      const cost=Math.round(performance.now()-then);
      if(cost>=2) (sample.slowCalls??=[]).push(channel+' '+cost);
    }
    return result;
  });
  app.on('browser-window-created',(_event,win)=>{
    const wc=win.webContents;
    wc.once('did-finish-load',()=>{
      if(wc.getURL().endsWith('/index.html')) run(wc).catch(error=>{console.error(error);app.exit(1);});
    });
    if(!sample) return;
    const first=sample;
    first.created=elapsed();
    win.once('ready-to-show',()=>{first.firstPaint=elapsed();});
    wc.once('did-navigate',()=>{first.navigate=elapsed();});
    wc.once('dom-ready',()=>{first.dom=elapsed();});
    wc.once('did-finish-load',()=>{first.load=elapsed();});
    win.on('show',()=>{
      if(!sample) return;
      target=win;
      sample.reveal=elapsed();
    });
    target=win;
  });
  async function run(main) {
    await wait(Number(process.env.SUIRA_START_DELAY||700));
    let last=performance.now();
    const tick=setInterval(()=>{
      const now=performance.now();
      if(sample) sample.gap=Math.max(sample.gap||0,Math.round(now-last));
      last=now;
    },10);tick.unref();
    for(let round=0;round<rounds;round++) {
      const order=['quick','clipboardBar'];
      if((round%2) !== Number(process.env.SUIRA_BAR_FIRST||0)) order.reverse();
      for(const name of order) {
        const panel=name==='quick';
        for(let n=0;n<=repeats;n++) {
          sample={name,interval,links:0,show:panel?'quick:show':'clipboard-bar:show',lists:0,settings:0,updates:0};
          start=performance.now();
          await main.executeJavaScript('window.suira.'+name+'.show()');
          while(!sample.reveal && elapsed()<5000) await wait(2);
          assert.ok(sample.reveal && target && !target.isDestroyed() && target.isVisible(),name+' show '+JSON.stringify(sample));
          let onHide;
          const interrupted=new Promise((_,reject)=>{
            onHide=()=>reject(Error(name+' lost visibility during measurement. Run with no other interactive windows opening.'));
            target.once('hide',onHide);
          });
          const metrics=await Promise.race([
            target.webContents.executeJavaScript('('+checkFrame.toString()+')('+panel+')'), interrupted
          ]).finally(()=>target.off('hide',onHide));
          sample.ready=elapsed();
          assert.ok(metrics.ok,JSON.stringify({...sample,...metrics}));
          rows.push({...sample,...metrics});
          sample=null;
          if(panel && n===repeats) {
            assert.ok(await target.webContents.executeJavaScript(`
              document.querySelector('#panel-body').click();
              document.activeElement.id !== 'search'
            `),'Blank space must leave action shortcuts available');
          }
          // Do not wait for a promise reply on a renderer which is being hidden and throttled.
          await target.webContents.executeJavaScript('void window.suira.'+name+'.hide();true');
          await wait(interval);
          assert.ok(!target.isVisible());
        }
        // Force the same next-window path without inserting eight seconds between samples.
        target.destroy();
        target=null;
        await wait(250);
      }
    }
    const status=app.getGPUFeatureStatus();
    rows[0].gpu={compositor:status.gpu_compositing, raster:status.rasterization, canvas:status['2d_canvas']};
    fs.writeFileSync(process.env.SUIRA_PROFILE_FILE,JSON.stringify(rows));
    app.exit(0);
  }
  require('../main');
}

async function checkFrame(panel) {
  const rafStart=performance.now(),frames=[];
  const frame=()=>new Promise(resolve=>requestAnimationFrame(()=>{frames.push(Math.round(performance.now()-rafStart));resolve();}));
  const ready=()=>panel?document.querySelectorAll('.key').length===38 && !!document.documentElement.dataset.panelPrepared:
    !!document.querySelector('#bar-track[aria-busy="false"] .bar-card.is-selected');
  await document.fonts.ready;
  let stable=0;
  for(let n=0;n<120 && stable<2;n++) {
    await frame();
    stable=ready()?stable+1:0;
  }
  const nav=performance.getEntriesByType('navigation')[0];
  return {ok:stable>=2 && !document.body.hidden && !document.hidden && document.fonts.check('14px "MiSans VF"'),
    frames, cards:document.querySelectorAll('.bar-card').length,
    domMs:Math.round(nav.domContentLoadedEventEnd), parse:Math.round(nav.domInteractive),
    domHandlers:Math.round(nav.domContentLoadedEventEnd - nav.domContentLoadedEventStart),
    response:Math.round(nav.responseEnd)};
}
if(process.versions.electron) observe();
else start().catch(error=>{console.error(error);process.exitCode=1;});
