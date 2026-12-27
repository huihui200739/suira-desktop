'use strict';

// The home and the full manager use the same task list and detail controller.
window.SuiraStation = (() => {
  const art = window.SuiraFolderStyle;
  const $ = id => document.getElementById(id);
  const api = window.suira;
  const checked = result => {
    if (!result || result.ok === false) throw Error(result?.error || '操作失败，请重试');
    return result;
  };
  function mount({ openTaskDetail, selectedTask, refreshShelf, syncShelfViewMode, showGlobalToast, label, escapeHtml: esc }) {
    const station = $('station'), input = $('station-input'), target = $('station-target');
    const trays = $('station-trays'), resume = $('station-resume'), picker = $('station-picker');
    let home = true, tasks = [], last = '', attachment = null, saving = false;
    const report = e => showGlobalToast(e.message || '操作失败', 'error');
    function showHome() {
      home = true;
      syncShelfViewMode('overview');
      input.focus();
    }
    function showAll() {
      home = false;
      syncShelfViewMode('overview');
      $('task-search').focus();
    }
    function sync(mode) {
      station.hidden = !home || mode !== 'overview';
      $('shelf-back').title = home ? '返回任务首页 (Esc)' : '返回全部任务 (Esc)';
      $('shelf-back').setAttribute('aria-label', home ? '返回任务首页' : '返回全部任务');
    }
    function stack(task, style) {
      const items = task.items.slice(-3).reverse();
      const cards = items.map((item, i) => {
        const photo = item.kind === 'image' && /^data:image\/(png|jpeg|webp);base64,/i.test(item.thumbnail);
        const title = esc(String(item.title || item.text || '未命名').slice(0, 34));
        return `<span class="slip c${i} ${photo ? '' : 'paper'}">${photo ? '<img alt="" src="' + esc(item.thumbnail) + '">' : title}</span>`;
      }).reverse().join('');
      return `<span class="stack" aria-hidden="true"><span class="back"></span>${cards}<span class="lip"></span>${art.badge(style)}</span>`;
    }
    const editor = art.mount(stack, refreshShelf, report);
    let defaults = new Map();
    function decorate(id) {
      const task = tasks.find(t => t.id === id);
      if (task) editor(task, defaults.get(id));
    }
    $('task-decorate').onclick = () => decorate(selectedTask()?.id);
    const artStyle = task => task && (window.SuiraFolderCatalog.normalize(task.folderStyle) || defaults.get(task.id));
    function folder(task) {
      const style = artStyle(task);
      const group = document.createElement('div');
      group.className = 'tray-wrap';
      const btn = document.createElement('button');
      btn.className = 'tray';
      btn.dataset.paint = style.tone;
      btn.dataset.task = task.id;
      btn.innerHTML = `${stack(task, style)}
        <b>${esc(task.title)}</b><small>${esc(label(task))} · ${task.items.length} 项</small>`;
      btn.title = task.title;
      btn.onclick = () => openTaskDetail(task.id);
      group.oncontextmenu = event => { event.preventDefault(); decorate(task.id); };
      const edit = art.button(() => decorate(task.id));
      edit.setAttribute('aria-label', '装饰「' + task.title + '」');
      group.append(btn, edit);
      return group;
    }
    function render(list) {
      tasks = list;
      const selected = target.value;
      const open = tasks.filter(t => t.progress !== 'done');
      const inbox = open.find(t => t.title === '临时收集');
      target.replaceChildren(new Option('临时收集', inbox?.id || ''),
        ...open.filter(t => t !== inbox).map(t => new Option(t.title, t.id)));
      if (selected && open.some(t => t.id === selected)) target.value = selected;
      const recent = open.filter(t => t.id === last).concat(open.filter(t => t.id !== last)).slice(0, 3);
      const focused = document.activeElement?.dataset.task;
      defaults = new Map([...tasks].sort((a,b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        .map((task, i) => [task.id, art.defaultStyle(i)]));
      const byId = new Map(open.map(t => [t.id, t]));
      for (const option of target.options) {
        const task = byId.get(option.value);
        option.dataset.paint = (artStyle(task) || art.defaultStyle(0)).tone;
      }
      trays.replaceChildren(...recent.map(folder));
      if (focused) focusCurrent(focused);
      if (!recent.length) {
        const add = document.createElement('button');
        add.className = 'tray station-empty';
        add.dataset.paint = 'lake';
        add.innerHTML = '<span class="stack" aria-hidden="true"><span class="back"></span>' +
          '<span class="slip paper c1"></span><span class="lip"></span><span class="badge">＋</span></span>' +
          '<b>' + (tasks.length ? '开始新任务' : '创建第一个任务') + '</b>';
        add.onclick = () => $('shelf-new').click();
        trays.append(add);
      }
      const task = recent[0];
      resume.hidden = !task;
      if (!task) return;
      const doc = task.items.findLast(a => a.meta?.workspace === 'markdown');
      resume.querySelector('span').textContent = '接着上次　·　' + task.title + '　·　' + (doc?.title || task.items.at(-1)?.title || '查看任务');
      resume.onclick = () => doc ? act('write', task, doc).catch(report) : openTaskDetail(task.id);
    }
    function focusCurrent(id = last) {
      (Array.from(trays.querySelectorAll('.tray')).find(b => b.dataset.task === id) || input).focus({ preventScroll: true });
    }
    function paint() {
      $('station-send').disabled = saving || reading || !(attachment || input.value.trim());
      $('station-preview').hidden = !attachment;
      input.placeholder = attachment ? '给图片留一句话…' : '记下一句话，或粘贴图片、链接…';
      input.style.height = 'auto';
      input.style.height = Math.min(120, input.scrollHeight) + 'px';
    }
    let request = 0, reading = false;
    function setImage(next, preview) {
      request++;
      reading = false;
      attachment = next;
      const img = $('station-preview').querySelector('img');
      if (preview) img.src = preview;
      else img.removeAttribute('src');
      paint();
    }
    function attach(file) {
      if (!file || saving) return;
      if (file.size > 3 * 1024 * 1024 || !/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
        return report(Error('请选择 3 MB 以内的 PNG、JPEG、WebP 或 GIF 图片'));
      }
      const reader = new FileReader(), token = ++request;
      reading = true;
      paint();
      reader.onload = () => {
        if (request !== token) return;
        setImage({ image: reader.result }, reader.result);
        input.focus();
      };
      reader.onerror = () => {
        if (request !== token) return;
        reading = false;
        paint();
        report(Error('无法读取图片'));
      };
      reader.readAsDataURL(file);
    }
    function clearImage() {
      setImage(null);
    }
    input.parentElement.onclick = e => {
      if (e.target === e.currentTarget) input.focus();
    };
    $('station-attach').onclick = () => $('station-file').click();
    $('station-preview').onclick = clearImage;
    $('station-file').onchange = e => { attach(e.target.files[0]); e.target.value = ''; };
    function canAttach() {
      return !saving && !station.hidden && station.getClientRects().length > 0 &&
        !document.querySelector('dialog[open]') && $('modal').hidden && $('preview').hidden;
    }
    api.relay?.onRequest(({ kind, token, itemId, thumbnail }) => {
      if (kind !== 'station.image') return;
      const pasted = document.activeElement === input && canAttach();
      if (pasted) setImage({ imageId: itemId }, thumbnail);
      return api.relay.reply({ token, ok: true, pasted });
    });
    document.addEventListener('paste', e => {
      if (!canAttach() || (e.target !== input && e.target.closest('input,textarea,[contenteditable]'))) return;
      const file = Array.from(e.clipboardData.files).find(f => f.type.startsWith('image/'));
      if (file) { e.preventDefault(); attach(file); }
    });
    input.oninput = paint;
    input.onkeydown = e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('station-send').click(); }
      if (e.altKey && e.key === 'ArrowDown') {
        e.preventDefault();
        const trigger = target.parentElement.querySelector('[role=combobox]');
        if (trigger) trigger.click();
        else target.showPicker?.();
      }
    };
    $('station-compose').onsubmit = async e => {
      e.preventDefault();
      if (saving || reading || !(attachment || input.value.trim())) return;
      saving = true;
      const controls = Array.from(e.target.elements);
      controls.forEach(c => c.disabled = true);
      try {
        const result = checked(await api.tasks.collect({ taskId:target.value, text:input.value, ...attachment }));
        last = result.taskId;
        input.value = '';
        clearImage();
        showGlobalToast('已收进「' + result.title + '」', 'success');
        await refreshShelf();
      } catch (error) { report(error); }
      finally {
        saving = false;
        controls.forEach(c => c.disabled = false);
        paint();
        if (!station.hidden) input.focus();
      }
    };
    $('station-all').onclick = showAll;
    $('station-return').onclick = showHome;
    $('station-new').onclick = () => $('shelf-new').click();
    $('station-add').onclick = () => {
      const task = selectedTask();
      if (!task) return;
      if (task.progress === 'done') return report(Error('请先将任务恢复为进行中'));
      target.value = task.id;
      showHome();
    };
    function openWriting(item) {
      return item.meta?.noteId ? api.notes.open(item.meta.noteId) : api.workspace.open('markdown', item.id);
    }
    async function act(type, task, item, meta = {}) {
      if (type === 'batch-compose') {
        const result = checked(await api.tasks.compose({ taskId: task.id, itemIds: meta.itemIds }));
        checked(await api.workspace.open('markdown', result.id));
      } else if (type === 'copy') {
        checked(await api.tasks.copyText({ taskId: task.id, itemIds: [item.id] }));
        showGlobalToast('已复制', 'copied');
      } else checked(await openWriting(item));
      return true;
    }
    const find = $('station-find'), matches = $('station-matches');
    let pickerVersion = 0;
    async function writingPicker(task) {
      const version = ++pickerVersion;
      $('station-picker-heading').textContent = task ? '关联到「' + task.title + '」' : '速记与文档';
      find.value = '';
      matches.textContent = '正在读取…';
      picker.showModal();
      const [notes, docs] = await Promise.all([api.notes.list(), api.workspace.list('markdown')]);
      if (!picker.open || version !== pickerVersion) return;
      const entries = [...notes.map(n => ({ ...n, id:'note:' + n.id, meta:{ noteId:n.id } })), ...docs]
        .sort((a,b) => b.updatedAt - a.updatedAt);
      const linked = new Set(task?.itemIds);
      find.oninput = () => {
        const q = find.value.trim().toLowerCase();
        matches.replaceChildren();
        for (const a of entries) {
          if (q && ![a.title, a.text].some(s => s?.toLowerCase().includes(q))) continue;
          const button = document.createElement('button');
          button.disabled = linked.has(a.id);
          button.innerHTML = '<small>' + (a.meta?.noteId ? '速记' : '文档') + '</small><span>' + esc(a.title) +
            '</span><small>' + (task ? button.disabled ? '已关联' : '关联' : '打开') + '</small>';
          button.onclick = async () => {
            button.disabled = true;
            try {
              if (task) {
                checked(await api.tasks.addItem({taskId: task.id, itemId: a.id}));
                await refreshShelf();
              } else checked(await openWriting(a));
              picker.close();
            } catch (error) { button.disabled = false; picker.close(); report(error); }
          };
          matches.append(button);
        }
        if (!matches.children.length) matches.textContent = q ? '未找到匹配内容' : '还没有速记或文档';
      };
      find.oninput();
    }
    $('station-dismiss').onclick = () => picker.close();
    picker.onclose = () => { pickerVersion++; find.oninput = null; matches.replaceChildren(); };
    $('station-link').onclick = () => writingPicker(selectedTask()).catch(e => { picker.close(); report(e); });
    $('library-writing').onclick = () => writingPicker(null).catch(e => { picker.close(); report(e); });
    return { sync, render, decorate, focusCurrent, showAll, showHome, act, remember(id) { last = id; }, get home() { return home; } };
  }
  return { mount };
})();
