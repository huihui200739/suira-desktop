'use strict';
const PROJECT_ROOT = require('node:path').resolve(__dirname, '..');

/*
 * 渲染层验证：用无头 Chrome 真实加载页面，断言 DOM 结构与 canvas 像素。
 * 自带 fixture（运行时生成到 src/.render-fixtures，结束后清理）。
 * 用法：node test-render.js
 */
const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
];
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!CHROME) {
  console.log('跳过渲染验证：未找到 Chrome/Edge');
  process.exit(0);
}

const FIXTURES = path.join(PROJECT_ROOT, 'src');
const url = (p) => 'file:///' + path.resolve(p).replace(/\\/g, '/');

let pass = 0, fail = 0;
const t = (n, f) => { try { f(); console.log('  PASS  ' + n); pass++; } catch (e) { console.log('  FAIL  ' + n + ' -> ' + e.message); fail++; } };

const MOCK = `
const now = Date.now();
// 用查询参数切换「按住型侦测是否在运行」，便于验证降级文案
const momentaryWatching = location.search.indexOf('momentary=off') < 0;
const items = [
  { id:'i1', kind:'text', title:'产品需求摘要', text:'随序的核心承诺是顺手接住，让工作继续。', source:{type:'clipboard',confidence:'inferred'}, createdAt:now-120000, parentIds:[], meta:{}, pinned:true },
  { id:'i2', kind:'image', title:'屏幕截图', text:'', thumbnail:'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="240" height="130"><rect width="240" height="130" fill="%23dfe5ef"/></svg>', source:{type:'screenshot',confidence:'certain'}, createdAt:now-300000, parentIds:[], meta:{width:1920,height:1080} },
  { id:'i3', kind:'text', title:'识别文字', text:'这是从截图识别出的文字内容。', source:{type:'ocr',confidence:'certain'}, createdAt:now-280000, parentIds:['i2'], meta:{derivedBy:'ocr.local'} },
  { id:'i4', kind:'link', title:'Windows App SDK', text:'https://learn.microsoft.com/windows/apps/windows-app-sdk/', source:{type:'clipboard',confidence:'inferred'}, createdAt:now-900000, parentIds:[], meta:{} },
  { id:'i5', kind:'files', title:'季度报告.pdf', text:'', filePath:'C:\\\\demo\\\\季度报告.pdf', source:{type:'user',confidence:'certain'}, createdAt:now-1800000, parentIds:[], meta:{} }
];
const tasks = [
  { id:'t1', title:'临时收集', itemIds:['i2','i3','i1'], createdAt:now-3600000, updatedAt:now-60000, archived:false, items:[items[1],items[2],items[0]] },
  { id:'t2', title:'竞品研究', itemIds:['i4'], createdAt:now-7200000, updatedAt:now-1800000, archived:false, items:[items[3]] },
  { id:'t3', title:'本周周报', itemIds:[], createdAt:now-86400000, updatedAt:now-86400000, archived:false, items:[] }
];
const executions = [
  { id:'e1', jobId:'j1', actionId:'ocr.local', inputIds:['i2'], outputIds:['i3'], status:'done', startedAt:now-280000, finishedAt:now-279000, error:'' },
  { id:'e2', jobId:'j2', actionId:'text.merge-lines', inputIds:['i3'], outputIds:[], status:'done', startedAt:now-270000, finishedAt:now-269500, error:'' },
  { id:'e3', jobId:'j3', actionId:'output.copy', inputIds:['i1'], outputIds:[], status:'done', startedAt:now-60000, finishedAt:now-59900, error:'' },
  { id:'e4', jobId:'j4', actionId:'ocr.local', inputIds:['i2'], outputIds:[], status:'failed', startedAt:now-50000, finishedAt:now-49000, error:'没有识别到文字' }
];
const settings = { recordClipboard:true, retentionDays:30, maxItems:2000, theme:'system', ocrLangs:'chi_sim+eng', pauseSensitive:true, pasteAfterCopy:false, panelGuideSeen:true };
const handlers = {};
const on = (ch) => (cb) => { (handlers[ch] = handlers[ch] || []).push(cb); return () => {}; };
window.suira = {
  window:{ minimize(){}, maximize(){}, close(){}, hide(){}, isMaximized:async()=>false },
  quick:{ hide:async()=>({ok:true}), show:async()=>({ok:true}), toggle:async()=>({ok:true}), capture:async()=>({ok:true}), openMain:async()=>({ok:true}), showMain:async()=>({ok:true}), onShown:on('quick:shown'), onPrepare:on('quick:prepare'),prepared:()=>{},onMode:on('quick:mode') },
  island:{ toggle:async()=>({ok:true}), getState:async()=>({items:[],expanded:false}), onState:on('island:state'), onExpanded:on('island:expanded') },
  app:{ info:async()=>({name:'随序 SUIRA',version:'0.2.0',userData:'C:\\\\demo\\\\Suira',dataPath:'C:\\\\demo\\\\Suira\\\\suira-data.json',runtime:'test'}), openDataDir:async()=>{}, onNavigate:on('app:navigate'), onToast:on('app:toast') },
  capture:{ start:async()=>({ok:true}), getData:async()=>null, finish:async()=>({ok:true}), cancel:async()=>({ok:true}) },
  content:{ list:async(o={})=>items.slice(0,(o.limit||80)), get:async(id)=>items.find(x=>x.id===id), addText:async(p)=>({ok:true,item:{id:'new',...p}}), remove:async()=>({ok:true}), togglePin:async()=>({ok:true}), onChanged:on('content:changed') },
  actions:{ list:async(id)=>({i2:[{id:'ocr.local',label:'提取文字',hint:'本地离线 OCR'},{id:'image.pin',label:'钉在桌面',hint:'保持图片置顶'},{id:'output.copy',label:'复制',hint:'复制到剪贴板'},{id:'output.shelf',label:'加入任务匣',hint:'暂存到临时收集'}],i1:[{id:'output.copy',label:'复制',hint:'复制到剪贴板'},{id:'text.merge-lines',label:'合并换行',hint:'把断行接成自然段'},{id:'text.clean',label:'清理文字',hint:'去掉多余空格和空行'},{id:'output.shelf',label:'加入任务匣',hint:'暂存到临时收集'}],i5:[{id:'files.reveal',label:'定位文件',hint:'在资源管理器中显示'}]}[id]||[]), run:async()=>({ok:true,message:'已复制'}) },
  returnTo:{ target:async()=>null, commit:async(p)=>{ window.__lastCommit = p; return p && p.itemId==='i5' ? {ok:false,error:'目标窗口已关闭'} : {ok:true,copied:true,verdict:'copy-only',canPaste:false,message:'已复制，切回目标后粘贴'}; } },
  ocr:{ recognizeItem:async()=>({ok:true,output:{id:'o1',text:'识别结果'}}), onProgress:on('ocr:progress') },
  tasks:{ list:async()=>tasks, create:async(t)=>({ok:true,task:{id:'tn',title:t,itemIds:[],items:[]}}), rename:async()=>({ok:true}), remove:async()=>({ok:true}), addItem:async()=>({ok:true}), removeItem:async()=>({ok:true}), copyText:async()=>({ok:true}), export:async()=>({ok:true,filePath:'x.md'}), onChanged:on('tasks:changed') },
  executions:{ list:async()=>executions, retry:async(id)=>{ window.__lastRetry = id; return {ok:true,output:{id:'r-'+id}}; }, onChanged:on('executions:changed') },
  settings:{ get:async()=>settings, update:async(p)=>({ok:true,settings}), onChanged:on('settings:changed') },
  search:{ query:async()=>[] },
  shortcuts:{ get:async()=>({ bindings:{ quick:'CommandOrControl+Alt+Space', capture:'CommandOrControl+Shift+A', momentary:'CommandOrControl+Alt+Shift+Space', panelCycle:'CommandOrControl+Alt+Q', pinnedToggle:'CommandOrControl+Alt+H', clipboardBar:'CommandOrControl+Alt+V' }, status:{ quick:{ok:true,accelerator:'CommandOrControl+Alt+Space',error:'',reserved:null}, capture:{ok:false,accelerator:'CommandOrControl+Shift+A',error:'无法注册，可能已被占用',reserved:null}, momentary:{ok:momentaryWatching,accelerator:'CommandOrControl+Alt+Shift+Space',error:momentaryWatching ? '' : '按住型侦测未运行',reserved:null,watching:momentaryWatching}, panelCycle:{ok:true,accelerator:'CommandOrControl+Alt+Q',error:'',reserved:null}, pinnedToggle:{ok:true,accelerator:'CommandOrControl+Alt+H',error:'',reserved:null}, clipboardBar:{ok:true,accelerator:'CommandOrControl+Alt+V',error:'',reserved:null} } }), capture:async()=>({ok:true}), set:async()=>({ok:true}), clear:async()=>({ok:true}), restoreDefault:async()=>({ok:true}), onChanged:on('shortcuts:changed') },
  recipes:{ list:async()=>[], catalog:async()=>({'text.clean':'清理文字','text.convert.json':'格式化 JSON'}), preview:async(p)=>{ window.__lastRecipePreview = p; const trace=[]; for(const s of (p.steps||[])){ const cont = s.onError==='continue'; trace.push({ action:s.action, ok:false, error:cont?'可跳过错误':'致命错误', continued:cont, stopped:!cont }); if(!cont) return { ok:false, error:'致命错误', output:p.text, trace }; } return { ok:true, output:p.text, trace }; }, run:async()=>({ok:true,steps:[{action:'text.merge-lines',ok:true}],output:null}) },
  colors:{ list:async()=>[], pick:async()=>({ok:true}), onChanged:on('colors:changed') },
  snippets:{ list:async()=>[], save:async(p)=>{ window.__lastSnippetSave = p; if(p.trigger===';fail') return {ok:false,error:'触发词保存失败'}; return {ok:true,snippet:{id:'s1',...p},snippets:[{id:'s1',...p}]}; }, remove:async()=>({ok:true,snippets:[]}), expand:async(id)=>({ok:true,id}) },
  windowSnap:{ layout:async(id)=>{ window.__lastLayout = id; return {ok:true,layoutId:id,arranged:2}; }, focusMode:async()=>{ window.__focusCalls = (window.__focusCalls||0)+1; return {ok:true,active:true,minimized:2}; } },
  workspace:{ list:async()=>[], save:async()=>({ok:true}), remove:async()=>({ok:true}), calendarDraft:async()=>[], folders:async()=>[], openedFile:async()=>null, calendarSubsList:async()=>{ window.__calSubListCount = (window.__calSubListCount||0)+1; return window.__calSubListCount===1 ? {ok:false,error:'读取订阅列表失败'} : {ok:true,subs:[{id:'sub1',name:'团队日历',url:'https://example.com/a.ics',eventCount:3}]}; }, calendarSubsAdd:async(p)=>{ window.__lastCalSubAdd = p; return {ok:true,subs:[{id:'sub1',name:p.name||'团队日历',url:p.url,eventCount:2}],sync:{ok:true,synced:2}}; }, calendarSubsRemove:async(id)=>{ window.__lastCalSubRemove = id; return {ok:false,error:'退订失败测试'}; }, calendarSubsSync:async()=>({ok:true,subs:[],results:[]}), onChanged:on('workspace:changed') },
  clipboard:{ list:async()=>[], copy:async()=>({ok:true}), remove:async()=>({ok:true}), clear:async()=>({ok:true}), togglePin:async()=>({ok:true}), onChanged:on('content:changed') }
};
`;

