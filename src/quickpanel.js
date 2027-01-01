'use strict';

/**
 * 动作面板渲染层。
 *
 * 结构对齐本机浮引：顶部搜索条 + 右侧工具箱；主体是 38 键固定键位面板；
 * 空格在「动作面板 / 应用面板」之间切换；工具箱是独立入口。
 *
 * 键位与动作的对应关系由主进程 lib/keybindings.js 决定，渲染层只负责展示
 * 与把按键交回主进程（window.suira.panel.run）。未绑定的键只画字母，
 * 未实现的键使用淡轮廓，并通过悬浮提示说明状态。
 */

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let keyMotion = null;

const GLYPHS = {
  'capture-translate': window.suiraIcons.svg('capture_translate'),
  collect: window.suiraIcons.svg('collect'),
  'collect-capture': window.suiraIcons.svg('collect_capture'),
  'collect-session': window.suiraIcons.svg('collect_session'),
  'desktop-icons': window.suiraIcons.svg('grid'),
  stepshot: window.suiraIcons.svg('steps'),
  agents: window.suiraIcons.svg('sparkle'),
  quick: window.suiraIcons.svg('keyboard'),
  trail: window.suiraIcons.svg('history'),
  calendar: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 11h18m-12 4h2m4 0h2"/></svg>',
  markdown: '<svg viewBox="0 0 24 24"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M5 16V8l3 4 3-4v8m6-8v8m-3-3 3 3 3-3"/></svg>',
  'long-capture': '<svg viewBox="0 0 24 24"><rect x="5" y="2" width="14" height="20" rx="3"/><path d="M8 7h8M8 10h8M12 13v6m-3-3 3 3 3-3"/></svg>',
  'edit-image': '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8" cy="9" r="1.5"/><path d="m4 17 5-5 4 4 4-7 4 8"/></svg>',
  capture: '<svg viewBox="0 0 24 24"><rect x="4" y="5.8" width="16" height="12.4" rx="2.6" stroke-dasharray="3.5 2.7"/><circle cx="12" cy="12" r="2.5"/></svg>',
  annotate: '<svg viewBox="0 0 24 24"><path d="M4 20.5 5.2 16 16.4 4.8a2 2 0 0 1 2.8 2.8L8 18.8z"/><path d="m14 7.2 2.8 2.8"/></svg>',
  ocr: '<svg viewBox="0 0 24 24"><path d="M4 8V6a2 2 0 0 1 2-2h2"/><path d="M16 4h2a2 2 0 0 1 2 2v2"/><path d="M20 16v2a2 2 0 0 1-2 2h-2"/><path d="M8 20H6a2 2 0 0 1-2-2v-2"/><path d="M8.2 9.2h7.6"/><path d="M8.2 12.5h5.6"/><path d="M8.2 15.8h3.6"/></svg>',
  translate: '<svg viewBox="0 0 24 24"><path d="M3.5 5.5h8"/><path d="M7.5 3.5v2c0 3.6-1.8 6.3-4.5 7.9"/><path d="M5 11.3c1.3 1.9 3.1 3.3 5.4 4"/><path d="m12.5 20.5 4.4-11h.2l4.4 11"/><path d="M14.2 16.5h5.6"/></svg>',
  voice: '<svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="12" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5v3.5m-4 0h8"/></svg>',
  pin: '<svg viewBox="0 0 24 24"><path d="M9.4 3.5h5.2l-.6 5 3 3c.4.4.1 1-.5 1H7.5c-.6 0-.9-.6-.5-1l3-3z"/><path d="M12 12.5v8"/></svg>',
  clipboard: '<svg viewBox="0 0 24 24"><rect x="5" y="4.8" width="14" height="16.4" rx="2.6"/><path d="M9 4.8V4a1.6 1.6 0 0 1 1.6-1.6h2.8A1.6 1.6 0 0 1 15 4v.8"/><path d="M9 10.5h6"/><path d="M9 14h4.5"/></svg>',
  'text-clean': '<svg viewBox="0 0 24 24"><path d="M4 6h16M4 11h11M4 16h8m3-2 5 5m0-5-5 5"/></svg>',
  island: '<svg viewBox="0 0 24 24"><path d="M4 15h16l1 5H3zM12 3v10m-4-4 4 4 4-4"/></svg>',
  shelf: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="15" rx="3"/><path d="M3 13h5l2 3h4l2-3h5M8 5V3h8v2"/></svg>',
  library: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="5" height="16" rx="1"/><rect x="10" y="4" width="5" height="16" rx="1"/><path d="m17 5 4 14M4 8h3m4 0h3"/></svg>',
  settings: '<svg viewBox="0 0 24 24"><path d="m9 3-1 3-3 1 1 3-2 2 2 2-1 3 3 1 1 3h6l1-3 3-1-1-3 2-2-2-2 1-3-3-1-1-3z"/><circle cx="12" cy="12" r="3"/></svg>',
  desktop: '<svg viewBox="0 0 24 24"><rect x="3.5" y="4.5" width="17" height="12" rx="2.2"/><path d="M9.5 20.5h5"/><path d="M12 16.5v4"/></svg>',
  lock: '<svg viewBox="0 0 24 24"><rect x="5" y="10.5" width="14" height="9.5" rx="2.8"/><path d="M8.5 10.5V7.8a3.5 3.5 0 0 1 7 0v2.7"/><path d="M12 14.2v2"/></svg>',
  note: '<svg viewBox="0 0 24 24"><path d="M5 5.8A1.8 1.8 0 0 1 6.8 4h10.4A1.8 1.8 0 0 1 19 5.8v7.2L13.2 19H6.8A1.8 1.8 0 0 1 5 17.2z"/><path d="M18.8 13.4h-3.9a1.7 1.7 0 0 0-1.7 1.7v3.7"/><path d="M8.6 9h6.8"/></svg>',
  recorder: '<svg viewBox="0 0 24 24"><rect x="3" y="6.5" width="13" height="11" rx="2.5"/><path d="m16 10.2 5-3v9.6l-5-3z"/><circle cx="9.5" cy="12" r="2.2"/></svg>',
  'lan-share': '<svg viewBox="0 0 24 24"><rect x="3.5" y="3.5" width="6.5" height="6.5" rx="1.4"/><rect x="14" y="3.5" width="6.5" height="6.5" rx="1.4"/><rect x="3.5" y="14" width="6.5" height="6.5" rx="1.4"/><path d="M14 17.5h6.5m-2.5-2.5 2.5 2.5-2.5 2.5"/></svg>'
};

// Search recipes dispatch through a different action ID from the matching key.
function commandGlyph(entry) {
  if (entry.kind === 'task') return GLYPHS.shelf;
  if (entry.kind === 'content') return entry.contentKind === 'image' ? GLYPHS['edit-image'] : GLYPHS.note;
  const action = String(entry.action || '').replace(/^navigate:/, '');
  if (action === 'recipe:clean-text') return GLYPHS['text-clean'];
  if (action === 'recipe:capture-to-clean-text') return GLYPHS.ocr;
  return Object.hasOwn(GLYPHS, action) ? GLYPHS[action] : BINDING_GLYPHS.app;
}

const PRO_TOOL_IDS = new Set([
  'stepshot', 'lan-share', 'voice'
]);

// 自定义绑定（应用/文件夹/网页/文件）的键帽图标
const BINDING_GLYPHS = {
  app: '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="7" height="7" rx="1.8"/><rect x="13" y="4" width="7" height="7" rx="1.8"/><rect x="4" y="13" width="7" height="7" rx="1.8"/><path d="M16.5 13.5v6M13.5 16.5h6"/></svg>',
  folder: '<svg viewBox="0 0 24 24"><path d="M3.5 7A1.8 1.8 0 0 1 5.3 5.2h4l2 2.3h7.4A1.8 1.8 0 0 1 20.5 9.3v8A1.8 1.8 0 0 1 18.7 19H5.3A1.8 1.8 0 0 1 3.5 17.3z"/></svg>',
  url: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M4 12h16"/><path d="M12 4a12.4 12.4 0 0 1 0 16M12 4a12.4 12.4 0 0 0 0 16"/></svg>',
  file: '<svg viewBox="0 0 24 24"><path d="M6 4.8A1.8 1.8 0 0 1 7.8 3h6L19 8.2v10A1.8 1.8 0 0 1 17.2 20H7.8A1.8 1.8 0 0 1 6 18.2z"/><path d="M13.5 3v5.5H19"/></svg>'
};

BINDING_GLYPHS.recipe=GLYPHS.shelf;
const PLANNED_GLYPH = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="7.5" stroke-dasharray="3 3"/><path d="M12 8.5v4M12 15.2v.6"/></svg>';

let appGestures;
let panelSettingsReady=Promise.resolve();
const state = {
  mode: 'actions',
  compact: false,
  rows: [],
  keys: [],
  count: 0,
  tools: [],
  actions: [],
  query: '',
  commandResults: [],
  commandIndex: 0,
  commandLoading: false,
  commandError: '',
  apps: [],
  appPage: 0,
  appsLoaded: false,
  appsLoading: false,
  appsError: '',
  recentItem: null,
  toastTimer: null,
  composing: false,
  globalEnabled: false,
  altHoldPeek: true,
  conflictCount: 0,
  conflictPreview: [],
  peek: false
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[char]));
}

function toast(message, type = '', copied = false) {
  const el = $('#toast');
  if (window.SuiraUI) {
    state.toastTimer = window.SuiraUI.notify(el,message,{error:type === 'error',copied});
    return;
  }
  el.textContent = message;
  el.className = `toast is-visible ${type === 'error' ? 'is-error' : type}`.trim();
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => { el.className = 'toast'; }, 2000);
}

// IPC 拒绝也要在当前面板给出反馈，不留未处理的 Promise。
function listen(target, type, handler) {
  target.addEventListener(type, (event) => {
    try {
      const result = handler(event);
      if (result?.catch) result.catch((error) => toast(error?.message || '操作失败，请重试', 'error'));
    } catch (error) {
      toast(error?.message || '操作失败，请重试', 'error');
    }
  });
}

/* ---------- 模式 ---------- */

function fitFullscreenKeys(){
  const fit=()=>{if(state.mode!=='actions'||presentation!=='fullscreen')return;const grid=$('#key-grid'),body=$('#panel-body');if(!grid.offsetWidth||!grid.offsetHeight)return;$('#panel').style.setProperty('--keyboard-scale',Math.min((body.clientWidth-16)/grid.offsetWidth,(body.clientHeight-16)/grid.offsetHeight));};
  if (presentation !== 'fullscreen' || state.mode !== 'actions') return;
  fit();requestAnimationFrame(fit);
}
const contextSizeObserver=new ResizeObserver(fitFullscreenKeys);
contextSizeObserver.observe($('#panel-body'));
function adjacentMode(backward = false) {
  const modes = ['actions', 'apps', 'toolbox'];
  return modes[(modes.indexOf(state.mode) + (backward ? 2 : 1)) % modes.length];
}

function setMode(mode) {
  appGestures?.cancel();
  if (mode !== 'apps') appFolder = null;
  if (mode === 'apps' && state.mode !== mode) state.appPage = 0;
  keyMotion?.clear();
  $('#mode-actions')?.setAttribute('aria-pressed', String(mode === 'actions'));
  $('#mode-apps')?.setAttribute('aria-pressed', String(mode === 'apps'));
  state.mode = mode;
  const panel = $('#panel');
  panel.dataset.mode = mode;
  $('#mode-chip').textContent = mode === 'apps' ? '应用' : mode === 'toolbox' ? '工具箱' : '动作';
  $('#toolbox').setAttribute('aria-pressed', String(mode === 'toolbox'));
  $('#toolbox').setAttribute('aria-label', mode === 'toolbox' ? '返回动作面板' : '打开工具箱');

  $('#key-grid').hidden = mode !== 'actions' || Boolean(state.query);
  $('#apps-panel').hidden = mode !== 'apps' || Boolean(state.query);
  $('#toolbox-panel').hidden = mode !== 'toolbox' || Boolean(state.query);
  $('#empty-state').hidden = true;
  $('#command-section').hidden = !state.query;

  // 搜索条在应用面板里负责过滤，在动作面板里只在显式搜索时获得焦点
  const input = $('#search');
  if (mode === 'apps' || state.query) {
    if (mode === 'apps') setSearchExpanded(true);
    input.placeholder = mode === 'apps' ? '搜索应用、拼音或首字母' : '搜索工具、应用、内容';
    input.focus();
  } else {
    input.placeholder = '搜索工具、应用、内容';
    input.blur();
  }
  if (mode === 'apps' && (!state.appsLoaded || state.appsDirty || Date.now() - state.appsLoadedAt > 300000)) {
    state.appsDirty = false;
    loadApps();
  }
  if (mode === 'apps') renderApps();
  if (mode !== 'toolbox') loadAppIcons();
  if (mode === 'toolbox') renderTools();
  fitFullscreenKeys();
}

function switchMode(next, animate = true) {
  const apply = () => {
    if (state.query) resetSearch();
    setMode(next);
    window.SuiraUI?.syncSelections?.();
  };
  if (!animate || next === state.mode || document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) {
    apply();
    return;
  }
  const modes = ['actions','apps','toolbox'];
  const forward = modes.indexOf(next) > modes.indexOf(state.mode);
  document.documentElement.dataset.panelDirection = forward ? 'forward' : 'back';
  if (document.startViewTransition && window.SuiraUI?.transition) {
    window.SuiraUI.transition(apply);
  } else {
    apply();
    $('#panel-body').animate([{ opacity:0, translate:forward ? '12% 0' : '-12% 0' },
      { opacity:1, translate:'0 0' }], {duration:290, easing:'cubic-bezier(.22,.8,.25,1)'});
  }
}

function toggleApps(event) {
  if (event.repeat || event.isComposing) return;
  switchMode(state.mode === 'apps' ? 'actions' : 'apps', event.isTrusted);
}

/* ---------- 动作面板 ---------- */

function renderKeys() {
  keyMotion?.clear();
  const grid = $('#key-grid');
  const rows = new Map();
  for (const key of state.keys) {
    if (state.compact && !['bound','custom'].includes(key.state)) continue;
    if (!rows.has(key.row)) rows.set(key.row, []);
    rows.get(key.row).push(key);
  }
  $('#panel').dataset.compact=String(state.compact);
  grid.setAttribute('aria-label',state.compact?'已绑定的动作':'38 键动作面板');
  const boundKeys = [...rows.values()].flat();
  if (state.compact) {
    const count = boundKeys.length;
    const preferredRows = count <= 7 ? 1 : count <= 14 ? 2 : count <= 24 ? 3 : 4;
    const columns = Math.ceil(count / preferredRows);
    grid.style.setProperty('--compact-columns', String(Math.max(1, columns)));
  }
  grid.innerHTML = state.compact ? boundKeys.map(keyMarkup).join('') : [...rows.keys()].sort((a, b) => a - b).map((rowIndex) => `
    <div class="key-row" data-row="${rowIndex}">
      ${rows.get(rowIndex).map((key) => keyMarkup(key)).join('')}
    </div>
  `).join('');
  if (!rows.size) grid.innerHTML='<p class="compact-empty">尚未绑定动作。点击「显示全部键位」，选择一个空键开始绑定。</p>';
  loadAppIcons();fitFullscreenKeys();
}

function urlSiteVisual(key) {
  const rawTarget = String(key?.customTarget || '').trim();
  const rawLabel = String(key?.label || '').trim();
  let host = '';
  try {
    if (rawTarget) host = new URL(rawTarget.replace(/\{(selection|clipboard|query)\}/gi, 'x')).hostname.replace(/^www\./i, '');
  } catch { /* fallback to label */ }
  const seed = host || rawLabel || 'url';
  const mainPart = host ? (host.split('.')[0] || host) : rawLabel;
  let letter = '';
  if (rawLabel && rawLabel.toLowerCase() !== host.toLowerCase() && !/^https?:\/\//i.test(rawLabel)) {
    letter = Array.from(rawLabel)[0] || '';
  } else if (/^[a-z0-9]{1,2}$/i.test(mainPart)) {
    letter = mainPart.toUpperCase();
  } else {
    letter = (Array.from(mainPart)[0] || 'W').toUpperCase();
  }
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) hash = ((hash * 31) + seed.charCodeAt(i)) >>> 0;
  const tone = hash % 6;
  return `<span class="key-url-monogram" data-tone="${tone}" aria-hidden="true"><span class="key-url-letter">${escapeHtml(letter)}</span><span class="key-url-mark"><svg viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg></span></span>`;
}

function triggerLabel(accelerator) {
  if (accelerator === 'RightCtrl') return '右 Ctrl';
  if (accelerator === 'LeftCtrl') return '左 Ctrl';
  return String(accelerator || '').replace(/CommandOrControl|Control/gi,'Ctrl').replace(/Super/gi,'Win');
}

function keyMarkup(key) {
  const bound = key.state === 'bound';
  const custom = key.state === 'custom';
  const hasConflict = Boolean((bound || custom) && state.globalEnabled && key.shortcutStatus?.ok === false);
  const classes = ['key', bound ? 'is-bound' : custom ? 'is-custom' : key.state === 'unimplemented' ? 'is-unimplemented' : 'is-unbound'];
  if (hasConflict) classes.push('is-conflict');
  let glyph = '';
  if (bound) glyph = window.SuiraToolArt?.render(key.actionId) || GLYPHS[key.actionId] || `<span class="glyph-text">${escapeHtml(key.label.slice(0, 1))}</span>`;
  else if (custom) {
    const kind = key.customType || (key.hint === '执行组合动作' ? 'recipe' : key.hint === '打开网页' ? 'url' : key.hint === '打开文件夹' ? 'folder' : key.hint === '打开应用' ? 'app' : 'file');
    glyph = kind === 'url' ? urlSiteVisual(key) : (window.SuiraToolArt?.render(kind) || BINDING_GLYPHS[kind] || '');
  }
  // 功能名放在键面下，键面只承载图标与直达键。
  const conflictDot = hasConflict ? '<span class="key-conflict-dot" aria-hidden="true"></span>' : '';
  // The slot remains the local keyboard target. Show the configured global
  // trigger when it cannot be inferred from the slot (e.g. a Ctrl tap).
  const globalKey = key.accelerator || '';
  const tap = globalKey === 'RightCtrl' || globalKey === 'LeftCtrl';
  const display = triggerLabel(globalKey);
  const special = state.globalEnabled && !key.shortcutStatus?.localOnly && !key.shortcutStatus?.recording &&
    display && !['Alt+' + key.key, key.key === '-' ? 'Alt+Minus' : key.key === '=' ? 'Alt+Plus' : ''].includes(globalKey);
  const badge = special ? display : key.key;
  const inner = bound || custom
    ? `${conflictDot}<span class="key-glyph">${key.appPath?`<span class="key-app-icon" data-icon-path="${escapeHtml(key.appPath)}">${appIconMarkup(key.appPath,key.previewIcon,key.label)}</span>`:glyph}</span><i class="key-badge${special ? ' key-trigger' : ''}">${escapeHtml(badge)}</i>`
    : key.state === 'unimplemented'
      ? `<span class="key-letter">${escapeHtml(key.key)}</span>`
      : `<span class="key-letter">${escapeHtml(key.key)}</span>`;
  const shortcutHint = !key.accelerator ? `（面板内按 ${key.key}）` : key.shortcutStatus?.recording ? '（全局键录入中）'
    : key.shortcutStatus?.localOnly ? `（面板内按 ${key.key}，全局快捷键未开启）`
      : key.shortcutStatus?.priority ? '（全局 ' + display + ' · 随序优先）'
      : hasConflict ? '（全局 ' + display + ' 不可用，' + (state.altHoldPeek ? '轻点并松开 Alt，再按 ' : '打开面板按 ') + key.key + ' 即可）'
        : `（面板内按 ${key.key}，全局${tap ? '轻点' : '按 '}${display}）`;
  const title = bound ? `${key.label}${key.hint ? `：${key.hint}` : ''}${shortcutHint}`
    : custom ? `${key.label}：${key.hint}${shortcutHint}（右键可改绑）`
    : key.state === 'unimplemented' ? `${key.label}：暂未开放` : '未绑定，点击或右键配置';
  const aria = bound ? `${key.key}：${key.label}${hasConflict ? '（全局键冲突）' : ''}`
    : custom ? `${key.key}：${key.label}${hasConflict ? '（全局键冲突）' : ''}`
    : key.state === 'unimplemented' ? `${key.key}：${key.label}（尚未实现）` : `${key.key}：未绑定`;
  return `<button class="${classes.join(' ')}" type="button" data-key="${escapeHtml(key.key)}" data-action="${escapeHtml(key.actionId)}" data-state="${escapeHtml(key.state)}" aria-label="${escapeHtml(aria + (special ? '，全局快捷键 ' + display : ''))}" data-hint="${escapeHtml(title)}">
    ${bound || custom ? '<span class="key-contact" aria-hidden="true"></span>' : ''}<span class="key-card"><span class="key-face">${inner}<span class="key-reflection" aria-hidden="true"></span></span></span>
    ${bound || custom || key.state === 'unimplemented' ? `<span class="key-name">${key.label === 'Markdown' ? 'Mark<wbr>down' : escapeHtml(key.label)}</span>` : ''}
  </button>`;
}

function renderHotkeyStatusChip() {
  const chip = $('#hotkey-status-chip');
  if (!chip) return;
  chip.hidden = presentation === 'fullscreen' || !state.globalEnabled || !state.conflictCount;
  if (chip.hidden) return;
  chip.classList.add('is-conflict');
  const preview = Array.isArray(state.conflictPreview) ? state.conflictPreview : [];
  const detailLines = preview.map((item) => {
    const accel = triggerLabel(item.accelerator).replace(/\+/g, ' + ');
    const kind = item.scope === 'panel' ? `面板 ${item.key} 键` : '全局热键';
    return `${kind} · ${item.label}${accel ? ` (${accel})` : ''}`;
  });
  chip.textContent = `${state.conflictCount} 处热键冲突`;
  chip.dataset.status = 'conflict';
  chip.title = detailLines.length
    ? `点击查看并调整：\n${detailLines.join('\n')}`
    : '点击查看冲突键位并调整';
}

function keyByChar(char) {
  const target = String(char || '').toUpperCase();
  return state.keys.find((key) => key.key === target) || null;
}

