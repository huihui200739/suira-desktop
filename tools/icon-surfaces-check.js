'use strict';
// Render the shipped pages at real CSS sizes. Only the OS bridges are fixtures.
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { PNG } = require('pngjs');
const { startSharedBrowser, openPageSession } = require('./cdp-browser');

function fixtures(name) {
  const active = { auto:true, title:'一条很长很长的收集任务名称', count:125, until:Date.now()+600000 };
  let change, mode='wide';
  if (name!=='pin') window.suira = {
    collection:{
      status:async()=>({ mode, active:{...active}, art:{tone:'lilac',sticker:'photo',finish:'cut'} }),
      onChanged:fn=>{ change=fn; },
      control:async action=>{
        if (action==='thumbnail') return 'data:image/png;base64,AA==';
        if (action==='size') mode=mode==='wide'?'small':'wide';
        if (action==='pause') active.paused=!active.paused;
        change();
      }
    },
    taskPicker:{list:async()=>({tasks:[], minutes:10})}
  };
  else window.pinApi = new Proxy({
    getData:async()=>({ok:true,alwaysOnTop:true,data:{
      url:document.createElement('canvas').toDataURL(),width:600,height:360,kind:'image'
    }}),
    copy:async()=>({ok:!window.failCopy}),
    ocrRegion:()=>new Promise(resolve=>{window.finishScan=resolve;})
  }, {get:(obj,key)=>obj[key] || (async()=>({ok:true}))});
}

// Check the rasterized stroke against the background in its own icon box.
function contrast(png, rect, scale) {
  let low=1, high=0;
  for (let y=Math.ceil(rect.y*scale);y<Math.floor(rect.bottom*scale);y++) {
    for (let x=Math.ceil(rect.x*scale);x<Math.floor(rect.right*scale);x++) {
      const i=(y*png.width+x)*4;
      const [r,g,b]=Array.from(png.data.subarray(i,i+3), n=>{
        const c=n/255;
        return c<=0.04045?c/12.92:((c+0.055)/1.055)**2.4;
      });
      const tone=.2126*r+.7152*g+.0722*b;
      low=Math.min(low,tone);
      high=Math.max(high,tone);
    }
  }
  return (high+.05)/(low+.05);
}

async function inspect(page, selectors, scale) {
  const boxes=await page.evaluate(`(async()=>{
    await document.fonts.ready;
    await Promise.all(document.getAnimations().filter(a=>a.effect.getTiming().iterations===1)
      .map(a=>a.finished.catch(()=>{})));
    return ${JSON.stringify(selectors)}.map(selector=>{
      const svg=document.querySelector(selector);
      if(!svg || !svg.childElementCount || svg.querySelector('svg') ||
         svg.getAttribute('aria-hidden')!=='true' || svg.getAttribute('focusable')!=='false') return null;
      const r=svg.getBoundingClientRect();
      for(let node=svg.parentElement;node;node=node.parentElement){
        const bounds=node.getBoundingClientRect();
        if(node.matches('button') || getComputedStyle(node).overflow!=='visible'){
          if(r.left<bounds.left-.5 || r.right>bounds.right+.5 ||
             r.top<bounds.top-.5 || r.bottom>bounds.bottom+.5) return null;
        }
      }
      return r.toJSON();
    });
  })()`);
  const {data}=await page.send('Page.captureScreenshot',{format:'png'});
  const png=PNG.sync.read(Buffer.from(data,'base64'));
  assert.equal(await page.evaluate('devicePixelRatio'),scale);
  for (const [i,rect] of boxes.entries()) {
    const label=selectors[i];
    assert.ok(rect && rect.width>=12 && rect.height>=12 && rect.x>=0 && rect.y>=0 &&
      rect.right*scale<=png.width+.5 && rect.bottom*scale<=png.height+.5,
      label+' missing or clipped '+JSON.stringify(rect));
    const ratio=contrast(png,rect,scale);
    assert.ok(ratio>=3,label+' rendered contrast '+ratio.toFixed(2));
  }
}

