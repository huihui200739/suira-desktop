const themePaint = name => getComputedStyle(document.documentElement).getPropertyValue('--'+name).trim();
const { $, $$ } = (() => ({
  $: (selector, root = document) => root.querySelector(selector),
  $$: (selector, root = document) => Array.from(root.querySelectorAll(selector))
}))();

const root = $('#capture-root');
const editorMode = new URLSearchParams(location.search).get('mode') === 'image-editor';
const captureApi = editorMode ? window.suira.imageEditor : window.suira.capture;
const screenCanvas = $('#screen-canvas');
// 主画布只做 drawImage（放大镜、马赛克取样都走独立的小 canvas），
// 不要开「读写频繁」模式：那会把 canvas 钉死在软件渲染上，
// 4K / 高 DPI 下每帧整屏重绘会明显掉帧。
const screenCtx = screenCanvas.getContext('2d');
const annotationCanvas = $('#annotation-canvas');
const annotationCtx = annotationCanvas.getContext('2d');
const selectionEl = $('#selection');
// 选区外压暗的 4 块矩形（代替 100vmax box-shadow，见 overlay.css）
const dimEls = {
  top: $('#dim-top'),
  right: $('#dim-right'),
  bottom: $('#dim-bottom'),
  left: $('#dim-left')
};
const sizeBadge = $('#size-badge');
const toolDock = $('#tool-dock');
const hint = $('#capture-hint');
const hintBrand = $('.hint-brand span');
const magnifier = $('#magnifier');
const magnifierCanvas = $('#magnifier-canvas');
const magnifierCtx = magnifierCanvas.getContext('2d');
const magnifierSide = magnifierCanvas.width;
const magnifierCoords = $('#magnifier-coords');
const colorSampleCanvas=document.createElement('canvas');colorSampleCanvas.width=colorSampleCanvas.height=1;
const colorSampleCtx=colorSampleCanvas.getContext('2d',{willReadFrequently:true});let colorPoint=null;
function sampleColor(p){if(!state.image||!p)return null;const {x,y}=sourcePoint(p);colorSampleCtx.clearRect(0,0,1,1);colorSampleCtx.drawImage(state.image,x,y,1,1,0,0,1,1);const rgb=[...colorSampleCtx.getImageData(0,0,1,1).data].slice(0,3),hex='#'+rgb.map(v=>v.toString(16).padStart(2,'0')).join('').toUpperCase();return {hex,rgb};}
const actionToast = $('#action-toast');
const textEditor = $('#text-editor');
const textInput = $('#text-input');
const colorPopover = $('#color-popover');
const loadingState = $('#loading-state');
const originalViewer = $('#original-viewer');
const snapPreview = $('#snap-preview');
const snapBadge = $('#snap-badge');
const toolOptions = $('#tool-options');
const toolVariants = $('#tool-variants');
const toolColorSep = $('#tool-color-sep');
const toolOptionsSep = $('#tool-options-sep');
const toolWidths = $('#tool-widths');
const SHAPE_TYPES = ['rect', 'roundRect', 'ellipse', 'triangle', 'diamond', 'star'];
const COLOR_TOOLS = ['pen', 'highlighter', ...SHAPE_TYPES, 'arrow', 'line', 'text', 'steps'];
const WIDTH_TOOLS = ['eraser', 'mosaicBrush', 'pen', 'highlighter', ...SHAPE_TYPES, 'arrow', 'line', 'text', 'blur', 'mosaic'];
const toolStyles = $('#tool-styles');
const moreButton = $('#tool-more');
const toolMenu = $('#tool-menu');
const stickerToggle = $('#sticker-toggle');
const stickerGrid = $('#sticker-grid');
const watermarkPanel = $('#watermark-panel');
const qrPanel = $('#qr-panel');
const annotationDeleteBtn = $('#annotation-delete');
const privacyBtn = $('#privacy-blur-btn');
const privacyFilterBtn = $('#privacy-filter-btn');
const privacyRedactBar = $('#privacy-redact-bar');
const privacyRedactChips = $('#privacy-redact-chips');
const privacyRedactClose = $('#privacy-redact-close');
const PRIVACY_CAT_STORAGE_KEY = 'suira_privacy_redact_cats';
const PRIVACY_CAT_LABELS = { phone: '电话', name: '姓名', email: '邮箱', id: '证件', secret: '密钥/IP' };
const PRIVACY_CAT_DEFAULTS = { phone: true, name: false, email: true, id: true, secret: true };
let privacyRedactCats = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem(PRIVACY_CAT_STORAGE_KEY) || '{}');
    const next = { ...PRIVACY_CAT_DEFAULTS };
    for (const key of Object.keys(PRIVACY_CAT_DEFAULTS)) {
      if (typeof saved?.[key] === 'boolean') next[key] = saved[key];
    }
    return next;
  } catch {
    return { ...PRIVACY_CAT_DEFAULTS };
  }
})();
let privacyScanCache = null;
function savePrivacyRedactCats() {
  try { localStorage.setItem(PRIVACY_CAT_STORAGE_KEY, JSON.stringify(privacyRedactCats)); } catch {}
}
function validPrivacyScanCache() {
  return privacyScanCache &&
    privacyScanCache.showSeq === showSeq &&
    privacyScanCache.selectionRev === selectionRev &&
    state.selection
    ? privacyScanCache : null;
}
function syncPrivacyRedactBar() {
  if (!privacyRedactBar) return;
  const cache = validPrivacyScanCache();
  const counts = {};
  if (cache) {
    for (const m of cache.matches) {
      const cat = m.category || 'secret';
      counts[cat] = (counts[cat] || 0) + 1;
    }
  }
  $$('[data-redact-cat]', privacyRedactBar).forEach((btn) => {
    const cat = btn.dataset.redactCat;
    const on = Boolean(privacyRedactCats[cat]);
    const hitCount = cache ? (counts[cat] || 0) : null;
    btn.classList.toggle('is-on', on);
    btn.classList.toggle('has-hits', Boolean(hitCount && hitCount > 0));
    btn.classList.toggle('is-zero', hitCount === 0);
    btn.setAttribute('aria-pressed', String(on));
    const badge = btn.querySelector('.privacy-chip-count');
    if (badge) {
      badge.textContent = hitCount ? String(hitCount) : '0';
      badge.hidden = !(hitCount && hitCount > 0);
    }
  });
  const open = !privacyRedactBar.hidden;
  privacyFilterBtn?.classList.toggle('is-active', open);
  privacyFilterBtn?.setAttribute('aria-expanded', String(open));
}
function setPrivacyRedactBar(open) {
  if (!privacyRedactBar) return;
  // 离线扫描返回时，用户可能已经切换工具或收起了选项栏。
  if (open && (toolOptions.hidden || privacyFilterBtn.hidden)) return;
  privacyRedactBar.hidden = !open;
  syncPrivacyRedactBar();
  if (open) positionSubBars();
}
const beautifyToggle = $('#beautify-toggle');
const beautifyPopover = $('#beautify-popover');
const beautifyEnabledInput = $('#beautify-enabled');
const beautifyChromeInput = $('#beautify-chrome');
const beautifyPreviewCanvas = $('#beautify-preview');
const beautifySwatches = $('#beautify-swatches');
const OverlayTools = window.SuiraOverlayTools;

const isStroke = type => ['pen','highlighter','eraser','mosaicBrush'].includes(type);
const ANNOTATION_TYPES = ['eraser','mosaicBrush', 'pen', 'highlighter', ...SHAPE_TYPES, 'spotlight', 'arrow', 'line', 'mosaic', 'blur'];
const mosaicModes = [['mosaic', '框选', 'M'], ['mosaicBrush', '涂抹', '']];
const isMosaic = type => mosaicModes.some(([id]) => id === type);
const shapeModes = [
  ['rect', '矩形', 'R'],
  ['roundRect', '圆角', 'R'],
  ['ellipse', '椭圆', 'E'],
  ['triangle', '三角', 'R'],
  ['diamond', '菱形', 'R'],
  ['star', '星形', 'R']
];
const SHAPE_ICONS = {
  rect: '<svg viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="14" rx="1.5"/></svg>',
  roundRect: '<svg viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="14" rx="5.5"/></svg>',
  ellipse: '<svg viewBox="0 0 24 24"><ellipse cx="12" cy="12" rx="8" ry="6"/></svg>',
  triangle: '<svg viewBox="0 0 24 24"><path d="M12 4.5 20 19H4Z"/></svg>',
  diamond: '<svg viewBox="0 0 24 24"><path d="M12 3.5 20.5 12 12 20.5 3.5 12Z"/></svg>',
  star: '<svg viewBox="0 0 24 24"><path d="m12 3.5 2.5 5.3 5.8.7-4.3 4 1.1 5.8L12 16.5l-5.1 2.8 1.1-5.8-4.3-4 5.8-.7Z"/></svg>'
};
const TOOL_STYLES = {
  rect: [['filled', '■', '实心'], ['rounded', '▢', '圆角']],
  roundRect: [['filled', '■', '实心']],
  ellipse: [['filled', '●', '实心']],
  triangle: [['filled', '▲', '实心']],
  diamond: [['filled', '◆', '实心']],
  star: [['filled', '★', '实心']],
  line: [['dashed', '┄', '虚线']],
  highlighter: [['straight', '―', '水平直线']],
  text: [['bold', 'B', '加粗'], ['backdrop', '▣', '文字底色']]
};
const STICKERS = [
  ['✅', '完成'], ['❌', '错误'], ['⚠️', '注意'], ['❗', '重要'], ['❓', '疑问'],
  ['👍', '点赞'], ['⭐', '星星'], ['❤️', '喜欢'], ['🎯', '目标'], ['💡', '灵感'],
  ['➡️', '向右'], ['⬅️', '向左'], ['⬆️', '向上'], ['⬇️', '向下'], ['📌', '图钉'],
  ['😊', '微笑'], ['👀', '关注'], ['🎉', '庆祝'], ['🔥', '热门'], ['🚀', '出发']
];
const stickerFont = '"Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif';
let nextAnnotationId = 1;

const state = {
  payload: null,
  image: null,
  scaleX: 1,
  scaleY: 1,
  selection: null,
  mode: 'select',
  tool: 'pen',
  color: themePaint('drawing-red'),
  lineWidth: 4,
  textWidth: 4,
  styles: { bold: true },
  sticker: STICKERS[0][0],
  folded: false,
  watermark: { enabled: false, text: '' },
  drawing: null,
  annotations: [],
  undoStack: [],
  redoStack: [],
  selectedAnnotationId: null,
  editingTextId: null,
  textAnchor: null,
  steps: 0,
  toastTimer: null,
  dockSide: 'bottom',
  ocrItemId: '',
  // 从 38 键面板进入时的意图（ocr / pin / copy），以及是否已自动推进过
  intent: '',
  intentAutoDone: false,
  // 选区状态机：拖动中（selecting=true）只显示提示条，松开形成有效选区后才显示工具栏
  selecting: false,
  selectionReady: false,
  selectionSnapped: false,
  colorPickActive: false,
  // 智能窗口 / 控件边缘吸附
  snapRects: [],
  snapStack: [],
  snapDepth: 0,
  snapTarget: null,
  // CleanShot X 风格一键美化套壳
  beautify: {
    enabled: false,
    preset: 'aurora',
    padding: 48,
    radius: 18,
    shadow: 'soft',
    windowChrome: false
  }
};

/**
 * 视口 / 指针坐标系缓存。
 * 拖动时每帧重读覆盖层根节点的 getBoundingClientRect() / clientWidth 会强制同步布局，
 * 这里只在启动、窗口 resize 时刷新一次。
 */
const metrics = { left: 0, top: 0, width: 0, height: 0, dpr: 1 };

function refreshMetrics() {
  const rect = root.getBoundingClientRect();
  metrics.left = rect.left;
  metrics.top = rect.top;
  metrics.width = rect.width;
  metrics.height = rect.height;
  metrics.dpr = window.devicePixelRatio || 1;
}

/* 轻量计时埋点：供真机 E2E 读取，不输出到界面 */
let perf = { shownAt: 0, imageReadyAt: 0, firstPointerMs: 0, pointerMoves: 0, framesApplied: 0 };
window.__lastCapturePerf = perf;
// 每次唤起递增；旧的异步加载靠它判断自己是否已经过期
let showSeq = 0;
// 屏幕画面代数（马赛克取色调色板的失效依据）
let imageSerial = 0;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function sourceBox() {
  return (state.payload?.reedit && state.payload.selection) || { x: 0, y: 0, w: metrics.width, h: metrics.height };
}

function sourcePoint(p) {
  const box = sourceBox();
  return {
    x: clamp(Math.round((p.x - box.x) / box.w * state.image.width), 0, state.image.width - 1),
    y: clamp(Math.round((p.y - box.y) / box.h * state.image.height), 0, state.image.height - 1)
  };
}

function point(event) {
  return {
    x: clamp(event.clientX - metrics.left, 0, metrics.width),
    y: clamp(event.clientY - metrics.top, 0, metrics.height)
  };
}

function normSelection(a, b) {
  const left = clamp(Math.min(a.x, b.x), 0, metrics.width);
  const top = clamp(Math.min(a.y, b.y), 0, metrics.height);
  const right = clamp(Math.max(a.x, b.x), 0, metrics.width);
  const bottom = clamp(Math.max(a.y, b.y), 0, metrics.height);
  return { x: left, y: top, w: right - left, h: bottom - top };
}

