'use strict';
(() => {
  const api = window.suira?.clipboardPreview;
  const $ = id => document.getElementById(id);
  const KIND_LABELS = { text: '文字', link: '链接', image: '图片', files: '文件' };
  let current = null;
  let imgZoom = 0; // 0 = fit, >0 = explicit scale factor
  let textSize = 15;
  let toastTimer = 0;
  let pan = null;
  let loadSeq = 0;

  function notify(text, error = false) {
    const el = $('preview-toast');
    el.textContent = text;
    el.classList.toggle('is-error', error);
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2000);
  }

  function formatSize(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${bytes} B`;
  }

  function applyZoom() {
    if (!current) return;
    const item = current.item;
    if (item.kind === 'image') {
      const img = $('preview-image');
      const wrap = $('preview-image-wrap');
      if (imgZoom <= 0) {
        wrap.classList.remove('is-zoomed');
        img.style.width = '';
        img.style.height = '';
        $('preview-zoom-reset').textContent = '适应';
      } else {
        wrap.classList.add('is-zoomed');
        const nw = img.naturalWidth || item.meta?.width || 400;
        const nh = img.naturalHeight || item.meta?.height || 300;
        img.style.width = `${Math.round(nw * imgZoom)}px`;
        img.style.height = `${Math.round(nh * imgZoom)}px`;
        $('preview-zoom-reset').textContent = `${Math.round(imgZoom * 100)}%`;
      }
    } else {
      $('preview-text').style.setProperty('--preview-font-size', `${textSize}px`);
      $('preview-zoom-reset').textContent = `${Math.round((textSize / 15) * 100)}%`;
    }
  }

  function stepZoom(dir) {
    if (!current) return;
    if (current.item.kind === 'image') {
      const img = $('preview-image');
      const base = imgZoom > 0 ? imgZoom : (img.naturalWidth ? img.clientWidth / img.naturalWidth : 1);
      imgZoom = Math.min(4, Math.max(0.25, Math.round((base + dir * 0.25) * 100) / 100));
    } else {
      textSize = Math.min(32, Math.max(11, textSize + dir * 2));
    }
    applyZoom();
  }

  function resetZoom() {
    if (!current) return;
    if (current.item.kind === 'image') {
      imgZoom = imgZoom === 0 ? 1 : 0;
    } else {
      textSize = 15;
    }
    applyZoom();
  }

  function renderEmpty(message = '该记录已不存在或无可预览内容') {
    current = null;
    imgZoom = 0;
    $('preview-shell')?.classList.remove('is-pure-image');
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
    current = data;
    imgZoom = 0;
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
        imgEl.onerror = () => {
          if (current?.item?.id !== expectedId) return;
          if (item.thumbnail && imgEl.src !== item.thumbnail) {
            imgEl.src = item.thumbnail;
          } else {
            $('preview-shell')?.classList.remove('is-pure-image');
            imgWrapEl.hidden = true;
            $('preview-empty').textContent = '原图片无法读取或已被移动';
            $('preview-empty').hidden = false;
          }
        };
        imgEl.removeAttribute('src');
        imgEl.src = src;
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

  $('act-copy').onclick = async () => {
    if (!current?.item) return;
    const reqSession = current.session;
    const res = await window.suira?.returnTo?.commit({
      itemId: current.item.id,
      intent: 'copy-only',
      previewSession: reqSession
    });
    if (!current || current.session !== reqSession) return;
    if (res?.ok) notify('已复制到剪贴板');
    else notify(res?.error || '复制失败', true);
  };
  $('act-edit').onclick = async () => {
    if (!current?.item) return;
    const res = await window.suira?.imageEditor?.open({ itemId: current.item.id });
    if (res?.ok) api?.close();
    else notify(res?.error || '打开改图失败', true);
  };
  $('act-pin').onclick = async () => {
    if (!current?.item) return;
    const actionId = current.item.kind === 'image' ? 'image.pin' : 'text.pin';
    const res = await window.suira?.actions?.run(current.item.id, actionId);
    if (res?.ok) { notify('已钉在桌面'); api?.close(); }
    else notify(res?.error || '钉图失败', true);
  };
  $('act-save').onclick = async () => {
    if (!current?.item) return;
    const res = await window.suira?.clipboardBar?.saveImage(current.item.id);
    if (res?.ok) notify('图片已保存');
    else if (!res?.canceled) notify(res?.error || '保存失败', true);
  };
  $('act-open').onclick = async () => {
    if (!current?.item) return;
    const res = await window.suira?.actions?.run(current.item.id, 'output.open');
    if (res?.ok) api?.close();
    else notify(res?.error || '打开链接失败', true);
  };

  const imgWrap = $('preview-image-wrap');
  imgWrap.addEventListener('click', event => {
    if ($('preview-shell')?.classList.contains('is-pure-image') && event.target === imgWrap) {
      api?.close();
    }
  });
  imgWrap.addEventListener('pointerdown', event => {
    if (!imgWrap.classList.contains('is-zoomed') || event.button !== 0) return;
    pan = { x: event.clientX, y: event.clientY, sl: imgWrap.scrollLeft, st: imgWrap.scrollTop, id: event.pointerId };
    imgWrap.classList.add('is-dragging');
    try { imgWrap.setPointerCapture(event.pointerId); } catch {}
  });
  imgWrap.addEventListener('pointermove', event => {
    if (!pan) return;
    imgWrap.scrollLeft = pan.sl - (event.clientX - pan.x);
    imgWrap.scrollTop = pan.st - (event.clientY - pan.y);
  });
  const endPan = () => {
    if (!pan) return;
    try { imgWrap.releasePointerCapture(pan.id); } catch {}
    pan = null;
    imgWrap.classList.remove('is-dragging');
  };
  imgWrap.addEventListener('pointerup', endPan);
  imgWrap.addEventListener('pointercancel', endPan);

  $('preview-stage').addEventListener('wheel', event => {
    if (!current) return;
    if (current.item.kind === 'image' || event.ctrlKey) {
      event.preventDefault();
      stepZoom(event.deltaY < 0 ? 1 : -1);
    }
  }, { passive: false });

  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' || (event.key === ' ' && !window.getSelection()?.toString())) {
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
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c' && !window.getSelection()?.toString()) {
      event.preventDefault();
      $('act-copy').click();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) $('preview-image').removeAttribute('src');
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
