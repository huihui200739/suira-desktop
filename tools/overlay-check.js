'use strict';
/*
 * 用无头 Chrome 验证截图覆盖层在真实 DOM 里的行为：
 *
 * 1. 工具栏时序：拖动框选期间只显示顶部提示条，松开形成有效选区后才出现编辑工具栏；
 *    重新开始框选时旧选区与工具栏立刻消失。
 * 2. 流畅度：pointermove 合帧（同帧多次移动只应用一次）、主画布不再用软件 canvas、
 *    拖动路径不再逐帧读布局。
 * 3. 预热覆盖层契约：页面加载完成后不自动取画面；每次 capture:shown 先 reset 再加载，
 *    第二次唤起时选区 / 工具栏 / 标注 / 面板全部清空。
 * 4. 历史缺陷回归：Ctrl+A 焦点隔离、查看原图尺寸、工具栏按钮绑定、完成提交。
 *
 * 用法：node tools/overlay-check.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findChrome, openPageSession } = require('./cdp-browser');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-overlay-'));
const CHROME = findChrome();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 覆盖层需要一份「屏幕画面」：用 canvas 生成纯色 PNG 当作 payload.dataUrl，
// 这样 compositeSelection 能真的裁出一张图。
// capture.onShown 对应主进程的 capture:shown：fixture 用 __fireShown() 主动唤起。
const MOCK = `
(function(){
  var shownCallbacks = [];
  var releaseCallbacks = [];
  function makeScreen(w, h, color) {
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    var x = c.getContext('2d');
    x.fillStyle = color; x.fillRect(0, 0, w, h);
    x.fillStyle = '#123456';
    x.fillRect(20, 20, 120, 60);
    return c.toDataURL('image/png');
  }
  var screenData = makeScreen(800, 600, '#e8edf5');
  window.__screenData = screenData;
  window.suira = {
    capture: {
      setWatermark: async function(mark){window.__mark=mark;return {ok:true};},
      getData: async function(){
        return {
          dataUrl: screenData, capturePro:true,
          tiles: null,
          size: { width: 800, height: 600 },
          bounds: { x:0, y:0, width:800, height:600 },
          scaleFactor: 1,
          intent: '',
          displays: [{ id:1, bounds:{x:0,y:0,width:800,height:600}, scaleFactor:1 }]
        };
      },
      finish: async function(p){
        window.__finish = p;
        if (window.__freePreview && p.proFeatures?.watermark) return {ok:false,proRequired:true,features:['水印']};
        return { ok:true, item:{id:'img1'}, output:{ id:'txt1', text:'识别出的文字' } };
      },
      cancel: async function(){ window.__canceled = true; return { ok:true }; },
      // 预热覆盖层契约：主进程每次唤起截图前发 capture:shown
      onShown: function(cb){
        shownCallbacks.push(cb);
        return function(){
          var i = shownCallbacks.indexOf(cb);
          if (i >= 0) shownCallbacks.splice(i, 1);
        };
      },
      // 隐藏即释放契约：主进程 hide 时发 capture:release，渲染层要还掉画面/画布
      onRelease: function(cb){
        releaseCallbacks.push(cb);
        return function(){
          var i = releaseCallbacks.indexOf(cb);
          if (i >= 0) releaseCallbacks.splice(i, 1);
        };
      }
    },
    content: {
      addText: async function(p){ window.__added = p; return { ok:true, item:{ id:'txt2' } }; },
      list: async function(){ return []; }
    },
    actions: { run: async function(){ return { ok:true }; } },
    translate: { status: async function(){ return {configured:window.__configured!==false}; }, run: async function(p){ window.__translated=p; return {ok:true,text:'译文：'+p.text}; } },
    returnTo: {commit: async function(p){window.__committed=p;return {ok:true,pasted:true};}},
    textTools: {configure: async function(){window.__configuredOpened=true;return {ok:true};}},
    quick: { hide: async function(){ return {ok:true}; } }
  };
  window.__shownCount = 0;
  window.__fireShown = function(){
    window.__shownCount += 1;
    var list = shownCallbacks.slice();
    for (var i = 0; i < list.length; i += 1) list[i]();
  };
  window.__releaseCount = 0;
  window.__fireRelease = function(){
    window.__releaseCount += 1;
    var list = releaseCallbacks.slice();
    for (var i = 0; i < list.length; i += 1) list[i]();
  };
})();
`;

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    ws.addEventListener('open', () => resolve({ ws, send }));
    ws.addEventListener('error', () => reject(new Error('WS error')));
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
      }
    });
    function send(method, params = {}) {
      return new Promise((r, j) => {
        const mid = ++id;
        pending.set(mid, { resolve: r, reject: j });
        ws.send(JSON.stringify({ id: mid, method, params }));
        setTimeout(() => { if (pending.has(mid)) { pending.delete(mid); j(new Error('timeout ' + method)); } }, 15000);
      });
    }
  });
}

async function evaluate(send, expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'evaluate failed');
  return r.result ? r.result.value : undefined;
}

/** 轮询页面条件，避免用固定 sleep 猜加载耗时 */
async function waitFor(send, expression, timeoutMs = 5000, interval = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const ok = await evaluate(send, `Boolean(${expression})`);
      if (ok) return true;
    } catch { /* 页面还在导航 */ }
    await sleep(interval);
  }
  return false;
}

let pass = 0, fail = 0;
const check = (name, cond, detail) => {
  if (cond) { console.log('  PASS  ' + name); pass++; }
  else { console.log('  FAIL  ' + name + (detail ? ' -> ' + detail : '')); fail++; }
};