function normalizeSelection(selection) {
  if (!selection) return null;
  const x1 = clamp(Math.min(selection.x, selection.x + selection.w), 0, metrics.width);
  const y1 = clamp(Math.min(selection.y, selection.y + selection.h), 0, metrics.height);
  const x2 = clamp(Math.max(selection.x, selection.x + selection.w), 0, metrics.width);
  const y2 = clamp(Math.max(selection.y, selection.y + selection.h), 0, metrics.height);
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

/* ---------- 只在值变化时写 DOM，避免拖动期无意义的样式失效 ---------- */

function setHidden(el, hidden) {
  if (el.hidden !== hidden) el.hidden = hidden;
}

function setRootClass(name, enabled) {
  if (root.classList.contains(name) !== enabled) root.classList.toggle(name, enabled);
}

function setHintHidden(hidden) {
  if (hint.classList.contains('is-hidden') !== hidden) hint.classList.toggle('is-hidden', hidden);
}

function hasSelection() {
  const minimum = editorMode ? 1 : 2;
  return Boolean(state.selection && state.selection.w >= minimum && state.selection.h >= minimum);
}

/* 上一次真正写进 DOM 的值：值没变就不碰 DOM */
const lastSelectionBox = { x: NaN, y: NaN, w: NaN, h: NaN };
let lastSizeText = '';

/** 4 块压暗矩形的位置缓存：只在几何变化时写 style。 */
const lastDimBoxes = { top: {}, right: {}, bottom: {}, left: {} };

function setDimBox(name, x, y, w, h) {
  const el = dimEls[name];
  if (!el) return;
  const last = lastDimBoxes[name];
  if (last.x === x && last.y === y && last.w === w && last.h === h) return;
  // At 150% DPI a 1px swatch rounds to 2 device pixels before transform.
  // Paint adjacent boxes at their actual size so they share the same snapped edge.
  if (last.x !== x) el.style.left = x + 'px';
  if (last.y !== y) el.style.top = y + 'px';
  if (last.w !== w) el.style.width = w + 'px';
  if (last.h !== h) el.style.height = h + 'px';
  Object.assign(last, { x, y, w, h });
}

/**
 * 用 4 块矩形把选区外部压暗。
 * 每帧只改边缘条带的几何，比给选区元素 100vmax spread 的 box-shadow
 * （等于每帧重绘整个覆盖层）便宜得多。
 */
function renderDimming(s) {
  const width = metrics.width;
  const height = metrics.height;
  if (!width || !height) return;
  const left = clamp(s.x, 0, width);
  const top = clamp(s.y, 0, height);
  const right = clamp(s.x + s.w, 0, width);
  const bottom = clamp(s.y + s.h, 0, height);
  setDimBox('top', 0, 0, width, top);
  setDimBox('bottom', 0, bottom, width, height - bottom);
  setDimBox('left', 0, top, left, bottom - top);
  setDimBox('right', right, top, width - right, bottom - top);
}

function syncHistoryButtons() {
  const undoBtn = toolDock.querySelector('[data-action="undo"]');
  const redoBtn = toolDock.querySelector('[data-action="redo"]');
  if (undoBtn) undoBtn.disabled = state.undoStack.length === 0;
  if (redoBtn) redoBtn.disabled = state.redoStack.length === 0;
}

function renderSelection() {
  const colorHint = hasSelection() ? '按 Shift+C 复制色值' : '按 Ctrl+C 复制色值';
  if ($('#magnifier-hint').textContent !== colorHint) $('#magnifier-hint').textContent = colorHint;
  if (!hasSelection()) {
    setHidden(selectionEl, true);
    closeProExportGate();
  setHidden(toolDock, true);
    setHidden(toolOptions, true);
    closeCapturePopovers();
    setRootClass('is-selection-adjusting', false);
    if (!state.snapTarget || editorMode || state.drawing) {
      setRootClass('is-dimming', false);
      setRootClass('is-soft-dim', false);
    }
    // 回到「拖动中 / 还没框选」：只留顶部提示条
    setHintHidden(false);
    return;
  }
  const s = state.selection;
  setHidden(selectionEl, false);
  const cropped = editorMode && (s.x > 0 || s.y > 0 || s.w < metrics.width || s.h < metrics.height);
  if (editorMode) setRootClass('has-crop', cropped);
  if (cropped && lastSelectionBox.x !== s.x) {
    sizeBadge.style.setProperty('--crop-left', (metrics.left + s.x) + 'px');
  }
  // 只在几何变化时写 style：拖动合帧后每帧最多 4 次写法，值没变就跳过
  if (lastSelectionBox.x !== s.x) { selectionEl.style.left = `${s.x}px`; lastSelectionBox.x = s.x; }
  if (lastSelectionBox.y !== s.y) { selectionEl.style.top = `${s.y}px`; lastSelectionBox.y = s.y; }
  if (lastSelectionBox.w !== s.w) { selectionEl.style.width = `${s.w}px`; lastSelectionBox.w = s.w; }
  if (lastSelectionBox.h !== s.h) { selectionEl.style.height = `${s.h}px`; lastSelectionBox.h = s.h; }
  selectionEl.classList.toggle('is-top-edge', s.y + (editorMode ? metrics.top : 0) < 32);
  const dim = !editorMode || cropped;
  const softDim = dim && Boolean(state.selectionSnapped);
  if (dim) renderDimming(s);
  const physicalW = Math.max(1, Math.round(s.w * state.scaleX));
  const physicalH = Math.max(1, Math.round(s.h * state.scaleY));
  let sizeText = `${physicalW} × ${physicalH}`;
  if (state.beautify.enabled && OverlayTools) {
    const layout = OverlayTools.computeBeautifyLayout(physicalW, physicalH, state.beautify);
    sizeText = `美化 · ${layout.width} × ${layout.height}`;
  }
  if (sizeLocked) sizeText+='  ·  已锁定';
  if (lastSizeText !== sizeText) { sizeBadge.textContent = sizeText; lastSizeText = sizeText; }
  setRootClass('is-dimming', dim);
  setRootClass('is-soft-dim', softDim);
  // 框选、移动/缩放选区、或正在拖拽绘制标注期间隐藏编辑工具栏，避免遮挡底部或边缘选区；
  // 三分构图线仅在框选或调整选区句柄期间显现，松手进入标注态自动隐藏。
  const isDraggingOverlay = state.selecting
    || state.drawing?.type === 'select'
    || state.drawing?.type === 'move';
  setRootClass('is-selection-adjusting', isDraggingOverlay);
  const showDock = state.selectionReady && !isDraggingOverlay;
  setHintHidden(showDock);
  if (!showDock) {
    if (isDraggingOverlay && toolDock.hidden && toolOptions.hidden && beautifyPopover.hidden &&
        (!ocrLiveDock || ocrLiveDock.hidden) && toolMenu.hidden && stickerGrid.hidden && watermarkPanel.hidden && qrPanel.hidden) return;
    closeProExportGate();
  setHidden(toolDock, true);
    if (ocrLiveDock) ocrLiveDock.hidden = true;
    setHidden(toolOptions, true);
    closeCapturePopovers();
    setHidden(beautifyPopover, true);
    beautifyToggle?.setAttribute('aria-expanded', 'false');
    return;
  }
  if (overlayLive.active) {
    renderOverlayLive();
    return;
  }
  setHidden(toolDock, false);
  syncHistoryButtons();
  positionDock();
  syncToolOptions();
}

const lastSnapBox = { x: NaN, y: NaN, w: NaN, h: NaN };
let lastSnapBadge = '';

function hideSnapPreview() {
  state.snapTarget = null;
  state.snapStack = [];
  state.snapDepth = 0;
  setHidden(snapPreview, true);
  if (!hasSelection()) {
    setRootClass('is-dimming', false);
    setRootClass('is-soft-dim', false);
  }
}

function renderSnapTarget() {
  const target = state.snapTarget;
  if (!target || editorMode || hasSelection() || state.drawing) {
    setHidden(snapPreview, true);
    if (!hasSelection()) {
      setRootClass('is-dimming', false);
      setRootClass('is-soft-dim', false);
    }
    return;
  }
  setHidden(snapPreview, false);
  if (lastSnapBox.x !== target.x) { snapPreview.style.left = `${target.x}px`; lastSnapBox.x = target.x; }
  if (lastSnapBox.y !== target.y) { snapPreview.style.top = `${target.y}px`; lastSnapBox.y = target.y; }
  if (lastSnapBox.w !== target.w) { snapPreview.style.width = `${target.w}px`; lastSnapBox.w = target.w; }
  if (lastSnapBox.h !== target.h) { snapPreview.style.height = `${target.h}px`; lastSnapBox.h = target.h; }
  renderDimming(target);
  setRootClass('is-dimming', true);
  setRootClass('is-soft-dim', true);
  snapPreview.classList.toggle('is-top-edge', target.y < 36);
  const kindLabel = target.kind === 'control' ? '控件' : target.kind === 'window' ? '窗口' : '屏幕';
  const pw = Math.max(1, Math.round(target.w * state.scaleX));
  const ph = Math.max(1, Math.round(target.h * state.scaleY));
  const depthHint = state.snapStack.length > 1 ? ` · 滚轮切层级 (${state.snapDepth + 1}/${state.snapStack.length})` : '';
  const text = `${kindLabel} ${pw} × ${ph}${depthHint}`;
  if (lastSnapBadge !== text) { snapBadge.textContent = text; lastSnapBadge = text; }
}

function updateSnapHover(p) {
  if (editorMode || hasSelection() || state.drawing || !state.snapRects.length || !OverlayTools) {
    hideSnapPreview();
    return;
  }
  const stack = OverlayTools.buildSnapStack(p, state.snapRects, state.payload?.displays, state.payload?.bounds);
  if (!stack.length) { hideSnapPreview(); return; }
  const prev = state.snapTarget;
  const sameStack = stack.length === state.snapStack.length
    && stack.every((item, idx) => item.x === state.snapStack[idx].x && item.y === state.snapStack[idx].y && item.w === state.snapStack[idx].w && item.h === state.snapStack[idx].h);
  state.snapStack = stack;
  if (!sameStack) state.snapDepth = 0;
  else state.snapDepth = clamp(state.snapDepth, 0, stack.length - 1);
  state.snapTarget = stack[state.snapDepth];
  if (!prev || prev.x !== state.snapTarget.x || prev.y !== state.snapTarget.y || prev.w !== state.snapTarget.w || prev.h !== state.snapTarget.h) {
    renderSnapTarget();
  }
}

function cycleSnapDepth(delta) {
  if (editorMode || hasSelection() || state.drawing || state.snapStack.length < 2) return false;
  state.snapDepth = clamp(state.snapDepth + delta, 0, state.snapStack.length - 1);
  state.snapTarget = state.snapStack[state.snapDepth];
  renderSnapTarget();
  return true;
}

/* 工具栏尺寸惰性测量：首次显示时量一次，窗口 resize 时失效。
 * 拖动 / 移动过程中位置计算只用缓存值，不再读 offsetWidth 触发同步布局。 */
const dockMetrics = { width: 0, height: 0 };
const lastDock = { left: NaN, top: NaN };
let dockAvoidingText = false;

function measureDock() {
  if (dockMetrics.width > 0 && dockMetrics.height > 0) return dockMetrics;
  const width = toolDock.offsetWidth;
  const height = toolDock.offsetHeight;
  if (width > 0 && height > 0) {
    dockMetrics.width = width;
    dockMetrics.height = height;
  }
  return dockMetrics;
}

function positionDock() {
  if (!hasSelection() || toolDock.hidden) return;
  if (editorMode) {
    measureDock();
    const left = clamp((metrics.width-dockMetrics.width)/2, 12-metrics.left, innerWidth-metrics.left-dockMetrics.width-12);
    toolDock.style.left = `${left}px`;
    lastDock.top = metrics.height + (document.body.classList.contains('editor-compact') ? 8 : 14);
    toolDock.style.top = lastDock.top + 'px';
    state.dockSide = 'bottom';
    positionSubBars();
    return;
  }
  const s = state.selection;
  const measured = measureDock();
  const dockWidth = Math.min(measured.width || 740, metrics.width - 24);
  const dockHeight = measured.height || 44;
  // 留出 14px 手柄避让间距，保证小选区/贴边时浮条不压住选区拖拽手柄
  const gap = 14;
  // Place both rows outside the crop. If only one row fits per side, split them.
  const optionsHeight = toolOptions.hidden ? 0 : toolOptions.offsetHeight + 6;
  const below = metrics.height - 10 - s.y - s.h - gap;
  const above = s.y - gap - 8;
  const stack = dockHeight + optionsHeight;
  let left = s.x + s.w - dockWidth;
  left = clamp(left, 12, Math.max(12, metrics.width - dockWidth - 12));
  let top;
  if (below >= stack || (above < stack && below >= dockHeight)) {
    top = s.y + s.h + gap;
    state.dockSide = 'bottom';
  } else if (above >= dockHeight) {
    top = s.y - gap - dockHeight;
    state.dockSide = 'top';
  } else {
    const innerTopMin = Math.max(52, Math.min(s.y + 16, metrics.height - dockHeight - 12));
    top = clamp(s.y + s.h - dockHeight - 16, innerTopMin, metrics.height - dockHeight - 12);
    state.dockSide = 'inside';
  }
  if (lastDock.left !== left) { toolDock.style.left = `${left}px`; lastDock.left = left; }
  if (lastDock.top !== top) { toolDock.style.top = `${top}px`; lastDock.top = top; }
  positionSubBars();
}

function positionSubBars() {
  if (toolDock.hidden) {
    setHidden(toolOptions, true);
    setHidden(beautifyPopover, true);
    if (privacyRedactBar) setHidden(privacyRedactBar, true);
    return;
  }
  const dockLeft = editorMode ? parseFloat(toolDock.style.left) || 0 : (Number.isFinite(lastDock.left) ? lastDock.left : 12);
  let dockTop = Number.isFinite(lastDock.top) ? lastDock.top : 12;
  const dockH = dockMetrics.height || 42;
  const dockW = dockMetrics.width || 600;
  const viewBottom = editorMode ? (innerHeight - metrics.top - 6) : (metrics.height - 8);
  const viewMinLeft = editorMode ? (12 - metrics.left) : 12;
  const viewMaxRight = editorMode ? (innerWidth - metrics.left - 12) : (metrics.width - 12);
  // Keep the text anchor intact. Move both tool rows together, then restore
  // the normal dock position when editing ends. All coordinates are root-local.
  if (!textEditor.hidden) {
    const top = textEditor.offsetTop;
    const bottom = top + textEditor.offsetHeight;
    const minTop = editorMode ? 8 - metrics.top : 8;
    const controls = textEditor.querySelector('div');
    const actionsH = controls.offsetHeight + 8;
    const above = bottom + actionsH > viewBottom && top - actionsH >= minTop;
    controls.style.top = above ? 'auto' : '';
    controls.style.bottom = above ? 'calc(100% + 6px)' : '';
    const actionsLeft = clamp(textEditor.offsetWidth - controls.offsetWidth,
      viewMinLeft - textEditor.offsetLeft, viewMaxRight - textEditor.offsetLeft - controls.offsetWidth);
    controls.style.left = actionsLeft + 'px';
    controls.style.right = 'auto';
    const first = top - (above ? actionsH : 0);
    const last = bottom + (above ? 0 : actionsH);
    const extra = toolOptions.hidden ? 0 : toolOptions.offsetHeight + 6;
    if (dockTop - extra < last + 10 && dockTop + dockH > first - 10) {
      if (first - 10 - dockH - extra >= minTop) dockTop = first - 10 - dockH;
      else if (last + 10 + extra + dockH <= viewBottom) dockTop = last + 10 + extra;
      else dockTop = first - minTop > viewBottom - last ? minTop + extra : viewBottom - dockH;
    }
  }
  if (dockTop !== lastDock.top || dockAvoidingText) {
    toolDock.style.top = dockTop + 'px';
    dockAvoidingText = dockTop !== lastDock.top;
  }
  if (!toolOptions.hidden) {
    const optH = toolOptions.offsetHeight;
    const optGap = 6;
    const below = dockTop + dockH + optGap;
    const above = dockTop - optH - optGap;
    let optTop = above;
    if (editorMode) {
      if (below + optH <= viewBottom) optTop = below;
    } else if (textEditor.hidden) {
      const s = state.selection;
      if (state.dockSide === 'bottom') {
        optTop = below + optH <= viewBottom ? below : s.y - optH - 14;
      } else if (state.dockSide === 'top' && above < 8) {
        optTop = s.y + s.h + 14;
      }
      if (optTop < 8 || optTop + optH > viewBottom) {
        optTop = above >= 8 ? above : below;
      }
      optTop = clamp(optTop, 8, Math.max(8, viewBottom - optH));
    }
    let preferred = dockLeft;
    if (editorMode) {
      const active = toolDock.querySelector('.tool-capsule .is-active') || moreButton;
      const center = active.getBoundingClientRect().left - metrics.left + active.offsetWidth / 2;
      preferred = center - toolOptions.offsetWidth / 2;
    }
    const optLeft = clamp(preferred, viewMinLeft, Math.max(viewMinLeft, viewMaxRight - toolOptions.offsetWidth));
    toolOptions.style.left = `${optLeft}px`;
    toolOptions.style.top = `${optTop}px`;
  }
  if (!editorMode && state.selection) {
    // A toolbar above the crop would otherwise cover the dimensions at its top left.
    const y = state.selection.y;
    const firstRow = Math.min(dockTop, toolOptions.hidden ? dockTop : toolOptions.offsetTop);
    const lift = Math.max(0, y - firstRow);
    sizeBadge.style.setProperty('--badge-lift', lift + 'px');
    selectionEl.classList.toggle('is-top-edge', y - lift < 34);
  }
  if (privacyRedactBar && !privacyRedactBar.hidden) {
    const minTop = editorMode ? (8 - metrics.top) : 8;
    const anchorTop = toolOptions.hidden ? dockTop : Math.min(dockTop, parseFloat(toolOptions.style.top));
    const barW = privacyRedactBar.offsetWidth || 320;
    const barH = privacyRedactBar.offsetHeight || 36;
    const optRight = toolOptions.hidden ? (dockLeft + dockW) : ((parseFloat(toolOptions.style.left) || dockLeft) + toolOptions.offsetWidth);
    const barLeft = clamp(optRight - barW, viewMinLeft, Math.max(viewMinLeft, viewMaxRight - barW));
    const above = anchorTop - barH - 6;
    const below = toolOptions.hidden ? dockTop + dockH : Math.max(dockTop + dockH, toolOptions.offsetTop + toolOptions.offsetHeight);
    const barTop = state.dockSide === 'bottom' && below + barH + 8 <= viewBottom ? below + 8 :
      above >= minTop ? above : clamp(below + 8, minTop, Math.max(minTop, viewBottom - barH));
    privacyRedactBar.style.left = `${barLeft}px`;
    privacyRedactBar.style.top = `${barTop}px`;
  }
  for (const panel of [toolMenu, stickerGrid, watermarkPanel, qrPanel]) {
    if (panel.hidden) continue;
    const minTop = 8 - (editorMode ? metrics.top : 0);
    const optionsTop = toolOptions.hidden ? dockTop : Math.min(dockTop, parseFloat(toolOptions.style.top));
    const trigger = moreButton.getBoundingClientRect();
    const anchorX = dockLeft + trigger.left - toolDock.getBoundingClientRect().left + trigger.width / 2;
    const menuLeft = clamp(anchorX - panel.offsetWidth / 2, viewMinLeft, Math.max(viewMinLeft, viewMaxRight - panel.offsetWidth));
    const overlapsOptions = !toolOptions.hidden && menuLeft < parseFloat(toolOptions.style.left) + toolOptions.offsetWidth + 4;
    const anchorTop = panel === toolMenu && !overlapsOptions ? dockTop : optionsTop;
    const height = panel.offsetHeight;
    const above = anchorTop - height - 7;
    const below = toolOptions.hidden || !overlapsOptions ? dockTop + dockH : Math.max(dockTop + dockH, toolOptions.offsetTop + toolOptions.offsetHeight);
    const top = !editorMode && state.dockSide === 'bottom' && below + height + 7 <= viewBottom ? below + 7 :
      above >= minTop ? above : clamp(below + 7, minTop, Math.max(minTop, viewBottom - height));
    const minLeft = viewMinLeft;
    const maxLeft = Math.max(minLeft, viewMaxRight - panel.offsetWidth);
    const left = panel === toolMenu ? menuLeft : clamp(panel === stickerGrid ? dockLeft : dockLeft + dockW - panel.offsetWidth, minLeft, maxLeft);
    panel.style.left = `${left - (panel === toolMenu ? dockLeft : 0)}px`;
    panel.style.top = `${top - (panel === toolMenu ? dockTop : 0)}px`;
  }
  if (!beautifyPopover.hidden) {
    const popW = 276, popH = 336;
    const popLeft = clamp(dockLeft + dockW - popW, viewMinLeft, Math.max(viewMinLeft, viewMaxRight - popW));
    const minTop = editorMode ? (8 - metrics.top) : 8;
    const popTop = dockTop - popH - 10 >= minTop ? dockTop - popH - 10 : clamp(dockTop + dockH + 10, minTop, Math.max(minTop, viewBottom - popH));
    beautifyPopover.style.left = `${popLeft}px`;
    beautifyPopover.style.top = `${popTop}px`;
  }
}

function selectedAnnotation() {
  if (!state.selectedAnnotationId) return null;
  return state.annotations.find((item) => item.id === state.selectedAnnotationId) || null;
}

function setMoreMenu(open) {
  toolMenu.hidden = !open;
  moreButton.setAttribute('aria-expanded', String(open));
  if (open) positionSubBars();
}

function setStickerGrid(open) {
  stickerGrid.hidden = !open;
  stickerToggle.setAttribute('aria-expanded', String(open));
  if (open) positionSubBars();
}

function closeCapturePopovers() {
  setMoreMenu(false);
  setStickerGrid(false);
  watermarkPanel.hidden = true;
  qrPanel.hidden = true;
  setPrivacyRedactBar(false);
}

function setDockFolded(folded) {
  state.folded = folded;
  toolDock.classList.toggle('is-folded', folded);
  toolDock.querySelector('[data-action="expand"]').hidden = !folded;
  dockMetrics.width = dockMetrics.height = 0;
  setMoreMenu(false);
  setStickerGrid(false);
  syncToolOptions();
  positionDock();
}

function setAnnotationStyle(key) {
  const selected = selectedAnnotation();
  const target = textEditor.hidden && selected ? selected : state.styles;
  const current = key === 'bold' ? target.bold !== false : Boolean(target[key]);
  if (target === selected) pushUndoSnapshot();
  target[key] = !current;
  if (!textEditor.hidden) syncTextEditorStyle();
  syncToolOptions();
  renderAnnotations();
  updateBeautifyPreview();
}

function syncToolOptions() {
  const selected = textEditor.hidden ? selectedAnnotation() : null;
  const activeTool = !textEditor.hidden ? 'text' : state.mode === 'select' ? 'select' : state.tool;
  const type = selected?.type || activeTool;
  const hideOptions = toolDock.hidden || !hasSelection() || state.selecting || state.folded;
  const showPrivacy = !hideOptions && isMosaic(activeTool) && isMosaic(type);
  setHidden(privacyBtn, !showPrivacy);
  setHidden(privacyFilterBtn, !showPrivacy);
  if (!showPrivacy && !privacyRedactBar.hidden) setPrivacyRedactBar(false);
  if (hideOptions) {
    setHidden(toolOptions, true);
    return;
  }
  const variants = isMosaic(type) || type === 'blur' ? mosaicModes : SHAPE_TYPES.includes(type) ? shapeModes : null;
  const styles = TOOL_STYLES[type] || [];
  const showSteps = activeTool === 'steps' && !selected;
  const showColors = state.colorPickActive || COLOR_TOOLS.includes(type);
  const showWidths = WIDTH_TOOLS.includes(type);
  const showSticker = type === 'sticker' && !selected;
  if (!selected && !variants && !showSteps && !showWidths && !showColors && !showSticker) {
    setHidden(toolOptions, true);
    return;
  }
  setHidden(toolOptions, false);
  toolOptions.classList.toggle('is-color-picking', Boolean(state.colorPickActive));
  if (variants) {
    const variantButton = ([id, label, key]) => (
      `<button type="button" class="option-pill${id === type ? ' is-active' : ''}" data-variant="${id}" aria-pressed="${id === type}" title="${label}${key ? ' (' + key + ')' : ''}">${label}</button>`
    );
    const buttons = variants.map(variantButton).join('');
    toolVariants.innerHTML = variants === mosaicModes
      ? `<div class="mosaic-modes" role="group" aria-label="马赛克"><span>马赛克</span>${buttons}</div>${variantButton(['blur', '模糊', 'B'])}`
      : buttons;
  } else if (showSteps) {
    toolVariants.innerHTML = `<span class="option-pill">下一序号 #${state.steps + 1}</span><button type="button" class="option-pill" data-reset-steps="1">重置为 1</button>`;
  } else {
    toolVariants.innerHTML = '';
  }
  toolStyles.innerHTML = styles.map(([key, icon, label]) => {
    const on = key === 'bold' ? (selected || state.styles).bold !== false : Boolean((selected || state.styles)[key]);
    return `<button type="button" class="option-pill option-style${on ? ' is-active' : ''}" data-style="${key}" aria-pressed="${on}" title="${label}" aria-label="${label}">${icon}</button>`;
  }).join('');
  stickerToggle.hidden = !showSticker;
  if (!showSticker && state.tool !== 'sticker') setStickerGrid(false);
  setHidden(colorPopover, !showColors);
  if (showColors) $$('[data-color]', colorPopover).forEach(button => {
    const on = themePaint(button.dataset.color) === (selected?.color || state.color);
    button.classList.toggle('is-active', on);
    button.setAttribute('aria-pressed', String(on));
  });
  const hasVariants = toolVariants.children.length > 0 || styles.length > 0;
  if (toolColorSep) toolColorSep.hidden = !(hasVariants && showColors);
  toolOptionsSep.hidden = !((hasVariants || showColors) && showWidths);
  toolWidths.hidden = !showWidths;
  const currentWidth = selected?.width || (type === 'text' ? state.textWidth : state.lineWidth);
  $$('[data-width]', toolWidths).forEach((btn) => {
    btn.hidden = btn.hasAttribute('data-font-only') && type !== 'text';
    btn.classList.toggle('option-font-size', type === 'text');
    const fontSize = Math.max(14, Number(btn.dataset.width) * 4);
    btn.textContent = type === 'text' ? String(fontSize) : '';
    btn.setAttribute('aria-label', type === 'text' ? `字号 ${fontSize}` : { 2: '细', 4: '中', 8: '粗' }[btn.dataset.width]);
    btn.classList.toggle('is-active', Number(btn.dataset.width) === currentWidth);
  });
  annotationDeleteBtn.hidden = !selected;
  positionDock();
}

function setSelection(selection, render = true) {
  invalidatePrivacyBlur();
  state.selection = selection ? normalizeSelection(selection) : null;
  if (!hasSelection()) state.selection = null;
  if (render) renderSelection();
}

// Only region changes store geometry. Annotation-only undo keeps the current crop.
function regionSnapshot() {
  return {
    selection: state.selection && { ...state.selection }, locked: sizeLocked,
    annotations: cloneAnnotations(), steps: state.steps
  };
}

function clearSelection() {
  if (editorMode || !hasSelection() || state.drawing) return;
  if (state.payload?.reedit) {
    if (window.confirm('重新截图会丢弃本次编辑。仍要重新截图吗？')) void captureApi.reselect();
    return;
  }
  pushUndoSnapshot(regionSnapshot());
  lockSize(false);
  invalidatePrivacyBlur();
  dropPendingPointer();
  closeOcrResult();
  state.colorPickActive = false;
  state.intentAutoDone = false;
  state.selection = null;
  state.selecting = false;
  state.selectionReady = false;
  state.annotations = [];
  state.selectedAnnotationId = null;
  state.editingTextId = null;
  state.steps = 0;
  state.textAnchor = null;
  textEditor.hidden = true;
  textInput.value = '';
  beautifyPopover.hidden = true;
  beautifyToggle?.setAttribute('aria-expanded', 'false');
  document.activeElement?.blur();
  setTool('select');
  renderSelection();
  renderAnnotations();
  setMagnifierVisible(false);
  showAction('已清除选区，按 Ctrl+Z 恢复');
}

/** Ctrl+A：把整个屏幕作为「已经完成的选区」，工具栏随之出现 */
let sizeLocked=false;
function lockSize(value) {
  sizeLocked=Boolean(value && !editorMode && !state.payload?.reedit && hasSelection());
  const button=document.querySelector('[data-action="lock-size"]');
  if(button) {
    button.setAttribute('aria-pressed',String(sizeLocked));
    button.firstChild.textContent=sizeLocked?'解锁尺寸':'锁定尺寸';
    button.hidden=Boolean(editorMode||state.payload?.reedit);
  }
}
function repeatRegion() {
  if(editorMode || state.payload?.reedit || state.drawing) return;
  if(hasSelection()) return showAction('按 Delete 清除当前选区后再恢复');
  const rect=state.payload?.previousRegion;
  if(!rect) return showAction('当前屏幕布局还没有可用的上次选区');
  invalidatePrivacyBlur();
  hideSnapPreview();
  state.selecting=false;
  state.selectionReady=true;
  state.selectionSnapped=false;
  state.selection=normalizeSelection(rect);
  setMagnifierVisible(false);
  setTool('select');
  renderSelection();
  renderAnnotations();
}
function selectWholeScreen() {
  if (state.payload?.reedit || state.drawing) return;
  if (!editorMode && hasSelection()) {
    if (state.selection.x === 0 && state.selection.y === 0 &&
        state.selection.w === metrics.width && state.selection.h === metrics.height) return;
    pushUndoSnapshot(regionSnapshot());
    lockSize(false);
  }
  invalidatePrivacyBlur();
  hideSnapPreview();
  state.selecting = false;
  state.selectionReady = true;
  state.selectionSnapped = false;
  state.selection = { x: 0, y: 0, w: metrics.width, h: metrics.height };
  state.selectedAnnotationId = null;
  renderSelection();
  renderAnnotations();
  syncToolOptions();
}

function clearPendingAction(kind) {
  if (actionToast.dataset.pending !== kind) return;
  delete actionToast.dataset.pending;
  actionToast.classList.remove('is-visible');
}

function showAction(message, type = '', pending = '') {
  delete actionToast.dataset.pending;
  actionToast.textContent = type === 'error' && !/[\u4e00-\u9fff]/.test(message)
    ? '截图操作未完成，请重试。' : message;
  if (type === 'copied') window.SuiraUI?.copyFeedback(actionToast);
  actionToast.className = `action-toast is-visible${type === 'error' ? ' is-error' : ''}`;
  clearTimeout(state.toastTimer);
  if (pending) {
    actionToast.dataset.pending = pending;
    return;
  }
  const duration = type === 'error' ? 5000 : Math.min(6000, Math.max(2000, message.length * 110));
  state.toastTimer = setTimeout(() => {
    actionToast.className = 'action-toast';
  }, duration);
}

// Only the glyph moves. Keep hit targets, selection geometry and focus stationary.
const dockMotion = matchMedia('(prefers-reduced-motion: reduce)');
const dockEffects = new Map();
function clearDockEffects() {
  for (const effect of dockEffects.values()) effect.cancel();
  dockEffects.clear();
}
dockMotion.addEventListener('change', clearDockEffects);
function cueDockButton(button, direction = 0) {
  if (dockMotion.matches || toolDock.hidden) return;
  const icon = button?.querySelector('svg');
  if (!icon) return;
  dockEffects.get(button)?.cancel();
  const middle = direction ? `translateX(${direction * 2}px) rotate(${direction * 9}deg)` : 'scale(.84)';
  const effect = icon.animate([{transform:'none'}, {transform:middle,offset:.38}, {transform:'none'}],
    {duration:160, easing:'ease-out', id:'dock-action'});
  dockEffects.set(button, effect);
  effect.onfinish = effect.oncancel = () => {
    if (dockEffects.get(button) === effect) dockEffects.delete(button);
  };
}

function syncShapeIcon(type) {
  const button = $('#shape-tool-btn');
  if (!button || !SHAPE_ICONS[type] || button.dataset.shape === type) return;
  button.dataset.shape = type;
  button.innerHTML = SHAPE_ICONS[type];
  button.querySelector('svg').setAttribute('aria-hidden', 'true');
}

function setTool(tool) {
  const changed = root.dataset.tool !== tool;
  if (!textEditor.hidden) confirmText();
  if (tool === 'select') {
    state.mode = 'select';
    state.tool = 'pen';
  } else {
    state.mode = 'annotate';
    state.tool = tool;
    state.selectedAnnotationId = null;
  }
  root.dataset.tool = tool;
  const dockGroup = {
    mosaicBrush: 'mosaic', blur: 'mosaic',
    roundRect: 'rect', ellipse: 'rect', triangle: 'rect', diamond: 'rect', star: 'rect'
  }[tool] || tool;
  syncShapeIcon(tool);
  $$(':is(.tool-button, #tool-menu button)[data-tool]').forEach((button) => {
    button.classList.toggle('is-active', button.dataset.tool === dockGroup);
    button.setAttribute('aria-pressed',String(button.dataset.tool === dockGroup));
  });
  state.colorPickActive = false;
  if (tool !== 'sticker') setStickerGrid(false);
  if (tool === 'highlighter' && state.color === themePaint('drawing-red')) state.color = themePaint('drawing-orange');
  if (tool === 'text') {
    showAction('在选区中点击以放置文字（双击已有文字可修改）');
  } else if (tool === 'eraser') {
    showAction('涂过要擦除的标注，擦除打码会露出原图');
  } else if (tool === 'mosaicBrush') {
    showAction('按住拖动涂抹马赛克');
  } else if (tool === 'spotlight') {
    showAction('拖拽框出高亮焦点区，周围自动压暗');
  } else if (tool === 'blur') {
    showAction('拖拽框选要模糊的区域');
  }
  // 工具栏按钮的高亮 / 提示切换后重新贴合选区（尺寸用的是缓存值，不会触发布局）
  if (!toolDock.hidden) { syncToolOptions(); positionDock(); }
  if (changed) cueDockButton(toolDock.querySelector('.tool-capsule [data-tool].is-active'));
  renderAnnotations();
}

function measureCanvasText(str, fontSize, bold = true) {
  annotationCtx.save();
  annotationCtx.font = `${bold ? 600 : 400} ${fontSize}px "Microsoft YaHei UI", sans-serif`;
  const width = annotationCtx.measureText(String(str || '')).width;
  annotationCtx.restore();
  return width;
}

function syncTextEditorStyle() {
  if (!textEditor) return;
  const size = Math.max(14, (state.textWidth || 4) * 4);
  const invert = state.styles.backdrop && state.color === themePaint('drawing-black');
  textEditor.style.setProperty('--text-editor-color', invert ? themePaint('drawing-white') : state.color);
  textEditor.classList.toggle('with-backdrop', Boolean(state.styles.backdrop));
  textInput.style.fontWeight = state.styles.bold === false ? '400' : '600';
  textEditor.style.setProperty('--text-editor-size', `${size}px`);
  if (!textEditor.hidden) autoGrowTextInput();
}

function autoGrowTextInput() {
  textInput.style.height = 'auto';
  // Even on short displays leave room for the action row and both toolbars.
  const viewportHeight = editorMode ? innerHeight : metrics.height;
  const maxHeight = Math.max(48, Math.min(260, viewportHeight - 2 * (toolDock.offsetHeight + toolOptions.offsetHeight + 72)));
  const nextHeight = Math.max(22, Math.min(maxHeight, textInput.scrollHeight));
  textInput.style.overflowY = textInput.scrollHeight > nextHeight ? 'auto' : 'hidden';
  textInput.style.height = `${nextHeight}px`;
  if (!textEditor.hidden && state.selection) {
    const s = state.selection;
    const minTop = Math.max(4, Math.floor(s.y));
    const currentTop = parseFloat(textEditor.style.top) || minTop;
    const boxHeight = textEditor.offsetHeight;
    const neededBottom = currentTop + boxHeight;
    const selBottom = Math.min(s.y + s.h, metrics.height - 4);
    if (neededBottom > selBottom && currentTop > minTop) {
      const shiftedTop = Math.max(minTop, Math.floor(selBottom - boxHeight));
      textEditor.style.top = `${shiftedTop}px`;
      if (state.textAnchor) state.textAnchor.y = shiftedTop + 2;
    }
    positionSubBars();
  }
}

function openInlineTextEditor({ x, y, text = '', editingId = null, maxWidth = 0, color = state.color, lineWidth = state.textWidth }) {
  const s = state.selection || { x: 0, y: 0, w: metrics.width, h: metrics.height };
  const maxAllowedInSel = Math.max(48, Math.floor(s.w - 8));
  const minW = Math.min(120, maxAllowedInSel);
  const availW = Math.max(minW, Math.floor((s.x + s.w) - x - 8));
  const preferred = maxWidth ? Math.min(maxWidth, maxAllowedInSel) : Math.min(280, availW);
  const boxWidth = clamp(Math.round(preferred), minW, Math.max(minW, Math.min(420, maxAllowedInSel, metrics.width - 24)));
  const minLeft = Math.max(8, Math.floor(s.x));
  const maxLeft = Math.max(minLeft, Math.min(metrics.width - boxWidth - 18, Math.floor(s.x + s.w - boxWidth - 8)));
  const editorLeft = clamp(x - 4, minLeft, maxLeft);
  const lineHeight = Math.ceil(Math.max(14, (lineWidth || 4) * 4) * 1.35);
  const minTop = Math.max(4, Math.floor(s.y));
  const maxTop = Math.max(minTop, Math.min(metrics.height - 64, Math.floor(s.y + s.h - lineHeight - 6)));
  const editorTop = clamp(y - 2, minTop, maxTop);
  state.editingTextId = editingId;
  const original = editingId && state.annotations.find(item => item.id === editingId);
  if (original) {
    state.styles.bold = original.bold !== false;
    state.styles.backdrop = Boolean(original.backdrop);
  }
  // Align committed canvas anchor with the actual placed editor box so edge edits never shift on confirm.
  state.textAnchor = { x: editorLeft + 4, y: editorTop + 2 };
  state.color = color;
  state.textWidth = lineWidth;
  setMagnifierVisible(false);
  textEditor.hidden = false;
  textEditor.style.width = `${boxWidth + 10}px`;
  textEditor.style.left = `${editorLeft}px`;
  textEditor.style.top = `${editorTop}px`;
  textInput.style.width = `${boxWidth}px`;
  textInput.value = text;
  syncTextEditorStyle();
  syncToolOptions();
  if (editingId) renderAnnotations();
  textInput.focus();
  if (text) textInput.select();
}

function setColor(color) {
  if (color.startsWith('drawing-')) color = themePaint(color);
  state.color = color;
  state.colorPickActive = false;
  syncTextEditorStyle();
  const selected = selectedAnnotation();
  if (textEditor.hidden && selected && selected.color !== color) {
    pushUndoSnapshot();
    selected.color = color;
    showAction('已更改选中标注颜色');
    updateBeautifyPreview();
  }
  syncToolOptions();
  renderAnnotations();
}

function setLineWidth(width) {
  const next = clamp(Number(width) || 4, 2, 12);
  const selected = selectedAnnotation();
  const isText = !textEditor.hidden || (selected ? selected.type === 'text' : state.tool === 'text');
  if (isText) state.textWidth = next;
  else state.lineWidth = next;
  syncTextEditorStyle();
  if (textEditor.hidden && selected && selected.width !== next) {
    pushUndoSnapshot();
    selected.width = next;
    showAction('已更改选中标注粗细');
    updateBeautifyPreview();
  }
  syncToolOptions();
  renderAnnotations();
}

function resizeCanvases(force = false) {
  const width = metrics.width;
  const height = metrics.height;
  const dpr = metrics.dpr || 1;
  const pixelW = Math.max(1, Math.round(width * dpr));
  const pixelH = Math.max(1, Math.round(height * dpr));
  let resized = false;
  for (const canvas of [screenCanvas, annotationCanvas]) {
    // 尺寸没变就不动后备缓冲：避免无谓的清屏 + 重新分配
    if (canvas.width === pixelW && canvas.height === pixelH) continue;
    canvas.width = pixelW;
    canvas.height = pixelH;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    resized = true;
  }
  // 后备缓冲没重建时 transform 也保持不变；尺寸与画面都没变就不做整屏重绘，
  // 4K 下每次 drawImage 高质量缩放都是几十毫秒级的浪费。
  if (resized) {
    screenCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    annotationCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  const side = Math.round(magnifierSide * dpr);
  if (magnifierCanvas.width !== side) {
    magnifierCanvas.width = magnifierCanvas.height = side;
    lastMagnifierPx.x = NaN;
    if (!magnifier.hidden && colorPoint) drawMagnifier(colorPoint);
  }
  if (!resized && !force) return;
  if (state.image) drawScreen();
  renderAnnotations();
}

function drawScreen() {
  if (!state.image) return;
  const width = metrics.width;
  const height = metrics.height;
  screenCtx.clearRect(0, 0, width, height);
  screenCtx.imageSmoothingEnabled = true;
  screenCtx.imageSmoothingQuality = 'high';
  const box = sourceBox();
  screenCtx.drawImage(state.image, box.x, box.y, box.w, box.h);
}

/* 放大镜显隐 / 位置 / 坐标文本都只在值变化时写 DOM */
const lastMagnifierPos = { left: NaN, top: NaN };
const lastMagnifierPx = { x: NaN, y: NaN };
let magnifierBox = null;

function setMagnifierVisible(visible) {
  if (magnifier.hidden !== !visible) magnifier.hidden = !visible;
  // 放大镜不可见时不要再留着旧采样点：否则在工具栏或窗口外按取色键，
  // 会悄悄复制上一次画面位置的颜色，用户完全看不出取的是哪里。
  if (!visible) colorPoint = null;
}

/* 放大镜每帧都要用 3 个主题色。getComputedStyle 会强制刷新挂起的样式计算，
   放在指针热路径上很贵；主题只在每次唤起覆盖层时可能变化，缓存一次即可。 */
let magnifierPaints = null;
function magnifierTheme() {
  if (!magnifierPaints) magnifierPaints = {
    surface: themePaint('magnifier-surface'),
    crosshair: themePaint('magnifier-crosshair'),
    outline: themePaint('magnifier-center-outline')
  };
  return magnifierPaints;
}

/* 贴边避让用真实盒子尺寸：信息框行数、主题字号变化后也不会溢出屏幕。
   隐藏时读不到尺寸，所以只在显示之后量一次，resize / 重置时让缓存失效。 */
function measureMagnifier() {
  if (magnifierBox) return magnifierBox;
  const rect = magnifier.getBoundingClientRect();
  magnifierBox = { width: rect.width || 194, height: rect.height || 292 };
  return magnifierBox;
}

function drawMagnifier(p) {
  if (!textEditor.hidden || !state.image || !state.payload) return;
  setMagnifierVisible(true);
  // 21 源像素放大到 176px（约 8 倍）：既看得清目标像素，也能认出周围画面，和微信取色一致。
  const sampleSize = 21;
  const half = Math.floor(sampleSize / 2);
  // 量化到源图像素：源像素没变就不重绘放大镜，坐标文本也一起跳过
  const { x: srcX, y: srcY } = sourcePoint(p);
  if (srcX !== lastMagnifierPx.x || srcY !== lastMagnifierPx.y) {
    lastMagnifierPx.x = srcX;
    lastMagnifierPx.y = srcY;
    magnifierCtx.imageSmoothingEnabled = false;
    magnifierCtx.clearRect(0, 0, magnifierCanvas.width, magnifierCanvas.height);
    const paints = magnifierTheme();
    magnifierCtx.fillStyle = paints.surface;
    magnifierCtx.fillRect(0, 0, magnifierCanvas.width, magnifierCanvas.height);
    // 只绘制图像内的取样窗，并让中心像素始终落在画布中心。
    // 直接给 drawImage 传越界的源矩形，浏览器会按比例裁剪目标矩形，
    // 屏幕边缘时放大画面会整体偏移，十字线就指错像素了。
    const scale = magnifierCanvas.width / sampleSize;
    const srcLeft = srcX - half, srcTop = srcY - half;
    const sx = Math.max(0, srcLeft), sy = Math.max(0, srcTop);
    const ex = Math.min(state.image.width, srcLeft + sampleSize);
    const ey = Math.min(state.image.height, srcTop + sampleSize);
    if (ex > sx && ey > sy) {
      magnifierCtx.drawImage(
        state.image, sx, sy, ex - sx, ey - sy,
        (sx - srcLeft) * scale, (sy - srcTop) * scale,
        (ex - sx) * scale, (ey - sy) * scale
      );
    }
    // 微信式绿色十字线贯穿画面，中心小框标出正在取的那一像素；深色描边保证浅色画面上也看得见。
    const crosshair = paints.crosshair;
    const center = magnifierCanvas.width / 2, pixel = magnifierCanvas.width / sampleSize;
    magnifierCtx.strokeStyle = crosshair;
    // Keep the reticle aligned to physical pixels even at fractional scale factors.
    const stroke = Math.max(1, Math.round(metrics.dpr));
    const axis = Math.floor(center) + (stroke % 2) / 2;
    magnifierCtx.lineWidth = stroke;
    magnifierCtx.beginPath();
    magnifierCtx.moveTo(axis, 0); magnifierCtx.lineTo(axis, magnifierCanvas.height);
    magnifierCtx.moveTo(0, axis); magnifierCtx.lineTo(magnifierCanvas.width, axis);
    magnifierCtx.stroke();
    magnifierCtx.strokeStyle = paints.outline;
    magnifierCtx.strokeRect(center - pixel / 2 - stroke, center - pixel / 2 - stroke, pixel + 2 * stroke, pixel + 2 * stroke);
    magnifierCtx.strokeStyle = crosshair;
    magnifierCtx.strokeRect(center - pixel / 2, center - pixel / 2, pixel, pixel);
    const coords = `${srcX}, ${srcY}`;
    if (magnifierCoords.textContent !== coords) magnifierCoords.textContent = coords;
    const sampled=sampleColor(p);
    if(sampled){
      $('#magnifier-color').textContent=sampled.hex;
      $('#magnifier-rgb').textContent=sampled.rgb.join(', ');
    }
  }

  const box = measureMagnifier();
  const offset = 20, edge = 8;
  let left = p.x + offset;
  let top = p.y + offset;
  if (left + box.width > metrics.width - edge) left = p.x - box.width - offset;
  if (top + box.height > metrics.height - edge) top = p.y - box.height - offset;
  left = clamp(left, edge, Math.max(edge, metrics.width - box.width - edge));
  top = clamp(top, edge, Math.max(edge, metrics.height - box.height - edge));
  if (lastMagnifierPos.left !== left || lastMagnifierPos.top !== top) {
    magnifier.style.transform = `translate3d(${left}px,${top}px,0)`;
    lastMagnifierPos.left = left;
    lastMagnifierPos.top = top;
  }
}

/* 拖拽时每帧重画全部历史标注（画笔所有点、马赛克几万格）是最重的热路径。
   已提交的标注缓存进一张离屏画布，拖拽帧只 blit 一次 + 画进行中的那一个对象。
   离屏画布按需分配，拖拽结束立刻归零，不增加常驻内存。 */
const historyCanvas = document.createElement('canvas');
const historyCtx = historyCanvas.getContext('2d');
let historyItems = [];
let historyKey = '';

function releaseHistoryLayer() {
  if (historyCanvas.width || historyCanvas.height) historyCanvas.width = historyCanvas.height = 0;
  historyItems = [];
  historyKey = '';
}

function drawHistoryLayer() {
  const dpr = metrics.dpr || 1;
  const pixelW = Math.max(1, Math.round(metrics.width * dpr));
  const pixelH = Math.max(1, Math.round(metrics.height * dpr));
  const hasSpotlight = state.annotations.some((item) => item && item.type === 'spotlight');
  const selKey = hasSpotlight && state.selection
    ? `:${Math.round(state.selection.x)},${Math.round(state.selection.y)},${Math.round(state.selection.w)},${Math.round(state.selection.h)}`
    : '';
  const key = `${pixelW}x${pixelH}:${imageSerial}${selKey}`;
  const resized = historyCanvas.width !== pixelW || historyCanvas.height !== pixelH;
  if (resized) { historyCanvas.width = pixelW; historyCanvas.height = pixelH; }
  // 只比较对象引用：状态变化（增/删/撤销/换画面）都能被发现，成本远低于重绘
  let same = !resized && key === historyKey && historyItems.length === state.annotations.length;
  if (same) for (let i = 0; i < historyItems.length; i += 1) {
    if (historyItems[i] !== state.annotations[i]) { same = false; break; }
  }
  if (!same) {
    historyCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    historyCtx.clearRect(0, 0, metrics.width, metrics.height);
    historyCtx.lineCap = 'round';
    historyCtx.lineJoin = 'round';
    if (hasSpotlight) drawSpotlightLayer(historyCtx, state.annotations, state.selection);
    for (const item of state.annotations) {
      if (item && item.type !== 'spotlight') drawAnnotation(item, historyCtx);
    }
    historyItems = state.annotations.slice();
    historyKey = key;
  }
  annotationCtx.clearRect(0, 0, metrics.width, metrics.height);
  annotationCtx.lineCap = 'round';
  annotationCtx.lineJoin = 'round';
  annotationCtx.drawImage(historyCanvas, 0, 0, metrics.width, metrics.height);
}

function redactionFingerprint() {
  return state.annotations
    .filter((item) => item && (['blur','mosaic','mosaicBrush','eraser'].includes(item.type)))
    .map((item) => {
      const b = OverlayTools ? OverlayTools.annotationBounds(item, measureCanvasText) : item;
      const fmt = (v) => (Number.isFinite(v) ? Number(v).toFixed(4) : '0');
      return `${item.id}:${item.type}:${fmt(b?.x)},${fmt(b?.y)},${fmt(b?.w)},${fmt(b?.h)}`;
    })
    .join('|');
}
let lastRedactionFingerprint = '';

function filterRedactedLiveBoxes(boxes) {
  const s = state.selection;
  if (!s || s.w <= 0 || s.h <= 0 || !Array.isArray(boxes) || !boxes.length) return [];
  const masks = [];
  for (const item of state.annotations) {
    if (!item || !['blur','mosaic','mosaicBrush'].includes(item.type)) continue;
    const b = OverlayTools ? OverlayTools.annotationBounds(item, measureCanvasText) : item;
    if (!b || b.w <= 0 || b.h <= 0) continue;
    masks.push({
      x0: (b.x - s.x) / s.w,
      y0: (b.y - s.y) / s.h,
      x1: (b.x + b.w - s.x) / s.w,
      y1: (b.y + b.h - s.y) / s.h
    });
  }
  if (!masks.length) return boxes;
  return boxes.filter((box) => {
    const bx0 = Number(box.x) || 0;
    const by0 = Number(box.y) || 0;
    const bx1 = bx0 + Math.max(0, Number(box.w) || 0);
    const by1 = by0 + Math.max(0, Number(box.h) || 0);
    return !masks.some((m) => bx0 < m.x1 && bx1 > m.x0 && by0 < m.y1 && by1 > m.y0);
  });
}

function renderAnnotations() {
  const nextRedactionSig = redactionFingerprint();
  if (nextRedactionSig !== lastRedactionFingerprint) {
    lastRedactionFingerprint = nextRedactionSig;
    if (overlayLive.active || overlayLive.busy) clearOverlayLive();
  }
  const width = metrics.width;
  const height = metrics.height;
  const annotating = state.drawing && ANNOTATION_TYPES.includes(state.drawing.type);
  const allLive = annotating ? [...state.annotations, state.drawing] : state.annotations;
  const hasSpotlight = allLive.some((item) => item && item.type === 'spotlight');
  if (!annotating || hasSpotlight) {
    releaseHistoryLayer();
    annotationCtx.clearRect(0, 0, width, height);
    annotationCtx.lineCap = 'round';
    annotationCtx.lineJoin = 'round';
    if (hasSpotlight) drawSpotlightLayer(annotationCtx, allLive, state.selection);
    for (const item of state.annotations) if (item.type !== 'spotlight') drawAnnotation(item);
    if (state.drawing && state.drawing.type !== 'spotlight') drawAnnotation(state.drawing);
    drawWatermark(annotationCtx);
    drawSelectionIndicator(annotationCtx);
    return;
  }
  drawHistoryLayer();
  drawAnnotation(state.drawing);
  drawWatermark(annotationCtx);
}

const spotlightMaskCanvas = document.createElement('canvas');
const spotlightMaskCtx = spotlightMaskCanvas.getContext('2d');

function drawRoundedRectPath(ctx, x, y, w, h, r) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function drawSpotlightLayer(ctx, items, boundsRect) {
  const spots = items.filter((item) => item && item.type === 'spotlight' && Math.abs(item.w) > 2 && Math.abs(item.h) > 2);
  if (!spots.length || !boundsRect) return;
  const bx = boundsRect.x, by = boundsRect.y, bw = Math.max(1, Math.ceil(boundsRect.w)), bh = Math.max(1, Math.ceil(boundsRect.h));
  const dpr = metrics.dpr || 1;
  const pw = Math.max(1, Math.round(bw * dpr)), ph = Math.max(1, Math.round(bh * dpr));
  if (spotlightMaskCanvas.width !== pw || spotlightMaskCanvas.height !== ph) {
    spotlightMaskCanvas.width = pw;
    spotlightMaskCanvas.height = ph;
  }
  spotlightMaskCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  spotlightMaskCtx.clearRect(0, 0, bw, bh);
  spotlightMaskCtx.fillStyle = themePaint('overlay-spotlight-dim');
  spotlightMaskCtx.fillRect(0, 0, bw, bh);
  spotlightMaskCtx.globalCompositeOperation = 'destination-out';
  for (const spot of spots) {
    const sx = Math.min(spot.x, spot.x + spot.w) - bx;
    const sy = Math.min(spot.y, spot.y + spot.h) - by;
    const sw = Math.abs(spot.w), sh = Math.abs(spot.h);
    drawRoundedRectPath(spotlightMaskCtx, sx, sy, sw, sh, 8 * (spot.unit || 1));
    spotlightMaskCtx.fill();
  }
  spotlightMaskCtx.globalCompositeOperation = 'source-over';
  ctx.save();
  ctx.drawImage(spotlightMaskCanvas, bx, by, bw, bh);
  ctx.strokeStyle = themePaint('beautify-frame-edge');
  ctx.lineWidth = 1.5;
  for (const spot of spots) {
    const sx = Math.min(spot.x, spot.x + spot.w);
    const sy = Math.min(spot.y, spot.y + spot.h);
    drawRoundedRectPath(ctx, sx, sy, Math.abs(spot.w), Math.abs(spot.h), 8 * (spot.unit || 1));
    ctx.stroke();
  }
  ctx.restore();
}

function drawSelectionIndicator(ctx) {
  const item = selectedAnnotation();
  if (!item || !OverlayTools) return;
  const b = OverlayTools.annotationBounds(item, measureCanvasText);
  if (!b) return;
  const handles = OverlayTools.annotationHandles(item, measureCanvasText);
  const handleRing = item.type === 'text'
    ? themePaint('overlay-frame-edge')
    : themePaint('accent-deep') || themePaint('drawing-black');
  const handleFill = themePaint('drawing-white');
  const shadowInk = themePaint('drawing-black');
  ctx.save();
  // 只给无边框元素（文字/箭头/马赛克/模糊/椭圆）画外圈虚线；矩形框本身已有清晰实体边线，避免双层重影
  if (['arrow', 'line'].includes(item.type) && item.from && item.to) {
    ctx.strokeStyle = handleRing;
    ctx.lineWidth = 1.25;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(item.from.x, item.from.y);
    ctx.lineTo(item.to.x, item.to.y);
    ctx.stroke();
    ctx.setLineDash([]);
  } else if (item.type !== 'rect') {
    const pad = handles.length ? 0 : 4;
    ctx.strokeStyle = handleRing;
    ctx.lineWidth = 1.25;
    ctx.setLineDash([4, 4]);
    ctx.strokeRect(b.x - pad, b.y - pad, b.w + pad * 2, b.h + pad * 2);
    ctx.setLineDash([]);
  }
  if (handles.length) {
    for (const h of handles) {
      ctx.save();
      ctx.shadowColor = shadowInk;
      ctx.shadowBlur = 4;
      ctx.shadowOffsetY = 1;
      if (h.kind === 'rotate') {
        ctx.beginPath();
        ctx.arc(h.x, h.y, 8, 0, Math.PI * 2);
        ctx.fillStyle = handleRing;
        ctx.fill();
        ctx.shadowColor = 'transparent';
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = handleFill;
        ctx.stroke();
        // Crisp circular rotate icon inside midpoint knob
        ctx.beginPath();
        ctx.arc(h.x, h.y, 3.8, -Math.PI * 0.72, Math.PI * 0.82);
        ctx.lineWidth = 1.4;
        ctx.strokeStyle = handleFill;
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(h.x + 1.8, h.y - 4.4);
        ctx.lineTo(h.x + 4.3, h.y - 3.3);
        ctx.lineTo(h.x + 2.7, h.y - 1.1);
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.arc(h.x, h.y, 4.8, 0, Math.PI * 2);
        ctx.fillStyle = handleFill;
        ctx.fill();
        ctx.shadowColor = 'transparent';
        ctx.lineWidth = 1.75;
        ctx.strokeStyle = handleRing;
        ctx.stroke();
      }
      ctx.restore();
    }
  } else {
    for (const [cx, cy] of [[b.x - 4, b.y - 4], [b.x + b.w + 4, b.y - 4], [b.x - 4, b.y + b.h + 4], [b.x + b.w + 4, b.y + b.h + 4]]) {
      ctx.beginPath();
      ctx.arc(cx, cy, 3.5, 0, Math.PI * 2);
      ctx.fillStyle = handleFill;
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = handleRing;
      ctx.stroke();
    }
  }
  ctx.restore();
}

const blurCacheCanvas = document.createElement('canvas');
const blurCacheCtx = blurCacheCanvas.getContext('2d');
let blurCacheKey = '';

function ensureBlurCache(radius = 8) {
  if (!state.image || !metrics.width || !metrics.height) return false;
  const r = clamp(Math.round(radius), 4, 20);
  const key = `${imageSerial}:${Math.round(metrics.width)}x${Math.round(metrics.height)}:${r}`;
  if (key === blurCacheKey && blurCacheCanvas.width > 0) return true;
  const w = Math.max(1, Math.round(metrics.width));
  const h = Math.max(1, Math.round(metrics.height));
  blurCacheCanvas.width = w;
  blurCacheCanvas.height = h;
  blurCacheCtx.save();
  blurCacheCtx.clearRect(0, 0, w, h);
  blurCacheCtx.filter = `blur(${r}px)`;
  const box = sourceBox();
  blurCacheCtx.drawImage(state.image, box.x, box.y, box.w, box.h);
  blurCacheCtx.restore();
  blurCacheKey = key;
  return true;
}

function releaseBlurCache() {
  if (blurCacheCanvas.width || blurCacheCanvas.height) blurCacheCanvas.width = blurCacheCanvas.height = 0;
  blurCacheKey = '';
  if (spotlightMaskCanvas.width || spotlightMaskCanvas.height) spotlightMaskCanvas.width = spotlightMaskCanvas.height = 0;
}

function nativeBlurRadius(item) {
  const scale = state.scaleX > 0 ? state.scaleX : 1;
  return clamp(Math.round((item.width || 4) * 2.5 * scale), 6, 48);
}

function drawBlurRegion(item, ctx) {
  const x = Math.min(item.x, item.x + item.w);
  const y = Math.min(item.y, item.y + item.h);
  const w = Math.abs(item.w);
  const h = Math.abs(item.h);
  if (w < 2 || h < 2) return;
  const scale = state.scaleX > 0 ? state.scaleX : 1;
  const radius = nativeBlurRadius(item);
  const previewRadius = Math.max(4, Math.round(radius / scale));
  if (!ensureBlurCache(previewRadius)) return;
  ctx.save();
  const previewCorner = Math.max(2, Math.round(clamp(Math.round(radius * 0.35), 4, 12) / scale));
  drawRoundedRectPath(ctx, x, y, w, h, previewCorner);
  ctx.clip();
  ctx.drawImage(blurCacheCanvas, 0, 0, metrics.width, metrics.height);
  ctx.restore();
}

function drawNativeBlurToExport(ctx, item, sourceImage, tile, selection, outWidth, outHeight) {
  const rx = Math.min(item.x, item.x + item.w);
  const ry = Math.min(item.y, item.y + item.h);
  const rw = Math.abs(item.w);
  const rh = Math.abs(item.h);
  if (rw < 2 || rh < 2 || !sourceImage) return;
  const radius = nativeBlurRadius(item);
  const scaleX = outWidth / selection.w;
  const scaleY = outHeight / selection.h;
  const dx = (rx - selection.x) * scaleX;
  const dy = (ry - selection.y) * scaleY;
  const dw = rw * scaleX;
  const dh = rh * scaleY;
  if (dw < 1 || dh < 1) return;

  const box = sourceBox();
  const srcWidth = tile?.width || box.w;
  const srcHeight = tile?.height || box.h;
  const tileX = tile ? tile.x : box.x;
  const tileY = tile ? tile.y : box.y;
  const pad = Math.min(radius * 2, 96);
  const imgX = ((rx - tileX) / srcWidth) * sourceImage.width;
  const imgY = ((ry - tileY) / srcHeight) * sourceImage.height;
  const imgW = (rw / srcWidth) * sourceImage.width;
  const imgH = (rh / srcHeight) * sourceImage.height;
  const sx = Math.max(0, Math.floor(imgX - pad));
  const sy = Math.max(0, Math.floor(imgY - pad));
  const ex = Math.min(sourceImage.width, Math.ceil(imgX + imgW + pad));
  const ey = Math.min(sourceImage.height, Math.ceil(imgY + imgH + pad));
  const cw = Math.max(1, ex - sx);
  const ch = Math.max(1, ey - sy);
  const temp = document.createElement('canvas');
  temp.width = cw;
  temp.height = ch;
  const tctx = temp.getContext('2d');
  tctx.filter = `blur(${radius}px)`;
  tctx.drawImage(sourceImage, sx, sy, cw, ch, 0, 0, cw, ch);

  ctx.save();
  const cornerR = clamp(Math.round(radius * 0.35), 4, 12);
  drawRoundedRectPath(ctx, dx, dy, dw, dh, cornerR);
  ctx.clip();
  ctx.drawImage(temp, imgX - sx, imgY - sy, imgW, imgH, dx, dy, dw, dh);
  ctx.restore();
  temp.width = temp.height = 0;
}

// A union of round-ended segments works for sparse mouse events and single taps.
function brushPath(item) {
  const path=new Path2D(), r=item.width*3;
  let last=null;
  for (const p of item.points) {
    if (last) {
      const dx=p.x-last.x, dy=p.y-last.y, length=Math.hypot(dx,dy);
      if (!length) continue;
      const x=-dy*r/length, y=dx*r/length;
      path.moveTo(last.x-x,last.y-y);
      path.lineTo(p.x-x,p.y-y);
      path.lineTo(p.x+x,p.y+y);
      path.lineTo(last.x+x,last.y+y);
      path.closePath();
    }
    path.moveTo(p.x+r,p.y);
    path.arc(p.x,p.y,r,0,Math.PI*2);
    last=p;
  }
  return path;
}

function drawAnnotation(item, ctx = annotationCtx) {
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = item.color;
  ctx.fillStyle = item.color;
  ctx.lineWidth = item.width;
  if (item.type === 'eraser') {
    ctx.globalCompositeOperation='destination-out';
    ctx.fill(brushPath(item));
  } else if (item.type === 'mosaicBrush') {
    ctx.clip(brushPath(item));
    drawMosaicCells(ctx,{...OverlayTools.annotationBounds(item),width:item.width});
  } else if (item.type === 'pen' || item.type === 'highlighter') {
    if (!item.points.length) { ctx.restore(); return; }
    if (item.type === 'highlighter') {
      ctx.globalAlpha = 0.34;
      ctx.lineWidth = OverlayTools.highlighterWidth(item);
      if (ctx !== annotationCtx && ctx !== historyCtx) ctx.globalCompositeOperation = 'multiply';
    }
    ctx.beginPath();
    ctx.moveTo(item.points[0].x, item.points[0].y);
    for (let i = 1; i < item.points.length; i++) ctx.lineTo(item.points[i].x, item.points[i].y);
    ctx.stroke();
  } else if (item.type === 'rect' || item.type === 'roundRect') {
    const box = OverlayTools.annotationBounds(item);
    ctx.beginPath();
    const radius = item.type === 'roundRect'
      ? Math.min(14, box.w * 0.24, box.h * 0.24)
      : item.rounded ? Math.min(8, box.w / 2, box.h / 2) : 0;
    ctx.roundRect(box.x, box.y, box.w, box.h, radius);
    if (item.filled) ctx.fill(); else ctx.stroke();
  } else if (item.type === 'ellipse') {
    const cx = item.x + item.w / 2, cy = item.y + item.h / 2;
    const rx = Math.abs(item.w) / 2, ry = Math.abs(item.h) / 2;
    if (rx > 0.5 && ry > 0.5) {
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      if (item.filled) ctx.fill(); else ctx.stroke();
    }
  } else if (item.type === 'triangle') {
    const box = OverlayTools.annotationBounds(item);
    if (box.w > 1 && box.h > 1) {
      ctx.beginPath();
      ctx.moveTo(box.x + box.w / 2, box.y);
      ctx.lineTo(box.x + box.w, box.y + box.h);
      ctx.lineTo(box.x, box.y + box.h);
      ctx.closePath();
      if (item.filled) ctx.fill(); else ctx.stroke();
    }
  } else if (item.type === 'diamond') {
    const box = OverlayTools.annotationBounds(item);
    if (box.w > 1 && box.h > 1) {
      const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
      ctx.beginPath();
      ctx.moveTo(cx, box.y);
      ctx.lineTo(box.x + box.w, cy);
      ctx.lineTo(cx, box.y + box.h);
      ctx.lineTo(box.x, cy);
      ctx.closePath();
      if (item.filled) ctx.fill(); else ctx.stroke();
    }
  } else if (item.type === 'star') {
    const box = OverlayTools.annotationBounds(item);
    if (box.w > 2 && box.h > 2) {
      const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
      const rx = box.w / 2, ry = box.h / 2;
      ctx.beginPath();
      for (let i = 0; i < 10; i += 1) {
        const angle = -Math.PI / 2 + (i * Math.PI) / 5;
        const ratio = i % 2 === 0 ? 1 : 0.42;
        const px = cx + Math.cos(angle) * rx * ratio;
        const py = cy + Math.sin(angle) * ry * ratio;
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.closePath();
      if (item.filled) ctx.fill(); else ctx.stroke();
    }
  } else if (item.type === 'arrow') {
    if (item.from && item.to) drawArrow(ctx, item.from, item.to, item.width, item.unit || 1);
  } else if (item.type === 'line') {
    if (item.dashed) ctx.setLineDash([item.width * 3, item.width * 2]);
    ctx.beginPath();
    ctx.moveTo(item.from.x, item.from.y);
    ctx.lineTo(item.to.x, item.to.y);
    ctx.stroke();
  } else if (item.type === 'sticker') {
    ctx.font = `${item.size || 40}px ${stickerFont}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(item.glyph, item.x, item.y);
  } else if (item.type === 'mosaic') {
    drawMosaic(item, ctx);
  } else if (item.type === 'blur') {
    drawBlurRegion(item, ctx);
  } else if (item.type === 'steps') {
    const radius = 14 * (item.unit || 1);
    ctx.beginPath();
    ctx.arc(item.x, item.y, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = themePaint('drawing-white');
    ctx.font = `600 ${14 * (item.unit || 1)}px "Segoe UI", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(item.number), item.x, item.y + 0.5);
  } else if (item.type === 'text') {
    if (state.editingTextId && item.id === state.editingTextId && !textEditor.hidden && ctx === annotationCtx) {
      ctx.restore();
      return;
    }
    const unit = item.unit || 1;
    const size = Math.max(14 * unit, item.width * 4);
    ctx.font = `${item.bold === false ? 400 : 600} ${size}px "Microsoft YaHei UI", sans-serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    const wrapLimit = Number(item.maxWidth) > 0 ? Number(item.maxWidth) * unit : 0;
    const lines = OverlayTools?.wrapTextLines
      ? OverlayTools.wrapTextLines(item.text || '', wrapLimit, size, (s) => ctx.measureText(s).width)
      : String(item.text || '').split('\n');
    if (item.backdrop) {
      const box = OverlayTools.annotationBounds(item, measureCanvasText);
      ctx.fillStyle = themePaint('drawing-black');
      ctx.globalAlpha = 0.7;
      drawRoundedRectPath(ctx, box.x - 3, box.y - 2, box.w + 6, box.h + 4, 4);
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.fillStyle = item.color === themePaint('drawing-black') ? themePaint('drawing-white') : item.color;
    }
    lines.forEach((line, idx) => ctx.fillText(line, item.x, item.y + idx * size * 1.35));
  }
  ctx.restore();
}

function translatedCaptureSnapshot() {
  if (!overlayLive.active || overlayLive.mode !== 'translate' || !overlayLive.overlayVisible) return null;
  const boxes = filterRedactedLiveBoxes(overlayLive.boxes);
  return boxes.length ? { boxes, targetLang: overlayLive.targetLang } : null;
}

function drawArrow(ctx, from, to, width, unit = 1) {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const head = Math.max(12 * unit, width * 4);
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.lineTo(to.x, to.y);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(to.x, to.y);
  ctx.lineTo(to.x - head * Math.cos(angle - Math.PI / 6), to.y - head * Math.sin(angle - Math.PI / 6));
  ctx.lineTo(to.x - head * Math.cos(angle + Math.PI / 6), to.y - head * Math.sin(angle + Math.PI / 6));
  ctx.closePath();
  ctx.fill();
}

/**
 * 马赛克取色。
 *
 * 旧实现每个 8px 色块都从主 canvas 读回一次像素（大选区时几百次读回/帧），
 * 既拖慢马赛克拖动，也逼着主 canvas 必须开「读写频繁」软件模式。
 * 现在把整幅屏幕画面缩成 8px 网格的小调色板，只在画面 / 视口变化时读一次，
 * 拖动过程中纯查表，主 canvas 保持 GPU 加速。
 */
const MOSAIC_CELL = 8;
const mosaicPalette = document.createElement('canvas');
const mosaicPaletteCtx = mosaicPalette.getContext('2d');
let mosaicPaletteKey = '';
let mosaicPaletteData = null;
let mosaicPaletteColors = null;

function ensureMosaicPalette() {
  if (!state.image) return false;
  const key = `${imageSerial}:${Math.round(metrics.width)}x${Math.round(metrics.height)}`;
  if (key === mosaicPaletteKey && mosaicPaletteData) return true;
  const cols = Math.max(1, Math.ceil(metrics.width / MOSAIC_CELL));
  const rows = Math.max(1, Math.ceil(metrics.height / MOSAIC_CELL));
  mosaicPalette.width = cols;
  mosaicPalette.height = rows;
  mosaicPaletteCtx.imageSmoothingEnabled = true;
  mosaicPaletteCtx.clearRect(0, 0, cols, rows);
  const box = sourceBox();
  const scaleX = cols / metrics.width, scaleY = rows / metrics.height;
  mosaicPaletteCtx.drawImage(state.image, box.x * scaleX, box.y * scaleY, box.w * scaleX, box.h * scaleY);
  mosaicPaletteData = mosaicPaletteCtx.getImageData(0, 0, cols, rows).data;
  mosaicPaletteColors = null; // 颜色字符串按首次需要时懒生成一次
  mosaicPaletteKey = key;
  return true;
}

function mosaicColorAt(cssX, cssY) {
  const cols = mosaicPalette.width;
  const rows = mosaicPalette.height;
  const px = clamp(Math.floor(cssX / MOSAIC_CELL), 0, cols - 1);
  const py = clamp(Math.floor(cssY / MOSAIC_CELL), 0, rows - 1);
  const cell = py * cols + px;
  if (!mosaicPaletteColors) {
    // 全屏马赛克一帧要铺几万格：颜色字符串与 CSS 颜色解析不能每格重做一遍。
    const data = mosaicPaletteData;
    mosaicPaletteColors = new Array(cols * rows);
    for (let index = 0; index < cols * rows; index += 1) {
      const at = index * 4;
      mosaicPaletteColors[index] = `rgb(${data[at]},${data[at + 1]},${data[at + 2]})`;
    }
  }
  return mosaicPaletteColors[cell];
}

function drawMosaicCells(target, item) {
  if (!ensureMosaicPalette()) return;
  const cell = Math.max(4, (item.width || 4) * 2);
  const startX = Math.floor(Math.min(item.x, item.x + item.w) / cell) * cell;
  const startY = Math.floor(Math.min(item.y, item.y + item.h) / cell) * cell;
  const endX = Math.ceil(Math.max(item.x, item.x + item.w) / cell) * cell;
  const endY = Math.ceil(Math.max(item.y, item.y + item.h) / cell) * cell;
  for (let y = startY; y < endY; y += cell) {
    for (let x = startX; x < endX; x += cell) {
      target.fillStyle = mosaicColorAt(x + cell / 2, y + cell / 2);
      target.fillRect(x, y, cell, cell);
    }
  }
}

function drawMosaic(item, target = annotationCtx) {
  drawMosaicCells(target, item);
}

function cloneAnnotations(list = state.annotations) {
  return list.map((item) => (OverlayTools ? OverlayTools.cloneAnnotation(item) : { ...item }));
}

function pushUndoSnapshot(snapshot) {
  state.undoStack.push(snapshot || { annotations: cloneAnnotations(), steps: state.steps });
  if (state.undoStack.length > 60) state.undoStack.shift();
  state.redoStack = [];
  syncHistoryButtons();
}

function addAnnotation(item, { select = false } = {}) {
  pushUndoSnapshot();
  const tagged = item.id ? item : { ...item, id: nextAnnotationId++ };
  state.annotations.push(tagged);
  if (select) state.selectedAnnotationId = tagged.id;
  renderAnnotations();
  syncToolOptions();
  updateBeautifyPreview();
  return tagged;
}

function deleteSelectedAnnotation() {
  if (!state.selectedAnnotationId) return false;
  const idx = state.annotations.findIndex((item) => item.id === state.selectedAnnotationId);
  if (idx < 0) { state.selectedAnnotationId = null; syncToolOptions(); return false; }
  pushUndoSnapshot();
  state.annotations.splice(idx, 1);
  state.selectedAnnotationId = null;
  renderAnnotations();
  syncToolOptions();
  updateBeautifyPreview();
  showAction('已删除选中标注');
  return true;
}

let selectionRev = 0;
let privacyBlurBusy = false;
const overlayLiveLayer = $('#overlay-live-layer');
const ocrLiveDock = $('#ocr-live-dock');
const ocrToolButton = $('[data-action="ocr"]');
const ocrDockTranslateBtn = $('#ocr-dock-translate');
const ocrDockLangEl = $('#ocr-dock-lang');
const ocrDockConfigureBtn = $('#ocr-dock-configure');
let liveCopyRevision = 0;
const overlayLive = {
  active: false,
  purpose: 'ocr', // 'ocr' | 'translate'
  mode: 'live', // 'live' | 'translate'
  overlayVisible: true,
  targetLang: '',
  needsConfigure: false,
  boxes: [],
  busy: false,
  seq: 0
};

function positionOcrLiveDock() {
  if (!ocrLiveDock || ocrLiveDock.hidden || !hasSelection()) return;
  const s = state.selection;
  const dockW = ocrLiveDock.offsetWidth || 320;
  const dockH = ocrLiveDock.offsetHeight || 44;
  const gap = 12;
  const left = clamp(metrics.left + s.x + s.w - dockW, 12, window.innerWidth - dockW - 12);
  let top = metrics.top + s.y + s.h + gap;
  if (top + dockH > window.innerHeight - 10) {
    top = metrics.top + s.y - gap - dockH;
    if (top < 10) top = Math.max(10, Math.min(window.innerHeight - dockH - 12, metrics.top + s.y + s.h - dockH - 10));
  }
  ocrLiveDock.style.left = `${Math.round(left)}px`;
  ocrLiveDock.style.top = `${Math.round(top)}px`;
}

function syncOcrLiveDock() {
  if (!ocrLiveDock) return;
  const active = Boolean(overlayLive.active && hasSelection());
  setRootClass('is-live-ocr', active);
  ocrLiveDock.hidden = !active;
  const isTranslatePurpose = overlayLive.purpose === 'translate';
  ocrLiveDock.dataset.purpose = overlayLive.purpose;
  ocrLiveDock.querySelectorAll('[data-dock-only]').forEach((el) => {
    el.hidden = el.dataset.dockOnly !== (isTranslatePurpose ? 'translate' : 'ocr');
  });
  if (ocrDockConfigureBtn) {
    ocrDockConfigureBtn.hidden = !(isTranslatePurpose && overlayLive.needsConfigure);
  }
  if (ocrDockLangEl) {
    const lang = overlayLive.targetLang || 'zh';
    if (ocrDockLangEl.value !== lang) ocrDockLangEl.value = lang;
    ocrDockLangEl.disabled = overlayLive.busy;
  }
  if (ocrDockTranslateBtn) {
    const translated = overlayLive.mode === 'translate';
    ocrDockTranslateBtn.classList.toggle('is-active', translated);
    ocrDockTranslateBtn.setAttribute('aria-pressed', String(translated));
  }
  if (active) {
    setMagnifierVisible(false);
    closeProExportGate();
  setHidden(toolDock, true);
    setHidden(toolOptions, true);
    closeCapturePopovers();
    setHidden(beautifyPopover, true);
    positionOcrLiveDock();
  } else if (hasSelection() && state.selectionReady && !state.selecting) {
    setHidden(toolDock, false);
    positionDock();
    syncToolOptions();
  }
}

function clearOverlayLive() {
  window.suiraIcons.scanning(ocrToolButton, false);
  clearPendingAction('live');
  overlayLive.seq += 1;
  liveCopyRevision++;
  ocrLiveDock?.querySelectorAll('[data-ocr-dock="copy-text"]').forEach(button=>window.suiraIcons.copied(button, false));
  overlayLive.active = false;
  overlayLive.purpose = 'ocr';
  overlayLive.busy = false;
  overlayLive.mode = 'live';
  overlayLive.overlayVisible = true;
  overlayLive.targetLang = '';
  overlayLive.needsConfigure = false;
  overlayLive.boxes = [];
  if (!privacyBlurBusy) selectionEl?.classList.remove('is-ocr-scanning');
  if (overlayLiveLayer) {
    overlayLiveLayer.hidden = true;
    overlayLiveLayer.replaceChildren();
  }
  syncOcrLiveDock();
}

function renderOverlayLive() {
  if (!overlayLiveLayer || !window.SuiraLiveText) return;
  const visibleBoxes = filterRedactedLiveBoxes(overlayLive.boxes);
  if (!overlayLive.active || !visibleBoxes.length || !hasSelection()) {
    overlayLiveLayer.hidden = true;
    overlayLiveLayer.replaceChildren();
    syncOcrLiveDock();
    return;
  }
  const s = state.selection;
  const fit = { x: metrics.left + s.x, y: metrics.top + s.y, w: s.w, h: s.h };
  const isTranslatePurpose = overlayLive.purpose === 'translate';
  window.SuiraLiveText.renderLiveLayerDom({
    layerEl: overlayLiveLayer,
    boxes: visibleBoxes,
    fitRect: fit,
    mode: isTranslatePurpose ? 'translate' : 'live',
    variant: 'spotlight',
    showBar: false,
    showTranslateFab: true,
    fabKind: isTranslatePurpose ? 'translate-toggle' : 'live-toggle',
    overlayEnabled: overlayLive.overlayVisible,
    busy: overlayLive.busy,
    onAction: handleOverlayLiveAction
  });
  syncOcrLiveDock();
}

function liveTextString(translated = false) {
  const safeBoxes = filterRedactedLiveBoxes(overlayLive.boxes);
  if (translated && window.SuiraLiveText?.collectBoxText) {
    return window.SuiraLiveText.collectBoxText(safeBoxes, { translated: true });
  }
  const raw = safeBoxes.map((b) => (translated && b.translated ? b.translated : b.text)).join('\n').trim();
  return window.SuiraTextSpacing ? window.SuiraTextSpacing.compactCapture(raw) : raw;
}

async function openOcrPopoutWindow() {
  if (!assertPrivacyBlurReady('提取文字小窗')) return;
  if (!hasSelection()) return;
  if (typeof window.suira?.ocrWindow?.open !== 'function') {
    showAction('独立编辑窗暂不可用', 'error');
    return;
  }
  const selCanvas = compositeSelection({ redactionsOnly: true, withoutBeautify: true, withoutLiveOverlay: true });
  if (!selCanvas) { showAction('无法读取选区画面', 'error'); return; }
  const dataUrl = selCanvas.toDataURL('image/png');
  const width = selCanvas.width;
  const height = selCanvas.height;
  selCanvas.width = selCanvas.height = 0;

  const safeBoxes = filterRedactedLiveBoxes(overlayLive.boxes).map((b) => ({
    x: b.x,
    y: b.y,
    w: b.w,
    h: b.h,
    text: b.text,
    translated: b.translated || '',
    ...(b.translatedRect ? { translatedRect: b.translatedRect } : {}),
    ...(b.translatedMerged ? { translatedMerged: true } : {}),
    colors: b.colors || null
  }));
  const isTranslate = overlayLive.purpose === 'translate';
  const text = isTranslate && window.SuiraLiveText?.collectBoxText
    ? window.SuiraLiveText.collectBoxText(safeBoxes, { translated: false, paragraphs: true })
    : liveTextString(false);
  const hasTranslated = safeBoxes.some((b) => Boolean(b.translated));
  const translatedText = hasTranslated ? liveTextString(true) : '';
  const res = await window.suira.ocrWindow.open({
    dataUrl,
    width,
    height,
    text,
    translatedText,
    boxes: safeBoxes,
    mode: overlayLive.purpose === 'translate' ? 'translate' : 'live',
    targetLang: overlayLive.targetLang || '',
    closeOverlay: true
  });
  if (!res?.ok) {
    showAction(res?.error || '打开小窗失败', 'error');
  }
}

async function handleOverlayLiveAction(action, event) {
  if (action === 'close' || action === 'back') { clearOverlayLive(); updateBeautifyPreview(); return; }
  if (action === 'cancel') { cancel(); return; }
  if (action === 'configure-translate') {
    await window.suira.capture.cancel();
    window.suira.textTools?.configure?.();
    return;
  }
  if (action === 'toggle-live-overlay') {
    overlayLive.overlayVisible = !overlayLive.overlayVisible;
    renderOverlayLive();
    updateBeautifyPreview();
    showAction(overlayLive.overlayVisible ? '已开启文字圈选 · 可直接划选复制' : '已切回原图 · 再点右下角按钮重新圈选');
    return;
  }
  if (action === 'switch-translate') {
    overlayLive.purpose = 'translate';
    await runOverlayInPlaceTranslate();
    return;
  }
  if (action === 'toggle-translate') {
    if (overlayLive.purpose === 'translate') {
      if (overlayLive.overlayVisible && overlayLive.mode === 'translate') {
        overlayLive.overlayVisible = false;
        renderOverlayLive();
        updateBeautifyPreview();
        showAction('已隐藏译文，查看原图 · 再点蓝钮恢复译文');
      } else if (overlayLive.boxes.some((b) => b.translated)) {
        overlayLive.mode = 'translate';
        overlayLive.overlayVisible = true;
        renderOverlayLive();
        updateBeautifyPreview();
        showAction('已恢复原地译文');
      } else {
        await runOverlayInPlaceTranslate({ force: true });
      }
    } else {
      overlayLive.purpose = 'translate';
      await runOverlayInPlaceTranslate();
    }
    return;
  }
  if (action === 'mode-translate') { overlayLive.purpose = 'translate'; await runOverlayInPlaceTranslate(); return; }
  if (action === 'mode-live') {
    overlayLive.purpose = 'ocr';
    overlayLive.mode = 'live';
    overlayLive.overlayVisible = true;
    renderOverlayLive();
    updateBeautifyPreview();
    return;
  }
  if (action === 'popout') { await openOcrPopoutWindow(); return; }
  if (action === 'extract-table') {
    const safeBoxes = filterRedactedLiveBoxes(overlayLive.boxes);
    const copyFormat = event?.shiftKey ? 'markdown' : 'excel';
    const res = await window.suira?.ocr?.extractTable?.({ boxes: safeBoxes, copyFormat });
    if (!res?.ok) { showAction(res?.error || '未检测到表格结构', 'error'); return; }
    if (res.isTable && res.proPreviewOnly) {
      openProExportGate({
        title: `已识别 ${res.rowCount}×${res.colCount} 表格（预览）`,
        desc: res.proMessage || '「提取表格」复制到 Excel / Markdown 属于随序 Pro 权益，¥9.90 买断即可一键复制。',
        preview: res.markdown || res.tsv || '',
        reason: res.proMessage || '「提取表格」复制与导出属于随序 Pro 权益。'
      });
      return;
    }
    if (res.isTable) {
      showAction(copyFormat === 'markdown' ? `已复制 ${res.rowCount}×${res.colCount} Markdown 表格` : `已提取 ${res.rowCount}×${res.colCount} 表格（直粘 Excel）`, 'copied');
    } else if (res.code) {
      showAction('已按缩进还原代码并复制', 'copied');
    } else {
      showAction('未检测到明显表格结构', 'error');
    }
    return;
  }
  const writeLiveClipboard = async (text) => {
    if (typeof window.suira?.ocrWindow?.copyText === 'function') {
      const res = await window.suira.ocrWindow.copyText(text);
      if (res?.ok) return;
      throw new Error(res?.error || '未能复制，请重试。');
    }
    await navigator.clipboard.writeText(text);
  };
  if (action === 'copy-selected' || action === 'copy-text') {
    const sel = String(window.getSelection()?.toString() || '').trim();
    const text = sel || liveTextString(overlayLive.mode === 'translate');
    if (!text) { showAction('没有可复制的文字', 'error'); return; }
    const button = ocrLiveDock?.querySelector('[data-ocr-dock="copy-text"]:not([hidden])');
    const request = ++liveCopyRevision;
    const { seq, mode, purpose } = overlayLive;
    const current = () => request === liveCopyRevision && seq === overlayLive.seq &&
      mode === overlayLive.mode && purpose === overlayLive.purpose;
    window.suiraIcons.copied(button, false);
    try {
      await writeLiveClipboard(text);
      if (!current()) return;
      window.suiraIcons.copied(button);
      showAction(sel ? `已复制选中 ${sel.length} 字` : `已复制全文 ${text.length} 字`, 'copied');
    } catch { if (current()) showAction('未能复制，请重试。', 'error'); }
    return;
  }
  if (action === 'copy-all') {
    const text = liveTextString(overlayLive.mode === 'translate');
    if (!text) return;
    try { await writeLiveClipboard(text); showAction(`已复制 ${text.length} 字`, 'copied'); }
    catch { showAction('未能复制，请重试。', 'error'); }
    return;
  }
  if (action === 'confirm') {
    const sel = String(window.getSelection()?.toString() || '').trim();
    if (overlayLive.mode === 'translate' && !sel) {
      await finish('copy');
      return;
    }
    const text = sel || liveTextString(overlayLive.mode === 'translate');
    if (!text) { await finish('copy'); return; }
    try {
      await writeLiveClipboard(text);
      await captureApi.cancel();
    } catch { showAction('未能复制，请重试。', 'error'); }
    return;
  }
  if (action === 'copy-image') {
    finish('copy');
  }
}

async function startOverlayLiveText(autoTranslate = false, { fallbackToLegacy = false } = {}) {
  if (!assertPrivacyBlurReady('实况文本')) return false;
  if (!hasSelection() || !window.SuiraLiveText) { showAction('请先框选区域', 'error'); return false; }
  if (typeof window.suira?.ocr?.redactBoxes !== 'function') {
    if (fallbackToLegacy) return false;
    showAction('定位识别接口不可用', 'error');
    return false;
  }
  if (overlayLive.busy) return true;
  closeOcrResult();
  const selCanvas = compositeSelection({ redactionsOnly: true, withoutBeautify: true, withoutLiveOverlay: true });
  if (!selCanvas) { showAction('无法读取选区画面', 'error'); return false; }
  const dataUrl = selCanvas.toDataURL('image/png');
  const seq = ++overlayLive.seq;
  overlayLive.busy = true;
  window.suiraIcons.scanning(ocrToolButton, true);
  selectionEl?.classList.add('is-ocr-scanning');
  showAction(autoTranslate ? '正在识别并翻译选区文字…' : '正在识别选区文字…', '', 'live');
  try {
    const res = await window.suira.ocr.redactBoxes(dataUrl);
    if (seq !== overlayLive.seq) return true;
    if (!res?.ok) throw new Error(res?.error || '文字识别失败');
    const raw = Array.isArray(res.boxes) ? res.boxes : [];
    if (!raw.length) {
      if (fallbackToLegacy) return false;
      throw new Error('选区中未识别到可定位的文字');
    }
    const visibleRaw = filterRedactedLiveBoxes(raw);
    if (!visibleRaw.length) throw new Error('选区文字已被脱敏遮挡');
    lastRedactionFingerprint = redactionFingerprint();
    overlayLive.boxes = window.SuiraLiveText.enrichBoxesWithColors(selCanvas, visibleRaw).map(b => ({ ...b, translated: '' }));
    overlayLive.active = true;
    overlayLive.purpose = autoTranslate ? 'translate' : 'ocr';
    overlayLive.mode = autoTranslate ? 'translate' : 'live';
    overlayLive.overlayVisible = true;
    overlayLive.needsConfigure = false;
    overlayLive.targetLang = SuiraTranslateLanguage.defaultTarget(overlayLive.boxes.map((b) => b.text).join('\n'));
    overlayLive.busy = false;
    renderOverlayLive();
    if (autoTranslate) {
      window.suiraIcons.scanning(ocrToolButton, false);
      await runOverlayInPlaceTranslate({ force: true });
    } else {
      showAction(`已识别 ${overlayLive.boxes.length} 行文字 · 直接划选复制、点蓝钮看原图或按 Tab 打开小窗`);
    }
    return true;
  } catch (error) {
    if (seq === overlayLive.seq) {
      if (fallbackToLegacy) return false;
      showAction(error.message || '文字识别失败', 'error');
    }
    return false;
  } finally {
    selCanvas.width = selCanvas.height = 0;
    if (seq === overlayLive.seq) {
      window.suiraIcons.scanning(ocrToolButton, false);
      clearPendingAction('live');
      overlayLive.busy = false;
      if (!privacyBlurBusy) selectionEl?.classList.remove('is-ocr-scanning');
    }
  }
}

async function runOverlayInPlaceTranslate({ force = false, targetLang = '' } = {}) {
  overlayLive.boxes = filterRedactedLiveBoxes(overlayLive.boxes);
  if (!overlayLive.boxes.length || !window.SuiraLiveText) {
    await startOverlayLiveText(true);
    return;
  }
  if (overlayLive.busy && !force) return;
  const seq = ++overlayLive.seq;
  overlayLive.purpose = 'translate';
  overlayLive.busy = true;
  overlayLive.needsConfigure = false;
  if (targetLang) overlayLive.targetLang = targetLang;
  else if (!overlayLive.targetLang) {
    overlayLive.targetLang = SuiraTranslateLanguage.defaultTarget(overlayLive.boxes.map(b => b.text).join('\n'));
  }
  syncOcrLiveDock();
  selectionEl?.classList.add('is-ocr-scanning');
  showAction('正在翻译选区文字…', '', 'live');
  try {
    const status = await window.suira.translate.status();
    if (seq !== overlayLive.seq) return;
    if (!status?.configured) {
      overlayLive.needsConfigure = true;
      overlayLive.overlayVisible = false;
      overlayLive.busy = false;
      renderOverlayLive();
      showAction('请先在设置中下载离线翻译包', 'error');
      return;
    }
    const activeBoxes = filterRedactedLiveBoxes(overlayLive.boxes);
    overlayLive.boxes = activeBoxes;
    if (!activeBoxes.length) { clearOverlayLive(); showAction('选区文字已被脱敏遮挡', 'error'); return; }
    const needTranslate = force || activeBoxes.some(b => !b.translated && !b.translatedMerged);
    let partialWarning = '';
    if (needTranslate) {
      const groups = window.SuiraLiveText.groupBoxesIntoParagraphs(activeBoxes);
      const packed = window.SuiraLiveText.packTranslationLines(groups);
      const target = overlayLive.targetLang || SuiraTranslateLanguage.defaultTarget(groups.map(g => g.text).join('\n'));
      const res = await window.suira.translate.run({ text: packed, source: 'auto', target });
      if (seq !== overlayLive.seq) return;
      if (!res?.ok) throw new Error(res?.error || '翻译失败');
      const unpacked = window.SuiraLiveText.unpackTranslationLines(typeof res.rawText === 'string' ? res.rawText : res.text, groups);
      window.SuiraLiveText.applyParagraphTranslations(activeBoxes, groups, unpacked);
      if (unpacked && unpacked.aligned === false) {
        partialWarning = unpacked.missingCount >= groups.length
          ? '译文未能按段对齐，已保留原文'
          : `部分译文未对齐（${unpacked.missingCount} 段已保留原文）`;
      }
    }
    overlayLive.active = true;
    overlayLive.mode = 'translate';
    overlayLive.overlayVisible = true;
    overlayLive.busy = false;
    renderOverlayLive();
    updateBeautifyPreview();
    showAction(partialWarning || '已原地显示译文 · 点右下角蓝钮切回原图，按 Tab 打开对照小窗', partialWarning ? 'error' : '');
  } catch (error) {
    if (seq === overlayLive.seq) showAction(error.message || '原地翻译失败', 'error');
  } finally {
    if (seq === overlayLive.seq) {
      clearPendingAction('live');
      overlayLive.busy = false;
      if (!privacyBlurBusy) selectionEl?.classList.remove('is-ocr-scanning');
      syncOcrLiveDock();
      if (overlayLive.active) {
        overlayLiveLayer?.querySelector('.live-translate-fab')?.classList.remove('is-busy');
      }
    }
  }
}

let privacyBlurToken = 0;
function invalidatePrivacyBlur() {
  clearPendingAction('privacy');
  selectionRev += 1;
  privacyBlurToken += 1;
  privacyBlurBusy = false;
  privacyScanCache = null;
  setPrivacyRedactBar(false);
  clearOverlayLive();
  selectionEl?.classList.remove('is-ocr-scanning');
}
function makeAutoRedactAnnotation(match, sel, isPreviewOnly) {
  return {
    id: nextAnnotationId++,
    type: 'blur',
    x: sel.x + match.x * sel.w,
    y: sel.y + match.y * sel.h,
    w: Math.max(12, match.w * sel.w),
    h: Math.max(10, match.h * sel.h),
    color: state.color,
    width: 8,
    redactSource: 'auto',
    redactCategory: match.category || 'secret',
    ...(isPreviewOnly ? { autoRedact: true } : {})
  };
}
function applyPrivacyMatchesForCurrentCats(cache, { pushUndo = true } = {}) {
  const isPreviewOnly = !state.payload?.capturePro;
  const enabledMatches = cache.matches.filter((m) => privacyRedactCats[m.category || 'secret']);
  const skippedMatches = cache.matches.filter((m) => !privacyRedactCats[m.category || 'secret']);
  const hadAuto = state.annotations.some((item) => item?.redactSource === 'auto');
  if (pushUndo && (hadAuto || enabledMatches.length)) pushUndoSnapshot();
  state.annotations = state.annotations.filter((item) => item?.redactSource !== 'auto');
  for (const m of enabledMatches) {
    state.annotations.push(makeAutoRedactAnnotation(m, cache.sel, isPreviewOnly));
  }
  if (state.selectedAnnotationId && !selectedAnnotation()) state.selectedAnnotationId = null;
  renderAnnotations();
  syncToolOptions();
  updateBeautifyPreview();
  setPrivacyRedactBar(true);
  const enabledLabels = [...new Set(enabledMatches.map((m) => m.label))].slice(0, 3).join(' / ');
  const skippedLabels = [...new Set(skippedMatches.map((m) => PRIVACY_CAT_LABELS[m.category] || m.label))].slice(0, 2).join('、');
  if (privacyRedactBar.hidden && cache.matches.length) {
    const result = isPreviewOnly ? '已预览脱敏' : '已自动脱敏';
    showAction(`检测到 ${cache.matches.length} 处，${result} ${enabledMatches.length} 处，可在「马赛克」中调整脱敏项`);
  } else if (enabledMatches.length && skippedMatches.length) {
    showAction(isPreviewOnly
      ? `已预览脱敏 ${enabledMatches.length} 处（${enabledLabels}）· 另检测到 ${skippedMatches.length} 处${skippedLabels}，点上方芯片可一键勾选`
      : `已自动脱敏 ${enabledMatches.length} 处（${enabledLabels}）· 另检测到 ${skippedMatches.length} 处${skippedLabels}，点上方「${skippedLabels}」可一并打码`);
  } else if (enabledMatches.length) {
    showAction(isPreviewOnly
      ? `已预览脱敏 ${enabledMatches.length} 处（${enabledLabels}）· 导出时解锁 Pro，手动打码永久免费`
      : `已自动脱敏 ${enabledMatches.length} 处（${enabledLabels}），点上方芯片可切换脱敏范围`);
  } else if (skippedMatches.length) {
    showAction(`检测到 ${skippedMatches.length} 处${skippedLabels}（当前未勾选），点击上方「${skippedLabels}」即可一键打码`);
  } else {
    showAction('未检测到电话、姓名、邮箱、证件或密钥等敏感信息');
  }
}
function togglePrivacyCategory(cat) {
  if (!Object.prototype.hasOwnProperty.call(PRIVACY_CAT_DEFAULTS, cat)) return;
  const nextOn = !privacyRedactCats[cat];
  privacyRedactCats[cat] = nextOn;
  savePrivacyRedactCats();
  const label = PRIVACY_CAT_LABELS[cat] || cat;
  const cache = validPrivacyScanCache();
  if (cache) {
    const catMatches = cache.matches.filter((m) => (m.category || 'secret') === cat);
    const hasExisting = state.annotations.some((item) => item?.redactSource === 'auto' && item?.redactCategory === cat);
    if (nextOn) {
      if (catMatches.length) {
        pushUndoSnapshot();
        const isPreviewOnly = !state.payload?.capturePro;
        state.annotations = state.annotations.filter((item) => !(item?.redactSource === 'auto' && item?.redactCategory === cat));
        for (const m of catMatches) {
          state.annotations.push(makeAutoRedactAnnotation(m, cache.sel, isPreviewOnly));
        }
        renderAnnotations();
        syncToolOptions();
        updateBeautifyPreview();
        showAction(`已为 ${catMatches.length} 处${label}打码（偏好已记住）`);
      } else {
        showAction(`已开启「${label}」自动脱敏（当前选区未检测到${label}）`);
      }
    } else {
      if (hasExisting) {
        pushUndoSnapshot();
        state.annotations = state.annotations.filter((item) => !(item?.redactSource === 'auto' && item?.redactCategory === cat));
        if (state.selectedAnnotationId && !selectedAnnotation()) state.selectedAnnotationId = null;
        renderAnnotations();
        syncToolOptions();
        updateBeautifyPreview();
        showAction(`已取消「${label}」自动打码（偏好已记住）`);
      } else {
        showAction(`已关闭「${label}」自动脱敏（偏好已记住）`);
      }
    }
  } else {
    showAction(nextOn ? `已开启「${label}」自动脱敏，点击「一键智能脱敏」立即生效` : `已关闭「${label}」自动脱敏（偏好已记住）`);
  }
  syncPrivacyRedactBar();
}
async function runPrivacyAutoBlur() {
  if (privacyBlurBusy) return;
  const sel = state.selection ? { ...state.selection } : null;
  if (!sel || sel.w < 8 || sel.h < 8) { showAction('请先框选区域后再一键脱敏', 'error'); return; }
  const cached = validPrivacyScanCache();
  if (cached) {
    applyPrivacyMatchesForCurrentCats(cached, { pushUndo: true });
    return;
  }
  if (typeof window.suira?.ocr?.redactBoxes !== 'function') { showAction('离线智能脱敏接口不可用', 'error'); return; }
  const dataUrl = dataUrlOfSelection({ withoutAnnotations: true });
  if (!dataUrl) { showAction('无法读取选区画面', 'error'); return; }
  const startSeq = showSeq;
  const startSelRev = selectionRev;
  const token = ++privacyBlurToken;
  privacyBlurBusy = true;
  selectionEl?.classList.add('is-ocr-scanning');
  showAction('正在离线扫描敏感信息…', '', 'privacy');
  try {
    const res = await window.suira.ocr.redactBoxes(dataUrl);
    if (token !== privacyBlurToken || startSeq !== showSeq || startSelRev !== selectionRev || !state.selection) return;
    if (!res?.ok) throw new Error(res?.error || '脱敏扫描失败');
    const matches = Array.isArray(res.matches) ? res.matches : [];
    privacyScanCache = { showSeq: startSeq, selectionRev: startSelRev, sel, matches };
    applyPrivacyMatchesForCurrentCats(privacyScanCache, { pushUndo: true });
  } catch (error) {
    if (token === privacyBlurToken && startSeq === showSeq) showAction(error?.message || '智能脱敏失败', 'error');
  } finally {
    if (token === privacyBlurToken) {
      clearPendingAction('privacy');
      privacyBlurBusy = false;
      selectionEl?.classList.remove('is-ocr-scanning');
    }
  }
}

function restoreEdit(from, to, action) {
  if (state.drawing) return;
  const edit = from.pop();
  if (!edit) return;
  const regionChanged = Object.hasOwn(edit, 'selection');
  to.push(regionChanged ? regionSnapshot() : { annotations: cloneAnnotations(), steps: state.steps });
  state.annotations = edit.annotations;
  state.steps = edit.steps;
  if (regionChanged) {
    invalidatePrivacyBlur();
    hideSnapPreview();
    state.selection = edit.selection;
    state.selectionReady = hasSelection();
    state.selectionSnapped = false;
    state.selectedAnnotationId = null;
    lockSize(edit.locked);
    setTool('select');
    renderSelection();
  }
  if (state.selectedAnnotationId && !selectedAnnotation()) state.selectedAnnotationId = null;
  const selected = selectedAnnotation();
  if (SHAPE_TYPES.includes(selected?.type)) {
    syncShapeIcon(selected.type);
    if (state.mode === 'annotate' && SHAPE_TYPES.includes(state.tool)) {
      state.tool = root.dataset.tool = selected.type;
    }
  }
  syncHistoryButtons();
  renderAnnotations();
  syncToolOptions();
  updateBeautifyPreview();
  cueDockButton(toolDock.querySelector(`[data-action="${action}"]`), action === 'undo' ? -1 : 1);
  showAction(action === 'undo' ? '已撤销一步' : '已重做一步');
}

function undo() { restoreEdit(state.undoStack, state.redoStack, 'undo'); }
function redo() { restoreEdit(state.redoStack, state.undoStack, 'redo'); }

let beautifyGrainTile = null;

function hexToRgba(hex, alpha) {
  const clean = String(hex || '').trim().replace(/^#/, '');
  if (clean.length !== 6) return hex;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function getBeautifyGrainTile() {
  if (beautifyGrainTile) return beautifyGrainTile;
  const tile = document.createElement('canvas');
  tile.width = 96;
  tile.height = 96;
  const gctx = tile.getContext('2d');
  const img = gctx.createImageData(96, 96);
  let seed = 0x51a7c3d9;
  for (let i = 0; i < img.data.length; i += 4) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const v = (seed >>> 24) & 255;
    img.data[i] = v;
    img.data[i + 1] = v;
    img.data[i + 2] = v;
    img.data[i + 3] = 7;
  }
  gctx.putImageData(img, 0, 0);
  beautifyGrainTile = tile;
  return tile;
}

function paintBeautifyBackground(ctx, width, height, preset) {
  if ((preset.mode === 'bloom' || preset.mode === 'bloom-dark') && Array.isArray(preset.clouds) && preset.clouds.length >= 3) {
    const isDark = preset.mode === 'bloom-dark';
    ctx.fillStyle = themePaint(isDark ? 'beautify-bloom-dark-base' : 'beautify-bloom-base');
    ctx.fillRect(0, 0, width, height);
    const diag = Math.hypot(width, height);
    const clouds = [
      { cx: width * 0.22, cy: height * 0.24, r: diag * 0.56, color: themePaint(preset.clouds[0]), peak: isDark ? 0.84 : 0.88 },
      { cx: width * 0.78, cy: height * 0.76, r: diag * 0.60, color: themePaint(preset.clouds[2]), peak: isDark ? 0.82 : 0.86 },
      { cx: width * 0.54, cy: height * 0.44, r: diag * 0.54, color: themePaint(preset.clouds[1]), peak: isDark ? 0.68 : 0.78 }
    ];
    for (const c of clouds) {
      const rg = ctx.createRadialGradient(c.cx, c.cy, 0, c.cx, c.cy, Math.max(1, c.r));
      rg.addColorStop(0, hexToRgba(c.color, c.peak));
      rg.addColorStop(0.38, hexToRgba(c.color, +(c.peak * 0.56).toFixed(3)));
      rg.addColorStop(0.72, hexToRgba(c.color, +(c.peak * 0.16).toFixed(3)));
      rg.addColorStop(1, hexToRgba(c.color, 0));
      ctx.fillStyle = rg;
      ctx.fillRect(0, 0, width, height);
    }
    const pattern = ctx.createPattern(getBeautifyGrainTile(), 'repeat');
    if (pattern) {
      ctx.fillStyle = pattern;
      ctx.fillRect(0, 0, width, height);
    }
    return;
  }
  const grad = ctx.createLinearGradient(0, 0, width, height);
  grad.addColorStop(0, themePaint(preset.start));
  grad.addColorStop(1, themePaint(preset.end));
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);
}

function applyBeautifyFrame(sourceCanvas, config) {
  if (!config?.enabled || !OverlayTools) return sourceCanvas;
  const layout = OverlayTools.computeBeautifyLayout(sourceCanvas.width, sourceCanvas.height, config);
  const preset = OverlayTools.BEAUTIFY_PRESETS.find((p) => p.id === config.preset) || OverlayTools.BEAUTIFY_PRESETS[0];
  const out = document.createElement('canvas');
  out.width = layout.width;
  out.height = layout.height;
  const ctx = out.getContext('2d');
  paintBeautifyBackground(ctx, layout.width, layout.height, preset);

  if (config.shadow && config.shadow !== 'none') {
    ctx.save();
    ctx.shadowColor = themePaint(config.shadow === 'deep' ? 'beautify-shadow-deep' : 'beautify-shadow-soft');
    ctx.shadowBlur = config.shadow === 'deep' ? 42 : 24;
    ctx.shadowOffsetY = config.shadow === 'deep' ? 18 : 10;
    ctx.fillStyle = themePaint('beautify-chrome-bg');
    drawRoundedRectPath(ctx, layout.cardX, layout.cardY, layout.cardWidth, layout.cardHeight, layout.radius);
    ctx.fill();
    ctx.restore();
  }
  ctx.save();
  drawRoundedRectPath(ctx, layout.cardX, layout.cardY, layout.cardWidth, layout.cardHeight, layout.radius);
  ctx.clip();
  if (layout.titleBar > 0) {
    ctx.fillStyle = themePaint('beautify-chrome-bg');
    ctx.fillRect(layout.cardX, layout.cardY, layout.cardWidth, layout.titleBar);
    const dotY = layout.cardY + layout.titleBar / 2;
    const dots = ['beautify-dot-red', 'beautify-dot-yellow', 'beautify-dot-green'];
    dots.forEach((tok, idx) => {
      ctx.fillStyle = themePaint(tok);
      ctx.beginPath();
      ctx.arc(layout.cardX + 18 + idx * 18, dotY, 5.5, 0, Math.PI * 2);
      ctx.fill();
    });
  }
  ctx.drawImage(sourceCanvas, 0, 0, sourceCanvas.width, sourceCanvas.height, layout.imageX, layout.imageY, layout.imageW, layout.imageH);
  ctx.restore();

  ctx.save();
  ctx.strokeStyle = themePaint('beautify-frame-edge');
  ctx.lineWidth = 1;
  drawRoundedRectPath(ctx, layout.cardX + 0.5, layout.cardY + 0.5, layout.cardWidth - 1, layout.cardHeight - 1, layout.radius);
  ctx.stroke();
  ctx.restore();

  sourceCanvas.width = sourceCanvas.height = 0;
  return out;
}

function updateBeautifyPreview() {
  if (!beautifyPreviewCanvas || beautifyPopover.hidden || !hasSelection() || !state.image) return;
  const raw = compositeSelection({ withoutBeautify: true });
  if (!raw) return;
  const framed = state.beautify.enabled ? applyBeautifyFrame(raw, state.beautify) : raw;
  const ctx = beautifyPreviewCanvas.getContext('2d');
  const cw = beautifyPreviewCanvas.width, ch = beautifyPreviewCanvas.height;
  ctx.clearRect(0, 0, cw, ch);
  const scale = Math.min(cw / framed.width, ch / framed.height);
  const dw = Math.max(1, Math.round(framed.width * scale));
  const dh = Math.max(1, Math.round(framed.height * scale));
  ctx.drawImage(framed, Math.round((cw - dw) / 2), Math.round((ch - dh) / 2), dw, dh);
  framed.width = framed.height = 0;
}

/**
 * 把选区合成成一张图。
 * options.withoutAnnotations=true 时只截原始画面，用于「查看原图」。
 */
function compositeSelection(options = {}) {
  if (!hasSelection() || !state.image) return null;
  const s = state.selection;
  const vbW = !editorMode && state.payload?.bounds?.width ? state.payload.bounds.width : metrics.width;
  const vbH = !editorMode && state.payload?.bounds?.height ? state.payload.bounds.height : metrics.height;
  const rx = metrics.width > 0 ? vbW / metrics.width : 1;
  const ry = metrics.height > 0 ? vbH / metrics.height : 1;
  const vs = { x: s.x * rx, y: s.y * ry, w: s.w * rx, h: s.h * ry };
  const tile = state.rawTiles?.find(t =>
    vs.x >= t.x - 0.5 && vs.y >= t.y - 0.5 && vs.x + vs.w <= t.x + t.width + 0.5 && vs.y + vs.h <= t.y + t.height + 0.5
  );
  const image = tile?.image || state.image;
  const box = sourceBox();
  const x = tile ? Math.max(0, vs.x - tile.x) : s.x - box.x;
  const y = tile ? Math.max(0, vs.y - tile.y) : s.y - box.y;
  const selW = tile ? vs.w : s.w;
  const selH = tile ? vs.h : s.h;
  const width = tile?.width || box.w, height = tile?.height || box.h;
  // 对齐源图像素边界；drawImage 的源、目标尺寸相同，避免分数坐标插值模糊文字。
  const sx = Math.max(0, Math.round((x / width) * image.width));
  const sy = Math.max(0, Math.round((y / height) * image.height));
  const right = Math.min(image.width, Math.round(((x + selW) / width) * image.width));
  const bottom = Math.min(image.height, Math.round(((y + selH) / height) * image.height));
  const sw = Math.max(1, right - sx), sh = Math.max(1, bottom - sy);
  const output = document.createElement('canvas');
  output.width = Math.max(1, Math.round(sw));
  output.height = Math.max(1, Math.round(sh));
  const ctx = output.getContext('2d');
  ctx.imageSmoothingEnabled=false;
  ctx.drawImage(image, sx, sy, sw, sh, 0, 0, output.width, output.height);
  if (options.withoutAnnotations) return output;

  const redactionsOnly = Boolean(options.redactionsOnly);
  const hasSpotlight = !redactionsOnly && state.annotations.some((item) => item.type === 'spotlight');
  if (hasSpotlight) {
    ctx.save();
    ctx.scale(output.width / s.w, output.height / s.h);
    ctx.translate(-s.x, -s.y);
    drawSpotlightLayer(ctx, state.annotations, s);
    ctx.restore();
  }
  if (!redactionsOnly && !options.withoutLiveOverlay && overlayLive.active && overlayLive.mode === 'translate' && overlayLive.overlayVisible && overlayLive.boxes.length && window.SuiraLiveText) {
    const safeBoxes = filterRedactedLiveBoxes(overlayLive.boxes);
    if (safeBoxes.length) {
      window.SuiraLiveText.paintTranslatedOverlayToContext(ctx, safeBoxes, { x: 0, y: 0, w: output.width, h: output.height });
    }
  }
  for (const item of state.annotations) {
    if (item.type === 'spotlight' || !annotationIntersectsSelection(item)) continue;
    if (redactionsOnly && !['blur','mosaic','mosaicBrush','eraser'].includes(item.type)) continue;
    if (item.type === 'eraser') {
      // Restore original pixels in the same source tile, including its alpha.
      ctx.save();
      ctx.scale(output.width/s.w, output.height/s.h);
      ctx.translate(-s.x,-s.y);
      ctx.clip(brushPath(item));
      ctx.resetTransform();
      ctx.clearRect(0,0,output.width,output.height);
      ctx.drawImage(image,sx,sy,sw,sh,0,0,output.width,output.height);
      ctx.restore();
      continue;
    }
    if (item.type === 'blur') {
      drawNativeBlurToExport(ctx, item, image, tile, s, output.width, output.height);
      continue;
    }
    ctx.save();
    ctx.scale(output.width / s.w, output.height / s.h);
    ctx.translate(-s.x, -s.y);
    drawAnnotationToContext(ctx, item);
    ctx.restore();
  }
  if (!redactionsOnly) {
    ctx.save();
    ctx.scale(output.width / s.w, output.height / s.h);
    ctx.translate(-s.x, -s.y);
    drawWatermark(ctx);
    ctx.restore();
  }
  if (!options.withoutBeautify && state.beautify.enabled) {
    return applyBeautifyFrame(output, state.beautify);
  }
  return output;
}

function annotationIntersectsSelection(item) {
  const s = state.selection;
  const box = OverlayTools ? OverlayTools.annotationBounds(item, measureCanvasText) : null;
  if (!box) return false;
  return box.x + box.w >= s.x && box.y + box.h >= s.y && box.x <= s.x + s.w && box.y <= s.y + s.h;
}

function drawAnnotationToContext(ctx, item) {
  drawAnnotation(item, ctx);
}

function watermarkTokens() {
  return {
    white: themePaint('wm-color-white') || themePaint('drawing-white'),
    dark: themePaint('wm-color-dark') || themePaint('drawing-black'),
    blue: themePaint('wm-color-blue'),
    coral: themePaint('wm-color-coral'),
    amber: themePaint('wm-color-amber'),
    jade: themePaint('wm-color-jade'),
    violet: themePaint('wm-color-violet'),
    gradA: themePaint('wm-grad-a'),
    gradB: themePaint('wm-grad-b'),
    gradC: themePaint('wm-grad-c'),
    gradD: themePaint('wm-grad-d'),
    badgeLightBg: themePaint('wm-badge-light-bg'),
    badgeDarkBg: themePaint('wm-badge-dark-bg'),
    badgeRimLight: themePaint('wm-badge-rim-light'),
    badgeRimDark: themePaint('wm-badge-rim-dark')
  };
}

function drawWatermark(ctx) {
  if (!hasSelection()) return;
  SuiraCaptureMark.draw(ctx, state.watermark, state.selection, themePaint('font-ui'),
    themePaint('drawing-white'), themePaint('drawing-black'), watermarkTokens());
}

function syncMarkFields() {
  const mark = state.watermark;
  for (const key of ['enabled', 'auto']) {
    const el = $('#watermark-' + key);
    if (el) el.checked = Boolean(mark[key]);
  }
  for (const key of ['size', 'opacity', 'angle']) {
    const el = $('#watermark-' + key);
    if (el && mark[key] !== undefined) el.value = mark[key];
  }
  $('#mark-alpha').textContent = mark.opacity + '%';
  $('#mark-size').textContent = mark.size;
  const angleOut = $('#mark-angle');
  if (angleOut) angleOut.textContent = `${mark.angle || 0}°`;
  const boldBtn = $('#watermark-bold');
  if (boldBtn) boldBtn.setAttribute('aria-pressed', String(mark.bold !== false));
  $('#mark-status').textContent = !state.payload?.capturePro
    ? '实时预览免费 · 导出带水印成图与自动水印需要 Pro'
    : mark.auto && !mark.text.trim() ? '输入文字后自动水印才会生效' : '';
  for (const button of watermarkPanel.querySelectorAll('[data-mark]')) {
    button.setAttribute('aria-pressed', String(mark.layout === button.dataset.mark));
  }
  for (const button of watermarkPanel.querySelectorAll('[data-mark-style]')) {
    button.setAttribute('aria-pressed', String((mark.style || 'plain') === button.dataset.markStyle));
  }
  for (const button of watermarkPanel.querySelectorAll('[data-mark-tone]')) {
    button.setAttribute('aria-pressed', String((mark.color || 'white') === button.dataset.markTone));
  }
  for (const button of watermarkPanel.querySelectorAll('[data-mark-font]')) {
    button.setAttribute('aria-pressed', String((mark.font || 'sans') === button.dataset.markFont));
  }
  const customWrap = $('#watermark-custom-wrap');
  const customInput = $('#watermark-custom-color');
  if (customWrap) {
    const isCustom = mark.color === 'custom' && !!mark.customColor;
    customWrap.classList.toggle('is-active', isCustom);
    customWrap.style.background = isCustom ? mark.customColor : '';
    if (customInput && mark.customColor) customInput.value = mark.customColor;
  }
}

async function saveMark() {
  const mark = state.watermark;
  if (!state.payload?.capturePro) return;
  try {
    const result = await captureApi.setWatermark(mark);
    if (!result?.ok) throw new Error();
  } catch {
    if (state.watermark === mark) showAction('水印偏好未保存，请重试','error');
  }
}

let proGateTrigger = null;
let proGatePendingAction = '';
let proGateReason = '';
function closeProExportGate() {
  const gate = $('#pro-export-gate');
  if (gate && !gate.hidden) {
    gate.hidden = true;
    const trigger = proGateTrigger?.getClientRects().length ? proGateTrigger : toolDock.querySelector('[data-action="copy"]');
    trigger?.focus({ preventScroll: true });
    proGateTrigger = null;
  }
  proGatePendingAction = '';
  proGateReason = '';
}
function openProExportGate({ title, desc, preview = '', action = '', reason = '' }) {
  const gate = $('#pro-export-gate');
  if (!gate) {
    window.suira?.license?.promptPro?.(reason || desc);
    return;
  }
  proGateTrigger = document.activeElement?.closest('button') || toolDock.querySelector(`[data-action="${action}"]`);
  proGatePendingAction = action;
  proGateReason = reason || desc;
  $('#pro-gate-title').textContent = title || '解锁随序 Pro';
  $('#pro-gate-desc').textContent = desc || '';
  const previewEl = $('#pro-gate-preview');
  previewEl.hidden = !preview;
  previewEl.textContent = preview || '';
  const stripBtn = $('#pro-gate-strip');
  const actionLabel = { copy: '复制', save: '保存', pin: '钉图', shelf: '加入任务' }[action] || '导出';
  stripBtn.hidden = !action;
  stripBtn.textContent = `去除 Pro 效果并免费${actionLabel}`;
  gate.hidden = false;
  $('#pro-gate-unlock')?.focus();
}
function activeCaptureProFeatures() {
  return {
    beautify: Boolean(state.beautify?.enabled),
    watermark: Boolean(state.watermark?.enabled && String(state.watermark.text || '').trim()),
    autoRedact: state.annotations.some((item) => item && item.autoRedact)
  };
}
function stripPreviewOnlyProFeatures() {
  let changed = false;
  if (state.beautify?.enabled) { state.beautify.enabled = false; changed = true; }
  if (state.watermark?.enabled) { state.watermark.enabled = false; state.watermark.auto = false; changed = true; }
  const nextAnns = state.annotations.filter((item) => !item?.autoRedact);
  if (nextAnns.length !== state.annotations.length) { state.annotations = nextAnns; changed = true; }
  if (changed) {
    renderAnnotations();
    syncToolOptions();
    if (beautifyEnabledInput) beautifyEnabledInput.checked = false;
    beautifyToggle?.classList.remove('is-enabled');
  }
}

/** 关闭「查看原图」时同时丢掉整张 PNG data URI 与解码位图（近全屏约 33MB）。 */
function closeOriginalViewer() {
  $('#original-viewer').hidden = true;
  $('#original-image').removeAttribute('src');
}

/** 临时合成画布一旦编码成 dataUrl 就立刻归还后备存储，不要跨 IPC 常驻。 */
function dataUrlOfSelection(options) {
  const output = compositeSelection(options);
  if (!output) return null;
  const dataUrl = output.toDataURL('image/png');
  output.width = output.height = 0;
  return dataUrl;
}

function assertPrivacyBlurReady(actionLabel = '继续操作') {
  if (!privacyBlurBusy) return true;
  showAction(`正在智能脱敏扫描，请稍候完成后再${actionLabel}`, 'error');
  return false;
}

// Re-edit only has the pixels inside the exported crop. Never send earlier regions.
function cropHistory(stack) {
  return stack.slice(stack.findLastIndex(edit => Object.hasOwn(edit, 'selection')) + 1);
}
let finishingSeq = -1;
let dockProgressTimer;
let dockActionButton;
function clearDockProgress() {
  clearTimeout(dockProgressTimer);
  clearPendingAction('export');
  toolDock.removeAttribute('aria-busy');
  dockActionButton?.removeAttribute('aria-busy');
  dockActionButton?.removeAttribute('aria-disabled');
  dockActionButton?.classList.remove('is-processing');
  finishingSeq = -1;
}

function resetDockFeedback() {
  clearDockEffects();
  clearDockProgress();
  window.suiraIcons.confirmed(dockActionButton, false);
  dockActionButton = null;
}

function beginDockProgress(action) {
  resetDockFeedback();
  const seq = finishingSeq = showSeq;
  dockActionButton = toolDock.querySelector(`[data-action="${action}"]`);
  toolDock.setAttribute('aria-busy', 'true');
  dockActionButton?.setAttribute('aria-busy', 'true');
  dockActionButton?.setAttribute('aria-disabled', 'true');
  dockProgressTimer = setTimeout(() => {
    if (seq !== showSeq || finishingSeq !== seq) return;
    const image = editorMode ? '图片' : '截图';
    const progress = {
      copy: `正在复制${image}…`, save: `正在保存${image}…`, pin: '正在创建钉图…',
      long: '正在准备长截图…', shelf: '正在加入任务…', insert: '正在插入截图…'
    };
    dockActionButton?.classList.add('is-processing');
    showAction(progress[action] || '正在处理截图…', '', 'export');
  }, 240);
}
// The exported bitmap and the re-edit history must describe the same frame.
// Capture input before it reaches canvas handlers or document shortcuts.
function guardExportInput(event) {
  if (finishingSeq !== showSeq) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}
for (const type of ['pointerdown','mousedown','click','dblclick','contextmenu','wheel','keydown','beforeinput','paste','drop']) {
  window.addEventListener(type, guardExportInput, { capture:true, passive:false });
}
async function finish(action = 'copy') {
  if (finishingSeq === showSeq || ocrBusy || state.drawing) return;
  if (!assertPrivacyBlurReady('导出')) return;
  if (!textEditor.hidden) confirmText();
  let dataUrl = dataUrlOfSelection();
  if (!dataUrl) {
    showAction('请先拖拽选择一个区域', 'error');
    return;
  }
  const seq = showSeq;
  try {
    const draft = !editorMode && ['copy', 'save'].includes(action) ? {
      dataUrl: state.payload?.reedit ? state.payload.dataUrl : dataUrlOfSelection({ withoutAnnotations: true }),
      selection: state.selection, annotations: state.annotations, steps: state.steps,
      undoStack: cropHistory(state.undoStack), redoStack: cropHistory(state.redoStack), nextAnnotationId,
      beautify: state.beautify, watermark: state.watermark, translation: translatedCaptureSnapshot()
    } : undefined;
    const proFeatures = activeCaptureProFeatures();
    beginDockProgress(action);
    const result = await captureApi.finish({ dataUrl, action, draft, region:state.selection, proFeatures });
    dataUrl = null;
    // 等待期间窗口可能已被收起并释放：迟到的结果不能再往旧 DOM 上弹提示
    if (seq !== showSeq) return;
    if (result?.proRequired) {
      const names = Array.isArray(result.features) && result.features.length ? result.features.join('、') : 'Pro 效果';
      openProExportGate({
        title: `解锁 Pro 导出「${names}」`,
        desc: result.error || `当前画面使用了「${names}」，¥9.90 一次买断解锁随序 Pro 即可不限次导出。`,
        action,
        reason: result.error
      });
      return;
    }
    if (result?.canceled) showAction(action === 'shelf' ? '已取消加入任务，可继续编辑' : '已取消保存，可继续编辑或按 Esc 退出');
    else if (result && !result.ok) showAction(result.error || '截图处理失败', 'error');
    else if (result?.ok) {
      if (action === 'shelf') window.suiraIcons.taskAdded(dockActionButton);
      else window.suiraIcons.confirmed(dockActionButton);
      if (editorMode) window.SuiraEditorUI.report(result.message || '图片已处理');
    }
  } catch (error) {
    if (seq === showSeq) showAction(error.message || '截图处理失败', 'error');
  } finally {
    if (finishingSeq === seq) clearDockProgress();
  }
}

function cancel() {
  captureApi.cancel();
}


async function scanSelectionQr() {
  if (!hasSelection() || !assertPrivacyBlurReady('识别二维码')) return;
  const seq = showSeq;
  const revision = selectionRev;
  try {
    const result = await captureApi.scanQr(dataUrlOfSelection({ redactionsOnly: true, withoutBeautify: true, withoutLiveOverlay: true }));
    if (seq !== showSeq || revision !== selectionRev) return;
    if (!result?.text) { showAction('未识别到二维码'); return; }
    $('#qr-text').value = result.text;
    $('#qr-open').hidden = !result.url;
    qrPanel.hidden = false;
    positionSubBars();
    $('#qr-copy').focus();
  } catch (error) {
    if (seq === showSeq && revision === selectionRev) showAction(error.message || '二维码识别失败', 'error');
  }
}
async function startLongSelection() {
  if(editorMode || finishingSeq === showSeq || ocrBusy || state.drawing)return;
  if(!hasSelection()){showAction('请先框选滚动区域','error');return;}
  const seq=showSeq;
  beginDockProgress('long');
  try {
    const s=state.selection;
    const result=await window.suira.longCapture.start({x:s.x,y:s.y,width:s.w,height:s.h});
    if(seq===showSeq&&!result?.ok)showAction(result?.error||'无法开始长截图','error');
  }catch(error){if(seq===showSeq)showAction(error.message||'无法开始长截图','error');}
  finally{if (finishingSeq === seq) clearDockProgress();}
}

/* ---------- OCR ---------- */

const ocrResult = $('#ocr-result');
const ocrText = $('#ocr-result-text');
const translationText = $('#ocr-translation-text');
let ocrRevision = 0, ocrBusy = false, translationCurrent = false;

function updateOcrButtons() {
  const hasText = Boolean(ocrText.value.trim());
  $('#ocr-result-copy').disabled = $('#ocr-result-shelf').disabled = !hasText;
  $('#ocr-result-translate').disabled = ocrBusy || !hasText;
  $('#ocr-translation-copy').disabled = $('#ocr-translation-paste').disabled = !translationCurrent || !translationText.value.trim();
}
function resetTranslation() {
  if (ocrBusy && !overlayLive.busy && !privacyBlurBusy) {
    selectionEl?.classList.remove('is-ocr-scanning');
    window.suiraIcons.scanning(ocrToolButton, false);
  }
  ++ocrRevision;
  ocrBusy = false;
  translationCurrent = false;
  translationText.value = '';
  $('#ocr-configure').hidden = true;
  $('#ocr-status').textContent = '';
  $('#ocr-languages').textContent = '自动 → ' + (SuiraTranslateLanguage.defaultTarget(ocrText.value) === 'en' ? '英文' : '中文');
  updateOcrButtons();
}
function closeOcrResult() {
  resetTranslation();
  ocrResult.hidden = true;
  state.ocrItemId = '';
}
function layoutOcrResult() {
  const width = Math.min(880, Math.max(320, state.selection?.w || 320), window.innerWidth - 48);
  ocrResult.style.width = width + 'px';
  ocrResult.classList.toggle('is-stacked', width < 600);
}
async function startOcr({ forceDialog = false } = {}) {
  if (finishingSeq === showSeq || ocrBusy) return null;
  if (!assertPrivacyBlurReady('提取文字或翻译')) return null;
  if (!textEditor.hidden) confirmText();
  const returnIntent = state.intent === 'document-text' || state.intent === 'ocr-return';
  if (!forceDialog && !returnIntent && typeof window.suira?.ocr?.redactBoxes === 'function' && window.SuiraLiveText) {
    const liveOk = await startOverlayLiveText(false, { fallbackToLegacy: true });
    if (liveOk) return liveTextString(false);
  }
  const dataUrl = dataUrlOfSelection();
  if (!dataUrl) { showAction('请先拖拽选择一个区域', 'error'); return null; }
  ocrText.value = '';ocrResult.dataset.qrUrl='';
  resetTranslation();
  const token = ocrRevision;
  ocrBusy = true;
  updateOcrButtons();
  window.suiraIcons.scanning(ocrToolButton, true);
  selectionEl?.classList.add('is-ocr-scanning');
  ocrResult.hidden = false;
  layoutOcrResult();
  ocrText.placeholder = '正在准备本地识别…';
  $('#ocr-status').textContent = '正在识别…';
  try {
    const result = await captureApi.finish({ dataUrl, action: 'ocr' });
    if (token !== ocrRevision) return null;
    if (!result?.ok) throw new Error(result?.error || '识别失败');
    state.ocrItemId = result.item?.id || result.output?.id || '';
    ocrResult.dataset.qrUrl=result.qr?.url||result.output?.meta?.qrUrl||'';
    const text = SuiraTextSpacing.compactCapture(result.output?.text || '');
    ocrText.value = text;
    ocrText.placeholder = text ? '' : '没有识别到文字，可以重新框选或换一张更清晰的图片';
    $('#ocr-languages').textContent = '自动 → ' + (SuiraTranslateLanguage.defaultTarget(text) === 'en' ? '英文' : '中文');
    $('#ocr-status').textContent = text ? '识别完成' : '没有识别到文字';
    ocrText.focus();
    ocrText.select();
    return text;
  } catch (error) {
    if (token === ocrRevision) {
      ocrText.placeholder = error.message || '识别失败';
      $('#ocr-status').textContent = error.message || '识别失败';
      showAction(error.message || '识别失败', 'error');
    }
    return null;
  } finally {
    if (token === ocrRevision) {
      ocrBusy = false;
      window.suiraIcons.scanning(ocrToolButton, false);
      selectionEl?.classList.remove('is-ocr-scanning');
      updateOcrButtons();
    }
  }
}
async function startTranslate({ forceDialog = false } = {}) {
  if (!assertPrivacyBlurReady('翻译')) return;
  if (!textEditor.hidden) confirmText();
  const returnIntent = state.intent === 'document-text' || state.intent === 'ocr-return';
  if (!forceDialog && !returnIntent && ocrResult.hidden && typeof window.suira?.ocr?.redactBoxes === 'function' && window.SuiraLiveText) {
    const liveOk = await startOverlayLiveText(true, { fallbackToLegacy: true });
    if (liveOk) return;
  }
  if (ocrResult.hidden || !ocrText.value.trim()) {
    const text = await startOcr({ forceDialog: true });
    if (!text?.trim()) return;
  }
  const text = ocrText.value, target = SuiraTranslateLanguage.defaultTarget(text);
  resetTranslation();
  const token = ocrRevision;
  ocrBusy = true;
  updateOcrButtons();
  $('#ocr-status').textContent = '正在翻译…';
  try {
    const status = await window.suira.translate.status();
    if (token !== ocrRevision) return;
    if (!status.configured) {
      $('#ocr-status').textContent = '请先在设置中下载离线翻译包';
      $('#ocr-configure').hidden = false;
      return;
    }
    if (!assertPrivacyBlurReady('翻译')) {
      $('#ocr-status').textContent = '已取消：正在智能脱敏扫描';
      return;
    }
    const result = await window.suira.translate.run({ text, source: 'auto', target });
    if (token !== ocrRevision) return;
    if (!result?.ok) throw new Error(result?.error || '翻译失败');
    translationText.value = result.text || '';
    translationCurrent = true;
    $('#ocr-status').textContent = '翻译完成';
  } catch (error) {
    if (token === ocrRevision) $('#ocr-status').textContent = error.message || '翻译失败';
  } finally {
    if (token === ocrRevision) { ocrBusy = false; updateOcrButtons(); }
  }
}
let sendingOcr = -1;
async function copyOcrText(translated = false, paste = false) {
  if (sendingOcr === showSeq) return;
  if (!assertPrivacyBlurReady(paste ? '粘贴' : '复制')) return;
  const text = translated ? translationText.value : ocrText.value;
  if (!text.trim() || (translated && !translationCurrent)) return;
  const seq = sendingOcr = showSeq;
  try {
    const saved = await window.suira.content.addText({ text, title: translated ? '译文' : '识别文字', source: translated ? 'translate' : 'ocr' });
    if (seq !== showSeq) return;
    if (!saved?.ok) throw new Error(saved?.error || '保存失败');
    const result = paste
      ? await window.suira.returnTo.commit({ itemId: saved.item.id, intent: 'return-and-paste' })
      : await window.suira.actions.run(saved.item.id, 'output.copy');
    if (!result?.ok) throw new Error(result?.error || '未能复制，请重试。');
    if (seq === showSeq) showAction(result.message || (translated ? '译文已复制' : '原文已复制'), 'copied');
  } catch (error) { if (seq === showSeq) showAction(error.message || '未能复制，请重试。', 'error'); }
  finally { if (sendingOcr === seq) sendingOcr = -1; }
}

function startAnnotationResize(item, handle, p) {
  state.selectedAnnotationId = item.id;
  const originSegment = (item.type === 'arrow' || item.type === 'line') && item.from && item.to
    ? {
        mx: (item.from.x + item.to.x) / 2,
        my: (item.from.y + item.to.y) / 2,
        halfLen: Math.hypot(item.to.x - item.from.x, item.to.y - item.from.y) / 2
      }
    : null;
  state.drawing = {
    type: 'resize-annotation',
    id: item.id,
    handle: handle.id,
    start: p,
    handleOffset: handle.kind === 'rotate' ? { dx: 0, dy: 0 } : { dx: handle.x - p.x, dy: handle.y - p.y },
    origin: OverlayTools.annotationBounds(item, measureCanvasText),
    originSegment,
    moved: false,
    snapshot: { annotations: cloneAnnotations(), steps: state.steps }
  };
  root.style.cursor = handle.kind === 'rotate' ? 'grabbing' : (handle.cursor || 'nwse-resize');
  renderAnnotations();
  syncToolOptions();
}

function startAnnotationMove(item, p) {
  state.selectedAnnotationId = item.id;
  state.drawing = {
    type: 'move-annotation',
    id: item.id,
    start: p,
    prev: p,
    moved: false,
    snapshot: { annotations: cloneAnnotations(), steps: state.steps }
  };
  root.style.cursor = 'grabbing';
  renderAnnotations();
  syncToolOptions();
}

function findAnyAnnotationHandle(p, radius = 9, onlyTypes = null) {
  if (!OverlayTools || !Array.isArray(state.annotations)) return null;
  for (let i = state.annotations.length - 1; i >= 0; i -= 1) {
    const ann = state.annotations[i];
    if (onlyTypes && !onlyTypes.includes(ann?.type)) continue;
    const handle = OverlayTools.hitTestAnnotationHandle(ann, p, radius, measureCanvasText);
    if (handle) return { item: ann, handle };
  }
  return null;
}

function tryInteractAnnotation(p, { allowUnselected = true, onlyTypes = null } = {}) {
  if (!OverlayTools) return false;
  const sel = selectedAnnotation();
  if (sel) {
    const handle = OverlayTools.hitTestAnnotationHandle(sel, p, 10, measureCanvasText);
    if (handle) {
      startAnnotationResize(sel, handle, p);
      return true;
    }
  }
  // 多个框/标注共存时，直接拖拽任意一个已有框的四角/端点/旋转手柄即可立即选中并调节，不必先切换工具
  if (allowUnselected) {
    const anyHandle = findAnyAnnotationHandle(p, 10, onlyTypes);
    if (anyHandle) {
      startAnnotationResize(anyHandle.item, anyHandle.handle, p);
      return true;
    }
  }
  if (sel && (!onlyTypes || onlyTypes.includes(sel.type)) && OverlayTools.hitTestSingle(sel, p, 10, measureCanvasText)) {
    startAnnotationMove(sel, p);
    return true;
  }
  if (!allowUnselected) return false;
  const candidates = onlyTypes ? state.annotations.filter(a => a && onlyTypes.includes(a.type)) : state.annotations;
  const hit = OverlayTools.hitTestAnnotations(candidates, p, 10, measureCanvasText);
  if (hit) {
    startAnnotationMove(hit, p);
    return true;
  }
  return false;
}

function updateAnnotationHoverCursor(p) {
  if (state.drawing || !hasSelection() || !OverlayTools) return;
  const isLineTool = state.mode === 'annotate' && ['line', 'arrow'].includes(state.tool);
  const onlyTypes = isLineTool ? ['arrow', 'line'] : null;
  const sel = selectedAnnotation();
  if (sel) {
    const handle = OverlayTools.hitTestAnnotationHandle(sel, p, 10, measureCanvasText);
    if (handle) { root.style.cursor = handle.cursor || 'nwse-resize'; return; }
  }
  const allowHoverAny = state.mode === 'select' || (state.mode === 'annotate' && !isStroke(state.tool) && state.tool !== 'text');
  if (allowHoverAny) {
    const anyHandle = findAnyAnnotationHandle(p, 10, onlyTypes);
    if (anyHandle) { root.style.cursor = anyHandle.handle.cursor || 'nwse-resize'; return; }
  }
  if (sel && (!onlyTypes || onlyTypes.includes(sel.type)) && OverlayTools.hitTestSingle(sel, p, 10, measureCanvasText)) { root.style.cursor = 'move'; return; }
  if (allowHoverAny) {
    const candidates = onlyTypes ? state.annotations.filter(a => a && onlyTypes.includes(a.type)) : state.annotations;
    const hit = OverlayTools.hitTestAnnotations(candidates, p, 10, measureCanvasText);
    if (hit) { root.style.cursor = 'move'; return; }
  }
  if (isLineTool) { root.style.cursor = 'crosshair'; return; }
  if (root.style.cursor) root.style.cursor = '';
}

function beginDrag(event) {
  if (event.button !== 0) return;
  // 查看原图/加载态是全屏浮层：在上面按下不能再触发「重新开始框选」，
  // 否则会静默清空已有选区与全部标注。
  if (event.target.closest('.tool-dock, .ocr-live-dock, .tool-options, .beautify-popover, .capture-hint, .text-editor, .color-popover, .ocr-result, .original-viewer, .loading-state, .overlay-live-layer, .pro-export-gate')) return;
  if (event.target.closest('.handle')) return;
  if (!textEditor.hidden) confirmText();
  const p = point(event);
  if (hasSelection() && state.mode === 'select' && OverlayTools) {
    if (tryInteractAnnotation(p, { allowUnselected: true })) return;
    if (state.selectedAnnotationId) {
      state.selectedAnnotationId = null;
      renderAnnotations();
      syncToolOptions();
    }
  }
  if (hasSelection() && state.mode === 'annotate') {
    startAnnotation(event, p);
    return;
  }
  if (state.payload?.reedit) return;
  if (!editorMode && hasSelection() && event.target.closest('.selection')) {
    startMove(event);
    return;
  }
  const snapCandidate = !editorMode && !hasSelection() && state.snapTarget ? { ...state.snapTarget } : null;
  hideSnapPreview();
  // 重新开始一次框选：旧选区和工具栏立刻消失，回到「拖动中」
  if (!editorMode && hasSelection()) pushUndoSnapshot(regionSnapshot());
  state.mode = 'select';
  state.selecting = true;
  invalidatePrivacyBlur();
  state.selectionReady = false;
  state.selectionSnapped = false;
  state.selection = null;
  if (!editorMode) { state.annotations = []; state.steps = 0; state.selectedAnnotationId = null; }
  renderSelection();
  renderAnnotations();
  state.drawing = { type: 'select', start: p, current: p, snapCandidate, dragged: false };
}

function updateSelectionPreview(p) {
  if (!state.drawing || state.drawing.type !== 'select') return;
  state.drawing.current = p;
  if (!state.drawing.dragged && Math.hypot(p.x - state.drawing.start.x, p.y - state.drawing.start.y) >= 4) {
    state.drawing.dragged = true;
  }
  const selection = normSelection(state.drawing.start, p);
  state.selection = selection.w >= 2 && selection.h >= 2 ? selection : null;
  renderSelection();
  if (!editorMode) drawMagnifier(p);
}

function startMove(event) {
  if (state.payload?.reedit) return;
  if (editorMode) refreshMetrics();
  const p = point(event);
  const handleEl = event.target.closest?.('.handle');
  // 拖动或调整选区边界时暂时收起编辑栏，避免挡住屏幕底部或目标区域，松手后再出现
  state.selecting = true;
  state.drawing = {
    type: 'move',
    start: p,
    origin: { ...state.selection },
    handle: sizeLocked ? '' : handleEl?.dataset.handle || ''
  };
  root.style.cursor = state.drawing.handle ? `${state.drawing.handle}-resize` : 'move';
  setMagnifierVisible(false);
  renderSelection();
  try { root.setPointerCapture?.(event.pointerId); } catch { }
}

function startAnnotation(event, p) {
  if (!state.selection) return;
  const s = state.selection;
  const isFreehand = isStroke(state.tool);
  if (!isFreehand && state.tool !== 'text' && !event.altKey) {
    const lineMode = ['arrow', 'line'].includes(state.tool);
    if (tryInteractAnnotation(p, { allowUnselected: true, onlyTypes: lineMode ? ['arrow', 'line'] : null })) {
      return;
    }
  }
  if (state.tool === 'text') {
    if (!textEditor.hidden) {
      confirmText();
    }
    if (OverlayTools) {
      const hit = OverlayTools.hitTestAnnotations(state.annotations, p, 8, measureCanvasText);
      if (hit && hit.type === 'text') {
        startAnnotationMove(hit, p);
        return;
      }
    }
    if (state.selectedAnnotationId) {
      state.selectedAnnotationId = null;
      renderAnnotations();
      syncToolOptions();
    }
    if (p.x < s.x || p.x > s.x + s.w || p.y < s.y || p.y > s.y + s.h) return;
    openInlineTextEditor({ x: p.x, y: p.y });
    return;
  }
  if (state.selectedAnnotationId) {
    state.selectedAnnotationId = null;
    renderAnnotations();
    syncToolOptions();
  }
  if (p.x < s.x || p.x > s.x + s.w || p.y < s.y || p.y > s.y + s.h) return;
  if (state.tool === 'steps') {
    state.steps += 1;
    addAnnotation({ type: 'steps', x: p.x, y: p.y, number: state.steps, color: state.color, width: 2 });
    return;
  }
  const style = Object.fromEntries((TOOL_STYLES[state.tool] || []).map(([key]) => [key, Boolean(state.styles[key])]));
  if (state.tool === 'sticker') {
    setStickerGrid(false);
    addAnnotation({ type: 'sticker', x: p.x, y: p.y, size: 40, glyph: state.sticker }, { select: true });
  } else if (['mosaic', 'blur', ...SHAPE_TYPES, 'spotlight'].includes(state.tool)) {
    state.drawing = { ...style, type: state.tool, start: p, current: p, x: p.x, y: p.y, w: 0, h: 0, color: state.color, width: state.lineWidth };
  } else if (isStroke(state.tool)) {
    state.drawing = { ...style, type: state.tool, points: [p], color: state.color, width: state.lineWidth };
  } else if (state.tool === 'arrow' || state.tool === 'line') {
    // from/to 与 start/current 并行维护：进行中的绘制随时可能被整屏重绘
    //（提交、撤销、改色都会触发），缺字段会在 drawArrow 里抛错并留下幽灵绘制
    state.drawing = { ...style, type: state.tool, start: p, current: p, from: p, to: p, color: state.color, width: state.lineWidth };
  }
}

function updateMove(p) {
  if (!state.drawing || state.drawing.type !== 'move') return;
  invalidatePrivacyBlur();
  const d = state.drawing;
  const dx = p.x - d.start.x;
  const dy = p.y - d.start.y;
  const o = d.origin;
  if (d.handle) {
    let left = o.x, top = o.y, right = o.x + o.w, bottom = o.y + o.h;
    if (d.handle.includes('w')) left = clamp(left + dx, 0, right - 2);
    if (d.handle.includes('e')) right = clamp(right + dx, left + 2, metrics.width);
    if (d.handle.includes('n')) top = clamp(top + dy, 0, bottom - 2);
    if (d.handle.includes('s')) bottom = clamp(bottom + dy, top + 2, metrics.height);
    state.selection = { x: left, y: top, w: right - left, h: bottom - top };
  } else {
    state.selection = {
      x: clamp(o.x + dx, 0, metrics.width - o.w),
      y: clamp(o.y + dy, 0, metrics.height - o.h),
      w: o.w,
      h: o.h
    };
  }
  renderSelection();
}

function updateAnnotation(p) {
  if (!state.drawing) return;
  const d = state.drawing;
  if ([...SHAPE_TYPES, 'spotlight', 'arrow', 'line', 'mosaic', 'blur'].includes(d.type)) {
    p = boundedAnnotationPoint(p);
    if (p.shiftKey && (SHAPE_TYPES.includes(d.type) || d.type === 'line' || d.type === 'arrow')) {
      p = OverlayTools.constrainPoint(d.type, d.start, p, state.selection);
    }
    d.current = p;
    // 绘制对象自身保持可绘制：整屏重绘画的是它，不是这里的临时预览
    if (d.type === 'arrow' || d.type === 'line') {
      d.from = d.start;
      d.to = p;
    } else {
      d.x = d.start.x;
      d.y = d.start.y;
      d.w = p.x - d.start.x;
      d.h = p.y - d.start.y;
    }
    if (d.type === 'spotlight') renderAnnotations();
    else renderAnnotationsWithPreview({ ...d });
  }
}

function boundedAnnotationPoint(p) {
  const s = state.selection;
  return { x: clamp(p.x, s.x, s.x + s.w), y: clamp(p.y, s.y, s.y + s.h), shiftKey: p.shiftKey };
}

function appendStrokePoints(drawing, points) {
  for (const point of points) {
    const p = boundedAnnotationPoint(point);
    if (drawing.type === 'highlighter' && (drawing.straight || p.shiftKey)) {
      const first = drawing.points[0];
      drawing.points = [first, OverlayTools.constrainPoint('highlighter', first, p, state.selection)];
    } else drawing.points.push({ x: p.x, y: p.y });
  }
}

function updateAnnotationResize(p) {
  if (!state.drawing || state.drawing.type !== 'resize-annotation' || !OverlayTools) return;
  const item = state.annotations.find((entry) => entry.id === state.drawing.id);
  if (!item) return;
  const dist = Math.hypot(p.x - state.drawing.start.x, p.y - state.drawing.start.y);
  if (!state.drawing.moved && dist < 2) return;
  state.drawing.moved = true;
  const off = state.drawing.handleOffset || { dx: 0, dy: 0 };
  OverlayTools.resizeAnnotation(
    item,
    state.drawing.handle,
    { x: p.x + off.dx, y: p.y + off.dy, shiftKey: Boolean(p.shiftKey) },
    state.drawing.origin,
    state.drawing.originSegment
  );
  renderAnnotations();
}

function updateAnnotationMove(p) {
  if (!state.drawing || state.drawing.type !== 'move-annotation' || !OverlayTools) return;
  const item = state.annotations.find((entry) => entry.id === state.drawing.id);
  if (!item) return;
  const dx = p.x - state.drawing.prev.x;
  const dy = p.y - state.drawing.prev.y;
  if (!dx && !dy) return;
  state.drawing.prev = p;
  state.drawing.moved = true;
  OverlayTools.translateAnnotation(item, dx, dy);
  renderAnnotations();
}

function renderAnnotationsWithPreview(preview) {
  // 预览只用于标注拖拽：复用历史层，不再把已提交标注整批重画一遍
  drawHistoryLayer();
  drawAnnotation(preview);
  drawWatermark(annotationCtx);
}

/* ---------- pointermove 合帧 ----------
 * 同一帧里可能来好几个 pointermove；这里只记点，用一次 rAF 统一应用，
 * 保证每帧最多一次 DOM 写入 + 一次 canvas 绘制。
 */
const pendingPoints = [];
let frameHandle = 0;

function queuePointer(p) {
  pendingPoints.push(p);
  if (pendingPoints.length > 64) pendingPoints.splice(0, pendingPoints.length - 64);
  if (perf) perf.pointerMoves += 1;
  if (!frameHandle) frameHandle = requestAnimationFrame(flushPointerFrame);
}

function flushPointerFrame() {
  frameHandle = 0;
  applyPendingPointer();
}

function applyPendingPointer() {
  if (!pendingPoints.length) return;
  const points = pendingPoints.splice(0, pendingPoints.length);
  const last = points[points.length - 1];
  const type = state.drawing && state.drawing.type;
  if (perf) perf.framesApplied += 1;
  if (isStroke(type)) {
    // 画笔/荧光笔保留帧内所有点，线条不会因为合帧变粗
    appendStrokePoints(state.drawing, points);
    renderAnnotations();
    return;
  }
  if (type === 'move-annotation') { updateAnnotationMove(last); return; }
  if (type === 'resize-annotation') { updateAnnotationResize(last); return; }
  if (type === 'select') { updateSelectionPreview(last); return; }
  if (type === 'move') { updateMove(last); if (!editorMode) drawMagnifier(last); return; }
  if (type && ANNOTATION_TYPES.includes(type)) { updateAnnotation(last); return; }
  if (!editorMode) {
    updateSnapHover(last);
    drawMagnifier(last);
  }
}

/** 立即消化未成帧的点（松开鼠标前必须调用，否则最后一小段会丢） */
function flushPointerNow() {
  if (frameHandle) {
    cancelAnimationFrame(frameHandle);
    frameHandle = 0;
  }
  applyPendingPointer();
}

/** 丢弃未成帧的点（松开 / 离开时用最后一帧的精确坐标重新计算） */
function dropPendingPointer() {
  pendingPoints.length = 0;
  if (frameHandle) {
    cancelAnimationFrame(frameHandle);
    frameHandle = 0;
  }
}

function endAnnotation() {
  if (!state.drawing) return;
  const d = state.drawing;
  // 先收起再入列：addAnnotation 内部的整屏重绘绝不能再画进行中的形状，
  // 否则这里中途抛错会让 state.drawing 残留，之后移动鼠标就会拖出
  // 一条从旧起点跟随光标的幽灵箭头（松手后被误提交进截图）。
  state.drawing = null;
  if (isStroke(d.type)) {
    if (d.points.length > 1 || d.type === 'eraser' || d.type === 'mosaicBrush') addAnnotation(d);
  } else if (SHAPE_TYPES.includes(d.type) || d.type === 'spotlight') {
    const rect = { ...d, x: Math.min(d.start.x, d.current.x), y: Math.min(d.start.y, d.current.y), w: Math.abs(d.current.x - d.start.x), h: Math.abs(d.current.y - d.start.y) };
    if (rect.w > 2 && rect.h > 2) addAnnotation(rect, { select: true });
  } else if (d.type === 'arrow' || d.type === 'line') {
    if (Math.hypot(d.current.x - d.start.x, d.current.y - d.start.y) > 4) {
      addAnnotation({ type: d.type, from: d.start, to: d.current, color: d.color, width: d.width, dashed: d.dashed }, { select: true });
    }
  } else if (d.type === 'mosaic' || d.type === 'blur') {
    const rect = { type: d.type, x: Math.min(d.start.x, d.current.x), y: Math.min(d.start.y, d.current.y), w: Math.abs(d.current.x - d.start.x), h: Math.abs(d.current.y - d.start.y), color: d.color, width: d.width };
    if (rect.w > 4 && rect.h > 4) addAnnotation(rect, { select: true });
  }
  renderAnnotations();
}

function confirmText() {
  const text = textInput.value.trim();
  const maxWidth = Math.max(48, Math.round(textInput.clientWidth || parseFloat(textInput.style.width) || 260));
  if (state.editingTextId) {
    const target = state.annotations.find((item) => item.id === state.editingTextId);
    if (target) {
      const nextX = state.textAnchor ? state.textAnchor.x : target.x;
      const nextY = state.textAnchor ? state.textAnchor.y : target.y;
      if (text && (state.styles.bold !== (target.bold !== false) || Boolean(state.styles.backdrop) !== Boolean(target.backdrop) || text !== target.text || maxWidth !== target.maxWidth || state.color !== target.color || state.textWidth !== target.width || nextX !== target.x || nextY !== target.y)) {
        pushUndoSnapshot();
        target.text = text;
        target.bold = state.styles.bold;
        target.backdrop = Boolean(state.styles.backdrop);
        target.x = nextX;
        target.y = nextY;
        target.maxWidth = maxWidth;
        target.color = state.color;
        target.width = state.textWidth;
      } else if (!text) {
        pushUndoSnapshot();
        state.annotations = state.annotations.filter((item) => item.id !== state.editingTextId);
        state.selectedAnnotationId = null;
        syncToolOptions();
      }
    }
  } else if (text && state.textAnchor) {
    addAnnotation({ type: 'text', x: state.textAnchor.x, y: state.textAnchor.y, text, maxWidth, color: state.color,
      width: state.textWidth, bold: state.styles.bold, backdrop: state.styles.backdrop }, { select:true });
  }
  textEditor.hidden = true;
  state.textAnchor = null;
  state.editingTextId = null;
  textInput.blur();
  syncToolOptions();
  renderAnnotations();
  updateBeautifyPreview();
}

function setupEvents() {
  root.addEventListener('pointerdown', (event) => {
    if (perf && !perf.firstPointerMs && perf.shownAt) {
      perf.firstPointerMs = performance.now() - perf.shownAt;
    }
    if (event.target.closest('button, textarea, .text-editor, .color-popover, .original-viewer, .loading-state')) return;
    if (event.target.closest('.handle')) {
      startMove(event);
      return;
    }
    beginDrag(event);
    if (state.drawing && (ANNOTATION_TYPES.includes(state.drawing.type) || state.drawing.type === 'move-annotation' || state.drawing.type === 'resize-annotation')) {
      setRootClass('is-annotating-drag', true);
      // 捕获失败（指针已失效等）只影响窗口外收点，不能让按下流程中断
      try { annotationCanvas.setPointerCapture?.(event.pointerId); } catch { }
    }
  });

  // pointermove 只记点：一帧里来多少次都合并成一次应用。
  // 标注拖拽必须继续入队（画笔靠这些点连线，矩形/箭头靠它们实时预览），
  // 只是这期间不显示取色放大镜；只有指针压在面板控件上才整帧丢弃。
  root.addEventListener('pointermove', (event) => {
    const blocked = overlayLive.active || event.target.closest('button, textarea, .tool-dock, .ocr-live-dock, .tool-options, .privacy-redact-bar, .beautify-popover, .ocr-result, .original-viewer, .text-editor, .color-popover, .capture-hint, .loading-state, .overlay-live-layer, .pro-export-gate');
    if (blocked) {
      dropPendingPointer(); setMagnifierVisible(false);
      if (!state.drawing && root.style.cursor) root.style.cursor = '';
      return;
    }
    const p = { ...point(event), shiftKey: event.shiftKey };
    if (!state.drawing) updateAnnotationHoverCursor(p);
    if (editorMode && !state.drawing) {
      dropPendingPointer(); setMagnifierVisible(false); return;
    }
    if (state.payload?.reedit && !state.drawing) { setMagnifierVisible(false); return; }
    if (state.drawing?.type === 'select' && !state.drawing.dragged && Math.hypot(p.x - state.drawing.start.x, p.y - state.drawing.start.y) >= 4) {
      state.drawing.dragged = true;
    }
    const annotating = !!(state.drawing && (ANNOTATION_TYPES.includes(state.drawing.type) || state.drawing.type === 'move-annotation' || state.drawing.type === 'resize-annotation'));
    if (!annotating) colorPoint = p;
    queuePointer(p);
    if (annotating || editorMode) setMagnifierVisible(false);
  });

  root.addEventListener('wheel', (event) => {
    const sticker = selectedAnnotation();
    if (sticker?.type === 'sticker' && !state.drawing && OverlayTools.hitTestSingle(sticker, point(event))) {
      event.preventDefault();
      const size = Math.round(clamp(sticker.size * (event.deltaY < 0 ? 1.12 : 0.89), 16, 192));
      if (size === sticker.size) return;
      pushUndoSnapshot();
      sticker.size = size;
      renderAnnotations();
      updateBeautifyPreview();
      return;
    }
    if (editorMode || hasSelection() || state.drawing) return;
    if (cycleSnapDepth(event.deltaY > 0 ? 1 : -1)) event.preventDefault();
  }, { passive: false });

  root.addEventListener('dblclick', (event) => {
    if (event.target.closest('.tool-dock, .ocr-live-dock, .tool-options, .beautify-popover, .text-editor, .ocr-result, .original-viewer, .overlay-live-layer, .pro-export-gate')) return;
    if (!hasSelection() || !OverlayTools) return;
    const hit = OverlayTools.hitTestAnnotations(state.annotations, point(event), 8, measureCanvasText);
    if (hit && hit.type === 'text') {
      state.selectedAnnotationId = hit.id;
      openInlineTextEditor({
        x: hit.x,
        y: hit.y,
        text: hit.text || '',
        editingId: hit.id,
        maxWidth: hit.maxWidth || 260,
        color: hit.color || state.color,
        lineWidth: hit.width || state.textWidth
      });
    }
  });

  root.addEventListener('pointerup', (event) => {
    const p = { ...point(event), shiftKey: event.shiftKey };
    const type = state.drawing?.type;
    setRootClass('is-annotating-drag', false);
    if (type === 'select') {
      const snapCandidate = state.drawing.snapCandidate;
      const startPt = state.drawing.start;
      const wasDragged = state.drawing.dragged;
      dropPendingPointer();
      // 用松开点作为最终落点，避免最后一小段没成帧而少算几像素
      updateSelectionPreview(p);
      state.drawing = null;
      state.selecting = false;
      const dragDist = Math.hypot(p.x - startPt.x, p.y - startPt.y);
      if (!wasDragged && dragDist < 4 && snapCandidate && snapCandidate.w >= 4 && snapCandidate.h >= 4) {
        invalidatePrivacyBlur();
        state.selection = normalizeSelection(snapCandidate);
        state.selectionSnapped = true;
      }
      if (state.selection && state.selection.w >= 4 && state.selection.h >= 4) {
        // 先框选、松开后才出现编辑工具栏
        state.selectionReady = true;
        setTool('select');
        renderSelection();
        // 从面板带意图进来的（O 提字 / P 钉图）在这里自动推进，
        // 用户框完就出结果，不必再点工具栏
        autoAdvanceForIntent();
      } else {
        state.selection = null;
        state.selectionReady = false;
        renderSelection();
      }
      setMagnifierVisible(false);
    } else if (type === 'move') {
      dropPendingPointer();
      updateMove(p);
      state.drawing = null;
      state.selecting = false;
      root.style.cursor = '';
      renderSelection();
      updateBeautifyPreview();
    } else if (type === 'move-annotation' || type === 'resize-annotation') {
      dropPendingPointer();
      if (type === 'resize-annotation') updateAnnotationResize(p);
      else updateAnnotationMove(p);
      const moved = state.drawing.moved;
      const snapshot = state.drawing.snapshot;
      state.drawing = null;
      root.style.cursor = '';
      if (moved && snapshot) pushUndoSnapshot(snapshot);
      renderAnnotations();
      updateBeautifyPreview();
      updateAnnotationHoverCursor(p);
    } else if (type && ANNOTATION_TYPES.includes(type)) {
      // 画笔/荧光笔要把帧内剩余点补上；矩形 / 箭头 / 马赛克 / 模糊 / 聚光灯用松开点当最后终点
      if (isStroke(type)) {
        flushPointerNow();
        // 松开点可能比最后一个 pointermove 更远，补进去才不会少画最后一段
        if (state.drawing) appendStrokePoints(state.drawing, [p]);
      } else {
        dropPendingPointer();
        updateAnnotation(p);
      }
      endAnnotation();
    }
  });

  root.addEventListener('pointerleave', () => {
    if (!state.drawing) {
      dropPendingPointer();
      setMagnifierVisible(false);
    }
  });

  // 系统手势 / 失焦 / 触摸笔取消时不会有 pointerup：必须收掉进行中的绘制，
  // 否则 state.drawing 残留，之后移动鼠标会拖出幽灵选区或幽灵箭头。
  const cancelPointer = () => {
    setRootClass('is-annotating-drag', false);
    dropPendingPointer();
    if (state.drawing) {
      if ((state.drawing.type === 'move-annotation' || state.drawing.type === 'resize-annotation') && state.drawing.snapshot) {
        state.annotations = state.drawing.snapshot.annotations;
        state.steps = state.drawing.snapshot.steps;
      }
      state.drawing = null;
      state.selecting = false;
      root.style.cursor = '';
      renderSelection();
      renderAnnotations();
    }
    setMagnifierVisible(false);
  };
  root.addEventListener('pointercancel', cancelPointer);
  root.addEventListener('lostpointercapture', () => { if (state.drawing) cancelPointer(); });

  if (editorMode) $('[data-action="shelf"]',toolDock).hidden=true;
  $$('[data-shortcut]', toolDock).forEach(button => {
    const shortcut = { escape: 'Esc', enter: 'Enter', delete: 'Delete' }[button.dataset.shortcut] || button.dataset.shortcut.toUpperCase();
    const label = button.getAttribute('title') || [...button.childNodes].find(node => node.nodeType === Node.TEXT_NODE)?.textContent.trim() || button.textContent.trim();
    button.dataset.hint = `${label} (${shortcut})`;
    button.setAttribute('aria-label', `${label} (${shortcut})`);
    button.setAttribute('aria-keyshortcuts', shortcut === 'Esc' ? 'Escape' : shortcut);
    button.removeAttribute('title');
  });
  $$('[data-color]', colorPopover).forEach((button, index) => {
    const label = button.getAttribute('aria-label') || '';
    const isInitial = button.dataset.color === 'drawing-red';
    button.dataset.colorKey = String(index + 1);
    button.textContent = '';
    button.dataset.hint = `${label} (${index + 1})`;
    button.setAttribute('aria-label', `${label} (${index + 1})`);
    button.classList.toggle('is-active', isInitial);
    button.setAttribute('aria-pressed', String(isInitial));
  });
  syncHistoryButtons();

  $$(':is(.tool-button, #tool-menu button)[data-tool]').forEach((button) => {
    button.addEventListener('click', () => {
      if (state.folded) setDockFolded(false);
      setMoreMenu(false);
      setTool(button.dataset.tool);
      if (button.dataset.tool === 'sticker') setStickerGrid(true);
    });
  });

  // 工具栏里所有带 data-action 的按钮都要绑定。
  // 之前选择器写成 .tool-button[data-action]，而「识」（.token-button）和
  // 「完成」（.complete-button）不是这个类，两个最关键的按钮点了没反应。
  $$('[data-action]', toolDock).forEach((button) => {
    button.addEventListener('click', () => {
      const action = button.dataset.action;
      if (!toolMenu.hidden) setMoreMenu(false);
      if (action === 'undo') undo();
      else if (action === 'redo') redo();
      else if (action === 'lock-size') {lockSize(!sizeLocked);renderSelection();}
      else if (action === 'reselect') clearSelection();
      else if (action === 'cancel') cancel();
      else if (action === 'shelf' && !editorMode) finish('shelf');
      else if (action === 'save') finish('save');
      else if (action === 'pin') finish('pin');
      else if (action === 'copy') finish('copy');
      else if (action === 'ocr') startOcr();
      else if (action === 'privacy-blur') runPrivacyAutoBlur();
      else if (action === 'translate') startTranslate();
      else if (action === 'long') startLongSelection();
      else if (action === 'fold') {
        setDockFolded(true);
        toolDock.querySelector('[data-action="expand"]').focus();
      } else if (action === 'expand') {
        setDockFolded(false);
        moreButton.focus();
      } else if (action === 'watermark') {
        watermarkPanel.hidden = false;
        syncMarkFields();
        $('#watermark-text').value = state.watermark.text;
        positionSubBars();
        $('#watermark-text').focus();
      } else if (action === 'qr') void scanSelectionQr();
    });
  });

  moreButton.addEventListener('click', () => {
    const opening = toolMenu.hidden;
    closeCapturePopovers();
    setMoreMenu(opening);
  });
  const capsule = toolDock.querySelector('.tool-capsule');
  capsule.addEventListener('keydown', event=>{
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
    if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
    if (state.selectedAnnotationId && !event.target.matches(':focus-visible')) return;
    const buttons=[...capsule.querySelectorAll('button:enabled')].filter(b=>b.getClientRects().length);
    const index=buttons.indexOf(event.target);
    if (index<0) return;
    const next={ArrowLeft:index-1,ArrowRight:index+1,Home:0,End:buttons.length-1}[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    event.stopPropagation();
    buttons[(next+buttons.length)%buttons.length].focus();
  });
  moreButton.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown') return;
    event.preventDefault();
    setMoreMenu(true);
    toolMenu.querySelector('button').focus();
  });
  toolMenu.addEventListener('keydown', event => {
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const buttons = $$('button', toolMenu).filter(button => button.getClientRects().length);
    const index = buttons.indexOf(document.activeElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (index + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length;
    buttons[next]?.focus();
  });
  stickerGrid.innerHTML = STICKERS.map(([glyph, label]) =>
    `<button type="button" class="option-pill" data-sticker="${glyph}" aria-label="${label}" title="${label}">${glyph}</button>`
  ).join('');
  stickerToggle.addEventListener('click', () => setStickerGrid(stickerGrid.hidden));
  stickerGrid.addEventListener('click', event => {
    const glyph = event.target.closest('[data-sticker]')?.dataset.sticker;
    if (!glyph) return;
    state.sticker = glyph;
    stickerToggle.textContent = `${glyph} 选择贴纸`;
    setStickerGrid(false);
    showAction('点击选区放置贴纸');
  });
  function editMark(target) {
    const mark = state.watermark;
    mark.text = $('#watermark-text').value;
    mark.auto = $('#watermark-auto').checked;
    mark.opacity = Number($('#watermark-opacity').value);
    mark.size = Number($('#watermark-size').value);
    const angleInput = $('#watermark-angle');
    if (angleInput) mark.angle = Number(angleInput.value);
    if (target?.dataset?.mark) {
      const nextLayout = target.dataset.mark;
      if (nextLayout === 'tile' && mark.layout !== 'tile' && !mark.angle) mark.angle = -25;
      else if (nextLayout !== 'tile' && mark.layout === 'tile' && mark.angle === -25) mark.angle = 0;
      mark.layout = nextLayout;
    }
    if (target?.dataset?.markStyle) mark.style = target.dataset.markStyle;
    if (target?.dataset?.markTone) mark.color = target.dataset.markTone;
    if (target?.dataset?.markFont) mark.font = target.dataset.markFont;
    if (target?.id === 'watermark-custom-color') {
      mark.color = 'custom';
      mark.customColor = target.value;
    }
    if (target?.id === 'watermark-bold') {
      mark.bold = mark.bold === false;
    }
    if (target?.dataset?.markInsert) {
      const now = new Date();
      const pad2 = n => String(n).padStart(2, '0');
      const snippets = {
        date: `${now.getFullYear()}.${pad2(now.getMonth() + 1)}.${pad2(now.getDate())}`,
        copyright: '© 随序 SUIRA',
        internal: '仅限内部审阅'
      };
      const piece = snippets[target.dataset.markInsert] || '';
      if (piece) {
        const cur = mark.text.trim();
        mark.text = (cur ? `${cur} · ${piece}` : piece).slice(0, 80);
        $('#watermark-text').value = mark.text;
      }
    }
    mark.enabled = $('#watermark-enabled').checked ||
      (target?.id === 'watermark-auto' && mark.auto) ||
      (target?.id !== 'watermark-enabled' && target?.id !== 'watermark-auto' && !!mark.text);
    syncMarkFields();
    renderAnnotations();
    updateBeautifyPreview();
  }
  watermarkPanel.addEventListener('input', event => editMark(event.target));
  watermarkPanel.addEventListener('change', saveMark);
  $('#watermark-close')?.addEventListener('click', () => { watermarkPanel.hidden = true; });
  watermarkPanel.addEventListener('click', event => {
    const btn = event.target.closest('[data-mark], [data-mark-style], [data-mark-tone], [data-mark-font], [data-mark-insert], #watermark-bold');
    if (!btn) return;
    editMark(btn);
    void saveMark();
  });
  for (const mode of ['copy', 'open']) {
    $(`#qr-${mode}`).addEventListener('click', async () => {
      try {
        const result = await captureApi.qrAction(mode, $('#qr-text').value);
        if (!result?.ok) throw new Error(result?.error || '二维码操作失败');
        if (mode === 'copy') showAction('已复制二维码内容', 'copied');
      } catch (error) { showAction(error.message, 'error'); }
    });
  }

  $('#color-popover').addEventListener('click', (event) => {
    const button = event.target.closest('[data-color]');
    if (button) setColor(button.dataset.color);
  });

  $('#ocr-result-close').addEventListener('click', closeOcrResult);
  $('#ocr-result-retry').addEventListener('click', () => { ocrResult.hidden = true; state.intentAutoDone = false; startOcr({ forceDialog: true }); });
  ocrLiveDock?.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-ocr-dock]');
    if (!btn) return;
    handleOverlayLiveAction(btn.dataset.ocrDock, event);
  });
  ocrDockLangEl?.addEventListener('change', () => {
    const nextLang = ocrDockLangEl.value;
    if (!['zh', 'en', 'ja', 'ko'].includes(nextLang)) return;
    void runOverlayInPlaceTranslate({ force: true, targetLang: nextLang });
  });
  $('#ocr-result-original').addEventListener('click', () => {
    // 「查看原图」看的是框选区域未加标注的原始画面。
    // 之前这里没有按钮、也没有渲染目标，点了只会报错。
    const dataUrl = dataUrlOfSelection({ withoutAnnotations: true });
    if (!dataUrl) { showAction('请先拖拽选择一个区域', 'error'); return; }
    $('#original-image').src = dataUrl;
    $('#original-viewer').hidden = false;
  });
  $('#original-close').addEventListener('click', closeOriginalViewer);
  $('#original-viewer').addEventListener('click', (event) => {
    if (event.target === $('#original-viewer')) closeOriginalViewer();
  });
  ocrText.addEventListener('input', resetTranslation);
  translationText.addEventListener('input', () => { ++ocrRevision; ocrBusy = false; translationCurrent = true; updateOcrButtons(); });
  $('#ocr-result-translate').addEventListener('click', startTranslate);
  $('#ocr-configure').addEventListener('click', async () => { await window.suira.capture.cancel(); window.suira.textTools.configure(); });
  $('#ocr-result-copy').addEventListener('click', () => copyOcrText());
  $('#ocr-translation-copy').addEventListener('click', () => copyOcrText(true));
  $('#ocr-translation-paste').addEventListener('click', () => copyOcrText(true, true));
  $('#ocr-live-btn')?.addEventListener('click', () => startOverlayLiveText(false));
  $('#ocr-extract-table')?.addEventListener('click', async (event) => {
    const dataUrl = dataUrlOfSelection();
    if (!dataUrl && !state.ocrItemId) {
      showAction('请先框选区域再提取表格', 'error');
      return;
    }
    const copyFormat = event.shiftKey ? 'markdown' : 'excel';
    const btn = $('#ocr-extract-table');
    btn.disabled = true;
    $('#ocr-status').textContent = '正在分析二维表格与缩进结构…';
    try {
      const res = await window.suira.ocr.extractTable({
        ...(dataUrl ? { dataUrl } : { itemId: state.ocrItemId }),
        copyFormat
      });
      if (!res?.ok) throw new Error(res?.error || '表格提取失败');
      if (res.isTable && res.proPreviewOnly) {
        $('#ocr-status').textContent = `已识别 ${res.rowCount}×${res.colCount} 表格（预览）· 复制到 Excel / Markdown 需要 Pro`;
        openProExportGate({
          title: `已识别 ${res.rowCount}×${res.colCount} 表格（预览）`,
          desc: res.proMessage || '「提取表格」复制到 Excel / Markdown 属于随序 Pro 权益，¥9.90 买断即可一键复制。',
          preview: res.markdown || res.tsv || '',
          reason: res.proMessage || '「提取表格」复制与导出属于随序 Pro 权益。'
        });
        return;
      }
      if (res.isTable) {
        ocrText.value = res.markdown || res.tsv;
        $('#ocr-status').textContent = copyFormat === 'markdown'
          ? `已提取 ${res.rowCount}×${res.colCount} 表格并复制 Markdown`
          : `已提取 ${res.rowCount}×${res.colCount} 表格并复制（可直接粘进 Excel / Word / Notion）`;
        showAction(copyFormat === 'markdown' ? '已复制 Markdown 表格' : `已提取 ${res.rowCount}×${res.colCount} 表格（直粘 Excel）`);
      } else if (res.code) {
        ocrText.value = res.code;
        $('#ocr-status').textContent = res.copied
          ? '未检测到多列表格，已按缩进还原为代码并复制'
          : '未检测到多列表格，已按缩进还原为代码';
        showAction(res.copied ? '已按缩进还原代码并复制' : '已按缩进还原代码');
      } else {
        $('#ocr-status').textContent = '未检测到明显的表格结构';
        showAction('未检测到明显表格结构', 'error');
      }
      updateOcrButtons();
    } catch (error) {
      $('#ocr-status').textContent = error.message || '表格提取失败';
      showAction(error.message || '表格提取失败', 'error');
    } finally {
      btn.disabled = false;
    }
  });
  $('#ocr-result-shelf').addEventListener('click', async () => {
    if (!assertPrivacyBlurReady('加入任务')) return;
    const text = ocrText.value.trim();
    if (!text) { showAction('没有可加入的文字', 'error'); return; }
    if (sendingOcr === showSeq) return;
    const seq = sendingOcr = showSeq;
    window.SuiraUI?.deliverPulse?.($('#ocr-result-shelf'), { direction: 'up' });
    try {
      const result = await window.suira.ocrWindow.toShelf({ text, title:'识别文字' });
      if (seq !== showSeq || result?.canceled) return;
      if (!result?.ok) throw new Error(result?.error || '加入失败');
      showAction(result.message || '已加入任务');
      closeOcrResult();
    } catch (error) {
      if (seq === showSeq) showAction(error.message || '加入失败', 'error');
    } finally { if (sendingOcr === seq) sendingOcr = -1; }
  });

  if (beautifySwatches && OverlayTools) {
    beautifySwatches.innerHTML = OverlayTools.BEAUTIFY_PRESETS.map((p) =>
      `<button type="button" class="beautify-swatch${p.id === state.beautify.preset ? ' is-active' : ''}" data-preset="${p.id}" aria-label="${p.label}" title="${p.label}"></button>`
    ).join('');
    beautifySwatches.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-preset]');
      if (!btn) return;
      state.beautify.preset = btn.dataset.preset;
      state.beautify.enabled = true;
      syncBeautifyUi();
    });
  }
  const syncBeautifyUi = () => {
    if (beautifyEnabledInput) beautifyEnabledInput.checked = state.beautify.enabled;
    if (beautifyChromeInput) beautifyChromeInput.checked = state.beautify.windowChrome;
    const proHint = $('#beautify-pro-hint');
    if (proHint) proHint.hidden = Boolean(state.payload?.capturePro);
    beautifyToggle?.classList.toggle('is-enabled', state.beautify.enabled);
    $$('[data-preset]', beautifySwatches).forEach((b) => b.classList.toggle('is-active', b.dataset.preset === state.beautify.preset));
    $$('[data-beautify-field]', beautifyPopover).forEach((group) => {
      const field = group.dataset.beautifyField;
      const cur = String(state.beautify[field]);
      $$('[data-val]', group).forEach((b) => b.classList.toggle('is-active', b.dataset.val === cur));
    });
    renderSelection();
    updateBeautifyPreview();
  };
  beautifyToggle?.addEventListener('click', (event) => {
    event.stopPropagation();
    setMoreMenu(false);
    state.colorPickActive = false;
    syncToolOptions();
    const willOpen = beautifyPopover.hidden;
    beautifyPopover.hidden = !willOpen;
    beautifyToggle.setAttribute('aria-expanded', String(willOpen));
    if (willOpen) {
      positionSubBars();
      syncBeautifyUi();
    }
  });
  beautifyEnabledInput?.addEventListener('change', () => {
    state.beautify.enabled = beautifyEnabledInput.checked;
    syncBeautifyUi();
  });
  beautifyChromeInput?.addEventListener('change', () => {
    state.beautify.windowChrome = beautifyChromeInput.checked;
    state.beautify.enabled = true;
    syncBeautifyUi();
  });
  beautifyPopover?.addEventListener('click', (event) => {
    event.stopPropagation();
    const pill = event.target.closest('[data-beautify-field] [data-val]');
    if (!pill) return;
    const field = pill.closest('[data-beautify-field]').dataset.beautifyField;
    state.beautify[field] = field === 'shadow' ? pill.dataset.val : Number(pill.dataset.val);
    state.beautify.enabled = true;
    syncBeautifyUi();
  });

  toolOptions?.addEventListener('mousedown', event => {
    if (!textEditor.hidden && event.target.closest('button')) event.preventDefault();
  });
  toolOptions?.addEventListener('click', (event) => {
    const variantBtn = event.target.closest('[data-variant]');
    if (variantBtn) {
      const selected = selectedAnnotation();
      const variant = variantBtn.dataset.variant;
      if (selected && (
        (['mosaic','blur'].includes(selected.type) && ['mosaic', 'blur'].includes(variant)) ||
        (SHAPE_TYPES.includes(selected.type) && SHAPE_TYPES.includes(variant))
      ) && variant !== selected.type) {
        pushUndoSnapshot();
        selected.type = variant;
        if (SHAPE_TYPES.includes(variant)) {
          if (state.mode === 'annotate') state.tool = root.dataset.tool = variant;
          syncShapeIcon(variant);
          cueDockButton($('#shape-tool-btn'));
        }
        renderAnnotations();
        syncToolOptions();
        updateBeautifyPreview();
      } else if (!selected || selected.type !== variant) setTool(variant);
      return;
    }
    const style = event.target.closest('[data-style]')?.dataset.style;
    if (style) { setAnnotationStyle(style); return; }
    const widthBtn = event.target.closest('[data-width]');
    if (widthBtn) { setLineWidth(Number(widthBtn.dataset.width)); return; }
    if (event.target.closest('[data-reset-steps]')) {
      state.steps = 0;
      syncToolOptions();
      showAction('序号已重置为 1');
      return;
    }
    if (event.target.closest('#annotation-delete')) deleteSelectedAnnotation();
    if (event.target.closest('#privacy-blur-btn')) runPrivacyAutoBlur();
    if (event.target.closest('#privacy-filter-btn')) setPrivacyRedactBar(Boolean(privacyRedactBar?.hidden));
  });
  privacyRedactChips?.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-redact-cat]');
    if (chip) togglePrivacyCategory(chip.dataset.redactCat);
  });
  privacyRedactClose?.addEventListener('click', () => setPrivacyRedactBar(false));

  document.addEventListener('click', (event) => {
    if (!event.target.closest('#tool-more, #tool-menu')) setMoreMenu(false);
    if (!event.target.closest('#sticker-grid, #sticker-toggle, [data-tool="sticker"]')) setStickerGrid(false);
    if (!event.target.closest('#watermark-panel, [data-action="watermark"]')) watermarkPanel.hidden = true;
    if (!event.target.closest('#qr-panel, [data-action="qr"]')) qrPanel.hidden = true;
    if (state.colorPickActive && !event.target.closest('#tool-options')) {
      state.colorPickActive = false;
      syncToolOptions();
    }
    if (!event.target.closest('#beautify-popover, #beautify-toggle')) {
      beautifyPopover.hidden = true;
      beautifyToggle?.setAttribute('aria-expanded', 'false');
    }
  });

  $('#pro-gate-close')?.addEventListener('click', closeProExportGate);
  $('#pro-export-gate')?.addEventListener('click', (event) => {
    if (event.target === $('#pro-export-gate')) closeProExportGate();
  });
  $('#pro-gate-unlock')?.addEventListener('click', () => {
    const reason = proGateReason;
    closeProExportGate();
    void window.suira?.license?.promptPro?.(reason);
  });
  $('#pro-gate-strip')?.addEventListener('click', () => {
    const action = proGatePendingAction || 'copy';
    closeProExportGate();
    stripPreviewOnlyProFeatures();
    void finish(action);
  });

  $('#text-confirm').addEventListener('click', confirmText);
  $('#text-cancel').addEventListener('click', () => {
    textEditor.hidden = true;
    state.textAnchor = null;
    state.editingTextId = null;
    syncToolOptions();
    renderAnnotations();
  });
  textInput.addEventListener('input', autoGrowTextInput);
  textInput.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      textEditor.hidden = true;
      state.textAnchor = null;
      state.editingTextId = null;
      syncToolOptions();
      renderAnnotations();
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      confirmText();
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    const gate = $('#pro-export-gate');
    if (gate && !gate.hidden) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeProExportGate();
      } else if (event.key === 'Tab') {
        event.preventDefault();
        const buttons = [...gate.querySelectorAll('button:not([hidden]):not(:disabled)')];
        const next = buttons.indexOf(document.activeElement) + (event.shiftKey ? -1 : 1);
        buttons[(next + buttons.length) % buttons.length]?.focus();
      }
      return;
    }
    if (!textEditor.hidden) return;
    if (!originalViewer.hidden) {
      if (event.key === 'Escape') { event.preventDefault(); originalViewer.hidden = true; }
      return;
    }
    if (!ocrResult.hidden) {
      if (event.key === 'Escape') { event.preventDefault(); closeOcrResult(); }
      return;
    }
    if (event.key === 'Escape' && [toolMenu, stickerGrid, watermarkPanel, qrPanel, privacyRedactBar].some(panel => panel && !panel.hidden)) {
      event.preventDefault();
      const trigger = !stickerGrid.hidden ? stickerToggle : (privacyRedactBar && !privacyRedactBar.hidden ? privacyFilterBtn : moreButton);
      closeCapturePopovers();
      trigger?.focus();
      return;
    }
    // 焦点在文本框里时，键盘属于文本输入：Ctrl+A 必须是「全选文字」，
    // 不能变成「选中整个屏幕区域」。之前这里没判断焦点，导致在文字
    // 编辑器里按 Ctrl+A 会把选区重置为全屏，输入内容也一起丢失。
    const target = event.target;
    const isTextInput = target instanceof HTMLElement
      && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' || target.isContentEditable);
    if (isTextInput) return;
    const key = event.key.toLowerCase();
    // 实况文本层里若已有有效文本选区，Ctrl+C / Cmd+C 优先交给浏览器复制文字，不能被取色器或截屏抢走
    if (key === 'c' && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && overlayLive.active) {
      const sel = window.getSelection();
      const selectedText = String(sel?.toString() || '').trim();
      const inLiveLayer = Boolean(
        selectedText &&
        overlayLiveLayer &&
        (overlayLiveLayer.contains(sel?.anchorNode) || overlayLiveLayer.contains(sel?.focusNode))
      );
      if (inLiveLayer) return;
    }
    // 框选后 Ctrl+C 始终复制截图，Shift+C 仍可取色。
    const colorCopy = key === 'c' && !overlayLive.active && !event.altKey && !event.metaKey && !magnifier.hidden
      && (event.shiftKey !== event.ctrlKey) && (event.shiftKey || !hasSelection());
    if (colorCopy) {
      event.preventDefault();
      if (event.repeat) return;
      const sampled = sampleColor(colorPoint);
      if (!sampled) { showAction('请先把指针移到要取色的位置', 'error'); return; }
      window.suira.colors.pick(sampled.hex)
        .then(result=>{if(!result?.ok)throw Error(result?.error||'取色失败');showAction(sampled.hex+' 已复制 · Enter 完成截图','copied');})
        .catch(error=>showAction(error.message,'error'));
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      if (state.colorPickActive) { state.colorPickActive = false; syncToolOptions(); }
      else if (!beautifyPopover.hidden) { beautifyPopover.hidden = true; beautifyToggle?.setAttribute('aria-expanded', 'false'); }
      else if (overlayLive.active) { clearOverlayLive(); updateBeautifyPreview(); }
      else if (state.selectedAnnotationId && !state.payload?.reedit) { state.selectedAnnotationId = null; renderAnnotations(); syncToolOptions(); }
      else cancel();
      return;
    }
    if (event.key === 'Tab' && overlayLive.active && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      if (!event.repeat) openOcrPopoutWindow();
      return;
    }
    if (event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && key === 'l' && hasSelection()) {
      event.preventDefault();
      if (overlayLive.active) clearOverlayLive();
      else startOverlayLiveText(false);
      return;
    }
    if (event.key === 'Enter') {
      const focusedControl = target instanceof HTMLElement
        ? target.closest('button, a[href], summary, [role="button"], [role="menuitem"], [role="option"], [role="radio"], [role="tab"], select')
        : null;
      if (focusedControl) {
        if (event.ctrlKey || event.altKey || event.metaKey) return;
        const isDisabled = Boolean(focusedControl.disabled) || focusedControl.getAttribute('aria-disabled') === 'true';
        if (isDisabled) {
          event.preventDefault();
          return;
        }
        if (focusedControl.matches('button, [role="button"], [role="menuitem"], [role="option"], [role="radio"], [role="tab"]')) {
          event.preventDefault();
          if (!event.repeat) focusedControl.click();
        }
        return;
      }
      event.preventDefault();
      if (!event.repeat) {
        if (overlayLive.active) handleOverlayLiveAction('confirm');
        else toolDock.querySelector('[data-action="copy"]').click();
      }
      return;
    }
    if (event.ctrlKey && key === 'z') {
      event.preventDefault();
      if (event.shiftKey) redo(); else undo();
      return;
    }
    if (event.ctrlKey && !event.altKey && !editorMode && (key==='r'||key==='l')) {
      event.preventDefault();
      if(event.repeat) return;
      if(key==='r') repeatRegion();
      else if(hasSelection()) { lockSize(!sizeLocked); renderSelection(); }
      return;
    }
    if (event.ctrlKey && key === 'a') {
      event.preventDefault();
      selectWholeScreen();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && (key === 's' || key === 'c')) {
      if (key === 'c' && overlayLive.active) {
        if (String(window.getSelection()?.toString() || '').trim()) return;
        event.preventDefault();
        if (!event.repeat) handleOverlayLiveAction('copy-text');
        return;
      }
      event.preventDefault();
      if (!event.repeat) toolDock.querySelector(`[data-action="${key === 's' ? 'save' : 'copy'}"]`).click();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && key === 'y') { event.preventDefault(); redo(); return; }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      if (event.repeat) return;
      if (state.selectedAnnotationId) { deleteSelectedAnnotation(); return; }
      if (editorMode || event.key === 'Backspace') undo();
      else clearSelection();
      return;
    }
    if (state.selectedAnnotationId && !state.drawing && !event.ctrlKey && !event.altKey && !event.metaKey
      && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key) && OverlayTools) {
      const sel = selectedAnnotation();
      if (sel) {
        event.preventDefault();
        const step = event.shiftKey ? 10 : 1;
        const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
        const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
        if (!event.repeat) pushUndoSnapshot();
        OverlayTools.translateAnnotation(sel, dx, dy);
        renderAnnotations();
        updateBeautifyPreview();
        return;
      }
    }
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    if (!toolDock.hidden && key === 'c') {
      event.preventDefault();
      beautifyPopover.hidden = true;
      beautifyToggle?.setAttribute('aria-expanded', 'false');
      state.colorPickActive = !state.colorPickActive;
      syncToolOptions();
      return;
    }
    if (!toolOptions.hidden && !colorPopover.hidden) {
      const color = $$('[data-color]', colorPopover).find(button => button.dataset.colorKey === key);
      if (color) { event.preventDefault(); color.click(); return; }
    }
    const extraToolShortcuts = { k: 'spotlight', b: 'blur', e: 'ellipse' };
    if (!toolDock.hidden && extraToolShortcuts[key]) {
      event.preventDefault();
      if (state.folded) setDockFolded(false);
      setTool(extraToolShortcuts[key]);
      return;
    }
    if (key === 'enter') return;
    const shortcutButton = $$('[data-shortcut]', toolDock).find(button => button.dataset.shortcut === key);
    if (shortcutButton && (!toolDock.hidden || key === 'a')) {
      event.preventDefault();
      if (event.repeat && shortcutButton.dataset.action) return;
      shortcutButton.click();
    }
  });

  window.watchDisplayScale(dpr => {
    if (dpr === metrics.dpr) return;
    // Only rebuild display buffers. Selection, strokes and undo history stay in CSS units.
    metrics.dpr = dpr;
    resizeCanvases();
  });

  window.addEventListener('resize', () => {
    const previous = { width:metrics.width, height:metrics.height };
    if (editorMode && state.image) window.SuiraEditorUI.layout(state.image);
    refreshMetrics();
    if (editorMode && state.image && previous.width && previous.height) {
      const sx=metrics.width/previous.width,sy=metrics.height/previous.height;
      const scalePoint=p=>{if(p){p.x*=sx;p.y*=sy;}};
      const scaleList = list => {
        for (const item of list) {
          if (item.points) item.points.forEach(scalePoint);
          scalePoint(item.from); scalePoint(item.to);
          if (Number.isFinite(item.x)) item.x *= sx; if (Number.isFinite(item.y)) item.y *= sy;
          if (Number.isFinite(item.w)) item.w *= sx; if (Number.isFinite(item.h)) item.h *= sy;
          if (Number.isFinite(item.size)) item.size *= sx;
          if (Number.isFinite(item.width)) item.width *= sx;
          item.unit = (item.unit || 1) * sx;
        }
      };
      scaleList(state.annotations);
      for (const snap of [...state.undoStack, ...state.redoStack]) if (Array.isArray(snap?.annotations)) scaleList(snap.annotations);
      if (state.selection) {
        invalidatePrivacyBlur();
        state.selection.x *= sx; state.selection.y *= sy; state.selection.w *= sx; state.selection.h *= sy;
      }
      state.scaleX=state.image.width/metrics.width;state.scaleY=state.image.height/metrics.height;
      state.drawing=null;state.selecting=false;
    }
    // 尺寸可能变了：下次定位时重新量一次工具栏和取色放大镜
    dockMetrics.width = 0;
    dockMetrics.height = 0;
    magnifierBox = null;
    mosaicPaletteKey = '';
    mosaicPaletteData = null;
    releaseBlurCache();
    resizeCanvases();
    if (state.selection) {
      invalidatePrivacyBlur();
      const minimum=editorMode?1:2;
      state.selection = {
        x: clamp(state.selection.x, 0, metrics.width - minimum),
        y: clamp(state.selection.y, 0, metrics.height - minimum),
        w: clamp(state.selection.w, minimum, metrics.width),
        h: clamp(state.selection.h, minimum, metrics.height)
      };
      renderSelection();
    }
  });
}

