'use strict';
(() => {
  const api = window.suira?.clipboardPreview;
  const $ = id => document.getElementById(id);
  const KIND_LABELS = { text: '文字', link: '链接', image: '图片', files: '文件' };
  let current = null;
  let imgZoom = 0; // non-pure fallback zoom (unused in pure-image whole-window mode)
  let pureScale = 1;
  let pureInitialScale = 1;
  let pureResizeEpoch = 0;
  let pureResizeInFlight = false;
  let pureOpQueue = [];
  let pureScaleReady = false;
  let pureUserZoomed = false;
  let pureResetMode = 'fit'; // 'fit' | 'actual' | 'custom'
  let textSize = 15;
  let toastTimer = 0;
  let drag = null;
  let moveFrame = 0;
  let movePoint = null;
  let suppressClickClose = false;
  let prevPressMoved = false;
  let lastPressMoved = false;
  let loadSeq = 0;

  const isPureImage = () => Boolean($('preview-shell')?.classList.contains('is-pure-image'));

  function notify(text, error = false, duration = error ? 5000 : 2000) {
    const el = isPureImage() ? $('preview-pure-toast') : $('preview-toast');
    const other = isPureImage() ? $('preview-toast') : $('preview-pure-toast');
    if (other) other.hidden = true;
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('is-error', error);
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, duration);
  }

  function formatSize(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${bytes} B`;
  }

  function imageNaturalSize() {
    const item = current?.item;
    const mw = Number(item?.meta?.width) || 0;
    const mh = Number(item?.meta?.height) || 0;
    if (mw > 0 && mh > 0) return { nw: mw, nh: mh };
    const img = $('preview-image');
    const nw = img?.naturalWidth || 0;
    const nh = img?.naturalHeight || 0;
    return { nw, nh };
  }

  function resetPureResizeState() {
    pureResizeEpoch++;
    pureResizeInFlight = false;
    pureOpQueue = [];
    pureScaleReady = false;
    pureUserZoomed = false;
    pureResetMode = 'fit';
  }

  function formatPureScaleLabel(scale) {
    const pct = scale * 100;
    return `${pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`;
  }

  function syncPureImageBox() {
    const img = $('preview-image');
    if (!img) return;
    if (!isPureImage()) {
      img.style.width = '';
      img.style.height = '';
      return;
    }
    const { nw, nh } = imageNaturalSize();
    const availW = Math.max(1, window.innerWidth - 24);
    const availH = Math.max(1, window.innerHeight - 24);
    if (nw > 0 && nh > 0) {
      const maxFit = Math.min(availW / nw, availH / nh);
      const drawScale = pureScaleReady ? Math.min(pureScale, maxFit) : Math.min(1, maxFit);
      img.style.width = `${Math.max(1, Math.round(nw * drawScale))}px`;
      img.style.height = `${Math.max(1, Math.round(nh * drawScale))}px`;
    } else {
      img.style.width = '';
      img.style.height = '';
    }
  }

  function syncPureInitialScale() {
    const { nw, nh } = imageNaturalSize();
    if (!nw || !nh) return false;
    const availW = Math.max(1, window.innerWidth - 24);
    const availH = Math.max(1, window.innerHeight - 24);
    pureInitialScale = Math.round(Math.min(1, availW / nw, availH / nh) * 10000) / 10000;
    if (!pureUserZoomed) {
      pureScale = pureInitialScale;
      pureResetMode = 'fit';
    }
    pureScaleReady = true;
    syncPureImageBox();
    return true;
  }

  async function flushPureResize(epoch) {
    if (pureResizeInFlight || !pureScaleReady) return;
    pureResizeInFlight = true;
    try {
      while (pureOpQueue.length && epoch === pureResizeEpoch) {
        if (!current || !isPureImage() || !api?.resize) {
          pureOpQueue = [];
          break;
        }
        const { nw, nh } = imageNaturalSize();
        if (!nw || !nh) break;
        const op = pureOpQueue.shift();
        let targetScale = pureScale;
        let nextResetMode = pureResetMode;
        if (op.type === 'fit') {
          targetScale = 1;
          nextResetMode = 'fit';
        } else if (op.type === 'reset') {
          if (pureResetMode === 'fit' && Math.abs(pureScale - pureInitialScale) <= 0.005) {
            targetScale = 1;
            nextResetMode = 'actual';
          } else {
            targetScale = pureInitialScale;
            nextResetMode = 'fit';
          }
        } else {
          const factor = op.dir > 0 ? 1.15 : 1 / 1.15;
          targetScale = Math.min(4, Math.max(0.001, Math.round(pureScale * factor * 10000) / 10000));
          nextResetMode = 'custom';
        }
        let res = null;
        try {
          res = await api.resize({
            naturalWidth: nw,
            naturalHeight: nh,
            scale: targetScale,
            session: current.session,
            seq: current.seq,
            itemId: current.item.id
          });
        } catch {
          res = null;
        }
        if (epoch !== pureResizeEpoch) return;
        if (res?.stale) {
          pureOpQueue = [];
          break;
        }
        if (res?.ok) {
          const applied = Number(res.scale);
          pureScale = Number.isFinite(applied) && applied > 0 ? applied : targetScale;
          pureResetMode = nextResetMode;
          if (op.type === 'fit') pureInitialScale = pureScale;
          syncPureImageBox();
          if (op.announce) notify(formatPureScaleLabel(pureScale), false, 900);
        }
      }
    } finally {
      if (epoch === pureResizeEpoch) {
        pureResizeInFlight = false;
        if (pureOpQueue.length && pureScaleReady) {
          const { nw, nh } = imageNaturalSize();
          if (nw && nh) flushPureResize(epoch);
        }
      }
    }
  }

  function enqueuePureOp(op, front = false) {
    if (!current || !isPureImage() || !api?.resize) return;
    if (front) {
      pureOpQueue.unshift(op);
    } else {
      if (pureOpQueue.length >= 32) pureOpQueue.shift();
      pureOpQueue.push(op);
    }
    flushPureResize(pureResizeEpoch);
  }

  function applyZoom() {
    if (!current) return;
    const item = current.item;
    if (item.kind === 'image') {
      const wrap = $('preview-image-wrap');
      wrap.classList.remove('is-zoomed');
      syncPureImageBox();
      $('preview-zoom-reset').textContent = `${Math.round(pureScale * 100)}%`;
    } else {
      $('preview-text').style.setProperty('--preview-font-size', `${textSize}px`);
      $('preview-zoom-reset').textContent = `${Math.round((textSize / 15) * 100)}%`;
    }
  }

  function stepZoom(dir) {
    if (!current) return;
    if (current.item.kind === 'image' && isPureImage()) {
      pureUserZoomed = true;
      enqueuePureOp({ type: 'step', dir: dir > 0 ? 1 : -1, announce: true });
      return;
    }
    if (current.item.kind !== 'image') {
      textSize = Math.min(32, Math.max(11, textSize + dir * 2));
      applyZoom();
    }
  }

  function resetZoom() {
    if (!current) return;
    if (current.item.kind === 'image' && isPureImage()) {
      pureUserZoomed = true;
      enqueuePureOp({ type: 'reset', announce: true });
      return;
    }
    if (current.item.kind !== 'image') {
      textSize = 15;
      applyZoom();
    }
  }

  function syncPureCloseBtn() {
    const btn = $('preview-pure-close');
    if (btn) btn.hidden = !isPureImage();
  }

  function renderEmpty(message = '该记录已不存在或无可预览内容') {
    resetActions();
    current = null;
    imgZoom = 0;
    resetPureResizeState();
    $('preview-shell')?.classList.remove('is-pure-image');
    syncPureCloseBtn();
    $('preview-kind').textContent = '记录';
    $('preview-kind').dataset.kind = 'text';
    $('preview-title').textContent = '暂无预览';
    $('preview-sub').textContent = '';
    $('preview-index').textContent = '0 / 0';
    $('preview-prev').disabled = true;
    $('preview-next').disabled = true;
    $('preview-nav').hidden = true;
    $('preview-zoom-group').hidden = true;
    $('preview-image').removeAttribute('src');
    $('preview-image-wrap').hidden = true;
    $('preview-text-wrap').hidden = true;
    $('preview-files-wrap').hidden = true;
    $('preview-empty').textContent = message;
    $('preview-empty').hidden = false;
    $('act-open').hidden = true;
    $('act-edit').hidden = true;
    $('act-pin').hidden = true;
    $('act-save').hidden = true;
    $('act-copy').hidden = true;
  }

  function render(data) {
    if (!data?.item) {
      renderEmpty(data?.error || '该记录已不存在或无可预览内容');
      return;
    }
    resetActions();
    current = data;
    imgZoom = 0;
    resetPureResizeState();
    endDrag();
    prevPressMoved = false;
    lastPressMoved = false;
    if ($('preview-pure-toast')) $('preview-pure-toast').hidden = true;
    if ($('preview-toast')) $('preview-toast').hidden = true;
    $('act-copy').hidden = false;
    $('preview-empty').textContent = '暂无可预览内容';
    const { item, index = 0, total = 1, imageDataUrl = '' } = data;
    const kind = KIND_LABELS[item.kind] ? item.kind : 'text';
    const badge = $('preview-kind');
    badge.textContent = KIND_LABELS[kind];
    badge.dataset.kind = kind;

    const title = item.title || (kind === 'image' ? '图片' : kind === 'files' ? '文件列表' : (item.text || '').trim().split(/\r?\n/)[0]?.slice(0, 60) || '文字');
    $('preview-title').textContent = title;

    const subParts = [];
    if (kind === 'image') {
      if (item.meta?.width && item.meta?.height) subParts.push(`${item.meta.width} × ${item.meta.height}`);
      if (item.meta?.byteSize) subParts.push(formatSize(item.meta.byteSize));
    } else if (kind === 'files') {
      const list = String(item.text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      subParts.push(`${list.length || 1} 个文件`);
    } else {
      const chars = [...String(item.text || '')].length;
      const lines = String(item.text || '').split(/\r?\n/).length;
      subParts.push(`${chars} 字符`, `${lines} 行`);
    }
    if (item.source?.appName) subParts.push(item.source.appName);
    $('preview-sub').textContent = subParts.join(' · ');

    $('preview-index').textContent = `${index + 1} / ${Math.max(1, total)}`;
    $('preview-prev').disabled = total <= 1 || index <= 0;
    $('preview-next').disabled = total <= 1 || index >= total - 1;
    $('preview-nav').hidden = total <= 1;

    $('preview-image-wrap').hidden = kind !== 'image';
    $('preview-text-wrap').hidden = !(kind === 'text' || kind === 'link');
    $('preview-files-wrap').hidden = kind !== 'files';
    $('preview-empty').hidden = false;
    $('preview-zoom-group').hidden = kind === 'files';

    const imgEl = $('preview-image');
    const imgWrapEl = $('preview-image-wrap');
    imgEl.style.width = '';
    imgEl.style.height = '';
    imgWrapEl.classList.remove('is-zoomed', 'is-dragging');
    imgWrapEl.scrollTo(0, 0);
    if (kind === 'image') {
      const src = imageDataUrl || item.thumbnail || '';
      if (src) {
        $('preview-shell')?.classList.add('is-pure-image');
        const expectedId = item.id;
        const expectedEpoch = pureResizeEpoch;
        const hadMetaDims = Boolean(Number(item.meta?.width) > 0 && Number(item.meta?.height) > 0);
        imgEl.onload = () => {
          if (current?.item?.id !== expectedId || pureResizeEpoch !== expectedEpoch) return;
          if (!hadMetaDims && imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0 && api?.resize) {
            if (!pureScaleReady) {
              pureScaleReady = true;
              enqueuePureOp({ type: 'fit', announce: false }, true);
            }
          } else {
            if (!pureScaleReady || (!pureUserZoomed && !pureResizeInFlight && !pureOpQueue.length)) {
              syncPureInitialScale();
            } else {
              syncPureImageBox();
            }
            if (pureScaleReady && pureOpQueue.length) flushPureResize(expectedEpoch);
          }
        };
        imgEl.onerror = () => {
          if (current?.item?.id !== expectedId) return;
          if (item.thumbnail && imgEl.src !== item.thumbnail) {
            imgEl.src = item.thumbnail;
          } else {
            resetPureResizeState();
            $('preview-shell')?.classList.remove('is-pure-image');
            syncPureCloseBtn();
            imgWrapEl.hidden = true;
            $('preview-empty').textContent = '原图片无法读取或已被移动';
            $('preview-empty').hidden = false;
          }
        };
        imgEl.removeAttribute('src');
        imgEl.src = src;
        if (hadMetaDims) syncPureInitialScale();
        $('preview-empty').hidden = true;
      } else {
        $('preview-shell')?.classList.remove('is-pure-image');
        imgEl.removeAttribute('src');
        imgWrapEl.hidden = true;
      }
    } else if (kind === 'files') {
      $('preview-shell')?.classList.remove('is-pure-image');
      imgEl.removeAttribute('src');
      const ul = $('preview-files');
      ul.replaceChildren();
      const lines = String(item.text || item.filePath || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      for (const line of lines) {
        const li = document.createElement('li');
        const ext = line.includes('.') ? line.split('.').pop().slice(0, 6) : 'FILE';
        const tag = document.createElement('span');
        tag.className = 'preview-file-badge';
        tag.textContent = ext;
        const text = document.createElement('span');
        text.textContent = line;
        li.append(tag, text);
        ul.append(li);
      }
      $('preview-empty').hidden = lines.length > 0;
    } else {
      $('preview-shell')?.classList.remove('is-pure-image');
      $('preview-text').textContent = item.text || item.title || '';
      $('preview-empty').hidden = Boolean((item.text || item.title || '').length);
    }

    $('act-open').hidden = kind !== 'link';
    $('act-edit').hidden = kind !== 'image';
    $('act-pin').hidden = !(kind === 'image' || kind === 'text');
    $('act-save').hidden = kind !== 'image';
    syncPureCloseBtn();
    $('preview-hint').textContent = kind === 'image'
      ? '滚轮或 +/- 放大查看 · 点击比例切换 1:1 / 适应 · ←/→ 切换 · Space / Esc 关闭'
      : 'Ctrl+滚轮或 +/- 调整字号 · 可直接选中文字复制 · ←/→ 切换 · Space / Esc 关闭';
    applyZoom();
    $('preview-stage').scrollTo(0, 0);
  }

  async function loadCurrent() {
    if (!api) return;
    const seq = ++loadSeq;
    const res = await api.getData();
    if (seq !== loadSeq || res?.stale) return;
    if (res?.ok) render(res);
    else renderEmpty(res?.error || '内容已不存在');
  }

  async function stepItem(delta) {
    if (!api) return;
    const seq = ++loadSeq;
    const res = await api.navigate(delta);
    if (seq !== loadSeq || res?.stale) return;
    if (res?.ok) render(res);
    else renderEmpty(res?.error || '内容已不存在');
  }

  $('preview-prev').onclick = () => stepItem(-1);
  $('preview-next').onclick = () => stepItem(1);
  $('preview-zoom-in').onclick = () => stepZoom(1);
  $('preview-zoom-out').onclick = () => stepZoom(-1);
  $('preview-zoom-reset').onclick = resetZoom;
  $('preview-close').onclick = () => api?.close();
  const pureCloseBtn = $('preview-pure-close');
  if (pureCloseBtn) {
    pureCloseBtn.addEventListener('pointerdown', event => event.stopPropagation());
    pureCloseBtn.addEventListener('dblclick', event => event.stopPropagation());
    pureCloseBtn.onclick = event => {
      event.stopPropagation();
      api?.close();
    };
  }

  const actionButtons = ['copy','edit','pin','save','open'].map(id => $('act-' + id));
  let pendingAction = null;
  function resetActions() {
    pendingAction = null;
    for (const button of actionButtons) {
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  }

  function bindAction(name, request, success, failure, close = false) {
    const button = $('act-' + name);
    button.onclick = async () => {
      if (!current?.item || pendingAction) return;
      const view = current;
      const seq = loadSeq;
      const focused = document.activeElement === button;
      pendingAction = view;
      for (const control of actionButtons) control.disabled = true;
      button.setAttribute('aria-busy', 'true');
      try {
        const res = await request(view.item, view.session);
        if (current !== view || seq !== loadSeq || res?.canceled) return;
        if (!res?.ok) { notify(res?.error || failure, true); return; }
        if (success) notify(success);
        if (close) await api?.close({ session:view.session, seq:view.seq, itemId:view.item.id });
      } catch {
        if (current === view && seq === loadSeq) notify(failure, true);
      } finally {
        if (pendingAction === view) {
          resetActions();
          if (focused && document.activeElement === document.body) button.focus({ preventScroll:true });
        }
      }
    };
  }
  bindAction('copy', (item, session) => window.suira?.returnTo?.commit({
    itemId: item.id, intent: 'copy-only', previewSession: session
  }), '已复制到剪贴板', '复制失败，请重试。');
  bindAction('edit', item => window.suira?.imageEditor?.open({ itemId:item.id }),
    '', '打开改图失败，请重试。', true);
  bindAction('pin', item => window.suira?.actions?.run(item.id, item.kind === 'image' ? 'image.pin' : 'text.pin'),
    '已钉在桌面', '钉图失败，请重试。', true);
  bindAction('save', item => window.suira?.clipboardBar?.saveImage(item.id),
    '图片已保存', '保存失败，请重试。');
  bindAction('open', item => window.suira?.actions?.run(item.id, 'output.open'),
    '', '打开链接失败，请重试。', true);

  const imgWrap = $('preview-image-wrap');
  imgWrap.addEventListener('click', event => {
    if (suppressClickClose) { suppressClickClose = false; return; }
    if (isPureImage() && event.target === imgWrap) {
      api?.close();
    }
  });
  imgWrap.addEventListener('dblclick', event => {
    if (prevPressMoved || lastPressMoved) return;
    if (isPureImage() && event.button === 0) {
      event.preventDefault();
      api?.close();
    }
  });
  imgWrap.addEventListener('pointerdown', event => {
    if (!isPureImage() || event.button !== 0 || event.target?.closest?.('#preview-pure-close')) return;
    if (drag) endDrag();
    prevPressMoved = lastPressMoved;
    lastPressMoved = false;
    suppressClickClose = false;
    const dragStart = api?.startDrag?.();
    const native = typeof dragStart === 'object' && dragStart !== null
      ? Boolean(dragStart.started)
      : Boolean(dragStart);
    const bounds = dragStart?.bounds;
    drag = {
      sx: event.screenX,
      sy: event.screenY,
      x: Number.isFinite(bounds?.x) ? bounds.x : window.screenX,
      y: Number.isFinite(bounds?.y) ? bounds.y : window.screenY,
      pointer: event.pointerId,
      moved: false,
      native,
      captured: false
    };
  });
  window.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.pointer || drag.native) return;
    if (!drag.moved && Math.hypot(event.screenX - drag.sx, event.screenY - drag.sy) < 3) return;
    if (!drag.moved) {
      drag.moved = true;
      lastPressMoved = true;
      try {
        imgWrap.setPointerCapture(event.pointerId);
        drag.captured = true;
      } catch {}
    }
    imgWrap.classList.add('is-dragging');
    movePoint = { x: Math.round(drag.x + event.screenX - drag.sx), y: Math.round(drag.y + event.screenY - drag.sy) };
    api?.move?.(movePoint);
  });
  const endDrag = (event = null) => {
    if (!drag) return;
    if (event && event.pointerId !== undefined && event.pointerId !== drag.pointer) return;
    if (moveFrame) {
      cancelAnimationFrame(moveFrame);
      moveFrame = 0;
      if (movePoint) api?.move?.(movePoint);
    }
    const wasNative = drag.native;
    let moved = drag.moved;
    const pid = drag.pointer;
    const captured = drag.captured;
    drag = movePoint = null;
    if (wasNative && api?.endDrag?.()) moved = true;
    if (moved) {
      lastPressMoved = true;
      suppressClickClose = true;
      setTimeout(() => { suppressClickClose = false; }, 0);
    }
    imgWrap.classList.remove('is-dragging');
    if (captured && pid !== undefined && imgWrap.hasPointerCapture?.(pid)) {
      try { imgWrap.releasePointerCapture(pid); } catch {}
    }
  };
  api?.onDragMoved?.(() => {
    if (!drag) return;
    drag.moved = true;
    lastPressMoved = true;
    imgWrap.classList.add('is-dragging');
  });
  api?.onDragEnded?.((moved) => {
    if (!drag || !drag.native) return;
    if (moved) drag.moved = true;
    endDrag();
  });
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', event => { if (!drag?.native) endDrag(event); });
  window.addEventListener('resize', syncPureImageBox);
  imgWrap.addEventListener('lostpointercapture', event => { if (!drag?.native) endDrag(event); });

  async function runContextCommand(command) {
    if (!command) return;
    if (command === 'copy') $('act-copy').click();
    else if (command === 'pin') $('act-pin').click();
    else if (command === 'edit') $('act-edit').click();
    else if (command === 'save') $('act-save').click();
    else if (command === 'prev') stepItem(-1);
    else if (command === 'next') stepItem(1);
    else if (command === 'zoom-in') stepZoom(1);
    else if (command === 'zoom-out') stepZoom(-1);
    else if (command === 'zoom-reset') resetZoom();
    else if (command === 'close') api?.close();
  }

  document.addEventListener('contextmenu', async event => {
    if (!isPureImage() || !current?.item || !api?.showContextMenu) return;
    event.preventDefault();
    const res = await api.showContextMenu({
      index: current.index || 0,
      total: current.total || 1,
      scale: pureScale
    });
    if (res?.ok && res.command) runContextCommand(res.command);
  });

  $('preview-stage').addEventListener('wheel', event => {
    if (!current) return;
    if (current.item.kind === 'image' || event.ctrlKey) {
      event.preventDefault();
      stepZoom(event.deltaY < 0 ? 1 : -1);
    }
  }, { passive: false });

  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    const key = event.key.toLowerCase();
    const spaceCloses = key === ' ' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
      && !event.target.closest?.('button, a, input, textarea, select, summary, [role="button"], [contenteditable]')
      && !window.getSelection()?.toString();
    if (event.key === 'Escape' || spaceCloses) {
      event.preventDefault();
      api?.close();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      stepItem(-1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      stepItem(1);
    } else if (event.key === '=' || event.key === '+') {
      event.preventDefault();
      stepZoom(1);
    } else if (event.key === '-') {
      event.preventDefault();
      stepZoom(-1);
    } else if (event.key === '0') {
      event.preventDefault();
      resetZoom();
    } else if ((event.ctrlKey || event.metaKey) && key === 'c' && !window.getSelection()?.toString()) {
      event.preventDefault();
      $('act-copy').click();
    } else if (isPureImage() && (event.ctrlKey || event.metaKey) && key === 's') {
      event.preventDefault();
      $('act-save').click();
    } else if (isPureImage() && !event.ctrlKey && !event.metaKey && !event.altKey && key === 'p') {
      event.preventDefault();
      $('act-pin').click();
    } else if (isPureImage() && !event.ctrlKey && !event.metaKey && !event.altKey && key === 'e') {
      event.preventDefault();
      $('act-edit').click();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      endDrag();
      $('preview-image').removeAttribute('src');
    }
  });

  let receivedShown = false;
  api?.onShown?.((data) => {
    receivedShown = true;
    if (data?.ok) {
      loadSeq++;
      render(data);
    } else {
      loadCurrent();
    }
  });
  setTimeout(() => {
    if (!receivedShown && !current) loadCurrent();
  }, 60);
})();
