'use strict';
// Exercise an unpacked update in an isolated profile without touching a real installation.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright-core');
const {createBrowserCollector} = require('../lib/collect-browser');
const current = require('../lib/collector-extension/manifest.json');
const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'suira-update-check-'));
const directory = path.join(tmp,'extension');
const manifest = path.join(directory,'manifest.json');
const collector = createBrowserCollector({directory,open:()=>''});
const channel = process.argv.includes('--edge') ? 'msedge' : 'chromium';
let ctx;
(async()=>{
  assert.ok((await collector.command('folder')).ok);
  // Simulate a user who previously granted optional X access.
  const enabled={...current,host_permissions:[...current.host_permissions,'https://x.com/*','https://twitter.com/*']};
  const previous = {...enabled,version:'1.0.0'};
  fs.writeFileSync(manifest,JSON.stringify(previous));
  // This fixture must never connect to a running copy of Suira.
  const client=path.join(directory,'client.js');
  function isolate(){
    fs.writeFileSync(client,fs.readFileSync(client,'utf8').replace('49378','1'));
  }
  isolate();
  ctx = await chromium.launchPersistentContext(path.join(tmp,'profile'),{
    channel,headless:channel==='chromium',args:['--window-position=-3000,-3000',
      '--disable-extensions-except='+directory,'--load-extension='+directory]
  });
  ctx.setDefaultTimeout(9000);
  const worker=ctx.serviceWorkers()[0]||await ctx.waitForEvent('serviceworker');
  // Chromium disables unpacked extensions on reload unless the test
  // profile has developer mode enabled, just like a real manual install.
  if(channel==='chromium'){
    const manager=await ctx.newPage();
    await manager.goto('chrome://extensions/');
    const devMode=manager.locator('extensions-toolbar #devMode');
    if(await devMode.getAttribute('aria-pressed')!=='true')await devMode.click();
    await manager.close();
  }
  const popup=new URL('popup.html',worker.url()).href;
  await worker.evaluate(()=>chrome.storage.local.set({token:'test-pairing'}));
  const page=await ctx.newPage();
  await page.goto(popup);
  const tab=await ctx.newPage();
  await tab.route('https://x.com/**',route=>route.fulfill({contentType:'text/html',
    body:'<article data-testid="tweet"><div data-testid="User-Name">作者</div>'+
      '<a href="/user/status/123"><time datetime="2026-01-03">昨天</time></a>'+
      '<div data-testid="tweetText">配色笔记</div><div role="group"><button data-testid="like">喜欢</button></div></article>'}));
  await tab.goto('https://x.com/user/status/123');
  await tab.waitForSelector('[data-suira-action]');
  await tab.evaluate(()=>document.querySelector('[data-suira-action]').dataset.old='1');
  const result=await collector.command('restore');
  fs.writeFileSync(manifest,JSON.stringify(enabled));
  isolate();
  assert.equal(result.extensionVersion,current.version);
  assert.equal(await worker.evaluate(()=>chrome.runtime.getManifest().version),previous.version);
  await worker.evaluate(()=>checkLocalUpdate());
  assert.equal(await page.evaluate(()=>chrome.runtime.getManifest().version),previous.version);
  await page.close();
  await worker.evaluate(()=>duringCollection(checkLocalUpdate));
  assert.equal(await worker.evaluate(()=>chrome.runtime.getManifest().version),previous.version);
  const nextWorker=ctx.waitForEvent('serviceworker');
  await worker.evaluate(()=>chrome.alarms.create('suira-local-version',{when:Date.now()+250}));
  const updated=await nextWorker;
  assert.equal(updated.url(),worker.url());
  assert.equal(await updated.evaluate(()=>chrome.runtime.getManifest().version),current.version);
  assert.equal(await updated.evaluate(async()=>(await chrome.storage.local.get('token')).token),'test-pairing');
  await tab.waitForSelector('[data-suira-action]:not([data-old])');
  assert.equal(await tab.locator('[data-suira-action]').count(),1);
  console.log('PASS',channel,'X action restored in place','idle local upgrade, protected popup and collection, unchanged ID and pairing');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{
  collector.stop();
  await ctx?.close();
  fs.rmSync(tmp,{recursive:true,force:true,maxRetries:4,retryDelay:300});
});