const PROBE_MAIN = `
<script>
window.addEventListener('load', function () {
  setTimeout(function () {
    var r = {
      activePage: (document.querySelector('.page.is-active')||{}).id,
      taskRows: document.querySelectorAll('.task-jewel[data-id]').length,
      shelfRows: document.querySelectorAll('#task-items .shelf-row').length,
      ocrBadges: document.querySelectorAll('#task-items .entry-ocr-block').length,
      hasSceneDeck: !!document.getElementById('task-context-capsule'),
      taskClutter: document.querySelectorAll('#page-shelf :is(#task-timeline, .trail-step, [data-row-action=paste])').length,
      libraryCards: document.querySelectorAll('.library-card').length,
      pinMarks: document.querySelectorAll('.pin-mark').length,
      fixButtons: document.querySelectorAll('[data-fix]').length,
      fixButtonTexts: Array.from(document.querySelectorAll('[data-fix]')).map((b) => b.textContent.trim()),
      clearButton: !!document.getElementById('library-clear'),
      maximizeIcon: (() => {
        const b = document.getElementById('maximize');
        return b ? b.innerHTML.length : 0;
      })(),
      trailRows: document.querySelectorAll('.trace-group').length,
      summaryCards: document.querySelectorAll('.trace-metric').length,
      failedRows: document.querySelectorAll('.trace-group.is-failed').length,
      navActive: document.querySelectorAll('.nav-item.is-active').length,
      bodyOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      visiblePageCount: document.querySelectorAll('.page.is-active').length,
      recipeButtons: document.querySelectorAll('[data-recipe]').length,
      previewCards: document.querySelectorAll('[data-preview]').length,
      pasteButtons: document.querySelectorAll('[data-paste]').length,
      pasteButtonTexts: Array.from(document.querySelectorAll('[data-paste]')).map((b) => b.textContent.trim()),
      revealButtons: document.querySelectorAll('[data-reveal]').length,
      retryButtons: document.querySelectorAll('[data-trace-retry]').length,
      retryButtonTexts: Array.from(document.querySelectorAll('[data-trace-retry]')).map((b) => b.textContent.trim()),
      previewOverlay: !!document.getElementById('preview'),
      previewHidden: !!(document.getElementById('preview') || {}).hidden,
      previewBody: !!document.getElementById('preview-body'),
      hasSearchApi: typeof window.suira.search.query === 'function',
      shortcutInputs: document.querySelectorAll('.shortcut-input').length,
      quickKeyValue: (document.getElementById('setting-key-quick') || {}).value || '',
      quickStatus: (document.getElementById('status-quick') || {}).textContent || '',
      captureStatus: (document.getElementById('status-capture') || {}).textContent || '',
      captureStatusClass: (document.getElementById('status-capture') || {}).className || '',
      momentaryKeyValue: (document.getElementById('setting-key-momentary') || {}).value || '',
      momentaryStatus: (document.getElementById('status-momentary') || {}).textContent || '',
      momentaryStatusClass: (document.getElementById('status-momentary') || {}).className || '',
      panelCycleStatus: (document.getElementById('status-panelCycle') || {}).textContent || '',
      pinnedToggleStatus: (document.getElementById('status-pinnedToggle') || {}).textContent || '',
      clipboardBarStatus: (document.getElementById('status-clipboardBar') || {}).textContent || '',
      hasMomentaryStatus: !!document.getElementById('status-momentary'),
      hasPanelCycleStatus: !!document.getElementById('status-panelCycle'),
      hasPinnedToggleStatus: !!document.getElementById('status-pinnedToggle'),
      hasClipboardBarStatus: !!document.getElementById('status-clipboardBar'),
      clipboardBarKeyValue: (document.getElementById('setting-key-clipboardBar') || {}).value || '',
      momentaryClear: !!document.querySelector('[data-shortcut-clear="momentary"]'),
      panelCycleClear: !!document.querySelector('[data-shortcut-clear="panelCycle"]'),
      pinnedToggleClear: !!document.querySelector('[data-shortcut-clear="pinnedToggle"]'),
      clipboardBarClear: !!document.querySelector('[data-shortcut-clear="clipboardBar"]'),
      restoreTitle: document.getElementById('shortcut-restore')?.dataset.hint || document.getElementById('shortcut-restore')?.title || '',
      hasEncryptToggle: !!document.getElementById('setting-encrypt'),
      encryptChecked: (document.getElementById('setting-encrypt') || {}).checked
    };
    var pre = document.createElement('pre');
    pre.textContent = 'P:' + JSON.stringify(r);
    document.body.appendChild(pre);
  }, 2200);
});
</script>
`;

