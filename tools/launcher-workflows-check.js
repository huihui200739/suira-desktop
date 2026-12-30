'use strict';
// Real Electron, native icons and production IPC; only the profile, indexed
// shortcuts, clipboard and OS shortcut registrations are isolated test fixtures.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),net=require('node:net'),assert=require('node:assert/strict'),{spawn}=require('node:child_process');
const {connect}=require('./runtime-client'),{supportsSystemGlass}=require('../lib/window-material');
const root=path.resolve(__dirname,'..'),tmp=fs.mkdtempSync(path.join(os.tmpdir(),'suira-workspace-'));
const electron=[process.env.SUIRA_ELECTRON,'C:\\suira-electron\\electron.exe',path.join(root,'node_modules','electron','dist','electron.exe')].filter(Boolean).find(fs.existsSync);
const wait=ms=>new Promise(r=>setTimeout(r,ms)),sockets=[];let child;
const nativeBackdropExpected=supportsSystemGlass();
async function until(fn){let last;const deadline=Date.now()+20000;for(let n=0;n<200&&Date.now()<deadline;n++){try{const result=await fn();if(result)return result;}catch(e){last=e;}await wait(80);}throw last||Error('Launcher did not reach expected state');}
(async()=>{
  assert.ok(electron,'Install Electron dependencies or set SUIRA_ELECTRON');
  // An existing library bypasses standalone onboarding but still gets the in-panel guide.
  const {SuiraStore}=require('../lib/store');
  const store=new SuiraStore(path.join(tmp,'profile','suira-data.json'));
  await store.updateSettings({panelGuideSeen:false,recordClipboard:false});
  const testApp=process.env.SUIRA_TEST_APP_ICON||path.join(process.env.WINDIR,'System32','notepad.exe');
  await store.setPanelBindings({'2':{type:'app',target:testApp,name:'微信'}});
  await store.save();
  const menu=path.join(tmp,'menu');fs.mkdirSync(menu);
  const names=['微信','微信开发者工具','记事本','终端'];
  const links=names.map(name=>path.join(menu,name+'.lnk'));
  const server=net.createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;await new Promise(r=>server.close(r));
  const entry=path.join(tmp,'app.js');
  fs.writeFileSync(entry,`const {app,BrowserWindow,screen,clipboard,globalShortcut,ipcMain,dialog,shell}=require('electron');
const target=require('node:path').join(process.env.WINDIR,'System32','notepad.exe');
for (const shortcut of ${JSON.stringify(links)}) {
  if (!shell.writeShortcutLink(shortcut,'create',{target})) throw Error('Cannot create test shortcut: '+shortcut);
}
app.setPath('userData',${JSON.stringify(path.join(tmp,'profile'))});
clipboard.read=async()=>[];clipboard.readText=async()=>'';const registered=new Map();
globalShortcut.register=(key,callback)=>{registered.set(key,callback);return true;};
globalShortcut.unregister=key=>registered.delete(key);globalShortcut.unregisterAll=()=>registered.clear();
globalShortcut.isRegistered=key=>registered.has(key);
const signal=require('node:path').join(__dirname,'launchpad.trigger');
require('node:fs').watchFile(signal,{interval:50,persistent:false},stat=>{
  if(stat.size) registered.get('Alt+F2')?.();
});
dialog.showOpenDialog=async()=>({canceled:true,filePaths:[]});
const index=require(${JSON.stringify(path.join(root,'lib','app-index.js'))}),Base=index.AppIndex;index.AppIndex=class extends Base{constructor(options){super({...options,roots:[${JSON.stringify(menu)}]});}};
ipcMain.once('quick:prepared',event=>{
  event.sender.executeJavaScript("Boolean(document.querySelector('.key[data-key=\\"2\\"] .key-app-icon img')?.naturalWidth)").then(ready=>{
    require('node:fs').writeFileSync(require('node:path').join(__dirname,'first-frame'),String(ready));
  });
});
const handle=ipcMain.handle.bind(ipcMain);ipcMain.handle=(name,fn)=>handle(name,name==='app:info'?async(...args)=>({...await fn(...args),windows:BrowserWindow.getAllWindows().map(w=>({url:w.webContents.getURL(),bounds:w.getBounds(),display:screen.getDisplayMatching(w.getBounds()).bounds,area:screen.getDisplayMatching(w.getBounds()).workArea,full:Boolean(w.__launchpadFullscreen),visible:w.isVisible(),nativeBlur:Boolean(w.__nativeBlur)}))}):fn);
require(${JSON.stringify(path.join(root,'main.js'))});`);
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
  const log=fs.openSync(path.join(tmp,'app.log'),'w');child=spawn(electron,[entry,'--remote-debugging-port='+port],{cwd:root,env,windowsHide:true,stdio:['ignore',log,log]});fs.closeSync(log);
  const main=await until(()=>connect(port,t=>t.url.endsWith('/index.html')));sockets.push(main.ws);await until(()=>main.evaluate('Boolean(window.suira?.apps)'));
  await main.evaluate('window.suira.quick.show()');
  const panel=await until(()=>connect(port,t=>t.url.endsWith('/quickpanel.html')));sockets.push(panel.ws);
  async function searchShot(name) {
    if (!process.env.SUIRA_REVIEW_SHOTS) return;
    await wait(330);
    const shot=await panel.send('Page.captureScreenshot',{format:'png'});
    fs.writeFileSync(path.join(process.env.SUIRA_REVIEW_SHOTS,name+'.png'),Buffer.from(shot.data,'base64'));
  }
  await until(()=>panel.evaluate('document.querySelectorAll(".key").length===38'));
  const info=async()=> (await main.evaluate('window.suira.app.info()')).windows.find(w=>w.url.endsWith('/quickpanel.html'));
  await until(async()=>(await info()).visible);await wait(200);assert.equal((await info()).nativeBlur,nativeBackdropExpected,'Rounded panel follows native backdrop support');
  await until(()=>fs.existsSync(path.join(tmp,'first-frame')));
  assert.equal(fs.readFileSync(path.join(tmp,'first-frame'),'utf8'),'true','bound application image decoded at panel preparation');
  console.log('PASS native binding icon decoded by first prepared frame');
  await until(()=>panel.evaluate('!document.getElementById("panel-guide").hidden'));
  assert.equal(await panel.evaluate('getComputedStyle(document.querySelector(".foot-hints")).display'),'none');
  await panel.evaluate(`document.getElementById('guide-close').click();true`);
  await until(()=>panel.evaluate('window.suira.settings.get().then(settings=>settings.panelGuideSeen)'));
  await panel.send('Emulation.setDefaultBackgroundColorOverride',{color:{r:0,g:0,b:0,a:0}});
  const shot=await panel.send('Page.captureScreenshot',{format:'png'}),png=require('pngjs').PNG.sync.read(Buffer.from(shot.data,'base64'));
  const alpha=png.data[(Math.floor(png.height*.5)*png.width+20)*4+3];assert.ok(alpha>0&&alpha<255,'Panel layer remains translucent over the native backdrop, alpha='+alpha);
  console.log('PASS actual rendered panel alpha '+alpha+'/255; permanent hints hidden; first-use guide dismisses and persists');
  assert.equal(await panel.evaluate('document.getElementById("search").placeholder'),'搜索工具、应用、内容');
  await panel.evaluate('document.getElementById("quick-layout").click();true');
  await until(()=>panel.evaluate('document.getElementById("panel").dataset.compact==="true"&&document.querySelectorAll(".key").length>0'));
  const compact=await panel.evaluate('({count:document.querySelectorAll(".key").length,onlyBound:[...document.querySelectorAll(".key")].every(k=>["bound","custom"].includes(k.dataset.state)),authority:window.suira.panel.state().then(s=>s.keys.length)})');
  assert.ok(compact.count<38&&compact.onlyBound);assert.equal((await panel.evaluate('window.suira.panel.state()')).keys.length,38,'Compact presentation keeps the full keyboard binding map');
  assert.equal(await panel.evaluate('(()=>{const g=document.getElementById("key-grid");return g.scrollWidth<=g.clientWidth+1;})()'),true);
  await panel.evaluate('window.suira.settings.update({panelCompact:false})');await until(()=>panel.evaluate('document.querySelectorAll(".key").length===38'));
  console.log('PASS compact panel hides empty keys and retains all key bindings');
  const cleanup=await main.evaluate(`(async()=>{const a=await window.suira.content.addText({text:'history capture fixture',source:'screenshot'}),b=await window.suira.content.addText({text:'history task fixture',source:'clipboard'});const t=await window.suira.tasks.create('preserved cleanup fixture');await window.suira.tasks.addItem({taskId:t.task.id,itemId:b.item.id});const result=await window.suira.content.clearClipboard();return {...result,items:await window.suira.content.list({limit:100})};})()`);
  assert.ok(cleanup.removed>=1);assert.ok(cleanup.protected>=1);assert.ok(!cleanup.items.some(item=>item.text==='history capture fixture'));assert.ok(cleanup.items.some(item=>item.text==='history task fixture'));
  console.log('PASS real history cleanup IPC removes captures and preserves task content');
  const measureSearch = () => panel.evaluate(`(() => {
    const field = document.querySelector('.search-field').getBoundingClientRect();
    const neighbors = [...document.querySelectorAll('.panel-brand,.panel-modes,#recent-context-trigger,#presentation-toggle,#toolbox')]
      .filter(node => node.checkVisibility()).map(node => node.getBoundingClientRect());
    return { width:field.width, clear:neighbors.every(rect => field.right <= rect.left+1 || field.left >= rect.right-1),
      onScreen:field.left >= 0 && field.right <= innerWidth };
  })()`);
  const capsule=await measureSearch();
  assert.ok(capsule.width<=320&&capsule.clear&&capsule.onScreen,JSON.stringify(capsule));
  assert.equal(await panel.evaluate('getComputedStyle(document.getElementById("search")).opacity'),'1');
  await panel.evaluate(`document.documentElement.dispatchEvent(new PointerEvent('pointerleave'));document.getElementById('panel-more').click();true`);
  assert.equal(await panel.evaluate('document.getElementById("panel-more-menu").hidden'),false);
  await until(()=>panel.evaluate('document.getElementById("panel").getAnimations({subtree:true}).every(animation=>animation.playState!=="running"||animation.effect?.getComputedTiming().iterations===Infinity)'));
  const menuHeight=await panel.evaluate('document.getElementById("panel-more-menu").getBoundingClientRect().height');
  const centerOf = selector => panel.evaluate(`(() => {
    const { x, y, width, height } = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { x: x + width / 2, y: y + height / 2 };
  })()`);
  const moveTo = point => panel.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  for (const name of ['display', 'layout', 'appearance']) {
    await moveTo(await centerOf('[data-menu-section="' + name + '"]'));
    const flyout = await until(() => panel.evaluate(`(() => {
      const submenu = document.querySelector('[data-menu-group="${name}"]');
      if (submenu.hidden) return false;
      const rect = submenu.getBoundingClientRect();
      const menu = document.getElementById('panel-more-menu').getBoundingClientRect();
      const style = getComputedStyle(submenu);
      return { x: rect.left + 2, y: rect.top + 20, right: rect.left >= menu.right,
        menuHeight: menu.height, scale: style.scale, translate: style.translate };
    })()`));
    assert.equal(flyout.right, true);
    assert.ok(Math.abs(flyout.menuHeight - menuHeight) <= 1);
    assert.equal(flyout.scale, 'none', name + ' submenu must open with a stable hit area');
    assert.equal(flyout.translate, 'none', name + ' submenu must open at its final position');
    await moveTo({ x: flyout.x, y: flyout.y });
    await until(() => panel.evaluate(`document.querySelector('[data-menu-group="${name}"]').matches(':hover')`));
    await wait(240);
    assert.equal(await panel.evaluate(`document.querySelector('[data-menu-group="${name}"]').hidden`), false);
  }
  const dots=await panel.evaluate(`(() => {
    const button = document.getElementById('panel-more').getBoundingClientRect();
    const icon = document.querySelector('#panel-more svg').getBoundingClientRect();
    return Math.abs(button.x + button.width / 2 - icon.x - icon.width / 2)
      + Math.abs(button.y + button.height / 2 - icon.y - icon.height / 2);
  })()`);
  assert.ok(dots < 1);
  console.log('PASS all three flyouts open to the right without resizing the parent and remain open after immediate pointer entry; SVG dots centered');
  await panel.evaluate(`document.querySelector('[data-menu-section="appearance"]').focus();true`);
  await panel.send('Input.dispatchKeyEvent',{type:'keyDown',key:'ArrowRight',code:'ArrowRight',windowsVirtualKeyCode:39});
  assert.equal(await panel.evaluate('document.activeElement.hasAttribute("data-theme")'),true);
  await panel.send('Input.dispatchKeyEvent',{type:'keyDown',key:'ArrowLeft',code:'ArrowLeft',windowsVirtualKeyCode:37});
  assert.equal(await panel.evaluate('document.activeElement.dataset.menuSection'),'appearance');
  await panel.evaluate(`document.querySelector('[data-menu-section="appearance"]').click();document.querySelector('[data-theme="dark"]').click();true`);
  await until(async()=>(await panel.evaluate('window.suira.settings.get()')).theme==='dark');
  await panel.evaluate(`document.getElementById('panel-more').click();document.querySelector('[data-menu-section="appearance"]').click();document.querySelector('[data-theme="light"]').click();true`);
  await until(async()=>(await panel.evaluate('window.suira.settings.get()')).theme==='light');
  await until(()=>panel.evaluate('document.getElementById("panel-more-menu").hidden'));
  await panel.evaluate(`document.getElementById('panel-more').click();true`);
  await panel.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  assert.equal(await panel.evaluate('document.getElementById("panel-more-menu").hidden'),true);
  await panel.evaluate(`window.suira.quick.setPresentation('fullscreen')`);await until(async()=>(await info()).full);
  const waitForFullscreenFit=()=>until(()=>panel.evaluate(`(()=>{
    const panel=document.getElementById('panel'), body=document.getElementById('panel-body');
    const grid=document.getElementById('key-grid');
    if(panel.dataset.presentation!=='fullscreen'||!grid.offsetWidth||!grid.offsetHeight)return false;
    if(panel.getAnimations().some(animation=>animation.playState==='running'))return false;
    const expectedScale=Math.min((body.clientWidth-16)/grid.offsetWidth,(body.clientHeight-16)/grid.offsetHeight);
    return Number(panel.style.getPropertyValue('--keyboard-scale'))===expectedScale;
  })()`));
  await waitForFullscreenFit();
  assert.equal(await panel.evaluate('document.getElementById("panel").dataset.mode'),'actions');
  async function checkFullscreenKeyboard() {
    const keyboard=await panel.evaluate(`(()=>{const k=document.getElementById('key-grid').getBoundingClientRect(),b=document.getElementById('panel-body').getBoundingClientRect();return {count:document.querySelectorAll('.key').length,inside:k.left>=b.left&&k.right<=b.right&&k.top>=b.top&&k.bottom<=b.bottom,square:[...document.querySelectorAll('.key-card')].every(key=>{const r=key.getBoundingClientRect();return Math.abs(r.width-r.height)<1;})};})()`);
    assert.deepEqual(keyboard,{count:38,inside:true,square:true});
  }
  await checkFullscreenKeyboard();
  await panel.send('Emulation.setDeviceMetricsOverride',{width:800,height:480,deviceScaleFactor:1,mobile:false});
  try {
    await until(()=>panel.evaluate('innerWidth===800 && innerHeight===480'));
    await waitForFullscreenFit();
    await checkFullscreenKeyboard();
  } finally {
    await panel.send('Emulation.clearDeviceMetricsOverride');
  }
  await panel.evaluate(`window.suira.quick.setPresentation('window')`);await until(async()=>!(await info()).full);
  console.log('PASS entering fullscreen preserves actions and proportionally scales all 38 keys within the display');
  await panel.evaluate(`document.getElementById('panel-more').click();document.querySelector('[data-menu-section="layout"]').click();document.querySelector('[data-layout="apps"]').click();true`);
  assert.equal(await panel.evaluate('document.getElementById("panel").dataset.mode'),'apps');
  await panel.evaluate(`document.getElementById('panel-more').click();document.querySelector('[data-menu-section="display"]').click();document.querySelector('[data-display="fullscreen"]').click();true`);
  await until(async()=>(await info()).full);
  await panel.evaluate(`document.getElementById('panel-more').click();document.querySelector('[data-menu-section="display"]').click();document.querySelector('[data-display="window"]').click();true`);
  await until(async()=>!(await info()).full);
  await panel.evaluate(`document.getElementById('mode-actions').click();true`);
  console.log('PASS permanent compact search without header overlap, shared options menu, real light/dark settings and Escape dismissal');
  await panel.evaluate(`document.getElementById('panel-more').click();document.querySelector('[data-menu-action="releases"]').click();true`);
  await until(()=>panel.evaluate('!document.getElementById("update-dialog").hidden&&document.getElementById("update-message").textContent.includes("安装版")'));
  assert.equal(await panel.evaluate('document.getElementById("update-action").disabled'),true);
  await panel.evaluate(`document.getElementById('update-close').click();true`);
  console.log('PASS update menu opens real updater UI; development mode gives explicit unsupported state without downloading');
  const found=await panel.evaluate(`window.suira.apps.search('wx')`);assert.equal(found.length,2);assert.equal(found[0].name,'微信');
  assert.equal((await panel.evaluate(`window.suira.apps.search('weixin')`)).length,2);
  assert.equal((await panel.evaluate(`window.suira.apps.search('微信')`)).length,2);
  const {searchAppCandidates}=require('../lib/search');
  const examples=['微信','微信开发者工具','Wallpaper Engine：壁纸引擎','Windows PowerShell'].map(title=>({id:title,title,kind:'app',subtitle:'应用',keywords:title}));
  assert.deepEqual(searchAppCandidates('wei',examples).map(item=>item.title),['微信','微信开发者工具']);
  console.log('PASS binding application index: Chinese, pinyin and initials use production search');
  await main.evaluate('window.suira.quick.show()');
  await panel.send('Page.bringToFront');
  await until(()=>panel.evaluate('document.hasFocus()'));
  await main.evaluate(`window.suira.content.addText({title:'微信流程',text:'微信相关的私人文字'})`);
  await panel.evaluate(`document.getElementById('mode-apps').click();true`);
  await until(()=>panel.evaluate('document.querySelectorAll(".app-item").length===4'));
  await until(()=>panel.evaluate('[...document.querySelectorAll(".app-icon img")].length===4&&[...document.querySelectorAll(".app-icon img")].every(i=>i.naturalWidth>0)'));
  assert.equal(await panel.evaluate(`getComputedStyle(document.querySelector('.app-item')).backgroundColor`),'rgba(0, 0, 0, 0)');
  await panel.evaluate(`(()=>{const input=document.getElementById('search');input.value='w';input.dispatchEvent(new Event('input',{bubbles:true}));return true;})()`);
  await until(()=>panel.evaluate('document.querySelectorAll(".command-item").length===2')).catch(async error=>{console.error('Search state:',await panel.evaluate(`({query:document.getElementById('search').value,mode:document.getElementById('panel').dataset.mode,body:document.getElementById('command-list').textContent})`));throw error;});
  assert.equal(await panel.evaluate('[...document.querySelectorAll(".command-item")].every(b=>b.dataset.kind==="app")'),true);
  await until(()=>panel.evaluate('[...document.querySelectorAll(".command-icon img")].length===2&&[...document.querySelectorAll(".command-icon img")].every(i=>i.naturalWidth>0)'));
  assert.equal(await panel.evaluate("document.querySelector('.command-copy b').textContent"),'微信');
  assert.ok(await panel.evaluate("document.getElementById('result-0').offsetLeft < document.getElementById('result-1').offsetLeft"));
  await searchShot('launchpad-search');
  await panel.send('Input.dispatchKeyEvent',{type:'keyDown',key:'ArrowRight',code:'ArrowRight',windowsVirtualKeyCode:39});
  assert.equal(await panel.evaluate("document.querySelector('.command-item.is-selected').id"),'result-1');
  await panel.evaluate("document.getElementById('search-clear').click();true");
  await panel.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
  await panel.evaluate(`window.__switchMotion=[];document.addEventListener('animationstart',e=>{
    if (e.animationName==='panel-in'||e.animationName==='panel-out') window.__switchMotion.push(e.animationName);
  },true);true`);
  await panel.send('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',windowsVirtualKeyCode:32});
  await panel.send('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});
  await until(()=>panel.evaluate("state.mode==='actions'"));
  await until(()=>panel.evaluate("window.__switchMotion.includes('panel-in') && window.__switchMotion.includes('panel-out')"));
  console.log('PASS Space starts both outgoing and incoming panel animations');
  await panel.evaluate("focusSearch();document.getElementById('search').value='w';updateSearch('w');true");
  await until(()=>panel.evaluate("state.commandResults.some(item=>item.title==='微信')"));
  await searchShot('actions-search');
  assert.ok(await panel.evaluate(`(()=>{
    const input=document.querySelector('.search-field').getBoundingClientRect();
    const list=document.getElementById('command-section').getBoundingClientRect();
    return Math.abs(input.width-list.width)<2 && Math.abs(input.bottom-list.top)<2;
  })()`));
  await panel.evaluate("clearSearch();true");
  console.log('PASS app grid has no glass cards; application search excludes content and renders real native icons');
  const sourceNames = '["notepad.exe","记事本"]';
  assert.equal((await panel.evaluate(`window.suira.clipboardBar.sourceIcons(${sourceNames})`)).code, 'IPC_FORBIDDEN');
  await main.evaluate('window.suira.clipboardBar.show()');
  const bar = await until(() => connect(port, target => target.url.endsWith('/clipboardbar.html')));
  sockets.push(bar.ws);
  await until(() => bar.evaluate('Boolean(window.suira?.clipboardBar)'));
  const provenanceIcons = await bar.evaluate(`window.suira.clipboardBar.sourceIcons(${sourceNames})`);
  assert.match(provenanceIcons['notepad.exe'], /^data:image\/png;base64,/);
  assert.equal(provenanceIcons['notepad.exe'], provenanceIcons['记事本']);
  await bar.evaluate('window.suira.clipboardBar.hide()');
  await main.evaluate('window.suira.quick.show()');
  await until(async () => (await info()).visible);
  // A delayed focus change after closing the clipboard bar dismisses the
  // picker. Simulate the focus a native click would give the panel.
  await panel.send('Page.bringToFront');
  await until(()=>panel.evaluate('document.hasFocus()'));
  console.log('PASS clipboard source icons use the native loader and are restricted to the history bar');
  const emptyKey=await panel.evaluate(`(()=>{
    document.getElementById('mode-actions').click();
    const slot=document.querySelector('.key[data-state="unbound"]');
    if(!slot)return '';
    slot.click();document.getElementById('binding-app').click();
    return slot.dataset.key;
  })()`);
  assert.ok(emptyKey,'No unbound application slot');
  await until(()=>panel.evaluate('document.querySelectorAll(".binding-app-option").length===4'));
  await panel.evaluate(`(()=>{const input=document.getElementById('binding-app-search');input.value='weixin';input.dispatchEvent(new Event('input',{bubbles:true}));return true;})()`);
  assert.equal(await panel.evaluate('document.querySelectorAll(".binding-app-option").length'),0,'Pending query must clear stale choices');
  await until(()=>panel.evaluate('document.querySelectorAll(".binding-app-option").length===2'));
  await until(()=>panel.evaluate('[...document.querySelectorAll(".picker-app-icon img")].length===2'));
  await panel.evaluate(`document.getElementById('binding-app-search').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));document.getElementById('binding-app-search').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));true`);
  await until(()=>panel.evaluate('document.getElementById("binding-editor").hidden'));
  const key=(await panel.evaluate('window.suira.panel.state()')).keys.find(k=>k.key===emptyKey);assert.equal(key.label,'微信开发者工具');assert.equal(key.appPath,links[1]);
  await until(()=>panel.evaluate(`Boolean(document.querySelector('.key[data-key="${emptyKey}"] .key-app-icon img'))`));
  console.log('PASS bind indexed app by keyboard, retain its display name and native key icon, no manual file picker required');
  await panel.evaluate(`document.getElementById('toolbox').click();true`);
  const tools=await panel.evaluate(`[...document.querySelectorAll('.tool-item')].map(b=>{const r=b.getBoundingClientRect();return {icon:!!b.querySelector('.tool-mark .suira-art'),width:r.width,height:r.height};})`);
  assert.ok(tools.length>=15&&tools.every(t=>t.icon&&Math.abs(t.width-t.height)<1&&t.width<=97));
  assert.deepEqual(await panel.evaluate(`window.suira.quick.setPresentation('invalid')`),{ok:false,error:'无效的显示模式'});
  for(let n=0;n<3;n++){
    // CDP invokes IPC without a native click. Restore user-visible focus before
    // exercising the menu action; production deliberately dismisses on blur.
    await main.evaluate('window.suira.quick.show()');
    await panel.send('Page.bringToFront');
    assert.equal((await panel.evaluate(`window.suira.quick.setPresentation('fullscreen')`)).ok,true);
    await until(async()=>{const win=await info();return win.full&&win.visible&&Object.keys(win.bounds).every(k=>Math.abs(win.bounds[k]-win.display[k])<=1);}).catch(async error=>{console.error('Fullscreen state:',await info());throw error;});
    assert.equal((await info()).nativeBlur,nativeBackdropExpected,'Fullscreen follows native backdrop support');
    await panel.evaluate(`document.getElementById('mode-apps').click();true`);
    assert.equal(await panel.evaluate(`document.getElementById('panel').dataset.presentation`),'fullscreen');
    await panel.evaluate(`document.getElementById('panel-more').click();true`);
    assert.equal(await panel.evaluate('document.getElementById("panel-more-menu").hidden'),false);
    await panel.evaluate(`closeMoreMenu(false);true`);
    assert.equal(await panel.evaluate(`getComputedStyle(document.querySelector('.panel-brand')).display==='none'&&getComputedStyle(document.querySelector('.panel-foot')).display==='none'`),true);
    assert.equal(await panel.evaluate(`getComputedStyle(document.getElementById('apps-grid')).gridTemplateRows.split(' ').length`),5);
    // The reveal animation scales the entire panel before it reaches its final geometry.
    await until(()=>panel.evaluate('document.getElementById("panel").getAnimations().every(animation=>animation.playState!=="running")'));
    const searchBox=await panel.evaluate(`(()=>{const r=document.querySelector('.search-field').getBoundingClientRect();return {height:r.height,center:r.x+r.width/2,viewport:innerWidth};})()`);
    assert.ok(Math.abs(searchBox.height-44)<1&&Math.abs(searchBox.center-searchBox.viewport/2)<=2,JSON.stringify(searchBox));
    assert.equal(await panel.evaluate(`document.getElementById('panel-body').scrollWidth<=document.getElementById('panel-body').clientWidth+1`),true);
    await panel.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await until(async()=>{const win=await info();return !win.full&&win.visible&&win.bounds.width<win.display.width;});
  }
  console.log('PASS square toolbox icons; three borderless full-display / Escape-to-window cycles preserve visible usable bounds');
  await panel.evaluate(`window.suira.quick.setPresentation('fullscreen')`);await until(async()=>(await info()).full);
  await panel.evaluate(`window.__originalApps=state.apps;state.apps=Array.from({length:71},(_,index)=>({...state.apps[0],name:'测试应用 '+index}));state.appPage=0;renderApps();true`);
  assert.equal(await panel.evaluate('document.querySelectorAll(".app-item").length'),35);
  assert.equal(await panel.evaluate('document.querySelectorAll("#apps-dots button").length'),3);
  await panel.evaluate(`document.querySelector('#apps-dots button[data-page="2"]').click();true`);
  assert.equal(await panel.evaluate('document.querySelectorAll(".app-item").length'),1);
  await panel.evaluate(`state.apps=window.__originalApps;state.appPage=0;renderApps();true`);
  const background=await panel.evaluate('window.suira.quick.background()');
  assert.match(background.tone,/^(light|dark|mixed)$/);
  assert.deepEqual(background,{tone:background.tone,source:'native'},'Fullscreen uses the live backdrop without a wallpaper image');
  for(const scheme of ['light','dark']){
    await panel.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:scheme}]});
    await panel.evaluate(`(()=>{const input=document.getElementById('search');input.value='wx';input.dispatchEvent(new Event('input',{bubbles:true}));return true;})()`);
    await until(()=>panel.evaluate('document.querySelectorAll(".command-item").length===2'));
    const colors=await panel.evaluate(`(()=>{const p=document.createElement('span');p.style.color='var(--ink)';p.style.background='var(--tool-surface)';document.body.append(p);const expected={ink:getComputedStyle(p).color,surface:getComputedStyle(p).backgroundColor};p.remove();return {...expected,title:getComputedStyle(document.querySelector('.command-copy b')).color,input:getComputedStyle(document.getElementById('search')).color,background:getComputedStyle(document.querySelector('.command-section')).backgroundColor};})()`);
    assert.equal(colors.input,colors.ink);
    assert.equal(colors.title,await panel.evaluate("getComputedStyle(document.querySelector('#apps-panel')).color"));
    assert.equal(colors.background,'rgba(0, 0, 0, 0)','Launchpad matches stay on the native backdrop');
    await panel.evaluate(`document.getElementById('mode-apps').click();true`);
  }
  await panel.evaluate('window.suira.quick.toggle()');
  await until(async()=>!(await info()).visible);
  await main.evaluate('window.suira.quick.show()');await until(async()=>(await info()).full&&(await info()).visible);
  await panel.evaluate(`window.suira.quick.setPresentation('fullscreen')`);await until(async()=>(await info()).full);
  console.log('PASS light/dark search foreground and icon grid; shortcut toggle hides and reopens the selected fullscreen mode');
  console.log('PASS five-row / 35-app pages, interactive page dots and live native background without a wallpaper image');
  await panel.evaluate('window.suira.quick.hide()');await until(async()=>!(await info()).visible);
  await main.evaluate('window.suira.quick.show()');await until(async()=>(await info()).full&&(await info()).visible);
  assert.equal((await main.evaluate('window.suira.quick.presentation()')).mode,'fullscreen');
  console.log('PASS hide and reopen retain the selected fullscreen mode');
  await panel.evaluate("clearSearch();setMode('apps');true");
  await until(()=>panel.evaluate('document.querySelectorAll("#apps-grid .app-item").length===4'));
  const point=slot=>panel.evaluate(`(()=>{const r=document.querySelectorAll('#apps-grid .app-item')[${slot}].querySelector('.app-icon').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
  const drag=async(from,to)=>{
    await panel.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',buttons:1,clickCount:1,...from});
    await panel.send('Input.dispatchMouseEvent',{type:'mouseMoved',buttons:1,...to});
    await panel.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...to});
  };
  const original=await panel.evaluate('layoutSnapshot()');
  await drag(await point(0),await point(1));
  await until(()=>panel.evaluate('Boolean(document.querySelector(".folder-icon"))'));
  await panel.evaluate(`document.querySelector('.folder-icon').closest('button').click();
    const folderName=document.getElementById('app-folder-name');folderName.value="效率";folderName.dispatchEvent(new Event('change'));leaveFolder();true`);
  await panel.evaluate('layoutWrites.then(()=>true)');
  const saved=await panel.evaluate('window.suira.apps.layout()');
  assert.deepEqual(saved,[{name:'效率',paths:[original[1],original[0]]},...original.slice(2)]);
  assert.equal((await panel.evaluate('window.suira.apps.saveLayout(["unknown"])')).ok,false);
  console.log('PASS pointer drag, folder rename and validated layout persistence');
  await panel.evaluate(`document.getElementById('panel-more').click();document.querySelector('[data-menu-section="appearance"]').click();document.querySelector('[data-material="solid"]').click();true`);
  await until(()=>panel.evaluate(`window.suira.settings.get().then(settings=>settings.panelMaterial==='solid')`));await until(async()=>(await info()).nativeBlur===false);assert.equal((await info()).nativeBlur,false,'Stronger blocking disables blur');
  main.ws.close();panel.ws.close();const stopped=new Promise(resolve=>child.once('exit',resolve));child.kill();await stopped;await wait(200);
  const nextLog=fs.openSync(path.join(tmp,'app.log'),'a');child=spawn(electron,[entry,'--remote-debugging-port='+port],{cwd:root,env,windowsHide:true,stdio:['ignore',nextLog,nextLog]});fs.closeSync(nextLog);
  const resumed=await until(()=>connect(port,t=>t.url.endsWith('/index.html')));sockets.push(resumed.ws);await until(()=>resumed.evaluate('Boolean(window.suira?.quick)'));
  assert.equal((await resumed.evaluate('window.suira.quick.presentation()')).mode,'fullscreen');
  assert.equal((await resumed.evaluate('window.suira.settings.get()')).panelMaterial,'solid');
  await resumed.evaluate('window.suira.quick.show()');
  await until(async()=>(await resumed.evaluate('window.suira.app.info()')).windows.some(w=>w.url.endsWith('/quickpanel.html')&&w.full&&w.visible));
  console.log('PASS restart reopens the selected fullscreen mode');
  const again=await until(()=>connect(port,t=>t.url.endsWith('/quickpanel.html')));sockets.push(again.ws);
  await until(()=>again.evaluate('Boolean(document.getElementById("panel-more"))'));
  assert.deepEqual(await again.evaluate('window.suira.apps.layout()'),saved,'Layout survived process restart');
  await again.evaluate(`document.getElementById('panel-more').click();document.querySelector('[data-menu-action="shortcuts"]').click();true`);
  const settings = await until(() => connect(port, t => t.url.includes('tool=settings')));sockets.push(settings.ws);
  await until(() => settings.evaluate('Boolean(document.querySelector("[data-setting-tab=shortcuts]"))'));
  await until(() => settings.evaluate('document.querySelector("[data-setting-tab=shortcuts]").classList.contains("is-active")'));
  await until(() => settings.evaluate('document.documentElement.classList.contains("settings-painted") && !document.hidden'));
  console.log('PASS shortcuts menu opens the standalone shortcut settings window');
  await resumed.evaluate('window.suira.quick.show()');await again.evaluate(`window.suira.quick.setPresentation('window')`);
  await again.evaluate('window.suira.quick.hide()');await resumed.evaluate('window.suira.quick.show()');
  await until(async()=>(await resumed.evaluate('window.suira.app.info()')).windows.some(w=>w.url.endsWith('/quickpanel.html')&&!w.full&&w.visible));
  assert.equal((await resumed.evaluate('window.suira.settings.get()')).panelPresentation,'window');
  console.log('PASS selecting window replaces the saved fullscreen preference and reopens as a window');
  await again.evaluate(`document.getElementById('panel-more').click();document.querySelector('[data-menu-section="appearance"]').click();document.querySelector('[data-material="clear"]').click();true`);
  await until(()=>again.evaluate(`getComputedStyle(document.getElementById('panel')).getPropertyValue('--panel-opacity').trim()==='0.87'`));
  assert.equal((await resumed.evaluate('window.suira.settings.get()')).panelMaterial,'clear');assert.equal((await resumed.evaluate('window.suira.app.info()')).windows.find(w=>w.url.endsWith('/quickpanel.html')).nativeBlur,nativeBackdropExpected,'Clear material follows native backdrop support');
  console.log('PASS material presets apply immediately and persist across restart');
  await again.evaluate('window.suira.quick.hide()');
  await resumed.evaluate('window.suira.settings.update({globalShortcutsEnabled:true})');
  const shortcut=()=>fs.appendFileSync(path.join(tmp,'launchpad.trigger'),'1');
  shortcut();
  await until(async()=>(await resumed.evaluate('window.suira.app.info()')).windows.some(w=>w.url.endsWith('/quickpanel.html')&&w.visible&&w.full));
  assert.equal(await again.evaluate("directApps && state.mode==='apps' && presentation==='fullscreen'"),true);
  await until(()=>again.evaluate("document.querySelector('.folder-icon') && document.activeElement===document.getElementById('search')"));
  assert.equal((await resumed.evaluate('window.suira.settings.get()')).panelPresentation,'window');
  shortcut();
  await until(async()=>(await resumed.evaluate('window.suira.app.info()')).windows.some(w=>w.url.endsWith('/quickpanel.html')&&!w.visible));
  await resumed.evaluate('window.suira.quick.show()');
  await until(()=>again.evaluate("state.mode==='actions' && presentation==='window'"));
  console.log('PASS dedicated app shortcut toggles fullscreen and preserves normal workbench preferences');
  // A standalone settings window can outlive the hidden workbench.
  await again.evaluate('window.suira.quick.hide()');
  await resumed.evaluate('window.suira.window.close()');
  await settings.send('Page.bringToFront');
  await until(async()=>!(await settings.evaluate('window.suira.app.info()')).windows.some(w=>w.url.endsWith('/index.html')));
  const recordLaunchpad = async () => {
    const point = await settings.evaluate(`(()=>{
      const input=document.getElementById('setting-key-launchpad');
      input.scrollIntoView({block:'center',behavior:'instant'});
      const r=input.getBoundingClientRect();
      return {x:r.x+r.width/2,y:r.y+r.height/2};
    })()`);
    for (const type of ['mousePressed','mouseReleased']) {
      await settings.send('Input.dispatchMouseEvent',{type,button:'left',clickCount:1,...point});
    }
    await until(()=>settings.evaluate(`document.activeElement.id==='setting-key-launchpad' ||
      document.getElementById('status-launchpad').classList.contains('is-error')`));
    assert.equal(await settings.evaluate('document.activeElement.id'),'setting-key-launchpad',
      await settings.evaluate("document.getElementById('status-launchpad').textContent"));
  };
  await recordLaunchpad();
  await settings.evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
  await until(()=>settings.evaluate("document.activeElement.id!=='setting-key-launchpad'"));
  assert.equal((await settings.evaluate('window.suira.shortcuts.get()')).bindings.launchpad,'Alt+F2');
  await recordLaunchpad();
  await settings.evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'F6',ctrlKey:true,bubbles:true}))");
  await until(async()=>(await settings.evaluate('window.suira.shortcuts.get()')).bindings.launchpad==='Control+F6');
  await until(()=>settings.evaluate("document.activeElement.id!=='setting-key-launchpad'"));
  assert.equal((await settings.evaluate('window.suira.shortcuts.get()')).status.launchpad.recording,undefined);
  console.log('PASS standalone settings can cancel, re-record and save the launchpad shortcut after workbench teardown');
})().catch(error=>{console.error(error);if(fs.existsSync(path.join(tmp,'app.log')))console.error(fs.readFileSync(path.join(tmp,'app.log'),'utf8').slice(-1700));process.exitCode=1;}).finally(async()=>{
  sockets.forEach(ws=>ws.close());if(child&&child.exitCode===null)child.kill();await wait(500);
  const absolute=path.resolve(tmp);if(path.dirname(absolute)!==path.resolve(os.tmpdir())||!path.basename(absolute).startsWith('suira-workspace-'))throw Error('Unsafe cleanup path');fs.rmSync(absolute,{recursive:true,force:true,maxRetries:4,retryDelay:300});
});
