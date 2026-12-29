'use strict';
// Optional integration test. Requires playwright-core with its matching Chromium.
// Only a disposable profile sees the extension. Serve fixture pages locally and
// simulate the grant of optional site access without a browser permission prompt.
const {chromium}=require('playwright-core');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {createBrowserCollector,browserActions}=require('../lib/collect-browser');
const {createQuickCollect}=require('../lib/quick-collect');
const {SuiraStore}=require('../lib/store');
const tmp=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'suira-web-check-'));
const directory=path.join(tmp,'extension');
const store=new SuiraStore(path.join(tmp,'fixture.json'));
store.save=async()=>{};
const qc=createQuickCollect({store,notify(){},changed(){},chooseTask:async()=>'',image:async photo=>
  store.addItem({kind:'image',meta:{bytes:photo.length}})});
const browser=createBrowserCollector({port:0,directory,open:()=>'',actions:browserActions(store,qc),
  collect:(inputs,taskId)=>qc.collect(inputs,{taskId})});
const tweet=id=>`<article data-testid="tweet"><div data-testid="User-Name">作者${id}</div>
  <a href="/user/status/${id}"><time datetime="2026-01-03">昨天</time></a>
  <div data-testid="tweetText">配色笔记${id}<img alt="🎨"></div><div data-testid="quoteTweet"><div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/quoted.png"></div></div>
  <div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/${id}.png"></div>
  <div role="group"><button data-testid="like">喜欢</button></div></article>`;
let ctx;
(async()=>{
  assert.ok((await browser.command('folder')).ok);
  const {port,code}=await browser.command('pair');
  const manifest=path.join(directory,'manifest.json'),client=path.join(directory,'client.js');
  const data=JSON.parse(fs.readFileSync(manifest));
  data.host_permissions.push(...data.optional_host_permissions);
  delete data.optional_host_permissions;
  fs.writeFileSync(manifest,JSON.stringify(data));
  fs.writeFileSync(client,fs.readFileSync(client,'utf8').replace('49378',String(port)));
  ctx=await chromium.launchPersistentContext(path.join(tmp,'profile'),{
    channel:'chromium',headless:true,args:['--disable-extensions-except='+directory,'--load-extension='+directory]
  });
  ctx.setDefaultTimeout(6000);
  const worker=ctx.serviceWorkers()[0]||await ctx.waitForEvent('serviceworker');
  const page=await ctx.newPage();
  await page.goto(new URL('popup.html',worker.url()).href);
  await page.fill('#code',code);
  await page.click('#pair button');
  await page.fill('#query','灵感');
  await page.click('#create');
  await page.waitForFunction(()=>document.querySelector('#target').innerText.includes('灵感'));
  await page.click('#target');
  await page.fill('#query','研究');
  await page.click('#create');
  await page.waitForFunction(()=>document.querySelector('#target').innerText.includes('研究'));
  await page.click('#target');
  await page.locator('#list button').filter({hasText:'灵感'}).click();
  await page.waitForFunction(()=>document.querySelector('#target').innerText.includes('灵感'));
  await page.reload();
  await page.waitForSelector('#target');
  assert.ok(await page.isChecked('#x'));
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64');
  await ctx.route('https://**/*',route=>route.request().url()==='https://x.com/home'?
    route.fulfill({body:tweet(1)+tweet(2),contentType:'text/html; charset=utf-8'}):
    route.fulfill({body:png,contentType:'image/png'}));
  const feed=await ctx.newPage();
  await feed.goto('https://x.com/home');
  await feed.waitForSelector('[data-suira-action]');
  await feed.evaluate(html=>document.body.insertAdjacentHTML('beforeend',html),tweet(3));
  await feed.waitForFunction(()=>document.querySelectorAll('[data-suira-action]').length===3);
  await feed.locator('[data-suira-action]').nth(1).click();
  const task=store.data.tasks.find(t=>t.title==='灵感');
  for(let i=0;!task.itemIds.length&&i<60;i++)await page.waitForTimeout(100);
  const [item]=task.itemIds.map(id=>store.getItem(id));
  assert.equal(item?.text,'配色笔记2🎨');
  assert.equal(item.meta.collectionAuthor,'作者2');
  assert.equal(item.meta.collectionUrl,'https://x.com/user/status/2');
  assert.equal(item.meta.collectionPhotos.length,1);
  assert.ok(store.getItem(item.meta.collectionPhotos[0]).meta.bytes>0);
  await feed.evaluate(()=>document.querySelector('article').insertAdjacentHTML('afterbegin','<b data-testid="tweet-text-show-more-link">展开</b>'));
  await feed.locator('[data-suira-action]').first().click();
  await page.waitForTimeout(400);
  assert.equal(task.itemIds.length,1);
  assert.equal(store.data.tasks.find(t=>t.title==='研究').itemIds.length,0);
  // The popup runs in a background extension page with the feed still active.
  await feed.evaluate(()=>{getSelection().selectAllChildren(document.querySelectorAll('[data-testid="tweetText"]')[2]);});
  await page.reload();
  await page.waitForSelector('#preview');
  assert.equal(await page.getAttribute('#part','aria-pressed'),'true');
  await page.click('#whole');
  assert.ok((await page.inputValue('#body')).includes('配色笔记3'));
  assert.equal(await page.locator('#pictures input').count(),1);
  await page.uncheck('#pictures input');
  await page.fill('#note','用于色彩测试');
  await page.click('#send');
  await page.waitForFunction(()=>document.querySelector('#msg').innerText.includes('已收进'));
  assert.equal(task.itemIds.length,2);
  assert.equal(task.imageCaptions[task.itemIds[1]],'用于色彩测试');
  assert.equal(store.getItem(task.itemIds[1]).meta.collectionPhotos.length,0);
  await page.click('#disconnect');
  await page.waitForSelector('#pair');
  assert.equal((await browser.command('status')).connected,false);
  console.log('PASS 扩展配对、重载、建任务、动态帖子定位、图文并存、折叠拦截、预览与备注、撤销授权');
})().catch(err=>{console.error(err);process.exitCode=1;}).finally(async()=>{
  browser.stop();
  await ctx?.close();
  fs.rmSync(tmp,{recursive:true,force:true,maxRetries:4});
});
