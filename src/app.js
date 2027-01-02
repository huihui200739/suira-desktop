'use strict';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const KIND_LABELS = { text: '文字', link: '链接', image: '图片', files: '文件', collection: '集合' };
const SOURCE_LABELS = { screenshot: '截图', clipboard: '剪贴板', ocr: '识别', user: '手动', derived: '整理', shelf: '任务' };

const state = {
  page: 'shelf',
  shelfViewMode: 'overview',
  sceneCollapsed: false,
  tasks: [],
  selectedTaskId: '',
  taskQuery: '',
  taskFilter: 'all',
  items: [],
  filter: 'all',
  query: '',
  settings: null,
  toastTimer: null,
  ocrBusy: new Set(),
  pinyinMatches: new Set(),
  previewId: ''
};

let shelfView = null;
let station = null;
let agentRadar = null;
let shelfPinyinTimer = null;
let shelfPinyinVersion = 0;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[char]));
}

function relativeTime(timestamp) {
  const delta = Date.now() - Number(timestamp || 0);
  if (delta < 60000) return '刚刚';
  if (delta < 3600000) return `${Math.floor(delta / 60000)} 分钟前`;
  if (delta < 86400000) return `${Math.floor(delta / 3600000)} 小时前`;
  return new Date(timestamp).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

let actionToastCtrl = null;
function ensureActionToast() {
  if (!actionToastCtrl && window.SuiraActionToast) {
    const host = $('#action-toast-host');
    if (host) actionToastCtrl = window.SuiraActionToast.mount(host);
  }
  return actionToastCtrl;
}

function showActionToast(payload) {
  const ctrl = ensureActionToast();
  if (ctrl) {
    ctrl.show(payload);
    return true;
  }
  showGlobalToast(payload?.title || payload?.message || '', payload?.type || '');
  return false;
}

const toastIcons = {
  saved: () => [window.suiraIcons.svg('check'), 'icon-copied'],
  task: () => [window.suiraIcons.svg('task_added'), 'icon-task-added'],
  pin: () => [window.suiraIcons.svg('pin'), 'icon-pinned'],
  favorite: () => [window.suiraIcons.svg('favorite'), 'icon-favorited'],
  unfavorite: () => [window.suiraIcons.svg('favorite'), 'icon-unfavorited']
};
function showGlobalToast(message, type = '', icon = '') {
  const el = $('#global-toast');
  if (window.SuiraUI) {
    state.toastTimer = window.SuiraUI.notify(el,message,{error:type === 'error',copied:type === 'copied'});
    if (el && Object.hasOwn(toastIcons, icon)) {
      const [svg, effect] = toastIcons[icon]();
      el.insertAdjacentHTML('afterbegin', svg);
      el.firstElementChild.classList.add(effect);
    }
    return;
  }
  el.textContent = message;
  el.className = `global-toast is-visible ${type}`.trim();
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => el.classList.remove('is-visible'), 2200);
}

let removeFeedbackTimer, removeCountdownTimer, undoPending=false;
let removals=[];
function showRemoveFeedback(message, {token,expiresAt}, refresh, focusTarget) {
  const now = Date.now();
  const totalMs = Math.max(1000, Number(expiresAt) - now);
  removals.push({message,token,expiresAt,totalMs,refresh,focusTarget});
  if(removals.length>10)removals.shift();
  renderRemoveFeedback();
}
function renderRemoveFeedback(finished) {
  const host = $('#remove-feedback'), button = $('#undo-remove'), fill = $('#undo-progress-fill');
  const hadFocus=document.activeElement===button, previous=removals.at(-1);
  clearTimeout(removeFeedbackTimer);
  clearInterval(removeCountdownTimer);
  removeFeedbackTimer = removeCountdownTimer = null;
  removals=removals.filter(entry=>entry.expiresAt>Date.now());
  const entry=removals.at(-1);
  host.hidden=!entry;button.setAttribute('aria-disabled',String(undoPending));
  if(!entry){
    button.onclick=null;
    button.textContent='撤销';
    if (fill) fill.style.width = '0%';
    if(hadFocus){
      const target=(finished||previous)?.focusTarget?.();
      (target?.checkVisibility()?target:$('#main-scroll')).focus({preventScroll:true});
    }
    return;
  }
  actionToastCtrl?.hide(false);
  const entryToken = entry.token;
  $('#remove-message').textContent = entry.message+(removals.length>1?`，${removals.length} 项可撤销`:'');
  const syncCountdown = () => {
    const left = entry.expiresAt - Date.now();
    if (left <= 0) {
      renderRemoveFeedback(entry);
      return;
    }
    const secs = Math.max(1, Math.ceil(left / 1000));
    button.textContent = `撤销 ${secs}s`;
    if (fill) {
      const pct = Math.max(0, Math.min(100, (left / Math.max(1, entry.totalMs || 30000)) * 100));
      fill.style.width = `${pct.toFixed(1)}%`;
    }
  };
  syncCountdown();
  removeCountdownTimer = setInterval(syncCountdown, 250);
  removeFeedbackTimer=setTimeout(renderRemoveFeedback,Math.max(16, removals[0].expiresAt-Date.now()));
  button.onclick = async () => {
    if(undoPending)return;
    if (entry.expiresAt <= Date.now()) { renderRemoveFeedback(entry); return; }
    undoPending=true;button.setAttribute('aria-disabled','true');
    try {
      const result = await window.suira.content.undoRemove(entryToken);
      if(result?.ok||result?.expired)removals=removals.filter(item=>item.token!==entryToken);
      if (!result?.ok) throw Error(result?.error || '无法撤销');
      showGlobalToast('已恢复', 'success');
      await refreshAfterChange(entry.refresh);
    } catch (error) {
      showGlobalToast(error.message || '无法撤销', 'error');
    } finally {undoPending=false;renderRemoveFeedback(entry);}
  };
}

function selectedTask() {
  return state.tasks.find((task) => task.id === state.selectedTaskId) || null;
}

function derivedChildren(itemId) {
  const raw = state.items.filter((item) => (item.parentIds || []).includes(itemId));
  const seen = new Set();
  const deduped = [];
  for (const child of raw) {
    const isTextClean = child.kind === 'text' && ['text.clean', 'text.merge-lines'].includes(child.meta?.derivedBy);
    const key = isTextClean
      ? `clean\0${child.meta?.derivedBy}\0${(child.text || '').trim()}`
      : child.id;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(child);
  }
  return deduped;
}

/* ---------- navigation ---------- */

const workspaceType=new URLSearchParams(location.search).get('tool');
const standaloneTool=['calendar','markdown','settings'].includes(workspaceType)?workspaceType:'';
if(standaloneTool==='calendar'||standaloneTool==='markdown'){
  document.documentElement.classList.add('tool-window');
  document.documentElement.dataset.tool=standaloneTool;
  if(document.querySelector('.brand b'))document.querySelector('.brand b').textContent=standaloneTool==='markdown'?'Markdown':'日历';
  document.getElementById('close')?.setAttribute('aria-label','关闭窗口');
}else if(standaloneTool==='settings'){
  document.documentElement.classList.add('workbench','settings-window');
  document.documentElement.dataset.tool='settings';
}
function openStandaloneSettings(tab = 'general') {
  if (standaloneTool === 'settings') {
    window.SuiraSettingsTab?.(tab);
    return;
  }
  const page = tab && tab !== 'general' ? `settings:${tab}` : 'settings';
  window.suira.quick?.showMain?.(page)?.catch?.((error) => showGlobalToast(error.message || '无法打开设置窗口', 'error'));
}
function syncShelfViewMode(mode) {
  const next = mode === 'detail' && selectedTask() ? 'detail' : 'overview';
  state.shelfViewMode = next;
  const pageEl = $('#page-shelf');
  if (pageEl) pageEl.dataset.view = next;
  const detailEl = $('#task-detail');
  if (detailEl) detailEl.hidden = next !== 'detail';
  const overviewEl = $('#shelf-overview');
  if (overviewEl) overviewEl.hidden = next === 'detail' || Boolean(station?.home);
  station?.sync(next);
}
let pendingTaskId = '';
function openTaskDetail(taskId) {
  if (!taskId) return;
  pendingTaskId = '';
  state.selectedTaskId = taskId;
  station?.remember(taskId);
  state.sceneCollapsed = false;
  syncShelfViewMode('detail');
  renderTaskDetail();
  $('#detail-scroll')?.scrollTo?.({ top: 0 });
  if ($('#modal').hidden) $('#shelf-back').focus({preventScroll:true});
}
function closeTaskDetail() {
  syncShelfViewMode('overview');
  renderTaskList();
  if (station?.home) return station.focusCurrent();
  const row = $('#task-list .task-row.is-active');
  (row || $('#task-search')).focus({preventScroll:true});
  row?.scrollIntoView({block:'nearest'});
}
function syncAgentsNavBadge({ waiting = 0, running = 0, activeTotal = 0 } = {}) {
  const badge = $('#nav-agents-count');
  if (!badge) return;
  badge.hidden = false;
  const count = waiting > 0 ? waiting : (running > 0 ? running : activeTotal);
  badge.textContent = String(count);
  badge.dataset.urgent = String(waiting > 0);
  badge.title = waiting > 0 ? `${waiting} 个 AI 窗口等你回话` : (running > 0 ? `${running} 个 AI 窗口正在运行` : '暂无活跃 AI 窗口');
}
function navigate(page) {
  pendingTaskId = typeof page === 'string' && page.startsWith('task:') ? page.slice(5) : '';
  if (pendingTaskId) {
    closePreview();
    page = 'shelf';
  }
  if(page==='trail')page='library';
  if(typeof page==='string' && (page==='settings'||page.startsWith('settings:'))){
    const tab = page.includes(':') ? page.split(':')[1] : 'general';
    if(standaloneTool!=='settings'){ openStandaloneSettings(tab); return; }
    state.page='settings';
    $$('.page').forEach((el)=>el.classList.toggle('is-active',el.id==='page-settings'));
    window.SuiraSettingsTab?.(tab);
    refreshSettings().then(async () => {
      if (document.documentElement.classList.contains('settings-painted')) return;
      await document.fonts.ready;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        document.documentElement.classList.add('settings-painted');
        window.suira.settings.painted?.();
      }));
    }).catch(error => showGlobalToast(error.message || '设置加载失败', 'error'));
    return;
  }
  if(!standaloneTool && ['calendar','markdown'].includes(page)){
    window.suira.workspace.open(page).then(result=>{if(result?.ok===false)showGlobalToast(result.error||'打开窗口失败','error');}).catch(error=>showGlobalToast(error.message||'打开窗口失败','error'));
    return;
  }
  window.WorkspaceUI?.flush().catch(error=>showGlobalToast(error.message,'error'));
  const wasShelf = state.page === 'shelf';
  const wasAgents = state.page === 'agents';
  state.page = page;
  if (wasAgents && page !== 'agents') agentRadar?.deactivate?.();
  $$('.page').forEach((el) => el.classList.toggle('is-active', el.id === `page-${page}`));
  $$('.nav-item').forEach((el) => {
    const active = el.dataset.page === page;
    el.classList.toggle('is-active', active);
    if (active) el.setAttribute('aria-current', 'page');
    else el.removeAttribute('aria-current');
  });
  $('#main-scroll')?.scrollTo({ top: 0 });
  if (page === 'shelf') {
    if (pendingTaskId) syncShelfViewMode('overview');
    else if (wasShelf && state.shelfViewMode === 'detail') closeTaskDetail();
    else if (wasShelf) station?.showHome();
    const refresh = refreshShelf();
    const revision = shelfRefreshVersion;
    refresh.catch(error => {
      if (revision !== shelfRefreshVersion) return;
      pendingTaskId = '';
      showGlobalToast(error.message, 'error');
    });
  }
  if (page === 'library') refreshLibrary();
  if (page === 'agents') agentRadar?.activate?.();
  if (page === 'calendar' || page === 'markdown') window.WorkspaceUI.open(page);
}

/* ---------- shelf / task shelf ---------- */

let shelfRefreshVersion = 0;
let contentRefreshVersion = 0;
let shelfFrame = 0;
// One store mutation can notify tasks and content together.
function scheduleShelfRefresh() {
  if (state.page !== 'shelf' || shelfFrame) return;
  shelfFrame = requestAnimationFrame(() => {
    shelfFrame = 0;
    if (state.page === 'shelf') refreshShelf().catch(error => showGlobalToast(error.message, 'error'));
  });
}
async function refreshShelf() {
  if (shelfFrame) cancelAnimationFrame(shelfFrame);
  shelfFrame = 0;
  const version = ++shelfRefreshVersion;
  const contentVersion = ++contentRefreshVersion;
  const [tasks, items, library] = await Promise.all([
    window.suira.tasks.list(),
    window.suira.content.list({ limit: 300 }),
    window.suira.content.page?.({ countOnly: true })
  ]);
  if (version !== shelfRefreshVersion) return;
  state.tasks = tasks || [];
  if (contentVersion === contentRefreshVersion) {
    state.items = items || [];
    syncLibraryCount(library, state.items);
    if (state.page === 'library') await refreshLibrary();
  }
  if (!state.tasks.find((task) => task.id === state.selectedTaskId)) {
    state.selectedTaskId = state.tasks[0]?.id || '';
    if (state.shelfViewMode === 'detail' && !state.selectedTaskId) syncShelfViewMode('overview');
  }
  renderTaskList();
  if (pendingTaskId && state.page === 'shelf') {
    const id = pendingTaskId;
    pendingTaskId = '';
    if (state.tasks.some(task => task.id === id)) openTaskDetail(id);
    else showGlobalToast('任务已移除，请重新搜索', 'error');
  } else if (state.shelfViewMode === 'detail') renderTaskDetail();
}

