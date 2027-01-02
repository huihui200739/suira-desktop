'use strict';

(() => {
  const $ = (sel) => document.querySelector(sel);
  const api = window.suira?.ocrWindow;

  const titleEl = $('#ocr-win-title');
  const imgEl = $('#ocr-win-img');
  const canvasWrap = $('#ocr-win-canvas-wrap');
  const viewportEl = $('#ocr-win-viewport');
  const liveLayerEl = $('#ocr-win-live');
  const editorEl = $('#ocr-win-editor');
  const sourceEditorEl = $('#ocr-win-source-editor');
  const sourcePaneEl = $('#ocr-source-pane');
  const mainPaneLabelEl = $('#ocr-main-pane-label');
  const metaEl = $('#ocr-win-meta');
  const statusEl = $('#ocr-win-status');
  const zoomReadoutEl = $('#ocr-zoom-reset');
  const editToggleBtn = $('#ocr-edit-toggle');
  const pinToggleBtn = $('#ocr-pin-toggle');
  const tabsEl = $('#ocr-right-tabs');
  const langWrapEl = $('#ocr-lang-wrap');
  const targetLangEl = $('#ocr-target-lang');
  const toolsOcrEl = $('#ocr-tools-ocr');
  const toolsTranslateEl = $('#ocr-tools-translate');
  const translateBtn = $('#ocr-translate-btn');
  const retranslateBtn = $('#ocr-retranslate-btn');
  const copyImageBtn = $('#ocr-copy-image-btn');
  const tableBtn = $('#ocr-table-btn');
  const copyAllLabelEl = $('#ocr-copy-all-label');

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
    workspace: 'ocr', // 'ocr' | 'translate'
    mode: 'live', // 'live' | 'translate'
    overlayVisible: true,
    activeTab: 'source', // 'source' | 'translated' | 'bilingual'
    targetLang: 'zh',
    sourceText: '',
    unwrappedSourceText: '',
    translatedText: '',
    editable: true,
    pinned: false,
    translating: false
  };

  let statusTimer = null;
  let statusRevision = 0;
  let actionFeedback = null;
  let extracting = null;
  const tableProgress = '正在分析表格结构…';
  function renderStatus(message, tone = '') {
    if (!statusEl) return;
    const text = String(message || '');
    statusEl.textContent = tone === 'error' && !/[\u4e00-\u9fff]/.test(text)
      ? '未能完成操作，请重试。' : text;
    statusEl.title = statusEl.textContent;
    statusEl.dataset.tone = tone;
  }

  function setStatus(message, tone = '') {
    statusRevision++;
    actionFeedback?.reset?.();
    actionFeedback = null;
    clearTimeout(statusTimer);
    renderStatus(message, tone);
    if (message && tone !== 'error' && tone !== 'pending') {
      statusTimer = setTimeout(() => {
        actionFeedback = null;
        if (extracting) renderStatus(tableProgress, 'pending');
        else renderStatus('');
      }, 2600);
    }
  }

  function currentPrimaryText() {
    if (state.workspace === 'translate') {
      if (state.activeTab === 'source') return state.sourceText;
      return state.translatedText;
    }
    return editorEl ? editorEl.value : state.sourceText;
  }

  function updateMeta() {
    if (actionFeedback && !sameActionView(actionFeedback)) {
      if (extracting) setStatus(tableProgress, 'pending');
      else setStatus('');
    }
    const val = currentPrimaryText();
    const lines = val ? val.split(/\r?\n/).filter((l) => l.trim()).length : 0;
    const chars = val.replace(/\s+/g, '').length;
    $('#ocr-copy-all').disabled = !val.trim();
    if (metaEl) metaEl.textContent = `${lines} 行 · ${chars} 字`;
    $('#ocr-history').hidden = state.workspace === 'translate';
    $('#ocr-undo').disabled = !past.length || !state.editable;
    $('#ocr-redo').disabled = !future.length || !state.editable;
    $('#ocr-source-kind').textContent = sourceEditedByUser ? '已校正' : beforeMerge !== null ? '已合并换行' : '识别原文';
  }

  function syncWorkspaceChrome() {
    const isTranslateWorkspace = state.workspace === 'translate';
    $('#ocr-win-shell').dataset.mode = state.workspace;
    editorEl.setAttribute('aria-label', isTranslateWorkspace ? (state.activeTab === 'source' ? '原文' : '译文') : '识别文字');
    if (titleEl) titleEl.textContent = isTranslateWorkspace ? '截图翻译结果' : '提取文字结果';
    document.title = isTranslateWorkspace ? '随序 · 截图翻译结果' : '随序 · 提取文字结果';
    if (tabsEl) tabsEl.hidden = !isTranslateWorkspace;
    if (langWrapEl) langWrapEl.hidden = !isTranslateWorkspace;
    if (editToggleBtn) editToggleBtn.hidden = isTranslateWorkspace;
    if (toolsOcrEl) toolsOcrEl.hidden = isTranslateWorkspace;
    if (toolsTranslateEl) toolsTranslateEl.hidden = !isTranslateWorkspace;
    if (targetLangEl && targetLangEl.value !== state.targetLang) {
      targetLangEl.value = state.targetLang;
    }
    if (copyImageBtn) {
      copyImageBtn.disabled = !state.dataUrl || !state.boxes.some((b) => b.translated);
    }
    if (copyAllLabelEl) {
      if (!isTranslateWorkspace) copyAllLabelEl.textContent = '复制全文';
      else if (state.activeTab === 'source') copyAllLabelEl.textContent = '复制原文';
      else copyAllLabelEl.textContent = '复制译文';
    }
  }

  function syncEditorViews() {
    const isTranslateWorkspace = state.workspace === 'translate';
    if (tabsEl) {
      tabsEl.querySelectorAll('.ocr-tab').forEach((btn) => {
        const active = btn.dataset.tab === state.activeTab;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
      });
    }
    if (isTranslateWorkspace && state.activeTab === 'bilingual') {
      if (sourcePaneEl) sourcePaneEl.hidden = false;
      if (mainPaneLabelEl) mainPaneLabelEl.hidden = false;
      if (sourceEditorEl) {
        sourceEditorEl.value = state.sourceText;
        sourceEditorEl.readOnly = false;
      }
      if (editorEl) {
        editorEl.value = state.translatedText;
        editorEl.placeholder = state.translating ? '正在翻译…' : '等待译文';
        editorEl.readOnly = false;
      }
    } else {
      if (sourcePaneEl) sourcePaneEl.hidden = true;
      if (mainPaneLabelEl) mainPaneLabelEl.hidden = true;
      if (editorEl) {
        const showTranslated = isTranslateWorkspace && state.activeTab === 'translated';
        editorEl.value = showTranslated ? state.translatedText : state.sourceText;
        editorEl.placeholder = showTranslated
          ? (state.translating ? '正在翻译…' : '暂无译文')
          : '未识别到文字';
        editorEl.readOnly = isTranslateWorkspace ? false : !state.editable;
      }
    }
    syncWorkspaceChrome();
    updateMeta();
  }

  function syncEditState() {
    if (!editorEl || !editToggleBtn) return;
    if (state.workspace !== 'translate') {
      editorEl.readOnly = !state.editable;
    }
    editToggleBtn.classList.toggle('is-active', state.editable);
    editToggleBtn.setAttribute('aria-pressed', String(state.editable));
    const label = editToggleBtn.querySelector('span');
    if (label) label.textContent = state.editable ? '完成编辑' : '编辑';
    editToggleBtn.title = state.editable ? '结束编辑，切为只读' : '编辑校对文本';
    updateMeta();
  }

  function syncMergeButton() {
    const btn = $('#ocr-merge-btn');
    const label = $('#ocr-merge-label');
    if (!btn) return;
    const isRestore = beforeMerge !== null;
    if (label) label.textContent = isRestore ? '还原换行' : '合并换行';
    btn.title = isRestore ? '还原合并前的文字和换行' : '智能合并断行并规范中英文空格';
    btn.setAttribute('aria-pressed', String(isRestore));
  }

  function syncPinState() {
    if (!pinToggleBtn) return;
    pinToggleBtn.classList.toggle('is-active', state.pinned);
    pinToggleBtn.setAttribute('aria-pressed', String(state.pinned));
    pinToggleBtn.title = state.pinned ? '取消置顶' : '窗口置顶';
  }

  function renderLiveOverlay() {
    const mode = $('#ocr-view-mode');
    if (mode) {
      const translated = state.workspace === 'translate';
      mode.hidden = !state.boxes.length || !state.naturalW || (translated && !state.boxes.some(b => b.translated));
      mode.disabled = state.translating;
      mode.textContent = state.overlayVisible ? (translated ? '原地译文' : '文字圈选') : '原图';
      mode.title = state.overlayVisible ? '点击查看原图' : (translated ? '显示原地译文' : '开启文字圈选');
      mode.setAttribute('aria-pressed', String(state.overlayVisible));
    }
    if (!liveLayerEl || !window.SuiraLiveText || !state.boxes.length || !state.naturalW || !state.naturalH) {
      if (liveLayerEl) {
        liveLayerEl.hidden = true;
        liveLayerEl.replaceChildren();
      }
      return;
    }
    const w = Math.max(1, Math.round(state.naturalW * state.zoom));
    const h = Math.max(1, Math.round(state.naturalH * state.zoom));
    const isTranslateWorkspace = state.workspace === 'translate';
    // Lay out translations at export resolution. Zoom the whole layer, never
    // reflow individual labels at a reduced viewport font size.
    const layerW = isTranslateWorkspace ? state.naturalW : w;
    const layerH = isTranslateWorkspace ? state.naturalH : h;
    Object.assign(liveLayerEl.style, {
      width:layerW+'px', height:layerH+'px', transformOrigin:'top left',
      transform:isTranslateWorkspace ? 'scale(' + w/layerW + ',' + h/layerH + ')' : 'none'
    });
    window.SuiraLiveText.renderLiveLayerDom({
      layerEl: liveLayerEl,
      boxes: state.boxes,
      fitRect: { x: 0, y: 0, w:layerW, h:layerH },
      mode: isTranslateWorkspace ? 'translate' : 'live',
      variant: 'spotlight',
      showBar: false,
      showTranslateFab: false,
      fabKind: isTranslateWorkspace ? 'translate-toggle' : 'live-toggle',
      overlayEnabled: state.overlayVisible,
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
    const availH = Math.max(120, viewportEl.clientHeight - 48);
    state.fitZoom = Math.max(0.05, Math.min(1, availW / state.naturalW, availH / state.naturalH));
    applyZoom(state.fitZoom);
  }

  function setTranslateBusy(busy) {
    state.translating = busy;
    if (translateBtn) translateBtn.disabled = busy;
    if (retranslateBtn) retranslateBtn.disabled = busy;
    if (targetLangEl) targetLangEl.disabled = busy;
    renderLiveOverlay();
  }

  async function executeTranslate({ force = false, targetLang = '' } = {}) {
    if (state.translating) return false;
    const reqSeq = state.seq;
    const opRev = ++state.translateOpRev;
    const reqEditRev = state.editRev;
    const chosenTarget = targetLang || state.targetLang || window.SuiraTranslateLanguage.defaultTarget(state.sourceText);

    let missing = 0;
    const rawLineText = state.boxes.map((b) => b.text).join('\n').trim();
    const paraSourceText = window.SuiraLiveText?.collectBoxText
      ? window.SuiraLiveText.collectBoxText(state.boxes, { translated: false, paragraphs: true })
      : rawLineText;
    const trimmedSource = state.sourceText.trim();
    const unwrappedSource = state.unwrappedSourceText.trim();
    const sourceEdited = state.boxes.length > 0 &&
      trimmedSource !== rawLineText &&
      trimmedSource !== paraSourceText &&
      (!unwrappedSource || trimmedSource !== unwrappedSource);
    const useBoxes = state.boxes.length > 0 && !sourceEdited && Boolean(window.SuiraLiveText);
    const needBoxes = useBoxes && (force || state.boxes.some((b) => !b.translated && !b.translatedMerged));
    const needPlain = !useBoxes && (force || !state.translatedText.trim());

    if (needBoxes || needPlain) {
      if (translationEditedByUser && !window.confirm('重新翻译会替换手动修改的译文。继续翻译吗？')) {
        targetLangEl.value = state.targetLang;
        return false;
      }
      setTranslateBusy(true);
      setStatus('正在翻译…');
      try {
        const status = await window.suira?.translate?.status?.();
        if (reqSeq !== state.seq || opRev !== state.translateOpRev) return false;
        if (!status?.configured) {
          setStatus('请先在设置中下载离线翻译包', 'error');
          return false;
        }
        if (useBoxes) {
          const groups = window.SuiraLiveText.groupBoxesIntoParagraphs(state.boxes);
          const packed = window.SuiraLiveText.packTranslationLines(groups);
          const res = await window.suira.translate.run({ text: packed, source: 'auto', target: chosenTarget });
          if (reqSeq !== state.seq || opRev !== state.translateOpRev) return false;
          if (!res?.ok) throw new Error(res?.error || '翻译失败，请检查离线翻译包后重试。');
          if (state.editRev !== reqEditRev) {
            setStatus('翻译期间检测到手动修改，已保留当前编辑内容');
            return false;
          }
          const unpacked = window.SuiraLiveText.unpackTranslationLines(
            typeof res.rawText === 'string' ? res.rawText : res.text,
            groups
          );
          missing = unpacked.missingCount || 0;
          window.SuiraLiveText.applyParagraphTranslations(state.boxes, groups, unpacked);
          state.sourceText = paraSourceText;
          state.translatedText = window.SuiraLiveText.collectBoxText(state.boxes, { translated: true });
        } else {
          const text = state.sourceText.trim();
          if (!text) { setStatus('没有可翻译的文字', 'error'); return false; }
          const res = await window.suira.translate.run({ text, source: 'auto', target: chosenTarget });
          if (reqSeq !== state.seq || opRev !== state.translateOpRev) return false;
          if (!res?.ok) throw new Error(res?.error || '翻译失败，请检查离线翻译包后重试。');
          if (state.editRev !== reqEditRev) {
            setStatus('翻译期间检测到手动修改，已保留当前编辑内容');
            return false;
          }
          // Source text diverged from OCR boxes: invalidate stale box translations so the image
          // overlay and "复制译图" cannot show outdated text from before user edits.
          state.boxes.forEach((b) => {
            b.translated = '';
            delete b.translatedRect;
            delete b.translatedMerged;
          });
          state.translatedText = String(res.text || '').trim();
        }
      } catch (error) {
        if (reqSeq === state.seq && opRev === state.translateOpRev) {
          setStatus(error?.message || '翻译失败，请检查离线翻译包后重试。', 'error');
        }
        return false;
      } finally {
        if (reqSeq === state.seq && opRev === state.translateOpRev) {
          targetLangEl.value = state.targetLang;
          setTranslateBusy(false);
        }
      }
    }

    if (reqSeq !== state.seq || opRev !== state.translateOpRev) return false;
    state.targetLang = chosenTarget;
    if (needBoxes || needPlain) translationEditedByUser = false;
    state.workspace = 'translate';
    state.mode = 'translate';
    state.overlayVisible = state.boxes.some((b) => Boolean(b.translated));
    if (state.activeTab === 'source') state.activeTab = 'translated';
    state.editRev += 1;
    syncEditorViews();
    renderLiveOverlay();
    if (missing) setStatus('有 ' + missing + ' 行未能对齐，已保留原文', 'error');
    else setStatus(state.overlayVisible ? '翻译完成' : '已按修改后的原文完成翻译', 'ok');
    return true;
  }

  $('#ocr-view-mode')?.addEventListener('click', () => handleLiveAction(state.workspace === 'translate' ? 'toggle-translate' : 'toggle-live-overlay'));
  function handleLiveAction(action) {
    if (action === 'toggle-live-overlay') {
      state.overlayVisible = !state.overlayVisible;
      renderLiveOverlay();
      setStatus(state.overlayVisible ? '已开启文字圈选，可在图上划选文字' : '已切回原图');
      return;
    }
    if (action === 'toggle-translate') {
      if (state.workspace === 'translate') {
        if (state.overlayVisible) {
          state.overlayVisible = false;
          renderLiveOverlay();
          setStatus('已隐藏译文，查看原图');
        } else if (state.boxes.some((b) => b.translated)) {
          state.overlayVisible = true;
          renderLiveOverlay();
          setStatus('已显示原地译文');
        } else {
          void executeTranslate({ force: true });
        }
      } else {
        void executeTranslate({ force: false });
      }
    }
  }

  let sourceEditedByUser = false, translationEditedByUser = false;
  let beforeMerge = null;
  const unsaved = () => sourceEditedByUser || translationEditedByUser;
  // Changing tabs or merging lines resets native textarea undo. Keep the source history per result.
  const past = [], future = [];
  let typingUntil = 0;
  const snapshot = () => ({ text: state.sourceText, beforeMerge, dirty: sourceEditedByUser });
  function rememberSource(event) {
    const typing = event?.inputType === 'insertText' || event?.isComposing;
    const now = performance.now();
    if (!typing || now >= typingUntil) {
      past.push(snapshot());
      if (past.length > 30) past.shift();
    }
    typingUntil = typing ? now + 600 : 0;
    future.length = 0;
  }
  function restoreSource(from, to) {
    if (!from.length || !state.editable || state.workspace !== 'ocr') return;
    to.push(snapshot());
    const entry = from.pop();
    typingUntil = 0;
    state.editRev++;
    state.sourceText = editorEl.value = entry.text;
    beforeMerge = entry.beforeMerge;
    sourceEditedByUser = entry.dirty;
    syncMergeButton();
    updateMeta();
    editorEl.focus();
    setStatus(from === past ? '已撤销校正' : '已重做校正', 'ok');
  }
  $('#ocr-undo').onclick = () => restoreSource(past, future);
  $('#ocr-redo').onclick = () => restoreSource(future, past);
  editorEl.addEventListener('keydown', event => {
    if (state.workspace !== 'ocr' || event.isComposing || event.altKey || !(event.ctrlKey || event.metaKey)) return;
    const key = event.key.toLowerCase();
    if (key !== 'z' && key !== 'y') return;
    event.preventDefault();
    if (key === 'y' || event.shiftKey) restoreSource(future, past);
    else restoreSource(past, future);
  });
  window.addEventListener('beforeunload', event => {
    if (!unsaved()) return;
    event.preventDefault();
    event.returnValue = false;
  });

  function loadPayload(data) {
    if (!data) return;
    const incomingSeq = Number(data.seq) || 0;
    if (incomingSeq && incomingSeq <= state.seq) return;
    if (unsaved() && !window.confirm('新结果会替换当前修改。仍要打开新结果吗？')) return;
    sourceEditedByUser = translationEditedByUser = false;
    past.length = future.length = typingUntil = 0;
    beforeMerge = null;
    state.seq = incomingSeq;
    setExtraction(null);
    hideTablePreview();
    setStatus('');
    state.translateOpRev += 1;
    state.editRev += 1;
    state.translating = false;
    if (translateBtn) translateBtn.disabled = false;
    if (retranslateBtn) retranslateBtn.disabled = false;
    if (targetLangEl) targetLangEl.disabled = false;
    state.editable = true;
    state.naturalW = state.naturalH = 0;
    liveLayerEl.replaceChildren();
    $('#ocr-win-left').hidden = !data.dataUrl;
    sizePanes();
    state.dataUrl = String(data.dataUrl || '');
    state.boxes = Array.isArray(data.boxes) ? data.boxes.map((b) => ({ ...b })) : [];
    state.workspace = data.mode === 'translate' ? 'translate' : 'ocr';
    state.mode = state.workspace === 'translate' ? 'translate' : 'live';
    state.overlayVisible = true;
    const rawText = String(data.text || state.boxes.map((b) => b.text).join('\n'));
    const rawBoxJoin = state.boxes.map((b) => b.text).join('\n').trim();
    state.unwrappedSourceText = '';
    state.sourceText = rawText;
    if (
      state.workspace === 'ocr' &&
      state.boxes.length >= 2 &&
      rawText.trim() === rawBoxJoin &&
      window.SuiraLiveText?.unwrapOcrBoxes
    ) {
      const unwrapped = window.SuiraLiveText.unwrapOcrBoxes(state.boxes);
      if (unwrapped?.mergedCount > 0 && unwrapped.text && unwrapped.text !== rawText) {
        beforeMerge = rawText;
        state.sourceText = unwrapped.text;
        state.unwrappedSourceText = unwrapped.text;
      }
    }
    state.translatedText = String(data.translatedText || '');
    state.targetLang = ['zh', 'en', 'ja', 'ko'].includes(data.targetLang)
      ? data.targetLang
      : window.SuiraTranslateLanguage.defaultTarget(state.sourceText);
    state.pinned = Boolean(data.pinned);
    state.activeTab = state.workspace === 'translate' ? 'translated' : 'source';

    syncEditorViews();
    syncEditState();
    syncMergeButton();
    syncPinState();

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

    if (state.workspace === 'translate' && !state.translatedText.trim() && state.sourceText.trim()) {
      void executeTranslate({ force: true, targetLang: state.targetLang });
    }
  }

  editorEl?.addEventListener('input', event => {
    state.editRev += 1;
    if (state.workspace === 'translate' && state.activeTab !== 'source') {
      translationEditedByUser = true;
      state.translatedText = editorEl.value;
      const targets = state.boxes.filter((box) => !box.translatedMerged);
      const hasMerged = state.boxes.some((box) => box.translatedMerged || box.translatedRect);
      const byPara = state.translatedText.split(/\r?\n[ \t]*\r?\n+/);
      const byLine = state.translatedText.split(/\r?\n/);
      const blocks = hasMerged
        ? byPara
        : (byPara.length === targets.length ? byPara : byLine);
      const aligned = blocks.length === targets.length && blocks.every((line) => line.trim());
      targets.forEach((box, i) => { box.translated = aligned ? blocks[i].trim() : ''; });
      if (!aligned) state.overlayVisible = false;
      syncWorkspaceChrome();
      renderLiveOverlay();
    } else {
      rememberSource(event);
      sourceEditedByUser = true;
      state.sourceText = editorEl.value;
      // A manual correction supersedes the earlier merge snapshot.
      beforeMerge = null;
      syncMergeButton();
    }
    updateMeta();
  });

  sourceEditorEl?.addEventListener('input', () => {
    state.editRev += 1;
    sourceEditedByUser = true;
    state.sourceText = sourceEditorEl.value;
    beforeMerge = null;
    syncMergeButton();
    updateMeta();
  });

  tabsEl?.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-tab]');
    if (!btn) return;
    const next = btn.dataset.tab;
    if (!['source', 'translated', 'bilingual'].includes(next)) return;
    if (next !== state.activeTab) setStatus('');
    state.activeTab = next;
    syncEditorViews();
  });

  targetLangEl?.addEventListener('change', () => {
    const nextLang = targetLangEl.value;
    if (!['zh', 'en', 'ja', 'ko'].includes(nextLang)) return;
    void executeTranslate({ force: true, targetLang: nextLang });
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
    const text = currentPrimaryText();
    if (!text.trim()) return;
    rememberSource();
    const restore = beforeMerge !== null;
    const next = restore ? beforeMerge : window.SuiraTextSpacing.mergeLines(text, { ocr: true });
    beforeMerge = restore ? null : text;
    state.sourceText = editorEl.value = next;
    state.editRev += 1;
    syncMergeButton();
    updateMeta();
    setStatus(restore ? '已还原合并前的文字' : '已合并断行', 'ok');
  });

  let tableUnlockReason = '';
  const hideTablePreview = () => {
    const box = $('#ocr-table-preview');
    if (box) box.hidden = true;
    tableUnlockReason = '';
  };
  $('#ocr-table-preview-close')?.addEventListener('click', hideTablePreview);
  $('#ocr-table-unlock-btn')?.addEventListener('click', () => {
    void window.suira?.license?.promptPro?.(tableUnlockReason || '「提取表格」复制到 Excel / Markdown 属于随序 Pro 权益。');
  });

  function setExtraction(request) {
    extracting = request;
    if (!tableBtn) return;
    tableBtn.disabled = !!request;
    if (request) tableBtn.setAttribute('aria-busy', 'true');
    else tableBtn.removeAttribute('aria-busy');
    tableBtn.querySelector('span').textContent = request ? '分析中…' : '提取表格';
  }
  tableBtn?.addEventListener('click', async (event) => {
    if (extracting) return;
    const reqTab = state.activeTab;
    const reqEditRev = state.editRev;
    const copyFormat = event.shiftKey ? 'markdown' : 'excel';
    const payload = state.boxes.length
      ? { boxes: state.boxes, copyFormat }
      : { dataUrl: state.dataUrl, copyFormat };
    setExtraction(payload);
    setStatus(tableProgress, 'pending');
    let res;
    try {
      res = await window.suira?.ocr?.extractTable?.(payload);
      if (extracting !== payload) return;
    } catch (error) {
      if (extracting !== payload) return;
      setStatus(error?.message || '未能提取表格，请重新框选完整表格。', 'error');
      return;
    } finally {
      if (extracting === payload) setExtraction(null);
    }
    if (!res?.ok) { setStatus(res?.error || '未检测到表格结构', 'error'); return; }
    const canWriteEditor = !unsaved() && reqTab === state.activeTab && reqEditRev === state.editRev;
    if (res.isTable && res.proPreviewOnly) {
      const box = $('#ocr-table-preview');
      if (box) {
        $('#ocr-table-preview-title').textContent = `已识别 ${res.rowCount}×${res.colCount} 表格（预览）`;
        $('#ocr-table-preview-body').textContent = res.markdown || res.tsv || '';
        tableUnlockReason = res.proMessage || '';
        box.hidden = false;
      }
      setStatus(`已预览 ${res.rowCount}×${res.colCount} 表格 · 解锁 Pro 即可复制 Excel / Markdown`, 'ok');
      return;
    }
    hideTablePreview();
    if (res.isTable) {
      if (canWriteEditor) {
        editorEl.value = res.markdown || res.tsv;
        editorEl.dispatchEvent(new Event('input'));
        sourceEditedByUser = false;
        updateMeta();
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
        sourceEditedByUser = false;
        updateMeta();
      }
      setStatus('已按缩进还原代码并复制', 'ok');
    } else {
      setStatus('未检测到明显表格结构', 'error');
    }
  });

  translateBtn?.addEventListener('click', () => { void executeTranslate({ force: false }); });
  retranslateBtn?.addEventListener('click', () => { void executeTranslate({ force: true, targetLang: state.targetLang }); });

  function sameActionView(view) {
    return view.seq === state.seq && view.editRev === state.editRev && view.activeTab === state.activeTab;
  }

  async function copyWithFeedback(button, write, success, failure = '未能复制，请重试。') {
    const view = { seq:state.seq, editRev:state.editRev, activeTab:state.activeTab };
    setStatus('正在复制…', 'pending');
    actionFeedback = view;
    const request = statusRevision;
    let result;
    try {
      result = await write();
    } catch (error) {
      result = { ok:false, error:error?.message };
    }
    if (request !== statusRevision || !sameActionView(view)) return;
    setStatus(result?.ok ? success : result?.error || failure, result?.ok ? 'ok' : 'error');
    if (result?.ok && button) window.suiraIcons?.copied(button);
    actionFeedback = { ...view, reset: () => window.suiraIcons?.copied(button, false) };
  }

  $('#ocr-copy-source-btn')?.addEventListener('click', () => {
    const text = state.sourceText;
    if (!text.trim()) { setStatus('没有可复制的原文', 'error'); return; }
    return copyWithFeedback($('#ocr-copy-source-btn'), () => api?.copyText?.(text), `已复制原文（${text.length} 字）`);
  });

  copyImageBtn?.addEventListener('click', () => {
    if (!imgEl?.naturalWidth || !state.boxes.some((b) => b.translated) || !window.SuiraLiveText) {
      setStatus('暂无可复制的译图', 'error');
      return;
    }
    return copyWithFeedback(copyImageBtn, () => {
      const baked = window.SuiraLiveText.bakeTranslatedImage(imgEl, state.boxes);
      if (!baked) throw new Error('生成译图失败');
      return api?.copyImage?.(baked);
    }, '已复制原地译文图片', '复制译图失败，请重试。');
  });

  let addingToShelf = false;
  const addToShelf = async event => {
    if (addingToShelf) return;
    const button = event.currentTarget;
    const view = { seq:state.seq, editRev:state.editRev, activeTab:state.activeTab };
    const isTrans = state.workspace === 'translate' && state.activeTab !== 'source';
    const text = (isTrans ? state.translatedText : state.sourceText).trim();
    if (!text) { setStatus('没有可加入的文字', 'error'); return; }
    addingToShelf = true;
    button.setAttribute('aria-busy', 'true');
    button.setAttribute('aria-disabled', 'true');
    setStatus('正在加入任务…', 'pending');
    actionFeedback = view;
    const revision = statusRevision;
    try {
      const res = await api?.toShelf?.({
        text,
        title: isTrans ? '截图译文' : '提取文字',
        translated: isTrans
      });
      if (revision !== statusRevision || !sameActionView(view)) return;
      if (res?.canceled) { setStatus('已取消'); return; }
      if (res?.ok) {
        setStatus(res.message || '已加入任务', 'ok');
        window.suiraIcons?.taskAdded(button);
        actionFeedback = { ...view, reset: () => window.suiraIcons?.taskAdded(button, false) };
      } else setStatus(res?.error || '未能加入任务，请重新选择任务。', 'error');
    } catch (error) {
      if (revision === statusRevision && sameActionView(view)) setStatus(error?.message || '未能加入任务，请重新选择任务。', 'error');
    } finally {
      addingToShelf = false;
      button.removeAttribute('aria-busy');
      button.removeAttribute('aria-disabled');
    }
  };
  $('#ocr-shelf-btn')?.addEventListener('click', addToShelf);
  $('#ocr-trans-shelf-btn')?.addEventListener('click', addToShelf);

  $('#ocr-copy-all')?.addEventListener('click', () => {
    const text = currentPrimaryText();
    if (!text.trim()) { setStatus('没有可复制的文字', 'error'); return; }
    const label = state.workspace === 'translate' ? (state.activeTab === 'source' ? '原文' : '译文') : '全文';
    return copyWithFeedback($('#ocr-copy-all'), () => api?.copyText?.(text), `已复制${label}`);
  });

  $('#ocr-win-min')?.addEventListener('click', () => window.suira?.window?.minimize?.());
  $('#ocr-win-max')?.addEventListener('click', () => window.suira?.window?.maximize?.());
  $('#ocr-win-close')?.addEventListener('click', () => window.suira?.window?.close?.());

  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) return;
    if (event.ctrlKey && event.shiftKey && event.code === 'KeyC') {
      event.preventDefault();
      $('#ocr-copy-all').click();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      if (!$('#ocr-table-preview').hidden) { hideTablePreview(); $('#ocr-table-btn')?.focus(); return; }
      window.suira?.window?.close?.();
    }
  });

  const divider = $('#ocr-divider');
  const body = divider.parentElement;
  let split = null;
  function sizePanes(left) {
    const width = body.clientWidth;
    if (!width || $('#ocr-win-left').hidden) return;
    const min = Math.min(248, width * .4);
    const max = Math.max(min, width - 312);
    if (left != null) split = Math.max(min, Math.min(max, left)) / width;
    if (split == null) body.style.removeProperty('--editor-width');
    else body.style.setProperty('--editor-width', (width - Math.round(Math.max(min, Math.min(max, split * width)))) + 'px');
    const percent = value => Math.round(100 * value / width);
    divider.setAttribute('aria-valuemin', percent(min));
    divider.setAttribute('aria-valuemax', percent(max));
    divider.setAttribute('aria-valuenow', percent($('#ocr-win-left').offsetWidth));
  }
  divider.onpointerdown = event => {
    if (event.button !== 0) return;
    event.preventDefault();
    divider.focus({preventScroll:true});
    divider.setPointerCapture(event.pointerId);
  };
  divider.onpointermove = event => {
    if (divider.hasPointerCapture(event.pointerId)) sizePanes(event.clientX - body.getBoundingClientRect().left);
  };
  divider.ondblclick = () => { split = null; sizePanes(); };
  divider.onkeydown = event => {
    const x = $('#ocr-win-left').offsetWidth;
    const step = event.shiftKey ? 48 : 12;
    const positions = {Home:0, End:body.clientWidth, ArrowLeft:x-step, ArrowRight:x+step};
    if (!Object.hasOwn(positions,event.key)) return;
    event.preventDefault();
    sizePanes(positions[event.key]);
  };
  if (typeof ResizeObserver === 'function' && viewportEl) {
    new ResizeObserver(() => sizePanes()).observe(body);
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
