'use strict';

(() => {
  const $ = (sel) => document.querySelector(sel);
  const api = window.suira?.stepshot;
  const idleHeading = $('#ss-empty b').textContent;
  const idleDescription = $('#ss-empty p').textContent;

  const state = {
    status: { state: 'idle', recording: false, stepCount: 0 },
    steps: []
  };

  function showToast(message, tone = '') {
    const el = $('#ss-toast');
    if (!el) return;
    el.textContent = String(message || '');
    el.dataset.tone = tone;
  }

  function applyTheme(themeState) {
    if (!themeState) return;
    window.SuiraTheme?.apply?.(themeState);
    if (!window.SuiraTheme && themeState.preset) document.documentElement.dataset.theme = themeState.preset;
  }

  // Keep local edits until the main process acknowledges that exact version.
  const drafts = new Map();
  const saves = new Map();
  let busy = false;
  window.addEventListener('beforeunload', event => {
    if (!drafts.size) return;
    event.preventDefault();
    event.returnValue = false;
  });

  async function saveCaption(id) {
    if (saves.has(id)) return saves.get(id);
    const task = (async () => {
      while (drafts.has(id)) {
        const text = drafts.get(id);
        try {
          if (!text.trim()) throw Error('步骤说明不能为空');
          const res = await api.updateStep({ id, caption: text });
          if (!res?.ok) throw Error(res?.error);
          const step = state.steps.find(item => item.id === id);
          if (step) step.caption = res.step?.caption || text.trim();
          if (drafts.get(id) === text) drafts.delete(id);
        } catch {
          showToast(text.trim() ? '说明未保存，请按 Ctrl+Enter 重试。' : '请填写步骤说明。', 'error');
          return false;
        }
      }
      showToast('已保存步骤说明', 'ok');
      return true;
    })();
    saves.set(id, task);
    try { return await task; } finally { saves.delete(id); }
  }

  async function runAction(action) {
    if (busy) return;
    busy = true;
    const shell = $('#ss-shell');
    const fields = shell.querySelectorAll('.ss-caption-input');
    fields.forEach(field => { field.readOnly = true; });
    shell.setAttribute('aria-busy', 'true');
    try {
      for (const id of drafts.keys()) {
        if (!await saveCaption(id)) {
          const field = [...shell.querySelectorAll('textarea')].find(el => el.closest('li').dataset.stepId === String(id));
          field?.focus();
          return;
        }
      }
      await action();
    } catch {
      showToast('操作失败，请重试。', 'error');
    } finally {
      busy = false;
      fields.forEach(field => { field.readOnly = false; });
      shell.removeAttribute('aria-busy');
    }
  }

  function syncControls() {
    const shell = $('#ss-shell');
    const rec = Boolean(state.status.recording);
    const hasSteps = state.steps.length > 0;
    shell.dataset.state = rec ? 'recording' : hasSteps ? 'review' : 'idle';
    $('#ss-counter').innerHTML = `已记录 <b>${state.steps.length}</b> 步`;
    const subtitle = $('#ss-subtitle');
    subtitle.textContent = rec ? '完成操作后，点「停止记录」'
      : hasSteps ? '编辑步骤，导出教程或长图' : '开始后，左键点击自动截图';
    subtitle.title = rec ? '正在记录其他应用中的左键点击。停止后可以编辑每个步骤。'
      : hasSteps ? '可修改步骤说明、删除多余步骤或调整顺序，再导出图文教程或步骤长图。'
      : '点击「开始记录」后，在目标应用中用鼠标左键操作。每一步都会自动截图并编号。';

    $('#ss-undo').hidden = rec || !state.status.canRestore;
    $('#ss-start').disabled = rec;
    $('#ss-stop').disabled = !rec;
    $('#ss-clear').disabled = rec || !hasSteps;
    $('#ss-copy-long').disabled = rec || !hasSteps;
    $('#ss-save-long').disabled = rec || !hasSteps;
    $('#ss-pdf').disabled = rec || !hasSteps;
    $('#ss-export-md').disabled = rec || !hasSteps;
    $('#ss-open-md').disabled = rec || !hasSteps;
  }

  function renderSteps() {
    syncControls();
    const list = $('#ss-list');
    const empty = $('#ss-empty');
    if (!state.steps.length) {
      empty.querySelector('b').textContent = state.status.recording ? '正在等待第一次点击' : idleHeading;
      empty.querySelector('p').textContent = state.status.recording
        ? '请在目标应用中点击鼠标左键。步骤捕手窗口内的点击不会被记录。'
        : idleDescription;
      empty.hidden = false;
      list.hidden = true;
      list.replaceChildren();
      return;
    }
    empty.hidden = true;
    list.hidden = false;
    const frag = document.createDocumentFragment();
    state.steps.forEach((step, idx) => {
      const li = document.createElement('li');
      li.className = 'ss-card';
      li.dataset.stepId = step.id;

      const img = document.createElement('img');
      img.className = 'ss-thumb';
      img.alt = `步骤 ${step.index}`;
      if (step.previewDataUrl) img.src = step.previewDataUrl;

      const body = document.createElement('div');
      body.className = 'ss-card-body';

      const head = document.createElement('div');
      head.className = 'ss-card-head';

      const badge = document.createElement('span');
      badge.className = 'ss-badge';
      badge.textContent = String(step.index);

      const win = document.createElement('span');
      win.className = 'ss-win';
      win.textContent = step.windowTitle || `坐标 (${step.clickX}, ${step.clickY})`;
      win.title = win.textContent;

      const tools = document.createElement('div');
      tools.className = 'ss-card-tools';

      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.className = 'ss-mini-btn';
      upBtn.textContent = '上移';
      upBtn.disabled = state.status.recording || idx === 0;
      upBtn.onclick = () => runAction(() => moveStep(idx, idx - 1));

      const downBtn = document.createElement('button');
      downBtn.type = 'button';
      downBtn.className = 'ss-mini-btn';
      downBtn.textContent = '下移';
      downBtn.disabled = state.status.recording || idx === state.steps.length - 1;
      downBtn.onclick = () => runAction(() => moveStep(idx, idx + 1));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'ss-mini-btn is-danger';
      delBtn.textContent = '删除';
      delBtn.disabled = state.status.recording;
      delBtn.onclick = () => runAction(() => deleteStep(step.id));

      tools.append(upBtn, downBtn, delBtn);
      head.append(badge, win, tools);

      const textarea = document.createElement('textarea');
      textarea.className = 'ss-caption-input';
      textarea.value = drafts.get(step.id) ?? step.caption ?? '';
      textarea.maxLength = 500;
      textarea.placeholder = `输入步骤 ${step.index} 说明…`;
      textarea.setAttribute('aria-label', `步骤 ${step.index} 说明`);
      textarea.disabled = state.status.recording;
      textarea.addEventListener('input', () => drafts.set(step.id, textarea.value));
      textarea.addEventListener('change', () => { if (drafts.has(step.id)) void saveCaption(step.id); });
      textarea.addEventListener('keydown', event => {
        if (event.ctrlKey && event.key === 'Enter' && !event.isComposing) {
          event.preventDefault();
          if (drafts.has(step.id)) void saveCaption(step.id);
        }
      });

      body.append(head, textarea);
      li.append(img, body);
      frag.appendChild(li);
    });
    list.replaceChildren(frag);
  }

  async function moveStep(fromIndex, toIndex) {
    const res = await api.moveStep({ fromIndex, toIndex });
    if (res?.ok && Array.isArray(res.steps)) {
      state.steps = res.steps;
      renderSteps();
      showToast('已调整步骤顺序', 'ok');
    } else showToast('调整失败，请重试。', 'error');
  }

  async function deleteStep(id) {
    const res = await api.deleteStep({ id });
    if (res?.ok) {
      if (res.status) state.status = res.status;
      if (Array.isArray(res.steps)) state.steps = res.steps;
      renderSteps();
      showToast('已删除步骤', 'ok');
      $('#ss-undo').focus();
    } else showToast('删除失败，请重试。', 'error');
  }

  async function refresh() {
    if (!api) return;
    const res = await api.state();
    if (res?.ok) {
      state.status = res.status || state.status;
      state.steps = Array.isArray(res.steps) ? res.steps : [];
      renderSteps();
    }
  }

  function currentTitle() {
    return ($('#ss-doc-title')?.value || '').trim() || '操作步骤指南';
  }

  function bindEvents() {
    if (!api) return;
    const bind = (id, action) => $(id).addEventListener('click', () => runAction(action));
    bind('#ss-undo', async () => {
      const res = await api.restoreStep();
      if (!res?.ok) return showToast(res?.error || '恢复失败，请重试。', 'error');
      state.status = res.status;
      state.steps = res.steps;
      renderSteps();
      const restored = [...$('#ss-list').children].find(item => item.dataset.stepId === String(res.restoredId));
      restored?.querySelector('textarea')?.focus();
      showToast('已恢复步骤', 'ok');
    });
    bind('#ss-start', async () => {
      showToast('正在准备记录…');
      const res = await api.start();
      if (!res?.ok) {
        showToast(res?.error || '无法开始记录，请重试。', 'error');
        return;
      }
      state.status = { state: res.state, recording: res.recording, stepCount: res.stepCount };
      if (Array.isArray(res.steps)) state.steps = res.steps;
      renderSteps();
      showToast('已开始记录，请在目标应用中操作', 'ok');
    });

    bind('#ss-stop', async () => {
      const res = await api.stop();
      if (res?.ok) {
        state.status = { state: res.state, recording: res.recording, stepCount: res.stepCount };
        if (Array.isArray(res.steps)) state.steps = res.steps;
        renderSteps();
        showToast(`已停止记录，共 ${state.steps.length} 步`, 'ok');
      } else showToast(res?.error || '无法停止记录，请重试。', 'error');
    });

    bind('#ss-clear', async () => {
      if (!window.confirm(`清空全部 ${state.steps.length} 个步骤？截图和步骤说明将无法恢复。`)) return;
      const res = await api.clear();
      if (res?.ok) {
        state.status = res.status || { state: 'idle', recording: false, stepCount: 0 };
        state.steps = [];
        renderSteps();
        showToast('已清空当前步骤');
      } else showToast('清空失败，请重试。', 'error');
    });

    bind('#ss-copy-long', async () => {
      showToast('正在拼接高清步骤长图…');
      const res = await api.copyLongImage({ title: currentTitle() });
      if (res?.ok) showToast(`已复制 ${res.stepCount} 步长图 (${res.width}×${res.height}) 到剪贴板`, 'ok');
      else showToast(res?.error || '复制长图失败', 'error');
    });

    bind('#ss-save-long', async () => {
      const res = await api.exportLongImage({ title: currentTitle() });
      if (res?.ok) showToast(`已保存步骤长图到 ${res.filePath}`, 'ok');
      else if (!res?.canceled) showToast(res?.error || '保存长图失败', 'error');
    });

    bind('#ss-pdf', async () => {
      if (!state.steps.length || document.getElementById('ss-paper')) return;
      const paper=document.createElement('div');
      paper.id='ss-paper';
      paper.className=$('#ss-template').value;
      const heading=document.createElement('h1');
      heading.textContent=currentTitle() || '操作指南';
      paper.append(heading);
      for (const [pos,step] of state.steps.entries()) {
        const section=document.createElement('section');
        const caption=document.createElement('h2');
        caption.textContent=String(step.index).padStart(2,'0')+'　'+($('#ss-list').querySelectorAll('textarea')[pos]?.value || step.caption || '操作步骤');
        const image=document.createElement('img');
        image.src=step.previewDataUrl;
        section.append(caption,image);
        paper.append(section);
      }
      document.body.append(paper);
      try {
        await Promise.all(Array.from(paper.querySelectorAll('img'),image=>image.decode()));
        const result=await api.exportPdf();
        if (!result?.canceled) showToast(result?.ok?'PDF 已保存':result?.error || '导出失败',result?.ok?'ok':'error');
      } catch { showToast('无法生成 PDF，请重试','error'); }
      finally { paper.remove(); }
    });

    bind('#ss-export-md', async () => {
      const res = await api.exportMarkdown({ title: currentTitle() });
      if (res?.ok) showToast(`已导出 ${res.stepCount} 步图文教程到 ${res.filePath}`, 'ok');
      else if (!res?.canceled) showToast(res?.error || '导出 Markdown 失败', 'error');
    });

    bind('#ss-open-md', async () => {
      showToast('正在生成教程并打开 Markdown 工作区…');
      const res = await api.openInMarkdown({ title: currentTitle() });
      if (res?.ok) showToast(`已在随序 Markdown 工作区打开 ${res.stepCount} 步图文教程`, 'ok');
      else showToast(res?.error || '打开 Markdown 工作区失败', 'error');
    });

    api.onStep?.((payload) => {
      if (payload?.status) state.status = payload.status;
      if (payload?.step) {
        state.steps.push(payload.step);
        renderSteps();
        showToast(`已记录第 ${payload.step.index} 步`, 'ok');
      }
    });
    api.onStatus?.((status) => {
      if (status) {
        const recordingChanged = Boolean(state.status.recording) !== Boolean(status.recording);
        state.status = status;
        if (recordingChanged) renderSteps();
        else syncControls();
      }
    });
    api.onError?.((payload) => {
      if (payload?.error) showToast(payload.error, 'error');
    });
  }

  window.suira?.theme?.state?.().then(applyTheme).catch(() => {});
  window.suira?.theme?.onChanged?.(applyTheme);
  bindEvents();
  refresh();
})();