const OVERLAY_MOCK = `
<script src="__fx_mock.js"></script>
<script>
window.suira.capture.getData = async function () {
  var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1440" height="810">'
    + '<rect width="1440" height="810" fill="#e8edf5"/>'
    + '<rect x="60" y="60" width="1320" height="120" rx="10" fill="#ffffff"/>'
    + '<text x="90" y="130" font-family="sans-serif" font-size="28" fill="#4a5568">SAMPLE</text>'
    + '</svg>';
  return { dataUrl: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg),
           displayId: 1, bounds:{x:0,y:0,width:1440,height:810},
           size:{width:1440,height:810}, scaleFactor:1, source:'test' };
};
window.suira.capture.finish = async function () { return { ok:true, item:{id:'cap1'}, output:{ id:'o1', text:'OCR' } }; };
</script>
<script src="overlay.js"></script>
`;

const PROBE_OVERLAY = `
<script>
window.addEventListener('load', function () {
  setTimeout(function () {
    var sc = document.getElementById('screen-canvas');
    var g = sc.getContext('2d');
    function px(x,y){ var d=g.getImageData(x,y,1,1).data; return [d[0],d[1],d[2],d[3]]; }
    var out = {
      canvasW: sc.width, canvasH: sc.height,
      hasImage: !!(typeof state!=='undefined' && state.image),
      topLeft: px(2,2),
      ocrPanelExists: !!document.getElementById('ocr-result')
    };
    var pre = document.createElement('pre');
    pre.textContent = 'R:' + JSON.stringify(out);
    document.body.appendChild(pre);
  }, 2200);
});
</script>
`;

