(() => {
  'use strict';

  const kindOf = item => item.meta?.noteId ? 'note' : item.meta?.workspace === 'markdown' ? 'markdown' : item.kind;
  const KIND_LABELS = { note: '速记', markdown: '文档', text: '文字', image: '截图', link: '链接', files: '文件' };
  const SOURCE_LABELS = {
    screenshot: '区域截图', clipboard: '剪贴板', ocr: 'WinRT 离线识字', user: '手动收入',
    shelf: '任务收录'
  };
  const TYPE_ORDER = { text: 0, image: 1, link: 2, files: 3 };
  const VIRTUALIZE_OVER = 80;

  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'
  })[char]);

  const itemName = (item, view) => {
    const title = view?.title || item.title || item.filePath || '未命名内容';
    if (item.kind === 'files' && window.SuiraFileName) {
      const description = window.SuiraFileName.describeFileItem(item, 44, title);
      return { title: description.display, full: description.full };
    }
    return { title, full: title };
  };

  const cleanBodyText = (item, view) => String(view?.text || view?.bodyText || item.text || item.filePath || '');
  const rawBodyText = (item) => String(item.text || item.filePath || '');
  const hasDistinctClean = (item, view) => {
    if (item.kind !== 'text') return false;
    const clean = cleanBodyText(item, view).trim();
    const raw = rawBodyText(item).trim();
    return Boolean(clean && raw && clean !== raw);
  };

  const formatDate = (value) => {
    if (!value) return '';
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
    const scrollHost = root.querySelector('#detail-scroll') || list;

    const state = {
      model: { task: null, rows: [] },
      filter: 'all',
      query: '',
      sort: 'order',
      selectMode: false,
      selectedIds: new Set(),
      selectedId: '',
      expandedPosts: new Set(),
      rawModeIds: new Set(),
      pinyinIds: new Set(),
      rowHeights: new Map(),
      lastListWidth: 0,
      focusId: '',
      taskId: '',
      renderQueued: false
    };

    const rowHeightKey = (row) => {
      const item = row.item;
      const view = row.view || {};
      const layout = [state.expandedPosts.has(item.id)||!!state.query.trim(),row.photos?.length||0].join(':');
      const rawMode = state.rawModeIds.has(item.id) ? 1 : 0;
      const ocr = view.ocrChildren || [];
      const ocrSig = ocr.reduce((sum, child) => {
        const s = String(child.text || '');
        return sum + s.length * 31 + (s.match(/\n/g) || []).length;
      }, 0);
      const bodyText = (item.caption||"") + (rawMode ? rawBodyText(item) : cleanBodyText(item, view));
      const bodyLines = (bodyText.match(/\n/g) || []).length;
      return layout+'|'+`${item.kind}|${rawMode}|${state.selectMode ? 1 : 0}|${bodyText.length}:${bodyLines}|${ocr.length}:${ocrSig}|${String(view.title || item.title || '').length}`;
    };

    const estimateRowHeight = (row) => {
      const sig = rowHeightKey(row);
      const cached = state.rowHeights.get(row.item.id);
      if (cached && cached.sig === sig && cached.height > 24) return cached.height;
      if(row.item.meta?.collectionPost&&!state.expandedPosts.has(row.item.id)&&!state.query.trim()){
        return 170+(row.photos?.length===1?180:row.photos?.length?110:0)+(row.item.caption?38:0);
      }
      const charsPerLine = Math.max(20, Math.floor(((state.lastListWidth || list?.clientWidth || 680) - 24) / 14));
      if (row.item.kind === 'image') {
        const ocrLines = (row.view?.ocrChildren || []).reduce((sum, child) => {
          const lines = String(child.text || '').split('\n');
          return sum + lines.reduce((acc, line) => acc + Math.max(1, Math.ceil(line.length / Math.max(18, charsPerLine - 10))), 0);
        }, 0);
        const captionLines = row.item.caption?.split('\n').reduce((n,line) => n + Math.max(1,Math.ceil(line.length / charsPerLine)),0) || 0;
        return Math.max(150, 128 + (ocrLines + captionLines) * 22);
      }
      const text = state.rawModeIds.has(row.item.id) ? rawBodyText(row.item) : cleanBodyText(row.item, row.view);
      const wrappedLines = text.split('\n').reduce((acc, line) => acc + Math.max(1, Math.ceil(line.length / charsPerLine)), 0);
      return Math.min(1200, 88 + wrappedLines * 23 + (row.photos?.length===1?180:Math.ceil((row.photos?.length||0)/2)*110) + (row.item.caption?38:0));
    };

    const findOffsetIndex = (offsets, target) => {
      let lo = 0;
      let hi = offsets.length - 2;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (offsets[mid] <= target) lo = mid;
        else hi = mid - 1;
      }
      return Math.max(0, Math.min(offsets.length - 2, lo));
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
      return [
        item.title, item.caption, view.title, view.text, view.bodyText, item.text, item.filePath, item.meta?.collectionAuthor, item.meta?.collectionUrl,
        ...(view.ocrChildren || []).flatMap((child) => [child.title, child.text])
      ].filter(Boolean).join('\n').toLocaleLowerCase();
    };

    const hasPictures = row => row.photos?.some(photo => !photo.missing);
    const filteredRows = () => {
      const query = state.query.trim().toLocaleLowerCase();
      const rows = currentRows().filter((row) => {
        const kindMatch = state.filter === 'all' || kindOf(row.item) === state.filter || (state.filter === 'image' && hasPictures(row));
        const textMatch = !query || rowSearchText(row).includes(query) || rowMatchesPinyin(row);
        return kindMatch && textMatch;
      });
      if (state.sort === 'newest') rows.sort((a, b) => Number(b.item.createdAt || 0) - Number(a.item.createdAt || 0));
      if (state.sort === 'kind') rows.sort((a, b) => (TYPE_ORDER[a.item.kind] ?? 9) - (TYPE_ORDER[b.item.kind] ?? 9));
      return rows;
    };

    const fire = (type, id, meta = {}) => callbacks.onAction?.(type, id, meta);

    const focusRow = (id) => {
      if (!id || !list) return;
      const row = list.querySelector(`[data-item-id="${CSS.escape(id)}"]`);
      if (!row && offsets) return jump(displayed.findIndex(entry=>entry.item.id===id));
      if (row) {
        row.focus({ preventScroll: true });
        row.scrollIntoView({ block: 'nearest' });
      }
    };

    const updateFooterSummary = (rows) => {
      const countEl = root.querySelector('#task-content-count');
      if (!countEl) return;
      const total = currentRows().length;
      const chars = currentRows().reduce((acc, row) => {
        if (row.item.kind === 'text' || row.item.kind === 'link') {
          return acc + cleanBodyText(row.item, row.view).trim().length;
        }
        return acc + (row.item.caption?.length || 0) + (row.view?.ocrChildren || []).reduce((sum, child) => sum + String(child.text || '').trim().length, 0);
      }, 0);
      const shownSuffix = rows.length !== total ? `（当前显示 ${rows.length} 项）` : '';
      const charPart = chars > 0 ? ` · 约 ${chars} 字` : '';
      countEl.title = countEl.textContent = `共 ${total} 项${shownSuffix}${charPart} · 本地加密保存`;
    };

    const renderFilters = () => {
      const rows = currentRows();
      const counts = { all: rows.length, note: 0, markdown: 0, text: 0, image: 0, link: 0, files: 0 };
      for (const row of rows) {
        const kind = kindOf(row.item);
        if (Object.hasOwn(counts, kind)) counts[kind] += 1;
        if (kind !== 'image' && hasPictures(row)) counts.image += 1;
      }
      root.querySelectorAll('[data-shelf-filter]').forEach((button) => {
        const key = button.dataset.shelfFilter;
        const label = key === 'all' ? '全部' : (key === 'image' ? '图片' : (KIND_LABELS[key] || key));
        const active = state.filter === key;
        if (key === 'image') button.title = '包含截图和配图的内容，按条目计数';
        if (key === 'note' || key === 'markdown') button.hidden = !active && !counts[key];
        button.setAttribute('aria-pressed', String(active));
        button.classList.toggle('is-active', active);
        const num = button.querySelector('.num');
        if (num) num.textContent = String(counts[key] ?? 0);
        else button.innerHTML = `${label} <span class="num">${counts[key] ?? 0}</span>`;
      });
    };

    const renderBatchBar = () => {
      const bar = root.querySelector('#shelf-batch-bar');
      const toggle = root.querySelector('#shelf-select-toggle');
      if (toggle) {
        toggle.setAttribute('aria-pressed', String(state.selectMode));
        toggle.textContent = state.selectMode ? '完成多选' : '多选';
      }
      if (!bar) return;
      const count = state.selectedIds.size;
      bar.hidden = !state.selectMode;
      const countEl = root.querySelector('#shelf-selected-count');
      if (countEl) countEl.textContent = `已选 ${count} 项`;
      bar.querySelectorAll('[data-batch-action]').forEach((button) => { button.disabled = !count; });
    };

    const sourceLabelFor = item => {
      if (kindOf(item) === 'note') return '速记 · 编辑后同步更新';
      if (kindOf(item) === 'markdown') return 'Markdown 文档';
      if (item.meta?.collectionUrl) {
        const {collectionDate: date, collectionAuthor: author} = item.meta;
        const published = /^\d{4}-\d\d-\d\dT/.test(date) && Number.isFinite(Date.parse(date)) ?
          new Date(date).toLocaleDateString('zh-CN') : date;
        return [author !== itemName(item,item.shelfView).title && author, published, item.source?.appName || '网页'].filter(Boolean).join(' · ');
      }
      if(item.source?.type==='selection')return item.source.appName||'选区';
      const base = item.source?.type === 'derived' ? '' : SOURCE_LABELS[item.source?.type] || item.source?.app || '本地收集';
      if (item.kind === 'files' && item.filePath) return item.filePath;
      return base ? `来源：${base}` : '';
    };

    const entryActionsHtml = item => {
      const ocrBusy = Boolean(state.model.ocrBusy?.has?.(item.id));
      const eid = esc(item.id);
      if (kindOf(item) === 'note' || kindOf(item) === 'markdown') {
        return `<button type="button" class="is-main" data-row-action="write">${kindOf(item) === 'note' ? '编辑速记' : '继续写'}</button>
          <button type="button" data-row-action="copy">复制</button>
          <button type="button" class="is-danger" data-row-action="remove">移出</button>`;
      }
      if (item.kind === 'image') {
        return `<button type="button" class="is-main" data-row-action="copy" data-copy="${eid}">复制图片</button>
          <button type="button" data-row-action="pin">贴到桌面</button>
          <button type="button" data-row-action="ocr"${ocrBusy ? ' disabled' : ''}>${ocrBusy ? '识别中…' : '提取文字'}</button>
          <button type="button" data-row-action="edit">编辑</button>
          <button type="button" data-row-action="preview" data-preview-item="${eid}">预览</button>
          <button type="button" class="is-danger" data-row-action="remove" data-remove="${eid}">移出</button>`;
      }
      if (item.kind === 'link') {
        return `<button type="button" class="is-main" data-row-action="open">打开链接</button>
          <button type="button" data-row-action="copy" data-copy="${eid}" data-copy-shelf="1">复制</button>
          <button type="button" data-row-action="preview" data-preview-item="${eid}">预览</button>
          <button type="button" class="is-danger" data-row-action="remove" data-remove="${eid}">移出</button>`;
      }
      if (item.kind === 'files') {
        return `<button type="button" class="is-main" data-row-action="open">打开文件</button>
          <button type="button" data-row-action="copy" data-copy="${eid}">复制路径</button>
          <button type="button" data-row-action="preview" data-preview-item="${eid}">预览</button>
          <button type="button" class="is-danger" data-row-action="remove" data-remove="${eid}">移出</button>`;
      }
      return `<button type="button" class="is-main" data-row-action="copy" data-copy="${eid}" data-copy-shelf="1">复制</button>
        <button type="button" data-row-action="preview" data-preview-item="${eid}">预览</button>
        <button type="button" class="is-danger" data-row-action="remove" data-remove="${eid}">移出</button>`;
    };

    const entryIcons = {
      note: 'M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6 M9 15l1-4 8-8a1.5 1.5 0 0 1 2 2l-8 9z M16 5l2 2',
      markdown: 'M14 3H5v18h14V8z M14 3v5h5 M8 16v-5l2.5 3 2.5-3v5 M16 11v5',
      link: 'M10 14l4-4 M9 8l3-3a5 5 0 0 1 7 7l-3 3 M15 16l-3 3a5 5 0 0 1-7-7l3-3',
      files: 'M3 6h7l2 2h9v11H3z',
      text: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z M14 3v5h5 M8.5 12h7 M8.5 16h4.5'
    };
    const rowElement = (row) => {
      const item = row.item;
      const view = row.view || {};
      const url = item.meta?.collectionUrl;
      const urlBody = item.meta?.collectionPost && url && item.text?.trim() === url;
      const linkOnly = urlBody && !item.meta.collectionPhotos?.length;
      const name = itemName(item, view);
      if (linkOnly) name.title = name.title.replace(/^\(\d+\)\s*/, '');
      const checked = state.selectedIds.has(item.id);
      const selected = state.selectedId === item.id;
      const query = state.query.trim();
      const positioned = Array.isArray(item.meta?.collectionOffsets)&&item.meta.collectionOffsets.length===row.photos?.length;
      const showSwitch = !positioned&&hasDistinctClean(item, view);
      const viewingRaw = showSwitch && state.rawModeIds.has(item.id);

      const el = document.createElement('article');
      el.className = `entry shelf-row${selected ? ' is-selected' : ''}`;
      el.dataset.itemId = item.id;
      el.setAttribute('role', 'listitem');
      el.tabIndex = (state.focusId || state.selectedId) === item.id ? 0 : -1;

      let bodyText = viewingRaw ? rawBodyText(item) : cleanBodyText(item, view);
      const kind = kindOf(item);
      if (positioned) bodyText=rawBodyText(item);
      if (urlBody) bodyText = '';
      if (kind === 'markdown' && bodyText.split('\n')[0].trim() === '# ' + name.title) {
        bodyText = bodyText.slice(bodyText.indexOf(name.title) + name.title.length).trimStart();
      }
      if ((kind === 'note' || kind === 'markdown') && bodyText.split('\n')[0] === name.title) {
        bodyText = bodyText.slice(name.title.length).trimStart();
      }
      const dimBadge = item.meta?.width && item.meta?.height
        ? `${item.meta.width}×${item.meta.height}`
        : (item.kind === 'image' ? 'PNG' : '');

      let contentHtml = '', visual = '', foldTop = '';
      if (item.kind === 'image') {
        const thumbSrc = row.imageSrc || item.thumbnail || '';
        const ocrChildren = view.ocrChildren || [];
        visual = thumbSrc
          ? `<button type="button" class="entry-thumb-btn" data-row-action="preview" aria-label="纯图预览 ${esc(name.title)}"><img src="${esc(thumbSrc)}" alt="${esc(name.title)}" loading="lazy">${dimBadge ? `<span class="entry-thumb-badge">${esc(dimBadge)}</span>` : ''}</button>`
          : `<button type="button" class="entry-thumb-btn" data-row-action="preview" aria-label="预览图片"><span class="entry-thumb-badge">图片</span></button>`;
        const extraOcr = ocrChildren.length > 0
          ? `<div class="entry-ocr-list">${ocrChildren.map((child) => {
              const matched = query && String(child.text || '').toLocaleLowerCase().includes(query.toLocaleLowerCase());
              return `<div class="entry-ocr-block${matched ? ' is-match' : ''}">
                <header><b>${esc(child.title || '识别文字')}</b><span><button type="button" data-ocr-copy="${esc(child.id)}">复制</button> <button type="button" data-preview-ocr="${esc(item.id)}" data-ocr-id="${esc(child.id)}">全文</button></span></header>
                <p>${highlight(child.text || '', query, false)}</p>
              </div>`;
            }).join('')}</div>`
          : '';
        contentHtml = (item.caption ? '<p class="entry-text entry-caption">' + highlight(item.caption, query, false) + '</p>' : '') + extraOcr;
      } else {
        visual = `<span class="entry-icon ${esc(kind)}" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="${entryIcons[kind] || entryIcons.text}"/></svg>
        </span>`;
        if (linkOnly && /^https?:\/\//i.test(url)) {
          contentHtml = `<p class="post-link-only">仅保存了网址 <button type="button" data-collection-url="${esc(url)}">打开原帖</button></p>`;
        }
        const photos=row.photos||[];
        const isPost=item.meta?.collectionPost&&!linkOnly;
        const foldable=!query&&(isPost ? bodyText.length>150||bodyText.split('\n').length>4||photos.length>3||
          positioned&&item.meta.collectionOffsets.some(n=>n<bodyText.length) : bodyText.length>600||bodyText.split('\n').length>12);
        const collapsed=foldable&&!state.expandedPosts.has(item.id);
        if(foldable&&!collapsed)foldTop='<button type="button" data-fold aria-expanded="true">收起全文</button>';
        const paragraph=str=>str?'<p class="entry-text">'+highlight(str,query,false)+'</p>':'';
        const gallery=(start,end,compact=false)=>{
          if(start===end)return '';
          return '<div class="post-photos'+(compact?' compact':foldable&&!collapsed||positioned&&query?' reading':'')+'">'+photos.slice(start,end).map((photo,j)=>{
            const i=start+j;
            if(photo.missing)return '<small>配图已移除</small>';
            return '<button type="button" data-photo="'+esc(photo.id)+'" aria-label="查看配图 '+(i+1)+'"><img loading="lazy" alt="配图 '+(i+1)+'" src="'+esc(!collapsed&&photo.full||photo.src)+'"></button>';
          }).join('')+'</div>';
        };
        if(collapsed){
          const excerpt=bodyText.replace(/\s+/g,' ').trim();
          contentHtml+=paragraph(excerpt.length>118?excerpt.slice(0,118).replace(/[\uD800-\uDBFF]$/,'')+'…':excerpt);
          contentHtml+=gallery(0,Math.min(4,photos.length),photos.length>1);
        }else if(positioned&&photos.length){
          let cursor=0;
          for(let i=0;i<photos.length;){
            const at=item.meta.collectionOffsets[i];
            const start=i++;
            while(i<photos.length&&item.meta.collectionOffsets[i]===at)i++;
            contentHtml+=paragraph(bodyText.slice(cursor,at).trim())+gallery(start,i);
            cursor=at;
          }
          contentHtml+=paragraph(bodyText.slice(cursor).trim());
        }else contentHtml+=paragraph(bodyText)+gallery(0,photos.length);
        if(isPost||foldable){
          const count=item.meta?.collectionMissing?.length;
          contentHtml+='<div class="post-tools">'+(foldable?'<button type="button" data-fold aria-expanded="'+!collapsed+'">'+
            (collapsed?'展开全文'+(photos.length?' · '+photos.length+' 张图':''):'收起全文')+'</button>':'')+
            (count?'<small>'+count+' 张配图未收进</small>':'')+
            (isPost&&/^https?:\/\//i.test(url)?'<button type="button" data-collection-url="'+esc(url)+'">查看原文 ↗</button>':'')+'</div>';
        }
      }
      if(item.caption&&item.kind!=='image')contentHtml+='<p class="entry-text task-caption">'+highlight(item.caption,query,false)+'</p>';
      const verSwitchHtml = showSwitch
        ? `<div class="ver-switch" role="group" aria-label="正文版本">
            <button type="button" class="${viewingRaw ? '' : 'is-active'}" data-ver="clean" aria-pressed="${String(!viewingRaw)}">正文</button>
            <button type="button" class="${viewingRaw ? 'is-active' : ''}" data-ver="raw" aria-pressed="${String(viewingRaw)}">原文</button>
          </div>`
        : '';

      const checkHtml = state.selectMode
        ? `<input class="shelf-row-check" type="checkbox" aria-label="选择 ${esc(name.title)}"${checked ? ' checked' : ''}>`
        : '';

      el.innerHTML = `${checkHtml}${visual}
        <div class="entry-body">
          <div class="entry-head">
            <div class="entry-meta">
              <span class="entry-kind ${esc(kindOf(item))}">${esc(item.meta?.collectionPost&&!linkOnly?'帖子':KIND_LABELS[kindOf(item)] || '内容')}</span>
              <b title="${esc(name.full)}">${highlight(name.title, query, false)}</b>
              <time>${esc(formatDate(item.createdAt))}</time>
            </div>
            ${foldTop}${verSwitchHtml}
          </div>
          ${contentHtml}
          <div class="entry-foot">
            <span class="entry-source" title="${esc(sourceLabelFor(item))}">${esc(sourceLabelFor(item))}</span>
            <div class="entry-ops">${!item.meta?.noteId&&!item.meta?.workspace?'<button type="button" data-task-note>'+(item.caption?'编辑备注':'备注')+'</button>':''}${!item.meta?.collectionPost&&/^https?:\/\//i.test(item.meta?.collectionUrl||'')?'<button type="button" data-collection-url="'+esc(item.meta.collectionUrl)+'">查看原文</button>':''}${entryActionsHtml(item)}</div>
          </div>
        </div>`;

      return el;
    };

    const outline = root.querySelector('#task-outline');
    const indexList = root.querySelector('#outline-list');
    const toggle = root.querySelector('#outline-toggle');
    const gallery = root.querySelector('#gallery-list');
    const topButton = root.querySelector('#reader-top');
    const endButton = root.querySelector('#reader-end');
    let displayed = [], offsets, heights, measuredWidth, activeIndex = -1, mountedRange = '';
    const closeIndex = () => {
      outline.classList.remove('is-open');
      toggle.setAttribute('aria-expanded','false');
    };
    toggle.addEventListener('click', () => {
      const open = outline.classList.toggle('is-open');
      toggle.setAttribute('aria-expanded',String(open));
      if (open) indexList.children[Math.max(activeIndex,0)]?.focus();
    });
    root.addEventListener('focusin', event => {
      if (!event.target.closest('#task-outline,#outline-toggle')) closeIndex();
    });
    root.addEventListener('pointerdown', event => {
      if (!event.target.closest('#task-outline,#outline-toggle')) closeIndex();
    });
    root.addEventListener('keydown', event => {
      if (event.key === 'Escape' && outline.classList.contains('is-open')) {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeIndex();
        toggle.focus();
      }
    },true);
    const renderSides = rows => {
      const pics = [];
      activeIndex = -1;
      root.querySelector('#outline-count').textContent = rows.length + ' 项';
      indexList.innerHTML = rows.map(({item,view,photos,imageSrc},i) => {
        const title = itemName(item,view).full;
        const snippet = (item.caption || (item.kind === 'image' ? '' : cleanBodyText(item,view))).slice(0,90).replace(/\s+/g,' ').trim();
        const label = snippet && (item.meta?.collectionAuthor === title || ['识别文字','屏幕截图','提取文字','剪贴板图片'].includes(title)) ? snippet : title;
        if (item.kind === 'image' && (item.thumbnail || imageSrc)) pics.push({id:item.id,src:item.thumbnail||imageSrc,title:label});
        for (const p of photos || []) if (!p.missing && p.src) pics.push({id:p.id,src:p.src,title:label});
        return '<button type="button" data-jump="'+i+'" title="'+esc(label)+'"><small>'+(i+1)+'</small><span>'+esc(label)+'</span></button>';
      }).join('');
      toggle.disabled = !rows.length;
      if (!rows.length) closeIndex();
      root.querySelector('#task-gallery').hidden = !pics.length;
      root.querySelector('#gallery-count').textContent = pics.length + ' 张';
      gallery.replaceChildren();
      let next = 0;
      const more = () => {
        gallery.querySelector('.gallery-more')?.remove();
        const batch = pics.slice(next,next+48);
        gallery.insertAdjacentHTML('beforeend',batch.map(p => '<button type="button" data-preview-id="'+esc(p.id)+'" title="'+esc(p.title)+'"><img loading="lazy" decoding="async" src="'+esc(p.src)+'" alt="查看图片 '+(++next)+' · '+esc(p.title)+'"></button>').join(''));
        if(next<pics.length) gallery.insertAdjacentHTML('beforeend','<button type="button" class="gallery-more">更多图片</button>');
      };
      more();
      gallery.onclick = event => {
        if(event.target.closest('.gallery-more')) return more();
        const button = event.target.closest('[data-preview-id]');
        if(button) fire('photo',button.dataset.previewId);
      };
    };
    const syncPosition = () => {
      const bottom = scrollHost.scrollHeight - scrollHost.clientHeight - scrollHost.scrollTop < 2;
      topButton.disabled = scrollHost.scrollTop < 2;
      endButton.disabled = bottom;
      if (!displayed.length) return;
      const top = scrollHost.getBoundingClientRect().top;
      const first = [...list.querySelectorAll('.shelf-row')].find(el => el.getBoundingClientRect().bottom > top+16);
      if (!first) return;
      const i = bottom && !topButton.disabled ? displayed.length-1 : Number(first.dataset.position);
      if (i === activeIndex) return;
      indexList.children[activeIndex]?.removeAttribute('aria-current');
      activeIndex = i;
      const btn = indexList.children[i];
      if (!btn) return;
      btn.setAttribute('aria-current','location');
      if (!indexList.matches(':hover,:focus-within') && indexList.clientHeight) {
        const y = btn.getBoundingClientRect().top - indexList.getBoundingClientRect().top;
        if (y<0 || y+btn.offsetHeight>indexList.clientHeight) indexList.scrollTop += y-indexList.clientHeight/2;
      }
    };
    const jump = i => {
      const row = displayed[i];
      if (!row) return;
      closeIndex();
      if (offsets) {
        let y = list.offsetTop;
        for (let j=0;j<i;j++) y+=heights[j];
        scrollHost.scrollTop = y;
        renderList(true);
      }
      const el = list.querySelector('[data-position="'+i+'"]');
      if (!el) return;
      el.scrollIntoView({block:'start'});
      el.focus({preventScroll:true});
      syncPosition();
    };
    indexList.addEventListener('click', event => {
      const button = event.target.closest('[data-jump]');
      if (button) jump(Number(button.dataset.jump));
    });
    topButton.addEventListener('click', () => {scrollHost.scrollTop=0;});
    endButton.addEventListener('click', () => {scrollHost.scrollTop=scrollHost.scrollHeight;});

    const renderList = (scrollOnly = false) => {
      if (!list) return;
      if (!scrollOnly) {
        displayed = filteredRows();
        heights = offsets = null;
        mountedRange = '';
        if (state.sideModel !== state.model || state.sideRows?.length !== displayed.length ||
            displayed.some((row,i)=>row!==state.sideRows[i])) {
          state.sideModel = state.model;
          state.sideRows = displayed;
          renderSides(displayed);
        }
        updateFooterSummary(displayed);
      }
      const rows = displayed;
      if (scrollOnly && rows.length <= VIRTUALIZE_OVER) return syncPosition();
      if (!rows.some((row) => row.item.id === state.focusId)) state.focusId = rows[0]?.item.id || '';
      if (state.selectedId && !rows.some((row) => row.item.id === state.selectedId)) state.selectedId = '';
      if (!rows.length) {
        topButton.disabled = endButton.disabled = true;
        list.classList.remove('is-virtualized');
        const hasAny = currentRows().length > 0;
        list.innerHTML = hasAny
          ? '<div class="shelf-list-empty"><b>没有匹配的内容</b><span>试试更换关键词，或切回「全部」查看此任务中的所有条目。</span></div>'
          : '<div class="shelf-list-empty"><b>这个任务还是空的</b><span>点右上角「＋ 收入剪贴板」，或截图后从随手面板直接收入此任务。</span></div>';
        return;
      }

      const virtualize = rows.length > VIRTUALIZE_OVER;
      list.classList.toggle('is-virtualized', virtualize);
      const currentWidth = Math.round(list.clientWidth || 0);
      if (currentWidth > 0 && state.lastListWidth > 0 && currentWidth !== state.lastListWidth) {
        state.rowHeights.clear();
      }
      if (currentWidth > 0) state.lastListWidth = currentWidth;
      let start = 0;
      let end = rows.length;
      let topPad = 0;
      let bottomPad = 0;
      if (virtualize) {
        if (!heights || measuredWidth !== currentWidth) {
          heights = Float64Array.from(rows,estimateRowHeight);
          measuredWidth = currentWidth;
          offsets = new Float64Array(rows.length + 1);
        }
        for (let i = 0; i < rows.length; i += 1) {
          offsets[i + 1] = offsets[i] + heights[i];
        }
        const totalHeight = offsets[rows.length];
        const viewHeight = scrollHost.clientHeight || 560;
        const maxScroll = Math.max(0, totalHeight - viewHeight);
        const rawScroll = Math.max(0, (scrollHost.scrollTop || 0) - list.offsetTop);
        const clampedScroll = Math.min(rawScroll, maxScroll);
        const firstVisible = findOffsetIndex(offsets, clampedScroll);
        const lastVisible = findOffsetIndex(offsets, clampedScroll + viewHeight);
        start = Math.max(0, Math.min(rows.length - 1, firstVisible - 6));
        end = Math.min(rows.length, Math.max(start + 1, lastVisible + 9));
        topPad = offsets[start];
        bottomPad = Math.max(0, totalHeight - offsets[end]);
      }

      const range = start + ':' + end + ':' + currentWidth;
      if (scrollOnly && range === mountedRange) return syncPosition();
      mountedRange = range;
      const fragment = document.createDocumentFragment();
      if (virtualize && topPad > 0) {
        const top = document.createElement('div');
        top.className = 'shelf-window-spacer';
        top.style.height = `${Math.round(topPad)}px`;
        fragment.append(top);
      }
      const mounted = [];
      for (let i = start; i < end; i += 1) {
        const el = rowElement(rows[i]);
        el.dataset.position = i;
        mounted.push([rows[i], el]);
        fragment.append(el);
      }
      if (virtualize && bottomPad > 0) {
        const bottom = document.createElement('div');
        bottom.className = 'shelf-window-spacer';
        bottom.style.height = `${Math.round(bottomPad)}px`;
        fragment.append(bottom);
      }
      const atEnd = scrollOnly && scrollHost.scrollTop>0 && scrollHost.scrollHeight-scrollHost.scrollTop-scrollHost.clientHeight < 2;
      list.replaceChildren(fragment);
      if (atEnd) scrollHost.scrollTop = scrollHost.scrollHeight;
      if (virtualize) {
        for (const [row, el] of mounted) {
          const rect = el.getBoundingClientRect();
          if (rect.height > 24) {
            heights[Number(el.dataset.position)] = Math.round(rect.height);
            state.rowHeights.set(row.item.id, { sig: rowHeightKey(row), height: Math.round(rect.height) });
          }
        }
      }
      syncPosition();
    };

    const setSelectionMode = (active) => {
      state.selectMode = Boolean(active);
      if (!state.selectMode) state.selectedIds.clear();
      renderBatchBar();
      renderList();
    };

    const render = () => {
      renderFilters();
      renderBatchBar();
      renderList();
    };

    const queueVirtualRender = () => {
      if (state.renderQueued) return;
      state.renderQueued = true;
      requestAnimationFrame(() => {
        state.renderQueued = false;
        renderList(true);
      });
    };

    scrollHost?.addEventListener('scroll', queueVirtualRender, { passive: true });
    if (list && typeof ResizeObserver === 'function') {
      const listResizeObserver = new ResizeObserver((entries) => {
        const nextWidth = Math.round(entries[0]?.contentRect?.width || list.clientWidth || 0);
        if (nextWidth > 0 && state.lastListWidth > 0 && nextWidth !== state.lastListWidth) {
          state.lastListWidth = nextWidth;
          state.rowHeights.clear();
          queueVirtualRender();
        } else if (nextWidth > 0 && !state.lastListWidth) {
          state.lastListWidth = nextWidth;
        }
      });
      listResizeObserver.observe(list);
      const controlsResize = new ResizeObserver(syncPosition);
      controlsResize.observe(scrollHost);
      controlsResize.observe(list);
    }

    root.querySelectorAll('[data-shelf-filter]').forEach((button) => {
      button.addEventListener('click', () => {
        state.filter = button.dataset.shelfFilter || 'all';
        if (scrollHost) scrollHost.scrollTop = 0;
        renderFilters();
        renderList();
      });
    });

    root.querySelector('#shelf-search')?.addEventListener('input', (event) => {
      state.query = event.target.value;
      if (scrollHost) scrollHost.scrollTop = 0;
      callbacks.onSearchChange?.(state.query);
      renderList();
    });

    root.querySelector('#shelf-sort')?.addEventListener('change', (event) => {
      state.sort = event.target.value || 'order';
      if (scrollHost) scrollHost.scrollTop = 0;
      renderList();
    });

    root.querySelector('#shelf-select-toggle')?.addEventListener('click', () => {
      setSelectionMode(!state.selectMode);
    });

    root.querySelector('#shelf-select-exit')?.addEventListener('click', () => {
      setSelectionMode(false);
    });

    root.querySelectorAll('[data-batch-action]').forEach((button) => {
      button.addEventListener('click', () => {
        const ids = [...state.selectedIds];
        if (!ids.length) return;
        fire(button.dataset.batchAction, ids[0], { itemIds: ids });
      });
    });

    list?.addEventListener('focusin', (event) => {
      const rowEl = event.target.closest?.('.shelf-row[data-item-id]');
      if (rowEl) state.focusId = rowEl.dataset.itemId;
    });

    list?.addEventListener('click', (event) => {
      const rowEl = event.target.closest('.shelf-row[data-item-id]');
      if (!rowEl) return;
      const itemId = rowEl.dataset.itemId;
      state.selectedId = itemId;
      state.focusId = itemId;

      if(event.target.closest('[data-fold]')){
        const opening=!state.expandedPosts.has(itemId);
        const before=rowEl.getBoundingClientRect().top;
        if(opening)state.expandedPosts.add(itemId);
        else state.expandedPosts.delete(itemId);
        if(!opening)scrollHost.scrollTop+=before-scrollHost.getBoundingClientRect().top;
        renderList();
        const next=list.querySelector('[data-item-id="'+CSS.escape(itemId)+'"]');
        if(next){
          if(opening)scrollHost.scrollTop+=next.getBoundingClientRect().top-before;
          else next.scrollIntoView({block:'start'});
          if(event.detail===0)next.querySelector('[data-fold]')?.focus({preventScroll:true});
        }
        return;
      }
      const photo=event.target.closest('[data-photo]');
      if(photo){fire('photo',photo.dataset.photo);return;}
      if(event.target.closest('[data-task-note]')){
        window.suira.collection.control('note',{taskId:state.taskId,id:itemId});return;
      }
      const source=event.target.closest('[data-collection-url]');
      if(source){window.suira.workspace.openLink(source.dataset.collectionUrl);return;}
      const verBtn = event.target.closest('[data-ver]');
      if (verBtn) {
        if (verBtn.dataset.ver === 'raw') state.rawModeIds.add(itemId);
        else state.rawModeIds.delete(itemId);
        state.rowHeights.delete(itemId);
        renderList();
        return;
      }

      const ocrCopy = event.target.closest('[data-ocr-copy]');
      if (ocrCopy) {
        fire('copy', ocrCopy.dataset.ocrCopy, { copyShelf: '1' });
        return;
      }

      const ocrPreview = event.target.closest('[data-preview-ocr]');
      if (ocrPreview) {
        fire('preview-ocr', ocrPreview.dataset.ocrId || itemId, { previewOcr: ocrPreview.dataset.previewOcr });
        return;
      }

      const check = event.target.closest('.shelf-row-check');
      if (check) {
        if (check.checked) state.selectedIds.add(itemId);
        else state.selectedIds.delete(itemId);
        renderBatchBar();
        return;
      }

      const actionBtn = event.target.closest('[data-row-action]');
      if (actionBtn) {
        const action = actionBtn.dataset.rowAction;
        fire(action, itemId, { copyShelf: actionBtn.dataset.copyShelf || '' });
        return;
      }

      if (state.selectMode) {
        if (state.selectedIds.has(itemId)) state.selectedIds.delete(itemId);
        else state.selectedIds.add(itemId);
        renderBatchBar();
        renderList();
      }
    });

    root.addEventListener('keydown', (event) => {
      if (root.dataset.view !== 'detail') return;
      const inField = Boolean(event.target?.closest?.('input, textarea, select, [contenteditable="true"]'));
      if (event.key === 'Escape' && !inField) {
        if (state.selectMode) {
          event.preventDefault();
          setSelectionMode(false);
          return;
        }
        callbacks.onBack?.();
        return;
      }
      if (event.target.closest?.('#outline-list') && ['ArrowDown','ArrowUp'].includes(event.key)) {
        event.preventDefault();
        const target = event.key === 'ArrowDown' ? event.target.nextElementSibling : event.target.previousElementSibling;
        target?.focus();
        return;
      }
      if (inField || event.target.closest?.('button')&&['Enter',' '].includes(event.key)) return;
      const rows = filteredRows();
      if (!rows.length) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const idx = rows.findIndex((row) => row.item.id === (state.focusId || state.selectedId));
        const nextIdx = Math.max(0, Math.min(rows.length - 1, (idx < 0 ? 0 : idx) + (event.key === 'ArrowDown' ? 1 : -1)));
        const nextId = rows[nextIdx]?.item.id;
        if (nextId) {
          event.preventDefault();
          state.focusId = nextId;
          state.selectedId = nextId;
          renderList();
          focusRow(nextId);
        }
        return;
      }
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'c') {
        const selectionText = window.getSelection?.()?.toString?.() || '';
        if (selectionText) return;
        const visibleSet = new Set(rows.map((row) => row.item.id));
        const ids = state.selectMode
          ? [...state.selectedIds].filter((id) => visibleSet.has(id))
          : (state.selectedId && visibleSet.has(state.selectedId) ? [state.selectedId] : []);
        if (!ids.length) return;
        event.preventDefault();
        const row = rowFor(ids[0]);
        fire(state.selectMode ? 'batch-copy' : 'copy', ids[0], {
          itemIds: ids,
          copyShelf: row?.item.kind === 'text' || row?.item.kind === 'link' ? '1' : ''
        });
      }
    });

    return {
      render(model) {
        const taskId = model.task?.id || '';
        if (taskId !== state.taskId) {
          state.taskId = taskId;
          state.selectedIds.clear();
          state.selectMode = false;
          state.selectedId = '';
          state.focusId = '';
          closeIndex();
          indexList.scrollTop = gallery.scrollTop = 0;
          state.expandedPosts.clear();
          state.rawModeIds.clear();
          state.rowHeights.clear();
          state.pinyinIds.clear();
          state.filter = 'all';
          state.query = '';
          const searchInput = root.querySelector('#shelf-search');
          if (searchInput) searchInput.value = '';
          if (scrollHost) scrollHost.scrollTop = 0;
        }
        state.model = model;
        const valid = new Set(currentRows().map((row) => row.item.id));
        state.selectedIds = new Set([...state.selectedIds].filter((id) => valid.has(id)));
        for (const id of state.rowHeights.keys()) {
          if (!valid.has(id)) state.rowHeights.delete(id);
        }
        if (state.selectedId && !valid.has(state.selectedId)) state.selectedId = '';
        render();
      },
      setPinyinMatches(ids) {
        state.pinyinIds = new Set(ids || []);
        if (scrollHost) scrollHost.scrollTop = 0;
        renderList();
      },
      openInspector: () => {},
      closeDrawer: () => {},
      exitSelection: () => setSelectionMode(false),
      getSelectedIds: () => [...state.selectedIds]
    };
  }

  window.SuiraShelfView = { mount };
})();
