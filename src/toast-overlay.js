'use strict';
(() => {
  const api = window.toastApi;
  const host = document.getElementById('toast-host');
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

  api.onShow((payload) => {
    if (!payload) {
      activeId = '';
      controller.hide(false);
      return;
    }
    activeId = String(payload.id || '');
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