function hostFromUrl(raw) {
  try {
    return new URL(String(raw || '')).hostname.replace(/^www\./i, '');
  } catch {
    return String(raw || '').replace(/^https?:\/\//i, '').split('/')[0].slice(0, 16);
  }
}

function meaningfulItemHeadline(item) {
  if (!item) return '';
  const view = typeof taskItemView === 'function' ? taskItemView(item) : item;
  const rawTitle = String(item.title || '').replace(/\s+/g, ' ').trim();
  const rawText = String(view?.text || item.text || '').replace(/\s+/g, ' ').trim();
  const isGenericTitle = (value) => !value
    || /^(?:截图|长截图|贴图|图片|屏幕截图|剪贴板|文字|文本|链接|文件|未命名)(?:\s*[\d:/._-]+)?$/i.test(value)
    || /^(?:image|screenshot|capture|clipboard|untitled)(?:\s*[\d:/._-]+)?$/i.test(value);
  if (item.kind === 'image' && item.caption) return item.caption.replace(/\s+/g, ' ').slice(0, 28);
  if (rawTitle && !isGenericTitle(rawTitle) && !/^https?:\/\//i.test(rawTitle)) {
    return rawTitle.slice(0, 28);
  }
  if (item.kind === 'link') {
    const host = hostFromUrl(rawText || rawTitle);
    return host ? host.slice(0, 28) : '';
  }
  if (item.kind === 'text' && rawText) {
    const firstLine = String(view?.text || item.text || '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
    return firstLine.replace(/\s+/g, ' ').slice(0, 28);
  }
  if (item.kind === 'files' && rawTitle && !isGenericTitle(rawTitle)) {
    return rawTitle.slice(0, 28);
  }
  return '';
}

function taskSummarySubtitle(task) {
  const snapshot = task.snapshot;
  const items = task.items || [];
  const timeStr = relativeTime(task.updatedAt);
  const rawSceneSummary = String(snapshot?.summary || '').trim();
  const isEmptySceneSummary = !rawSceneSummary || rawSceneSummary.startsWith('已保存空现场');
  if (snapshot?.capturedAt && !isEmptySceneSummary) return `${rawSceneSummary} · ${timeStr}`;

  if (items.length) {
    let latest = -Infinity, headline = '';
    for (const item of items) {
      const stamp = Math.max(Number(item?.updatedAt) || 0, Number(item?.createdAt) || 0);
      if (stamp <= latest) continue;
      const candidate = meaningfulItemHeadline(item);
      if (candidate) { latest = stamp; headline = candidate; }
    }
    if (headline) return `最新：${headline}`;
  }

  const imgs = items.filter((it) => it.kind === 'image').length;
  const links = items.filter((it) => it.kind === 'link').length;
  const texts = items.filter((it) => it.kind === 'text').length;
  const files = items.filter((it) => it.kind === 'files').length;
  const parts = [];
  if (imgs) parts.push(`${imgs} 图`);
  if (links) parts.push(`${links} 链`);
  if (texts) parts.push(`${texts} 文`);
  if (files) parts.push(`${files} 文件`);
  if (!parts.length) return `空任务 · ${timeStr}`;
  return `${parts.slice(0, 2).join(' · ')} · ${timeStr}`;
}

function buildJewelInner(task) {
  const latest = task.items.reduce((best, item) => {
    const stamp = record => Math.max(record?.updatedAt || 0, record?.createdAt || 0);
    return stamp(item) >= stamp(best) ? item : best;
  }, null);
  const kind = task.snapshot?.capturedAt ? 'scene' : latest?.kind;
  const icons = {
    scene: 'M3 4h18v13H3zM12 17v3m-4 0h8M7 8h5v5H7z',
    image: 'M4 4h16v16H4zM4 16l5-5 4 4 2-2 5 5M15 8h1',
    link: 'M10 13a4 4 0 0 0 6 0l4-4a4 4 0 0 0-6-6l-2 2M14 11a4 4 0 0 0-6 0l-4 4a4 4 0 0 0 6 6l2-2',
    text: 'M5 3h10l4 4v14H5zM14 3v6h5M9 13h6m-6 4h4',
    files: 'M3 5h7l3 3h8v11H3z'
  };
  const type = Object.hasOwn(icons, kind) ? kind : 'files';
  const symbol = window.SuiraFolderStyle?.pocket(task.folderStyle)
    ?? `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${icons[type]}"/></svg>`;
  const photo = task.items.find(item => item.kind === 'image' && /^data:image\/(png|jpeg|webp);base64,/i.test(item.thumbnail));
  const sheet = photo ? `<img loading="lazy" decoding="async" alt="" src="${escapeHtml(photo.thumbnail)}">` : '';
  return `<span class="task-symbol" data-kind="${type}" aria-hidden="true">
    <span class="file-sheet">${sheet}</span><span class="file-pocket">${symbol}</span>
  </span>`;
}

function taskStateLabel(task) {
  if (task.progress === 'done') return '已完成';
  if (task.snapshot?.suspended) return '已挂起';
  return task.snapshot?.capturedAt ? '已保存现场' : '进行中';
}

const taskStatusPending = new Set();

function syncTaskPending(button, id) {
  const pending = taskStatusPending.has(id);
  for (const attr of ['aria-busy', 'aria-disabled']) {
    if (pending) button.setAttribute(attr, 'true');
    else button.removeAttribute(attr);
  }
}

function syncTaskStatusControls(id) {
  const row = $$('#task-list .task-row').find(node => node.dataset.id === id);
  const check = row?.parentElement.querySelector('.task-card-done');
  if (check) syncTaskPending(check, id);
  if (state.selectedTaskId === id) syncTaskPending($('#task-done'), id);
  return check;
}

async function toggleTaskDone(task, button) {
  if (!task || button.disabled || taskStatusPending.has(task.id)) return;
  const fromOverview = state.shelfViewMode === 'overview';
  const done = task.progress !== 'done';
  taskStatusPending.add(task.id);
  syncTaskStatusControls(task.id);
  try {
    const result = await window.suira.tasks.status({id: task.id, done});
    if (!result?.ok) throw new Error(result?.error || '更新任务状态失败');
    const hadFocus = document.activeElement === button;
    await refreshShelf();
    const overview = state.shelfViewMode === 'overview';
    if (state.page !== 'shelf' || (!overview && state.selectedTaskId !== task.id)) return;
    const target = overview ? syncTaskStatusControls(task.id) : $('#task-done');
    if (fromOverview && overview && hadFocus && document.activeElement === document.body) {
      (target || $('#task-search')).focus({preventScroll:true});
    }
    if (target && target.getAttribute('aria-pressed') === String(done)) {
      target.classList.remove('task-status-changed');
      target.classList.add('task-status-changed');
    }
    showGlobalToast(done ? '任务已完成' : '任务已恢复', 'success');
  } catch (error) {
    showGlobalToast(error.message || '更新任务状态失败', 'error');
  } finally {
    taskStatusPending.delete(task.id);
    syncTaskStatusControls(task.id);
  }
}

function setTaskLayout(layout) {
  $('#task-list').dataset.layout = layout;
  $$('[data-task-layout]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.taskLayout === layout));
  });
}

function ensureTaskListDelegation(list) {
  if (list.dataset.delegated) return;
  list.dataset.delegated = '1';
  list.addEventListener('click', (event) => {
    const addBtn = event.target.closest('.jewel-add');
    if (addBtn && list.contains(addBtn)) {
      $('#shelf-new')?.click();
      return;
    }
    const jewel = event.target.closest('.task-jewel[data-id]');
    if (!jewel || !list.contains(jewel)) return;
    openTaskDetail(jewel.dataset.id);
  });
}

function renameTask(task) {
  if (!task) return;
  openModal('重命名任务', '任务名称', async title => {
    const result = await window.suira.tasks.rename({ id: task.id, title });
    if (!result?.ok) throw new Error(result?.error || '重命名失败');
    await refreshAfterChange(refreshShelf);
  }, { initial: task.title, confirmLabel: '保存' });
}

// Assign from the whole collection, oldest first. Filtering, renaming and recent
// activity must not change a card's colour. Exhaust each palette before reuse.
function taskFolderTones(tasks) {
  const palette = ['blue', 'amber', 'jade', 'rose', 'violet', 'cyan'];
  const tones = new Map();
  const ordered = [...tasks].sort((a,b) => (a.createdAt || 0) - (b.createdAt || 0)
    || String(a.id).localeCompare(String(b.id)));
  ordered.forEach((task, i) => tones.set(task.id, palette[i % palette.length]));
  return tones;
}

let folderObserver;
function observeTaskCovers(list) {
  folderObserver?.disconnect();
  if (!window.IntersectionObserver || !window.suira.content?.list) return;
  folderObserver = new IntersectionObserver((entries, observer) => {
    const ids = new Set();
    for (const {target, isIntersecting} of entries) {
      if (!isIntersecting || !target.isConnected) continue;
      observer.unobserve(target);
      ids.add(target.dataset.coverId);
    }
    if (ids.size) window.suira.content.list({thumbnailsOnly:true, thumbnailIds:[...ids]}).catch(() => {});
  }, {rootMargin:'100px'});
  list.querySelectorAll('[data-cover-id]').forEach(card => folderObserver.observe(card));
}

function createTaskCard(id) {
  const card = document.createElement('div');
  card.className = 'task-card';
  card.setAttribute('role','listitem');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'task-jewel task-row';
  btn.dataset.id = id;
  btn.innerHTML = `<span class="jewel-label"><b></b><span></span></span>
    <span class="task-meta"><span class="task-status"></span><span></span><span></span></span>`;
  const current = () => state.tasks.find(task => task.id === id);
  const rename = document.createElement('button');
  rename.type = 'button';
  rename.className = 'task-card-rename';
  rename.title = '重命名任务 (F2)';
  rename.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><path d="m15 5 4 4M4 20l5-1L21 7l-4-4L5 15z"/></svg>';
  rename.onclick = () => renameTask(current());
  btn.onkeydown = event => {
    if (event.key !== 'F2' || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    if (!event.repeat) renameTask(current());
  };
  const check = document.createElement('button');
  check.type = 'button';
  check.className = 'task-card-done';
  check.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/></svg>';
  check.onclick = () => toggleTaskDone(current(), check);
  card.append(btn, rename, check);
  if (station) card.append(window.SuiraFolderStyle.button(() => station.decorate(id)));
  return card;
}

function renderTaskList() {
  const list = $('#task-list');
  if (!list) return;
  ensureTaskListDelegation(list);
  if ($('#task-count')) $('#task-count').textContent = `${state.tasks.length} 个`;
  if ($('#nav-task-count')) $('#nav-task-count').textContent = String(state.tasks.length);
  const doneCount = state.tasks.filter((task) => task.progress === 'done').length;
  const suspendedCount = state.tasks.filter((task) => Boolean(task.snapshot?.suspended) && task.progress !== 'done').length;
  const activeCount = state.tasks.length - doneCount - suspendedCount;
  $('#task-summary').textContent = state.tasks.length
    ? [activeCount && activeCount + ' 个进行中', suspendedCount && suspendedCount + ' 个已挂起',
       !activeCount && !suspendedCount && '全部任务已完成'].filter(Boolean).join(' · ')
    : '把相关的截图、文字和链接放在一起';
  $('#task-progress').max = state.tasks.length || 1;
  $('#task-progress').value = doneCount;
  $('#task-completion').textContent = '已完成 ' + doneCount + ' / ' + state.tasks.length;
  $('.task-progress').hidden = !state.tasks.length;

  $$('[data-task-filter]').forEach((button) => {
    const key = button.dataset.taskFilter;
    const label = { all: '全部', active: '进行中', suspended: '已挂起', done: '已完成' }[key];
    if (!label) return;
    const count = key === 'all' ? state.tasks.length : key === 'done' ? doneCount : key === 'suspended' ? suspendedCount : activeCount;
    const existingCount = button.querySelector('.filter-count');
    if (existingCount) existingCount.textContent = String(count);
    else button.innerHTML = `${label} <span class="filter-count">${count}</span>`;
  });
  const q = state.taskQuery.trim().toLowerCase();
  const excerpt = q && window.SuiraSearchExcerpt.create(q);
  const excerpts = new Map();
  const visible = state.tasks.filter((task) => {
    const isDone = task.progress === 'done';
    const isSuspended = Boolean(task.snapshot?.suspended) && !isDone;
    const matchFilter = state.taskFilter === 'all'
      || (state.taskFilter === 'done' && isDone)
      || (state.taskFilter === 'suspended' && isSuspended)
      || (state.taskFilter === 'active' && !isDone && !isSuspended);
    if (!matchFilter) return false;
    if (!q) return true;
    if (String(task.title || '').toLowerCase().includes(q)) return true;
    for (const item of task.items || []) {
      const view = item.shelfView;
      for (const value of [item.title, item.caption, view?.bodyText, item.text, ...(view?.ocrChildren || []).map(child => child.text)]) {
        const text = String(value || '');
        const hit = text.toLowerCase().indexOf(q);
        if (hit < 0) continue;
        excerpts.set(task.id, text);
        return true;
      }
    }
    return false;
  });

  const previous = new Map($$('.task-row', list).map(row => [row.dataset.id, row.parentElement]));
  const desired = [];
  if (!visible.length && state.tasks.length) {
    const emptyMsg = document.createElement('div');
    emptyMsg.className = 'jewel-empty-state';
    emptyMsg.textContent = '没有匹配的任务，试试更换筛选或关键词';
    const reset = document.createElement('button');
    reset.type = 'button';
    reset.textContent = '查看全部任务';
    reset.onclick = () => {
      state.taskQuery = '';
      $('#task-search').value = '';
      $('[data-task-filter="all"]').click();
      $('#task-search').focus();
    };
    emptyMsg.append(reset);
    desired.push(emptyMsg);
  }
  const tones = taskFolderTones(state.tasks);
  for (const task of visible) {
    let card = previous.get(task.id);
    if (!card) card = createTaskCard(task.id);
    const [btn, rename, check] = card.children;
    btn.classList.toggle('is-active', task.id === state.selectedTaskId);
    const summary = excerpts.get(task.id) || taskSummarySubtitle(task);
    const done = task.progress === 'done';
    const stateLabel = taskStateLabel(task);
    const preview = !task.items.length && !task.snapshot?.capturedAt ? '打开任务，添加文字、截图或文件' : summary.replace(/^最新：/, '');
    const titleHtml = excerpt ? excerpt.html(task.title, 80, 6) : escapeHtml(task.title);
    const previewHtml = excerpt ? excerpt.html(preview, 96) : escapeHtml(preview);
    const time = relativeTime(task.updatedAt);
    const art = buildJewelInner(task);
    const cover = task.items.find(item => item.kind === 'image' && item.filePath && !item.thumbnail && !item.meta?.workspace);
    const tone = tones.get(task.id);
    const label = btn.querySelector('.jewel-label');
    if (card._art !== art || card._cover !== cover?.id) {
      btn.querySelector('.task-symbol')?.remove();
      label.insertAdjacentHTML('beforebegin', art);
      const photo = btn.querySelector('.file-sheet img');
      if (photo) photo.onerror = () => photo.remove();
      if (cover && !photo) card.dataset.coverId = cover.id;
      else delete card.dataset.coverId;
      card._art = art;
      card._cover = cover?.id;
    }
    if (card.dataset.tone !== tone) card.dataset.tone = tone;
    const style = window.SuiraFolderCatalog?.normalize(task.folderStyle);
    if (style) card.dataset.paint = style.tone;
    else delete card.dataset.paint;
    if (card._title !== task.title || card._titleHtml !== titleHtml) {
      label.firstElementChild.innerHTML = titleHtml;
      label.firstElementChild.title = task.title;
      rename.setAttribute('aria-label','重命名「' + task.title + '」');
      card._titleHtml = titleHtml;
    }
    if (card._preview !== previewHtml) {
      label.lastElementChild.innerHTML = previewHtml;
      card._preview = previewHtml;
    }
    if (card._state !== stateLabel || card._title !== task.title) {
      check.classList.remove('task-status-changed');
      check.setAttribute('aria-pressed', String(done));
      check.title = done ? '恢复任务' : '标记完成';
      check.setAttribute('aria-label', check.title + '「' + task.title + '」');
      card.dataset.status = done ? 'done' : task.snapshot?.suspended ? 'suspended' : 'active';
      card._state = stateLabel;
      card._title = task.title;
    }
    syncTaskPending(check, task.id);
    const meta = btn.querySelector('.task-meta').children;
    [stateLabel, task.items.length + ' 项', time].forEach((value, i) => {
      if (meta[i].textContent !== value) meta[i].textContent = value;
    });
    desired.push(card);
  }
  let addTile = list.querySelector('.jewel-add');
  if (!addTile) {
    addTile = document.createElement('button');
    addTile.type = 'button';
    addTile.className = 'task-jewel jewel-add';
    addTile.setAttribute('aria-label', '新建任务');
    addTile.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg><span>新建任务</span>';
  }
  desired.push(addTile);
  const keep = new Set(desired);
  for (const child of [...list.children]) if (!keep.has(child)) child.remove();
  desired.forEach((node, i) => {
    const current = list.children[i] || null;
    if (node === current) return;
    if (node.parentNode === list && list.moveBefore) list.moveBefore(node, current);
    else list.insertBefore(node, current);
  });
  observeTaskCovers(list);
  station?.render(state.tasks);
  syncShelfViewMode(state.shelfViewMode);
}

function renderSceneDeck(task) {
  const capsule = $('#task-context-capsule');
  const dot = $('#scene-dot');
  const badge = $('#task-ctx-badge');
  const summary = $('#task-ctx-summary');
  const visual = $('#scene-visual');
  const screenEl = $('#scene-screen');
  const chipsEl = $('#scene-chips');
  const toggleBtn = $('#scene-toggle-btn');
  const updateBtn = $('#scene-update-btn');
  if (!capsule) return;

  const snapshot = task.snapshot;
  const hasScene = Boolean(snapshot?.capturedAt);
  const suspended = Boolean(snapshot?.suspended);

  capsule.dataset.state = hasScene ? (suspended ? 'suspended' : 'saved') : 'empty';
  dot?.classList.toggle('is-online', hasScene && !suspended);
  dot?.classList.toggle('is-suspended', hasScene && suspended);

  if (!hasScene) {
    if (badge) badge.textContent = '未保存桌面现场';
    if (summary) summary.textContent = '可随时打包当前钉图、文档与网页，空现场不占阅读空间';
    if (toggleBtn) toggleBtn.hidden = true;
    if (updateBtn) updateBtn.textContent = '保存现场';
    if (visual) visual.hidden = true;
    if (screenEl) screenEl.replaceChildren();
    if (chipsEl) chipsEl.replaceChildren();
    return;
  }

  const objects = [];
  if (snapshot.markdownDoc) {
    objects.push({
      kind: '文档',
      label: snapshot.markdownDoc.title || 'Markdown 文档',
      tag: '编辑器',
      rect: { left: 4, top: 10, width: 46, height: 64 },
      isPin: false
    });
  }
  const pins = Array.isArray(snapshot.pins) ? snapshot.pins : [];
  if (pins.length) {
    const maxX = Math.max(1920, ...pins.map((p) => (p.bounds?.x || 0) + (p.bounds?.width || 300)));
    const maxY = Math.max(1080, ...pins.map((p) => (p.bounds?.y || 0) + (p.bounds?.height || 200)));
    pins.slice(0, 5).forEach((pin, idx) => {
      const b = pin.bounds || {};
      const left = Number.isFinite(b.x) ? Math.max(4, Math.min(62, (b.x / maxX) * 86 + 4)) : (52 + (idx % 2) * 14);
      const top = Number.isFinite(b.y) ? Math.max(8, Math.min(54, (b.y / maxY) * 76 + 8)) : (12 + idx * 18);
      const width = Number.isFinite(b.width) ? Math.max(22, Math.min(44, (b.width / maxX) * 86)) : 38;
      const height = Number.isFinite(b.height) ? Math.max(20, Math.min(46, (b.height / maxY) * 76)) : 30;
      objects.push({
        kind: '钉图',
        label: pin.kind === 'text' ? (pin.text || '文字钉图').slice(0, 16) : `桌面钉图 ${idx + 1}`,
        tag: pin.alwaysOnTop ? '置顶' : '',
        rect: { left, top, width, height },
        isPin: true
      });
    });
  }
  const urls = Array.isArray(snapshot.urls) ? snapshot.urls : [];
  urls.slice(0, 3).forEach((url, idx) => {
    objects.push({
      kind: '链接',
      label: hostFromUrl(url) || url,
      tag: '',
      rect: { left: 54, top: 8 + idx * 24, width: 42, height: 22 },
      isPin: false
    });
  });
  const folders = Array.isArray(snapshot.folders) ? snapshot.folders : [];
  folders.slice(0, 2).forEach((dir, idx) => {
    const shortName = String(dir).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || dir;
    objects.push({
      kind: '目录',
      label: shortName,
      tag: '',
      rect: { left: 8 + idx * 26, top: 62, width: 34, height: 22 },
      isPin: false
    });
  });

  capsule.hidden = !objects.length;
  if (badge) badge.textContent = suspended ? '现场已挂起' : '现场在线';
  if (summary) {
    const detail = objects.length ? `${objects.length} 个桌面对象 · 悬停标签可在缩略屏定位` : (snapshot.summary || '已保存桌面现场');
    summary.textContent = `${detail} · ${relativeTime(snapshot.capturedAt)}`;
  }
  if (updateBtn) updateBtn.textContent = '更新现场';
  if (toggleBtn) {
    toggleBtn.hidden = !objects.length;
    toggleBtn.textContent = state.sceneCollapsed ? '展开缩略屏' : '收起';
  }
  if (visual) visual.hidden = !objects.length || state.sceneCollapsed;

  if (screenEl && chipsEl) {
    screenEl.innerHTML = objects.map((obj, idx) => (
      `<div class="sc-box${obj.isPin ? ' is-pin' : ''}" data-sc="${idx}" style="left:${obj.rect.left.toFixed(1)}%;top:${obj.rect.top.toFixed(1)}%;width:${obj.rect.width.toFixed(1)}%;height:${obj.rect.height.toFixed(1)}%">${escapeHtml(obj.label)}</div>`
    )).join('');
    chipsEl.innerHTML = objects.map((obj, idx) => (
      `<button type="button" class="scene-chip" data-sc="${idx}">${escapeHtml(obj.kind)} <b>${escapeHtml(obj.label)}</b>${obj.tag ? ` <small>${escapeHtml(obj.tag)}</small>` : ''}</button>`
    )).join('');
  }
}

function renderTaskDetail() {
  const task = selectedTask();
  const empty = $('#task-empty');
  const body = $('#task-body');
  if (!task) {
    empty.hidden = false;
    body.hidden = true;
    $('#task-empty b').textContent = state.tasks.length ? '没有匹配的任务' : '从一件事开始收集';
    $('#task-empty p').textContent = state.tasks.length
      ? '试试其他关键词，或切换任务状态'
      : '截图、文字和链接，可以在这里接成一件完整的事';
    $('#task-detail').dataset.empty = 'true';
    shelfView?.render({ task: null, rows: [], ocrBusy: state.ocrBusy });
    return;
  }

  empty.hidden = true;
  body.hidden = false;
  const isDone = task.progress === 'done';
  const snapshot = task.snapshot;
  const hasScene = Boolean(snapshot?.capturedAt);
  const suspended = Boolean(snapshot?.suspended);

  $('#task-title').textContent = task.title;
  $('#task-title').title = task.title;
  const doneBtn = $('#task-done');
  if (doneBtn) {
    doneBtn.classList.remove('task-status-changed');
    syncTaskPending(doneBtn, task.id);
    doneBtn.classList.toggle('is-done', isDone);
    doneBtn.setAttribute('aria-pressed', String(isDone));
    doneBtn.setAttribute('aria-label', isDone ? '重新打开任务' : '标记完成');
    doneBtn.title = isDone ? '重新打开任务' : '标记完成';
  }
  const statusLabel = isDone ? '已完成' : (hasScene ? (suspended ? '已挂起' : '现场在线') : '进行中');
  const statusCls = isDone ? 'is-done' : (hasScene ? (suspended ? 'is-suspended' : 'is-live') : '');
  $('#task-subtitle').innerHTML = `<span class="d-status-txt ${statusCls}">${statusLabel}</span><span>·</span><span>更新于 ${escapeHtml(relativeTime(task.updatedAt))} · ${task.items.length} 项内容</span>`;
  $('#task-detail').dataset.empty = String(!task.items.length);

  const heroBtn = $('#task-ctx-hero');
  if (heroBtn) {
    if (suspended) {
      heroBtn.dataset.sceneMode = 'restore';
      heroBtn.innerHTML = '回到现场 <kbd>R</kbd>';
    } else if (hasScene) {
      heroBtn.dataset.sceneMode = 'suspend';
      heroBtn.innerHTML = '挂起清屏 <kbd>S</kbd>';
    } else {
      heroBtn.dataset.sceneMode = 'capture';
      heroBtn.innerHTML = '保存现场 <kbd>S</kbd>';
    }
  }
  if ($('#task-ctx-restore-references')) $('#task-ctx-restore-references').hidden = !(snapshot?.urls?.length || snapshot?.folders?.length);
  if ($('#task-ctx-restore')) $('#task-ctx-restore').disabled = !hasScene;
  if ($('#task-ctx-suspend')) $('#task-ctx-suspend').disabled = suspended;

  renderSceneDeck(task);

  const rows = task.items.map((item) => ({
    item,
    photos:item.photos?.map(p=>({...p,src:p.thumbnail||previewImageSource(p),full:previewImageSource(p)})),
    view: taskItemView(item),
    imageSrc: item.kind === 'image' ? previewImageSource(item) : ''
  }));
  shelfView?.render({ task, rows, ocrBusy: state.ocrBusy });
}
function taskItemView(item) {
  if (item.shelfView) return item.shelfView;
  // 回退路径（用于无主进程 shelfView 的纯渲染测试夹具）：按 createdAt 确定性选择最新整理派生项
  const sortByCreated = (list) => list
    .map((entry, idx) => ({ entry, idx }))
    .sort((a, b) => ((Number(a.entry?.createdAt) || 0) - (Number(b.entry?.createdAt) || 0)) || (a.idx - b.idx))
    .map(({ entry }) => entry);
  const children = sortByCreated(state.items.filter((entry) => (entry.parentIds || []).includes(item.id)));
  const cleanDerived = children.filter((c) => ['text.clean', 'text.merge-lines', 'shelf.auto-clean'].includes(c.meta?.derivedBy) && String(c.text || '').trim());
  const otherChildren = children.filter((c) => !['text.clean', 'text.merge-lines', 'shelf.auto-clean'].includes(c.meta?.derivedBy));
  const latestClean = cleanDerived[cleanDerived.length - 1] || null;
  if (item.kind === 'text' || item.kind === 'link') {
    const chosen = latestClean || item;
    return {
      displayItemId: chosen.id,
      title: chosen.title || item.title,
      text: chosen.text || item.filePath || '',
      bodyText: chosen.text || '',
      ocrChildren: otherChildren.map((c) => ({ id: c.id, title: c.title, text: c.text || c.title || '', sourceType: c.source?.type || 'derived' }))
    };
  }
  const ocrChildren = item.kind === 'image'
    ? otherChildren.map((child) => {
        const sub = sortByCreated(state.items.filter((e) => (e.parentIds || []).includes(child.id)))
          .filter((c) => ['text.clean', 'text.merge-lines', 'shelf.auto-clean'].includes(c.meta?.derivedBy) && String(c.text || '').trim());
        const chosen = sub[sub.length - 1] || child;
        return { id: chosen.id, title: chosen.title, text: chosen.text || chosen.title || '', sourceType: child.source?.type || 'ocr' };
      })
    : [];
  return { displayItemId: item.id, title: item.title, text: item.text || item.filePath || '', bodyText: item.text || '', ocrChildren };
}

async function performShelfAction(type, itemId, meta = {}) {
  if(type==='photo')return openPreview(itemId);
  const task = selectedTask();
  const taskItem = task?.items.find((entry) => entry.id === itemId);
  if (type === 'batch-compose' || type === 'write' || (taskItem?.meta?.noteId && ['preview', 'copy'].includes(type))) {
    const result = await station.act(type, task, taskItem, meta);
    if (result && type === 'batch-compose') shelfView?.exitSelection();
    return result;
  }
  if (type === 'copy') {
    const actionId = taskItem?.kind === 'text' || taskItem?.kind === 'link' || meta.copyShelf === '1'
      ? 'output.copy-shelf'
      : 'output.copy';
    const result = await window.suira.actions.run(itemId, actionId);
    if (!result?.ok) {
      showGlobalToast(result?.error || '复制失败', 'error');
      return false;
    }
    if (taskItem?.kind === 'image') {
      showActionToast({
        title: '图片已复制到剪贴板',
        subtitle: taskItem.title || '可一键钉图或编辑标注',
        type: 'copied',
        thumbnail: taskItem.thumbnail || '',
        actions: [
          { id: 'pin', label: '钉图', primary: true, onClick: () => window.suira.actions.run(itemId, 'image.pin') },
          { id: 'edit', label: '编辑', onClick: () => window.suira.imageEditor.open({ itemId }) }
        ]
      });
    } else {
      showGlobalToast('已复制', 'copied');
    }
    return true;
  }
  if (type === 'preview' || type === 'preview-ocr') {
    if (meta.previewOcr) {
      const parent = task?.items.find((entry) => entry.id === meta.previewOcr);
      const child = parent ? (taskItemView(parent).ocrChildren || []).find((entry) => entry.id === itemId) : null;
      if (child) {
        openPreview(itemId, { shelfView: { title: child.title || '识别文字', text: child.text || '' } });
        return true;
      }
    }
    if (taskItem) openPreview(itemId, { item: taskItem, shelfView: taskItemView(taskItem) });
    else openPreview(itemId);
    return true;
  }
  if (type === 'edit') {
    try {
      const result = await window.suira.imageEditor.open({ itemId });
      if (!result?.ok) showGlobalToast(result?.error || '打开图片失败', 'error');
      return Boolean(result?.ok);
    } catch (error) {
      showGlobalToast(error.message || '打开图片失败', 'error');
      return false;
    }
  }
  if (type === 'ocr') {
    if (state.ocrBusy.has(itemId)) return false;
    state.ocrBusy.add(itemId);
    renderTaskDetail();
    try {
      const result = await window.suira.ocr.recognizeItem(itemId);
      if (!result?.ok) throw new Error(result?.error || '识别失败');
      showGlobalToast('识别完成，结果已保留在内容下方', 'success');
      return true;
    } catch (error) {
      showGlobalToast(error.message || '识别失败', 'error');
      return false;
    } finally {
      state.ocrBusy.delete(itemId);
      renderTaskDetail();
      if (state.page === 'library') renderLibrary();
      await refreshShelf().catch(() => {});
    }
  }
  if (type === 'pin') {
    const result = await window.suira.actions.run(itemId, 'image.pin');
    if (!result?.ok) showGlobalToast(result?.error || '贴到桌面失败', 'error');
    else showGlobalToast('已贴到桌面', 'success');
    return Boolean(result?.ok);
  }
  if (type === 'open') {
    const result = await window.suira.actions.run(itemId, 'output.open');
    if (!result?.ok) showGlobalToast(result?.error || '打开失败', 'error');
    return Boolean(result?.ok);
  }
  if (type === 'remove') {
    if (!task) return false;
    const result = await window.suira.tasks.removeItem({ taskId: task.id, itemIds: [itemId] });
    if (!result?.ok) showGlobalToast(result?.error || '移出任务失败', 'error');
    else await refreshShelf();
    return Boolean(result?.ok);
  }
  if (!task) return false;
  const itemIds = meta.itemIds || [];
  if (type === 'batch-copy') {
    const result = await window.suira.tasks.copyText({ taskId: task.id, itemIds });
    if (!result?.ok) showGlobalToast(result?.error || '复制失败', 'error');
    else showGlobalToast('所选文字已按顺序复制', 'copied');
    return Boolean(result?.ok);
  }
  if (type === 'batch-export') {
    const result = await window.suira.tasks.export({ taskId: task.id, itemIds });
    if (result?.ok) showGlobalToast('所选内容已导出', 'success');
    else if (!result?.canceled) showGlobalToast(result?.error || '导出失败', 'error');
    return Boolean(result?.ok);
  }
  if (type === 'batch-remove') {
    openModal('移出所选内容', '输入「移出」确认从当前任务移除所选项目', async (value) => {
      if (value !== '移出') throw new Error('输入内容不匹配，已取消操作');
      const result = await window.suira.tasks.removeItem({ taskId: task.id, itemIds });
      if (!result?.ok) throw new Error(result?.error || '移出失败');
      showGlobalToast('所选内容已移出任务', 'success');
      await refreshAfterChange(refreshShelf);
      shelfView?.exitSelection();
    }, { expect: '移出', confirmLabel: '移出' });
    return false;
  }
  return false;
}
function refreshShelfPinyinMatches(query) {
  const version = ++shelfPinyinVersion;
  clearTimeout(shelfPinyinTimer);
  shelfView?.setPinyinMatches([]);
  if (!query?.trim()) return;
  shelfPinyinTimer = setTimeout(async () => {
    try {
      const results = await window.suira.search.query(query);
      if (version !== shelfPinyinVersion) return;
      shelfView?.setPinyinMatches((results || []).filter((entry) => entry.kind === 'content').map((entry) => entry.id));
    } catch {
      // Text search remains available when the shared pinyin index is unavailable.
    }
  }, 90);
}

/* ---------- library ---------- */

let pinyinTimer = null;
let pinyinSearchVersion = 0;
let pinyinPending = false;
// 文本和拼音查询可能先后返回，同一帧只建一次 DOM。
let libraryRenderQueued = false;
let collectionPage=0, collectionView='recent', collectionResult=null;
let collectionTimer;
let librarySearchStatus = 'ready';
let pendingLibraryKey = '';
const collectionDates = {from:null,until:null};
function updateCollection(reset=true, delay=65) {
  // Invalidate replies as soon as the filter changes, including the debounce interval.
  libraryRefreshVersion++;
  librarySearchStatus = 'pending';
  if (reset) collectionPage=0;
  clearTimeout(collectionTimer);
  collectionTimer=setTimeout(()=>{if(state.page==='library') refreshLibrary().catch(error => {
    showGlobalToast(error.message || '读取素材失败，请重试', 'error');
  });},delay);
}
const LIBRARY_PAGE_SIZE = 60;
let libraryVisibleLimit = LIBRARY_PAGE_SIZE;
function scheduleRenderLibrary() {
  if (window.suira.content.page) return updateCollection();
  if (libraryRenderQueued) return;
  libraryRenderQueued = true;
  requestAnimationFrame(() => { libraryRenderQueued = false; renderLibrary(); });
}
function refreshPinyinMatches(query) {
  const version = ++pinyinSearchVersion;
  clearTimeout(pinyinTimer);
  // Matches belong to one query only. Clear them immediately, not after the
  // next request, and ignore older responses that arrive out of order.
  if (state.pinyinMatches.size) {
    state.pinyinMatches.clear();
    scheduleRenderLibrary();
  }
  pinyinPending = /^[a-z]+$/i.test(query || '');
  if (!pinyinPending) return;
  pinyinTimer = setTimeout(async () => {
    try {
      const results = await window.suira.search.query(query,{scope:'library'});
      if (version !== pinyinSearchVersion) return;
      const next = new Set((results || []).filter((r) => r.kind === 'content').map((r) => r.id));
      const changed = next.size !== state.pinyinMatches.size || [...next].some((id) => !state.pinyinMatches.has(id));
      state.pinyinMatches = next;
      // The user has already waited through the phonetic lookup. Do not
      // debounce the same input again or jump back from a later page.
      if (changed) {
        if (window.suira.content.page) updateCollection(false, 0);
        else scheduleRenderLibrary();
      }
    } catch {
      // 搜索失败时退化为纯文本匹配
    } finally {
      if (version === pinyinSearchVersion) {
        pinyinPending = false;
        if (librarySearchStatus === 'ready' && !state.items.length) {
          pendingLibraryKey = '';
          if (state.page === 'library' && $('#library-grid .library-searching')) renderLibrary();
        }
      }
    }
  }, 16);
}

const libraryThumbnailRequests = new Set();
let libraryThumbnailQueue = new Set();
let libraryThumbnailFlushTimer = null;
const libraryThumbnailObserver = typeof IntersectionObserver === 'function'
  ? new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        libraryThumbnailObserver.unobserve(entry.target);
        const id = entry.target.closest('.library-card')?.dataset.id;
        if (id && !libraryThumbnailRequests.has(id)) {
          libraryThumbnailRequests.add(id);
          libraryThumbnailQueue.add(id);
        }
      }
      if (libraryThumbnailQueue.size && !libraryThumbnailFlushTimer) {
        libraryThumbnailFlushTimer = setTimeout(() => {
          libraryThumbnailFlushTimer = null;
          const ids = [...libraryThumbnailQueue];
          libraryThumbnailQueue = new Set();
          for (let offset = 0; offset < ids.length; offset += 12) {
            const batch = ids.slice(offset, offset + 12);
            window.suira.content.list({ limit: 300, excludeWorkspace: true, thumbnailsOnly: true, thumbnailIds: batch })
              .catch(() => batch.forEach(id => libraryThumbnailRequests.delete(id)));
          }
        }, 60);
      }
    }, { rootMargin: '160px 0px' })
  : null;
