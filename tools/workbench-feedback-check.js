'use strict';

// Exercise real IPC with an isolated profile. Never register desktop shortcuts or sample the user's clipboard.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const { connect, electronForTests } = require('./runtime-client');
const { SuiraStore } = require('../lib/store');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-workbench-feedback-'));
const clients = [];
let child;
async function until(label, predicate) {
  let last;
  for (let i=0; i<120; i++) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (err) { last = err; }
    await wait(80);
  }
  throw Error('等待超时 ' + label + (last ? ' ' + last.message : ''));
}

async function run() {
  const profile = path.join(tmp,'profile');
  const store = new SuiraStore(path.join(profile,'suira-data.json'));
  await store.updateSettings({recordClipboard:false,globalShortcutsEnabled:false,panelGuideSeen:true});
  store.createTask('整理产品截图');
  await store.save();
  await store.dispose();
  const server = net.createServer();
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port = server.address().port;
  await new Promise(resolve=>server.close(resolve));
  const entry = path.join(tmp,'app.js');
  fs.writeFileSync(entry,`const {app,clipboard,globalShortcut}=require('electron');
    app.setPath('userData',${JSON.stringify(profile)});
    clipboard.read=async()=>[];clipboard.readText=async()=>'';
    globalShortcut.register=()=>true;globalShortcut.unregister=globalShortcut.unregisterAll=()=>{};
    require(${JSON.stringify(path.resolve(__dirname,'../main.js'))});`);
  const env = {...process.env};
  delete env.ELECTRON_RUN_AS_NODE;
  const exe = process.argv.find(arg=>arg.startsWith('--exe='))?.slice(6);
  if (exe) {
    env.APPDATA=path.join(tmp,'roaming');
    env.LOCALAPPDATA=path.join(tmp,'local');
    fs.mkdirSync(env.APPDATA);
    fs.mkdirSync(env.LOCALAPPDATA);
  }
  child = spawn(exe || electronForTests(),[exe ? '--user-data-dir='+profile : entry,'--remote-debugging-port='+port],{env,windowsHide:true,stdio:'ignore'});
  async function page(suffix) {
    const client = await until(suffix,()=>connect(port,t=>t.url.includes(suffix)));
    clients.push(client);
    await until('preload',()=>client.evaluate('!!window.suira'));
    return client;
  }
  const measureMotion = process.argv.includes('--profile');
  const click = async (client, selector) => {
    const target = JSON.stringify(selector);
    if (!measureMotion) return client.evaluate(`document.querySelector(${target}).click();true`);
    // A prewarmed, hidden window can run scripts before its first presentation.
    // Only sample input after the requested control is actually visible.
    await until(selector, () => client.evaluate(`!document.hidden && !!document.querySelector(${target})?.getClientRects().length`));
    const elapsed = await client.evaluate(`(async()=>{
      await new Promise(requestAnimationFrame);
      const button=document.querySelector(${target});
      const start=performance.now();
      button.click();
      const dispatched=performance.now();
      await new Promise(requestAnimationFrame);
      return [Math.round(dispatched-start),Math.round(performance.now()-start)];
    })()`);
    console.log(selector, 'handler / next frame (ms)', ...elapsed);
  };
  async function idle(client, name) {
    if (!measureMotion) return;
    await wait(600);
    await client.send('Performance.enable');
    const metrics = async () => Object.fromEntries((await client.send('Performance.getMetrics')).metrics.map(m=>[m.name,m.value]));
    const before = await metrics();
    await wait(1000);
    const after = await metrics();
    const loops = await client.evaluate(`document.getAnimations().filter(a=>a.playState==='running' &&
      a.effect.getTiming().iterations===Infinity).map(a=>a.animationName || a.id)`);
    console.log(name, 'idle 1s', {loops, layouts:after.LayoutCount-before.LayoutCount,
      mainThreadMs:Math.round(1000*(after.TaskDuration-before.TaskDuration)),
      jsHeapMiB:Math.round(after.JSHeapUsedSize/1048576*10)/10});
    assert.deepEqual(loops, [],name+' 空闲时存在循环动画');
    await client.send('Performance.disable');
  }
  async function shot(client,name) {
    if (!process.env.SUIRA_REVIEW_SHOTS) return;
    await wait(240);
    const {data}=await client.send('Page.captureScreenshot',{format:'png',fromSurface:true});
    fs.writeFileSync(path.join(process.env.SUIRA_REVIEW_SHOTS,name+'.png'),Buffer.from(data,'base64'));
  }
  const main = await page('/index.html');
  if (exe) {
    const info=await main.evaluate('window.suira.app.info()');
    assert.equal(path.resolve(info.userData),path.resolve(profile));
    console.log('packaged',info.version);
  }
  if (process.argv.includes('--capture')) {
    await until('主窗口',()=>main.evaluate('!document.hidden && document.readyState==="complete"'));
    let overlay;
    for (let attempt=0;attempt<4;attempt++) {
      const start=performance.now();
      const result=await main.evaluate('window.suira.capture.start()');
      assert.ok(result?.ok, JSON.stringify(result));
      const shown=Math.round(performance.now()-start);
      overlay ||= await page('/overlay.html');
      await overlay.evaluate(`new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('未收到屏幕画面')),10000);
        function check() {
          if (!state.image || document.hidden || !loadingState.hidden) return requestAnimationFrame(check);
          clearTimeout(timer);
          resolve(true);
        }
        check();
      })`);
      const ready=Math.round(performance.now()-start);
      if (process.argv.includes('--settle')) await wait(200);
      const stats=await overlay.evaluate(`(async()=>{
        const gaps=[];
        const tick=()=>new Promise(requestAnimationFrame);
        let last=await tick();
        const pointer=(type,x,y)=>root.dispatchEvent(new PointerEvent(type,{clientX:x,clientY:y,buttons:type==='pointerup'?0:1,pointerId:1,bubbles:true}));
        pointer('pointerdown',50,80);
        for(let i=0;i<60;i++) {
          const now=await tick();
          gaps.push(now-last);last=now;
          pointer('pointermove',100+i*9,130+i*5);
        }
        pointer('pointerup',631,425);
        await tick();
        gaps.sort((a,b)=>a-b);
        return {backend:state.payload.captureBackend, pixels:[state.image.width,state.image.height],
          selection:[state.selection?.w,state.selection?.h],frameMedian:gaps[30],frameP95:gaps[56],max:gaps[59]};
      })()`);
      console.log(JSON.stringify({shown,ready,...stats}));
      await overlay.evaluate('window.suira.capture.cancel()');
      await until('释放画面',()=>overlay.evaluate('!state.image'));
      assert.deepEqual(stats.selection,[581,345]);
    }
    return;
  }
  await until('任务列表',()=>main.evaluate('!!document.querySelector(".task-card-done")'));
  await click(main,'.nav-item[data-page=shelf]');
  await click(main,'#station-all');
  await click(main,'[data-task-layout=list]');
  for (const done of [true,false]) {
    await until('列表中可见的任务',()=>main.evaluate('!!document.querySelector("#task-list .task-card-done")?.getClientRects().length'));
    await main.evaluate('document.querySelector(".task-card-done").focus();true');
    for (const type of ['keyDown','keyUp']) {
      await main.send('Input.dispatchKeyEvent',{type,key:' ',code:'Space',windowsVirtualKeyCode:32});
    }
    await until('任务状态',()=>main.evaluate(`document.querySelector(".task-card-done").ariaPressed==="${done}" &&
      !document.querySelector(".task-card-done").ariaBusy`));
    assert.equal((await main.evaluate('window.suira.tasks.list()'))[0].progress==='done',done);
    assert.equal(await main.evaluate('document.activeElement.matches("#task-list .task-card-done")'),true);
    const marked = await main.evaluate('getComputedStyle(document.activeElement.querySelector("path")).opacity');
    assert.equal(marked,done?'1':'0','只有确认完成的任务才显示对勾，获得键盘焦点也一样');
    await shot(main,done?'tasks':'restored');
  }
  console.log('PASS 任务完成与恢复，列表状态与实际存储一致');

  await idle(main,'tasks');
  await click(main,'#open-settings-btn');
  const settings = await page('tool=settings');
  await until('设置就绪',()=>settings.evaluate(`document.documentElement.classList.contains("settings-painted") &&
    document.readyState==="complete" && !!document.getElementById("setting-panel-compact").getClientRects().length`));
  await click(settings,'#setting-panel-compact');
  await until('紧凑面板保存',()=>settings.evaluate('document.querySelector("#setting-panel-compact").checked && !!document.querySelector("#global-toast .icon-copied")'));
  assert.equal((await main.evaluate('window.suira.settings.get()')).panelCompact,true);
  await shot(settings,'settings');
  await idle(settings,'settings');
  console.log('PASS 独立设置窗口更改紧凑面板，主窗口读取到保存值');

  await main.evaluate('window.suira.workspace.open("calendar")');
  const calendar = await page('tool=calendar');
  await until('日历就绪',()=>calendar.evaluate('!!document.querySelector("#cd-grid .cd-cell")'));
  await click(calendar,'#cd-next');
  await click(calendar,'#calendar-mode-lunar-btn');
  await until('农历保存',()=>calendar.evaluate('document.querySelector("#calendar-mode-lunar-btn").ariaPressed==="true"'));
  assert.equal((await calendar.evaluate('window.suira.workspace.calendarGetWindowMode()')).showLunar,true);
  await shot(calendar,'calendar');
  await idle(calendar,'calendar');
  await calendar.send('Emulation.setEmulatedMedia',{features:[
    {name:'prefers-color-scheme',value:'dark'}, {name:'prefers-reduced-motion',value:'reduce'}
  ]});
  await calendar.send('Emulation.setDeviceMetricsOverride',{width:420,height:640,deviceScaleFactor:2,mobile:false});
  await click(calendar,'#cd-next');
  assert.equal(await calendar.evaluate(`(() => {
    const icon=document.querySelector('#cd-next svg').getBoundingClientRect();
    return matchMedia('(prefers-color-scheme: dark)').matches && Math.abs(devicePixelRatio-2)<0.001 &&
      icon.width>0 && icon.right<=innerWidth && !document.querySelector('#cd-grid').getAnimations().length;
  })()`),true);
  await shot(calendar,'narrow');
  await calendar.send('Emulation.clearDeviceMetricsOverride');
  await calendar.send('Emulation.setEmulatedMedia',{features:[]});
  for (const [button,mode] of [['pin','pin'],['expand','desk']]) {
    await click(calendar,'#calendar-mode-'+button+'-btn');
    await until('日历 '+mode,()=>calendar.evaluate(`document.documentElement.dataset.calMode==="${mode}" &&
      !document.querySelector('.cal-mode-pill[aria-busy=true]')`));
    assert.equal((await calendar.evaluate('window.suira.workspace.calendarGetWindowMode()')).mode,mode);
    if (mode==='pin') await shot(calendar,'pinned');
  }
  await calendar.evaluate('window.beforeReload=true');
  await calendar.send('Page.reload',{ignoreCache:true});
  await until('重载后仍显示农历',()=>calendar.evaluate('!window.beforeReload && !!document.querySelector("#cd-grid.is-lunar .cd-cell") && document.querySelector("#calendar-mode-lunar-btn").ariaPressed==="true"'));
  console.log('PASS 日历翻月、农历持久化、钉住与展开，深色窄窗和减少动态效果');

  await main.evaluate('window.suira.content.addText({text:"今天整理截图，明天复核标注。",title:"验收记录"})');
  await main.evaluate('window.suira.clipboardBar.show()');
  const bar = await page('clipboardbar.html');
  await until('剪贴板历史',()=>bar.evaluate('!!document.querySelector(".bar-card")'));
  await click(bar,'#bar-shelf-pin');
  await until('置顶',()=>bar.evaluate('document.getElementById("bar-shelf-pin").ariaPressed==="true"'));
  await click(bar,'#bar-view-toggle');
  await shot(bar,'clipboard');
  await idle(bar,'clipboard');
  await bar.evaluate('window.beforeReload=true');
  await bar.send('Page.reload',{ignoreCache:true});
  await until('恢复双栏视图',()=>bar.evaluate('!window.beforeReload && !!document.querySelector("#bar.is-split-view") && !document.querySelector("#bar-split-preview").hidden'));
  console.log('PASS 剪贴板置顶、双栏预览与页面重载');
}

run().catch(error=>{ console.error(error); process.exitCode=1; }).finally(async()=>{
  for (const client of clients) client.ws.close();
  if (child?.pid && child.exitCode===null) {
    const exited=new Promise(resolve=>child.once('exit',resolve));
    child.kill();
    await exited;
  }
  if (path.dirname(tmp)!==path.resolve(os.tmpdir())) throw Error('Unexpected test directory');
  fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5,retryDelay:200});
});
