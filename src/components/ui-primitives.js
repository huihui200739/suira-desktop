'use strict';

/**
 * Shared UI atomic primitives for Suira (window.SuiraPrimitives).
 * Provides standardized Pill Switch, Segmented Control, Empty State, and Range bindings
 * with consistent accessibility semantics and zero hardcoded color literals.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.SuiraPrimitives = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  const switchBindings = new WeakMap();
  const rangeBindings = new WeakMap();

  function resolveDoc(doc) {
    if (doc && typeof doc.createElement === 'function') return doc;
    if (typeof document !== 'undefined' && document && typeof document.createElement === 'function') return document;
    throw new Error('SuiraPrimitives requires a Document instance');
  }

  function computeRangePercent(value, min = 0, max = 100) {
    const lo = Number(min);
    const hi = Number(max);
    const val = Number(value);
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return 0;
    const clamped = Math.max(lo, Math.min(hi, Number.isFinite(val) ? val : lo));
    return Math.round(((clamped - lo) / (hi - lo)) * 1000) / 10;
  }

  function createSwitch(options = {}) {
    const doc = resolveDoc(options.doc);
    const root = doc.createElement('label');
    const isChip = options.variant === 'chip';
    root.className = 'suira-switch' + (isChip ? ' is-chip' : '') + (options.className ? ` ${options.className}` : '');

    const input = doc.createElement('input');
    input.type = 'checkbox';
    if (options.id) input.id = String(options.id);
    if (options.name) input.name = String(options.name);
    if (options.ariaLabel) input.setAttribute('aria-label', String(options.ariaLabel));
    input.checked = Boolean(options.checked);
    input.disabled = Boolean(options.disabled);

    const track = doc.createElement('span');
    track.className = 'suira-switch-track';
    track.setAttribute('aria-hidden', 'true');
    const thumb = doc.createElement('span');
    thumb.className = 'suira-switch-thumb';
    track.append(thumb);

    root.append(input, track);

    let labelEl = null;
    if (options.label !== undefined && options.label !== null && String(options.label) !== '') {
      labelEl = doc.createElement('span');
      labelEl.className = 'suira-switch-label';
      labelEl.textContent = String(options.label);
      root.append(labelEl);
    }

    function syncClasses() {
      root.classList.toggle('is-checked', Boolean(input.checked));
      root.classList.toggle('is-disabled', Boolean(input.disabled));
    }

    input.addEventListener('change', (ev) => {
      syncClasses();
      if (typeof options.onChange === 'function') options.onChange(Boolean(input.checked), ev);
    });

    syncClasses();

    function setChecked(next, { emit = false } = {}) {
      const value = Boolean(next);
      const changed = input.checked !== value;
      input.checked = value;
      syncClasses();
      if (emit && changed && typeof options.onChange === 'function') {
        options.onChange(value, null);
      }
      return value;
    }

    function setDisabled(next) {
      input.disabled = Boolean(next);
      syncClasses();
    }

    return {
      root,
      input,
      track,
      labelEl,
      isChecked: () => Boolean(input.checked),
      setChecked,
      setDisabled,
      sync: syncClasses
    };
  }

  function enhanceSwitch(inputEl, options = {}) {
    if (!inputEl || !inputEl.parentElement) return null;
    const prev = switchBindings.get(inputEl);
    if (prev) prev.destroy();

    const doc = resolveDoc(options.doc || inputEl.ownerDocument);
    const label = inputEl.closest?.('label') || inputEl.parentElement;
    label.classList.add('suira-switch');
    if (options.variant === 'chip') label.classList.add('is-chip');

    let track = label.querySelector?.('.suira-switch-track');
    if (!track) {
      track = doc.createElement('span');
      track.className = 'suira-switch-track';
      track.setAttribute('aria-hidden', 'true');
      const thumb = doc.createElement('span');
      thumb.className = 'suira-switch-thumb';
      track.append(thumb);
      inputEl.after(track);
    }

    const sync = () => {
      label.classList.toggle('is-checked', Boolean(inputEl.checked));
      label.classList.toggle('is-disabled', Boolean(inputEl.disabled));
    };
    const handleChange = (ev) => {
      sync();
      if (typeof options.onChange === 'function') options.onChange(Boolean(inputEl.checked), ev);
    };
    inputEl.addEventListener('change', handleChange);
    sync();

    const api = {
      root: label,
      input: inputEl,
      track,
      sync,
      destroy() {
        inputEl.removeEventListener('change', handleChange);
        if (switchBindings.get(inputEl) === api) switchBindings.delete(inputEl);
      }
    };
    switchBindings.set(inputEl, api);
    return api;
  }

  function createSegmented(options = {}) {
    const doc = resolveDoc(options.doc);
    const items = Array.isArray(options.options) ? options.options : [];
    const root = doc.createElement('div');
    root.className = 'suira-segmented' + (options.className ? ` ${options.className}` : '');
    root.setAttribute('role', 'radiogroup');
    if (options.ariaLabel) root.setAttribute('aria-label', String(options.ariaLabel));

    const firstEnabledItem = items.find(it => !it.disabled);
    let currentValue = options.value !== undefined
      ? String(options.value)
      : (firstEnabledItem ? String(firstEnabledItem.value) : '');

    const buttons = items.map((item) => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'suira-segmented-btn';
      btn.setAttribute('role', 'radio');
      btn.dataset.value = String(item.value);
      btn.textContent = String(item.label ?? item.value);
      if (item.disabled) btn.disabled = true;
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        setValue(btn.dataset.value, { emit: true });
      });
      root.append(btn);
      return btn;
    });

    function renderActive() {
      const enabled = buttons.filter(b => !b.disabled);
      const activeBtn = enabled.find(b => b.dataset.value === currentValue) || null;
      const focusTarget = activeBtn || enabled[0] || null;
      for (const btn of buttons) {
        const active = btn === activeBtn;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-checked', String(active));
        btn.removeAttribute?.('aria-pressed');
        btn.tabIndex = btn === focusTarget ? 0 : -1;
      }
    }

    function setValue(nextValue, { emit = false } = {}) {
      const val = String(nextValue);
      const target = buttons.find(b => b.dataset.value === val && !b.disabled);
      if (!target) return currentValue;
      const changed = currentValue !== val;
      currentValue = val;
      renderActive();
      if (emit && changed && typeof options.onChange === 'function') {
        options.onChange(currentValue);
      }
      return currentValue;
    }

    root.addEventListener('keydown', (ev) => {
      const enabled = buttons.filter(b => !b.disabled);
      if (!enabled.length) return;
      let idx = enabled.indexOf(doc.activeElement);
      if (idx < 0) idx = enabled.findIndex(b => b.dataset.value === currentValue);
      if (idx < 0) idx = 0;
      let nextIdx = -1;
      if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') nextIdx = (idx + 1) % enabled.length;
      else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') nextIdx = (idx - 1 + enabled.length) % enabled.length;
      else if (ev.key === 'Home') nextIdx = 0;
      else if (ev.key === 'End') nextIdx = enabled.length - 1;
      if (nextIdx < 0) return;
      ev.preventDefault?.();
      const target = enabled[nextIdx];
      setValue(target.dataset.value, { emit: true });
      target.focus?.();
    });

    renderActive();

    return {
      root,
      buttons,
      getValue: () => currentValue,
      setValue
    };
  }

  function createEmptyState(options = {}) {
    const doc = resolveDoc(options.doc);
    const root = doc.createElement('div');
    root.className = 'suira-empty' + (options.className ? ` ${options.className}` : '');
    root.setAttribute('role', 'status');

    const iconEl = doc.createElement('span');
    iconEl.className = 'suira-empty-icon';
    iconEl.setAttribute('aria-hidden', 'true');
    if (options.iconText) iconEl.textContent = String(options.iconText);
    else if (options.iconNode) iconEl.append(options.iconNode);
    else iconEl.hidden = true;

    const titleEl = doc.createElement('b');
    titleEl.className = 'suira-empty-title';
    titleEl.textContent = String(options.title || '暂无内容');

    const descEl = doc.createElement('p');
    descEl.className = 'suira-empty-desc';
    descEl.textContent = String(options.description || '');
    descEl.hidden = !descEl.textContent;

    root.append(iconEl, titleEl, descEl);

    let actionBtn = null;
    if (options.actionLabel) {
      actionBtn = doc.createElement('button');
      actionBtn.type = 'button';
      actionBtn.className = 'suira-empty-action';
      actionBtn.textContent = String(options.actionLabel);
      if (typeof options.onAction === 'function') {
        actionBtn.addEventListener('click', options.onAction);
      }
      root.append(actionBtn);
    }

    function setContent({ title, description } = {}) {
      if (title !== undefined) titleEl.textContent = String(title);
      if (description !== undefined) {
        descEl.textContent = String(description);
        descEl.hidden = !descEl.textContent;
      }
    }

    return { root, iconEl, titleEl, descEl, actionBtn, setContent };
  }

  function bindRange(inputEl, options = {}) {
    if (!inputEl) return { sync() { return 0; }, destroy() {} };
    const prev = rangeBindings.get(inputEl);
    if (prev) prev.destroy();

    inputEl.classList?.add('suira-range');
    const sync = () => {
      const pct = computeRangePercent(inputEl.value, inputEl.min === '' ? 0 : inputEl.min, inputEl.max === '' ? 100 : inputEl.max);
      if (inputEl.style && typeof inputEl.style.setProperty === 'function') {
        inputEl.style.setProperty('--range-pct', `${pct}%`);
      }
      return pct;
    };
    const handleInput = (ev) => {
      const pct = sync();
      if (typeof options.onInput === 'function') options.onInput(Number(inputEl.value), pct, ev);
    };
    const handleChange = (ev) => {
      const pct = sync();
      if (typeof options.onChange === 'function') options.onChange(Number(inputEl.value), pct, ev);
    };
    inputEl.addEventListener('input', handleInput);
    inputEl.addEventListener('change', handleChange);
    sync();

    const api = {
      sync,
      destroy() {
        inputEl.removeEventListener('input', handleInput);
        inputEl.removeEventListener('change', handleChange);
        if (rangeBindings.get(inputEl) === api) rangeBindings.delete(inputEl);
      }
    };
    rangeBindings.set(inputEl, api);
    return api;
  }

  function createRange(options = {}) {
    const doc = resolveDoc(options.doc);
    const input = doc.createElement('input');
    input.type = 'range';
    input.className = 'suira-range' + (options.className ? ` ${options.className}` : '');
    if (options.id) input.id = String(options.id);
    if (options.ariaLabel) input.setAttribute('aria-label', String(options.ariaLabel));
    input.min = String(options.min ?? 0);
    input.max = String(options.max ?? 100);
    if (options.step !== undefined) input.step = String(options.step);
    input.value = String(options.value ?? options.min ?? 0);
    const bound = bindRange(input, options);
    return {
      input,
      sync: bound.sync,
      setValue(next) {
        input.value = String(next);
        return bound.sync();
      },
      destroy: bound.destroy
    };
  }

  return {
    computeRangePercent,
    createSwitch,
    enhanceSwitch,
    createSegmented,
    createEmptyState,
    bindRange,
    createRange
  };
});