function observeLibraryThumbnails(grid) {
  const placeholders = grid.querySelectorAll('.shelf-thumb-placeholder:not([data-thumbnail-observed])');
  if (libraryThumbnailObserver) {
    placeholders.forEach(placeholder => {
      placeholder.dataset.thumbnailObserved = '1';
      libraryThumbnailObserver.observe(placeholder);
    });
    return;
  }
  const ids = [...placeholders].slice(0, 12).map(placeholder => placeholder.closest('.library-card')?.dataset.id).filter(Boolean);
  if (ids.length) window.suira.content.list({ limit: 300, excludeWorkspace: true, thumbnailsOnly: true, thumbnailIds: ids }).catch(() => {});
}

let libraryRefreshVersion = 0;
function syncLibraryCount(result, items) {
  const badge = $('#nav-library-count');
  if (!badge) return;
  const total = result?.total ?? items.filter(item => !item.meta?.workspace).length;
  // Selection indicators observe the nav subtree. Replacing an identical text
  // node there would force a layout of the just-filtered grid in a microtask.
  const count = total + ' 条';
  const hint = '全部素材记录（含重复）' + (result?.byKind ? '，其中图片 ' + result.byKind.image + ' 张' : '');
  if (badge.textContent !== count) badge.textContent = count;
  if ((badge.dataset?.hint || badge.title) !== hint) badge.title = hint;
}

async function refreshLibrary() {
  const version = ++libraryRefreshVersion;
  const contentVersion = ++contentRefreshVersion;
  let result, items;
  try {
    result=window.suira.content.page ? await window.suira.content.page({
      from:collectionDates.from,until:collectionDates.until,
      page:collectionPage,filter:state.filter,view:collectionView,query:state.query,matches:[...state.pinyinMatches]
    }) : null;
    items=result?.items || await window.suira.content.list({ limit: 300, excludeWorkspace: true, thumbnailOffset: 0, thumbnailLimit: 12 });
  } catch (error) {
    if (version !== libraryRefreshVersion || contentVersion !== contentRefreshVersion) return;
    pendingLibraryKey = '';
    if (librarySearchStatus === 'pending') librarySearchStatus = 'failed';
    throw error;
  }
  if (version !== libraryRefreshVersion || contentVersion !== contentRefreshVersion) return;
  state.items = items || [];
  collectionResult=result;
  collectionPage=result?.page||0;
  libraryThumbnailRequests.clear();
  syncLibraryCount(result, items);
  renderLibrary();
  librarySearchStatus = 'ready';
  // An empty first page can still be followed by pinyin matches.
  if (!state.items.length && pinyinPending) return;
  if (pendingLibraryKey && document.activeElement === $('#library-search')) {
    enterResults($('#library-grid .library-card'), pendingLibraryKey);
  }
  pendingLibraryKey = '';
}

function getVisibleItems() {
  if (collectionResult) return state.items;
  return state.items.filter((item) => {
    if (item.meta?.workspace || (state.filter !== 'all' && item.kind !== state.filter)) return false;
    if (collectionView === 'captures' && (item.kind !== 'image' || item.source?.type !== 'screenshot')) return false;
    if (!state.query) return true;
    const haystack = `${item.title} ${item.text || ''} ${item.filePath || ''} ${item.source?.appName || ''}`.toLowerCase();
    if (haystack.includes(state.query)) return true;
    // 拼音与首字母匹配（由主进程 search:query 统一实现）
    return state.pinyinMatches.has(item.id);
  });
}

let libraryMenuScrollTracking = false;
function trackLibraryMenuScroll(enabled) {
  if (enabled === libraryMenuScrollTracking) return;
  libraryMenuScrollTracking = enabled;
  if (enabled) document.addEventListener('scroll', onLibraryMenuScroll, true);
  else document.removeEventListener('scroll', onLibraryMenuScroll, true);
}
function onLibraryMenuScroll(event) {
  if (!event.target.closest?.('.lib-menu')) closeLibraryMenu(true);
}
function toggleLibraryMenu(toggle) {
  const menu = toggle.nextElementSibling;
  if (!menu) return;
  const opening = menu.hidden;
  closeLibraryMenu();
  if (opening) {
    menu.hidden = false;
    menu.showPopover();
    const rect = toggle.getBoundingClientRect();
    menu.style.maxHeight = `${Math.max(72, Math.max(rect.top, innerHeight - rect.bottom) - 12)}px`;
    menu.style.left = `${Math.max(8, Math.min(rect.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${innerHeight - rect.bottom >= menu.offsetHeight + 8 ? rect.bottom + 4 : Math.max(8, rect.top - menu.offsetHeight - 4)}px`;
    toggle.setAttribute('aria-expanded', 'true');
    trackLibraryMenuScroll(true);
    menu.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
  }
}

function ensureLibraryGridDelegation(grid) {
  if (grid.dataset.delegated) return;
  grid.dataset.delegated = '1';
  grid.addEventListener('click', async (event) => {
    const toggle = event.target.closest('.lib-menu-toggle');
    if (toggle && grid.contains(toggle)) {
      toggleLibraryMenu(toggle);
      return;
    }
    const button = event.target.closest('button');
    if (button && grid.contains(button)) {
      const inMenu = Boolean(button.closest('.lib-menu'));
      if (inMenu) closeLibraryMenu(true);
      if (button.dataset.editImage) {
        button.disabled = true;
        try {
          const result = await window.suira.imageEditor.open({ itemId: button.dataset.editImage });
          if (!result?.ok) showGlobalToast(result?.error || '打开图片失败', 'error');
        } catch (error) { showGlobalToast(error.message || '打开图片失败', 'error'); }
        finally { button.disabled = false; }
        return;
      }
      if (button.dataset.paste) { pasteItemToTarget(button.dataset.paste); return; }
      if (button.dataset.reveal) {
        const result = await window.suira.actions.run(button.dataset.reveal, 'files.reveal');
        if (result?.ok) showGlobalToast(result.message || '已在资源管理器中定位', 'success');
        else showGlobalToast(result?.error || '定位失败', 'error');
        return;
      }
      if (button.dataset.copy) {
        if (button.getAttribute('aria-busy') === 'true') return;
        const card = button.closest('.library-card');
        const morph = window.SuiraUI?.morphProgressButton?.(button, { activeText: '复制中' });
        let result;
        try {
          result = await window.suira.actions.run(button.dataset.copy, 'output.copy');
        } catch {
          morph?.cancel();
          showGlobalToast('未能复制，请重试。', 'error');
          return;
        }
        if (result?.ok) {
          morph?.finish('已复制', 1150);
          if (card) {
            card.classList.remove('is-tactile-copied');
            void card.offsetWidth;
            card.classList.add('is-tactile-copied');
            clearTimeout(card.__copyAnimTimer);
            card.__copyAnimTimer = setTimeout(() => card.classList.remove('is-tactile-copied'), 1100);
          }
          showGlobalToast('已复制', 'copied');
        } else {
          morph?.cancel();
          showGlobalToast(result?.error || '复制失败', 'error');
        }
        return;
      }
      if (button.dataset.ocr) {
        const id = button.dataset.ocr;
        if (state.ocrBusy.has(id)) return;
        state.ocrBusy.add(id);
        renderLibrary();
        if (state.page === 'shelf') renderTaskDetail();
        try {
          const result = await window.suira.ocr.recognizeItem(id);
          if (!result?.ok) throw new Error(result?.error || '识别失败');
          showGlobalToast('识别完成', 'success');
        } catch (error) {
          showGlobalToast(error.message || '识别失败', 'error');
        } finally {
          state.ocrBusy.delete(id);
          renderLibrary();
          if (state.page === 'shelf') renderTaskDetail();
          await refreshLibrary().catch(() => {});
        }
        return;
      }
      if (button.dataset.pin) {
        const result = await window.suira.actions.run(button.dataset.pin, 'image.pin');
        if (result?.ok) showGlobalToast('已钉在桌面', 'success', 'pin');
        else showGlobalToast(result?.error || '钉图失败', 'error');
        return;
      }
      if (button.dataset.open) {
        const result = await window.suira.actions.run(button.dataset.open, 'output.open');
        if (!result?.ok) showGlobalToast(result?.error || '打开失败', 'error');
        return;
      }
      if (button.dataset.shelf || button.dataset.fix) {
        const shelf = button.dataset.shelf;
        const failure = shelf ? '未能加入任务，请重试。' : '未能更新收藏，请重试。';
        if (button.getAttribute('aria-busy') === 'true') return;
        button.setAttribute('aria-busy', 'true');
        try {
          const result = shelf ? await window.suira.actions.run(shelf, 'output.shelf')
            : await window.suira.content.togglePin(button.dataset.fix);
          if (result?.canceled) return;
          if (!result?.ok) { showGlobalToast(result?.error || failure, 'error'); return; }
          if (shelf) showGlobalToast(result.message || '已加入任务', 'success', 'task');
          else {
            showGlobalToast(result.pinned ? '已收藏，不会被自动清理' : '已取消收藏', 'success', result.pinned ? 'favorite' : 'unfavorite');
            await refreshLibrary().catch(() => showGlobalToast('收藏已更新，请刷新素材库。', 'error'));
          }
        } catch { showGlobalToast(failure, 'error'); }
        finally { button.removeAttribute('aria-busy'); }
        return;
      }
      if (button.dataset.delete) {
        const deleteId = button.dataset.delete;
        button.disabled = true;
        try {
          const result = await window.suira.content.remove(deleteId);
          if (!result?.ok) throw Error(result?.error || '删除失败');
          const message = result.taskCount ? `已删除内容，并从 ${result.taskCount} 个任务移除` : '已删除内容';
          showRemoveFeedback(message, result, refreshLibrary, () => {
            const restored = document.getElementById(`library-actions-${deleteId}`)?.previousElementSibling;
            return $('#page-library.is-active') && (restored || $('#library-grid .lib-menu-toggle') || $('#library-capture'));
          });
        } catch (error) {
          showGlobalToast(error.message || '删除失败', 'error');
        } finally { button.disabled = false; }
        return;
      }
      return;
    }
    const card = event.target.closest('[data-preview]');
    if (card && grid.contains(card)) openPreview(card.dataset.preview);
  });
}

function extractLibraryLinkHost(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    return parsed.host || raw;
  } catch {
    return raw.replace(/^https?:\/\//i, '').split('/')[0] || raw;
  }
}

function extractLibraryLinkMonogram(host) {
  const clean = String(host || '').toLowerCase().replace(/^www\./, '');
  if (!clean) return 'L';
  if (clean === 'x.com' || clean.endsWith('.x.com') || clean === 'twitter.com' || clean.endsWith('.twitter.com')) return '𝕏';
  if (/^\d+\.\d+\.\d+\.\d+/.test(clean)) return 'IP';
  const ch = clean.match(/[a-z0-9]/i);
  return ch ? ch[0].toUpperCase() : 'L';
}

function extractLibraryFileExt(title, filePath) {
  const candidate = String(title || filePath || '').trim();
  const base = candidate.split(/[\\/]/).pop() || candidate;
  const dot = base.lastIndexOf('.');
  if (dot > 0 && dot < base.length - 1) {
    const ext = base.slice(dot + 1).replace(/[^a-z0-9]/gi, '').toUpperCase();
    if (ext) return ext.slice(0, 4);
  }
  return 'FILE';
}

const LIBRARY_GENERIC_IMAGE_TITLES = new Set(['', '剪贴板图片', '屏幕截图', '图片', '截图']);

function formatLibraryImageCaption(item) {
  const rawTitle = String(item?.title || '').trim();
  if (!LIBRARY_GENERIC_IMAGE_TITLES.has(rawTitle)) {
    return { text: rawTitle, isMeta: false, needsNaturalFallback: false };
  }
  const width = Math.round(Number(item?.meta?.width || 0));
  const height = Math.round(Number(item?.meta?.height || 0));
  if (width > 0 && height > 0) {
    return { text: `${width}×${height}`, isMeta: true, needsNaturalFallback: false };
  }
  return { text: '', isMeta: true, needsNaturalFallback: false };
}

function libraryDateBucket(timestamp, now = Date.now()) {
  const date = new Date(Number(timestamp));
  if (!timestamp || !Number.isFinite(date.getTime())) return '日期未知';
  if (date.toDateString() === new Date(now).toDateString()) return '今天';
  return date.getFullYear() + '年' + (date.getMonth() + 1) + '月' + date.getDate() + '日';
}

