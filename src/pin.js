'use strict';
(() => {
  const api = window.pinApi, $ = id => document.getElementById(id), menu = $('pin-menu');
  let textMode = false;
  let baseW = 300, baseH = 200, scale = 1, opacity = 1, collapsed = false, passthrough = false, hoverUnlock = false, passthroughGhost = false;
  let ocrMode = false, ocrDrag = null, ocrSeq = 0;
  let liveBoxes = [], liveTextActive = false, inPlaceTranslated = false, liveBusy = false;
  let rulerPixels = null, rulerDims = null, altHeld = false, rulerDrag = null;
  let diffActive = false, diffMode = 'diff', diffSplit = 0.5, diffOnion = 0.5, diffSeq = 0;
  let diffOtherImg = null, diffOtherPixels = null, diffOtherDims = null, diffResult = null, splitDragging = false;
  let drag = null, lastMoveX = NaN, lastMoveY = NaN, noticeTimer, suppressRestore = false, prevPressMoved = false, lastPressMoved = false;
  let pendingNotice;
  const notify = (message, error = false, copied = false) => {
    pendingNotice = null;
    clearTimeout(noticeTimer);
    $('pin-notice').textContent = error && !/[\u4e00-\u9fff]/.test(message) ? '钉图操作未完成，请重试。' : message;
    if (!error && copied) window.SuiraUI?.copyFeedback($('pin-notice'));
    $('pin-notice').hidden = false;
    $('pin-notice').classList.toggle('is-error', error);
    const duration = error ? 5000 : Math.min(6000, Math.max(2200, String(message).length * 110));
    noticeTimer = setTimeout(() => { $('pin-notice').hidden = true; }, duration);
  };
  function showPending(message) {
    notify(message);
    clearTimeout(noticeTimer);
    const token = Symbol();
    pendingNotice = token;
    return () => {
      if (pendingNotice !== token) return;
      pendingNotice = null;
      $('pin-notice').hidden = true;
    };
  }
  let menuAnchor, menuOrigin;
  function syncOverflowUi() {
    const entries = [
      ['ocr-btn', 'menu-ocr', ocrMode],
      ['live-text-btn', 'menu-live', liveTextActive],
      ['in-place-translate-btn', 'menu-translate', inPlaceTranslated],
      ['diff-btn', 'menu-diff', diffActive],
      ['passthrough-btn', 'passthrough-item', passthrough]
    ];
    let hasHiddenActive = false;
    let hiddenCount = 0;
    for (const [btnId, menuId, active] of entries) {
      const btn = $(btnId);
      const menuItem = $(menuId);
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
      menuItem.classList.toggle('is-active', active);
      menuItem.setAttribute('aria-checked', String(active));
      if (!btn.hidden) {
        const hiddenByLayout = getComputedStyle(btn).display === 'none';
        if (hiddenByLayout) {
          hiddenCount += 1;
          if (active) hasHiddenActive = true;
        }
      }
    }
    const moreBtn = $('more');
    if (moreBtn) {
      moreBtn.classList.toggle('has-active-overflow', hasHiddenActive);
      const label = hiddenCount > 0 ? '更多操作（含已收纳功能）' : '更多操作';
      moreBtn.setAttribute('aria-label', label);
      moreBtn.title = label;
    }
  }
  function updateControls() {
    const zoomLabel = Math.round(scale * 100) + '%';
    const opacityLabel = Math.round(opacity * 100) + '%';
    $('zoom-val').textContent = menu.querySelector('[data-value=zoom]').textContent = zoomLabel;
    $('opacity-val').textContent = menu.querySelector('[data-value=opacity]').textContent = opacityLabel;
    const unavailable = { 'zoom-out': scale <= .25, 'zoom-in': scale >= 3, 'opacity-down': opacity <= .25, 'opacity-up': opacity >= 1 };
    for (const [id, disabled] of Object.entries(unavailable)) {
      $(id).disabled = menu.querySelector(`[data-adjust=${id}]`).disabled = disabled;
    }
    syncOverflowUi();
  }
  function zoom(next, announce = false) {
    if (collapsed) return;
    scale = Math.min(3, Math.max(.25, Math.round(next * 100) / 100));
    updateControls();
    api.resize(Math.round(baseW * scale), Math.round(baseH * scale));
    if (textMode) $('pin-text').style.setProperty('--text-pin-size', (15 * scale) + 'px');
    if (announce) notify(`缩放 ${Math.round(scale * 100)}%`);
  }
  function fade(next, announce = false) {
    opacity = Math.min(1, Math.max(.25, Math.round(next * 100) / 100));
    updateControls();
    api.setOpacity(opacity);
    if (announce) notify(`透明度 ${Math.round(opacity * 100)}%`);
  }
  function setPassthroughGhost(active) {
    const next = Boolean(passthrough && active);
    if (next === passthroughGhost) return;
    passthroughGhost = next;
    document.body.classList.toggle('is-passthrough-ghost', next);
  }
  function applyPassthroughState(enabled) {
    passthrough = Boolean(enabled);
    hoverUnlock = false;
    setPassthroughGhost(false);
    document.body.classList.toggle('is-passthrough', passthrough);
    $('passthrough-unlock').hidden = !passthrough;
    syncOverflowUi();
    if (passthrough) {
      exitOcrMode(true);
      exitDiffMode();
      liveTextActive = false;
      inPlaceTranslated = false;
      renderLiveLayer();
      hideRuler();
      $('pin-ocr-result').hidden = true;
      hideMenu();
      notify('已开启鼠标穿透 · 鼠标移入即自动透明，点右上角退出');
    }
  }
  async function togglePassthrough(force) {
    if (collapsed) return;
    const target = typeof force === 'boolean' ? force : !passthrough;
    try {
      const result = await api.setPassthrough(target);
      if (!result?.ok) throw Error(result?.error || '鼠标穿透切换失败');
      // The main process also broadcasts external changes. Use only that ordered
      // stream so a late reply cannot turn the mode back on and close a new menu.
      if (!api.onPassthrough) applyPassthroughState(result.passthrough);
    } catch (error) { notify(error.message, true); }
  }
  function setScanning(busy) {
    $('pin-surface').classList.toggle('is-ocr-scanning', busy);
    for (const id of ['ocr-btn', 'menu-ocr']) window.suiraIcons.scanning($(id), busy);
  }
  function invalidateScan() {
    ocrSeq += 1;
    if (pendingNotice && (liveBusy || $('pin-surface').classList.contains('is-ocr-scanning'))) {
      pendingNotice = null;
      $('pin-notice').hidden = true;
    }
    setScanning(false);
  }
  function exitOcrMode(invalidate = false) {
    if (invalidate) invalidateScan();
    ocrMode = false;
    ocrDrag = null;
    $('pin-ocr-overlay').hidden = true;
    $('pin-ocr-box').hidden = true;
    syncOverflowUi();
  }
  function enterOcrMode() {
    if (textMode || collapsed) return;
    if (passthrough) togglePassthrough(false);
    hideMenu();
    invalidateScan();
    prevPressMoved = false;
    lastPressMoved = false;
    $('pin-ocr-result').hidden = true;
    ocrMode = true;
    ocrDrag = null;
    $('pin-ocr-box').hidden = true;
    $('pin-ocr-overlay').hidden = false;
    syncOverflowUi();
  }
  function renderedImageRect() {
    const img = $('pin-image');
    const rect = img.getBoundingClientRect();
    const nw = img.naturalWidth || 1, nh = img.naturalHeight || 1;
    const imgRatio = nw / nh, boxRatio = rect.width / Math.max(1, rect.height);
    let drawW = rect.width, drawH = rect.height, offsetX = rect.left, offsetY = rect.top;
    if (boxRatio > imgRatio) {
      drawW = rect.height * imgRatio;
      offsetX = rect.left + (rect.width - drawW) / 2;
    } else {
      drawH = rect.width / imgRatio;
      offsetY = rect.top + (rect.height - drawH) / 2;
    }
    return { x: offsetX, y: offsetY, w: drawW, h: drawH, nw, nh };
  }
  async function runPinOcr(cssBox) {
    const img = $('pin-image');
    if (!img.naturalWidth || !img.naturalHeight) return;
    const fit = renderedImageRect();
    const left = Math.max(fit.x, cssBox ? cssBox.x : fit.x);
    const top = Math.max(fit.y, cssBox ? cssBox.y : fit.y);
    const right = Math.min(fit.x + fit.w, cssBox ? cssBox.x + cssBox.w : fit.x + fit.w);
    const bottom = Math.min(fit.y + fit.h, cssBox ? cssBox.y + cssBox.h : fit.y + fit.h);
    if (right - left < 4 || bottom - top < 4) { notify('框选区域太小，请重新框选', true); return; }
    const sx = Math.max(0, Math.round(((left - fit.x) / fit.w) * fit.nw));
    const sy = Math.max(0, Math.round(((top - fit.y) / fit.h) * fit.nh));
    const sw = Math.max(1, Math.min(fit.nw - sx, Math.round(((right - left) / fit.w) * fit.nw)));
    const sh = Math.max(1, Math.min(fit.nh - sy, Math.round(((bottom - top) / fit.h) * fit.nh)));
    const canvas = document.createElement('canvas');
    canvas.width = sw;
    canvas.height = sh;
    canvas.getContext('2d').drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
    const dataUrl = canvas.toDataURL('image/png');
    canvas.width = canvas.height = 0;
    const seq = ++ocrSeq;
    exitOcrMode();
    setScanning(true);
    const endNotice = showPending('正在识别文字…');
    try {
      const result = await api.ocrRegion(dataUrl);
      if (seq !== ocrSeq || collapsed || passthrough || result?.canceled) return;
      if (!result?.ok) throw Error(result?.error || '识别失败');
      const text = String(result.text || '').trim();
      if (!text) { notify('未识别到文字', true); return; }
      $('pin-ocr-text').value = text;
      $('pin-ocr-result').hidden = false;
      notify(`已识别并复制 ${text.length} 字`, false, true);
    } catch (error) {
      if (seq === ocrSeq && !collapsed && !passthrough) notify(error.message || '识别失败', true);
    } finally {
      endNotice();
      if (seq === ocrSeq) setScanning(false);
    }
  }
  function collapse(event) {
    exitOcrMode(true);
    exitDiffMode();
    hideRuler();
    $('pin-ocr-result').hidden = true;
    collapsed = !collapsed;
    api.collapse(collapsed);
    document.body.classList.toggle('is-collapsed', collapsed);
    $('restore').hidden = !collapsed;
    for (const id of ['restore', 'collapse']) {
      $(id).querySelector('svg')?.classList.toggle('icon-reveal', collapsed === (id === 'restore'));
    }
    hideMenu();
    if (event?.detail === 0) $(collapsed ? 'restore' : 'more').focus({ preventScroll: true });
  }
  function hideMenu(restore = false) {
    menu.hidden = true;
    $('more').setAttribute('aria-expanded', 'false');
    if (menuOrigin) {
      menuOrigin = null;
      api.setMenuSpace(false);
      const surface = $('pin-surface');
      for (const key of ['width', 'height', 'left', 'top']) surface.style.removeProperty(key);
    }
    if (restore) $(collapsed ? 'restore' : 'more').focus({ preventScroll: true });
  }
  function positionMenu() {
    if (menu.hidden) return;
    if (menuOrigin) {
      // Keep the image at its original screen coordinates near work-area edges.
      const surface = $('pin-surface');
      surface.style.left = (menuOrigin.x - window.screenX) + 'px';
      surface.style.top = (menuOrigin.y - window.screenY) + 'px';
    }
    const anchor = $(collapsed ? 'restore' : 'more').getBoundingClientRect();
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    const x = menuAnchor?.x ?? anchor.right - width;
    const y = menuAnchor?.y ?? anchor.top - height - 6;
    menu.style.left = Math.max(6, Math.min(innerWidth - width - 6, x)) + 'px';
    menu.style.top = Math.max(6, Math.min(innerHeight - height - 6, y)) + 'px';
  }
  function openMenu(anchor, focus = true) {
    if (!menuOrigin && api.setMenuSpace && (innerWidth < 256 || innerHeight < 200)) {
      menuOrigin = { x: window.screenX, y: window.screenY };
      const surface = $('pin-surface');
      surface.style.width = innerWidth + 'px';
      surface.style.height = innerHeight + 'px';
      api.setMenuSpace(true);
    }
    menuAnchor = anchor;
    menu.hidden = false;
    menu.scrollTop = 0;
    $('more').setAttribute('aria-expanded', 'true');
    positionMenu();
    if (focus) menu.querySelector('[data-command=copy]').focus({ preventScroll: true });
  }
  new ResizeObserver(positionMenu).observe(menu);
  window.addEventListener('resize', positionMenu);
  document.addEventListener('visibilitychange', () => { if (document.hidden) hideMenu(); });
  window.PinUI = { revealMenu: () => openMenu(undefined, false) };
  updateControls();
  api.onPassthrough?.(applyPassthroughState);
  api.onPassthroughHover?.((hovered) => {
    setPassthroughGhost(hovered);
    if (!hovered && hoverUnlock) {
      hoverUnlock = false;
      api.setPassthrough(true, { hoverUnlock: false }).catch(() => {});
    }
  });
  api.onDragMoved?.(() => {
    if (!drag) return;
    drag.moved = true;
    lastPressMoved = true;
    document.body.classList.add('is-dragging');
  });
  api.onDragEnded?.((moved) => {
    if (!drag || !drag.native) return;
    if (moved) drag.moved = true;
    endDrag(true);
  });

  async function command(name, event) {
    hideMenu();
    if (name === 'close') { api.close(); return; }
    if (name === 'collapse') { collapse(event); return; }
    if (name === 'ocr') { toggleOcrMode(); return; }
    if (name === 'live') { toggleLiveText(); return; }
    if (name === 'in-place-translate') { toggleInPlaceTranslate(); return; }
    if (name === 'diff') { toggleDiffMode(); return; }
    if (name === 'passthrough') { togglePassthrough(); return; }
    if (name === 'reset') { if (collapsed) collapse(); zoom(1); fade(1); notify('已恢复默认大小与透明度'); return; }
    const copyButton = name === 'copy' ? $('copy') : null;
    if (copyButton) {
      if (copyButton.getAttribute('aria-busy') === 'true') return;
      copyButton.setAttribute('aria-busy', 'true');
      window.suiraIcons.copied(copyButton, false);
    }
    try {
      if (!textMode && inPlaceTranslated && liveBoxes.length && window.SuiraLiveText) {
        if (name === 'copy' && api.copyImageData) {
          const baked = window.SuiraLiveText.bakeTranslatedImage($('pin-image'), liveBoxes);
          if (baked) {
            const r = await api.copyImageData(baked);
            if (!r?.ok) throw Error(r?.error || '复制译图失败');
            window.suiraIcons.copied(copyButton);
            notify('已复制原地译文图片', false, true);
            return;
          }
        }
        if (name === 'save' && api.saveImageData) {
          const baked = window.SuiraLiveText.bakeTranslatedImage($('pin-image'), liveBoxes);
          if (baked) {
            const r = await api.saveImageData(baked);
            if (r?.canceled) return;
            if (!r?.ok) throw Error(r?.error || '保存译图失败');
            notify('已保存原地译文图片');
            return;
          }
        }
      }
      const result = name === 'top' ? await api.toggleTop() : await api[name]();
      if (result?.canceled) return;
      if (!result?.ok) throw Error(result?.error || (name === 'save' ? '未能保存，请更换保存位置后重试。' :
        name === 'copy' ? '未能复制，请重试。' : '未能切换置顶，请重试。'));
      if (copyButton) window.suiraIcons.copied(copyButton);
      if (name === 'top') $('top-item').setAttribute('aria-checked', String(result.alwaysOnTop));
      else notify(name === 'copy' ? (textMode ? '文字已复制' : '图片已复制') : (textMode ? '文字已保存' : '图片已保存'), false, name === 'copy');
    } catch (error) { notify(error.message, true); }
    finally { copyButton?.removeAttribute('aria-busy'); }
  }

  $('zoom-in').onclick = () => zoom(scale + .1);
  $('zoom-out').onclick = () => zoom(scale - .1);
  $('opacity-up').onclick = () => fade(opacity + .1);
  $('opacity-down').onclick = () => fade(opacity - .1);
  function toggleOcrMode() { if (ocrMode) exitOcrMode(true); else enterOcrMode(); }
  $('ocr-btn').onclick = toggleOcrMode;
  function fullImagePng() {
    const img = $('pin-image');
    if (!img.naturalWidth || !img.naturalHeight) return '';
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext('2d').drawImage(img, 0, 0);
    const url = canvas.toDataURL('image/png');
    canvas.width = canvas.height = 0;
    return url;
  }
  async function handleLiveAction(action) {
    if (action === 'close') {
      liveTextActive = false;
      inPlaceTranslated = false;
      renderLiveLayer();
      return;
    }
    if (action === 'mode-translate') { await toggleInPlaceTranslate(); return; }
    if (action === 'mode-live') { await toggleLiveText(); return; }
    if (action === 'copy-selected') {
      const sel = String(window.getSelection()?.toString() || '').trim();
      if (!sel) { notify('请先在图上拖动划选文字', true); return; }
      try { await navigator.clipboard.writeText(sel); notify(`已复制选中 ${sel.length} 字`, false, true); }
      catch { notify('未能复制，请重试。', true); }
      return;
    }
    if (action === 'copy-all') {
      const text = (inPlaceTranslated && window.SuiraLiveText?.collectBoxText)
        ? window.SuiraLiveText.collectBoxText(liveBoxes, { translated: true })
        : liveBoxes.map(b => (inPlaceTranslated && b.translated) ? b.translated : b.text).join('\n').trim();
      if (!text) return;
      try { await navigator.clipboard.writeText(text); notify(`已复制全部 ${text.length} 字`, false, true); }
      catch { notify('未能复制，请重试。', true); }
      return;
    }
    if (action === 'copy-image' && window.SuiraLiveText && api.copyImageData) {
      const baked = window.SuiraLiveText.bakeTranslatedImage($('pin-image'), liveBoxes);
      if (!baked) { notify('生成译图失败', true); return; }
      const r = await api.copyImageData(baked);
      if (r?.ok) notify('已复制原地译文图片', false, true);
      else notify(r?.error || '复制译图失败', true);
    }
  }
  function renderLiveLayer() {
    const layer = $('pin-live-layer');
    if (!layer) return;
    const show = (liveTextActive || inPlaceTranslated) && liveBoxes.length > 0 && !collapsed && !textMode && !diffActive;
    syncOverflowUi();
    if (!show) {
      layer.hidden = true;
      layer.replaceChildren();
      return;
    }
    const fit = renderedImageRect();
    if (window.SuiraLiveText) {
      window.SuiraLiveText.renderLiveLayerDom({
        layerEl: layer,
        boxes: liveBoxes,
        fitRect: fit,
        mode: inPlaceTranslated ? 'translate' : 'live',
        onAction: handleLiveAction
      });
    }
  }
  async function ensureLiveBoxes(seq) {
    if (liveBoxes.length) return liveBoxes;
    const dataUrl = fullImagePng();
    if (!dataUrl) throw new Error('图片尚未加载');
    setScanning(true);
    try {
      const res = await api.ocrRegion(dataUrl, { noCopy: true });
      if (seq !== ocrSeq) return;
      if (!res?.ok) throw new Error(res?.error || '实况文本识别失败');
      const raw = Array.isArray(res.boxes) ? res.boxes : [];
      if (!raw.length) throw new Error('图片中未识别到可定位的文字');
      const enriched = window.SuiraLiveText ? window.SuiraLiveText.enrichBoxesWithColors($('pin-image'), raw) : raw;
      liveBoxes = enriched.map(b => ({ ...b, translated: '' }));
      return liveBoxes;
    } finally {
      if (seq === ocrSeq) setScanning(false);
    }
  }
  async function toggleLiveText() {
    if (textMode || collapsed || liveBusy) return;
    exitDiffMode();
    if (liveTextActive && !inPlaceTranslated) {
      liveTextActive = false;
      renderLiveLayer();
      notify('已关闭实况文本');
      return;
    }
    liveBusy = true;
    const seq = ++ocrSeq;
    const endNotice = showPending('正在提取图片文字…');
    try {
      await ensureLiveBoxes(seq);
      if (seq !== ocrSeq) return;
      liveTextActive = true;
      inPlaceTranslated = false;
      renderLiveLayer();
      notify(`实况文本就绪（${liveBoxes.length} 行），可直接在图上划选复制`);
    } catch (error) {
      if (seq === ocrSeq) notify(error.message || '实况文本不可用', true);
    } finally {
      endNotice();
      liveBusy = false;
    }
  }
  async function toggleInPlaceTranslate() {
    if (textMode || collapsed || liveBusy) return;
    exitDiffMode();
    if (inPlaceTranslated) {
      inPlaceTranslated = false;
      renderLiveLayer();
      notify('已切回原图');
      return;
    }
    liveBusy = true;
    const seq = ++ocrSeq;
    const endNotice = showPending('正在识别并翻译图片文字…');
    try {
      await ensureLiveBoxes(seq);
      if (seq !== ocrSeq) return;
      const needTranslate = liveBoxes.some(b => !b.translated && !b.translatedMerged);
      let partialWarning = '';
      if (needTranslate) {
        const groups = window.SuiraLiveText ? window.SuiraLiveText.groupBoxesIntoParagraphs(liveBoxes) : liveBoxes;
        const packed = window.SuiraLiveText
          ? window.SuiraLiveText.packTranslationLines(groups)
          : liveBoxes.map(b => b.text).join('\n');
        const tr = await api.translate?.(packed);
        if (seq !== ocrSeq) return;
        if (!tr?.ok) throw new Error(tr?.error || '请先在设置中下载离线翻译包');
        const unpacked = window.SuiraLiveText
          ? window.SuiraLiveText.unpackTranslationLines(typeof tr.rawText === 'string' ? tr.rawText : tr.text, groups)
          : String(tr.rawText ?? tr.text ?? '').split(/\r?\n/);
        if (window.SuiraLiveText?.applyParagraphTranslations) {
          window.SuiraLiveText.applyParagraphTranslations(liveBoxes, groups, unpacked);
        } else {
          liveBoxes.forEach((b, idx) => { b.translated = (unpacked[idx] || b.text).trim(); });
        }
        if (unpacked && unpacked.aligned === false) {
          partialWarning = unpacked.missingCount >= groups.length
            ? '译文未能按段对齐，已保留原文'
            : `部分译文未对齐（${unpacked.missingCount} 段已保留原文）`;
        }
      }
      inPlaceTranslated = true;
      liveTextActive = false;
      renderLiveLayer();
      notify(partialWarning || '已自动取底色覆盖译文 · 支持复制译图与按住对比', Boolean(partialWarning));
    } catch (error) {
      if (seq === ocrSeq) notify(error.message || '原地翻译失败', true);
    } finally {
      endNotice();
      liveBusy = false;
    }
  }
  const MAX_DIFF_SIDE = 8192;
  const MAX_DIFF_PIXELS = 16_000_000;
  const MAX_DIFF_FILE_BYTES = 24 * 1024 * 1024;
  function parseImageHeaderDims(bytes) {
    return window.SuiraPinRuler?.parseImageHeaderDims?.(bytes) || null;
  }
  function checkImageDimsBudget(w, h) {
    return w > 0 && h > 0 && w <= MAX_DIFF_SIDE && h <= MAX_DIFF_SIDE && w * h <= MAX_DIFF_PIXELS;
  }
  function ensureRulerBuffer() {
    const img = $('pin-image');
    const nw = img.naturalWidth || 0;
    const nh = img.naturalHeight || 0;
    if (!nw || !nh || !checkImageDimsBudget(nw, nh)) return false;
    if (rulerPixels && rulerDims?.w === nw && rulerDims?.h === nh) return true;
    const c = document.createElement('canvas');
    try {
      c.width = nw;
      c.height = nh;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      if (!ctx) return false;
      ctx.drawImage(img, 0, 0);
      rulerPixels = ctx.getImageData(0, 0, nw, nh).data;
      rulerDims = { w: nw, h: nh };
      return true;
    } finally {
      c.width = 0;
      c.height = 0;
    }
  }
  function hideRuler() {
    const canvas = $('pin-ruler-canvas');
    if (canvas) canvas.hidden = true;
  }
  function clientToImagePx(clientX, clientY, fit) {
    return {
      x: Math.max(0, Math.min(rulerDims.w - 1, Math.round(((clientX - fit.x) / fit.w) * rulerDims.w))),
      y: Math.max(0, Math.min(rulerDims.h - 1, Math.round(((clientY - fit.y) / fit.h) * rulerDims.h)))
    };
  }
  function prepareDisplayCanvas(canvas) {
    const dpr = window.devicePixelRatio || 1;
    const width = Math.round(innerWidth * dpr), height = Math.round(innerHeight * dpr);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    canvas.style.width = innerWidth + 'px';
    canvas.style.height = innerHeight + 'px';
    canvas.hidden = false;
    const ctx = canvas.getContext('2d');
    ctx.resetTransform();
    ctx.clearRect(0, 0, width, height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return ctx;
  }

  function drawPixelRuler(clientX, clientY) {
    const canvas = $('pin-ruler-canvas');
    if (!canvas || !window.SuiraPinRuler || textMode || collapsed || passthrough || !altHeld) { hideRuler(); return; }
    if (!ensureRulerBuffer()) return;
    const fit = renderedImageRect();
    if (!rulerDrag && (clientX < fit.x || clientX > fit.x + fit.w || clientY < fit.y || clientY > fit.y + fit.h)) { hideRuler(); return; }
    const pt = clientToImagePx(clientX, clientY, fit);
    const ctx = prepareDisplayCanvas(canvas);
    const cs = getComputedStyle(document.documentElement);
    const colors = {
      accent: cs.getPropertyValue('--danger').trim() || cs.getPropertyValue('--accent-9').trim() || 'currentColor',
      pillBg: cs.getPropertyValue('--ink').trim() || 'currentColor',
      pillFg: cs.getPropertyValue('--paper-raised').trim() || 'currentColor',
      fillTint: cs.getPropertyValue('--overlay-snap-fill').trim() || 'transparent'
    };
    const edges = rulerDrag ? null : window.SuiraPinRuler.scanFourWayEdges(rulerPixels, rulerDims.w, rulerDims.h, pt.x, pt.y);
    window.SuiraPinRuler.drawRulerOverlay(ctx, {
      fit,
      dims: rulerDims,
      edges,
      dragMeasure: rulerDrag ? { start: rulerDrag.start, end: pt } : null,
      cursor: { x: clientX, y: clientY },
      viewW: innerWidth,
      viewH: innerHeight,
      colors
    });
  }
  function exitDiffMode() {
    diffSeq += 1;
    diffActive = false;
    diffOtherImg = null;
    diffOtherPixels = null;
    diffOtherDims = null;
    diffResult = null;
    splitDragging = false;
    $('pin-diff-canvas').hidden = true;
    $('pin-diff-bar').hidden = true;
    $('pin-split-handle').hidden = true;
    syncOverflowUi();
  }
  function renderDiffCanvas() {
    const canvas = $('pin-diff-canvas');
    const handle = $('pin-split-handle');
    const slider = $('pin-diff-slider');
    if (!diffActive || !diffOtherImg || collapsed || textMode) {
      if (canvas) canvas.hidden = true;
      if (handle) handle.hidden = true;
      return;
    }
    const fit = renderedImageRect();
    const ctx = prepareDisplayCanvas(canvas);

    const imgA = $('pin-image');
    if (diffMode === 'diff' && diffResult?.width && diffResult?.height) {
      const off = document.createElement('canvas');
      off.width = diffResult.width;
      off.height = diffResult.height;
      off.getContext('2d').putImageData(new ImageData(diffResult.rgba, diffResult.width, diffResult.height), 0, 0);
      ctx.drawImage(off, fit.x, fit.y, fit.w, fit.h);
      off.width = off.height = 0;
      handle.hidden = true;
      slider.hidden = true;
    } else if (diffMode === 'split') {
      const splitX = fit.x + fit.w * diffSplit;
      ctx.save();
      ctx.beginPath();
      ctx.rect(splitX, fit.y, Math.max(0, fit.x + fit.w - splitX), fit.h);
      ctx.clip();
      ctx.drawImage(diffOtherImg, fit.x, fit.y, fit.w, fit.h);
      ctx.restore();
      handle.hidden = false;
      handle.style.left = `${Math.round(splitX)}px`;
      handle.setAttribute('aria-valuenow', String(Math.round(diffSplit * 100)));
      handle.setAttribute('aria-valuetext', '原图占 ' + Math.round(diffSplit * 100) + '%');
      slider.hidden = true;
    } else if (diffMode === 'onion') {
      ctx.save();
      ctx.globalAlpha = 1;
      ctx.drawImage(imgA, fit.x, fit.y, fit.w, fit.h);
      ctx.globalAlpha = diffOnion;
      ctx.drawImage(diffOtherImg, fit.x, fit.y, fit.w, fit.h);
      ctx.restore();
      handle.hidden = true;
      slider.hidden = false;
      slider.value = String(Math.round(diffOnion * 100));
    }
    document.querySelectorAll('[data-diff-mode]').forEach(btn => {
      btn.classList.toggle('is-active', btn.dataset.diffMode === diffMode);
      btn.setAttribute('aria-pressed', String(btn.dataset.diffMode === diffMode));
    });
  }
  async function loadDiffFromDataUrl(dataUrl, reqSeq = ++diffSeq) {
    const baseImg = $('pin-image');
    const bw = baseImg?.naturalWidth || 0;
    const bh = baseImg?.naturalHeight || 0;
    if (!bw || !bh || !window.SuiraPinRuler) throw new Error('原图尚未就绪');
    if (!checkImageDimsBudget(bw, bh)) throw new Error('原图分辨率超出叠图找茬安全上限');
    const other = new Image();
    await new Promise((resolve, reject) => {
      other.onload = resolve;
      other.onerror = () => reject(new Error('无法解码对比图片'));
      other.src = dataUrl;
    });
    if (reqSeq !== diffSeq || collapsed || passthrough || textMode) return false;
    const ow = other.naturalWidth || 0;
    const oh = other.naturalHeight || 0;
    if (!checkImageDimsBudget(ow, oh)) {
      throw new Error('对比图片分辨率超出安全上限');
    }
    const unionW = Math.max(bw, ow);
    const unionH = Math.max(bh, oh);
    if (unionW * unionH > MAX_DIFF_PIXELS) {
      throw new Error('两张图片合成对比画布过大，请缩小后重试');
    }
    if (!ensureRulerBuffer()) throw new Error('无法读取原图像素');
    const c = document.createElement('canvas');
    let otherPixels;
    try {
      c.width = ow;
      c.height = oh;
      const octx = c.getContext('2d', { willReadFrequently: true });
      if (!octx) throw new Error('无法读取对比图像素');
      octx.drawImage(other, 0, 0);
      otherPixels = octx.getImageData(0, 0, ow, oh).data;
    } finally {
      c.width = 0;
      c.height = 0;
    }
    if (reqSeq !== diffSeq || collapsed || passthrough || textMode) return false;
    const computed = window.SuiraPinRuler.computePixelDiff(
      rulerPixels, rulerDims.w, rulerDims.h,
      otherPixels, ow, oh,
      { maxPixels: MAX_DIFF_PIXELS }
    );
    if (computed.error) throw new Error(computed.error);
    diffOtherPixels = otherPixels;
    diffOtherDims = { w: ow, h: oh };
    diffOtherImg = other;
    diffResult = computed;
    liveTextActive = false;
    inPlaceTranslated = false;
    renderLiveLayer();
    diffActive = true;
    $('pin-diff-bar').hidden = false;
    syncOverflowUi();
    const statEl = $('pin-diff-stat');
    if (diffResult.exactMatch) {
      statEl.textContent = '像素完全一致 ✓';
      statEl.classList.remove('is-diff');
    } else if (diffResult.withinTolerance) {
      statEl.textContent = '容差内一致 ✓';
      statEl.classList.remove('is-diff');
    } else {
      statEl.textContent = `差异 ${diffResult.diffPercent}% · ${diffResult.diffPixels.toLocaleString()} px`;
      statEl.classList.add('is-diff');
    }
    statEl.title = statEl.textContent;
    renderDiffCanvas();
    return true;
  }
  async function toggleDiffMode(forceReload = false) {
    if (textMode || collapsed || passthrough) return;
    if (diffActive && !forceReload) {
      exitDiffMode();
      notify('已退出叠图找茬');
      return;
    }
    if (!api.readClipboardImage) { notify('当前不支持剪贴板对比', true); return; }
    const reqSeq = ++diffSeq;
    const endNotice = showPending('正在对比两张图片…');
    try {
      const res = await api.readClipboardImage();
      if (reqSeq !== diffSeq || collapsed || passthrough || textMode) return;
      if (!res?.ok || !res.dataUrl) throw new Error(res?.error || '剪贴板里没有图片，请先复制或拖入一张图');
      const applied = await loadDiffFromDataUrl(res.dataUrl, reqSeq);
      if (!applied) return;
      if (diffResult.exactMatch) notify('两张图片像素完全一致');
      else if (diffResult.withinTolerance) notify('两张图片在容差范围内一致');
      else notify(`检测到 ${diffResult.diffPercent}% 像素差异`);
    } catch (error) {
      if (reqSeq === diffSeq && !collapsed && !passthrough) notify(error.message || '无法启动叠图找茬', true);
    } finally {
      endNotice();
    }
  }
  $('live-text-btn')?.addEventListener('click', toggleLiveText);
  $('in-place-translate-btn')?.addEventListener('click', toggleInPlaceTranslate);
  $('diff-btn')?.addEventListener('click', () => toggleDiffMode(false));
  $('pin-diff-reload')?.addEventListener('click', () => toggleDiffMode(true));
  $('pin-diff-close')?.addEventListener('click', () => exitDiffMode());
  document.querySelectorAll('[data-diff-mode]').forEach(btn => {
    btn.addEventListener('click', () => {
      diffMode = btn.dataset.diffMode || 'diff';
      renderDiffCanvas();
    });
  });
  $('pin-diff-slider')?.addEventListener('input', event => {
    diffOnion = Math.max(0, Math.min(1, Number(event.target.value) / 100));
    renderDiffCanvas();
  });
  $('pin-split-handle')?.addEventListener('keydown', event => {
    if (event.isComposing || !diffActive || diffMode !== 'split') return;
    const step = event.shiftKey ? 0.1 : 0.01;
    const positions = { Home: 0.02, End: 0.98, ArrowLeft: diffSplit - step, ArrowRight: diffSplit + step };
    if (!Object.hasOwn(positions, event.key)) return;
    event.preventDefault();
    diffSplit = Math.max(0.02, Math.min(0.98, positions[event.key]));
    renderDiffCanvas();
  });
  $('pin-split-handle')?.addEventListener('pointerdown', event => {
    event.stopPropagation();
    splitDragging = true;
    try { $('pin-split-handle').setPointerCapture(event.pointerId); } catch {}
  });
  $('pin-surface').addEventListener('dragover', event => {
    if (!textMode && !collapsed) { event.preventDefault(); }
  });
  $('pin-surface').addEventListener('drop', async event => {
    if (textMode || collapsed || passthrough) return;
    const file = event.dataTransfer?.files?.[0];
    if (!file || !file.type.startsWith('image/')) return;
    event.preventDefault();
    if (file.size > MAX_DIFF_FILE_BYTES) {
      notify('拖入的图片文件过大（上限 24 MB）', true);
      return;
    }
    const reqSeq = ++diffSeq;
    try {
      const headBuf = await file.slice(0, 65536).arrayBuffer();
      if (reqSeq !== diffSeq || collapsed || passthrough || textMode) return;
      const headDims = parseImageHeaderDims(new Uint8Array(headBuf));
      if (!headDims) {
        notify('仅支持可预检尺寸的 PNG / JPG / WebP / GIF / BMP 图片', true);
        return;
      }
      const baseImg = $('pin-image');
      const bw = baseImg?.naturalWidth || 0;
      const bh = baseImg?.naturalHeight || 0;
      if (!checkImageDimsBudget(headDims.w, headDims.h) || (bw && bh && Math.max(bw, headDims.w) * Math.max(bh, headDims.h) > MAX_DIFF_PIXELS)) {
        notify('拖入的图片分辨率超出叠图找茬安全上限', true);
        return;
      }
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.onerror = () => reject(new Error('无法读取拖入的图片'));
        reader.readAsDataURL(file);
      });
      if (reqSeq !== diffSeq || collapsed || passthrough || textMode || !dataUrl) return;
      const applied = await loadDiffFromDataUrl(dataUrl, reqSeq);
      if (applied) notify('已载入拖入图片进行叠图找茬');
    } catch (err) {
      if (reqSeq === diffSeq) notify(err.message || '无法加载拖入的图片', true);
    }
  });
  function refreshDisplay() {
    renderLiveLayer();
    renderDiffCanvas();
    hideRuler();
    syncOverflowUi();
  }
  window.addEventListener('resize', refreshDisplay);
  window.watchDisplayScale(refreshDisplay);
  window.addEventListener('keyup', event => { if (event.key === 'Alt') { altHeld = false; rulerDrag = null; hideRuler(); } });
  $('passthrough-btn').onclick = () => togglePassthrough();
  $('passthrough-unlock').onclick = () => togglePassthrough(false);
  $('pin-ocr-close').onclick = () => { $('pin-ocr-result').hidden = true; };
  $('pin-ocr-copy').onclick = async () => {
    const text = $('pin-ocr-text').value;
    if (!text) return;
    try { await navigator.clipboard.writeText(text); notify('文字已复制', false, true); }
    catch { notify('未能复制，请重试。', true); }
  };
  $('copy').onclick = () => command('copy');
  $('close').onclick = () => command('close');
  $('collapse').onclick = collapse;
  $('restore').onclick = event => { if (suppressRestore && event.detail > 0) { suppressRestore = false; return; } collapse(event); };
  $('more').onclick = () => { if (menu.hidden) openMenu(); else hideMenu(); };
  menu.addEventListener('click', event => {
    const item = event.target.closest('[data-command],[data-adjust]');
    if (!item) return;
    if (item.dataset.command) command(item.dataset.command, event);
    else { hideMenu(true); $(item.dataset.adjust).click(); }
  });
  document.addEventListener('contextmenu', event => {
    event.preventDefault();
    if (ocrMode) { exitOcrMode(true); return; }
    openMenu({ x: event.clientX, y: event.clientY });
  });

  // 鼠标穿透安全出口：利用 forward:true 监听鼠标进入自动变透明，停留在右上角退出胶囊上可点击解除
  document.addEventListener('pointermove', event => {
    if (passthrough) {
      setPassthroughGhost(true);
      const btn = $('passthrough-unlock');
      const r = btn.getBoundingClientRect();
      const inside = event.clientX >= r.left - 4 && event.clientX <= r.right + 4 && event.clientY >= r.top - 4 && event.clientY <= r.bottom + 4;
      if (inside !== hoverUnlock) {
        hoverUnlock = inside;
        api.setPassthrough(true, { hoverUnlock: inside }).catch(() => {});
      }
      return;
    }
    if (ocrMode && ocrDrag) {
      const x = Math.min(ocrDrag.sx, event.clientX), y = Math.min(ocrDrag.sy, event.clientY);
      const w = Math.abs(event.clientX - ocrDrag.sx), h = Math.abs(event.clientY - ocrDrag.sy);
      const box = $('pin-ocr-box');
      box.hidden = false;
      box.style.left = x + 'px'; box.style.top = y + 'px'; box.style.width = w + 'px'; box.style.height = h + 'px';
      ocrDrag.box = { x, y, w, h };
      return;
    }
    if (splitDragging && diffActive && diffMode === 'split') {
      const fit = renderedImageRect();
      diffSplit = Math.max(0.02, Math.min(0.98, (event.clientX - fit.x) / Math.max(1, fit.w)));
      renderDiffCanvas();
      return;
    }
    if (rulerDrag) {
      if (event.pointerId !== rulerDrag.pointer) return;
      altHeld = true;
      drawPixelRuler(event.clientX, event.clientY);
      return;
    }
    if (!drag || event.pointerId !== drag.pointer) {
      if (event.altKey) { altHeld = true; drawPixelRuler(event.clientX, event.clientY); }
      else if (altHeld) { altHeld = false; hideRuler(); }
      return;
    }
    if (drag.native) return;
    if (!drag.moved && Math.hypot(event.screenX - drag.sx, event.screenY - drag.sy) < 4) return;
    if (!drag.moved) {
      drag.moved = true;
      lastPressMoved = true;
      document.body.classList.add('is-dragging');
    }
    const nx = Math.round(drag.x + event.screenX - drag.sx);
    const ny = Math.round(drag.y + event.screenY - drag.sy);
    if (nx !== lastMoveX || ny !== lastMoveY) {
      lastMoveX = nx;
      lastMoveY = ny;
      api.move({ x: nx, y: ny });
    }
  });

  document.addEventListener('pointerdown', event => {
    if (passthrough) return;
    if (!menu.hidden && !menu.contains(event.target) && !event.target?.closest?.('#more')) {
      const expanded = Boolean(menuOrigin);
      hideMenu();
      if (expanded) return;
    }
    if (ocrMode) {
      if (event.button !== 0 || event.target?.closest?.('button,.pin-menu,.pin-bar,.pin-ocr-result')) return;
      prevPressMoved = lastPressMoved;
      lastPressMoved = false;
      ocrDrag = { sx: event.clientX, sy: event.clientY, box: null };
      $('pin-ocr-box').hidden = true;
      return;
    }
    const restoring = collapsed && event.target?.closest?.('#restore');
    if (textMode && event.target?.closest?.('.pin-text') && !event.ctrlKey && !event.metaKey) return;
    if ((liveTextActive || inPlaceTranslated) && event.target?.closest?.('.live-text-box,.live-text-bar') && !event.ctrlKey && !event.metaKey) return;
    if (event.altKey && !textMode && !collapsed && event.button === 0 && !event.target?.closest?.('button,.pin-menu,.pin-bar,.pin-diff-bar,.pin-ocr-result')) {
      if (ensureRulerBuffer()) {
        altHeld = true;
        const fit = renderedImageRect();
        const captureEl = $('pin-surface');
        rulerDrag = { start: clientToImagePx(event.clientX, event.clientY, fit), pointer: event.pointerId, capture: captureEl };
        try { captureEl.setPointerCapture(event.pointerId); } catch {}
        drawPixelRuler(event.clientX, event.clientY);
        return;
      }
    }
    if (event.button !== 0 || (!restoring && event.target?.closest?.('button,input,.pin-menu,.pin-bar,.pin-diff-bar,.pin-split-handle,.pin-ocr-result'))) return;
    if (drag) endDrag(true);
    prevPressMoved = lastPressMoved;
    lastPressMoved = false;
    suppressRestore = false;
    lastMoveX = lastMoveY = NaN;
    const native = Boolean(api.startDrag?.());
    const origin = native ? null : api.bounds?.();
    const ox = Number.isFinite(origin?.x) ? origin.x : window.screenX;
    const oy = Number.isFinite(origin?.y) ? origin.y : window.screenY;
    drag = { sx: event.screenX, sy: event.screenY, x: ox, y: oy, pointer: event.pointerId, moved: false, native, captured: false, capture: restoring ? $('restore') : $('pin-surface') };
    if (!native) {
      try { drag.capture.setPointerCapture(event.pointerId); drag.captured = true; } catch {}
    }
  });

  const endDrag = (commit = true, event = null) => {
    const pid = event?.pointerId;
    if (splitDragging) { splitDragging = false; return; }
    if (rulerDrag) {
      if (pid !== undefined && pid !== rulerDrag.pointer) return;
      const pointer = rulerDrag.pointer, capture = rulerDrag.capture;
      rulerDrag = null;
      if (pointer !== undefined && capture?.hasPointerCapture?.(pointer)) {
        try { capture.releasePointerCapture(pointer); } catch {}
      }
      if (!commit || !altHeld) hideRuler();
      return;
    }
    if (ocrMode && ocrDrag) {
      const box = ocrDrag.box;
      ocrDrag = null;
      $('pin-ocr-box').hidden = true;
      if (!commit) { ocrSeq += 1; return; }
      if (box && box.w >= 6 && box.h >= 6) runPinOcr(box);
      return;
    }
    if (!drag) return;
    if (pid !== undefined && pid !== drag.pointer) return;
    const wasNative = drag.native;
    let moved = drag.moved;
    const pointer = drag.pointer, capture = drag.capture, captured = drag.captured;
    drag = null;
    lastMoveX = lastMoveY = NaN;
    document.body.classList.remove('is-dragging');
    if (wasNative) {
      if (api.endDrag?.()) moved = true;
    }
    if (moved) lastPressMoved = true;
    if (collapsed && moved) {
      suppressRestore = true;
      setTimeout(() => { suppressRestore = false; }, 60);
    }
    if (captured && pointer !== undefined && capture?.hasPointerCapture?.(pointer)) {
      try { capture.releasePointerCapture(pointer); } catch {}
    }
  };
  document.addEventListener('pointerup', event => endDrag(true, event));
  document.addEventListener('pointercancel', event => { if (!drag?.native) endDrag(false, event); });
  document.addEventListener('lostpointercapture', event => { if (!drag?.native && drag?.captured) endDrag(false, event); });
  const restorePassthroughOnLeave = () => {
    if (!passthrough) return;
    setPassthroughGhost(false);
    if (hoverUnlock) {
      hoverUnlock = false;
      api.setPassthrough(true, { hoverUnlock: false }).catch(() => {});
    }
  };
  document.documentElement.addEventListener('pointerleave', restorePassthroughOnLeave);
  document.documentElement.addEventListener('mouseleave', restorePassthroughOnLeave);

  document.addEventListener('dblclick', event => {
    if (diffActive) return;
    if (event.target?.closest?.('button,.pin-menu,.pin-bar,.pin-ocr-result,.live-text-box,.live-text-bar,.pin-diff-bar,.pin-split-handle')) return;
    if (ocrMode) { runPinOcr(null); return; }
    if (prevPressMoved || lastPressMoved) return;
    collapse();
  });

  document.addEventListener('wheel', event => {
    if (passthrough || collapsed || menuOrigin) return;
    if (event.target?.closest?.('.pin-ocr-result,.pin-menu')) return;
    if (event.ctrlKey || event.shiftKey || event.altKey) {
      event.preventDefault();
      fade(opacity + (event.deltaY < 0 ? .05 : -.05), true);
      return;
    }
    if (textMode) {
      const pre = $('pin-text');
      if (pre.scrollHeight > pre.clientHeight + 2) return;
    }
    event.preventDefault();
    zoom(scale + (event.deltaY < 0 ? .1 : -.1), true);
  }, { passive: false });

  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing) return;
    if (event.repeat && [' ', 'Enter', 'Escape', 't', 'T'].includes(event.key)) { event.preventDefault(); return; }
    if ([' ', 'Enter'].includes(event.key) && event.target?.closest?.('button,input,select,textarea,[role=slider]')) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (!menu.hidden) { hideMenu(true); return; }
      if (ocrMode) { exitOcrMode(true); return; }
      if (diffActive) { exitDiffMode(); return; }
      if (liveTextActive || inPlaceTranslated) { liveTextActive = false; inPlaceTranslated = false; renderLiveLayer(); return; }
      if (!$('pin-ocr-result').hidden) { $('pin-ocr-result').hidden = true; return; }
      api.close();
      return;
    }
    if (ocrMode && event.key === 'Enter') { event.preventDefault(); runPinOcr(null); return; }
    if ((textMode || liveTextActive || inPlaceTranslated) && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c' && window.getSelection().toString()) return;
    if ((event.ctrlKey || event.metaKey) && ['c', 's'].includes(event.key.toLowerCase())) {
      event.preventDefault(); command(event.key.toLowerCase() === 'c' ? 'copy' : 'save'); return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key === '0') { event.preventDefault(); command('reset'); return; }
    if (menu.hidden && !event.ctrlKey && !event.altKey && !event.metaKey) {
      const k = event.key.toLowerCase();
      if (k === 'o' && !textMode) { event.preventDefault(); toggleOcrMode(); return; }
      if (k === 'l' && !textMode) { event.preventDefault(); toggleLiveText(); return; }
      if (k === 'y' && !textMode) { event.preventDefault(); toggleInPlaceTranslate(); return; }
      if (k === 'd' && !textMode) { event.preventDefault(); toggleDiffMode(false); return; }
      if (k === 't' || k === ' ') { event.preventDefault(); togglePassthrough(); return; }
      if (k === '0') { event.preventDefault(); command('reset'); return; }
    }
    if (menu.hidden) return;
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const buttons = [...menu.querySelectorAll('button')].filter(button => button.getClientRects().length && !button.disabled);
      let index = buttons.indexOf(document.activeElement);
      index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[index].focus();
    } else if (event.key === 'Tab') { event.preventDefault(); hideMenu(true); }
  });
  window.addEventListener('blur', () => { altHeld = false; rulerDrag = null; hideRuler(); hideMenu(); if (!drag?.native) endDrag(false); restorePassthroughOnLeave(); });
  api.getData().then(result => {
    if (!result.ok) throw Error(result.error);
    $('top-item').setAttribute('aria-checked', String(result.alwaysOnTop));
    textMode = result.data.kind === 'text';
    $('pin-image').hidden = textMode;
    $('pin-text').hidden = !textMode;
    for (const id of ['ocr-btn', 'live-text-btn', 'in-place-translate-btn', 'diff-btn', 'menu-ocr', 'menu-live', 'menu-translate', 'menu-diff']) {
      const el = $(id);
      if (el) el.hidden = textMode;
    }
    if (textMode) {
      $('copy').setAttribute('aria-label', '复制文字');
      $('copy').dataset.hint = '复制文字';
      $('pin-text').textContent = result.data.text;
      document.title = '随序 · 文字钉图';
      const copyLabel = menu.querySelector('[data-command=copy] .pin-menu-label');
      const saveLabel = menu.querySelector('[data-command=save] .pin-menu-label');
      const visualHead = $('pin-menu-visual-head');
      if (copyLabel) copyLabel.textContent = '复制文字';
      if (saveLabel) saveLabel.textContent = '文字另存为';
      if (visualHead) visualHead.textContent = '交互模式';
    } else $('pin-image').src = result.data.url;
    baseW = result.data.width;
    baseH = result.data.height;
    syncOverflowUi();
  }).catch(error => notify(error.message, true));
})();
