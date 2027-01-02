'use strict';
// Run real, hidden Electron windows with synthetic inputs and no connection to the user store.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setTimeout: wait } = require('node:timers/promises');

if (!process.versions.electron) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-interaction-'));
  const env = { ...process.env, SUIRA_TEST_LOG: path.join(profile, 'run.log') };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_PATH;
  const entry = path.join(profile, 'safety.cjs');
  try {
    fs.mkdirSync(path.join(profile, 'data'));
    fs.writeFileSync(entry, 'require(' + JSON.stringify(__filename) + ');');
    const exe = [process.env.SUIRA_ELECTRON, 'C:\\suira-electron\\electron.exe', path.join(os.homedir(), 'suira-electron-dist', 'electron.exe')]
      .find(file => file && fs.existsSync(file)) || require('electron');
    const result = require('node:child_process').spawnSync(exe,
      ['--user-data-dir=' + path.join(profile, 'data'), entry], { cwd: profile, env, windowsHide: true, encoding:'utf8', timeout: 60000 });
    if (fs.existsSync(env.SUIRA_TEST_LOG)) console.log(fs.readFileSync(env.SUIRA_TEST_LOG,'utf8'));
    if (result.error) throw result.error;
    if (result.status !== 0) throw Error('Electron exited ' + result.status + ': ' + result.stderr.slice(-1200));
  } finally {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
} else {
  const { app, BrowserWindow, ipcMain } = require('electron');
  const { createWindowBoundary } = require('../lib/window-ipc');
  const srcDir = path.join(__dirname, '../src');
  let discard = false;
  const log = line => fs.appendFileSync(process.env.SUIRA_TEST_LOG, line+'\n');
  log('Electron ' + process.versions.electron);
  const prompts = [];
  const boundary = createWindowBoundary({
    ipcMain, BrowserWindow, srcDir,
    confirmDiscard(_win, role) { prompts.push(role); return discard; }
  });
  async function until(test) {
    for (let i = 0; i < 100; i++) {
      if (await test()) return;
      await wait(30);
    }
    throw Error('Timed out: ' + test);
  }
  async function runWindow(role, file, fixture, run) {
    const win = boundary.create(role, { width: 980, height: 640, show: false, webPreferences: { backgroundThrottling: false } });
    const wc = win.webContents;
    const evaluate = code => wc.executeJavaScript(code, true);
    const errors = [];
    await win.loadURL('about:blank');
    wc.debugger.attach('1.3');
    const send = (name, args) => wc.debugger.sendCommand(name, args);
    wc.debugger.on('message', (_event, name, data) => {
      if (name === 'Runtime.exceptionThrown') errors.push(data.exceptionDetails.exception?.description || data.exceptionDetails.text);
    });
    await send('Runtime.enable');
    await send('Page.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'window.calls=[];window.accept=false;window.confirm=()=>window.accept;(' + fixture.toString() + ')()'
    });
    async function key(key, windowsVirtualKeyCode, modifiers = 0) {
      for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key, windowsVirtualKeyCode, modifiers,
        text: type === 'keyDown' && key === 'Enter' ? '\r' : '' });
    }
    async function checkClose(afterVeto) {
      const count = prompts.length;
      discard = false;
      win.close();
      await until(() => prompts.length > count);
      assert.equal(prompts.at(-1), role);
      assert.ok(!win.isDestroyed());
      if (afterVeto) await afterVeto();
      discard = true;
      win.close();
      await until(() => win.isDestroyed());
      assert.equal(prompts.length, count + 2);
    }
    try {
      if (file === 'index') {
        // Mount only the settings cards so no other workbench APIs or user data are needed.
        const html = fs.readFileSync(path.join(srcDir, 'index.html'), 'utf8');
        const cards = ['library-tools','scene-tools'].map(id => {
          const start = html.lastIndexOf('<section', html.indexOf('id="' + id + '"'));
          assert.ok(start >= 0);
          return html.slice(start, html.indexOf('</section>',start)+10);
        });
        await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<main class="page">'+cards.join('')+'</main>'));
        await evaluate(fs.readFileSync(path.join(srcDir, 'library-tools.js'), 'utf8'));
      } else {
        await win.loadFile(path.join(srcDir, file + '.html'));
      }
      await run(evaluate, key, checkClose, send).catch(error => { if(errors.length) log(errors.join('\n')); throw error; });
      assert.deepEqual(errors, []);
      log('PASS Electron ' + role);
    } finally {
      if (!win.isDestroyed()) win.destroy();
    }
  }

  async function checkCapturePicker() {
    // Exercise the production main-process path without booting the app or touching the store.
    const main = fs.readFileSync(path.join(srcDir, '../main.js'), 'utf8');
    const body = main.slice(main.indexOf('async function completeCapture('), main.indexOf('function createLongPickerWindow('));
    const session = { collectionTarget: { ask:true } };
    const events = [];
    const context = {
      isQuitting:false, capturePayload:session,
      overlayWindow: {
        hide:()=>events.push('hide'), show:()=>events.push('show'), focus:()=>events.push('focus'),
        isDestroyed:()=>false, setAlwaysOnTop:()=>{}
      },
      hideOverlayWindow() { events.push('release'); context.capturePayload = null; },
      nativeImage:{createFromDataURL:()=>({isEmpty:()=>false})},
      quickCollect:{
        resolveGesture:async()=>context.task,
        collect:async()=>{
          events.push('collect');
          if (context.fail) throw Error('disk');
          return {ok:true,ids:['item']};
        }
      },
      captureWorkflow:null, collectionFailure:()=>({ok:false})
    };
    const complete = require('node:vm').runInNewContext(body + '\ncompleteCapture',context);
    const run = () => complete('test','shelf',session);
    assert.ok((await run()).canceled);
    assert.deepEqual(events.splice(0),['hide','show','focus']);
    context.task='task';
    context.fail=true;
    assert.equal((await run()).ok,false);
    assert.deepEqual(events.splice(0),['hide','collect','show','focus']);
    context.fail=false;
    assert.ok((await run()).ok);
    assert.deepEqual(events.splice(0),['hide','collect','release']);
    context.capturePayload=session;
    context.quickCollect.resolveGesture=async()=>{ context.capturePayload={}; return 'stale'; };
    assert.ok((await run()).canceled);
    assert.deepEqual(events,['hide']);
    log('PASS capture picker cancellation, failure, success and stale session');
  }

  async function check() {
    await checkCapturePicker();
    await runWindow('overlay', 'overlay', () => {
      const screen = document.createElement('canvas');
      screen.width=980;
      screen.height=640;
      screen.getContext('2d').fillRect(0,0,980,640);
      window.suira = {
        colors:{pick:async () => { calls.push('color');return {ok:true}; }},
        longCapture:{start:async () => { calls.push('long');return new Promise(resolve=>{window.complete=resolve;}); }},
        capture:{
          getData:async () => ({dataUrl:screen.toDataURL(),size:{width:980,height:640},scaleFactor:1}),
          finish:async p => {
            calls.push(p.action);
            if (window.gated) return {ok:false,proRequired:true,features:['水印']};
            if (p.action === 'shelf') return {ok:false,canceled:true};
            if (window.holdCopy && p.action === 'copy') return new Promise(resolve=>{ window.complete=resolve; });
            if (p.action === 'save') return new Promise(resolve => { window.complete=resolve; });
            return {ok:true};
          }
        }
      };
    }, async (e,key,_close,send) => {
      await until(()=>e('!!state.image'));
      assert.deepEqual(await e(`(async()=>{
        const original=window.suira.capture.getData;
        const bgra=new Uint8Array(980*640*4);
        for(let p=0;p<bgra.length;p+=4) bgra.set([31,68,211,255],p);
        window.suira.capture.getData=async()=>({bgra,tileSize:{width:980,height:640},size:{width:980,height:640},scaleFactor:1});
        try {
          await handleShown();
          return [state.image.width,state.image.height,sampleColor({x:12,y:10}).hex,!!state.payload.bgra];
        } finally {window.suira.capture.getData=original;await handleShown();}
      })()`),[980,640,'#D3441F',false]);
      const mouse=(type,x,y,buttons=1)=>send('Input.dispatchMouseEvent',{type,x,y,button:'left',buttons,clickCount:1});
      async function drag(x,y,x2,y2) {
        await mouse('mousePressed',x,y);
        await mouse('mouseMoved',x2,y2);
        await mouse('mouseReleased',x2,y2,0);
      }
      await drag(50,100,380,310);
      await until(()=>e('!toolDock.hidden'));
      const motion = value => send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value}]});
      await motion('no-preference');
      await e(`window.cue = selector => toolDock.querySelector(selector).querySelector('svg').getAnimations()
        .find(a=>a.id==='dock-action'); true`);
      assert.deepEqual(await e(`(() => {
        const pen = toolDock.querySelector('[data-tool=pen]');
        setTool('select');
        pen.click();
        const animation = cue('[data-tool=pen]');
        pen.click();
        return [pen.ariaPressed,!!animation,animation===cue('[data-tool=pen]'),
          getComputedStyle(pen,'::before').height];
      })()`),['true',true,true,'2px']);
      await motion('reduce');
      assert.ok(await e(`setTool('ellipse'); !cue('#shape-tool-btn') &&
        document.querySelector('#shape-tool-btn svg').getAttribute('aria-hidden')==='true'`));
      await motion('no-preference');
      await key('p',80);
      await wait(240);
      assert.ok(await e(`[toolDock,toolOptions].every(el=>el.getBoundingClientRect().top>=310)
        && [...document.querySelectorAll('#color-popover button')].every(el=>el.offsetWidth>=24 && el.offsetHeight>=24)`));
      await drag(90,130,200,200);
      const original = await e('JSON.stringify([state.selection,state.annotations])');
      assert.equal(await e('state.annotations.length'),1);
      const history = await e(`(() => {
        undo();
        const back=cue('[data-action=undo]');
        undo();
        const unchanged=back===cue('[data-action=undo]');
        redo();
        const forward=cue('[data-action=redo]');
        return [unchanged,back?.effect.getKeyframes()[1].transform,forward?.effect.getKeyframes()[1].transform,
          actionToast.textContent,JSON.stringify([state.selection,state.annotations])];
      })()`);
      assert.deepEqual(history,[true,'translateX(-2px) rotate(-9deg)','translateX(2px) rotate(9deg)','已重做一步',original]);
      await key('a',65,2);
      assert.equal(await e('state.annotations.length'),1);
      assert.equal(await e('state.selection.w'),await e('innerWidth'));
      await key('z',90,2);
      assert.equal(await e('JSON.stringify([state.selection,state.annotations])'),original);
      await key('Delete',46);
      assert.equal(await e('state.selection'),null);
      await drag(90,125,260,225);
      await key('z',90,2);
      assert.equal(await e('JSON.stringify([state.selection,state.annotations])'),original);
      await key('y',89,2);
      assert.equal(await e('state.selection.w'),170);
      await key('z',90,2);
      await mouse('mouseMoved',100,150,0);
      await until(()=>e('!magnifier.hidden'));
      await key('c',67,2);
      await key('C',67,8);
      assert.deepEqual(await e('calls'),['copy','color']);
      await key('u',85);
      assert.equal(await e('state.tool'),'sticker');
      await key('j',74);
      assert.equal(await e('calls.at(-1)'),'shelf');
      assert.ok(await e("actionToast.textContent.includes('取消加入任务')"));
      assert.equal(await e('JSON.stringify([state.selection,state.annotations])'),original);
      await e('window.holdCopy=true;setTool("pen");true');
      const before = await e('JSON.stringify([state.selection,state.annotations,state.undoStack])');
      await key('c',67,2);
      await until(()=>e('typeof window.complete==="function"'));
      await drag(130,180,230,210);
      await key('z',90,2);
      await key('Delete',46);
      await key('c',67,2);
      assert.equal(await e('JSON.stringify([state.selection,state.annotations,state.undoStack])'),before);
      assert.equal(await e('calls.filter(x=>x==="copy").length'),2);
      await e('complete({ok:false,error:"复制失败"});true');
      await until(()=>e('!toolDock.hasAttribute("aria-busy")'));
      await drag(130,180,230,210);
      assert.equal(await e('state.annotations.length'),2);
      await key('s',83);
      await key('s',83);
      assert.equal(await e("calls.filter(x=>x==='save').length"),1);
      await until(()=>e("actionToast.dataset.pending==='export'"));
      await drag(100,150,180,200);
      assert.equal(await e('state.annotations.length'),2);
      assert.equal(await e('actionToast.textContent'), '正在保存截图…');
      assert.equal(await e("getComputedStyle(actionToast,'::before').display"),'none','导出时只显示一个进度圈');
      assert.deepEqual(await e(`(() => {
        const save=toolDock.querySelector('[data-action=save]');
        return [save.ariaBusy,save.ariaDisabled,getComputedStyle(save.querySelector('svg')).animationName,
          !!save.querySelector('.icon-copied')];
      })()`),['true','true','icon-refresh',false]);
      assert.equal(await e('getComputedStyle(toolDock).animationName'), 'none');
      await e("complete({ok:false,error:'失败'});window.gated=true;true");
      await until(()=>e("actionToast.textContent==='失败' && !actionToast.dataset.pending && !toolDock.hasAttribute('aria-busy')"));
      assert.ok(await e("!toolDock.querySelector('.is-processing, .icon-copied, [aria-busy=true]')"));
      await e("document.querySelector('[data-action=save]').focus()");
      await key('s',83);
      await until(()=>e("!document.querySelector('#pro-export-gate').hidden"));
      for(let i=0;i<5;i++) {
        await key('Tab',9);
        assert.ok(await e("!!document.activeElement.closest('#pro-export-gate')"));
      }
      await key('j',74);
      assert.equal(await e('calls.at(-1)'),'save');
      await key('Escape',27);
      assert.ok(await e("document.querySelector('#pro-export-gate').hidden"));
      assert.equal(await e("document.activeElement.dataset.action"),'save');
      await e("window.gated=false; document.activeElement.click(); complete({ok:false,canceled:true});true");
      await until(()=>e("actionToast.textContent.includes('已取消保存')"));
      assert.ok(await e("!toolDock.querySelector('.is-processing,.icon-copied')"));
      await e("document.activeElement.click(); complete({ok:true});true");
      await until(()=>e("!!document.querySelector('[data-action=save] .icon-copied')"));
      await e("for(let i=0;i<2;i++)toolDock.querySelector('[data-action=long]').click();true");
      await until(()=>e("actionToast.textContent==='正在准备长截图…'"));
      assert.equal(await e("calls.filter(x=>x==='long').length"),1);
      assert.ok(await e("!toolDock.querySelector('.icon-copied')"));
      await e("complete({ok:false,error:'选区太小'});true");
      await until(()=>e("actionToast.textContent==='选区太小' && !toolDock.ariaBusy"));
      assert.equal(await e('state.annotations.length'),2);
      await e("toolDock.querySelector('[data-action=save]').click(); releaseOverlay(); complete({ok:true});true");
      assert.ok(await e("!toolDock.ariaBusy && !toolDock.querySelector('.is-processing, .icon-copied, [aria-busy=true]')"));
    });
    await runWindow('recorder','recorder',()=>{
      window.suira={recorder:{
        sources:async()=>[{id:'screen:1',kind:'screen',name:'测试画面'}],
        directory:async()=>({ok:true,path:'C:/Sample/videos/Captures'}),setMode:async()=>({ok:true}),access:async()=>({pro:true,voice:true})
      }};
      navigator.mediaDevices.getUserMedia=async()=>{
        const canvas=document.createElement('canvas');
        canvas.width=320;
        canvas.height=180;
        const ctx=canvas.getContext('2d');
        setInterval(()=>ctx.fillRect(0,0,320,180),40);
        return canvas.captureStream(25);
      };
    },async(e,key,checkClose,send)=>{
      await until(()=>e('!!document.getElementById("rec-source").value'));
      assert.equal(await e("document.querySelector('#rec-path').textContent"),'Captures');
      assert.equal(await e("document.querySelector('#rec-delay').textContent"),'无倒计时');
      await e(`const createPalette=SuiraGifPalette.desktopPalette;
        window.framesCaptured=0;
        SuiraGifPalette.desktopPalette=(rgba)=>{
          const palette=createPalette(rgba);
          return {...palette,quantize(data){ const pixels=palette.quantize(data); framesCaptured++; return pixels; }};
        };
        document.getElementById('rec-format').value='gif';
        document.getElementById('rec-start').click();true`);
      await until(()=>e('!document.getElementById("rec-stop").disabled'));
      await until(()=>e('framesCaptured >= 2'));
      const pill = () => e(`(() => {
        const dot = getComputedStyle(document.querySelector('#rec-recording-controls .rec-live-dot'));
        const label = document.querySelector('#rec-pill-label');
        return [document.querySelector('#rec-shell').dataset.phase, label.textContent, label.role,
          document.querySelector('#rec-pill-timer').getBoundingClientRect().x,
          dot.borderLeftWidth === dot.borderRightWidth && parseFloat(dot.borderLeftWidth) >= 2 &&
            parseFloat(dot.width) - 2 * parseFloat(dot.borderLeftWidth) >= 1.5,
          dot.animationName, dot.animationIterationCount,
          document.querySelector('#rec-stop').getBoundingClientRect().right <= innerWidth];
      })()`);
      for (const [width,deviceScaleFactor,scheme,motion] of [
        [460,1,'light','no-preference'], [400,1.5,'dark','no-preference'], [400,2,'light','reduce']
      ]) {
        await send('Emulation.setDeviceMetricsOverride',{width,height:92,deviceScaleFactor,mobile:false});
        await send('Emulation.setEmulatedMedia',{features:[
          {name:'prefers-color-scheme',value:scheme},{name:'prefers-reduced-motion',value:motion}
        ]});
        const live = await pill();
        assert.deepEqual(live.slice(0,3), ['recording','正在录制','status']);
        assert.deepEqual(live.slice(5), [motion === 'reduce' ? 'none' : 'rec-dot-pulse','1',true]);
        const frameCount = await e("document.querySelector('#rec-pause').click(), framesCaptured");
        const paused = await pill();
        assert.deepEqual(paused.slice(0,6), ['paused','已暂停','status',live[3],true,'none']);
        await e('new Promise(resolve => setTimeout(resolve, 250))');
        assert.equal(await e('framesCaptured'), frameCount);
        await e("document.querySelector('#rec-pause').click()");
        assert.deepEqual(await pill(), live);
        await until(()=>e('framesCaptured > ' + frameCount));
      }
      await send('Emulation.clearDeviceMetricsOverride');
      await send('Emulation.setEmulatedMedia',{features:[]});
      await e("document.getElementById('rec-cancel').click()");
      assert.equal(await e("document.getElementById('rec-shell').dataset.stage"),'recording');
      await e("document.getElementById('rec-stop').click()");
      assert.equal(await e("document.getElementById('rec-shell').dataset.stage"),'review',await e("document.getElementById('rec-status').textContent"));
      await e("document.getElementById('rec-discard').click()");
      assert.equal(await e("document.getElementById('rec-shell').dataset.stage"),'review');
      await checkClose();
    });
    await runWindow('ocrWindow', 'ocr-window', () => {
      window.suira = { ocrWindow: { onData: cb => window.load = cb }, window: { close: () => calls.push('close') } };
    }, async (e, key, checkClose, send) => {
      await e(`load({mode:'ocr',seq:1,dataUrl:document.createElement('canvas').toDataURL(),text:'原始识别\\n第二行'});const ed=document.querySelector('#ocr-win-editor');ed.focus();ed.select();true`);
      const initialWidth=await e("document.querySelector('#ocr-win-left').offsetWidth");
      await e("const divider=document.querySelector('#ocr-divider');divider.focus()");
      await key('ArrowLeft',37);
      assert.equal(await e("document.querySelector('#ocr-win-left').offsetWidth"),initialWidth-12);
      await e("ed.focus();ed.select()");
      const edited = '手动校正的第 1 行\n第二行';
      await send('Input.insertText', { text: edited });
      assert.equal(await e("document.querySelector('#ocr-source-kind').textContent"),'已校正');
      await key('z',90,2);
      assert.equal(await e('ed.value'), '原始识别\n第二行');
      await key('y',89,2);
      assert.equal(await e('ed.value'), edited);
      await e(`const merge=document.querySelector('#ocr-merge-btn');merge.click();merge.click();true`);
      assert.equal(await e('ed.value'), edited);
      await e('load({seq:2,text:"新结果"});true');
      assert.equal(await e('ed.value'), edited);
      await e("merge.click();ed.value='二次校正';ed.dispatchEvent(new Event('input'));merge.click();merge.click();true");
      assert.equal(await e('ed.value'), '二次校正');
      await e("document.querySelector('#ocr-table-preview').hidden=false");
      await key('Escape',27);
      assert.deepEqual(await e('calls'), []);
      await key('Escape', 27);
      assert.deepEqual(await e('calls'), ['close']);
      await checkClose();
    });
    await runWindow('ocrWindow', 'ocr-window', () => {
      window.pending=[];
      const delay = name => new Promise((resolve,reject)=>{
        calls.push(name);
        pending.push({resolve,reject});
      });
      window.suira={
        ocrWindow:{onData:cb=>window.load=cb,copyText:delay,copyImage:()=>delay('image'),toShelf:payload=>delay(payload.text)},
        ocr:{extractTable:payload=>delay(payload.copyFormat)}
      };
    },async e=>{
      await e(`const el=id=>document.getElementById('ocr-'+id), statusEl=el('win-status'),
        copy=el('copy-all'), table=el('table-btn'), editor=el('win-editor'),
        done=(i,result={ok:true})=>pending[i].resolve(result);
        load({seq:1,text:'旧结果'});copy.click();load({seq:2,text:'新结果'});done(0);true`);
      assert.deepEqual(await e('[calls,statusEl.textContent]'),[['旧结果'],'']);
      await e(`copy.click();editor.value='手动编辑';editor.dispatchEvent(new Event('input'));
        pending[1].reject(Error('旧错误'));true`);
      assert.equal(await e('statusEl.textContent'),'');
      await e("copy.click();done(2);true");
      assert.equal(await e('statusEl.textContent'),'已复制全文');
      assert.ok(await e("!!copy.querySelector('svg.icon-copied')"));
      await e(`window.accept=true;
        load({seq:3,mode:'translate',text:'原文',translatedText:'Translated'});
        copy.click();document.querySelector('[data-tab=source]').click();done(3);true`);
      assert.equal(await e('statusEl.textContent'),'');
      assert.equal(await e("!!copy.querySelector('svg.icon-copied')"),false,'switching views clears copy success');
      await e(`el('copy-source-btn').click();load({seq:4,text:'表格一'});table.click();table.click();done(4);true`);
      await wait(2850);
      const busy = '[statusEl.textContent,table.disabled,table.getAttribute("aria-busy"),table.innerText.trim()]';
      const expected = ['正在分析表格结构…',true,'true','分析中…'];
      assert.deepEqual(await e(busy),expected);
      assert.deepEqual(await e('calls.slice(3)'),['Translated','原文','excel']);
      await e(`load({seq:5,text:'表格二'});
        table.dispatchEvent(new MouseEvent('click',{shiftKey:true}));
        done(5,{ok:true,isTable:true,markdown:'旧表格'});true`);
      assert.deepEqual(await e(busy),expected);
      assert.deepEqual(await e('[editor.value,calls.at(-1)]'),['表格二','markdown']);
      await e("pending[6].reject(Error('未能提取表格'));true");
      assert.deepEqual(await e(busy),['未能提取表格',false,null,'提取表格']);
      await e(`table.click();done(7,{ok:true,isTable:true,rowCount:2,colCount:3,tsv:'当前表格'});true`);
      assert.deepEqual(await e('[editor.value,table.disabled,statusEl.dataset.tone]'),['当前表格',false,'ok']);
      await e(`load({seq:6,mode:'translate',text:'原文',translatedText:'Example',
        dataUrl:document.createElement('canvas').toDataURL(),
        boxes:[{x:8,y:8,w:100,h:25,text:'原文',translated:'Example'}]});true`);
      await until(()=>e("el('win-img').naturalWidth>0"));
      await e("el('copy-image-btn').click();load({seq:7,text:'第七份'});copy.click();done(9);true");
      assert.deepEqual(await e('[calls.slice(8),statusEl.textContent]'),[['image','第七份'],'已复制全文']);
      await e("done(8,{ok:false,error:'旧译图复制失败'});true");
      assert.equal(await e('statusEl.textContent'),'已复制全文');
      await e(`const shelf=el('shelf-btn'), transShelf=el('trans-shelf-btn'),
        added=()=>!!document.querySelector('.icon-task-added'),
        taskIcon=shelf.querySelector('svg').innerHTML;
        shelf.click();shelf.click();true`);
      assert.deepEqual(await e("[calls.length,shelf.ariaBusy,shelf.ariaDisabled,added(),!!copy.querySelector('.icon-copied')]"),
        [11,'true','true',false,false]);
      await e("done(10,{canceled:true});true");
      assert.deepEqual(await e('[statusEl.textContent,shelf.ariaBusy,shelf.ariaDisabled,added()]'),['已取消',null,null,false]);
      await e("shelf.click();done(11);true");
      assert.deepEqual(await e('[statusEl.textContent,added(),shelf.querySelector("svg").innerHTML!==taskIcon]'),['已加入任务',true,true]);
      await e("editor.value='改过';editor.dispatchEvent(new Event('input'));true");
      assert.deepEqual(await e('[added(),shelf.querySelector("svg").innerHTML===taskIcon]'),[false,true]);
      await e("shelf.click();load({seq:8,text:'另一份'});done(12);true");
      assert.deepEqual(await e('[added(),statusEl.textContent]'),[false,'']);
      await e("shelf.click();pending[13].reject(Error('写入失败'));true");
      assert.deepEqual(await e('[added(),statusEl.dataset.tone,shelf.ariaBusy]'),[false,'error',null]);
      await e("load({seq:9,mode:'translate',text:'原文',translatedText:'Hello'});transShelf.click();done(14);true");
      assert.deepEqual(await e("[calls.at(-1),!!transShelf.querySelector('.icon-task-added')]"),['Hello',true]);
      await e("document.querySelector('[data-tab=source]').click();true");
      assert.equal(await e('added()'),false);
      log('PASS task feedback on confirmed source and translation only, duplicate clicks, cancel, failure and stale results');
    });
    await runWindow('text', 'text-tools', () => {
      window.suira = {
        textTools: { onInput() {}, initial: async () => ({mode:'convert',text:'原文'}), transform: async text => ({ok:true,text}) },
        content: { addText: async () => { calls.push('save'); return {ok:true,item:{id:'x'}}; } },
        actions: { run: async () => ({ok:true}) }
      };
    }, async (e, key, checkClose) => {
      await e(`const src=document.querySelector('#tool-source'),out=document.querySelector('#tool-result');
        out.value='手动修改';out.oninput();src.value+='！';src.oninput();true`);
      await wait(450);
      assert.equal(await e('out.value'), '手动修改');
      await key('Enter',13,2);
      assert.equal(await e('out.value'), '手动修改');
      await e(`const copy=document.querySelector('#tool-copy');copy.click();copy.click();true`);
      assert.deepEqual(await e('calls'), ['save']);
      await e("out.value+='2';out.oninput();true");
      await checkClose();
    });
    await runWindow('text', 'text-tools', () => {
      window.suira = {
        textTools:{ onInput:fn=>{window.replace=fn;}, initial:async()=>({text:'原文',mode:'convert'}),transform:async text=>({ok:true,text}) },
        workspace:{clipboard:async()=>({ok:true,text:'粘贴内容'})},
        content:{list:async()=>[{id:'img'}]}, ocr:{recognizeItem:async()=>({ok:true,output:{text:'图片文字'}})}
      };
    }, async(e,key,checkClose)=>{
      await until(()=>e("document.getElementById('tool-source').value==='原文'"));
      await e(`const el=id=>document.getElementById('tool-'+id), field=el('source');
        field.value='原文草稿';field.oninput();true`);
      for(const action of ['clipboard','image']) {
        await e('el("'+action+'").onclick()');
        assert.equal(await e('field.value'),'原文草稿');
      }
      await e("replace({mode:'convert',text:'截图输入'})");
      assert.equal(await e('field.value'),'原文草稿');
      await e("el('clear').click();el('restore').click();window.accept=true;el('clipboard').onclick()");
      assert.equal(await e('field.value'),'粘贴内容');
      await e("field.value='再次修改';field.oninput();el('image').onclick()");
      assert.equal(await e('field.value'),'图片文字');
      await e("field.value+='！';field.oninput();true");
      await checkClose();
    });
    await runWindow('longCapture', 'long-capture', () => {
      window.suira = { longCapture: { onState: cb => window.update = cb,
        state: () => new Promise(resolve => {window.initial=resolve;}),
        command: async cmd => {
          calls.push(cmd);
          if (cmd==='finish') return new Promise((_resolve,reject)=>{ window.failFinish=reject; });
          if (cmd==='pause'||cmd==='autoscroll') return new Promise(resolve=>{window.complete=resolve;});
        } } };
    }, async (e, key, _close, send) => {
      await key('Enter',13);
      assert.deepEqual(await e('calls'), []);
      for (const [width,deviceScaleFactor,scheme,motion] of [
        [648,1,'light','no-preference'],[480,1.5,'dark','no-preference'],[375,2,'light','reduce']
      ]) {
        await send('Emulation.setDeviceMetricsOverride',{width,height:104,deviceScaleFactor,mobile:false});
        await send('Emulation.setEmulatedMedia',{features:[
          {name:'prefers-color-scheme',value:scheme},{name:'prefers-reduced-motion',value:motion}
        ]});
        const frame = await e(`(() => {
          update({frames:${deviceScaleFactor*2},width:1024,height:3024,stage:'capturing',canAutoScroll:false});
          const dot=document.querySelector('.hud-dot');
          const cue=dot.getAnimations().find(a=>a.id==='long-frame');
          update({message:'继续向下滚动'});
          const fits=[...document.querySelectorAll('.hud-button,#long-message')].every(el=>{
            const box=el.getBoundingClientRect();
            return box.width>0 && box.left>=0 && box.right<=innerWidth && box.bottom<=innerHeight;
          });
          return [!!cue,cue===dot.getAnimations().find(a=>a.id==='long-frame'),fits];
        })()`);
        assert.deepEqual(frame,[motion!=='reduce',true,true],'long HUD '+width);
      }
      await e("initial({frames:0,stage:'preparing'});true");
      assert.ok(await e("document.getElementById('long-size').textContent.includes('4 段')"));
      await key(' ',32);
      await key(' ',32);
      assert.equal(await e("document.querySelector('#long-pause').ariaBusy"),'true');
      await e("update({paused:true,stage:'misaligned'});complete({ok:true});true");
      assert.equal(await e("document.querySelector('#long-pause-label').textContent"),'继续');
      assert.ok(await e("document.body.classList.contains('is-paused') && !document.querySelector('.hud-dot').getAnimations().length"));
      await key(' ',32);
      await e(`update({paused:false,stage:'capturing',canAutoScroll:true});
        document.querySelector('#long-autoscroll').click();document.querySelector('#long-autoscroll').click();true`);
      assert.deepEqual(await e('calls'),['pause','resume','autoscroll']);
      await e("update({autoScrolling:true});complete({ok:true});true");
      assert.equal(await e("document.querySelector('#long-autoscroll').ariaPressed"),'true');
      await e("update({stage:'finishing',autoScrolling:false,paused:true});true");
      assert.ok(await e("document.querySelector('#long-finish').disabled && !document.querySelector('[data-command=cancel]').disabled"));
      await e("update({stage:'paused'});calls.length=0;document.querySelector('[data-command=cancel]').focus()");
      await key('Enter',13);
      await e("document.querySelector('#long-finish').focus()");
      await key(' ',32);
      await key('Enter',13);
      assert.deepEqual(await e('calls'), ['cancel','finish']);
      assert.equal(await e("document.querySelector('#long-finish').getAttribute('aria-busy')"),'true');
      await e('failFinish(Error("offline"))');
      assert.equal(await e("document.querySelector('#long-finish').disabled"),false);
      assert.ok(await e("document.querySelector('#long-message').textContent.includes('再次点击')"));
      await e("document.querySelector('#long-finish').click()");
      await key('Escape',27);
      assert.equal(await e('calls.at(-1)'),'cancel');
    });
    await runWindow('pin', 'pin', () => {
      const url=document.createElement('canvas').toDataURL();
      window.pinApi = { getData: async () => ({ok:true,data:{kind:'image',url,width:300,height:150}}),
        collapse: () => {}, ocrRegion: () => new Promise(resolve=>window.finishScan=resolve),
        readClipboardImage:async()=>({ok:true,dataUrl:url}),
        setPassthrough: async () => { calls.push('passthrough'); return {ok:true}; },
        copy: async () => ({ok:true}) };
    }, async (e, key) => {
      await e("document.querySelector('#copy').addEventListener('click',()=>calls.push('copy'));document.querySelector('#copy').focus()");
      await key(' ',32);
      assert.deepEqual(await e('calls'), ['copy']);
      await e(`let copyWrites=0,releaseCopy;
        pinApi.copy=()=>new Promise(resolve=>{copyWrites++;releaseCopy=resolve});
        const copyButton=document.querySelector('#copy');
        copyButton.click();copyButton.click();true`);
      assert.deepEqual(await e("[copyWrites,copyButton.ariaBusy,!!copyButton.querySelector('.icon-copied')]"),[1,'true',false]);
      await e('releaseCopy({ok:false});true');
      assert.deepEqual(await e("[copyButton.ariaBusy,!!copyButton.querySelector('.icon-copied')]"),[null,false]);
      await e(`const pinButton=id=>document.getElementById(id),
        startScan=()=>{pinButton('ocr-btn').click();document.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}))},
        scanState=()=>[pinButton('ocr-btn').ariaBusy,!!document.querySelector('#ocr-btn .icon-scanning'),
          pinButton('pin-surface').classList.contains('is-ocr-scanning')];
        pinButton('pin-image').decode().then(startScan)`);
      assert.deepEqual(await e('scanState()'),['true',true,true]);
      await e("const oldScan=finishScan;pinButton('collapse').click();true");
      assert.deepEqual(await e('scanState()'),[null,false,false]);
      assert.ok(await e("pinButton('pin-notice').hidden"));
      await e("pinButton('restore').click();startScan();oldScan({ok:true,text:'旧识别结果'});true");
      assert.deepEqual(await e('scanState()'),['true',true,true]);
      await e("finishScan({ok:false,error:'识别失败'});true");
      assert.deepEqual(await e('scanState()'),[null,false,false]);
      assert.ok(await e("pinButton('pin-ocr-result').hidden"));
      await e("startScan();finishScan({ok:true,text:'本次文字'});true");
      assert.deepEqual(await e('scanState()'),[null,false,false]);
      assert.equal(await e("pinButton('pin-ocr-text').value"),'本次文字');
      await e("document.querySelector('#pin-image').decode().then(()=>document.querySelector('#diff-btn').click())");
      await until(()=>e("!document.querySelector('#pin-diff-bar').hidden"));
      await e("document.querySelector('[data-diff-mode=split]').click();const handle=document.querySelector('#pin-split-handle');handle.focus()");
      for (const [name, code, position] of [['Home',36,'2'],['ArrowRight',39,'3'],['End',35,'98'],['ArrowLeft',37,'97']]) {
        await key(name,code);
        assert.equal(await e("handle.getAttribute('aria-valuenow')"),position);
      }
    });
    await runWindow('lanShare', 'lan-share', () => {
      const status={running:true,url:'http://example.invalid',sharedItems:[{id:'a',name:'测试图片',kind:'image'}]};
      window.suira={window:{close:()=>{window.closing=true;}},lanTransfer:{
        status:async()=>status,
        shareText:async()=>new Promise(resolve=>{calls.push('send');window.sent=resolve;}),
        removeShared:async()=>new Promise(resolve=>{calls.push('remove');window.removed=resolve;}),
        onStatus:fn=>{window.refreshItems=()=>fn(status);}
      }};
    }, async (e,key,checkClose) => {
      assert.ok(await e("document.getElementById('lan-qr-empty').textContent.includes('复制地址')"));
      await e(`const draftField=document.getElementById('lan-text'),submitBtn=document.getElementById('lan-send');
        const removeBtn=()=>document.querySelector('[data-remove-id]');
        draftField.value='保留草稿';draftField.oninput();draftField.focus();
        window.originalWidth=submitBtn.offsetWidth;true`);
      await key('Enter',13,2);
      await key('Enter',13,2);
      assert.deepEqual(await e("[calls,submitBtn.offsetWidth===originalWidth,submitBtn.textContent]"),[['send'],true,'发送中']);
      await e("removeBtn().focus();sent({ok:false,error:'发送失败'});true");
      await until(()=>e('!draftField.readOnly'));
      assert.deepEqual(await e('[draftField.value,document.activeElement===removeBtn(),submitBtn.disabled]'),['保留草稿',true,false]);
      await e('removeBtn().click();refreshItems();removeBtn().click();true');
      assert.deepEqual(await e('calls'),['send','remove']);
      await e('removed({ok:false});true');
      await until(()=>e("document.getElementById('lan-notice').textContent.includes('重试')"));
      await e('removeBtn().click();removed({ok:true,sharedItems:[]});true');
      await until(()=>e('!removeBtn()'));
      assert.equal(await e('document.activeElement===draftField'),true);
      await e(`for (const props of [{isComposing:true},{keyCode:229}])
        draftField.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,...props}));true`);
      assert.equal(await e('!!window.closing'),false);
      await key('Escape',27);
      assert.ok(await e('window.closing'));
      await checkClose();
    });
    await runWindow('taskPicker', 'task-picker', () => {
      window.suira={ taskPicker: { list: async () => ({ tasks: [] }), select: async p => {
        calls.push(p); if (calls.length === 1) throw Error('offline'); return true;
      } } };
    }, async (e, key) => {
      await e("search.focus();search.value='演示';search.oninput()");
      await key('Enter',13);
      assert.equal(await e("document.querySelector('#picker-error').hidden"),false);
      await key('Enter',13);
      assert.deepEqual(await e('calls'), [{title:'演示'}, {title:'演示'}]);
    });
    await runWindow('taskPicker','task-picker',()=>{
      window.suira={taskPicker:{list:async()=>({note:'原备注',title:'任务',art:{tone:'blue'}}),
        select:async choice=>{calls.push(choice);return false;}}};
    },async(e,key,checkClose,send)=>{
      await until(()=>e('!!document.querySelector("textarea")'));
      await send('Input.insertText',{text:'修改'});
      await key('Escape',27);
      await e("document.getElementById('cancel').click()");
      assert.deepEqual(await e('[calls,document.activeElement.value]'),[[],'原备注修改']);
      await e("window.accept=true;document.getElementById('cancel').click()");
      assert.deepEqual(await e('calls'),[null]);
      await key('Enter',13);
      assert.deepEqual(await e('calls.at(-1)'),{note:'原备注修改'});
      await checkClose();
    });
    await runWindow('clipboard','clipboardbar',()=>{
      const item={id:'text-1',kind:'text',text:'原文',createdAt:Date.now()};
      window.flags=[];
      window.suira={
        clipboardBar:{onShown:fn=>{window.showBar=fn;return ()=>{window.showBar=null;};},setDraftState:async value=>flags.push(value)},
        content:{list:async()=>[item],get:async()=>item,addText:async p=>{
          calls.push(p.text);
          return new Promise(resolve=>{window.finishSave=resolve;});
        }}
      };
    },async(e,key,checkClose,send)=>{
      await e("showBar({});true");
      await until(()=>e("!!document.querySelector('[data-card-action=edit]')"));
      await e(`const edit=()=>document.querySelector('[data-card-action=edit]').click(),
        field=()=>document.querySelector('.bar-text-editor'),save=document.getElementById('bar-edit-save'),
        back=document.getElementById('bar-preview-close');edit()`);
      await until(()=>e('!!field()'));
      await send('Input.insertText',{text:'草稿'});
      await key('Escape',27);
      assert.equal(await e('document.activeElement.value'),'keep');
      await key('Enter',13);
      await until(()=>e('document.activeElement===field()'));
      await e('back.click()');
      await key('Escape',27);
      await until(()=>e('document.activeElement===field()'));
      await e(`
        Object.defineProperty(document,'visibilityState',{value:'hidden',configurable:true});
        document.dispatchEvent(new Event('visibilitychange'));
        delete document.visibilityState;
        showBar({});true`);
      assert.deepEqual(await e('[field().value,flags]'),['原文草稿',[true]]);
      await e('save.click();save.click();true');
      await send('Input.insertText',{text:'不应写入'});
      await key('Escape',27);
      assert.deepEqual(await e('[calls,field().value,field().readOnly,back.disabled]'),[['原文草稿'],'原文草稿',true,true]);
      await e("finishSave({ok:false,error:'保存失败'});true");
      await until(()=>e('!field().readOnly && !save.disabled && !back.disabled'));
      await send('Input.insertText',{text:'重试'});
      await e("save.click();finishSave({ok:true,item:{id:'copy'}});true");
      await until(()=>e('!field()'));
      assert.deepEqual(await e('[calls,flags]'),[['原文草稿','原文草稿重试'],[true,false]]);
      await e('edit()');
      await until(()=>e('!!field()'));
      await send('Input.insertText',{text:'放弃'});
      await e('back.click();document.querySelector("#bar-discard [value=discard]").click();true');
      await until(()=>e('!field()'));
      assert.deepEqual(await e('[!!field(),flags.at(-1)]'),[false,false]);
      await e('edit()');
      await until(()=>e('!!field()'));
      await send('Input.insertText',{text:'关闭前确认'});
      await checkClose(async()=>{
        assert.equal(await e('showBar({});field().value'),'原文关闭前确认');
      });
    });
    await runWindow('clipboardPreview','clipboard-preview',()=>{
      window.pending=[];
      const request = id => new Promise((resolve,reject)=>{calls.push(id);pending.push({resolve,reject});});
      window.suira={
        clipboardPreview:{onShown:fn=>{window.showItem=id=>fn({ok:true,session:id,seq:2,item:{id,kind:'text',text:id}});showItem('a');},
          close:expected=>{window.closeTarget=expected;calls.push('close');}},
        actions:{run:request},returnTo:{commit:p=>request('copy-'+p.itemId)}
      };
    },async(e)=>{
      await e(`const pin=document.getElementById('act-pin'),copy=document.getElementById('act-copy');
        pin.click();pin.click();copy.click();true`);
      assert.deepEqual(await e('[calls,pin.disabled,copy.disabled]'),[['a'],true,true]);
      await e("showItem('b');pin.click();pending[0].resolve({ok:true});true");
      await wait(60);
      assert.deepEqual(await e('[calls,pin.disabled]'),[['a','b'],true]);
      await e("pending[1].reject(Error('offline'));true");
      await until(()=>e('!pin.disabled'));
      await e('copy.click();copy.click();pending[2].resolve({ok:true});true');
      await until(()=>e('!copy.disabled'));
      await e('pin.click();pending[3].resolve({ok:true});true');
      await until(()=>e('calls.at(-1)==="close"'));
      assert.deepEqual(await e('calls'),['a','b','copy-b','b','close']);
      assert.deepEqual(await e('window.closeTarget'),{session:'b',seq:2,itemId:'b'});
    });
    await runWindow('clipboardPreview','clipboard-preview',()=>{
      window.suira={
        clipboardPreview:{
          onShown:fn=>fn({ok:true,item:{id:'k',kind:'text',text:'键盘测试'}}),
          close:()=>calls.push('close')
        },
        returnTo:{commit:async()=>{calls.push('copy');return {ok:true};}}
      };
    },async(e,key)=>{
      await e("const copy=document.getElementById('act-copy');copy.focus()");
      await key(' ',32);
      assert.deepEqual(await e('calls'),['copy']);
      await e(`copy.blur();const range=document.createRange();range.selectNodeContents(document.getElementById('preview-text-wrap'));
        getSelection().removeAllRanges();getSelection().addRange(range);true`);
      await key(' ',32);
      assert.deepEqual(await e('calls'),['copy']);
      await e('getSelection().removeAllRanges()');
      await key(' ',32);
      await e('copy.focus()');
      await key('Escape',27);
      assert.deepEqual(await e('calls'),['copy','close','close']);
    });
    await runWindow('settings', 'index', () => {
      window.suira={settings:{
        get:async()=>({}), maintenance:async action=>{
          if (action==='status') return {ok:true,counts:[0,0,0],cache:{},jobs:{running:[],recent:[]},workflow:{},warnings:[]};
          calls.push(action);
          return window.accept?{ok:true,count:1,files:0,skipped:0}:{ok:false,error:'磁盘空间不足'};
        }
      }};
    }, async e=>{
      await e(`const pass=document.querySelector('[data-pass]'),verify=document.querySelector('[data-confirm]'),
        save=document.querySelector('[data-library-action=portable-save]'),panel=pass.closest('details');
        panel.open=true;pass.value='example-test-only';verify.value='';save.click();true`);
      assert.equal(await e('document.activeElement===verify'),true);
      await e('verify.value=pass.value;save.click();save.click();true');
      assert.deepEqual(await e('calls'),['portable-save']);
      assert.equal(await e("document.querySelector('#backup-error').textContent"),'磁盘空间不足');
      assert.equal(await e("pass.value===verify.value && pass.value.length>0"),true);
      await e('window.accept=true;save.click();true');
      await until(()=>e('!pass.value && !verify.value'));
      assert.equal(await e('calls.length'),2);
      await e("pass.value='temporary';panel.open=false;true");
      await until(()=>e('!pass.value'));
    });
    await runWindow('stepshot', 'stepshot', () => {
      window.suira={stepshot:{
        state:async()=>({ok:true,status:{recording:false},steps:[{id:'x',index:1,caption:'说明'}]}),
        onStatus:cb=>window.stepStatus=cb,
        deleteStep:async()=>({ok:true,status:{canRestore:true},steps:[]}),
        restoreStep:async()=>({ok:true,status:{canRestore:false},restoredId:'x',steps:[{id:'x',index:1,caption:'新说明'}]}),
        updateStep:async()=>({ok:window.accept}),
        clear:async()=>{calls.push('clear');return {ok:true};},
        copyLongImage:async()=>{calls.push('copy');return {ok:true,stepCount:1};}
      }};
    }, async e => {
      await e("stepStatus({recording:true});stepStatus({recording:false})");
      assert.equal(await e("document.querySelector('textarea').disabled"),false);
      await e(`const clear=document.querySelector('#ss-clear'),copy=document.querySelector('#ss-copy-long'),field=document.querySelector('textarea');
        clear.click();field.value='新说明';field.dispatchEvent(new Event('input'));true`);
      await e('copy.click();true');
      assert.equal(await e('field.value'),'新说明');
      assert.equal(await e("document.querySelector('#ss-toast').dataset.tone"),'error');
      assert.deepEqual(await e('calls'),[]);
      await e('window.accept=true;copy.click();copy.click();clear.click();true');
      await until(()=>e("!document.querySelector('#ss-shell').hasAttribute('aria-busy')"));
      assert.deepEqual(await e('calls'),['copy']);
      await e("document.querySelector('.ss-mini-btn.is-danger').click()");
      await until(()=>e("document.activeElement.id==='ss-undo'"));
      await e("document.querySelector('#ss-undo').click()");
      await until(()=>e("document.activeElement.value==='新说明'"));
      await e('clear.click();true');
      assert.deepEqual(await e('calls'),['copy','clear']);
    });
  }
  setTimeout(() => { log('test timed out'); app.exit(1); }, 50000);
  app.on('window-all-closed', () => {});
  app.whenReady().then(check).then(() => app.exit(0), error => { log(error.stack); app.exit(1); });
}
