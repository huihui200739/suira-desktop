'use strict';

(() => {
  const $ = (sel) => document.querySelector(sel);
  const api = window.suira?.ocrWindow;

  const imgEl = $('#ocr-win-img');
  const canvasWrap = $('#ocr-win-canvas-wrap');
  const viewportEl = $('#ocr-win-viewport');
  const liveLayerEl = $('#ocr-win-live');
  const editorEl = $('#ocr-win-editor');
  const metaEl = $('#ocr-win-meta');
  const statusEl = $('#ocr-win-status');
  const zoomReadoutEl = $('#ocr-zoom-reset');
  const editToggleBtn = $('#ocr-edit-toggle');
  const pinToggleBtn = $('#ocr-pin-toggle');
  const tabsEl = $('#ocr-right-tabs');
  const translateBtn = $('#ocr-translate-btn');

  const state = {
    seq: 0,
    translateOpRev: 0,
    editRev: 0,
    dataUrl: '',
    naturalW: 0,
    naturalH: 0,
    zoom: 1,
    fitZoom: 1,
    boxes: [],
    mode: 'live',
    activeTab: 'source',
    sourceText: '',
    translatedText: '',
    editable: true,
    pinned: false,
    translating: false
  };

  let statusTimer = null;
  function setStatus(message, tone = '') {
    clearTimeout(statusTimer);
    if (!statusEl) return;
    statusEl.textContent = String(message || '');
    statusEl.dataset.tone = tone;
    if (message) {
      statusTimer = setTimeout(() => {
        statusEl.textContent = '';
        statusEl.dataset.tone = '';
      }, 2600);
    }
  }

  function currentText() {
    return editorEl ? editorEl.value : '';
  }

  function updateMeta() {
    const val = currentText();
    const lines = val ? val.split(/\r?\n/).filter((l) => l.trim()).length : 0;
    const chars = val.replace(/\s+/g, '').length;
    if (metaEl) metaEl.textContent = `${lines} 行 · ${chars} 字`;
  }

  function syncTabs() {
    const hasTrans = Boolean(state.translatedText.trim() || state.boxes.some((b) => b.translated));
    if (tabsEl) tabsEl.hidden = !hasTrans;
    tabsEl?.querySelectorAll('.ocr-tab').forEach((btn) => {
      const active = btn.dataset.tab === state.activeTab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  function syncEditState() {
    if (!editorEl || !editToggleBtn) return;
    editorEl.readOnly = !state.editable;
    editToggleBtn.classList.toggle('is-active', state.editable);
    editToggleBtn.setAttribute('aria-pressed', String(state.editable));
  }

  function syncPinState() {
    if (!pinToggleBtn) return;
    pinToggleBtn.classList.toggle('is-active', state.pinned);
    pinToggleBtn.setAttribute('aria-pressed', String(state.pinned));
    pinToggleBtn.title = state.pinned ? '取消置顶' : '窗口置顶';
  }

  function renderLiveOverlay() {
    if (!liveLayerEl || !window.SuiraLiveText || !state.boxes.length || !state.naturalW || !state.naturalH) {
      if (liveLayerEl) {
        liveLayerEl.hidden = true;
        liveLayerEl.replaceChildren();
      }
      return;
    }
    const w = Math.max(1, Math.round(state.naturalW * state.zoom));
    const h = Math.max(1, Math.round(state.naturalH * state.zoom));
    window.SuiraLiveText.renderLiveLayerDom({
      layerEl: liveLayerEl,
      boxes: state.boxes,
      fitRect: { x: 0, y: 0, w, h },
      mode: state.mode,
      variant: 'spotlight',
      showBar: false,
      showTranslateFab: true,
      busy: state.translating,
      onAction: handleLiveAction
    });
  }

  function applyZoom(nextZoom) {
    if (!state.naturalW || !state.naturalH) return;
    const minZoom = Math.min(0.2, Math.max(0.05, state.fitZoom || 0.2));
    state.zoom = Math.max(minZoom, Math.min(4, Number(nextZoom) || 1));
    const w = Math.max(1, Math.round(state.naturalW * state.zoom));
    const h = Math.max(1, Math.round(state.naturalH * state.zoom));
    imgEl.style.width = `${w}px`;
    imgEl.style.height = `${h}px`;
    canvasWrap.style.width = `${w}px`;
    canvasWrap.style.height = `${h}px`;
    if (zoomReadoutEl) zoomReadoutEl.textContent = `${Math.round(state.zoom * 100)}%`;
    renderLiveOverlay();
  }

  function fitToViewport() {
    if (!state.naturalW || !state.naturalH || !viewportEl) return;
    const availW = Math.max(120, viewportEl.clientWidth - 48);
    const availH = Math.max(120, viewportEl.clientHeight - 92);
    state.fitZoom = Math.max(0.05, Math.min(1, availW / state.naturalW, availH / state.naturalH));
    applyZoom(state.fitZoom);
  }

  async function runTranslateToggle() {
    if (state.translating) return;
    if (state.mode === 'translate') {
      state.mode = 'live';
      if (state.activeTab === 'translated') {
        state.activeTab = 'source';
        editorEl.value = state.sourceText;
      }
      syncTabs();
      updateMeta();
      renderLiveOverlay();
      setStatus('已切回原图与原文');
      return;
    }

    const reqSeq = state.seq;
    const opRev = ++state.translateOpRev;
    const needBoxes = state.boxes.length > 0 && state.boxes.some((b) => !b.translated);
    const needPlain = !state.boxes.length && !state.translatedText.trim();

    if (needBoxes || needPlain) {
      state.translating = true;
      if (translateBtn) translateBtn.disabled = true;
      renderLiveOverlay();
      setStatus('正在翻译…');
      try {
        const status = await window.suira?.translate?.status?.();
        if (reqSeq !== state.seq || opRev !== state.translateOpRev) return;
        if (!status?.configured) {
          setStatus('请先在设置中配置翻译服务', 'error');
          return;
        }
        if (state.boxes.length && window.SuiraLiveText) {
          const packed = window.SuiraLiveText.packTranslationLines(state.boxes);
          const target = window.SuiraTranslateLanguage.defaultTarget(state.boxes.map((b) => b.text).join('\n'));
          const res = await window.suira.translate.run({ text: packed, source: 'auto', target });
          if (reqSeq !== state.seq || opRev !== state.translateOpRev) return;
          if (!res?.ok) throw new Error(res?.error || '翻译失败');
          const unpacked = window.SuiraLiveText.unpackTranslationLines(
            typeof res.rawText === 'string' ? res.rawText : res.text,
            state.boxes
          );
          state.boxes.forEach((b, i) => { b.translated = (unpacked[i] || b.text).trim(); });
          state.translatedText = state.boxes.map((b) => b.translated || b.text).join('\n');
        } else {
          const text = state.sourceText.trim();
          if (!text) { setStatus('没有可翻译的文字', 'error'); return; }
          const target = window.SuiraTranslateLanguage.defaultTarget(text);
          const res = await window.suira.translate.run({ text, source: 'auto', target });
          if (reqSeq !== state.seq || opRev !== state.translateOpRev) return;
          if (!res?.ok) throw new Error(res?.error || '翻译失败');
          state.translatedText = String(res.text || '').trim();
        }
      } catch (error) {
        if (reqSeq === state.seq && opRev === state.translateOpRev) {
          setStatus(error?.message || '翻译失败', 'error');
        }
        return;
      } finally {
        if (reqSeq === state.seq && opRev === state.translateOpRev) {
          state.translating = false;
          if (translateBtn) translateBtn.disabled = false;
          renderLiveOverlay();
        }
      }
    }

    if (reqSeq !== state.seq || opRev !== state.translateOpRev) return;
    state.mode = 'translate';
    if (state.translatedText.trim()) {
      state.activeTab = 'translated';
      editorEl.value = state.translatedText;
      state.editRev += 1;
    }
    syncTabs();
    updateMeta();
    renderLiveOverlay();
    setStatus('已原地显示译文，再点蓝钮切回原图', 'ok');
  }

  function handleLiveAction(action) {
    if (action === 'toggle-translate') {
      void runTranslateToggle();
    }
  }

  function loadPayload(data) {
    if (!data) return;
    const incomingSeq = Number(data.seq) || 0;
    if (incomingSeq && incomingSeq <= state.seq) return;
    state.seq = incomingSeq;
    state.translateOpRev += 1;
    state.editRev += 1;
    state.translating = false;
    if (translateBtn) translateBtn.disabled = false;
    state.dataUrl = String(data.dataUrl || '');
    state.boxes = Array.isArray(data.boxes) ? data.boxes.map((b) => ({ ...b })) : [];
    state.mode = data.mode === 'translate' ? 'translate' : 'live';
    state.sourceText = String(data.text || state.boxes.map((b) => b.text).join('\n'));
    state.translatedText = String(data.translatedText || '');
    state.pinned = Boolean(data.pinned);
    state.activeTab = state.mode === 'translate' && state.translatedText.trim() ? 'translated' : 'source';

    editorEl.value = state.activeTab === 'translated' ? state.translatedText : state.sourceText;
    syncTabs();
    syncEditState();
    syncPinState();
    updateMeta();

    if (state.dataUrl) {
      imgEl.onload = () => {
        state.naturalW = imgEl.naturalWidth || Number(data.width) || 1;
        state.naturalH = imgEl.naturalHeight || Number(data.height) || 1;
        fitToViewport();
      };
      imgEl.src = state.dataUrl;
    } else {
      imgEl.removeAttribute('src');
      state.naturalW = 0;
      state.naturalH = 0;
      renderLiveOverlay();
    }
  }

  editorEl?.addEventListener('input', () => {
    state.editRev += 1;
    if (state.activeTab === 'translated') state.translatedText = editorEl.value;
    else state.sourceText = editorEl.value;
    updateMeta();
  });

  tabsEl?.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-tab]');
    if (!btn) return;
    const next = btn.dataset.tab;
    if (next !== 'source' && next !== 'translated') return;
    state.activeTab = next;
    editorEl.value = next === 'translated' ? state.translatedText : state.sourceText;
    syncTabs();
    updateMeta();
  });

  editToggleBtn?.addEventListener('click', () => {
    state.editable = !state.editable;
    syncEditState();
    if (state.editable) {
      editorEl.focus();
      setStatus('已进入编辑模式');
    } else {
      setStatus('已切为只读选择模式');
    }
  });

  pinToggleBtn?.addEventListener('click', async () => {
    try {
      const res = await api?.setPinned?.(!state.pinned);
      if (res?.ok) {
        state.pinned = Boolean(res.pinned);
        syncPinState();
        setStatus(state.pinned ? '已置顶窗口' : '已取消置顶');
      } else if (res?.error) {
        setStatus(res.error, 'error');
      }
    } catch (error) {
      setStatus(error?.message || '置顶切换失败', 'error');
    }
  });

  $('#ocr-zoom-out')?.addEventListener('click', () => applyZoom(state.zoom / 1.18));
  $('#ocr-zoom-in')?.addEventListener('click', () => applyZoom(state.zoom * 1.18));
  $('#ocr-zoom-reset')?.addEventListener('click', () => applyZoom(1));
  $('#ocr-zoom-fit')?.addEventListener('click', () => fitToViewport());

  viewportEl?.addEventListener('wheel', (event) => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    applyZoom(event.deltaY < 0 ? state.zoom * 1.12 : state.zoom / 1.12);
  }, { passive: false });

  $('#ocr-merge-btn')?.addEventListener('click', () => {
    const text = currentText();
    if (!text.trim()) return;
    const merged = text
      .replace(/\r\n/g, '\n')
      .split(/\n{2,}/)
      .map((para) => para
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .reduce((acc, line) => {
          if (!acc) return line;
          const joiner = /[\u4e00-\u9fff]$/.test(acc) && /^[\u4e00-\u9fff]/.test(line) ? '' : ' ';
          return acc + joiner + line;
        }, ''))
      .filter(Boolean)
      .join('\n\n');
    editorEl.value = window.SuiraTextSpacing ? window.SuiraTextSpacing.compactCapture(merged) : merged;
    editorEl.dispatchEvent(new Event('input'));
    setStatus('已合并断行', 'ok');
  });

  $('#ocr-table-btn')?.addEventListener('click', async (event) => {
    const reqSeq = state.seq;
    const reqTab = state.activeTab;
    const reqEditRev = state.editRev;
    const copyFormat = event.shiftKey ? 'markdown' : 'excel';
    const payload = state.boxes.length
      ? { boxes: state.boxes, copyFormat }
      : { dataUrl: state.dataUrl, copyFormat };
    setStatus('正在分析表格结构…');
    let res;
    try {
      res = await window.suira?.ocr?.extractTable?.(payload);
    } catch (error) {
      if (reqSeq !== state.seq) return;
      setStatus(error?.message || '提取表格失败', 'error');
      return;
    }
    if (reqSeq !== state.seq) return;
    if (!res?.ok) { setStatus(res?.error || '未检测到表格结构', 'error'); return; }
    const canWriteEditor = reqTab === state.activeTab && reqEditRev === state.editRev;
    if (res.isTable) {
      if (canWriteEditor) {
        editorEl.value = res.markdown || res.tsv;
        editorEl.dispatchEvent(new Event('input'));
      }
      setStatus(
        copyFormat === 'markdown'
          ? `已提取 ${res.rowCount}×${res.colCount} 表格并复制 Markdown`
          : `已提取 ${res.rowCount}×${res.colCount} 表格，可直接粘进 Excel`,
        'ok'
      );
    } else if (res.code) {
      if (canWriteEditor) {
        editorEl.value = res.code;
        editorEl.dispatchEvent(new Event('input'));
      }
      setStatus('已按缩进还原代码并复制', 'ok');
    } else {
      setStatus('未检测到明显表格结构', 'error');
    }
  });

  translateBtn?.addEventListener('click', () => { void runTranslateToggle(); });

  $('#ocr-shelf-btn')?.addEventListener('click', async () => {
    const text = currentText().trim();
    if (!text) { setStatus('没有可加入的文字', 'error'); return; }
    try {
      const res = await api?.toShelf?.({
        text,
        title: state.activeTab === 'translated' ? '截图译文' : '提取文字',
        translated: state.activeTab === 'translated'
      });
      if (res?.ok) setStatus('已加入任务匣', 'ok');
      else setStatus(res?.error || '加入任务匣失败', 'error');
    } catch (error) {
      setStatus(error?.message || '加入任务匣失败', 'error');
    }
  });

  $('#ocr-copy-all')?.addEventListener('click', async () => {
    const text = currentText();
    if (!text.trim()) { setStatus('没有可复制的文字', 'error'); return; }
    try {
      const res = await api?.copyText?.(text);
      if (res?.ok) setStatus(`已复制全文（${text.length} 字）`, 'ok');
      else setStatus(res?.error || '复制失败', 'error');
    } catch (error) {
      setStatus(error?.message || '复制失败', 'error');
    }
  });

  $('#ocr-win-min')?.addEventListener('click', () => window.suira?.window?.minimize?.());
  $('#ocr-win-max')?.addEventListener('click', () => window.suira?.window?.maximize?.());
  $('#ocr-win-close')?.addEventListener('click', () => window.suira?.window?.close?.());

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      window.suira?.window?.close?.();
    }
  });

  if (typeof ResizeObserver === 'function' && viewportEl) {
    let raf = 0;
    const ro = new ResizeObserver(() => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (Math.abs(state.zoom - state.fitZoom) < 0.02) fitToViewport();
      });
    });
    ro.observe(viewportEl);
  }

  api?.onData?.((data) => loadPayload(data));
  api?.getData?.().then((res) => { if (res?.ok) loadPayload(res); }).catch(() => {});
})();