const PROBE_FLOW = `
<script>
window.addEventListener('load', function () {
  var pageMatch = location.search.match(/page=([a-z]+)/);
  var page = pageMatch ? pageMatch[1] : 'shelf';
  var out = {};
  function previewState() {
    var preview = document.getElementById('preview');
    return {
      opened: preview ? !preview.hidden : false,
      title: (document.getElementById('preview-title') || {}).textContent || '',
      kind: (document.getElementById('preview-kind') || {}).textContent || '',
      text: ((document.getElementById('preview-body') || {}).textContent || '').slice(0, 160)
    };
  }
  function emit() {
    var pre = document.createElement('pre');
    pre.textContent = 'L:' + JSON.stringify(out);
    document.body.appendChild(pre);
  }
  if (page === 'library') {
    setTimeout(function () {
      var first = document.querySelector('.library-card');
      if (!first) { emit(); return; }
      var target = first.querySelector('.shelf-card-head b') || first;
      // 1. 点卡片主体打开预览
      target.click();
      out.preview = previewState();
      var cleanupRow = document.getElementById('preview-clean-row');
      out.textCleanupVisible = cleanupRow && !cleanupRow.hidden && cleanupRow.contains(document.getElementById('preview-clean-spacing'));
      // 预览层里的提示必须盖在遮罩之上（toast z-index 高于 preview）
      out.previewZ = Number(getComputedStyle(document.getElementById('preview')).zIndex) || 0;
      out.toastZ = Number(getComputedStyle(document.getElementById('global-toast')).zIndex) || 0;
      // 2. Esc 只关预览层
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      out.closedByEsc = (document.getElementById('preview') || {}).hidden === true;
      // 3. 重新打开后点遮罩关闭
      target.click();
      out.reopened = previewState().opened;
      document.getElementById('preview').click();
      out.closedByMask = (document.getElementById('preview') || {}).hidden === true;
      document.querySelector('.library-card[data-id="i2"] .shelf-card-head').click();
      out.imageCleanupHidden = cleanupRow && cleanupRow.hidden;
      document.getElementById('preview').click();
      target.click();
      out.reopenedTextCleanupVisible = cleanupRow && !cleanupRow.hidden && cleanupRow.contains(document.getElementById('preview-clean-spacing'));
      document.getElementById('preview').click();
      var more = first.querySelector('.lib-menu-toggle');
      var menu = first.querySelector('.lib-menu');
      more.click();
      out.menuOpens = !menu.hidden && more.getAttribute('aria-expanded') === 'true' && Boolean(menu.querySelector('[data-delete]')) && Boolean(first.querySelector('.shelf-card-actions > [data-copy]'));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      out.menuCloses = menu.hidden && more.getAttribute('aria-expanded') === 'false';
      out.singleCaptureEntry = document.querySelectorAll('#page-library #library-capture').length === 1 && !document.querySelector('#library-grid [data-empty-capture]');
      // 4. 粘贴成功路径（commit 文案回显到 toast）
      first.querySelector('[data-paste]').click();
      setTimeout(function () {
        out.pasteToast = (document.getElementById('global-toast') || {}).textContent || '';
        out.commitPayload = window.__lastCommit || null;
        // 5. 粘贴失败路径（主进程返回 error）
        var filesCard = document.querySelector('.library-card[data-id="i5"]');
        if (filesCard) filesCard.querySelector('[data-paste]').click();
        setTimeout(function () {
          out.pasteErrorToast = (document.getElementById('global-toast') || {}).textContent || '';
          emit();
        }, 200);
      }, 200);
    }, 1200);
  } else if (page === 'trail') {
    setTimeout(function () {
      var group=document.querySelector('.trace-group.is-failed .trace-group-toggle');if(group&&group.getAttribute('aria-expanded')!=='true')group.click();var failedStep=document.querySelector('.trace-group.is-failed .trace-step:has([data-trace-retry])');if(failedStep)failedStep.open=true;var retry = document.querySelector('[data-trace-retry]');
      if (retry) retry.click();
      setTimeout(function () {
        out.retryToast = (document.getElementById('global-toast') || {}).textContent || '';
        out.retriedId = window.__lastRetry || '';
        out.rowsAfterRetry = document.querySelectorAll('.trace-group').length;
        emit();
      }, 300);
    }, 1200);
  } else if (page === 'newui') {
    setTimeout(function () {
      // 1. Settings ? popover: standalone settings window, switch to AI tab, verify height > 0 & unchanged on open, Esc closes & restores focus
      var aiTab = document.querySelector('[data-setting-tab="ai"]');
      if (aiTab) aiTab.click();
      setTimeout(function () {
        var voiceCard = document.querySelector('#setting-voice-language') && document.querySelector('#setting-voice-language').closest('.setting-card');
        var helpDetails = voiceCard && voiceCard.querySelector('.setting-help-inline');
        var helpSummary = helpDetails && helpDetails.querySelector('summary');
        var titleRow = voiceCard && voiceCard.querySelector('.setting-title-row');
        var beforeH = titleRow ? titleRow.getBoundingClientRect().height : 0;
        if (helpSummary) { helpSummary.focus(); helpSummary.click(); }
        var afterH = titleRow ? titleRow.getBoundingClientRect().height : 0;
        var helpP = helpDetails && helpDetails.querySelector('p');
        var popH = helpP ? helpP.getBoundingClientRect().height : 0;
        out.helpTitleVisible = beforeH > 10;
        out.helpPopoverVisible = popH > 10;
        out.helpOpened = Boolean(helpDetails && helpDetails.open);
        out.helpNoPush = beforeH > 10 && Math.abs(afterH - beforeH) < 2;
        out.helpText = helpP ? helpP.textContent : '';
        var voiceProviderSel = document.getElementById('setting-voice-language');
        if (voiceProviderSel) voiceProviderSel.focus();
        var activeEl = document.activeElement;
        out.helpMovedFocusToCardControl = Boolean(
          activeEl && activeEl !== document.body && activeEl !== helpSummary && voiceCard && voiceCard.contains(activeEl)
        );
        (activeEl || document).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        out.helpClosedEsc = Boolean(helpDetails && !helpDetails.open);
        out.helpFocusRestored = document.activeElement === helpSummary;

        // 2. General tab tools accordions: snippets, layout, recipes
        var genTab = document.querySelector('[data-setting-tab="general"]');
        if (genTab) genTab.click();
        document.querySelectorAll('#recipe-settings details, #snippets-card details, #window-layout-card details').forEach(function (d) { d.open = true; });
        setTimeout(function () {
          var addStepBtn = document.getElementById('recipe-add-step');
          if (addStepBtn) addStepBtn.click();
          var stepRows = document.querySelectorAll('#recipe-steps .recipe-step');
          if (stepRows.length >= 2) {
            var s0Selects = stepRows[0].querySelectorAll('select');
            var s1Selects = stepRows[1].querySelectorAll('select');
            if (s0Selects[0]) { s0Selects[0].value = 'text.clean'; s0Selects[0].dispatchEvent(new Event('change', { bubbles: true })); }
            if (s0Selects[1]) { s0Selects[1].value = 'continue'; s0Selects[1].dispatchEvent(new Event('change', { bubbles: true })); }
            if (s1Selects[0]) { s1Selects[0].value = 'text.convert.json'; s1Selects[0].dispatchEvent(new Event('change', { bubbles: true })); }
            if (s1Selects[1]) { s1Selects[1].value = 'stop'; s1Selects[1].dispatchEvent(new Event('change', { bubbles: true })); }
          }
          var sbIn = document.getElementById('recipe-sandbox-input');
          var sbRun = document.getElementById('recipe-sandbox-run');
          if (sbIn) sbIn.value = '{bad json}';
          if (sbRun) sbRun.click();

          var trig = document.getElementById('snippet-trigger');
          var body = document.getElementById('snippet-body');
          var saveBtn = document.getElementById('snippet-save-btn');
          var layoutBtn = document.querySelector('[data-workspace-layout="ide-browser-60-40"]');
          var focusBtn = document.getElementById('window-focus-mode-btn');
          var isVis = function (el) {
            if (!el) return false;
            var r = el.getBoundingClientRect();
            var cs = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0;
          };
          out.toolsControlsVisible = [sbIn, sbRun, saveBtn, layoutBtn, focusBtn].every(isVis);
          if (trig && body && saveBtn) {
            trig.value = ';sig';
            body.value = 'Best regards';
            saveBtn.click();
          }
          if (layoutBtn) layoutBtn.click();
          if (focusBtn) focusBtn.click();

          setTimeout(function () {
            out.sandboxOut = (document.getElementById('recipe-sandbox-output') || {}).textContent || '';
            out.sandboxReqText = window.__lastRecipePreview ? window.__lastRecipePreview.text : '';
            out.sandboxReqSteps = window.__lastRecipePreview ? window.__lastRecipePreview.steps : [];
            out.snippetSaved = window.__lastSnippetSave || null;
            out.snippetListText = (document.getElementById('snippet-list') || {}).textContent || '';
            out.layoutCalled = window.__lastLayout || '';
            out.focusCalls = window.__focusCalls || 0;
            out.toolsToast = (document.getElementById('global-toast') || {}).textContent || '';
            // 3. Calendar page: WebCal subscription list error + retry + remove error
            document.querySelectorAll('.page').forEach(function (p) { p.classList.toggle('is-active', p.id === 'page-calendar'); });
            window.WorkspaceUI && window.WorkspaceUI.open('calendar');
            setTimeout(function () {
              var subsBtn = document.getElementById('calendar-subs-btn');
              if (subsBtn) subsBtn.click();
              setTimeout(function () {
                out.calListErrToast = (document.getElementById('global-toast') || {}).textContent || '';
                if (subsBtn) subsBtn.click(); // close
                if (subsBtn) subsBtn.click(); // reopen -> 2nd call succeeds with 1 sub
                setTimeout(function () {
                  out.calSubRows = document.querySelectorAll('.calendar-sub-row').length;
                  var delBtn = document.querySelector('.calendar-sub-row button');
                  if (delBtn) delBtn.click();
                  setTimeout(function () {
                    out.calRemoveId = window.__lastCalSubRemove || '';
                    out.calRemoveErrToast = (document.getElementById('global-toast') || {}).textContent || '';
                    emit();
                  }, 180);
                }, 180);
              }, 180);
            }, 200);
          }, 220);
        }, 200);
      }, 220);
    }, 800);
  }
});
</script>
`;