function libraryClock(timestamp) {
  const date = new Date(Number(timestamp));
  if (!timestamp || !Number.isFinite(date.getTime())) return '';
  return [date.getHours(), date.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
}

function libraryGroupLabel(label, count) {
  const unit = collectionView === 'captures' ? '张' : '条';
  return escapeHtml(label) + ' <i>' + (collectionResult?.pages > 1 ? '本页 ' : '') + count + ' ' + unit + '</i>';
}

function createLibraryDateGroup(key, html) {
  const el = document.createElement('div');
  el.className = 'lib-date-group';
  el.dataset.group = key;
  el.setAttribute('role', 'heading');
  el.setAttribute('aria-level', '2');
  el.innerHTML = el._suiraSig = html;
  return el;
}

function createLibraryCard(item, derivedCount, sig, excerpt, reusable) {
  const fileDesc = item.kind === 'files' && window.SuiraFileName
    ? window.SuiraFileName.describeFileItem(item, 28, item.title)
    : null;
  const rawTitle = fileDesc ? fileDesc.full : item.title;
  const compactBody = SuiraTextSpacing.compactCapture(item.text || item.filePath || '');
  const normBody = compactBody.replace(/\s+/g, ' ').trim();
  let displayTitle = fileDesc ? fileDesc.display : (item.title || '');
  let titleClass = 'lib-card-title';
  let isAutoExcerpt = false;
  let imageCaption = null;
  if (item.kind === 'image') {
    imageCaption = formatLibraryImageCaption(item);
    displayTitle = imageCaption.text;
    if (imageCaption.isMeta) titleClass = 'lib-card-meta';
  } else if (item.kind === 'link') {
    displayTitle = extractLibraryLinkHost(item.text || item.title) || displayTitle;
  } else if (item.kind === 'text') {
    const normTitle = String(displayTitle || '').replace(/\s+/g, ' ').trim();
    const prefixLen = Math.min(18, normTitle.length, normBody.length);
    isAutoExcerpt = !normTitle || /^(文字|纯文字|文本|剪贴板)$/.test(normTitle) || (
      prefixLen > 0 && (
        normBody.startsWith(normTitle.slice(0, prefixLen)) ||
        normTitle.startsWith(normBody.slice(0, prefixLen))
      )
    );
    if (isAutoExcerpt) {
      const isCode = /^[\d\s-]{4,10}$/.test(normBody);
      displayTitle = normBody.length ? (isCode ? `${normBody.length} 位短码` : `${normBody.length} 字`) : '纯文字';
      titleClass = 'lib-card-meta';
    }
  }
  const titleHtml = excerpt ? excerpt.html(displayTitle) : escapeHtml(displayTitle);
  const bodyHtml = item.kind === 'image' && (item.filePath || item.thumbnail) ? '' :
    excerpt && compactBody ? excerpt.html(compactBody, 220, 16) : escapeHtml(compactBody.slice(0, 220) || '无文字内容');
  if (reusable) {
    // A new query changes only highlighting and the excerpt. Keep the action menu and focus.
    if (reusable._titleHtml !== titleHtml) reusable.querySelector('.shelf-card-head b').innerHTML = titleHtml;
    if (reusable._bodyHtml !== bodyHtml) reusable.querySelector('.shelf-text').innerHTML = bodyHtml;
    reusable._titleHtml = titleHtml;
    reusable._bodyHtml = bodyHtml;
    return reusable;
  }
  const isShortSnippet = item.kind === 'text' && !compactBody.includes('\n')
    && /^(?=.{4,18}$)(?=.*[0-9])[A-Za-z0-9]+(?:[ -][A-Za-z0-9]+)*$/.test(normBody);
  const cardClasses = [
    'library-card',
    isShortSnippet ? 'is-short-snippet' : '',
    isAutoExcerpt && !isShortSnippet ? 'is-auto-excerpt' : ''
  ].filter(Boolean).join(' ');
  const objectVisual = item.kind === 'link'
    ? `<div class="lib-obj-visual lib-link-visual" aria-hidden="true"><span class="lib-site-badge">${escapeHtml(extractLibraryLinkMonogram(displayTitle))}</span><span class="lib-link-arrow">↗</span></div>`
    : item.kind === 'files'
      ? `<div class="lib-obj-visual lib-file-visual" aria-hidden="true"><span class="lib-file-doc"><span class="lib-file-ext">${escapeHtml(extractLibraryFileExt(rawTitle, item.filePath))}</span></span></div>`
      : '';
  const id = escapeHtml(item.id);
  const open = item.kind === 'files' || item.kind === 'link';
  const copyButton = `<button type="button" data-copy="${id}">复制</button>`;
  const quickEdit = item.kind === 'image' && item.filePath;
  const hasNotes = item.kind === 'image' && item.imageNotes && item.imageNotes !== '[]';
  const card = document.createElement('article');
  card.className = cardClasses;
  card.tabIndex = -1;
  card.dataset.kind = item.kind;
  const ratio = Number(item.meta?.height) / Number(item.meta?.width);
  if (item.kind === 'image' && Number.isFinite(ratio) && ratio > 0) {
    card.style.setProperty('--image-ratio', String(ratio));
  }
  card.dataset.id = card.dataset.preview = item.id;
  card.innerHTML = `${objectVisual}
      <header class="shelf-card-head">
        <span class="kind-tag ${escapeHtml(item.kind)}">${KIND_LABELS[item.kind] || '内容'}</span>
        <b class="${titleClass}" data-hint="${escapeHtml(rawTitle || displayTitle || '')}">${titleHtml}</b>
        ${item.pinned ? '<span class="pin-mark" title="已收藏，不会被自动清理">收藏</span>' : ''}
        <time>${libraryClock(item.createdAt)}</time>
      </header>
      ${item.kind === 'image' && (item.filePath || item.thumbnail)
        ? `<div class="lib-media">${item.thumbnail ? `<img class="shelf-thumb" src="${escapeHtml(item.thumbnail)}" alt="" loading="lazy" decoding="async">` : '<span class="shelf-thumb-placeholder" aria-hidden="true"></span>'}</div>`
        : `<p class="shelf-text">${bodyHtml}</p>`}
      ${derivedCount ? `<div class="derived-note">${derivedCount} 个处理结果</div>` : ''}
      ${hasNotes ? '<span class="lib-noted" title="含批注" aria-label="含批注">' + window.suiraIcons.svg('comment') + '</span>' : ''}
      <footer class="shelf-card-actions">
        ${quickEdit ? '<button type="button" data-edit-image="' + id + '" data-hint="编辑图片" aria-label="编辑图片">' + window.suiraIcons.svg('pen') + '</button>' : ''}
        ${open ? `<button type="button" data-open="${id}">打开</button>` : copyButton}
        <button type="button" class="lib-menu-toggle" aria-label="更多操作" aria-expanded="false" aria-controls="library-actions-${id}">${window.suiraIcons.svg('more_horizontal')}</button>
        <div class="lib-menu" id="library-actions-${id}" popover="manual" hidden>
          ${open ? copyButton : ''}
          <button type="button" data-paste="${id}">粘贴</button>
          ${item.kind === 'image' && !quickEdit ? `<button type="button" data-edit-image="${id}">编辑图片</button>` : ''}
          ${item.kind === 'image' ? `<button type="button" data-ocr="${id}"${state.ocrBusy.has(item.id) ? ' disabled' : ''}>${state.ocrBusy.has(item.id) ? '识别中…' : '提取文字'}</button>` : ''}
          ${item.kind === 'image' ? `<button type="button" data-pin="${id}">钉住</button>` : ''}
          ${item.kind === 'files' ? `<button type="button" data-reveal="${id}">所在文件夹</button>` : ''}
          <button type="button" data-shelf="${id}">加入任务</button>
          <button type="button" data-fix="${id}">${item.pinned ? '取消收藏' : '收藏'}</button>
          <button type="button" class="is-danger" data-delete="${id}">删除</button>
        </div>
      </footer>`;
  if (item.kind === 'image') {
    const thumbImg = card.querySelector('.shelf-thumb');
    if (thumbImg) {
      if (item.thumbnail) {
        thumbImg.onerror = () => {
          thumbImg.onerror = null;
          thumbImg.dataset.usedThumbnailFallback = '1';
          if (thumbImg.src !== item.thumbnail) thumbImg.src = item.thumbnail;
        };
      }

    }
  }
  card._suiraSig = sig;
  card._titleHtml = titleHtml;
  card._bodyHtml = bodyHtml;
  return card;
}

function renderLibrary() {
  const grid = $('#library-grid');
  ensureLibraryGridDelegation(grid);
  const active = document.activeElement;
  const focusedCard = grid.contains(active) ? active.closest('.library-card')?.dataset.id : null;
  const focusIndex = focusedCard ? [...grid.querySelectorAll(':scope > .library-card')].findIndex(card => card.dataset.id === focusedCard) : -1;
  const items = getVisibleItems();
  const count = collectionResult?.count ?? items.length;
  const kinds = collectionResult?.byKind;
  const filtered = collectionDates.from != null || collectionDates.until != null || state.query || state.filter !== 'all' || collectionView !== 'recent';
  const summary = $('#page-library .lib-count');
  summary.textContent = filtered || !kinds
    ? count + (state.filter === 'image' || ['captures', 'duplicates'].includes(collectionView) ? ' 张图片' : ' 条记录')
    : '共 ' + (collectionResult.total ?? count) + ' 条记录 · 图片 ' + kinds.image + ' 张';
  const unique = collectionResult?.uniqueImages;
  if (kinds && !filtered && unique != null && unique < kinds.image) {
    summary.textContent += '（去重后 ' + unique + ' 张）';
  }
  summary.title = kinds ? '图片 ' + kinds.image + ' · 文字 ' + kinds.text + ' · 文件 ' + kinds.files + ' · 链接 ' + kinds.link + '（含重复记录）' : '';
  if (!items.length) {
    window.SuiraCollection?.sync(items,collectionResult);
    closeLibraryMenu();
    if (pinyinPending && state.query) {
      grid.innerHTML = '<div class="library-empty library-searching" role="status">正在查找拼音匹配…</div>';
      if (focusedCard) $('#library-search').focus({ preventScroll: true });
      return;
    }
    const empty = collectionView === 'captures' && !state.query && collectionDates.from == null && collectionDates.until == null
      ? '还没有截图。点击右上角「截图」开始。'
      : collectionView === 'duplicates' ? '没有找到完全相同的图片'
      : collectionView === 'favorites' ? '当前没有匹配的收藏'
      : filtered ? '没有找到匹配的内容' : '还没有内容。截图、复制文字，或从随手面板开始。';
    grid.innerHTML = `<div class="library-empty" role="status">${empty}</div>`;
    if (filtered) {
      const reset = document.createElement('button');
      reset.className = 'quiet-btn';
      reset.type = 'button';
      reset.textContent = '查看全部素材';
      reset.onclick = () => {
        const search = $('#library-search');
        window.SuiraCollection?.resetDates();
        search.value = '';
        search.dispatchEvent(new Event('input'));
        $('#library-filters [data-filter="all"]').click();
        $('.collection-views [data-view="recent"]').click();
        search.focus();
      };
      grid.querySelector('.library-empty').append(reset);
    }
    if (focusedCard) $('#library-search').focus({ preventScroll: true });
    return;
  }
  const derivedCounts = new Map();
  for (const item of state.items) {
    for (const parentId of item.parentIds || []) derivedCounts.set(parentId, (derivedCounts.get(parentId) || 0) + 1);
  }
  const menuCard = grid.querySelector('.lib-menu-toggle[aria-expanded="true"]')?.closest('.library-card');
  const existingCards = new Map();
  const existingGroups = new Map();
  let loadMore = null;
  for (const node of [...grid.children]) {
    if (node.classList.contains('library-card') && node.dataset.id) existingCards.set(node.dataset.id, node);
    else if (node.classList.contains('lib-date-group') && node.dataset.group) existingGroups.set(node.dataset.group, node);
    else if (node.classList.contains('library-load-more')) loadMore = node;
    else node.remove();
  }
  const now = Date.now();
  const buckets = new Map();
  for (const item of items) {
    const day = libraryDateBucket(item.createdAt, now);
    if (!buckets.has(day)) buckets.set(day, []);
    buckets.get(day).push(item);
  }
  const visibleIds = new Set(items.slice(0, libraryVisibleLimit).map(item => item.id));
  const excerpt = state.query && window.SuiraSearchExcerpt.create(state.query, true);
  const desired = [];
  for (const [day, groupItems] of buckets) {
    const group = { key: day, label: day };
    const visibleGroupItems = groupItems.filter(item => visibleIds.has(item.id));
    if (!visibleGroupItems.length) continue;
    const groupSig = libraryGroupLabel(group.label, groupItems.length);
    let groupEl = existingGroups.get(group.key);
    if (groupEl) {
      existingGroups.delete(group.key);
      if (groupEl._suiraSig !== groupSig) groupEl.innerHTML = groupEl._suiraSig = groupSig;
    } else groupEl = createLibraryDateGroup(group.key, groupSig);
    desired.push(groupEl);
    for (const item of visibleGroupItems) {
      const derivedCount = derivedCounts.get(item.id) || 0;
      const relTime = libraryClock(item.createdAt);
      const dims = `${Math.round(Number(item.meta?.width || 0))}x${Math.round(Number(item.meta?.height || 0))}`;
      const sig = `${item.kind}\0${item.title}\0${item.pinned ? 1 : 0}\0${item.imageNotes && item.imageNotes !== '[]' ? 1 : 0}\0${relTime}\0${dims}\0${item.thumbnail || ''}\0${item.text || ''}\0${item.filePath || ''}\0${derivedCount}\0${state.ocrBusy.has(item.id) ? 1 : 0}`;
      const prev = existingCards.get(item.id);
      const query = item.kind === 'image' ? '' : state.query;
      if (prev && prev._suiraSig === sig && prev._searchQuery === query) {
        existingCards.delete(item.id);
        desired.push(prev);
        continue;
      }
      if (prev && prev === menuCard) closeLibraryMenu();
      const reusable = prev?._suiraSig === sig ? prev : null;
      if (reusable) existingCards.delete(item.id);
      const card = createLibraryCard(item, derivedCount, sig, query && excerpt, reusable);
      card._searchQuery = query;
      desired.push(card);
    }
  }
  for (const staleGroup of existingGroups.values()) staleGroup.remove();
  for (const stale of existingCards.values()) {
    if (stale === menuCard) closeLibraryMenu();
    const placeholder = stale.dataset.kind === 'image' && stale.querySelector('.shelf-thumb-placeholder');
    if (placeholder) libraryThumbnailObserver?.unobserve(placeholder);
    stale.remove();
  }
  if (items.length > libraryVisibleLimit) {
    if (!loadMore) {
      loadMore = document.createElement('button');
      loadMore.type = 'button';
      loadMore.className = 'library-load-more';
      loadMore.addEventListener('click', () => {
        const visible = getVisibleItems();
        const previousLimit = libraryVisibleLimit;
        libraryVisibleLimit = Math.min(visible.length, libraryVisibleLimit + LIBRARY_PAGE_SIZE);
        const thumbnailIds = visible.slice(previousLimit, libraryVisibleLimit)
          .filter(item => item.kind === 'image' && !item.thumbnail).map(item => item.id);
        renderLibrary();
        if (thumbnailIds.length) window.suira.content.list({ limit: 300, excludeWorkspace: true, thumbnailsOnly: true, thumbnailIds }).catch(() => {});
      });
    }
    loadMore.textContent = `加载更多（${libraryVisibleLimit}/${items.length}）`;
    desired.push(loadMore);
  } else if (loadMore) loadMore.remove();
  // Append runs of new cards in one mutation. Keep surviving controls in
  // place, including the focused button, without re-indexing a live list.
  let current = grid.firstElementChild;
  for (let i = 0; i < desired.length;) {
    const node = desired[i++];
    if (current === node) current = node.nextElementSibling;
    else if (node.parentNode) grid.insertBefore(node, current);
    else {
      const batch = document.createDocumentFragment();
      batch.append(node);
      while (i < desired.length && !desired[i].parentNode) batch.append(desired[i++]);
      grid.insertBefore(batch, current);
    }
  }
  observeLibraryThumbnails(grid);
  window.SuiraCollection?.sync(items,collectionResult);
  if (focusedCard && !grid.contains(document.activeElement)) {
    const nextCards = [...grid.querySelectorAll(':scope > .library-card')];
    const next = nextCards.find((card) => card.dataset.id === focusedCard) || nextCards[Math.min(focusIndex, nextCards.length - 1)];
    const target = active.matches('.library-card') ? next : next?.querySelector('.lib-menu-toggle');
    target?.focus({ preventScroll: true });
  }
}

function closeLibraryMenu(restoreFocus = false) {
  const toggle = $('#library-grid .lib-menu-toggle[aria-expanded="true"]');
  if (!toggle) return false;
  toggle.nextElementSibling.hidePopover();
  toggle.nextElementSibling.hidden = true;
  toggle.setAttribute('aria-expanded', 'false');
  trackLibraryMenuScroll(false);
  if (restoreFocus) toggle.focus({ preventScroll: true });
  return true;
}
document.addEventListener('pointerdown', event => {
  if (!event.target.closest('.lib-menu, .lib-menu-toggle')) closeLibraryMenu();
});
document.addEventListener('focusin', event => {
  if (!event.target.closest('.lib-menu, .lib-menu-toggle')) closeLibraryMenu();
});
window.addEventListener('resize', () => closeLibraryMenu(true));
window.addEventListener('blur', () => closeLibraryMenu());
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && closeLibraryMenu(true)) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}, true);

/* ---------- preview ---------- */

/** 优先读取原图，没有文件路径时使用内联缩略图。 */
function previewImageSource(item) {
  const filePath = String(item?.filePath || '').trim();
  if (!filePath) return item?.thumbnail || '';
  // Windows 路径转 file:// URL：逐段转义（空格、#、? 等），保留盘符的冒号
  const encoded = filePath
    .replace(/\\/g, '/')
    .split('/')
    .map((part, index) => (index === 0 && /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part)))
    .join('/');
  return `file:///${encoded}`;
}

/** 文件条目可能是多行路径（剪贴板里复制的路径列表），统一拆成路径数组。 */
function previewFilePaths(item) {
  const paths = [];
  const push = (value) => {
    const text = String(value || '').trim();
    if (text && !paths.includes(text)) paths.push(text);
  };
  String(item?.text || '').split(/\r?\n/).forEach(push);
  push(item?.filePath);
  return paths;
}

function previewPlaceholder(message) {
  const el = document.createElement('div');
  el.className = 'preview-empty';
  el.textContent = message;
  return el;
}

let previewLoadSeq = 0;
let previewNotes;
let previewImages = [];
function browseImage(delta) {
  const index = previewImages.indexOf(state.previewId);
  const next = previewImages[index + delta];
  if (index >= 0 && next && !$('#preview').hidden) openPreview(next);
}
async function openPreview(itemId, options = {}) {
  if (previewNotes?.keepOpen()) return;
  const seq = ++previewLoadSeq;
  let item = options?.item || state.items.find((entry) => entry.id === itemId) || null;
  if (!item && typeof window.suira?.content?.get === 'function') {
    try {
      const fetched = await window.suira.content.get(itemId);
      if (seq !== previewLoadSeq) return;
      item = fetched?.item || (fetched?.id ? fetched : null);
    } catch {}
  }
  const preview = $('#preview');
  if (!preview || seq !== previewLoadSeq) return;
  if (!item) {
    showGlobalToast('内容不存在或已被清理', 'error');
    return;
  }
  const shelfView = options?.shelfView && ['text', 'link'].includes(item.kind) ? options.shelfView : null;
  state.previewId = item.id;
  state.previewCopyAction = shelfView ? 'output.copy-shelf' : 'output.copy';
  const kind = $('#preview-kind');
  kind.textContent = KIND_LABELS[item.kind] || '内容';
  kind.className = `kind-tag ${item.kind}`;
  const displayTitle = shelfView?.title || item.title || '未命名内容';
  $('#preview-title').textContent = displayTitle;
  $('#preview-title').title = displayTitle;
  $('#preview-time').textContent = relativeTime(item.createdAt);

  const body = $('#preview-body');
  previewNotes?.dispose();
  previewNotes = null;
  body.replaceChildren();
  body.classList.remove('is-pixel-mode');
  if (item.kind !== 'image' && window.SuiraSmartCard?.describeItem && window.SuiraSmartCard?.buildMetaNode) {
    const desc = window.SuiraSmartCard.describeItem(item);
    const metaNode = window.SuiraSmartCard.buildMetaNode(desc, {
      onCopy: async (val, label) => {
        try {
          const added = await window.suira.content.addText({ text: val, title: label || '智能复制', source: 'derived' });
          if (!added?.ok || !added.item?.id) throw new Error(added?.error || '保存复制内容失败');
          const committed = await window.suira.returnTo.commit({ itemId: added.item.id, intent: 'copy-only' });
          if (!committed?.ok || !committed?.copied) throw new Error(committed?.error || committed?.message || '写入剪贴板失败');
          showGlobalToast(`已复制 ${label || ''}`.trim(), 'success');
        } catch (err) {
          showGlobalToast(err.message || '复制失败', 'error');
        }
      }
    });
    if (metaNode) body.appendChild(metaNode);
  }
  const pixels=$('#preview-pixels');
  const edit = $('#preview-edit');
  $('#preview-discussion').hidden = true;
  edit.hidden = item.kind !== 'image' || !item.filePath;
  pixels.hidden=item.kind!=='image';pixels.disabled=!item.filePath;
  pixels.textContent=item.filePath?'原始像素':'缩略图';pixels.setAttribute('aria-pressed','false');
  if (item.kind === 'image') {
    const source = previewImageSource(item);
    if (source) {
      const image = document.createElement('img');
      image.className = 'preview-image';
      image.alt = item.title || '图片预览';
      image.onload = () => {
        if (seq !== previewLoadSeq) return;
        const summary = window.SuiraSmartCard?.describeItem?.(item)?.summary;
        const dimensions = (item.meta?.width || image.naturalWidth) + ' × ' + (item.meta?.height || image.naturalHeight) + ' px';
        const meta = summary?.includes('px') ? summary : [dimensions, summary].filter(Boolean).join(' · ');
        $('#preview-time').textContent = relativeTime(item.createdAt) + '  ·  ' + meta;
      };
      image.onerror=()=>{
        if (seq !== previewLoadSeq) return;
        edit.hidden = true;
        image.onerror=null;
        if(item.thumbnail&&image.src!==item.thumbnail){image.src=item.thumbnail;pixels.disabled=true;pixels.textContent='原图不可用';showGlobalToast('原图无法读取，正在显示缩略图','error');}
        else {
          previewNotes?.dispose();
          previewNotes = null;
          body.replaceChildren(previewPlaceholder('原图无法读取'));
        }
      };
      image.src = source;
      if (!item.meta?.workspace && !item.decryptFailed && window.SuiraImageNotes) {
        previewNotes = window.SuiraImageNotes.mount(body, image, item, showGlobalToast);
      } else body.appendChild(image);
    } else {
      body.appendChild(previewPlaceholder('这张图片没有可读取的文件'));
    }
  } else if (item.kind === 'files') {
    const paths = previewFilePaths(item);
    if (!paths.length) {
      body.appendChild(previewPlaceholder('没有可显示的文件路径'));
    } else {
      const list = document.createElement('ul');
      list.className = 'preview-file-list';
      for (const filePath of paths) {
        const row = document.createElement('li');
        row.textContent = filePath;
        list.appendChild(row);
      }
      body.appendChild(list);
    }
  } else {
    const text = String(shelfView ? shelfView.text : (item.text || ''));
    if (!text.trim()) {
      body.appendChild(previewPlaceholder('（无文字内容）'));
    } else {
      // 只读、可选中复制的全文区；内容用 textContent 写入，不拼 innerHTML
      const content = document.createElement('div');
      content.className = 'preview-text';
      content.textContent = shelfView ? text : SuiraTextSpacing.compactCapture(text);
      body.appendChild(content);
    }
  }

  const cleanup = $('#preview-clean-spacing');
  const cleanupRow = $('#preview-clean-row');
  cleanupRow.hidden = Boolean(shelfView) || !['text', 'link'].includes(item.kind);
  $('#preview-copy').textContent = shelfView ? '复制' : (cleanupRow.hidden ? '复制' : '复制原文');
  cleanup.onclick=async()=>{try{const result=await window.suira.textTools.transform(String(item.text||''),'compact');if(!result?.ok)throw Error(result?.error||'整理失败');const saved=await window.suira.content.addText({text:result.text,title:'整理间距后的文字',source:'derived'});if(!saved?.ok)throw Error(saved?.error||'保存失败');const copied=await window.suira.actions.run(saved.item.id,'output.copy');if(!copied?.ok)throw Error(copied?.error||'复制失败');const content=$('.preview-text');if(content)content.textContent=result.text;showGlobalToast('已清理间距并复制，原文保持不变','copied');}catch(error){showGlobalToast(error.message,'error');}};
  const fromTask = $('#page-shelf').classList.contains('is-active');
  $('#preview-paste').hidden = fromTask;
  previewImages = item.kind === 'image' && state.page === 'library'
    ? $$('#library-grid .library-card[data-kind=image]').map(node => node.dataset.id) : [];
  const current = previewImages.indexOf(item.id);
  $('#preview-browse').hidden = current < 0 || previewImages.length < 2;
  $('#preview-prev').disabled = current <= 0;
  $('#preview-next').disabled = current >= previewImages.length - 1;
  $('#preview-browse span').textContent = (current+1) + ' / ' + previewImages.length;
  const opening = preview.hidden;
  preview.hidden = false;
  if (opening && window.SuiraUI) window.SuiraUI.openDialog(preview, { close: closePreview });
  const closeButton = $('#preview-close');
  if (closeButton) closeButton.focus({ preventScroll: true });
}

/** 关闭预览层；返回本次是否真的关闭了（供 Esc 判断要不要拦截）。 */
function closePreview() {
  if (previewNotes?.keepOpen()) return true;
  previewNotes?.dispose();
  previewNotes = null;
  previewLoadSeq += 1;
  const preview = $('#preview');
  if (!preview || preview.hidden) return false;
  preview.hidden = true;
  preview._dialogCleanup?.();
  previewImages = [];
  state.previewId = '';
  const body = $('#preview-body');
  if (body) body.replaceChildren();
  return true;
}

function togglePreviewPixels() {
  if (previewNotes) return previewNotes.togglePixels();
  const image=$('#preview-body .preview-image'),button=$('#preview-pixels');
  if(!image?.naturalWidth)return;
  const enabled=button.getAttribute('aria-pressed')!=='true';
  button.setAttribute('aria-pressed',String(enabled));button.textContent=enabled?'适应窗口':'原始像素';
  $('#preview-body').classList.toggle('is-pixel-mode',enabled);
  image.style.width=enabled?`${image.naturalWidth/(window.devicePixelRatio||1)}px`:'';
}

/** 复制内容并尝试直接粘回打开随序之前所在的应用。 */
async function pasteItemToTarget(itemId) {
  const id = String(itemId || '');
  if (!id) return;
  try {
    const result = await window.suira.returnTo.commit({ itemId: id, intent: 'return-and-paste' });
    if (result?.ok) showGlobalToast(result.message || '已复制', 'copied');
    else showGlobalToast(result?.error || '粘贴失败', 'error');
  } catch (error) {
    showGlobalToast(error.message || '粘贴失败', 'error');
  }
}

