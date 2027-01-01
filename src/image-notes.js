'use strict';

(() => {
  const intents = { key: '重点', question: '疑问', todo: '待办' };
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  const percent = n => (100 * n) + '%';

  function mount(body, image, item, notify) {
    let previous = item.imageNotes || '', notes;
    try {
      notes = JSON.parse(previous || '[]');
      if (!Array.isArray(notes) || notes.length > 60 || notes.some(n => !n || typeof n.text !== 'string')) throw Error();
    } catch {
      body.append(image);
      notify('无法读取已有批注', 'error');
      return;
    }

    const root = document.createElement('section');
    root.className = 'image-notes';
    root.innerHTML = `
      <div class="in-stage">
        <div class="in-viewport">
          <div class="in-sheet">
            <div class="in-mask"><div></div></div>
            <div class="in-marks"></div>
          </div>
        </div>
        <div class="in-tools" role="group" aria-label="查看图片">
          <button class="in-minus" title="缩小" aria-label="缩小" data-icon="zoom_out"></button>
          <button class="in-fit" title="适应窗口" aria-label="适应窗口"></button>
          <button class="in-plus" title="放大" aria-label="放大" data-icon="zoom_in"></button>
          <button class="in-add" title="直接单击图片或拖动框选区域"><svg data-icon="comment"></svg>写批注</button>
        </div>
      </div>
      <aside class="in-sidebar" id="image-discussion" aria-label="图片批注">
        <header><b>批注</b><span class="in-count"></span>
          <button class="in-visibility" aria-label="显示图片标记" aria-pressed="true">
            <svg data-icon="eye"></svg><svg data-icon="eye_off"></svg>
          </button>
        </header>
        <div class="in-list"></div>
      </aside>
      <svg class="in-link" aria-hidden="true"><path/></svg>
      <div class="in-composer" hidden>
        <textarea rows="2" maxlength="500" placeholder="写下这里值得留意的地方…" aria-label="批注内容"></textarea>
        <footer>
          <button data-intent="key"><svg data-icon="key"></svg>重点</button>
          <button data-intent="question"><svg data-icon="question"></svg>疑问</button>
          <button data-intent="todo"><svg data-icon="todo"></svg>待办</button>
          <button class="in-remove" aria-label="删除批注" title="删除批注" data-icon="delete"></button>
          <button class="in-cancel" aria-label="取消" title="取消 (Esc)" data-icon="dismiss"></button>
          <button class="in-save" aria-label="保存" title="回车保存，Shift + 回车换行" data-icon="check"></button>
        </footer>
      </div>`;
    const find = selector => root.querySelector(selector);
    const viewport = find('.in-viewport'), sheet = find('.in-sheet'), marks = find('.in-marks');
    const mask = find('.in-mask div'), list = find('.in-list'), link = find('.in-link path');
    const add = find('.in-add'), visibility = find('.in-visibility'), sidebar = find('aside');
    const composer = find('.in-composer'), input = find('textarea'), submit = find('.in-save'), remove = find('.in-remove');
    const panel = document.getElementById('preview-discussion'), pixels = document.getElementById('preview-pixels');
    const card = body.closest('.preview-card');
    if (item.meta?.width > 0 && item.meta?.height > 0) {
      card.style.setProperty('--image-ratio', item.meta.height / item.meta.width);
    }
    const buttons = [...composer.querySelectorAll('[data-intent]')];
    let active = -1, draft = null, drag = null, busy = false, disposed = false;
    let zoom = null, pan = null;
    image.draggable = false;
    sheet.prepend(image);
    body.append(root);
    panel.hidden = false;
    add.before(pixels);
    window.suiraIcons.mount(root);

    // The sheet always has the bitmap's rendered dimensions. Coordinates stay
    // normalized, even when inspecting a long screenshot at device resolution.
    function place(node, { x, y, w, h }) {
      Object.assign(node.style, { left: percent(x), top: percent(y), width: percent(w), height: percent(h) });
      node.classList.toggle('is-area', Boolean(w));
    }
    function point(x, y) {
      const r = sheet.getBoundingClientRect();
      return { x: clamp((x-r.left)/r.width,0,1), y: clamp((y-r.top)/r.height,0,1) };
    }
    function positionEditor() {
      if (!draft) return;
      const bounds = root.getBoundingClientRect();
      const marker = marks.children[draft.index].getBoundingClientRect();
      const w = composer.offsetWidth, h = composer.offsetHeight;
      const left = marker.left-bounds.left, right = marker.right-bounds.left;
      const top = marker.top-bounds.top, bottom = marker.bottom-bounds.top;
      // Prefer the adjacent margin. For a wide line of text, use the space below.
      const x = right+w+26 < bounds.width ? right+16 : left-w-26 > 0 ? left-w-16 : (left+right-w)/2;
      const y = x > right || x < left-w ? (top+bottom-h)/2 :
        bottom+h+26 < bounds.height ? bottom+14 : top-h-16;
      composer.style.left = clamp(x, 10, bounds.width-w-10) + 'px';
      composer.style.top = clamp(y, 10, bounds.height-h-10) + 'px';
    }
    function connect() {
      link.removeAttribute('d');
      if (draft) return positionEditor();
      const marker = marks.children[active], entry = list.children[active];
      if (!marker || !entry || drag || marks.hidden || sidebar.hidden) return;
      const p = marker.getBoundingClientRect(), c = entry.getBoundingClientRect();
      const v = viewport.getBoundingClientRect(), l = list.getBoundingClientRect(), r = root.getBoundingClientRect();
      const end = c.top + 24;
      const x = p.right, y = clamp(end,p.top,p.bottom);
      if (x < v.left || x > v.right || y < v.top || y > v.bottom || end < l.top || end > l.bottom) return;
      const mid = (x + c.left) / 2 - r.left;
      link.setAttribute('d', `M${x-r.left} ${y-r.top} C${mid} ${y-r.top} ${mid} ${end-r.top} ${c.left-r.left} ${end-r.top}`);
    }
    function displayScale() {
      // Computed width retains subpixels and excludes the preview's opening transform.
      return parseFloat(getComputedStyle(sheet).width) * window.devicePixelRatio / image.naturalWidth;
    }
    function refresh() {
      if (!image.naturalWidth) return;
      const scale = displayScale();
      find('.in-fit').textContent = Math.round(scale * 100) + '%';
      find('.in-minus').disabled = scale <= .051;
      find('.in-plus').disabled = scale >= 7.99;
      connect();
    }
    const observer = new ResizeObserver(refresh);
    for (const node of [sheet, viewport, list, composer]) observer.observe(node);
    viewport.onscroll = list.onscroll = connect;
    image.addEventListener('load', () => {
      if (disposed) return;
      card.style.setProperty('--image-ratio', image.naturalHeight / image.naturalWidth);
      if (pixels.disabled) pixels.hidden = true;
      refresh();
    });

    const stopWatchingScale = window.watchDisplayScale(() => {
      if (zoom === null) refresh();
      else layoutZoom(zoom);
    });
    function scaleTo(scale, at) {
      if (!image.naturalWidth || draft || busy || drag) return;
      layoutZoom(scale, at);
    }
    function layoutZoom(scale, at) {
      const view = viewport.getBoundingClientRect();
      const x = at?.clientX ?? view.left + view.width/2, y = at?.clientY ?? view.top + view.height/2;
      const anchor = point(x,y);
      zoom = scale == null ? null : clamp(scale,.05,8);
      body.classList.toggle('is-pixel-mode', zoom !== null);
      pixels.setAttribute('aria-pressed', String(zoom === 1));
      pixels.title = zoom === 1 ? '适应窗口' : '原始像素';
      image.style.width = zoom ? image.naturalWidth * zoom / window.devicePixelRatio + 'px' : '';
      const b = sheet.getBoundingClientRect();
      viewport.scrollBy(b.left + b.width*anchor.x - x, b.top + b.height*anchor.y - y);
      refresh();
    }
    function step(factor, at) {
      scaleTo((zoom || displayScale()) * factor, at);
    }
    pixels.textContent = '1:1';
    pixels.title = '原始像素';
    pixels.hidden = pixels.disabled;
    find('.in-minus').onclick = () => step(.8);
    find('.in-fit').onclick = () => scaleTo(null);
    find('.in-plus').onclick = () => step(1.25);
    viewport.onwheel = e => {
      if (!(e.ctrlKey || e.metaKey) || !e.deltaY) return;
      e.preventDefault();
      step(Math.exp(clamp(-e.deltaY*.002,-.45,.45)), e);
    };
    function showSidebar(visible) {
      sidebar.hidden = !visible;
      panel.setAttribute('aria-expanded', String(visible));
      panel.title = visible ? '收起批注' : '展开批注';
      panel.querySelector('span').textContent = !visible && notes.length ? '批注 ' + notes.length : '批注';
      connect();
    }
    function highlight(i) {
      if (drag || draft && draft.index !== i) return;
      active = i;
      for (const group of [marks, list]) {
        [...group.children].forEach((el,n) => el.classList.toggle('is-linked', n === i));
      }
      const note = draft?.note || notes[i];
      mask.hidden = marks.hidden || !note?.w;
      if (!mask.hidden) place(mask, note);
      root.dataset.focus = note?.intent || '';
      connect();
    }
    function showMarks(visible) {
      marks.hidden = !visible;
      visibility.title = visible ? '隐藏图片标记' : '显示图片标记';
      visibility.setAttribute('aria-pressed', String(visible));
      highlight(-1);
    }
    visibility.onclick = () => {
      placeMode(false);
      showMarks(marks.hidden);
    };
    function revealMarker(index) {
      const marker = marks.children[index];
      const target = marker.offsetWidth + 72 > viewport.clientWidth || marker.offsetHeight + 72 > viewport.clientHeight
        ? marker.firstElementChild : marker;
      target.scrollIntoView({ block:'nearest', inline:'nearest', container:'nearest' });
    }
    function wire(node, index) {
      node.onpointerenter = node.onfocus = () => {
        if (draft || drag || pan || marks.hidden) return;
        if (node.classList.contains('in-read')) {
          if (zoom) revealMarker(index);
        } else if (!sidebar.hidden) {
          list.children[index]?.scrollIntoView({ block:'nearest', container:'nearest' });
        }
        highlight(index);
      };
      node.onpointerleave = node.onblur = () => highlight(-1);
      node.onclick = () => edit(notes[index], index);
    }
    function render() {
      marks.replaceChildren();
      list.replaceChildren();
      const entries = notes.slice();
      if (draft) entries[draft.index] = draft.note;
      add.disabled = !!draft || notes.length >= 60;
      panel.disabled = visibility.disabled = list.inert = !!draft;
      visibility.hidden = !notes.length;
      find('.in-count').textContent = notes.length || '';
      if (!entries.length) {
        list.innerHTML = '<div class="in-empty"><span data-icon="comment"></span><b>在图上写批注</b><span>单击标记位置，拖动框选区域</span></div>';
      }
      entries.forEach((note, i) => {
        const intent = Object.hasOwn(intents, note.intent) ? note.intent : '';
        const mark = document.createElement('div');
        mark.className = 'in-mark';
        mark.dataset.intent = intent;
        place(mark, note);
        const pin = document.createElement('button');
        pin.innerHTML = intent ? window.suiraIcons.svg(intent) : String(i+1);
        pin.setAttribute('aria-label', '批注 ' + (i+1) + ' ' + note.text);
        pin.disabled = !!draft;
        wire(pin, i);
        mark.append(pin);
        marks.append(mark);
        if (i >= notes.length) return;
        const row = document.createElement('button');
        row.className = 'in-read';
        row.dataset.intent = intent;
        row.setAttribute('aria-description', '点击编辑批注');
        row.innerHTML = '<span class="in-symbol"></span><span class="in-text"></span>';
        row.firstElementChild.innerHTML = pin.innerHTML;
        if (intent) row.firstElementChild.setAttribute('aria-label', intents[intent]);
        row.lastElementChild.textContent = notes[i].text;
        wire(row, i);
        list.append(row);
      });
      window.suiraIcons.mount(list);
      highlight(draft?.index ?? -1);
    }

    function edit(note, index) {
      if (draft || busy || drag) return;
      placeMode(false);
      if (marks.hidden) showMarks(true);
      draft = { note: { ...note }, index };
      render();
      revealMarker(index);
      list.children[index]?.scrollIntoView({ block:'nearest' });
      composer.hidden = false;
      remove.hidden = index >= notes.length;
      resetDelete();
      input.value = note.text;
      input.oninput();
      updateIntent();
      positionEditor();
      input.focus({ preventScroll:true });
      input.setSelectionRange(input.value.length,input.value.length);
    }
    function updateIntent() {
      for (const b of buttons) b.setAttribute('aria-pressed', String(draft.note.intent === b.dataset.intent));
      const marker = marks.children[draft.index], intent = draft.note.intent;
      marker.dataset.intent = root.dataset.focus = intent || '';
      marker.firstElementChild.innerHTML = intent ? window.suiraIcons.svg(intent) : String(draft.index+1);
    }
    for (const b of buttons) b.onclick = () => {
      if (draft.note.intent === b.dataset.intent) delete draft.note.intent;
      else draft.note.intent = b.dataset.intent;
      updateIntent();
      input.focus({ preventScroll:true });
    };
    function finish(saved, deleted = false) {
      const index = draft.index;
      draft = null;
      composer.hidden = true;
      input.value = '';
      render();
      if (saved) {
        showSidebar(notes.length > 0);
        list.children[index]?.scrollIntoView({ block:'nearest' });
        if (!deleted && index < notes.length) list.children[index].classList.add('just-saved');
      }
      (add.disabled ? panel : add).focus({ preventScroll:true });
    }
    async function save(deleting = false) {
      if (busy || !draft || (!deleting && !input.value.trim())) return;
      const next = notes.slice();
      if (deleting) next.splice(draft.index,1);
      else next[draft.index] = { ...draft.note, text: input.value.trim() };
      busy = composer.inert = true;
      try {
        const result = await window.suira.content.setImageNotes(item.id, previous, next);
        if (!result?.ok) throw Error(result?.error || '无法保存批注');
        if (disposed) return;
        previous = item.imageNotes = result.imageNotes;
        notes = JSON.parse(previous || '[]');
        finish(true, deleting);
      } catch (err) {
        notify(err.message || '无法保存批注','error');
      } finally {
        busy = composer.inert = false;
        if (draft && !disposed) input.focus({ preventScroll:true });
      }
    }
    input.oninput = () => { submit.disabled = !input.value.trim(); };
    input.onkeydown = e => {
      if (!e.isComposing && e.keyCode !== 229 && e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        save();
      }
    };
    find('.in-cancel').onclick = () => finish(false);
    submit.onclick = () => save();
    function resetDelete() {
      remove.innerHTML = window.suiraIcons.svg('delete');
      remove.classList.remove('confirm');
      remove.setAttribute('aria-label','删除批注');
    }
    remove.onblur = resetDelete;
    remove.onclick = () => {
      if (remove.classList.contains('confirm')) return save(true);
      remove.classList.add('confirm');
      remove.textContent = '确认删除';
      remove.setAttribute('aria-label','确认删除');
    };

    function region(e) {
      const { x, y } = point(e.clientX, e.clientY);
      const w = Math.abs(x-drag.x), h = Math.abs(y-drag.y);
      if (w*sheet.offsetWidth < 6 || h*sheet.offsetHeight < 6) return { x:drag.x, y:drag.y, w:0, h:0 };
      return { x: Math.min(x, drag.x), y: Math.min(y, drag.y), w, h };
    }
    viewport.onpointerdown = e => {
      if (busy || draft || drag || pan || !image.naturalWidth || e.target.closest('button')) return;
      const move = e.button === 1 || e.button === 0 && (e.altKey || marks.hidden || !sheet.contains(e.target));
      if (move) {
        e.preventDefault();
        pan = { id:e.pointerId, x:e.clientX+viewport.scrollLeft, y:e.clientY+viewport.scrollTop };
        viewport.classList.add('is-panning');
      } else {
        if (e.button !== 0) return;
        if (notes.length >= 60) return notify('每张图片最多添加 60 条批注', 'error');
        highlight(-1);
        const box = document.createElement('div');
        box.className = 'in-mark is-linked';
        marks.append(box);
        drag = { ...point(e.clientX,e.clientY), id:e.pointerId, box };
      }
      viewport.setPointerCapture(e.pointerId);
    };
    viewport.onpointermove = e => {
      if (pan?.id === e.pointerId) viewport.scrollTo(pan.x-e.clientX,pan.y-e.clientY);
      if (drag?.id !== e.pointerId) return;
      const area = region(e);
      place(drag.box, area);
      mask.hidden = !area.w;
      place(mask,area);
    };
    viewport.onpointerup = e => {
      if (drag?.id !== e.pointerId) return;
      const area = region(e);
      drag = null;
      edit({ ...area, text:'' },notes.length);
    };
    viewport.onlostpointercapture = e => {
      if (pan?.id === e.pointerId) {
        pan = null;
        viewport.classList.remove('is-panning');
      }
      if (drag?.id === e.pointerId) {
        drag.box.remove();
        drag = null;
        highlight(-1);
      }
    };
    function placeMode(enabled) {
      viewport.classList.toggle('is-placing', enabled);
      add.setAttribute('aria-pressed', String(enabled));
      add.lastChild.textContent = enabled ? '单击或框选 · 取消' : '写批注';
    }
    add.onclick = event => {
      if (event.detail) {
        if (marks.hidden) showMarks(true);
        placeMode(!viewport.classList.contains('is-placing'));
        return;
      }
      const b = viewport.getBoundingClientRect();
      edit({ ...point(b.left+b.width/2,b.top+b.height/2), w:0,h:0,text:'' },notes.length);
    };
    showSidebar(notes.length > 0);
    showMarks(true);
    render();
    return {
      togglePixels() { scaleTo(zoom === 1 ? null : 1); },
      toggleSidebar() { if (!draft) showSidebar(sidebar.hidden); },
      keepOpen() {
        if (busy) return true;
        if (viewport.classList.contains('is-placing')) {
          placeMode(false);
          return true;
        }
        if (!draft) return false;
        const original = notes[draft.index];
        if (input.value.trim() !== (original?.text || '') || draft.note.intent !== original?.intent) {
          notify('请先保存或取消当前批注','error');
          input.focus();
        } else finish(false);
        return true;
      },
      dispose() {
        disposed = true;
        stopWatchingScale();
        observer.disconnect();
        panel.disabled = false;
        panel.hidden = true;
        pixels.removeAttribute('title');
        document.getElementById('preview-edit').after(pixels);
        card.style.removeProperty('--image-ratio');
      }
    };
  }
  window.SuiraImageNotes = Object.freeze({ mount });
})();
