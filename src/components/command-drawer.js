'use strict';

/**
 * Unified Command Drawer infrastructure (SuiraCommandDrawer).
 * Raycast-grade command palette & submenu engine shared across Workbench (Ctrl+K),
 * Quick Panel search drill-down, Markdown slash commands (/), and Clipboard actions:
 * - Fuzzy search + safe DOM <mark class="cmd-hit"> character highlighting (zero innerHTML)
 * - Semantic left icon badges + group labels + right <kbd> shortcut chips
 * - Multi-level drill-down submenus via ArrowRight / Enter and Backspace / ArrowLeft / Esc back
 * - Optional floating modal launcher (openOverlayDrawer) for instant global command invocation
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.SuiraCommandDrawer = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  function escapeHtml(text) {
    return String(text ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function highlightMatch(text, query) {
    const raw = String(text ?? '');
    const q = String(query ?? '').trim();
    if (!q) return escapeHtml(raw);
    const lowerRaw = raw.toLowerCase();
    const lowerQ = q.toLowerCase();
    const idx = lowerRaw.indexOf(lowerQ);
    if (idx >= 0) {
      return `${escapeHtml(raw.slice(0, idx))}<mark class="cmd-hit">${escapeHtml(raw.slice(idx, idx + q.length))}</mark>${escapeHtml(raw.slice(idx + q.length))}`;
    }
    let qi = 0;
    let out = '';
    for (let i = 0; i < raw.length; i++) {
      if (qi < lowerQ.length && lowerRaw[i] === lowerQ[qi]) {
        out += `<mark class="cmd-hit">${escapeHtml(raw[i])}</mark>`;
        qi++;
      } else {
        out += escapeHtml(raw[i]);
      }
    }
    return qi === lowerQ.length ? out : escapeHtml(raw);
  }

  function appendHighlighted(targetEl, text, query) {
    const raw = String(text ?? '');
    const q = String(query ?? '').trim();
    targetEl.replaceChildren();
    if (!q) {
      targetEl.textContent = raw;
      return;
    }
    const lowerRaw = raw.toLowerCase();
    const lowerQ = q.toLowerCase();
    const idx = lowerRaw.indexOf(lowerQ);
    if (idx >= 0) {
      if (idx > 0) targetEl.append(document.createTextNode(raw.slice(0, idx)));
      const mark = document.createElement('mark');
      mark.className = 'cmd-hit';
      mark.textContent = raw.slice(idx, idx + q.length);
      targetEl.append(mark);
      if (idx + q.length < raw.length) targetEl.append(document.createTextNode(raw.slice(idx + q.length)));
      return;
    }
    const hits = [];
    let qi = 0;
    for (let i = 0; i < raw.length && qi < lowerQ.length; i++) {
      if (lowerRaw[i] === lowerQ[qi]) {
        hits.push(i);
        qi += 1;
      }
    }
    if (qi !== lowerQ.length) {
      targetEl.textContent = raw;
      return;
    }
    const hitSet = new Set(hits);
    let buf = '';
    const flushPlain = () => {
      if (buf) { targetEl.append(document.createTextNode(buf)); buf = ''; }
    };
    for (let i = 0; i < raw.length; i++) {
      if (hitSet.has(i)) {
        flushPlain();
        const mark = document.createElement('mark');
        mark.className = 'cmd-hit';
        mark.textContent = raw[i];
        targetEl.append(mark);
      } else {
        buf += raw[i];
      }
    }
    flushPlain();
  }

  function scoreCandidate(item, query) {
    const q = String(query ?? '').trim().toLowerCase();
    if (!q) return 1;
    const title = String(item?.title || '').toLowerCase();
    const detail = String(item?.detail || '').toLowerCase();
    const keywords = String(item?.keywords || '').toLowerCase();
    const group = String(item?.group || '').toLowerCase();
    if (title === q) return 100;
    if (title.startsWith(q)) return 85;
    if (title.includes(q)) return 68;
    if (keywords.includes(q)) return 56;
    if (detail.includes(q) || group.includes(q)) return 42;
    let qi = 0;
    for (let i = 0; i < title.length && qi < q.length; i++) {
      if (title[i] === q[qi]) qi++;
    }
    if (qi === q.length) return 28;
    const hay = `${title} ${keywords}`;
    qi = 0;
    for (let i = 0; i < hay.length && qi < q.length; i++) {
      if (hay[i] === q[qi]) qi++;
    }
    return qi === q.length ? 20 : 0;
  }

  function filterItems(items, query) {
    const list = Array.isArray(items) ? items : [];
    const q = String(query ?? '').trim();
    if (!q) return list.slice();
    return list
      .map(item => ({ item, score: scoreCandidate(item, q) }))
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .map(entry => entry.item);
  }

  function createDrawer({
    container,
    items = [],
    onSelect = () => {},
    onLevelChange = () => {},
    onClose = null,
    emptyText = '没有匹配的命令'
  } = {}) {
    let stack = [{ title: '', items: Array.isArray(items) ? items : [] }];
    let activeIndex = 0;
    let currentQuery = '';

    function currentItems() {
      const top = stack[stack.length - 1];
      return filterItems(top.items, currentQuery);
    }

    function stepBack() {
      if (stack.length <= 1) return false;
      stack.pop();
      currentQuery = '';
      activeIndex = 0;
      onLevelChange({ depth: stack.length - 1, title: stack[stack.length - 1].title });
      render();
      return true;
    }

    function render() {
      if (!container) return;
      const list = currentItems();
      activeIndex = Math.max(0, Math.min(activeIndex, Math.max(0, list.length - 1)));
      container.replaceChildren();
      if (stack.length > 1) {
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'cmd-drawer-back';
        back.textContent = `← 返回 · ${stack[stack.length - 1].title}`;
        back.onclick = () => stepBack();
        container.append(back);
      }
      if (!list.length) {
        const empty = document.createElement('p');
        empty.className = 'cmd-drawer-empty';
        empty.textContent = emptyText;
        container.append(empty);
        return;
      }
      let lastGroup = '';
      list.forEach((item, idx) => {
        if (!currentQuery && item.group && item.group !== lastGroup) {
          lastGroup = item.group;
          const groupEl = document.createElement('div');
          groupEl.className = 'cmd-drawer-group';
          groupEl.textContent = item.group;
          container.append(groupEl);
        }
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `cmd-drawer-item${idx === activeIndex ? ' is-active' : ''}`;
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-selected', String(idx === activeIndex));
        btn.dataset.cmdId = String(item.id || idx);

        if (item.icon) {
          const iconEl = document.createElement('span');
          iconEl.className = 'cmd-drawer-icon';
          iconEl.textContent = String(item.icon).slice(0, 3);
          btn.append(iconEl);
        }

        const copy = document.createElement('span');
        copy.className = 'cmd-drawer-copy';
        const titleEl = document.createElement('b');
        appendHighlighted(titleEl, item.title || '', currentQuery);
        copy.append(titleEl);
        if (item.detail) {
          const detailEl = document.createElement('small');
          appendHighlighted(detailEl, item.detail, currentQuery);
          copy.append(detailEl);
        }
        btn.append(copy);

        if (Array.isArray(item.children) && item.children.length) {
          const arrow = document.createElement('span');
          arrow.className = 'cmd-drawer-arrow';
          arrow.textContent = '→';
          btn.append(arrow);
        } else if (item.shortcut) {
          const kbd = document.createElement('kbd');
          kbd.className = 'cmd-drawer-kbd';
          kbd.textContent = item.shortcut;
          btn.append(kbd);
        }
        btn.addEventListener('pointerenter', () => {
          if (activeIndex !== idx) {
            activeIndex = idx;
            container.querySelectorAll('.cmd-drawer-item').forEach((node, nIdx) => {
              node.classList.toggle('is-active', nIdx === activeIndex);
              node.setAttribute('aria-selected', String(nIdx === activeIndex));
            });
          }
        });
        btn.onclick = () => activate(idx);
        container.append(btn);
      });
      container.querySelector('.cmd-drawer-item.is-active')?.scrollIntoView?.({ block: 'nearest' });
    }

    function activate(idx = activeIndex) {
      const list = currentItems();
      const chosen = list[idx];
      if (!chosen) return false;
      if (Array.isArray(chosen.children) && chosen.children.length) {
        stack.push({ title: chosen.title || '', items: chosen.children });
        currentQuery = '';
        activeIndex = 0;
        onLevelChange({ depth: stack.length - 1, title: chosen.title || '' });
        render();
        return true;
      }
      onSelect(chosen);
      return true;
    }

    function handleKey(event) {
      const list = currentItems();
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        activeIndex = list.length ? (activeIndex + 1) % list.length : 0;
        render();
        return true;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        activeIndex = list.length ? (activeIndex - 1 + list.length) % list.length : 0;
        render();
        return true;
      }
      if (event.key === 'ArrowRight') {
        const chosen = list[activeIndex];
        if (chosen?.children?.length) {
          event.preventDefault();
          return activate(activeIndex);
        }
      }
      if ((event.key === 'ArrowLeft' || (event.key === 'Backspace' && !currentQuery)) && stack.length > 1) {
        event.preventDefault();
        return stepBack();
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        if (stack.length > 1) return stepBack();
        if (typeof onClose === 'function') { onClose(); return true; }
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        return activate(activeIndex);
      }
      return false;
    }

    return {
      get depth() { return stack.length - 1; },
      get activeIndex() { return activeIndex; },
      setItems(next) { stack = [{ title: '', items: Array.isArray(next) ? next : [] }]; currentQuery = ''; activeIndex = 0; render(); },
      setQuery(q) { currentQuery = String(q || ''); activeIndex = 0; render(); },
      activate,
      stepBack,
      handleKey,
      render
    };
  }

  /**
   * Opens a floating Raycast-style Command Drawer modal with search input, breadcrumb,
   * drill-down submenus, keyboard navigation, and automatic focus restoration.
   */
  function openOverlayDrawer({
    title = '快速命令',
    placeholder = '输入命令、语言或页面名称…',
    items = [],
    onSelect = () => {},
    onClose = () => {}
  } = {}) {
    if (typeof document === 'undefined') return null;
    const prevFocus = document.activeElement;
    document.querySelector('.cmd-overlay-backdrop')?.remove();

    const backdrop = document.createElement('div');
    backdrop.className = 'cmd-overlay-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-label', title);

    const card = document.createElement('div');
    card.className = 'cmd-overlay-card';

    const head = document.createElement('div');
    head.className = 'cmd-overlay-head';
    const input = document.createElement('input');
    input.type = 'search';
    input.className = 'cmd-overlay-input';
    input.placeholder = placeholder;
    input.autocomplete = 'off';
    input.spellcheck = false;
    const hint = document.createElement('span');
    hint.className = 'cmd-overlay-hint';
    hint.textContent = '↑↓ 选择 · → 钻取 · Esc 关闭';
    head.append(input, hint);

    const listEl = document.createElement('div');
    listEl.className = 'cmd-overlay-list';
    listEl.setAttribute('role', 'listbox');

    card.append(head, listEl);
    backdrop.append(card);
    document.body.append(backdrop);

    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      backdrop.remove();
      if (prevFocus && typeof prevFocus.focus === 'function' && prevFocus.isConnected) {
        try { prevFocus.focus({ preventScroll: true }); } catch {}
      }
      onClose();
    };

    const drawer = createDrawer({
      container: listEl,
      items,
      onLevelChange: ({ depth, title: sub }) => {
        input.value = '';
        input.placeholder = depth > 0 ? `筛选「${sub}」子命令…` : placeholder;
        input.focus({ preventScroll: true });
      },
      onSelect: (chosen) => {
        close();
        onSelect(chosen);
      },
      onClose: close
    });
    drawer.render();

    input.addEventListener('input', () => drawer.setQuery(input.value));
    input.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      drawer.handleKey(event);
    });
    backdrop.addEventListener('pointerdown', (event) => {
      if (event.target === backdrop) close();
    });
    input.focus({ preventScroll: true });
    return { close, drawer };
  }

  return {
    escapeHtml,
    highlightMatch,
    appendHighlighted,
    scoreCandidate,
    filterItems,
    createDrawer,
    openOverlayDrawer
  };
});
