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
  let pointer = null;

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
  frame.addEventListener('pointerdown', (event) => {
    if (!activeId || event.button !== 0 || event.pointerType !== 'mouse') return;
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
    frame.setPointerCapture(event.pointerId);
  });
  frame.addEventListener('pointermove', (event) => {
    if (!pointer || pointer.id !== event.pointerId || !(event.buttons & 1)) return;
    if (Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) < 6) return;
    pointer = null;
    frame.releasePointerCapture(event.pointerId);
    if (activeId) api.startDrag(activeId);
    setPreviewHover(false);
  });
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    frame.addEventListener(name, () => { pointer = null; });
  }
  stage.addEventListener('pointerleave', () => setPreviewHover(false));
  preview.addEventListener('pointerleave', () => setPreviewHover(false));
  preview.addEventListener('click', (event) => {
    const action = event.target.closest('button')?.dataset.action;
    if (!activeId || !action) return;
    if (action === 'close') api.dismiss(activeId);
    else void api.trigger(activeId, action);
  });

  api.onShow((payload) => {
    pointer = null;
    if (payload?.exiting) {
      if (activeId === payload.id) {
        activeId = '';
        preview.classList.add('is-exiting');
      }
      return;
    }
    preview.hidden = true;
    preview.classList.remove('is-hovered', 'is-exiting');
    image.removeAttribute('src');
    if (!payload) {
      activeId = '';
      controller.hide(false);
      return;
    }
    activeId = String(payload.id || '');
    if (payload.preview) {
      controller.hide(false);
      const { src, width, height, isLong, origWidth, origHeight, inset } = payload.preview;
      preview.style.setProperty('--preview-inset', `${inset}px`);
      frame.style.width = `${width}px`;
      frame.style.height = `${height}px`;
      image.width = width;
      image.height = height;
      image.src = src;
      preview.classList.toggle('is-long', Boolean(isLong));
      if (longBadge && longLabel) {
        longBadge.hidden = !isLong;
        if (isLong) {
          const dims = origWidth && origHeight ? `${origWidth}×${origHeight}` : '已复制';
          longLabel.textContent = `长截图 · ${dims}`;
        }
      }
      preview.hidden = false;
      stage.getAnimations().forEach(animation => { animation.currentTime = 0; animation.play(); });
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
    if(payload.collection){
      const {folder,icon}=window.CollectionSurface;
      const card=host.querySelector('.suira-atoast-card');
      card.classList.add('is-collection');
      const mark=card.querySelector('.task-folder-mark');
      if(mark)folder(mark,payload.destination?.art);
      card.querySelector('.suira-atoast-close').replaceChildren(icon('dismiss'));
      const icons={undo:'undo',note:'note',move:'move',also:'add',continue:'play',review:'inbox'};
      for(const button of card.querySelectorAll('[data-toast-action]')){
        const name=icons[button.dataset.toastAction];
        button.title=button.textContent;
        if(name)button.prepend(icon(name));
      }
    }
  });
})();