// Profile actual pin rendering with a deferred OCR response. Report machine-dependent
// timings instead of failing on a particular refresh rate or background workload.
async function profileScan(page) {
  const read = expression => page.evaluate(expression);
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  await page.send('Performance.enable');
  const snapshot = async () => {
    const {metrics} = await page.send('Performance.getMetrics');
    return Object.fromEntries(metrics.map(m => [m.name, m.value]));
  };
  async function measure(name, duration, action) {
    const before = await snapshot();
    if (action) await action();
    await wait(duration);
    const after = await snapshot();
    console.log(name, {
      layouts:after.LayoutCount-before.LayoutCount,
      styleUpdates:after.RecalcStyleCount-before.RecalcStyleCount,
      mainThreadMs:Math.round(1000*(after.TaskDuration-before.TaskDuration)),
      jsHeapMiB:Math.round(after.JSHeapUsedSize/1048576*10)/10
    });
  }
  await wait(450);
  await measure('OCR 1280×720', 1450, async () => {
    const latency = await read(`(async()=>{
      const button=document.querySelector('#ocr-btn');
      const start=performance.now();
      button.click();
      document.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
      const busy=button.ariaBusy;
      await new Promise(requestAnimationFrame);
      return {busy, nextFrameMs:Math.round(performance.now()-start)};
    })()`);
    assert.equal(latency.busy,'true');
    console.log('OCR',latency);
  });
  console.log('Scan end',await read(`(()=>{
    const host=document.querySelector('#pin-surface');
    const style=getComputedStyle(host.querySelector('.ocr-sweep'),'::after');
    return [style.backgroundPosition,style.opacity,style.transform];
  })()`));
  assert.equal(await read("getComputedStyle(document.querySelector('.ocr-sweep'),'::after').opacity"),'0');
  await read('finishScan({canceled:true});true');
  await wait(500);
  await measure('Idle', 1000);
  assert.deepEqual(await read('document.getAnimations().filter(a=>a.playState==="running").map(a=>a.animationName)'),[]);
}