function buildFixtures() {
  fs.writeFileSync(path.join(FIXTURES, '__fx_mock.js'), MOCK, 'utf8');

  const indexHtml = fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'index.html'), 'utf8')
    .replace('<script src="workspace.js"></script>', '<script src="__fx_mock.js"></script><script src="workspace.js"></script>')
    .replace('</body>', `<script>
window.addEventListener('DOMContentLoaded', function () {
  var m = location.search.match(/page=([a-z]+)/);
  var target = m ? m[1] : 'shelf';
  setTimeout(function () {
    var nav = document.querySelector('.nav-item[data-page="' + target + '"]');
    if (nav) nav.click();
    if (target === 'shelf') {
      setTimeout(function () {
        var first = document.querySelector('#task-list .task-jewel[data-id]');
        if (first) first.click();
      }, 180);
    }
    if(target==='trail'){navigate('library');setTimeout(()=>{openPreview('i2');document.getElementById('preview-trail').open=true;},180);}
  }, 120);
});
</script>` + PROBE_MAIN + PROBE_FLOW + '</body>');
  probes.push(...writeFixture(path.join(FIXTURES, '__fx_main.html'), indexHtml));

  const overlayHtml = fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'overlay.html'), 'utf8')
    .replace('<script src="overlay.js"></script>', OVERLAY_MOCK)
    .replace('</body>', PROBE_OVERLAY + '</body>');
  probes.push(...writeFixture(path.join(FIXTURES, '__fx_overlay.html'), overlayHtml));

  const qpMock = MOCK.replace(
    "search:{ query: async()=>[] }",
    ''
  ) + `
window.suira.search = { query: async (q) => {
  var all = [
    { id:'cmd.capture', kind:'command', title:'区域截图', subtitle:'框选屏幕区域并标注', action:'capture' },
    { id:'cmd.shelf', kind:'command', title:'任务匣', subtitle:'接住待处理的内容', action:'navigate:shelf' },
    { id:'cmd.ocr', kind:'command', title:'截图提字', subtitle:'截图后离线识别文字', action:'recipe:capture-to-text' }
  ];
  return q ? all : [];
} };
window.suira.recipes = { list: async()=>[], run: async()=>({ ok:true, steps:[], output:null }) };
window.suira.returnTo = {
  target: async () => ({ hwnd:'854172', pid:28748, processName:'WINWORD', title:'季度报告.docx', processStartedAt:1792597649451, elevated:false }),
  commit: async () => ({ ok:true, copied:true, canPaste:false, message:'已复制，请手动粘贴到原窗口' })
};
window.suira.quick.openApp = async () => ({ ok:true });
// 38 键面板的键位表由主进程 lib/keybindings.js 提供，fixture 里照抄同一份布局
window.suira.panel = {
  state: async () => {
    var rows = [
      ['1','2','3','4','5','6','7','8','9','0','-','='],
      ['Q','W','E','R','T','Y','U','I','O','P'],
      ['A','S','D','F','G','H','J','K','L'],
      ['Z','X','C','V','B','N','M']
    ];
    var bound = { O:'ocr', P:'pin', D:'desktop', L:'lock', Z:'capture', X:'clipboard', V:'text-clean', B:'capture-translate' };
    var planned = { S:'录屏', G:'长截图', T:'文本翻译', W:'壁纸', I:'改图', F:'日历', N:'速记', M:'Markdown' };
    var keys = [];
    rows.forEach(function (row, rowIndex) {
      row.forEach(function (key) {
        var actionId = bound[key] || '';
        var plannedLabel = planned[key] || '';
        keys.push({
          key: key, row: rowIndex, actionId: actionId,
          label: plannedLabel || (actionId ? actionId : ''),
          hint: '', state: actionId ? 'bound' : plannedLabel ? 'unimplemented' : 'unbound'
        });
      });
    });
    return { rows: rows, keys: keys, count: 38, tools: [
      { id:'capture', label:'截图', hint:'框选屏幕区域', implemented:true },
      { id:'ocr', label:'提取文字', hint:'离线 OCR', implemented:true },
      { id:'shelf', label:'任务匣', hint:'临时收集', implemented:true, open:'shelf' },
      { id:'record', label:'录屏', hint:'尚未实现', implemented:false }
    ] };
  },
  run: async (actionId) => ({ ok: true, message: '已执行 ' + actionId })
};
window.suira.apps = {
  list: async () => ([
    { name:'计算器', filePath:'C:\\Demo\\calc.lnk' },
    { name:'记事本', filePath:'C:\\Demo\\notepad.lnk' },
    { name:'Visual Studio Code', filePath:'C:\\Demo\\vscode.lnk' }
  ]),
  icons: async () => ({})
};
`;
  const qpHtml = fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'quickpanel.html'), 'utf8')
    .replace('<script defer src="quickpanel.js"></script>', '<script defer src="__fx_qp_mock.js"></script>$&')
    .replace('</body>', `<script>
window.addEventListener('load', function () {
  setTimeout(function () {
    // 模拟面板被唤起：主进程已记录目标窗口，面板收到 quick:shown
    var cbs = (handlers['quick:shown'] || []);
    for (var i = 0; i < cbs.length; i++) { try { cbs[i](); } catch (e) {} }
  }, 300);
});
</script>
<script>
// 记录空白态：38 键面板应在未搜索时完整显示
window.addEventListener('load', function () {
  setTimeout(function () {
    window.__before = {
      keys: document.querySelectorAll('.key').length,
      rows: document.querySelectorAll('.key-row').length,
      boundKeys: document.querySelectorAll('.key.is-bound').length,
      keysHidden: document.getElementById('key-grid').hidden,
      commandHidden: document.getElementById('command-section').hidden,
      modeChip: (document.getElementById('mode-chip') || {}).textContent || ''
    };
    // 空格切到应用面板
    document.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    setTimeout(function () {
      window.__apps = {
        appItems: document.querySelectorAll('.app-item').length,
        appsHidden: document.getElementById('apps-panel').hidden,
        keysHidden: document.getElementById('key-grid').hidden,
        modeChip: (document.getElementById('mode-chip') || {}).textContent || ''
      };
      // 再按空格切回动作面板
      document.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      setTimeout(function () {
        window.__back = {
          keysHidden: document.getElementById('key-grid').hidden,
          appsHidden: document.getElementById('apps-panel').hidden
        };
        // 工具箱
        document.getElementById('toolbox').click();
        setTimeout(function () {
          window.__tools = {
            toolItems: document.querySelectorAll('.tool-item').length,
            todoItems: document.querySelectorAll('.tool-item.is-todo').length,
            toolboxHidden: document.getElementById('toolbox-panel').hidden
          };
          document.getElementById('toolbox').click();
          setTimeout(function () {
            var input = document.getElementById('search');
            input.value = 'rwx';
            input.dispatchEvent(new Event('input', { bubbles: true }));
          }, 120);
        }, 200);
      }, 200);
    }, 200);
  }, 900);
});
</script>
<script>
window.addEventListener('load', function () {
  setTimeout(function () {
    var out = {
      before: window.__before || {},
      apps: window.__apps || {},
      back: window.__back || {},
      tools: window.__tools || {},
      commandSectionHidden: document.getElementById('command-section').hidden,
      commandItems: document.querySelectorAll('.command-item').length,
      hasContextStrip: !!document.querySelector('.context-strip'),
      hasKeyLabels: !!document.querySelector('.key-label')
    };
    var pre = document.createElement('pre');
    pre.textContent = 'Q:' + JSON.stringify(out);
    document.body.appendChild(pre);
  }, 3000);
});
</script>
</body>`);
  probes.push(...writeFixture(path.join(FIXTURES, '__fx_qp.html'), qpHtml));
  fs.writeFileSync(path.join(FIXTURES, '__fx_qp_mock.js'), qpMock, 'utf8');
}

const { startSharedBrowser, dumpDomVirtual } = require('../tools/cdp-browser');

