'use strict';
/*
 * 速记窗口。
 *
 * 正文保存有防抖，关窗时补保存。标题可留空，由正文首行派生。
 * 已开的速记按各自 ID 保存，列表可进入另一条速记。
 */

const $ = (selector) => document.querySelector(selector);

const state = {
  id: '',
  pinned: false,
  todo: false,
  dirty: false,
  source: null
};

let noticeTimer = null;
let activeNotice = '';
let savedStatus = { text: '已保存', kind: '' };
let saveError = '';
let actionError = '';

function renderSaved() {
  const el = $('#note-saved');
  if (activeNotice) {
    el.textContent = activeNotice;
    el.dataset.state = 'notice';
    return;
  }
  el.textContent = savedStatus.text;
  el.dataset.state = savedStatus.kind;
}

function setSaved(text, kind = '') {
  savedStatus = { text, kind };
  renderSaved();
}

function renderError() {
  const message = actionError || saveError;
  const el = $('#note-error');
  el.textContent = message;
  el.hidden = Boolean(!message);
}

function showError(message, source = 'save') {
  if (source === 'action') actionError = message || '';
  else if (source === 'all') { saveError = message || ''; actionError = message ? actionError : ''; }
  else saveError = message || '';
  renderError();
}

function showNotice(message, isError = false) {
  clearTimeout(noticeTimer);
  if (isError) {
    activeNotice = '';
    renderSaved();
    showError(message || '操作失败', 'action');
    return;
  }
  if (!message) {
    activeNotice = '';
    renderSaved();
    showError('', 'action');
    return;
  }
  showError('', 'action');
  activeNotice = message;
  renderSaved();
  noticeTimer = setTimeout(() => {
    activeNotice = '';
    renderSaved();
  }, 2400);
}

function renderCount(text) {
  $('#note-count').textContent = `${(text || '').length} 字`;
}

function noteToneIndex(id, orderIndex = -1) {
  if (Number.isInteger(orderIndex) && orderIndex >= 0) return orderIndex % 6;
  const value = String(id || '');
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
  return hash % 6;
}

function formatNoteTime(timestamp) {
  if (!timestamp || !Number.isFinite(Number(timestamp))) return '';
  const date = new Date(Number(timestamp));
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (sameDay) return `今天 ${hh}:${mm}`;
  return `${date.getMonth() + 1}月${date.getDate()}日 ${hh}:${mm}`;
}

function syncActiveMeta(note) {
  if (!note) return;
  const idx = indexNotes.findIndex((entry) => entry.id === note.id);
  const tone = noteToneIndex(note.id, idx);
  $('#note').dataset.tone = String(tone);
  $('#note-meta-page').textContent = `第 ${idx >= 0 ? idx + 1 : 1} 页`;
  $('#note-meta-time').textContent = formatNoteTime(note.updatedAt || note.createdAt || Date.now());
  $('#note-meta-pin').hidden = !state.pinned;
}

function applyPinnedUi(pinned) {
  state.pinned = Boolean(pinned);
  $('#note').dataset.pinned = String(state.pinned);
  $('#note-pin').setAttribute('aria-pressed', String(state.pinned));
  $('#note-pin').setAttribute('title', state.pinned ? '取消窗口置顶' : '置顶速记窗口');
  $('#note-meta-pin').hidden = !state.pinned;
}

function renderNote(note, { windowPinned } = {}) {
  if (!note) return;
  state.id = note.id;
  const resolvedPinned = typeof windowPinned === 'boolean' ? windowPinned : Boolean(note.pinned);
  document.title = `随序 ${note.title || '速记'}`;
  $('#note-title').textContent = note.text || note.customTitle ? (note.title || '速记') : '随序速记';
  const titleInput = $('#note-page-title');
  titleInput.value = note.customTitle || '';
  titleInput.dataset.hasTitle = String(Boolean(String(note.customTitle || '').trim()));
  if (state.source?.id !== note.id || state.source.text !== note.text || state.source.richText !== note.richText) {
    const rich = note.richText && DOMPurify.sanitize(note.richText, {
      ALLOWED_TAGS:['p','h1','h2','strong','em','u','s','ul','li','label','input','div','span','br'],
      ALLOWED_ATTR:['data-type','data-checked','data-note-file','type','checked'],
      ADD_URI_SAFE_ATTR:['data-note-file'], ALLOW_DATA_ATTR:false, ALLOW_ARIA_ATTR:false
    });
    editor.load(note.text || '', rich);
    state.source = note;
  }
  renderCount(editor.text());
  renderFormats();
  $('#note').dataset.state = 'ready';
  applyPinnedUi(resolvedPinned);
  syncActiveMeta(note);
}

