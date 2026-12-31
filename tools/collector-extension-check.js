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
  store.data.items.find(i=>i.kind==='image'&&i.meta.bytes===photo.length)||store.addItem({kind:'image',meta:{bytes:photo.length}})});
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
  for(const icons of [data.icons,data.action.default_icon]){
    for(const size of [16,20,24,32,48]){
      assert.equal(icons[size],data.icons[size]);
      assert.ok(icons[size]);
    }
    for(const [size,file] of Object.entries(icons)){
      const png=fs.readFileSync(path.join(directory,file));
      assert.equal(png.readUInt32BE(16),Number(size));
      assert.equal(png.readUInt32BE(20),Number(size));
    }
  }
  data.host_permissions.push('https://example.org/*',...data.optional_host_permissions.filter(o=>o!=='https://*/*'));
  delete data.optional_host_permissions;
  fs.writeFileSync(manifest,JSON.stringify(data));
  fs.writeFileSync(client,fs.readFileSync(client,'utf8').replace('49378',String(port)));
  ctx=await chromium.launchPersistentContext(path.join(tmp,'profile'),{
    channel:'chromium',headless:true,executablePath:process.env.SUIRA_TEST_CHROMIUM,
    deviceScaleFactor:process.env.SUIRA_EXTENSION_SHOTS?2:1,args:['--disable-extensions-except='+directory,'--load-extension='+directory]
  });
  ctx.setDefaultTimeout(6000);
  const worker=ctx.serviceWorkers()[0]||await ctx.waitForEvent('serviceworker');
  const page=await ctx.newPage();
  await page.goto(new URL('popup.html',worker.url()).href);
  await page.fill('#code',code);
  await page.click('#pair button');
  await page.fill('#query','江南短片');
  await page.click('#create');
  await page.waitForFunction(()=>document.querySelector('#target').innerText.includes('江南短片'));
  await page.click('#target');
  await page.fill('#query','研究');
  await page.click('#create');
  await page.waitForFunction(()=>document.querySelector('#target').innerText.includes('研究'));
  await page.click('#target');
  await page.locator('#list button').filter({hasText:'江南短片'}).click();
  await page.waitForFunction(()=>document.querySelector('#target').innerText.includes('江南短片'));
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
  const task=store.data.tasks.find(t=>t.title==='江南短片');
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
  // A translated detail view with no tweet test IDs, outside a clickable
  // wrapper. A taller reply is visible beneath the original.
  const translated='清晨六点一刻，第一艘船穿过薄雾。';
  const status='https://x.com/fieldnotes/status/112233';
  const markup=`<div role="link"><div role="article" id="post">
    <a href="/fieldnotes">山野手记</a><span>翻译自 英语</span>
    <div lang="en" hidden>Hidden original</div><div lang="zh">${translated}<br><br>远山还没醒，江面上先有了光。</div>
    <a href="/fieldnotes/status/112233/photo/1"><img width="190" height="100" src="https://pbs.twimg.com/media/palette.png"></a>
    <a href="/fieldnotes/status/112233"><time datetime="2026-12-29T13:35:00Z">今天</time></a>
    <div style="display:flex;max-width:540px;justify-content:space-between">
      <button aria-label="26 条回复">回复</button><button>转帖</button><button>喜欢</button><button>收藏</button>
    </div>
  </div></div><div style="height:400px">${tweet(8).replace('<article ','<article style="height:400px" ')}</div>`;
  await ctx.route(status,route=>route.fulfill({body:markup,contentType:'text/html; charset=utf-8'}));
  await ctx.route('https://pbs.twimg.com/media/palette.png',route=>route.fulfill({
    body:fs.readFileSync(path.join(__dirname,'../pay-portal/public/shots/lake.webp')),contentType:'image/webp'}));
  await feed.goto(status);
  await feed.waitForSelector('#post [data-suira-action]');
  await feed.evaluate(()=>{const group=document.querySelector('#post button').parentNode;group.replaceWith(group.cloneNode(true));});
  await feed.waitForSelector('#post [data-suira-action]');
  await page.reload();
  await page.waitForSelector('#preview');
  assert.equal(await feed.locator('#post [data-suira-action]').count(),1);
  assert.equal(await page.textContent('#origin'),'山野手记');
  assert.equal(await page.inputValue('#body'),translated+'\n\n远山还没醒，江面上先有了光。');
  assert.equal(await page.locator('#pictures input').count(),1);
  assert.equal(await page.isEnabled('#send'),true);
  assert.ok(await page.evaluate(()=>document.body.getBoundingClientRect().height<=600),'popup should fit a typical single-photo preview');
  if(process.env.SUIRA_EXTENSION_SHOTS){
    for(const colorScheme of ['light','dark']){
      await page.emulateMedia({colorScheme});
      await page.waitForFunction(()=>document.querySelector('#pictures img')?.naturalWidth>1);
      const png=await page.locator('body').screenshot({path:path.join(process.env.SUIRA_EXTENSION_SHOTS,'popup-'+colorScheme+'.png')});
      if(process.argv.includes('--portal'))await require('./portal-screenshots').write(png,'extension',colorScheme);
    }
  }
  await feed.locator('#post [data-suira-action]').click();
  for(let i=0;task.itemIds.length<3&&i<60;i++)await page.waitForTimeout(100);
  const entry=store.getItem(task.itemIds[2]);
  assert.equal(entry.meta.collectionUrl,status);
  assert.equal(entry.meta.collectionPhotos.length,1);
  assert.ok(entry.text.startsWith(translated));
  await feed.evaluate(()=>{
    const post=document.querySelector('#post');
    const inner=document.createElement('div');
    inner.dataset.testid='tweet';
    inner.append(...post.childNodes);
    post.append(inner);
    inner.querySelector('[lang=zh]').remove();
    const video=document.createElement('video');
    video.poster='https://pbs.twimg.com/media/palette.png';
    inner.querySelector('img').replaceWith(video);
  });
  await page.click('#refresh');
  await page.waitForFunction(()=>document.querySelector('#hint').textContent.includes('视频'));
  assert.equal(await page.locator('#pictures input').count(),1);
  assert.equal(await page.isEnabled('#send'),true);
  await page.uncheck('#pictures input');
  assert.equal(await page.isEnabled('#send'),false);
  await feed.evaluate(()=>document.querySelector('#post').remove());
  await page.click('#refresh');
  await page.waitForSelector('#reread');
  assert.equal(await page.isEnabled('#send'),false,'must not save a reply or an empty post');
  assert.equal(await page.isEnabled('#link'),true);
  assert.equal(task.itemIds.length,3);
  // The main column is taller than the post. A bad second image must not
  // block the first or third, or create a second task entry on retry.
  let failPhoto=true;
  await ctx.route('https://example.org/article',route=>route.fulfill({contentType:'text/html; charset=utf-8',
    body:'<main><nav>网站导航</nav><article><h1>图文测试</h1><p>前文</p><img data-src="https://pbs.twimg.com/media/first.png" loading="lazy">'+
      '<p>中间</p><img data-src="https://pbs.twimg.com/media/bad.png" loading="lazy"><p>后文</p>'+
      '<img data-src="https://pbs.twimg.com/media/last.png" loading="lazy"><div class="comments">回复</div></article>'+
      '<aside style="height:900px">推荐文章</aside></main>'}));
  await ctx.route('https://pbs.twimg.com/media/bad.png',route=>failPhoto?route.fulfill({status:503}):route.fulfill({body:png,contentType:'image/png'}));
  await feed.goto('https://example.org/article');
  await page.reload();
  await page.waitForSelector('#body');
  assert.equal(await page.inputValue('#body'),'前文\n\n中间\n\n后文');
  assert.equal(await page.locator('#pictures input').count(),3);
  await page.click('#select-all');
  assert.equal(await page.locator('#pictures input:checked').count(),0);
  await page.click('#select-all');
  await page.click('#send');
  await page.waitForFunction(()=>document.querySelector('#msg').textContent.includes('第 2 张未收进'));
  const saved=store.getItem(task.itemIds[3]);
  assert.deepEqual(saved.meta.collectionOffsets,[2,10]);
  assert.deepEqual(saved.meta.collectionMissing,[1]);
  failPhoto=false;
  await page.click('#send');
  await page.waitForFunction(()=>!document.querySelector('#send').disabled);
  assert.equal(task.itemIds.length,4);
  assert.deepEqual(saved.meta.collectionOffsets,[2,6,10]);
  assert.deepEqual(saved.meta.collectionMissing,[]);
  failPhoto=true;
  await feed.evaluate(()=>{document.querySelector('article').innerHTML='<img data-src="https://pbs.twimg.com/media/bad.png">';});
  await page.click('#refresh');
  await page.waitForFunction(()=>document.querySelectorAll('#pictures input').length===1);
  await page.click('#send');
  await page.waitForFunction(()=>document.querySelector('#msg').textContent.includes('未保存'));
  assert.equal(task.itemIds.length,4,'a failed image-only post must never silently become a link');
  // A timeline row contains a presentational article. Its quotation and
  // teaser are not the article content. Read the canonical detail in a tab.
  const permalink='/studio/status/7890';
  const card='<div role="article" data-href="'+permalink+'"><article role="none">'+
    '<a href="/studio">Studio</a><div lang="en">Teaser</div>'+
    '<a href="'+permalink+'">Article<br>Palette<img src="https://pbs.twimg.com/media/palette.png"></a>'+
    '<div data-slot="embedded-tweet-frame"><article role="none"><div lang="en">Quote</div></article></div>'+
    '<div role="group"><button aria-label="回复">回复</button><button>点赞</button></div></article></div>';
  const detail='<article><a href="/studio">Studio</a><div lang="en">Teaser</div>'+
    '<a data-article-part="cover"><img src="https://pbs.twimg.com/media/cover.png"></a>'+
    '<h1 data-article-part="title">Palette</h1><div data-article-part="body">'+
    '<div data-article-body-html style="display:contents"><p>Before</p><figure><img src="https://pbs.twimg.com/media/palette.png"></figure><p>After</p></div></div>'+
    '<a href="'+permalink+'">今天</a></article>';
  await ctx.route('https://x.com/studio',route=>route.fulfill({contentType:'text/html; charset=utf-8',body:card}));
  await ctx.route('https://x.com'+permalink,route=>route.fulfill({contentType:'text/html; charset=utf-8',body:detail}));
  await feed.goto('https://x.com/studio');
  // Attach Playwright's network routing before the first extension-created
  // navigation. Chromium otherwise starts its first request outside the mock.
  await worker.evaluate(()=>{
    const create=chrome.tabs.create.bind(chrome.tabs);
    chrome.tabs.create=async options=>{
      const tab=await create({...options,url:'about:blank'});
      await new Promise(resolve=>setTimeout(resolve,250));
      return chrome.tabs.update(tab.id,{url:options.url});
    };
  });
  const tabs=ctx.pages().length;
  await feed.locator('[data-suira-action]').click();
  for(let i=0;task.itemIds.length<5&&i<100;i++)await page.waitForTimeout(100);
  const article=store.getItem(task.itemIds[4]);
  assert.equal(article?.text,'Before\n\nAfter');
  assert.equal(article.title,'Palette');
  assert.deepEqual(article.meta.collectionOffsets,[0,6]);
  assert.equal(ctx.pages().length,tabs);
  assert.equal(feed.url(),'https://x.com/studio');
  await page.reload();
  await page.waitForSelector('#reread');
  assert.equal(await page.innerText('#reread'),'读取全文');
  await page.click('#reread');
  await page.waitForFunction(()=>document.querySelector('#body').value==='Before\n\nAfter');
  assert.equal(await page.locator('#pictures input').count(),2);
  await page.click('#connection');
  await page.click('#disconnect');
  await page.waitForSelector('#pair');
  assert.equal((await browser.command('status')).connected,false);
  console.log('PASS 扩展配对、重载、建任务、动态帖子定位、图文并存、折叠拦截、预览与备注、配图部分失败和补收、空帖拦截、撤销授权');
})().catch(err=>{console.error(err);process.exitCode=1;}).finally(async()=>{
  browser.stop();
  await ctx?.close();
  fs.rmSync(tmp,{recursive:true,force:true,maxRetries:4});
});
