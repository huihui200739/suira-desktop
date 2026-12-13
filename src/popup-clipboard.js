'use strict';

(() => {
  const root = typeof window === 'undefined' ? null : window;
  const document = root?.document;
  if (!root || !document) return;

  const queryInput = document.getElementById('popup-query');
  const resultList = document.getElementById('popup-results');
  const emptyState = document.getElementById('popup-empty');
  const emptyTitle = document.getElementById('popup-empty-title');
  const emptyDetail = document.getElementById('popup-empty-detail');
  const status = document.getElementById('popup-status');
  const count = document.getElementById('popup-count');
  const popup = root.suira?.popup;

  const KIND_LABELS = Object.freeze({
    text: '文本',
    link: '链接',
    image: '图片',
    files: '文件',
    clipboard: '剪贴板'
  });

  const KIND_GLYPHS = Object.freeze({ text: 'T', link: '↗', image: '▧', files: '□', clipboard: '▤' });

  const state = {
    api: popup,
    results: [],
    selected: 0,
    query: '',
    timer: 0,
    revision: 0,
    composing: false,
    executing: false,
    disposeShown: null
  };

  const text = value => String(value == null ? '' : value);

  function setStatus(message, kind = '') {
    status.textContent = text(message);
    if (kind) status.dataset.state = kind;
    else delete status.dataset.state;
  }

  function setEmpty(title, detail, visible = true) {
    emptyTitle.textContent = text(title);
    emptyDetail.textContent = text(detail);
    emptyState.hidden = !visible;
  }

  function normalizeThumbnail(value) {
    const candidate = text(value).trim();
    if (!candidate || candidate.length > 4096) return '';
    if (/^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,/i.test(candidate)) return candidate;
    if (/^blob:/i.test(candidate)) return candidate;
    try {
      const url = new URL(candidate, document.baseURI);
      if (url.protocol === 'file:' && root.location?.protocol === 'file:') return url.href;
      if (url.origin === root.location?.origin && (url.protocol === 'http:' || url.protocol === 'https:')) return url.href;
    } catch {
      return '';
    }
    return '';
  }

  function normalizeResult(value) {
    if (!value || typeof value !== 'object') return null;
    const id = text(value.id).trim();
    if (!id) return null;
    const kind = text(value.kind || 'text').trim().toLowerCase().slice(0, 32) || 'text';
    return {
      id,
      kind,
      title: text(value.title).trim().slice(0, 240),
      detail: text(value.detail).trim().slice(0, 500),
      shortcut: text(value.shortcut).trim().slice(0, 64),
      thumbnail: normalizeThumbnail(value.thumbnail)
    };
  }

  function extractResults(payload) {
    const values = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.items)
        ? payload.items
        : Array.isArray(payload?.results)
          ? payload.results
          : Array.isArray(payload?.entries)
            ? payload.entries
            : [];
    return values.map(normalizeResult).filter(Boolean).slice(0, 80);
  }

  function resultLabel(kind) {
    return KIND_LABELS[kind] || '剪贴板';
  }

  function resultGlyph(kind) {
    return KIND_GLYPHS[kind] || '•';
  }

  function makeThumbnail(item) {
    if (!item.thumbnail) return null;
    const image = document.createElement('img');
    image.className = 'result-thumb';
    image.alt = '';
    image.loading = 'lazy';
    image.decoding = 'async';
    image.src = item.thumbnail;
    return image;
  }

  function makeThumbnailFallback(item) {
    const fallback = document.createElement('span');
    fallback.className = 'result-icon';
    fallback.setAttribute('aria-hidden', 'true');
    fallback.textContent = resultGlyph(item.kind);
    return fallback;
  }

  function makeResultRow(item, index) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'result-row';
    button.id = `popup-result-${index}`;
    button.dataset.index = String(index);
    button.dataset.id = item.id;
    button.dataset.kind = item.kind;
    button.tabIndex = -1;
    button.setAttribute('role', 'option');
    button.setAttribute('aria-selected', String(index === state.selected));
    button.dataset.selected = String(index === state.selected);

    const thumbnail = makeThumbnail(item);
    const icon = document.createElement('span');
    icon.className = 'result-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = resultGlyph(item.kind);
    if (thumbnail) {
      thumbnail.addEventListener('error', () => thumbnail.replaceWith(makeThumbnailFallback(item)), { once: true });
      icon.replaceWith(thumbnail);
    }

    const copy = document.createElement('span');
    copy.className = 'result-copy';
    const title = document.createElement('span');
    title.className = 'result-title';
    title.textContent = item.title || resultLabel(item.kind);
    const detail = document.createElement('span');
    detail.className = 'result-detail';
    detail.textContent = item.detail || '由宿主提供的剪贴板内容';
    copy.append(title, detail);

    const meta = document.createElement('span');
    meta.className = 'result-meta';
    const kind = document.createElement('span');
    kind.className = 'result-kind';
    kind.textContent = resultLabel(item.kind);
    meta.append(kind);
    if (item.shortcut) {
      const shortcut = document.createElement('kbd');
      shortcut.className = 'result-shortcut';
      shortcut.textContent = item.shortcut;
      meta.append(shortcut);
    }

    button.append(icon, copy, meta);
    button.addEventListener('click', () => executeAt(index));
    button.addEventListener('pointermove', () => {
      if (state.selected === index) return;
      state.selected = index;
      updateSelection();
    });
    return button;
  }

  function renderResults() {
    resultList.replaceChildren();
    count.textContent = `${state.results.length} 个结果`;
    if (!state.results.length) {
      resultList.hidden = true;
      queryInput.setAttribute('aria-expanded', 'false');
      queryInput.removeAttribute('aria-activedescendant');
      resultList.removeAttribute('aria-activedescendant');
      setEmpty(state.query ? '没有匹配剪贴板记录' : '暂无剪贴板记录', state.query ? '尝试更换关键词' : '复制文字或图片后再试');
      return;
    }
    resultList.hidden = false;
    setEmpty('', '', false);
    const fragment = document.createDocumentFragment();
    state.results.forEach((item, index) => fragment.append(makeResultRow(item, index)));
    resultList.append(fragment);
    updateSelection(false);
  }

  function updateSelection(scroll = true) {
    const buttons = resultList.querySelectorAll('.result-row');
    buttons.forEach((button, index) => {
      const selected = index === state.selected;
      button.dataset.selected = String(selected);
      button.setAttribute('aria-selected', String(selected));
    });
    const selected = buttons[state.selected];
    queryInput.setAttribute('aria-expanded', String(buttons.length > 0));
    if (selected) queryInput.setAttribute('aria-activedescendant', selected.id);
    else queryInput.removeAttribute('aria-activedescendant');
    resultList.setAttribute('aria-activedescendant', selected?.id || '');
    if (scroll) selected?.scrollIntoView({ block: 'nearest' });
  }

  function bridgeError() {
    setStatus('宿主桥接不可用，无法读取或回贴', 'error');
    count.textContent = '不可用';
    resultList.replaceChildren();
    resultList.hidden = true;
    setEmpty('无法连接宿主', '请从 WebView2 宿主重新打开剪贴板面板');
    queryInput.disabled = true;
  }

  function apiError(error, fallback) {
    const detail = error && typeof error.message === 'string' ? error.message.trim() : '';
    return detail ? `${fallback}：${detail}` : fallback;
  }

  async function runSearch(revision, query) {
    if (revision !== state.revision || !state.api) return;
    setStatus(query ? '正在搜索…' : '正在读取剪贴板…');
    try {
      const payload = await state.api.search(query);
      if (revision !== state.revision) return;
      if (payload && typeof payload === 'object' && payload.ok === false) {
        throw new Error(text(payload.error || '宿主拒绝读取剪贴板'));
      }
      state.results = extractResults(payload);
      state.selected = 0;
      setStatus(state.results.length ? `${state.results.length} 个结果` : query ? '没有匹配结果' : '暂无记录');
      renderResults();
    } catch (error) {
      if (revision !== state.revision) return;
      state.results = [];
      renderResults();
      setStatus(apiError(error, '读取失败'), 'error');
    }
  }

  function scheduleSearch(rawQuery) {
    clearTimeout(state.timer);
    const query = text(rawQuery).trim();
    state.query = query;
    const revision = ++state.revision;
    state.results = [];
    state.selected = 0;
    renderResults();
    state.timer = root.setTimeout(() => runSearch(revision, query), 120);
  }

  function shownQuery(payload) {
    if (typeof payload === 'string') return payload;
    if (payload && typeof payload.query === 'string') return payload.query;
    return '';
  }

  function handleShown(payload) {
    state.executing = false;
    queryInput.disabled = false;
    queryInput.value = shownQuery(payload);
    queryInput.focus({ preventScroll: true });
    scheduleSearch(queryInput.value);
  }

  async function closePopup() {
    const close = state.api?.close || state.api?.hide;
    if (typeof close !== 'function') return;
    try {
      await close.call(state.api);
    } catch (error) {
      setStatus(apiError(error, '关闭失败'), 'error');
    }
  }

  async function executeAt(index) {
    const item = state.results[index];
    if (!item || state.executing || !state.api) return;
    state.selected = index;
    updateSelection(false);
    state.executing = true;
    setStatus('正在回贴…');
    try {
      const response = await state.api.execute(item.kind, item.id);
      if (response && response.ok === false) throw new Error(text(response.error || '宿主拒绝回贴'));
      setStatus('已交给宿主回贴');
    } catch (error) {
      setStatus(apiError(error, '回贴失败'), 'error');
    } finally {
      state.executing = false;
    }
  }

  function handleKeydown(event) {
    if (state.composing || event.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!state.results.length) return;
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      state.selected = (state.selected + delta + state.results.length) % state.results.length;
      updateSelection();
      return;
    }
    if (event.key === 'Enter') {
      if (!state.results.length) return;
      event.preventDefault();
      executeAt(state.selected);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      closePopup();
    }
  }

  function init() {
    queryInput.addEventListener('input', event => {
      if (!state.composing) scheduleSearch(event.target.value);
    });
    queryInput.addEventListener('compositionstart', () => { state.composing = true; });
    queryInput.addEventListener('compositionend', event => {
      state.composing = false;
      scheduleSearch(event.target.value);
    });
    document.addEventListener('keydown', handleKeydown, true);

    if (!state.api || typeof state.api.search !== 'function' || typeof state.api.execute !== 'function') {
      bridgeError();
      return;
    }
    if (typeof state.api.onShown === 'function') {
      try {
        state.disposeShown = state.api.onShown(handleShown);
      } catch (error) {
        setStatus(apiError(error, '宿主事件订阅失败'), 'error');
      }
    }
    handleShown();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
