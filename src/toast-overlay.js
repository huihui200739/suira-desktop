'use strict';
(() => {
  const api = window.toastApi;
  const host = document.getElementById('toast-host');
  const preview = document.getElementById('capture-preview');
  const stage = document.getElementById('capture-preview-stage');
  const frame = document.getElementById('capture-preview-frame');
  const image = document.getElementById('capture-preview-image');
  const longBadge = document.getElementById('capture-preview-long-badge');
  const longLabel = document.getElementById('capture-preview-long-label');
  if (!api || !host || !preview || !stage || !frame || !image || !window.SuiraActionToast) return;
  let activeId = '';

  const controller = window.SuiraActionToast.mount(host, {
    onHoverChange: (hovering) => {
      if (activeId && typeof api.setHover === 'function') api.setHover(activeId, hovering);
    },
    onDismiss: () => {
      if (activeId) {
        const id = activeId;
        activeId = '';
        api.dismiss(id);
      }
    }
  });

  function setPreviewHover(hovering) {
    if (preview.classList.contains('is-hovered') === hovering) return;
    preview.classList.toggle('is-hovered', hovering);
    if (activeId) api.setHover(activeId, hovering);
  }

  frame.addEventListener('pointerenter', () => setPreviewHover(true));
  stage.addEventListener('pointerleave', () => setPreviewHover(false));
  preview.addEventListener('pointerleave', () => setPreviewHover(false));
  preview.addEventListener('click', (event) => {
    const action = event.target.closest('button')?.dataset.action;
    if (!activeId || !action) return;
    if (action === 'close') api.dismiss(activeId);
    else void api.trigger(activeId, action);
  });

  api.onShow((payload) => {
    preview.hidden = true;
    preview.classList.remove('is-hovered');
    image.removeAttribute('src');
    if (!payload) {
      activeId = '';
      controller.hide(false);
      return;
    }
    activeId = String(payload.id || '');
    if (payload.preview) {
      controller.hide(false);
      const { src, width, height, compact, isLong, origWidth, origHeight, inset = 14 } = payload.preview;
      preview.style.setProperty('--preview-inset', `${inset}px`);
      frame.style.width = `${width}px`;
      frame.style.height = `${height}px`;
      image.width = width;
      image.height = height;
      image.src = src;
      preview.classList.toggle('is-compact', Boolean(compact));
      preview.classList.toggle('is-long', Boolean(isLong));
      if (longBadge && longLabel) {
        longBadge.hidden = !isLong;
        if (isLong) {
          const dims = origWidth && origHeight ? `${origWidth}×${origHeight}` : '已复制';
          longLabel.textContent = `长截图 · ${dims}`;
        }
      }
      preview.hidden = false;
      if (frame.matches(':hover')) setPreviewHover(true);
      return;
    }
    const idForToast = activeId;
    controller.show({
      ...payload,
      actions: (Array.isArray(payload.actions) ? payload.actions : []).map((act) => ({
        ...act,
        keepOpen: true
      })),
      onAction: async (actionId) => {
        if (!activeId || activeId !== idForToast) return;
        const res = await api.trigger(idForToast, actionId);
        if (res && res.ok === false && !res.stale && activeId === idForToast) {
          controller.show({
            title: String(res.error || '执行动作失败'),
            type: 'error',
            durationMs: 2800
          });
        }
      }
    });
  });
})();