let sharedChromePort = Number(process.env.SUIRA_SHARED_CHROME_PORT || 0);
const domCache = new Map();

function parseWindowSize(extraArgs = []) {
  let width = 1180;
  let height = 820;
  for (const arg of extraArgs) {
    const m = /^--window-size=(\d+),(\d+)$/.exec(String(arg || ''));
    if (m) { width = Number(m[1]); height = Number(m[2]); }
  }
  return { width, height };
}

async function runChrome(file, extraArgs = [], query = '') {
  const { width, height } = parseWindowSize(extraArgs);
  const key = `${file}|${width}x${height}|${query}`;
  if (domCache.has(key)) return domCache.get(key);
  const promise = dumpDomVirtual(url(path.join(FIXTURES, file)) + query, {
    port: sharedChromePort,
    width,
    height,
    virtualTimeBudget: 6000
  });
  domCache.set(key, promise);
  return promise;
}

function probe(html, prefix) {
  const marker = prefix + ':{';
  const start = html.indexOf(marker);
  if (start < 0) throw new Error('未找到探针输出（页面可能渲染失败）');
  const from = start + prefix.length + 1;
  // 按大括号配对提取，避免嵌套对象被非贪婪正则截断
  let depth = 0, inString = false, escaped = false, end = -1;
  for (let i = from; i < html.length; i += 1) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  if (end < 0) throw new Error('探针输出不完整');
  return JSON.parse(html.slice(from, end));
}