async function run(browser, name, width, height, scale, theme, profile = false) {
  const page=await openPageSession({port:browser.port,width,height,deviceScaleFactor:scale,colorScheme:theme});
  const errors=[];
  const read=expr=>page.evaluate(expr);
  const frames=()=>read('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');
  try {
    page.on('Runtime.exceptionThrown',({exceptionDetails:e})=>errors.push(e.exception?.description||e.text));
    await page.send('Page.addScriptToEvaluateOnNewDocument',{source:'('+fixtures.toString()+')('+JSON.stringify(name)+')'});
    const ready=new Promise(done=>page.on('Page.loadEventFired',done));
    await page.send('Page.navigate',{url:pathToFileURL(resolve('src',name+'.html')).href});
    await ready;
    await frames();
    assert.equal(await read("matchMedia('(prefers-color-scheme:dark)').matches"),theme==='dark');
    if (profile) return await profileScan(page);
    if (name==='collection-bar') {
      await inspect(page,['#extend .icon-add','#pause .icon-pause','#stop .icon-stop','#size .icon-fold'],scale);
      await read("document.querySelector('#pause').click();document.querySelector('#size').click()");
      await frames();
      await page.send('Emulation.setDeviceMetricsOverride',{width:294,height,deviceScaleFactor:scale,mobile:false});
      await frames();
      assert.ok(await read('!!document.querySelector(\'#size[aria-expanded="false"]\') && !!document.querySelector(\'#pause[aria-pressed="true"]\')'));
      await inspect(page,['#pause .icon-play','#size .icon-expand'],scale);
      if (scale===1) {
        await page.send('Emulation.setDeviceMetricsOverride',{width:464,height:326,deviceScaleFactor:scale,mobile:false});
        await read(`state={summary:{started:1,ended:2,entries:[{title:'Screenshot',kind:'image',id:'shot'}]}};
          document.querySelector('header').hidden=true;document.querySelector('main').hidden=false;
          review(state.summary);true`);
        await read(`new Promise((resolve,reject)=>{
          const media=document.querySelector('.media');
          if(!media.querySelector('img'))return resolve(true);
          const timer=setTimeout(()=>reject(Error('thumbnail timeout')),3000);
          const observer=new MutationObserver(()=>{
            if(media.querySelector('img'))return;
            clearTimeout(timer);observer.disconnect();resolve(true);
          });
          observer.observe(media,{childList:true});
        })`);
        await inspect(page,['.media .icon-image','#close .icon-dismiss'],scale);
      }
      assert.ok(await read("CollectionSurface.icon('__proto__').innerHTML===CollectionSurface.icon('inbox').innerHTML"));
    } else if(name==='task-picker') {
      await inspect(page,['#field .icon-search','#create .icon-add','#cancel .icon-dismiss','#duration .icon-clock'],scale);
      assert.ok(await read("!!document.querySelector('#field input') && !!document.querySelector('#create span')"));
    } else {
      await page.send('Emulation.setEmulatedMedia',{features:[
        {name:'prefers-reduced-motion',value:'no-preference'}, {name:'prefers-color-scheme',value:theme}
      ]});
      await read("document.querySelector('#copy').focus()");
      await inspect(page,['#copy svg','#more svg','#collapse svg','#close svg'],scale);
      const click="document.querySelector('#copy').click()";
      const check="document.querySelector('#copy svg').classList.contains('icon-copied')";
      const original=await read("document.querySelector('#copy svg').innerHTML");
      await read(click);
      await frames();
      assert.ok(await read(check));
      assert.equal(await read("getComputedStyle(document.querySelector('#copy svg path')).animationName"),'icon-check');
      await inspect(page,['#copy svg'],scale);
      await read("window.failCopy=true;"+click);
      await frames();
      assert.equal(await read(check),false);
      await page.send('Emulation.setDeviceMetricsOverride',{width:520,height,deviceScaleFactor:scale,mobile:false});
      await frames();
      const startScan=`document.querySelector('#ocr-btn').click();
        document.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));true`;
      const scanMotion=`getComputedStyle(document.querySelector('#ocr-btn svg path:last-child')).animationName`;
      await read(startScan);
      assert.equal(await read(scanMotion),'icon-scan');
      assert.ok(await read(`(() => {
        const sweep = document.querySelector('#pin-surface > .ocr-sweep');
        const style = getComputedStyle(sweep,'::after');
        const line = document.querySelector('#ocr-btn svg path:last-child');
        return style.animationIterationCount==='1' && style.animationName==='suira-ocr-scan' &&
          style.animationFillMode==='none' && getComputedStyle(sweep).overflow==='clip' &&
          line.getAnimations().some(a=>a.animationName==='icon-scan' &&
            a.effect.getKeyframes().every(frame=>!frame.transform));
      })()`),'扫描光带只扫一次，忙碌图标不应逐帧触发布局');
      await inspect(page,['#ocr-btn svg'],scale);
      await read("document.querySelector('#collapse').click();true");
      assert.deepEqual(await read(`Array.from(document.querySelectorAll('#restore svg path'),p=>getComputedStyle(p).animationName)`),
        ['pin-expand','pin-expand-back']);
      await read("document.querySelector('#restore').click();finishScan({ok:true,text:'stale'});true");
      assert.ok(await read("document.querySelector('#pin-ocr-result').hidden && !document.querySelector('.icon-scanning')"));
      await page.send('Emulation.setEmulatedMedia',{features:[
        {name:'prefers-reduced-motion',value:'reduce'}, {name:'prefers-color-scheme',value:theme}
      ]});
      await read(startScan);
      assert.equal(await read(scanMotion),'none');
      assert.ok(await read("document.querySelector('#ocr-btn').ariaBusy==='true' && getComputedStyle(document.querySelector('#pin-surface > .ocr-sweep')).display==='none'"));
      await read('finishScan({canceled:true});true');
      await read("window.failCopy=false;"+click);
      await frames();
      assert.ok(await read(check+" && !document.querySelector('#copy svg').getAnimations({subtree:true}).length"));
      if (scale===1 && theme==='light') {
        await read("new Promise(resolve=>setTimeout(()=>resolve(true),700))");
        await read(click);
        await read("new Promise(resolve=>setTimeout(()=>resolve(true),650))");
        assert.ok(await read(check),'a previous timer must not clear a later success');
        await read("new Promise(resolve=>setTimeout(()=>resolve(true),650))");
        assert.equal(await read("document.querySelector('#copy svg').innerHTML"),original);
      }
      await read("document.querySelector('#collapse').click()");
      for (const collapsedWidth of [88,80]) {
        await page.send('Emulation.setDeviceMetricsOverride',{
          width:collapsedWidth,height:32,deviceScaleFactor:scale,mobile:false
        });
        await frames();
        await inspect(page,['#restore svg'],scale);
        assert.ok(await read(`(() => {
          const b=document.querySelector('#restore'), svg=b.querySelector('svg').getBoundingClientRect();
          const range=document.createRange();
          range.selectNodeContents(b.firstChild);
          const text=range.getBoundingClientRect();
          return b.textContent.trim()==='展开钉图' && b.offsetWidth===innerWidth && b.offsetHeight===32 &&
            text.left>=4 && text.right<=svg.left && svg.right<=innerWidth-4 &&
            text.top>=3 && text.bottom<=29 && Math.abs(svg.y+svg.height/2-16)<1;
        })()`),'collapsed label or icon clipped at '+collapsedWidth);
      }
      assert.equal(await read("document.querySelector('#restore svg').getAnimations({subtree:true}).length"),0);
      await read("document.querySelector('#restore').click()");
      await frames();
      assert.equal(await read("document.querySelector('#restore').hidden"),true);
    }
    assert.deepEqual(errors,[]);
  } catch(error) {
    throw Error([name,theme,scale,error.message,...errors].join(' '));
  } finally { await page.close(); }
}

(async()=>{
  const browser=await startSharedBrowser();
  try {
    if (process.argv.includes('--profile')) return await run(browser,'pin',1280,720,1,'light',true);
    for(const theme of ['light','dark']) for(const scale of [1,1.25,1.5,2]) {
      await run(browser,'collection-bar',498,80,scale,theme);
      await run(browser,'task-picker',360,350,scale,theme);
      await run(browser,'pin',260,164,scale,theme);
      console.log('PASS',theme,scale*100+'%', 'collection, picker, pin');
    }
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
