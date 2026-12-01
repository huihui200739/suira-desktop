'use strict';

/**
 * Unified Command Drawer component (SuiraCommandDrawer).
 * Provides fuzzy matching, <mark> hit highlighting, semantic badges,
 * <kbd> shortcut hints, and ArrowRight / ArrowLeft sub-menu drill-down.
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
    // Subsequence highlight fallback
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

  function scoreCandidate(item, query) {
    const q = String(query ?? '').trim().toLowerCase();
    if (!q) return 1;
    const title = String(item?.title || '').toLowerCase();
    const detail = String(item?.detail || item?.keywords || '').toLowerCase();
    if (title === q) return 100;
    if (title.startsWith(q)) return 80;
    if (title.includes(q)) return 60;
    if (detail.includes(q)) return 40;
    let qi = 0;
    for (let i = 0; i < title.length && qi < q.length; i++) {
      if (title[i] === q[qi]) qi++;
    }
    return qi === q.length ? 25 : 0;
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

  function createDrawer({ container, items = [], onSelect = () => {}, emptyText = '没有匹配的命令' } = {}) {
    let stack = [{ title: '', items }];
    let activeIndex = 0;
    let currentQuery = '';

    function currentItems() {
      const top = stack[stack.length - 1];
      return filterItems(top.items, currentQuery);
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
        back.onclick = () => {
          stack.pop();
          currentQuery = '';
          activeIndex = 0;
          render();
        };
        container.append(back);
      }
      if (!list.length) {
        const empty = document.createElement('p');
        empty.className = 'cmd-drawer-empty';
        empty.textContent = emptyText;
        container.append(empty);
        return;
      }
      list.forEach((item, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `cmd-drawer-item${idx === activeIndex ? ' is-active' : ''}`;
        btn.dataset.cmdId = String(item.id || idx);
        const left = document.createElement('span');
        left.className = 'cmd-drawer-copy';
        const titleEl = document.createElement('b');
        titleEl.innerHTML = highlightMatch(item.title || '', currentQuery);
        left.append(titleEl);
        if (item.detail) {
          const detailEl = document.createElement('small');
          detailEl.innerHTML = highlightMatch(item.detail, currentQuery);
          left.append(detailEl);
        }
        btn.append(left);
        if (item.children?.length) {
          const arrow = document.createElement('span');
          arrow.className = 'cmd-drawer-arrow';
          arrow.textContent = '→';
          btn.append(arrow);
        } else if (item.shortcut) {
          const kbd = document.createElement('kbd');
          kbd.textContent = item.shortcut;
          btn.append(kbd);
        }
        btn.onclick = () => activate(idx);
        container.append(btn);
      });
    }

    function activate(idx = activeIndex) {
      const list = currentItems();
      const chosen = list[idx];
      if (!chosen) return false;
      if (Array.isArray(chosen.children) && chosen.children.length) {
        stack.push({ title: chosen.title || '', items: chosen.children });
        currentQuery = '';
        activeIndex = 0;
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
      if (event.key === 'ArrowLeft' && stack.length > 1) {
        event.preventDefault();
        stack.pop();
        currentQuery = '';
        activeIndex = 0;
        render();
        return true;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        return activate(activeIndex);
      }
      return false;
    }

    return {
      setItems(next) { stack = [{ title: '', items: Array.isArray(next) ? next : [] }]; activeIndex = 0; render(); },
      setQuery(q) { currentQuery = String(q || ''); activeIndex = 0; render(); },
      handleKey,
      render
    };
  }

  return {
    escapeHtml,
    highlightMatch,
    scoreCandidate,
    filterItems,
    createDrawer
  };
});