const { writeFixture } = require('../tools/browser-fixture');
const probes = [];
(async () => {
let ownedBrowser = null;
try {
  buildFixtures();
  if (!sharedChromePort) {
    ownedBrowser = await startSharedBrowser();
    sharedChromePort = ownedBrowser.port;
  }

  // Pre-render all unique pages concurrently (max 3 tabs at a time on the shared Chrome)
  // so every assertion below stays identical while total wall time drops by >20x.
  const jobs = [
    ['__fx_main.html', [], '?page=shelf'],
    ['__fx_main.html', [], '?page=library'],
    ['__fx_main.html', [], '?page=trail'],
    ['__fx_main.html', [], '?tool=settings&tab=shortcuts&page=settings'],
    ['__fx_main.html', [], '?tool=settings&tab=shortcuts&page=settings&momentary=off'],
    ['__fx_main.html', [], '?tool=settings&page=newui'],
    ['__fx_overlay.html', ['--window-size=1440,810'], ''],
    ['__fx_qp.html', ['--window-size=720,620'], '']
  ];
  let idx = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (idx < jobs.length) {
      const [file, extraArgs, query] = jobs[idx++];
      await runChrome(file, extraArgs, query);
    }
  }));

  console.log('\n== 主窗口四页面渲染断言 ==');
  const shelf = probe(await runChrome('__fx_main.html', [], '?page=shelf'), 'P');
  t('任务总览：3 个任务序块', () => assert.strictEqual(shelf.taskRows, 3));
  t('任务详情：点进后渲染 3 条内容', () => assert.strictEqual(shelf.shelfRows, 3));
  t('任务详情：图片项内嵌 OCR 识别块', () => assert.strictEqual(shelf.ocrBadges, 1));
  t('任务详情：桌面现场微缩屏已挂载', () => assert.strictEqual(shelf.hasSceneDeck, true));
  t('任务详情：不展示处理轨迹或回贴入口', () => assert.strictEqual(shelf.taskClutter, 0));
  t('任务匣：任意时刻只显示一个页面', () => assert.strictEqual(shelf.visiblePageCount, 1));
  t('任务匣：无横向溢出', () => assert.strictEqual(shelf.bodyOverflowX, 0));
  t('任务匣：导航高亮唯一', () => assert.strictEqual(shelf.navActive, 1));
  t('任务匣：自动整理文字后不再出现手动「整理文字」按钮', () => assert.strictEqual(shelf.recipeButtons, 0, 'recipeButtons=' + shelf.recipeButtons));
  t('主窗口可用拼音搜索接口', () => assert.strictEqual(shelf.hasSearchApi, true));

  const lib = probe(await runChrome('__fx_main.html', [], '?page=library'), 'P');
  t('内容库：渲染 5 张内容卡', () => assert.strictEqual(lib.libraryCards, 5));
  t('内容库：每张卡都有收藏按钮', () => assert.strictEqual(lib.fixButtons, 5));
  t('内容库：已收藏的条目显示「收藏」标记', () => assert.strictEqual(lib.pinMarks, 1));
  t('内容库：收藏按钮文案随状态切换', () => {
    assert.ok(lib.fixButtonTexts.includes('取消收藏'), '已收藏项应显示「取消收藏」');
    assert.ok(lib.fixButtonTexts.filter((x) => x === '收藏').length >= 1, '未收藏项应显示「收藏」');
  });
  t('内容库：有「清空剪贴板记录」按钮', () => assert.strictEqual(lib.clearButton, true));
  t('内容库：当前页正确', () => assert.strictEqual(lib.activePage, 'page-library'));
  t('内容库：每张卡片主体都能打开预览', () => assert.strictEqual(lib.previewCards, 5));
  t('内容库：每张卡都有「粘贴」按钮', () => {
    assert.strictEqual(lib.pasteButtons, 5);
    assert.ok(lib.pasteButtonTexts.every((x) => x === '粘贴'), '实际: ' + lib.pasteButtonTexts.join(','));
  });
  t('内容库：文件条目额外提供「所在文件夹」', () => assert.strictEqual(lib.revealButtons, 1));
  t('内容库：预览层已挂载且默认隐藏', () => {
    assert.strictEqual(lib.previewOverlay, true);
    assert.strictEqual(lib.previewHidden, true);
    assert.strictEqual(lib.previewBody, true);
  });

  const trail = probe(await runChrome('__fx_main.html', [], '?page=trail'), 'P');
  t('内容详情：只显示本条内容及派生结果的处理链', () => assert.strictEqual(trail.trailRows, 1));
  t('内容详情：不再显示独立页面的统计区', () => assert.strictEqual(trail.summaryCards, 0));
  t('处理轨迹：失败记录有独立样式', () => assert.strictEqual(trail.failedRows, 1));
  t('处理轨迹：只有失败行带「重试」按钮', () => {
    assert.strictEqual(trail.retryButtons, 1);
    assert.deepStrictEqual(trail.retryButtonTexts, ['重试这一步']);
  });

  console.log('\n== 内容库预览 / 粘贴 / 轨迹重试交互断言 ==');
  const libFlow = probe(await runChrome('__fx_main.html', [], '?page=library'), 'L');
  t('内容库：点卡片主体打开预览并显示全文', () => {
    assert.strictEqual(libFlow.preview.opened, true);
    assert.strictEqual(libFlow.preview.kind, '文字');
    assert.ok(libFlow.preview.title.includes('产品需求摘要'), '实际标题: ' + libFlow.preview.title);
    assert.ok(libFlow.preview.text.includes('顺手接住'), '预览正文应包含全文: ' + libFlow.preview.text);
  });
  t('内容库：Esc 只关闭预览层', () => {
    assert.strictEqual(libFlow.closedByEsc, true);
  });
  t('内容库：文字、图片、文字切换时正确保留整理并复制入口', () => {
    assert.strictEqual(libFlow.textCleanupVisible, true);
    assert.strictEqual(libFlow.imageCleanupHidden, true);
    assert.strictEqual(libFlow.reopenedTextCleanupVisible, true);
  });
  t('内容库：更多菜单可开关，截图只保留页头入口', () => {
    assert.strictEqual(libFlow.menuOpens, true);
    assert.strictEqual(libFlow.menuCloses, true);
    assert.strictEqual(libFlow.singleCaptureEntry, true);
  });
  t('内容库：点遮罩关闭预览层', () => {
    assert.strictEqual(libFlow.reopened, true);
    assert.strictEqual(libFlow.closedByMask, true);
  });
  t('内容库：预览层里的 toast 提示层级高于遮罩', () => {
    assert.ok(libFlow.toastZ > libFlow.previewZ, `toast=${libFlow.toastZ} preview=${libFlow.previewZ}`);
  });
  t('内容库：「粘贴」调用 returnTo.commit({intent:"return-and-paste"})', () => {
    assert.ok(libFlow.commitPayload, '未调用 returnTo.commit');
    assert.strictEqual(libFlow.commitPayload.itemId, 'i1');
    assert.strictEqual(libFlow.commitPayload.intent, 'return-and-paste');
  });
  t('内容库：粘贴成功 toast 显示主进程 message', () => {
    assert.strictEqual(libFlow.pasteToast, '已复制，切回目标后粘贴');
  });
  t('内容库：粘贴失败 toast 显示主进程 error', () => {
    assert.strictEqual(libFlow.pasteErrorToast, '目标窗口已关闭');
  });

  const trailFlow = probe(await runChrome('__fx_main.html', [], '?page=trail'), 'L');
  t('处理轨迹：展开步骤后重试调用 executions.retry 并反馈结果', () => {
    assert.strictEqual(trailFlow.retriedId, 'e4');
    assert.strictEqual(trailFlow.retryToast, '这一步已重新处理');
    assert.strictEqual(trailFlow.rowsAfterRetry, 1);
  });

  const set = probe(await runChrome('__fx_main.html', [], '?tool=settings&tab=shortcuts&page=settings'), 'P');
  t('设置：当前页正确', () => assert.strictEqual(set.activePage, 'page-settings'));
  t('设置：包含启动台、长截图和语音输入的九个改键输入框', () => assert.strictEqual(set.shortcutInputs, 9));
  t('设置：改键框显示当前键位（Ctrl + Alt + Space）', () => {
    assert.ok(set.quickKeyValue.includes('Ctrl'), '实际: ' + set.quickKeyValue);
    assert.ok(set.quickKeyValue.includes('Space'), '实际: ' + set.quickKeyValue);
  });
  t('设置：注册成功的键显示「已生效」', () => assert.match(set.quickStatus, /已生效/));
  t('设置：注册失败的键显示错误并带错误样式', () => {
    assert.match(set.captureStatus, /占用|失败/);
    assert.ok(set.captureStatusClass.includes('is-error'), '实际 class: ' + set.captureStatusClass);
  });
  t('设置：按住型唤起输入框与状态元素存在', () => {
    assert.ok(set.momentaryKeyValue.includes('Ctrl'), '实际: ' + set.momentaryKeyValue);
    assert.ok(set.momentaryKeyValue.includes('Space'), '实际: ' + set.momentaryKeyValue);
    assert.strictEqual(set.hasMomentaryStatus, true);
    assert.match(set.momentaryStatus, /按住生效，松手收起/);
  });
  t('设置：面板布局轮换状态元素存在且已生效', () => {
    assert.strictEqual(set.hasPanelCycleStatus, true);
    assert.match(set.panelCycleStatus, /已生效/);
  });
  t('设置：钉图显隐状态元素存在且已生效', () => {
    assert.strictEqual(set.hasPinnedToggleStatus, true);
    assert.match(set.pinnedToggleStatus, /已生效/);
  });
  t('设置：剪贴板历史条输入框与状态元素存在且已生效', () => {
    assert.strictEqual(set.hasClipboardBarStatus, true);
    assert.ok(set.clipboardBarKeyValue.includes('Ctrl'), '实际: ' + set.clipboardBarKeyValue);
    assert.ok(set.clipboardBarKeyValue.includes('V'), '实际: ' + set.clipboardBarKeyValue);
    assert.match(set.clipboardBarStatus, /已生效/);
  });
  t('设置：新增四个键位都有「清除绑定」', () => {
    assert.strictEqual(set.momentaryClear, true);
    assert.strictEqual(set.panelCycleClear, true);
    assert.strictEqual(set.pinnedToggleClear, true);
    assert.strictEqual(set.clipboardBarClear, true);
  });
  t('设置：恢复默认按钮覆盖全部快捷键', () => assert.match(set.restoreTitle, /全部快捷键/));
  t('设置：加密开关存在且默认开启', () => {
    assert.strictEqual(set.hasEncryptToggle, true);
    assert.strictEqual(set.encryptChecked, true);
  });

  const setOff = probe(await runChrome('__fx_main.html', [], '?tool=settings&tab=shortcuts&page=settings&momentary=off'), 'P');
  t('设置：按住型侦测未运行时显示原因与警告/错误样式', () => {
    assert.match(setOff.momentaryStatus, /按住型侦测未运行/);
    assert.ok(!/按住型侦测未运行：按住型侦测未运行/.test(setOff.momentaryStatus), '不应重复拼接同一句：' + setOff.momentaryStatus);
    assert.ok(/is-error|is-warn/.test(setOff.momentaryStatusClass), '实际 class: ' + setOff.momentaryStatusClass);
  });

  const newUi = probe(await runChrome('__fx_main.html', [], '?tool=settings&page=newui'), 'L');
  t('设置：? 帮助浮层可见且不撑开标题行、Esc 关闭后恢复焦点且完整说明离线处理、时长与指令范围', () => {
    assert.strictEqual(newUi.helpTitleVisible, true);
    assert.strictEqual(newUi.helpPopoverVisible, true);
    assert.strictEqual(newUi.helpOpened, true);
    assert.strictEqual(newUi.helpNoPush, true);
    assert.strictEqual(newUi.helpMovedFocusToCardControl, true);
    assert.strictEqual(newUi.helpClosedEsc, true);
    assert.strictEqual(newUi.helpFocusRestored, true);
    assert.match(newUi.helpText, /本机内存/);
    assert.match(newUi.helpText, /120 秒/);
    assert.match(newUi.helpText, /只交给本机模型/);
  });
  t('工具页：短语与布局控件位于可见工具分类下，试跑按步骤策略传参并逐行标注状态', () => {
    assert.strictEqual(newUi.toolsControlsVisible, true);
    assert.strictEqual(newUi.sandboxReqText, '{bad json}');
    assert.strictEqual(newUi.sandboxReqSteps.length, 2);
    assert.strictEqual(newUi.sandboxReqSteps[0].action, 'text.clean');
    assert.strictEqual(newUi.sandboxReqSteps[0].onError, 'continue');
    assert.strictEqual(newUi.sandboxReqSteps[1].action, 'text.convert.json');
    assert.strictEqual(newUi.sandboxReqSteps[1].onError, 'stop');
    const lines = newUi.sandboxOut.split('\n');
    assert.match(lines[0] || '', /^1\..*失败，已继续/);
    assert.match(lines[1] || '', /^2\..*失败，已停止/);
    assert.strictEqual(newUi.snippetSaved?.trigger, ';sig');
    assert.match(newUi.snippetListText, /;sig/);
    assert.strictEqual(newUi.layoutCalled, 'ide-browser-60-40');
    assert.strictEqual(newUi.focusCalls, 1);
    assert.match(newUi.toolsToast, /专注模式/);
  });
  t('日历页：WebCal 订阅列表与退订失败时会向界面反馈错误', () => {
    assert.match(newUi.calListErrToast, /读取订阅列表失败/);
    assert.strictEqual(newUi.calSubRows, 1);
    assert.strictEqual(newUi.calRemoveId, 'sub1');
    assert.match(newUi.calRemoveErrToast, /退订失败测试/);
  });

  console.log('\n== 截图覆盖层渲染断言 ==');
  const ov = probe(await runChrome('__fx_overlay.html', ['--window-size=1440,810']), 'R');
  t('屏幕画面已绘制（canvas 非默认 300x150）', () => {
    assert.ok(ov.canvasW > 1000, 'canvasW=' + ov.canvasW);
    assert.ok(ov.canvasH > 500, 'canvasH=' + ov.canvasH);
  });
  t('canvas 像素等于注入的截图背景色 #E8EDF5', () => {
    assert.deepStrictEqual(ov.topLeft.slice(0, 3), [232, 237, 245]);
  });
  t('截图图像已成功加载', () => assert.strictEqual(ov.hasImage, true));
  t('OCR 结果面板已挂载', () => assert.strictEqual(ov.ocrPanelExists, true));

  console.log('\n== 38 键动作面板渲染断言 ==');
  const qp = probe(await runChrome('__fx_qp.html', ['--window-size=720,620']), 'Q');
  t('面板渲染 38 个键位', () => assert.strictEqual(qp.before.keys, 38));
  t('键位按 4 行排列（12/10/9/7）', () => assert.strictEqual(qp.before.rows, 4));
  t('已实现动作显示为彩色绑定键', () => assert.strictEqual(qp.before.boundKeys, 8));
  t('未搜索时键位面板可见', () => assert.strictEqual(qp.before.keysHidden, false));
  t('未搜索时命令区隐藏', () => assert.strictEqual(qp.before.commandHidden, true));
  t('默认模式标记为「动作」', () => assert.strictEqual(qp.before.modeChip, '动作'));
  t('空格切到应用面板：应用图标网格渲染 3 个', () => assert.strictEqual(qp.apps.appItems, 3));
  t('空格切到应用面板：应用面板可见、键位面板隐藏', () => {
    assert.strictEqual(qp.apps.appsHidden, false);
    assert.strictEqual(qp.apps.keysHidden, true);
  });
  t('空格切到应用面板：模式标记变为「应用」', () => assert.strictEqual(qp.apps.modeChip, '应用'));
  t('再按空格返回动作面板', () => {
    assert.strictEqual(qp.back.keysHidden, false);
    assert.strictEqual(qp.back.appsHidden, true);
  });
  t('工具箱是独立入口，渲染工具网格', () => assert.ok(qp.tools.toolItems >= 4, 'toolItems=' + qp.tools.toolItems));
  t('未实现的工具显示明确状态（不放假按钮）', () => assert.strictEqual(qp.tools.todoItems, 1));
  t('输入拼音首字母后显示命令区', () => assert.strictEqual(qp.commandSectionHidden, false));
  t('命令结果渲染出 3 条', () => assert.strictEqual(qp.commandItems, 3));
  t('面板已移除底部内容条', () => assert.strictEqual(qp.hasContextStrip, false));
  t('按键说明已收进悬浮提示', () => assert.strictEqual(qp.hasKeyLabels, false));

  console.log('\n== 配色与开关实现断言 ==');
  // 配色统一走 Radix：theme.css 定义色阶，styles.css 只引用语义令牌
  const css = fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'styles.css'), 'utf8');
  const theme = fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'theme.css'), 'utf8');
  t('主窗口接入共享主题（theme.css 先于 styles.css）', () => {
    const html = fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'index.html'), 'utf8');
    assert.ok(html.indexOf('theme.css') < html.indexOf('styles.css'));
  });
  t('中性色：Radix slate 阶', () => assert.ok(/--slate-12: #1c2024/i.test(theme)));
  t('强调色：Radix Iris，blue 只保留分类色', () => {
    assert.ok(/--accent-9:\s*#18181b/i.test(theme));
    assert.ok(/--accent:\s*var\(--accent-9\)/.test(theme));
    assert.ok(/--kind-blue:\s*var\(--blue-11\)/.test(theme));
  });
  t('styles.css 不再自带色板（引用语义令牌）', () => {
    assert.ok(!/--mist:/.test(css));
    assert.ok(/var\(--ink\)/.test(css));
  });
  t('界面文案不使用中点分隔符', () => {
    for (const file of ['index.html', 'clipboardbar.html', 'quickpanel.html', 'overlay.html']) {
      // Approved PAYATHON 2026 license surface copy is validated separately by test-license-flow/test-eight-ui-fixes.
      const text = fs.readFileSync(path.join(PROJECT_ROOT, 'src', file), 'utf8')
        .replace(/免费版 · 升级 Pro/g, '')
        .replace(/随序 Pro · 永久买断已生效/g, '');
      assert.ok(!text.includes('·'), file + ' 仍含中点');
    }
  });
  t('基础壳层和浮层字号限定为四档（12/13/15/20）', () => {
    // Workbench page styles were moved into this file without changing their typography.
    const pageStyles = css.indexOf('/* Workbench pages */');
    assert.ok(pageStyles > 0, '基础壳层和页面样式的分界缺失');
    const surfaces = [css.slice(0, pageStyles), ...['shelf.css', 'quickpanel.css', 'clipboardbar.css']
      .map(file => fs.readFileSync(path.join(PROJECT_ROOT, 'src', file), 'utf8')
        .replace(/\.tool-pro-badge\s*\{[^}]*\}/g, ''))];
    const sizes = new Set();
    for (const text of surfaces) {
      for (const m of text.matchAll(/font-size:\s*([\d.]+)px/g)) sizes.add(m[1]);
    }
    for (const size of sizes) assert.ok(['12', '13', '15', '20'].includes(size), '出现未收敛字号 ' + size + 'px');
  });
  t('开关用 background-image 实现，不依赖伪元素', () => {
    assert.ok(/input\[type="checkbox"\]\s*\{[\s\S]*?background-image/.test(css));
    assert.ok(!/input\[type="checkbox"\]::after/.test(css), '不应依赖 ::after');
  });
} finally {
  if (ownedBrowser) await ownedBrowser.close().catch(() => {});
  for (const script of probes) fs.rmSync(script, { force: true });
  for (const name of ['__fx_mock.js', '__fx_main.html', '__fx_overlay.html', '__fx_qp.html', '__fx_qp_mock.js']) {
    try { fs.rmSync(path.join(FIXTURES, name), { force: true }); } catch {}
  }
}

console.log('\n========== ' + pass + ' 通过 / ' + fail + ' 失败 ==========');
process.exit(fail ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

