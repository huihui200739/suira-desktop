'use strict';

// Measure a release executable without a development entry point or the user's profile.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const { connect } = require('./runtime-client');
const { SuiraStore } = require('../lib/store');
const output = process.env.SUIRA_CHECK_DIST || path.resolve(__dirname, '../dist');
const stage = path.resolve(process.argv[2] || path.join(output,'win-unpacked'));

async function portNumber() {
  const server = net.createServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const port = server.address().port;
  await new Promise(resolve=>server.close(resolve));
  return port;
}

async function sample(exe, profile, env, verifyIdle) {
  const port = await portNumber();
  const clients = [];
  const started = Date.now();
  const child = spawn(exe,['--user-data-dir='+profile,'--remote-debugging-port='+port],{
    env, cwd:path.dirname(exe), windowsHide:true, stdio:'ignore'
  });
  await once(child,'spawn');
  async function until(fn, label) {
    const deadline = Date.now()+20000;
    let last;
    do {
      if (child.exitCode!==null) throw Error('Premature exit '+child.exitCode);
      try { if (await fn()) return; } catch (error) { last=error; }
      await wait(25);
    } while (Date.now()<deadline);
    throw Error('Timed out: '+label,{cause:last});
  }
  async function page(name) {
    let client;
    await until(async()=>client=await connect(port,t=>t.url.endsWith('/'+name+'.html')),name);
    clients.push(client);
    return client;
  }
  const painted = client => client.evaluate(`document.fonts.ready.then(()=>new Promise(done=>
    requestAnimationFrame(()=>requestAnimationFrame(()=>done(document.visibilityState==='visible')))))`);
  try {
    const main = await page('index');
    await until(()=>main.evaluate(`document.visibilityState==='visible' && !!window.WorkspaceUI &&
      document.readyState==='complete' && performance.getEntriesByName('first-contentful-paint').length>0`),'workbench');
    assert.ok(await painted(main));
    const ready = Date.now()-started;
    const firstPaint = Math.round(await main.evaluate("performance.timeOrigin+performance.getEntriesByName('first-contentful-paint')[0].startTime")-started);
    assert.ok(firstPaint>0 && firstPaint<=ready+5);
    const info = await main.evaluate('window.suira.app.info()');
    assert.equal(path.resolve(info.userData),profile);
    assert.equal(info.version,require('../package.json').version);
    const pages = await (await fetch('http://127.0.0.1:'+port+'/json/list')).json();
    assert.ok(!pages.some(t=>/\/(quickpanel|clipboardbar|overlay)\.html/.test(t.url)),'Idle surfaces should be created on demand');
    const panelMs = [];
    let panel;
    for (let n=0;n<4;n++) {
      if (panel) await panel.evaluate(`(() => {
        window.nextShow = new Promise(resolve=>{
          const off=window.suira.quick.onShown(()=>{off(); resolve(true);});
        });
        return true;
      })()`);
      const start=performance.now();
      await main.evaluate('window.suira.quick.show()');
      if (panel) assert.ok(await panel.evaluate('window.nextShow'));
      else panel=await page('quickpanel');
      await until(()=>panel.evaluate(`document.visibilityState==='visible' && !!document.documentElement.dataset.panelPrepared &&
        (window.nextShow || document.hasFocus()) &&
        document.querySelectorAll('.key').length===38 && document.querySelectorAll('.key.is-bound .suira-art svg').length>0`),'panel '+n);
      assert.ok(await painted(panel));
      panelMs.push(Math.round(performance.now()-start));
      assert.ok(await panel.evaluate(`!!window.SuiraPanelIcons && !!document.querySelector('#toolbox svg.fluent-icon') &&
        document.querySelector('.brand-symbol img').naturalWidth>0 &&
        [...document.querySelectorAll('.key.is-bound .key-glyph')].every(el=>!!el.querySelector('svg,img'))`));
      await panel.evaluate('window.suira.quick.hide()');
      // backgroundThrottling is off. Electron may keep the page visible after native hide.
      await wait(150);
    }
    if (verifyIdle) {
      const hiddenAt=performance.now();
      await until(async()=>{
        const list=await (await fetch('http://127.0.0.1:'+port+'/json/list')).json();
        return !list.some(t=>t.url.endsWith('/quickpanel.html'));
      },'idle panel release');
      const released=Math.round(performance.now()-hiddenAt);
      const reopen=performance.now();
      await main.evaluate('window.suira.quick.show()');
      const fresh=await page('quickpanel');
      await until(()=>fresh.evaluate(`!!document.documentElement.dataset.panelPrepared && document.hasFocus()
        && document.querySelectorAll('.key').length===38 && !!document.querySelector('.key.is-bound .suira-art svg')`),'reopen');
      assert.ok(await painted(fresh));
      console.log('PASS idle release and reopen ms',released,Math.round(performance.now()-reopen));
    }
    return {firstPaint,ready,panelFirst:panelMs.shift(),panelRepeat:panelMs};
  } finally {
    for (const client of clients) client.ws.close();
    if (child.exitCode===null) {
      const stopped=once(child,'exit');
      child.kill();
      await stopped;
    }
  }
}

(async()=>{
  assert.ok(fs.existsSync(path.join(stage,'随序.exe')) && fs.existsSync(path.join(stage,'resources','app.asar')),
    'Build the Windows package before measuring startup');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'suira-workspace-'));
  try {
    const profile = path.join(tmp,'profile');
    const env = {...process.env, APPDATA:path.join(tmp,'roaming'), LOCALAPPDATA:path.join(tmp,'local')};
    delete env.ELECTRON_RUN_AS_NODE;
    for (const dir of [profile,env.APPDATA,env.LOCALAPPDATA]) fs.mkdirSync(dir);
    const store = new SuiraStore(path.join(profile,'suira-data.json'));
    await store.updateSettings({globalShortcutsEnabled:false,recordClipboard:false,panelGuideSeen:true});
    const app = path.join(tmp,'app');
    fs.cpSync(stage,app,{recursive:true});
    const runs = [];
    for(let n=0;n<5;n++) {
      const result=await sample(path.join(app,'随序.exe'),profile,env,n===4);
      runs.push(result);
      console.log('Run',n+1,JSON.stringify(result));
      await wait(500);
    }
    const medians={};
    for(const key of Object.keys(runs[0])) {
      const values=runs.flatMap(run=>run[key]).sort((a,b)=>a-b);
      medians[key]=values[Math.floor(values.length/2)];
    }
    console.log('PASS median ms',JSON.stringify(medians));
  } finally {
    assert.equal(path.dirname(path.resolve(tmp)),path.resolve(os.tmpdir()));
    fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5,retryDelay:300});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