/* ---------- settings ---------- */

function syncAutoLaunchUi(settings) {
  const autoInput = $('#setting-auto-launch');
  const silentInput = $('#setting-auto-launch-silent');
  const statusEl = $('#auto-launch-status');
  if (!autoInput || !silentInput) return;
  const info = settings?.autoLaunchStatus || {};
  const supported = info.supported !== false;
  const silentSupported = info.silentSupported !== false;
  const enabled = Boolean(settings?.launchAtLogin);
  const silent = settings?.launchAtLoginSilent !== false;
  autoInput.checked = enabled;
  autoInput.disabled = !supported;
  silentInput.checked = silent;
  silentInput.disabled = !supported || !silentSupported || !enabled;
  const silentRow = silentInput.closest('.setting-row');
  if (silentRow) silentRow.hidden = !silentSupported;
  const hasOsEntry = Boolean(info.enabled);
  if (statusEl) {
    let notice = '';
    if (!supported) {
      notice = info.reason || info.notice || '当前系统暂不支持应用内配置开机自启。';
    } else if (info.syncError) {
      notice = [`开机自启同步失败：${info.syncError}`, info.notice].filter(Boolean).join(' ');
    } else if (info.readError) {
      notice = '暂时无法读取系统开机自启状态，请稍后重试。';
    } else if (!enabled && hasOsEntry) {
      notice = info.pathMismatch
        ? '检测到系统中仍存在指向旧程序路径的随序开机启动项，请开启以更新为当前位置，或先开启再关闭以移除。'
        : (info.disabledBySystem
          ? '检测到系统中仍存在被任务管理器禁用的随序开机启动项，如需移除请先开启再关闭「开机自动启动」开关。'
          : '检测到系统中仍存在随序开机启动项，如需移除请先开启再关闭「开机自动启动」开关。');
    } else if (enabled && (info.notice || info.orphanedDisabled || info.disabledBySystem || info.requiresApproval || info.pathMismatch)) {
      notice = info.notice || (info.orphanedDisabled
        ? '系统开机启动项已缺失且残留任务管理器禁用记录，请先关闭再重新开启「开机自动启动」以重新创建。'
        : (info.requiresApproval
          ? '已在系统登记开机启动项，请前往「系统设置 → 通用 → 登录项」批准随序。'
          : (info.pathMismatch
            ? '当前系统开机启动项仍指向旧程序路径，请先关闭再重新开启「开机自动启动」以更新为当前程序位置。'
            : '已在 Windows 任务管理器「启动应用」中被禁用，请到任务管理器重新启用随序。')));
    }
    statusEl.textContent = notice;
    statusEl.hidden = !notice;
  }
}

// Controls with no secondary effects share the settings IPC acknowledgement.
const simpleSettings = {
  record: 'recordClipboard', sensitive: 'pauseSensitive', paste: 'pasteAfterCopy',
  encrypt: 'encryptContent', days: 'retentionDays', max: 'maxItems', langs: 'ocrLangs',
  'panel-compact': 'panelCompact', 'panel-recent': 'panelRecent',
  'collect-selection': 'collectSelection', 'collect-private': 'collectPrivate',
  'collect-suggest': 'collectSuggest', selection: 'selectionEnabled'
};
const pendingSettings = new Map();
const defaultOn = new Set(['encryptContent', 'panelRecent', 'collectSelection', 'collectSuggest']);

function reflectSetting(input, key, value) {
  if (input.type === 'checkbox') input.checked = defaultOn.has(key) ? value !== false : Boolean(value);
  else {
    input.value = value ?? '';
    if (input.tagName === 'SELECT') window.SuiraGlassSelect?.refresh(input);
  }
  if (key === 'panelCompact') {
    const tag = $('#preview-mode-tag');
    const emptyKey = $('#preview-mini-keys .is-empty');
    if (tag) tag.textContent = input.checked ? '紧凑面板（仅已绑定）' : '完整 38 键';
    if (emptyKey) emptyKey.hidden = input.checked;
  }
}

function syncSimpleSettings(settings, initial = false) {
  for (const [id, key] of Object.entries(simpleSettings)) {
    const input = $('#setting-' + id);
    if (!input || pendingSettings.has(key) || (!initial && !Object.hasOwn(settings,key))) continue;
    if (input === document.activeElement && input.type === 'number' && !initial) continue;
    reflectSetting(input, key, settings[key]);
  }
}

async function saveSimpleSetting(input, key) {
  if (pendingSettings.has(key)) {
    reflectSetting(input, key, pendingSettings.get(key));
    return;
  }
  const previous = state.settings?.[key];
  const number = input.type === 'number';
  const name = input.closest('.setting-row')?.querySelector('b')?.textContent || '设置';
  if (number && (!input.value || !input.validity.valid)) {
    reflectSetting(input, key, previous);
    showGlobalToast(name + '未保存，请输入 ' + input.min + ' 到 ' + input.max + ' 之间的整数', 'error');
    return;
  }
  const value = number ? input.valueAsNumber : input.type === 'checkbox' ? input.checked : input.value;
  pendingSettings.set(key, value);
  input.setAttribute('aria-busy','true');
  input.setAttribute('aria-disabled','true');
  if (number) input.readOnly = true;
  if (input.tagName === 'SELECT') {
    input.disabled = true;
    window.SuiraGlassSelect?.refresh(input);
  }
  try {
    const result = await window.suira.settings.update({[key]:value});
    if (!result?.ok) throw Error(result?.error || name + '未保存，请重试');
    const confirmed = result.settings?.[key] ?? value;
    state.settings = {...state.settings, [key]:confirmed};
    reflectSetting(input, key, confirmed);
    if (input.getClientRects().length) showGlobalToast(name + '已保存', 'success', 'saved');
  } catch (error) {
    reflectSetting(input, key, state.settings?.[key] ?? previous);
    showGlobalToast(error.message || name + '未保存，请重试', 'error');
  } finally {
    pendingSettings.delete(key);
    input.removeAttribute('aria-busy');
    input.removeAttribute('aria-disabled');
    if (number) input.readOnly = false;
    if (input.tagName === 'SELECT') {
      input.disabled = false;
      window.SuiraGlassSelect?.refresh(input);
    }
  }
}

let settingsRefreshVersion = 0;
async function refreshSettings() {
  const version = ++settingsRefreshVersion;
  const settings = await window.suira.settings.get();
  if (version !== settingsRefreshVersion) return;
  state.settings = settings;
  syncSimpleSettings(settings, true);
  renderSelectionExclusions(settings.selectionExcludedApps||[]);
  $('#setting-global-shortcuts').checked=settings.globalShortcutsEnabled===true;
  syncAutoLaunchUi(settings);
  if ($('#setting-launchpad-mouse')) $('#setting-launchpad-mouse').value = settings.launchpadMouse || 'off';
  if($('#setting-alt-hold-peek'))$('#setting-alt-hold-peek').checked=settings.altHoldPeek!==false;
  if($('#setting-snippet-expander'))$('#setting-snippet-expander').checked=settings.snippetExpanderEnabled===true;
  applyTranslateSettings(settings);
  const hydrateSecondarySettings = async () => {
    if (version !== settingsRefreshVersion) return;
    const info = await window.suira.app.info().catch(() => null);
    if (version !== settingsRefreshVersion) return;
    if (info) {
  if ($('#app-version')) $('#app-version').textContent = `版本 ${info?.version || '—'}`;
  if ($('#user-data-path')) $('#user-data-path').textContent = info?.dataPath || info?.userData || '';
  const dataWarning = $('#user-data-warning');
  dataWarning.hidden = !info?.dataRootNotice;
  dataWarning.textContent = info?.dataRootNotice
    ? `默认位置不可写，数据暂存在${info.dataRootNotice}。请备份重要内容，避免数据随目录一起被清理。` : '';
    }
  };
  const afterFirstPaint = () => {
    if (version !== settingsRefreshVersion) return;
    if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(hydrateSecondarySettings, { timeout: 650 });
    else setTimeout(hydrateSecondarySettings, 120);
  };
  requestAnimationFrame(() => requestAnimationFrame(afterFirstPaint));
}

function bindSettings() {
  for (const help of document.querySelectorAll('.setting-help-inline')) {
    help.addEventListener('toggle', () => {
      if (!help.open) return;
      const viewport = help.closest('.settings-layout').getBoundingClientRect();
      const anchor = help.getBoundingClientRect();
      const below = viewport.bottom - anchor.bottom;
      help.toggleAttribute('data-above', below < help.querySelector('p').offsetHeight + 8 && below < anchor.top - viewport.top);
    });
  }
  document.addEventListener('suira:settings-tab', event => {
    if (event.detail === 'ai') void refreshModelPacks();
    if (event.detail === 'shortcuts' || event.detail === 'ai') refreshShortcuts().catch(() => {});
  });
  for (const [id,key] of Object.entries(simpleSettings)) {
    const input = $('#setting-' + id);
    input.addEventListener('click', event => {
      if (pendingSettings.has(key)) event.preventDefault();
    });
    input.addEventListener('change', () => saveSimpleSetting(input, key));
  }
  $('#save-selection-exclusions').onclick=async()=>{await saveSelectionExclusions($('#setting-selection-exclusions').value.split(/[\n,;，；]+/));};
  const addSelectionExclusion = async () => {
    const input = $('#selection-exclusion-input');
    if (!input) return;
    const raw = input.value.split(/[\n,;，；]+/).map((s) => s.trim()).filter(Boolean);
    if (!raw.length) return;
    const current = $('#setting-selection-exclusions').value.split(/[\n,;，；]+/).map((s) => s.trim()).filter(Boolean);
    const merged = [...current];
    for (const name of raw) {
      if (!merged.some((item) => item.toLowerCase() === name.toLowerCase())) merged.push(name);
    }
    const ok = await saveSelectionExclusions(merged);
    if (ok) input.value = '';
  };
  $('#selection-exclusion-add')?.addEventListener('click', addSelectionExclusion);
  $('#selection-exclusion-input')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); addSelectionExclusion(); }
  });
  $('#selection-exclusion-chips')?.addEventListener('click', async (event) => {
    const btn = event.target.closest('button[data-remove-exclusion]');
    if (!btn) return;
    const targetName = btn.dataset.removeExclusion;
    const current = $('#setting-selection-exclusions').value.split(/[\n,;，；]+/).map((s) => s.trim()).filter(Boolean);
    await saveSelectionExclusions(current.filter((item) => item !== targetName));
  });
  $('#reset-window-size')?.addEventListener('click',async()=>{try{const result=await window.suira.window.reset();if(!result.ok)throw Error('无法调整当前窗口');}catch(error){showGlobalToast(error.message,'error');}});
  window.suira.settings.onChanged?.((updated) => {
    if (!updated) return;
    syncSimpleSettings(updated);
    state.settings = { ...(state.settings || {}), ...updated };
    if (typeof updated.launchAtLogin === 'boolean' || typeof updated.launchAtLoginSilent === 'boolean' || updated.autoLaunchStatus) {
      syncAutoLaunchUi(state.settings);
    }
  });
  $('#setting-auto-launch')?.addEventListener('change', async (event) => {
    const input = event.target;
    const enabled = input.checked;
    input.disabled = true;
    try {
      const result = await window.suira.settings.update({ launchAtLogin: enabled });
      if (result?.settings) state.settings = result.settings;
      if (!result?.ok) throw new Error(result?.error || '配置开机自启失败');
      syncAutoLaunchUi(state.settings || {});
      const notice = state.settings?.autoLaunchStatus?.notice || '';
      if (enabled && notice) {
        showGlobalToast(notice, 'warn');
      } else {
        showGlobalToast(enabled ? '已开启开机自动启动' : '已关闭开机自动启动', 'success');
      }
    } catch (error) {
      syncAutoLaunchUi(state.settings || {});
      showGlobalToast(error.message || '配置开机自启失败', 'error');
    } finally {
      syncAutoLaunchUi(state.settings || {});
    }
  });
  $('#setting-auto-launch-silent')?.addEventListener('change', async (event) => {
    const input = event.target;
    const silent = input.checked;
    input.disabled = true;
    try {
      const result = await window.suira.settings.update({ launchAtLoginSilent: silent });
      if (result?.settings) state.settings = result.settings;
      if (!result?.ok) throw new Error(result?.error || '保存静默启动设置失败');
      syncAutoLaunchUi(state.settings || {});
      showGlobalToast(silent ? '开机自启将静默驻留系统托盘' : '开机自启时将显示主工作台窗口', 'success');
    } catch (error) {
      syncAutoLaunchUi(state.settings || {});
      showGlobalToast(error.message || '保存静默启动设置失败', 'error');
    } finally {
      syncAutoLaunchUi(state.settings || {});
    }
  });
  $('#setting-launchpad-mouse')?.addEventListener('change', async event => {
    const result = await window.suira.settings.update({ launchpadMouse: event.target.value });
    if (!result?.ok) {
      event.target.value = (await window.suira.settings.get()).launchpadMouse || 'off';
      showGlobalToast(result?.error || '侧键设置失败', 'error');
    }
  });
  $('#setting-alt-hold-peek')?.addEventListener('change', async event => {
    const result = await window.suira.settings.update({ altHoldPeek: event.target.checked });
    if (result?.ok) await refreshShortcuts();
    if (!result?.ok) { event.target.checked = !event.target.checked; showGlobalToast(result?.error || '设置失败', 'error'); }
  });
  $('#setting-snippet-expander')?.addEventListener('change', async event => {
    try {
      const result = await window.suira.settings.update({ snippetExpanderEnabled: event.target.checked });
      if (!result?.ok) throw new Error(result?.error || '设置失败');
      showGlobalToast(event.target.checked ? '已开启全局输入短语展开' : '已关闭全局输入短语展开', 'success');
    } catch (error) {
      event.target.checked = !event.target.checked;
      showGlobalToast(error.message || '设置失败', 'error');
    }
  });
  $$('[data-workspace-layout]').forEach(btn => {
    btn.addEventListener('click', async () => {
      try {
        const res = await window.suira.windowSnap?.layout?.(btn.dataset.workspaceLayout);
        if (!res?.ok) throw new Error(res?.error || '排布窗口失败');
        showGlobalToast(`已排布 ${res.arranged} 个窗口`, 'success');
      } catch (error) {
        showGlobalToast(error.message || '排布窗口失败', 'error');
      }
    });
  });
  $('#window-focus-mode-btn')?.addEventListener('click', async () => {
    try {
      const res = await window.suira.windowSnap?.focusMode?.();
      if (!res?.ok) throw new Error(res?.error || '切换专注模式失败');
      showGlobalToast(res.active ? `已开启专注模式（最小化 ${res.minimized} 个干扰窗口）` : `已退出专注模式（恢复 ${res.restored} 个窗口）`, 'success');
    } catch (error) {
      showGlobalToast(error.message || '切换专注模式失败', 'error');
    }
  });
  $('#setting-shortcut-priority')?.addEventListener('change', async event => {
    const input = event.target, enabled = input.checked;
    input.disabled = true;
    try {
      const result = await window.suira.settings.update({shortcutPriority:enabled});
      if (!result.ok) throw Error(result.error || '设置失败');
      await refreshShortcuts();
    } catch (error) {
      input.checked = !enabled;
      showGlobalToast(error.message, 'error');
    } finally { input.disabled = false; }
  });
  $('#setting-global-shortcuts').addEventListener('change', async event => {
    const input=event.target, enabled=input.checked;
    if(enabled && !confirm('开启后，随序会在其他应用中响应已注册的组合键，Alt+字母可能覆盖它们的菜单快捷键。若开启了随序优先，其他软件可能收不到冲突的面板组合键。是否开启？')){input.checked=false;return;}
    input.disabled=true;
    try{const result=await window.suira.settings.update({globalShortcutsEnabled:enabled});if(!result.ok)throw Error(result.error||'设置失败');await refreshShortcuts();}
    catch(error){input.checked=!enabled;showGlobalToast(error.message,'error');}finally{input.disabled=false;}
  });
  $('#shortcut-check').addEventListener('click',async event=>{
    const button=event.target;button.disabled=true;
    try{const snapshot=await window.suira.shortcuts.get();if(snapshot.globalEnabled){await window.suira.shortcuts.retry();await refreshShortcuts();}const report=await window.suira.shortcuts.check();renderShortcutCheck(report.entries);}
    catch(error){showGlobalToast(error.message,'error');}finally{button.disabled=false;}
  });
  $('#setup-shortcuts')?.addEventListener('click',async()=>{if(standaloneTool==='settings'){window.SuiraSettingsTab?.('shortcuts');$('#setting-global-shortcuts')?.scrollIntoView({block:'center'});$('#shortcut-check')?.click();}else openStandaloneSettings('shortcuts');});
  bindTranslateSettings();
  bindShortcutEditors();
}

/* ---------- 本机模型 ---------- */

let packPoll, packRequest = 0;
async function refreshModelPacks() {
  const api = window.suira.models;
  if (!api) return;
  clearTimeout(packPoll);
  const notice = $('#model-notice');
  try {
    const revision = ++packRequest;
    const packs = await api.status();
    if (revision !== packRequest) return;
    const batch = $('#model-batch');
    const missing = packs.filter(pack => !pack.ready);
    const running = packs.some(pack => pack.batch);
    if (batch && api.installMissing) {
      batch.hidden = !missing.length && !running;
      const button = batch.querySelector('button');
      batch.querySelector('small').textContent = missing.length + ' 个模型，约 ' + Math.ceil(missing.reduce((n,p) => n + p.size,0) / 1e6) + ' MB';
      button.disabled = !running && packs.some(p => p.downloading);
      button.textContent = running ? '暂停下载' : '一键下载';
      button.onclick = async () => {
        button.disabled = true;
        notice.textContent = '';
        try {
          const job = running ? api.cancelBatch() : api.installMissing();
          void refreshModelPacks();
          const result = await job;
          notice.textContent = result?.ok ? '离线模型已就绪' : result?.error || '已暂停，可继续下载';
        } catch { notice.textContent = '请检查网络后重试'; }
        finally { void refreshModelPacks(); }
      };
    }
    let downloading = running;
    for (const pack of packs) {
      const row = document.querySelector('#offline-packs [data-pack="' + pack.id + '"]');
      if (!row) continue;
      let button = row.querySelector('button');
      if (!button) {
        button = document.createElement('button');
        button.type = 'button';
        button.className = 'quiet-btn';
        row.append(button);
        button.onclick = async () => {
          notice.textContent = '';
          button.disabled = true;
          try {
            if (button.dataset.busy === 'true') await api.cancel(pack.id);
            else {
              const pending = api.install(pack.id);
              void refreshModelPacks();
              const result = await pending;
              notice.textContent = result.ok ? pack.label + '已校验，可离线使用' : result.error;
            }
          } catch { notice.textContent = '模型管理暂不可用，请重试'; }
          finally { void refreshModelPacks(); }
        };
      }
      downloading ||= pack.downloading;
      button.disabled = running;
      button.dataset.busy = String(pack.downloading);
      button.textContent = pack.downloading ? '暂停 ' + Math.floor(pack.received / pack.size * 100) + '%'
        : pack.bundled ? '已内置，校验' : pack.ready ? '已安装，校验' : '下载 ' + Math.ceil(pack.size / 1000000) + ' MB';
      button.setAttribute('aria-label', pack.label + '，' + button.textContent);
    }
    if (downloading && !document.hidden) packPoll = setTimeout(refreshModelPacks, 600);
  } catch { notice.textContent = '读取本机模型状态失败'; }
}

function applyTranslateSettings(settings) {
  $('#setting-translate-target').value = settings.translateTarget || 'zh';
  $('#setting-voice-mic').value=settings.voiceMic==='soft'?'soft':'near';
  $('#setting-voice-language').value = settings.voiceLanguage || 'zh';
  void refreshModelPacks();
}

