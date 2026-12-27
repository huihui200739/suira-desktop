'use strict';

window.SuiraFolderStyle = (() => {
  const { tones, stickers, finishes, normalize } = window.SuiraFolderCatalog;
  const originals = ['photo', 'camera', 'leaf'];
  const defaultStyle = i => ({
    tone:['lilac','lake','honey'][i % 3], sticker:originals[i % 3], finish:'cut'
  });
  const src = key => (originals.includes(key) ? 'station-' : 'stickers/') + key + '.svg';
  const badge = ({sticker,finish}) => sticker === 'none' ? '' :
    '<span class="badge" data-finish="' + finish + '"><img alt="" src="' + src(sticker) + '"></span>';

  function pocket(input) {
    const style = normalize(input);
    return style ? badge(style) : null;
  }
  function button(open) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'folder-edit';
    btn.setAttribute('aria-label', btn.title = '装饰文件夹');
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 3a9 9 0 1 0 0 18c4 0-2-6 3-6h2c7 0 4-12-5-12Z"/><circle cx="7" cy="12" r="1"/><circle cx="11" cy="8" r="1"/><circle cx="16" cy="10" r="1"/></svg>';
    btn.onclick = open;
    return btn;
  }

  function mount(stack, refresh, report) {
    const el = key => document.getElementById('folder-' + key);
    const dialog = el('style');
    let task, fallback, draft, reset, busy = false;
    const choices = [];
    function select(group, key) {
      draft[group] = key;
      reset = false;
      paint();
    }
    function options(container, group, values) {
      for (const [key, label] of Object.entries(values)) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.dataset[group] = key;
        btn.title = label;
        btn.setAttribute('aria-label', label);
        if (group === 'tone') btn.dataset.paint = key;
        if (group === 'finish') btn.textContent = label;
        if (group === 'sticker') {
          const img = new Image();
          img.src = src(key);
          img.alt = '';
          btn.append(img);
        }
        btn.onclick = () => select(group, key);
        choices.push({ btn, group, key });
        el(container).append(btn);
      }
    }
    function paint() {
      el('preview').dataset.paint = draft.tone;
      el('sample').innerHTML = stack(task, draft);
      const bare = draft.sticker === 'none';
      el('caption').textContent = tones[draft.tone] + ' · ' + (bare ? '无贴纸' : stickers[draft.sticker] + ' · ' + finishes[draft.finish]);
      el('bare').setAttribute('aria-pressed', String(bare));
      for (const {btn,group,key} of choices) {
        const pressed = draft[group] === key;
        btn.setAttribute('aria-pressed', String(pressed));
        // One tab stop per group. Arrow keys explore the visible rows.
        btn.tabIndex = pressed || (bare && group === 'sticker' && key === originals[0]) ? 0 : -1;
        btn.disabled = group === 'finish' && bare;
      }
    }
    const pick = values => {
      const keys = Object.keys(values);
      return keys[Math.floor(Math.random() * keys.length)];
    };
    el('shuffle').onclick = () => {
      draft = { tone:pick(tones), sticker:pick(stickers), finish:pick(finishes) };
      reset = false;
      paint();
    };
    el('bare').onclick = () => select('sticker','none');
    el('reset').onclick = () => { draft = {...fallback}; reset = true; paint(); };
    el('cancel').onclick = () => dialog.close();
    dialog.oncancel = event => { if (busy) event.preventDefault(); };
    dialog.onclose = () => { task = null; el('sample').replaceChildren(); };
    dialog.onkeydown = event => {
      event.stopPropagation();
      const current = choices.find(choice => choice.btn === event.target);
      if (!current || event.altKey || event.ctrlKey || event.metaKey) return;
      const row = choices.filter(choice => choice.group === current.group);
      const columns = current.group === 'sticker' ? 6 : 1;
      const delta = {ArrowRight:1,ArrowLeft:-1,ArrowDown:columns,ArrowUp:-columns}[event.key];
      if (!delta) return;
      event.preventDefault();
      const next = row[(row.indexOf(current) + delta + row.length) % row.length];
      next.btn.focus();
      select(next.group, next.key);
    };
    el('save').onclick = async () => {
      if (busy) return;
      busy = true;
      dialog.inert = true;
      try {
        const result = await window.suira.tasks.decorate({id:task.id, style:reset ? null : draft});
        if (!result?.ok) throw Error(result?.error || '保存外观失败');
        dialog.close();
        await refresh();
      } catch (error) {
        if (dialog.open) el('error').textContent = error.message;
        else report(error);
      } finally {
        busy = false;
        dialog.inert = false;
      }
    };
    return (current, original) => {
      if (dialog.open || busy) return;
      if (!choices.length) {
        options('tones','tone',tones);
        options('finishes','finish',finishes);
        options('stickers','sticker',stickers);
      }
      task = current;
      fallback = original;
      draft = normalize(task.folderStyle) || {...fallback};
      reset = false;
      el('name').textContent = task.title;
      el('error').textContent = '';
      paint();
      dialog.showModal();
      el('tones').querySelector('[aria-pressed=true]').focus({preventScroll:true});
    };
  }
  return { defaultStyle, badge, pocket, button, mount };
})();