/* ---------- 写入 ---------- */

let saveTimer = null;
let saveInFlight = null;
let titleDirty = false;
let bodyDirty = false;
let editVersion = 0;
let switchRevision = 0;
let indexNotes = [];
let indexRevision = 0;

function noteDraft() {
  return {id:state.id,
    ...(bodyDirty ? {text:editor.text(), richText:editor.html()} : {}),
    ...(titleDirty ? {title:$('#note-page-title').value} : {})};
}

async function pushText() {
  if (saveInFlight) await saveInFlight;
  if (!state.id || !state.dirty) return true;
  const draft = noteDraft();
  state.dirty = false;
  titleDirty = bodyDirty = false;
  setSaved('正在保存…', 'saving');
  const save = (async () => {
    try {
      const result = await window.suira.notes.update(draft);
      if (!result?.ok) throw new Error(result?.error || '保存失败');
      state.source = result.note || {...state.source, ...draft, updatedAt: Date.now()};
      syncActiveMeta(state.source);
      if (!state.dirty) setSaved('已保存');
      showError('', 'save');
      return true;
    } catch (error) {
      state.dirty = true;
      titleDirty ||= Object.hasOwn(draft, 'title');
      bodyDirty ||= Object.hasOwn(draft, 'text');
      setSaved('未保存', 'error');
      showError(error.message || '保存失败', 'save');
      return false;
    }
  })();
  saveInFlight = save;
  try { return await save; }
  finally { if (saveInFlight === save) saveInFlight = null; }
}

function scheduleSave() {
  clearTimeout(saveTimer);
  setSaved('未保存', 'saving');
  saveTimer = setTimeout(pushText, 400);
}

/* ---------- 启动 ---------- */

const formats = [...document.querySelectorAll('[data-format]')];
let editor;
function renderFormats() {
  if (!editor) return;
  const styles = {large:['heading',{level:1}], small:['heading',{level:2}], body:['paragraph']};
  for (const button of formats) {
    const type = button.dataset.format;
    button.setAttribute('aria-pressed', String(editor.active(...(styles[type] || [type]))));
  }
}