function bindTranslateSettings() {
  $('#import-models').onclick = async event => {
    const button = event.currentTarget;
    const notice = $('#model-notice');
    button.disabled = true;
    notice.textContent = '正在选择并校验本地模型…';
    try {
      const result = await window.suira.models.importFolder();
      notice.textContent = result.cancelled ? '' : result.ok ? '已校验：' + result.imported.join('、') : result.error;
    } catch { notice.textContent = '模型导入失败，请重试'; }
    finally { button.disabled = false; void refreshModelPacks(); }
  };
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refreshModelPacks();
  });
  let lanRunning = false;
  const syncLanUi = (data) => {
    lanRunning = Boolean(data?.running);
    const btn = $('#lan-toggle-btn');
    const wrap = $('#lan-qr-wrap');
    if (btn) btn.textContent = lanRunning ? '停止扫码互传' : '开启扫码互传';
    if (wrap) wrap.hidden = !lanRunning;
    if (lanRunning) {
      if ($('#lan-qr-img') && data.qrDataUrl) $('#lan-qr-img').src = data.qrDataUrl;
      if ($('#lan-url-text')) $('#lan-url-text').textContent = data.url?.split('?')[0] || '';
      if ($('#lan-status-text')) $('#lan-status-text').textContent = `已接收 ${data.receivedCount || 0} 次，已共享 ${data.sharedCount || 0} 项`;
    }
  };
  window.suira.lanTransfer?.status?.().then(syncLanUi).catch(() => {});
  window.suira.lanTransfer?.onStatus?.(syncLanUi);
  $('#lan-manage-btn')?.addEventListener('click', async () => {
    try {
      const res = await window.suira.lanTransfer.open();
      if (!res?.ok) throw new Error(res?.error || '无法打开扫码互传');
    } catch (error) {
      showGlobalToast(error.message, 'error');
    }
  });
  $('#lan-toggle-btn')?.addEventListener('click', async () => {
    const btn = $('#lan-toggle-btn');
    btn.disabled = true;
    try {
      const res = lanRunning ? await window.suira.lanTransfer.stop() : await window.suira.lanTransfer.start();
      if (!res?.ok) throw new Error(res?.error || '操作失败');
      syncLanUi(await window.suira.lanTransfer.status());
    } catch (error) {
      showGlobalToast(error.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });
  const renderSnippets = (list = []) => {
    const host = $('#snippet-list');
    if (!host) return;
    host.replaceChildren();
    if (!list.length) {
      const empty = document.createElement('p');
      empty.className = 'setting-hint';
      empty.textContent = '暂无快捷短语，添加一个常用回复或代码模板试试。';
      host.append(empty);
      return;
    }
    for (const item of list) {
      const row = document.createElement('div');
      row.className = 'snippet-row';
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'quiet-btn';
      copyBtn.textContent = `${item.trigger} · 展开复制`;
      copyBtn.onclick = async () => {
        try {
          const res = await window.suira.snippets.expand(item.id);
          if (!res?.ok) throw new Error(res?.error || '展开短语失败');
          showGlobalToast(`已展开「${item.trigger}」并复制`, 'success');
        } catch (error) {
          showGlobalToast(error.message || '展开短语失败', 'error');
        }
      };
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'quiet-btn';
      delBtn.textContent = '删除';
      delBtn.onclick = async () => {
        try {
          const res = await window.suira.snippets.remove(item.id);
          if (!res?.ok) throw new Error(res?.error || '删除短语失败');
          renderSnippets(res.snippets);
        } catch (error) {
          showGlobalToast(error.message || '删除短语失败', 'error');
        }
      };
      const preview = document.createElement('span');
      preview.className = 'snippet-preview';
      preview.textContent = item.body.slice(0, 80);
      row.append(copyBtn, preview, delBtn);
      host.append(row);
    }
  };
  window.suira.snippets?.list?.().then(renderSnippets).catch(() => {});
  $('#snippet-save-btn')?.addEventListener('click', async () => {
    try {
      const trigger = $('#snippet-trigger')?.value || '';
      const body = $('#snippet-body')?.value || '';
      const res = await window.suira.snippets?.save?.({ trigger, body });
      if (!res?.ok) {
        if (res?.proRequired) window.suiraShowProBlock?.(res);
        showGlobalToast(res?.error || '保存短语失败', 'error');
        return;
      }
      $('#snippet-trigger').value = '';
      $('#snippet-body').value = '';
      renderSnippets(res.snippets);
      showGlobalToast('快捷短语已保存', 'success');
    } catch (error) {
      showGlobalToast(error.message || '保存短语失败', 'error');
    }
  });
  $('#script-run-btn')?.addEventListener('click', async () => {
    try {
      const picked = await window.suira.scripts?.pick?.();
      if (!picked?.ok) {
        if (picked?.proRequired) window.suiraShowProBlock?.(picked);
        if (!picked?.canceled) showGlobalToast(picked?.error || '选择脚本失败', 'error');
        return;
      }
      showGlobalToast(`正在运行 ${picked.name}…`);
      const res = await window.suira.scripts.run(picked.filePath);
      if (res?.ok) showGlobalToast(res.stdout ? `脚本完成，输出已复制（${res.stdout.length} 字）` : '脚本已执行完成', 'success');
      else {
        if (res?.proRequired) window.suiraShowProBlock?.(res);
        showGlobalToast(res?.error || '脚本执行失败', 'error');
      }
    } catch (error) {
      showGlobalToast(error.message || '脚本执行失败', 'error');
    }
  });
  $('#setting-voice-open').addEventListener('click', async () => {
    try {
      const result = await window.suira.voice.open();
      if (!result?.ok) throw Error(result?.error || '无法打开录音窗口');
    } catch (error) {
      const status = $('#setting-voice-status');
      delete status.dataset.errorField;
      status.className = 'setting-hint is-error';
      status.textContent = error.message;
    }
  });
  $('#setting-voice-shortcuts').addEventListener('click', () => {
    window.SuiraSettingsTab?.('shortcuts');
    const target = $('#setting-global-shortcuts').checked ? $('#setting-key-voice') : $('#setting-global-shortcuts');
    target.scrollIntoView({block:'center'});
    target.focus({preventScroll:true});
  });
  async function chooseVoiceKey(accelerator) {
    if (!$('#setting-global-shortcuts').checked) {
      $('#setting-voice-shortcuts').click();
      showGlobalToast('请先启用全局快捷键，再选择听写键');
      return;
    }
    const result = await window.suira.shortcuts.set({name:'voice',accelerator});
    await refreshShortcuts();
    showGlobalToast(result?.ok ? '单独轻点一次开始，再点一次填入原输入框' : result?.error || '无法启用听写键');
  }
  for (const button of $$('[data-voice-tap]')) {
    button.addEventListener('click', () => chooseVoiceKey(button.dataset.voiceTap));
  }
  $('#voice-panel-slot').addEventListener('change', async event => {
    const select = event.currentTarget;
    if (!select.value) return;
    select.disabled = true;
    try {
      const result = await window.suira.shortcuts.set({name:'voice', panelKey:select.value});
      if (!result?.ok) throw new Error(result?.error || '无法移动面板位置');
      showGlobalToast('听写位置已更新');
    } catch(error) {
      showGlobalToast(error.message, 'error');
    } finally {
      select.disabled = false;
      await refreshShortcuts();
    }
  });
  for (const button of $$('[data-compact-binding]')) {
    button.addEventListener('click', async event => {
      event.preventDefault();
      const name = button.dataset.compactBinding;
      const accelerator = name === 'quick' ? 'Alt+,' : 'Alt+.';
      const result = await window.suira.shortcuts.set({name,accelerator});
      await refreshShortcuts();
      showGlobalToast(result?.ok ? '已改为 ' + prettyAccelerator(accelerator) : result?.error || '注册失败，已保留原键位');
    });
  }
  // Focused, time-limited test only. Never save or display normal typed characters.
  const testFn = $('#voice-test-fn'), fnResult = $('#voice-fn-result');
  testFn?.addEventListener('click', () => {
    if (testFn.dataset.testing) return;
    testFn.dataset.testing = '1';
    testFn.focus();
    fnResult.textContent = '请在 5 秒内单独按一下 Fn，保持此窗口在前台。';
    // Suspend our own accelerators just as in the shortcut recorder.
    const paused = window.suira.shortcuts.capture(true).catch(() => null);
    const done = text => {
      clearTimeout(timer);
      delete testFn.dataset.testing;
      void paused.then(result => result?.ok && window.suira.shortcuts.capture(false)).catch(() => {});
      testFn.removeEventListener('keydown', detect);
      testFn.removeEventListener('blur', cancel);
      fnResult.textContent = text;
    };
    const cancel = () => done('检测已取消。');
    const detect = event => {
      if (event.repeat || event.isComposing) return;
      event.preventDefault();
      const key = event.key;
      if (key === 'Escape') return cancel();
      if (/^F(?:[1-9]|10|11|1[3-9]|2[0-4])$/.test(key)) {
        done('检测到 ' + key + '，可以在快捷键设置中录入此键。');
      } else if (key === 'Control') {
        done('检测到' + (event.location === 2 ? '右' : '左') + ' Ctrl，可选上方对应按钮。');
      } else done('收到按键事件，但无法直接用作单键听写。建议轻点 Ctrl。');
    };
    const timer = setTimeout(() => done('未收到独立按键。若已按 Fn，可能由键盘内部处理。可选轻点 Ctrl，或在键盘驱动支持时将 Fn 映射为 F13。'),5000);
    testFn.addEventListener('keydown', detect);
    testFn.addEventListener('blur', cancel);
  });
  for (const [id, key] of [['#setting-translate-target', 'translateTarget'], ['#setting-voice-language', 'voiceLanguage'], ['#setting-voice-mic','voiceMic']]) {
    $(id).addEventListener('change', async event => {
      const result = await window.suira.settings.update({ [key]: event.target.value });
      if (!result?.ok) showGlobalToast('设置保存失败', 'error');
    });
  }
  $('#setting-translate-test').addEventListener('click', async event => {
    const status = $('#setting-translate-status');
    const button = event.currentTarget;
    button.disabled = true;
    status.textContent = '正在本机试译…';
    let result;
    try { result = await window.suira.translate.test(); }
    catch (error) { result = { error: error.message }; }
    finally { button.disabled = false; }
    if (!result?.ok) {
      status.textContent = result?.error || '测试失败';
      status.className = 'setting-hint is-error';
      return;
    }
    status.textContent = `可用：${result.sample || result.text}`;
    status.className = 'setting-hint is-ok';
  });
}

/* ---------- 快捷键改键 ---------- */

const KEY_LABELS = {
  ' ': 'Space', arrowup: 'Up', arrowdown: 'Down', arrowleft: 'Left', arrowright: 'Right',
  escape: 'Esc', enter: 'Enter', tab: 'Tab', backspace: 'Backspace', delete: 'Delete'
};

/** 把键盘事件转成 Electron 加速键字符串。 */
function toAccelerator(event, name) {
  const modifiers = [];
  if (event.ctrlKey) modifiers.push('Control');
  if (event.altKey) modifiers.push('Alt');
  if (event.shiftKey) modifiers.push('Shift');
  if (event.metaKey) modifiers.push('Super');

  const raw = String(event.key || '');
  const lower = raw.toLowerCase();
  if (['control', 'alt', 'shift', 'meta'].includes(lower)) return ''; // 只按了修饰键
  const main = KEY_LABELS[lower] || (raw.length === 1 ? raw.toUpperCase() : raw);
  if (!main) return '';
  if (!modifiers.length) return name === 'voice' && /^F(?:[1-9]|10|11|1[3-9]|2[0-4])$/.test(main) ? main : '';
  return [...modifiers, main].join('+');
}

/** 把加速键字符串渲染成更易读的形式。 */
function prettyAccelerator(accelerator) {
  if (accelerator === 'RightCtrl') return '轻点右 Ctrl';
  if (accelerator === 'LeftCtrl') return '轻点左 Ctrl';
  return String(accelerator || '')
    .replace(/CommandOrControl/gi, 'Ctrl')
    .replace(/Control/gi, 'Ctrl')
    .replace(/Super/gi, 'Win')
    .split('+')
    .join(' + ');
}

/**
 * 按住型唤起不再有额外的本地校验：主进程与普通快捷键同一套规则
 * （一个修饰键 + 一个主键），录制结果直接交给 `shortcuts:set` 校验。
 */

function bindShortcutEditors() {
  const editors = [
    { name: 'quick', input: $('#setting-key-quick'), status: $('#status-quick') },
    { name: 'collect', input: $('#setting-key-collect'), status: $('#status-collect') },
    { name: 'collectCapture', input: $('#setting-key-collectCapture'), status: $('#status-collectCapture') },
    { name: 'longCapture', input: $('#setting-key-longCapture'), status: $('#status-longCapture') },
    { name: 'capture', input: $('#setting-key-capture'), status: $('#status-capture') },
    { name: 'momentary', input: $('#setting-key-momentary'), status: $('#status-momentary') },
    { name: 'launchpad', input: $('#setting-key-launchpad'), status: $('#status-launchpad') },
    { name: 'panelCycle', input: $('#setting-key-panelCycle'), status: $('#status-panelCycle') },
    { name: 'pinnedToggle', input: $('#setting-key-pinnedToggle'), status: $('#status-pinnedToggle') },
    { name: 'voice', input: $('#setting-key-voice'), status: $('#status-voice') },
    { name: 'clipboardBar', input: $('#setting-key-clipboardBar'), status: $('#status-clipboardBar') }
  ];

  for (const editor of editors) {
    const input = editor.input;
    if (!input) continue;
    let captureReady = Promise.resolve();
    let captureActive = false;
    let captureStarting = false;
    let deferBlurRelease = false;
    let focusRequest = 0;
    let valueBeforeCapture = '';
    let captureSaved = false;
    const prepareCapture = () => {
      if (captureActive) return Promise.resolve({ ok: true });
      if (captureStarting) return captureReady;
      captureStarting = true;
      editor.status.textContent = '正在暂停其他快捷键…';
      editor.status.className = 'shortcut-status is-warn';
      captureReady = window.suira.shortcuts.capture(true).then(result => {
        captureActive = result?.ok === true;
        if (!captureActive) {
          editor.status.textContent = result?.error || '无法暂停其他快捷键';
          editor.status.className = 'shortcut-status is-error';
        }
        return result;
      }).catch(() => {
        editor.status.textContent = '无法开始录入，请重新打开快捷键设置后再试';
        editor.status.className = 'shortcut-status is-error';
        return { ok: false };
      }).finally(() => { captureStarting = false; });
      return captureReady;
    };
    const focusAfterCapture = async () => {
      const request = ++focusRequest;
      const result = await prepareCapture();
      if (result?.ok && request === focusRequest && input.isConnected && document.activeElement !== input) input.focus();
    };
    input.addEventListener('pointerdown', event => {
      if (captureActive) return;
      // Do not let the browser focus the recorder until the main process has
      // released old OS shortcuts; otherwise a fast Alt+C can still capture.
      event.preventDefault();
      focusAfterCapture();
    });
    input.addEventListener('keydown', async (event) => {
      event.preventDefault();
      if (event.repeat || event.isComposing) return;
      if (event.key === 'Escape') { input.blur(); return; }
      const accelerator = toAccelerator(event, editor.name);
      if (!accelerator) {
        editor.status.textContent = editor.name === 'voice' ? '可用 F1–F11、F13–F24 或组合键' : '请按下「修饰键 + 主键」的组合';
        editor.status.className = 'shortcut-status is-warn';
        return;
      }
      await captureReady.catch(() => {});
      const result = await window.suira.shortcuts.set({ name: editor.name, accelerator });
      if (result?.ok) {
        captureSaved = true;
        input.value = prettyAccelerator(accelerator);
        editor.status.textContent = result.message || '已更新';
        if (result.message) showGlobalToast(result.message);
        editor.status.className = 'shortcut-status is-ok';
        input.blur();
      } else {
        editor.status.textContent = result?.error || '改键失败';
        editor.status.className = 'shortcut-status is-error';
      }
    });
    input.addEventListener('focus', () => {
      if (!captureActive) {
        // Keyboard navigation can focus the readonly input without pointerdown.
        // Blur it until the main process confirms the shortcut pause, then focus again.
        deferBlurRelease = true;
        input.blur();
        focusAfterCapture().finally(() => { deferBlurRelease = false; });
        return;
      }
      valueBeforeCapture = input.value;
      captureSaved = false;
      input.value = '';
      input.placeholder = editor.name === 'voice' ? '按功能键或组合键…' : '请按下组合键…';
      editor.status.textContent = '录入期间会暂时暂停其他快捷键';
      editor.status.className = 'shortcut-status is-warn';
    });
    input.addEventListener('blur', () => {
      if (deferBlurRelease) return;
      const saved = captureSaved;
      captureSaved = false;
      if (!saved) input.value = valueBeforeCapture;
      captureActive = false;
      focusRequest++;
      const pending = captureReady;
      captureReady = Promise.resolve();
      pending.finally(() => window.suira.shortcuts.capture(false)).catch(() => {});
    });
    window.addEventListener('blur', () => {
      if (!captureActive && !captureStarting) return;
      captureActive = false;
      captureStarting = false;
      captureReady = Promise.resolve();
      focusRequest++;
      if (!captureSaved) input.value = valueBeforeCapture;
    });
    window.addEventListener('focus', () => {
      if (document.activeElement === input) focusAfterCapture();
    });
  }

  // 清除绑定：解绑后该快捷键不再响应，条目保留以便重新绑定
  for (const button of document.querySelectorAll('[data-shortcut-clear]')) {
    button.addEventListener('click', async () => {
      const name = button.dataset.shortcutClear;
      const entry = editors.find((item) => item.name === name);
      const result = await window.suira.shortcuts.clear({ name });
      if (result?.ok) {
        if (entry) {
          entry.status.textContent = '已清除，该快捷键不再响应';
          entry.status.className = 'shortcut-status is-warn';
        }
        await refreshShortcuts();
      } else if (entry) {
        entry.status.textContent = result?.error || '清除失败';
        entry.status.className = 'shortcut-status is-error';
      }
    });
  }

  // 恢复默认：全部快捷键都回到出厂值
  const restoreButton = $('#shortcut-restore');
  if (restoreButton) {
    restoreButton.addEventListener('click', async () => {
      const result = await window.suira.shortcuts.restoreDefault();
      await refreshShortcuts();
      if (!result?.ok) {
        const status = $('#status-quick');
        if (status) {
          status.textContent = result?.error || '恢复默认失败';
          status.className = 'shortcut-status is-error';
        }
      }
    });
  }
}

function renderSelectionExclusions(list) {
  const apps = Array.isArray(list) ? list.map((s) => String(s || '').trim()).filter(Boolean) : [];
  const textarea = $('#setting-selection-exclusions');
  if (textarea) textarea.value = apps.join('\n');
  const summary = $('#selection-exclusions-summary');
  if (summary) summary.textContent = apps.length ? `不读取的应用 · 已跳过 ${apps.length} 个进程` : '不读取的应用 · 暂无跳过项';
  const host = $('#selection-exclusion-chips');
  if (!host) return;
  if (!apps.length) {
    host.innerHTML = '<p class="selection-exclusion-empty">未设置跳过进程，开启划词后将在所有支持复制的应用中生效。</p>';
    return;
  }
  host.innerHTML = apps.map((name) => (
    `<span class="selection-exclusion-chip" role="listitem"><span>${escapeHtml(name)}</span><button type="button" data-remove-exclusion="${escapeHtml(name)}" aria-label="移除 ${escapeHtml(name)}" data-icon="dismiss">${window.suiraIcons.svg('dismiss')}</button></span>`
  )).join('');
}

async function saveSelectionExclusions(list) {
  try {
    const result = await window.suira.settings.update({ selectionExcludedApps: list });
    if (!result?.ok) throw Error(result?.error || '保存失败');
    renderSelectionExclusions(result.settings.selectionExcludedApps || []);
    if ($('#selection-settings-status')) $('#selection-settings-status').textContent = '名单已更新';
    return true;
  } catch (error) {
    if ($('#selection-settings-status')) $('#selection-settings-status').textContent = error.message;
    return false;
  }
}

/** 从主进程拉取当前键位与注册状态并渲染。 */
function renderShortcutCheck(entries) {
  const target = $('#shortcut-check-result');
  if (!target || !Array.isArray(entries)) return;
  if (!entries.length) {
    target.innerHTML = '';
    return;
  }
  const labels = {
    registered: '已生效',
    available: '可用',
    conflict: '已被占用',
    protected: '系统保留',
    duplicate: '配置重复',
    watching: '侦测中',
    paused: '已暂停'
  };
  const isIssue = (entry) => ['conflict', 'duplicate', 'protected'].includes(entry?.state);
  const issues = entries.filter(isIssue);
  const okCount = entries.filter(entry => ['registered','watching'].includes(entry.state)).length;
  const summaryHtml = issues.length
    ? `<div class="shortcut-check-summary"><span class="is-ok">已生效 ${okCount} 项</span><span class="is-error">${issues.length} 项需处理</span></div>`
    : `<div class="shortcut-check-summary"><span class="is-ok">已生效 ${okCount} / ${entries.length} 项</span></div>`;
  const issuesHtml = issues.length
    ? `<div class="shortcut-check-issues">${issues.map((entry) => `<div><kbd>${escapeHtml(prettyAccelerator(entry.accelerator))}</kbd><small title="${escapeHtml(entry.reason || '')}">${escapeHtml(labels[entry.state] || '未生效')}</small></div>`).join('')}</div>`
    : '';
  const allRowsHtml = entries.map((entry) => {
    const cls = isIssue(entry) ? 'is-error' : ['registered','watching'].includes(entry.state) ? 'is-ok' : '';
    return `<div><kbd>${escapeHtml(prettyAccelerator(entry.accelerator))}</kbd><small class="${cls}" title="${escapeHtml(entry.reason || '')}">${escapeHtml(labels[entry.state] || '未知')}</small></div>`;
  }).join('');
  // Refreshing shortcuts must not detach the search target or collapse an open report.
  if (!target.querySelector('.shortcut-all-details')) {
    target.innerHTML = '<div class="shortcut-report"></div><details class="setting-disclosure shortcut-all-details"><summary></summary><div class="setting-disclosure-body"><div class="shortcut-matrix"></div></div></details>';
  }
  target.querySelector('.shortcut-report').innerHTML = summaryHtml + issuesHtml;
  target.querySelector('summary').textContent = `查看全部 ${entries.length} 项检测详情`;
  target.querySelector('.shortcut-matrix').innerHTML = allRowsHtml;
}
async function refreshShortcuts() {
  try {
    const snapshot = await window.suira.shortcuts.get();
    renderShortcutCheck(snapshot.startupCheck);
    const editable = snapshot.editable !== false;
    const editableNames = Array.isArray(snapshot.editableNames) ? new Set(snapshot.editableNames) : null;
    const canEdit = name => editable && (!editableNames || editableNames.has(name));
    document.querySelectorAll('.shortcut-input').forEach(control => {
      const name = control.id.replace(/^setting-key-/, '');
      control.disabled = !canEdit(name);
      if (!canEdit(name)) control.title = '此快捷键暂未接入当前原生宿主';
      else control.removeAttribute('title');
    });
    document.querySelectorAll('[data-shortcut-clear]').forEach(control => {
      const supported = canEdit(control.dataset.shortcutClear);
      control.disabled = !supported;
      if (!supported) control.title = '此快捷键暂未接入当前原生宿主';
      else control.removeAttribute('title');
    });
    const restoreShortcutButton = $('#shortcut-restore');
    if (restoreShortcutButton) {
      restoreShortcutButton.disabled = !editable;
      if (!editable) restoreShortcutButton.title = '当前运行环境不支持编辑快捷键';
      else restoreShortcutButton.title = '把全部快捷键改回出厂默认';
    }
    if($('#shortcut-check'))$('#shortcut-check').textContent=snapshot.globalEnabled?'重新检测':'检查快捷键';
    if($('#setting-global-shortcuts'))$('#setting-global-shortcuts').checked=snapshot.globalEnabled===true;
    const priority = $('#setting-shortcut-priority');
    if (priority) {
      priority.checked = snapshot.shortcutPriority === true;
      priority.disabled = !snapshot.globalEnabled;
    }
    const limitedNativeEditing = editableNames && editableNames.size < 8;
    const editingNote = !editable ? ' 当前运行环境不支持编辑快捷键。' : limitedNativeEditing ? ' 原生版可编辑随手面板、区域截图与剪贴板栏快捷键。' : '';
    if($('#shortcut-policy-status'))$('#shortcut-policy-status').textContent=(snapshot.globalEnabled===true?(priority?.checked ? '全局模式 · 面板键位优先响应' : '全局模式 · 被占用的键位每 2 秒重试'):'面板模式：仅在随手面板内响应。')+editingNote;
    const render = (name, inputId, statusId) => {
      const input = $(inputId);
      const status = $(statusId);
      if (!input || !status) return;
      const accelerator = snapshot?.bindings?.[name] || '';
      const entry = snapshot?.status?.[name];
      const compact = document.querySelector('[data-compact-binding="' + name + '"]');
      if (compact) compact.hidden = !accelerator || accelerator === (name === 'quick' ? 'Alt+,' : 'Alt+.') ||
        (entry?.ok !== false && !/^Alt\+F(?:1|9)$/i.test(accelerator));
      status.removeAttribute('title');
      input.value = prettyAccelerator(accelerator);
      input.placeholder = '点击录入';
      const clearBtn = document.querySelector(`[data-shortcut-clear="${name}"]`);
      if (clearBtn) {
        if (name === 'quick') clearBtn.textContent = accelerator === 'Alt+,' ? '释放 Alt+,' : '清除';
        const shouldHide = !accelerator;
        const wasFocused = shouldHide && document.activeElement === clearBtn;
        clearBtn.hidden = shouldHide;
        if (wasFocused) {
          const row = input.closest('.shortcut-edit');
          if (row) { row.tabIndex = -1; row.focus({ preventScroll: true }); }
        }
      }
      if (!accelerator && entry?.cleared) {
        status.textContent = '未绑定';
        status.className = 'shortcut-status is-warn';
      } else if(entry?.recording){
        status.textContent='录入中…';status.className='shortcut-status is-warn';
      } else if(entry?.localOnly){
        status.textContent='仅面板内';status.className='shortcut-status is-warn';
      } else if (entry && !entry.ok) {
        const rawErr = String(entry.error || '').trim();
        status.textContent = !rawErr || /占用|冲突|无法注册/.test(rawErr) ? '已被占用' : '注册失败';
        status.title = rawErr || '注册失败';
        status.className = 'shortcut-status is-error';
      } else if (entry?.priority) {
        status.textContent = '随序优先';
        status.className = 'shortcut-status is-ok';
      } else if (entry?.fallback && entry?.ok) {
        status.textContent = '已生效';
        status.className = 'shortcut-status is-ok';
      } else if (entry?.reserved) {
        status.textContent = `${entry.reserved} 已被系统占用`;
        status.className = 'shortcut-status is-warn';
      } else if (entry?.ok) {
        status.textContent = '已生效';
        status.className = 'shortcut-status is-ok';
      } else {
        status.textContent = '';
        status.className = 'shortcut-status';
      }
    };
    render('quick', '#setting-key-quick', '#status-quick');
    render('capture', '#setting-key-capture', '#status-capture');
    render('collect', '#setting-key-collect', '#status-collect');
    render('collectCapture', '#setting-key-collectCapture', '#status-collectCapture');
    render('longCapture', '#setting-key-longCapture', '#status-longCapture');
    window.WorkspaceUI?.shortcuts(snapshot);
    render('launchpad', '#setting-key-launchpad', '#status-launchpad');
    render('panelCycle', '#setting-key-panelCycle', '#status-panelCycle');
    render('pinnedToggle', '#setting-key-pinnedToggle', '#status-pinnedToggle');
    render('voice', '#setting-key-voice', '#status-voice');
    const peek = snapshot.globalEnabled && snapshot.altHoldPeek !== false;
    if ($('#panel-open-label')) $('#panel-open-label').textContent = peek ? '备用唤起键' : '打开面板';
    if ($('#panel-open-help')) $('#panel-open-help').textContent = peek
      ? snapshot.bindings?.quick === 'Alt+,' ? '释放后仍能轻点 Alt 打开，逗号组合键留给其他软件' : '轻点 Alt 也能打开，可清除备用键'
      : '打开或收起随手面板';
    const voiceKey = snapshot.bindings?.voice || '';
    const voiceChord = prettyAccelerator(voiceKey);
    const voiceEntry = snapshot.status?.voice;
    const tap = ['LeftCtrl','RightCtrl'].includes(voiceKey);
    const single = !!voiceKey && !voiceKey.includes('+');
    const custom = !!voiceKey && !tap;
    const slot = snapshot.voicePanelKey || '';
    document.querySelectorAll('[data-voice-tap]').forEach(button =>
      button.setAttribute('aria-pressed', String(button.dataset.voiceTap === voiceKey)));
    $('#setting-voice-shortcuts')?.classList.toggle('is-selected', custom);
    if ($('#voice-combo-label')) $('#voice-combo-label').textContent = custom ? voiceChord : '自定义';
    if ($('#voice-shortcut-summary')) $('#voice-shortcut-summary').textContent = !voiceChord ? '选择一个按键开始听写'
      : !snapshot.globalEnabled ? '已保存，开启全局快捷键后生效'
        : voiceEntry?.recording ? '正在录入快捷键'
          : voiceEntry?.ok ? '按一次开始，再按一次填入输入框'
            : voiceEntry?.error || '请检查按键冲突';
    if ($('#voice-key-help')) $('#voice-key-help').textContent = single ? '单键听写不占用面板键位' : slot ? '面板内按 ' + slot + ' · 在「AI 与语音」更换位置' : '在「AI 与语音」选择单键或面板位置';
    const slotSelect = $('#voice-panel-slot');
    if (slotSelect) {
      slotSelect.closest('.voice-position').hidden = single;
      const current = new Option(slot ? '按键 ' + slot : '选择空位',slot,true,true);
      current.disabled = !slot;
      slotSelect.replaceChildren(current, ...(snapshot.freePanelKeys || []).map(key=>new Option('按键 ' + key,key)));
      slotSelect.disabled = !snapshot.freePanelKeys?.length;
      window.SuiraGlassSelect?.refresh?.(slotSelect);
      $('#voice-slot-hint').textContent = custom && /\+[A-Z0-9=\-]$/i.test(voiceKey)
        ? '换位会同步更改组合键的主键' : '仅在面板内使用，换位不影响全局听写键';
    }
    render('clipboardBar', '#setting-key-clipboardBar', '#status-clipboardBar');

    // 按住型：状态来自 snapshot.status.momentary，除了注册结果还多一个 watching
    // （按住/松手侦测是否在运行）。不能用上面的通用渲染，文案与样式都不同。
    const momentaryInput = $('#setting-key-momentary');
    const momentaryStatus = $('#status-momentary');
    if (momentaryInput && momentaryStatus) {
      const accelerator = snapshot?.bindings?.momentary || '';
      const entry = snapshot?.status?.momentary;
      momentaryInput.value = prettyAccelerator(accelerator);
      momentaryInput.removeAttribute('title');
      momentaryInput.placeholder = '点击后按下组合键';
      const clearMomentary = document.querySelector('[data-shortcut-clear="momentary"]');
      if (clearMomentary) {
        const shouldHide = !accelerator;
        const wasFocused = shouldHide && document.activeElement === clearMomentary;
        clearMomentary.hidden = shouldHide;
        if (wasFocused) {
          const row = momentaryInput.closest('.shortcut-edit');
          if (row) { row.tabIndex = -1; row.focus({ preventScroll: true }); }
        }
      }
      if (!accelerator && entry?.cleared) {
        momentaryStatus.textContent = '未绑定';
        momentaryInput.title = '未绑定，点击输入框可重新设置';
        momentaryStatus.className = 'shortcut-status is-warn';
      } else if(entry?.recording){
        momentaryStatus.textContent='快捷键录入中，按住型侦测暂时暂停';momentaryStatus.className='shortcut-status is-warn';
      } else if(entry?.localOnly){
        momentaryStatus.textContent='全局快捷键未启用，按住型侦测已暂停';momentaryStatus.className='shortcut-status is-warn';
      } else if (entry && entry.watching === false) {
        // 侦测没跑起来时「按住显示、松手收起」无法兑现，必须如实告知。
        // 主进程的 error 可能已经是「按住型侦测未运行」本身，避免拼出重复文案；
        // 主进程没给具体原因时，按 helper 未启动来表述。
        const reason = String(entry.error || '').trim();
        const detail = reason && !reason.includes('按住型侦测未运行') ? reason : '按键侦测助手没有启动';
        momentaryStatus.textContent = `按住型侦测未运行：${detail}`;
        momentaryStatus.className = entry.ok ? 'shortcut-status is-warn' : 'shortcut-status is-error';
      } else if (entry && !entry.ok) {
        momentaryStatus.textContent = entry.error || '注册失败';
        momentaryStatus.className = 'shortcut-status is-error';
      } else if (entry?.fallback && entry?.ok) {
        momentaryStatus.textContent = '已生效';
        momentaryStatus.className = 'shortcut-status is-ok';
      } else if (entry?.reserved) {
        momentaryStatus.textContent = `注意：${entry.reserved} 已被系统占用`;
        momentaryStatus.className = 'shortcut-status is-warn';
      } else if (entry?.ok) {
        momentaryStatus.textContent = '按住生效，松手收起';
        momentaryStatus.className = 'shortcut-status is-ok';
      } else {
        momentaryStatus.textContent = '';
        momentaryStatus.className = 'shortcut-status';
      }
    }
  } catch {
    // 快捷键信息不可用时不阻塞设置页
  }
}

/* A successful write and a failed refresh are different outcomes. Never leave
   a create/delete dialog retryable merely because its follow-up read failed. */
async function refreshAfterChange(refresh) {
  try { await refresh(); }
  catch (error) { showGlobalToast(`操作已保存，但列表刷新失败：${error?.message || '请重新打开页面'}`, 'error'); }
}

/* ---------- modal ---------- */

/** 同步最大化按钮图标与提示（还原 / 最大化）。 */
function syncMaximizeIcon(maximized) {
  const button = $('#maximize');
  if (!button) return;
  const isMax = Boolean(maximized);
  button.setAttribute('aria-label', isMax ? '还原' : '最大化');
  button.title = isMax ? '还原' : '最大化';
  button.dataset.maximized = isMax ? '1' : '0';
  button.innerHTML = isMax ? window.suiraIcons.svg('restore') : window.suiraIcons.svg('maximize');
}
let modalVersion = 0;
let modalSubmit = null;
function openModal(title, placeholder, onConfirm, options = {}) {
  const version = ++modalVersion;
  $('#modal').hidden = false;
  $('#modal-title').textContent = title;
  const input = $('#modal-input');
  input.value = options.initial || '';
  input.placeholder = placeholder || '';
  const impact = $('#modal-impact');
  if (impact) {
    impact.textContent = options.impact || '';
    impact.hidden = !options.impact;
  }
  if (window.SuiraUI) window.SuiraUI.openDialog($('#modal'), { close: closeModal });
  else input.focus();
  if (options.initial) input.select();

  // expect：必须逐字输入确认词才允许提交。之前只判断「非空」，
  // 输入任意一个字符都能删任务或清空剪贴板。
  const expect = String(options.expect || '');
  const confirmBtn = $('#modal-confirm');
  // 上一次弹窗可能把按钮改成「删除」，每次打开都要恢复，否则标签与动作长期不符
  confirmBtn.textContent = options.confirmLabel || '创建';
  const hint = $('#modal-hint');
  let submitting = false;
  let dirty = false;
  let showError = false;
  const sync = ({ revealError = false } = {}) => {
    const ok = !expect || input.value.trim() === expect;
    confirmBtn.disabled = submitting || !ok || !input.value.trim();
    if (revealError) showError = true;
    const isErr = Boolean(showError && !ok && expect && (dirty || revealError));
    if (isErr) input.setAttribute?.('aria-invalid', 'true');
    else input.removeAttribute?.('aria-invalid');
    if (hint) {
      hint.hidden = !expect;
      hint.textContent = expect
        ? (ok ? `已确认：${expect}` : (isErr ? `输入不匹配，请输入「${expect}」以继续` : `请输入「${expect}」以继续`))
        : '';
      hint.className = `modal-hint ${ok ? 'is-ok' : (isErr ? 'is-error' : '')}`.trim();
    }
    return ok;
  };
  input.oninput = () => {
    dirty = true;
    showError = false;
    sync();
  };
  input.onblur = () => {
    if (dirty && input.value.trim()) sync({ revealError: true });
  };
  sync();

  const submitModal = async () => {
    const value = input.value.trim();
    if (!value) {
      if (expect) sync({ revealError: true });
      input.focus?.();
      return;
    }
    if (!sync({ revealError: true })) {
      input.focus?.();
      return;
    }
    if (submitting) return;
    submitting = true;
    confirmBtn.disabled = true;
    try {
      await onConfirm(value);
      if (version === modalVersion) {
        closeModal();
        if (state.page === 'shelf' && document.activeElement === document.body) {
          $(state.shelfViewMode === 'detail' ? '#shelf-back' : '#task-search').focus({preventScroll:true});
        } else if (document.activeElement?.closest?.('.task-card')) {
          document.activeElement.scrollIntoView({block:'nearest'});
        }
      }
    } catch (error) {
      // Keep the entered title/confirmation so a recoverable failure can retry.
      showGlobalToast(error?.message || '操作失败，请重试', 'error');
    } finally {
      submitting = false;
      if (version === modalVersion && !$('#modal').hidden) sync();
    }
  };
  modalSubmit = submitModal;
  confirmBtn.onclick = submitModal;
}

function closeModal() {
  ++modalVersion;
  modalSubmit = null;
  $('#modal').hidden = true;
  $('#modal')._dialogCleanup?.();
  const input = $('#modal-input');
  input.oninput = null;
  input.onblur = null;
  input.removeAttribute?.('aria-invalid');
  $('#modal-confirm').disabled = false;
}

/* ---------- events ---------- */

function cycleWorkbenchPage(event) {
  if (standaloneTool || event.defaultPrevented || event.key !== ' ' || event.isComposing || event.keyCode === 229 ||
      event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return false;
  // Only the page background and the navigation itself own this shortcut.
  // Inputs, task cards, buttons and custom controls retain their native Space.
  const target = event.target;
  const tab = target.closest?.('.win-tabs .nav-item');
  if (!tab && target !== document.body && target !== document.documentElement && target !== $('#main-scroll')) return false;
  if (target.isContentEditable || $('dialog[open], :popover-open, .cmd-overlay-backdrop') ||
      !$('#modal').hidden || !$('#preview').hidden || !$('#ar-detail-backdrop').hidden || !$('#license-backdrop').hidden) return false;
  const tabs = $$('.win-tabs .nav-item[data-page]').filter(item => !item.hidden && !item.disabled);
  const index = tabs.findIndex(item => item.dataset.page === state.page);
  if (index < 0 || tabs.length < 2) return false;
  event.preventDefault();
  if (!event.repeat) {
    const next = tabs[(index + 1) % tabs.length];
    navigate(next.dataset.page);
    if (tab) next.focus({ preventScroll: true });
  }
  return true;
}

function enterResults(first, key) {
  if (!first) return;
  if (key === 'Enter') first.click();
  else first.focus();
}

// The same route works for task folders in either layout and for dated material groups.
function bindResultKeys(field, list, selector) {
  const library = list.id === 'library-grid';
  const plain = event => !event.defaultPrevented && !event.isComposing && event.keyCode !== 229 &&
    !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
  if (library) {
    field.addEventListener('blur', () => { pendingLibraryKey = ''; });
    field.addEventListener('input', () => { pendingLibraryKey = ''; });
  }
  field.addEventListener('keydown', event => {
    if (!plain(event)) return;
    if (event.key === 'Escape' && field.value) {
      event.preventDefault();
      field.value = '';
      field.dispatchEvent(new Event('input', {bubbles:true}));
      return;
    }
    if (!['Enter','ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    if (event.repeat) return;
    if (library && (librarySearchStatus !== 'ready' || (pinyinPending && !state.items.length))) {
      if (librarySearchStatus === 'failed') updateCollection();
      pendingLibraryKey = event.key;
    } else enterResults(list.querySelector(selector), event.key);
  });
  list.addEventListener('keydown', event => {
    if (!event.target.matches(selector)) return;
    if (library && event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey &&
        event.key.toLowerCase() === 'c' && !event.isComposing && event.keyCode !== 229 &&
        !event.defaultPrevented && !list.classList.contains('selecting') && !window.getSelection()?.toString()) {
      event.preventDefault();
      if (!event.repeat && librarySearchStatus === 'ready') event.target.querySelector('[data-copy]')?.click();
      return;
    }
    if (!plain(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      field.focus();
    } else if (library && ['Enter',' '].includes(event.key)) {
      event.preventDefault();
      if (!event.repeat && librarySearchStatus === 'ready') event.target.click();
    } else if (['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key)) {
      event.preventDefault();
      const cards = $$(selector, list);
      const index = cards.indexOf(event.target);
      const step = ['ArrowLeft','ArrowUp'].includes(event.key) ? -1 : 1;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        cards[index + step]?.focus();
        return;
      }
      // Compare layout positions so the hover lift cannot turn a neighbour into a new row.
      const bounds = card => (library ? card : card.parentElement).getBoundingClientRect();
      const {top, left} = bounds(event.target);
      const waterfall = library && list.dataset.arrange === 'flow';
      let best = null, distance = Infinity, row;
      for (let i = index + step; cards[i]; i += step) {
        const rect = bounds(cards[i]);
        if ((rect.top - top) * step < 4) continue;
        row ??= rect.top;
        if (!waterfall && Math.abs(row - rect.top) > 4) break;
        // In a waterfall the next card in this column may start several rows later.
        const offset = Math.abs(rect.left - left);
        if (offset < distance) {
          distance = offset;
          best = cards[i];
          if (distance < 1) break;
        }
      }
      if (best) best.focus();
      else if (step < 0) field.focus();
    }
  });
}

function installEvents() {
  $$('.nav-item').forEach((item) => item.addEventListener('click', (event) => {
    const page = item.dataset.page;
    if (event.isTrusted && event.detail > 0 && !['calendar', 'markdown', 'settings'].includes(page) && window.SuiraUI?.transition) {
      window.SuiraUI.transition(() => navigate(page));
    } else {
      navigate(page);
    }
  }));

  $('#open-settings-btn')?.addEventListener('click', () => openStandaloneSettings('general'));
  $('#settings-close-btn')?.addEventListener('click', () => window.suira.window.close());
  $('#shelf-back')?.addEventListener('click', () => closeTaskDetail());
  $('#shelf-first')?.addEventListener('click', () => $('#shelf-new')?.click());
  let layout = 'grid';
  try { if (localStorage.getItem('suira.taskLayout') === 'list') layout = 'list'; } catch {}
  setTaskLayout(layout);
  $$('[data-task-layout]').forEach(button => button.addEventListener('click', () => {
    setTaskLayout(button.dataset.taskLayout);
    try { localStorage.setItem('suira.taskLayout', button.dataset.taskLayout); } catch {}
  }));
  bindResultKeys($('#task-search'), $('#task-list'), '.task-row');
  bindResultKeys($('#library-search'), $('#library-grid'), '.library-card');
  $('#task-search')?.addEventListener('input', (event) => { pendingTaskId = ''; state.taskQuery = event.target.value; renderTaskList(); });
  $$('[data-task-filter]').forEach((button) => {
    button.onclick = () => {
      pendingTaskId = '';
      state.taskFilter = button.dataset.taskFilter;
      $$('[data-task-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b === button)));
      renderTaskList();
    };
  });
  const taskMenu = $('#task-more'), taskMore = $('#task-more-toggle');
  if (taskMenu && taskMore) {
    taskMenu.addEventListener('beforetoggle', (event) => {
      const open = event.newState === 'open';
      taskMore.setAttribute('aria-expanded', String(open));
      if (open) {
        const r = taskMore.getBoundingClientRect();
        taskMenu.style.left = `${Math.max(8, Math.min(r.right - 196, innerWidth - 204))}px`;
        const top = Math.max(8, Math.min(r.bottom + 6, innerHeight - 340));
        taskMenu.style.top = `${top}px`;
        taskMenu.style.maxHeight = `${Math.max(0, innerHeight - top - 8)}px`;
      }
    });
    taskMenu.addEventListener('click', (event) => { if (event.target.closest('button')) taskMenu.hidePopover(); });
    taskMenu.addEventListener('keydown', (event) => {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const buttons = $$('button:not([hidden]):not(:disabled)', taskMenu);
      const index = buttons.indexOf(document.activeElement);
      buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    });
  }
  $('#scene-toggle-btn')?.addEventListener('click', () => {
    state.sceneCollapsed = !state.sceneCollapsed;
    const visual = $('#scene-visual');
    const btn = $('#scene-toggle-btn');
    if (visual) visual.hidden = state.sceneCollapsed;
    if (btn) btn.textContent = state.sceneCollapsed ? '展开缩略屏' : '收起';
  });
  $('#scene-update-btn')?.addEventListener('click', () => $('#task-ctx-capture')?.click());
  $('#scene-chips')?.addEventListener('mouseover', (event) => {
    const chip = event.target.closest('.scene-chip[data-sc]');
    if (!chip) return;
    $$('#scene-screen .sc-box').forEach((box) => box.classList.toggle('is-hi', box.dataset.sc === chip.dataset.sc));
  });
  $('#scene-chips')?.addEventListener('mouseout', (event) => {
    if (!event.relatedTarget?.closest?.('#scene-chips')) {
      $$('#scene-screen .sc-box').forEach((box) => box.classList.remove('is-hi'));
    }
  });
  $('#scene-chips')?.addEventListener('focusin', (event) => {
    const chip = event.target.closest('.scene-chip[data-sc]');
    if (!chip) return;
    $$('#scene-screen .sc-box').forEach((box) => box.classList.toggle('is-hi', box.dataset.sc === chip.dataset.sc));
  });
  $('#scene-chips')?.addEventListener('focusout', () => {
    $$('#scene-screen .sc-box').forEach((box) => box.classList.remove('is-hi'));
  });
  $('#task-foot-copy')?.addEventListener('click', () => $('#task-copy')?.click());
  $('#task-foot-export')?.addEventListener('click', () => $('#task-export')?.click());
  $('#minimize').addEventListener('click', () => window.suira.window.minimize());
  $('#maximize').addEventListener('click', async () => {
    const maximized = await window.suira.window.maximize();
    syncMaximizeIcon(maximized);
  });
  $('#close').addEventListener('click', async () => {try{await window.WorkspaceUI.flush();await window.suira.window.close();}catch(error){showGlobalToast(error.message,'error');}});

  $('#shelf-new').addEventListener('click', () => openModal('新建任务', '例如：竞品研究', async (title) => {
    const result = await window.suira.tasks.create(title);
    if (result?.ok) {
      state.selectedTaskId = result.task.id;
      state.taskFilter='all';state.taskQuery='';$('#task-search').value='';$$('[data-task-filter]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.taskFilter==='all')));
      if (state.page !== 'shelf') navigate('shelf');
      showGlobalToast('任务已创建', 'success');
      await refreshAfterChange(refreshShelf);
      openTaskDetail(result.task.id);
    } else throw new Error(result?.error || '创建任务失败');
  }));
  $('#shelf-import').addEventListener('click', async () => {
    const button = $('#shelf-import');
    if (button.disabled) return;
    // Capture the destination before clipboard/IPC awaits. Switching tasks while
    // a read is pending must not silently send content into a different task.
    const taskId = selectedTask()?.id;
    if (!taskId) { showGlobalToast('请先选择一个任务', 'error'); return; }
    button.disabled = true;
    try {
      let text;
      try { text = await navigator.clipboard.readText(); }
      catch { throw new Error('无法读取剪贴板，请检查权限后重试'); }
      if (!text.trim()) throw new Error('剪贴板里暂时没有文字');
      const result = await window.suira.content.addText({ text, source: 'clipboard' });
      if (!result?.ok) throw new Error(result?.error || '读取失败');
      const added = await window.suira.tasks.addItem({ taskId, itemId: result.item.id });
      if (!added?.ok) throw new Error(added?.error || '未能加入任务，内容已保留在素材库');
      window.SuiraUI?.deliverPulse?.(button, { direction: 'up' });
      showGlobalToast('已加入任务', 'success');
      await refreshShelf();
    } catch (error) { showGlobalToast(error.message || '加入失败', 'error'); }
    finally { button.disabled = false; }
  });
  $('#task-done').addEventListener('click', event => toggleTaskDone(selectedTask(), event.currentTarget));
  $('#task-rename').addEventListener('click', () => renameTask(selectedTask()));
  $('#task-copy').addEventListener('click', async () => {
    const task = selectedTask();
    if (!task) return;
    const result = await window.suira.tasks.copyText(task.id);
    if (result?.ok) showGlobalToast('任务文字已按顺序复制', 'copied');
    else showGlobalToast(result?.error || '复制失败', 'error');
  });
  let sceneZipTimer = 0;
  function playSceneZipper(mode) {
    const capsule = $('#task-context-capsule');
    if (!capsule) return;
    clearTimeout(sceneZipTimer);
    capsule.removeAttribute('data-scene-anim');
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    void capsule.offsetWidth;
    capsule.dataset.sceneAnim = mode;
    sceneZipTimer = setTimeout(() => {
      if (capsule.dataset.sceneAnim === mode) capsule.removeAttribute('data-scene-anim');
    }, 640);
  }
  $('#task-export').addEventListener('click', async () => {
    const task = selectedTask();
    const exportBtn = $('#task-export');
    if (!task || exportBtn.disabled) return;
    exportBtn.disabled = true;
    const footBtn = $('#task-foot-export');
    const morph = footBtn ? window.SuiraUI?.morphProgressButton?.(footBtn, { activeText: '正在导出' }) : null;
    try {
      const result = await window.suira.tasks.export(task.id);
      if (result?.ok) {
        morph?.finish('已导出', 1200);
        showGlobalToast(`已导出到 ${result.filePath}`, 'success');
      } else {
        morph?.cancel();
        if (!result?.canceled) showGlobalToast(result?.error || '导出失败', 'error');
      }
    } catch (error) {
      morph?.cancel();
      showGlobalToast(error.message || '导出失败', 'error');
    } finally {
      exportBtn.disabled = false;
    }
  });
  $('#task-ctx-capture')?.addEventListener('click', async () => {
    const task = selectedTask();
    const btn = $('#task-ctx-capture');
    if (!task || !btn || btn.disabled) return;
    btn.disabled = true;
    const heroMorph = window.SuiraUI?.morphProgressButton?.($('#task-ctx-hero'), { activeText: '封存中' });
    playSceneZipper('zipping');
    try {
      const res = await window.suira.tasks.captureContext(task.id);
      if (!res?.ok) throw new Error(res?.error || '保存工作现场失败');
      heroMorph?.finish('已封存', 720);
      showGlobalToast(`工作现场已保存（${res.summary || '已记录'}）`, 'success');
      setTimeout(() => { refreshShelf().catch(() => {}); }, 420);
    } catch (error) {
      heroMorph?.cancel();
      showGlobalToast(error.message || '保存工作现场失败', 'error');
    } finally {
      btn.disabled = false;
    }
  });
  $('#task-ctx-suspend')?.addEventListener('click', async () => {
    const task = selectedTask();
    const btn = $('#task-ctx-suspend');
    if (!task || !btn || btn.disabled) return;
    btn.disabled = true;
    const heroMorph = window.SuiraUI?.morphProgressButton?.($('#task-ctx-hero'), { activeText: '正在挂起' });
    playSceneZipper('zipping');
    try {
      const res = await window.suira.tasks.suspendContext(task.id);
      if (!res?.ok) throw new Error(res?.error || '挂起现场失败');
      heroMorph?.finish('已挂起', 720);
      const closed = res.closedPins ? `，已收起 ${res.closedPins} 张钉图` : '';
      showGlobalToast(`现场已挂起清屏（${res.summary || '已保存'}）${closed}`, 'success');
      setTimeout(() => { refreshShelf().catch(() => {}); }, 420);
    } catch (error) {
      heroMorph?.cancel();
      showGlobalToast(error.message || '挂起现场失败', 'error');
    } finally {
      btn.disabled = false;
    }
  });
  let restoringContext = false;
  async function restoreTaskContext(openReferences) {
    const task = selectedTask();
    const btn = $('#task-ctx-restore');
    const referencesBtn = $('#task-ctx-restore-references');
    if (!task || btn.disabled || restoringContext) return;
    restoringContext = true;
    btn.disabled = true;
    referencesBtn.disabled = true;
    const heroMorph = window.SuiraUI?.morphProgressButton?.($('#task-ctx-hero'), { activeText: '正在恢复' });
    playSceneZipper('unzipping');
    try {
      const res = await window.suira.tasks.restoreContext(task.id, { openReferences });
      if (!res?.ok) throw new Error(res?.error || '恢复现场失败');
      heroMorph?.finish('已恢复', 720);
      const parts = [];
      if (res.restoredPins) parts.push(`${res.restoredPins} 张钉图`);
      if (res.restoredDoc) parts.push('Markdown 文档');
      if (res.openedUrls?.length) parts.push(`${res.openedUrls.length} 个网页`);
      if (res.openedFolders?.length) parts.push(`${res.openedFolders.length} 个目录`);
      showGlobalToast(parts.length ? `已恢复：${parts.join(' · ')}` : '已恢复工作现场状态', 'success');
      setTimeout(() => { refreshShelf().catch(() => {}); }, 420);
    } catch (error) {
      heroMorph?.cancel();
      showGlobalToast(error.message || '恢复现场失败', 'error');
    } finally {
      restoringContext = false;
      referencesBtn.disabled = false;
      btn.disabled = !selectedTask()?.snapshot?.capturedAt;
    }
  }
  $('#task-ctx-hero')?.addEventListener('click', () => {
    const mode = $('#task-ctx-hero')?.dataset.sceneMode;
    if (mode === 'restore') restoreTaskContext(false);
    else if (mode === 'suspend') $('#task-ctx-suspend')?.click();
    else $('#task-ctx-capture')?.click();
  });
  $('#task-ctx-restore')?.addEventListener('click', () => restoreTaskContext(false));
  $('#task-ctx-restore-references')?.addEventListener('click', () => restoreTaskContext(true));
  $('#task-delete').addEventListener('click', async () => {
    const task = selectedTask();
    if (!task) return;
    openModal('删除任务', `输入「${task.title}」确认删除`, async () => {
      const result = await window.suira.tasks.remove(task.id);
      if (!result?.ok) throw new Error(result?.error || '删除失败');
      state.selectedTaskId = '';
      syncShelfViewMode('overview');
      showGlobalToast('任务已删除');
      await refreshAfterChange(refreshShelf);
    }, { expect: task.title, confirmLabel: '删除' });
  });

  $('#library-capture').addEventListener('click', async () => {
    const result = await window.suira.capture.start();
    if (!result?.ok) showGlobalToast(result?.error || '暂时无法开始截图', 'error');
  });
  $('#library-clear').addEventListener('click', () => {
    openModal('清理历史记录', '输入「清空」以确认', async (value) => {
      if (value !== '清空') { showGlobalToast('已取消', 'error'); return; }
      const result = await window.suira.content.clearClipboard();
      if (result?.ok) {
        showGlobalToast(`已清理 ${result.removed || 0} 条历史记录${result.protected?'，保留 '+result.protected+' 条收藏或任务引用内容':''}`, 'success');
        await refreshAfterChange(refreshLibrary);
      } else {
        throw new Error(result?.error || '清空失败');
      }
    }, {
      expect: '清空', confirmLabel: '清理历史记录',
      impact: '将清理剪贴板、截图和派生记录，保留收藏项、任务引用和文档。清理的记录不进回收站。'
    });
  });
  $('#library-search').addEventListener('input', (event) => {
    state.query = event.target.value.trim().toLowerCase();
    libraryVisibleLimit = LIBRARY_PAGE_SIZE;
    scheduleRenderLibrary();
    refreshPinyinMatches(event.isComposing ? '' : state.query);
  });
  $('#library-search').addEventListener('compositionend', event => {
    if (event.target.value.trim().toLowerCase() === state.query) refreshPinyinMatches(state.query);
  });
  $$('#library-filters .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.filter = chip.dataset.filter;
      libraryVisibleLimit = LIBRARY_PAGE_SIZE;
      $$('#library-filters .chip').forEach((button) => {
        button.classList.toggle('is-active', button === chip);
        button.setAttribute('aria-pressed', String(button === chip));
      });
      if(window.suira.content.page) updateCollection(); else renderLibrary();
    });
  });


  $('#open-data').addEventListener('click', () => window.suira.app.openDataDir());
  $('#open-font-license').addEventListener('click', event => { event.preventDefault(); window.suira.app.openFontLicense(); });
  $('#restart-app').addEventListener('click', async () => {
    try { await window.suira.app.restart(); }
    catch (error) { showGlobalToast(error?.message || '重启失败，请从托盘退出后重新打开', 'error'); }
  });
  bindSettings();

  $('#modal-close').addEventListener('click', closeModal);
  $('#modal-cancel').addEventListener('click', closeModal);
  $('#modal').addEventListener('click', (event) => {
    if (event.target === $('#modal')) closeModal();
  });
  $('#modal-input').addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (typeof modalSubmit === 'function') modalSubmit();
      else $('#modal-confirm').click();
    }
    if (event.key === 'Escape') closeModal();
  });

  // 预览层：关闭按钮 / 点遮罩 / 底部的复制与粘贴
  $('#preview-close').addEventListener('click', closePreview);
  $('#preview-prev').onclick = () => browseImage(-1);
  $('#preview-next').onclick = () => browseImage(1);
  $('#preview').addEventListener('keydown', event => {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        event.target.closest('textarea,input,[contenteditable=true],.in-composer') || $('#preview-browse').hidden) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    browseImage(event.key === 'ArrowLeft' ? -1 : 1);
  });
  $('#preview-edit').addEventListener('click', async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const result = await window.suira.imageEditor.open({ itemId: state.previewId });
      if (!result?.ok) throw new Error(result?.error || '打开图片失败');
    } catch (error) { showGlobalToast(error.message, 'error'); }
    finally { button.disabled = false; }
  });
  $('#preview').addEventListener('click', (event) => {
    if (event.target === $('#preview')) closePreview();
  });
  $('#preview-copy').addEventListener('click', async () => {
    const id = state.previewId;
    if (!id) return;
    const result = await window.suira.actions.run(id, state.previewCopyAction || 'output.copy');
    if (result?.ok) showGlobalToast('已复制', 'copied');
    else showGlobalToast(result?.error || '复制失败', 'error');
  });
  $('#preview-paste').addEventListener('click', () => pasteItemToTarget(state.previewId));
  $('#preview-discussion').addEventListener('click', () => previewNotes?.toggleSidebar());
  $('#preview-pixels').addEventListener('click',togglePreviewPixels);

  function openWorkbenchCommandDrawer() {
    if (!window.SuiraCommandDrawer?.openOverlayDrawer) return;
    const latestTextItem = state.items.find(it => (it.kind === 'text' || it.kind === 'link') && String(it.text || '').trim());
    const langChildren = [
      ['zh', '简体中文'], ['en', 'English'], ['ja', '日本語'], ['ko', '한국어'], ['fr', 'Français']
    ].map(([code, label]) => ({
      id: `tr:${code}`,
      icon: code.toUpperCase(),
      title: `翻译为 ${label}`,
      detail: latestTextItem ? String(latestTextItem.text || '').slice(0, 36) : '打开文本翻译工具',
      run: () => window.suira.textTools.open({ mode: 'translate', text: latestTextItem?.text || '', target: code })
    }));
    const themeChildren = [
      ['mist', '雾白 Mist'], ['xuan', '宣纸朱砂 Xuan'], ['ink', '墨夜 Ink'], ['paper', '暖纸 Paper'],
      ['pine', '松绿 Pine'], ['midnight', '午夜蓝 Midnight'], ['wallpaper', '跟随壁纸']
    ].map(([id, label]) => ({
      id: `theme:${id}`,
      icon: '色',
      title: label,
      detail: '即时切换全站主题预设',
      run: () => window.suira.settings.update({ themePreset: id })
    }));
    const layoutChildren = [
      ['ide-browser-60-40', '60% IDE + 40% 浏览器'],
      ['split-50-50', '50 / 50 左右并排'],
      ['triple-studio', '三窗工作台'],
      ['focus', '专注模式（隐藏干扰窗）']
    ].map(([id, label]) => ({
      id: `layout:${id}`,
      icon: '窗',
      title: label,
      detail: '一键编排桌面窗口',
      run: () => (id === 'focus' ? window.suira.window.focusMode?.() : window.suira.window.layout?.(id))
    }));
    const sceneCommands = (state.tasks || [])
      .filter((task) => !task.archived && task.snapshot?.capturedAt)
      .slice(0, 4)
      .map((task) => ({
        id: `scene-restore:${task.id}`,
        group: '工作现场',
        icon: '场',
        title: `${task.snapshot.suspended ? '继续现场' : '恢复现场'}：${task.title}`,
        detail: task.snapshot.summary || '一键恢复钉图与 Markdown 文档',
        keywords: `huifu xianchang jixu restore scene ${task.title}`,
        run: async () => {
          const res = await window.suira.tasks.restoreContext(task.id, { openReferences: false });
          if (res?.ok) { showGlobalToast(`已恢复「${task.title}」的工作现场`, 'success'); await refreshShelf(); }
          else showGlobalToast(res?.error || '恢复现场失败', 'error');
        }
      }));
    const commands = [
      ...sceneCommands,
      { id: 'cmd-translate', group: '高频动作', icon: '译', title: '翻译最近内容', detail: '钻取选择目标语言', keywords: 'fanyi translate yuyan', children: langChildren },
      { id: 'cmd-capture', group: '高频动作', icon: '截', title: '区域截图', detail: '框选、标注、取色或原地实况翻译', shortcut: 'Alt+C', keywords: 'screenshot capture jietu', run: () => window.suira.capture.start() },
      { id: 'cmd-recorder', group: '高频动作', icon: '录', title: '打开轻量美化录屏', detail: 'Mini Screen Studio · 自动缩放与 GIF/WebM 导出', keywords: 'record video gif luping', run: () => window.suira.recorder?.open?.() },
      { id: 'cmd-lan-share', group: '高频动作', icon: '传', title: '打开局域网扫码互传', detail: '手机与电脑双向传原图、文件与文字', keywords: 'lan qr share transfer airdrop saoma huchuan', run: () => window.suira.lanTransfer?.open?.() },
      { id: 'cmd-layout', group: '工作区与外观', icon: '窗', title: '桌面窗口布局', detail: '钻取选择分屏或专注模式', keywords: 'window snap layout buju', children: layoutChildren },
      { id: 'cmd-theme', group: '工作区与外观', icon: '色', title: '切换外观主题预设', detail: '钻取选择 6 套东方传统色预设', keywords: 'theme color zhuti', children: themeChildren },
      { id: 'nav-shelf', group: '工作台页面', icon: '序', title: '任务总览', detail: '围绕任务组织截图、文字与桌面现场', keywords: 'tasks shelf renwu', run: () => navigate('shelf') },
      { id: 'nav-library', group: '工作台页面', icon: '库', title: '素材库', detail: '搜索全部剪贴板与截图记录', keywords: 'library history neirong sucai', run: () => navigate('library') },
      { id: 'nav-agents', group: '工作台页面', icon: '等', title: 'AI 看板', detail: '实时追踪 Claude / 反重力 / GPT 各条线状态', keywords: 'ai agent radar claude gpt antigravity kanban jiangong', run: () => navigate('agents') },
      { id: 'nav-calendar', group: '工作台页面', icon: '历', title: '日历与待办', detail: '查看今日日程与 ICS 订阅', keywords: 'calendar rili', run: () => navigate('calendar') },
      { id: 'nav-markdown', group: '工作台页面', icon: '文', title: 'Markdown 笔记', detail: '撰写与导出文档', keywords: 'markdown md biji', run: () => navigate('markdown') },
      { id: 'nav-settings', group: '工作台页面', icon: '设', title: '偏好设置（独立窗口）', detail: '外观、快捷键、AI 与隐私设置', keywords: 'settings shezhi', run: () => openStandaloneSettings('general') }
    ];
    window.SuiraCommandDrawer.openOverlayDrawer({
      title: '随序统一命令抽屉',
      placeholder: '输入命令、语言或页面（按 → 钻取子菜单）…',
      items: commands,
      onSelect: (chosen) => { if (typeof chosen?.run === 'function') chosen.run(); }
    });
  }

  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || $('#license-backdrop')?.hidden === false) return;
    if ($('#station-picker')?.open || $('#folder-style')?.open) return;
    if (cycleWorkbenchPage(event)) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f'
        && $('#modal').hidden && $('#preview').hidden && !document.querySelector('.cmd-overlay-backdrop')) {
      const field = state.page === 'agents' && $('#ar-detail-backdrop').hidden ? $('#ar-search-input') :
        state.page === 'library' ? $('#library-search') :
        state.page === 'shelf' ? $(state.shelfViewMode === 'overview' ? '#task-search' : '#shelf-search') : null;
      if (field?.id === 'task-search' && station?.home) station.showAll();
      if (field?.checkVisibility()) {
        event.preventDefault();
        field.focus();
        field.select();
        return;
      }
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
      if (!document.querySelector('.cmd-overlay-backdrop') && $('#modal').hidden && $('#preview').hidden) {
        event.preventDefault();
        openWorkbenchCommandDrawer();
        return;
      }
    }
    // 预览层打开时，Esc 只关预览层，不再落到弹窗或输入框逻辑
    if (event.key === 'Escape' && agentRadar?.closeDetail?.()) {
      event.preventDefault();
      return;
    }
    if (event.key === 'Escape' && closePreview()) {
      event.preventDefault();
      return;
    }
    if (!$('#modal').hidden) {
      if (event.key === 'Escape') closeModal();
      return;
    }
    if (event.key === 'Escape') {
      const openHelp = document.querySelector('.setting-help-inline[open]');
      if (openHelp) {
        event.preventDefault();
        openHelp.open = false;
        openHelp.querySelector('summary')?.focus();
        return;
      }
    }
    if (event.key === 'Escape' && event.target?.matches?.('input, textarea')) {
      event.target.blur();
      return;
    }
    if (standaloneTool === 'settings' && event.key === 'Escape' && !event.defaultPrevented && !event.target?.closest?.('input, textarea, select')) {
      window.suira.window.close();
      return;
    }
    if (!standaloneTool && state.page === 'shelf' && state.shelfViewMode === 'detail' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.target?.closest?.('input, textarea, select, [contenteditable="true"]')) {
      const k = event.key.toLowerCase();
      const mode = $('#task-ctx-hero')?.dataset.sceneMode;
      if (k === 'r' && mode === 'restore') {
        event.preventDefault();
        $('#task-ctx-hero')?.click();
        return;
      }
      if (k === 's' && (mode === 'capture' || mode === 'suspend')) {
        event.preventDefault();
        $('#task-ctx-hero')?.click();
        return;
      }
    }
  });
  document.addEventListener('click', (event) => {
    document.querySelectorAll('.setting-help-inline[open]').forEach((el) => {
      if (!el.contains(event.target)) el.open = false;
    });
  });

  window.suira.content.onChanged(() => {
    scheduleShelfRefresh();
    if (state.page === 'library') refreshLibrary();
  });
  window.suira.tasks.onChanged(() => {
    scheduleShelfRefresh();
  });
  window.suira.app.onToast((payload) => showGlobalToast(payload.message || '', payload.type || ''));
  window.suira.app.onNavigate((page) => {
    if (typeof page === 'string' && page.startsWith('library:')) {
      navigate('library');
      openPreview(page.slice(8)).catch(() => showGlobalToast('内容已移除，请重新搜索','error'));
      return;
    }
    navigate(page);
  });
  // 外部改键同步到设置页。
  window.suira.shortcuts.onChanged(() => { if (standaloneTool === 'settings' || state.page === 'settings') refreshShortcuts(); });
  window.suira.ocr.onProgress((payload) => {
    if (payload?.status === 'recognizing text') {
      showGlobalToast(`正在识别文字 ${Math.round((payload.progress || 0) * 100)}%`);
    }
  });
}

