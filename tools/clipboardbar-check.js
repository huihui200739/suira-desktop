'use strict';
/*
 * 剪贴板历史条渲染层检查。
 *
 * 分两段：
 * 1. 静态约束：文件齐备、不引用网络资源、不 require 模块、不用 eval、
 *    JS 引用的 DOM ID 都存在、中文文案、quickpanel 同源设计令牌、
 *    大预览卡片、轨道横向滚动且隐藏滚动条、根元素裁掉溢出。
 * 2. 无头 Chrome 真实加载 src/clipboardbar.html，注入 mock 的 window.suira，
 *    在与主进程共用的宽幅视口里断言：空态、9 条数据渲染、图片缩略图、
 *    默认选中第一条、←/→/End 浏览、滚动位置、滚轮横向滚动、
 *    Enter 提交 payload 与成功后 hide、复制兜底与失败提示、Esc 关闭、
 *    onShown 重置、页面无整体滚动条 / 卡片不溢出。
 *
 * 用法：node tools/clipboardbar-check.js
 * 截图：写到系统临时目录（不污染仓库），路径在结尾打印。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { CLIPBOARD_SHELF_SIZE } = require('../lib/display-geometry');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-clipboardbar-'));
const SHOT_DIR = path.join(os.tmpdir(), 'suira-clipboardbar-shots');
fs.mkdirSync(SHOT_DIR, { recursive: true });
const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
];
const CHROME = CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate));

const LONG_TEXT = ('这是一段故意写得很长的剪贴板文本，用来验证摘要会被截断成前九十个字，卡片不会因为文字太长而把布局撑破。'
  + '它会重复几遍，确保总长度明显超过九十字，从而让「前 90 字摘要」这条约束真正被检查到。'
  + '第三遍继续补充内容，让超长文本在卡片里被可靠地截断。').repeat(2);
const THUMB = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let pass = 0, fail = 0;
function check(name, condition, detail) {
  if (condition) { console.log('  PASS  ' + name); pass++; }
  else { console.log('  FAIL  ' + name + (detail ? ' -> ' + detail : '')); fail++; }
}
function finish() {
  console.log('\n========== ' + pass + ' 通过 / ' + fail + ' 失败 ==========');
  process.exit(fail ? 1 : 0);
}

/* ------------------------------------------------------------------ *
 * 1. 静态约束
 * ------------------------------------------------------------------ */

console.log('\n== 文件与静态约束 ==');
const requiredFiles = ['src/clipboardbar.html', 'src/clipboardbar.css', 'src/clipboardbar.js', 'tools/clipboardbar-check.js'];
const missingFiles = requiredFiles.filter((file) => !fs.existsSync(path.join(ROOT, file)));
check('剪贴板历史条相关文件齐备', missingFiles.length === 0, '缺失: ' + missingFiles.join(', '));

const barHtml = fs.readFileSync(path.join(ROOT, 'src', 'clipboardbar.html'), 'utf8');
const barCss = fs.readFileSync(path.join(ROOT, 'src', 'clipboardbar.css'), 'utf8');
const barJs = fs.readFileSync(path.join(ROOT, 'src', 'clipboardbar.js'), 'utf8');

check('HTML 引用 clipboardbar.css', barHtml.includes('href="clipboardbar.css"'));
check('HTML 引用 clipboardbar.js', barHtml.includes('src="clipboardbar.js"'));