(async () => {
  if (!CHROME) throw new Error('未找到 Chrome/Edge');
  const overlaySource = fs.readFileSync(path.join(ROOT, 'src', 'overlay.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'src', 'overlay.html'), 'utf8')
    .replace('<script src="overlay.js"></script>', '<script src="__mock.js"></script><script src="overlay.js"></script>');
  fs.writeFileSync(path.join(TMP, '__mock.js'), MOCK, 'utf8');
  fs.writeFileSync(path.join(TMP, 'overlay.html'), html, 'utf8');
  fs.mkdirSync(path.join(TMP, 'components'), { recursive: true });
  for (const asset of ['components/display-scale.js', 'components/live-text-layer.js', 'icons.js', 'translate-language.js', 'text-spacing.js', 'capture-mark.js', 'overlay-annotations.js', 'theme.css', 'ui-motion.css', 'ui-motion.js', 'overlay.css', 'overlay.js', 'image-editor.css', 'image-editor.js']) {
    fs.copyFileSync(path.join(ROOT, 'src', asset), path.join(TMP, asset));
  }

  const session = await openPageSession({ width: 800, height: 600, deviceScaleFactor: 1 });
  const { send } = session;

  try {
    await send('Page.navigate', { url: 'file:///' + path.join(TMP, 'overlay.html').replace(/\\/g, '/') });

    console.log('\n== 预热契约：页面就绪后等待 capture:shown ==');
    const ready = await waitFor(send, `typeof window.__fireShown === 'function' && !!window.__lastCapturePerf`, 5000);
    check('mock 提供 capture.onShown，覆盖层完成引导', ready);
    const beforeShown = await evaluate(send, `JSON.stringify({
      shownAt: window.__lastCapturePerf && window.__lastCapturePerf.shownAt,
      loadingHidden: document.getElementById('loading-state').hidden,
      dockHidden: document.getElementById('tool-dock').hidden
    })`);
    const bs = JSON.parse(beforeShown);
    check('页面加载完成后不自动取画面（等 shown 事件）', bs.shownAt === 0, beforeShown);

    await evaluate(send, `window.__fireShown(), 'ok'`);
    const loadedOk = await waitFor(send, `document.getElementById('loading-state').hidden === true`, 6000);
    check('收到 shown 后画面已加载', loadedOk);
    const loaded = await evaluate(send, `JSON.stringify({
      shownCount: window.__shownCount,
      perf: window.__lastCapturePerf
    })`);
    const ld = JSON.parse(loaded);
    check('第一次 shown 被处理且埋点已写入 shownAt/imageReadyAt',
      ld.shownCount === 1 && ld.perf.shownAt > 0 && ld.perf.imageReadyAt > 0, loaded);

    console.log('\n== 任务 A：工具栏要框选完（松开）才出现 ==');
    const initial = await evaluate(send, `JSON.stringify({
      dockHidden: document.getElementById('tool-dock').hidden,
      selectionHidden: document.getElementById('selection').hidden,
      hintHidden: document.getElementById('capture-hint').classList.contains('is-hidden')
    })`);
    const init = JSON.parse(initial);
    check('初始没有选区时 #tool-dock 隐藏', init.dockHidden === true, initial);
    check('初始选区框隐藏', init.selectionHidden === true, initial);
    check('初始只显示顶部提示条', init.hintHidden === false, initial);

    // 开始一次框选：按下 + 同一任务里连续 6 次 pointermove（顺带验证合帧），先不松手
    await evaluate(send, `(function(){
      window.__perfStart = JSON.parse(JSON.stringify(window.__lastCapturePerf));
      var root = document.getElementById('capture-root');
      root.dispatchEvent(new PointerEvent('pointerdown', {button:0, clientX:100, clientY:100, bubbles:true, pointerId:11}));
      for (var i = 1; i <= 6; i += 1) {
        root.dispatchEvent(new PointerEvent('pointermove', {clientX:100 + i * 50, clientY:100 + i * 25, bubbles:true, pointerId:11}));
      }
    })(), 'ok'`);
    await sleep(150);
    const dragging = await evaluate(send, `JSON.stringify({
      dockHidden: document.getElementById('tool-dock').hidden,
      selectionHidden: document.getElementById('selection').hidden,
      hintHidden: document.getElementById('capture-hint').classList.contains('is-hidden'),
      perf: window.__lastCapturePerf,
      prev: window.__perfStart
    })`);
    const dr = JSON.parse(dragging);
    check('拖动中 #tool-dock 仍然隐藏（框选完才出现）', dr.dockHidden === true, dragging);
    check('拖动中橡皮筋选区框可见', dr.selectionHidden === false, dragging);
    check('拖动中顶部提示条保持显示', dr.hintHidden === false, dragging);
    check('pointermove 合帧：6 次移动只应用 1 帧',
      dr.perf.pointerMoves - dr.prev.pointerMoves === 6 && dr.perf.framesApplied - dr.prev.framesApplied === 1,
      'moves=' + (dr.perf.pointerMoves - dr.prev.pointerMoves) + ' frames=' + (dr.perf.framesApplied - dr.prev.framesApplied));
    check('首次 pointerdown 后写入 firstPointerMs', dr.perf.firstPointerMs > 0, JSON.stringify(dr.perf));

    await evaluate(send, `(function(){
      var root = document.getElementById('capture-root');
      root.dispatchEvent(new PointerEvent('pointerup', {clientX:400, clientY:250, bubbles:true, pointerId:11}));
    })(), 'ok'`);
    await sleep(150);
    const released = await evaluate(send, `JSON.stringify({
      dockHidden: document.getElementById('tool-dock').hidden,
      dockLeft: parseInt(document.getElementById('tool-dock').style.left, 10),
      dockTop: parseInt(document.getElementById('tool-dock').style.top, 10),
      selW: Math.round(parseFloat(document.getElementById('selection').style.width)),
      selH: Math.round(parseFloat(document.getElementById('selection').style.height)),
      hintHidden: document.getElementById('capture-hint').classList.contains('is-hidden')
    })`);
    const rl = JSON.parse(released);
    check('框选后停留在截图模式', await evaluate(send,
      'document.querySelector(".capture-mode").classList.contains("is-active") && !document.querySelector("[data-tool=pen]").classList.contains("is-active")'), released);
    check('松开后 #tool-dock 出现', rl.dockHidden === false, released);
    const icons = await evaluate(send, `(() => {
      const matches = (selector, name, size) => {
        const svg = document.querySelector(selector + ' svg');
        const css = getComputedStyle(svg);
        return svg.innerHTML === new DOMParser().parseFromString(suiraIcons.svg(name),'text/html').querySelector('svg').innerHTML
          && svg.getAttribute('aria-hidden') === 'true' && css.width === size+'px' && css.height === size+'px'
          && parseFloat(css.strokeWidth) === Number(css.getPropertyValue('--icon-stroke'));
      };
      return matches('[data-action=copy]','copy',16) && matches('[data-action=shelf]','task_add',18)
        && matches('#ocr-result-retry','retry',16) && matches('#ocr-result-close','dismiss',14);
    })()`);
    check('截图复制、加入任务、OCR 重试和关闭使用对应的共享图标及统一线宽', icons === true, icons);
    const copied = await evaluate(send, `(async () => {
      const before = window.suira.ocrWindow;
      const success = purpose => !!ocrLiveDock.querySelector('[data-dock-only='+purpose+'] .icon-copied');
      try {
        window.suira.ocrWindow = {copyText:async()=>({ok:true})};
        for(const purpose of ['ocr','translate']){
          Object.assign(overlayLive,{active:true,purpose,mode:purpose==='ocr'?'live':'translate',
            boxes:[{text:'original',translated:'translated'}]});
          syncOcrLiveDock();
          await handleOverlayLiveAction('copy-text');
          if(!success(purpose) || success(purpose==='ocr'?'translate':'ocr')) return false;
          clearOverlayLive();
        }
        Object.assign(overlayLive,{active:true,boxes:[{text:'test'}]});
        syncOcrLiveDock();
        let finish;
        window.suira.ocrWindow.copyText=()=>new Promise(r=>{finish=r;});
        const earlier=handleOverlayLiveAction('copy-text');
        window.suira.ocrWindow.copyText=async()=>({ok:false});
        await handleOverlayLiveAction('copy-text');
        finish({ok:true});
        await earlier;
        return !success('ocr') && !success('translate');
      } finally {
        clearOverlayLive();
        window.suira.ocrWindow=before;
      }
    })()`);
    check('原文与译文复制反馈仅出现在当前按钮，失败后忽略旧成功',copied===true,copied);
    check('合帧后选区尺寸取最后一帧坐标', rl.selW === 300 && rl.selH === 150, released);
    check('工具栏定位在选区下方（有 left/top，且在视口内）',
      Number.isFinite(rl.dockLeft) && Number.isFinite(rl.dockTop) && rl.dockTop > 250 && rl.dockTop < 600 && rl.dockLeft >= 0,
      released);
    check('松开后顶部提示条收起', rl.hintHidden === true, released);

    // A 1 CSS pixel quad can rasterize to 2 physical pixels at 150%.
    // Verify the composited pixels, not only the DOM's ideal bounding boxes.
    check('蒙层使用实际尺寸，避免 Windows 把 1px 纹理取整后再放大', await evaluate(send,
      "document.querySelector('#dim-left').offsetWidth===100 && document.querySelector('#dim-top').offsetHeight===100"));
    for (const dpr of [1.25, 1.5, 1.75, 2, 1]) {
      await send('Emulation.setDeviceMetricsOverride', { width:800, height:600, deviceScaleFactor:dpr, mobile:false });
      await sleep(100);
      const shot = await send('Page.captureScreenshot', { format:'png', fromSurface:true });
      const {data,info} = await require('sharp')(Buffer.from(shot.data,'base64')).removeAlpha().raw().toBuffer({resolveWithObject:true});
      const red = (x,y) => data[(Math.floor(y*dpr)*info.width+Math.floor(x*dpr))*info.channels];
      const inside = [red(120,120),red(120,180),red(240,120),red(240,180)];
      const outside = [red(45,180),red(680,180),red(650,55),red(650,530)];
      check('蒙层不越界且四侧只压暗一次 ×'+dpr, info.width === 800*dpr &&
        inside.every(v => Math.abs(v-232)<=2) && outside.every(v => v<220 && Math.abs(v-outside[0])<=2),
        JSON.stringify({inside,outside,width:info.width}));
    }

    // 留存纯测试画面的单排工具栏，检查浅色与深色下的紧凑布局。
    for (const scheme of ['light', 'dark']) {
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
      await sleep(80);
      const layout = await evaluate(send, `(() => {
        const dock=document.getElementById('tool-dock'), r=dock.getBoundingClientRect();
        const buttons=[...dock.querySelectorAll('.tool-capsule [data-shortcut]')];
        const centers=buttons.map(button=>{const b=button.getBoundingClientRect();return b.y+b.height/2;});
        return {x:r.x,y:r.y,width:r.width,height:r.height,
          singleRow:Math.max(...centers)-Math.min(...centers)<1,
          hasKeyLabels:!!dock.querySelector('.tool-capsule :is(kbd,small)'),
          inViewport:r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight};
      })()`);
      check(scheme+' 工具栏单排、无字母行且在视口内',layout.singleRow&&!layout.hasKeyLabels&&layout.inViewport&&layout.height<=48,JSON.stringify(layout));
      const shot = await send('Page.captureScreenshot', {format:'png',fromSurface:true,
        clip:{x:Math.max(0,layout.x-8),y:Math.max(0,layout.y-8),width:layout.width+16,height:layout.height+16,scale:2}});
      fs.writeFileSync(path.join(TMP,'27-overlay-toolbar-'+scheme+'.png'),Buffer.from(shot.data,'base64'));
    }
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });

    // 重新开始新框选：按下瞬间旧选区与工具栏都要消失
    await evaluate(send, `(function(){
      document.querySelector('[data-tool="select"]').click();
      var root = document.getElementById('capture-root');
      root.dispatchEvent(new PointerEvent('pointerdown', {button:0, clientX:200, clientY:400, bubbles:true, pointerId:12}));
    })(), 'ok'`);
    await sleep(120);
    const restarted = await evaluate(send, `JSON.stringify({
      dockHidden: document.getElementById('tool-dock').hidden,
      selectionHidden: document.getElementById('selection').hidden,
      hintHidden: document.getElementById('capture-hint').classList.contains('is-hidden')
    })`);
    const rs = JSON.parse(restarted);
    check('重新开始新框选时工具栏立即隐藏', rs.dockHidden === true, restarted);
    check('重新开始新框选时旧选区立即消失', rs.selectionHidden === true, restarted);
    check('重新开始新框选时提示条恢复', rs.hintHidden === false, restarted);

    // 完成这次新框选，进入「已有选区」状态
    await evaluate(send, `(function(){
      var root = document.getElementById('capture-root');
      root.dispatchEvent(new PointerEvent('pointermove', {clientX:360, clientY:470, bubbles:true, pointerId:12}));
      root.dispatchEvent(new PointerEvent('pointerup', {clientX:360, clientY:470, bubbles:true, pointerId:12}));
    })(), 'ok'`);
    await sleep(150);
    const again = await evaluate(send, `JSON.stringify({
      dockHidden: document.getElementById('tool-dock').hidden,
      selW: Math.round(parseFloat(document.getElementById('selection').style.width))
    })`);
    check('再次框选松手后工具栏重新出现', JSON.parse(again).dockHidden === false, again);

    // 已有选区上移动 / 缩放：工具栏保持可见并跟随
    await evaluate(send, `(function(){
      document.querySelector('[data-tool="select"]').click();
      var root = document.getElementById('capture-root');
      var sel = document.getElementById('selection');
      var before = { left: parseInt(document.getElementById('tool-dock').style.left, 10), top: parseInt(document.getElementById('tool-dock').style.top, 10) };
      window.__dockBefore = before;
      // 用选区元素本身作为 target，模拟「按住选区内部拖动」
      sel.dispatchEvent(new PointerEvent('pointerdown', {button:0, clientX:280, clientY:430, bubbles:true, pointerId:13}));
      root.dispatchEvent(new PointerEvent('pointermove', {clientX:330, clientY:450, bubbles:true, pointerId:13}));
    })(), 'ok'`);
    await sleep(150);
    const moving = await evaluate(send, `JSON.stringify({
      dockHidden: document.getElementById('tool-dock').hidden,
      before: window.__dockBefore,
      top: parseInt(document.getElementById('tool-dock').style.top, 10),
      selTop: parseFloat(document.getElementById('selection').style.top)
    })`);
    const mv = JSON.parse(moving);
    check('移动已有选区时工具栏自动隐藏避免遮挡', mv.dockHidden === true, moving);
    await evaluate(send, `(function(){
      var root = document.getElementById('capture-root');
      root.dispatchEvent(new PointerEvent('pointerup', {clientX:330, clientY:450, bubbles:true, pointerId:13}));
    })(), 'ok'`);
    await sleep(120);
    const movedEnd = await evaluate(send, `JSON.stringify({ dockHidden: document.getElementById('tool-dock').hidden, top: parseInt(document.getElementById('tool-dock').style.top, 10) })`);
    const me = JSON.parse(movedEnd);
    check('移动结束后工具栏重新出现', me.dockHidden === false, movedEnd);
    check('移动结束后工具栏跟随到新位置（top 变化）', Number.isFinite(me.top) && me.top !== mv.before.top, movedEnd);

    // 幽灵箭头回归：松手时提交重绘若读到残缺的进行中形状会抛错，
    // state.drawing 残留后鼠标一动就拖出一条从旧起点跟随光标的箭头，
    // 下一次选区外松手还会被误提交进截图。这里锁定「一次拖拽只出一条箭头」。
    await evaluate(send, `(function(){
      document.querySelector('[data-tool="arrow"]').click();
      var root = document.getElementById('capture-root');
      root.dispatchEvent(new PointerEvent('pointerdown', {button:0, clientX:280, clientY:450, bubbles:true, pointerId:21}));
      for (var i = 1; i <= 3; i += 1) root.dispatchEvent(new PointerEvent('pointermove', {clientX:280 + i * 20, clientY:450 - i * 10, bubbles:true, pointerId:21}));
      root.dispatchEvent(new PointerEvent('pointerup', {clientX:340, clientY:420, bubbles:true, pointerId:21}));
      return 'ok';
    })()`);
    await sleep(120);
    const arrow1 = await evaluate(send, `JSON.stringify({
      arrows: state.annotations.filter(function(a){ return a.type === 'arrow'; }).length,
      drawing: state.drawing ? state.drawing.type : null
    })`);
    const a1 = JSON.parse(arrow1);
    check('箭头松手后恰好提交 1 条且无残留绘制', a1.arrows === 1 && a1.drawing === null, arrow1);

    await evaluate(send, `(function(){
      var root = document.getElementById('capture-root');
      for (var i = 1; i <= 3; i += 1) root.dispatchEvent(new PointerEvent('pointermove', {clientX:500 + i * 15, clientY:300 + i * 10, bubbles:true, pointerId:22}));
      root.dispatchEvent(new PointerEvent('pointerdown', {button:0, clientX:560, clientY:340, bubbles:true, pointerId:22}));
      root.dispatchEvent(new PointerEvent('pointerup', {clientX:570, clientY:350, bubbles:true, pointerId:22}));
      return 'ok';
    })()`);
    await sleep(120);
    const ghost = await evaluate(send, `JSON.stringify({
      arrows: state.annotations.filter(function(a){ return a.type === 'arrow'; }).length,
      drawing: state.drawing ? state.drawing.type : null
    })`);
    const gh = JSON.parse(ghost);
    check('松手后移动鼠标 + 选区外点击不会多出箭头', gh.arrows === 1 && gh.drawing === null, ghost);

    console.log('\n== 运行期证明：拖动时不做布局读取 ==');

    // 把 Element.prototype.getBoundingClientRect 与 offsetWidth getter 打上计数器，
    // 在真实 pointer 事件序列 + 两帧 rAF 里统计 JS 层的强制同步布局次数。
    const layoutProbe = (action, args) => evaluate(send, `(function(){
      var rectCalls = 0, offsetCalls = 0;
      var origRect = Element.prototype.getBoundingClientRect;
      Element.prototype.getBoundingClientRect = function(){ rectCalls += 1; return origRect.call(this); };
      var offsetDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: function(){ offsetCalls += 1; return offsetDesc.get.call(this); } });
      function restore() {
        Element.prototype.getBoundingClientRect = origRect;
        Object.defineProperty(HTMLElement.prototype, 'offsetWidth', offsetDesc);
      }
      var rootEl = document.getElementById('capture-root');
      var sel = document.getElementById('selection');
      ${action}
      return new Promise(function(resolve){
        requestAnimationFrame(function(){ requestAnimationFrame(function(){
          restore();
          ${args}
          resolve(JSON.stringify({ rectCalls: rectCalls, offsetCalls: offsetCalls }));
        }); });
      });
    })()`);

    // 1) 橡皮筋框选：拖动期间不应有任何布局读取
    const dragProbe = await layoutProbe(
      `rootEl.dispatchEvent(new PointerEvent('pointerdown', {button:0, clientX:60, clientY:60, bubbles:true, pointerId:41}));
       for (var i = 1; i <= 4; i += 1) rootEl.dispatchEvent(new PointerEvent('pointermove', {clientX:60 + i * 40, clientY:60 + i * 30, bubbles:true, pointerId:41}));`,
      `rootEl.dispatchEvent(new PointerEvent('pointerup', {clientX:220, clientY:180, bubbles:true, pointerId:41}));`
    );
    const dp = JSON.parse(dragProbe);
    check('框选拖动期间 0 次 getBoundingClientRect / offsetWidth 读取',
      dp.rectCalls === 0 && dp.offsetCalls === 0, dragProbe);

    // 2) 移动已有选区：工具栏用缓存尺寸定位，同样不应读布局
    const moveProbe = await layoutProbe(
      `document.querySelector('[data-tool="select"]').click();
       sel.dispatchEvent(new PointerEvent('pointerdown', {button:0, clientX:120, clientY:120, bubbles:true, pointerId:42}));
       for (var j = 1; j <= 4; j += 1) rootEl.dispatchEvent(new PointerEvent('pointermove', {clientX:120 + j * 20, clientY:120 + j * 15, bubbles:true, pointerId:42}));`,
      `rootEl.dispatchEvent(new PointerEvent('pointerup', {clientX:200, clientY:180, bubbles:true, pointerId:42}));`
    );
    const mp = JSON.parse(moveProbe);
    check('移动 / 缩放选区期间 0 次 getBoundingClientRect / offsetWidth 读取',
      mp.rectCalls === 0 && mp.offsetCalls === 0, moveProbe);

    console.log('\n== Ctrl+A 不再误把选区重置为全屏 ==');

    // 先建立一个小选区（先切回「选择区域」，否则会画一笔）
    await evaluate(send, `(function(){
      document.querySelector('[data-tool="select"]').click();
      var root = document.getElementById('capture-root');
      var down = new PointerEvent('pointerdown', {button:0, clientX:100, clientY:100, bubbles:true, pointerId:1});
      root.dispatchEvent(down);
      var move = new PointerEvent('pointermove', {clientX:300, clientY:250, bubbles:true, pointerId:1});
      root.dispatchEvent(move);
      var up = new PointerEvent('pointerup', {clientX:300, clientY:250, bubbles:true, pointerId:1});
      root.dispatchEvent(up);
    })(), 'ok'`);
    await sleep(300);
    const selectionAfterDrag = await evaluate(send, `(function(){
      var s = document.getElementById('selection');
      return JSON.stringify({ hidden: s.hidden, w: s.style.width, h: s.style.height });
    })()`);
    check('拖拽后形成选区', JSON.parse(selectionAfterDrag).hidden === false, selectionAfterDrag);

    // 在画布上（非文本输入）按 Ctrl+A：应当选中全屏，这是预期行为
    await evaluate(send, `document.dispatchEvent(new KeyboardEvent('keydown',{key:'a',ctrlKey:true,bubbles:true})), 'ok'`);
    await sleep(250);
    const fullSelect = await evaluate(send, `(function(){
      var s = document.getElementById('selection');
      var root = document.getElementById('capture-root');
      return JSON.stringify({
        w: Math.round(parseFloat(s.style.width)),
        h: Math.round(parseFloat(s.style.height)),
        rootW: root.clientWidth, rootH: root.clientHeight
      });
    })()`);
    const fu = JSON.parse(fullSelect);
    check('画布上 Ctrl+A 仍然选中全屏（预期保留）', Math.abs(fu.w - fu.rootW) <= 2 && Math.abs(fu.h - fu.rootH) <= 2, fullSelect);

    const separated = await evaluate(send, `(() => {
      document.querySelector('[data-tool="text"]').click();
      openInlineTextEditor({x:metrics.width-220,y:metrics.height-48});
      const box = id => document.querySelector(id).getBoundingClientRect();
      const clear = () => ['#text-editor','#text-editor > div'].every(selector => {
        const r=box(selector);
        return r.top>=0 && r.bottom<=innerHeight && r.right<=innerWidth &&
          ['#tool-options','#tool-dock'].every(bar=>r.bottom<=box(bar).top || r.top>=box(bar).bottom);
      });
      const rects = () => ['#text-editor','#text-editor > div','#tool-dock','#tool-options'].map(s=>{const r=box(s);return [r.left,r.top,r.right,r.bottom]});
      const before=rects(),initial=clear();
      textInput.value='底部输入文字。'.repeat(100);
      textInput.dispatchEvent(new Event('input'));
      const ok=JSON.stringify({initial,after:clear(),hidden:magnifier.hidden,before,rects:rects(),width:innerWidth,height:innerHeight});
      document.getElementById('text-cancel').click();
      return ok;
    })()`);
    const layout = JSON.parse(separated);
    check('底部文字、确认按钮、样式栏和截图工具栏互不遮挡', layout.initial && layout.after && layout.hidden, separated);

    // 打开文字编辑器并聚焦输入框，按 Ctrl+A 应当只全选文字
    await evaluate(send, `(function(){
      var ed = document.getElementById('text-editor');
      ed.hidden = false;
      var ta = document.getElementById('text-input');
      ta.value = '这是一段已经输入的文字';
      ta.focus();
      ta.setSelectionRange(0, 0);
    })(), 'ok'`);
    await sleep(200);
    const beforeCtrlA = await evaluate(send, `(function(){
      var s = document.getElementById('selection');
      return JSON.stringify({ w: Math.round(parseFloat(s.style.width)), h: Math.round(parseFloat(s.style.height)) });
    })()`);

    // 在 textarea 上派发 Ctrl+A（target 就是 textarea）
    await evaluate(send, `(function(){
      var ta = document.getElementById('text-input');
      ta.dispatchEvent(new KeyboardEvent('keydown',{key:'a',ctrlKey:true,bubbles:true}));
    })(), 'ok'`);
    await sleep(250);
    const afterCtrlA = await evaluate(send, `(function(){
      var s = document.getElementById('selection');
      var ta = document.getElementById('text-input');
      return JSON.stringify({
        w: Math.round(parseFloat(s.style.width)),
        h: Math.round(parseFloat(s.style.height)),
        textValue: ta.value,
        selStart: ta.selectionStart,
        selEnd: ta.selectionEnd
      });
    })()`);
    const bc = JSON.parse(beforeCtrlA), ac = JSON.parse(afterCtrlA);
    check('文本框内 Ctrl+A 不改变画布选区（不再跳成全屏）', ac.w === bc.w && ac.h === bc.h,
      'before=' + beforeCtrlA + ' after=' + afterCtrlA);
    check('文本框内 Ctrl+A 不清空已输入文字', ac.textValue === '这是一段已经输入的文字', afterCtrlA);

    console.log('\n== OCR 结果面板「查看原图」==');

    // 关掉文字编辑器，用真实拖拽重新建立一个选区。
    // 已有选区时 mode 是 annotate，直接拖会画笔画一笔而不是重选，
    // 所以先切回「选择区域」工具——这正是用户会做的动作。
    await evaluate(send, `(function(){
      document.getElementById('text-editor').hidden = true;
      document.querySelector('[data-tool="select"]').click();
      var root = document.getElementById('capture-root');
      root.dispatchEvent(new PointerEvent('pointerdown', {button:0, clientX:120, clientY:90, bubbles:true, pointerId:2}));
      root.dispatchEvent(new PointerEvent('pointermove', {clientX:420, clientY:290, bubbles:true, pointerId:2}));
      root.dispatchEvent(new PointerEvent('pointerup', {clientX:420, clientY:290, bubbles:true, pointerId:2}));
    })(), 'ok'`);
    await sleep(350);
    const selNow = await evaluate(send, `(function(){
      var s = document.getElementById('selection');
      return JSON.stringify({
        hidden: s.hidden,
        w: Math.round(parseFloat(s.style.width)),
        h: Math.round(parseFloat(s.style.height))
      });
    })()`);
    const sn = JSON.parse(selNow);
    check('重新建立 300x200 选区', sn.hidden === false && sn.w === 300 && sn.h === 200, selNow);

    const scanFeedback = await evaluate(send, `(async () => {
      const previous = window.suira.ocr;
      const tool = document.querySelector('[data-action="ocr"]');
      const scanning = () => tool.ariaBusy === 'true' && !!tool.querySelector('.icon-scanning');
      let complete;
      try {
        window.suira.ocr = {redactBoxes:()=>new Promise(resolve=>{complete=resolve;})};
        const pending=startOverlayLiveText();
        if (!scanning() || !complete) return false;
        if (getComputedStyle(actionToast, '::before').display !== 'none') return false;
        const sweep = selectionEl.querySelector('.ocr-sweep');
        if (!sweep || getComputedStyle(sweep).pointerEvents !== 'none') return false;
        clearOverlayLive();
        if (scanning() || selectionEl.classList.contains('is-ocr-scanning')) return false;
        complete({ok:true,boxes:[]});
        await pending;
        return !scanning() && !overlayLive.active;
      } finally { window.suira.ocr = previous; }
    })()`);
    check('选区识别仅在请求期间显示扫描图标，取消后旧结果不再更新', scanFeedback === true, scanFeedback);
    // 直接调用 OCR：走真实 startOcr → capture.finish
    await evaluate(send, `document.querySelector('[data-action="ocr"]').click(), 'ok'`);
    await sleep(600);
    const ocrPanel = await evaluate(send, `JSON.stringify({
      hidden: document.getElementById('ocr-result').hidden,
      text: document.getElementById('ocr-result-text').value,
      hasOriginal: !!document.getElementById('ocr-result-original'),
      actions: Array.from(document.querySelectorAll('.ocr-result-actions button')).map(function(b){return b.textContent.trim();})
    })`);
    check('OCR 结果面板打开并填入文字', JSON.parse(ocrPanel).hidden === false, ocrPanel);
    check('识别完成后清除忙碌状态和扫描图标',await evaluate(send,`!document.querySelector('[data-action="ocr"][aria-busy], .icon-scanning, .is-ocr-scanning')`));
    check('OCR 结果面板有「查看原图」按钮', JSON.parse(ocrPanel).hasOriginal === true, ocrPanel);

    // 点「查看原图」
    await evaluate(send, `document.getElementById('ocr-result-original').click(), 'ok'`);
    await sleep(400);
    const originalViewer = await evaluate(send, `(function(){
      var v = document.getElementById('original-viewer');
      var img = document.getElementById('original-image');
      return JSON.stringify({
        hidden: v.hidden,
        srcPrefix: (img.src || '').slice(0, 22),
        srcLength: (img.src || '').length,
        naturalW: img.naturalWidth,
        naturalH: img.naturalHeight
      });
    })()`);
    const ov = JSON.parse(originalViewer);
    check('点击查看原图后原图层显示', ov.hidden === false, originalViewer);
    check('原图层渲染出真实图片数据', ov.srcPrefix.startsWith('data:image/png') && ov.srcLength > 500, originalViewer);
    check('原图尺寸等于选区（未被全屏放大）', ov.naturalW === 300 && ov.naturalH === 200, originalViewer);

    // 留存截图作为证据
    try {
      const shot = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      const outDir = TMP;
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, '16-overlay-original.png'), Buffer.from(shot.data, 'base64'));
      console.log('  已保存临时回归截图: ' + path.join(outDir, '16-overlay-original.png'));
    } catch (e) {
      console.log('  （截图跳过：' + e.message + '）');
    }

    // 关闭原图层
    await evaluate(send, `document.getElementById('original-close').click(), 'ok'`);
    await sleep(200);
    const closed = await evaluate(send, `JSON.stringify({ hidden: document.getElementById('original-viewer').hidden })`);
    check('原图层可关闭并回到 OCR 结果', JSON.parse(closed).hidden === true, closed);

    console.log('\n== 截图翻译入口、输出与窄选区 ==');
    const translated = await evaluate(send, `(async()=>{
      const pause=()=>new Promise(r=>setTimeout(r,80));
      document.getElementById('ocr-result-close').click();document.activeElement.blur();
      const originalFinish=window.suira.capture.finish;
      window.suira.capture.finish=async p=>({ok:true,item:{id:'image-en'},output:{text:'Hello world'}});
      try {
        document.dispatchEvent(new KeyboardEvent('keydown',{key:'y',bubbles:true,cancelable:true}));await pause();
        const y=window.__translated?.text==='Hello world'&&window.__translated?.target==='zh'&&document.getElementById('ocr-translation-text').value==='译文：Hello world';
        const narrow=document.querySelector('.ocr-result-columns'),labels=[...narrow.children];
        const stacked=labels[1].getBoundingClientRect().top>labels[0].getBoundingClientRect().bottom;
        document.getElementById('ocr-translation-copy').click();await pause();
        const copied=window.__added?.text==='译文：Hello world'&&window.__added?.source==='translate';
        document.getElementById('ocr-translation-paste').click();await pause();
        const pasted=window.__committed?.itemId==='txt2'&&window.__committed?.intent==='return-and-paste';
        document.getElementById('ocr-result-close').click();window.__translated=null;
        document.querySelector('[data-action="translate"]').click();await pause();
        const clicked=window.__translated?.text==='Hello world';
        state.selection.w=650;layoutOcrResult();
        const wide=labels[0].getBoundingClientRect().top===labels[1].getBoundingClientRect().top&&labels[1].getBoundingClientRect().left>labels[0].getBoundingClientRect().left;
        const noOverflow=ocrResult.scrollWidth<=ocrResult.clientWidth&&ocrResult.getBoundingClientRect().right<=innerWidth;
        window.__configured=false;document.getElementById('ocr-result-translate').click();await pause();
        const unconfigured=document.getElementById('ocr-status').textContent==='请先在设置中下载离线翻译包'&&!document.getElementById('ocr-configure').hidden&&ocrText.value==='Hello world'&&!document.getElementById('ocr-result-copy').disabled&&document.getElementById('ocr-translation-copy').disabled;
        document.getElementById('ocr-result-copy').click();await pause();const sourceCopy=window.__added?.text==='Hello world';
        window.__configured=true;ocrText.value='中文原文';ocrText.dispatchEvent(new Event('input'));document.getElementById('ocr-result-translate').click();await pause();
        const chineseTarget=window.__translated?.target==='en'&&document.getElementById('ocr-languages').textContent==='自动 → 英文';
        const run=window.suira.translate.run;
        let finishOld;window.suira.translate.run=p=>p.text==='old'?new Promise(r=>{finishOld=r;}):run(p);
        ocrText.value='old';ocrText.dispatchEvent(new Event('input'));startTranslate();await pause();
        ocrText.value='new';ocrText.dispatchEvent(new Event('input'));await startTranslate();finishOld({ok:true,text:'stale'});await pause();
        const staleIgnored=translationText.value==='译文：new';
        document.getElementById('ocr-result-close').click();
        state.intentAutoDone=false;applyIntent('translate');autoAdvanceForIntent();await pause();
        const intent=window.__translated?.text==='Hello world';
        let finishClosed;window.suira.translate.run=()=>new Promise(r=>{finishClosed=r;});startTranslate();await pause();closeOcrResult();finishClosed({ok:true,text:'closed'});await pause();
        const closedSafe=translationText.value==='';window.suira.translate.run=run;
        return {y,stacked,copied,pasted,clicked,wide,noOverflow,unconfigured,sourceCopy,chineseTarget,staleIgnored,intent,closedSafe};
      } finally { window.suira.capture.finish=originalFinish;window.__configured=true;state.selection.w=300;state.intent='';state.intentAutoDone=false;closeOcrResult(); }
    })()`);
    for(const [name,passed] of Object.entries(translated))check('截图翻译 '+name,passed,JSON.stringify(translated));

    console.log('\n== 马赛克 / 标注仍能真的画出来（去掉 getImageData 热点后）==');

    const privacyTools = await evaluate(send, `(async () => {
      const click = selector => document.querySelector(selector).click();
      const visible = selector => document.querySelector(selector).getClientRects().length > 0;
      const closed = () => !visible('#privacy-filter-btn') && !visible('#privacy-blur-btn') &&
        !visible('#privacy-redact-bar') && privacyFilterBtn.getAttribute('aria-expanded') === 'false';
      click('.tool-button[data-tool="mosaic"]');
      const group = document.querySelector('#tool-variants .mosaic-modes');
      const grouped = group?.querySelector('[data-variant="mosaic"]') &&
        !!group.querySelector('[data-variant="mosaicBrush"]') && !group.querySelector('[data-variant="blur"]') &&
        visible('#tool-variants [data-variant="blur"]') && visible('#privacy-filter-btn');
      click('[data-variant="mosaicBrush"]');
      click('#privacy-filter-btn');
      const opened = visible('#privacy-filter-btn') && visible('#privacy-redact-bar');
      click('[data-variant="blur"]');
      const blur = closed() && visible('#tool-widths') && state.tool === 'blur';
      click('[data-variant="mosaic"]');
      click('#privacy-filter-btn');
      click('.tool-button[data-tool="select"]');
      const select = closed();
      click('.tool-button[data-tool="mosaic"]');
      const oldOcr = window.suira.ocr;
      const oldName = privacyRedactCats.name;
      privacyRedactCats.name = false;
      window.suira.ocr = { redactBoxes: async () => ({ok:true, matches:[{category:'name',label:'姓名',x:0.1,y:0.1,w:0.2,h:0.1}]}) };
      try {
        const scan = runPrivacyAutoBlur();
        click('.tool-button[data-tool="pen"]');
        await scan;
      } finally {
        window.suira.ocr = oldOcr;
        privacyRedactCats.name = oldName;
        privacyScanCache = null;
      }
      const pen = closed() && visible('#tool-widths') && actionToast.textContent.includes('马赛克');
      click('#tool-more');
      const badges = [...toolMenu.querySelectorAll('.capture-pro')].map(el => el.getBoundingClientRect());
      const keys = [...toolMenu.querySelectorAll('kbd')].map(el => el.getBoundingClientRect());
      const aligned = badges.length === 2 && badges[0].width > 0 && badges[0].left === badges[1].left &&
        keys.length > 1 && keys.every(k => k.right === keys[0].right && k.left > badges[0].right);
      click('#tool-more');
      return { grouped, opened, blur, select, pen, aligned };
    })()`);
    check('框选与涂抹共用马赛克分组，模糊独立', privacyTools.grouped);
    check('涂抹模式可打开脱敏项', privacyTools.opened);
    check('模糊仅保留强度与模式切换', privacyTools.blur);
    check('切回选区时收起脱敏项', privacyTools.select);
    check('切到画笔后筛选按钮不占位，扫描返回也不重开脱敏项', privacyTools.pen);
    check('更多菜单的 Pro 和快捷键各自对齐', privacyTools.aligned);

    const annotationPixels = () => evaluate(send, `(function(){
      var c = document.getElementById('annotation-canvas');
      var data = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      var count = 0;
      for (var i = 3; i < data.length; i += 16) { if (data[i]) count += 1; }
      return count;
    })()`);

    // 马赛克现在用预计算调色板取色，拖动路径不再 getImageData
    await evaluate(send, `(function(){
      document.querySelector('[data-tool="mosaic"]').click();
      var root = document.getElementById('capture-root');
      root.dispatchEvent(new PointerEvent('pointerdown', {button:0, clientX:150, clientY:130, bubbles:true, pointerId:31}));
      root.dispatchEvent(new PointerEvent('pointermove', {clientX:260, clientY:220, bubbles:true, pointerId:31}));
      root.dispatchEvent(new PointerEvent('pointerup', {clientX:260, clientY:220, bubbles:true, pointerId:31}));
    })(), 'ok'`);
    await sleep(250);
    const mosaicPixels = await annotationPixels();
    check('马赛克拖动后标注画布有像素（调色板取色路径可用）', mosaicPixels > 0, 'pixels=' + mosaicPixels);
    await evaluate(send, `document.querySelector('[data-action="undo"]').click(), 'ok'`);
    await sleep(150);
    const afterUndo = await annotationPixels();
    check('撤销马赛克后标注画布清空', afterUndo === 0, 'pixels=' + afterUndo);

    // 矩形标注（普通 canvas 绘制路径）
    await evaluate(send, `(function(){
      document.querySelector('[data-tool="rect"]').click();
      var root = document.getElementById('capture-root');
      root.dispatchEvent(new PointerEvent('pointerdown', {button:0, clientX:140, clientY:120, bubbles:true, pointerId:32}));
      root.dispatchEvent(new PointerEvent('pointermove', {clientX:260, clientY:220, bubbles:true, pointerId:32}));
      root.dispatchEvent(new PointerEvent('pointerup', {clientX:260, clientY:220, bubbles:true, pointerId:32}));
    })(), 'ok'`);
    await sleep(200);
    const rectPixels = await annotationPixels();
    check('矩形标注画到 annotation canvas 上', rectPixels > 0, 'pixels=' + rectPixels);

    console.log('\n== 工具栏按钮都真的绑定了行为 ==');
    // 复现过的缺陷：选择器只匹配 .tool-button，而「识」与「完成」是别的类，
    // 点击完全没反应
    const bindings = await evaluate(send, `(function(){
      var dock = document.getElementById('tool-dock');
      var all = Array.from(dock.querySelectorAll('[data-action]'));
      return JSON.stringify({
        total: all.length,
        classes: all.map(function(b){ return b.className + '|' + b.dataset.action; })
      });
    })()`);
    const bd = JSON.parse(bindings);
    const buttonsWithAction = ['undo', 'redo', 'lock-size', 'reselect', 'cancel', 'pin', 'shelf', 'save', 'ocr', 'translate', 'copy', 'long', 'fold', 'expand', 'qr', 'watermark'];
    check('工具栏带 data-action 的按钮数量完整', bd.total === buttonsWithAction.length, bindings);
    const wired = bd.classes.map((c) => String(c).split('|')[1]);
    for (const action of buttonsWithAction) {
      check('按钮 ' + action + ' 已绑定', wired.includes(action), JSON.stringify(wired));
    }

    const lockCheck=await evaluate(send,`(() => {
      const button=document.querySelector('[data-action="lock-size"]');
      button.click();
      const active=button.getAttribute('aria-pressed')==='true' && document.getElementById('size-badge').textContent.includes('已锁定');
      button.click();
      return active && button.getAttribute('aria-pressed')==='false';
    })()`);
    check('锁定并解锁选区尺寸',lockCheck===true,String(lockCheck));
    const phase1Overlay = await evaluate(send, `(() => {
      const dock = document.getElementById('tool-dock');
      const capsules = dock.querySelectorAll('.tool-capsule');
      const options = document.getElementById('tool-options');
      const colorPop = document.getElementById('color-popover');
      const grid = document.querySelector('.selection-grid');
      const sizeEl = document.getElementById('size-badge');
      const completeBtn = dock.querySelector('.complete-button');
      const redoBtn = dock.querySelector('[data-action="redo"]');
      const undoBtn = dock.querySelector('[data-action="undo"]');
      return {
        singleCapsule: capsules.length === 1,
        colorInsideOptions: options.contains(colorPop),
        gridHiddenWhenIdle: !document.getElementById('capture-root').classList.contains('is-selection-adjusting') && parseFloat(getComputedStyle(grid).opacity) === 0,
        sizeTabular: getComputedStyle(sizeEl).fontVariantNumeric.includes('tabular-nums'),
        completeLabeled: completeBtn && completeBtn.textContent.trim().includes('复制截图'),
        undoEnabledAfterRect: undoBtn && undoBtn.disabled === false,
        redoDisabledBeforeUndo: redoBtn && redoBtn.disabled === true
      };
    })()`);
    for (const [k, ok] of Object.entries(phase1Overlay)) check('一阶段覆盖层 ' + k, ok, JSON.stringify(phase1Overlay));

    console.log('\n== 工具栏全部键位与输入保护 ==');
    const keyboardTools=await evaluate(send, `(async()=>{
      document.getElementById('ocr-result-close').click();document.getElementById('original-close').click();
      const press=(key,extra={})=>document.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true,...extra}));
      const expected={a:'select',p:'pen',r:'rect',l:'arrow',t:'text',m:'mosaic',n:'steps'};
      const tools={};for(const [key,tool] of Object.entries(expected)){press(key);tools[key]=document.getElementById('capture-root').dataset.tool===tool;}
      press('c');const colorsOpened=!document.getElementById('tool-options').hidden&&!document.getElementById('color-popover').hidden;press('3');
      const colorPicked=!document.getElementById('tool-options').classList.contains('is-color-picking')&&state.color===themePaint('drawing-blue')&&document.querySelector('#color-popover [data-color="drawing-blue"]').classList.contains('is-active');
      const actions={};for(const [key,action] of [['s','save'],['q','pin'],['Enter','copy'],['o','ocr']]){
        window.__finish=null;press(key);await new Promise(r=>setTimeout(r,60));actions[key]=window.__finish?.action===action;
        if(key==='o')document.getElementById('ocr-result-close').click();
      }
      window.__finish=null;press('s',{ctrlKey:true});await new Promise(r=>setTimeout(r,60));const ctrlSave=window.__finish?.action==='save';
      window.__finish=null;press('c',{ctrlKey:true});await new Promise(r=>setTimeout(r,60));const ctrlCopy=window.__finish?.action==='copy';
      window.__finish=null;press('s',{repeat:true});await new Promise(r=>setTimeout(r,30));const repeatSafe=window.__finish===null;
      press('r');press('p',{isComposing:true});const imeSafe=document.getElementById('capture-root').dataset.tool==='rect';
      const ta=document.getElementById('ocr-result-text');ta.focus();ta.dispatchEvent(new KeyboardEvent('keydown',{key:'p',bubbles:true,cancelable:true}));const typingSafe=document.getElementById('capture-root').dataset.tool==='rect';ta.blur();
      window.__canceled=false;press('Escape');const canceled=window.__canceled===true;
      const labels=[...document.querySelectorAll('#tool-dock [data-shortcut]')].every(button=>button.hasAttribute('aria-keyshortcuts')&&button.dataset.hint.includes('(')&&(!button.closest('.tool-capsule')||!button.querySelector('kbd,small')));
      return {tools,colorsOpened,colorPicked,actions,ctrlSave,ctrlCopy,repeatSafe,imeSafe,typingSafe,canceled,labels};
    })()`);
    for(const [key,passed] of Object.entries(keyboardTools.tools))check('按 '+key.toUpperCase()+' 切换对应工具',passed);
    for(const [key,passed] of Object.entries(keyboardTools.actions))check('按 '+key+' 执行对应工具栏动作',passed);
    for(const key of ['colorsOpened','colorPicked','ctrlSave','ctrlCopy','repeatSafe','imeSafe','typingSafe','canceled','labels'])check('键盘 '+key,keyboardTools[key]);
    await evaluate(send, `document.dispatchEvent(new KeyboardEvent('keydown',{key:'z',bubbles:true,cancelable:true})),true`);
    check('Z 撤销标注',await annotationPixels()===0);
    const redoStateAfterUndo = await evaluate(send, `document.querySelector('[data-action="redo"]').disabled === false`);
    check('撤销后重做按钮变为可用', redoStateAfterUndo);
    await evaluate(send, `document.querySelector('[data-action="redo"]').click(),true`);
    check('点击重做按钮恢复撤销的标注',await annotationPixels()>0);
    await evaluate(send, `document.dispatchEvent(new KeyboardEvent('keydown',{key:'z',bubbles:true,cancelable:true})),true`);
    await evaluate(send, `document.dispatchEvent(new KeyboardEvent('keydown',{key:'y',ctrlKey:true,bubbles:true,cancelable:true})),true`);
    check('Ctrl Y 恢复撤销的标注',await annotationPixels()>0);

    // 文字标注透明内联编辑、自动换行与直接拖拽 + 纯净色板无数字
    const textPolish = await evaluate(send, `(async()=>{
      const pause = () => new Promise(r => setTimeout(r, 60));
      const noDigits = [...document.querySelectorAll('#color-popover [data-color]')].every(b => b.textContent.trim() === '');
      document.querySelector('[data-tool="text"]').click();
      const rootEl = document.getElementById('capture-root');
      rootEl.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: 160, clientY: 140, bubbles: true, pointerId: 51 }));
      rootEl.dispatchEvent(new PointerEvent('pointerup', { clientX: 160, clientY: 140, bubbles: true, pointerId: 51 }));
      await pause();
      const ed = document.getElementById('text-editor');
      const transparentBg = getComputedStyle(ed).backgroundColor === 'rgba(0, 0, 0, 0)';
      const ta = document.getElementById('text-input');
      ta.focus();
      const singleFrame = getComputedStyle(ta).outlineStyle === 'none' && getComputedStyle(ta).borderTopWidth === '0px'
        && getComputedStyle(ed).borderTopStyle === 'dashed';
      const frameColor = getComputedStyle(ed).borderTopColor;
      ta.value = '这是一段自动换行测试文字用来验证宽边界换行和直接拖拽功能';
      document.getElementById('text-confirm').click();
      await pause();
      const item = state.annotations.filter(a => a.type === 'text').at(-1);
      const probe = document.createElement('canvas').getContext('2d');
      probe.strokeStyle = frameColor;
      const editingColor = probe.strokeStyle;
      probe.strokeStyle = themePaint('overlay-frame-edge');
      const expectedColor = probe.strokeStyle;
      let selectionColor;
      probe.strokeRect = () => { selectionColor = probe.strokeStyle; };
      drawSelectionIndicator(probe);
      const blueFrames = editingColor === expectedColor && selectionColor === expectedColor;
      const startX = item?.x, startY = item?.y;
      const hasMaxWidth = Number(item?.maxWidth) >= 120;
      // 仍在 text 工具下，直接按住已有文字并拖拽即可移动
      rootEl.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: startX + 12, clientY: startY + 10, bubbles: true, pointerId: 52 }));
      rootEl.dispatchEvent(new PointerEvent('pointermove', { clientX: startX + 52, clientY: startY + 35, bubbles: true, pointerId: 52 }));
      rootEl.dispatchEvent(new PointerEvent('pointerup', { clientX: startX + 52, clientY: startY + 35, bubbles: true, pointerId: 52 }));
      await pause();
      const moved = item && item.x > startX + 20 && item.y > startY + 15 && ed.hidden;
      // 输入法组合态 Enter 不提前关闭，直接点「完成」不漏文字草稿
      rootEl.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: 220, clientY: 160, bubbles: true, pointerId: 53 }));
      rootEl.dispatchEvent(new PointerEvent('pointerup', { clientX: 220, clientY: 160, bubbles: true, pointerId: 53 }));
      await pause();
      ta.value = 'DRAFT';
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
      await pause();
      const imeKeptOpen = !ed.hidden;
      window.__finish = null;
      document.querySelector('[data-action="copy"]').click();
      await pause();
      const draftCommittedOnFinish = ed.hidden && state.annotations.some(a => a.type === 'text' && a.text === 'DRAFT') && window.__finish?.action === 'copy';
      return { noDigits, singleFrame, blueFrames, transparentBg, hasMaxWidth, moved, imeKeptOpen, draftCommittedOnFinish };
    })()`);
    check('文字输入框与确认后的选中框均使用截图选区蓝色', textPolish.blueFrames);
    check('色板圆点去掉丑陋数字、T 文字工具透明内联自动换行、可直接拖拽、IME 安全且完成自动提交草稿',
      textPolish.singleFrame && textPolish.noDigits && textPolish.transparentBg && textPolish.hasMaxWidth && textPolish.moved && textPolish.imeKeptOpen && textPolish.draftCommittedOnFinish,
      JSON.stringify(textPolish));

    // 「完成」按钮（.complete-button）点击后应真的提交截图
    await evaluate(send, `(function(){
      document.getElementById('ocr-result-close').click();
      window.__finish = null;
      document.querySelector('[data-action="copy"]').click();
    })(), 'ok'`);
    await sleep(500);
    const doneClick = await evaluate(send, `JSON.stringify({
      finished: !!window.__finish,
      action: window.__finish && window.__finish.action
    })`);
    check('点「完成」真的提交截图（不再无反应）', JSON.parse(doneClick).finished === true, doneClick);
    check('「完成」提交的 action 是 copy', JSON.parse(doneClick).action === 'copy', doneClick);

    console.log('\n== 第二次 capture:shown：状态被彻底重置 ==');

    // 当前仍有选区 / 工具栏 / 标注，再触发一次唤起
    const second = await evaluate(send, `(function(){
      var c = document.getElementById('annotation-canvas');
      var beforeData = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      var beforePixels = 0;
      for (var i = 3; i < beforeData.length; i += 16) { if (beforeData[i]) beforePixels += 1; }
      window.__fireShown();
      var afterData = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      var afterPixels = 0;
      for (var j = 3; j < afterData.length; j += 16) { if (afterData[j]) afterPixels += 1; }
      return JSON.stringify({
        beforePixels: beforePixels,
        afterPixels: afterPixels,
        shownCount: window.__shownCount,
        dockHidden: document.getElementById('tool-dock').hidden,
        selectionHidden: document.getElementById('selection').hidden,
        loadingHidden: document.getElementById('loading-state').hidden,
        hintHidden: document.getElementById('capture-hint').classList.contains('is-hidden'),
        ocrHidden: document.getElementById('ocr-result').hidden,
        viewerHidden: document.getElementById('original-viewer').hidden,
        editorHidden: document.getElementById('text-editor').hidden
      });
    })()`);
    const sec = JSON.parse(second);
    check('第二次 shown 前确实有标注内容', sec.beforePixels > 0, second);
    check('第二次 shown 同步清空选区', sec.selectionHidden === true, second);
    check('第二次 shown 同步隐藏工具栏', sec.dockHidden === true, second);
    check('第二次 shown 同步清空标注画布', sec.afterPixels === 0, second);
    check('第二次 shown 显示 loading 并在途', sec.loadingHidden === false, second);
    check('第二次 shown 恢复顶部提示条', sec.hintHidden === false, second);
    check('第二次 shown 隐藏 OCR / 原图 / 文字编辑器',
      sec.ocrHidden === true && sec.viewerHidden === true && sec.editorHidden === true, second);
    check('shown 事件计数为 2', sec.shownCount === 2, second);

    const reloadedOk = await waitFor(send, `document.getElementById('loading-state').hidden === true`, 6000);
    check('第二次 shown 后新画面加载完成（loading 消失）', reloadedOk);
    const afterSecondLoad = await evaluate(send, `(function(){
      var c = document.getElementById('screen-canvas');
      var px = c.getContext('2d').getImageData(4, 4, 1, 1).data;
      return JSON.stringify({
        loadingHidden: document.getElementById('loading-state').hidden,
        dockHidden: document.getElementById('tool-dock').hidden,
        selectionHidden: document.getElementById('selection').hidden,
        pixel: [px[0], px[1], px[2], px[3]],
        shownAt: window.__lastCapturePerf.shownAt,
        imageReadyAt: window.__lastCapturePerf.imageReadyAt
      });
    })()`);
    const asl = JSON.parse(afterSecondLoad);
    check('第二次 shown 后新画面真的重绘到 screen canvas', asl.pixel[0] > 200 && asl.pixel[3] === 255, afterSecondLoad);
    check('第二次 shown 后仍是空白状态（无选区 / 无工具栏）',
      asl.selectionHidden === true && asl.dockHidden === true, afterSecondLoad);
    check('第二次 shown 的埋点已刷新', asl.shownAt > 0 && asl.imageReadyAt > 0, afterSecondLoad);

    const reselection = await evaluate(send, `(() => {
      selectWholeScreen();
      addAnnotation({type:'rect',x:50,y:50,w:40,h:40,color:state.color,width:4});
      window.__canceled = false;
      document.querySelector('[data-action="reselect"]').click();
      const cleared = !state.selection && state.annotations.length === 0 && toolDock.hidden && !window.__canceled;
      root.dispatchEvent(new PointerEvent('pointerdown',{button:0,clientX:70,clientY:90,bubbles:true}));
      root.dispatchEvent(new PointerEvent('pointerup',{button:0,clientX:240,clientY:220,bubbles:true}));
      const ready = state.selectionReady && state.selection.w === 170 && !toolDock.hidden;
      document.dispatchEvent(new KeyboardEvent('keydown',{key:'Delete',bubbles:true,cancelable:true}));
      return {cleared,ready,deleteCleared:!state.selection && !window.__canceled};
    })()`);
    check('重选清除旧选区和标注，可以在同一截图中重新画框', reselection.cleared && reselection.ready && reselection.deleteCleared, reselection);

    console.log('\n== 原始像素与分数 DPI 裁剪 ==');
    const fidelity=await evaluate(send, `(async()=>{
      const saved={image:state.image,raw:state.rawTiles,selection:state.selection,annotations:state.annotations};
      try {
        const source=document.createElement('canvas');source.width=1200;source.height=900;
        const c=source.getContext('2d');for(let x=0;x<1200;x++){c.fillStyle=x%2?'#fff':'#000';c.fillRect(x,0,1,900);}
        const image=await new Promise(r=>{const i=new Image();i.onload=()=>r(i);i.src=source.toDataURL('image/png');});
        state.image=image;state.rawTiles=[{x:0,y:0,width:800,height:600,image}];state.selection={x:10.25,y:7.5,w:83.5,h:52.25};state.annotations=[];
        const out=compositeSelection(),sx=Math.round(10.25*1.5),sy=Math.round(7.5*1.5);
        const actual=out.getContext('2d').getImageData(0,0,out.width,out.height).data,expected=c.getImageData(sx,sy,out.width,out.height).data;
        let differences=0;for(let i=0;i<actual.length;i++)if(actual[i]!==expected[i])differences++;
        state.annotations=[{type:'rect',x:15.25,y:12.5,w:20,h:20,color:'#ff0000',width:2}];
        const annotated=compositeSelection(),pixels=annotated.getContext('2d').getImageData(0,0,annotated.width,annotated.height).data;
        let red=0;for(let i=0;i<pixels.length;i+=4)if(pixels[i]>200&&pixels[i+1]<60&&pixels[i+2]<60)red++;
        return {width:out.width,height:out.height,differences,red};
      }finally{state.image=saved.image;state.rawTiles=saved.raw;state.selection=saved.selection;state.annotations=saved.annotations;}
    })()`);
    const fq=typeof fidelity==='string'?JSON.parse(fidelity):fidelity;
    check('150% DPI 分数选区逐像素保留源图',fq.differences===0,JSON.stringify(fq));
    check('像素坐标裁剪尺寸正确',fq.width===126&&fq.height===79,JSON.stringify(fq));
    check('高 DPI 标注仍正确绘制',fq.red>0,JSON.stringify(fq));

    console.log('\n== 截图加载避免重复解码与多屏重新编码 ==');
    const decoding = await evaluate(send, `(async()=>{
      const NativeImage=window.Image, originalGetData=window.suira.capture.getData;
      let decoded=0;
      window.Image=function(){decoded++;return new NativeImage();};
      const color=(value,scale=1)=>{const c=document.createElement('canvas');c.width=100*scale;c.height=80*scale;const ctx=c.getContext('2d');ctx.fillStyle=value;ctx.fillRect(0,0,c.width,c.height);return c.toDataURL();};
      const red=color('#ff0000'),blue=color('#0000ff',1.5);
      try {
        const single={dataUrl:red,size:{width:100,height:80},scaleFactor:1,rawTiles:[{x:0,y:0,width:100,height:80,tileIndex:0}]};
        window.suira.capture.getData=async()=>single;resetOverlay();await loadCapture(showSeq);
        const singleDecoded=decoded;decoded=0;
        const tiles=[red,blue].map((dataUrl,i)=>({x:i*150,y:0,width:150,height:120,dataUrl}));
        const rawTiles=tiles.map((_,i)=>({x:i*100,y:0,width:100,height:80,tileIndex:i}));
        window.suira.capture.getData=async()=>({tiles,tileSize:{width:300,height:120},bounds:{x:-100,y:0,width:200,height:80},size:{width:200,height:80},scaleFactor:1.5,rawTiles});
        resetOverlay();await loadCapture(showSeq);
        const composed=state.image instanceof HTMLCanvasElement;
        const pixels=state.image.getContext('2d');
        const crop=x=>{
          state.selection={x:x*metrics.width/200,y:metrics.height/4,w:metrics.width/10,h:metrics.height/4};
          return compositeSelection({withoutAnnotations:true});
        };
        const low=crop(10),high=crop(110),across=crop(90);
        state.selection=null;
        const seam=across.getContext('2d').getImageData(14,10,2,1).data;
        return {singleDecoded,multiDecoded:decoded,composed,left:[...pixels.getImageData(10,10,1,1).data],right:[...pixels.getImageData(160,10,1,1).data],
          dimensions:[low.width,low.height,high.width,high.height,across.width,across.height],seam:[...seam]};
      }finally{window.Image=NativeImage;window.suira.capture.getData=originalGetData;}
    })()`);
    check('单屏原图与裁剪共用一次解码',decoding.singleDecoded===1,JSON.stringify(decoding));
    check('双屏各解码一次，并直接使用合成画布',decoding.multiDecoded===2&&decoding.composed,JSON.stringify(decoding));
    check('多屏拼接保持左右屏原始颜色',decoding.left.join(',')==='255,0,0,255'&&decoding.right.join(',')==='0,0,255,255',JSON.stringify(decoding));
    check('混合 DPI 单屏裁剪保留各屏原始像素，跨屏裁剪边缘连续',decoding.dimensions.join(',')==='20,20,30,30,30,30'&&decoding.seam.join(',')==='255,0,0,255,0,0,255,255',JSON.stringify(decoding));
    // Exercise production geometry and the actual overlay compositor together.
    const { tileLayout, unionBounds } = require('../lib/display-geometry');
    for (const [size,scale] of [[1365,1.25],[1707,1.5]]) {
      const screens = [-1,0,1].map((n,id)=>({id,bounds:{x:n*size,y:0,width:size,height:8}}));
      const bounds = unionBounds(screens);
      const layout = tileLayout(screens,bounds,scale).map(t=>({...t,dataUrl:['red','lime','blue'][t.id]}));
      const solid = await evaluate(send,`(async()=>{
        const width=${Math.round(bounds.width*scale)};
        const canvas=await composeTiles(${JSON.stringify(layout)},width,${Math.round(bounds.height*scale)},async color=>{
          const image=document.createElement('canvas'); image.width=image.height=10;
          const ctx=image.getContext('2d');ctx.fillStyle=color;ctx.fillRect(0,0,10,10);return image;
        });
        const pixels=canvas.getContext('2d').getImageData(0,4,width,1).data;
        for(let x=0;x<width;x++) {
          const channel=x<${Math.round(size*scale)}?0:x<${Math.round(2*size*scale)}?1:2;
          if(pixels[4*x+3]!==255||pixels[4*x+channel]!==255)return false;
        }
        return true;
      })()`);
      check('负坐标三屏 '+scale+'x 合成逐像素无空列或错色',solid);
    }

    console.log('\n== 阶段 1：智能吸附、新标注工具、二次编辑与一键美化套壳 ==');
    const stage1 = await evaluate(send, `(async()=>{
      const pause=()=>new Promise(r=>setTimeout(r,60));
      const rootEl=document.getElementById('capture-root');
      // Reload clean capture with mock snapRects (window + child control)
      const origGetData=window.suira.capture.getData;
      window.suira.capture.getData=async()=>({
        ...(await origGetData()),
        snapRects:[{x:80,y:60,width:420,height:300,children:[{x:120,y:100,width:160,height:80}]}]
      });
      try {
        window.__fireShown();
        for(let i=0;i<60&&!document.getElementById('loading-state').hidden;i++)await pause();
        const snapEl = document.getElementById('snap-preview');
        const selEl = document.getElementById('selection');
        const softDimmed = () => !document.getElementById('shade')
          && rootEl.classList.contains('is-dimming')
          && rootEl.classList.contains('is-soft-dim')
          && [...rootEl.querySelectorAll('.dim')].every(el => getComputedStyle(el).display === 'block');
        const isHighContrastEdge = color => color && color !== 'rgb(255, 255, 255)' && color !== 'rgba(255, 255, 255, 0.96)';
        // 1. Smart snap hover -> hits child control first -> wheel cycles to parent window -> single click locks it
        rootEl.dispatchEvent(new PointerEvent('pointermove',{clientX:160,clientY:130,bubbles:true,pointerId:81}));
        await pause();
        const snapChild=!document.getElementById('snap-preview').hidden&&Math.round(parseFloat(document.getElementById('snap-preview').style.width))===160;
        const snapChildSoftDimmed = softDimmed() && getComputedStyle(snapEl).backgroundColor === 'rgba(0, 0, 0, 0)' && isHighContrastEdge(getComputedStyle(snapEl).borderTopColor);
        rootEl.dispatchEvent(new WheelEvent('wheel',{deltaY:120,bubbles:true,cancelable:true}));
        await pause();
        const snapWindow=Math.round(parseFloat(document.getElementById('snap-preview').style.width))===420;
        const snapWindowSoftDimmed = softDimmed() && getComputedStyle(snapEl).backgroundColor === 'rgba(0, 0, 0, 0)';
        rootEl.dispatchEvent(new PointerEvent('pointerdown',{button:0,clientX:160,clientY:130,bubbles:true,pointerId:81}));
        rootEl.dispatchEvent(new PointerEvent('pointermove',{clientX:240,clientY:200,bubbles:true,pointerId:81}));
        rootEl.dispatchEvent(new PointerEvent('pointermove',{clientX:161,clientY:130,bubbles:true,pointerId:81}));
        rootEl.dispatchEvent(new PointerEvent('pointerup',{button:0,clientX:161,clientY:130,bubbles:true,pointerId:81}));
        await pause();
        const dragBackNoSnap=!state.selection&&!state.selectionReady;

        // Now real hover -> wheel -> single click locks parent window
        rootEl.dispatchEvent(new PointerEvent('pointermove',{clientX:160,clientY:130,bubbles:true,pointerId:81}));
        await pause();
        rootEl.dispatchEvent(new WheelEvent('wheel',{deltaY:120,bubbles:true,cancelable:true}));
        await pause();
        rootEl.dispatchEvent(new PointerEvent('pointerdown',{button:0,clientX:160,clientY:130,bubbles:true,pointerId:81}));
        rootEl.dispatchEvent(new PointerEvent('pointerup',{button:0,clientX:161,clientY:130,bubbles:true,pointerId:81}));
        await pause();
        const snapClicked=state.selectionReady&&state.selection.w===420&&state.selection.h===300&&document.getElementById('snap-preview').hidden;
        const snapClickedSoftDimmed = softDimmed() && isHighContrastEdge(getComputedStyle(selEl).borderTopColor);

        // 2. New annotation tools: highlighter (H), ellipse (E), blur (B), spotlight (K)
        const press=(k,extra={})=>document.dispatchEvent(new KeyboardEvent('keydown',{key:k,bubbles:true,cancelable:true,...extra}));
        const drag=(x1,y1,x2,y2,id)=>{
          rootEl.dispatchEvent(new PointerEvent('pointerdown',{button:0,clientX:x1,clientY:y1,bubbles:true,pointerId:id}));
          rootEl.dispatchEvent(new PointerEvent('pointermove',{clientX:x2,clientY:y2,bubbles:true,pointerId:id}));
          rootEl.dispatchEvent(new PointerEvent('pointerup',{clientX:x2,clientY:y2,bubbles:true,pointerId:id}));
        };
        press('h'); drag(100,100,200,100,82);
        press('e'); drag(120,140,220,210,83);
        press('b'); drag(240,100,340,160,84);
        press('k'); drag(250,180,380,280,85);
        await pause();
        const newTypes=state.annotations.map(a=>a.type);
        const toolsCreated=['highlighter','ellipse','blur','spotlight'].every(t=>newTypes.includes(t));

        // 3. Secondary editing: draw a rect (auto-selected with handles), resize via se handle right away, then move via top border, recolor, Delete only selected, Ctrl+Z restores
        press('r'); drag(100,230,200,300,86);
        await pause();
        const rectItem=state.annotations.find(a=>a.type==='rect');
        const origW=rectItem.w;
        // Drag se handle (200,300) -> (224,316) directly in rect mode without switching tools
        rootEl.dispatchEvent(new PointerEvent('pointerdown',{button:0,clientX:200,clientY:300,bubbles:true,pointerId:85}));
        rootEl.dispatchEvent(new PointerEvent('pointermove',{clientX:224,clientY:316,bubbles:true,pointerId:85}));
        rootEl.dispatchEvent(new PointerEvent('pointerup',{clientX:224,clientY:316,bubbles:true,pointerId:85}));
        await pause();
        const resizedByHandle=state.selectedAnnotationId===rectItem.id&&Math.round(rectItem.w-origW)===24&&Math.round(rectItem.h-70)===16;
        const countBeforeDrag=state.annotations.length;
        drag(162,273,178,282,95);
        await pause();
        const movedFromInside=rectItem.x===116 && rectItem.y===239 && state.annotations.length===countBeforeDrag;
        drag(178,282,162,273,96);
        await pause();
        const origX=rectItem.x;
        press('a');
        // Click & drag on rect top border away from mid-edge resize handle (y=230, x=125)
        rootEl.dispatchEvent(new PointerEvent('pointerdown',{button:0,clientX:125,clientY:230,bubbles:true,pointerId:87}));
        rootEl.dispatchEvent(new PointerEvent('pointermove',{clientX:155,clientY:250,bubbles:true,pointerId:87}));
        rootEl.dispatchEvent(new PointerEvent('pointerup',{clientX:155,clientY:250,bubbles:true,pointerId:87}));
        await pause();
        const selectedAndMoved=state.selectedAnnotationId===rectItem.id&&Math.round(rectItem.x-origX)===30;
        // 1px micro-move + Ctrl+Z must undo the 1px move, NOT delete the rect
        const xBeforeMicro=rectItem.x;
        rootEl.dispatchEvent(new PointerEvent('pointerdown',{button:0,clientX:155,clientY:250,bubbles:true,pointerId:87}));
        rootEl.dispatchEvent(new PointerEvent('pointermove',{clientX:156,clientY:250,bubbles:true,pointerId:87}));
        rootEl.dispatchEvent(new PointerEvent('pointerup',{clientX:156,clientY:250,bubbles:true,pointerId:87}));
        await pause();
        press('z',{ctrlKey:true});
        await pause();
        const rectAfterMicroUndo=state.annotations.find(a=>a.id===rectItem.id);
        const microMoveUndoKeepsRect=Boolean(rectAfterMicroUndo)&&Math.round(rectAfterMicroUndo.x-xBeforeMicro)===0;
        // Recolor selected annotation
        setColor('drawing-green');
        const recolored=rectAfterMicroUndo.color===themePaint('drawing-green');
        const countBeforeDel=state.annotations.length;
        press('Delete');
        const deletedOnlyOne=state.annotations.length===countBeforeDel-1&&state.selectionReady===true&&state.selectedAnnotationId===null;
        press('z',{ctrlKey:true});
        const undoRestored=state.annotations.length===countBeforeDel;

        // 4. Double-click text annotation to edit in place
        press('t');
        rootEl.dispatchEvent(new PointerEvent('pointerdown',{button:0,clientX:130,clientY:110,bubbles:true,pointerId:88}));
        document.getElementById('text-input').value='初版文字';
        document.getElementById('text-confirm').click();
        await pause();
        rootEl.dispatchEvent(new MouseEvent('dblclick',{clientX:140,clientY:118,bubbles:true}));
        await pause();
        const textOpened=!document.getElementById('text-editor').hidden&&document.getElementById('text-input').value==='初版文字';
        document.getElementById('text-input').value='改后文字';
        document.getElementById('text-confirm').click();
        await pause();
        const textEdited=state.annotations.some(a=>a.type==='text'&&a.text==='改后文字');

        // 5. Beautify frame (F opens popover, enable adds padding + chrome to export, withoutAnnotations stays raw 420x300)
        press('f');
        await pause();
        const beautifyOpened=!document.getElementById('beautify-popover').hidden;
        document.getElementById('beautify-enabled').click();
        document.getElementById('beautify-chrome').click();
        await pause();
        const framed=compositeSelection();
        const raw=compositeSelection({withoutAnnotations:true});
        const beautifySized=framed.width===420+96&&framed.height===300+96+32&&raw.width===420&&raw.height===300;
        framed.width=framed.height=0;raw.width=raw.height=0;
        press('Escape');
        const beautifyClosed=document.getElementById('beautify-popover').hidden;

        return {snapChild,snapChildSoftDimmed,snapWindow,snapWindowSoftDimmed,dragBackNoSnap,snapClicked,snapClickedSoftDimmed,
          toolsCreated,resizedByHandle,movedFromInside,selectedAndMoved,microMoveUndoKeepsRect,recolored,deletedOnlyOne,undoRestored,textOpened,textEdited,beautifyOpened,beautifySized,beautifyClosed};
      } finally { window.suira.capture.getData=origGetData; }
    })()`);
    for (const [k, ok] of Object.entries(stage1)) check('阶段 1 ' + k, ok, JSON.stringify(stage1));

    console.log('\n== 精简工具栏与新增标注 ==');
    const compactTools = await evaluate(send, `(async () => {
      clearSelection();
      setSelection({x:420,y:230,w:300,h:270},false); state.selectionReady=true; renderSelection();
      state.beautify.enabled=false;
      const sendPointer=(type,x,y,shiftKey=false)=>root.dispatchEvent(new PointerEvent(type,{clientX:x,clientY:y,button:0,bubbles:true,shiftKey}));
      const drag=(x1,y1,x2,y2)=>{sendPointer('pointerdown',x1,y1);sendPointer('pointermove',x2,y2,true);sendPointer('pointerup',x2,y2,true);};
      const click=selector=>document.querySelector(selector).click();
      const inViewport=el=>{const r=el.getBoundingClientRect();return r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight;};
      click('[data-tool="rect"]'); click('[data-variant="ellipse"]'); click('[data-style="filled"]'); drag(440,260,485,278);
      const ellipse=state.annotations.at(-1);
      const circle=ellipse.w===ellipse.h&&OverlayTools.hitTestSingle(ellipse,{x:460,y:280});
      // Unfilled ellipse interior drag, shape group conversion & arrow secondary edit + midpoint rotate (cleaned up after)
      const savedBeforeShapeTest = state.annotations.slice();
      state.selectedAnnotationId = null;
      click('[data-style="filled"]');
      click('[data-variant="ellipse"]'); drag(520,250,620,330);
      const unfilledEllipse = state.annotations.at(-1);
      const ellipseInteriorHit = unfilledEllipse?.type === 'ellipse' && OverlayTools.hitTestSingle(unfilledEllipse, { x: 570, y: 290 });
      click('[data-variant="star"]');
      const convertedToStar = unfilledEllipse?.type === 'star';
      click('[data-tool="arrow"]'); drag(520,360,640,360);
      const arrowItem = state.annotations.at(-1);
      const arrowHasRotateHandle = Boolean(OverlayTools.annotationHandles(arrowItem).find(h => h.id === 'rotate'));
      root.dispatchEvent(new PointerEvent('pointerdown',{clientX:640,clientY:360,button:0,buttons:1,pointerId:31,bubbles:true}));
      root.dispatchEvent(new PointerEvent('pointermove',{clientX:640,clientY:320,button:0,buttons:1,pointerId:31,bubbles:true}));
      flushPointerNow();
      root.dispatchEvent(new PointerEvent('pointerup',{clientX:640,clientY:320,button:0,buttons:0,pointerId:31,bubbles:true}));
      const arrowEndpointEdited = Math.round(arrowItem.to.y) === 320;
      const midNow = OverlayTools.annotationHandles(arrowItem).find(h => h.id === 'rotate');
      const lenBeforeRot = Math.hypot(arrowItem.to.x - arrowItem.from.x, arrowItem.to.y - arrowItem.from.y);
      root.dispatchEvent(new PointerEvent('pointerdown',{clientX:midNow.x,clientY:midNow.y,button:0,buttons:1,pointerId:32,bubbles:true}));
      root.dispatchEvent(new PointerEvent('pointermove',{clientX:midNow.x,clientY:midNow.y+40,button:0,buttons:1,pointerId:32,bubbles:true}));
      flushPointerNow();
      root.dispatchEvent(new PointerEvent('pointerup',{clientX:midNow.x,clientY:midNow.y+40,button:0,buttons:0,pointerId:32,bubbles:true}));
      const lenAfterRot = Math.hypot(arrowItem.to.x - arrowItem.from.x, arrowItem.to.y - arrowItem.from.y);
      const arrowRotated = Math.abs(lenAfterRot - lenBeforeRot) < 1.5 && Math.abs(arrowItem.to.x - arrowItem.from.x) < 2 && arrowItem.to.y > arrowItem.from.y;
      state.annotations = savedBeforeShapeTest;
      state.selectedAnnotationId = null;
      renderAnnotations();
      const propertyBar=Math.abs(toolDock.getBoundingClientRect().top-toolOptions.getBoundingClientRect().bottom-6)<1&&inViewport(toolOptions);
      click('[data-tool="line"]'); click('[data-style="dashed"]'); drag(505,260,560,302);
      const line=state.annotations.at(-1);
      const dashedLine=line.dashed&&Math.abs((line.to.x-line.from.x)-(line.to.y-line.from.y))<0.01;
      click('[data-tool="highlighter"]'); drag(590,320,686,359);
      const highlight=state.annotations.at(-1);
      const horizontalHighlight=highlight.points.length===2&&highlight.points.every(point=>point.y===320);
      click('[data-tool="sticker"]');
      const stickerPanel=stickerGrid.children.length===20&&inViewport(stickerGrid)
        && (stickerGrid.getBoundingClientRect().bottom <= toolOptions.getBoundingClientRect().top ||
          stickerGrid.getBoundingClientRect().top >= toolOptions.getBoundingClientRect().bottom);
      click('#sticker-grid button:nth-child(6)'); sendPointer('pointerdown',470,395);
      const sticker=state.annotations.at(-1);
      root.dispatchEvent(new WheelEvent('wheel',{clientX:470,clientY:395,deltaY:-120,bubbles:true,cancelable:true}));
      const scaled=sticker.size>40;
      undo(); const undoScale=state.annotations.at(-1).size===40;
      redo(); const redoScale=state.annotations.at(-1).size>40;
      click('#tool-more');
      const menuFits=!toolMenu.hidden&&inViewport(toolMenu);
      toolMenu.querySelector('button').focus();
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}));
      const menuKeys=document.activeElement.dataset.action==='watermark';
      click('[data-action="watermark"]');
      const field=document.querySelector('#watermark-text');
      const before=dataUrlOfSelection();
      field.value='内部评审';field.dispatchEvent(new Event('input',{bubbles:true}));
      const withWatermark=dataUrlOfSelection();
      const watermark=state.watermark.enabled&&before!==withWatermark&&inViewport(watermarkPanel);
      const png=compositeSelection();
      const raw=compositeSelection({withoutAnnotations:true});
      const pix=(canvas,x,y)=>[...canvas.getContext('2d').getImageData(x,y,1,1).data].join(',');
      const exportPixels=pix(png,40,50)!==pix(raw,40,50)&&pix(png,205,90)!==pix(raw,205,90);
      click('#tool-more'); click('[data-action="fold"]');
      const folded=state.folded&&toolOptions.hidden&&document.querySelector('[data-tool="pen"]').getClientRects().length===0;
      click('[data-action="expand"]');
      const expanded=!state.folded&&document.querySelector('[data-tool="pen"]').getClientRects().length>0;
      click('#tool-more'); document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
      const menuDismissed=toolMenu.hidden&&document.activeElement===moreButton;
      click('[data-mark="tile"]');
      click('[data-mark-style="gradient"]');
      click('[data-mark-tone="rainbow"]');
      click('[data-mark-font="kai"]');
      click('#watermark-auto');
      const persisted=window.__mark?.auto && window.__mark.layout==='tile' && window.__mark.style==='gradient' &&
        window.__mark.color==='rainbow' && window.__mark.font==='kai' && window.__mark.text===field.value;
      state.watermark.enabled=false;
      // 回归验证：已有高光（Spotlight）标注后拖拽画箭头期间，高光压暗层不得消失
      state.annotations=[]; renderAnnotations();
      click('[data-tool="spotlight"]'); drag(500,260,640,360);
      click('[data-tool="arrow"]');
      root.dispatchEvent(new PointerEvent('pointerdown',{clientX:430,clientY:400,button:0,buttons:1,pointerId:9,bubbles:true}));
      root.dispatchEvent(new PointerEvent('pointermove',{clientX:560,clientY:300,button:0,buttons:1,pointerId:9,bubbles:true}));
      renderAnnotationsWithPreview({ ...state.drawing });
      const spotDragAlpha = annotationCanvas.getContext('2d').getImageData(Math.round(440*(metrics.dpr||1)),Math.round(230*(metrics.dpr||1)),1,1).data[3];
      root.dispatchEvent(new PointerEvent('pointerup',{clientX:560,clientY:300,button:0,buttons:0,pointerId:9,bubbles:true}));
      const spotlightPersistsDuringArrow = spotDragAlpha > 80;
      state.annotations=[]; renderAnnotations();
      const source=compositeSelection({withoutAnnotations:true});
      const at=(canvas,x,y)=>pix(canvas,Math.round(x*canvas.width/300),Math.round(y*canvas.height/270));
      click('[data-tool="pen"]'); drag(460,320,660,320);
      const drawn=compositeSelection();
      click('[data-tool="eraser"]'); drag(540,280,540,360);
      const erased=compositeSelection();
      const partialErase=at(drawn,120,90)!==at(source,120,90) &&
        at(erased,120,90)===at(source,120,90) && at(erased,60,90)===at(drawn,60,90);
      undo();
      const restoreStroke=at(compositeSelection(),120,90)===at(drawn,120,90);
      redo();
      const restoreErase=at(compositeSelection(),120,90)===at(source,120,90);
      click('[data-tool="mosaic"]'); click('[data-variant="mosaicBrush"]'); drag(465,380,660,380);
      const freeMask=state.annotations.at(-1)?.type==='mosaicBrush' && state.annotations.at(-1).points.length>1;
      const alpha=(x,y)=>annotationCtx.getImageData(x,y,1,1).data[3];
      const beforeMask=alpha(540,380)>0;
      click('[data-tool="eraser"]'); drag(540,370,540,390);
      const maskErased=beforeMask && alpha(540,380)===0 && alpha(500,380)>0;
      click('[data-tool="highlighter"]');drag(465,410,660,410);
      click('[data-tool="eraser"]');drag(540,400,540,420);
      const inkErased=alpha(540,410)===0 && alpha(500,410)>0;
      click('[data-tool="spotlight"]');drag(465,435,545,465);
      const directHighlight=state.annotations.at(-1)?.type==='spotlight';
      state.payload.capturePro=false;
      click('#tool-more');click('[data-action="watermark"]');
      window.__freePreview=true;
      const previewOpen=!watermarkPanel.hidden;
      field.value='免费预览';field.dispatchEvent(new Event('input',{bubbles:true}));
      await finish('copy');
      const gate=document.querySelector('#pro-export-gate');
      const gated=!gate.hidden && window.__finish?.proFeatures?.watermark &&
        document.querySelector('#pro-gate-title').textContent.includes('水印');
      click('#pro-gate-strip');
      // Removing Pro effects starts a second export. Finish its async mock before the next drawing.
      await new Promise(resolve=>setTimeout(resolve,0));
      const exportUnlocked=!toolDock.hasAttribute('aria-busy');
      const freeGate=previewOpen && gated && exportUnlocked && gate.hidden && !state.watermark.enabled &&
        window.__finish?.action==='copy' && window.__finish?.proFeatures?.watermark===false;
      window.__freePreview=false;
      click('[data-tool="rect"]'); drag(440,242,665,466);
      const box = state.annotations.at(-1);
      const originalBox = JSON.stringify(box);
      click('[data-tool="arrow"]'); drag(470,300,536,360);
      click('[data-tool="line"]'); drag(565,340,617,398);
      const nestedLines=JSON.stringify(box)===originalBox && state.annotations.at(-2).type==='arrow' && state.annotations.at(-1).type==='line';
      click('[data-tool="text"]'); sendPointer('pointerdown',465,265);
      textInput.value='测试文字';
      click('[data-style="backdrop"]');click('[data-style="bold"]');click('[data-width="6"]');
      const liveStyle=textEditor.classList.contains('with-backdrop') && textInput.style.fontWeight==='400' && getComputedStyle(textInput).fontSize==='24px';
      click('#text-confirm');
      const textItem=state.annotations.at(-1);
      const committedStyle=textItem.backdrop && !textItem.bold && textItem.width===6;
      click('[data-style="bold"]');click('[data-style="backdrop"]');
      const postStyle=textItem.bold && !textItem.backdrop;
      return {nestedLines,liveStyle,committedStyle,postStyle,maskErased,inkErased,persisted,spotlightPersistsDuringArrow,partialErase,restoreStroke,restoreErase,freeMask,directHighlight,freeGate,circle,ellipseInteriorHit,convertedToStar,arrowHasRotateHandle,arrowEndpointEdited,arrowRotated,propertyBar,dashedLine,horizontalHighlight,stickerPanel,scaled,undoScale,redoScale,menuFits,menuKeys,watermark,exportPixels,folded,expanded,menuDismissed};
    })()`);
    for (const [name, ok] of Object.entries(compactTools)) check(name, ok);

    console.log('\n== 隐藏即释放：capture:release 归还画面与画布后备缓冲 ==');
    const releaseResult = await evaluate(send, `(function(){
      window.__fireRelease();
      var sc = document.getElementById('screen-canvas');
      var ac = document.getElementById('annotation-canvas');
      var oi = document.getElementById('original-image');
      return JSON.stringify({
        released: window.__overlayReleased === true,
        releaseCount: window.__releaseCount,
        screen: [sc.width, sc.height],
        annotation: [ac.width, ac.height],
        originalSrc: oi ? (oi.getAttribute('src') || '') : ''
      });
    })()`);
    const rel = JSON.parse(releaseResult);
    check('收到 release 后释放标记置位且只触发一次', rel.released === true && rel.releaseCount === 1, releaseResult);
    check('screen canvas 后备缓冲真正释放（width/height = 0）', rel.screen[0] === 0 && rel.screen[1] === 0, releaseResult);
    check('annotation canvas 后备缓冲真正释放', rel.annotation[0] === 0 && rel.annotation[1] === 0, releaseResult);
    check('OCR「查看原图」的 data URL 已清空', rel.originalSrc === '', releaseResult);

    console.log('\n== 源码层性能约束（静态）==');
    check('主画布 getContext 不再传 willReadFrequently',
      !/screenCanvas\.getContext\('2d',\s*\{\s*willReadFrequently/.test(overlaySource), '主画布仍有软件 canvas');
    check('主画布不再用 getImageData 读回（screenCtx.getImageData 已移除）',
      !/screenCtx\.getImageData/.test(overlaySource));
    check('拖动路径不再逐帧 root.getBoundingClientRect（只剩 refreshMetrics 一处）',
      (overlaySource.match(/root\.getBoundingClientRect/g) || []).length === 1);
    check('拖动路径不再逐帧读 root.clientWidth / root.clientHeight',
      !/root\.clientWidth|root\.clientHeight/.test(overlaySource));
    check('工具栏尺寸只测量一次（toolDock.offsetWidth 仅 measureDock 一处）',
      (overlaySource.match(/toolDock\.offsetWidth/g) || []).length === 1);

    console.log('\n========== ' + pass + ' 通过 / ' + fail + ' 失败 ==========');
  } finally {
    await session.close();
    try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }); } catch {}
  }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('FAIL ' + e.message); process.exit(1); });
