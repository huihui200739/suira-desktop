'use strict';

(() => {
  function mount(body, image, item, notify) {
    let previous = item.imageNotes || '';
    let notes;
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
      <div class="in-viewport">
        <div class="in-sheet"><div class="in-marks"></div></div>
      </div>
      <aside class="in-sidebar">
        <header><b>批注</b><span class="in-count"></span>
          <button class="in-visibility" aria-label="显示图片标记" aria-pressed="true">
            <svg data-icon="eye"></svg><svg data-icon="eye_off"></svg>
          </button>
          <button class="in-add" aria-label="添加批注" title="在图片中心添加批注" data-icon="add"></button>
        </header>
        <div class="in-list"></div>
        <p class="in-guide"></p>
      </aside>
      <svg class="in-link" aria-hidden="true"><path/></svg>`;
    const find = selector => root.querySelector(selector);
    const viewport = find('.in-viewport');
    const sheet = find('.in-sheet');
    const marks = find('.in-marks');
    const list = find('.in-list');
    const link = find('.in-link path');
    const add = find('.in-add');
    const visibility = find('.in-visibility');
    image.draggable = false;
    sheet.prepend(image);
    body.append(root);
    window.suiraIcons.mount(root);

    let selected = -1, active = -1, draft = null, drag = null, busy = false, disposed = false;
    function showMarks(visible) {
      marks.hidden = !visible;
      visibility.title = visible ? '隐藏图片标记' : '显示图片标记';
      visibility.setAttribute('aria-pressed', String(visible));
      find('.in-guide').textContent = visible ? '单击图片标记位置，或拖动框选区域' : '标记已隐藏，选择批注可再次显示';
      connect();
    }
    visibility.onclick = () => showMarks(marks.hidden);
    const percent = n => (100 * n) + '%';
    function place(node, { x, y, w, h }) {
      Object.assign(node.style, { left: percent(x), top: percent(y), width: percent(w), height: percent(h) });
      node.classList.toggle('is-area', Boolean(w));
    }

    function connect() {
      link.removeAttribute('d');
      const pin = marks.children[active]?.firstElementChild;
      const card = list.children[active];
      if (!pin || !card || drag || marks.hidden) return;
      const p = pin.getBoundingClientRect(), c = card.getBoundingClientRect();
      const v = viewport.getBoundingClientRect(), l = list.getBoundingClientRect();
      const r = root.getBoundingClientRect();
      const x = p.left + p.width / 2, y = p.top + p.height / 2;
      const end = c.top + 22;
      if (x < v.left || x > v.right || y < v.top || y > v.bottom || end < l.top || end > l.bottom) return;
      const mid = (x + c.left) / 2 - r.left;
      link.setAttribute('d', `M${x-r.left} ${y-r.top} C${mid} ${y-r.top} ${mid} ${end-r.top} ${c.left-r.left} ${end-r.top}`);
    }
    const observer = new ResizeObserver(() => {
      for (const marker of marks.children) {
        const pin = marker.firstElementChild;
        if (!pin) continue;
        const x = marker.offsetLeft + marker.offsetWidth, y = marker.offsetTop;
        const clamp = (n, size) => Math.min(size - 13, Math.max(13, n)) - n;
        pin.style.translate = clamp(x, sheet.clientWidth) + 'px ' + clamp(y, sheet.clientHeight) + 'px';
      }
      connect();
    });
    viewport.onscroll = list.onscroll = connect;
    function highlight(index) {
      if (draft && index !== draft.index || drag) return;
      active = index;
      for (const group of [marks, list]) {
        [...group.children].forEach((el, i) => el.classList.toggle('is-linked', i === index));
      }
      connect();
    }
    function select(index, fromPin) {
      if (draft || busy) return;
      selected = index;
      if (marks.hidden) showMarks(true);
      highlight(index);
      const marker = marks.children[index];
      const target = fromPin ? list.children[index] : marker.offsetWidth < viewport.clientWidth && marker.offsetHeight < viewport.clientHeight ? marker : marker.firstElementChild;
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      connect();
    }
    function wire(node, i) {
      node.onpointerenter = node.onfocusin = () => highlight(i);
      node.onpointerleave = () => highlight(selected);
      node.onfocusout = e => { if (!node.contains(e.relatedTarget)) highlight(selected); };
    }
    function cancel() {
      if (busy) return;
      draft = null;
      render();
      (list.children[selected]?.firstElementChild || add).focus({ preventScroll: true });
    }
    async function save(next, index) {
      if (busy) return;
      busy = true;
      list.inert = true;
      try {
        const result = await window.suira.content.setImageNotes(item.id, previous, next);
        if (!result?.ok) throw Error(result?.error || '无法保存批注');
        if (disposed) return;
        previous = item.imageNotes = result.imageNotes;
        notes = JSON.parse(previous || '[]');
        selected = index;
        draft = null;
        render();
      } catch (err) {
        notify(err.message || '无法保存批注', 'error');
      } finally {
        busy = list.inert = false;
        if (!disposed) (find('textarea') || list.children[index]?.firstElementChild || add).focus({ preventScroll: true });
      }
    }
    function edit(note, index) {
      if (busy || draft) return;
      draft = { note, index };
      render();
      const input = find('textarea');
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
    function editor(card, note, index) {
      card.innerHTML = `<div class="in-caption"><span>${index+1}</span>${note.w ? '区域批注' : '位置批注'}</div>
        <textarea maxlength="500" placeholder="写下批注…" aria-label="批注内容"></textarea>
        <footer><button class="in-cancel">取消</button><button class="in-save" title="保存 (Ctrl+Enter)">保存</button></footer>`;
      const input = card.querySelector('textarea');
      const submit = card.querySelector('.in-save');
      input.value = note.text;
      input.oninput = () => { submit.disabled = !input.value.trim(); };
      input.oninput();
      card.querySelector('.in-cancel').onclick = cancel;
      submit.onclick = () => {
        const next = notes.slice();
        next[index] = { ...note, text: input.value.trim() };
        save(next, index);
      };
      input.onkeydown = e => {
        if (!e.isComposing && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          submit.click();
        }
      };
    }
    function render() {
      observer.disconnect();
      marks.replaceChildren();
      list.replaceChildren();
      add.disabled = !!draft || notes.length >= 60;
      visibility.hidden = !notes.length;
      visibility.disabled = !!draft;
      showMarks(true);
      find('.in-count').textContent = notes.length;
      const entries = notes.slice();
      if (draft) entries[draft.index] = draft.note;
      if (!entries.length) {
        list.innerHTML = '<div class="in-empty"><span data-icon="comment"></span>还没有批注</div>';
      }
      entries.forEach((note, i) => {
        const mark = document.createElement('div');
        mark.className = 'in-mark';
        place(mark, note);
        const pin = document.createElement('button');
        pin.textContent = i+1;
        pin.setAttribute('aria-label', '批注 ' + (i+1) + ' ' + note.text);
        pin.onclick = () => select(i, true);
        wire(pin, i);
        mark.append(pin);
        marks.append(mark);

        const card = document.createElement('article');
        list.append(card);
        wire(card, i);
        if (draft?.index === i) editor(card, note, i);
        else {
          card.innerHTML = `<button class="in-read"><span class="in-caption"><span>${i+1}</span>${note.w ? '区域批注' : '位置批注'}</span><span class="in-text"></span></button>
            <div class="in-actions">
              <button data-icon="pen" aria-label="编辑批注" title="编辑批注"></button>
              <button data-icon="delete" aria-label="删除批注" title="删除批注"></button>
            </div>`;
          card.inert = !!draft;
          card.querySelector('.in-text').textContent = note.text;
          card.firstElementChild.onclick = () => select(i, false);
          card.querySelector('[data-icon=pen]').onclick = () => edit(note, i);
          const remove = card.querySelector('[data-icon=delete]');
          remove.onclick = () => {
            if (remove.classList.contains('confirm')) return save(notes.filter((_, n) => i !== n), -1);
            remove.classList.add('confirm');
            remove.textContent = '确认删除';
            remove.onblur = () => {
              remove.classList.remove('confirm');
              remove.innerHTML = window.suiraIcons.svg('delete');
            };
          };
        }
        observer.observe(card);
      });
      window.suiraIcons.mount(list);
      observer.observe(marks);
      observer.observe(sheet);
      observer.observe(list);
      observer.observe(viewport);
      highlight(draft?.index ?? selected);
    }

    function point(event) {
      const rect = sheet.getBoundingClientRect();
      const unit = n => Math.min(1, Math.max(0, n));
      return { x: unit((event.clientX-rect.left)/rect.width), y: unit((event.clientY-rect.top)/rect.height) };
    }
    function region(event) {
      const { x, y } = point(event);
      const w = Math.abs(x-drag.x), h = Math.abs(y-drag.y);
      if (w*sheet.offsetWidth < 6 || h*sheet.offsetHeight < 6) return { x:drag.x, y:drag.y, w:0, h:0 };
      return { x: Math.min(x, drag.x), y: Math.min(y, drag.y), w, h };
    }
    sheet.onpointerdown = e => {
      if (busy || draft || drag || marks.hidden || !image.naturalWidth || e.button !== 0 || e.target.closest('button')) return;
      if (notes.length >= 60) return notify('每张图片最多添加 60 条批注', 'error');
      highlight(-1);
      sheet.setPointerCapture(e.pointerId);
      const box = document.createElement('div');
      box.className = 'in-mark is-linked';
      marks.append(box);
      drag = { ...point(e), id: e.pointerId, box };
    };
    sheet.onpointermove = e => {
      if (drag?.id === e.pointerId) place(drag.box, region(e));
    };
    sheet.onpointerup = e => {
      if (drag?.id !== e.pointerId) return;
      const area = region(e);
      drag = null;
      edit({ ...area, text: '' }, notes.length);
    };
    sheet.onlostpointercapture = e => {
      if (drag?.id === e.pointerId) {
        drag.box.remove();
        drag = null;
        highlight(selected);
      }
    };
    add.onclick = () => edit({ x: .5, y: .5, w: 0, h: 0, text: '' }, notes.length);
    render();
    return {
      keepOpen() {
        if (busy) return true;
        if (!draft) return false;
        const input = find('textarea');
        if (input.value.trim() !== draft.note.text) {
          notify('请先保存或取消当前批注', 'error');
          input.focus();
        } else cancel();
        return true;
      },
      dispose() { disposed = true; observer.disconnect(); }
    };
  }
  window.SuiraImageNotes = Object.freeze({ mount });
})();