const remoteRefs = [barHtml, barCss, barJs].filter((text) => /https?:\/\//i.test(text));
check('页面不引用任何网络资源', remoteRefs.length === 0, remoteRefs.length ? '出现网络地址' : '');
const networkApis = barJs.match(/\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource/);
check('渲染层不使用网络 API', !networkApis, networkApis ? '出现: ' + networkApis[0] : '');
check('渲染层不 require 模块', !/\brequire\s*\(/.test(barJs));
check('渲染层不用 eval / new Function', !/\beval\s*\(|new\s+Function\s*\(/.test(barJs));

const htmlIds = new Set([...barHtml.matchAll(/id="([^"]+)"/g)].map((match) => match[1]));
const jsIds = new Set([...barJs.matchAll(/\$\('#([A-Za-z0-9_-]+)'\)/g)].map((match) => match[1]));
const missingIds = [...jsIds].filter((id) => !htmlIds.has(id));
check('clipboardbar.js 引用的 ID 都存在于 HTML', missingIds.length === 0, '缺失: ' + missingIds.join(', '));

check('界面文案为中文（标题 / 快捷键提示）',
  ['剪贴板历史', '更多操作（Ctrl+K）', '置顶剪贴板'].every((text) => (barHtml + barJs).includes(text)));
check('空态文案符合规格', (barHtml + barJs).includes('还没有剪贴板记录，复制一段文字或一张图再试'));
check('渲染层带 API 不可用提示', barJs.includes('剪贴板历史暂不可用'));
check('渲染层明确提交当前窗口粘贴意图', barJs.includes("intent: 'paste-current'"));
check('渲染层订阅 onShown 与 content.onChanged', barJs.includes('onShown') && barJs.includes('onChanged'));
check('渲染层过滤不可见时的内容刷新', barJs.includes('state.visible'));

const themeCss = fs.readFileSync(path.join(ROOT, 'src', 'theme.css'), 'utf8');
check('HTML 引用共享主题层 theme.css', barHtml.includes('href="theme.css"'));
check('剪贴板复用悬浮板玻璃样式并显示玻璃层', barHtml.includes('href="liquid-glass.css"') && barHtml.includes('src="liquid-glass.js"') && !/\.bar\s*>\s*\.glass-scene\s*\{[^}]*display\s*:\s*none/i.test(barCss));

const tokens = [
  /--slate-12:\s*#1c2024/i,
  /--blue-9:\s*#0090ff/i,
  /--violet-9:\s*#6e56cf/i,
  /--text-1:\s*12px/,
  /Segoe UI/,
  /--radius-panel:\s*12px/,
  /--gap:\s*var\(--space-2\)/,
  /--space-2:\s*8px/
];
check('设计令牌集中在 theme.css（与浮引岛 / 动作面板同一套）', tokens.every((pattern) => pattern.test(themeCss)));
check('剪贴板条不写死色值（只消费令牌）', !/#[0-9a-f]{6}\b/i.test(barCss.replace(/rgba?\([^)]*\)/g, '')),
  (barCss.match(/#[0-9a-f]{6}\b/i) || [''])[0]);
check('卡片为宽幅预览，并跟随轨道高度', /width:\s*220px/.test(barCss) && /height:\s*100%/.test(barCss));
check('轨道横向滚动 / 隐藏滚动条',
  /\.bar-track\s*\{[^}]*overflow-x:\s*auto/.test(barCss)
  && barCss.includes('scrollbar-width: none')
  && barCss.includes('::-webkit-scrollbar'));
check('空态居中且截断', barCss.includes('.bar-empty') && barCss.includes('text-overflow: ellipsis'));
check('根元素裁掉溢出', /\.bar\s*\{[^}]*overflow:\s*hidden/.test(barCss) && /html, body \{[^}]*overflow:\s*hidden/.test(barCss));

if (!CHROME) {
  console.log('\n跳过无头 Chrome 检查：未找到 Chrome/Edge');
  finish();
}

/* ------------------------------------------------------------------ *
 * 2. 无头 Chrome fixture
 * ------------------------------------------------------------------ */

const MOCK = `
(function(){
  var params = new URLSearchParams(location.search);
  var scenario = params.get('scenario') || 'main';
  if (scenario === 'offline') return;
  var LONG_TEXT = __LONG_TEXT__;
  var THUMB = __THUMB__;
  var now = Date.now();
  function mk(id, kind, title, text, filePath, thumbnail, appName, ageMs){
    return {
      id: id, kind: kind, title: title || '', text: text || '', filePath: filePath || '',
      thumbnail: thumbnail || '', source: { appName: appName || '', type: kind }, createdAt: now - ageMs
    };
  }
  var ALL = [
    mk('img-1', 'image', '屏幕截图 1', '', 'C:/demo/shot-1.png', THUMB, '微信', 2 * 60000),
    mk('img-2', 'image', '屏幕截图 2', '', 'C:/demo/shot-2.png', THUMB, '飞书', 12 * 60000),
    mk('img-3', 'image', '屏幕截图 3', '', 'C:/demo/shot-3.png', THUMB, '', 3 * 3600000),
    mk('text-1', 'text', '', '下午三点的产品评审改到四点半，会议室换到 3F 望江。', '', '', 'Chrome', 5 * 60000),
    mk('text-2', 'text', '', LONG_TEXT, '', '', '记事本', 26 * 3600000),
    mk('text-3', 'text', '', '复制一段普通文字，用来验证文字卡片的摘要显示。', '', '', '', 8 * 60000),
    mk('files-1', 'files', '季度报告.pdf', 'C:/demo/report.pdf\\nC:/demo/summary.pdf', 'C:/demo/report.pdf', '', '资源管理器', 40 * 60000),
    mk('link-1', 'link', '示例网页', 'https://example.com/project', '', '', '', 2 * 3600000),
    mk('files-2', 'files', '素材包.zip', 'C:/demo/assets.zip', 'C:/demo/assets.zip', '', '', 2 * 86400000)
  ];

  ALL[0].meta = { width: 3158, height: 1974, byteSize: 695296 };
  ALL[6].meta = { paths: ['C:/demo/report.pdf', 'C:/demo/summary.pdf'] };
  var calls = window.__calls = { list: 0, commit: [], hide: 0 };
  window.__commitResult = { ok: true, copied: true, pasted: true };
  var shownCallbacks = [];
  var changedCallbacks = [];
  function clone(value){ return JSON.parse(JSON.stringify(value)); }

  window.suira = window.suira || {};
  window.suira.imageEditor = { open: function(options){ calls.edit=options;return Promise.resolve(window.__editFail?{ok:false,error:'原图已被移动'}:{ok:true}); } };
  window.suira.content = {
    setTags: async function(id,tags) {
      const record = ALL.find(row => row.id === id);
      if (!record) return { ok:false };
      record.tags = tags;
      return {ok:true,tags};
    },
    addText: async function(payload) { calls.editedText = payload.text; return {ok:true}; },
    get: function(id){return Promise.resolve(clone(ALL.find(function(record){ return record.id===id; })||null));},
    togglePin: function(id){
      if(window.__pinThrow) return Promise.reject(new Error('写入失败'));
      var item = ALL.find(function(record){ return record.id === id; });
      if(!item) return Promise.resolve({ok:false});
      item.pinned = !item.pinned;
      return Promise.resolve({ok:true,pinned:item.pinned});
    },
    list: function(options){
      if (options?.thumbnailsOnly) {
        for(const row of ALL) if(options.thumbnailIds.includes(row.id)) row.thumbnail=THUMB;
        setTimeout(()=>window.__fireChanged(),10);
        return Promise.resolve([]);
      }
      calls.list += 1;
      calls.lastListOptions = clone(options || {});
      if (scenario === 'error') return Promise.reject(new Error('主进程内容库读取失败'));
      if (scenario === 'empty') return Promise.resolve([]);
      if (window.__listThrow) return Promise.reject(new Error('暂时离线'));
      if (window.__listDelay) return new Promise(resolve => setTimeout(()=>resolve(clone(ALL)),window.__listDelay));
      return Promise.resolve(clone(ALL));
    },
    onChanged: function(callback){
      if (typeof callback === 'function') changedCallbacks.push(callback);
      return function(){ changedCallbacks = changedCallbacks.filter(function(fn){ return fn !== callback; }); };
    }
  };
  window.suira.actions = {
    list: function(id){
      calls.actionLists = (calls.actionLists || []).concat(id);
      var image = id.startsWith('img');
      const copy = {id: 'output.copy', label: '复制', hint: ''};
      if (window.__manyActions) {
        return Promise.resolve(Array.from({length: 21}, (_, i) => ({id: i === 0 ? 'output.copy' : 'text.action-' + i, label: '动作 ' + (i + 1), hint: ''})));
      }
      return Promise.resolve(image ? [copy, {id: 'image.pin', label: '钉在桌面'}, {id: 'ocr.local', label: '提取文字'}] : [copy, {id: 'text.translate', label: '翻译'}, {id: 'text.pin', label: '钉在桌面'}]);
    },
    run: function(id, actionId){ calls.action = {id, actionId};return Promise.resolve({ok:true,message:'已完成'}); }
  };
  window.suira.returnTo = {
    commit: function(payload){
      calls.commit.push(clone(payload));
      if (window.__commitThrow) return Promise.reject(new Error('主进程没有响应'));
      const result = clone(window.__commitResult);
      if (result.ok && result.copied && payload.intent === 'paste-current') {
        result.keptOpen = Boolean(calls.shelfPinned || payload.keepOpen);
        if (!result.keptOpen) calls.hide += 1;
      }
      return Promise.resolve(result);
    }
  };
  window.suira.clipboardBar = {
    setPinned: function(pinned){ calls.shelfPinned=pinned; return Promise.resolve({ok:true,pinned}); },
    copyImages: function(ids){ calls.copyImages=clone(ids); return Promise.resolve({ok:true,count:ids.length}); },
    saveImage: function(id){ calls.saveImage=id; return Promise.resolve({ok:true}); },
    sourceIcons: function(names){ return Promise.resolve(Object.fromEntries(names.map(name=>[name,THUMB]))); },
    hide: function(){ calls.hide += 1; return Promise.resolve(); },
    onShown: function(callback){
      if (typeof callback === 'function') shownCallbacks.push(callback);
      return function(){ shownCallbacks = shownCallbacks.filter(function(fn){ return fn !== callback; }); };
    }
  };
  window.__fireShown = function(){
    shownCallbacks.forEach(function(callback){ try { callback({pinned: Boolean(calls.shelfPinned)}); } catch (error) {} });
  };
  window.__lateImages = function(){
    for(let i=0;i<25;i++) ALL.push(mk('late-'+i,'image','截图','','C:/demo/'+i+'.png','','随序',86400000+i));
    window.__fireChanged();
  };
  window.__addFirst = function(){ ALL.unshift(mk('added','text','新记录','新增内容','','','',0)); };
  window.__fireChanged = function(){
    changedCallbacks.forEach(function(callback){ try { callback(); } catch (error) {} });
  };
})();
`.replace('__LONG_TEXT__', JSON.stringify(LONG_TEXT)).replace('__THUMB__', JSON.stringify(THUMB));

const PROBE = `
(function(){
  var params = new URLSearchParams(location.search);
  var scenario = params.get('scenario') || 'main';
  // 截图时只加载页面，不跑交互探针
  if (params.get('probe') === '0') return;
  function sleep(ms){ return new Promise(function(resolve){ setTimeout(resolve, ms); }); }
  function key(name){
    document.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
  }
  function metrics(){
    var doc = document.documentElement;
    var body = document.body;
    var track = document.getElementById('bar-track');
    var cards = Array.prototype.slice.call(document.querySelectorAll('.bar-card'));
    var selected = cards.filter(function(card){ return card.classList.contains('is-selected'); })[0] || null;
    var trackRect = track ? track.getBoundingClientRect() : null;
    var selectedVisible = false;
    if (selected && trackRect) {
      var rect = selected.getBoundingClientRect();
      selectedVisible = rect.left >= trackRect.left - 1 && rect.right <= trackRect.right + 1;
    }
    var imgs = Array.prototype.slice.call(document.querySelectorAll('.card-thumb'));
    var snippets = Array.prototype.slice.call(document.querySelectorAll('.card-snippet')).map(function(el){ return el.textContent; });
    var selection = selected?.querySelector('.card-select');
    var notice = document.getElementById('bar-notice');
    var empty = document.getElementById('bar-empty');
    return {
      innerW: window.innerWidth,
      innerH: window.innerHeight,
      docScrollW: doc.scrollWidth,
      docClientW: doc.clientWidth,
      docScrollH: doc.scrollHeight,
      docClientH: doc.clientHeight,
      bodyScrollW: body.scrollWidth,
      bodyScrollH: body.scrollHeight,
      cardCount: cards.length,
      cardRects: cards.slice(0, 2).map(function(card){
        var rect = card.getBoundingClientRect();
        return { w: Math.round(rect.width), h: Math.round(rect.height) };
      }),
      selectedIndex: cards.indexOf(selected),
      selectedId: selected ? selected.getAttribute('data-id') : '',
      selectedVisible: selectedVisible,
      trackHidden: track ? track.hidden : null,
      trackScrollLeft: track ? Math.round(track.scrollLeft) : -1,
      trackScrollWidth: track ? track.scrollWidth : 0,
      trackClientWidth: track ? track.clientWidth : 0,
      trackOverflowX: track ? getComputedStyle(track).overflowX : '',
      trackOverflowY: track ? getComputedStyle(track).overflowY : '',
      trackScrollBehavior: track ? getComputedStyle(track).scrollBehavior : '',
      trackScrollbarH: track ? Math.max(0, track.offsetHeight - track.clientHeight) : -1,
      trackScrollbarW: track ? Math.max(0, track.offsetWidth - track.clientWidth) : -1,
      cardOverflow: cards.map(function(card){ return Math.max(0, card.scrollWidth - card.clientWidth); }),
      imageCount: imgs.length,
      imageSrcs: imgs.map(function(img){ return img.getAttribute('src'); }),
      snippetLengths: snippets.map(function(text){ return text.length; }),
      duplicateCaptions: document.querySelectorAll("[data-kind=image] .card-caption, [data-kind=text] .card-caption").length,
      sourceIcons: document.querySelectorAll(".card-source-icon img").length,
      fileCountTexts: Array.prototype.slice.call(document.querySelectorAll('.card-count')).map(function(el){ return el.textContent; }),
      emptyHidden: empty ? empty.hidden : null,
      emptyMode: empty ? empty.dataset.mode : '',
      emptyTitle: document.getElementById('bar-empty-title') ? document.getElementById('bar-empty-title').textContent : '',
      emptyHint: document.getElementById('bar-empty-hint') ? document.getElementById('bar-empty-hint').textContent : '',
      retryHidden: document.getElementById('bar-retry') ? document.getElementById('bar-retry').hidden : null,
      countText: document.getElementById('bar-count') ? document.getElementById('bar-count').textContent : '',
      selectionHidden: selection ? selection.hidden : null,
      selectionPressed: selection?.getAttribute('aria-pressed'),
      imageHint: cards[0]?.querySelector('.card-metadata')?.dataset.hint || cards[0]?.querySelector('.card-metadata')?.title,
      imageMetadata: cards[0]?.querySelector('.card-metadata')?.textContent || '',
      noticeHidden: notice ? notice.hidden : null,
      noticeText: notice ? notice.textContent : '',
      noticeError: notice ? notice.classList.contains('is-error') : null,
      calls: JSON.parse(JSON.stringify(window.__calls || {})),
      errors: (window.__errs || []).slice()
    };
  }
  async function main(){
    var output = { scenario: scenario };
    await sleep(350);
    output.initial = metrics();
    if (scenario === 'main') {
      const file = document.querySelector('[data-id="files-1"]');
      const badge = file.querySelector('.card-smart-badge');
      const label = file.querySelector('.card-type');
      output.fileBadge = badge?.textContent === '2 文件' &&
        getComputedStyle(badge).backgroundColor === getComputedStyle(label).backgroundColor &&
        getComputedStyle(badge).color === getComputedStyle(label).color;
      output.labelsAligned = ['files-1', 'text-1', 'link-1'].every(id => {
        const card = document.querySelector('[data-id="' + id + '"]');
        const tag = card.querySelector('.card-type').getBoundingClientRect();
        const body = card.querySelector('.card-visual').getBoundingClientRect();
        return tag.width > 0 && Math.abs(tag.left - body.left) < 1;
      });
    }

    if (scenario === 'empty' || scenario === 'offline' || scenario === 'layout') {
      output.final = metrics();
    } else if (scenario === 'error') {
      document.getElementById('bar-retry').click();
      await sleep(350);
      output.afterRetry = metrics();
    } else {
      key('ArrowRight');
      await sleep(650);
      output.afterRight = metrics();

      key('End');
      await sleep(750);
      output.afterEnd = metrics();

      if (window.__fireShown) {
        window.__fireShown();
        await sleep(550);
      }
      output.afterShown = metrics();

      var track = document.getElementById('bar-track');
      track.dispatchEvent(new WheelEvent('wheel', { deltaY: 240, bubbles: true, cancelable: true }));
      await sleep(750);
      output.afterWheel = metrics();

      key('Enter');
      await sleep(250);
      output.afterEnter = metrics();

      window.__commitResult = { ok: true, copied: true, pasted: false, message: '已复制，切回目标后粘贴' };
      key('Enter');
      await sleep(250);
      output.afterFallback = metrics();
      await sleep(2200);
      output.afterFallbackRestore = metrics();

      window.__commitResult = { ok: false, error: '复制失败：目标窗口已关闭' };
      key('Enter');
      await sleep(250);
      output.afterFailure = metrics();
      await sleep(2200);

      window.__commitThrow = true;
      window.__commitResult = { ok: true, copied: true, pasted: true };
      key('Enter');
      await sleep(250);
      output.afterThrow = metrics();
      window.__commitThrow = false;

      if (window.__fireChanged) {
        window.__fireChanged();
        await sleep(400);
      }
      output.afterChanged = metrics();

      key('Escape');
      await sleep(200);
      output.afterEsc = metrics();
    }

    window.__barResult = output;
    var pre = document.createElement('pre');
    pre.hidden = true;
    pre.textContent = 'B:' + JSON.stringify(output);
    document.body.appendChild(pre);
  }
  main().catch(function(error){
    window.__barResult = {
      scenario: scenario,
      fatal: String((error && error.stack) || error),
      errors: (window.__errs || []).slice()
    };
    var pre = document.createElement('pre');
    pre.hidden = true;
    pre.textContent = 'B:' + JSON.stringify(window.__barResult);
    document.body.appendChild(pre);
  });
})();
`;

function buildFixtures() {
  fs.mkdirSync(path.join(TMP,'components'),{recursive:true});
  for (const asset of ['components/search-excerpt.js','components/filename-format.js','ui-primitives.css']) {
    fs.copyFileSync(path.join(ROOT,'src',asset),path.join(TMP,asset));
  }
  fs.mkdirSync(path.join(TMP,'art'),{recursive:true});
  fs.mkdirSync(path.join(TMP,'vendor'),{recursive:true});
  for (const asset of ['icons.js','ui-motion.css','ui-motion.js','tool-art.css','tool-art.js', 'action-strip.js','action-strip.css','relay-surfaces.js','clipboard-color.js','vendor/suira-components.js']) fs.copyFileSync(path.join(ROOT,'src',asset),path.join(TMP,asset));
  fs.writeFileSync(path.join(TMP, '__bar_mock.js'), MOCK, 'utf8');
  fs.writeFileSync(path.join(TMP, '__bar_probe.js'), PROBE, 'utf8');
  fs.copyFileSync(path.join(ROOT, 'src', 'theme.css'), path.join(TMP, 'theme.css'));
  fs.copyFileSync(path.join(ROOT, 'src', 'liquid-glass.css'), path.join(TMP, 'liquid-glass.css'));
  fs.copyFileSync(path.join(ROOT, 'src', 'liquid-glass.js'), path.join(TMP, 'liquid-glass.js'));
  fs.copyFileSync(path.join(ROOT, 'src', 'clipboardbar.css'), path.join(TMP, 'clipboardbar.css'));
  fs.copyFileSync(path.join(ROOT, 'src', 'clipboardbar.js'), path.join(TMP, 'clipboardbar.js'));
  const page = barHtml
    .replace('<link rel="stylesheet" href="clipboardbar.css">',
      '<link rel="stylesheet" href="clipboardbar.css"><style>html,body{background:linear-gradient(135deg,#778aa3,#4c5b70)}</style>')
    .replace('<script src="clipboardbar.js"></script>', [
      '<script>window.__errs=[];window.addEventListener("error",function(e){window.__errs.push(String(e.message||e.error));});window.addEventListener("unhandledrejection",function(e){window.__errs.push("rejection: "+String((e.reason&&e.reason.message)||e.reason));});</script>',
      '<script src="__bar_mock.js"></script>',
      '<script src="clipboardbar.js"></script>',
      '<script src="__bar_probe.js"></script>'
    ].join('\n'));
  require('./browser-fixture').writeFixture(path.join(TMP, '__bar_check.html'), page);
}

const fileUrl = (target) => 'file:///' + path.resolve(target).replace(/\\/g, '/');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let runSequence = 0;

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let messageId = 0;
    const pending = new Map();
    ws.addEventListener('open', () => resolve({ ws, send }));
    ws.addEventListener('error', () => reject(new Error('WS error')));
    ws.addEventListener('message', (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.id && pending.has(message.id)) {
        const entry = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
        else entry.resolve(message.result);
      }
    });
    function send(method, params = {}) {
      return new Promise((resolveSend, rejectSend) => {
        const id = ++messageId;
        pending.set(id, { resolve: resolveSend, reject: rejectSend });
        ws.send(JSON.stringify({ id, method, params }));
        setTimeout(() => {
          if (!pending.has(id)) return;
          pending.delete(id);
          rejectSend(new Error('timeout ' + method));
        }, 15000);
      });
    }
  });
}

async function evaluate(send, expression) {
  const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'evaluate failed');
  return result.result ? result.result.value : undefined;
}

const { openPageSession } = require('./cdp-browser');
async function startChrome(profile) {
  return openPageSession({ profileDir: profile });
}

async function waitForResult(send, token, timeoutMs = 40000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const value = await evaluate(send, `(function(){
        if (location.search.indexOf(${JSON.stringify(token)}) < 0) return '';
        return window.__barResult ? JSON.stringify(window.__barResult) : '';
      })()`);
      if (value) return JSON.parse(value);
    } catch { /* 页面切换中 */ }
    await sleep(100);
  }
  throw new Error('等待页面探针超时：' + token);
}

async function runScenario(send, scenario, width = CLIPBOARD_SHELF_SIZE.width, height = CLIPBOARD_SHELF_SIZE.height, scaleFactor = 1) {
  runSequence += 1;
  const token = 'run-' + runSequence;
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scaleFactor, mobile: false });
  // 测试不依赖本机系统主题：显式指定浅色，否则深色系统上截出来的图会变样
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await send('Page.navigate', {
    url: fileUrl(path.join(TMP, '__bar_check.html')) + '?scenario=' + encodeURIComponent(scenario) + '&run=' + token
  });
  await sleep(250);
  return waitForResult(send, token);
}