/**
 * 把多屏分块合成为一整幅画面。
 * 各屏 DPI 不同，主进程已按统一缩放比缩放到目标像素，这里只负责按偏移绘制。
 */
async function composeTiles(tiles, width, height, loadImage) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  const images = await Promise.all(tiles.map(tile => loadImage(tile.dataUrl)));
  tiles.forEach((tile, index) => ctx.drawImage(images[index], tile.x, tile.y, tile.width, tile.height));
  // 直接绘制合成画布，避免整张多屏桌面再 PNG 编码、传输、解码一次。
  return canvas;
}

/* ---------- 预热覆盖层：每次 capture:shown 都要先重置再加载 ---------- */const DEFAULT_HINT_BRAND = '区域截图';

function clearCanvas(canvas) {
  // 直接清空后备缓冲，不改尺寸（避免重新分配）
  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.restore();
}

/** 释放上一张图的后备存储；图片工作台的 ImageBitmap 必须显式 close。 */
function releaseImage() {
  if (state.image instanceof HTMLCanvasElement) state.image.width = state.image.height = 0;
  else if (typeof ImageBitmap !== 'undefined' && state.image instanceof ImageBitmap) {
    try { state.image.close(); } catch { }
  }
}

/**
 * 把覆盖层恢复到「刚唤起的空白状态」。
 * 覆盖层窗口现在是启动时预创建、之后只 show/hide，所以每一次唤起都必须
 * 清掉上一轮的选区、标注、面板与画面，否则会带着旧内容出现。
 */
