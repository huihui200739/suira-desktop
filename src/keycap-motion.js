'use strict';

// Immediate light feedback + cross-keycap Hover Proximity Glow + 120ms tactile hit ripple.
// Caches keycap geometry once on grid entry/resize: pointermove frames perform ZERO layout reads.
(() => {
  const PROXIMITY_RADIUS = 138;

  function attach(root, { suspended = () => false } = {}) {
    const reduce = matchMedia('(prefers-reduced-motion: reduce)');
    const touched = new Set(), proxActive = new Set(), lastSweep = new WeakMap(), tails = new Map(), ripples = new Map();
    let active = null, pressed = null, point = null, box = null, dwell = 0, frame = 0, pulseTimer = 0;
    let gridCache = null, gridCacheWidth = 0;

    const keyFrom = node => {
      const key = node?.closest?.('.key');
      return key && root.contains(key) && !key.disabled && key.dataset.state !== 'unimplemented' ? key : null;
    };

    function cacheGrid() {
      const keys = root.querySelectorAll('.key');
      const list = [];
      for (const el of keys) {
        if (el.disabled || el.dataset.state === 'unimplemented') continue;
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          list.push({ el, left: r.left, top: r.top, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 });
        }
      }
      gridCache = list;
      gridCacheWidth = innerWidth;
    }

    function clearProximity() {
      for (const el of proxActive) {
        el.classList.remove('is-key-prox');
        el.style.removeProperty('--prox-x');
        el.style.removeProperty('--prox-y');
        el.style.removeProperty('--prox-glow');
      }
      proxActive.clear();
    }

    function triggerRipple(key) {
      if (!key || reduce.matches || suspended()) return;
      // Consecutive hits share the same short ripple without forcing layout.
      if (ripples.has(key)) return;
      touched.add(key);
      key.classList.add('is-key-triggered');
      ripples.set(key, setTimeout(() => {
        key.classList.remove('is-key-triggered');
        ripples.delete(key);
      }, 150));
    }

    function release() {
      pressed?.classList.remove('is-key-pressed');
      pressed = null;
      clearTimeout(pulseTimer);
      pulseTimer = 0;
    }

    function leave(feedback = true) {
      clearTimeout(dwell);
      cancelAnimationFrame(frame);
      dwell = frame = 0;
      active?.classList.remove('is-key-near', 'is-key-hover', 'is-key-sheen');
      active?.style.removeProperty('--key-rx');
      active?.style.removeProperty('--key-ry');
      active?.style.removeProperty('--glow-x');
      active?.style.removeProperty('--glow-y');
      if (active && feedback && !reduce.matches && !suspended()) {
        const key = active;
        clearTimeout(tails.get(key));
        key.classList.add('is-key-trail');
        tails.set(key, setTimeout(() => { key.classList.remove('is-key-trail'); tails.delete(key); }, 60));
      }
      active = box = null;
    }

    function clear(invalidateCache = false) {
      leave(false);
      release();
      clearProximity();
      if (invalidateCache) gridCache = null;
      point = null;
      for (const timer of tails.values()) clearTimeout(timer);
      tails.clear();
      for (const timer of ripples.values()) clearTimeout(timer);
      ripples.clear();
      for (const key of touched) {
        key.classList.remove('is-key-near', 'is-key-hover', 'is-key-trail', 'is-key-pressed', 'is-key-sheen', 'is-key-triggered', 'is-key-prox');
        key.style.removeProperty('--key-rx');
        key.style.removeProperty('--key-ry');
        key.style.removeProperty('--glow-x');
        key.style.removeProperty('--glow-y');
        key.style.removeProperty('--prox-x');
        key.style.removeProperty('--prox-y');
        key.style.removeProperty('--prox-glow');
      }
      touched.clear();
    }

    function update() {
      frame = 0;
      if (!point || reduce.matches || suspended()) return;
      if (active && box) {
        const rx = (point.x - box.left) / box.width;
        const ry = (point.y - box.top) / box.height;
        const x = Math.max(-1, Math.min(1, rx * 2 - 1));
        const y = Math.max(-1, Math.min(1, ry * 2 - 1));
        active.style.setProperty('--key-rx', (-y * 3).toFixed(2) + 'deg');
        active.style.setProperty('--key-ry', (x * 3).toFixed(2) + 'deg');
        active.style.setProperty('--glow-x', (Math.max(0, Math.min(1, rx)) * 100).toFixed(1) + '%');
        active.style.setProperty('--glow-y', (Math.max(0, Math.min(1, ry)) * 100).toFixed(1) + '%');
      }
      if (!gridCache || gridCacheWidth !== innerWidth) return;
      const nextProx = new Set();
      for (const item of gridCache) {
        if (item.el === active) continue;
        const dx = point.x - item.cx;
        const dy = point.y - item.cy;
        const distSq = dx * dx + dy * dy;
        if (distSq <= PROXIMITY_RADIUS * PROXIMITY_RADIUS) {
          const glow = Math.pow(1 - Math.sqrt(distSq) / PROXIMITY_RADIUS, 1.5);
          item.el.style.setProperty('--prox-x', (Math.round((point.x - item.left) / 4) * 4) + 'px');
          item.el.style.setProperty('--prox-y', (Math.round((point.y - item.top) / 4) * 4) + 'px');
          item.el.style.setProperty('--prox-glow', glow.toFixed(2));
          if (!proxActive.has(item.el)) {
            item.el.classList.add('is-key-prox');
            touched.add(item.el);
          }
          nextProx.add(item.el);
        }
      }
      for (const prev of proxActive) {
        if (!nextProx.has(prev)) {
          prev.classList.remove('is-key-prox');
          prev.style.removeProperty('--prox-x');
          prev.style.removeProperty('--prox-y');
          prev.style.removeProperty('--prox-glow');
        }
      }
      proxActive.clear();
      for (const el of nextProx) proxActive.add(el);
    }

    function enter(event, key, { allowLayoutRead = true } = {}) {
      if (!key || key === active || event.pointerType === 'touch' || reduce.matches || suspended()) return;
      leave();
      clearTimeout(tails.get(key));
      tails.delete(key);
      key.classList.remove('is-key-trail');
      active = key;
      touched.add(key);
      const cached = gridCache && gridCacheWidth === innerWidth ? gridCache.find(entry => entry.el === key) : null;
      if (cached) {
        box = { left: cached.left, top: cached.top, width: cached.width, height: cached.height };
      } else if (allowLayoutRead) {
        box = key.getBoundingClientRect();
      } else {
        box = null;
      }
      point = { x: event.clientX, y: event.clientY };
      key.classList.add('is-key-near');
      if (allowLayoutRead) {
        // One style read per discrete pointerover starts CSS transitions cleanly without per-frame layout reads.
        const card = key.querySelector('.key-card');
        if (card) getComputedStyle(card).transform;
      }
      frame = requestAnimationFrame(update);
      dwell = setTimeout(() => {
        dwell = 0;
        if (active !== key || reduce.matches || suspended()) return;
        if (!gridCache || gridCacheWidth !== innerWidth) {
          cacheGrid();
          if (!frame) frame = requestAnimationFrame(update);
        }
        if (!box) {
          const refreshed = gridCache?.find(entry => entry.el === key);
          if (refreshed) box = { left: refreshed.left, top: refreshed.top, width: refreshed.width, height: refreshed.height };
        }
        key.classList.add('is-key-hover');
        if (performance.now() - (lastSweep.get(key) ?? -Infinity) >= 280) {
          lastSweep.set(key, performance.now());
          key.classList.add('is-key-sheen');
        }
      }, 40);
    }

    root.addEventListener('pointerover', event => enter(event, keyFrom(event.target), { allowLayoutRead: true }));
    root.addEventListener('pointermove', event => {
      if (reduce.matches || suspended()) { clear(); return; }
      if (event.pointerType === 'touch') return;
      const key = keyFrom(event.target);
      if (key && key !== active) enter(event, key, { allowLayoutRead: false });
      point = { x: event.clientX, y: event.clientY };
      if (!frame) frame = requestAnimationFrame(update);
    }, { passive: true });
    root.addEventListener('pointerout', event => { if (active && !active.contains(event.relatedTarget)) leave(); });
    root.addEventListener('pointerleave', clear);
    root.addEventListener('animationend', event => {
      if (event.animationName === 'keycap-sweep') keyFrom(event.target)?.classList.remove('is-key-sheen');
    });
    root.addEventListener('pointerdown', event => {
      if (event.button !== 0 || reduce.matches || suspended()) return;
      const key = keyFrom(event.target);
      if (!key) return;
      release();
      pressed = key;
      touched.add(key);
      key.classList.add('is-key-pressed');
      key.classList.remove('is-key-sheen');
      triggerRipple(key);
    });
    document.addEventListener('pointerup', release);
    document.addEventListener('pointercancel', clear);
    root.addEventListener('keydown', event => {
      if (![' ', 'Enter'].includes(event.key) || event.repeat || reduce.matches || suspended()) return;
      const key = keyFrom(event.target);
      if (key) {
        release();
        pressed = key;
        touched.add(key);
        key.classList.add('is-key-pressed');
        triggerRipple(key);
      }
    });
    root.addEventListener('keyup', release);
    root.addEventListener('focusout', clear);
    window.addEventListener('blur', () => clear(false));
    window.addEventListener('resize', () => clear(true));
    document.addEventListener('pointerout', event => { if (!event.relatedTarget) clear(); });
    document.addEventListener('visibilitychange', () => { if (document.hidden) clear(); });
    reduce.addEventListener('change', clear);

    return {
      clear,
      pulse(key) {
        if (!key || reduce.matches || suspended()) return;
        release();
        pressed = key;
        touched.add(key);
        key.classList.add('is-key-pressed');
        triggerRipple(key);
        pulseTimer = setTimeout(release, 110);
      }
    };
  }
  window.SuiraKeycapMotion = { attach };
})();
