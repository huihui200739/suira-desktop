'use strict';
// Real Electron renderer/IPC with an isolated synthetic profile. Never inspect or
// mutate the installed application, user's clipboard, documents or shortcuts.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { connect } = require('./runtime-client');
const { SuiraStore } = require('../lib/store');
// The current workbench uses titlebar tabs. Keep the former sidebar fixture
// available via --legacy-sidebar for historical builds. Give each current
// workflow its own store so selection, history and page counts cannot leak.
const scenarios = ['--station', '--search', '--measure-motion'];
if (!process.argv.includes('--legacy-sidebar') && !scenarios.some(flag => process.argv.includes(flag))) {
  const env = {...process.env};
  if (process.argv.includes('--shots')) {
    env.SUIRA_STATION_SHOTS ||= path.join(__dirname, '../docs/product/station');
    env.SUIRA_SEARCH_SHOTS ||= path.join(__dirname, '../docs/product/search');
    fs.mkdirSync(env.SUIRA_STATION_SHOTS, {recursive:true});
  }
  for (const scenario of scenarios) {
    execFileSync(process.execPath, [__filename, scenario], {stdio:'inherit', windowsHide:true, env});
  }
  return;
}
const portal = process.argv.includes('--station') && process.argv.includes('--portal') && require('./portal-screenshots');
const root = path.resolve(__dirname, '..'), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-workspace-'));
const measureMotion = process.argv.includes('--measure-motion');
const appRoot = measureMotion && process.env.SUIRA_MOTION_APP_ROOT ? path.resolve(process.env.SUIRA_MOTION_APP_ROOT) : root;
const sockets = [], errors = [], wait = ms => new Promise(resolve => setTimeout(resolve, ms));
// Fractional Windows DPI can round a CSS edge by one device pixel.
const near = (value, expected) => Math.abs(value - expected) <= 1;
const close = (value, expected, label) => assert.ok(near(value, expected), `${label || 'geometry'}: ${value} vs ${expected}`);
let child;
async function until(fn, label = 'state') {
  let last;
  for (let i = 0; i < 150; i++) { try { const result = await fn(); if (result) return result; } catch (error) { last = error; } await wait(60); }
  throw last || Error('Timed out: ' + label);
}
(async () => {
  const profile = path.join(tmp, 'profile'), store = new SuiraStore(path.join(profile, 'suira-data.json'));
  await store.updateSettings({ recordClipboard: false, globalShortcutsEnabled: false, panelGuideSeen: true });
  const task = store.createTask(portal ? '江南短片' : '产品体验打磨');
  let item, removedTask, link;
  if (portal) portal.seed(store, task);
  else {
    item = store.addItem({ kind: 'text', title: '让工作自然继续', text: '收起导航，专注当前内容。\n任务、截图和文字仍然触手可及。', source: { type: 'user' } });
    store.addItemToTask(task.id, item.id);
    removedTask=store.createTask('验收中会删除的任务');store.addItemToTask(removedTask.id,item.id);
    store.addItem({ kind: 'text', title: '整理结果', text: '保留一个干净的阅读界面。', parentIds: [item.id], source: { type: 'derived' } });
    link=store.addItem({ kind: 'link', title: '链接示例', text: 'https://example.com', source: { type: 'user' } });
    if (process.argv.includes('--station')) {
      store.updateTask(removedTask.id, { title: '旅行短片' });
      const research = store.createTask('竞品研究');
      const entries = [[task, 'panel-light.webp', '首页要保留足够的留白。'],
        [removedTask, 'lake.webp', '日落后，留两秒给湖面。'],
        [research, 'markdown.webp', '对比两版的编辑体验。']];
      for (const [target, file, caption] of entries) {
        const bytes = fs.readFileSync(path.join(root, 'pay-portal/public/shots', file));
        const {width,height}=await require('sharp')(bytes).metadata();
        const filePath = file==='markdown.webp' && !portal ? path.join(tmp, file) : '';
        if (filePath) fs.writeFileSync(filePath, bytes);
        const photo = store.addItem({kind:'image', title:'布局参考', filePath, thumbnail:'data:image/webp;base64,'+bytes.toString('base64'),
          source:{type:file==='panel-light.webp'?'clipboard':'screenshot'},meta:{width,height}});
        store.addItemToTask(target.id, photo.id);
        const memo = store.createNote({text:caption});
        store.addItemToTask(target.id, 'note:' + memo.id);
      }
    }
  }
  const searchCheck = process.argv.includes('--search') && require('./search-flow-check');
  if (searchCheck) {
    searchCheck.seed(store, task);
    for (let i=1; i<=8; i++) {
      const row = store.createTask('交付阶段 '+i);
      if (i > 1) store.addItemToTask(row.id, store.data.items[i-1].id);
    }
  }
  if (measureMotion) for (let index = 0; index < 300; index++) {
    store.addItem({ kind: 'text', title: `Record ${index}: ${index % 2 ? 'blue' : 'green'}`, text: index + ' Sample content for scroll and filter. '.repeat(5), source: { type: 'user' } });
  }
  if (!portal && process.argv.includes('--station') && process.env.SUIRA_TEST_APP_SHORTCUT) {
    await store.setPanelBindings({ '2': {type:'app',name:'微信',target:process.env.SUIRA_TEST_APP_SHORTCUT} });
  }
  await store.save();
  const server = net.createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port; await new Promise(resolve => server.close(resolve));
  const entry = path.join(tmp, 'app.js');
  // The station scenario only relays images between its own test windows. Never target another desktop app.
  const stationTarget = process.argv.includes('--station') ? `
    const panel = require(${JSON.stringify(path.join(appRoot, 'lib/panel-native.js'))});
    const create = panel.createPanelNative;
    panel.createPanelNative = () => ({ ...create(), foreground: () => ({ pid:process.pid }) });
  ` : '';
  fs.writeFileSync(entry, `const {app,clipboard,globalShortcut}=require('electron');${stationTarget}app.getVersion=()=>${JSON.stringify(require('../package.json').version)};app.setPath('userData',${JSON.stringify(profile)});clipboard.read=async()=>[];clipboard.readText=async()=>'';clipboard.write=async()=>{};globalShortcut.register=()=>false;require(${JSON.stringify(path.join(appRoot, 'main.js'))});`);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const executable = process.env.SUIRA_TEST_ELECTRON || ['C:/suira-electron/electron.exe', path.join(root, 'node_modules/electron/dist/electron.exe')].find(p => fs.existsSync(p));
  assert.ok(executable, 'An Electron runtime must be installed');
  const log = fs.openSync(path.join(tmp, 'app.log'), 'w');
  const raster = measureMotion && process.argv.includes('--gpu-raster') ? ['--enable-gpu-rasterization'] : [];
  child = spawn(executable, [entry, ...raster, '--user-data-dir='+profile, '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port], { cwd: appRoot, env, windowsHide: true, stdio: ['ignore', log, log] }); fs.closeSync(log);
  const page = await until(() => connect(port, target => target.url.endsWith('/index.html')), 'workbench window'); sockets.push(page.ws);
  await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await page.send('Runtime.enable'); page.ws.addEventListener('message', event => { const data = JSON.parse(event.data); if (data.method === 'Runtime.exceptionThrown') errors.push(data.params.exceptionDetails.exception?.description || data.params.exceptionDetails.text); });
  await until(() => page.evaluate('Boolean(document.querySelector(".task-row") && window.suira && document.documentElement.classList.contains("liquid-ui"))'));
  const scale = measureMotion ? Number(process.env.SUIRA_TEST_DPI || 1) : 1;
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: scale, mobile: false });
  const click = async selector => {
    await until(() => page.evaluate('!document.documentElement.matches(":active-view-transition")'), 'view transition idle');
    const box = await page.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,hit:e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))};})()`);
    assert.ok(box.hit, 'Reachable pointer target: ' + selector);
    for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
  };
  if (process.argv.includes('--station')) {
    await (portal ? portal.capture : require('./station-check'))({ page, port, sockets, until, wait, click, task });
    assert.deepEqual(errors, []);
    return;
  }
  if (searchCheck) {
    await click('#station-all');
    await searchCheck.run({page, port, sockets, until, wait});
    assert.deepEqual(errors, []);
    return;
  }
  if (measureMotion) {
    await click('[data-page="library"]');
    await until(() => page.evaluate('document.getElementById("page-library").classList.contains("is-active")'), 'library page visible');
    // content:page returns 60 cards, even when the collection spans hundreds of records.
    await until(() => page.evaluate('document.querySelectorAll("#library-grid .library-card").length === 60 && document.querySelector(".lib-count").textContent.includes("303")'), 'first of six library pages');
    const baselineScroll=process.argv.includes('--baseline-scroll');
    if (baselineScroll) await page.evaluate('document.querySelector(".main-scroll").style.willChange="auto"');
    const hint = () => page.evaluate('getComputedStyle(document.querySelector(".main-scroll")).willChange');
    assert.equal(await hint(), baselineScroll?'auto':'scroll-position');
    await page.send('Performance.enable');
    const metrics = async () => Object.fromEntries((await page.send('Performance.getMetrics')).metrics.map(metric => [metric.name, metric.value]));
    for (const phase of ['entry','steady','filter']) {
      const filter = phase==='filter';
      if (phase==='steady') await wait(300);
      const before = await metrics();
      const sample = await page.evaluate(`new Promise(resolve => {
        const search = document.getElementById('library-search');
        const scroll = document.querySelector('.main-scroll');
        const samples = [], counts = new Set(), commits = [];
        let inputAt, lastCount;
        let maxScroll = 0;
        let previous;
        function frame(now) {
          if (previous !== undefined) samples.push(now - previous);
          previous = now;
          const count = document.querySelector('.lib-count').textContent;
          if (count !== lastCount && inputAt !== undefined) {
            commits.push([count, Math.round(performance.now() - inputAt)]);
            inputAt = undefined;
          }
          counts.add(count);
          lastCount = count;
          if (samples.length >= 120) { resolve({samples, maxScroll, counts:[...counts], commits}); return; }
          if (${filter} && samples.length % 30 === 0) {
            inputAt = performance.now();
            search.value = samples.length % 60 === 0 ? 'blue' : '';
            search.dispatchEvent(new Event('input', {bubbles:true}));
          }
          scroll.scrollTop += samples.length % 60 < 30 ? 40 : -40;
          maxScroll = Math.max(maxScroll,scroll.scrollTop);
          requestAnimationFrame(frame);
        }
        requestAnimationFrame(frame);
      })`);
      const after = await metrics(), sorted = sample.samples.sort((a, b) => a - b);
      assert.ok(filter ? sample.counts.some(s => s.startsWith('150 ')) && sample.counts.length >= 2 : sample.counts.length === 1, 'Exercise the intended list states: '+JSON.stringify(sample.counts));
      if (filter) assert.deepEqual(sample.commits.map(([count]) => Number(count.match(/\d+/)?.[0])), [150,303,150,303],
        'Each of the four filter changes must reach the screen in order');
      assert.ok(sample.maxScroll>200,'Scroll through rendered cards');
      const round = number => Number(number.toFixed(2));
      const baseline = sorted[59];
      console.log('MOTION', JSON.stringify({phase, scale, baselineScroll, samples: sorted.length, medianMs: round(baseline), p95Ms: round(sorted[113]),
        meanMs: round(sorted.reduce((a,b)=>a+b,0)/sorted.length), maxMs: round(sorted.at(-1)),
        over6ms: sorted.filter(time=>time>6).length, over17ms: sorted.filter(time=>time>17).length,
        commits: sample.commits, scriptMs: round((after.ScriptDuration-before.ScriptDuration)*1000),
        styleMs: round((after.RecalcStyleDuration-before.RecalcStyleDuration)*1000),
        layouts: after.LayoutCount - before.LayoutCount, layoutMs: round((after.LayoutDuration - before.LayoutDuration) * 1000)}));
    }
    // Commit the programmatic reset before asking the compositor to scroll.
    // Otherwise the final animation frame can overwrite the wheel movement.
    await page.send('Page.bringToFront');
    const point = await page.evaluate(`(async () => {
      const scroll = document.querySelector('.main-scroll');
      scroll.scrollTop = 0;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const {x,y,width,height} = scroll.getBoundingClientRect();
      const center = {x:Math.round(x+width/2),y:Math.round(y+height/2)};
      if (scroll.scrollTop !== 0 || !scroll.contains(document.elementFromPoint(center.x,center.y))) return null;
      return center;
    })()`);
    assert.ok(point, 'Wheel target reachable at the top of the list');
    await page.send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
    await page.send('Input.dispatchMouseEvent',{type:'mouseWheel',...point,deltaX:0,deltaY:420});
    await until(()=>page.evaluate('document.querySelector(".main-scroll").scrollTop>100'), 'wheel scroll');
    await page.evaluate('document.querySelector("[data-page=shelf]").click()');
    await until(async()=>await hint()==='auto','release library scroll hint');
    assert.deepEqual(errors, []);
    return;
  }
  const geometry = () => page.evaluate(`(()=>{const r=document.querySelector('.sidebar').getBoundingClientRect(),m=document.querySelector('.main-scroll').getBoundingClientRect(),b=document.querySelector('.brand').getBoundingClientRect(),n=document.querySelector('.nav-item').getBoundingClientRect(),i=document.querySelector('.nav .shared-selection').getBoundingClientRect();return {rail:r.width,main:m.x-b.x,brand:b.width,item:n.width,indicator:i.width,expanded:document.getElementById('sidebar-toggle').getAttribute('aria-expanded'),overflow:document.documentElement.scrollWidth>innerWidth};})()`);
  const shot = async name => { if (!process.argv.includes('--shots')) return; await page.evaluate('document.activeElement?.blur();true'); await page.send('Input.dispatchMouseEvent', { type:'mouseMoved', x:900, y:500 }); await wait(200); const image = await page.send('Page.captureScreenshot', { format: 'png' }); const directory = path.join(root, 'docs/product'); fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(path.join(directory, 'sidebar-' + name + '.png'), Buffer.from(image.data, 'base64')); };
  await until(async () => {
    const expanded = await geometry();
    return near(expanded.rail, 184) && near(expanded.main, expanded.brand);
  }, 'expanded sidebar aligned with the titlebar');
  await page.send('Input.dispatchMouseEvent', { type:'mouseMoved', x: 1000, y: 64 });
  await page.evaluate('document.activeElement?.blur();document.dispatchEvent(new KeyboardEvent("keydown", {key:"Tab", bubbles:true}));document.getElementById("sidebar-toggle").focus();true');
  await until(() => page.evaluate('!document.getElementById("surface-hint").hidden && document.getElementById("surface-hint").textContent.includes("收起侧边栏")'), 'expanded sidebar shortcut hint');
  const appearance = target => target.evaluate(`(() => {
    const root = document.documentElement;
    return { url: location.search, preset: root.dataset.theme, source: root.dataset.accentSource,
      dark: matchMedia('(prefers-color-scheme: dark)').matches,
      background: getComputedStyle(document.querySelector('.app-shell > .glass-scene')).backgroundColor };
  })()`);
  const t3Background = 'rgb(255, 255, 255)', darkBackground = 'rgb(24, 25, 27)';
  const changeAppearance = async (settings, expected) => {
    await page.evaluate(`window.suira.settings.update(${JSON.stringify(settings)})`);
    await until(async () => {
      const current = await appearance(page);
      return Object.entries(expected).every(([key, value]) => value === current[key]);
    }, 'appearance');
  };
  await changeAppearance({ theme: 'light', themePreset: 'mist', accentSource: 'preset' }, { dark: false, preset: 'mist' });
  assert.equal((await appearance(page)).background, t3Background);
  await changeAppearance({ theme: 'dark' }, { dark: true });
  assert.equal((await appearance(page)).background, darkBackground, 'Dark Mist keeps the solid workspace surface');
  await changeAppearance({ theme: 'light', themePreset: 'paper' }, { dark: false, preset: 'paper' });
  assert.notEqual((await appearance(page)).background, t3Background, 'Other presets retain their palette');
  await changeAppearance({ themePreset: 'mist', accentSource: 'windows' }, { preset: 'mist', source: 'windows' });
  assert.notEqual((await appearance(page)).background, t3Background, 'External accent source restores the native palette');
  await changeAppearance({ accentSource: 'preset' }, { source: 'preset', background: t3Background });
  const readStyle = (target, selector, properties, pseudo = null) => target.evaluate(`(() => {
      const style = getComputedStyle(document.querySelector(${JSON.stringify(selector)}), ${JSON.stringify(pseudo)});
      return Object.fromEntries(${JSON.stringify(properties)}.map(property => [property, style.getPropertyValue(property).trim()]));
    })()`);
  const neutral = 'rgb(24, 24, 27)', white = 'rgb(255, 255, 255)';
  const polishDirectory = process.env.SUIRA_WORKBENCH_POLISH_SHOTS;
  const polishShot = async (target, name) => {
    if (!polishDirectory) return;
    await target.evaluate('document.activeElement?.blur();true');
    const image = await target.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(polishDirectory, name + '.png'), Buffer.from(image.data, 'base64'));
  };
  assert.equal((await readStyle(page, '.task-column', ['border-radius']))['border-radius'], '0px', 'Docked task index has square corners');
  await until(() => page.evaluate('Boolean(document.querySelector(".derived-card"))'));
  assert.equal((await readStyle(page, '.derived-card', ['border-left-color']))['border-left-color'], 'rgb(228, 228, 231)');
  assert.equal((await readStyle(page, '.trail-step:last-child b', ['background-color']))['background-color'], neutral);
  assert.equal((await readStyle(page, '#task-search', ['border-top-width']))['border-top-width'], '0px');
  await polishShot(page, 'task');
  await click('[data-page="library"]');
  await until(() => page.evaluate('document.getElementById("page-library").classList.contains("is-active")'), 'library page visible');
  const libraryStyle = (filter, background = neutral, ink = white) => page.evaluate(`new Promise(resolve => {
    const group = document.getElementById('library-filters');
    const active = group.querySelector('.is-active');
    const samples = [];
    function sample() {
      const style = getComputedStyle(active);
      const indicator = group.querySelector('.shared-selection');
      samples.push({filter:active.dataset.filter, pressed:active.getAttribute('aria-pressed'), background:style.backgroundColor,
        ink:style.color, indicator:indicator && getComputedStyle(indicator).display, animations:group.getAnimations({subtree:true}).length});
      if(samples.length===4) resolve(samples);
      else requestAnimationFrame(sample);
    }
    sample();
  })`).then(samples => {
    for (const sample of samples) {
      assert.equal(sample.filter, filter);
      assert.equal(sample.pressed, 'true');
      assert.equal(sample.background, background, 'Filter is already neutral on the first frame');
      assert.equal(sample.ink, ink);
      assert.equal(sample.indicator, 'none');
      assert.equal(sample.animations, 0);
    }
  });
  for (const kind of ['text','image','files','link','all','link','text','all']) {
    await click(`[data-filter="${kind}"]`);
    await libraryStyle(kind);
  }
  assert.equal(await page.evaluate('document.querySelectorAll("#library-filters [aria-pressed=true]").length'), 1);
  assert.equal(await page.evaluate('document.querySelectorAll(".library-card").length'), 3);
  assert.equal(await page.evaluate('document.querySelector(".lib-count").textContent'), '3 项');
  const libraryMenu = '.library-card:first-child .lib-menu-toggle';
  const menuPoint = await page.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(libraryMenu)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...menuPoint });
  await until(() => page.evaluate('getComputedStyle(document.querySelector(".library-card:first-child .shelf-card-actions")).opacity === "1"'), 'library actions revealed on hover');
  await click(libraryMenu);
  assert.equal(await page.evaluate('document.querySelector(".library-card:first-child .lib-menu").hidden'), false);
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  assert.equal(await page.evaluate('document.querySelector(".library-card:first-child .lib-menu").hidden'), true);
  assert.equal(await page.evaluate(`document.activeElement.matches(${JSON.stringify(libraryMenu)})`), true, 'Escape restores menu focus immediately');
  const dialog = await page.evaluate(`(() => {
    const trigger = document.querySelector(${JSON.stringify(libraryMenu)});
    const preview = document.getElementById('preview');
    const close = document.getElementById('preview-close');
    const states = [];
    trigger.focus();
    for(let i=0;i<2;i++){
      openPreview(trigger.closest('.library-card').dataset.id);
      states.push(!preview.hidden && preview.contains(document.activeElement) && trigger.closest('.app-body').inert);
      close.click();
      states.push(preview.hidden && document.activeElement===trigger && !trigger.closest('.app-body').inert && !preview.getClientRects().length);
    }
    return states;
  })()`);
  assert.deepEqual(dialog,[true,true,true,true], 'Closing and immediately reopening releases hits, inertness and focus synchronously');
  const copyFeedback = await page.evaluate(`(() => {
    const toast=document.getElementById('global-toast');
    const hasCheck=()=>Boolean(toast.querySelector('.copy-check'));
    showGlobalToast('先复制一段文字');const guidance=hasCheck();
    showGlobalToast('复制失败','error');const failure=hasCheck();
    showGlobalToast('已复制','copied');const success=hasCheck();
    return {guidance,failure,success};
  })()`);
  assert.deepEqual(copyFeedback,{guidance:false,failure:false,success:true});
  await page.evaluate('document.querySelector("[data-filter=link]").focus();true');
  for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
  await libraryStyle('link');
  assert.equal(await page.evaluate('document.querySelectorAll(".library-card").length'), 1);
  await click('[data-filter=all]');
  for(const id of [item.id,link.id]){
    await page.evaluate(`document.querySelector('#library-actions-${id}').previousElementSibling.click();true`);
    await click(`[data-delete="${id}"]`);
    await until(()=>page.evaluate(`!document.getElementById('library-actions-${id}')`),'deleted card disappears');
  }
  await until(()=>page.evaluate('document.getElementById("remove-message").textContent.includes("2 项可撤销")'));
  await click('[data-page=shelf]');
  await page.evaluate(`window.suira.tasks.remove(${JSON.stringify(removedTask.id)})`);
  await page.evaluate('showGlobalToast("已复制");true');
  await click('#undo-remove');
  await until(()=>page.evaluate(`window.suira.content.get(${JSON.stringify(link.id)}).then(Boolean)`));
  assert.equal(await page.evaluate(`window.suira.content.get(${JSON.stringify(item.id)}).then(Boolean)`),false,'Undo restores the most recent deletion first');
  await until(()=>page.evaluate('document.getElementById("undo-remove").getAttribute("aria-disabled")==="false"'));
  await page.evaluate('document.getElementById("undo-remove").focus();true');
  for(const type of ['keyDown','keyUp'])await page.send('Input.dispatchKeyEvent',{type,key:' ',code:'Space',windowsVirtualKeyCode:32});
  await until(()=>page.evaluate('document.getElementById("remove-feedback").hidden && document.activeElement.id==="main-scroll"'),'keyboard undo and focus fallback').catch(async error=>{console.error(await page.evaluate('({hidden:document.getElementById("remove-feedback").hidden,focus:document.activeElement?.id,feedback:document.getElementById("global-toast").textContent,aria:document.getElementById("undo-remove").getAttribute("aria-disabled")})'));throw error;});
  const restoredTasks=await page.evaluate('window.suira.tasks.list()');
  assert.ok(restoredTasks.find(value=>value.id===task.id).itemIds.includes(item.id));
  assert.ok(!restoredTasks.some(value=>value.id===removedTask.id),'Undo never resurrects a deleted task');
  await click('[data-page=library]');
  await until(()=>page.evaluate('document.querySelectorAll(".library-card").length===3'));
  await polishShot(page, 'library');
  await click('[data-page="settings"]');
  assert.equal((await readStyle(page, '[data-preset=mist]', ['border-top-color']))['border-top-color'], neutral);
  assert.equal((await readStyle(page, '[data-preset=mist] .theme-swatch', ['background-color'], '::after'))['background-color'], neutral);
  assert.equal((await readStyle(page, '[data-preset=paper] .theme-swatch', ['background-color'], '::after'))['background-color'], 'rgb(204, 78, 0)');
  await polishShot(page, 'settings');
  await click('[data-page="shelf"]');
  await shot('expanded');
  await click('#sidebar-toggle'); await until(async () => near((await geometry()).rail, 64)); await wait(200);
  const collapsed = await geometry(); close(collapsed.main, 64); close(collapsed.brand, 64); assert.equal(collapsed.expanded, 'false'); close(collapsed.item, collapsed.indicator); assert.equal(collapsed.overflow, false);
  assert.equal(await page.evaluate('localStorage.getItem("suira.sidebar.collapsed")'), 'true');
  assert.ok(await page.evaluate('Array.from(document.querySelectorAll(".nav-item")).every(e=>e.getAttribute("aria-label")&&e.dataset.hint)'));
  await shot('collapsed');
  await click('[data-page="library"]');
  await until(() => page.evaluate('document.getElementById("page-library").classList.contains("is-active")'), 'library page visible'); await until(() => page.evaluate('document.querySelector("[data-page=library]").getAttribute("aria-current")==="page"'));
  await click('[data-page="settings"]'); await until(() => page.evaluate('document.querySelector("#page-settings").classList.contains("is-active")'));
  await click('[data-page="shelf"]');
  await page.send('Input.dispatchKeyEvent', { type:'keyDown', key:'Tab', code:'Tab', windowsVirtualKeyCode:9 });
  await page.evaluate('document.activeElement?.blur();document.querySelector("[data-page=library]").focus();true');
  await until(() => page.evaluate('!document.getElementById("surface-hint").hidden'));
  assert.equal(await page.evaluate('document.getElementById("surface-hint").textContent'), '素材库');
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: '\\', code: 'Backslash', modifiers: 2 });
  await until(async () => near((await geometry()).rail, 184));
  await page.evaluate('document.getElementById("task-search").focus();true');
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: '\\', code: 'Backslash', modifiers: 2 });
  assert.equal(await page.evaluate('document.getElementById("sidebar-toggle").getAttribute("aria-expanded")'), 'true', 'Typing controls retain shortcuts');
  await click('#sidebar-toggle'); await page.send('Page.reload');
  await until(() => page.evaluate('Boolean(document.querySelector(".task-row") && document.getElementById("sidebar-toggle").getAttribute("aria-expanded")==="false")'));
  await until(async () => near((await geometry()).rail, 64));
  for (const width of [800, 1000, 1600]) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false }); await wait(200);
    const g = await geometry(); close(g.main, 64); assert.equal(g.overflow, false);
    await click('#sidebar-toggle'); await until(async () => near((await geometry()).rail, (width <= 900 ? 160 : 184)));
    await click('#sidebar-toggle'); await until(async () => near((await geometry()).rail, 64));
  }
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }, { name: 'prefers-color-scheme', value: 'dark' }] });
  assert.equal(await page.evaluate('getComputedStyle(document.querySelector(".app-body")).transitionDuration'), '0s');
  await page.send('Emulation.setEmulatedMedia', { features: [] });
  await click('#sidebar-toggle'); assert.equal((await geometry()).expanded, 'true');
  // Read starts on task A; selection can change while clipboard access waits.
  await page.evaluate('navigator.clipboard.readText=()=>new Promise(resolve=>window.__resolveClipboard=resolve);true');
  await click('#shelf-import');
  const second = await page.evaluate('window.suira.tasks.create("另一个任务")'); assert.ok(second.ok);
  await until(() => page.evaluate('document.querySelectorAll(".task-row").length===2'));
  await click('.task-row[data-id="' + second.task.id + '"]');
  await page.evaluate('window.__resolveClipboard("Isolated delayed clipboard fixture");true');
  await until(async () => (await page.evaluate('window.suira.tasks.list()')).find(t => t.id === task.id).items.length === 2);
  const tasks = await page.evaluate('window.suira.tasks.list()'); assert.equal(tasks.find(t => t.id === second.task.id).items.length, 0, 'Pending import keeps original task');
  await click('[data-page="markdown"]');
  const tool = await until(() => connect(port, target => target.url.includes('tool=markdown'))); sockets.push(tool.ws);
  await until(() => tool.evaluate('Boolean(window.WorkspaceUI)'));
  assert.equal(await tool.evaluate('getComputedStyle(document.getElementById("sidebar-toggle")).display'), 'none', 'Standalone document controls are unchanged');
  await tool.evaluate('document.getElementById("welcome-new").click();true');
  await until(() => tool.evaluate('!document.getElementById("md-body").hidden'));
  await tool.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
  for (const pane of ['.mia-notes', '.mia-main']) assert.equal((await readStyle(tool, pane, ['border-radius']))['border-radius'], '0px');
  await polishShot(tool, 'markdown');
  await tool.evaluate('document.querySelector("[data-md-view=edit]").click();document.getElementById("md-title").value="保存与切换验收";document.getElementById("md-editor").value="# 普通编辑验收\\n\\n第一稿";document.getElementById("md-editor").dispatchEvent(new Event("input"));window.WorkspaceUI.flush()');
  const originalDocs = await tool.evaluate('window.suira.workspace.list("markdown")');
  const original = originalDocs.find(item => item.title === '保存与切换验收'); assert.ok(original);
  await tool.evaluate('document.getElementById("md-editor").value+="\\n\\n切换前的最后修改";document.getElementById("md-editor").dispatchEvent(new Event("input"));document.getElementById("md-new").click();true');
  await until(async () => (await tool.evaluate('window.suira.workspace.list("markdown")')).length === 2);
  await until(() => tool.evaluate('document.getElementById("md-title").value==="未命名文档"'));
  const stored = (await tool.evaluate('window.suira.workspace.list("markdown")')).find(item => item.id === original.id);
  assert.ok(stored.text.includes('切换前的最后修改'), 'Real document switch flushes final edit');
  await tool.evaluate('window.WorkspaceUI.flush()');
  const calendarResult = await page.evaluate('window.suira.workspace.open("calendar")'); assert.notEqual(calendarResult?.ok, false);
  const calendar = await until(() => connect(port, target => target.url.includes('tool=calendar'))); sockets.push(calendar.ws);
  await until(() => calendar.evaluate('document.querySelectorAll(".calendar-day").length===42'));
  await calendar.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
  await calendar.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
  assert.equal((await readStyle(calendar, '#calendar-new', ['background-color']))['background-color'], neutral);
  assert.equal((await readStyle(calendar, '.calendar-card', ['border-radius']))['border-radius'], '0px');
  const weekday = await readStyle(calendar, '.calendar-day:not(.weekend):not(.outside):not(.today):not(.selected)', ['border-radius', 'background-color']);
  assert.deepEqual(weekday, { 'border-radius': '0px', 'background-color': white });
  const selectedDay = await readStyle(calendar, '.calendar-day.selected', ['border-radius', 'box-shadow']);
  assert.equal(selectedDay['border-radius'], '0px');
  assert.ok(selectedDay['box-shadow'].includes(neutral));
  assert.equal((await readStyle(calendar, '.countdown-row[data-kind=term]', ['background-color'], '::before'))['background-color'], 'rgb(201, 154, 60)');
  assert.equal((await readStyle(calendar, '.countdown-row[data-kind=holiday]', ['background-color'], '::before'))['background-color'], 'rgb(194, 74, 56)');
  assert.equal((await readStyle(calendar, '.countdown-row', ['border-left-width']))['border-left-width'], '0px');
  await calendar.evaluate('document.querySelector("[data-countdown=term]").click();true');
  assert.ok(await calendar.evaluate('document.querySelector("[data-countdown=term]").getAttribute("aria-pressed")==="true" && [...document.querySelectorAll(".countdown-row")].every(row=>row.dataset.kind==="term")'));
  await calendar.evaluate('document.querySelector("[data-countdown=all]").click();true');
  await calendar.send('Page.bringToFront');
  await until(() => calendar.evaluate('document.hasFocus()'), 'calendar focused for pin toggle');
  await calendar.evaluate('document.querySelector("button[aria-label=窗口置顶]").click();true');
  await until(() => calendar.evaluate('document.querySelector("button[aria-label=窗口置顶]").getAttribute("aria-pressed")==="true"'), 'calendar pinned');
  assert.equal((await readStyle(calendar, 'button[aria-label=窗口置顶]', ['color']))['color'], neutral);
  const controlsToggle = 'button[aria-label="搜索和视图"]';
  await calendar.evaluate('document.querySelector(' + JSON.stringify(controlsToggle) + ').click();true');
  assert.equal((await readStyle(calendar, controlsToggle, ['color'])).color, neutral);
  assert.equal(await calendar.evaluate('document.getElementById("calendar-controls").checkVisibility()'), true);
  for (const view of ['week', 'agenda', 'month']) {
    await calendar.evaluate('document.querySelector("[data-calendar-view=' + view + ']").click();true');
    assert.equal(await calendar.evaluate('document.querySelector(".calendar-layout").dataset.view'), view);
  }
  await calendar.evaluate('document.querySelector(' + JSON.stringify(controlsToggle) + ').click();true');
  await calendar.send('Emulation.setDeviceMetricsOverride', { width: 800, height: 700, deviceScaleFactor: 1, mobile: false });
  assert.ok(await calendar.evaluate('document.querySelector(".calendar-layout").getBoundingClientRect().right <= innerWidth && document.getElementById("countdown-filters").scrollWidth <= document.getElementById("countdown-filters").clientWidth'));
  await calendar.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
  await polishShot(calendar, 'calendar');
  await calendar.evaluate('document.querySelector("[data-agenda=todo]").click();true');
  assert.equal((await readStyle(calendar, '#countdown-filters', ['display'])).display, 'none');
  assert.equal((await readStyle(calendar, '#calendar-new', ['background-color']))['background-color'], neutral);
  await calendar.evaluate('document.getElementById("calendar-new").click();document.getElementById("event-title").value="工作台打磨验收";document.getElementById("event-date").value="2026-11-08";document.getElementById("event-time").value="14:30";document.getElementById("event-form").requestSubmit();true');
  await until(async () => (await calendar.evaluate('window.suira.workspace.list("calendar")')).some(item => item.title === '工作台打磨验收' && item.meta.date === '2026-11-08'));
  await until(() => calendar.evaluate('document.getElementById("event-form").hidden'));
  await calendar.evaluate(`(async()=>{const tomorrow=new Date();tomorrow.setDate(tomorrow.getDate()+1);const date=[tomorrow.getFullYear(),String(tomorrow.getMonth()+1).padStart(2,'0'),String(tomorrow.getDate()).padStart(2,'0')].join('-');await window.suira.workspace.save('calendar',{date,title:'明日待办验收'});await window.WorkspaceUI.open('calendar');document.querySelector('[data-calendar-view=week]').click();document.getElementById('calendar-next').click();return true;})()`);
  assert.match(await calendar.evaluate('document.querySelector("#tomorrow-preview:not([hidden]) button").textContent'),/1 项待办/);
  await calendar.evaluate('document.querySelector("#tomorrow-preview button").click();document.querySelector(".agenda-remove").click();true');
  await until(()=>calendar.evaluate('!document.getElementById("remove-feedback").hidden'));
  await calendar.evaluate('document.getElementById("undo-remove").click();true');
  await until(()=>calendar.evaluate('document.querySelector(".agenda-content")?.textContent.includes("明日待办验收")'));
  // Toggle from the actual calendar toolbar so all open windows follow the same setting.
  const themeButton = 'button[aria-label="切换明暗主题"]';
  const toggleCalendarTheme = async (dark, background) => {
    await calendar.evaluate('document.querySelector(' + JSON.stringify(themeButton) + ').click();true');
    for (const target of [page, calendar, tool]) {
      await until(async () => {
        const style = await appearance(target);
        assert.equal(style.dark, dark, JSON.stringify(style));
        assert.equal(style.background, target === tool && !dark ? white : background, JSON.stringify(style));
        return true;
      }, 'theme switch across open windows');
    }
  };
  const darkFill = 'rgb(244, 244, 245)', darkInk = 'rgb(245, 245, 245)', darkOnAccent = 'rgb(24, 25, 27)';
  const darkButton = { 'background-color': darkFill, color: darkOnAccent };
  await toggleCalendarTheme(true, darkBackground);
  await click('[data-page="shelf"]');
  await click(`.task-row[data-id="${task.id}"]`);
  await until(() => page.evaluate('Boolean(document.querySelector(".derived-card"))'));
  assert.equal((await readStyle(page, '.nav-item.is-active b', ['color'])).color, darkInk);
  assert.equal((await readStyle(page, '.nav .shared-selection', ['background-color']))['background-color'], 'rgb(41, 41, 44)');
  assert.equal((await readStyle(page, '.task-column', ['border-radius']))['border-radius'], '0px');
  assert.deepEqual(await readStyle(page, '#shelf-import', ['background-color', 'color']), darkButton);
  assert.deepEqual(await readStyle(page, '.trail-step:last-child b', ['background-color', 'color']), darkButton);
  assert.equal((await readStyle(page, '.derived-card', ['border-left-color']))['border-left-color'], 'rgb(53, 53, 56)');
  assert.equal((await readStyle(page, '.derived-tag', ['color'])).color, darkInk);
  await polishShot(page, 'task-dark');

  await click('[data-page="library"]');
  await until(() => page.evaluate('document.getElementById("page-library").classList.contains("is-active")'), 'library page visible');
  for (const kind of ['text', 'link', 'all']) {
    await click(`[data-filter="${kind}"]`);
    await libraryStyle(kind, darkFill, darkOnAccent);
  }
  await page.evaluate('document.querySelector("[data-filter=link]").focus();true');
  for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
  await libraryStyle('link', darkFill, darkOnAccent);
  await polishShot(page, 'library-dark');
  await click('[data-page="settings"]');
  assert.equal((await readStyle(page, '[data-preset=mist] .theme-swatch', ['background-color'], '::after'))['background-color'], darkFill);
  await polishShot(page, 'settings-dark');
  for (const pane of ['.mia-notes', '.mia-main']) assert.equal((await readStyle(tool, pane, ['border-radius']))['border-radius'], '0px');
  await polishShot(tool, 'markdown-dark');

  await calendar.evaluate('document.querySelector("[data-agenda=countdown]").click();document.querySelector("[data-countdown=term]").click();true');
  assert.deepEqual(await readStyle(calendar, '#calendar-new', ['background-color', 'color']), darkButton);
  assert.deepEqual(await readStyle(calendar, '.agenda-tabs .is-active', ['background-color', 'color']), darkButton);
  assert.deepEqual(await readStyle(calendar, '.calendar-day.today > .day-number', ['background-color', 'color']), darkButton);
  assert.equal((await readStyle(calendar, '[data-countdown=term]', ['color'])).color, darkInk);
  assert.equal((await readStyle(calendar, '.calendar-day.selected', ['border-radius']))['border-radius'], '0px');
  assert.equal((await readStyle(calendar, '.countdown-row[data-kind=term]', ['background-color'], '::before'))['background-color'], 'rgb(212, 172, 86)');
  await polishShot(calendar, 'calendar-dark');
  await calendar.send('Emulation.setDeviceMetricsOverride', { width: 800, height: 700, deviceScaleFactor: 1, mobile: false });
  assert.ok(await calendar.evaluate('document.querySelector(".calendar-layout").getBoundingClientRect().right <= innerWidth && document.getElementById("countdown-filters").scrollWidth <= document.getElementById("countdown-filters").clientWidth'));
  await toggleCalendarTheme(false, t3Background);
  assert.deepEqual(await readStyle(calendar, '#calendar-new', ['background-color', 'color']), { 'background-color': neutral, color: white });
  assert.deepEqual(errors, []);
  console.log('PASS real Electron: light/dark Mist surfaces and filter frames across all five pages, sidebar pointer/keyboard, compact navigation, ARIA, focus hints, persisted reload, 800–1600px layouts, reduced motion, async clipboard destination and standalone document/calendar create/save/switch flows');
})().catch(error => { console.error(error); if (fs.existsSync(path.join(tmp, 'app.log'))) console.error(fs.readFileSync(path.join(tmp, 'app.log'), 'utf8').slice(-2200)); process.exitCode = 1; }).finally(async () => {
  sockets.forEach(socket => socket.close());
  if (child && child.exitCode === null) { const done = new Promise(resolve => child.once('exit', resolve)); child.kill(); await done; }
  await wait(300);
  assert.equal(path.dirname(path.resolve(tmp)), path.resolve(os.tmpdir())); assert.match(path.basename(tmp), /^suira-workspace-[a-zA-Z0-9]+$/);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
