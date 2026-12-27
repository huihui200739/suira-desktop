'use strict';
// node tools/workbench-check.js --search uses only the disposable store.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { connect } = require('./runtime-client');

function seed(store, task) {
  for (let n = 0; n < 95; n++) {
    store.addItem({kind:'text', title:'会议记录 ' + n, text:'设计迭代 ' + n + '\n' + '讨论了新版桌面工具的原型和上线要求。'.repeat(15), source:{type:'user', appName:'随序'}});
  }
  for (const [i, text] of [
    '下周五交付插画，周一复核印刷色样。',
    '整理本周反馈，交付前复核键盘操作与焦点顺序。',
    'https://example.com/交付/guide',
    '第二轮交付清单已更新，文件夹里有完整源文件。',
    '和编辑确认封面尺寸后，交付最终版 PDF。',
    '今天下午三点，交付演示文稿与项目说明。',
    '项目背景与讨论过程。'.repeat(27) + '周四上午十点交付原型，周五回访。'
  ].entries()) {
    const row = store.addItem({kind:i===2?'link':'text',text,title:i===2?'项目资料':text.slice(0,32),source:{type:'user',appName:'随序'}});
    if (i === 6) store.addItemToTask(task.id, row.id);
  }
}

async function run({page,port,sockets,until,wait}) {
  if (process.env.SUIRA_SEARCH_SHOTS) fs.mkdirSync(process.env.SUIRA_SEARCH_SHOTS,{recursive:true});
  const shot = async (target,name) => {
    if (!process.env.SUIRA_SEARCH_SHOTS) return;
    await wait(250);
    const {data}=await target.send('Page.captureScreenshot',{format:'png'});
    fs.writeFileSync(path.join(process.env.SUIRA_SEARCH_SHOTS,name+'.png'),Buffer.from(data,'base64'));
  };
  const input = (target, selector, text) => target.evaluate('(()=>{const field=document.querySelector('+JSON.stringify(selector)+');field.focus();field.value='+JSON.stringify(text)+';field.dispatchEvent(new Event("input",{bubbles:true}));return true;})()');
  const key = async (target, key) => {
    for (const type of ['rawKeyDown','keyUp']) await target.send('Input.dispatchKeyEvent',{type,key,code:key});
  };
  // The workbench, settings and About share the same packaged Windows artwork.
  const checkBrand = async () => {
    const widths = await page.evaluate(`(async()=>{
      const sizes=[];
      for(const selector of ['.titlebar .brand > img','.sw-brand > img','.about-mark > img']) {
        const img=document.querySelector(selector);
        await img.decode();
        if(img.currentSrc!==new URL('../assets/suira-icon-runtime.png',location.href).href ||
           img.naturalWidth!==256 || img.draggable || img.alt!=='' || getComputedStyle(img).filter!=='none') return [];
        sizes.push(img.width);
      }
      return sizes;
    })()`);
    assert.deepEqual(widths,[26,30,52]);
  };
  await checkBrand();
  if (process.env.SUIRA_SEARCH_SHOTS) {
    await page.evaluate('window.suira.settings.update({theme:"light"})');
    await page.send('Emulation.setDeviceMetricsOverride',{width:1706,height:1020,deviceScaleFactor:1.5,mobile:false});
    await shot(page,'overview-light');
    await page.evaluate('window.suira.settings.update({theme:"dark",themePreset:"paper"})');
    await page.send('Emulation.setDeviceMetricsOverride',{width:1360,height:900,deviceScaleFactor:1.25,mobile:false});
    await shot(page,'overview-dark');
    await checkBrand();
    await page.evaluate('window.suira.settings.update({theme:"light",themePreset:"mist"})');
    await page.send('Emulation.setDeviceMetricsOverride',{width:1360,height:900,deviceScaleFactor:1,mobile:false});
  }
  const show = () => page.evaluate('window.suira.clipboardBar.show()');
  const paint = target => target.evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(document.visibilityState))))');
  const start = performance.now();
  await show();
  const bar = await until(()=>connect(port,t=>t.url.endsWith('/clipboardbar.html')), 'clipboard bar');
  sockets.push(bar.ws);
  await bar.send('Emulation.setFocusEmulationEnabled',{enabled:true});
  await until(()=>bar.evaluate('document.querySelectorAll(".bar-card").length>10'), 'clipboard data');
  await bar.evaluate('document.fonts.ready.then(()=>true)');
  await paint(bar);
  const coldMs = Math.round(performance.now()-start);
  const readyMs=[];
  assert.ok(await bar.evaluate('Boolean(window.firstSpacer=document.querySelector(".bar-card-spacer"))'));
  for(let i=0;i<5;i++){
    await bar.evaluate('void window.suira.clipboardBar.hide();true');
    await wait(150);
    const start=performance.now();
    await show();
    assert.equal(await paint(bar),'visible');
    readyMs.push(Math.round(performance.now()-start));
  }
  assert.ok(await bar.evaluate('window.firstSpacer===document.querySelector(".bar-card-spacer")'), 'An unchanged shelf should not rebuild its virtual card window');
  await bar.evaluate('window.suira.clipboardBar.setPinned(true)');
  const searchMs=await bar.evaluate('(async()=>{const field=document.querySelector("#bar-search"),ms=[];for(const q of ["设","设计","设计迭代","交","交付",""]) {const start=performance.now();field.value=q;field.dispatchEvent(new Event("input",{bubbles:true}));ms.push(Math.round(performance.now()-start));await new Promise(requestAnimationFrame)}return ms})()');
  console.log({coldMs,readyMs,searchMs,heapMiB:Math.round((await bar.send('Runtime.getHeapUsage')).usedSize/1048576)});
  const viewport = async (width, scale, dark) => {
    await bar.send('Emulation.setDeviceMetricsOverride',{width,height:282,deviceScaleFactor:scale,mobile:false});
    await bar.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:dark?'dark':'light'}]});
    await bar.evaluate('document.body.style.background=' + JSON.stringify(dark?'linear-gradient(30deg, #19222c, #414b58)':'linear-gradient(90deg,#dbebf7,#fbebdc)'));
  };
  await viewport(1360,1,false);
  await bar.evaluate('document.activeElement.blur()');
  for (const [jump, index] of [['End', '99'], ['Home', '0']]) {
    await key(bar, jump);
    await until(() => bar.evaluate('document.querySelector(".bar-card.is-selected")?.dataset.index').then(value => value === index), jump);
    assert.ok(await bar.evaluate('document.querySelectorAll(".bar-card").length <= 20'));
    await until(() => bar.evaluate('(()=>{const rect=document.querySelector(".bar-card.is-selected").getBoundingClientRect();return rect.left>=0 && rect.right<=innerWidth})()'), 'selected card in view');
  }
  await input(bar,'#bar-search','交付');
  await shot(bar,'gallery');
  assert.ok(await bar.evaluate('document.querySelector("#surface-hint").hidden'),'Search help must not obscure matches');
  await key(bar,'ArrowDown');
  assert.equal(await bar.evaluate('document.querySelector(".is-selected")?.dataset.index'),'1');
  assert.equal(await bar.evaluate('document.activeElement.id'),'bar-search');
  assert.equal(await bar.evaluate('document.querySelectorAll(".bar-card .search-hit").length'),7);
  await key(bar,'ArrowLeft');
  assert.equal(await bar.evaluate('document.querySelector(".is-selected")?.dataset.index'),'1');
  await bar.evaluate('document.querySelector("#bar-view-toggle").click()');
  await viewport(1040,1.25,true);
  await shot(bar,'split');
  await key(bar,'ArrowUp');
  await paint(bar);
  assert.ok(await bar.evaluate(`(()=>{
    const body = document.querySelector('#bar-split-body');
    const hit = body.querySelector('mark')?.getBoundingClientRect();
    const bounds = body.getBoundingClientRect();
    return hit && hit.top >= bounds.top && hit.bottom <= bounds.bottom;
  })()`), 'Deep match visible without scrolling');
  await shot(bar,'deep');
  await input(bar,'#bar-search','无此项');
  assert.ok(await bar.evaluate('!document.querySelector("#bar-position").hasAttribute("data-navigable")'));
  await shot(bar,'empty');
  assert.equal(await bar.evaluate('document.querySelector("#bar-split-preview").hidden'),true);
  await bar.evaluate('document.querySelector("#bar-reset").click()');
  assert.equal(await bar.evaluate('document.activeElement.id + document.activeElement.value'),'bar-search');
  await viewport(760,1.5,false);
  await input(bar,'#bar-search','交付');
  await shot(bar,'compact');
  assert.ok(await bar.evaluate(`(()=>{
    const snippet = document.querySelector('.card-snippet');
    const hit = snippet.querySelector('mark').getBoundingClientRect();
    const bounds=snippet.getBoundingClientRect();
    return hit.right<=bounds.right+1 && hit.bottom<=bounds.bottom+1;
  })()`),'Narrow split row keeps the match visible');
  await bar.evaluate('void window.suira.clipboardBar.hide();true');
  await input(page,'#task-search','交付');
  await key(page,'ArrowDown');
  assert.ok(await page.evaluate('document.activeElement.matches(".task-row") && !!document.activeElement.querySelector(".search-hit")'));
  await key(page,'ArrowRight');
  const taskIndex = () => page.evaluate('[...document.querySelectorAll("#task-list .task-row")].indexOf(document.activeElement)');
  assert.equal(await taskIndex(),1);
  const nextRow = await page.evaluate(`(()=>{
    const cards=[...document.querySelectorAll('#task-list .task-row')].map(el=>el.parentElement.getBoundingClientRect());
    return cards.findIndex(r=>r.top>cards[1].top+4 && Math.abs(r.left-cards[1].left)<2);
  })()`);
  assert.ok(nextRow>2,'The task fixture needs at least two rows and two columns');
  await key(page,'ArrowDown');
  assert.equal(await taskIndex(),nextRow,'Down should keep the second column');
  await shot(page,'tasks');
  await key(page,'ArrowUp');
  assert.equal(await taskIndex(),1);
  await key(page,'Escape');
  assert.equal(await page.evaluate('document.activeElement.id + document.activeElement.value'),'task-search交付');
  await key(page,'ArrowDown');
  await key(page,'ArrowRight');
  const original = await page.evaluate('(window.taskResult=document.activeElement).dataset.id');
  await key(page,'F2');
  assert.ok(await page.evaluate('document.activeElement.id==="modal-input" && document.activeElement.selectionEnd===document.activeElement.value.length && document.activeElement.selectionStart===0'));
  await key(page,'Escape');
  assert.ok(await page.evaluate('document.activeElement===window.taskResult'),'Cancel F2 should return to the folder');
  await key(page,'F2');
  await input(page,'#modal-input','交付 · 已核对');
  await key(page,'Enter');
  await until(()=>page.evaluate('document.getElementById("modal").hidden && window.taskResult.textContent.includes("已核对")'),'rename refresh');
  assert.ok(await page.evaluate('document.activeElement===window.taskResult'),'Save F2 should retain focus across reorder');
  await page.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',text:'\r',windowsVirtualKeyCode:13});
  await page.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
  await until(()=>page.evaluate('document.activeElement.id==="shelf-back"'),'task detail owns keyboard');
  await key(page,'Escape');
  assert.equal(await page.evaluate('document.activeElement.dataset.id'), original, 'Escape returns to the same folder');
  await key(page,'Escape');
  assert.equal(await page.evaluate('document.activeElement.value'),'交付');
  await page.evaluate('document.querySelector("[data-page=library]").click()');
  await until(()=>page.evaluate('!!document.querySelector(".library-card")'));
  await page.evaluate('window.firstResult=document.querySelector(".library-card"); true');
  await input(page,'#library-search','交付');
  await until(()=>page.evaluate('document.querySelectorAll(".library-card").length===7'));
  assert.ok(await page.evaluate('document.querySelector(".library-card")===window.firstResult'), 'Keep matching card controls on query change');
  await shot(page,'library');
  assert.ok(await page.evaluate('document.querySelector(".library-card .shelf-text mark")?.textContent==="交付"'));
  await key(page,'ArrowDown');
  await key(page,'ArrowRight');
  assert.equal(await page.evaluate('document.activeElement===document.querySelectorAll(".library-card")[1]'),true);
  await key(page,'ArrowDown');
  assert.equal(await page.evaluate('document.activeElement===document.querySelectorAll(".library-card")[5]'),true);
  // Intercept the delegated button click before it touches the system clipboard.
  assert.equal(await page.evaluate(`(() => {
    const card=document.activeElement, copies=[];
    const observe=event=>{event.stopImmediatePropagation();event.preventDefault();copies.push(event.target.dataset.copy)};
    card.addEventListener('click',observe,true);
    for(const options of [{isComposing:true},{repeat:true},{shiftKey:true},{}])
      card.dispatchEvent(new KeyboardEvent('keydown',{key:'c',ctrlKey:true,bubbles:true,cancelable:true,...options}));
    card.removeEventListener('click',observe,true);
    return copies.length===1 && copies[0]===card.dataset.id && document.activeElement===card;
  })()`),true,'Ctrl+C copies exactly the focused card');
  assert.equal(await page.evaluate('getComputedStyle(document.activeElement.querySelector("time")).opacity'), '0',
    'The timestamp stays out of the focused card controls');
  await shot(page,'focus');
  if (process.env.SUIRA_SEARCH_SHOTS) {
    await page.evaluate('window.suira.settings.update({theme:"dark"})');
    await page.send('Emulation.setDeviceMetricsOverride',{width:1360,height:900,deviceScaleFactor:1.25,mobile:false});
    await shot(page,'focus-dark');
    await page.evaluate('window.suira.settings.update({theme:"light"})');
    await page.send('Emulation.setDeviceMetricsOverride',{width:1360,height:900,deviceScaleFactor:1,mobile:false});
  }
  const current = await page.evaluate('document.activeElement.dataset.id');
  await page.evaluate('window.suira.content.togglePin(document.activeElement.dataset.id)');
  await until(()=>page.evaluate('!!document.activeElement.querySelector(".pin-mark")'),'refresh keeps focus on the result');
  assert.equal(await page.evaluate('document.activeElement.dataset.id'),current);
  await page.evaluate('window.suira.content.togglePin(document.activeElement.dataset.id)');
  await until(()=>page.evaluate('document.activeElement.matches(".library-card") && !document.activeElement.querySelector(".pin-mark")'),'unpin preserves keyboard navigation');
  await key(page,'Escape');
  assert.equal(await page.evaluate('document.activeElement.id'),'library-search');
  // Keep the real pointer in the card while focus moves into the menu and
  // back. During the fade, the clock must not show through the buttons.
  const menuPoint = await page.evaluate(`(() => {
    const card = document.querySelector('.library-card.is-auto-excerpt');
    card.scrollIntoView({block:'nearest'});
    const r = card.querySelector('.lib-menu-toggle').getBoundingClientRect();
    window.menuCard = card;
    return {x:r.x+r.width/2, y:r.y+r.height/2};
  })()`);
  await page.send('Input.dispatchMouseEvent',{type:'mouseMoved',...menuPoint});
  await until(()=>page.evaluate('getComputedStyle(menuCard.querySelector(".shelf-card-actions")).opacity==="1"'),'show actions');
  assert.equal(await page.evaluate('getComputedStyle(menuCard.querySelector("time")).opacity'), '0');
  for (const type of ['mousePressed','mouseReleased']) {
    await page.send('Input.dispatchMouseEvent',{type,...menuPoint,button:'left',clickCount:1});
  }
  await until(()=>page.evaluate('menuCard.querySelector(".lib-menu").matches(":popover-open")'),'open focused result menu');
  await key(page,'Escape');
  assert.ok(await page.evaluate('document.activeElement===menuCard.querySelector(".lib-menu-toggle") && menuCard.querySelector(".lib-menu").hidden'));
  await page.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:0,y:0});
  await page.evaluate('document.getElementById("library-search").focus();true');
  await until(()=>page.evaluate('getComputedStyle(menuCard.querySelector("time")).opacity==="1"'),'restore timestamp');
  assert.ok(await page.evaluate(`(() => {
    const select = document.getElementById('library-select');
    select.click();
    const reserved = menuCard.querySelector('.collection-check') && getComputedStyle(menuCard.querySelector('time')).opacity==='0';
    select.click();
    return reserved && !menuCard.querySelector('.collection-check');
  })()`), 'Batch checkboxes own the corner until selection ends');
  // IME pre-edit should not start a phonetic lookup. Record the actual focus
  // event, so the polling interval below is not billed to the keyboard path.
  await page.evaluate(`(() => {
    const field = document.getElementById('library-search');
    field.focus();
    field.value = 'hy';
    field.dispatchEvent(new InputEvent('input',{bubbles:true,isComposing:true}));
    field.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'hy'}));
    window.phoneticStart = performance.now();
    document.getElementById('library-grid').addEventListener('focusin', () => {
      window.phoneticFocus = performance.now() - window.phoneticStart;
    }, {once:true});
  })()`);
  await input(page,'#library-search','hyjl');
  await key(page,'ArrowDown');
  await until(()=>page.evaluate('document.activeElement.matches(".library-card") && document.activeElement.textContent.includes("会议记录")'), 'Enter delayed phonetic results');
  const focusMs = await page.evaluate('window.phoneticFocus');
  assert.ok(Number.isFinite(focusMs));
  console.log('Library phonetic input to focus (ms)', Math.round(focusMs));
  await key(page,'Escape');
  await input(page,'#library-search','印刷色样');
  await key(page,'Enter');
  await until(()=>page.evaluate('!document.querySelector("#preview").hidden'),'quick Enter');
  assert.ok(await page.evaluate('document.querySelector("#preview-body").textContent.includes("印刷色样")'), 'Only the new query may open a preview');
  await key(page,'Escape');
  await until(()=>page.evaluate('document.querySelector("#preview").hidden'),'dismiss preview');
  await input(page,'#library-search','确认封面');
  await key(page,'Enter');
  await input(page,'#library-search','没有匹配内容');
  await until(()=>page.evaluate('!!document.querySelector(".library-empty")'),'empty results');
  assert.ok(await page.evaluate('document.querySelector("#preview").hidden'), 'Typing cancels deferred Enter');
  await key(page,'Escape');
  assert.equal(await page.evaluate('document.activeElement.id + document.activeElement.value'),'library-search');
  await page.evaluate('document.querySelector("#library-clear").click()');
  assert.equal(await page.evaluate('document.querySelector("#modal-confirm").textContent.trim()'),'清理历史记录');
  for (const word of ['错误','清空']) {
    await input(page,'#modal-input',word);
    assert.equal(await page.evaluate('document.querySelector("#modal-confirm").disabled'),word!=='清空');
  }
  await page.evaluate('document.querySelector("#modal-cancel").click()');
  // A plain task has no saved desktop to restore. Open the exact search hit, even
  // if the workbench is on another page with an unrelated task filter.
  await input(page,'#task-search','没有匹配内容');
  await page.evaluate('window.suira.quick.show()');
  const panel = await until(()=>connect(port,t=>t.url.endsWith('/quickpanel.html')), 'panel for task search');
  sockets.push(panel.ws);
  await until(()=>panel.evaluate('!!document.documentElement.dataset.panelPrepared && !document.hidden'), 'ready panel');
  assert.equal(await panel.evaluate('window.suira.search.openResult("task:missing")'),false);
  await input(panel,'#search','已核对');
  await until(()=>panel.evaluate('!!document.querySelector(".command-item.is-selected[data-kind=task]")'),'selected task search hit');
  await key(panel,'Enter');
  await until(()=>page.evaluate('document.querySelector("#page-shelf").dataset.view==="detail" && document.querySelector("#task-title").textContent==="交付 · 已核对"'),'open matching task directly');
  await key(page,'Escape');
  assert.equal(await page.evaluate('document.activeElement.id + document.activeElement.value'),'task-search没有匹配内容');
  console.log('PASS task search, clipboard keyboard and split view, library navigation and delayed results');
}
module.exports={seed,run};
