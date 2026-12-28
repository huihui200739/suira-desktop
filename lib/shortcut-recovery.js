'use strict';

// Only assigned panel chords can opt into priority. All other shortcuts use
// normal registration, including the compact keyboard's comma and period.
function panelVk(name, accelerator) {
  if (!/^panelKey:[A-Z0-9=-]$/.test(name) &&
      !Object.hasOwn(require('./panel-shortcuts').PANEL_SHORTCUT_ACTIONS, name)) return 0;
  const key = /^Alt\+([A-Z0-9=-]|Plus|Equal|Minus)$/i.exec(accelerator)?.[1].toUpperCase();
  if (!key) return 0;
  if (key === '-' || key === 'MINUS') return 0xbd;
  if (key === '=' || key === 'EQUAL' || key === 'PLUS') return 0xbb;
  return key.charCodeAt(0);
}

class ShortcutRecovery {
  constructor(manager, watch) {
    this.manager = manager;
    this.watch = watch;
    this.active = new Map();
  }

  eligible(name, key) { return this.watch && panelVk(name, key); }

  stop(name) {
    const slot = this.active.get(name);
    this.active.delete(name);
    slot?.adapter?.stop();
  }

  dispose() {
    clearTimeout(this.timer);
    for (const name of this.active.keys()) this.stop(name);
  }

  sync(retry = false) {
    clearTimeout(this.timer);
    const m = this.manager;
    for (const [name, slot] of this.active) {
      if (m.status[name] !== slot.entry) this.stop(name);
    }
    let pending = false, changed = false;
    for (const [name, entry] of Object.entries(m.status)) {
      if (!entry.retryable) continue;
      const key = entry.accelerator;
      if (retry && !m.registered.has(key) && m.tryRegister(key, m.handlers[name])) {
        this.stop(name);
        m.status[name] = { ok: true, accelerator: key, error: '' };
        changed = true;
        continue;
      }
      pending = true;
      const vk = this.eligible(name, key);
      if (vk && !this.active.has(name)) this.start(name, entry, vk);
    }
    if (pending) {
      this.timer = setTimeout(() => this.sync(true), 2000);
      this.timer.unref();
    }
    if (changed) m.onChange(m.status);
  }

  start(name, entry, vk) {
    const m = this.manager;
    const slot = { entry };
    this.active.set(name, slot);
    const current = () => this.active.get(name) === slot && m.status[name] === entry;
    const failed = () => {
      if (!current()) return;
      this.stop(name);
      if (!entry.priority) return;
      Object.assign(entry, { ok:false, priority:false, error:'优先响应已中断，正在重试' });
      m.onChange(m.status);
    };
    try {
      slot.adapter = this.watch({
        vkCodes: [vk], altShortcut: true,
        onDown: () => current() && m.handlers[name](),
        onError: failed
      });
      slot.adapter.start().then(result => {
        if (!result.ok) return failed();
        if (!current()) return;
        Object.assign(entry, { ok:true, priority:true, error:'' });
        m.onChange(m.status);
      }, failed);
    } catch { failed(); }
  }
}

module.exports = { ShortcutRecovery, panelVk };
