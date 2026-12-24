'use strict';

function mergeLauncherApps(ordered, incoming) {
  if (!ordered.length) return incoming;
  const keep = ordered.filter(app => !app.demoteOnce);
  const tail = ordered.filter(app => app.demoteOnce);
  // Only insert new regular apps before the trailing utility group. Do not
  // reshuffle a helper the user has deliberately dragged into an earlier page.
  let end = keep.length;
  while (end && keep[end - 1].auxiliary) end--;
  return [...keep.slice(0,end), ...incoming.filter(app => !app.auxiliary),
    ...keep.slice(end), ...tail, ...incoming.filter(app => app.auxiliary)];
}

// Keep one live page. Only build its neighbour while a gesture is in flight.
function installLaunchpadGestures({ viewport, grid, folderBar, current, last, tiles, show, move, activate, context }) {
  let pointer = null, neighbour = null, direction = 0, offset = 0, animation = null;
  let wheelTimer, edgeTimer, lastWheel = 0, speed = 0, ignoreClick = false;
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const at = event => document.elementFromPoint(event.clientX, event.clientY)?.closest('#apps-grid .app-item');
  const transform = x => `translate3d(${x}px,0,0)`;
  function resetSlide() {
    clearTimeout(wheelTimer);
    animation?.cancel();
    animation = null;
    grid.style.transform = '';
    neighbour?.remove();
    neighbour = null;
    direction = offset = speed = 0;
  }
  function slide(x) {
    const width = viewport.clientWidth;
    const sign = -Math.sign(x);
    if (direction !== sign) {
      neighbour?.remove();
      neighbour = null;
      direction = sign;
      const page = current() + sign;
      if (sign && page >= 0 && page <= last()) {
        neighbour = document.createElement('div');
        neighbour.className = 'apps-grid';
        neighbour.inert = true;
        neighbour.innerHTML = tiles(page);
        viewport.append(neighbour);
      }
    }
    offset = Math.sign(x) * Math.min(width, Math.abs(x));
    const pos = neighbour ? offset : Math.sign(x) * Math.min(52, Math.abs(x) * .22);
    grid.style.transform = transform(pos);
    if (neighbour) neighbour.style.transform = transform(pos + direction * width);
  }
  function settle(force = false) {
    const width = viewport.clientWidth;
    const advance = neighbour && (force || Math.abs(offset) > width * .23 ||
      (Math.abs(offset) > 20 && Math.abs(offset + speed * 150) > width * .18 && speed * offset > 0));
    const to = advance ? -direction * width : 0;
    const next = current() + (advance ? direction : 0);
    const finish = () => {
      resetSlide();
      if (next !== current()) show(next);
    };
    if (motion.matches || !width) return finish();
    const options = { duration: 190, easing: 'cubic-bezier(.18,.78,.24,1)', fill: 'forwards' };
    const animate = (el, end) => el.animate([{ transform: el.style.transform }, { transform: transform(end) }], options);
    if (neighbour) animate(neighbour, to + direction * width);
    animation = animate(grid, to);
    animation.onfinish = finish;
  }
  function go(page) {
    if (page < 0 || page > last() || page === current()) return;
    resetSlide();
    if (Math.abs(page - current()) > 1) return show(page);
    slide((current() - page) * 2);
    settle(true);
  }
  function wheel(event) {
    if (event.ctrlKey || event.metaKey || pointer || !last()) return;
    event.preventDefault();
    const now = performance.now(), dt = Math.max(8, now - lastWheel);
    lastWheel = now;
    if (animation) return;
    const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY);
    const delta = -(horizontal ? event.deltaX : event.deltaY) * (event.deltaMode ? 36 : 1);
    if (!delta) return;
    if (!horizontal && Math.abs(delta) >= 90 && !offset && current() - Math.sign(delta) >= 0 &&
        current() - Math.sign(delta) <= last()) return go(current() - Math.sign(delta));
    speed = delta / Math.min(32, dt);
    slide(offset + delta);
    clearTimeout(wheelTimer);
    if (Math.abs(offset) >= viewport.clientWidth * .7) settle();
    else wheelTimer = setTimeout(() => settle(), 85);
  }
  function cleanDrop() {
    grid.querySelector('[data-drop]')?.removeAttribute('data-drop');
    folderBar.classList.remove('extract');
  }
  function cancel() {
    clearTimeout(edgeTimer);
    pointer?.ghost?.remove();
    pointer?.button?.classList.remove('drag-source');
    pointer = null;
    cleanDrop();
    resetSlide();
  }
  function drag(event, p) {
    if (!p.ghost) {
      const icon = p.button.querySelector('.app-icon');
      const box = icon.getBoundingClientRect();
      p.ghost = icon.cloneNode(true);
      p.ghost.classList.add('app-ghost');
      p.ghost.style.setProperty('--app-size', box.width + 'px');
      p.button.classList.add('drag-source');
      viewport.parentElement.append(p.ghost);
    }
    const { clientX: x, clientY: y } = event;
    p.ghost.style.transform = `translate3d(${x}px,${y}px,0) translate(-50%,-50%) scale(1.08)`;
    const bounds = viewport.getBoundingClientRect();
    const edge = x < bounds.left + 16 ? -1 : x > bounds.right - 16 ? 1 : 0;
    if (edge !== p.edge) {
      clearTimeout(edgeTimer);
      p.edge = edge;
      if (edge) edgeTimer = setTimeout(() => {
        const next = current() + edge;
        if (pointer !== p || next < 0 || next > last()) return;
        show(next);
        p.edge = 0;
      }, 470);
    }
    cleanDrop();
    p.target = null;
    p.action = null;
    if (!folderBar.hidden && (y < bounds.top || x < bounds.left || x > bounds.right || y > bounds.bottom)) {
      folderBar.classList.add('extract');
      p.action = 'extract';
      return;
    }
    if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return;
    const button = at(event);
    if (!button) { p.action = 'end'; return; }
    p.target = Number(button.dataset.slot);
    const r = button.querySelector('.app-icon').getBoundingClientRect();
    const dx = x - r.left - r.width / 2;
    const merge = folderBar.hidden && !p.button.querySelector('.folder-icon') &&
      Math.abs(dx) < r.width * .54 && y < r.bottom + 6 && y > r.top - 6;
    p.action = merge ? 'merge' : dx < 0 ? 'before' : 'after';
    button.dataset.drop = p.action;
  }
  grid.addEventListener('click', event => {
    const item = event.target.closest('.app-item');
    if (item && (!ignoreClick || !event.detail)) activate(Number(item.dataset.slot));
  });
  grid.addEventListener('contextmenu', event => {
    event.preventDefault();
    const item = event.target.closest('.app-item');
    if (item && !pointer) context(Number(item.dataset.slot));
  });
  viewport.addEventListener('pointerdown', event => {
    if (event.button || !event.isPrimary || pointer) return;
    resetSlide();
    ignoreClick = false;
    const button = at(event);
    pointer = { id: event.pointerId, button, x: event.clientX, y: event.clientY, time: performance.now(),
      start: current(), slot: button ? Number(button.dataset.slot) : null };
  });
  window.addEventListener('pointermove', event => {
    const p = pointer;
    if (!p || p.id !== event.pointerId) return;
    const now = performance.now();
    if (!p.mode) {
      if (Math.hypot(event.clientX - p.x, event.clientY - p.y) < 7) return;
      ignoreClick = true;
      p.mode = p.button && (event.pointerType === 'mouse' || now - p.time > 300) ? 'drag' : 'slide';
      if (viewport.hasPointerCapture(p.id) || event.buttons) viewport.setPointerCapture(p.id);
    }
    if (p.mode === 'drag') return drag(event, p);
    speed = (event.clientX - (p.lastX ?? p.x)) / Math.max(8, now - p.time);
    p.time = now;
    p.lastX = event.clientX;
    slide(event.clientX - p.x);
  });
  window.addEventListener('pointerup', event => {
    const p = pointer;
    if (!p || p.id !== event.pointerId) return;
    pointer = null;
    if (p.mode === 'slide') {
      if (performance.now() - p.time > 90) speed = 0;
      settle();
    } else if (p.mode === 'drag') {
      pointer = p;
      drag(event, p);
      cancel();
      if (p.action) move(p.start, p.slot, p.target, p.action);
    }
  });
  window.addEventListener('pointercancel', cancel);
  window.addEventListener('blur', cancel);
  viewport.addEventListener('wheel', wheel, { passive: false });
  return { cancel, go, dragging: () => Boolean(pointer?.mode) };
}