function resetOverlay() {
  invalidatePrivacyBlur();
  delete root.dataset.intent;
  root.classList.remove('is-reedit');
  dockMetrics.width = dockMetrics.height = 0;
  resetDockFeedback();
  showSeq += 1;
  releaseImage();
  state.payload = null;
  state.rawTiles = null;
  state.image = null;
  state.selection = null;
  state.annotations = [];
  state.undoStack = [];
  state.redoStack = [];
  state.selectedAnnotationId = null;
  state.editingTextId = null;
  state.steps = 0;
  state.watermark = { enabled: false, text: '' };
  state.styles = { bold: true };
  setDockFolded(false);
  closeCapturePopovers();
  state.drawing = null;
  state.selecting = false;
  state.selectionReady = false;
  state.colorPickActive = false;
  state.snapRects = [];
  state.selectionSnapped = false;
  state.snapStack = [];
  state.snapDepth = 0;
  state.snapTarget = null;
  state.beautify.enabled = false;
  state.intent = '';
  state.intentAutoDone = false;
  state.mode = 'select';
  state.tool = 'pen';
  state.textAnchor = null;
  state.dockSide = 'bottom';
  state.ocrItemId = '';
  state.scaleX = 1;
  state.scaleY = 1;
  clearTimeout(state.toastTimer);
  state.toastTimer = null;
  imageSerial += 1;
  mosaicPaletteKey = '';
  mosaicPaletteData = null;
  releaseBlurCache();

  // 缓存的「上次写入值」一并失效，确保重置后一定会真正写一遍 DOM
  lastSelectionBox.x = NaN;
  lastSelectionBox.y = NaN;
  lastSelectionBox.w = NaN;
  lastSelectionBox.h = NaN;
  lastSnapBox.x = NaN;
  lastSnapBox.y = NaN;
  lastSnapBox.w = NaN;
  lastSnapBox.h = NaN;
  lastSnapBadge = '';
  lastSizeText = '';
  lastMagnifierPx.x = NaN;
  colorPoint=null;ocrResult.dataset.qrUrl='';
  lastMagnifierPx.y = NaN;
  magnifierBox = null;
  magnifierPaints = null;
  releaseHistoryLayer();
  lastMagnifierPos.left = NaN;
  lastMagnifierPos.top = NaN;
  lastDock.left = NaN;
  lastDock.top = NaN;
  dropPendingPointer();

  setHidden(snapPreview, true);
  setHidden(selectionEl, true);
  closeProExportGate();
  setHidden(toolDock, true);
  setHidden(toolOptions, true);
  setPrivacyRedactBar(false);
  privacyScanCache = null;
  setHidden(beautifyPopover, true);
  beautifyToggle?.classList.remove('is-enabled');
  beautifyToggle?.setAttribute('aria-expanded', 'false');
  if (beautifyEnabledInput) beautifyEnabledInput.checked = false;
  setHidden(magnifier, true);
  setHidden(ocrResult, true);
  closeOriginalViewer();
  setHidden(textEditor, true);
  setHidden(colorPopover, true);
  setHidden(loadingState, false);
  setRootClass('is-dimming', false);
  setRootClass('is-soft-dim', false);
  setRootClass('is-selection-adjusting', false);
  selectionEl.classList.remove('is-top-edge');
  syncHistoryButtons();
  hint.classList.remove('is-hidden');
  if (hintBrand) hintBrand.textContent = DEFAULT_HINT_BRAND;
  sizeBadge.textContent = '0 × 0';
  delete actionToast.dataset.pending;
  actionToast.className = 'action-toast';
  textInput.value = '';
  ocrText.value = '';
  ocrText.placeholder = '正在识别…';
  resetTranslation();
  root.dataset.tool = 'select';
  root.style.cursor = '';
  syncShapeIcon('rect');
  $$(':is(.tool-button, #tool-menu button)[data-tool]').forEach((button) => {
    button.classList.toggle('is-active', button.dataset.tool === 'select');
    button.setAttribute('aria-pressed',String(button.dataset.tool === 'select'));
  });

  refreshMetrics();
  clearCanvas(screenCanvas);
  clearCanvas(annotationCanvas);
  resizeCanvases();

  perf = { shownAt: performance.now(), imageReadyAt: 0, firstPointerMs: 0, pointerMoves: 0, framesApplied: 0 };
  window.__lastCapturePerf = perf;
}

