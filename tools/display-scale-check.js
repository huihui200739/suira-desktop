#!/usr/bin/env node
'use strict';

// Exercise the actual renderer documents without using the system clipboard or screen.
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { openPageSession, startSharedBrowser } = require('./cdp-browser');
const wait = ms => new Promise(done => setTimeout(done, ms));
const scales = [1, 1.25, 1.5, 1.75, 2, 1];

async function check(browser, file, width, height, source, setup, measure, verify) {
  const page = await openPageSession({ port: browser.port, width, height, deviceScaleFactor: 1 });
  const { send, evaluate } = page;
  const errors = [];
  try {
    page.on('Runtime.exceptionThrown', ({ exceptionDetails: e }) => errors.push(e.exception?.description || e.text));
    await send('Runtime.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', { source });
    const [name, query] = file.split('?');
    const url = pathToFileURL(resolve(__dirname, '../src', name + '.html'));
    url.search = query || '';
    const loaded = new Promise(done => page.on('Page.loadEventFired', done));
    await send('Page.navigate', { url: url.href });
    await loaded;
    await evaluate('document.fonts.ready.then(() => true)');
    await wait(250);
    await setup(page);
    for (const scheme of ['light', 'dark']) {
      for (const scale of scales) {
        await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
        // Re-evaluate media queries after CDP changes DPR. Never dispatch a synthetic resize.
        await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
        await evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
        const result = await evaluate('(' + measure.toString() + ')()');
        if (file === 'overlay') {
          const { data } = await send('Page.captureScreenshot', { format: 'png' });
          const png = Buffer.from(data, 'base64');
          // The output dimensions in PNG's IHDR must agree with the canvas backing store.
          assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], result.slice(0, 2));
        }
        try {
          verify(result, scale, scheme);
        } catch (err) {
          err.message = file + ' ' + scheme + ' ' + scale + 'x ' + err.message;
          throw err;
        }
      }
    }
    assert.deepEqual(errors, []);
    console.log('PASS', file, width, height, 'light/dark', scales.join(' → '));
  } finally {
    await page.close();
  }
}

