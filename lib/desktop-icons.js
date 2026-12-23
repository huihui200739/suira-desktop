'use strict';

// Explorer hosts the icon list under Progman or a sibling WorkerW. Only
// change the list's visibility, never the wallpaper, files or registry.
function windowsDesktop() {
  const user = require('koffi').load('user32.dll');
  const hwnd = 'uintptr_t';
  const shell = user.func('__stdcall', 'GetShellWindow', hwnd, []);
  const find = user.func('__stdcall', 'FindWindowExW', hwnd, [hwnd, hwnd, 'str16', 'str16']);
  const thread = user.func('__stdcall', 'GetWindowThreadProcessId', 'uint32', [hwnd, 'uint32 *']);
  const style = user.func('__stdcall', 'GetWindowLongW', 'int32', [hwnd, 'int']);
  const show = user.func('__stdcall', 'ShowWindowAsync', 'int', [hwnd, 'int']);
  function pid(handle) {
    const buf = Buffer.alloc(4);
    return thread(handle, buf) && buf.readUInt32LE();
  }
  return {
    read() {
      const root = shell();
      const explorer = root && pid(root);
      if (!explorer) return null;
      let worker = 0;
      for (let parent = root; parent; parent = worker = find(0, worker, 'WorkerW', null)) {
        const view = find(parent, 0, 'SHELLDLL_DefView', null);
        const list = view && find(view, 0, 'SysListView32', null);
        if (!list || pid(list) !== explorer) continue;
        const flags = style(list, -16); // GWL_STYLE, WS_VISIBLE
        if (flags) return { list, explorer, visible: Boolean(flags & 0x10000000) };
      }
      return null;
    },
    setVisible: (list, visible) => show(list, visible ? 8 : 0) // SW_SHOWNA / SW_HIDE
  };
}

function createDesktopIcons({ connect = windowsDesktop, changed = () => {} } = {}) {
  let api, hidden;
  const failure = { ok: false, error: '无法切换桌面图标，请确认 Windows 资源管理器正常运行' };
  function read() {
    try {
      api ||= connect();
      const state = api.read();
      if (state && hidden && (state.explorer !== hidden.explorer || state.list !== hidden.list)) hidden = null;
      return state;
    } catch { return null; }
  }
  function restore(owner) {
    if (!hidden || (owner && hidden.owner !== owner)) return { ok: true };
    const state = read();
    if (!state) return failure;
    if (!hidden) return { ok: true };
    // Queue the show even if a previous async hide hasn't been processed yet.
    if (!api.setVisible(state.list, true)) return failure;
    hidden = null;
    changed();
    return { ok: true, message: '已恢复桌面图标' };
  }
  async function hide(owner) {
    const state = read();
    if (!state) return failure;
    if (!state.visible) return { ok: true, message: '桌面图标已隐藏' };
    if (!api.setVisible(state.list, false)) return failure;
    const request = hidden = { ...state, owner };
    changed();
    // Do not start capture before Explorer has actually hidden the icons.
    for (let i = 0; i < 25; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      const current = read();
      if (hidden !== request) return failure;
      if (current && !current.visible) return { ok: true, message: '已隐藏桌面图标' };
    }
    restore(owner);
    return failure;
  }
  return {
    get active() { return Boolean(hidden); },
    toggle: () => hidden ? restore() : hide('manual'),
    beginRecording: () => hide('recording'),
    endRecording: () => restore('recording'),
    restore: () => restore()
  };
}

module.exports = { createDesktopIcons };