/**
 * 覆盖层隐藏后的「真释放」。
 *
 * resetOverlay 只是允许下一次覆盖；隐藏状态下这两块全屏 canvas 的后备存储
 * （4K 屏约 33MB × 2）和截图 Image 仍然挂在渲染进程里。这里把引用与后备缓冲
 * 真正丢掉，窗口本身保留，下一次 capture:shown 会重新分配。
 * 放大镜画布很小，保持不动，避免下次显示时没有恢复尺寸的路径。
 */
function releaseOverlay() {
  closeOcrResult();
  releaseHistoryLayer();
  releaseImage();
  dropPendingPointer();
  clearTimeout(state.toastTimer);
  state.toastTimer = null;
  setMagnifierVisible(false);
  magnifierBox = null;
  invalidatePrivacyBlur();
  resetDockFeedback();
  showSeq += 1; // 作废还在进行中的 loadCapture
  state.payload = null;
  state.rawTiles = null;
  state.image = null;
  state.selection = null;
  state.annotations = [];
  state.undoStack = [];
  state.redoStack = [];
  state.colorPickActive = false;
  syncHistoryButtons();
  state.selectedAnnotationId = null;
  state.editingTextId = null;
  state.drawing = null;
  state.selectionReady = false;
  state.snapRects = [];
  state.snapStack = [];
  state.snapTarget = null;
  state.textAnchor = null;
  mosaicPaletteKey = '';
  mosaicPaletteData = null;
  releaseBlurCache();
  imageSerial += 1;
  // OCR「查看原图」里挂的是整张选区 PNG 的 data URL，隐藏时也要还回去
  const originalImage = $('#original-image');
  if (originalImage) originalImage.src = '';
  if (originalViewer) originalViewer.hidden = true;
  for (const canvas of [screenCanvas, annotationCanvas]) {
    try {
      canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
      canvas.width = 0;
      canvas.height = 0;
    } catch {
      // 上下文丢失时忽略：窗口可能正在销毁
    }
  }
  window.__overlayReleased = true;
}