function pressKey(char) {
  if (bindingState.busy || dragState.active) return;
  const key = keyByChar(char);
  if (!key) return;
  const keyEl = $$('.key', $('#key-grid')).find(button => button.dataset.key === key.key);
  if (!reducedMotion.matches) {
    keyMotion?.pulse(keyEl);
    if (keyEl) {
      clearTimeout(keyEl._triggerTimer);
      keyEl.classList.remove('is-key-triggered');
      void keyEl.offsetWidth;
      keyEl.classList.add('is-key-triggered');
      keyEl._triggerTimer = setTimeout(() => keyEl.classList.remove('is-key-triggered'), 160);
    }
  }
  if (key.state === 'bound') {
    runAction(key.actionId);
    return;
  }
  if (key.state === 'custom') {
    runAction(`binding:${key.key}`);
    return;
  }
  if (key.state === 'unimplemented') {
    toast(`「${key.label}」尚未实现，不会假装可用`);
    return;
  }
  // 未绑定的键：直接进入绑定编辑，让「空键」成为自定义入口
  openBindingEditor(key.key);
}

/* ---------- 键位绑定编辑器 ---------- */

const bindingState = { key: '', view: 'categories', busy: false };

function bindingEditorOpen() {
  return !$('#binding-editor').hidden;
}

function openBindingEditor(keyChar) {
  keyMotion?.clear();
  closeMoreMenu(false);
  const key = keyByChar(keyChar);
  if (!key || bindingState.busy || dragState.active) return;
  closeBindingEditor(false);
  bindingState.key = key.key;
  $('#binding-key').textContent = key.key;
  $('#binding-hint').textContent = key.state === 'custom'
    ? `当前：${key.label}（${key.hint}）`
    : key.state === 'bound' ? `当前：${key.label}` : '这个键还没有绑定内容';
  $('#binding-clear').hidden = !['custom', 'bound'].includes(key.state);
  $('.binding-foot').hidden = $('#binding-clear').hidden;
  $('#binding-url-input').value = '';
  window.SuiraUI?.cancelConceal?.($('#binding-editor'));
  $('#binding-editor').hidden = false;
  $('#panel')?.classList.add('is-binding-open');
  renderBindingActions();
  showBindingView('categories');
  window.SuiraUI?.openDialog($('#binding-editor'), {
    surface: $('.binding-card'), trigger: $$('.key').find(button => button.dataset.key === key.key), close: closeBindingEditor
  });
}

function closeBindingEditor(restore = true) {
  const key = bindingState.key;
  const editor = $('#binding-editor');
  editor._dialogCleanup?.(false);
  if (restore && !editor.hidden && window.SuiraUI?.conceal) window.SuiraUI.conceal(editor, { duration: 85 });
  else { window.SuiraUI?.cancelConceal?.(editor); editor.hidden = true; }
  $('#panel')?.classList.remove('is-binding-open');
  bindingState.key = '';
  if (panelDirty) setTimeout(syncPanelKeys, 100);
  bindingAppRevision++;clearTimeout(bindingAppTimer);
  bindingFolderRevision++;clearTimeout(bindingFolderTimer);
  if (restore) $$('.key').find(button => button.dataset.key === key)?.focus({ preventScroll: true });
}

function positionBindingEditor() {
  if (!bindingEditorOpen()) return;
  const trigger = $$('.key').find(button => button.dataset.key === bindingState.key);
  if (!trigger) { closeBindingEditor(false); return; }
  const bounds = trigger.getBoundingClientRect();
  const card = $('.binding-card'), margin = 12, gap = 10;
  const { width, height } = card.getBoundingClientRect();
  // 贴在键帽下方；下方空间不足时向上展开，始终留在窗口内部。
  const below = innerHeight - bounds.bottom - gap;
  const preferredTop = below >= height ? bounds.bottom + gap : bounds.top - height - gap;
  const top = Math.max(margin, Math.min(innerHeight - height - margin, preferredTop));
  const left = Math.max(margin, Math.min(innerWidth - width - margin, bounds.left + bounds.width / 2 - width / 2));
  card.style.left = `${left}px`;
  card.style.top = `${top}px`;
}

function showBindingView(view) {
  bindingState.view = view;
  $('#binding-categories').hidden = view !== 'categories';
  $('#binding-tools-view').hidden = view !== 'tools';
  $('#binding-recipes-view').hidden=view!=='recipes';
  $('#binding-url-row').hidden = view !== 'url';
  $('#binding-apps-view').hidden = view !== 'apps';
  $('#binding-folders-view').hidden = view !== 'folders';
  $('.binding-card').classList.toggle('is-app-picker',view==='apps');
  $('.binding-card').classList.toggle('is-folder-picker',view==='folders');
  $('#binding-back').hidden = view === 'categories';
  $('#binding-title').textContent = { categories: '绑定', tools: '内置工具', recipes:'组合动作', url: '绑定网页', apps:'绑定应用', folders:'绑定文件夹' }[view];
  positionBindingEditor();
  const focus = view === 'apps' ? $('#binding-app-search') : view === 'folders' ? $('#binding-folder-search') : view === 'url' ? $('#binding-url-input') : view === 'tools'
    ? $('#binding-action-list button:not(:disabled)') : $('#binding-app');
  focus?.focus({ preventScroll: true });
  if(view==='apps')refreshBindingApps();else{bindingAppRevision++;clearTimeout(bindingAppTimer);}
  if(view==='folders')refreshBindingFolders(bindingFolderState.dir);else{bindingFolderRevision++;clearTimeout(bindingFolderTimer);}
}

let bindingAppRevision=0,bindingAppTimer,bindingApps=[],bindingAppIndex=0;
let bindingFolderRevision=0,bindingFolderTimer;
const bindingFolderState={dir:'',current:null,parentPath:'',roots:[],folders:[],index:0,total:0,truncated:false,loading:false};

