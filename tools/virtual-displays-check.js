'use strict';

// Two displays in a private Chromium process. No Windows display settings,
// physical mouse input, clipboard, or user screen contents are involved.
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { setTimeout: wait } = require('node:timers/promises');
const { openPageSession, startSharedBrowser } = require('./cdp-browser');
const { nativeDesktopTiles } = require('../lib/native-capture');
const { unionBounds, sameCaptureLayout } = require('../lib/display-geometry');

// Reproduce a topology change between capture and presentation with the
// production main-process handlers. Never open a desktop overlay in this test.
async function verifyInterruptedCapture(before, after) {
  const source=require('node:fs').readFileSync(require.resolve('../main.js'),'utf8');
  const body=source.slice(source.indexOf('class DisplayCaptureError'),source.indexOf('function restoreMainAfterCapture('));
  const notifications=[];
  let scheduled=0;
  const overlayWindow={getBounds:()=>unionBounds(after),isDestroyed:()=>false};
  const context={
    ...require('../lib/display-geometry'),longCapture:null,longCaptureStarting:false,captureBusy:false,
    regionCaptureRevision:0,process:{platform:'test'},mainWindow:null,overlayWindow,overlayReady:true,
    createOverlayWindow:()=>overlayWindow,rememberReturnTarget:async()=>{},cancelIdleTeardown:()=>{},
    scheduleIdleTeardown:()=>scheduled++,HOT_WINDOW_IDLE_MS:8000,restoreMainAfterCapture:()=>{},
    screen:{getAllDisplays:()=>before,getCursorScreenPoint:()=>({x:0,y:0}),getDisplayNearestPoint:()=>before[0]},
    currentVirtualBounds:()=>unionBounds(after),sameBounds:()=>true,captureRegions:{get:()=>null},
    desktopToast:{hide:()=>{},show:async message=>notifications.push(message)},
    desktopCapturer:{getSources:async()=>{
      context.screen.getAllDisplays=()=>after;
      return before.map(d=>({display_id:d.id,thumbnail:{isEmpty:()=>false,resize:()=>({toDataURL:()=>d.id})}}));
    }}
  };
  const result=await require('node:vm').runInNewContext(body+"\nbeginScreenCapture('shortcut')",context);
  assert.equal(result.ok,false);
  assert.match(result.error,/显示器布局已变化/);
  assert.deepEqual(notifications.map(n=>n.subtitle),[result.error]);
  assert.equal(context.captureBusy,false);
  assert.equal(context.capturePayload,null);
  assert.equal(scheduled,1);
}

async function run(browser, tool) {
  const page = await openPageSession({port:browser.port});
  const {send,evaluate}=page;
  const errors=[];
  page.on('Runtime.exceptionThrown',({exceptionDetails:e})=>errors.push(e.exception?.description||e.text));
  const displays=async()=> (await send('Emulation.getScreenInfos')).screenInfos.map(s=>({
    id:s.id,scaleFactor:s.devicePixelRatio,bounds:{x:s.left,y:s.top,width:s.width,height:s.height}
  }));
  async function until(expression) {
    for (let i=0;i<80;i++) {
      if(await evaluate(expression)) return;
      await wait(50);
    }
    assert.fail(tool+' timeout '+expression+' '+JSON.stringify(errors));
  }
  let extra;
  try {
    const {windowId}=await send('Browser.getWindowForTarget');
    const move=left=>send('Browser.setWindowBounds',{windowId,bounds:{left,top:40,width:660,height:480}});
    const initial=await displays();
    assert.equal(initial.length,1);
    await move(30);
    const {screenInfo}=await send('Emulation.addScreen',{
      left:-1280,top:0,width:1920,height:1080,devicePixelRatio:1.5
    });
    extra=screenInfo.id;
    const both=await displays();
    assert.equal(both.length,2);
    const bounds=unionBounds(both);
    const colors=await evaluate(`['red','blue'].map((color,i)=>{
      const c=document.createElement('canvas'); c.width=i?800:1920; c.height=i?600:1080;
      const ctx=c.getContext('2d'); ctx.fillStyle=color; ctx.fillRect(0,0,c.width,c.height);
      return c.toDataURL();
    })`);
    const tiles=nativeDesktopTiles(both,[
      {x:-1920,y:0,width:1920,height:1080,dataUrl:colors[0]},
      {x:0,y:0,width:800,height:600,dataUrl:colors[1]}
    ],bounds,1.5);
    const payload={bounds,size:bounds,scaleFactor:1.5,tiles:tiles.tiles,
      tileSize:{width:tiles.width,height:tiles.height},
      rawTiles:tiles.rawTiles.map((t,tileIndex)=>({...t,tileIndex,dataUrl:undefined}))};
    const source=tool==='overlay'
      ? `window.suira={capture:{getData:async()=> (${JSON.stringify(payload)})}}`
      : `const url=${JSON.stringify(colors[0])};
         window.pinApi=new Proxy({getData:async()=>({ok:true,alwaysOnTop:true,data:{url,width:600,height:360,kind:'image'}}),
           readClipboardImage:async()=>({ok:true,dataUrl:url})},{get:(o,p)=>o[p]||(async()=>({ok:true}))})`;
    await send('Page.addScriptToEvaluateOnNewDocument',{source});
    const loaded=new Promise(done=>page.on('Page.loadEventFired',done));
    await send('Page.navigate',{url:pathToFileURL(resolve(__dirname,'../src/'+tool+'.html')).href});
    await loaded;
    if(tool==='pin') {
      await until('document.getElementById("pin-image").naturalWidth===1920');
      await evaluate('document.getElementById("diff-btn").click()');
    } else {
      await until('Boolean(state.image)');
      await evaluate(`state.selection={x:1270*metrics.width/2080,y:metrics.height/4,w:20*metrics.width/2080,h:metrics.height/4};
        state.selectionReady=true;renderSelection();true`);
    }
    const canvas=tool==='pin'?'document.getElementById("pin-diff-canvas")':'screenCanvas';
    async function verify(scale) {
      await until(`devicePixelRatio===${scale} && Math.abs(${canvas}.width-innerWidth*devicePixelRatio)<=1 &&
        Math.abs(${canvas}.height-innerHeight*devicePixelRatio)<=1`);
      if(tool==='overlay') {
        const seam=await evaluate(`(()=>{
          const crop=compositeSelection({withoutAnnotations:true});
          return [crop.width,...crop.getContext('2d').getImageData(14,10,2,1).data];
        })()`);
        assert.deepEqual(seam,[30,255,0,0,255,0,0,255,255]);
      }
    }
    await verify(1);
    for(const left of [-950,30,-950]) {
      await move(left);
      await verify(left<0?1.5:1);
    }
    await send('Emulation.removeScreen',{screenId:extra});
    extra=null;
    const remaining=await displays();
    assert.ok(sameCaptureLayout(initial,remaining) && !sameCaptureLayout(both,remaining));
    if(tool==='overlay')await verifyInterruptedCapture(both,remaining);
    await verify(1);
    assert.deepEqual(errors,[]);
    console.log('PASS '+tool+' Chromium virtual screens 100% → 150% → 100% → 150% → disconnect');
  } finally {
    if(extra)await send('Emulation.removeScreen',{screenId:extra}).catch(()=>{});
    await page.close();
  }
}

async function main() {
  const browser=await startSharedBrowser();
  try {
    for(const tool of ['overlay','pin'])await run(browser,tool);
  } finally {await browser.close();}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