async function loadCapture(seq) {
  const payload = await captureApi.getData();
  // 加载过程中又被唤起一次：这一轮的旧数据直接作废
  if (seq !== showSeq) return;
  if (!payload && editorMode) { window.SuiraEditorUI.loaded(null,null);setHidden(loadingState,true);return; }
  if (!payload) throw new Error('未获取到截图数据');
  state.payload = payload;
  state.watermark = SuiraCaptureMark.normalize(payload.capturePro && payload.markPrefs);
  state.watermark.enabled = state.watermark.auto && !!state.watermark.text.trim();
  state.snapRects = !editorMode && Array.isArray(payload.snapRects) ? payload.snapRects : [];
  state.scaleX = payload.scaleFactor || 1;
  state.scaleY = payload.scaleFactor || 1;
  const images = new Map();
  const loadImage = url => {
    if (!images.has(url)) images.set(url, new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('屏幕画面载入失败'));
      image.src = url;
    }));
    return images.get(url);
  };
  const rawTiles=await Promise.all((payload.rawTiles||[]).map(async tile=>{
    const image=await loadImage(tile.dataUrl||payload.tiles?.[tile.tileIndex]?.dataUrl||payload.dataUrl);
    return {...tile,image};
  }));
  if(seq!==showSeq)return;
  state.rawTiles=rawTiles;

  // 多屏时需要先把分块拼成一整幅，再交给后续的选区与标注逻辑
  let image;
  if (payload.bgra) {
    const {width,height} = payload.tileSize;
    const bytes = payload.bgra;
    if (!ArrayBuffer.isView(bytes) || bytes.byteLength !== width*height*4) throw Error('屏幕画面不完整，请重新截图');
    const rgba = new Uint8ClampedArray(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    for (let i=0;i<rgba.length;i+=4) {
      const blue=rgba[i]; rgba[i]=rgba[i+2]; rgba[i+2]=blue;
    }
    image = await createImageBitmap(new ImageData(rgba,width,height));
    if (seq !== showSeq) { image.close(); return; }
    delete payload.bgra;
  } else if (Array.isArray(payload.tiles) && payload.tiles.length > 0) {
    image = await composeTiles(payload.tiles, payload.tileSize.width, payload.tileSize.height, loadImage);
  } else image = await loadImage(payload.dataUrl);
  if (seq !== showSeq) return;
  if(editorMode) {
    if(!image.width||!image.height||image.width>16384||image.height>16384||image.width*image.height>40_000_000)throw new Error('图片尺寸过大，请先缩小图片');
    // 固定载入时的位图，避免动画图片在预览和导出时变成不同帧。
    image = await createImageBitmap(image);
    if(seq!==showSeq){image.close();return;}
  }
  state.image = image;
  lockSize(false);
  const previousHint=document.getElementById('previous-region-hint');
  if(previousHint) previousHint.hidden=!payload.previousRegion || editorMode || payload.reedit;
  imageSerial += 1;
  mosaicPaletteKey = '';
  mosaicPaletteData = null;
  state.scaleX = image.width / Math.max(1, payload.size?.width || metrics.width);
  state.scaleY = image.height / Math.max(1, payload.size?.height || metrics.height);
  if(editorMode) {
    window.SuiraEditorUI.loaded(image,payload);refreshMetrics();
    state.scaleX=image.width/metrics.width;state.scaleY=image.height/metrics.height;
    state.selection={x:0,y:0,w:metrics.width,h:metrics.height};state.selectionReady=true;
  }
  if (payload.reedit) {
    state.selection = payload.selection;
    state.selectionReady = true;
    state.annotations = payload.annotations || [];
    state.undoStack = payload.undoStack || [];
    state.redoStack = payload.redoStack || [];
    state.steps = payload.steps || 0;
    nextAnnotationId = payload.nextAnnotationId || 1;
    state.beautify = { ...state.beautify, ...payload.beautify };
    if (payload.capturePro && payload.watermark) state.watermark = SuiraCaptureMark.normalize(payload.watermark);
    state.scaleX = image.width / state.selection.w;
    state.scaleY = image.height / state.selection.h;
    root.classList.add('is-reedit');
    root.style.setProperty('--reedit-origin', `${state.selection.x + state.selection.w / 2}px ${state.selection.y + state.selection.h / 2}px`);
    setTool('select');
    renderSelection();
  }
  resizeCanvases(true); // 新画面已就位，即使视口尺寸没变也要重绘一次
  if (payload.reedit && payload.translation?.boxes?.length) {
    Object.assign(overlayLive, {
      active: true, purpose: 'translate', mode: 'translate', overlayVisible: true,
      boxes: payload.translation.boxes, targetLang: payload.translation.targetLang
    });
    renderOverlayLive();
  }
  if (editorMode) { setTool(payload.tool === 'select' ? 'select' : 'pen'); renderSelection(); }
  setHidden(loadingState, true);
  applyIntent(payload.intent, payload.collectionTarget);
  if (perf) perf.imageReadyAt = performance.now();
}

