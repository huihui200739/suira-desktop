'use strict';
(() => {
  const api = window.toastApi;
  const host = document.getElementById('toast-host');
  const preview = document.getElementById('capture-preview');
  const image = document.getElementById('capture-preview-image');
  if (!api || !host || !window.SuiraActionToast) return;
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

  image.addEventListener('pointerenter', () => setPreviewHover(true));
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
      const { src, width, height, compact } = payload.preview;
      image.width = width;
      image.height = height;
      image.src = src;
      preview.classList.toggle('is-compact', compact);
      preview.hidden = false;
      if (image.matches(':hover')) setPreviewHover(true);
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
