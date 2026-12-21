'use strict';

(() => {
  const $ = (sel) => document.querySelector(sel);
  const api = window.suira?.stepshot;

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

  function syncControls() {
    const shell = $('#ss-shell');
    const rec = Boolean(state.status.recording);
    const hasSteps = state.steps.length > 0;
    shell.dataset.state = rec ? 'recording' : hasSteps ? 'review' : 'idle';
    $('#ss-counter').innerHTML = `已捕获 <b>${state.steps.length}</b> 步`;
    $('#ss-subtitle').textContent = rec
      ? '正在后台捕获全局左键点击… 请直接去目标软件中点击操作，完成后点「停止录制」'
      : hasSteps
        ? '可编辑每步文字说明、删除误点或调换顺序，一键生成图文 SOP 或步骤长图'
        : '点击「开始捕手」后正常操作鼠标，左键操作会截取当前屏幕并加上步骤序号';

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
      upBtn.onclick = () => moveStep(idx, idx - 1);

      const downBtn = document.createElement('button');
      downBtn.type = 'button';
      downBtn.className = 'ss-mini-btn';
      downBtn.textContent = '下移';
      downBtn.disabled = state.status.recording || idx === state.steps.length - 1;
      downBtn.onclick = () => moveStep(idx, idx + 1);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'ss-mini-btn is-danger';
      delBtn.textContent = '删除';
      delBtn.disabled = state.status.recording;
      delBtn.onclick = () => deleteStep(step.id);

      tools.append(upBtn, downBtn, delBtn);
      head.append(badge, win, tools);

      const textarea = document.createElement('textarea');
      textarea.className = 'ss-caption-input';
      textarea.value = step.caption || '';
      textarea.placeholder = `输入步骤 ${step.index} 说明…`;
      textarea.disabled = state.status.recording;
      textarea.addEventListener('change', async () => {
        const next = textarea.value.trim();
        if (!next) {
          textarea.value = step.caption || '';
          return;
        }
        const res = await api.updateStep({ id: step.id, caption: next });
        if (res?.ok) {
          step.caption = next;
          showToast(`已更新步骤 ${step.index} 文案`, 'ok');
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
      showToast('已调整步骤顺序并重绘序号章', 'ok');
    }
  }

  async function deleteStep(id) {
    const res = await api.deleteStep({ id });
    if (res?.ok) {
      if (res.status) state.status = res.status;
      if (Array.isArray(res.steps)) state.steps = res.steps;
      renderSteps();
      showToast('已删除误点步骤并重新编号', 'ok');
    }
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
    $('#ss-start').addEventListener('click', async () => {
      showToast('正在启动全局点击捕获…');
      const res = await api.start();
      if (!res?.ok) {
        showToast(res?.error || '启动录制失败', 'error');
        return;
      }
      state.status = { state: res.state, recording: res.recording, stepCount: res.stepCount };
      if (Array.isArray(res.steps)) state.steps = res.steps;
      renderSteps();
      showToast('步骤捕手已开始：直接点击目标应用即可自动截帧', 'ok');
    });

    $('#ss-stop').addEventListener('click', async () => {
      const res = await api.stop();
      if (res?.ok) {
        state.status = { state: res.state, recording: res.recording, stepCount: res.stepCount };
        if (Array.isArray(res.steps)) state.steps = res.steps;
        renderSteps();
        showToast(`录制已停止，共捕获 ${state.steps.length} 步`, 'ok');
      }
    });

    $('#ss-clear').addEventListener('click', async () => {
      const res = await api.clear();
      if (res?.ok) {
        state.status = res.status || { state: 'idle', recording: false, stepCount: 0 };
        state.steps = [];
        renderSteps();
        showToast('已清空当前步骤');
      }
    });

    $('#ss-copy-long').addEventListener('click', async () => {
      showToast('正在拼接高清步骤长图…');
      const res = await api.copyLongImage({ title: currentTitle() });
      if (res?.ok) showToast(`已复制 ${res.stepCount} 步长图 (${res.width}×${res.height}) 到剪贴板`, 'ok');
      else showToast(res?.error || '复制长图失败', 'error');
    });

    $('#ss-save-long').addEventListener('click', async () => {
      const res = await api.exportLongImage({ title: currentTitle() });
      if (res?.ok) showToast(`已保存步骤长图到 ${res.filePath}`, 'ok');
      else if (!res?.canceled) showToast(res?.error || '保存长图失败', 'error');
    });

    $('#ss-pdf').addEventListener('click', async () => {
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

    $('#ss-export-md').addEventListener('click', async () => {
      const res = await api.exportMarkdown({ title: currentTitle() });
      if (res?.ok) showToast(`已导出 ${res.stepCount} 步图文 SOP 到 ${res.filePath}`, 'ok');
      else if (!res?.canceled) showToast(res?.error || '导出 Markdown 失败', 'error');
    });

    $('#ss-open-md').addEventListener('click', async () => {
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
        showToast(`已自动捕获第 ${payload.step.index} 步`, 'ok');
      }
    });
    api.onStatus?.((status) => {
      if (status) {
        state.status = status;
        renderSteps();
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
