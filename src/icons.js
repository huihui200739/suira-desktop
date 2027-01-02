'use strict';
// Shared 24-unit line drawings. Keep the original action names for existing windows.
(() => {
  const rect = (x, y, w, h, r = 2) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}"/>`;
  const circle = (x, y, r) => `<circle cx="${x}" cy="${y}" r="${r}"/>`;
  const path = d => `<path d="${d}"/>`;
  const frame = path('M3 9V6q0-2 2-2h4m6 0h4q2 0 2 2v3m0 6v3q0 2-2 2h-4m-6 0H5q-2 0-2-2v-3');
  const squareFrame = path('M3 9V5q0-2 2-2h4m6 0h4q2 0 2 2v4m0 6v4q0 2-2 2h-4m-6 0H5q-2 0-2-2v-4');
  const lens = path('M18 10.5A7.5 7.5 0 1 1 3 10.5A7.5 7.5 0 1 1 18 10.5ZM16 16L21 21');
  const drop = path('M12 2.3C10 5 4 10 4 13.7A8 8 0 0 0 20 13.7C20 10 14 5 12 2.3Z');
  const taskFolder = path('M2 7Q2 4 5 4H9L12 6H19Q22 6 22 9V17Q22 20 19 20H5Q2 20 2 17Z');
  const drawings = {
    favorite: path('M12 20.5s-7-4.5-9-8.8C1.6 8.6 3.5 5 7 5c2 0 3.7 1.1 5 2.8C13.3 6.1 15 5 17 5c3.5 0 5.4 3.6 4 6.7-2 4.3-9 8.8-9 8.8z'),
    image: '<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8" cy="9" r="1.5"/><path d="m4 17 5-5 4 4 4-7 4 8"/>',
    subtract: path('M5 12h14'),
    add: path('M5 12h14M12 5v14'),
    zoom_out: lens + path('M7 10H13'),
    zoom_in: lens + path('M7 10H13M10 7V13'),
    opacity_down: drop + path('M9 14H15'),
    opacity_up: drop + path('M9 14H15M12 11V17'),
    collapse: path('M3 3L12 13L21 3') + path('M6 21H18'),
    task_add: taskFolder + path('M9 13H15M12 10V16'),
    task_added: taskFolder + path('M8 13l3 3 5-6'),
    source_select: path('M9 20H6Q3 20 3 17V6Q3 3 6 3H18Q21 3 21 6V10') + path('M12 12L21 15L17 17L15 21Z'),
    retry: path('M21 11A9 9 0 1 0 20 16') + path('M15 11H21V5'),
    copy: rect(8,8,13,13,3) + path('M5 16q-2-.5-2-3V6q0-3 3-3h7q2.5 0 3 2'),
    more_horizontal: [5,12,19].map(x => circle(x,12,.9)).join(''),
    dismiss: path('M6 6l12 12M18 6 6 18'),
    maximize: rect(5,5,14,14,2.5),
    restore: rect(4,8,12,12) + path('M8 5q0-1 2-1h8q2 0 2 2v8q0 2-1 2'),
    arrow_expand: path('M14 4h6v6m0-6-6 6') + path('M4 14v6h6m-6 0 6-6'),
    chevron_left: path('m15 6-6 6 6 6'),
    chevron_right: path('m9 6 6 6-6 6'),
    chevron_down: path('m6 9 6 6 6-6'),
    chevron_up: path('m6 15 6-6 6 6'),
    history: path('M3 5v5h5M3.5 10A8.8 8.8 0 1 1 5 17M12 7.5V12l3 2'),
    settings: circle(12,12,3.3) + path('M10 3Q12 2 14 3l.6 2.1 2.1 1.2 2.2-.5q1.7 1.4 2 3.5L19.3 11v2l1.6 1.7q-.3 2.1-2 3.5l-2.2-.5-2.1 1.2L14 21q-2 1-4 0l-.6-2.1-2.1-1.2-2.2.5q-1.7-1.4-2-3.5L4.7 13v-2L3.1 9.3q.3-2.1 2-3.5l2.2.5 2.1-1.2Z'),
    keyboard: rect(2,5,20,14,3) + path('M6 9h.3m3.7 0h.3m3.7 0h.3m3.7 0h.3M6 12h.3m3.7 0h.3m3.7 0h.3m3.7 0h.3M8 15h8'),
    comment: path('M8 4h8q5 0 5 5v5q0 5-5 5h-6l-6 3 1-4q-2-1-2-4V9q0-5 5-5ZM8 10h8m-8 4h5'),
    question: circle(12,12,9) + path('M9.2 9a2.9 2.9 0 1 1 4.7 2.3q-1.9 1-1.9 2.5M12 17h.01'),
    key: path('M8 3h8q3 0 3 3v14q0 1.5-1.3.7L12 17l-5.7 3.7Q5 21.5 5 20V6q0-3 3-3ZM9 8h6'),
    todo: rect(3,3,18,18,5) + path('m8 12 3 3 5-6'),
    paste: rect(8,3,8,4) + path('M8 5H6Q4 5 4 8v10q0 3 3 3h10q3 0 3-3V8q0-3-2-3h-2M8 12h8m-8 4h6'),
    eye: path('M2 12Q6 5 12 5t10 7q-4 7-10 7T2 12Z') + circle(12,12,3),
    eye_off: path('M3 3l18 18M9 5.5Q16 3 22 12l-2.5 3.5M5 8l-3 4q6 9 15 6m-8-7a3 3 0 0 0 4 4'),
    delete: path('M3.5 6h17M9 6V4q0-1 1-1h4q1 0 1 1v2M5.5 6l1 13q.2 2 2.5 2h6q2.3 0 2.5-2l1-13M10 10v7m4-7v7'),
    search: circle(10.5,10.5,7) + path('m16 16 5 5'),
    grid: [3,14].map(x => rect(x,3,7,7) + rect(x,14,7,7)).join(''),
    flow: rect(3,3,7,10) + rect(3,17,7,4,1.5) + rect(14,3,7,6) + rect(14,13,7,8),
    crop: path('M7 3v12q0 2 2 2h12M3 7h12q2 0 2 2v12'),
    capture: frame + path('M8 12h8m-4-4v8'),
    capture_translate: squareFrame + path('m8 16 4-9 4 9m-6.5-3h5'),
    collect: path('M12 3v12m-4-4 4 4 4-4M6 3q-3 0-3 3v12q0 3 3 3h12q3 0 3-3V6q0-3-3-3'),
    collect_capture: squareFrame + path('M12 7v10m-4-4 4 4 4-4'),
    collect_session: path('m3 7.5 9-4.5 9 4.5-9 4.5zM3 12l9 4.5 9-4.5M3 16.5l9 4.5 9-4.5'),
    pen: path('m4 20 4.7-1.2L20 7.5a2.5 2.5 0 0 0-3.5-3.6L5.2 15.2 4 20ZM14 6.5l3.5 3.5'),
    arrow: path('M5 19 19 5M8 5h11v11'),
    line: path('M5 19 19 5'),
    highlighter: path('m14 3 7 7-8 8-7-7 8-8Zm-6.5 10L4 17l3 3 4-3.5M3 21h13'),
    text: path('M4 8V5h16v3m-8-3v14m-4 0h8'),
    eraser: path('m4 13 9-9q1.5-1.5 3 0l5 5q1.5 1.5 0 3l-8 8H8l-4-4q-1.5-1.5 0-3Zm3-3 9 9m-5 1h10'),
    spotlight: rect(3,4,18,16,3) + circle(12,12,4),
    mosaic: [4,10,16].map((x,i) => rect(x,i===1?10:4,4,4,1) + (i===1?'':rect(x,16,4,4,1))).join('') + rect(4,10,4,4,1) + rect(16,10,4,4,1),
    steps: circle(12,12,9) + path('m10 10 2-2v8m-2 0h4'),
    undo: path('M9 5 4 10l5 5M4 10h10q6 0 6 6v3'),
    redo: path('m15 5 5 5-5 5m5-5H10q-6 0-6 6v3'),
    pin: path('m14 3 7 7-4 1-4 6-6-6 6-4 1-4ZM10 14l-7 7'),
    long: path('M5 9V4h14v5M5 15v5h14v-5M12 7v10m-3-3 3 3 3-3'),
    ocr: frame + path('M8 9h8m-4 0v7m-2 0h4'),
    translate: path('M3 5h11M8 3v2m-3 3c1 4 4 7 8 9M12 5c-1 6-4 10-9 13m11 2 4-11 4 11m-6-4h4'),
    folder: path('M3 7q0-3 3-3h4l3 3h5q3 0 3 3v7q0 3-3 3H6q-3 0-3-3Z'),
    save: path('M12 3v12m-5-5 5 5 5-5M4 16v2q0 2 2 2h12q2 0 2-2v-2'),
    check: path('m4 12 5 5L20 6'),
    compare: rect(3,5,18,14,3) + path('M12 2v20m4-13 2-2m-2 7 5-5'),
    sparkle: path('M10 3q0 9 9 9-9 0-9 9 0-9-8-9 8 0 8-9ZM19 2v6m-3-3h6'),
    stamp: path('M5 17v-2q0-3 4-3h1L9 6a3 3 0 1 1 6 0l-1 6h1q4 0 4 3v2ZM4 21h16'),
    qr: rect(3,3,7,7) + rect(14,3,7,7) + rect(3,14,7,7) + path('M14 14h3v3h4v4m-7 0h2m5-7h.1'),
    sticker: path('M5 4q2-1 7-1 9 0 9 7v4l-7 7h-4Q3 21 3 14V9q0-4 2-5Zm9 17v-4q0-3 3-3h4M8 9h.1m5 0h.1M8 13q2 2 4 0'),
    reset: path('M4 5v5h5m-5 0a8.5 8.5 0 1 1 1 7')
  };
  const markup = body => body
    ? `<svg class="fluent-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round" stroke-linecap="round">${body}</svg>`
    : '';
  // Each surface owns only its extra paths. Never interpolate external IDs into SVG.
  function createSet(extra, fallback) {
    const lookup = name => Object.hasOwn(drawings, name) ? drawings[name] :
      Object.hasOwn(extra, name) ? extra[name] : '';
    const missing = fallback ? lookup(fallback) : '';
    return name => markup(lookup(name) || missing);
  }
  const svg = createSet({});
  // Swap only the glyph. Keep the focus target, label and original SVG nodes.
  const pending = new WeakMap();
  function confirmIcon(button, success, drawing, className) {
    const icon = button?.querySelector?.('svg.fluent-icon');
    if (!icon) return;
    pending.get(icon)?.();
    if (!success) return;
    const original = [...icon.childNodes];
    icon.innerHTML = drawing;
    icon.classList.add(className);
    const timer = setTimeout(restore, 1200);
    function restore() {
      clearTimeout(timer);
      pending.delete(icon);
      icon.classList.remove(className);
      icon.replaceChildren(...original);
    }
    pending.set(icon, restore);
  }
  const confirmed = (button, success = true) => confirmIcon(button, success, drawings.check, 'icon-copied');
  const taskAdded = (button, success = true) => confirmIcon(button, success, drawings.task_added, 'icon-task-added');
  function scanning(button, busy) {
    if (!button) return;
    if (busy) button.setAttribute('aria-busy', 'true');
    else button.removeAttribute('aria-busy');
    button.querySelector('svg.fluent-icon')?.classList.toggle('icon-scanning', busy);
  }
  function mount(root = document) {
    root.querySelectorAll('[data-icon]').forEach(node => {
      const markup = svg(node.dataset.icon);
      if (!markup) return;
      if (node.localName === 'svg') {
        node.innerHTML = drawings[node.dataset.icon];
        node.classList.add('fluent-icon');
        node.setAttribute('viewBox', '0 0 24 24');
        node.setAttribute('aria-hidden', 'true');
        node.setAttribute('focusable', 'false');
        node.removeAttribute('data-icon');
      }
      else node.innerHTML = markup;
    });
  }
  window.suiraIcons = Object.freeze({ svg, mount, confirmed, copied: confirmed, taskAdded, scanning, createSet, names: Object.freeze(Object.keys(drawings)) });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => mount(), { once:true });
  else mount();
})();
