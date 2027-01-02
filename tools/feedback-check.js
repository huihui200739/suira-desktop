'use strict';

// Use the shipped workbench scripts, including the browser bundle, with isolated IPC fixtures.
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { openPageSession } = require('./cdp-browser');
const wait = ms => new Promise(done => setTimeout(done, ms));

async function main() {
  const page = await openPageSession({ width: 960, height: 720 });
  const { send, evaluate: e } = page;
  const errors = [];
  const key = async (key, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', {
      type, key, windowsVirtualKeyCode, text: type === 'keyDown' && key === 'Enter' ? '\r' : ''
    });
  };
  const motion = value => send('Emulation.setEmulatedMedia', { features: [{ name:'prefers-reduced-motion', value }] });
  try {
    page.on('Runtime.exceptionThrown', ({ exceptionDetails: d }) => errors.push(d.exception?.description || d.text));
    await send('Runtime.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      const stub = new Proxy({}, { get: (_, name) => name === 'list' ? async () => [] :
        String(name).startsWith('on') ? () => () => {} : async () => ({ok:true,items:[],tasks:[],entries:[],settings:{}}) });
      window.suira = new Proxy({}, { get: () => stub });
    ` });
    const loaded = new Promise(done => page.on('Page.loadEventFired', done));
    await send('Page.navigate', { url: pathToFileURL(resolve(__dirname, '../src/index.html')).href + '?tool=settings' });
    await loaded;
    await e('document.fonts.ready.then(() => true)');
    await wait(300);
    await motion('no-preference');
    assert.equal(await e(`SuiraSettingsTab('ai');SuiraSettingsTab('general');SuiraSettingsTab('data');
      document.getAnimations().some(a=>a.effect.target.closest('.setting-card[hidden]') && a.constructor.name==='Animation')`), false);
    await motion('reduce');
    await wait(50);
    assert.equal(await e("document.querySelector('#sw-title').getAnimations().length"), 0);

    await e(`window.testGrid = document.getElementById('library-grid');
      document.body.append(testGrid);
      testGrid.style.cssText = 'position:fixed;inset:120px;display:block';
      ensureLibraryGridDelegation(testGrid);
      const card = createLibraryCard({id:'sample',kind:'text',text:'示例',title:'示例',createdAt:Date.now()},0,'sample',{html:()=> '示例'});
      testGrid.replaceChildren(card);
      window.testCopy = card.querySelector('button[data-copy]');
      window.copyCount = 0;
      window.suira = {actions:{run:()=>{copyCount++;return new Promise((r,j)=>{window.complete=r;window.fail=j})}}};
      window.copySize = () => [testCopy.offsetWidth,testCopy.offsetHeight,testCopy.scrollWidth <= testCopy.clientWidth];
      true`);
    const size = await e('copySize()');
    assert.ok(size[0] >= 24 && size[1] >= 24 && size[2]);
    for (const mode of ['no-preference', 'reduce']) {
      await motion(mode);
      await wait(60);
      await e('copyCount=0;testCopy.click();testCopy.click();true');
      await wait(530);
      assert.deepEqual(await e("[copyCount,testCopy.getAttribute('aria-busy'),testCopy.textContent,copySize()]"),
        [1, 'true', '复制中', size]);
      assert.equal(await e("getComputedStyle(testCopy,'::after').animationName === 'none'"), mode === 'reduce');
      await e("fail(new Error('offline'));true");
      assert.deepEqual(await e("[testCopy.textContent,testCopy.hasAttribute('aria-busy'),copySize()]"), ['复制',false,size]);
      await e('testCopy.click();complete({ok:true});true');
      await wait(200);
      assert.deepEqual(await e('[testCopy.textContent,copySize()]'), ['已复制',size]);
      await e("testCopy.textContent='新操作';true");
      await wait(1050);
      assert.equal(await e('testCopy.textContent'), '新操作');
      await e("testCopy.textContent='复制';true");
    }
    console.log('PASS rapid settings changes, motion preference, busy state, stable size, rejected copy, retry and stale completion');

    await e(`window.shelf = testGrid.querySelector('[data-shelf]');
      window.statusToast = document.getElementById('global-toast');
      window.fix = testGrid.querySelector('[data-fix]');
      window.suira.content = {togglePin:suira.actions.run,list:async()=>[]};
      window.originalRefresh = refreshLibrary;
      refreshLibrary = async () => {};
      true`);
    for (const mode of ['no-preference','reduce']) {
      await motion(mode);
      await e('copyCount=0;shelf.click();shelf.click();true');
      assert.deepEqual(await e("[copyCount,shelf.ariaBusy,!!statusToast.querySelector('.icon-task-added')]"),[1,'true',false]);
      await e("complete({canceled:true});true");
      assert.deepEqual(await e("[shelf.ariaBusy,!!statusToast.querySelector('.icon-task-added')]"),[null,false]);
      await e("shelf.click();complete({ok:true});true");
      assert.equal(await e("statusToast.querySelector('.icon-task-added').getAttribute('aria-hidden')"),'true');
      assert.equal(await e("getComputedStyle(statusToast.querySelector('path:last-child')).animationName"),
        mode==='reduce'?'none':'icon-check');
      for (const pinned of [true,false]) {
        await e(`fix.click();complete({ok:true,pinned:${pinned}});true`);
        const heart=await e(`(() => {
          const svg=statusToast.querySelector('svg');
          return [svg.classList.contains('icon-${pinned?'':'un'}favorited'),getComputedStyle(svg.firstChild).fill!=='none',
            getComputedStyle(svg).animationName!=='none'];
        })()`);
        assert.deepEqual(heart,[true,pinned,mode!=='reduce']);
      }
      await e("shelf.click();fail(Error('offline'));true");
      assert.deepEqual(await e("[shelf.ariaBusy,statusToast.classList.contains('is-error'),!!statusToast.querySelector('svg')]"),[null,true,false]);
    }
    await e('refreshLibrary=originalRefresh;true');
    console.log('PASS library task confirmation, favorite and unfavorite, failure and reduced motion');

    await send('Emulation.setDeviceMetricsOverride', { width:375,height:620,deviceScaleFactor:1.25,mobile:false });
    await e(`testCopy.focus();
      window.actionCount=0;
      window.host=document.querySelector('#action-toast-host');
      showActionToast({title:'图片已复制',durationMs:1200,actions:[
        {id:'pin',label:'钉图',onClick:()=>{actionCount++;return new Promise(r=>window.resolveAction=r)}},
        {id:'edit',label:'编辑',onClick:()=>{actionCount++}}
      ]});
      window.act=host.querySelector('.suira-atoast-btn');
      act.focus();true`);
    await wait(1330);
    assert.equal(await e('host.hidden'), false);
    await key('Enter',13);
    await e('act.nextElementSibling.click();true');
    assert.deepEqual(await e("[actionCount,act.getAttribute('aria-busy')]"), [1,'true']);
    await e("resolveAction({ok:false,error:'未能打开钉图，请重试。'});true");
    assert.deepEqual(await e(`[host.hidden, act.hasAttribute('aria-disabled'),host.querySelector('[role=alert]').textContent,
      host.getBoundingClientRect().left >= 0,host.getBoundingClientRect().right <= innerWidth]`),
      [false,false,'未能打开钉图，请重试。',true,true]);
    await key('Enter',13);
    assert.equal(await e('actionCount'), 2);
    await key('Escape',27);
    assert.deepEqual(await e('[host.hidden,document.activeElement===testCopy]'), [true,true]);
    await motion('no-preference');
    await e("showActionToast({title:'下一条提示'});resolveAction({ok:true});true");
    await wait(240);
    assert.equal(await e("!host.hidden && host.textContent.includes('下一条提示')"), true);
    assert.deepEqual(errors, []);
    console.log('PASS keyboard pause, retry, guarded actions, Escape, focus return and replacement at 375px');
  } finally {
    await page.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