/**
 * 主进程每次唤起截图都会发 capture:shown；收到后先重置，再取新的屏幕画面。
 * 失败时保持可取消（Esc 在任何时候都走 cancel()）。
 */
async function handleShown(options) {
  resetOverlay();
  if (options?.reedit) {
    root.classList.add('is-reedit');
    setHintHidden(true);
  }
  const seq = showSeq;
  try {
    await loadCapture(seq);
  } catch (error) {
    if (seq !== showSeq) return;
    setHidden(loadingState, true);
    showAction(error.message || '截图初始化失败', 'error');
    if(editorMode)window.SuiraEditorUI.report(error.message||'图片载入失败',true);
  }
}

/**
 * 应用入口意图。
 *
 * 从 38 键面板按 O 进来（intent=ocr）时，框选完成后直接开始识别；
 * 按 P（intent=pin）时，框选完成后直接钉图。这样「面板 → 工具 → 完成」
 * 少一次重复点击，也保证按键语义与最终动作一致。
 */
function applyIntent(intent, target) {
  if (!intent || intent === 'copy' || intent === 'save') return;
  state.intent = intent;
  if (intent === 'shelf') {
    if(target?.ask){
      if(hintBrand)hintBrand.textContent='框选收集';
      showAction('松手选择任务 · Esc 取消');
      return;
    }
    const name = Array.from(target?.title || '临时收集');
    const label = name.length > 18 ? name.slice(0,18).join('') + '…' : name.join('');
    if(hintBrand)hintBrand.textContent='收进「'+label+'」';
    showAction('松手收进「'+label+'」 · Esc 取消');
  } else if (intent === 'ocr' || intent === 'ocr-return' || intent === 'document-text') {
    // 提示用户这一趟是要提字的，不必再找工具栏
    if (hintBrand) hintBrand.textContent = '截图提取文字';
    showAction('框选要识别的区域，完成后自动识别');
  } else if (intent === 'document-image') {
    if(hintBrand)hintBrand.textContent='插入截图';showAction('框选后插入 Markdown 光标位置');
  } else if (intent === 'translate') {
    if (hintBrand) hintBrand.textContent = '截图翻译';
    showAction('框选要翻译的区域，完成后自动识别并翻译');
  } else if (intent === 'pin') {
    if (hintBrand) hintBrand.textContent = '截图钉图';
    showAction('框选要钉住的区域，完成后直接钉在桌面');
  } else if (intent === 'long') {
    if(hintBrand)hintBrand.textContent='滚动长截图';
    showAction('框选滚动内容，松开后向下滚动即可拼接');
  }
}

