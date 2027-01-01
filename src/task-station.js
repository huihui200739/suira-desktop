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
    let home = true, tasks = [], last = '', saving = false;
    const attachments = [];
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
    let destinationId,version=0;
    function follow(){
      if(destinationId===undefined)return;
      const option=Array.from(target.options).find(o=>o.value===destinationId)||target.options[0];
      if(option&&target.value!==option.value){
        target.value=option.value;
        target.dispatchEvent(new Event('input',{bubbles:true}));
      }
    }
    async function syncTarget(){
      const check=++version;
      const status=await api.collection.status();
      if(check!==version)return;
      destinationId=status.destination.id;
      follow();
    }
    if(api.collection){
      target.addEventListener('change',()=>{
        destinationId=target.value;
        version++;
        api.collection.control('target',target.value).then(syncTarget).catch(report);
      });
      api.collection.onChanged(syncTarget);
      syncTarget();
    }
    function render(list) {
      tasks = list;
      const selected = target.value;
      const open = tasks.filter(t => t.progress !== 'done');
      const inbox = open.find(t => t.title === '临时收集');
      target.replaceChildren(new Option('临时收集', inbox?.id || ''),
        ...open.filter(t => t !== inbox).map(t => new Option(t.title, t.id)));
      if (selected && open.some(t => t.id === selected)) target.value = selected;
      follow();
      const recent = open.filter(t => t.id === last).concat(open.filter(t => t.id !== last)).slice(0, 3);
      const focused = document.activeElement?.dataset.task;
      defaults = window.SuiraFolderCatalog.folderDefaults(tasks);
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
      $('station-send').disabled = saving || !(attachments.length || input.value.trim());
      $('station-preview').hidden = !attachments.length;
      input.placeholder = attachments.length ? (attachments.length > 1 ? '给这 ' + attachments.length + ' 张图片添加说明…' : '给图片留一句话…') : '记下一句话，或粘贴图片、链接…';
      input.style.height = 'auto';
      input.style.height = Math.min(120, input.scrollHeight) + 'px';
    }
    const previews = $('station-preview');
    function appendImage(entry) {
      const button = document.createElement('button');
      button.type = 'button';
      button.title = '移除图片';
      const img = document.createElement('img');
      img.alt = entry.file?.name || '剪贴板图片';
      if (entry.preview) img.src = entry.preview;
      button.setAttribute('aria-label', '移除图片 ' + img.alt);
      button.innerHTML = window.suiraIcons.svg('dismiss');
      button.prepend(img);
      button.onclick = () => {
        if (saving) return;
        attachments.splice(attachments.indexOf(entry), 1);
        if (entry.file) URL.revokeObjectURL(entry.preview);
        button.remove();
        paint();
        input.focus();
      };
      attachments.push(entry);
      previews.append(button);
      paint();
      previews.scrollLeft = previews.scrollWidth;
    }
    function attach(files) {
      if (!files.length || saving) return;
      if (attachments.length + files.length > 12) return report(Error('一次最多收集 12 张图片'));
      if (files.some(file => !/^image\/(png|jpeg|webp|gif)$/i.test(file.type))) return report(Error('请选择 PNG、JPEG、WebP 或 GIF 图片'));
      if (files.some(file => file.size > 32 * 1024 * 1024)) return report(Error('单张图片不能超过 32 MB'));
      const bytes = attachments.reduce((n, entry) => n + (entry.file?.size || 0), 0);
      if (files.reduce((n, file) => n + file.size, bytes) > 64 * 1024 * 1024) return report(Error('每次最多收集 64 MB 图片，请分批添加'));
      for (const file of files) appendImage({ file, preview: URL.createObjectURL(file) });
      input.focus();
    }
    function clearImage() {
      for (const entry of attachments.splice(0)) if (entry.file) URL.revokeObjectURL(entry.preview);
      previews.replaceChildren();
      paint();
    }
    input.parentElement.onclick = e => {
      if (e.target === e.currentTarget) input.focus();
    };
    $('station-attach').onclick = () => $('station-file').click();
    $('station-file').onchange = e => { attach(Array.from(e.target.files)); e.target.value = ''; };
    function canAttach() {
      return !saving && !station.hidden && station.getClientRects().length > 0 &&
        !document.querySelector('dialog[open]') && $('modal').hidden && $('preview').hidden;
    }
    api.relay?.onRequest(({ kind, token, itemId, thumbnail }) => {
      if (kind !== 'station.image') return;
      const pasted = document.activeElement === input && canAttach();
      if (pasted && !attachments.some(entry => entry.imageId === itemId)) {
        if (attachments.length >= 12) return api.relay.reply({token,ok:false,error:'一次最多收集 12 张图片'});
        appendImage({ imageId: itemId, preview: thumbnail });
      }
      return api.relay.reply({ token, ok: true, pasted });
    });
    document.addEventListener('paste', e => {
      if (!canAttach() || (e.target !== input && e.target.closest('input,textarea,[contenteditable]'))) return;
      const files = Array.from(e.clipboardData.files).filter(f => f.type.startsWith('image/'));
      if (files.length) { e.preventDefault(); attach(files); }
    });
    input.oninput = paint;
    input.onkeydown = e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('station-send').click(); }
      if (e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && e.key === 'ArrowDown') {
        e.preventDefault();
        if (e.repeat) return;
        const trigger = target.parentElement.querySelector('[role=combobox]');
        if (trigger) { trigger.focus(); trigger.click(); }
        else target.showPicker?.();
      }
    };
    $('station-compose').onsubmit = async e => {
      e.preventDefault();
      if (saving || !(attachments.length || input.value.trim())) return;
      saving = true;
      const controls = Array.from(e.target.elements);
      controls.forEach(c => c.disabled = true);
      try {
        const images = await Promise.all(attachments.map(async entry => entry.file
          ? { bytes: new Uint8Array(await entry.file.arrayBuffer()), mime: entry.file.type }
          : { imageId: entry.imageId }));
        const result = checked(await api.tasks.collect({ taskId:target.value, text:input.value, images }));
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
      target.dispatchEvent(new Event("change",{bubbles:true}));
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
    const kinds = [...$('station-kinds').querySelectorAll('button')];
    let pickerVersion = 0;
    async function writingPicker(task) {
      const version = ++pickerVersion;
      $('station-picker-heading').textContent = task ? '关联到「' + task.title + '」' : '速记与文档';
      find.value = '';
      kinds.forEach((button,i) => {
        button.disabled = true;
        button.setAttribute('aria-pressed',String(i === 0));
        button.querySelector('small').textContent = '';
      });
      matches.textContent = '正在读取…';
      picker.showModal();
      const [notes, docs] = await Promise.all([api.notes.list(), api.workspace.list('markdown')]);
      if (!picker.open || version !== pickerVersion) return;
      const groups = [notes.map(n => ({ ...n, id:'note:' + n.id, meta:{ noteId:n.id } })), docs.slice()];
      // Keep the search and switcher still when the shorter list is active.
      matches.style.setProperty('--picker-rows', Math.min(8, Math.max(3,notes.length,docs.length)));
      groups.forEach(group => group.sort((a,b) => b.updatedAt - a.updatedAt));
      const linked = new Set(task?.itemIds);
      let active = notes.length || !docs.length ? 0 : 1;
      let results;
      function search() {
        const q = find.value.trim().toLowerCase();
        results = groups.map(group => q ? group.filter(a =>
          [a.title, a.text].some(s => s?.toLowerCase().includes(q))) : group);
        kinds.forEach((button,i) => { button.querySelector('small').textContent = results[i].length; });
        renderGroup();
      }
      function renderGroup() {
        kinds.forEach((button,i) => button.setAttribute('aria-pressed',String(i === active)));
        matches.replaceChildren();
        matches.scrollTop = 0;
        const label = active ? '文档' : '速记';
        for (const a of results[active]) {
          const button = document.createElement('button');
          button.disabled = linked.has(a.id);
          button.title = a.title || '未命名' + label;
          button.innerHTML = '<span>' + esc(button.title) +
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
        if (!matches.children.length) matches.textContent = (find.value.trim() ? '未找到匹配的' : '还没有') + label;
      }
      kinds.forEach((button,i) => {
        button.disabled = false;
        button.onclick = () => { active = i; renderGroup(); };
      });
      find.oninput = search;
      search();
    }
    $('station-dismiss').onclick = () => picker.close();
    picker.onclose = () => {
      pickerVersion++;
      find.oninput = null;
      kinds.forEach(button => { button.onclick = null; });
      matches.replaceChildren();
    };
    $('station-link').onclick = () => writingPicker(selectedTask()).catch(e => { picker.close(); report(e); });
    $('library-writing').onclick = () => writingPicker(null).catch(e => { picker.close(); report(e); });
    return { sync, render, decorate, focusCurrent, showAll, showHome, act, remember(id) { last = id; }, get home() { return home; } };
  }
  return { mount };
})();
