'use strict';

// 共享交互：状态先变化，过渡可以被下一次输入打断，不锁鼠标或键盘。
(() => {
  // Start font decoding before the other launcher scripts populate the controls.
  // The panel runs first in defer order (interactive), the clipboard bar while
  // parsing (loading). Both install their handlers before DOMContentLoaded.
  const launcher = document.currentScript?.hasAttribute('data-launch-surface');
  if (launcher) {
    document.body.hidden = true;
    const font = document.fonts.load('14px "MiSans VF"').catch(() => {});
    // Deferred scripts can finish before MiSans. Avoid shaping the full keyboard
    // in fallback fonts only to throw that layout away a few milliseconds later.
    const waitForFont = document.currentScript.dataset.launchSurface === 'panel';
    document.addEventListener('DOMContentLoaded', () => {
      const revealBody = () => { document.body.hidden = false; };
      if (waitForFont) font.then(revealBody);
      else revealBody();
    }, {once:true});
  }
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const feedback = new WeakMap();
  const selectionGroups = [];
  const initializedGroups = new WeakSet();
  const initializedHovers = new WeakSet();
  const revealCleanups = new WeakMap();
  const revealing = new Set();
  const revealed = new WeakSet();
  const concealStates = new WeakMap();
  const concealing = new Set();
  const deliverStates = new WeakMap();
  const delivering = new Set();
  let inputMode = 'pointer';
  let activeViewTransition = null;
  let activeListCleanup = null;

  function skipActiveViewTransition() {
    if (activeViewTransition) {
      const vt = activeViewTransition;
      activeViewTransition = null;
      try { vt.skipTransition(); } catch {}
    }
    if (activeListCleanup) {
      const cleanup = activeListCleanup;
      activeListCleanup = null;
      try { cleanup(); } catch {}
    }
  }

  const markPointer = () => {
    inputMode = 'pointer';
    skipActiveViewTransition();
  };
  const markKeyboard = event => {
    if (['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return;
    inputMode = 'keyboard';
    skipActiveViewTransition();
  };
  document.addEventListener('pointerdown', markPointer, true);
  document.addEventListener('mousedown', markPointer, true);
  document.addEventListener('keydown', markKeyboard, true);

  function isVisible(node) {
    if (!node || !node.isConnected || document.hidden) return false;
    if (!node.getClientRects().length) return false;
    if (typeof node.checkVisibility === 'function' && !node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const box = node.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  }

  function stopReveal(element) {
    if (!element) return;
    revealCleanups.get(element)?.();
    revealCleanups.delete(element);
    revealing.delete(element);
    element.classList.remove('is-revealing');
  }

  function stopAllReveals() {
    for (const element of revealing) stopReveal(element);
  }

  function resetReveal(element) {
    if (!element) return;
    revealed.delete(element);
    stopReveal(element);
  }

  function reveal(element) {
    if (!element || revealed.has(element)) return;
    revealed.add(element);
    if (reduce.matches) {
      stopReveal(element);
      return;
    }
    stopReveal(element);
    element.classList.add('is-revealing');
    revealing.add(element);
    const onEnd = event => {
      if (event.target !== element) return;
      stopReveal(element);
    };
    element.addEventListener('animationend', onEnd);
    element.addEventListener('animationcancel', onEnd);
    revealCleanups.set(element, () => {
      element.removeEventListener('animationend', onEnd);
      element.removeEventListener('animationcancel', onEnd);
    });
  }

  function syncSelections() {
    selectionGroups.forEach(group => group.update(false));
  }

  function copyFeedback(element) {
    if (!element) return;
    element.querySelector('.copy-check')?.remove();
    const check = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    check.setAttribute('viewBox', '0 0 24 24');
    check.setAttribute('aria-hidden', 'true');
    check.classList.add('copy-check');
    const path = document.createElementNS(check.namespaceURI, 'path');
    path.setAttribute('d', 'M5 12l4 4L19 6');
    check.append(path);
    if (!reduce.matches) {
      check.classList.add('is-drawing');
      const done = () => check.classList.remove('is-drawing');
      path.addEventListener('animationend', done, { once: true });
      path.addEventListener('animationcancel', done, { once: true });
    }
    element.prepend(check);
  }

  function selectionGroup(group) {
    if (!group || initializedGroups.has(group)) return;
    initializedGroups.add(group);
    const indicator = document.createElement('span');
    indicator.className = 'shared-selection';
    indicator.setAttribute('aria-hidden', 'true');
    group.classList.add('has-shared-selection');
    group.append(indicator);
    const SPRING_DURATION_MS = 210;
    const KB_GLIDE_DURATION_MS = 110;
    const FALLBACK_BUFFER_MS = 80;
    const FALLBACK_POLL_MS = 80;
    const INFLIGHT_GRACE_MS = 120;
    const now = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());
    let previous = null;
    let motionToken = 0;
    let activeMotion = null;
    let supersededPending = 0;
    let hasObservedTransitionLifecycle = false;
    const inFlightTransitions = new Map();

    const getInFlight = prop => (prop ? (inFlightTransitions.get(prop) || 0) : 0);
    const decrementInFlight = prop => {
      if (!prop) return;
      const count = inFlightTransitions.get(prop) || 0;
      if (count <= 1) inFlightTransitions.delete(prop);
      else inFlightTransitions.set(prop, count - 1);
    };

    const getActivePrimaryAnimations = prop => {
      if (!prop || typeof indicator.getAnimations !== 'function') return [];
      try {
        const animations = indicator.getAnimations();
        if (!Array.isArray(animations) || animations.length === 0) return [];
        return animations.filter(anim => {
          if (!anim || (anim.playState !== 'running' && anim.playState !== 'pending')) return false;
          const animProp = anim.transitionProperty || anim.propertyName || '';
          return animProp === prop;
        });
      } catch {
        return [];
      }
    };

    const hasRunningPrimaryAnimation = prop => getActivePrimaryAnimations(prop).length > 0;

    const isStaleTransitionEnd = (motion, event) => {
      if (!motion) return false;
      const prop = event.propertyName || '';
      if (!prop && !hasObservedTransitionLifecycle) return false;
      const ref = motion.transitionStartedAt !== null ? motion.transitionStartedAt : motion.startedAt;
      return (now() - ref) < motion.minEndMs;
    };

    const clearPendingMotion = motion => {
      if (!motion) return;
      if (motion.frame1) cancelAnimationFrame(motion.frame1);
      if (motion.frame2) cancelAnimationFrame(motion.frame2);
      if (motion.fallbackTimer) clearTimeout(motion.fallbackTimer);
      motion.frame1 = 0;
      motion.frame2 = 0;
      motion.fallbackTimer = 0;
    };

    const stopMoving = () => {
      motionToken += 1;
      clearPendingMotion(activeMotion);
      activeMotion = null;
      supersededPending = 0;
      inFlightTransitions.clear();
      indicator.classList.remove('selection-moving', 'selection-kb-gliding');
    };

    const finishMotion = token => {
      if (!activeMotion || activeMotion.token !== token) return;
      const finishedClass = activeMotion.className;
      clearPendingMotion(activeMotion);
      activeMotion = null;
      supersededPending = 0;
      inFlightTransitions.clear();
      indicator.classList.remove(finishedClass);
    };

    const scheduleFallback = (motion, delay) => {
      if (!motion || activeMotion !== motion) return;
      if (motion.fallbackTimer) clearTimeout(motion.fallbackTimer);
      const token = motion.token;
      const timerId = setTimeout(() => {
        if (motion.fallbackTimer === timerId) motion.fallbackTimer = 0;
        checkFallback(motion, token);
      }, Math.max(0, Math.round(delay)));
      motion.fallbackTimer = timerId;
    };

    const checkFallback = (motion, token) => {
      if (!motion || activeMotion !== motion || activeMotion.token !== token) return;
      if (!motion.settled) {
        scheduleFallback(motion, FALLBACK_POLL_MS);
        return;
      }
      const activeAnims = getActivePrimaryAnimations(motion.primaryProp);
      if (activeAnims.length > 0) {
        for (const anim of activeAnims) {
          if (typeof anim === 'object' && anim.finished && typeof anim.finished.then === 'function' && !motion.watchedAnims.has(anim)) {
            motion.watchedAnims.add(anim);
            const onAnimSettled = () => {
              if (activeMotion !== motion || activeMotion.token !== token || !motion.settled) return;
              if (getActivePrimaryAnimations(motion.primaryProp).length > 0) {
                if (!motion.fallbackTimer) scheduleFallback(motion, FALLBACK_POLL_MS);
                return;
              }
              finishMotion(token);
            };
            anim.finished.then(onAnimSettled, onAnimSettled);
          }
        }
        scheduleFallback(motion, FALLBACK_POLL_MS);
        return;
      }
      const inFlightRef = motion.transitionStartedAt !== null
        ? motion.transitionStartedAt
        : (motion.settledAt !== null ? motion.settledAt : motion.startedAt);
      if (getInFlight(motion.primaryProp) > 0 && (now() - inFlightRef) < (motion.expectedMs + INFLIGHT_GRACE_MS)) {
        scheduleFallback(motion, FALLBACK_POLL_MS);
        return;
      }
      finishMotion(token);
    };

    indicator.addEventListener('transitionrun', event => {
      if (event.target !== indicator) return;
      hasObservedTransitionLifecycle = true;
      const prop = event.propertyName || '';
      if (prop) inFlightTransitions.set(prop, getInFlight(prop) + 1);
    });
    indicator.addEventListener('transitionstart', event => {
      if (event.target !== indicator) return;
      hasObservedTransitionLifecycle = true;
      if (!activeMotion) return;
      if (event.propertyName && event.propertyName !== activeMotion.primaryProp) return;
      if (!activeMotion.superseded || activeMotion.frame1 === 0) {
        activeMotion.started = true;
        activeMotion.transitionStartedAt = now();
        if (activeMotion.settled) {
          scheduleFallback(activeMotion, activeMotion.expectedMs + FALLBACK_BUFFER_MS);
        }
      }
    });
    indicator.addEventListener('transitionend', event => {
      if (event.target !== indicator) return;
      const prop = event.propertyName || '';
      if (prop) decrementInFlight(prop);
      if (!activeMotion) return;
      if (prop && prop !== activeMotion.primaryProp) return;
      if (hasRunningPrimaryAnimation(activeMotion.primaryProp) || getInFlight(activeMotion.primaryProp) > 0) {
        if (supersededPending > 0) supersededPending -= 1;
        return;
      }
      if (supersededPending > 0 && isStaleTransitionEnd(activeMotion, event)) {
        supersededPending -= 1;
        return;
      }
      finishMotion(activeMotion.token);
    });
    indicator.addEventListener('transitioncancel', event => {
      if (event.target !== indicator) return;
      const prop = event.propertyName || '';
      if (prop) decrementInFlight(prop);
      if (!activeMotion) return;
      if (!isVisible(group) || !isVisible(indicator)) {
        hideIndicator();
        return;
      }
      if (prop && prop !== activeMotion.primaryProp) return;
      const stillRunning = hasRunningPrimaryAnimation(activeMotion.primaryProp)
        || getInFlight(activeMotion.primaryProp) > 0;
      if (supersededPending > 0) {
        supersededPending -= 1;
        return;
      }
      if (stillRunning || !activeMotion.settled) return;
      finishMotion(activeMotion.token);
    });

    const hideIndicator = () => {
      stopMoving();
      indicator.hidden = true;
      previous = null;
    };

    const update = (allowMove = false) => {
      const active = group.querySelector('button[aria-pressed="true"], button.is-active');
      if (!isVisible(group) || !isVisible(active)) {
        hideIndicator();
        return;
      }
      const target = active.getBoundingClientRect();
      const parent = group.getBoundingClientRect();
      const x = target.left - parent.left + group.scrollLeft - group.clientLeft;
      const y = target.top - parent.top + group.scrollTop - group.clientTop;
      const width = target.width;
      const height = target.height;
      const parentWidth = parent.width;
      const parentHeight = parent.height;
      const scrollLeft = group.scrollLeft;
      const scrollTop = group.scrollTop;

      const sameRect = previous
        && previous.active === active
        && Math.abs(previous.x - x) < 0.5
        && Math.abs(previous.y - y) < 0.5
        && Math.abs(previous.width - width) < 0.5
        && Math.abs(previous.height - height) < 0.5
        && Math.abs(previous.parentWidth - parentWidth) < 0.5
        && Math.abs(previous.parentHeight - parentHeight) < 0.5;
      if (sameRect) return;

      const sameLayout = Boolean(
        previous
        && Math.abs(previous.parentWidth - parentWidth) < 0.5
        && Math.abs(previous.parentHeight - parentHeight) < 0.5
        && previous.scrollLeft === scrollLeft
        && previous.scrollTop === scrollTop
      );
      const keyboard = inputMode === 'keyboard' || Boolean(active.matches?.(':focus-visible'));
      const dx = previous ? Math.abs(previous.x - x) : 0;
      const dy = previous ? Math.abs(previous.y - y) : 0;
      const dw = previous ? Math.abs(previous.width - width) : 0;
      const dh = previous ? Math.abs(previous.height - height) : 0;
      const primaryProp = (dx >= 0.5 || dy >= 0.5)
        ? 'transform'
        : (dw >= 0.5 ? 'width' : (dh >= 0.5 ? 'height' : ''));
      // Only a selection change within the same visible, stable container travels.
      // Pointer switches use spring physics (.selection-moving); keyboard navigation uses
      // critically-damped glide (.selection-kb-gliding). First paint, hidden recovery,
      // container resize/scroll, and reduced motion always snap in 0ms.
      const canTravel = Boolean(
        allowMove
        && !reduce.matches
        && previous
        && previous.active !== active
        && isVisible(previous.active)
        && sameLayout
        && primaryProp
      );
      const canMove = canTravel && !keyboard;
      const canKbGlide = canTravel && keyboard;
      if (canTravel) {
        const superseded = Boolean(activeMotion);
        if (superseded) supersededPending += 1;
        clearPendingMotion(activeMotion);
        const token = ++motionToken;
        const className = canMove ? 'selection-moving' : 'selection-kb-gliding';
        const expectedMs = canMove ? SPRING_DURATION_MS : KB_GLIDE_DURATION_MS;
        const motion = {
          token,
          className,
          primaryProp,
          superseded,
          expectedMs,
          minEndMs: Math.round(expectedMs * 0.45),
          startedAt: now(),
          settledAt: null,
          transitionStartedAt: null,
          started: false,
          settled: false,
          frame1: 0,
          frame2: 0,
          fallbackTimer: 0,
          watchedAnims: new WeakSet()
        };
        activeMotion = motion;
        if (typeof requestAnimationFrame === 'function') {
          motion.frame1 = requestAnimationFrame(() => {
            motion.frame1 = 0;
            if (activeMotion !== motion) return;
            motion.frame2 = requestAnimationFrame(() => {
              motion.frame2 = 0;
              if (activeMotion !== motion) return;
              motion.settled = true;
              motion.settledAt = now();
              const elapsed = motion.transitionStartedAt !== null
                ? Math.max(0, motion.settledAt - motion.transitionStartedAt)
                : 0;
              const delay = Math.max(FALLBACK_POLL_MS, Math.round(motion.expectedMs + FALLBACK_BUFFER_MS - elapsed));
              scheduleFallback(motion, delay);
            });
          });
        } else {
          motion.settled = true;
          motion.settledAt = now();
          scheduleFallback(motion, expectedMs + FALLBACK_BUFFER_MS);
        }
        indicator.classList.toggle('selection-moving', canMove);
        indicator.classList.toggle('selection-kb-gliding', canKbGlide);
      } else {
        stopMoving();
      }
      indicator.hidden = false;
      Object.assign(indicator.style, {
        width: `${width}px`,
        height: `${height}px`,
        transform: `translate(${x}px, ${y}px)`
      });
      previous = { active, x, y, width, height, parentWidth, parentHeight, scrollLeft, scrollTop };
    };

    const resize = new ResizeObserver(() => update(false));
    resize.observe(group);
    const observeButtons = () => {
      group.querySelectorAll('button').forEach(button => resize.observe(button));
    };
    observeButtons();

    new MutationObserver(records => {
      let layoutMutated = false;
      let selectionMutated = false;
      for (const record of records) {
        if (record.target === indicator) continue;
        if (record.type === 'childList') {
          layoutMutated = true;
          observeButtons();
        } else if (record.attributeName === 'hidden') {
          layoutMutated = true;
        } else {
          selectionMutated = true;
        }
      }
      if (layoutMutated) update(false);
      else if (selectionMutated) update(true);
    }).observe(group, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'aria-pressed', 'hidden'] });

    group.addEventListener('scroll', () => update(false), { passive: true });
    selectionGroups.push({ update, hideIndicator, stopMoving });
    update(false);
  }

  // 焦点约束与返回来源；动效关闭不延后完成操作，也不会挡住下一次点击。
  function openDialog(layer, { surface = layer.firstElementChild, trigger = document.activeElement, close } = {}) {
    cancelConceal(layer);
    layer._dialogCleanup?.(false);
    const background = Array.from(document.querySelectorAll('.titlebar, .app-body'));
    const inertBefore = background.map(node => node.inert);
    background.forEach(node => { node.inert = true; });
    window.SuiraUI?.dismissHints?.();
    const focusable = () => Array.from(surface.querySelectorAll('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href]')).filter(node => node.getClientRects().length && !node.matches('.glass-select-native,[tabindex="-1"],[aria-hidden="true"]'));
    const focusFirst = () => {
      const list = focusable();
      (list.find(node => node.matches('input')) || list[0])?.focus({ preventScroll: true });
    };
    const onFocus = event => { if (!surface.contains(event.target)) focusFirst(); };
    const onKey = event => {
      if (event.key === 'Escape' && close) { event.preventDefault(); event.stopImmediatePropagation(); close(); return; }
      if (event.key !== 'Tab') return;
      const list = focusable(), first = list[0], last = list.at(-1);
      if (!first) { event.preventDefault(); return; }
      if (event.shiftKey && (document.activeElement === first || !surface.contains(document.activeElement))) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !surface.contains(document.activeElement))) {
        event.preventDefault(); first.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('focusin', onFocus);
    if (!surface.contains(document.activeElement)) focusFirst();
    let cleaned = false;
    layer._dialogCleanup = (restore = true) => {
      if (cleaned) return;
      cleaned = true;
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('focusin', onFocus);
      background.forEach((node, index) => { node.inert = inertBefore[index]; });
      if (restore && trigger?.isConnected && trigger.getClientRects().length && !trigger.closest('[inert]')) trigger.focus({ preventScroll: true });
    };
  }

  function notify(element, message, { error = false, copied = false, duration = error ? 5000 : 2200 } = {}) {
    if (!element) return;
    const previous = feedback.get(element);
    const repeats = previous && element.classList.contains('is-visible') && previous.message === String(message) && previous.error === error ? previous.repeats + 1 : 1;
    clearTimeout(previous?.timer);
    element.textContent = String(message) + (repeats > 1 ? `（${repeats} 次）` : '');
    if (!error && copied) copyFeedback(element);
    element.classList.toggle('is-error', error);
    element.classList.toggle('error', error);
    element.setAttribute('role', 'status');
    element.setAttribute('aria-live', 'polite');
    element.classList.add('is-visible');
    const timer = setTimeout(() => element.classList.remove('is-visible'), duration);
    feedback.set(element, { message: String(message), error, repeats, timer });
    return timer;
  }

  function installHints() {
    // A pointer click often leaves focus on a button. Focus is not hover:
    // only keyboard navigation may keep a focus hint alive without the pointer.
    const hint = document.createElement('div');
    hint.id = 'surface-hint'; hint.className = 'surface-hint'; hint.hidden = true;
    hint.setAttribute('role', 'tooltip'); document.body.append(hint);
    const titleHints = new WeakSet(), automaticLabels = new WeakMap();
    let target = null, source = '', timer = 0, frame = 0, mode = 'pointer';
    let pointer = null, blockedHover = null, shownBounds = null;
    const owner = node => node?.closest?.('[data-hint]') || null;
    function normalizeTitle(element) {
      const label = element.getAttribute('title');
      if (label === null) return;
      if (!element.dataset.hint || titleHints.has(element)) {
        if (label) element.dataset.hint = label;
        else delete element.dataset.hint;
        titleHints.add(element);
      }
      const previous = automaticLabels.get(element);
      if (element.matches('button, [role="button"]') && (!element.hasAttribute('aria-label') || element.getAttribute('aria-label') === previous)) {
        if (label) { element.setAttribute('aria-label', label); automaticLabels.set(element, label); }
        else { element.removeAttribute('aria-label'); automaticLabels.delete(element); }
      }
      element.removeAttribute('title');
    }
    function normalizeTree(node) {
      if (node.nodeType !== 1) return;
      if (node.hasAttribute('title')) normalizeTitle(node);
      node.querySelectorAll('[title]').forEach(normalizeTitle);
    }
    normalizeTree(document.documentElement);
    // Rendered lists, menus and changing pin/fullscreen labels must not recreate
    // a second native tooltip or retain the text from an earlier state.
    new MutationObserver(records => {
      for (const record of records) {
        if (record.type === 'attributes') normalizeTitle(record.target);
        else record.addedNodes.forEach(normalizeTree);
      }
    }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['title'] });
    const layoutStyle = text => String(text || '').split(';').filter(value => value.trim() && !value.trim().startsWith('--')).join(';');
    const activeObserver = new MutationObserver(records => {
      if (!target || frame) return;
      const changed = records.some(record => {
        if (hint.contains(record.target)) return false;
        if (record.type !== 'attributes') return true;
        const element = record.target;
        if (!element.contains(target) && !target.contains(element)) return false;
        // Keycap lighting writes CSS variables on pointer frames;
        // those do not move the stationary anchor and need no geometry reads.
        if (record.attributeName === 'style' && layoutStyle(record.oldValue) === layoutStyle(element.getAttribute('style'))) return false;
        return true;
      });
      if (changed) frame = requestAnimationFrame(validate);
    });
    function hide() {
      clearTimeout(timer); timer = 0;
      cancelAnimationFrame(frame); frame = 0;
      activeObserver.disconnect();
      hint.hidden = true; hint.textContent = '';
      if (target) {
        // Remove only our token; other components can change descriptions while
        // the hint is open and their changes must survive dismissal.
        const ids = (target.getAttribute('aria-describedby') || '').split(/\s+/).filter(id => id && id !== hint.id);
        if (ids.length) target.setAttribute('aria-describedby', ids.join(' '));
        else target.removeAttribute('aria-describedby');
      }
      target = null; source = ''; shownBounds = null;
    }
    function eligible(element) {
      if (!element?.isConnected || !element.dataset.hint || document.hidden) return false;
      // Keep shortcut help discoverable on hover without covering live results.
      if (element.matches('input[type="search"]') && (element === document.activeElement || element.value)) return false;
      if (element.closest('[hidden], [inert], [aria-hidden="true"]') || element.matches(':disabled, [aria-disabled="true"]')) return false;
      if (!element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || !element.getClientRects().length) return false;
      return element.getAttribute('aria-expanded') !== 'true' || element.dataset.hintWhenExpanded === 'true';
    }
    function valid() {
      if (!eligible(target)) return false;
      if (source === 'keyboard') return mode === 'keyboard' && target.contains(document.activeElement);
      return mode === 'pointer' && pointer && target.contains(document.elementFromPoint(pointer.x, pointer.y));
    }
    function validate() {
      frame = 0;
      if (!valid()) { hide(); return; }
      if (shownBounds) {
        const box = target.getBoundingClientRect();
        if (hint.textContent !== target.dataset.hint || ['x','y','width','height'].some(key => Math.abs(box[key] - shownBounds[key]) > 1)) hide();
      }
    }
    function show(element, kind) {
      if (target === element && source === kind) return;
      hide(); if (!eligible(element)) return;
      target = element; source = kind;
      activeObserver.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeOldValue: true, attributeFilter: ['hidden','inert','aria-hidden','aria-expanded','aria-disabled','disabled','data-hint','data-hint-when-expanded','class','style','open'] });
      timer = setTimeout(() => {
        timer = 0;
        if (!valid()) { hide(); return; }
        hint.textContent = target.dataset.hint; hint.hidden = false;
        const ids = new Set((target.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean));
        ids.add(hint.id); target.setAttribute('aria-describedby', [...ids].join(' '));
        const box = target.getBoundingClientRect(), size = hint.getBoundingClientRect();
        shownBounds = { x: box.x, y: box.y, width: box.width, height: box.height };
        hint.style.left = `${Math.max(12, Math.min(innerWidth-size.width-12, box.left+(box.width-size.width)/2))}px`;
        hint.style.top = `${box.top-size.height-8 >= 12 ? box.top-size.height-8 : Math.min(innerHeight-size.height-12, box.bottom+8)}px`;
      }, kind === 'keyboard' ? 0 : 450);
    }
    function isZeroDisplacementSynthetic(event) {
      if (event.clientX === 0 && event.clientY === 0 && !event.movementX && !event.movementY) return true;
      if (pointer && Math.abs(event.clientX - pointer.x) < 1 && Math.abs(event.clientY - pointer.y) < 1) return true;
      return false;
    }
    function hover(event) {
      if (event.pointerType === 'touch') return;
      if (mode === 'keyboard' && isZeroDisplacementSynthetic(event)) return;
      mode = 'pointer'; pointer = { x: event.clientX, y: event.clientY };
      const element = owner(event.target);
      if (element !== blockedHover) blockedHover = null;
      if (element !== blockedHover) show(element, 'pointer');
      else hide();
    }
    document.addEventListener('pointerover', hover, true);
    document.addEventListener('pointermove', hover, { capture: true, passive: true });
    document.addEventListener('pointerout', event => {
      if (blockedHover && !blockedHover.contains(event.relatedTarget)) blockedHover = null;
      if (source === 'pointer' && target && !target.contains(event.relatedTarget)) hide();
      if (!event.relatedTarget) { pointer = null; hide(); }
    }, true);
    document.addEventListener('pointerdown', event => {
      mode = 'pointer';
      pointer = { x: event.clientX, y: event.clientY };
      blockedHover = owner(event.target);
      hide();
    }, true);
    document.addEventListener('keydown', event => {
      if (['Shift','Control','Alt','Meta'].includes(event.key)) return;
      mode = 'keyboard'; blockedHover = target; hide();
    }, true);
    document.addEventListener('focusin', event => {
      if (target === event.target && !eligible(target)) hide();
      if (mode === 'keyboard') show(owner(event.target), 'keyboard');
    }, true);
    document.addEventListener('focusout', event => {
      if (source === 'keyboard' && target && !target.contains(event.relatedTarget)) hide();
    }, true);
    const reset = () => { pointer = null; blockedHover = null; mode = 'pointer'; hide(); };
    document.documentElement.addEventListener('pointerleave', reset);
    document.addEventListener('pointercancel', reset, true);
    document.addEventListener('dragstart', reset, true);
    document.addEventListener('contextmenu', reset, true);
    // Capture: menus/comboboxes deliberately stop bubbling key/pointer events.
    document.addEventListener('beforetoggle', hide, true);
    document.addEventListener('scroll', event => {
      if (event.target === document || event.target?.contains?.(target)) hide();
    }, true);
    window.addEventListener('blur', reset);
    window.addEventListener('resize', reset);
    window.addEventListener('pagehide', reset);
    document.addEventListener('visibilitychange', reset);
    return reset;
  }

  function attachHoverGroup(container, selector = 'button:not(:disabled)') {
    if (!container || initializedHovers.has(container)) return;
    initializedHovers.add(container);
    if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    const pill = document.createElement('span');
    pill.className = 'shared-hover';
    pill.setAttribute('aria-hidden', 'true');
    container.classList.add('has-shared-hover');
    container.prepend(pill);
    let shown = false;
    let activeItem = null;

    const place = (item, glide) => {
      if (!item || !isVisible(container) || !isVisible(item)) { hide(); return; }
      const rect = item.getBoundingClientRect();
      const parent = container.getBoundingClientRect();
      const x = rect.left - parent.left + container.scrollLeft - container.clientLeft;
      const y = rect.top - parent.top + container.scrollTop - container.clientTop;
      const canGlide = Boolean(glide && shown && activeItem !== item && !reduce.matches);
      pill.classList.toggle('is-gliding', canGlide);
      if (!canGlide) pill.getBoundingClientRect();
      pill.style.width = `${rect.width}px`;
      pill.style.height = `${rect.height}px`;
      pill.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      pill.classList.add('is-visible');
      container.classList.add('is-hover-active');
      shown = true;
      activeItem = item;
    };

    const hide = () => {
      shown = false;
      activeItem = null;
      pill.classList.remove('is-visible', 'is-gliding');
      container.classList.remove('is-hover-active');
    };

    const matchItem = target => {
      const el = target?.closest?.(selector);
      return el && el.parentElement === container ? el : null;
    };

    container.addEventListener('pointerover', event => {
      if (event.pointerType === 'touch') return;
      const item = matchItem(event.target);
      if (item) place(item, shown);
    });
    container.addEventListener('pointerleave', hide);
    container.addEventListener('focusin', event => {
      const item = matchItem(event.target);
      if (item && item.matches(':focus-visible')) place(item, shown);
    });
    container.addEventListener('focusout', event => {
      if (!container.contains(event.relatedTarget)) hide();
    });
    container.addEventListener('scroll', () => {
      if (shown && activeItem) place(activeItem, false);
    }, { passive: true });
    new MutationObserver(() => {
      if (!container.isConnected) return;
      if (pill.parentNode !== container) container.prepend(pill);
      if (activeItem && !activeItem.isConnected) hide();
    }).observe(container, { childList: true });
  }

  function init() {
    document.addEventListener('pointerdown', stopAllReveals, true);
    document.addEventListener('pointermove', stopAllReveals, {capture:true, passive:true});
    document.addEventListener('keydown', stopAllReveals, true);
    window.addEventListener('resize', syncSelections);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        stopAllReveals();
        skipActiveViewTransition();
        flushAllConceals(true);
        stopAllDeliveries();
        selectionGroups.forEach(group => group.hideIndicator());
      } else {
        syncSelections();
      }
    });
    window.SuiraUI.dismissHints = installHints();
    document.querySelectorAll('[data-selection-group]').forEach(selectionGroup);
    document.querySelectorAll('[data-hover-group], .action-strip-menu-list, .panel-more-menu, .panel-more-submenu, .mia-sections, .md-file-menu').forEach(node => attachHoverGroup(node));
    document.querySelectorAll('.bar-search, .capture-chip, .shortcut-pill').forEach(node => node.setAttribute('data-glass',''));
    reduce.addEventListener('change', () => {
      if (!reduce.matches) return;
      stopAllReveals();
      skipActiveViewTransition();
      flushAllConceals(true);
      stopAllDeliveries();
      document.querySelectorAll('.copy-check.is-drawing').forEach(element => element.classList.remove('is-drawing'));
      selectionGroups.forEach(group => {
        group.stopMoving();
        group.update(false);
      });
    });
  }

  function finishConceal(element, runCallback) {
    if (!element) return;
    const state = concealStates.get(element);
    if (!state) {
      element.classList?.remove('is-concealing');
      return;
    }
    concealStates.delete(element);
    concealing.delete(element);
    clearTimeout(state.timer);
    state.observer?.disconnect();
    element.classList?.remove('is-concealing');
    element.style?.removeProperty?.('--dur-conceal');
    element.style?.removeProperty?.('--conceal-display');
    if (state.hadInert !== undefined) element.inert = state.hadInert;
    if (runCallback && typeof state.onDone === 'function') state.onDone();
  }

  function cancelConceal(element) {
    finishConceal(element, false);
  }

  function flushAllConceals(runCallback = true) {
    for (const element of [...concealing]) finishConceal(element, runCallback);
  }

  function conceal(element, { duration = 85, onDone } = {}) {
    if (!element) return false;
    if (concealStates.has(element)) cancelConceal(element);

    const ms = Math.max(0, Number(duration) || 0);
    const alreadyHidden = Boolean(element.hidden);
    if (alreadyHidden || reduce.matches || document.hidden || ms === 0) {
      element.hidden = true;
      element.classList?.remove('is-concealing');
      element.style?.removeProperty?.('--dur-conceal');
      element.style?.removeProperty?.('--conceal-display');
      if (typeof onDone === 'function') onDone();
      return false;
    }

    let display = '';
    try {
      if (typeof getComputedStyle === 'function') {
        const computed = getComputedStyle(element).display;
        if (computed && computed !== 'none') display = computed;
      }
    } catch {}
    if (display) element.style?.setProperty?.('--conceal-display', display);
    element.style?.setProperty?.('--dur-conceal', `${ms}ms`);

    const hadInert = element.inert;
    element.inert = true;
    element.classList?.add('is-concealing');
    // Apply business hidden state synchronously so focus, hit testing and lifecycle stay deterministic.
    element.hidden = true;

    let observer = null;
    if (typeof MutationObserver === 'function') {
      try {
        observer = new MutationObserver(() => {
          if (!element.hidden) finishConceal(element, false);
        });
        observer.observe(element, { attributes: true, attributeFilter: ['hidden'] });
      } catch {}
    }

    const state = {
      hadInert,
      observer,
      onDone,
      timer: setTimeout(() => finishConceal(element, true), ms)
    };
    concealStates.set(element, state);
    concealing.add(element);
    return true;
  }

  function stopDeliver(element) {
    if (!element) return;
    const state = deliverStates.get(element);
    if (state) {
      deliverStates.delete(element);
      delivering.delete(element);
      clearTimeout(state.timer);
      if (state.onEnd) {
        element.removeEventListener('animationend', state.onEnd);
        element.removeEventListener('animationcancel', state.onEnd);
      }
    }
    element.classList?.remove('is-delivering');
    if (element.dataset && 'deliverDir' in element.dataset) delete element.dataset.deliverDir;
  }

  function stopAllDeliveries() {
    for (const element of [...delivering]) stopDeliver(element);
  }

  function deliverPulse(sourceEl, { direction = 'up', duration = 140 } = {}) {
    if (!sourceEl) return false;
    stopDeliver(sourceEl);
    if (reduce.matches || document.hidden) return false;
    const ms = Math.max(0, Number(duration) || 140);
    if (ms === 0) return false;
    if (sourceEl.dataset) sourceEl.dataset.deliverDir = direction === 'down' ? 'down' : 'up';
    // Force reflow so rapid consecutive deliveries re-trigger cleanly.
    try { void sourceEl.offsetWidth; } catch {}
    sourceEl.classList?.add('is-delivering');
    const onEnd = event => {
      if (event.target === sourceEl) stopDeliver(sourceEl);
    };
    sourceEl.addEventListener?.('animationend', onEnd);
    sourceEl.addEventListener?.('animationcancel', onEnd);
    const timer = setTimeout(() => stopDeliver(sourceEl), ms + 24);
    deliverStates.set(sourceEl, { timer, onEnd });
    delivering.add(sourceEl);
    return true;
  }

  function safeTransitionName(prefix, rawId) {
    const str = String(rawId || '');
    let hash = 2166136261;
    for (let i = 0; i < str.length; i += 1) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const safe = str.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 18);
    return `${prefix}-${safe || 'item'}-${(hash >>> 0).toString(36)}`;
  }

  function collectTransitionItems(container, itemSelector, maxItems) {
    const nodes = Array.from(container.querySelectorAll(itemSelector));
    if (!nodes.length || maxItems <= 0) return [];
    const cRect = typeof container.getBoundingClientRect === 'function' ? container.getBoundingClientRect() : null;
    const hasViewport = Boolean(cRect && cRect.width > 0 && cRect.height > 0);
    if (!hasViewport) return nodes.slice(0, maxItems);
    const visible = [];
    for (const node of nodes) {
      if (node.hidden) continue;
      const r = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
      if (!r || (r.width === 0 && r.height === 0)) continue;
      if (r.right >= cRect.left - 4 && r.left <= cRect.right + 4 && r.bottom >= cRect.top - 4 && r.top <= cRect.bottom + 4) {
        visible.push(node);
        if (visible.length >= maxItems) break;
      }
    }
    return visible.length ? visible : nodes.slice(0, maxItems);
  }

  let listTransitionSeq = 0;

  function runListTransition(container, mutateFn, { itemSelector = ':scope > *', idAttr = 'data-id', maxItems = 14 } = {}) {
    if (typeof mutateFn !== 'function') return null;
    if (!container || reduce.matches || document.hidden || typeof document.startViewTransition !== 'function') {
      mutateFn();
      return null;
    }
    const limit = Math.max(0, Math.floor(Number(maxItems) || 0));
    if (limit === 0) {
      mutateFn();
      return null;
    }

    skipActiveViewTransition();

    const prefix = `slt${++listTransitionSeq}`;
    const assigned = new Set();
    const clearNames = () => {
      for (const node of assigned) {
        if (node?.style) node.style.viewTransitionName = '';
      }
      assigned.clear();
    };
    const tagVisible = () => {
      const used = new Set();
      const items = collectTransitionItems(container, itemSelector, limit);
      for (const node of items) {
        const rawId = typeof node.getAttribute === 'function' ? node.getAttribute(idAttr) : node.dataset?.id;
        if (!rawId) continue;
        const name = safeTransitionName(prefix, rawId);
        if (used.has(name)) continue;
        used.add(name);
        if (node.style) node.style.viewTransitionName = name;
        assigned.add(node);
      }
    };

    try {
      tagVisible();
      activeListCleanup = clearNames;
      const vt = document.startViewTransition(() => {
        clearNames();
        mutateFn();
        tagVisible();
      });
      activeViewTransition = vt;
      vt.ready?.catch?.(() => {});
      const done = () => {
        clearNames();
        if (activeListCleanup === clearNames) activeListCleanup = null;
        if (activeViewTransition === vt) activeViewTransition = null;
      };
      if (vt.finished && typeof vt.finished.finally === 'function') {
        vt.finished.catch(() => {}).finally(done);
      } else {
        done();
      }
      return vt;
    } catch {
      clearNames();
      activeListCleanup = null;
      mutateFn();
      return null;
    }
  }

  function transition(fn) {
    if (typeof fn !== 'function') return;
    if (reduce.matches || document.hidden || typeof document.startViewTransition !== 'function') {
      fn();
      return;
    }
    try {
      skipActiveViewTransition();
      const vt = document.startViewTransition(() => fn());
      activeViewTransition = vt;
      vt.ready.catch(() => {});
      vt.finished.catch(() => {}).finally(() => { if (activeViewTransition === vt) activeViewTransition = null; });
    } catch {
      fn();
    }
  }

  function notifyActionable(el, text, actions = [], options = {}) {
    if (!el) return null;
    const timer = notify(el, text, { ...options, duration: options.duration || 4200 });
    for (const act of actions) {
      if (!act?.label || typeof act.onClick !== 'function') continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'action-toast-btn';
      btn.textContent = act.label;
      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        el.classList.remove('is-visible');
        act.onClick();
      });
      el.append(btn);
    }
    return timer;
  }

  const morphStates = new WeakMap();
  function morphProgressButton(button, { activeText = '处理中', showPercent = true, durationMs = 460, restoreOnFinish = true } = {}) {
    if (!button) return { finish() {}, cancel() {} };
    const prev = morphStates.get(button);
    if (prev) prev.cancel(true);
    const originalHtml = button.innerHTML;
    const originalMinW = button.style.minWidth;
    const rect = typeof button.getBoundingClientRect === 'function' ? button.getBoundingClientRect() : null;
    if (rect && rect.width > 0) button.style.minWidth = `${Math.ceil(rect.width)}px`;
    let raf = 0;
    let doneTimer = 0;
    let closed = false;
    const nowFn = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());
    const startAt = nowFn();
    const renderLabel = (pct) => {
      button.textContent = showPercent ? `${activeText} ${pct}%` : activeText;
      button.style.setProperty('--morph-pct', `${pct}%`);
    };
    button.classList.remove('is-morph-done');
    button.classList.add('is-morph-progress');
    renderLabel(reduce.matches ? 100 : 14);
    if (!reduce.matches && typeof requestAnimationFrame === 'function') {
      const step = (ts) => {
        if (closed) return;
        const elapsed = Math.max(0, ts - startAt);
        const t = Math.min(1, elapsed / Math.max(160, durationMs));
        const eased = 1 - Math.pow(1 - t, 3);
        const pct = Math.min(92, Math.max(14, Math.round(14 + eased * 78)));
        renderLabel(pct);
        if (pct < 92) raf = requestAnimationFrame(step);
      };
      raf = requestAnimationFrame(step);
    }
    const restore = (shouldRestoreHtml = true) => {
      if (doneTimer) { clearTimeout(doneTimer); doneTimer = 0; }
      button.classList.remove('is-morph-progress', 'is-morph-done');
      button.style.removeProperty('--morph-pct');
      button.style.minWidth = originalMinW;
      if (shouldRestoreHtml && button.isConnected) button.innerHTML = originalHtml;
      if (morphStates.get(button) === handle) morphStates.delete(button);
    };
    const handle = {
      finish(doneText = '已完成', holdMs = 1150) {
        if (closed) return;
        closed = true;
        if (raf) { cancelAnimationFrame(raf); raf = 0; }
        button.style.setProperty('--morph-pct', '100%');
        button.classList.remove('is-morph-progress');
        button.classList.add('is-morph-done');
        button.textContent = doneText;
        copyFeedback(button);
        doneTimer = setTimeout(() => restore(restoreOnFinish), reduce.matches ? 420 : holdMs);
      },
      cancel(silent = false) {
        if (closed && !silent) return;
        closed = true;
        if (raf) { cancelAnimationFrame(raf); raf = 0; }
        restore(true);
      }
    };
    morphStates.set(button, handle);
    return handle;
  }

  // The launcher resets reveal state during preparation; duplicate shown events do not replay it.
  window.SuiraUI = {
    openDialog,
    notify,
    notifyActionable,
    transition,
    runListTransition,
    conceal,
    cancelConceal,
    deliverPulse,
    copyFeedback,
    morphProgressButton,
    reveal,
    resetReveal,
    syncSelections,
    attachHoverGroup,
    selectionGroup
  };
  if (launcher || document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