/**
 * 框选结束（松开鼠标）后，按入口意图自动推进。
 * 只在第一次形成有效选区时触发，避免调整选区时反复执行。
 */
function autoAdvanceForIntent() {
  if (state.intentAutoDone || !state.intent) return;
  if (!hasSelection()) return;
  state.intentAutoDone = true;
  const intent = state.intent;
  if (intent === 'ocr' || intent === 'ocr-return' || intent === 'document-text') startOcr();
  else if(intent==='document-image')finish('insert');
  else if (intent === 'translate') startTranslate();
  else if (intent === 'shelf') finish('shelf');
  else if (intent === 'pin') finish('pin');
  else if (intent === 'long') startLongSelection();
}

setupEvents();
refreshMetrics();
resizeCanvases();
if (captureApi && typeof captureApi.onShown === 'function') {
  // 预热模式：页面加载完成后不主动取画面，等主进程每次唤起时通知
  captureApi.onShown(options => { handleShown(options); });
  if(editorMode)handleShown();
} else {
  // 兼容尚未接入 capture:shown 的旧主进程：页面就绪后直接加载
  handleShown();
}
// 隐藏即释放：主进程在 hide 时通知，窗口保留但画面/画布后备缓冲还回去
if (captureApi && typeof captureApi.onRelease === 'function') {
  captureApi.onRelease(() => { releaseOverlay(); });
}

