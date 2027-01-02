'use strict';
// Run under Electron with a temporary profile. No live desktop pixels or user clipboard.
const {app, BrowserWindow, ipcMain} = require('electron');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const {registerRecorderIpc} = require('../lib/recorder-ipc');
const root = fs.mkdtempSync(path.join(os.tmpdir(),'suira-recorder-check-'));
app.setPath('userData',root);
const wait = ms => new Promise(resolve => setTimeout(resolve,ms));
app.whenReady().then(async () => {
  const start = Date.now();
  const fullHD = process.argv.includes('--1080p');
  const windowSource = process.argv.includes('--gif-window');
  const quality = windowSource || process.argv.includes('--gif-quality');
  const width = fullHD ? 1920 : 1280;
  const height = fullHD ? 1080 : 720;
  const seconds = fullHD ? 12 : 4;
  let shown, sourceTypes, win, saved, settings = {};
  const srcDir = path.resolve(__dirname, '../src');
  const boundary = require('../lib/window-ipc').createWindowBoundary({ipcMain, BrowserWindow, srcDir});
  let worker, jobs = 0;
  const controller = registerRecorderIpc({
    isPro:()=>quality,
    windowIpc:{
      ...boundary,
      create(role, options) {
        const created = boundary.create(role, options);
        if (role === 'videoWorker') {
          jobs++;
          worker = created;
          assert.equal(worker.isVisible(), false);
          return created;
        }
        win = created;
        win.once('show', () => { shown = Date.now() - start; });
        return win;
      }
    },
    app, srcDir:path.resolve(__dirname,'../src'),
    store:{getSettings:()=>settings, updateSettings:patch=>Object.assign(settings,patch)},
    shell:{showItemInFolder:file=>{ saved=file; }},
    dialog:{showOpenDialog:async()=>({filePaths:[root]})},
    addIslandPaths:async()=>{},
    desktopCapturer:{async getSources(options) {
      sourceTypes=options.types;
      await wait(500);
      const sources = [{id:'screen:1:0',name:'显示器 1'}];
      if (options.types.includes('window')) sources.push({id:'window:42:0',name:'测试窗口'});
      return sources;
    }}
  });
  assert.ok((await controller.open()).ok);
  const run = code => win.webContents.executeJavaScript(code);
  async function until(check) {
    for(let n=0;n<400;n++){if(await check()) return; await wait(60);}
    throw Error('Timed out: '+check+' '+await run('document.getElementById("rec-status").textContent'));
  }
  await until(()=>shown);
  assert.equal(await run('document.getElementById("rec-source").value'),'');
  await until(()=>run('document.getElementById("rec-source").value'));
  assert.deepEqual(sourceTypes,['screen']);
  const setupBounds = win.getBounds();
  win.setSize(480,setupBounds.height);
  await until(()=>run('Math.abs(innerWidth-480)<=1'));
  assert.ok(await run(`(() => {
    const caption = document.querySelector('.rec-source-group .glass-select-value');
    const row = document.querySelector('.rec-setup-row');
    return caption.clientWidth>0 && caption.scrollWidth<=caption.clientWidth && row.scrollWidth<=row.clientWidth;
  })()`),'最小窗口应完整显示屏幕名称和选择录制来源按钮');
  win.setBounds(setupBounds);
  await until(()=>run('innerWidth>550'));
  const sourceButton = await run(`(() => {
    const b = document.getElementById('rec-refresh'), icon = b.querySelector('svg');
    const result = {
      label:b.textContent.trim(), accessible:b.getAttribute('aria-label'), hint:b.dataset.hint || b.title,
      icon:icon.innerHTML === new DOMParser().parseFromString(suiraIcons.svg('source_select'),'text/html').querySelector('svg').innerHTML,
      fits:b.scrollWidth<=b.clientWidth && b.getBoundingClientRect().right<=innerWidth
    };
    b.click();
    return {...result,busy:b.disabled && b.getAttribute('aria-busy')==='true'};
  })()`);
  assert.deepEqual(sourceButton,{label:'选择录制来源',accessible:'选择录制来源',hint:'选择录制来源',icon:true,fits:true,busy:true});
  await until(()=>run('document.getElementById("rec-refresh").getAttribute("aria-busy")==="false"'));
  assert.deepEqual(sourceTypes,['screen','window']);
  assert.ok(await run(`document.querySelector('.rec-source-group .glass-select-trigger').getAttribute('aria-expanded')==='true'
    && document.getElementById('rec-source').options.length===2 && !document.getElementById('rec-refresh').disabled`));
  await run('document.querySelector(".rec-source-group .glass-select-trigger").click()');
  console.log('PASS 录制来源图标、可访问名称、忙碌状态和屏幕/窗口列表');
  await run('window.suira.recorder.directory(true)');
  assert.equal((await run('window.suira.recorder.directory()')).path,root);
  if(process.env.SUIRA_REVIEW_SHOTS) {
    const image = await win.webContents.capturePage();
    fs.writeFileSync(path.join(process.env.SUIRA_REVIEW_SHOTS,'recorder-setup.png'),image.toPNG());
  }
  await run(`(function(){
    const canvas=document.createElement('canvas');
    canvas.width=${width}; canvas.height=${height};
    const ctx=canvas.getContext('2d');
    setInterval(()=>{
      ctx.fillStyle='white';ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.fillStyle='black';ctx.font='28px sans-serif';
      for(let i=0;i<12;i++)ctx.fillText('Suira Desktop    '+String(i)+'    '+Math.round(performance.now()),20,80+i*43);
      ctx.fillRect((performance.now()/5)%canvas.width,canvas.height-95,50,50);
    },30);
    const raf = window.requestAnimationFrame.bind(window);
    window.recFrames = 0;
    window.requestAnimationFrame = callback => {
      if (['drawFrame','renderGifPreview','renderVideoReview'].includes(callback.name)) window.recFrames++;
      return raf(callback);
    };
    window.openTestSource=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia=async()=>canvas.captureStream(25);
    document.getElementById('rec-cursor-zoom').checked=false;
    document.querySelector('[data-profile=gif]').click();
    document.getElementById('rec-start').click();
    return true;
  })()`);
  await until(()=>run('document.getElementById("rec-shell").dataset.stage==="recording"'));
  async function checkPause(id) {
    const count = await run(`document.getElementById('${id}').click(); window.recFrames`);
    await wait(320);
    assert.equal(await run('window.recFrames'),count,id+' 暂停时不应继续申请绘制帧');
    await run(`document.getElementById('${id}').click(); true`);
    await until(()=>run('window.recFrames > '+(count+1)));
  }
  await until(()=>run('document.getElementById("rec-shell").dataset.phase==="recording"'));
  await checkPause('rec-pause');
  await wait(1200);
  await run('document.getElementById("rec-stop").click();true');
  await until(()=>run('document.getElementById("rec-shell").dataset.stage==="review"'));
  await checkPause('rec-play-toggle');
  await run('document.getElementById("rec-export").click();true');
  await until(()=>saved);
  assert.equal(path.dirname(saved),root);
  const data = fs.readFileSync(saved);
  assert.equal(data.toString('ascii',0,6),'GIF89a');
  assert.equal(data.readUInt16LE(6),640);
  assert.equal(data.at(-1),59);
  console.log('PASS recorder setup shown after',shown,'ms with delayed source, stored directory, simulated video, GIF worker and save',data.length);
  if (quality) {
    saved=null;
    await until(()=>run('document.getElementById("rec-shell").dataset.stage==="setup"'));
    let fixture;
    if (windowSource) {
      const scale=require('electron').screen.getPrimaryDisplay().scaleFactor;
      fixture=new BrowserWindow({width:Math.ceil(1600/scale),height:Math.ceil(1000/scale),frame:false,
        show:false,roundedCorners:false,webPreferences:{backgroundThrottling:false}});
      await fixture.loadURL('about:blank');
      fixture.showInactive();
    }
    const drawSource=fixture ? code=>fixture.webContents.executeJavaScript(code) : run;
    await drawSource(`(()=>{
      const canvas=document.createElement('canvas');
      canvas.width=1280; canvas.height=800;
      canvas.style.cssText='position:fixed;inset:0;width:100vw;height:100vh';
      if (${windowSource}) document.body.append(canvas);
      const ctx=canvas.getContext('2d');
      const gradient=ctx.createLinearGradient(0,0,1280,0);
      gradient.addColorStop(0,'#223752');gradient.addColorStop(.45,'#875072');gradient.addColorStop(1,'#E99F82');
      const start=performance.now();
      function draw() {
        ctx.fillStyle=gradient;ctx.fillRect(0,0,1280,800);
        ctx.fillStyle='#fafbfd';ctx.beginPath();ctx.roundRect(85,88,1110,624,22);ctx.fill();
        ctx.fillStyle='#193554';ctx.font='bold 33px "Microsoft YaHei"';
        ctx.fillText('随序    /    截图清晰度测试',140,170);
        ctx.font='21px "Microsoft YaHei"';ctx.fillText('移动选区     ·     1280 × 800     ·     GIF 50 帧',140,215);
        for(let i=0;i<8;i++){
          ctx.fillStyle=['#203c61','#586b84','#ac5862','#bf8d63'][i%4];
          ctx.font=(14+2*i)+'px "Microsoft YaHei"';
          ctx.fillText('屏幕录制   /   清晰的中文与英文   Suira Desktop    0123456789',140,280+i*52);
        }
        const x=120+165*(1-Math.cos((performance.now()-start)/540));
        ctx.strokeStyle='#2374ed';ctx.lineWidth=3;ctx.strokeRect(Math.round(x),247,610,312);
        requestAnimationFrame(draw);
      }
      draw();
      if (!${windowSource}) navigator.mediaDevices.getUserMedia=async()=>canvas.captureStream(60);
    })()`);
    if (fixture) await run(`navigator.mediaDevices.getUserMedia=options=>{
      options.video.mandatory.chromeMediaSourceId=${JSON.stringify(fixture.getMediaSourceId())};
      return window.openTestSource(options);
    };true`);
    await run(`(()=>{
      const format=document.getElementById('rec-format');
      format.value='gif-fast';format.dispatchEvent(new Event('change'));
      if(document.getElementById('rec-beautify').checked)throw Error('GIF 默认不应缩小画面');
      document.getElementById('rec-start').click();return true;
    })()`);
    await until(()=>run('document.getElementById("rec-shell").dataset.phase==="recording"'));
    const start=Date.now();
    await wait(5240);
    await run('document.getElementById("rec-stop").click();true');
    await until(()=>run('document.getElementById("rec-shell").dataset.stage==="review"'));
    fixture?.destroy();
    const duration=await run('Number(document.getElementById("rec-trim-end").value)');
    console.log('50fps elapsed',Date.now()-start,'ms, duration',duration);
    await run('document.getElementById("rec-export").click();true');
    await until(()=>saved);
    const output=fs.readFileSync(saved);
    console.log('captured',output.readUInt16LE(6),output.readUInt16LE(8));
    assert.equal(output.readUInt16LE(6),1280);
    assert.equal(output.readUInt16LE(8),800);
    assert.equal(output.at(-1),59);
    const {pages,delay}=await require('sharp')(output,{animated:true,limitInputPixels:1280*800*480}).metadata();
    assert.ok(pages>=250 && pages<283);
    assert.ok(delay.length===pages && delay.every(ms=>ms===20),'50 fps 应为每帧 20 ms');
    if (process.env.SUIRA_REVIEW_SHOTS) fs.writeFileSync(path.join(process.env.SUIRA_REVIEW_SHOTS,windowSource?'Suira-Window.gif':'Suira-HD.gif'),output);
    console.log('PASS GIF HD 50 fps',output.length);
    assert.ok(duration>=5 && duration<5.65,'录制时长异常');
    return;
  }
  const { Input, BufferSource, WEBM, MP4, EncodedPacketSink } = require('mediabunny');
  const formats = ['webm'];
  if (await run("VideoEncoder.isConfigSupported({codec:'avc1.42001f',width:1280,height:720}).then(r=>r.supported)")) formats.push('mp4');
  for (const format of formats) {
    saved = null;
    await until(()=>run('document.getElementById("rec-shell").dataset.stage==="setup"'));
    await run(`document.querySelector('[data-profile=normal]').click();
      document.getElementById('rec-format').value='${fullHD ? format : 'webm'}';
      document.getElementById('rec-start').click(); true`);
    await until(()=>run('!document.getElementById("rec-stop").disabled'));
    await wait(seconds * 1000 + 1100);
    await run('document.getElementById("rec-stop").click();true');
    await until(()=>run('document.getElementById("rec-shell").dataset.stage==="review"'));
    await checkPause('rec-play-toggle');
    const before = Date.now();
    await run(`(() => {
      for(const [id,value] of [['rec-trim-start',0.5],['rec-trim-end',${seconds + 0.5}],['rec-review-format','${format}']]) {
        const el=document.getElementById(id); el.value=value; el.dispatchEvent(new Event('change'));
      }
      document.getElementById('rec-export').click(); return true;
    })()`);
    await until(()=>saved);
    const elapsed = Date.now() - before;
    assert.ok(worker.isDestroyed());
    assert.ok(saved.endsWith('.'+format));
    const encoded = fs.readFileSync(saved);
    const input = new Input({source:new BufferSource(encoded),formats:[WEBM,MP4]});
    const track = await input.getPrimaryVideoTrack();
    const duration = await track.computeDuration();
    assert.equal(await track.getDisplayWidth(),width);
    assert.ok(Math.abs(duration-seconds)<0.15, 'duration '+duration);
    const stats = await track.computePacketStats();
    assert.ok(stats.packetCount>20);
    console.log('PASS',format,'styled',height+'p trim',duration,'s',stats.packetCount,'frames exported in',elapsed,'ms',encoded.length);
    const keyFrame = await new EncodedPacketSink(track).getFirstKeyPacket();
    const config = await track.getDecoderConfig();
    const description = config.description && Buffer.from(config.description).toString('base64');
    input.dispose();
    const pixels = await run(`(async () => {
      const canvas = document.createElement('canvas');
      canvas.width=${width}; canvas.height=${height};
      const ctx = canvas.getContext('2d', {willReadFrequently:true});
      const decoder = new VideoDecoder({
        output: frame => {ctx.drawImage(frame,0,0);frame.close();},
        error: error => { throw error; }
      });
      decoder.configure({codec:'${config.codec}',description:${description ? "Uint8Array.fromBase64('"+description+"')" : "undefined"}});
      decoder.decode(new EncodedVideoChunk({type:'key',timestamp:0,data:Uint8Array.fromBase64('${Buffer.from(keyFrame.data).toString('base64')}')}));
      await decoder.flush();
      decoder.close();
      const pixel = (x,y) => Array.from(ctx.getImageData(x,y,1,1).data);
      const bytes = Uint8Array.fromBase64('${encoded.toString('base64')}');
      const direct = await window.suira.recorder.save({format:'${format}',sourceFormat:'${format}',bytes:bytes.buffer});
      if (!direct.ok) throw Error(direct.error);
      return {center:pixel(canvas.width/2,canvas.height/2),edge:pixel(7,7)};
    })()`);
    assert.ok(pixels.center.every(v=>v>235), 'video content decoded '+JSON.stringify(pixels));
    assert.ok(pixels.edge.some(v=>v<252), 'background visible outside video');
    assert.deepEqual(fs.readFileSync(saved), encoded, 'unmodified recordings preserve their exact bytes');
  }
  assert.equal(jobs, formats.length);
  win.destroy();
}).catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>app.exit(process.exitCode||0));
app.on('quit',()=>{
  if(path.dirname(root)===path.resolve(os.tmpdir())) {
    try { fs.rmSync(root,{recursive:true,force:true}); } catch {}
  }
});
