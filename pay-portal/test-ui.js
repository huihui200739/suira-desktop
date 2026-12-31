'use strict';
// The page is served on loopback. All checkout requests are intercepted in
// this disposable browser context. No payment or clipboard write leaves it.
const desktop = require('../package.json').version;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createAppServer } = require('./server');
const { openPageSession } = require('../tools/cdp-browser');

async function verify() {
  const server = createAppServer();
  const {view,login} = await import('./inbox.mjs');
  const [serve] = server.listeners('request');
  server.removeListener('request',serve);
  server.on('request',(req,res)=> {
    if (req.url!=='/inbox') return serve(req,res);
    res.writeHead(200,{'content-type':'text/html; charset=utf-8'});
    res.end(req.headers.cookie?.includes('mockSession=1') ? view : login);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    const colorScheme = process.env.SUIRA_REVIEW_SCHEME === 'dark' ? 'dark' : 'light';
    browser = await openPageSession({width:1440, height:900, deviceScaleFactor:1, colorScheme});
    const { send } = browser;
    const origin = 'http://127.0.0.1:' + server.address().port;
    const evaluate = async expression => {
      const {result, exceptionDetails} = await send('Runtime.evaluate', {expression, returnByValue:true, awaitPromise:true});
      if (exceptionDetails) throw Error(exceptionDetails.exception.description);
      return result.value;
    };
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const until = async expression => {
      for (let i=0; i<100; i++) {
        if (await evaluate(expression)) return;
        await wait(50);
      }
      throw Error(expression);
    };
    const resize = async (width,height) => {
      await send('Emulation.setDeviceMetricsOverride', {width,height,deviceScaleFactor:1,mobile:width<800});
      await wait(200);
      assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'), true, 'overflow at '+width);
    };
    async function shot(label) {
      const out = process.env.SUIRA_REVIEW_SHOTS;
      assert.equal(await evaluate('getComputedStyle(document.documentElement).colorScheme'),colorScheme,label);
      if (!out) return;
      const data = await send('Page.captureScreenshot',{format:'png'});
      fs.writeFileSync(path.join(out,label+'.png'), Buffer.from(data.data,'base64'));
    }
    await send('Page.addScriptToEvaluateOnNewDocument',{source:`
      window.fetch = async (url, options) => {
        if (url === '/api/inbox/send-code') return Response.json({ok:true});
        if (url === '/api/inbox/login') {
          if (JSON.parse(options.body).otp !== '012345') return Response.json({},{status:401});
          document.cookie='mockSession=1; Path=/';
          return Response.json({ok:true});
        }
        if (url === '/api/inbox/stats') {
          const days = JSON.parse(options.body).range;
          const empty = {uv:0,pv:0,dl:0,dlUv:0};
          const today = window.noVisitors ? empty : {uv:6,pv:10,dl:3,dlUv:2};
          const group = (name,dl,dlUv) => ({dl,dlUv,installers:dl ? [{name,dl,dlUv}] : []});
          return Response.json({
            ready:true,days,today:'2026-12-22',summary:{today,yesterday:empty,range:{...today,legacyUv:6,legacyPv:10},total:today},
            series:Array.from({length:days},(_,i)=>({day:new Date(Date.UTC(2026,11,23-days+i)).toISOString().slice(0,10),
              ...(i===days-1?today:empty)})),
            downloads:{web:group('Suira-0.2.106-x64.exe',today.dl,today.dlUv),test:group('Suira-0.2.100-x64.exe',9,1),
              unmatched:group('',0,0),legacy:group('Suira-0.2.99-x64.exe',30,13)},
            events:['web:download','test:download','unmatched:download','download'].map(kind=>
              ({kind,created_at:'2026-12-21 19:22:00',label:'Suira-0.2.106-x64.exe'}))
          });
        }
        if (url === '/api/inbox/history') return Response.json({items:[]});
        if (url === '/api/inbox/reply') {window.reply=JSON.parse(options.body);return Response.json({state:'accepted'});}
        if (url === '/api/inbox/list') {
          const record = {id:'00000000-0000-4000-8000-000000000000',created_at:'2026-12-21 01:05:12',category:'idea',status:'new',
            version:'0.2.97',message:'希望长截图支持保存为 PDF，这样整理课堂资料时就可以直接打印了。',email:'demo@example.com',
            sent_at:'2026-12-21 01:05:13',note:'',revision:0,...window.patch};
          return Response.json({smtp:true,items:[record,{...record,id:'test2',category:'bug',message:'切换到深色模式后工具栏的颜色没有变化。',status:'active'}],total:2,counts:{new:1,active:1}});
        }
        if (url === '/api/inbox/save') { window.patch=JSON.parse(options.body); return Response.json({revision:1}); }
        if (url === '/api/feedback') {
          const payload = JSON.parse(options.body);
          if (!window.retryId) { window.retryId = payload.id; return Response.json({ok:false},{status:503}); }
          if (payload.id !== window.retryId || payload.category !== 'idea') throw Error('retry');
          return Response.json({ok:true,id:payload.id},{status:201});
        }
        if (url === '/api/product' && location.hash === '#retry' && !window.tried) {
          window.tried = true;
          return Response.json({ok:false}, {status:503});
        }
        if (url === '/api/product') return Response.json({ok:true,enabled:true,verified:true,product:{charging_options:[{price:'9.90'}]}});
        if (!['/api/consult','/api/purchase'].includes(url)) throw Error('Unexpected request');
        window.consult = JSON.parse(options.body);
        return Response.json({ok:true, allowed:!!window.paid, purchaseQrText:'suira-qr-preview'});
      };
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.textCopied=text},write:async items=>{
        const image = await createImageBitmap(await items[0].getType('image/png'));
        window.copied = image.width+' × '+image.height;
      }}});
      window.findId = id => document.getElementById(id);
    `});
    await send('Page.navigate',{url:origin+'/'});
    await until('findId("lake")?.naturalWidth && !findId("btn-generate-qr").disabled');
    assert.equal(await evaluate('getComputedStyle(document.documentElement).colorScheme'),colorScheme);
    if (process.env.SUIRA_REVIEW_SHOTS) {
      await resize(1200,630);
      await evaluate(`(() => {
        const style = document.createElement('style');
        style.id='share-preview';
        style.textContent='header.wrap, .intro .actions, .hero small, .download-options, .news, .folder-label, main>section:not(.hero),footer{display:none} .hero{height:630px;padding-block:0} .intro::before{content:"随序  SUIRA";display:block;background:url(/icon.png) left center/42px no-repeat;padding-left:54px;font-size:25px;font-weight:700} .intro::after{content:"Windows 11　 /　suira.me";color:var(--link);font-weight:600} .folder,.hero h1 span{animation:none}';
        document.head.append(style);
        return true;
      })()`);
      await wait(300);
      await shot('share-collect');
      await evaluate('findId("share-preview").remove();true');
    }
    for (const [width,height] of [[1440,900],[1280,720],[1101,768],[1001,768],[801,860],[320,680],[360,780],[430,932],[390,844]]) {
      await resize(width,height);
      assert.ok(await evaluate(`(()=>{
        const box = id => findId(id).getBoundingClientRect();
        const actions = document.querySelector('.crop-actions').getBoundingClientRect();
        return box('selection-measure').top > document.querySelector('.intro small').getBoundingClientRect().bottom
          && actions.left>0 && actions.right<innerWidth && actions.bottom<box('capture-hint').bottom;
      })()`),'check selection bounds '+width);
      assert.ok(await evaluate('document.querySelector(".quick-actions").inert'));
      if (width===1440 || width===390) await shot(width===1440?'site':'phone');
    }
    await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:colorScheme},{name:'prefers-reduced-motion',value:'reduce'}]});
    assert.equal(await evaluate('getComputedStyle(document.querySelector(".folder")).animationName'),'none');
    assert.equal(await evaluate('getComputedStyle(document.querySelector(".intro h1 span")).animationName'),'none');
    const postWidth = await evaluate('findId("post-action").offsetWidth');
    await evaluate('findId("post-action").click();true');
    assert.equal(await evaluate('findId("post-action").offsetWidth'),postWidth,'Undo should keep the same hit area');
    assert.ok(await evaluate('document.querySelector(".post-demo.is-saved .post-source").textContent.includes("江南短片") && findId("post-status").textContent.includes("原文链接")'));
    await evaluate('findId("post-action").click();true');
    assert.ok(await evaluate('!document.querySelector(".is-saved") && findId("post-action").textContent.includes("随序")'));
    await evaluate('document.querySelectorAll(".key-deck summary")[2].click();true');
    assert.ok(await evaluate('document.querySelectorAll(".key-deck [open]").length===1 && document.querySelector(".key-deck details:last-child").open'));
    await evaluate('document.querySelector(".key-deck summary").click();true');
    await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:colorScheme}]});
    await evaluate('document.querySelector("#other-downloads summary").click();true');
    assert.ok(await evaluate('findId("other-downloads").open && document.querySelectorAll("#other-downloads a").length===3'));
    await evaluate('findId("other-downloads").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}));true');
    assert.ok(await evaluate('!findId("other-downloads").open'));
    await evaluate('findId("menu-toggle").click();true');
    assert.equal(await evaluate('findId("menu-toggle").getAttribute("aria-expanded")'),'true');
    await evaluate('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}));true');
    assert.equal(await evaluate('findId("menu-toggle").getAttribute("aria-expanded")'),'false');
    const key = (id,key,shift=false) => evaluate(`findId("${id}").dispatchEvent(new KeyboardEvent("keydown",{key:"${key}",shiftKey:${shift}}))`);
    const initial = await evaluate('findId("selection-measure").textContent');
    await key('demo','ArrowRight',true);
    assert.notEqual(await evaluate('findId("selection-measure").textContent'),initial);
    await evaluate('findId("copy").click();true');
    await until('window.copied===findId("selection-measure").textContent');
    await key('demo','Escape');
    assert.equal(await evaluate('findId("selection-measure").textContent'),initial);
    await resize(1440,900);
    const scroll = async id => {
      await evaluate(`findId("${id}").scrollIntoView({behavior:"instant"});true`);
      await wait(350);
    };
    await scroll('collection');
    await shot('collection');
    for (const width of [801,1001,1121,1440]) {
      await resize(width,900);
      assert.ok(await evaluate(`[...document.querySelectorAll('header .brand,header nav a,header .order')].every(a=>a.offsetHeight<52) &&
        document.querySelector('header .quick-actions').getBoundingClientRect().right<=document.querySelector('header').getBoundingClientRect().right`), 'navbar at '+width);
    }
    await evaluate('document.querySelector("#extension-guide summary").click();true');
    assert.ok(await evaluate('findId("extension-guide").open'));
    await evaluate('document.querySelector("#extension-guide summary").click();true');
    for (const [width,height] of [[1366,768],[375,812],[320,720]]) {
      await resize(width,height);
      await scroll('play');
      assert.ok(await evaluate(`(() => {
        const toolbar = document.querySelector('.crop-actions').getBoundingClientRect();
        const demo = findId("demo").getBoundingClientRect();
        const selection = findId("capture-selection").getBoundingClientRect();
        return toolbar.left>=demo.left && toolbar.right<=demo.right && toolbar.bottom<innerHeight &&
          (toolbar.bottom<=selection.top || toolbar.top>=selection.bottom) &&
          [...document.querySelectorAll('.stage-tab b,#collect,#copy')].every(el =>
            el.getBoundingClientRect().height<=Math.max(40,parseFloat(getComputedStyle(el).lineHeight)*1.5));
      })()`),'reachable screenshot actions and single-line labels at '+width);
    }
    await resize(1440,900);
    await scroll('play');
    await shot('crop');
    assert.ok(await evaluate('document.querySelector("header.has-actions") && !document.querySelector(".quick-actions").inert'));
    assert.ok(await evaluate('findId("play").getBoundingClientRect().top>=document.querySelector("header").getBoundingClientRect().bottom'));
    const position = () => evaluate('findId("capture-selection").getBoundingClientRect().toJSON()');
    async function drag(x,y,dx,dy) {
      await send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',buttons:1,x,y,clickCount:1});
      await send('Input.dispatchMouseEvent',{type:'mouseMoved',button:'left',buttons:1,x:x+dx,y:y+dy});
      await send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',x:x+dx,y:y+dy,clickCount:1});
    }
    const before = await position();
    await drag(before.left+40,before.top+40,75,-20);
    const moved = await position();
    assert.equal(moved.left-before.left,75);
    assert.equal(moved.top-before.top,-20);
    await drag(moved.right-1,moved.bottom-1,12,-18);
    const resized = await position();
    assert.equal(resized.width-moved.width,12);
    assert.equal(resized.height-moved.height,-18);
    for (const [corner,dx,dy] of [['nw',-13,-8],['ne',13,-8],['sw',-13,8],['se',13,8]]) {
      await evaluate('findId("reset").click();true');
      const rect = await position();
      await drag(dx<0?rect.left:rect.right,dy<0?rect.top:rect.bottom,-dx,-dy);
      const next = await position();
      assert.equal(rect.width-next.width,13,corner);
      assert.equal(rect.height-next.height,8,corner);
    }
    await evaluate('findId("collect").click();true');
    await until('findId("print-photo").src.startsWith("data:image/png") && findId("print-photo").complete');
    assert.equal(await evaluate('findId("print-photo").naturalWidth+" × "+findId("print-photo").naturalHeight'),await evaluate('findId("selection-measure").textContent'));
    await until('scrollY===0');
    await wait(850);
    await shot('collected');
    await scroll('features');
    await shot('features');
    await key('stage-tab-home','ArrowRight');
    await until(`findId("stage-img").src.endsWith("task-${colorScheme}.webp") && findId("stage-img").naturalWidth`);
    await shot('workbench');
    await evaluate('findId("stage-tab-clipboard").click();findId("stage-tab-workbench").click();true');
    await key('stage-tab-panel','End');
    await until(`findId("stage-img").src.endsWith("markdown-${colorScheme}.webp") && findId("stage-img").naturalWidth`);
    await evaluate('findId("stage-zoom").click();true');
    assert.ok(await evaluate('findId("shot-dialog").open && findId("shot-dialog-img").src===findId("stage-img").src'));
    await evaluate('findId("shot-dialog-close").click();true');
    for (const scheme of [colorScheme, colorScheme === 'dark' ? 'light' : 'dark']) {
      if (scheme !== colorScheme) await evaluate('findId("stage-theme").click();true');
      const controls = await evaluate('Array.from(document.querySelectorAll("[data-shot]"),el=>[el.id,el.dataset.shot,el.dataset.darkShot])');
      assert.equal(controls.length,12);
      for (const [id,light,dark] of controls) {
        const src = scheme === 'dark' ? dark : light;
        assert.ok(src.startsWith('/shots/') && src.endsWith('-'+scheme+'.webp'));
        const button = 'document.querySelector(\'[data-shot="'+light+'"]\')';
        await evaluate(button+'.click();true');
        if (id) {
          await until('!findId("stage-frame").hasAttribute("aria-busy") && findId("stage-img").src.endsWith("'+src+'") && findId("stage-img").naturalWidth>0');
          assert.equal(await evaluate('findId("stage-frame").getAttribute("aria-labelledby")'),id);
          await evaluate('findId("stage-zoom").click();true');
        }
        await until('findId("shot-dialog").open && findId("shot-dialog-img").src.endsWith("'+src+'") && findId("shot-dialog-img").complete && findId("shot-dialog-img").naturalWidth>0');
        await evaluate('findId("shot-dialog-img").click();true');
        assert.ok(await evaluate('findId("shot-scroll").classList.contains("full") && findId("shot-dialog-close").getBoundingClientRect().top>=0'));
        await evaluate('findId("shot-dialog-close").click();true');
      }
    }
    await evaluate('document.querySelector("#primary-nav a[href=\\"/releases.html\\"]").click();true');
    await until('document.querySelector(".entries h2")');
    assert.ok(await evaluate('document.querySelector(".entries h2").textContent.trim()==="v'+desktop+'" && document.querySelector(".release-head .button").pathname==="/download/Suira-'+desktop+'-x64.exe" && document.querySelector(".quick-actions .button--outline").pathname==="/download/Suira-'+desktop+'-x64.exe"'));
    await wait(350);
    assert.ok(await evaluate('document.querySelector(".versions [aria-current]")?.hash==="#v'+desktop+'"'));
    await shot('releases');
    for (const width of [1101,1001,801,320,390,1440]) {
      await resize(width,820);
      assert.ok(await evaluate(`(() => {
        const header = document.querySelector("header");
        const box = selector => header.querySelector(selector).getBoundingClientRect();
        return box(".brand").right < box(".quick-actions").left &&
          box(".quick-actions").right < header.getBoundingClientRect().right &&
          box(".nav-links").right <= box(".actions").left;
      })()`),'navbar spacing '+width);
      if (width===390) await shot('log-mobile');
    }
    await evaluate('[...document.querySelector(".versions").children].find(a=>a.hash==="#v0.2.89").click();true');
    await until('document.querySelector(".versions [aria-current]")?.hash==="#v0.2.89"');
    await until('Math.abs(findId("v0.2.89").getBoundingClientRect().top-104)<2');
    await resize(320,720);
    await shot('log-phone');
    await resize(1440,900);
    await evaluate('document.querySelector(".brand").click();true');
    await until('findId("lake")?.naturalWidth && !findId("btn-generate-qr").disabled');
    await evaluate('document.querySelector(\'header a[href="#checkout"]\').click();true');
    await until('location.hash==="#checkout"');
    await evaluate('findId("plan-free").click();document.querySelector(\'header a[href="#checkout"]\').click();true');
    assert.ok(await evaluate('!findId("plan-plus").hidden && !window.consult'), 'repeat purchase link selects Pro without placing an order');
    await scroll('pricing');
    await shot('pricing');
    const quotas = await evaluate(`Object.fromEntries([...document.querySelectorAll('#allowances [data-quota]')].map(row =>
      [row.dataset.quota, [...row.cells].map(cell => cell.textContent)]))`);
    const { PRO_FEATURES } = require('../lib/license-service');
    assert.deepEqual(quotas, Object.fromEntries(Object.entries(PRO_FEATURES).map(([id, { label, limit }]) =>
      [id, [label, limit + ' 次', '不限']])));
    await evaluate('findId("plan-free").click();true');
    assert.ok(await evaluate('findId("plan-plus").hidden && !findId("plan-basic").hidden && !window.consult'));
    await shot('free');
    await evaluate('document.querySelector(".sub-action[href=\\"#allowances\\"]").click();true');
    await until('findId("allowances").open');
    await scroll('allowances');
    const features = await evaluate("Array.from(findId('allowances').querySelectorAll('tbody tr'),r=>Array.from(r.cells,c=>c.innerText))");
    assert.deepEqual(features.slice(0,7), [
      ['步骤捕手','基础教程','高级模板、PDF 导出'],
      ['截图标注','6 种形状、箭头旋转、高光\n局部橡皮擦、手动打码\n美化/水印/脱敏预览','截图美化成图导出\n水印工坊（5 种风格与自动水印）\n一键精准脱敏（可选姓名/电话）'],
      ['剪贴板','最近 100 条','更多历史、智能分类'],
      ['OCR 识字','单张识别\n表格结构预览','批量识别与导出\n表格复制 Excel/MD'],
      ['录屏','1080p 30 帧\nGIF 25 帧','1080p 60 帧\nGIF 50 帧\n本地 SRT 字幕'],
      ['图片处理','单张编辑','批量压缩、转换、加水印'],
      ['工作现场','保存 3 个','不限数量']
    ]);
    assert.ok(await evaluate("document.querySelector('#allowances table').getBoundingClientRect().right <= innerWidth"));
    await shot('allowances');
    await resize(320,800);
    await scroll('allowances');
    assert.ok(await evaluate("document.querySelector('#allowances table').getBoundingClientRect().right <= innerWidth"),'narrow benefits table');
    await shot('benefits-phone');
    await resize(390,844);
    await evaluate('findId("plan-pro").click();true');
    assert.ok(await evaluate('!findId("plan-plus").hidden && findId("plan-basic").hidden && !window.consult'));
    await scroll('checkout');
    await shot('phone-pro');
    await evaluate('findId("btn-generate-qr").click();true');
    await wait(350);
    await until('findId("pay-sheet").open && !findId("qr-panel").hidden && window.consult.createLinkIfNeeded');
    assert.ok(await evaluate('findId("pay-sheet").scrollWidth <= findId("pay-sheet").clientWidth'));
    assert.equal(await evaluate('getComputedStyle(findId("qr-img")).backgroundColor'),'rgb(255, 255, 255)');
    await shot('drawer');
    await evaluate('window.paid=true;findId("btn-verify").click();true');
    await until('!findId("cert-panel").hidden');
    await evaluate('findId("close-pay").click();window.paid=false;true');
    await wait(150);
    await evaluate('findId("btn-generate-qr").click();true');
    await until('!findId("qr-panel").hidden');
    await evaluate('findId("open-cashier").click();true');
    await wait(350);
    await until('location.pathname==="/cashier.html" && findId("qr-loading")?.hidden');
    assert.ok(await evaluate('!location.search && !sessionStorage.getItem("suira_checkout_key_v1")'));
    await resize(390,844);
    assert.equal(await evaluate('getComputedStyle(document.querySelector(".qr-img-wrap")).backgroundColor'),'rgb(255, 255, 255)');
    await shot('phone-pay');
    await resize(1440,900);
    await shot('pay');
    await evaluate('window.paid=true;findId("btn-check-now").click();true');
    await until('!findId("paid-view").hidden');
    await shot('paid');
    await send('Page.navigate',{url:origin+'/#retry'});
    await until('window.tried && !findId("btn-generate-qr").disabled');
    await evaluate('findId("btn-generate-qr").click();true');
    await until('findId("btn-generate-qr").textContent==="购买随序 Pro"');
    assert.ok(await evaluate('!findId("pay-sheet").open && !window.consult'));
    await send('Page.navigate',{url:origin+'/#recover'});
    await wait(350);
    await until('findId("recover")?.open');
    await evaluate('window.originalKey=localStorage.getItem("suira_license_key_v3");findId("recover-input").value="SUIRA-TEST-TEST-TEST";findId("btn-recover").click();true');
    await until('window.consult?.createLinkIfNeeded===false && !findId("btn-recover").disabled');
    assert.ok(await evaluate('findId("qr-panel").hidden && window.originalKey===localStorage.getItem("suira_license_key_v3")'));
    await evaluate('window.paid=true;findId("recover-input").value=localStorage.getItem("suira_license_key_v3");findId("btn-recover").click();true');
    await until('!findId("cert-panel").hidden');
    assert.ok(await evaluate('findId("cert-key-display").textContent===localStorage.getItem("suira_license_key_v3")'));
    assert.equal(await evaluate('window.consult.createLinkIfNeeded'),false);
    await send('Page.navigate',{url:origin+'/feedback.html'});
    await until('findId("feedback-form")?.querySelector("button")?.disabled===false');
    await resize(1440,900);
    await shot('feedback');
    for (const width of [1101,1001,801,360]) {
      await resize(width,780);
      assert.ok(await evaluate(`(() => {
        const header=document.querySelector('header');
        const links=[...header.querySelectorAll('a,button')].filter(a=>a.checkVisibility()).map(a=>a.getBoundingClientRect());
        return links.every((rect, i) => rect.right<=innerWidth && rect.height<=header.offsetHeight && (!i || rect.left>=links[i-1].right-1));
      })()`),'header spacing at '+width);
    }
    await resize(320,690);
    await resize(390,844);
    await shot('feedback-mobile');
    await evaluate('document.querySelector("[value=idea]").click(); findId("message").value="建议增加浅色模式"; findId("feedback-form").requestSubmit();true');
    await until('!findId("feedback-error").hidden');
    assert.equal(await evaluate('findId("message").value'),'建议增加浅色模式');
    await evaluate('findId("feedback-form").requestSubmit();true');
    await until('!findId("feedback-sent").hidden && findId("receipt").textContent===window.retryId');
    await shot('sent');
    const deepLink='00000000-0000-4000-8000-000000000000';
    await send('Page.navigate',{url:origin+'/inbox#'+deepLink});
    await until('findId("login") && findId("email")');
    await resize(390,844);
    await shot('login-phone');
    await evaluate('findId("email").value="demo@example.com";findId("login").requestSubmit();true');
    await until('!findId("otp").disabled && findId("resend").disabled');
    await shot('code-phone');
    await resize(320,620);
    await send('Page.reload');
    await wait(350);
    await until('findId("otp") && !findId("otp").disabled && findId("resend").disabled');
    await evaluate('findId("otp").value="000001";findId("login").requestSubmit();true');
    await until('!findId("error").hidden');
    await evaluate('findId("otp").value="012345";findId("login").requestSubmit();true');
    await until('findId("search")?.value==="'+deepLink+'" && findId("items").children.length===2');
    await evaluate('findId("search").value="";findId("reload").click();true');
    console.log('PASS mobile OTP login, resend timer, reload, incorrect code and deep link');
    await resize(1360,860);
    await shot('inbox');
    await evaluate('findId("note").value="本地测试";findId("status").value="done";findId("save").click();true');
    await until('window.patch?.status==="done" && findId("saved").textContent==="已保存"');
    await resize(390,844);
    await evaluate('findId("back").click();true');
    await shot('inbox-phone');
    await evaluate('findId("items").firstChild.click();findId("reply").value="收到，感谢建议！";findId("reply").dispatchEvent(new Event("input"));true');
    await shot('inbox-reply');
    await evaluate('window.confirm=()=>true;findId("send").click();true');
    await until('window.reply?.text==="收到，感谢建议！" && !findId("reply").value');
    await resize(320,710);
    console.log('PASS private inbox desktop and mobile');
    await send('Page.navigate',{url:origin+'/inbox'});
    await until('findId("kpi-conv-rate")?.textContent==="33.3%"');
    await resize(1360,900);
    await shot('overview');
    assert.equal(await evaluate('findId("kpi-dl-today").textContent'),'2');
    assert.equal(await evaluate('findId("recent-events").querySelector("time").textContent.includes("03:22")'),true);
    await evaluate('findId("download-groups").children[1].click();true');
    await until('findId("list-installers").textContent.includes("0.2.100")');
    await resize(390,844);
    await shot('overview-phone');
    await evaluate('findId("range-switch").lastElementChild.click();true');
    await until('findId("download-period").textContent.includes("30 天")');
    assert.equal(await evaluate('findId("installers-total").textContent.includes("内部测试")'),true);
    await resize(320,710);
    await evaluate('findId("download-groups").children[2].click();true');
    await until('findId("list-installers").textContent.includes("暂无下载")');
    await evaluate('window.noVisitors=true;findId("reload-stats").click();true');
    await until('findId("kpi-conv-rate").textContent==="—"');
    await resize(1280,840);
    for (const page of ['privacy', 'download-fast']) {
      const route = '/' + page + '.html';
      await send('Page.navigate',{url:origin+route});
      await until('location.pathname===' + JSON.stringify(route) + ' && document.readyState==="complete"');
      await shot(page);
      assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth'));
    }
    console.log('PASS download attribution, range selection, conversion and mobile dashboard');
    console.log('PASS feedback retry and receipt');
    console.log('PASS fixed navigation, reduced motion, release links, responsive layout, crop, PNG copy, navigation, gallery, simulated payment and recovery');
  } finally {
    if (browser) await browser.close();
    server.close();
  }
}

verify().catch(error=>{ console.error(error); process.exitCode=1; });
