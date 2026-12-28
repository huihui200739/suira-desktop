'use strict';
const { validateAccelerator, findReserved, normalizeAccelerator, voiceTapVk } = require('./shortcuts');

// This adapter retains editable bindings without claiming OS hotkeys until consent.
const { watchVoiceTap } = require('./voice-tap');
function shortcutAdapter(system, enabled, onFailure, watch = watchVoiceTap) {
  const taps = new Map(), local = new Set();
  return {
    register(key, handler) {
      if (!enabled) { local.add(key); return true; }
      if (!voiceTapVk(key)) return system.register(key, handler);
      if (taps.has(key)) return false;
      const tap = watch(key, handler, error => {
        if (taps.delete(key)) onFailure?.(key, error);
      });
      if (!tap) return false;
      taps.set(key, tap);
      return true;
    },
    unregister(key) {
      if (!enabled) return local.delete(key);
      if (!voiceTapVk(key)) return system.unregister(key);
      taps.get(key)?.stop();
      taps.delete(key);
    },
    isRegistered(key) {
      return !enabled ? local.has(key) : voiceTapVk(key) ? !!taps.get(key)?.active : system.isRegistered(key);
    }
  };
}
function shortcutReport(system, bindings, registered = system, status = {}) {
  const seen = new Map();
  return Object.entries(bindings).filter(([, key]) => key).map(([name, accelerator]) => {
    const normalized = normalizeAccelerator(accelerator), validation = validateAccelerator(accelerator, name);
    let state, reason = '';
    if (!validation.ok || findReserved(accelerator)) {
      state = 'protected'; reason = validation.error || findReserved(accelerator).reason;
    } else if (seen.has(normalized)) {
      state = 'duplicate'; reason = `与 ${seen.get(normalized)} 重复`;
    } else if (voiceTapVk(accelerator)) {
      state = registered === system ? 'available' : registered.isRegistered(accelerator) ? 'registered' : 'conflict';
      reason = state === 'conflict' ? '单键监听未启动，请重新检测' : '只响应单独轻点，组合键照常使用';
    } else if (status[name]?.priority && status[name].accelerator === accelerator) {
      state = 'registered'; reason = '随序优先响应';
    } else if (system.isRegistered(accelerator)) state = 'registered';
    else {
      let acquired = false;
      try { acquired = Boolean(system.register(accelerator, () => {})); state = acquired ? 'available' : 'conflict'; }
      catch { state = 'conflict'; }
      finally { if (acquired) system.unregister(accelerator); }
      if (state === 'conflict') reason = '被其他程序或系统占用；请更换组合键';
    }
    seen.set(normalized, name);
    return { name, accelerator, state, reason };
  });
}
module.exports = { shortcutAdapter, shortcutReport };