async function boot() {
  const body = $('#note-body');
  const title = $('#note-page-title');
  const update = () => {
    editVersion += 1;
    state.dirty = true;
    const text = editor.text();
    renderCount(text);
    const first = text.split(/\r?\n/).find(line => line.trim())?.trim();
    $('#note-title').textContent = (title.value.trim() || first || '随序速记').slice(0, 120);
    scheduleSave();
  };
  editor = window.SuiraNoteEditor({element:body, onSelection:renderFormats,
    onChange:() => {
      bodyDirty = true;
      update();
      body.dispatchEvent(new Event('note-input'));
    },
    onLimit:() => showError('速记正文最多 2 万字，请删减内容后再试。')});
  title.addEventListener('input', () => {
    title.dataset.hasTitle = String(Boolean(title.value.trim()));
    titleDirty = true;
    update();
  });
  title.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); editor.focusEnd(); }
  });
  // Mouse clicks keep the selected text. Tab and Enter can also reach each tool.
  const keepSelection = event => { if (event.target.closest('button')) event.preventDefault(); };
  $('.note-format')?.addEventListener('mousedown', keepSelection);
  $('#note-format-tray')?.addEventListener('mousedown', keepSelection);
  const formatToggle = $('#note-format-toggle');
  const formatTray = $('#note-format-tray');
  const setFormatTrayOpen = (open) => {
    if (!formatTray || !formatToggle) return;
    formatTray.hidden = !open;
    formatToggle.setAttribute('aria-expanded', String(open));
  };
  formatToggle?.addEventListener('click', () => setFormatTrayOpen(Boolean(formatTray?.hidden)));
  for (const button of formats) button.addEventListener('click', () => editor.command(button.dataset.format));
  $('#note-to-task')?.addEventListener('click', async () => {
    const button = $('#note-to-task');
    if (!button || button.disabled) return;
    button.disabled = true;
    try {
      await flushBeforeSwitch();
      const plainText = editor.text().trim();
      if (!plainText) {
        showNotice('先写点内容再存入任务');
        return;
      }
      if (!window.suira?.actions?.run) throw new Error('任务通道暂不可用');
      const rawTitle = title.value.trim();
      const firstLine = plainText.split(/\r?\n/).find(line => line.trim())?.trim() || '速记内容';
      const res = await window.suira.actions.run(
        { kind: 'text', text: plainText, title: (rawTitle || firstLine).slice(0, 80) },
        'output.shelf'
      );
      if (res?.canceled) return;
      if (res?.ok === false) throw new Error(res.error || '存入任务失败');
      showNotice(res?.message || '已存入任务');
    } catch (error) {
      showNotice(error?.message || '存入任务失败', true);
    } finally {
      button.disabled = false;
    }
  });
  $('#note-attach').addEventListener('click', async () => {
    const button = $('#note-attach');
    button.disabled = true;
    try {
      const file = await window.suira.notes.pickFile();
      if (file) {
        if (file.length <= 4096 && /^[a-z]:[\\/]/i.test(file)) editor.attach(file);
        else showError('请选择本机磁盘上的文件。');
      }
    } catch { showError('无法选择附件。'); }
    finally { button.disabled = false; }
  });
  body.addEventListener('note-file-error', event => showError(event.detail));
  const promoteBtn = $('#note-promote-md');
  promoteBtn?.addEventListener('click', async () => {
    promoteBtn.disabled = true;
    try {
      await flushBeforeSwitch();
      const rawTitle = title.value.trim();
      const plainText = editor.text();
      const firstLine = plainText.split(/\r?\n/).find(line => line.trim())?.trim() || '';
      const docTitle = (rawTitle || firstLine || '速记文档').slice(0, 120);
      const docBody = formatNoteAsMarkdown({ title: docTitle, html: editor.html(), text: plainText });
      if (!window.suira?.workspace?.save || !window.suira?.workspace?.open) {
        throw new Error('Markdown 工作台暂不可用');
      }
      const saved = await window.suira.workspace.save('markdown', { title: docTitle, text: docBody });
      if (saved?.ok === false) throw new Error(saved.error || '升格为文档失败');
      const opened = await window.suira.workspace.open('markdown');
      if (opened?.ok === false) throw new Error(opened.error || '打开 Markdown 文档失败');
      showNotice('已升格为 Markdown 文档');
    } catch (error) {
      showNotice(error?.message || '升格为文档失败', true);
    } finally {
      promoteBtn.disabled = false;
    }
  });
  async function flushBeforeSwitch() {
    while (state.dirty || saveInFlight) {
      clearTimeout(saveTimer);
      if (saveInFlight) {
        const ok = await saveInFlight;
        if (!ok) return false;
        continue;
      }
      if (!(await pushText())) return false;
    }
    return true;
  }
  async function switchToNote(noteOrId, { focus = true, token = ++switchRevision, autoIndex = false, windowPinned } = {}) {
    const fromId = state.id;
    const versionBefore = editVersion;
    const targetId = typeof noteOrId === 'string' ? noteOrId : noteOrId?.id;
    const finishSameNote = async () => {
      if (!$('#note-index').hidden) {
        try { indexNotes = await window.suira.notes.list(); } catch {}
        if (token === switchRevision) renderIndex();
      }
      const active = document.activeElement;
      const inEditor = active === $('#note-page-title') || $('#note-body')?.contains(active);
      if (focus && token === switchRevision && !inEditor) editor.focusEnd();
      return true;
    };
    if (fromId && targetId && fromId === targetId && (state.dirty || saveInFlight)) {
      return finishSameNote();
    }
    const note = typeof noteOrId === 'string'
      ? await window.suira.notes.get(noteOrId)
      : noteOrId;
    if (token !== switchRevision) return false;
    if (!note) throw new Error('这条速记已不存在');
    if (state.id && state.id === note.id && (state.dirty || saveInFlight || editVersion !== versionBefore)) {
      return finishSameNote();
    }
    // Flush any edits typed into the old note while the open/get IPC was in flight.
    if (state.id && state.id !== note.id && (state.dirty || saveInFlight)) {
      const flushed = await flushBeforeSwitch();
      if (token !== switchRevision) return false;
      if (!flushed) {
        window.suira.notes.open?.(state.id).catch?.(() => {});
        return false;
      }
    }
    if (token !== switchRevision) return false;
    clearTimeout(saveTimer);
    state.dirty = false;
    titleDirty = bodyDirty = false;
    renderNote(note, { windowPinned });
    setSaved('已保存');
    showError('');
    if (autoIndex && innerWidth >= 620) {
      await openIndex();
    } else if (!$('#note-index').hidden) {
      try {
        indexNotes = await window.suira.notes.list();
      } catch {}
      if (token === switchRevision) renderIndex();
    }
    if (focus && token === switchRevision) editor.focusEnd();
    return true;
  }
  $('#note-search').addEventListener('input', () => { renderIndex(); $('#note-pages').scrollTop = 0; });
  const search = $('#note-search');
  search.addEventListener('keydown', event => {
    if (event.isComposing) return;
    const rows = $('#note-pages').querySelectorAll('button');
    if (event.key === 'Enter' && rows.length) {
      event.preventDefault();
      rows[0].click();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      rows[event.key === 'ArrowDown' ? 0 : rows.length - 1]?.focus();
    }
  });
  $('#note-pages').addEventListener('keydown', event => {
    if (!['ArrowUp','ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const current = event.target.closest('button');
    const next = event.key === 'ArrowUp' ? current?.previousElementSibling : current?.nextElementSibling;
    (next || search).focus();
  });
  function setFilter(todo) {
    state.todo = todo;
    $('#note-all').setAttribute('aria-pressed', String(!todo));
    $('#note-todo').setAttribute('aria-pressed', String(todo));
    renderIndex();
    $('#note-pages').scrollTop = 0;
  }
  $('#note-all').addEventListener('click', () => setFilter(false));
  $('#note-todo').addEventListener('click', () => setFilter(true));

  $('#note-pages').addEventListener('click', async event => {
    const button = event.target.closest('[data-id]');
    if (!button) return;
    const token = ++switchRevision;
    const fromId = state.id;
    const targetId = button.dataset.id;
    if (!(await flushBeforeSwitch()) || token !== switchRevision) return;
    const versionBefore = editVersion;
    if (innerWidth < 581) closeIndex();
    try {
      const result = await window.suira.notes.open(targetId);
      if (token !== switchRevision) return;
      if (!result?.ok) throw new Error(result?.error || '打开失败');
      if (targetId !== fromId) {
        if (editVersion !== versionBefore || state.dirty) {
          if (!(await flushBeforeSwitch()) || token !== switchRevision) {
            if (fromId) window.suira.notes.open?.(fromId).catch?.(() => {});
            return;
          }
        }
        await switchToNote(result.note || targetId, { token, windowPinned: result.windowPinned });
      } else {
        editor.focusEnd();
      }
    } catch (error) { showError(error.message || '打开失败'); }
  });

  document.addEventListener('keydown', async event => {
    if (event.defaultPrevented || event.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey) {
      const key = event.key.toLowerCase();
      if (!['f','n','s'].includes(key)) return;
      event.preventDefault();
      if (event.repeat || !state.id) return;
      if (key === 'n') return createPage();
      if (!(await flushBeforeSwitch())) return;
      if (key === 's') return showNotice('已保存');
      if ($('#note-index').hidden) await openIndex();
      search.focus();
      search.select();
      return;
    }
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    if (event.isComposing) return;
    event.preventDefault();
    if (formatTray && !formatTray.hidden) {
      setFormatTrayOpen(false);
      formatToggle?.focus({ preventScroll: true });
      return;
    }
    if ($('#note-index').hidden) return closeWindow();
    if (search.value || state.todo) {
      search.value = '';
      setFilter(false);
      search.focus();
    } else closeIndex();
  });

  $('#note-index-btn').addEventListener('click', () => toggleIndex());
  matchMedia('(max-width: 580px)').addEventListener('change', ({matches}) => {
    if (matches && !$('#note-index').hidden) closeIndex();
  });

  $('#note-close').addEventListener('click', closeWindow);
  $('#note-min').addEventListener('click', () => window.suira.notes.minimizeWindow());

  $('#note-pin').addEventListener('click', async () => {
    try {
      const result = await window.suira.notes.togglePin(state.id);
      if (!result || result.ok === false) throw new Error((result && result.error) || '切换失败');
      const nextPinned = typeof result.windowPinned === 'boolean' ? result.windowPinned : Boolean(result.note && result.note.pinned);
      if (result.note && state.source?.id === result.note.id) state.source = { ...state.source, pinned: Boolean(result.note.pinned) };
      applyPinnedUi(nextPinned);
    } catch (error) {
      showError(error.message || '切换失败');
    }
  });

  const createPage = async () => {
    const token = ++switchRevision;
    const fromId = state.id;
    if (!(await flushBeforeSwitch()) || token !== switchRevision) return;
    const versionBefore = editVersion;
    try {
      const result = await window.suira.notes.create();
      if (token !== switchRevision) return;
      if (result?.ok === false) throw new Error(result.error || '新建失败');
      const created = result?.note || (result?.id && result.id !== fromId ? result.id : null);
      if (created) {
        if (editVersion !== versionBefore || state.dirty) {
          if (!(await flushBeforeSwitch()) || token !== switchRevision) {
            if (fromId) window.suira.notes.open?.(fromId).catch?.(() => {});
            return;
          }
        }
        search.value = '';
        setFilter(false);
        if (innerWidth < 581) closeIndex();
        await switchToNote(created, { token, windowPinned: result.windowPinned });
      }
    } catch (error) {
      showError(error.message || '新建失败');
    }
  };
  $('#note-new').addEventListener('click', createPage);
  $('#note-new-page').addEventListener('click', createPage);

  $('#note-delete').addEventListener('click', async () => {
    // 删除不可撤销：先确认，再删除（速记没有回收站）
    if (!window.confirm('删除这条速记？删除后无法恢复。')) return;
    const token = ++switchRevision;
    try {
      const result = await window.suira.notes.remove(state.id);
      if (!result || result.ok === false) throw new Error((result && result.error) || '删除失败');
      clearTimeout(saveTimer);
      state.dirty = false;
      titleDirty = bodyDirty = false;
      if (result.nextNote || result.nextId) {
        await switchToNote(result.nextNote || result.nextId, { token, windowPinned: result.windowPinned });
      } else {
        await window.suira.notes.hideWindow();
      }
    } catch (error) {
      showError(error.message || '删除失败');
    }
  });

  // 主进程建好窗口或复用窗口切页时把 noteId 送过来，切页前必须先落盘当前草稿
  window.suira.notes.onOpened(async (payload) => {
    const id = payload && payload.id;
    if (!id) { showError('未拿到速记编号'); return; }
    const token = ++switchRevision;
    const fromId = state.id;
    if (fromId && fromId !== id && (state.dirty || saveInFlight)) {
      const flushed = await flushBeforeSwitch();
      if (token !== switchRevision) return;
      if (!flushed) {
        window.suira.notes.open?.(fromId).catch?.(() => {});
        return;
      }
    }
    try {
      await switchToNote(id, { token, autoIndex: !fromId, windowPinned: payload.windowPinned });
    } catch (error) {
      showError(error.message || '读取速记失败');
    }
  });

  // 别的窗口改了同一条时同步过来，但不打断正在输入的光标
  window.suira.notes.onChanged((notes) => {
    if (!state.id) return;
    const allNotes = notes || [];
    const mine = allNotes.find((note) => note.id === state.id);
    if (!mine) return;
    const prevNotePinned = Boolean(state.source?.pinned);
    if (Boolean(mine.pinned) !== prevNotePinned) {
      if (state.source?.id === mine.id) state.source = { ...state.source, pinned: Boolean(mine.pinned) };
      applyPinnedUi(Boolean(mine.pinned));
    }
    if (!state.dirty && !saveInFlight && (mine.text !== state.source?.text || mine.richText !== state.source?.richText || mine.customTitle !== state.source?.customTitle)) renderNote(mine, { windowPinned: state.pinned });
    if (!$('#note-index').hidden) { indexNotes = allNotes; renderIndex(); }
  });
}

/* ---------- 全部速记 ---------- */

function closeIndex() {
  indexRevision++;
  const panel = $('#note-index');
  const hadFocus = panel.contains(document.activeElement);
  panel.hidden = true;
  panel.inert = true;
  $('#note').classList.remove('with-index');
  const toggle = $('#note-index-btn');
  toggle.setAttribute('aria-expanded', 'false');
  if (hadFocus) toggle.focus({ preventScroll: true });
}

function renderIndex() {
  const query = $('#note-search').value.trim().toLocaleLowerCase();
  const notes = indexNotes.map((note,index) => ({
    note, page:index+1, pending:note.richText?.match(/<li\b[^>]*\bdata-checked="false"/g)?.length || 0
  })).filter(({note,pending}) => (!state.todo || pending) && (!query ||
    [note.customTitle || note.title, note.text].some(value => value?.toLocaleLowerCase().includes(query))));
  $('#note-index-count').textContent = query || state.todo ? notes.length + ' / ' + indexNotes.length : String(indexNotes.length);
  function excerpt(value, limit) {
    const pos = query ? value.toLocaleLowerCase().indexOf(query) : -1;
    if (pos < 0) return escapeHtml(value.slice(0,limit));
    const start = Math.max(0, pos - 6);
    const end = pos + query.length;
    return (start ? '…' : '') + escapeHtml(value.slice(start,pos)) +
      '<mark>' + escapeHtml(value.slice(pos,end)) + '</mark>' + escapeHtml(value.slice(end,end+limit));
  }
  const activeIdx = indexNotes.findIndex((entry) => entry.id === state.id);
  if (activeIdx >= 0) {
    $('#note-meta-page').textContent = `第 ${activeIdx + 1} 页`;
    const page = $('#note');
    if (page) page.dataset.tone = String(noteToneIndex(state.id,activeIdx));
  }
  const list = $('#note-pages');
  const scroll = list.scrollTop;
  const focusedId = list.contains(document.activeElement) ? document.activeElement.dataset.id : '';
  list.innerHTML = notes.length ? notes.map(({note,page,pending}) => {
    const text = (note.text || '').trim();
    const lines = String(note.text || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const customTitle = String(note.customTitle || '').trim();
    const cardTitle = customTitle || lines[0] || (text ? note.title : '新页面') || '新页面';
    const preview = query && text.toLocaleLowerCase().includes(query) && !cardTitle.toLocaleLowerCase().includes(query)
      ? text : (customTitle ? lines.join(' ') : lines.slice(1).join(' ')).trim();
    const timeHint = formatNoteTime(note.updatedAt || note.createdAt);
    const previewLine = preview
      ? `<span class="note-page-preview">${excerpt(preview, 100)}</span>`
      : (!text && !customTitle)
        ? '<span class="note-page-preview">空白页面</span>'
        : (timeHint ? `<span class="note-page-preview is-time">${escapeHtml(timeHint)}</span>` : '');
    const tone = noteToneIndex(note.id, page - 1);
    const metaLabel = pending ? pending + ' 项待办' : text.length ? `${text.length} 字` : customTitle ? '仅标题' : '空白';
    return `<button type="button" data-id="${escapeHtml(note.id)}" data-tone="${tone}" data-pinned="${Boolean(note.pinned)}" aria-current="${note.id === state.id}">
      <div class="note-page-top">
        <span class="note-page-pill">第 ${page} 页${note.pinned ? ' · 置顶' : ''}</span>
        <span class="note-page-chars">${escapeHtml(metaLabel)}</span>
      </div>
      <b>${excerpt(cardTitle, 120)}</b>
      ${previewLine}
    </button>`;
  }).join('') : `<p class="note-index-empty">${query ? '没有匹配的速记' : state.todo ? '没有未完成的清单' : '还没有速记'}</p>`;
  list.scrollTop = scroll;
  if (focusedId) [...list.querySelectorAll('[data-id]')].find(button => button.dataset.id === focusedId)?.focus({preventScroll:true});
}

async function openIndex() {
  const revision = ++indexRevision;
  try {
    const notes = await window.suira.notes.list();
    if (revision !== indexRevision) return;
    indexNotes = notes;
    renderIndex();
    const panel = $('#note-index');
    panel.hidden = false;
    panel.inert = false;
    $('#note').classList.add('with-index');
    $('#note-index-btn').setAttribute('aria-expanded', 'true');
  } catch (error) { showError(error.message || '读取速记列表失败'); }
}

async function toggleIndex() {
  if (!$('#note-index').hidden) { closeIndex(); return; }
  if (await pushText()) await openIndex();
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}

async function closeWindow() {
  // 关窗前补一次保存：防抖窗口里的最后一次输入不能丢
  clearTimeout(saveTimer);
  if (await pushText()) window.suira.notes.hideWindow();
}

window.addEventListener('beforeunload', () => {
  clearTimeout(saveTimer);
  if (state.id && state.dirty) window.suira.notes.update(noteDraft());
});

function inlineNodeToMarkdown(node) {
  if (!node) return '';
  if (node.nodeType === 3) return node.textContent || '';
  if (node.nodeType !== 1) return '';
  const tag = node.tagName.toLowerCase();
  if (tag === 'br') return '\n';
  if (node.dataset?.noteFile) {
    const label = (node.textContent || '').trim() || node.dataset.noteFile;
    return `\`${label}\``;
  }
  const inner = Array.from(node.childNodes).map(inlineNodeToMarkdown).join('');
  if (!inner) return '';
  if (tag === 'strong' || tag === 'b') return `**${inner}**`;
  if (tag === 'em' || tag === 'i') return `*${inner}*`;
  if (tag === 's' || tag === 'del') return `~~${inner}~~`;
  if (tag === 'code') return `\`${inner}\``;
  return inner;
}

function formatNoteAsMarkdown({ title = '', html = '', text = '' } = {}) {
  const cleanTitle = String(title || '').trim();
  const blocks = [];
  if (html && typeof document !== 'undefined') {
    const host = document.createElement('div');
    host.innerHTML = DOMPurify.sanitize(html, {
      ALLOWED_TAGS: ['p', 'h1', 'h2', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'code', 'ul', 'ol', 'li', 'div', 'span', 'br'],
      ALLOWED_ATTR: ['data-type', 'data-checked', 'data-note-file'],
      ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false
    });
    for (const child of Array.from(host.children)) {
      const tag = child.tagName.toLowerCase();
      if (tag === 'h1') {
        const line = inlineNodeToMarkdown(child).trim();
        if (line) blocks.push(`# ${line}`);
      } else if (tag === 'h2') {
        const line = inlineNodeToMarkdown(child).trim();
        if (line) blocks.push(`## ${line}`);
      } else if (tag === 'ul' || tag === 'ol') {
        const isTask = child.getAttribute('data-type') === 'taskList';
        const items = [];
        for (const li of Array.from(child.children)) {
          if (li.tagName.toLowerCase() !== 'li') continue;
          const itemText = inlineNodeToMarkdown(li).replace(/\s*\n\s*/g, ' ').trim();
          if (!itemText) continue;
          if (isTask) {
            const checked = li.getAttribute('data-checked') === 'true';
            items.push(`- [${checked ? 'x' : ' '}] ${itemText}`);
          } else {
            items.push(`- ${itemText}`);
          }
        }
        if (items.length) blocks.push(items.join('\n'));
      } else {
        const line = inlineNodeToMarkdown(child).trim();
        if (line) blocks.push(line);
      }
    }
  }
  let body = blocks.length ? blocks.join('\n\n') : String(text || '').trim();
  if (cleanTitle) {
    const firstLine = body.split(/\r?\n/)[0]?.trim() || '';
    if (firstLine !== `# ${cleanTitle}`) {
      body = body ? `# ${cleanTitle}\n\n${body}` : `# ${cleanTitle}\n`;
    }
  }
  return body;
}

window.NoteUI={text:()=>editor.text(), toMarkdown:formatNoteAsMarkdown, notice:showNotice, flush:async()=>{ clearTimeout(saveTimer); if (!(await pushText())) throw Error('速记保存失败'); }};
boot();
