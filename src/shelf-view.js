(() => {
  'use strict';

  const KIND_LABELS = { text: '文字', image: '图片', link: '链接', files: '文件' };
  const SOURCE_LABELS = {
    screenshot: '截图', clipboard: '剪贴板', ocr: '识别', user: '手动',
    derived: '整理', shelf: '任务匣'
  };
  const TYPE_ORDER = { text: 0, image: 1, link: 2, files: 3 };
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'
  })[char]);
  const itemName = (item, view) => {
    const title = view?.title || item.title || item.filePath || '未命名内容';
    if (item.kind === 'files' && window.SuiraFileName) {
      const description = window.SuiraFileName.describeFileItem(item, 36, title);
      return { title: description.display, full: description.full };
    }
    return { title, full: title };
  };
  const itemText = (item, view) => String(view?.text || view?.bodyText || item.text || item.filePath || '');
  const formatDate = (value) => {
    if (!value) return '时间未知';
    return new Date(value).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  };
  const highlight = (value, query, force) => {
    const text = String(value ?? '');
    const needle = String(query || '').trim();
    if (!needle) return esc(text);
    const index = text.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase());
    if (index < 0) return force ? `<mark>${esc(text)}</mark>` : esc(text);
    return `${esc(text.slice(0, index))}<mark>${esc(text.slice(index, index + needle.length))}</mark>${esc(text.slice(index + needle.length))}`;
  };

  function mount(root, callbacks = {}) {
    const list = root.querySelector('#task-items');
    const inspector = root.querySelector('#shelf-inspector-content');
    const history = root.querySelector('#shelf-executions');
    const timeline = root.querySelector('#task-timeline-steps');
    const backdrop = root.querySelector('.shelf-backdrop');
    const state = {
      model: { task: null, rows: [], executions: [], timeline: [] },
      filter: 'all', query: '', sort: 'order', density: 'compact',
      selectMode: false, selectedIds: new Set(), selectedId: '',
      pinyinIds: new Set(), drawer: '', layout: 'wide',
      focusId: '', drawerReturnId: '', taskId: '', renderQueued: false
    };

    const currentRows = () => state.model.rows || [];
    const rowFor = (id) => currentRows().find((row) => row.item.id === id);
    const rowMatchesPinyin = (row) => {
      const ids = [row.item.id, row.view?.displayItemId, ...(row.view?.ocrChildren || []).map((child) => child.id)];
      return ids.some((id) => id && state.pinyinIds.has(id));
    };
    const rowSearchText = (row) => {
      const item = row.item;
      const view = row.view || {};
      return [item.title, view.title, view.text, view.bodyText, item.text, item.filePath,
        ...(view.ocrChildren || []).flatMap((child) => [child.title, child.text])]
        .filter(Boolean).join('\n').toLocaleLowerCase();
    };
    const filteredRows = () => {
      const query = state.query.trim().toLocaleLowerCase();
      const rows = currentRows().filter((row) => {
        const kindMatch = state.filter === 'all' || row.item.kind === state.filter;
        const textMatch = !query || rowSearchText(row).includes(query) || rowMatchesPinyin(row);
        return kindMatch && textMatch;
      });
      if (state.sort === 'newest') rows.sort((a, b) => Number(b.item.createdAt || 0) - Number(a.item.createdAt || 0));
      if (state.sort === 'kind') rows.sort((a, b) => (TYPE_ORDER[a.item.kind] ?? 9) - (TYPE_ORDER[b.item.kind] ?? 9));
      return rows;
    };
    const fire = (type, id, meta = {}) => callbacks.onAction?.(type, id, meta);
    const visibleInspector = () => {
      const inspectorOpen = state.layout === 'wide' || state.drawer === 'inspector';
      const taskListOpen = state.layout !== 'narrow' || state.drawer === 'tasks';
      const inspectorPanel = root.querySelector('#shelf-inspector');
      const taskPanel = root.querySelector('#shelf-task-drawer');
      root.dataset.inspectorOpen = String(state.drawer === 'inspector');
      root.dataset.taskDrawerOpen = String(state.drawer === 'tasks');
      if (inspectorPanel) {
        inspectorPanel.inert = !inspectorOpen;
        inspectorPanel.setAttribute('aria-hidden', String(!inspectorOpen));
      }
      if (taskPanel) {
        taskPanel.inert = !taskListOpen;
        taskPanel.setAttribute('aria-hidden', String(!taskListOpen));
      }
      root.querySelector('#shelf-task-toggle')?.setAttribute('aria-expanded', String(state.drawer === 'tasks'));
      if (backdrop) backdrop.hidden = !state.drawer;
    };
    const focusInspector = () => {
      root.querySelector('.shelf-inspector-title')?.focus();
    };
    const setDrawer = (name, focus = true) => {
      const previous = state.drawer;
      if (name === 'inspector' && !previous) {
        state.drawerReturnId = document.activeElement?.closest?.('[data-item-id]')?.dataset.itemId || state.selectedId;
      }
      state.drawer = state.layout === 'wide' ? '' : name;
      visibleInspector();
      if (!focus) return;
      if (state.drawer === 'inspector') focusInspector();
      else if (state.drawer === 'tasks') root.querySelector('#task-list .task-row')?.focus();
      else if (previous === 'inspector' && state.drawerReturnId) {
        const id = state.drawerReturnId;
        state.drawerReturnId = '';
        focusRow(id);
      } else root.querySelector('#shelf-task-toggle')?.focus();
    };
    const focusRow = (id) => {
      if (!id) return;
      const row = list.querySelector(`[data-item-id="${CSS.escape(id)}"]`);
      if (row) {
        row.focus({ preventScroll: true });
        row.scrollIntoView({ block: 'nearest' });
      }
    };
    const getMatchChild = (row) => {
      const children = row.view?.ocrChildren || [];
      const query = state.query.trim().toLocaleLowerCase();
      return children.find((child) => {
        const text = `${child.title || ''}\n${child.text || ''}`.toLocaleLowerCase();
        return (query && text.includes(query)) || state.pinyinIds.has(child.id);
      }) || null;
    };
    const renderFilters = () => {
      const counts = { all: currentRows().length, text: 0, image: 0, link: 0, files: 0 };
      currentRows().forEach((row) => { counts[row.item.kind] = (counts[row.item.kind] || 0) + 1; });
      root.querySelectorAll('[data-shelf-filter]').forEach((button) => {
        const key = button.dataset.shelfFilter;
        const label = key === 'all' ? '全部' : KIND_LABELS[key];
        button.textContent = `${label} ${counts[key] || 0}`;
        button.setAttribute('aria-pressed', String(state.filter === key));
      });
      root.querySelector('#shelf-sort').value = state.sort;
      root.querySelector('#shelf-density').value = state.density;
      root.querySelector('#task-content-count').textContent = `${filteredRows().length} 项`;
      root.querySelector('#shelf-select-toggle').setAttribute('aria-pressed', String(state.selectMode));
      root.querySelector('#shelf-select-toggle').textContent = state.selectMode ? '选择中' : '选择';
      root.dataset.density = state.density;
      root.dataset.selectionMode = String(state.selectMode);
      const bar = root.querySelector('#shelf-batch-bar');
      bar.hidden = !state.selectMode;
      root.querySelector('#shelf-selected-count').textContent = `已选 ${state.selectedIds.size} 项`;
      bar.querySelectorAll('[data-batch-action]').forEach((button) => { button.disabled = state.selectedIds.size === 0; });
    };
    const rowMarkup = (row) => {
      const item = row.item;
      const view = row.view || {};
      const name = itemName(item, view);
      const text = itemText(item, view);
      const childCount = (view.ocrChildren || []).length;
      const selected = state.selectedIds.has(item.id);
      const label = KIND_LABELS[item.kind] || '内容';
      const copyShelf = ['text', 'link'].includes(item.kind) ? '1' : '';
      const thumbnail = item.kind === 'image' && item.thumbnail
        ? `<img class="shelf-row-thumb" src="${esc(item.thumbnail)}" alt="">`
        : `<span class="shelf-row-thumb shelf-row-placeholder" aria-hidden="true">${esc(label.slice(0, 1))}</span>`;
      const summary = item.kind === 'image'
        ? (childCount ? `包含 ${childCount} 段识别文字` : '图片内容')
        : (text || '暂无可预览的正文');
      const summarySnippet = summary.length > 600 ? summary.slice(0, 600) : summary;
      return `<article class="shelf-row ${item.kind === 'image' ? 'is-image' : ''} ${state.selectedId === item.id ? 'is-current' : ''}"
          data-item-id="${esc(item.id)}" data-kind="${esc(item.kind)}" role="listitem"
          aria-current="${String(state.selectedId === item.id)}" tabindex="0">
        <input class="shelf-row-check" type="checkbox" data-select-item="${esc(item.id)}"
          aria-label="选择 ${esc(name.title)}" ${selected ? 'checked' : ''}>
        ${thumbnail}
        <span class="shelf-row-copy"><span class="shelf-row-title-line">
          <span class="shelf-row-kind ${esc(item.kind)}">${esc(label)}</span>
          <b title="${esc(name.full)}">${esc(name.title)}</b>
          ${childCount ? `<span class="shelf-ocr-count">识别 ${childCount}</span>` : ''}
        </span><span class="shelf-row-summary">${esc(summarySnippet)}</span></span>
        <time class="shelf-row-time">${esc(formatDate(item.createdAt))}</time>
        <span class="shelf-row-actions" aria-label="快捷操作">
          <button type="button" data-shelf-action="copy" data-copy="${esc(item.id)}" data-copy-shelf="${copyShelf}">复制</button>
          <button type="button" data-shelf-action="preview" data-preview-item="${esc(item.id)}" data-preview-shelf="1">检视</button>
          <button type="button" data-shelf-action="remove" data-remove="${esc(item.id)}">移出</button>
        </span>
      </article>`;
    };
    const renderList = () => {
      const rows = filteredRows();
      const count = currentRows().length;
      if (!count) {
        list.innerHTML = '<div class="shelf-list-empty"><b>还没有收集内容</b><span>从剪贴板加入文字，或从内容库挑选已有资料。</span></div>';
        return;
      }
      if (!rows.length) {
        list.innerHTML = '<div class="shelf-list-empty"><b>没有匹配内容</b><span>尝试其他关键词或内容类型。</span></div>';
        return;
      }
      const rowHeight = state.density === 'compact' ? 76 : 92;
      if (count <= 80) {
        list.innerHTML = rows.map(rowMarkup).join('');
      } else {
        const top = list.scrollTop;
        const viewHeight = list.clientHeight || 640;
        const start = Math.min(rows.length, Math.max(0, Math.floor(top / rowHeight) - 8));
        const end = Math.max(start, Math.min(rows.length, Math.ceil((top + viewHeight) / rowHeight) + 8));
        list.innerHTML = `<div class="shelf-window-spacer" aria-hidden="true" style="height:${start * rowHeight}px"></div>` +
          rows.slice(start, end).map(rowMarkup).join('') +
          `<div class="shelf-window-spacer" aria-hidden="true" style="height:${Math.max(0, rows.length - end) * rowHeight}px"></div>`;
      }
      if (state.focusId) {
        const id = state.focusId;
        state.focusId = '';
        requestAnimationFrame(() => focusRow(id));
      }
    };
    const renderTimeline = () => {
      const chips = state.model.timeline || [];
      timeline.innerHTML = chips.map((chip, index) => `<span class="trail-step"><b>${index + 1}</b>${esc(chip)}</span>`).join('');
    };
    const renderHistory = () => {
      const row = rowFor(state.selectedId);
      if (!row) {
        history.innerHTML = '<p class="shelf-history-empty">选择一项内容，查看它关联的处理记录。</p>';
        return;
      }
      const ids = new Set([row.item.id, row.view?.displayItemId, ...(row.view?.ocrChildren || []).map((child) => child.id)]);
      const records = (state.model.executions || []).filter((entry) => (entry.inputIds || []).some((id) => ids.has(id)))
        .sort((a, b) => Number(b.startedAt || 0) - Number(a.startedAt || 0));
      history.innerHTML = records.length ? records.map((entry) => {
        const label = entry.actionLabel || entry.actionId || '处理';
        const failed = entry.status === 'failed';
        return `<div class="shelf-execution ${failed ? 'is-failed' : ''}"><span>${esc(label)}</span>
          <time>${esc(formatDate(entry.startedAt))}</time><span class="shelf-execution-status">${esc(entry.status || '完成')}</span>
          ${failed ? `<p>${esc(entry.error || '处理失败')}</p><button type="button" data-shelf-action="retry" data-retry-execution="${esc(entry.id)}">重试</button>` : ''}</div>`;
      }).join('') : '<p class="shelf-history-empty">这项内容还没有处理记录。</p>';
    };
    const inspectorMarkup = () => {
      const row = rowFor(state.selectedId);
      if (!state.model.task) return '<div class="shelf-inspector-empty"><b>选择一个任务</b><span>任务内容会在这里展开。</span></div>';
      if (!row) return '<div class="shelf-inspector-empty"><b>选择一项内容</b><span>完整正文、图片与处理轨迹将在这里显示。</span></div>';
      const item = row.item;
      const view = row.view || {};
      const name = itemName(item, view);
      const source = SOURCE_LABELS[item.source?.type] || item.source?.type || '本地内容';
      const matchedChild = getMatchChild(row);
      const copyShelf = ['text', 'link'].includes(item.kind) ? '1' : '';
      const actions = [
        `<button type="button" data-shelf-action="copy" data-copy="${esc(item.id)}" data-copy-shelf="${copyShelf}">复制</button>`,
        `<button type="button" data-shelf-action="paste" data-paste-item="${esc(item.id)}">回贴</button>`
      ];
      if (item.kind === 'image') {
        actions.push(`<button type="button" data-shelf-action="edit" data-edit-image="${esc(item.id)}">编辑图片</button>`);
        if (!view.ocrChildren?.length) actions.push(`<button type="button" data-shelf-action="ocr" data-ocr="${esc(item.id)}">提取文字</button>`);
        actions.push(`<button type="button" data-shelf-action="preview" data-preview-item="${esc(item.id)}" data-preview-shelf="1">放大预览</button>`);
      }
      if (item.kind === 'link' || item.kind === 'files') {
        actions.push(`<button type="button" data-shelf-action="open" data-open="${esc(item.id)}">打开</button>`);
      }
      actions.push(`<button type="button" class="is-danger" data-shelf-action="remove" data-remove="${esc(item.id)}">移出</button>`);
      const imageSource = row.imageSrc || item.thumbnail || '';
      const body = item.kind === 'image'
        ? (imageSource ? `<button class="shelf-inspector-image-button" type="button" data-shelf-action="preview" data-preview-item="${esc(item.id)}" data-preview-shelf="1"><img class="shelf-inspector-image" src="${esc(imageSource)}" alt="${esc(name.title)}"></button>` : '<p class="shelf-inspector-body">图片预览不可用</p>')
        : `<div class="shelf-inspector-body">${highlight(itemText(item, view) || '暂无可显示的正文', state.query, false)}</div>`;
      const childHtml = (view.ocrChildren || []).map((child) => {
        const matched = child.id === matchedChild?.id;
        const text = child.text || child.title || '';
        return `<section class="shelf-ocr-detail ${matched ? 'is-match' : ''}" data-ocr-child="${esc(child.id)}">
          <header><span>${esc(SOURCE_LABELS[child.sourceType] || '识别文字')}</span><b>${esc(child.title || '识别结果')}</b>
          ${matched ? '<mark class="shelf-match-label">搜索命中</mark>' : ''}</header>
          <div>${highlight(text, state.query, matched && !text.toLocaleLowerCase().includes(state.query.toLocaleLowerCase()))}</div>
          <footer><button type="button" data-shelf-action="copy" data-copy="${esc(child.id)}" data-copy-shelf="1">复制</button>
          <button type="button" data-shelf-action="preview-ocr" data-preview-item="${esc(child.id)}" data-preview-ocr="${esc(item.id)}">详情</button></footer>
        </section>`;
      }).join('');
      const filePath = item.filePath ? `<p class="shelf-inspector-path">${esc(item.filePath)}</p>` : '';
      return `<header class="shelf-inspector-meta"><span class="shelf-row-kind ${esc(item.kind)}">${esc(KIND_LABELS[item.kind] || '内容')}</span>
        <h3 tabindex="-1" class="shelf-inspector-title">${esc(name.title)}</h3><p>${esc(source)} <time>${esc(formatDate(item.createdAt))}</time></p></header>
        <nav class="shelf-inspector-actions" aria-label="内容操作">${actions.join('')}</nav>
        ${matchedChild ? '<p class="shelf-search-hit" role="status">识别文字中找到匹配内容。</p>' : ''}
        <div class="shelf-inspector-content">${body}${filePath}${childHtml ? `<section class="shelf-ocr-group"><h4>识别与派生文字</h4>${childHtml}</section>` : ''}</div>`;
    };
    const renderInspector = () => {
      inspector.innerHTML = inspectorMarkup();
      renderHistory();
      if (state.drawer === 'inspector') root.dataset.inspectorOpen = 'true';
    };
    const render = () => {
      const visible = filteredRows();
      const hasVisibleSelection = visible.some((row) => row.item.id === state.selectedId);
      if (visible.length && !hasVisibleSelection && (state.selectedId || state.layout === 'wide' || state.query.trim())) {
        state.selectedId = visible[0].item.id;
      } else if (!visible.length && state.selectedId && !rowFor(state.selectedId)) {
        state.selectedId = '';
      }
      renderFilters();
      renderList();
      renderInspector();
      renderTimeline();
      visibleInspector();
    };
    const setSelectionMode = (enabled) => {
      state.selectMode = enabled;
      if (!enabled) state.selectedIds.clear();
      render();
      if (!enabled) root.querySelector('#shelf-select-toggle')?.focus();
    };
    const openInspector = (id, focus = true) => {
      if (!rowFor(id)) return;
      state.selectedId = id;
      state.focusId = id;
      setDrawer('inspector', false);
      render();
      if (state.layout !== 'wide') setDrawer('inspector', false);
      if (focus) requestAnimationFrame(focusInspector);
    };

    root.addEventListener('click', (event) => {
      const target = event.target.closest('button, input, [data-item-id]');
      if (!target) return;
      if (target.matches('[data-shelf-filter]')) {
        state.filter = target.dataset.shelfFilter;
        list.scrollTop = 0;
        render();
        return;
      }
      if (target.matches('[data-batch-action]')) {
        const ids = [...state.selectedIds];
        const action = target.dataset.batchAction;
        Promise.resolve(fire(action, '', { itemIds: ids })).then((ok) => {
          if (ok === true) setSelectionMode(false);
        });
        return;
      }
      if (target.matches('[data-shelf-action]')) {
        const action = target.dataset.shelfAction;
        const id = target.dataset.copy || target.dataset.previewItem || target.dataset.pasteItem ||
          target.dataset.editImage || target.dataset.ocr || target.dataset.open || target.dataset.remove;
        fire(action, id, {
          previewOcr: target.dataset.previewOcr || '',
          copyShelf: target.dataset.copyShelf || '',
          executionId: target.dataset.retryExecution || ''
        });
        return;
      }
      if (target.matches('#shelf-select-toggle')) {
        setSelectionMode(!state.selectMode);
        return;
      }
      if (target.matches('#shelf-select-exit')) {
        setSelectionMode(false);
        return;
      }
      if (target.matches('#shelf-task-toggle')) {
        setDrawer(state.drawer === 'tasks' ? '' : 'tasks');
        return;
      }
      if (target.matches('[data-inspector-close]')) {
        setDrawer('', true);
        return;
      }
      if (target.matches('.shelf-backdrop')) {
        setDrawer('', true);
        return;
      }
      const row = target.closest('[data-item-id]');
      if (row && !target.matches('button, input')) {
        const id = row.dataset.itemId;
        if (state.selectMode) {
          state.selectedIds.has(id) ? state.selectedIds.delete(id) : state.selectedIds.add(id);
          render();
          focusRow(id);
        } else {
          state.selectedId = id;
          state.focusId = id;
          render();
          setDrawer('inspector', false);
        }
      }
    });
    root.addEventListener('change', (event) => {
      const target = event.target;
      if (target.matches('[data-select-item]')) {
        const id = target.dataset.selectItem;
        target.checked ? state.selectedIds.add(id) : state.selectedIds.delete(id);
        renderFilters();
        renderList();
        renderInspector();
        return;
      }
      if (target.matches('#shelf-sort')) {
        state.sort = target.value;
        list.scrollTop = 0;
        render();
      }
      if (target.matches('#shelf-density')) {
        state.density = target.value;
        list.scrollTop = 0;
        render();
      }
    });
    root.addEventListener('input', (event) => {
      if (!event.target.matches('#shelf-search')) return;
      state.query = event.target.value;
      list.scrollTop = 0;
      render();
      callbacks.onSearchChange?.(state.query);
    });
    list.addEventListener('scroll', () => {
      if (currentRows().length <= 80 || state.renderQueued) return;
      state.renderQueued = true;
      requestAnimationFrame(() => { state.renderQueued = false; renderList(); });
    }, { passive: true });
    root.addEventListener('keydown', (event) => {
      const row = event.target.closest?.('[data-item-id]');
      if (event.key === 'Escape') {
        if (state.drawer) {
          event.preventDefault();
          event.stopPropagation();
          setDrawer('', true);
        } else if (state.selectMode) {
          event.preventDefault();
          event.stopPropagation();
          setSelectionMode(false);
        }
        return;
      }
      const controlTarget = event.target.matches?.('button, input, select, textarea, [contenteditable="true"]');
      if (row && !controlTarget && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
        const rows = filteredRows();
        const index = rows.findIndex((entry) => entry.item.id === row.dataset.itemId);
        const nextIndex = Math.max(0, Math.min(rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)));
        const next = rows[nextIndex];
        if (next) {
          event.preventDefault();
          state.selectedId = next.item.id;
          state.focusId = next.item.id;
          if (rows.length > 80) {
            const rowHeight = state.density === 'compact' ? 76 : 92;
            list.scrollTop = Math.max(0, nextIndex * rowHeight - rowHeight * 2);
          }
          renderList();
          renderInspector();
          renderFilters();
          requestAnimationFrame(() => focusRow(next.item.id));
        }
        return;
      }
      if (row && !controlTarget && event.key === 'Enter') {
        event.preventDefault();
        openInspector(row.dataset.itemId, true);
        return;
      }
      const isCopy = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'c';
      if (!isCopy || event.isComposing || event.keyCode === 229 || event.target.matches('input, textarea, select, [contenteditable="true"]')) return;
      if (window.getSelection?.()?.toString()) return;
      const ids = state.selectMode && state.selectedIds.size ? [...state.selectedIds] : state.selectedId ? [state.selectedId] : [];
      if (!ids.length) return;
      event.preventDefault();
      fire(state.selectMode ? 'batch-copy' : 'copy', state.selectedId, {
        itemIds: ids, copyShelf: rowFor(state.selectedId)?.item.kind === 'text' || rowFor(state.selectedId)?.item.kind === 'link' ? '1' : ''
      });
    });

    const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect?.width || root.clientWidth;
      const next = width >= 980 ? 'wide' : width >= 760 ? 'mid' : 'narrow';
      if (next === state.layout) return;
      state.layout = next;
      root.dataset.layout = next;
      if (next === 'wide' || (next === 'mid' && state.drawer === 'tasks')) state.drawer = '';
      visibleInspector();
    }) : null;
    resizeObserver?.observe(root);
    const initialWidth = root.getBoundingClientRect().width;
    state.layout = initialWidth >= 980 ? 'wide' : initialWidth >= 760 ? 'mid' : 'narrow';
    root.dataset.layout = state.layout;
    visibleInspector();

    return {
      render(model) {
        const taskId = model.task?.id || '';
        if (taskId !== state.taskId) {
          state.taskId = taskId;
          state.selectedIds.clear();
          state.selectMode = false;
          state.selectedId = '';
          state.focusId = '';
          state.drawerReturnId = '';
          state.drawer = '';
        }
        state.model = model;
        const valid = new Set(currentRows().map((row) => row.item.id));
        state.selectedIds = new Set([...state.selectedIds].filter((id) => valid.has(id)));
        if (state.selectedId && !valid.has(state.selectedId)) state.selectedId = '';
        const focusedId = document.activeElement?.closest?.('[data-item-id]')?.dataset.itemId;
        if (focusedId && valid.has(focusedId)) state.focusId = focusedId;
        render();
      },
      setPinyinMatches(ids) {
        state.pinyinIds = new Set(ids || []);
        list.scrollTop = 0;
        renderList();
        renderInspector();
        renderFilters();
      },
      openInspector,
      closeDrawer: () => setDrawer('', true),
      exitSelection: () => setSelectionMode(false),
      getSelectedIds: () => [...state.selectedIds]
    };
  }

  window.SuiraShelfView = { mount };
})();