async function capture(send, name) {
  const shot = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  const file = path.join(SHOT_DIR, name);
  fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
  return file;
}

function noOverflow(metrics) {
  return metrics.docScrollW <= metrics.docClientW
    && metrics.docScrollH <= metrics.docClientH
    && metrics.bodyScrollW <= metrics.innerW
    && metrics.bodyScrollH <= metrics.innerH;
}

async function runChecks(send) {
  console.log('\n== 空态（没有任何剪贴板记录）==');
  const empty = await runScenario(send, 'empty');
  const emptyView = empty.initial;
  check('视口使用主进程共用的宽幅尺寸', emptyView.innerW === CLIPBOARD_SHELF_SIZE.width && emptyView.innerH === CLIPBOARD_SHELF_SIZE.height,
    emptyView.innerW + '×' + emptyView.innerH);
  check('空态不渲染卡片', emptyView.cardCount === 0, 'cards=' + emptyView.cardCount);
  check('空态隐藏轨道、显示空态区', emptyView.trackHidden === true && emptyView.emptyHidden === false);
  check('空态文案符合规格', emptyView.emptyTitle === '还没有剪贴板记录，复制一段文字或一张图再试', emptyView.emptyTitle);
  check('空态不显示重试按钮', emptyView.retryHidden === true);
  check('空态无页面级滚动条 / 溢出', noOverflow(emptyView),
    JSON.stringify([emptyView.docScrollW, emptyView.docClientW, emptyView.docScrollH, emptyView.docClientH]));
  check('空态无脚本错误', emptyView.errors.length === 0, JSON.stringify(emptyView.errors));

  console.log('\n== 读取失败（content.list 拒绝）==');
  const errored = await runScenario(send, 'error');
  const errorView = errored.initial;
  check('读取失败显示可读错误', errorView.emptyMode === 'error' && errorView.emptyTitle === '暂时读不到剪贴板历史',
    errorView.emptyMode + ' / ' + errorView.emptyTitle);
  check('读取失败说明具体原因', errorView.emptyHint.includes('主进程内容库读取失败'), errorView.emptyHint);
  check('读取失败提供重试按钮', errorView.retryHidden === false);
  check('重试后仍保持可读错误（不白屏）', errored.afterRetry.emptyTitle === '暂时读不到剪贴板历史'
    && errored.afterRetry.emptyMode === 'error');
  check('读取失败无未捕获错误', errorView.errors.length === 0, JSON.stringify(errorView.errors));

  console.log('\n== API 不可用（没有 window.suira）==');
  const offline = await runScenario(send, 'offline');
  const offlineView = offline.initial;
  check('不可用时给出可读提示', offlineView.emptyMode === 'offline' && offlineView.emptyTitle === '剪贴板历史暂不可用',
    offlineView.emptyMode + ' / ' + offlineView.emptyTitle);
  check('不可用时不渲染假卡片', offlineView.cardCount === 0);
  check('不可用态无脚本错误', offlineView.errors.length === 0, JSON.stringify(offlineView.errors));

  console.log('\n== 9 条记录：渲染 / 选中 / 浏览 / 提交 ==');
  const main = await runScenario(send, 'main');
  const initial = main.initial;
  check('文件数量徽标与文件类型标签同色', main.fileBadge);
  check('文件、文字和链接标签与卡片内容左对齐', main.labelsAligned);
  check('渲染出 9 张卡片', initial.cardCount === 9, 'cards=' + initial.cardCount);
  check('有内容时隐藏空态、显示轨道', initial.emptyHidden === true && initial.trackHidden === false,
    'emptyHidden=' + initial.emptyHidden + ' trackHidden=' + initial.trackHidden);
  check('卡片宽 220 且有充足预览高度', initial.cardRects.every((rect) => rect.w === 220 && rect.h >= 170),
    JSON.stringify(initial.cardRects));
  check('3 张图片卡片都有 img 且 src 为 thumbnail', initial.imageCount === 3
    && initial.imageSrcs.length === 3 && initial.imageSrcs.every((src) => src === THUMB),
    JSON.stringify({ count: initial.imageCount }));
  check('files 卡片显示「N 个文件」', initial.fileCountTexts.length === 2
    && initial.fileCountTexts.includes('2 个文件') && initial.fileCountTexts.includes('1 个文件'),
    JSON.stringify(initial.fileCountTexts));
  check('文字卡片摘要不超过 180 字', initial.snippetLengths.length === 3
    && initial.snippetLengths.every((length) => length <= 180), JSON.stringify(initial.snippetLengths));
  check('图片与文字不重复显示标题', initial.duplicateCaptions===0);
  check('来源应用图标按需显示',initial.sourceIcons>0);
  check('超长文本被截断到 180 字', initial.snippetLengths.includes(180), JSON.stringify(initial.snippetLengths));
  check('默认选中第 1 条', initial.selectedIndex === 0 && initial.selectedId === 'img-1',
    initial.selectedIndex + ' / ' + initial.selectedId);
  check('当前卡片默认未勾选，原图信息正确', initial.selectionPressed === 'false' && initial.imageMetadata.includes('3158×1974') && initial.imageHint.includes('3158×1974 · 679 KB'), initial.imageMetadata);
  check('卡片内容不横向溢出', initial.cardOverflow.every((value) => value === 0),
    JSON.stringify(initial.cardOverflow));
  check('页面无整体滚动条 / 溢出', noOverflow(initial),
    JSON.stringify([initial.docScrollW, initial.docClientW, initial.docScrollH, initial.docClientH]));
  check('轨道可横向滚动', initial.trackOverflowX === 'auto' && initial.trackScrollWidth > initial.trackClientWidth,
    initial.trackScrollWidth + ' > ' + initial.trackClientWidth);
  check('轨道不显示滚动条', initial.trackScrollBehavior === 'auto'
    && initial.trackScrollbarH === 0 && initial.trackScrollbarW === 0,
    initial.trackScrollBehavior + ' / ' + initial.trackScrollbarH);

  const afterRight = main.afterRight;
  check('按 → 选中第 2 条', afterRight.selectedIndex === 1 && afterRight.selectedId === 'img-2',
    afterRight.selectedIndex + ' / ' + afterRight.selectedId);
  check('按 → 后 scrollIntoView 生效或滚动位置改变',
    afterRight.selectedVisible === true || afterRight.trackScrollLeft !== initial.trackScrollLeft,
    'visible=' + afterRight.selectedVisible + ' left=' + afterRight.trackScrollLeft);

  const afterEnd = main.afterEnd;
  check('按 End 选中最后一条', afterEnd.selectedIndex === 8 && afterEnd.selectedId === 'files-2',
    afterEnd.selectedIndex + ' / ' + afterEnd.selectedId);
  check('按 End 后轨道滚动到末尾方向', afterEnd.trackScrollLeft > 0, 'left=' + afterEnd.trackScrollLeft);

  const afterShown = main.afterShown;
  check('onShown 后重新拉取列表', afterShown.calls.list >= 2, 'list=' + afterShown.calls.list);
  check('onShown 后选中项重置为第 1 条', afterShown.selectedIndex === 0 && afterShown.selectedId === 'img-1',
    afterShown.selectedIndex + ' / ' + afterShown.selectedId);
  check('onShown 后轨道回到起点', afterShown.trackScrollLeft === 0, 'left=' + afterShown.trackScrollLeft);

  const afterWheel = main.afterWheel;
  check('滚轮 deltaY 改变 scrollLeft', afterWheel.trackScrollLeft > afterShown.trackScrollLeft,
    afterShown.trackScrollLeft + ' -> ' + afterWheel.trackScrollLeft);

  const afterEnter = main.afterEnter;
  const payload = afterEnter.calls.commit[0];
  check('Enter 调用 returnTo.commit 一次', afterEnter.calls.commit.length === 1, JSON.stringify(afterEnter.calls.commit));
  check('提交 payload 完全符合契约',
    payload && payload.itemId === afterShown.selectedId && payload.intent === 'paste-current'
    && JSON.stringify(Object.keys(payload).sort()) === JSON.stringify(['intent', 'itemId']),
    JSON.stringify(payload));
  check('直接粘回成功后调用 hide', afterEnter.calls.hide === 1, 'hide=' + afterEnter.calls.hide);
  check('直接粘回成功后不显示提示行', afterEnter.noticeHidden === true);

  const fallback = main.afterFallback;
  check('复制成功即收起，后续 Ctrl+V 使用所选历史', fallback.calls.hide === 2, 'hide=' + fallback.calls.hide);
  check('收起后不留下提示行', fallback.noticeHidden === true);
  check('复制兜底提示不是错误样式', fallback.noticeError === false);
  check('提示行 2 秒后恢复原来的选中项信息', main.afterFallbackRestore.noticeHidden === true
    && main.afterFallbackRestore.selectionHidden === false, JSON.stringify({
      noticeHidden: main.afterFallbackRestore.noticeHidden,
      selectionHidden: main.afterFallbackRestore.selectionHidden
    }));

  const failure = main.afterFailure;
  check('提交失败时提示 r.error', failure.noticeHidden === false
    && failure.noticeText === '复制失败：目标窗口已关闭' && failure.noticeError === true, failure.noticeText);

  const thrown = main.afterThrow;
  check('commit 抛异常时给出兜底提示', thrown.noticeHidden === false
    && thrown.noticeText.includes('复制失败') && thrown.noticeError === true, thrown.noticeText);
  check('异常兜底不关闭窗口', thrown.calls.hide === 2, 'hide=' + thrown.calls.hide);

  const changed = main.afterChanged;
  check('content.onChanged 后刷新（选中项保留）', changed.calls.list >= afterEnter.calls.list
    && changed.cardCount === 9, 'list=' + changed.calls.list + ' cards=' + changed.cardCount);

  const afterEsc = main.afterEsc;
  check('Esc 调用 hide', afterEsc.calls.hide === 3, 'hide=' + afterEsc.calls.hide);
  check('Esc 后提示行清理', afterEsc.noticeHidden === true);
  check('交互全过程无页面溢出', noOverflow(afterEsc));
  check('交互全过程无脚本错误', afterEsc.errors.length === 0, JSON.stringify(afterEsc.errors));

  console.log('\n== 720×310 窄屏布局 ==');
  const narrow = await runScenario(send, 'layout', 720, 310);
  const narrowView = narrow.initial;
  check('窄屏仍渲染 9 张卡片', narrowView.cardCount === 9, 'cards=' + narrowView.cardCount);
  check('窄屏保留卡片宽度与可读高度', narrowView.cardRects.every((rect) => rect.w === 220 && rect.h >= 144),
    JSON.stringify(narrowView.cardRects));
  check('窄屏无页面级滚动条 / 溢出', noOverflow(narrowView),
    JSON.stringify([narrowView.docScrollW, narrowView.docClientW, narrowView.docScrollH, narrowView.docClientH]));
  check('窄屏轨道仍可横向滚动', narrowView.trackOverflowX === 'auto'
    && narrowView.trackScrollWidth > narrowView.trackClientWidth,
    narrowView.trackScrollWidth + ' > ' + narrowView.trackClientWidth);
  check('窄屏顶部信息不溢出', narrowView.selectionPressed === 'false' && narrowView.cardOverflow.every((value) => value === 0));

  console.log('\n== 搜索、分类、收藏与输入焦点 ==');
  const editHistory=await evaluate(send, `(async()=>{
    window.__fireShown();await new Promise(r=>setTimeout(r,150));
    const button=document.querySelector('[data-id="img-1"] [data-card-action="edit"]');const shown=Boolean(button)&&getComputedStyle(button.closest('.card-actions')).opacity==='0';button.click();await new Promise(r=>setTimeout(r,60));
    const opened=window.__calls.edit?.itemId==='img-1';window.__editFail=true;button.click();await new Promise(r=>setTimeout(r,60));
    const error=document.getElementById('bar-notice').textContent.includes('原图已被移动');window.__editFail=false;
    const commits=window.__calls.commit.length;document.querySelector('.bar-card[data-id="img-2"] [data-card-action="edit"]').click();await new Promise(r=>setTimeout(r,60));
    const direct=window.__calls.edit.itemId==='img-2'&&window.__calls.commit.length===commits;
    const imageActions=[...document.querySelectorAll('[data-id="img-1"] .card-actions > button')];
    const compact=imageActions.map(b=>b.dataset.cardAction).join(',')==='preview,copy,edit,pin,favorite,more'
      && imageActions.every(b=>b.offsetWidth>=24 && b.offsetHeight>=24);
    imageActions.at(-1).click();
    document.querySelector('#bar-share [data-image-action=save]').click();await new Promise(r=>setTimeout(r,60));
    const saved=window.__calls.saveImage==='img-1';
    const pinButton=document.querySelector('[data-id="img-2"] [data-card-action=pin]');
    pinButton.click();
    await Promise.resolve();
    const pinIcon=pinButton.querySelector('svg');
    const pinMotion=pinIcon.getAnimations().find(a=>a.animationName==='icon-pin');
    const pinConfirmed=Boolean(pinMotion)===matchMedia('(prefers-reduced-motion:no-preference)').matches &&
      document.getElementById('bar-notice').textContent.includes('已钉在桌面');
    if(pinMotion) await pinMotion.finished;
    const pinSettled=!pinIcon.classList.contains('icon-pinned');
    const pinned=window.__calls.action?.id==='img-2' && window.__calls.action?.actionId==='image.pin';
    document.querySelector('[data-filter="text"]').click();await new Promise(r=>setTimeout(r,60));const textHidden=!document.querySelector('[data-card-action=crop], [data-card-action=pin], [data-card-action=save]');
    document.querySelector('[data-id="text-1"] [data-card-action=edit]').click();await new Promise(r=>setTimeout(r,60));
    const field=document.querySelector('.bar-text-editor');field.value='改好的文字';document.getElementById('bar-edit-save').click();await new Promise(r=>setTimeout(r,60));
    const textEdited=window.__calls.editedText==='改好的文字';
    document.querySelector('[data-filter="link"]').click();await new Promise(r=>setTimeout(r,60));
    document.querySelector('[data-id="link-1"] [data-card-action=open]').click();
    const linkOpened=window.__calls.action?.id==='link-1'&&window.__calls.action?.actionId==='output.open';
    document.querySelector('[data-filter="all"]').click();await new Promise(r=>setTimeout(r,60));
    document.querySelector('[data-id="img-2"] .card-select').click();
    const selectOnly=document.querySelector('[data-id="img-2"] .card-select').getAttribute('aria-pressed')==='true'&&window.__calls.commit.length===commits;
    const visibleMore=()=>[...document.querySelectorAll('[data-id="img-1"] :is([data-card-action=more],summary)')].find(el=>el.offsetWidth);
    visibleMore().click();
    document.querySelector('#bar-share [data-image-action=share]').click();await new Promise(r=>setTimeout(r,60));
    const shared=window.__calls.commit.at(-1)?.itemId==='img-1'&&window.__calls.commit.at(-1)?.intent==='copy-only';
    const activeMore=visibleMore();
    activeMore.click();
    const activeMenu=activeMore.tagName==='SUMMARY' && document.querySelector('#bar-share').matches(':popover-open');
    document.querySelector('#bar-share [data-image-action=actions]').click();
    await new Promise(r=>setTimeout(r,80));
    const allActions=document.querySelector('#bar-action-strip [popover]').matches(':popover-open');
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
    return {activeMenu,allActions,compact,shown,opened,error,textHidden,direct,saved,pinned,pinConfirmed,pinSettled,textEdited,linkOpened,selectOnly,shared};
  })()`);
  check('按卡片类型操作、圆点选中和分享目标正确',Object.values(editHistory).every(Boolean),JSON.stringify(editHistory));
  const batch = await evaluate(send, `(async()=>{
    const circle=id=>document.querySelector('[data-id="'+id+'"] .card-select');
    const share=document.getElementById('bar-share-images');
    circle('img-1').click();
    document.querySelector('[data-id="link-1"]').click();
    const count=share.textContent==='分享 2 张图片';
    const circles=['img-1','img-2'].every(id=>circle(id).getAttribute('aria-pressed')==='true'&&getComputedStyle(circle(id)).opacity==='1');
    const orderVisible=[...document.querySelectorAll('.bar-card.is-checked')].every(card=>card.querySelector('.card-select .card-check-order')?.offsetWidth>0);
    const checked=orderVisible && [...document.querySelectorAll('.bar-card.is-checked')].map(card=>card.dataset.id).sort().join()==='img-1,img-2';
    const link=document.querySelector('[data-id="link-1"]').classList.contains('is-selected');
    share.click();document.querySelector('#bar-share button').click();await new Promise(r=>setTimeout(r,60));
    const copied=window.__calls.copyImages?.slice().sort().join()==='img-1,img-2';
    return {count,circles,checked,link,copied};
  })()`);
  check('勾选两张图后圆圈持续显示，链接不计入批量分享',Object.values(batch).every(Boolean),JSON.stringify(batch));
  if(process.env.SUIRA_QA_SHOTS){
    const output=await capture(send,'clipboardbar-two-images.png');
    fs.copyFileSync(output,path.join(process.env.SUIRA_QA_SHOTS,'clipboardbar-two-images.png'));
  }
  const feedback = await evaluate(send,`(async()=>{
    const share=document.getElementById('bar-share-images');
    let calls=0,complete;
    window.suira.lanTransfer={open:()=>{calls++;return new Promise(resolve=>{complete=resolve})}};
    share.click();
    const action=[...document.querySelectorAll('#bar-share button')].find(b=>b.textContent.includes('扫码'));
    action.click();action.click();
    await new Promise(r=>setTimeout(r,550));
    const busy=calls===1 && share.disabled && share.getAttribute('aria-busy')==='true' &&
      getComputedStyle(share).opacity==='1' && !share.textContent.includes('%');
    const settled=[...document.querySelectorAll('.bar-card.is-checked')].every(card=>getComputedStyle(card).opacity==='1');
    complete({ok:true,addedCount:1});
    await new Promise(r=>setTimeout(r,80));
    const text=document.getElementById('bar-notice').textContent;
    delete window.suira.lanTransfer;
    return {busy,settled,counts:text.includes('已加入 1 张') && text.includes('1 张原图不可用'),
      restored:!share.disabled&&!share.hasAttribute('aria-busy')&&share.textContent==='分享 2 张图片'};
  })()`);
  check('扫码互传等待期间卡片归位，防重复提交，部分失败反馈两项计数',Object.values(feedback).every(Boolean),JSON.stringify(feedback));
  await evaluate(send,'window.__fireShown();true');
  const inspectClipboard=await evaluate(send,`(async()=>{
    const wait=()=>new Promise(r=>setTimeout(r,80)),result={};window.__fireShown();await wait();
    document.querySelector('[data-filter="text"]').click();await wait();
    const before=window.__calls.commit.length,hidden=window.__calls.hide;
    document.querySelector('[data-id="text-2"]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));await wait();
    result.fullText=document.getElementById('bar-preview-content').textContent===${JSON.stringify(LONG_TEXT)};
    result.previewDoesNotPaste=window.__calls.commit.length===before;
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));result.enterDoesNotPaste=window.__calls.commit.length===before;
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'a',ctrlKey:true,bubbles:true,cancelable:true}));result.selectOnlyPreview=getSelection().toString()===${JSON.stringify(LONG_TEXT)};getSelection().removeAllRanges();
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));result.escapeReturns=document.getElementById('bar-preview').hidden&&window.__calls.hide===hidden;
    document.querySelector('[data-id="text-1"] [data-card-action=copy]').click();await wait();
    result.copyOnly=window.__calls.commit.at(-1)?.intent==='copy-only' && window.__calls.commit.at(-1)?.itemId==='text-1' && window.__calls.hide===hidden;
    document.activeElement.blur();document.dispatchEvent(new KeyboardEvent('keydown',{key:' ',bubbles:true,cancelable:true}));await wait();result.spacePreview=!document.getElementById('bar-preview').hidden;
    document.getElementById('bar-preview-close').click();
    const original=window.suira.content.get,payload='<img src=x onerror="window.__injected=true">';
    window.suira.content.get=async()=>({id:'test-preview',kind:'text',text:payload});document.activeElement.blur();document.dispatchEvent(new KeyboardEvent('keydown',{key:' ',bubbles:true,cancelable:true}));await wait();
    result.safeText=document.getElementById('bar-preview-content').textContent===payload&&!document.querySelector('#bar-preview-content img')&&!window.__injected;
    document.getElementById('bar-preview-close').click();window.suira.content.get=()=>new Promise(r=>setTimeout(()=>r({id:'stale',kind:'text',text:'late'}),150));
    document.activeElement.blur();document.dispatchEvent(new KeyboardEvent('keydown',{key:' ',bubbles:true,cancelable:true}));window.__fireShown();await new Promise(r=>setTimeout(r,240));result.noLatePopup=document.getElementById('bar-preview').hidden;
    window.suira.content.get=original;window.__commitResult={ok:true,copied:true,pasted:true};return result;
  })()`);
  for(const [name,ok] of Object.entries(inspectClipboard))check('内容预览与独立复制：'+name,ok,JSON.stringify(inspectClipboard));
  const wheelSpeed = await evaluate(send, `(()=>{
    const track=document.getElementById('bar-track');
    track.scrollTo({left:0,behavior:'instant'});
    const wheel=new WheelEvent('wheel',{deltaY:40,bubbles:true,cancelable:true});track.dispatchEvent(wheel);
    const first=track.scrollLeft;track.dispatchEvent(new WheelEvent('wheel',{deltaY:40,bubbles:true,cancelable:true}));
    const second=track.scrollLeft;
    track.dispatchEvent(new WheelEvent('wheel',{deltaY:-40,bubbles:true,cancelable:true}));const reversed=track.scrollLeft;
    track.scrollTo({left:0,behavior:'instant'});track.dispatchEvent(new WheelEvent('wheel',{deltaY:1,deltaMode:1,bubbles:true,cancelable:true}));
    const lines=track.scrollLeft;
    const horizontal=new WheelEvent('wheel',{deltaX:60,bubbles:true,cancelable:true});track.dispatchEvent(horizontal);
    return {first,second,reversed,lines,verticalHandled:wheel.defaultPrevented,horizontalNative:!horizontal.defaultPrevented};
  })()`);
  check('滚轮单次立即加速、连续位移不被动画吞掉、反向滚动正确', wheelSpeed.first>=100 && wheelSpeed.second>wheelSpeed.first && wheelSpeed.reversed<wheelSpeed.second, JSON.stringify(wheelSpeed));
  check('行滚轮归一化且水平触控板保留原生手感',wheelSpeed.lines>=90 && wheelSpeed.verticalHandled && wheelSpeed.horizontalNative,JSON.stringify(wheelSpeed));
  const toolbar = await evaluate(send, `(async function(){
    var wait = function(){return new Promise(r=>setTimeout(r,100));};
    var search = document.getElementById('bar-search');
    var pin = () => document.querySelector('.bar-card.is-selected [data-card-action=favorite]');
    var ids = function(){return Array.from(document.querySelectorAll('.bar-card')).map(c=>c.dataset.id);};
    var query = async function(value){search.value=value;search.dispatchEvent(new Event('input',{bubbles:true}));await wait();};
    var filter = async function(value){document.querySelector('[data-filter="'+value+'"]').click();await wait();};
    var result={};
    document.querySelector('#bar-design-tag').click(); await wait();
    const form = document.querySelector('#tag-designer');
    form.querySelector('#tag-name').value = '骑行计划';
    form.querySelector('#tag-icon').value = '🚲';
    form.querySelector('#tag-color').value = 'jade';
    form.querySelector('#tag-shape').value = 'line';
    form.querySelector('#tag-assign').checked = true;
    form.requestSubmit(); await wait();
    const custom = document.querySelector('#bar-pinned-filters button');
    result.customPinned = custom?.textContent.includes('🚲') && !!custom.querySelector('[data-tone=jade][data-shape=line]');
    custom?.click(); await wait();
    result.customMatch = ids().length === 1 && !!document.querySelector('.bar-card .custom-tag');
    await filter('all');
    const extra=document.getElementById('bar-more-filters');
    extra.click();await wait();
    const smart=Array.from(document.querySelectorAll('#bar-share button')).find(b=>b.textContent==='今天');
    result.extraVisible=Boolean(smart?.checkVisibility());
    smart?.click();await wait();
    result.smartSelected=extra.textContent.includes('今天') && document.querySelector('[data-filter="smart:今天"]').getAttribute('aria-pressed')==='true';
    await filter('all');
    result.extraReset=extra.textContent.includes('更多');
    var filterButton=document.querySelector('[data-filter="text"]');
    var enter=new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true});
    var commits=window.__calls.commit.length;
    filterButton.dispatchEvent(enter);await wait();
    result.buttonEnterPreserved=!enter.defaultPrevented && window.__calls.commit.length===commits;
    await filter('text');result.textOnly=ids().length===3&&ids().every(id=>id.startsWith('text-'));
    await query('Chrome');result.sourceSearch=ids().join()==='text-1';
    search.focus();search.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true,cancelable:true}));
    result.inputArrowsPreserved=document.querySelector('.is-selected').dataset.id==='text-1';
    await query('不存在的关键词');result.emptySearch=!ids().length && document.getElementById('bar-empty').dataset.mode==='filtered' && !pin();
    await query('');await filter('all');
    const copy = () => document.querySelector('.bar-card.is-selected [data-card-action=copy]');
    const previousCommit=window.__commitResult;
    copy().click();await wait();
    result.copyConfirmed=!!copy().querySelector('.icon-copied');
    window.__commitResult={ok:false,error:'复制失败'};
    copy().click();await wait();
    result.copyFailed=!copy().querySelector('.icon-copied') && document.querySelector('#bar-notice.is-error')?.textContent.includes('未能复制');
    window.__commitResult=previousCommit;
    pin().click();await wait();result.pinSaved=pin()?.getAttribute('aria-pressed')==='true';
    result.heartConfirmed=!!pin().querySelector('svg.icon-favorited path');
    pin().click();await wait();
    result.heartRemoved=pin()?.getAttribute('aria-pressed')==='false' && !!pin().querySelector('svg.icon-unfavorited');
    pin().click();await wait();
    await filter('favorite');result.favoriteFilter=ids().join()==='img-1';
    window.__pinThrow=true;pin().click();await wait();
    result.pinFailure=document.getElementById('bar-notice').textContent.includes('收藏失败') && ids().join()==='img-1' && pin()?.getAttribute('aria-pressed')==='true' && !pin().querySelector('.icon-unfavorited');
    window.__pinThrow=false;pin().click();await wait();
    result.unpinRemovesFavorite=!ids().length && document.getElementById('bar-empty-title').textContent==='还没有收藏内容';
    await query('未命中');window.__fireShown();await wait();
    result.reopenResets=ids().length===9 && search.value==='' && document.querySelector('[data-filter="all"]').getAttribute('aria-pressed')==='true';
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'f',ctrlKey:true,bubbles:true,cancelable:true}));
    result.searchShortcut=document.activeElement===search;
    return result;
  })()`);
  for (const [name, passed] of Object.entries(toolbar)) check(name, passed);
  const keyboard = await evaluate(send, `(async()=>{
    const $ = selector => document.querySelector(selector);
    const search = $('#bar-search'), result = {};
    const key = (key, options={}) => document.activeElement.dispatchEvent(
      new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true,...options}));
    const input = text => {
      search.value=text;
      search.dispatchEvent(new Event('input',{bubbles:true}));
    };
    const commits = window.__calls.commit, start = commits.length;
    const original = window.__commitResult;
    input('文字');
    const first = $('.is-selected');
    key('ArrowDown',{isComposing:true});
    key('Enter',{isComposing:true});
    result.imeSafe = first === $('.is-selected') && commits.length === start;
    key('ArrowDown');
    result.searchSelect = $('.is-selected').dataset.id === 'text-3' && document.activeElement === search;
    result.counter = $('#bar-position').textContent === '2 / 2';
    key('Enter',{shiftKey:true});
    await new Promise(r=>setTimeout(r,50));
    result.pasteHit = commits.at(-1)?.itemId === 'text-3' && commits.at(-1)?.plainText;
    input('卡片');
    result.hitChanged = $('.is-selected .search-hit')?.textContent === '卡片';
    key('Escape');
    result.clearSearch = !search.value && !$('.search-hit') && document.activeElement===search;
    $('#bar-stack-toggle').click();
    const beforeQueue = commits.length;
    key('Enter');
    key('ArrowRight');
    key('Enter');
    result.queueByKey = commits.length===beforeQueue && $('.is-selected .card-stack-order')?.textContent==='2';
    window.__commitResult={ok:true,copied:true,pasted:false};
    key('Enter',{ctrlKey:true});
    await new Promise(r=>setTimeout(r,60));
    result.copyOnlyKeepsQueue = commits.at(-1)?.itemId==='img-1' && commits.at(-1)?.keepOpen &&
      document.querySelectorAll('.card-stack-order').length===2 && $('#bar-notice').textContent.includes('保留');
    window.__commitResult={ok:true,copied:true,pasted:true};
    key('Enter',{ctrlKey:true});
    await new Promise(r=>setTimeout(r,60));
    result.queueOrder = commits.at(-1)?.itemId==='img-1' && $('.card-stack-order')?.closest('.bar-card').dataset.id==='img-2';
    $('#bar-stack-clear').click();
    input('会议室');
    $('#bar-stack-toggle').click();
    key('Enter');
    const hides = window.__calls.hide;
    window.__commitResult={ok:true,copied:true,pasted:false};
    key('Enter',{ctrlKey:true});
    await new Promise(r=>setTimeout(r,60));
    result.lastCopyKeepsRetry = commits.at(-1)?.itemId==='text-1' && commits.at(-1)?.keepOpen &&
      window.__calls.hide===hides && !$('#bar-stack-next').hidden && !!$('.card-stack-order');
    window.__commitResult={ok:true,copied:true,pasted:true};
    key('Enter',{ctrlKey:true});
    await new Promise(r=>setTimeout(r,60));
    result.lastPasteCloses = window.__calls.hide===hides+1 && $('#bar-stack-next').hidden && !$('.card-stack-order');
    window.__commitResult=original;
    window.__fireShown();
    await new Promise(r=>setTimeout(r,80));
    return result;
  })()`);
  for (const [name, passed] of Object.entries(keyboard)) check(name, passed);
  const moreMenu = await evaluate(send, `(async()=>{
    const wait=()=>new Promise(r=>setTimeout(r,80)), key=(target,k,ctrlKey=false)=>target.dispatchEvent(new KeyboardEvent('keydown',{key:k,ctrlKey,bubbles:true,cancelable:true}));
    window.__fireShown();await wait();
    const menu=document.querySelector('#bar-action-strip [popover]'), summary=document.querySelector('#bar-action-strip summary');
    const pinnedCard=document.querySelector('[data-id="img-1"]');pinnedCard.focus();
    key(pinnedCard,'k',true);await wait();
    const open=menu.matches(':popover-open') && document.activeElement===menu.querySelector('input');
    const track=document.getElementById('bar-track');
    const scrollBefore=track.scrollLeft;
    const scrollMenu=new WheelEvent('wheel',{deltaY:40,bubbles:true,cancelable:true});
    menu.querySelector('button').dispatchEvent(scrollMenu);
    const menuWheel=!scrollMenu.defaultPrevented && track.scrollLeft===scrollBefore &&
      getComputedStyle(menu).overscrollBehaviorY==='contain' && track.contains(menu);
    const bounds=menu.getBoundingClientRect();const onScreen=bounds.left>=0 && bounds.right<=innerWidth && bounds.top>=0 && bounds.bottom<=innerHeight;
    const pinIsOnlyOnCard=!menu.querySelector('[data-action-id="image.pin"]') && !!pinnedCard.querySelector('[data-card-action="pin"]');
    const flatRows=[...menu.querySelectorAll('button')].every(row=>getComputedStyle(row).borderTopWidth==='0px');
    const headerIsClear=getComputedStyle(document.querySelector('.bar-head')).backgroundColor==='rgba(0, 0, 0, 0)';
    const before=window.__calls.commit.length;key(summary,'Enter');
    const noPaste=window.__calls.commit.length===before;
    key(document.activeElement,'Escape');await wait();
    const returnsFocus=!menu.matches(':popover-open') && document.activeElement===pinnedCard;
    document.querySelector('[data-id="text-1"]').click();await wait();
    key(document.activeElement,'1');await wait();
    const selectedAction=window.__calls.action?.id==='text-1' && window.__calls.action?.actionId==='output.copy';
    summary.click();await wait();
    const beforeCount=window.__calls.actionLists.length;
    window.__fireChanged();await wait();
    const backgroundKeepsMenu=menu.matches(':popover-open') && window.__calls.actionLists.length===beforeCount;
    document.querySelector('[data-filter="image"]').click();await wait();
    const filterClosesMenu=!menu.matches(':popover-open');
    return {open,menuWheel,onScreen,noPaste,returnsFocus,selectedAction,backgroundKeepsMenu,filterClosesMenu,pinIsOnlyOnCard,flatRows,headerIsClear};
  })()`);
  for (const [name, ok] of Object.entries(moreMenu)) check('剪贴板更多动作：'+name, ok);
  await send('Emulation.setDeviceMetricsOverride', { width: 720, height: 310, deviceScaleFactor: 1, mobile: false });
  const manyMenu = await evaluate(send, `(async()=>{
    const wait=()=>new Promise(r=>setTimeout(r,100));
    window.__manyActions=true;
    document.querySelector('[data-filter="all"]').click();await wait();
    document.querySelector('[data-id="text-1"]').click();await wait();
    const summary=document.querySelector('#bar-action-strip summary'), menu=document.querySelector('#bar-action-strip [popover]');
    summary.click();await wait();
    const mr=menu.getBoundingClientRect(), hr=document.querySelector('.bar-head').getBoundingClientRect();
    const res={open:menu.matches(':popover-open'),belowHeader:mr.top>=hr.bottom-1,onScreen:mr.top>=0&&mr.bottom<=innerHeight,scrollable:menu.scrollHeight>menu.clientHeight,count:menu.querySelectorAll('button').length,menuTop:Math.round(mr.top),headBottom:Math.round(hr.bottom)};
    summary.click();await wait();
    window.__manyActions=false;
    return res;
  })()`);
  await send('Emulation.setDeviceMetricsOverride', { ...CLIPBOARD_SHELF_SIZE, deviceScaleFactor: 1, mobile: false });
  check('剪贴板 720×310 21 项动作菜单不遮顶栏且内部可滚动',
    manyMenu.open && manyMenu.count === 21 && manyMenu.belowHeader && manyMenu.onScreen && manyMenu.scrollable,
    JSON.stringify(manyMenu));
  if (process.env.SUIRA_QA_SHOTS) {
    await runScenario(send, 'layout');
    await evaluate(send, `(() => { document.querySelector('[data-id="img-1"]').focus(); document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'k',ctrlKey:true,bubbles:true,cancelable:true})); return true; })()`);
    const menuShot = await capture(send, 'clipboardbar-menu.png');
    fs.copyFileSync(menuShot, path.join(process.env.SUIRA_QA_SHOTS, 'clipboardbar-menu.png'));
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
    const darkShot = await capture(send, 'clipboardbar-menu-dark.png');
    fs.copyFileSync(darkShot, path.join(process.env.SUIRA_QA_SHOTS, 'clipboardbar-menu-dark.png'));
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
    await evaluate(send, 'window.__fireShown();true');
  }
  console.log('\n== 后台刷新保持卡片、焦点与浏览位置 ==');
  const stable = await evaluate(send, `(async function(){
    const wait=ms=>new Promise(r=>setTimeout(r,ms)), track=document.getElementById('bar-track');
    document.getElementById('bar-search').blur();
    document.querySelector('[data-filter="all"]').click();await wait(80);
    track.scrollTo({left:180,behavior:'instant'});
    const anchor=Array.from(track.children).find(c=>c.dataset.id==='img-2');
    anchor.click();
    anchor.focus({preventScroll:true});
    const oldLeft=anchor.getBoundingClientRect().left;
    window.__listDelay=250;window.__fireChanged();await wait(30);
    const pending=track.hidden===false && track.contains(anchor) && track.getAttribute('aria-busy')==='true';
    await wait(300);
    const sameNode=document.querySelector('[data-id="img-2"]')===anchor;
    const focus=document.activeElement===anchor;
    const samePosition=Math.abs(anchor.getBoundingClientRect().left-oldLeft)<2;
    window.__listThrow=true;window.__fireChanged();await wait(100);
    const retainedOnError=track.hidden===false && track.contains(anchor) && !document.getElementById('bar-refresh-retry').hidden;
    const retry=document.getElementById('bar-refresh-retry');
    window.__listThrow=false;window.__listDelay=150;window.__addFirst();retry.click();
    const retryBusy=retry.disabled && !retry.hidden && retry.getAttribute('aria-busy')==='true' &&
      retry.getAttribute('aria-label')==='正在刷新' && retry.querySelector('svg').getAnimations().length===Number(!matchMedia('(prefers-reduced-motion: reduce)').matches);
    await wait(240);window.__listDelay=0;
    const appendKeepsAnchor=document.querySelector('[data-id="img-2"]')===anchor && Math.abs(anchor.getBoundingClientRect().left-oldLeft)<2;
    const recovered=document.getElementById('bar-refresh-retry').hidden;
    return {pending,sameNode,focus,samePosition,retainedOnError,retryBusy,appendKeepsAnchor,recovered};
  })()`);
  for (const [name, passed] of Object.entries(stable)) check(name, passed);
  const lateRefresh = await evaluate(send, `(async function(){
    const wait=ms=>new Promise(r=>setTimeout(r,ms));
    window.__listDelay=220;window.__fireChanged();await wait(30);
    const before=window.__calls.commit.length, hides=window.__calls.hide;
    const text=document.querySelector('[data-id="text-1"]');
    text.click();await wait(280);
    const selection=document.querySelector('.bar-card.is-selected')?.dataset.id==='text-1';
    const singleClickPastes=window.__calls.commit.length===before+1 && window.__calls.commit.at(-1)?.itemId==='text-1' && window.__calls.hide===hides+1;
    text.dispatchEvent(new MouseEvent('click',{bubbles:true,detail:2}));
    text.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,detail:2}));await wait(80);
    const noDuplicate=window.__calls.commit.length===before+1;
    const pin=document.getElementById('bar-shelf-pin');
    const api=window.suira.clipboardBar, setPinned=api.setPinned;
    let respond, count=0;
    api.setPinned=()=>new Promise(resolve=>{respond=resolve;count++;});
    pin.click();pin.click();
    if (count!==1||pin.ariaBusy!=='true'||pin.ariaPressed!=='false') throw Error('置顶等待期间重复调用或提前切换');
    respond({ok:false,error:'置顶失败'});await wait(30);
    if (pin.ariaBusy||pin.ariaPressed!=='false') throw Error('置顶失败未恢复');
    pin.click();window.__fireShown();respond({ok:true,pinned:true});await wait(60);
    if (pin.ariaPressed!=='false'||pin.ariaBusy) throw Error('过期的置顶结果覆盖新会话');
    api.setPinned=setPinned;
    const view=document.getElementById('bar-view-toggle');
    view.click();
    if(view.ariaPressed!=='true'||!document.getElementById('bar').classList.contains('is-split-view'))throw Error('双栏预览未切换');
    view.click();
    pin.click();await wait(60);
    const image=document.querySelector('[data-id="img-1"]');
    image.querySelector('.card-select').click();await wait(60);
    const multiSelectDoesNotPaste=window.__calls.commit.length===before+1;
    image.click();await wait(60);
    const bodyClearsSelectionWithoutPaste=!image.classList.contains('is-checked')&&window.__calls.commit.length===before+1;
    image.click();await wait(60);
    const lastUncheckKeepsBatch=image.classList.contains('is-checked')&&window.__calls.commit.length===before+1;
    document.getElementById('bar-done-selecting').click();image.click();await wait(60);
    const pinKeepsOpen=pin.getAttribute('aria-pressed')==='true' && window.__calls.commit.at(-1)?.itemId==='img-1' && window.__calls.hide===hides+1;
    pin.click();await wait(60);
    window.__fireShown();await wait(30);
    const search=document.getElementById('bar-search');search.value='微信';search.dispatchEvent(new Event('input',{bubbles:true}));
    await wait(280);
    const query=search.value==='微信' && document.querySelectorAll('.bar-card').length===1 && document.querySelector('.bar-card').dataset.id==='img-1';
    search.value='';search.dispatchEvent(new Event('input',{bubbles:true}));window.__listDelay=0;
    return {selectionDuringRefresh:selection,singleClickPastes,noDuplicate,multiSelectDoesNotPaste,bodyClearsSelectionWithoutPaste,lastUncheckKeepsBatch,pinKeepsOpen,queryDuringReopen:query};
  })()`);
  for (const [name, passed] of Object.entries(lateRefresh)) check(name, passed);
  const shared = await evaluate(send, `(async function(){
    const group=document.querySelector('.bar-filters');
    for(const filter of ['text','image','files','all']) group.querySelector('[data-filter="'+filter+'"]').click();
    await new Promise(r=>setTimeout(r,240));
    const active=group.querySelector('[aria-pressed="true"]');
    const toast=document.createElement('div');
    window.SuiraUI.notify(toast,'已复制');window.SuiraUI.notify(toast,'已复制');
    return {oneActiveFilter:group.querySelectorAll('[aria-pressed="true"]').length===1,
      rapidSelection:active.dataset.filter==='all',
      repeatedFeedback:toast.textContent==='已复制（2 次）' && toast.getAttribute('aria-live')==='polite'};
  })()`);
  for (const [name, passed] of Object.entries(shared)) check(name, passed);
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  const reducedScroll=await evaluate(send, `(function(){
    const original=Element.prototype.scrollIntoView;let behavior='';
    Element.prototype.scrollIntoView=function(options){behavior=options.behavior;};
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true,cancelable:true}));
    Element.prototype.scrollIntoView=original;return behavior==='instant';
  })()`);
  check('减少动态效果也关闭键盘平滑滚动',reducedScroll);
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'light'}]});
  const latePreview=await evaluate(send, `(async function(){
    window.__lateImages();
    const track=document.getElementById('bar-track');
    for(let i=0;i<30;i++){
      await new Promise(r=>setTimeout(r,50));
      track.scrollLeft=track.scrollWidth;
      const card=track.querySelector('[data-id="late-24"]');
      if(card?.querySelector('.card-thumb')?.naturalWidth && card.querySelector('.card-source-icon img')) return true;
    }
    return false;
  })()`);
  check('滚动到首屏以外的截图后补载缩略图与随序图标',latePreview);
  for (const [width,height] of [[320,310],[464,310],[720,210]]) {
    const compact = await runScenario(send, 'layout', width, height);
    check('小屏 '+width+'×'+height+' 不溢出且可浏览', noOverflow(compact.initial) && compact.initial.cardCount===9 && compact.initial.errors.length===0);
  }

  console.log('\n== 截图（临时目录，不污染仓库）==');
  runSequence += 1;
  await send('Emulation.setDeviceMetricsOverride', { ...CLIPBOARD_SHELF_SIZE, deviceScaleFactor: 1.25, mobile: false });
  await send('Page.navigate', {
    url: fileUrl(path.join(TMP, '__bar_check.html')) + '?scenario=main&probe=0&run=shot-' + runSequence
  });
  await sleep(900);
  if (process.argv.includes('--preview')) {
    const thumbs = ['12-panel-actions.png','14-panel-toolbox.png','22-panel-actions-dark.png'].map(name =>
      'data:image/png;base64,' + fs.readFileSync(path.join(ROOT,'docs','screenshots',name)).toString('base64'));
    await evaluate(send, `Array.from(document.querySelectorAll('.card-thumb')).forEach((img,index)=>{img.src=${JSON.stringify(thumbs)}[index%3];})`);
    await sleep(150);
  }
  const shotInitial = await capture(send, 'clipboardbar-main.png');
  await evaluate(send, `(function(){
    for (var i = 0; i < 2; i += 1) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    }
    return true;
  })()`);
  await sleep(700);
  const shotSelected = await capture(send, 'clipboardbar-selected.png');
  for (const [label, file] of [['初始选中第 1 条', shotInitial], ['按 → 选中第 3 条', shotSelected]]) {
    const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
    check('截图已生成：' + label, size > 2000, file);
    if (size > 2000) console.log('        ' + file);
  }
}

(async () => {
  buildFixtures();
  let chrome = null;
  try {
    chrome = await startChrome(path.join(TMP, 'profile'));
    await runChecks(chrome.send);
  } catch (error) {
    console.log('  FAIL  检查执行失败 -> ' + (error && error.message ? error.message : error));
    fail += 1;
  } finally {
    if (chrome) {
      await chrome.close();
    }
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  }
  finish();
})();