/* ---------- init ---------- */

async function init() {
  if (!standaloneTool) {
    station = window.SuiraStation?.mount({
      openTaskDetail, selectedTask, refreshShelf, syncShelfViewMode, showGlobalToast,
      label: taskStateLabel, escapeHtml
    });
    window.suira.notes?.onChanged?.(scheduleShelfRefresh);
  }
  if (!standaloneTool) shelfView = window.SuiraShelfView?.mount($('#page-shelf'), {
    onAction: (type, itemId, meta) => performShelfAction(type, itemId, meta).catch((error) => {
      showGlobalToast(error.message || '任务操作失败', 'error');
      return false;
    }),
    onSearchChange: refreshShelfPinyinMatches,
    onBack: () => closeTaskDetail()
  }) || null;
  if (!standaloneTool) agentRadar = window.SuiraAgentRadar?.mount($('#page-agents'), {
    onToast: showGlobalToast,
    onBadgeUpdate: syncAgentsNavBadge
  }) || null;
  installEvents();
  $('#tour-replay')?.addEventListener('click', event => {
    const trigger = event.currentTarget;
    if (window.suira?.onboarding?.open) {
      window.suira.onboarding.open({ replay: true })
        .catch(() => window.SuiraTour.open({ trigger, finish: refreshShortcuts }))
        .catch(error => showGlobalToast(error.message, 'error'));
      return;
    }
    window.SuiraTour.open({ trigger, finish: refreshShortcuts })
      .catch(error => showGlobalToast(error.message, 'error'));
  });
  if (standaloneTool === 'settings') {
    const initialTab = new URLSearchParams(location.search).get('tab') || 'general';
    navigate(`settings:${initialTab}`);
    return;
  }
  if (standaloneTool) { navigate(standaloneTool); return; }
  const info = await window.suira.app.info();
  if (info?.version && $('#app-version')) {
    $('#app-version').textContent = `版本 ${info.version}`;
  }
  // Agent logs are indexed on first opening the dashboard, never for a startup badge.
  // A search result may arrive while a newly created workbench awaits app.info().
  if (!shelfRefreshVersion && state.page === 'shelf') navigate('shelf');
  if (info?.showFirstRun) window.SuiraTour.open({automatic:true,finish:refreshShortcuts})
    .catch(error=>showGlobalToast(error.message,'error'));
}

init().catch((error) => {
  console.error(error);
  showGlobalToast(`初始化失败：${error.message}`, 'error');
});