async function main() {
  const browser = await startSharedBrowser();
  try {
    await check(browser, 'overlay', 821, 597,
      `window.suira={capture:{getData:async()=>({dataUrl:document.createElement("canvas").toDataURL(),
        scaleFactor:1,size:{width:innerWidth,height:innerHeight}})}}`,
      p => p.evaluate(`state.selection={x:150,y:130,w:300,h:200};state.selectionReady=true;renderSelection();
        colorPoint={x:38,y:48};drawMagnifier(colorPoint);true`),
      () => [screenCanvas.width, annotationCanvas.height, magnifierCanvas.width, state.selection, metrics.dpr],
      (r, scale) => assert.deepEqual(r, [Math.round(821 * scale), Math.round(597 * scale), Math.round(176 * scale),
        { x: 150, y: 130, w: 300, h: 200 }, scale]));

    await check(browser, 'pin', 330, 225,
      `const blank=()=>document.createElement('canvas').toDataURL();
       window.pinApi=new Proxy({getData:async()=>({ok:true,alwaysOnTop:true,data:{url:blank(),width:600,height:360,kind:"image"}}),
        readClipboardImage:async()=>({ok:true,dataUrl:blank()})},{get:(o,p)=>o[p]|| (async()=>({ok:true}))})`,
      async p => {
        await p.evaluate("document.getElementById('diff-btn').click()");
        await wait(200);
        await p.evaluate("document.querySelector('[data-diff-mode=split]').click()");
      },
      () => {
        const canvas = document.getElementById('pin-diff-canvas');
        const active = document.querySelector('.pin-diff-modes button.is-active');
        return [canvas.hidden, canvas.width, canvas.height, active.dataset.diffMode, active.offsetHeight >= 24];
      },
      (r, scale) => assert.deepEqual(r, [false, Math.round(330 * scale), Math.round(225 * scale), 'split', true]));

    await check(browser, 'index?tool=settings', 1000, 720,
      `const stub=new Proxy({}, {get:(o,p)=>p==='list'?async()=>[]:String(p).startsWith("on")?()=>()=>{}:
        async()=>({ok:true,items:[],tasks:[],entries:[],settings:{},version:"0.0.0"})});
        window.suira=new Proxy({},{get:()=>stub});`,
      p => p.evaluate(`(async()=>{
         const canvas=document.createElement('canvas'); canvas.width=804;canvas.height=476;
         const pic=new Image(); pic.className='preview-image';pic.src=canvas.toDataURL();await pic.decode();
         document.getElementById('preview').hidden=false;
         window.notesView=SuiraImageNotes.mount(document.getElementById('preview-body'),pic,{imageNotes:JSON.stringify([{text:'Note',x:.3,y:.4,intent:'key'}])},console.warn);
         notesView.togglePixels();return true
        })()`),
      () => [parseFloat(getComputedStyle(document.querySelector('.in-sheet')).width),
        document.querySelector('.in-fit').textContent, document.querySelector('.in-marks').children[0].style.left],
      ([width, label, left], scale) => {
        assert.ok(Math.abs(width * scale - 804) < .05);
        assert.equal(label, '100%');
        assert.equal(left, '30%');
      });

    await check(browser, 'index?tool=settings', 940, 680,
      `const stub=new Proxy({}, {get:(o,p)=>p==='list'?async()=>[]:String(p).startsWith("on")?()=>()=>{}:
        async()=>({ok:true,items:[],tasks:[],entries:[],settings:{},version:"0.0.0"})});
        window.suira=new Proxy({},{get:()=>stub});`,
      async p => {
        const [x,y] = await p.evaluate(`const help = document.querySelector('.setting-help-inline summary');
          const r=help.getBoundingClientRect();[r.x+5,r.y+5]`);
        for (const type of ['mousePressed','mouseReleased']) {
          await p.send('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1});
        }
        assert.equal(await p.evaluate('help.parentElement.open'),true);
        await p.evaluate('help.parentElement.open=false');
      },
      () => {
        const summary = document.querySelector('.setting-help-inline summary');
        const r = summary.getBoundingClientRect();
        return [r.width,r.height,document.elementFromPoint(r.x+5,r.y+5)===summary];
      }, result=>assert.deepEqual(result,[32,32,true]));

    for (const width of [480,530,560,580,581]) {
      await check(browser,'recorder',width,310,
        `window.suira={recorder:{sources:async()=>({ok:true,sources:[{id:'screen:0',name:'主显示器',kind:'screen',primary:true}]}),
          directory:async()=>({ok:true,path:'C:/demo/很长的录屏保存目录名称'})}}`,
        async p=>{
          await p.evaluate("document.querySelector('.rec-output .glass-select-trigger').focus()");
          for(const [key,windowsVirtualKeyCode] of [['Enter',13],['End',35],['Enter',13]]) {
            for(const type of ['keyDown','keyUp']) await p.send('Input.dispatchKeyEvent',{type,key,windowsVirtualKeyCode});
          }
          assert.equal(await p.evaluate("document.getElementById('rec-format').value"),'mp4');
          await p.evaluate("document.querySelector('.rec-settings summary').focus()");
          for(const type of ['keyDown','keyUp']) await p.send('Input.dispatchKeyEvent',{
            type,key:'Enter',windowsVirtualKeyCode:13,text:type==='keyDown'?'\r':''
          });
          assert.ok(await p.evaluate("document.querySelector('.rec-settings').open"));
          for(const type of ['keyDown','keyUp']) await p.send('Input.dispatchKeyEvent',{type,key:' ',windowsVirtualKeyCode:32});
          assert.ok(await p.evaluate("document.querySelector('.rec-shell').scrollTop=0;!document.querySelector('.rec-settings').open"));
        },
        ()=>{
          const shell=document.querySelector('.rec-shell'), format=document.querySelector('.rec-output .glass-select-trigger');
          const summary=document.querySelector('.rec-settings summary'), r=summary.getBoundingClientRect();
          return [format.offsetWidth>=120,format.offsetHeight>=32,format.innerText.includes('MP4'),
            shell.scrollWidth<=shell.clientWidth,r.height>=32,r.bottom<=shell.getBoundingClientRect().bottom,
            document.elementFromPoint(r.x+6,r.y+4)===summary];
        },result=>assert.ok(result.every(Boolean),JSON.stringify(result)));
    }

    await check(browser,'stepshot',520,420,
      `window.suira={stepshot:{state:async()=>({ok:true,status:{recording:false},steps:[]}),
        onStatus:cb=>window.change=cb,onStep:cb=>window.add=cb}}`,
      async p=>{
        assert.ok(await p.evaluate(`const sub=document.getElementById('ss-subtitle');
          sub.title && sub.scrollWidth<=sub.clientWidth && sub.textContent.includes('截图')`));
        assert.ok(await p.evaluate(`change({recording:true});
          sub.scrollWidth<=sub.clientWidth && sub.textContent.includes('停止记录') &&
            document.getElementById('ss-empty').innerText.includes('等待第一次点击')`));
        await p.evaluate(`add({status:{recording:false},step:{id:'1',index:1,caption:'说明',x:1,y:2}});true`);
      },
      ()=>{
        const sub=document.getElementById('ss-subtitle');
        return [sub.scrollWidth<=sub.clientWidth,sub.textContent.includes('导出'),!!sub.title,
          document.getElementById('ss-start').innerText,document.getElementById('ss-stop').innerText];
      },result=>assert.deepEqual(result,[true,true,true,'开始记录','停止记录']));

    await check(browser, 'recorder', 620, 382,
      `window.suira={recorder:{sources:async()=>({ok:true,sources:[{id:"screen:0",name:"主显示器",kind:"screen",primary:true}]}),
        directory:async()=>({ok:true,path:"C:/demo"})}}`,
      async p => {
        for (const type of ['keyDown', 'keyUp']) await p.send('Input.dispatchKeyEvent', { type, key: 'Tab', windowsVirtualKeyCode: 9 });
      },
      () => {
        const btn = document.querySelector('#rec-win-min'), field = document.querySelector('.rec-field-caption');
        const shell = document.querySelector('.rec-shell');
        return [getComputedStyle(field).fontSize, btn.offsetWidth, btn.offsetHeight, btn.querySelector('svg').getBoundingClientRect().width,
          btn === document.activeElement, getComputedStyle(btn).outlineStyle, shell.scrollWidth <= shell.clientWidth];
      },
      r => assert.deepEqual(r, ['12px', 32, 28, 14, true, 'solid', true]));

    for (const width of [375, 648]) {
      await check(browser, 'long-capture', width, 104,
        `window.suira={longCapture:{onState:()=>{},state:async()=>({frames:13,width:1920,height:12345,
          message:"正在采集，请继续向下滚动",stage:"capturing"})}}`, async () => {},
        () => {
          const size = document.querySelector('#long-size');
          return [size.textContent.includes('12345'), size.scrollWidth <= size.clientWidth,
            [...document.querySelectorAll('.hud-button')].filter(b => b.offsetWidth).every(b => {
              const r = b.getBoundingClientRect();
              return r.right <= innerWidth && r.bottom <= innerHeight && r.height >= 24;
            })];
        },
        r => assert.deepEqual(r, [true, true, true]));
    }
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