function looksLikeFolderPath(raw){
  const value=String(raw||'').trim().replace(/^["']|["']$/g,'');
  return /^[a-zA-Z]:[\\/]/.test(value)||/^[\\/]{2}/.test(value)||value.startsWith('/');
}

function updateFolderControls(){
  const hasCurrent=Boolean(!bindingFolderState.loading&&bindingFolderState.current?.path);
  const hasParent=Boolean(!bindingFolderState.loading&&bindingFolderState.parentPath);
  const up=$('#binding-folder-up'),bindCurrent=$('#binding-folder-bind-current'),label=$('#binding-folder-path');
  label.textContent=bindingFolderState.current?.name||(bindingFolderState.loading?'正在读取…':'文件夹');
  label.title=bindingFolderState.current?.path||'';
  up.dataset.unavailable=String(!hasParent);
  up.disabled=bindingState.busy||!hasParent;
  bindCurrent.dataset.unavailable=String(!hasCurrent);
  bindCurrent.disabled=bindingState.busy||!hasCurrent;
  bindCurrent.title=hasCurrent?`直接绑定「${bindingFolderState.current.name}」（${bindingFolderState.current.path}）`:'';
}

function navigateBindingFolder(dirPath,{focusSearch=false}={}){
  if(bindingState.busy)return;
  $('#binding-folder-search').value='';
  if(focusSearch)$('#binding-folder-search')?.focus({preventScroll:true});
  bindingFolderRevision++;clearTimeout(bindingFolderTimer);
  Object.assign(bindingFolderState,{dir:dirPath,current:null,parentPath:'',folders:[],index:0,total:0,truncated:false,loading:true});
  updateFolderControls();
  renderBindingFolders();
  refreshBindingFolders(dirPath);
}

function renderBindingFolderRoots(){
  const host=$('#binding-folder-roots');
  const currentKey=String(bindingFolderState.current?.path||'').toLowerCase();
  const focusedKey=document.activeElement?.closest?.('#binding-folder-roots button')?.dataset?.rootKey||'';
  const existing=new Map([...host.querySelectorAll('button[data-root-key]')].map(btn=>[btn.dataset.rootKey,btn]));
  const nextKeys=new Set();
  const ordered=[];
  bindingFolderState.roots.forEach((root,index)=>{
    const key=String(root.path||'').toLowerCase();
    if(!key||nextKeys.has(key))return;
    nextKeys.add(key);
    const active=Boolean(currentKey&&key===currentKey);
    let button=existing.get(key);
    if(!button){
      button=document.createElement('button');
      button.type='button';
      button.className='binding-folder-root';
      button.dataset.rootKey=key;
      listen(button,'click',()=>{
        const entry=bindingFolderState.roots[Number(button.dataset.rootIndex)];
        if(entry)navigateBindingFolder(entry.path,{focusSearch:true});
      });
    }
    button.dataset.rootIndex=String(index);
    button.title=root.path;
    if(button.textContent!==root.label)button.textContent=root.label;
    button.classList.toggle('is-active',active);
    button.disabled=bindingState.busy;
    ordered.push(button);
  });
  for(const [key,btn] of existing){
    if(!nextKeys.has(key))btn.remove();
  }
  ordered.forEach((button,index)=>{
    if(host.children[index]!==button)host.insertBefore(button,host.children[index]||null);
  });
  if(focusedKey){
    const target=ordered.find(btn=>btn.dataset.rootKey===focusedKey);
    if(target&&document.activeElement!==target&&!target.disabled)target.focus({preventScroll:true});
  }
}

function renderBindingFolders(){
  const host=$('#binding-folder-list');
  host.innerHTML=bindingFolderState.folders.map((folder,index)=>`<div class="binding-folder-row ${index===bindingFolderState.index?'is-selected':''}" role="listitem" data-folder-index="${index}">
    <button type="button" class="binding-folder-select" data-folder-bind="${index}" ${index===bindingFolderState.index?'aria-current="true"':''} title="点击直接绑定「${escapeHtml(folder.name)}」（${escapeHtml(folder.path)}）"><span class="binding-folder-icon">${BINDING_GLYPHS.folder}</span><span>${escapeHtml(folder.name)}</span></button>
    <button type="button" class="binding-folder-enter" data-folder-enter="${index}" title="浏览「${escapeHtml(folder.name)}」内的子文件夹" aria-label="浏览 ${escapeHtml(folder.name)} 内的子文件夹">›</button>
  </div>`).join('');
  $$('#binding-folder-list [data-folder-bind]').forEach(button=>listen(button,'click',()=>{
    if(bindingFolderState.loading||bindingState.busy)return;
    const folder=bindingFolderState.folders[Number(button.dataset.folderBind)];
    if(folder)setKeyBinding({type:'folder',target:folder.path,name:folder.name});
  }));
  $$('#binding-folder-list [data-folder-enter]').forEach(button=>listen(button,'click',()=>{
    if(bindingFolderState.loading||bindingState.busy)return;
    const folder=bindingFolderState.folders[Number(button.dataset.folderEnter)];
    if(folder)navigateBindingFolder(folder.path,{focusSearch:true});
  }));
}

async function refreshBindingFolders(dirPath=bindingFolderState.dir){
  const revision=++bindingFolderRevision;
  bindingFolderState.loading=true;
  updateFolderControls();
  const rawQuery=$('#binding-folder-search').value;
  const query=looksLikeFolderPath(rawQuery)?'':rawQuery;
  $('#binding-folder-status').textContent='正在读取文件夹…';
  try{
    const result=await window.suira.panel.listFolders({dirPath,query});
    if(revision!==bindingFolderRevision||!bindingEditorOpen()||bindingState.view!=='folders')return;
    bindingFolderState.loading=false;
    bindingFolderState.roots=Array.isArray(result?.roots)?result.roots:[];
    if(!result?.ok){
      bindingFolderState.current=null;bindingFolderState.parentPath='';
      bindingFolderState.folders=[];bindingFolderState.index=0;bindingFolderState.total=0;bindingFolderState.truncated=false;
      renderBindingFolderRoots();updateFolderControls();renderBindingFolders();
      $('#binding-folder-status').textContent=result?.error||'无法读取这个文件夹，可改用下方系统窗口选择';
      positionBindingEditor();
      return;
    }
    bindingFolderState.dir=result.current?.path||'';
    bindingFolderState.current=result.current||null;
    bindingFolderState.parentPath=result.parentPath||'';
    bindingFolderState.folders=Array.isArray(result.folders)?result.folders:[];
    bindingFolderState.index=0;
    bindingFolderState.total=Number(result.total)||bindingFolderState.folders.length;
    bindingFolderState.truncated=Boolean(result.truncated);
    renderBindingFolderRoots();updateFolderControls();renderBindingFolders();
    if(looksLikeFolderPath(rawQuery)){
      bindingFolderState.folders=[];bindingFolderState.index=0;renderBindingFolders();
      $('#binding-folder-status').textContent='按回车直接绑定输入的文件夹路径';
    }else if(bindingFolderState.folders.length){
      const extra=bindingFolderState.truncated?`（显示前 ${bindingFolderState.folders.length} / 共 ${bindingFolderState.total} 个）`:'';
      $('#binding-folder-status').textContent=`单击文件夹即可直接绑定，点右侧 › 可查看子文件夹${extra}`;
    }else if(query.trim()){
      $('#binding-folder-status').textContent='当前目录没有匹配的文件夹，可点「绑定当前」或改用系统窗口';
    }else{
      $('#binding-folder-status').textContent='此目录没有子文件夹，可直接点上方「绑定当前」';
    }
  }catch(error){
    if(revision!==bindingFolderRevision)return;
    bindingFolderState.loading=false;
    bindingFolderState.folders=[];bindingFolderState.index=0;
    renderBindingFolders();updateFolderControls();
    $('#binding-folder-status').textContent=error?.message||'读取失败，可改用下方系统窗口选择';
  }
  positionBindingEditor();
}

async function bindFolderFromInput(){
  const key=bindingState.key;
  if(!key||bindingState.busy)return;
  const raw=$('#binding-folder-search').value.trim();
  if(looksLikeFolderPath(raw)){
    setBindingBusy(true);
    try{
      const resolved=await window.suira.panel.resolveFolder?.(raw);
      if(!bindingEditorOpen()||bindingState.key!==key)return;
      if(!resolved?.ok){toast(resolved?.error||'请输入有效的本地文件夹路径','error');return;}
      setBindingBusy(false);
      await setKeyBinding({type:'folder',target:resolved.path,name:resolved.name},key);
    }catch(error){
      toast(error?.message||'无法识别该文件夹路径','error');
    }finally{
      setBindingBusy(false);
    }
    return;
  }
  if(bindingFolderState.loading)return;
  const selected=bindingFolderState.folders[bindingFolderState.index];
  if(selected){await setKeyBinding({type:'folder',target:selected.path,name:selected.name},key);}
}
async function refreshBindingApps(refresh=false){
  const revision=++bindingAppRevision,query=$('#binding-app-search').value;
  $('#binding-app-status').textContent='正在查找本机应用…';
  try{
    const apps=await window.suira.apps.search(query,refresh);
    if(revision!==bindingAppRevision||!bindingEditorOpen()||bindingState.view!=='apps')return;
    bindingApps=Array.isArray(apps)?apps:[];bindingAppIndex=0;renderBindingApps();
    $('#binding-app-status').textContent=bindingApps.length?`${bindingApps.length} 个匹配应用`:'没有匹配的应用，可重新扫描或从文件选择';
  }catch(error){if(revision!==bindingAppRevision)return;bindingApps=[];renderBindingApps();$('#binding-app-status').textContent=error?.message||'读取失败，请重新扫描';}
  positionBindingEditor();
}
function renderBindingApps(){
  $('#binding-app-list').innerHTML=bindingApps.map((app,index)=>`<button type="button" class="binding-app-option ${index===bindingAppIndex?'is-selected':''}" role="option" aria-selected="${index===bindingAppIndex}" data-app-index="${index}" title="${escapeHtml(app.name)}"><span class="picker-app-icon" data-icon-path="${escapeHtml(app.filePath)}">${appIconMarkup(app.filePath,'',app.name)}</span><span>${escapeHtml(app.name)}</span></button>`).join('');
  $$('#binding-app-list button').forEach(button=>listen(button,'click',()=>bindIndexedApp(Number(button.dataset.appIndex))));
  loadAppIcons();
}
async function bindIndexedApp(index){const app=bindingApps[index];if(!app)return;await setKeyBinding({type:'app',target:app.filePath,name:app.name});}

function setBindingBusy(busy) {
  if (busy) keyMotion?.clear();
  bindingState.busy = busy;
  $('#binding-editor').setAttribute('aria-busy', String(busy));
  $$('.binding-card button, .binding-card input').forEach(button => {
    button.disabled = busy || button.dataset.current === 'true' || button.dataset.unavailable === 'true';
  });
}

/** 可指派的内置动作按钮（由主进程 panel:state 提供）。 */
function renderBindingActions() {
  const list = $('#binding-action-list');
  const actions = state.actions || [];
  list.innerHTML = actions.map((action) => {
    const home = state.keys.find(key => key.actionId === action.id && key.state === 'bound');
    const current = home?.key === bindingState.key;
    return `<button type="button" data-binding-action="${escapeHtml(action.id)}" data-current="${current}" aria-pressed="${current}" ${current ? 'disabled' : ''} data-hint="${escapeHtml(action.hint || action.label)}">
      <span class="binding-tool-icon" aria-hidden="true" data-action="${escapeHtml(action.id)}">${GLYPHS[action.id] || BINDING_GLYPHS.app}</span>
      <span>${escapeHtml(action.label)}</span><kbd>${escapeHtml(home?.key || '+')}</kbd>
    </button>`;
  }).join('');
  const target = keyByChar(bindingState.key);
  $('#binding-action-help').textContent = ['bound', 'custom'].includes(target?.state)
    ? '已有键位的工具会互换位置，原有绑定会保留'
    : '选中后移到此键，原键位会空出';
  $$('#binding-action-list [data-binding-action]').forEach((button) => {
    listen(button, 'click', async () => {
      await setKeyBinding({ type: 'action', id: button.dataset.bindingAction });
    });
  });
}

function flashKeyBounce(keys) {
  if (reducedMotion.matches) return;
  const list = (Array.isArray(keys) ? keys : [keys]).map(k => String(k || '').toUpperCase()).filter(Boolean);
  list.forEach((keyChar, index) => {
    const el = $$('.key', $('#key-grid')).find(btn => btn.dataset.key === keyChar);
    if (!el) return;
    setTimeout(() => {
      el.classList.remove('is-just-bound');
      void el.offsetWidth;
      el.classList.add('is-just-bound');
      clearTimeout(el._bounceTimer);
      el._bounceTimer = setTimeout(() => el.classList.remove('is-just-bound'), 420);
    }, index * 40);
  });
}

function maybeNudgePoster() {
  try {
    if (localStorage.getItem('suira_poster_nudge_seen')) return;
    const bound = state.keys.filter(k => k.state === 'bound' || k.state === 'custom').length;
    if (bound >= 12) {
      localStorage.setItem('suira_poster_nudge_seen', '1');
      setTimeout(() => toast(`已装填 ${bound} 个键位，点右下角「晒键位」可生成桌搭名片`), 1800);
    }
  } catch { /* ignore storage errors */ }
}

async function setKeyBinding(binding, key = bindingState.key) {
  if (!key || bindingState.busy) return;
  setBindingBusy(true);
  try {
    const result = await window.suira.panel.setBinding({ key, binding });
    if (!result?.ok) { toast(result?.error || '绑定失败', 'error'); return; }
    toast(result.message || '已绑定');
    closeBindingEditor(false);
    await loadState();
    flashKeyBounce(key);
    if (binding?.type !== 'none') maybeNudgePoster();
    $$('.key').find(button => button.dataset.key === key)?.focus({ preventScroll: true });
  } catch (error) {
    toast(error?.message || '绑定失败', 'error');
  } finally {
    setBindingBusy(false);
  }
}

/** 应用/文件夹/文件：弹系统选择窗口后绑定所选路径。 */
async function pickAndBind(type, extraOptions = {}) {
  const key = bindingState.key;
  if (!key || bindingState.busy) return;
  setBindingBusy(true);
  try {
    const picked = await window.suira.panel.pickPath({ type, ...extraOptions });
    if (!picked?.ok) {
      if (picked && picked.error) toast(picked.error, 'error');
      return;
    }
    setBindingBusy(false);
    await setKeyBinding({ type, target: picked.path }, key);
  } catch (error) {
    toast(error?.message || '选择失败', 'error');
  } finally {
    setBindingBusy(false);
  }
}

/* ---------- 左键拖动换位 ---------- */

const dragState = { source: null, active: false, ghost: null, target: '', suppressClickUntil: 0 };

function canDropOn(key) {
  return key && (key.state === 'unbound' && !key.actionId || key.state === 'unimplemented');
}

function beginKeyDrag(event, button) {
  if (event.button !== 0) return;
  // 新的一次按下立即可用；只拦截上一次拖动松手附带的 click。
  dragState.suppressClickUntil = 0;
  if (bindingEditorOpen() || bindingState.busy || dragState.source) return;
  const key = keyByChar(button.dataset.key);
  if (!key || !['bound', 'custom'].includes(key.state)) return;
  const bounds = button.getBoundingClientRect();
  Object.assign(dragState, { source: button, pointerId: event.pointerId, x: event.clientX, y: event.clientY,
    offsetX: event.clientX - bounds.left, offsetY: event.clientY - bounds.top, width: bounds.width, height: bounds.height,
    active: false, target: '' });
}

function updateKeyDrag(event) {
  const drag = dragState;
  if (!drag.source || event.pointerId !== drag.pointerId) return;
  if (!drag.active && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 7) return;
  if (!drag.active) {
    drag.active = true;
    keyMotion?.clear();
    drag.source.setPointerCapture(event.pointerId);
    drag.source.classList.add('is-drag-source');
    $('#panel').classList.add('is-key-dragging');
    drag.ghost = drag.source.cloneNode(true);
    window.SuiraToolArt?.refresh?.(drag.ghost);
    drag.ghost.classList.remove('is-drag-source');
    drag.ghost.classList.add('key-drag-preview');
    drag.ghost.removeAttribute('data-key');
    drag.ghost.removeAttribute('data-hint');
    drag.ghost.removeAttribute('aria-describedby');
    drag.ghost.setAttribute('aria-hidden', 'true');
    drag.ghost.tabIndex = -1;
    drag.ghost.style.width = `${drag.width}px`;
    drag.ghost.style.height = `${drag.height}px`;
    document.body.append(drag.ghost);
    $$('.key', $('#key-grid')).forEach(button => button.classList.toggle('is-drop-target', Boolean(canDropOn(keyByChar(button.dataset.key)))));
    $('#key-drag-status').hidden = false;
  }
  event.preventDefault();
  drag.ghost.style.left = `${event.clientX - drag.offsetX}px`;
  drag.ghost.style.top = `${event.clientY - drag.offsetY}px`;
  const hovered = document.elementFromPoint(event.clientX, event.clientY)?.closest('#key-grid .key');
  const key = keyByChar(hovered?.dataset.key);
  drag.target = canDropOn(key) ? key.key : '';
  $$('.is-drop-over').forEach(button => button.classList.remove('is-drop-over'));
  if (drag.target) hovered.classList.add('is-drop-over');
  drag.ghost.classList.toggle('is-drop-blocked', Boolean(key && !drag.target));
  $('#key-drag-status').textContent = drag.target
    ? `松开移到 ${drag.target} 键，按 ${drag.target} 即可调用`
    : key && key.key !== drag.source.dataset.key ? '这个键已有绑定，请移到空键位' : '拖到空键位，Esc 取消';
}

function cancelKeyDrag() {
  keyMotion?.clear();
  const drag = dragState;
  if (drag.active) drag.suppressClickUntil = performance.now() + 250;
  const source = drag.source, pointerId = drag.pointerId;
  drag.source = null;
  if (panelDirty) queueMicrotask(syncPanelKeys);
  drag.active = false;
  drag.ghost?.remove();
  drag.ghost = null;
  drag.target = '';
  $('#panel').classList.remove('is-key-dragging');
  $('#key-drag-status').hidden = true;
  $$('.is-drag-source, .is-drop-target, .is-drop-over').forEach(button => button.classList.remove('is-drag-source', 'is-drop-target', 'is-drop-over'));
  if (source?.hasPointerCapture(pointerId)) source.releasePointerCapture(pointerId);
}

async function finishKeyDrag(event) {
  const drag = dragState;
  if (!drag.source || event.pointerId !== drag.pointerId) return;
  const fromKey = drag.source.dataset.key, active = drag.active;
  if (active) updateKeyDrag(event);
  const toKey = drag.target;
  cancelKeyDrag();
  if (!active || !toKey) return;
  setBindingBusy(true);
  $('#key-grid').setAttribute('aria-busy', 'true');
  try {
    const result = await window.suira.panel.moveBinding({ fromKey, toKey });
    if (!result?.ok) { toast(result?.error || '键位移动失败', 'error'); return; }
    await loadState();
    flashKeyBounce([toKey, fromKey]);
    $$('.key', $('#key-grid')).find(button => button.dataset.key === toKey)?.focus({ preventScroll: true });
    toast(result.message || `已移到 ${toKey} 键`);
  } catch (error) {
    toast(error?.message || '键位移动失败', 'error');
  } finally {
    setBindingBusy(false);
    $('#key-grid').setAttribute('aria-busy', 'false');
  }
}

/* ---------- 外部拖放即绑定（文件 / 文件夹 / 快捷方式 / 网页链接） ---------- */

const externalDrop = { depth: 0, targetKey: '' };

function hasExternalDropPayload(dataTransfer) {
  if (!dataTransfer) return false;
  const types = Array.from(dataTransfer.types || []);
  return types.includes('Files') || types.includes('text/uri-list') || types.includes('text/plain');
}

function clearExternalDrop() {
  externalDrop.depth = 0;
  externalDrop.targetKey = '';
  $('#panel')?.classList.remove('is-external-dragging');
  $$('.is-ext-drop-over', $('#key-grid')).forEach((el) => el.classList.remove('is-ext-drop-over'));
  if (!dragState.active) {
    const status = $('#key-drag-status');
    if (status) status.hidden = true;
  }
}

function updateExternalDropHover(event) {
  const hovered = event.target?.closest?.('#key-grid .key')
    || document.elementFromPoint(event.clientX, event.clientY)?.closest('#key-grid .key');
  const key = keyByChar(hovered?.dataset.key);
  externalDrop.targetKey = key ? key.key : '';
  $$('.is-ext-drop-over', $('#key-grid')).forEach((el) => el.classList.remove('is-ext-drop-over'));
  if (hovered && key) hovered.classList.add('is-ext-drop-over');
  const status = $('#key-drag-status');
  if (status) {
    status.hidden = false;
    status.textContent = !key
      ? '拖到任意键帽上松手即可快速绑定'
      : key.state === 'unbound'
        ? `松手绑定到 ${key.key} 键，按 ${key.key} 即可直达`
        : `松手替换 ${key.key} 键当前绑定（${key.label || key.key}）`;
  }
}

async function handleExternalKeyDrop(event) {
  event.preventDefault();
  event.stopPropagation();
  const targetKey = externalDrop.targetKey
    || event.target?.closest?.('#key-grid .key')?.dataset.key
    || '';
  const dt = event.dataTransfer;
  const firstFile = dt?.files?.[0] || null;
  const filePath = firstFile && typeof window.suira.panel?.pathForFile === 'function'
    ? window.suira.panel.pathForFile(firstFile)
    : (firstFile?.path || '');
  const text = dt?.getData('text/uri-list') || dt?.getData('text/plain') || '';
  clearExternalDrop();
  if (!targetKey || bindingState.busy || dragState.active) return;
  if (!filePath && !text.trim()) {
    toast('未识别到可绑定的文件、文件夹或网址', 'error');
    return;
  }
  setBindingBusy(true);
  $('#key-grid').setAttribute('aria-busy', 'true');
  try {
    const inspected = await window.suira.panel?.inspectDrop?.({ filePath, text });
    if (!inspected?.ok || !inspected.binding) {
      toast(inspected?.error || '暂不支持绑定拖入的内容', 'error');
      return;
    }
    const saved = await window.suira.panel.setBinding({ key: targetKey, binding: inspected.binding });
    if (!saved?.ok) {
      toast(saved?.error || '键位绑定保存失败', 'error');
      return;
    }
    await loadState();
    flashKeyBounce(targetKey);
    maybeNudgePoster();
    $$('.key', $('#key-grid')).find((button) => button.dataset.key === targetKey)?.focus({ preventScroll: true });
    toast(saved.message || `${targetKey} 键已绑定「${inspected.binding.name}」`);
  } catch (error) {
    toast(error?.message || '拖放绑定失败', 'error');
  } finally {
    setBindingBusy(false);
    $('#key-grid').setAttribute('aria-busy', 'false');
  }
}

function setupExternalKeyDrop() {
  const preventNav = (event) => {
    if (!hasExternalDropPayload(event.dataTransfer)) return;
    event.preventDefault();
  };
  window.addEventListener('dragover', preventNav);
  window.addEventListener('drop', (event) => {
    if (hasExternalDropPayload(event.dataTransfer)) event.preventDefault();
    clearExternalDrop();
  });
  const grid = $('#key-grid');
  if (!grid) return;
  grid.addEventListener('dragenter', (event) => {
    if (dragState.active || bindingState.busy || state.mode !== 'actions' || !hasExternalDropPayload(event.dataTransfer)) return;
    event.preventDefault();
    externalDrop.depth += 1;
    $('#panel')?.classList.add('is-external-dragging');
    updateExternalDropHover(event);
  });
  grid.addEventListener('dragover', (event) => {
    if (dragState.active || bindingState.busy || state.mode !== 'actions' || !hasExternalDropPayload(event.dataTransfer)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    $('#panel')?.classList.add('is-external-dragging');
    updateExternalDropHover(event);
  });
  grid.addEventListener('dragleave', (event) => {
    if (!externalDrop.depth) return;
    externalDrop.depth = Math.max(0, externalDrop.depth - 1);
    if (externalDrop.depth === 0 && !grid.contains(event.relatedTarget)) clearExternalDrop();
  });
  grid.addEventListener('drop', (event) => {
    if (dragState.active || state.mode !== 'actions' || !hasExternalDropPayload(event.dataTransfer)) return;
    handleExternalKeyDrop(event);
  });
}

/* ---------- 应用面板 ---------- */

async function loadApps() {
  if (state.appsLoading) return;
  state.appsLoading = true;
  state.appsError = '';
  renderApps();
  try {
    await layoutWrites;
    const [apps, layout] = await Promise.all([window.suira.apps.list(), window.suira.apps.layout?.()]);
    appFolder = null;
    restoreLayout(Array.isArray(apps) ? apps : [], Array.isArray(layout) ? layout : []);
    state.appsLoaded = true;
    state.appsLoadedAt = Date.now();
  } catch (error) {
    state.apps = [];
    state.appsLoaded = false;
    state.appsError = error?.message || '无法读取应用列表';
  } finally {
    state.appsLoading = false;
    renderApps();
    loadAppIcons();
  }
}

/** 当前页图标按需补齐：先出名称，再补图标，避免整页等待。 */
const iconJobs=new Map();
const appIconCache=new Map();
let iconWorkers=0, iconPumpTimer=0;
function appMonogram(name, filePath = '') {
  const base = String(name || '').trim() || String(filePath || '').replace(/\\/g, '/').split('/').pop().replace(/\.(lnk|exe|url)$/i, '').trim();
  if (!base) return '应';
  if (/[\u4e00-\u9fff]/.test(base[0])) return base[0];
  const words = base.split(/[\s._-]+/).filter(Boolean);
  if (words.length >= 2 && /[A-Za-z0-9]/.test(words[0][0]) && /[A-Za-z0-9]/.test(words[1][0])) {
    return (words[0][0] + words[1][0]).toUpperCase();
  }
  return base.slice(0, 2).toUpperCase();
}
function appToneIndex(label) {
  const value = String(label || '');
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
  return hash % 6;
}
function appIconMarkup(filePath, icon = '', name = '') {
  const image = appIconCache.get(filePath) || icon;
  if (image) return `<img src="${escapeHtml(image)}" alt="" decoding="${state.mode === 'actions' ? 'sync' : 'async'}">`;
  const mono = appMonogram(name, filePath);
  const tone = appToneIndex(name || filePath);
  return `<span class="app-monogram" data-tone="${tone}" aria-hidden="true">${escapeHtml(mono)}</span>`;
}
function pumpIcons() {
  while(iconWorkers<2&&iconJobs.size) {
    const start=state.appPage*appPageSize(),apps=filteredApps();
    const visible=new Set(iconEntries(apps.slice(start,start+appPageSize())).map(a=>a.filePath));
    const queued=Array.from(iconJobs).filter(([,job])=>!job.running).sort((a,b)=>Number(visible.has(b[0]))-Number(visible.has(a[0]))).slice(0,6);
    if(!queued.length)return;
    queued.forEach(([,job])=>job.running=true);iconWorkers++;
    window.suira.apps.icons(queued.map(([p])=>p)).then(async icons=>{
      const missing = queued.filter(([p]) => !icons?.[p] && state.keys.some(k => k.appPath === p));
      // A binding may point to an obsolete shortcut after an app update.
      // Resolve only an exact, unique name in the local index. Never retarget a launch.
      const recovered = new Map();
      if (missing.length) {
        const apps = await window.suira.apps.list?.().catch(() => []);
        const indexed = Array.isArray(apps) ? apps : [];
        const alternatives = new Map();
        for (const [p] of missing) {
          const label = state.keys.find(k => k.appPath === p)?.label;
          const matches = indexed.filter(a => a.name === label && a.filePath && a.filePath !== p);
          if (matches.length === 1) alternatives.set(p, matches[0].filePath);
        }
        if (alternatives.size) {
          const extra = await window.suira.apps.icons([...alternatives.values()]).catch(() => ({}));
          for (const [p, path] of alternatives) recovered.set(p, extra?.[path]);
        }
      }
      for(const [p] of queued) {
        const data=icons?.[p] || recovered.get(p);
        if(!data)continue;
        appIconCache.set(p,data);
        // 原地补图标，不重建整页或抢走键盘焦点。
        for(const slot of $$('[data-icon-path]'))if(slot.dataset.iconPath===p){
          const image=new Image();image.src=data;image.alt='';image.decoding='async';slot.replaceChildren(image);
        }
      }
    }).catch(()=>{}).finally(()=>{
      queued.forEach(([p])=>iconJobs.delete(p));iconWorkers--;pumpIcons();
    });
  }
}
async function loadAppIcons() {
  const apps=filteredApps(),start=state.appPage*appPageSize();
  // 当前页优先；前后一页在后台预取，用户翻页时可直接使用。
  const nearby=state.mode==='apps'&&!state.query?iconEntries(apps.slice(Math.max(0,start-appPageSize()),start+appPageSize()*2)):[];
  // A reused action grid may still be hidden during preparation. Its bindings
  // are authoritative even before layout, so they cannot fall out of the queue.
  if (state.mode === 'actions' && !state.query) {
    for (const key of state.keys) if (key.appPath) nearby.push({filePath:key.appPath});
  }
  for(const slot of $$('[data-icon-path]'))if(slot.getClientRects().length)nearby.push({filePath:slot.dataset.iconPath});
  const wanted=new Set(nearby.map(a=>a.filePath));
  for(const [p,job] of iconJobs)if(!job.running&&!wanted.has(p))iconJobs.delete(p);
  for(const app of nearby)if(!app.icon&&!appIconCache.has(app.filePath)&&!iconJobs.has(app.filePath))iconJobs.set(app.filePath,{running:false});
  clearTimeout(iconPumpTimer);iconPumpTimer=setTimeout(pumpIcons,0);
}

const APP_LAUNCH_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '-', '='];
let appFolder = null;
let layoutWrites = Promise.resolve();
let directApps = false;
function appGridShape() {
  const cols = Math.max(3, Math.min(7, Math.floor(innerWidth / 125)));
  const rows = Math.max(2, Math.min(5, Math.floor((innerHeight - 96) / 98)));
  if (!appFolder) return { cols, rows };
  const count = appFolder.children.length;
  const folderCols = Math.min(count, cols, 5);
  return { cols: folderCols, rows: Math.min(rows, Math.ceil(count / folderCols)) };
}
function appPageSize() {
  const { cols, rows } = appGridShape();
  return cols * rows;
}
function filteredApps() { return appFolder?.children || state.apps; }
function iconEntries(apps) { return apps.flatMap(app => app.children?.slice(0, 4) || app); }
function currentPageApps(page = state.appPage) {
  const size = appPageSize();
  return filteredApps().slice(page * size, (page + 1) * size);
}
function layoutSnapshot() {
  return state.apps.map(app => app.children
    ? { name: app.name, paths: app.children.map(child => child.filePath) }
    : app.filePath);
}
function saveLayout() {
  if (!window.suira.apps.saveLayout || !state.apps.length) return;
  const layout = layoutSnapshot();
  layoutWrites = layoutWrites.then(async () => {
    const result = await window.suira.apps.saveLayout(layout);
    if (!result?.ok) throw Error(result?.error || '应用布局未保存');
    try {
      localStorage.removeItem('suira.pinnedApps');
      localStorage.removeItem('suira.appUsage');
    } catch {}
  }).catch(error => {
    state.appsDirty = true;
    toast(error.message || '应用布局未保存', 'error');
  });
}
function restoreLayout(apps, layout) {
  // Folders and old pins stay intact. Reorder the saved flat shortcuts just once.
  const remaining = new Map(apps.map(app => [app.filePath.toLowerCase(), app]));
  const ordered = [];
  const take = path => {
    const key = String(path).toLowerCase(), app = remaining.get(key);
    remaining.delete(key);
    return app;
  };
  let entries = layout;
  if (!entries.length) {
    try {
      const pins = JSON.parse(localStorage.getItem('suira.pinnedApps') || '[]');
      if (Array.isArray(pins)) entries = pins.slice(0, 12);
    } catch {}
  }
  for (const entry of entries) {
    if (Array.isArray(entry?.paths)) {
      const children = entry.paths.map(take).filter(Boolean);
      if (children.length > 1) ordered.push({ name: entry.name, children });
      else if (children.length) ordered.push(children[0]);
    } else {
      const app = take(entry);
      if (app) ordered.push(app);
    }
  }
  const migrate = apps.some(app => app.demoteOnce);
  state.apps = layout.length ? mergeLauncherApps(ordered, [...remaining.values()]) : ordered.concat([...remaining.values()]);
  if (migrate || JSON.stringify(layoutSnapshot()) !== JSON.stringify(layout)) saveLayout();
}
function appTile(app, index) {
  const key = APP_LAUNCH_KEYS[index] || '';
  const image = item => `<span class="app-icon" data-icon-path="${escapeHtml(item.filePath)}">${appIconMarkup(item.filePath, item.icon, item.name)}</span>`;
  const icon = app.children
    ? `<span class="app-icon folder-icon">${app.children.slice(0, 4).map(image).join('')}</span>`
    : image(app);
  const hint = appFolder ? '右键移出文件夹' : app.children ? '打开文件夹' : '拖到图标上建文件夹，拖到两侧排序，右键移至首位';
  return `<button class="app-item" type="button" data-slot="${index}" data-path="${escapeHtml(app.filePath || '')}"
    aria-label="${escapeHtml(app.name)}${app.children ? '，文件夹' : ''}" title="${escapeHtml(app.name)} · ${hint}">
    <span class="app-launch-number" aria-hidden="true">${key}</span>${icon}
    <span class="app-name">${escapeHtml(app.name)}</span></button>`;
}
function renderApps() {
  if (state.mode !== 'apps' || state.query) return;
  const grid = $('#apps-grid'), apps = filteredApps();
  const { cols, rows } = appGridShape();
  const pageCount = Math.max(1, Math.ceil(apps.length / appPageSize()));
  state.appPage = Math.max(0, Math.min(state.appPage, pageCount - 1));
  const viewport = $('#apps-viewport');
  viewport.style.setProperty('--cols', cols);
  viewport.style.setProperty('--rows', rows);
  viewport.hidden = !apps.length;
  $('#app-folder-bar').hidden = !appFolder;
  $('#apps-panel').classList.toggle('in-folder', Boolean(appFolder));
  $('#apps-panel').style.setProperty('--folder-cols', cols);
  $('#apps-panel').style.setProperty('--folder-rows', rows);
  if (appFolder && document.activeElement !== $('#app-folder-name')) $('#app-folder-name').value = appFolder.name;
  $('#empty-state').hidden = Boolean(apps.length);
  $('#empty-title').textContent = state.appsLoading ? '正在读取应用' : state.appsError ? '应用读取失败' : '没有找到应用';
  $('#empty-description').textContent = state.appsLoading ? '正在扫描开始菜单…' : state.appsError || '开始菜单中暂时没有应用，可以重新扫描。';
  $('#apps-retry').hidden = state.appsLoading;
  grid.innerHTML = currentPageApps().map(appTile).join('');
  $('.apps-foot').hidden = pageCount <= 1;
  $('#apps-dots').innerHTML = Array.from({length:pageCount}, (_,index) =>
    `<button type="button" aria-label="第 ${index + 1} 页" ${index === state.appPage ? 'aria-current="page"' : ''} data-page="${index}"></button>`).join('');
  $('#apps-pager').textContent = `第 ${state.appPage + 1} / ${pageCount} 页`;
  $('#apps-prev').disabled = state.appPage <= 0;
  $('#apps-next').disabled = state.appPage >= pageCount - 1;
}
function enterFolder(folder) {
  appFolder = folder;
  state.appPage = 0;
  renderApps();
  loadAppIcons();
  focusSearch();
}
function leaveFolder() {
  if (!appFolder) return;
  state.appPage = Math.floor(state.apps.indexOf(appFolder) / appPageSize());
  appFolder = null;
  renderApps();
  loadAppIcons();
  focusSearch();
}
function activateApp(app) {
  if (app.children) enterFolder(app);
  else openApp(app.filePath);
}
function rearrangeApp(item, target, action) {
  const list = filteredApps();
  if (!list.includes(item) || item === target || (target && !list.includes(target))) return;
  if (action === 'extract' && appFolder) {
    const index = state.apps.indexOf(appFolder);
    list.splice(list.indexOf(item), 1);
    state.apps.splice(index + 1, 0, item);
    if (list.length === 1) state.apps[index] = list[0];
    appFolder = null;
    state.appPage = Math.floor((index + 1) / appPageSize());
  } else {
    list.splice(list.indexOf(item), 1);
    const at = target ? list.indexOf(target) : list.length;
    if (action === 'merge' && target && !item.children && !appFolder) {
      if (target.children) target.children.push(item);
      else list[at] = { name: '新建文件夹', children: [target, item] };
    } else {
      // Removing an earlier item shifts the target page. Keep the moved icon
      // on the page the user dropped it on, even at either outermost slot.
      const start = state.appPage * appPageSize();
      const index = Math.min(start + appPageSize() - 1, Math.max(start, at + Number(action === 'after')));
      list.splice(index, 0, item);
    }
  }
  saveLayout();
  renderApps();
  loadAppIcons();
  focusSearch();
}
async function openApp(filePath) {
  if (!filePath) return;
  try {
    const result = await window.suira.quick.openApp(filePath);
    if (!result?.ok) { toast(result?.error || '无法启动该应用', 'error'); return; }
    await window.suira.quick.hide();
  } catch (error) {
    toast(error?.message || '无法启动该应用', 'error');
  }
}

/* ---------- 工具箱 ---------- */

function renderTools() {
  const isPro = document.documentElement.dataset.licensePlan === 'pro';
  $('#tool-grid').innerHTML = state.tools.map((tool) => `
    <button class="tool-item ${tool.implemented ? '' : 'is-todo'}" type="button" data-id="${escapeHtml(tool.id)}" ${tool.implemented ? '' : 'aria-disabled="true"'}>
      <span class="tool-mark" data-tool="${escapeHtml(tool.id)}">${window.SuiraToolArt?.render(tool.id)||GLYPHS[tool.id]||BINDING_GLYPHS.app}</span>
      <span class="tool-copy"><b>${escapeHtml(tool.label)}${PRO_TOOL_IDS.has(tool.id) && !isPro ? '<span class="tool-pro-badge" aria-label="每日有免费额度，Pro 不限次数" title="每日有免费额度，Pro 不限次数">Pro</span>' : ''}</b><small>${escapeHtml(tool.implemented ? tool.hint : '尚未实现')}</small></span>
    </button>
  `).join('');
  $$('.tool-item').forEach((button) => {
    listen(button, 'click', async () => {
      const tool = state.tools.find((entry) => entry.id === button.dataset.id);
      if (!tool) return;
      if (!tool.implemented) { toast(`「${tool.label}」尚未实现`); return; }
      // 浮引岛是浮层，不是主窗口页面：显示/收起后回到原来的工作面
      if (tool.toggleIsland) {
        window.SuiraUI?.deliverPulse?.(button, { direction: 'up' });
        const result = await window.suira.island.toggle();
        if (result && result.ok === false) { toast(result.error || '浮引岛不可用', 'error'); return; }
        window.suira.quick.hide();
        return;
      }
      if (tool.open) { window.suira.quick.showMain(tool.open); return; }
      runAction(tool.id);
    });
  });
}

window.addEventListener('suira:license-updated', () => {
  if (state.mode === 'toolbox') renderTools();
});

/* ---------- 搜索 ---------- */

let commandTimer = null;
let commandRevision = 0;

function cancelCommands() {
  clearTimeout(commandTimer);
  commandRevision += 1;
  state.commandLoading = false;
  state.pendingLaunch = false;
  state.commandError = '';
}

function syncSearchState() {
  const active = Boolean(state.query);
  $('#panel').classList.toggle('is-searching', active);
  $('#search-clear').hidden = !active;
  $('#search').setAttribute('aria-expanded', String(active));
  $('#search').removeAttribute('aria-activedescendant');
  $('#command-list').replaceChildren();
}

function resetSearch() {
  cancelCommands();
  state.query = '';
  state.commandResults = [];
  $('#search').value = '';
  syncSearchState();
}

function clearSearch() {
  resetSearch();
  setMode(state.mode === 'apps' ? 'apps' : 'actions');
}

function updateSearch(value) {
  keyMotion?.clear();
  cancelCommands();
  appGestures?.cancel();
  state.query = value.trim();
  state.commandIndex = 0;
  state.commandResults = [];
  syncSearchState();
  if (!state.query) {
    state.commandResults = [];
    $('#key-grid').hidden = state.mode !== 'actions';
    $('#apps-panel').hidden = state.mode !== 'apps';
    $('#command-section').hidden = true;
    $('#toolbox-panel').hidden = state.mode !== 'toolbox';
    if (state.mode === 'apps' && state.appsDirty) {
      state.appsDirty = false;
      loadApps();
    }
    renderApps();
    return;
  }
  $('#key-grid').hidden = true;
  $('#apps-panel').hidden = true;
  $('#empty-state').hidden = true;
  $('#toolbox-panel').hidden = true;
  $('#command-section').hidden = false;
  state.commandLoading = true;
  renderCommands();
  commandTimer = setTimeout(refreshCommands, state.mode === 'apps' ? 30 : 55);
}

async function refreshCommands() {
  const revision = commandRevision;
  const query = state.query;
  if (!query) return;
  try {
    const results = await window.suira.search.query(query,{scope:state.mode==='apps'?'apps':'all'});
    if (revision !== commandRevision) return;
    state.commandResults = Array.isArray(results) ? results.slice(0, state.mode === 'apps' ? 40 : 20) : [];
  } catch (error) {
    if (revision !== commandRevision) return;
    state.commandResults = [];
    state.commandError = error?.message || '请稍后重试';
  }
  state.commandLoading = false;
  renderCommands();
  const launch = state.pendingLaunch;
  state.pendingLaunch = false;
  if (launch && !state.composing && document.hasFocus() && document.activeElement === $('#search') &&
      state.mode === 'apps' && state.commandResults[0]?.kind === 'app') {
    await runCommand(0);
  }
}

function highlightQuery(text, query) {
  if (window.SuiraCommandDrawer?.highlightMatch) {
    return window.SuiraCommandDrawer.highlightMatch(text, query);
  }
  const raw = String(text || '');
  const q = String(query || '').trim().toLowerCase();
  if (!q) return escapeHtml(raw);
  const idx = raw.toLowerCase().indexOf(q);
  if (idx >= 0) {
    return `${escapeHtml(raw.slice(0, idx))}<mark class="cmd-hit">${escapeHtml(raw.slice(idx, idx + q.length))}</mark>${escapeHtml(raw.slice(idx + q.length))}`;
  }
  return escapeHtml(raw);
}

function renderCommands() {
  const list = $('#command-list');
  const results = state.commandResults;
  const apps = state.mode === 'apps';
  $('#command-heading').textContent = results.length ? results.length + (apps ? ' 项匹配' : ' 项结果') : '搜索结果';
  if (!results.length) {
    list.innerHTML = `<div class="command-empty" role="status">${state.commandLoading ? '正在搜索…' : state.commandError ? `搜索失败：${escapeHtml(state.commandError)}` : apps ? '没有找到应用，试试拼音或首字母' : '没有找到匹配项，试试其他关键词'}</div>`;
    return;
  }
  list.innerHTML = results.map((entry, index) => {
    const appPath=entry.kind==='app'?(entry.appPath||String(entry.id).replace(/^app:/,'')):'';
    const glyph=appPath?appIconMarkup(appPath,'',entry.title):commandGlyph(entry);
    return `<button id="result-${index}" class="command-item ${index === state.commandIndex ? 'is-selected' : ''}" type="button" role="option" tabindex="-1" title="${escapeHtml(entry.title)}" aria-selected="${index===state.commandIndex}" data-index="${index}" data-kind="${escapeHtml(entry.kind)}" data-id="${escapeHtml(entry.id)}">
      <span class="command-icon" aria-hidden="true" ${appPath?`data-icon-path="${escapeHtml(appPath)}"`:''}>${glyph}</span>
      <span class="command-copy"><b>${highlightQuery(entry.title, state.query)}</b><small>${escapeHtml(entry.subtitle || '')}</small></span>
      <span class="command-type">${({app:'应用',command:'工具',task:'任务',content:'内容'})[entry.kind]||'内容'}</span>${index < 9 ? `<kbd class="command-hotkey" aria-hidden="true">Alt+${index + 1}</kbd>` : ''}<kbd class="command-enter">↵</kbd>
    </button>`;
  }).join('');
  $$('.command-item', list).forEach((button) => {
    listen(button, 'click', () => runCommand(Number(button.dataset.index)));
  });
  list.scrollTop = 0;
  $('#search').setAttribute('aria-activedescendant', 'result-' + state.commandIndex);
  loadAppIcons();
}

function moveResult(event) {
  const vertical = event.key === 'ArrowDown' || event.key === 'ArrowUp';
  if (!vertical && (state.mode !== 'apps' || !['ArrowLeft','ArrowRight'].includes(event.key))) return false;
  if (!state.commandResults.length || event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return false;
  event.preventDefault();
  const items = $$('#command-list .command-item');
  const wrap = vertical && state.mode === 'apps' ? items.findIndex(item => item.offsetTop !== items[0].offsetTop) : -1;
  const step = Math.max(1, wrap);
  const delta = ['ArrowDown','ArrowRight'].includes(event.key) ? step : -step;
  const index = Math.max(0, Math.min(items.length - 1, state.commandIndex + delta));
  const previous = items[state.commandIndex], next = items[index];
  if (!next || next === previous) return true;
  previous.classList.remove('is-selected');
  previous.setAttribute('aria-selected', 'false');
  state.commandIndex = index;
  next.classList.add('is-selected');
  next.setAttribute('aria-selected', 'true');
  $('#search').setAttribute('aria-activedescendant', next.id);
  next.scrollIntoView({block:'nearest'});
  return true;
}

async function runCommand(index) {
  const entry = state.commandResults[index];
  if (!entry) return;
  const kind = entry.kind;
  if (kind === 'app') {
    // 主进程返回的应用候选把快捷方式路径放在 appPath；id 只是 'app:'+path 的展示键。
    // 之前直接拿 id 去壳，遇到没有 appPath 的候选会拼出错误路径。
    const target = entry.appPath || String(entry.id || '').replace(/^app:/, '');
    await openApp(target);
    return;
  }
  if (kind === 'task') {
    if (entry.hasSnapshot && entry.taskId && window.suira.tasks?.restoreContext) {
      const res = await window.suira.tasks.restoreContext(entry.taskId, { openReferences: false });
      if (res?.ok) { toast(`已恢复「${entry.title}」的工作现场`); window.suira.quick.hide(); }
      else toast(res?.error || '恢复现场失败', 'error');
      return;
    }
    if (entry.taskId && await window.suira.search.openResult('task:' + entry.taskId)) window.suira.quick.hide();
    else toast('任务已移除，请重新搜索','error');
    return;
  }
  if (kind === 'content') {
    if (await window.suira.search.openResult('content:'+entry.itemId)) window.suira.quick.hide();
    else toast('内容已移除，请重新搜索','error');
    return;
  }
  const action = String(entry.action || '');
  if (/^(note|document):/.test(action)) {
    if (await window.suira.search.openResult(action)) window.suira.quick.hide();
    else toast('内容已移除，请刷新搜索结果','error');
    return;
  }
  if(action==='search-error'){toast(entry.title,'error');return;}
  if(action==='search-execute'){const result=await window.suira.search.execute(entry.query);if(!result?.ok)throw Error(result?.error||'命令执行失败');if(result.message)toast(result.message,'',result.copied===true);return;}
  if (action === 'capture') { runAction('capture'); return; }
  if (action === 'quick') { clearSearch(); return; }
  if (action === 'note') { runAction('note'); return; }
  if (action === 'edit-image') { runAction('edit-image'); return; }
  if (action === 'long-capture') { runAction('long-capture'); return; }
  if (action === 'stepshot') { runAction('stepshot'); return; }
  if (action.startsWith('task-restore:')) {
    const taskId = action.slice('task-restore:'.length);
    const res = await window.suira.tasks?.restoreContext?.(taskId, { openReferences: false });
    if (res?.ok) { toast('工作现场已恢复'); window.suira.quick.hide(); }
    else toast(res?.error || '恢复现场失败', 'error');
    return;
  }
  if (action.startsWith('navigate:')) { window.suira.quick.showMain(action.slice('navigate:'.length)); return; }
  if (action.startsWith('recipe:')) {
    // 配方需要一条具体内容作为输入：用最近内容，没有就直接说明白，
    // 不再拿空 itemId 去调主进程换回一句「内容不存在」。
    const item = currentContext||state.recentItem;
    if (!item) { toast('还没有内容可以整理，先截一张图或复制一段文字'); return; }
    const result = await window.suira.recipes.run({
      itemId: item.id,item:item.id?undefined:item,
      recipeId: action.slice('recipe:'.length),
      commit: false
    });
    if (!result?.ok) { toast(result?.error || '执行失败', 'error'); return; }
    const marks = (result.steps || []).map((step) => (step.ok ? '✓' : '✕')).join('');
    toast(`处理完成 ${marks}`);
    if(result.output)window.SuiraRelay?.showResult(result.output);
    await loadRecent();
    return;
  }
}

/* ---------- 执行动作 ---------- */

async function runAction(actionId, options) {
  if (!actionId) return;
  try {
    const result = await window.suira.panel.run(actionId, options);
    await handleActionResult(result);
  } catch (error) {
    toast(error.message || '动作执行失败', 'error');
  }
}

async function handleActionResult(result) {
    if (!result) return;
    if (window.suiraShowProBlock?.(result)) return;
    if (result.quicklinkQuery) { showQuicklinkQuery(result.quicklinkQuery); return; }
    if(result.output)window.SuiraRelay?.showResult(result.output);
    if (result.ocr) { showOcr(result.ocr.text || '', result.ocr.itemId || ''); return; }
    if (result.translate) { await showTranslate(result.translate); return; }
    if (result.openClipboardBar) { await openClipboardBar(); return; }
    if (result.message) toast(result.message, result.ok ? '' : 'error');
    else if (result.error) toast(result.error, 'error');
    // 动作结果在主窗口某页里（内容库 / 任务）：带用户过去看，
    // 而不是让结果留在看不见的地方
    if (result.openPage) {
      window.suira.quick.showMain(result.openPage);
      return;
    }
    if (result.closePanel) window.suira.quick.hide();
}

const quicklinkDialog = $('#quicklink-dialog');
let pendingQuicklink;
function showQuicklinkQuery(link) {
  pendingQuicklink = link;
  $('#quicklink-title').textContent = link.name || '查询词';
  $('#quicklink-query').value = '';
  if (!quicklinkDialog.open) quicklinkDialog.showModal();
  $('#quicklink-query').focus();
}
$('#quicklink-cancel').addEventListener('click', () => quicklinkDialog.close());
$('#quicklink-form').addEventListener('submit', event => {
  event.preventDefault();
  const query = $('#quicklink-query').value.trim(), link = pendingQuicklink;
  if (!query || !link) return;
  quicklinkDialog.close();
  runAction(`binding:${link.key}`, { query, quicklinkTarget: link.target });
});
quicklinkDialog.addEventListener('close', () => { pendingQuicklink = null; $('#quicklink-query').value = ''; });

window.suira.panel.onResult?.(result=>handleActionResult(result).catch(error=>toast(error.message||'动作执行失败','error')));

function showOcr(text, itemId) {
  closeTranslate();
  const panel = $('#ocr-panel');
  panel.hidden = false;
  $('#ocr-text').value = text || '';
  $('#ocr-text').placeholder = text ? '' : '没有识别到文字，换一张更清晰的图片试试';
  panel.dataset.itemId = itemId;
  $('#ocr-text').focus();
}

function closeOcr() {
  $('#ocr-panel').hidden = true;
  delete $('#ocr-panel').dataset.itemId;
}

async function openClipboardBar() {
  try {
    // Let showClipboardBar capture quickInvocationTarget before hiding quickWindow.
    const result=await window.suira.clipboardBar.show();
    if(result?.ok===false)throw new Error(result.error||'剪贴板横栏打开失败');
  } catch(error) {
    await window.suira.quick.show();
    throw error;
  }
}

/* ---------- 翻译结果 ---------- */

let translateRevision = 0;

/** 目标语言下拉只在第一次打开时填充，之后复用。 */
async function fillTranslateTargets(selected) {
  const select = $('#translate-target');
  if (!select || select.dataset.filled === 'true') {
    if (select && selected) select.value = selected;
    return;
  }
  try {
    const status = await window.suira.translate.status();
    const targets = status?.targets || [];
    if (!targets.length) return;
    select.innerHTML = targets
      .map((entry) => `<option value="${escapeHtml(entry.code)}">${escapeHtml(entry.label)}</option>`)
      .join('');
    select.dataset.filled = 'true';
    if (selected) select.value = selected;
    else if (status?.target) select.value = status.target;
  } catch {
    /* 状态读不到时保留下拉为空，用户仍能看到译文 */
  }
}

async function showTranslate(payload) {
  translateRevision += 1;
  const panel = $('#translate-panel');
  if (!panel) return;
  panel.hidden = false;
  closeOcr();
  const source = String(payload?.source || '');
  const text = String(payload?.text || '');
  $('#translate-source').textContent = source || '（没有原文）';
  $('#translate-text').value = text;
  $('#translate-text').placeholder = text ? '' : '译文会显示在这里';
  panel.dataset.sourceText = source;
  panel.dataset.itemId = payload?.itemId || '';
  // 原文就是图片时才有「查看原图」，纯文字内容没有可看的图
  $('#translate-original').hidden = !payload?.hasImage;
  $('#translate-text').focus();
  await fillTranslateTargets(payload?.to || '');
  if (!text) toast('没有拿到译文，换个引擎或稍后重试', 'error');
}

function closeTranslate() {
  translateRevision += 1;
  const panel = $('#translate-panel');
  if (!panel) return;
  panel.hidden = true;
  delete panel.dataset.sourceText;
  delete panel.dataset.itemId;
}

/* ---------- 命令配方使用的最近内容 ---------- */

let contextTimer,contextRevision=0,selectionContext=null,derivedContext=null,contextEnabled=true,currentContext=null;
function positionRecentContext(){
  const popup=$('#recent-context');if(!popup.matches(':popover-open'))return;
  const anchor=$('#recent-context-trigger').getBoundingClientRect(),box=popup.getBoundingClientRect();
  popup.style.left=Math.max(16,Math.min(innerWidth-box.width-16,anchor.right-box.width))+'px';
  popup.style.top=(anchor.bottom+8)+'px';popup.style.maxHeight=Math.max(80,innerHeight-anchor.bottom-24)+'px';
}
function closeRecentContext(restore=false){
  const popup=$('#recent-context');popup.querySelector('.action-strip-more')?.removeAttribute('open');
  if(popup.matches(':popover-open'))popup.hidePopover();
  $('#recent-context-trigger').setAttribute('aria-expanded','false');
  if(restore&&!$('#recent-context-trigger').hidden)$('#recent-context-trigger').focus();
}
function openRecentContext(){
  if(!currentContext)return;
  closeMoreMenu(false);$('#recent-context').showPopover();
  $('#recent-context-trigger').setAttribute('aria-expanded','true');positionRecentContext();
}
$('#recent-context-trigger').addEventListener('click',()=>{if($('#recent-context').matches(':popover-open'))closeRecentContext(true);else openRecentContext();});
document.addEventListener('pointerdown',event=>{if(!event.target.closest('#recent-context,#recent-context-trigger'))closeRecentContext();});
window.addEventListener('resize',positionRecentContext);
const contextStrip=window.SuiraActionStrip?.mount($('#recent-context-actions'),{getItem:()=>currentContext,reveal:openRecentContext,onResult:result=>{if(result.output){derivedContext=result.output;renderRecentContext();}},onError:error=>toast(error,'error')});
document.addEventListener('keydown',event=>{if(event.key==='Escape'&&$('#recent-context').matches(':popover-open')){event.preventDefault();event.stopImmediatePropagation();closeRecentContext(true);}},true);
function renderRecentContext(){
  clearTimeout(contextTimer);const previous=currentContext,now=Date.now(),item=derivedContext&&now-derivedContext.createdAt<60000?derivedContext:selectionContext&&now-selectionContext.createdAt<60000?selectionContext:state.recentItem;
  currentContext=contextEnabled&&item&&now-Number(item.createdAt)>=0&&now-Number(item.createdAt)<60000?item:null;
  if(previous!==currentContext) {
    const trigger=$('#recent-context-trigger');
    $('#recent-context').hidden=trigger.hidden=!currentContext;
    if(!currentContext) {
      closeRecentContext();
      $('#recent-context-image').removeAttribute('src');
      $('#recent-context-text').textContent='';
    } else {
      const selected=selectionContext===currentContext;
      trigger.querySelector('span').textContent=selected?'选中文字':'最近';
      $('#recent-context-label').textContent=selected?'选中文字':'最近'+(currentContext.kind==='image'?'图片':'复制');
      const image=$('#recent-context-image');
      image.hidden=currentContext.kind!=='image'||!currentContext.thumbnail;
      if(image.hidden)image.removeAttribute('src');
      else if(image.getAttribute('src')!==currentContext.thumbnail)image.src=currentContext.thumbnail;
      $('#recent-context-text').textContent=currentContext.text||currentContext.title||'图片';
    }
    contextStrip?.refresh();
  }
  if(!currentContext)return;
  const age=Math.floor((now-currentContext.createdAt)/1000);
  const time=$('#recent-context-time'), label=age<1?'刚刚':age+' 秒前';
  if(time.textContent!==label)time.textContent=label;
  // 隐藏时暂停计时，显示时重新核对内容是否过期。
  if(!document.hidden) contextTimer=setTimeout(renderRecentContext,Math.min(1000,Math.max(1,60000-(now-currentContext.createdAt))));
}
window.suira.quick.onSelection?.(item=>{
  if (!item && !selectionContext && !derivedContext) return;
  selectionContext=item;derivedContext=null;renderRecentContext();
});
let recentDirty = false;
async function loadRecent() {
  const token=++contextRevision;
  try {
    const items = await window.suira.content.list({ recentContext: true });
    if(token!==contextRevision)return;
    state.recentItem=window.SuiraPanelContext.recentItem(items);
  } catch {
    if(token===contextRevision){state.recentItem = null; recentDirty = true;}
  }
  renderRecentContext();
}

/* ---------- 初始化 ---------- */

let panelRevision = 0, panelDirty = false;
function syncPanelKeys() {
  if (!panelDirty || bindingState.busy || dragState.source || bindingEditorOpen()) return;
  loadState();
}
async function loadState() {
  const revision = ++panelRevision;
  panelDirty = false;
  try {
    const snapshot = await window.suira.panel.state();
    if (revision !== panelRevision) return;
    state.rows = snapshot?.rows || [];
    state.keys = snapshot?.keys || [];
    for (const key of state.keys) if (key.appPath && key.icon) appIconCache.set(key.appPath, key.icon);
    state.count = snapshot?.count || state.keys.length;
    state.tools = snapshot?.tools || [];
    state.actions = snapshot?.actions || [];
    state.globalEnabled = snapshot?.globalEnabled === true;
    state.shortcutPriority = snapshot?.shortcutPriority === true;
    state.altHoldPeek = snapshot?.altHoldPeek !== false;
    state.conflictCount = Number(snapshot?.conflictCount || 0);
    state.conflictPreview = Array.isArray(snapshot?.conflictPreview) ? snapshot.conflictPreview : [];
    state.nextEvent = snapshot?.nextEvent || null;
    state.contextScene = snapshot?.contextScene || null;
  } catch (error) {
    if (revision !== panelRevision) return;
    state.keys = [];
    toast(error?.message || '面板加载失败，请重新打开', 'error');
  }
  renderKeys();
  renderHotkeyStatusChip();
  renderNextEventChip();
  renderContextSceneRow();
}

function renderContextSceneRow() {
  const host = $('#context-scene-row');
  if (!host) return;
  const scene = state.contextScene;
  if (!scene || state.mode !== 'actions' || state.query || presentation === 'fullscreen') {
    host.hidden = true;
    return;
  }
  const labelMap = Object.fromEntries((state.actions || []).map(a => [a.id, a.label]));
  host.hidden = false;
  host.innerHTML = [
    `<span class="context-scene-badge">${escapeHtml(scene.label)}${scene.appName ? `（${escapeHtml(scene.appName)}）` : ''}</span>`,
    ...scene.actions.map(id => `<button type="button" class="context-scene-btn" data-scene-action="${escapeHtml(id)}">${escapeHtml(labelMap[id] || id)}</button>`),
    `<button type="button" class="context-scene-btn" data-snap-mode="left" title="当前窗口贴左半屏">左分屏</button>`,
    `<button type="button" class="context-scene-btn" data-snap-mode="right" title="当前窗口贴右半屏">右分屏</button>`
  ].join('');
  $$('[data-scene-action]', host).forEach(btn => {
    btn.onclick = () => runAction(btn.dataset.sceneAction);
  });
  $$('[data-snap-mode]', host).forEach(btn => {
    btn.onclick = () => window.suira.windowSnap?.apply?.(btn.dataset.snapMode);
  });
}

function renderNextEventChip() {
  const chip = $('#next-event-chip');
  if (!chip) return;
  const ev = state.nextEvent;
  if (!ev || presentation === 'fullscreen') {
    chip.hidden = true;
    return;
  }
  chip.hidden = false;
  const prefix = ev.time ? (ev.minutesUntil <= 0 ? `进行中 ${ev.time}` : ev.minutesUntil <= 60 ? `${ev.minutesUntil} 分钟后（${ev.time}）` : ev.time) : '今日日程';
  chip.textContent = `${prefix} ${ev.title}`;
  chip.title = '点击打开日历查看今日日程';
}

let submenuTimer=0,submenuSwitchTimer=0;
function closeMoreSubmenu(animate=false){
  clearTimeout(submenuTimer);clearTimeout(submenuSwitchTimer);
  $$('[data-menu-group]').forEach(group=>{
    if(animate&&!group.hidden&&window.SuiraUI?.conceal)window.SuiraUI.conceal(group,{duration:85});
    else{window.SuiraUI?.cancelConceal?.(group);group.hidden=true;}
  });
  $$('#panel-more-menu [data-menu-section]').forEach(button=>button.setAttribute('aria-expanded','false'));
}
function openMoreSubmenu(name,focus=false){
  clearTimeout(submenuTimer);clearTimeout(submenuSwitchTimer);
  $$('[data-menu-group]').forEach(group=>{
    window.SuiraUI?.cancelConceal?.(group);
    group.hidden=group.dataset.menuGroup!==name;
  });
  $$('#panel-more-menu [data-menu-section]').forEach(button=>button.setAttribute('aria-expanded',String(button.dataset.menuSection===name)));
  positionMoreMenu();if(focus)$(`[data-menu-group="${name}"] button`)?.focus();
}
function deferCloseSubmenu(){
  clearTimeout(submenuTimer);submenuTimer=setTimeout(()=>{
    if(!$('#panel-more-menu').matches(':hover')&&!$$('[data-menu-group]').some(group=>!group.hidden&&group.matches(':hover')))closeMoreSubmenu();
  },180);
}
let updateState={phase:'idle'};
const statusSlot = $('.quick-status');
const reducedStatusMotion = matchMedia('(prefers-reduced-motion: reduce)');
let rotationTimer;
function syncStatusRotation() {
  clearInterval(rotationTimer);
  const notice = $('#quick-update');
  const license = $('#quick-license-btn');
  const rotate = !notice.hidden && !reducedStatusMotion.matches;
  statusSlot?.classList.toggle('is-rotating', rotate);
  function display(showUpdate, animate = false) {
    if (!rotate) {
      notice.inert = false;
      license.inert = false;
      notice.classList.remove('is-exiting');
      license.classList.remove('is-exiting');
      return;
    }
    const prevUpdate = !notice.inert;
    if (animate && prevUpdate !== showUpdate) {
      const leaving = prevUpdate ? notice : license;
      const entering = showUpdate ? notice : license;
      entering.classList.remove('is-exiting');
      leaving.classList.add('is-exiting');
    } else {
      notice.classList.remove('is-exiting');
      license.classList.remove('is-exiting');
    }
    notice.inert = !showUpdate;
    license.inert = showUpdate;
  }
  display(rotate && !license.matches(':focus,:hover'), false);
  if (!rotate || document.hidden) return;
  rotationTimer = setInterval(() => {
    if (!statusSlot.matches(':hover,:focus-within')) display(notice.inert, true);
  }, 3800);
}
document.addEventListener('visibilitychange', syncStatusRotation);
reducedStatusMotion.addEventListener('change', syncStatusRotation);
function renderTransfer(value) {
  const active=value.phase==='downloading';
  $('#update-transfer').hidden=!active;
  if(!active)return;
  const {total,transferred,bytesPerSecond:rate,remainingSeconds:seconds}=value;
  const progress=$('#update-progress');
  const verifying=total>0 && value.percent>=100;
  const delta=value.mode==='delta';
  $('#update-message').textContent = value.testing ? '正在测速，自动选择下载线路…'
    : verifying ? '正在校验更新文件…'
    : value.mode ? (delta ? '正在下载更新，只获取有变化的部分。' : '正在下载完整安装包。')
    : value.host ? '正在准备更新文件…' : value.message;
  $('#update-mode').textContent = value.testing ? '自动测速' : !value.mode ? '准备下载' : delta ? '增量更新' : '完整更新';
  $('#update-host').textContent = value.host ? (value.switched ? '已切换至 ' : '') + value.host : '';
  progress.hidden=false;
  if(total>0)progress.value=value.percent||0;
  else progress.removeAttribute('value');
  const mb=n=>(n/1e6).toFixed(n<1e6?2:1);
  $('#update-bytes').textContent = total ? mb(transferred)+' / '+mb(total)+' MB' : '';
  $('#update-rate').textContent = !total || verifying ? '' : rate>0
    ? (rate>=1e6 ? (rate/1e6).toFixed(2)+' MB/s' : Math.max(1,Math.round(rate/1000))+' KB/s')
    : '等待数据…';
  $('#update-eta').textContent = !total || verifying ? '' : !seconds ? '正在估算时间'
    : '约剩 '+(seconds<60 ? seconds+' 秒' : seconds<3600
      ? Math.floor(seconds/60)+' 分 '+seconds%60+' 秒' : Math.ceil(seconds/60)+' 分钟');
}
function renderUpdate(value){
  const notice = $('#quick-update');
  const wasHidden = notice.hidden;
  const active = Boolean(value.version && ['available','downloading','ready'].includes(value.phase));
  notice.hidden = !active;
  notice.dataset.phase = active ? value.phase : '';
  const ver = value.version ? `v${value.version}` : '';
  notice.textContent = value.phase === 'ready' ? `重启更新 ${ver}`
    : value.phase === 'downloading' ? `下载 ${ver} · ${Math.round(value.percent || 0)}%`
    : `新版本 ${ver}`;
  notice.dataset.hint = value.phase === 'ready' ? `${ver} 已就绪，点击重启安装`
    : value.phase === 'downloading' ? `正在下载 ${ver}（${Math.round(value.percent || 0)}%）`
    : `发现新版本 ${ver}，点击查看更新内容`;
  if (wasHidden !== notice.hidden) syncStatusRotation();
  updateState=value;$('#update-version').textContent=`当前 ${value.current||''}${value.version?' → '+value.version:''}`;
  $('#update-message').textContent=value.message||'检查是否有新的正式版本。';
  const notes = $('#update-notes');
  const content = value.version && value.notes || '';
  if (notes.textContent !== content) notes.textContent = content;
  notes.hidden = !content;
  renderTransfer(value);
  $('#update-calendar').hidden=!value.calendarPending;
  const button=$('#update-action');
  const busy=['checking','downloading','preparing','installing','unsupported'].includes(value.phase);
  button.disabled=value.phase==='unsupported';
  button.setAttribute('aria-disabled',String(busy));
  button.textContent=value.phase==='available'?'下载更新':value.calendarPending?'重试更新':value.phase==='ready'?'保存草稿并重启更新':value.phase==='downloading'?`正在下载 ${Math.round(value.percent||0)}%`:value.phase==='checking'?'正在检查…':value.phase==='preparing'?'正在保存…':value.phase==='installing'?'正在安装…':'检查更新';
}
function closeUpdates(){$('#update-dialog')._dialogCleanup?.(false);$('#update-dialog').hidden=true;$('#panel-more').focus();}
async function openUpdates(){
  $('#update-dialog').hidden=false;$('#update-close').focus();
  window.SuiraUI?.openDialog($('#update-dialog'),{surface:$('.update-card'),trigger:$('#panel-more'),close:closeUpdates});
  if (['available','ready','downloading'].includes(updateState.phase)) return;
  try{renderUpdate(await window.suira.updates.check());}catch{renderUpdate({phase:'error',message:'检查失败，请稍后重试。'});}
}
function closeMoreMenu(restore=true){
  const inside=document.activeElement?.closest('#panel-more-menu,[data-menu-group]');
  const menu=$('#panel-more-menu');
  closeMoreSubmenu(restore);
  if(restore&&!menu.hidden&&window.SuiraUI?.conceal)window.SuiraUI.conceal(menu,{duration:85});
  else{window.SuiraUI?.cancelConceal?.(menu);menu.hidden=true;}
  $('#panel-more').setAttribute('aria-expanded','false');
  if(restore)$('#panel-more').focus();else if(inside)document.activeElement?.blur();
}
function positionMoreMenu(){
  const menu=$('#panel-more-menu');if(menu.hidden)return;
  const anchor=$('#panel-more').getBoundingClientRect(),box=menu.getBoundingClientRect();
  menu.style.left=Math.max(12,Math.min(innerWidth-box.width-12,anchor.right-box.width))+'px';
  menu.style.top=Math.max(12,Math.min(innerHeight-box.height-12,anchor.bottom+8))+'px';
  const root=menu.getBoundingClientRect();
  $$('[data-menu-group]').filter(group=>!group.hidden).forEach(group=>{
    const trigger=$(`#panel-more-menu [data-menu-section="${group.dataset.menuGroup}"]`).getBoundingClientRect(),rect=group.getBoundingClientRect();
    const right=root.right+6,left=right+rect.width<=innerWidth-12?right:root.left-rect.width-6;
    group.dataset.side=left>=root.right?'right':'left';
    group.style.left=Math.max(12,Math.min(innerWidth-rect.width-12,left))+'px';
    group.style.top=Math.max(12,Math.min(innerHeight-rect.height-12,trigger.top-6))+'px';
  });
}
async function toggleMoreMenu(){
  const menu=$('#panel-more-menu');if(!menu.hidden){closeMoreMenu();return;}
  closeMoreSubmenu();window.SuiraUI?.cancelConceal?.(menu);menu.hidden=false;$('#panel-more').setAttribute('aria-expanded','true');
  $$('[data-display]').forEach(button=>button.setAttribute('aria-checked',String(button.dataset.display===presentation)));
  $$('[data-layout]').forEach(button=>button.setAttribute('aria-checked',String(button.dataset.layout===state.mode)));
  positionMoreMenu();menu.querySelector('button').focus();
  try{const settings=await window.suira.settings.get();if(menu.hidden)return;$$('#panel-more-menu [data-theme]').forEach(button=>button.setAttribute('aria-checked',String(button.dataset.theme===settings.theme)));}catch{}
}
let searchPointerNear = false;
let presentation='window';
function syncPresentation(value){
  const previous=presentation;
  presentation=value?.mode==='fullscreen'?'fullscreen':'window';
  const full=presentation==='fullscreen',button=$('#presentation-toggle');
  $('#panel').dataset.presentation=presentation;button.setAttribute('aria-pressed',String(full));
  button.setAttribute('aria-label',full?'切换到窗口启动台':'切换到全屏启动台');
  if(full&&previous!==presentation){state.appPage=0;resetSearch();setMode(state.mode);}
  if(!full&&previous!==presentation)renderApps();
  if(previous!==presentation)window.SuiraUI?.syncSelections?.();
  if(full){setSearchExpanded(true);$('#search').placeholder=state.mode==='apps'?'直接按首字母搜索':'搜索工具、应用、内容';renderApps();loadAppIcons();fitFullscreenKeys();}
  button.title=full?'窗口模式 (F11 / Esc)':'全屏启动台 (F11)';button.querySelector('span').textContent=full?'窗口':'全屏';
}
async function changePresentation(mode=presentation==='fullscreen'?'window':'fullscreen',remember=true){
  const button=$('#presentation-toggle');if(button.disabled)return;button.disabled=true;
  try{const result=await window.suira.quick.setPresentation(mode,{remember});if(!result?.ok)throw Error(result?.error||'切换显示模式失败');syncPresentation(result);positionBindingEditor();}
  catch(error){toast(error.message,'error');}finally{button.disabled=false;}
}
// No extra polling while hidden, and never block the first panel paint.
let nextToneCheck = 0;
async function refreshPanelTone() {
  if (document.documentElement.dataset.glassMode === 'solid' || Date.now() < nextToneCheck) return;
  nextToneCheck = Date.now() + 30000;
  let tone;
  try { tone = (await window.suira.quick.background?.())?.tone; } catch {}
  $('#panel').dataset.backdrop = tone === 'dark' || tone === 'light' ? tone : 'mixed';
}
function setSearchExpanded(expanded = true) {
  // 唤出面板时传 false 要真的收起：以前函数没有参数，永远只做展开，
  // 导致 aria-expanded 恒为 true、收起态从未生效。
  document.querySelector('.search-field').classList.toggle('is-expanded', expanded);
  $('#search-toggle').setAttribute('aria-expanded', String(expanded));
  $('#search').tabIndex = expanded ? 0 : -1;
}
function focusSearch() {
  setSearchExpanded(true);
  $('#search').focus();
}

function installEvents() {
  // Bind once. Rebuilding the grid after a remap must not retain old buttons.
  const keyGrid = $('#key-grid');
  const onKey = (type, handle) => keyGrid.addEventListener(type, event => {
    const button = event.target.closest('.key');
    if (button && keyGrid.contains(button)) handle(event, button);
  });
  onKey('click', (_, button) => {
    if (performance.now() < dragState.suppressClickUntil || bindingState.busy) return;
    pressKey(button.dataset.key);
  });
  onKey('pointerdown', beginKeyDrag);
  onKey('dragstart', event => event.preventDefault());
  onKey('contextmenu', (event, button) => {
    event.preventDefault();
    openBindingEditor(button.dataset.key);
  });

  let guideSeen = false;
  const openGuide = (trigger, automatic = false) => automatic && guideSeen ? undefined : window.SuiraTour?.open({
    trigger, automatic, canShow: () => !automatic || !directApps,
    async finish(result) {
      await loadState();
      const count = result.state?.conflictCount;
      toast(count ? '已保存，' + count + ' 个冲突键可在底栏调整' : '设置已保存');
    }
  });
  const syncMaterial=settings=>{
    window.SuiraGlass?.setPanelMaterial(settings.panelMaterial);
    void refreshPanelTone();
    const value=settings.panelMaterial||'liquid';$('#panel').style.setProperty('--panel-opacity',({soft:.94,clear:.87,solid:.98})[value]||.94);$$('[data-material]').forEach(button=>button.setAttribute('aria-checked',String(button.dataset.material===value)));const compact=settings.panelCompact===true;if(compact!==state.compact){state.compact=compact;renderKeys();}$('#panel-compact').setAttribute('aria-checked',String(compact));
    const layout = $('#quick-layout');
    layout.setAttribute('aria-pressed', String(compact));
    layout.querySelector('span').textContent = compact ? '显示全部键位' : '隐藏空键';
    layout.title = compact ? '显示全部键位，点击空键可绑定新动作' : '只看已绑定键位';
  };
  const syncPanelSettings = settings => {
    guideSeen = Boolean(settings.panelGuideSeen);
    contextEnabled = settings.panelRecent !== false;
    if (settings.selectionEnabled === false) selectionContext = null;
    syncMaterial(settings);
    renderRecentContext();
  };
  panelSettingsReady=window.suira.settings?.get?.().then(syncPanelSettings).catch(()=>{})||Promise.resolve();
  window.suira.settings?.onChanged?.(syncPanelSettings);
  const toggleCompact = async () => {
    const result = await window.suira.settings.update({panelCompact:!state.compact});
    if (!result?.ok) throw Error(result?.error || '保存失败');
    syncMaterial(result.settings);
    closeMoreMenu(false);
  };
  listen($('#panel-compact'), 'click', toggleCompact);
  listen($('#quick-layout'), 'click', toggleCompact);
  $$('[data-material]').forEach(button=>listen(button,'click',async()=>{const result=await window.suira.settings.update({panelMaterial:button.dataset.material});if(!result?.ok)throw Error(result?.error||'保存失败');syncMaterial(result.settings);closeMoreMenu(false);}));
  listen($('#next-event-chip'), 'click', async () => {
    await window.suira.quick.hide();
    await window.suira.workspace?.open?.('calendar');
  });
  function closeConflictDialog(restoreFocus = true) {
    const dialog = $('#conflict-dialog');
    if (!dialog || dialog.hidden) return;
    dialog._dialogCleanup?.(false);
    dialog.hidden = true;
    if (restoreFocus) $('#hotkey-status-chip')?.focus();
  }

  let currentAutoMovePlan = [];

  function renderConflictList(payload) {
    const list = $('#conflict-list');
    const titleEl = $('#conflict-dialog-title');
    const note = $('#conflict-note');
    const moveAllBtn = $('#conflict-move-all');
    if (!list) return;
    const conflicts = Array.isArray(payload?.conflicts) ? payload.conflicts : [];
    const autoPlan = Array.isArray(payload?.autoMovePlan)
      ? payload.autoMovePlan
      : (() => {
        const used = new Set();
        const plan = [];
        for (const item of conflicts) {
          if (!item.key || !Array.isArray(item.suggestedKeys)) continue;
          const freeKey = item.suggestedKeys.find((k) => !used.has(k));
          if (!freeKey) continue;
          used.add(freeKey);
          plan.push({ fromKey: item.key, toKey: freeKey, label: item.label });
        }
        return plan;
      })();
    const offerPriority = !state.shortcutPriority && conflicts.some(item => item.priorityEligible);
    $('#conflict-priority').hidden = !offerPriority;
    currentAutoMovePlan = autoPlan;
    if (titleEl) {
      titleEl.textContent = conflicts.length ? `热键冲突（${conflicts.length}）` : '热键冲突';
    }
    if (moveAllBtn) {
      moveAllBtn.hidden = autoPlan.length <= 1;
      moveAllBtn.textContent = `一键换位 (${autoPlan.length})`;
    }
    if (!conflicts.length) {
      list.innerHTML = '<div class="conflict-empty">没有检测到快捷键冲突，全部热键均已正常生效。</div>';
      if (note) note.textContent = '全部快捷键已就绪。';
      return;
    }
    if (note) {
      note.textContent = offerPriority
        ? '开启后，冲突的面板组合键将优先触发随序，其他软件可能收不到这些按键。可在快捷键设置中关闭。'
        : conflicts.some(item => /\+F\d+$/i.test(item.accelerator))
        ? 'Windows 按组合键全局注册，即使键盘没有独立 F 键也会冲突。下列软件仅供排查。'
        : '正在自动重试被占用的组合键。下列软件仅供排查。';
    }
    list.innerHTML = conflicts.map((item) => {
      const accelText = triggerLabel(item.accelerator).replace(/\+/g, ' + ');
      const isPanelScope = item.scope === 'panel' || Boolean(item.key);
      const scopeTag = isPanelScope
        ? '<span class="conflict-scope-badge is-panel">面板</span>'
        : '<span class="conflict-scope-badge is-global">全局</span>';
      let sourceHtml = '';
      if (item.internalConflictWith) {
        sourceHtml = `<div class="conflict-source"><span class="conflict-source-label">冲突</span><span>与「<b>${escapeHtml(item.internalConflictWith.label)}</b>」重复</span></div>`;
      } else if (Array.isArray(item.suspectedApps) && item.suspectedApps.length) {
        const chips = item.suspectedApps.map((app) => (
          `<span class="conflict-app-chip"${app.detail ? ` title="${escapeHtml(app.detail)}"` : ''}>${escapeHtml(app.name)}</span>`
        )).join('');
        sourceHtml = `<div class="conflict-source"><span class="conflict-source-label">可能相关</span><div class="conflict-app-chips">${chips}</div></div>`;
      } else {
        sourceHtml = '<div class="conflict-source">' + escapeHtml(item.reason || 'Windows 注册失败，无法确定占用者') + '</div>';
      }
      if (!item.internalConflictWith && (item.name === 'quick' || item.name === 'panelCycle')) {
        const suggestion = item.name === 'quick' ? 'Alt + ,（逗号）' : 'Alt + .（句号）';
        if (item.accelerator !== (item.name === 'quick' ? 'Alt+,' : 'Alt+.')) {
          sourceHtml += '<div class="conflict-source">可在设置中改用 ' + suggestion + '</div>';
        }
      }
      const choices = Array.isArray(item.suggestedKeys) ? item.suggestedKeys.slice(0, 3) : [];
      const actions = [];
      if (item.key && choices.length) {
        actions.push(`<button type="button" class="conflict-btn is-primary" data-conflict-move="${escapeHtml(item.key)}" data-conflict-to="${escapeHtml(choices[0])}">换到 Alt+${escapeHtml(choices[0])}</button>`);
        for (const altKey of choices.slice(1)) {
          actions.push(`<button type="button" class="conflict-btn is-alt-choice" data-conflict-move="${escapeHtml(item.key)}" data-conflict-to="${escapeHtml(altKey)}">Alt+${escapeHtml(altKey)}</button>`);
        }
      }
      if (item.key) {
        actions.push(`<button type="button" class="conflict-btn" data-conflict-edit="${escapeHtml(item.key)}">改绑</button>`);
      } else {
        actions.push(`<button type="button" class="conflict-btn" data-conflict-settings="1">改组合键</button>`);
      }
      return `<div class="conflict-item" role="listitem" data-scope="${isPanelScope ? 'panel' : 'global'}">
        <div class="conflict-item-top">
          <span class="conflict-item-title">${item.key ? `<kbd class="conflict-key-pill">${escapeHtml(item.key)}</kbd>` : ''}<span>${escapeHtml(item.label || item.name)}</span>${scopeTag}</span>
          <span class="conflict-accel">${escapeHtml(accelText)}</span>
        </div>
        ${sourceHtml}
        <div class="conflict-item-actions">${actions.join('')}</div>
      </div>`;
    }).join('');

    list.querySelectorAll('[data-conflict-move]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const from = btn.dataset.conflictMove;
        const to = btn.dataset.conflictTo;
        if (!from || !to) return;
        btn.disabled = true;
        try {
          const res = await window.suira.panel.moveBinding({ fromKey: from, toKey: to });
          if (!res?.ok) throw new Error(res?.error || '换位失败');
          await loadState();
          toast(`已将 ${from} 键功能移至 Alt+${to}`);
          const nextDiag = await window.suira.panel.conflicts?.();
          renderConflictList(nextDiag);
          if (!nextDiag?.conflicts?.length) closeConflictDialog(false);
        } catch (error) {
          toast(error?.message || '一键换位失败', 'error');
        } finally {
          btn.disabled = false;
        }
      });
    });

    list.querySelectorAll('[data-conflict-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const keyChar = btn.dataset.conflictEdit;
        closeConflictDialog(false);
        if (state.mode !== 'actions') { clearSearch(); setMode('actions'); }
        if (keyChar) openBindingEditor(keyChar);
      });
    });

    list.querySelectorAll('[data-conflict-settings]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        closeConflictDialog(false);
        await window.suira.quick.showMain('settings:shortcuts');
      });
    });
  }

  async function openConflictDialog() {
    const dialog = $('#conflict-dialog');
    const list = $('#conflict-list');
    if (!dialog || !list) {
      await window.suira.quick.showMain('settings:shortcuts');
      return;
    }
    list.innerHTML = '<div class="conflict-empty">正在扫描冲突快捷键与当前运行软件…</div>';
    dialog.hidden = false;
    window.SuiraUI?.openDialog?.(dialog, {
      surface: $('.conflict-card', dialog),
      trigger: $('#hotkey-status-chip'),
      close: () => closeConflictDialog(true)
    });
    $('#conflict-close')?.focus();
    try {
      const diag = typeof window.suira.panel?.conflicts === 'function'
        ? await window.suira.panel.conflicts()
        : {
          ok: true,
          conflicts: state.keys
            .filter(k => (k.state === 'bound' || k.state === 'custom') && k.shortcutStatus?.ok === false)
            .map(k => ({
              name: k.shortcutName || `panelKey:${k.key}`,
              key: k.key,
              label: k.label,
              accelerator: k.accelerator || `Alt+${k.key}`,
              reason: k.shortcutStatus?.error || '已被其他程序占用',
              suspectedApps: [],
              runningHotkeyApps: [],
              suggestedKeys: state.keys.filter(x => x.state === 'unbound').slice(0, 4).map(x => x.key)
            })),
          runningHotkeyApps: []
        };
      renderConflictList(diag);
    } catch (error) {
      list.innerHTML = `<div class="conflict-empty">读取冲突诊断失败：${escapeHtml(error?.message || '未知错误')}</div>`;
    }
  }

  listen($('#conflict-close'), 'click', () => closeConflictDialog(true));
  listen($('#conflict-move-all'), 'click', async () => {
    const btn = $('#conflict-move-all');
    if (!currentAutoMovePlan.length) return;
    if (btn) btn.disabled = true;
    try {
      let moved = 0;
      for (const step of currentAutoMovePlan) {
        const res = await window.suira.panel.moveBinding({ fromKey: step.fromKey, toKey: step.toKey });
        if (res?.ok) moved += 1;
      }
      await loadState();
      const diag = await window.suira.panel?.conflicts?.();
      renderConflictList(diag);
      if (!diag?.conflicts?.length) {
        toast(`已一键换位 ${moved} 个键位，冲突全部解除`);
        closeConflictDialog(false);
      } else {
        toast(`已换位 ${moved} 个面板键，剩余 ${diag.conflicts.length} 个独立热键可在设置中调整`);
      }
    } catch (error) {
      toast(error?.message || '批量换位失败', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  listen($('#conflict-priority'), 'click', async () => {
    const button = $('#conflict-priority');
    button.disabled = true;
    try {
      const result = await window.suira.settings.update({shortcutPriority:true});
      if (!result?.ok) throw Error(result?.error || '设置失败');
      closeConflictDialog(false);
      await loadState();
      toast('已开启随序优先，可在快捷键设置中关闭');
    } catch (error) { toast(error.message, 'error'); }
    finally { button.disabled = false; }
  });
  listen($('#conflict-settings'), 'click', async () => {
    closeConflictDialog(false);
    await window.suira.quick.showMain('settings:shortcuts');
  });
  listen($('#conflict-retry'), 'click', async () => {
    const btn = $('#conflict-retry');
    if (btn) btn.disabled = true;
    try {
      await window.suira.shortcuts?.retry?.();
      await loadState();
      const diag = await window.suira.panel?.conflicts?.();
      renderConflictList(diag);
      if (!diag?.conflicts?.length) {
        toast('全局快捷键冲突已全部解除');
        closeConflictDialog(false);
      } else {
        toast(`仍有 ${diag.conflicts.length} 个快捷键冲突`);
      }
    } catch (error) {
      toast(error?.message || '重新检测失败', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  $('#conflict-dialog')?.addEventListener('click', (event) => {
    if (event.target === $('#conflict-dialog')) closeConflictDialog(true);
  });
  $('#conflict-dialog')?.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      closeConflictDialog(true);
    }
  });

  listen($('#hotkey-status-chip'), 'click', async () => {
    await openConflictDialog();
  });
  // The first shown IPC can precede renderer event installation. Initialize the
  // guide independently, while retaining the dismissal guard for late replies.
  panelSettingsReady.then(()=>openGuide(null,true)).catch(()=>{});
  $('#update-close').onclick=closeUpdates;
  // The main process broadcasts changes to hidden panels too. Read only once per window.
  window.suira.updates?.onState(renderUpdate);
  window.suira.updates?.state?.().then(value => { if (value && updateState.phase === 'idle') renderUpdate(value); }).catch(()=>{});
  $('#quick-update').onclick = () => openUpdates();
  listen($('#update-calendar'),'click',async()=>{await window.suira.quick.hide();await window.suira.workspace.open('calendar');});
  listen($('#update-action'),'click',async()=>{if($('#update-action').getAttribute('aria-disabled')==='true')return;const api=window.suira.updates;renderUpdate(await (updateState.phase==='available'?api.download():updateState.phase==='ready'?api.install():api.check()));});
  $('#update-dialog').addEventListener('click',event=>{if(event.target===$('#update-dialog'))closeUpdates();});
  $('#update-dialog').addEventListener('keydown',event=>{event.stopPropagation();if(event.key==='Escape'){event.preventDefault();closeUpdates();}});

  setSearchExpanded();
  $('#search-toggle').addEventListener('click',focusSearch);
  $('#panel-more').addEventListener('click',()=>toggleMoreMenu());
  $('#panel-more').addEventListener('keydown',event=>{if(['ArrowDown','ArrowUp'].includes(event.key)){event.preventDefault();toggleMoreMenu();}});
  document.addEventListener('pointerdown',event=>{if(!event.target.closest('#panel-more-menu,#panel-more,[data-menu-group]'))closeMoreMenu(false);});
  window.addEventListener('resize',()=>{positionMoreMenu();fitFullscreenKeys();});
  window.addEventListener('blur',()=>setTimeout(()=>{if(!document.hasFocus())closeMoreMenu(false);},0));
  $$('[data-menu-group]').forEach(group=>{
    group.classList.add('panel-more-submenu');group.setAttribute('role','menu');group.id='panel-submenu-'+group.dataset.menuGroup;
    $('#panel').append(group);group.addEventListener('pointerenter',()=>{clearTimeout(submenuTimer);clearTimeout(submenuSwitchTimer);});group.addEventListener('pointerleave',deferCloseSubmenu);
  });
  $('#panel-more-menu').addEventListener('pointerenter',()=>clearTimeout(submenuTimer));
  $('#panel-more-menu').addEventListener('pointerleave',deferCloseSubmenu);
  $$('#panel-more-menu>button').forEach(button=>{
    button.addEventListener('pointerenter',()=>button.focus({preventScroll:true}));
    if(button.dataset.menuSection){
      button.setAttribute('aria-haspopup','menu');button.setAttribute('aria-controls','panel-submenu-'+button.dataset.menuSection);
      button.addEventListener('pointerenter',()=>{clearTimeout(submenuSwitchTimer);if(!$$('[data-menu-group]').some(group=>!group.hidden))openMoreSubmenu(button.dataset.menuSection);else submenuSwitchTimer=setTimeout(()=>openMoreSubmenu(button.dataset.menuSection),160);});
      button.onclick=()=>openMoreSubmenu(button.dataset.menuSection);
    }else button.addEventListener('pointerenter',()=>{clearTimeout(submenuSwitchTimer);submenuSwitchTimer=setTimeout(()=>{if(!$$('[data-menu-group]').some(group=>!group.hidden&&group.matches(':hover')))closeMoreSubmenu();},180);});
  });
  $$('[data-display]').forEach(button=>listen(button,'click',async()=>{closeMoreMenu(false);await changePresentation(button.dataset.display);}));
  $$('[data-layout]').forEach(button=>button.onclick=event=>{closeMoreMenu(false);switchMode(button.dataset.layout, event.isTrusted);});
  $$('[data-menu-group] [data-theme]').forEach(button=>listen(button,'click',async()=>{
    const result=await window.suira.settings.update({theme:button.dataset.theme,themeChosen:true});
    if(!result?.ok)throw Error(result?.error||'外观保存失败');closeMoreMenu();
  }));
  $$('#panel-more-menu [data-menu-action]').forEach(button=>listen(button,'click',async()=>{
    const action=button.dataset.menuAction;closeMoreMenu(false);
    if(action==='settings'||action==='shortcuts')await window.suira.quick.showMain(action==='shortcuts'?'settings:shortcuts':'settings');
    else if(action==='keymap-presets')await openPresetDialog();
    else if(action==='keymap-poster')await openKeymapPoster();
    else if(action==='keymap-export')await exportKeymapFile();
    else if(action==='keymap-import')await importKeymapFile();
    else if(action==='guide')await openGuide($('#panel-more'));
    else if(action==='feedback')await window.suira.app.feedback();
    else if(action==='releases')await openUpdates();
    else if(action==='restart')await window.suira.app.restart();
    else if(action==='quit')await window.suira.app.quit();
  }));
  const quickDigit = (event) => {
    const codeMatch = /^Digit([1-9])$/.exec(event.code || '');
    if (codeMatch) return Number(codeMatch[1]);
    return /^[1-9]$/.test(event.key) ? Number(event.key) : 0;
  };
  const quickAppSlot = (event) => {
    const digit = quickDigit(event);
    if (digit) return digit;
    if (event.code === 'Digit0' || event.key === '0') return 10;
    if (event.code === 'Minus' || event.key === '-') return 11;
    if (event.code === 'Equal' || event.key === '=') return 12;
    return 0;
  };
  const isModeSwitchKey = (event) => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
      const digit = quickDigit(event);
      if (digit >= 1 && digit <= 3) return true;
    }
    return Boolean(event.ctrlKey && !event.altKey && !event.metaKey && event.key === 'Tab');
  };
  const hasBlockingOverlay = () =>
    !$('#update-dialog').hidden ||
    !$('#conflict-dialog')?.hidden ||
    !$('#poster-dialog')?.hidden ||
    !$('#panel-guide')?.hidden ||
    !$('#ocr-panel').hidden ||
    !$('#translate-panel').hidden ||
    bindingEditorOpen() ||
    bindingState.busy ||
    Boolean(dragState.source);
  [$('#panel-more-menu'),...$$('[data-menu-group]')].forEach(surface=>surface.addEventListener('keydown',event=>{
    if(event.isComposing)return;
    if(isModeSwitchKey(event))return;
    event.stopPropagation();
    if(event.key==='Escape'){event.preventDefault();closeMoreMenu();return;}
    if(event.key==='Tab'&&!event.ctrlKey&&!event.metaKey){closeMoreMenu(false);return;}
    const buttons=$$('button',surface).filter(button=>button.getClientRects().length),index=buttons.indexOf(document.activeElement);
    if(['ArrowDown','ArrowUp','Home','End'].includes(event.key)){
      event.preventDefault();const next=event.key==='Home'?0:event.key==='End'?buttons.length-1:(index+(event.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length;buttons[next]?.focus();
    }else if(event.key==='ArrowRight'&&document.activeElement.dataset.menuSection){event.preventDefault();openMoreSubmenu(document.activeElement.dataset.menuSection,true);}
    else if(event.key==='ArrowLeft'){const group=document.activeElement.closest('[data-menu-group]');if(group){event.preventDefault();const parent=$(`#panel-more-menu [data-menu-section="${group.dataset.menuGroup}"]`);closeMoreSubmenu();parent.focus();}}
  }));
  document.addEventListener('pointermove', updateKeyDrag, { passive: false });
  listen(document, 'pointerup', finishKeyDrag);
  document.addEventListener('pointercancel', cancelKeyDrag);
  document.addEventListener('lostpointercapture', () => { if (dragState.source) cancelKeyDrag(); });
  setupExternalKeyDrop();
  window.addEventListener('blur', () => { stopPanelDrag(true); cancelKeyDrag(); clearExternalDrop(); if (!bindingState.busy) closeBindingEditor(false); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) { clearTimeout(contextTimer); stopPanelDrag(true); cancelKeyDrag(); closeBindingEditor(false); } else renderRecentContext(); });
  window.addEventListener('resize', () => { cancelKeyDrag(); positionBindingEditor(); });
  $('#panel-body').addEventListener('scroll', positionBindingEditor, true);
  const input = $('#search');
  const isTextInputControl = (node) => Boolean(
    node && (
      node === input ||
      node.isContentEditable ||
      (typeof node.closest === 'function' && node.closest('input,textarea,select,[contenteditable="true"],[contenteditable=""]'))
    )
  );
  $('#search-clear').addEventListener('click', () => { clearSearch(); focusSearch(); });
  input.addEventListener('input', (event) => {
    if (event.target.value) closeRecentContext(false);
    updateSearch(event.target.value);
  });
  input.addEventListener('blur', () => { state.pendingLaunch = false; state.composing = false; });
  input.addEventListener('compositionstart', () => { state.pendingLaunch = false; state.composing = true; });
  input.addEventListener('compositionend', () => { state.composing = false; });
  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229 || state.composing || hasBlockingOverlay()) return;
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      const digit = quickDigit(event);
      if (digit >= 1 && digit <= 9 && state.query) {
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        if (state.commandResults[digit - 1]) {
          runCommand(digit - 1).catch((error) => toast(error?.message || '执行失败', 'error'));
        }
        return;
      }
      const slot = quickAppSlot(event);
      if (slot >= 1 && slot <= 12 && state.mode === 'apps' && !state.query) {
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        const app = filteredApps()[state.appPage * appPageSize() + slot - 1];
        if (app) activateApp(app);
        return;
      }
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (appGestures?.dragging()) appGestures.cancel();
      else if (state.query) clearSearch();
      else if (appFolder) leaveFolder();
      else if (directApps && state.mode === 'apps') window.suira.quick.hide();
      else if(presentation==='fullscreen')changePresentation('window',false);
      else if (state.mode !== 'actions') setMode('actions');
      else window.suira.quick.hide();
      return;
    }
    if(state.mode==='apps'&&!state.query&&(['ArrowLeft','ArrowRight'].includes(event.key)||['PageUp','PageDown'].includes(event.key))){event.preventDefault();event.stopPropagation();const button=event.key==='ArrowLeft'||event.key==='PageUp'?$('#apps-prev'):$('#apps-next');if(!button.disabled)button.click();return;}
    if (event.key === ' ' && !state.query && !event.ctrlKey && !event.altKey && !event.metaKey) {
      // 搜索条为空时空格是面板切换键，不写入内容。
      // 带修饰键的空格要放过去：那是「按住型唤起」的键位，不能被面板吃掉。
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) toggleApps(event);
      return;
    }
    if (event.key === 'Escape' || event.key === 'Tab') return;
    // 搜索模式下 ↑↓ 与 Enter 只作用于搜索结果列表；没有结果时 Enter
    // 不做任何事（也不会回落到动作执行），避免"按了没反应"或误执行
    if (moveResult(event)) return;
    if (event.key === 'Enter') {
      if (event.repeat) { event.preventDefault(); return; }
      if (!state.commandResults.length) {
        // 结果是异步拉取的，按得太早时给一次明确反馈，而不是静默
        if (state.commandLoading && state.mode === 'apps') {
          event.preventDefault();
          state.pendingLaunch = true;
        } else if (state.commandLoading) toast('还在搜索，稍等一下');
        return;
      }
      event.preventDefault();
      runCommand(state.commandIndex).catch((error) => toast(error?.message || '执行失败', 'error'));
    }
  });

  function openPanelCommandDrawer() {
    if (!window.SuiraCommandDrawer?.openOverlayDrawer) return;
    const langChildren = [
      ['zh', '简体中文'], ['en', 'English'], ['ja', '日本語'], ['ko', '한국어'], ['fr', 'Français']
    ].map(([code, label]) => ({
      id: `panel-tr:${code}`,
      icon: code.toUpperCase(),
      title: `翻译为 ${label}`,
      detail: '立即翻译当前文字或剪贴板',
      run: async () => {
        const res = await window.suira.panel.run('translate', { target: code });
        if (res?.ok === false && res.error) toast(res.error, 'error');
      }
    }));
    const materialChildren = [
      ['liquid', '实时玻璃（推荐）'], ['soft', '柔和磨砂'], ['clear', '轻透玻璃'], ['solid', '温润纯色']
    ].map(([mat, label]) => ({
      id: `panel-mat:${mat}`,
      icon: '玻',
      title: label,
      detail: '即时切换随手面板玻璃材质',
      run: () => window.suira.settings.update({ panelMaterial: mat })
    }));
    const layoutChildren = [
      ['ide-browser-60-40', '60% IDE + 40% 浏览器'],
      ['split-50-50', '50 / 50 左右并排'],
      ['triple-studio', '三窗工作台'],
      ['focus', '专注模式']
    ].map(([id, label]) => ({
      id: `panel-lay:${id}`,
      icon: '窗',
      title: label,
      detail: '快速编排当前桌面窗口',
      run: () => (id === 'focus' ? window.suira.window?.focusMode?.() : window.suira.window?.layout?.(id))
    }));
    window.SuiraCommandDrawer.openOverlayDrawer({
      title: '随手命令抽屉',
      placeholder: '搜索命令或按 → 钻取子菜单…',
      items: [
        { id: 'p-tr', group: '动作钻取', icon: '译', title: '翻译', detail: '钻取选择目标语言', keywords: 'translate fanyi', children: langChildren },
        { id: 'p-lay', group: '动作钻取', icon: '窗', title: '桌面窗口布局', detail: '钻取选择分屏或专注模式', keywords: 'layout window buju', children: layoutChildren },
        { id: 'p-mat', group: '动作钻取', icon: '玻', title: '切换玻璃材质', detail: '实时玻璃 / 柔和磨砂 / 轻透 / 纯色', keywords: 'glass material caizhi', children: materialChildren },
        { id: 'p-rec', group: '快捷工具', icon: '录', title: '轻量美化录屏', detail: 'Mini Screen Studio', keywords: 'record gif video luping', run: () => window.suira.recorder?.open?.() },
        { id: 'p-desktop-icons', group: '快捷工具', icon: '桌', title: '隐藏 / 恢复桌面图标', detail: '演示与录屏', keywords: 'desktop icons hide zhuomian yincang', run: () => runAction('desktop-icons') },
        { id: 'p-lan', group: '快捷工具', icon: '传', title: '局域网扫码互传', detail: '手机与电脑双向传原图 / 文件 / 文字', keywords: 'lan qr share transfer airdrop saoma huchuan', run: () => window.suira.lanTransfer?.open?.() },
        { id: 'p-cap', group: '快捷工具', icon: '截', title: '区域截图', detail: '标注、脱敏与实况翻译', shortcut: 'C', keywords: 'capture screenshot jietu', run: () => runAction('capture') },
        { id: 'p-apps', group: '视图切换', icon: '用', title: '应用启动台', detail: '浏览、搜索和整理全部应用', shortcut: 'Space', keywords: 'apps yingyong', run: () => setMode('apps') },
        { id: 'p-tools', group: '视图切换', icon: '箱', title: '全部内置工具', detail: '展开完整工具箱', keywords: 'toolbox gongju', run: () => setMode('toolbox') }
      ],
      onSelect: (chosen) => { if (typeof chosen?.run === 'function') chosen.run(); }
    });
  }

  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || state.composing) return;
    if ($('#license-backdrop')?.hidden === false) return;
    if (quicklinkDialog.open) return;
    if (document.querySelector('.cmd-overlay-backdrop')) return;
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'p') {
      event.preventDefault();
      openPanelCommandDrawer();
      return;
    }
    if(!$('#update-dialog').hidden || !$('#conflict-dialog')?.hidden || !$('#poster-dialog')?.hidden)return;
    if ($('#panel-guide')?.open) return;
    if(event.key==='F11'){event.preventDefault();changePresentation();return;}
    if (dragState.source) {
      if (event.key === 'Escape') { event.preventDefault(); cancelKeyDrag(); }
      return;
    }
    if (bindingState.busy) { event.preventDefault(); return; }
    if (!$('#ocr-panel').hidden) {
      if (event.key === 'Escape') { event.preventDefault(); closeOcr(); }
      return;
    }
    if (!$('#translate-panel').hidden) {
      if (event.key === 'Escape') { event.preventDefault(); closeTranslate(); }
      return;
    }
    // 绑定编辑器打开时按键只服务编辑器：字母不再触发面板动作
    if (bindingEditorOpen()) {
      if (event.key === 'Escape') { event.preventDefault(); closeBindingEditor(); }
      return;
    }
    const targetInInput = isTextInputControl(event.target);
    const activeInInput = isTextInputControl(document.activeElement);
    const inInput = targetInInput || activeInInput;
    // Space must keep cycling even after Windows restores focus to the active tab.
    if (!inInput && !state.query && event.key === ' ' && !event.ctrlKey && !event.altKey && !event.metaKey &&
        event.target.closest?.('#mode-actions,#mode-apps,#toolbox')) {
      event.preventDefault();
      if (!event.repeat) {
        event.target.blur();
        toggleApps(event);
      }
      return;
    }
    if(event.repeat)return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (appGestures?.dragging()) appGestures.cancel();
      else if (state.query) clearSearch();
      else if (appFolder) leaveFolder();
      else if (directApps && state.mode === 'apps') window.suira.quick.hide();
      else if(presentation==='fullscreen')changePresentation('window',false);
      else if (state.mode !== 'actions') { clearSearch(); setMode('actions'); }
      else window.suira.quick.hide();
      return;
    }
    if (!inInput && event.key === 'F3') { event.preventDefault(); focusSearch(); return; }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
      const modeDigit = quickDigit(event);
      if (modeDigit >= 1 && modeDigit <= 3) {
        event.preventDefault();
        closeMoreMenu(false);
        closeRecentContext();
        switchMode(['actions', 'apps', 'toolbox'][modeDigit - 1], event.isTrusted);
        return;
      }
    }
    if (event.ctrlKey && !event.altKey && !event.metaKey && event.key === 'Tab') {
      event.preventDefault();
      closeMoreMenu(false);
      closeRecentContext();
      switchMode(adjacentMode(event.shiftKey), event.isTrusted);
      return;
    }
    // Alt+1..9 launches search commands; Alt+1..9/0/-/= launches paged apps even when search input is focused.
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      const digit = quickDigit(event);
      if (digit >= 1 && digit <= 9 && state.query) {
        event.preventDefault();
        if (state.commandResults[digit - 1]) {
          runCommand(digit - 1).catch((error) => toast(error?.message || '执行失败', 'error'));
        }
        return;
      }
      const slot = quickAppSlot(event);
      if (slot >= 1 && slot <= 12 && state.mode === 'apps' && !state.query) {
        event.preventDefault();
        const app = filteredApps()[state.appPage * appPageSize() + slot - 1];
        if (app) activateApp(app);
        return;
      }
      const voice = keyByChar(event.key);
      if (voice?.actionId === 'voice' && voice.accelerator?.toLowerCase() === 'alt+' + voice.key.toLowerCase()
        && (voice.shortcutStatus?.localOnly || voice.shortcutStatus?.ok === false)) {
        event.preventDefault();
        pressKey(voice.key);
        return;
      }
      if (state.peek && event.key.length === 1) {
        const peekKey = keyByChar(event.key);
        if (peekKey && (peekKey.state === 'bound' || peekKey.state === 'custom')) {
          event.preventDefault();
          pressKey(peekKey.key);
          return;
        }
      }
    }
    if (!targetInInput && document.activeElement === input && !state.query
      && event.key === ' ' && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      toggleApps(event);
      return;
    }
    if (inInput) return; // 输入框自行处理，避免把字母、数字或符号解释成动作/应用启动
    // Other buttons keep native keyboard activation.
    if (event.target.closest?.('button') && (event.key === ' ' || event.key === 'Enter')) return;
    // 搜索进行中：键盘只服务结果列表，不能把字母再解释成 38 键动作
    if (state.query) {
      if (moveResult(event)) return;
      if (event.key === 'Enter') {
        if (!state.commandResults.length) return;
        event.preventDefault();
        runCommand(state.commandIndex).catch((error) => toast(error?.message || '执行失败', 'error'));
        return;
      }
      if (!event.ctrlKey && !event.altKey && !event.metaKey && /^[1-9]$/.test(event.key)) {
        const idx = Number(event.key) - 1;
        if (state.commandResults[idx]) {
          event.preventDefault();
          runCommand(idx).catch((error) => toast(error?.message || '执行失败', 'error'));
          return;
        }
      }
      if (event.key === 'Backspace' || event.key === 'Delete') {
        event.preventDefault();
        input.value = state.query.slice(0, -1);
        updateSearch(input.value);
        focusSearch();
        return;
      }
      if (event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
        event.preventDefault();
        input.value = state.query + event.key;
        updateSearch(input.value);
        focusSearch();
      }
      return;
    }
    if (event.key === ' ' && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      toggleApps(event);
      return;
    }
    if (state.mode === 'apps' && !event.ctrlKey && !event.altKey && !event.metaKey) {
      if (['ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown'].includes(event.key)) {
        event.preventDefault();
        const button = event.key === 'ArrowLeft' || event.key === 'PageUp' ? $('#apps-prev') : $('#apps-next');
        if (!button.disabled) button.click();
        return;
      }
      if (!event.shiftKey) {
        const slot = quickAppSlot(event);
        if (slot >= 1 && slot <= 12) {
          const app = filteredApps()[state.appPage * appPageSize() + slot - 1];
          if (app) {
            event.preventDefault();
            activateApp(app);
            return;
          }
        }
      }
    }
    if (state.mode === 'apps' && /^[a-zA-Z0-9]$/.test(event.key) && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      input.value = event.key;
      updateSearch(event.key);
      focusSearch();
      return;
    }
    if (event.key === '/' || event.key === 'F3') { event.preventDefault(); focusSearch(); return; }
    if (event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key.length === 1) {
      const key = keyByChar(event.key);
      if (!key) return;
      event.preventDefault();
      if (key.state === 'unbound') {
        // 未绑定的键没有动作可执行，转成搜索输入，避免"按键没反应"
        input.value = event.key;
        updateSearch(event.key);
        focusSearch();
        return;
      }
      pressKey(event.key);
    }
  });

  $('#toolbox').addEventListener('click', (event) => {
    switchMode(state.mode === 'toolbox' ? 'actions' : 'toolbox', event.isTrusted && event.detail > 0);
  });
  $('#mode-actions').addEventListener('click', (event) => switchMode('actions', event.isTrusted && event.detail > 0));
  $('#mode-apps').addEventListener('click', (event) => switchMode('apps', event.isTrusted && event.detail > 0));
  const showPage = page => {
    state.appPage = page;
    renderApps();
    loadAppIcons();
    focusSearch();
  };
  appGestures = installLaunchpadGestures({
    viewport: $('#apps-viewport'), grid: $('#apps-grid'), folderBar: $('#app-folder-bar'),
    current: () => state.appPage,
    last: () => Math.ceil(filteredApps().length / appPageSize()) - 1,
    tiles: page => currentPageApps(page).map(appTile).join(''),
    show: showPage,
    activate: index => activateApp(currentPageApps()[index]),
    context: index => {
      const item = currentPageApps()[index];
      if (appFolder) rearrangeApp(item, null, 'extract');
      else if (item.children) {
        enterFolder(item);
        $('#app-folder-name').select();
      } else {
        state.appPage = 0;
        rearrangeApp(item, state.apps[0], 'before');
      }
    },
    move: (page, slot, target, action) => {
      const next = action === 'end' ? currentPageApps(state.appPage + 1)[0] : currentPageApps()[target];
      rearrangeApp(currentPageApps(page)[slot], next, action);
    }
  });
  $('#apps-dots').addEventListener('click', event => {
    const dot = event.target.closest('[data-page]');
    if (dot) appGestures.go(Number(dot.dataset.page));
  });
  $('#apps-prev').addEventListener('click', () => appGestures.go(state.appPage - 1));
  $('#apps-next').addEventListener('click', () => appGestures.go(state.appPage + 1));
  $('#app-folder-back').addEventListener('click', leaveFolder);
  $('#apps-panel').addEventListener('click', event => {
    if (appFolder && event.target === $('#apps-panel')) leaveFolder();
  });
  $('#app-folder-name').addEventListener('keydown', event => {
    event.stopPropagation();
    if (event.isComposing) return;
    if (event.key === 'Escape') event.target.value = appFolder.name;
    if (['Enter','Escape'].includes(event.key)) focusSearch();
  });
  $('#app-folder-name').addEventListener('change', event => {
    if (!appFolder) return;
    const name = event.target.value.trim();
    if (name && name !== appFolder.name) {
      appFolder.name = name;
      saveLayout();
    }
    event.target.value = appFolder.name;
  });
  $('#app-folder-release').addEventListener('click', () => {
    const page = Math.floor(state.apps.indexOf(appFolder) / appPageSize());
    state.apps.splice(state.apps.indexOf(appFolder), 1, ...appFolder.children);
    appFolder = null;
    saveLayout();
    showPage(page);
  });
  window.addEventListener('resize', () => {
    appGestures.cancel();
    if (state.mode === 'apps' && !state.query) {
      renderApps();
      loadAppIcons();
    }
  });
  listen($('#apps-retry'), 'click', loadApps);
  /* ---- 悬浮板自由拖动（空白区域 / 顶栏可拖，双击顶栏空白处回中） ---- */
  const panelDragState = {
    pending: false,
    active: false,
    pointerId: 0,
    startX: 0,
    startY: 0,
    frame: 0,
    suppressClickUntil: 0
  };
  const PANEL_DRAG_BLOCKED = 'button, input, textarea, select, a, .key, .app-item, .tool-item, .command-item, .search-field, .panel-modes, .panel-more-menu, .panel-more-submenu, .binding-card, .recent-context, .panel-guide, .update-card, .ocr-panel, .poster-card, .preset-card';
  const canDragPanelFrom = (target) => {
    if (presentation !== 'window') return false;
    if (dragState.source || bindingState.busy || bindingEditorOpen()) return false;
    if (!$('#update-dialog').hidden || !$('#conflict-dialog')?.hidden || !$('#poster-dialog')?.hidden || !$('#ocr-panel').hidden || !$('#translate-panel').hidden) return false;
    if (!target || typeof target.closest !== 'function') return false;
    return !target.closest(PANEL_DRAG_BLOCKED);
  };
  const stopPanelDrag = (commit = true) => {
    if (!panelDragState.pending && !panelDragState.active) return;
    const wasActive = panelDragState.active;
    const pointerId = panelDragState.pointerId;
    panelDragState.pending = false;
    panelDragState.active = false;
    cancelAnimationFrame(panelDragState.frame);
    panelDragState.frame = 0;
    $('#panel').classList.remove('is-panel-dragging');
    if ($('#panel').hasPointerCapture?.(pointerId)) {
      try { $('#panel').releasePointerCapture(pointerId); } catch {}
    }
    if (wasActive) {
      panelDragState.suppressClickUntil = performance.now() + 250;
      if (commit) window.suira.quick.dragEnd?.();
    }
  };
  $('#panel').addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !canDragPanelFrom(event.target)) return;
    panelDragState.pending = true;
    panelDragState.active = false;
    panelDragState.pointerId = event.pointerId;
    panelDragState.startX = event.clientX;
    panelDragState.startY = event.clientY;
  });
  $('#panel').addEventListener('pointermove', (event) => {
    if ((!panelDragState.pending && !panelDragState.active) || event.pointerId !== panelDragState.pointerId) return;
    if (!panelDragState.active) {
      if (Math.hypot(event.clientX - panelDragState.startX, event.clientY - panelDragState.startY) < 4) return;
      panelDragState.pending = false;
      panelDragState.active = true;
      keyMotion?.clear();
      closeMoreMenu(false);
      closeRecentContext();
      try { $('#panel').setPointerCapture(event.pointerId); } catch {}
      $('#panel').classList.add('is-panel-dragging');
      window.suira.quick.dragStart?.();
    }
    event.preventDefault();
    if (!panelDragState.frame) {
      panelDragState.frame = requestAnimationFrame(() => {
        panelDragState.frame = 0;
        if (panelDragState.active) window.suira.quick.dragMove?.();
      });
    }
  });
  $('#panel').addEventListener('pointerup', (event) => {
    if (event.pointerId === panelDragState.pointerId) stopPanelDrag(true);
  });
  $('#panel').addEventListener('pointercancel', (event) => {
    if (event.pointerId === panelDragState.pointerId) stopPanelDrag(true);
  });
  $('#panel').addEventListener('lostpointercapture', () => {
    if (panelDragState.active) stopPanelDrag(true);
  });
  $('.panel-head')?.addEventListener('dblclick', (event) => {
    if (canDragPanelFrom(event.target)) window.suira.quick.resetPosition?.();
  });

  $('#panel-body').addEventListener('click', (event) => {
    if (performance.now() < panelDragState.suppressClickUntil) return;
    // A click on the glass returns to key bindings. Only explicit search affordances enter text mode.
    if (state.mode === 'actions' && !state.query && !event.target.closest(PANEL_DRAG_BLOCKED)) {
      input.blur();
      setSearchExpanded(false);
    }
  });

  $('#ocr-close').addEventListener('click', closeOcr);

  /* ---- 键位绑定编辑器 ---- */
  $('#binding-close').addEventListener('click', closeBindingEditor);
  $('#binding-back').addEventListener('click', () => showBindingView('categories'));
  $('#binding-editor').addEventListener('click', (event) => {
    if (event.target === $('#binding-editor')) closeBindingEditor();
  });
  $('#immersive-back').addEventListener('click',toggleApps);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Alt') $('#panel')?.classList.add('is-alt-reveal');
  });
  document.addEventListener('keyup', (event) => {
    if (event.key === 'Alt') $('#panel')?.classList.remove('is-alt-reveal');
  });
  window.addEventListener('blur', () => {
    $('#panel')?.classList.remove('is-alt-reveal');
  });
  $('#presentation-toggle').addEventListener('click',()=>changePresentation());
  window.suira.quick.onPresentation?.(syncPresentation);
  window.suira.quick.presentation?.().then(syncPresentation).catch(()=>{});
  $('#binding-app').addEventListener('click', () => {$('#binding-app-search').value='';showBindingView('apps');});
  $('#binding-app-browse').addEventListener('click',()=>pickAndBind('app'));
  $('#binding-app-refresh').addEventListener('click',()=>refreshBindingApps(true));
  $('#binding-app-search').addEventListener('input',()=>{
    bindingAppRevision++;clearTimeout(bindingAppTimer);bindingApps=[];renderBindingApps();
    bindingAppTimer=setTimeout(()=>refreshBindingApps(),90);
  });
  $('#binding-app-search').addEventListener('keydown',event=>{
    if(event.isComposing||event.keyCode===229)return;
    if(event.key==='ArrowDown'||event.key==='ArrowUp'){
      event.preventDefault();if(!bindingApps.length)return;
      bindingAppIndex=Math.max(0,Math.min(bindingApps.length-1,bindingAppIndex+(event.key==='ArrowDown'?1:-1)));
      $$('#binding-app-list button').forEach((button,index)=>{button.classList.toggle('is-selected',index===bindingAppIndex);button.setAttribute('aria-selected',String(index===bindingAppIndex));});
      $('#binding-app-list button.is-selected')?.scrollIntoView({block:'nearest'});
    }else if(event.key==='Enter'){event.preventDefault();bindIndexedApp(bindingAppIndex);}
  });
  $('#binding-folder').addEventListener('click', () => {
    if (typeof window.suira.panel.listFolders === 'function') {
      $('#binding-folder-search').value = '';
      Object.assign(bindingFolderState, { dir: '', current: null, parentPath: '', folders: [], index: 0, total: 0, truncated: false, loading: true });
      updateFolderControls();
      renderBindingFolders();
      showBindingView('folders');
    } else {
      pickAndBind('folder');
    }
  });
  $('#binding-folder-browse').addEventListener('click', () => pickAndBind('folder', bindingFolderState.dir ? { defaultPath: bindingFolderState.dir } : {}));
  $('#binding-folder-up').addEventListener('click', () => {
    if (bindingFolderState.loading || !bindingFolderState.parentPath) return;
    navigateBindingFolder(bindingFolderState.parentPath, { focusSearch: true });
  });
  $('#binding-folder-bind-current').addEventListener('click', () => {
    if (bindingFolderState.loading || !bindingFolderState.current?.path) return;
    setKeyBinding({ type: 'folder', target: bindingFolderState.current.path, name: bindingFolderState.current.name });
  });
  $('#binding-folder-search').addEventListener('input', () => {
    const raw = $('#binding-folder-search').value;
    bindingFolderRevision++; clearTimeout(bindingFolderTimer);
    if (looksLikeFolderPath(raw)) {
      bindingFolderState.loading = false;
      bindingFolderState.folders = []; bindingFolderState.index = 0;
      renderBindingFolders();
      updateFolderControls();
      $('#binding-folder-status').textContent = '按回车直接绑定输入的文件夹路径';
      return;
    }
    bindingFolderState.loading = true;
    bindingFolderState.folders = []; bindingFolderState.index = 0; renderBindingFolders();
    $('#binding-folder-status').textContent = '正在筛选文件夹…';
    bindingFolderTimer = setTimeout(() => refreshBindingFolders(bindingFolderState.dir), 90);
  });
  $('#binding-folder-search').addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (bindingFolderState.loading || looksLikeFolderPath($('#binding-folder-search').value) || !bindingFolderState.folders.length) return;
      bindingFolderState.index = Math.max(0, Math.min(bindingFolderState.folders.length - 1, bindingFolderState.index + (event.key === 'ArrowDown' ? 1 : -1)));
      $$('#binding-folder-list .binding-folder-row').forEach((row, index) => {
        const active = index === bindingFolderState.index;
        row.classList.toggle('is-selected', active);
        const btn = $('.binding-folder-select', row);
        if (btn) active ? btn.setAttribute('aria-current', 'true') : btn.removeAttribute('aria-current');
      });
      const current = bindingFolderState.folders[bindingFolderState.index];
      if (current) $('#binding-folder-status').textContent = `已选中「${current.name}」，按回车直接绑定`;
      $('#binding-folder-list .binding-folder-row.is-selected')?.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter') {
      event.preventDefault();
      bindFolderFromInput();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      closeBindingEditor();
    }
  });
  $('#binding-file').addEventListener('click', () => pickAndBind('file'));
  $$('#binding-categories [data-binding-kind]').forEach(button => {
    $('.binding-kind-icon', button).innerHTML = BINDING_GLYPHS[button.dataset.bindingKind] || GLYPHS.capture;
  });
  $('#binding-tools').addEventListener('click', () => showBindingView('tools'));
  $('#binding-recipes').addEventListener('click',async()=>{showBindingView('recipes');const host=$('#binding-recipe-list');host.textContent='正在读取…';try{const recipes=await window.suira.recipes.list();if(bindingState.view!=='recipes')return;host.replaceChildren(...recipes.map(recipe=>{const button=document.createElement('button');button.type='button';button.textContent=recipe.title;button.title=recipe.description;button.onclick=()=>setKeyBinding({type:'recipe',id:recipe.id,name:recipe.title});return button;}));}catch(error){host.textContent=error.message;}});
  $('#binding-recipe-settings').onclick=()=>window.suira.quick.showMain('settings:tools');
  $('#binding-url').addEventListener('click', () => {
    showBindingView('url');
  });
  $$('[data-quicklink-var]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const inputEl = $('#binding-url-input');
      const token = chip.dataset.quicklinkVar || '';
      if (!inputEl || !token) return;
      const start = inputEl.selectionStart ?? inputEl.value.length;
      const end = inputEl.selectionEnd ?? inputEl.value.length;
      inputEl.value = inputEl.value.slice(0, start) + token + inputEl.value.slice(end);
      inputEl.focus();
      inputEl.setSelectionRange(start + token.length, start + token.length);
    });
  });
  listen($('#binding-url-save'), 'click', async () => {
    const value = $('#binding-url-input').value.trim();
    if (!value) { toast('先粘贴要绑定的网址', 'error'); return; }
    // 不带协议的网址按 https 处理，同时完整保留 {selection}/{clipboard}/{query} 动态模板变量
    const withProto = /^[a-z][a-z\d+.-]*:\/\//i.test(value) || /^(?:javascript|data|file):/i.test(value)
      ? value
      : `https://${value}`;
    const probe = withProto.replace(/\{(selection|clipboard|query)\}/gi, 'suira_var');
    try {
      const parsed = new URL(probe);
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error();
    } catch { toast('请输入有效的 http 或 https 网页地址', 'error'); return; }
    await setKeyBinding({ type: 'url', target: withProto });
  });
  $('#binding-url-input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); $('#binding-url-save').click(); }
    if (event.key === 'Escape') { event.preventDefault(); closeBindingEditor(); }
  });
  $('#binding-clear').addEventListener('click', () => setKeyBinding(null));

  $('#translate-close').addEventListener('click', closeTranslate);
  // 换目标语言：拿同一段原文再翻一次，不重新取词
  listen($('#translate-target'), 'change', async (event) => {
    const source = $('#translate-panel').dataset.sourceText || '';
    if (!source.trim()) return;
    const target = event.target.value;
    const revision = ++translateRevision;
    toast('正在翻译…');
    try {
      const result = await window.suira.translate.run({ text: source, target });
      if (revision !== translateRevision) return;
      if (!result?.ok) { toast(result?.error || '翻译失败', 'error'); return; }
      $('#translate-text').value = result.text;
      toast('已重新翻译');
    } catch (error) {
      if (revision === translateRevision) toast(error?.message || '翻译失败', 'error');
    }
  });
  listen($('#translate-copy'), 'click', async () => {
    const text = $('#translate-text').value;
    if (!text.trim()) { toast('没有可复制的译文', 'error'); return; }
    const saved = await window.suira.content.addText({ text, title: '译文', source: 'translate' });
    if (!saved?.ok) { toast(saved?.error || '保存失败', 'error'); return; }
    const result = await window.suira.actions.run(saved.item.id, 'output.copy');
    if (result?.ok) { toast('译文已复制', '', true); closeTranslate(); }
    else toast(result?.error || '复制失败', 'error');
  });
  listen($('#translate-shelf'), 'click', async () => {
    const text = $('#translate-text').value;
    if (!text.trim()) { toast('没有可加入任务的译文', 'error'); return; }
    window.SuiraUI?.deliverPulse?.($('#translate-shelf'), { direction: 'up' });
    const result = await window.suira.ocrWindow.toShelf({ text, title: '译文', translated: true });
    if (result?.canceled) return;
    if (result?.ok) { toast(result.message || '已加入任务'); closeTranslate(); }
    else toast(result?.error || '加入失败', 'error');
  });
  listen($('#translate-original'), 'click', async () => {
    const itemId = $('#translate-panel').dataset.itemId || '';
    if (!itemId) { toast('找不到这张图的来源', 'error'); return; }
    const result = await window.suira.content.openOriginal(itemId);
    if (!result?.ok) toast(result?.error || '无法打开原图', 'error');
  });
  listen($('#ocr-original'), 'click', async () => {
    // 识别结果的来源图片：面板只持有 itemId，打开原图交给主进程，
    // 避免在渲染层拼 file:// 路径（之前这里没有任何 handler，点了必报错）
    const itemId = $('#ocr-panel').dataset.itemId || '';
    if (!itemId) { toast('找不到这张识别结果的来源图片', 'error'); return; }
    const result = await window.suira.content.openOriginal(itemId);
    if (!result?.ok) toast(result?.error || '无法打开原图', 'error');
  });
  listen($('#ocr-copy'), 'click', async () => {
    const text = $('#ocr-text').value;
    if (!text.trim()) { toast('没有可复制的文字', 'error'); return; }
    const saved = await window.suira.content.addText({ text, title: '识别文字', source: 'ocr' });
    if (!saved?.ok) { toast(saved?.error || '保存失败', 'error'); return; }
    const result = await window.suira.actions.run(saved.item.id, 'output.copy');
    if (result?.ok) { toast('识别文字已复制', '', true); closeOcr(); } else toast(result?.error || '复制失败', 'error');
  });
  listen($('#ocr-merge'), 'click', async () => {
    const text = $('#ocr-text').value;
    if (!text.trim()) { toast('没有可整理的文字', 'error'); return; }
    const saved = await window.suira.content.addText({ text, title: '识别文字', source: 'ocr' });
    if (!saved?.ok) { toast(saved?.error || '保存失败', 'error'); return; }
    const result = await window.suira.actions.run(saved.item.id, 'text.merge-lines');
    if (result?.ok && result.output) { $('#ocr-text').value = result.output.text; toast('已合并换行'); }
    else toast(result?.error || '处理失败', 'error');
  });
  let quickTableUnlockReason = '';
  $('#quick-table-close')?.addEventListener('click', () => { const el = $('#quick-table-preview'); if (el) el.hidden = true; });
  $('#quick-table-unlock')?.addEventListener('click', () => {
    window.suiraShowProBlock?.({ proRequired: true, message: quickTableUnlockReason || '「提取表格」复制到 Excel / Markdown 属于随序 Pro 权益。' });
  });
  listen($('#ocr-extract-table'), 'click', async (event) => {
    const copyFormat = event.shiftKey ? 'markdown' : 'excel';
    const itemId = $('#ocr-panel').dataset.itemId || '';
    const payload = itemId ? { itemId, copyFormat } : { fromClipboard: true, copyFormat };
    toast('正在识别二维表格结构…');
    const res = await window.suira.ocr.extractTable(payload);
    if (!res?.ok) { toast(res?.error || '表格提取失败', 'error'); return; }
    if (res.isTable && res.proPreviewOnly) {
      const box = $('#quick-table-preview');
      if (box) {
        $('#quick-table-title').textContent = `已识别 ${res.rowCount}×${res.colCount} 表格（预览）`;
        $('#quick-table-body').textContent = res.markdown || res.tsv || '';
        quickTableUnlockReason = res.proMessage || '';
        box.hidden = false;
      }
      toast(`已预览 ${res.rowCount}×${res.colCount} 表格 · 解锁 Pro 一键复制`);
      return;
    }
    const previewBox = $('#quick-table-preview');
    if (previewBox) previewBox.hidden = true;
    if (res.isTable) {
      $('#ocr-text').value = res.markdown || res.tsv;
      toast(copyFormat === 'markdown'
        ? `已复制 ${res.rowCount}×${res.colCount} Markdown 表格`
        : `已提取 ${res.rowCount}×${res.colCount} 表格，可直接粘进 Excel`, '', true);
    } else if (res.code) {
      $('#ocr-text').value = res.code;
      toast(res.copied ? '未检测到表格，已按缩进还原代码并复制' : '未检测到表格，已还原代码缩进');
    } else {
      toast('未检测到表格结构', 'error');
    }
  });

  const posterSvgCache = new Map();
  let posterStudioState = { skin: 'frost', aspect: '16:9' };

  function serializeStyledSvg(svgEl) {
    const clone = svgEl.cloneNode(true);
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    const origNodes = [svgEl, ...svgEl.querySelectorAll('*')];
    const cloneNodes = [clone, ...clone.querySelectorAll('*')];
    const props = ['stop-color', 'stop-opacity', 'fill', 'fill-opacity', 'stroke', 'stroke-opacity', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'opacity', 'font-family', 'font-size', 'font-weight', 'letter-spacing'];
    for (let i = 0; i < origNodes.length; i += 1) {
      const src = origNodes[i], dst = cloneNodes[i];
      if (!dst || src.nodeType !== 1) continue;
      const cs = getComputedStyle(src);
      const tag = src.tagName.toLowerCase();
      if (tag === 'stop') {
        const sc = cs.getPropertyValue('stop-color');
        const so = cs.getPropertyValue('stop-opacity');
        if (sc) dst.setAttribute('stop-color', sc);
        if (so && so !== '1') dst.setAttribute('stop-opacity', so);
      } else if (tag !== 'svg' && tag !== 'defs' && !tag.endsWith('gradient')) {
        for (const p of props) {
          if (p.startsWith('stop-')) continue;
          const v = cs.getPropertyValue(p);
          if (!v || v === 'none' && p === 'stroke' || v === 'normal' && p === 'letter-spacing') continue;
          if (p === 'fill' && dst.getAttribute('fill')?.startsWith('url(')) continue;
          if (p === 'stroke' && dst.getAttribute('stroke')?.startsWith('url(')) continue;
          dst.style.setProperty(p, v);
        }
      }
      dst.removeAttribute('class');
    }
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(clone));
  }

  function loadImageUrl(src) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = src;
    });
  }

  let posterBrandCache = null;

  function buildUntaintedBrandSvgUrl() {
    const cs = getComputedStyle(document.documentElement);
    const tok = (k) => cs.getPropertyValue(k).trim() || 'currentColor';
    const cA = tok('--poster-brand-a'), cB = tok('--poster-brand-b'), cC = tok('--poster-brand-c');
    const wA = tok('--poster-brand-wing-a'), wB = tok('--poster-brand-wing-b');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">` +
      `<defs>` +
      `<linearGradient id="bg" x1="54" y1="28" x2="458" y2="484" gradientUnits="userSpaceOnUse">` +
      `<stop offset="0%" stop-color="${cA}"/><stop offset="48%" stop-color="${cB}"/><stop offset="100%" stop-color="${cC}"/>` +
      `</linearGradient>` +
      `<linearGradient id="wt" x1="580" y1="740" x2="1740" y2="1480" gradientUnits="userSpaceOnUse">` +
      `<stop offset="0%" stop-color="${wA}"/><stop offset="100%" stop-color="${wB}"/>` +
      `</linearGradient>` +
      `</defs>` +
      `<rect x="16" y="16" width="480" height="480" rx="116" fill="url(#bg)"/>` +
      `<g transform="translate(256,256) scale(0.245) translate(-1080,-1377)">` +
      `<path fill="url(#wt)" fill-opacity="0.78" d="M1383.7 1259.7A133.9 133.9 0 0 1 1574.2 1422.6L1501.3 1624.2A234.4 234.4 0 0 1 1347.6 1769.1L539.4 2009A100.4 100.4 0 0 1 416.8 1877.3L477.7 1715.8A178.6 178.6 0 0 1 603.4 1605.1L1337.6 1430.1A100.4 100.4 0 0 0 1383.7 1259.7Z"/>` +
      `<path fill="url(#wt)" d="M776.3 1494.3A133.9 133.9 0 0 1 585.8 1331.4L658.7 1129.8A234.4 234.4 0 0 1 812.4 984.9L1620.6 745A100.4 100.4 0 0 1 1743.2 876.7L1682.3 1038.2A178.6 178.6 0 0 1 1556.6 1148.9L822.4 1323.9A100.4 100.4 0 0 0 776.3 1494.3Z"/>` +
      `</g></svg>`;
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  async function collectPosterAssets() {
    const icons = {};
    const tasks = [];
    let brandIcon = posterBrandCache;
    if (!brandIcon) {
      tasks.push(loadImageUrl(buildUntaintedBrandSvgUrl()).then((img) => {
        if (img) { posterBrandCache = img; brandIcon = img; }
      }));
    }

    for (const btn of $$('.key', $('#key-grid'))) {
      const k = btn.dataset.key;
      const st = btn.dataset.state;
      if (!k || (st !== 'bound' && st !== 'custom')) continue;
      const appImg = btn.querySelector('.key-app-icon img');
      if (appImg && appImg.complete && appImg.naturalWidth > 0 && /^data:image\//i.test(appImg.getAttribute('src') || appImg.src || '')) {
        icons[k] = appImg;
        continue;
      }
      const svg = btn.querySelector('.suira-art svg.art-svg');
      if (svg) {
        const artId = btn.querySelector('.suira-art')?.dataset.artId || btn.dataset.action || k;
        const cacheKey = `${artId}:${document.documentElement.dataset.resolvedTheme || ''}`;
        if (posterSvgCache.has(cacheKey)) {
          icons[k] = posterSvgCache.get(cacheKey);
        } else {
          const url = serializeStyledSvg(svg);
          tasks.push(loadImageUrl(url).then((img) => {
            if (img) {
              posterSvgCache.set(cacheKey, img);
              icons[k] = img;
            }
          }));
        }
      }
    }
    if (tasks.length) await Promise.all(tasks);
    return { icons, brandIcon };
  }

  async function openKeymapPoster() {
    const dialogEl = $('#poster-dialog');
    const canvasEl = $('#poster-canvas');
    if (!dialogEl || !canvasEl || !window.SuiraKeymapPoster) {
      toast('键位名片组件未就绪', 'error');
      return;
    }
    const recipes = await window.suira.recipes?.list?.().catch(() => []);
    const customRecipes = (Array.isArray(recipes) ? recipes : []).filter(r => String(r?.id || '').startsWith('user.'));
    let assets = { icons: {}, brandIcon: null };
    let frame;
    const syncStudioButtons = () => {
      $$('.poster-skin-btn', dialogEl).forEach(btn => btn.setAttribute('aria-pressed', String(btn.dataset.posterSkin === posterStudioState.skin)));
      $$('.poster-aspect-btn', dialogEl).forEach(btn => btn.setAttribute('aria-pressed', String(btn.dataset.posterAspect === posterStudioState.aspect)));
    };
    function paint() {
      frame = 0;
      const privateNames = Boolean($('#poster-private')?.checked);
      const hideEmpty = Boolean($('#poster-hide-empty')?.checked);
      const showQr = $('#poster-qr') ? Boolean($('#poster-qr').checked) : true;
      const persona = $('#poster-persona')?.value || 'auto';
      const customSlogan = $('#poster-slogan')?.value?.trim();
      const defaultSlogan = state.globalEnabled ? 'Alt + 按键 · 随时直达我的高频工具' : '打开随手面板 · 按键直达高频工具';
      const skinMeta = window.SuiraKeymapPoster.POSTER_SKINS?.find(s => s.id === posterStudioState.skin);
      const model = window.SuiraKeymapPoster.buildPosterModel({
        keys: state.keys.map(k => privateNames && k.state === 'custom' ? { ...k, label: '自定义', hint: '' } : k),
        title: $('#poster-name')?.value?.trim() || '我的 38 键随序桌搭',
        subtitle: customSlogan || defaultSlogan,
        recipes: customRecipes,
        skin: posterStudioState.skin,
        aspect: posterStudioState.aspect,
        persona,
        hideEmpty,
        showQr,
        themeName: skinMeta?.name || '晴空磨砂'
      });
      const activeIcons = privateNames
        ? Object.fromEntries(Object.entries(assets.icons).filter(([k]) => state.keys.find(item => item.key === k)?.state !== 'custom'))
        : assets.icons;
      window.SuiraKeymapPoster.renderKeymapPoster(canvasEl, model, {
        scale: Number($('#poster-size')?.value) || 2,
        document,
        skin: posterStudioState.skin,
        icons: activeIcons,
        brandIcon: assets.brandIcon
      });
    }
    const schedulePaint = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { if (!dialogEl.hidden) paint(); });
    };
    const controls = dialogEl.querySelector('.poster-controls');
    controls.oninput = schedulePaint;
    controls.onchange = schedulePaint;
    controls.onclick = (event) => {
      const skinBtn = event.target.closest('.poster-skin-btn');
      if (skinBtn) {
        posterStudioState.skin = skinBtn.dataset.posterSkin || 'frost';
        syncStudioButtons();
        schedulePaint();
        return;
      }
      const aspectBtn = event.target.closest('.poster-aspect-btn');
      if (aspectBtn) {
        posterStudioState.aspect = aspectBtn.dataset.posterAspect || '16:9';
        syncStudioButtons();
        schedulePaint();
      }
    };
    canvasEl.flush = () => { if (frame) { cancelAnimationFrame(frame); paint(); } };
    syncStudioButtons();
    dialogEl.hidden = false;
    paint();
    $('#poster-copy')?.focus();
    collectPosterAssets().then((loaded) => {
      assets = loaded;
      if (!dialogEl.hidden) paint();
    }).catch(() => {});
  }
  function closeKeymapPoster() {
    const dialogEl = $('#poster-dialog');
    if (dialogEl) {
      dialogEl.hidden = true;
      const controls = dialogEl.querySelector('.poster-controls');
      if (controls) { controls.oninput = null; controls.onchange = null; controls.onclick = null; }
      $('#poster-canvas').flush = null;
      $('#poster-canvas').width = 1;
      ($('#quick-poster')?.offsetParent ? $('#quick-poster') : $('#panel-more'))?.focus();
    }
  }
  $('#poster-close')?.addEventListener('click', closeKeymapPoster);
  $('#poster-dialog')?.addEventListener('click', (event) => {
    if (event.target === $('#poster-dialog')) closeKeymapPoster();
  });
  $('#poster-dialog')?.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'Escape') { event.preventDefault(); closeKeymapPoster(); }
    if (event.key === 'Tab') {
      const inputs = [...event.currentTarget.querySelectorAll('button,input,select')].filter(el => !el.disabled && el.offsetParent !== null);
      if (inputs.length && event.target === (event.shiftKey ? inputs[0] : inputs.at(-1))) {
        event.preventDefault();
        (event.shiftKey ? inputs.at(-1) : inputs[0]).focus();
      }
    }
  });
  listen($('#poster-copy'), 'click', async () => {
    const canvasEl = $('#poster-canvas');
    if (!canvasEl) return;
    canvasEl.flush?.();
    const dataUrl = canvasEl.toDataURL('image/png');
    const res = await window.suira.panel.copyPoster(dataUrl);
    if (res?.ok) { toast('键位名片已复制，可直接粘贴分享', '', true); closeKeymapPoster(); }
    else toast(res?.error || '复制海报失败', 'error');
  });
  listen($('#poster-save'), 'click', async () => {
    const canvasEl = $('#poster-canvas');
    if (!canvasEl) return;
    canvasEl.flush?.();
    const dataUrl = canvasEl.toDataURL('image/png');
    const res = await window.suira.panel.savePoster(dataUrl);
    if (res?.ok) { toast('桌搭海报 PNG 已保存', '', true); closeKeymapPoster(); }
    else if (!res?.canceled) toast(res?.error || '保存海报失败', 'error');
  });
  listen($('#poster-export-pack'), 'click', async () => { await exportKeymapFile(); });
  listen($('#quick-poster'), 'click', async () => { await openKeymapPoster(); });

  /* ---------- 一键装填职业模板 ---------- */
  let presetSelectedId = 'balanced';
  let presetApplying = false;

  async function openPresetDialog() {
    const dialogEl = $('#preset-dialog');
    const listEl = $('#preset-list');
    if (!dialogEl || !listEl) return;
    const [data, settings] = await Promise.all([
      window.suira.onboarding?.presets?.().catch(() => null),
      window.suira.settings?.get?.().catch(() => null)
    ]);
    const presets = Array.isArray(data?.presets) ? data.presets : [];
    if (!presets.length) { toast('职业模板尚未就绪', 'error'); return; }
    presetSelectedId = presets.some(p => p.id === settings?.onboardingPreset)
      ? settings.onboardingPreset
      : presets[0].id;
    listEl.innerHTML = presets.map((p) => `
      <button type="button" class="preset-item" role="radio" data-preset-id="${escapeHtml(p.id)}" aria-checked="${String(p.id === presetSelectedId)}">
        <div class="preset-item-head">
          <b>${escapeHtml(p.name)}</b>
          <span class="preset-badge">${escapeHtml(p.badge || '模板')}</span>
        </div>
        <p>${escapeHtml(p.summary)}</p>
        <div class="preset-tags">${(p.highlights || []).slice(0, 2).map(h => `<span>${escapeHtml(h)}</span>`).join('')}</div>
      </button>
    `).join('');
    listEl.onclick = (event) => {
      const btn = event.target.closest('.preset-item');
      if (!btn) return;
      presetSelectedId = btn.dataset.presetId;
      $$('.preset-item', listEl).forEach(el => el.setAttribute('aria-checked', String(el.dataset.presetId === presetSelectedId)));
    };
    dialogEl.hidden = false;
    $('#preset-apply')?.focus();
  }
  function closePresetDialog() {
    const dialogEl = $('#preset-dialog');
    if (dialogEl) {
      dialogEl.hidden = true;
      ($('#quick-presets')?.offsetParent ? $('#quick-presets') : $('#panel-more'))?.focus();
    }
  }
  $('#preset-close')?.addEventListener('click', closePresetDialog);
  $('#preset-cancel')?.addEventListener('click', closePresetDialog);
  $('#preset-dialog')?.addEventListener('click', (event) => {
    if (event.target === $('#preset-dialog')) closePresetDialog();
  });
  $('#preset-dialog')?.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'Escape') { event.preventDefault(); closePresetDialog(); }
  });
  listen($('#preset-apply'), 'click', async () => {
    if (presetApplying) return;
    presetApplying = true;
    const prevBound = new Set(state.keys.filter(k => k.state === 'bound' || k.state === 'custom').map(k => k.key));
    try {
      const res = await window.suira.onboarding?.apply?.({ presetId: presetSelectedId });
      if (!res?.ok) { toast(res?.error || '装填模板失败', 'error'); return; }
      if (res.settings) syncMaterial(res.settings);
      await loadState();
      const added = state.keys.filter(k => (k.state === 'bound' || k.state === 'custom') && !prevBound.has(k.key)).map(k => k.key);
      closePresetDialog();
      if (added.length) flashKeyBounce(added);
      else flashKeyBounce(['1', '2', '3']);
      const chosenName = $(`.preset-item[data-preset-id="${presetSelectedId}"] b`)?.textContent || '职业模板';
      toast(`已装填「${chosenName}」，可点右下角「晒键位」生成名片`, '', true);
    } finally {
      presetApplying = false;
    }
  });
  listen($('#quick-presets'), 'click', async () => { await openPresetDialog(); });
  async function exportKeymapFile() {
    const res = await window.suira.panel.exportKeymap();
    if (res?.ok) {
      const stripped = res.stats?.strippedLocalCount ? `（已自动脱敏 ${res.stats.strippedLocalCount} 项本机路径）` : '';
      toast(`已导出${res.stats.overrideCount} 个键位和 ${res.stats.recipeCount} 个组合动作${stripped}`, '', true);
    } else if (!res?.canceled) {
      toast(res?.error || '导出键位包失败', 'error');
    }
  }
  async function importKeymapFile() {
    const res = await window.suira.panel.importKeymap();
    if (res?.ok) {
      await loadState();
      toast(`已导入「${res.name || '键位包'}」（${res.stats?.importedBindings || 0} 键 · ${res.stats?.importedRecipes || 0} 组合动作）`, '', true);
    } else if (!res?.canceled) {
      toast(res?.error || '导入键位包失败', 'error');
    }
  }
  listen($('#ocr-shelf'), 'click', async () => {
    const text = $('#ocr-text').value;
    if (!text.trim()) { toast('没有可加入任务的文字', 'error'); return; }
    window.SuiraUI?.deliverPulse?.($('#ocr-shelf'), { direction: 'up' });
    const result = await window.suira.ocrWindow.toShelf({ text, title: '识别文字', translated: false });
    if (result?.canceled) return;
    if (result?.ok) { toast(result.message || '已加入任务'); closeOcr(); } else toast(result?.error || '加入失败', 'error');
  });

  window.suira.content.onChanged(() => {
    recentDirty = true;
    if (!document.hidden) {
      recentDirty = false;
      loadRecent();
    }
  });
  window.suira.panel.onChanged?.(() => {
    panelDirty = true;
    syncPanelKeys();
    if ($('#conflict-dialog')?.hidden === false) {
      window.suira.panel.conflicts().then(diag => {
        if (!$('#conflict-dialog').hidden) renderConflictList(diag);
      }).catch(() => {});
    }
  });
  // 主进程的「面板布局轮换」快捷键：动作 / 应用 / 工具箱 之间切换
  window.suira.quick.onMode((mode) => {
    if (mode === 'next') mode = adjacentMode();
    if (!['actions','apps','toolbox'].includes(mode)) return;
    cancelKeyDrag();
    closeBindingEditor(false);
    // IPC callers need the new mode in place before the next key arrives.
    switchMode(mode, false);
  });
  window.suira.quick.onPeek?.((active) => {
    state.peek = Boolean(active);
    $('#panel').dataset.peek = String(state.peek);
    const banner = $('#peek-banner');
    if (banner) banner.hidden = !state.peek;
    if (state.peek && state.mode !== 'actions') {
      clearSearch();
      setMode('actions');
    }
  });
  window.suira.quick.onPrepare(async ({token, mode, view}) => {
    void refreshPanelTone();
    const wasDirect = directApps;
    directApps = view === 'apps';
    if (directApps && $('#panel-guide').open) {
      $('#panel-guide').close();
      $('#panel-guide').hidden = true;
    }
    appFolder = null;
    appGestures.cancel();
    if (quicklinkDialog.open) quicklinkDialog.close();
    state.peek = false;
    $('#panel').dataset.peek = 'false';
    if ($('#peek-banner')) $('#peek-banner').hidden = true;
    window.SuiraUI?.dismissHints?.();
    window.SuiraGlassSelect?.close();
    await initialPanelLoad;
    closeMoreMenu(false);
    // The initial action grid is populated by loadState. Re-entering the same
    // mode would invalidate all key styles again just before the first paint.
    const reuseActions = mode === 'window' && presentation === 'window' &&
      state.mode === 'actions' &&
      !state.query && !$('#search').value && !$('#key-grid').hidden && $('#command-section').hidden;
    if (!reuseActions) {
      if (mode === 'window' || mode === 'fullscreen') syncPresentation({ mode });
      else await window.suira.quick.presentation?.().then(syncPresentation).catch(()=>{});
    }
    cancelKeyDrag();
    closeBindingEditor(false);
    clearTimeout(state.toastTimer);
    $('#toast').className = 'toast';
    // Reset the query without re-entering the old apps grid and starting another icon pass.
    const nextMode = directApps ? 'apps' : presentation === 'fullscreen' && !wasDirect && state.mode === 'apps' ? 'apps' : 'actions';
    state.appPage = 0;
    // Hiding an IME session need not deliver compositionend. Never carry that latch into a new invocation.
    state.composing = false;
    const sameGrid = reuseActions && nextMode === 'actions';
    if (sameGrid) {
      cancelCommands();
      $('#search').blur();
    } else {
      resetSearch();
      setMode(nextMode);
    }
    if(presentation==='fullscreen')loadImmersiveBackground();
    searchPointerNear = false; setSearchExpanded(state.mode === 'apps');
    closeOcr();
    closeTranslate();
    await document.fonts.ready;
    window.SuiraUI?.syncSelections?.();
    // The unchanged grid already has a painted frame. A hidden rAF can stall until
    // the timeout, so only wait for paint on initial load or a changed view.
    $('#panel').getBoundingClientRect();
    if (!sameGrid || !document.documentElement.dataset.panelPrepared) await new Promise(resolve => {
      const fallback = setTimeout(resolve, 40);
      requestAnimationFrame(() => { clearTimeout(fallback); setTimeout(resolve, 0); });
    });
    document.documentElement.dataset.panelPrepared=String(token);
    window.suira.quick.prepared(token);
  });
  window.suira.quick.onShown(() => {
    if (document.activeElement?.matches('#mode-actions,#mode-apps,#toolbox')) document.activeElement.blur();
    syncPanelKeys();
    loadAppIcons();
    closeRecentContext();
    selectionContext = null;
    derivedContext = null;
    if (recentDirty) {
      recentDirty = false;
      loadRecent();
    } else {
      renderRecentContext();
    }
    syncStatusRotation();
    if (!directApps) openGuide(null,true)?.catch(()=>{});
  });
}

reducedMotion.addEventListener('change', () => {
  if (reducedMotion.matches) keyMotion?.clear();
});
keyMotion=window.SuiraKeycapMotion?.attach($('#key-grid'),{
  suspended:() => reducedMotion.matches || dragState.active || bindingState.busy || bindingEditorOpen() || state.mode !== 'actions' || Boolean(state.query)
});
installEvents();
setMode('actions');
const initialPanelLoad=Promise.all([loadState(),loadRecent(),panelSettingsReady]);
