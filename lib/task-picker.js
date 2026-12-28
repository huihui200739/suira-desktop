'use strict';
const path = require('node:path');

// Only the currently open picker can answer. No item bodies leave the main process.
function registerTaskPicker({ windowIpc, BrowserWindow, store, root }) {
  let pending;
  windowIpc.handle('task-picker:list', event => {
    if (pending?.win.webContents !== event.sender) return [];
    return store.listTasks().filter(t=>!pending.collect||t.progress!=='done').map(({ id, title, items, updatedAt, progress }) =>
      ({ id, title, count: items.length, updatedAt, done: progress === 'done' }));
  });
  windowIpc.handle('task-picker:select', (event, choice) => {
    if (pending?.win.webContents !== event.sender) return false;
    const title = String(choice?.title || '').trim().slice(0, 120);
    const task = choice?.id ? store.getTask(choice.id) : title ? store.createTask(title) : null;
    if (choice && (!task || task.archived || (pending.collect && task.progress === 'done'))) return false;
    pending.finish(task?.id || '');
    return true;
  });
  return function chooseTask({collect=false}={}) {
    if (pending) { pending.win.focus(); return Promise.resolve(''); }
    const parent = BrowserWindow.getFocusedWindow();
    const count = store.data.tasks.filter(task => !task.archived).length;
    const win = windowIpc.create('taskPicker', {
      width: 400, height: 192 + Math.min(5, Math.max(2, count)) * 56,
      show: false, frame: false, resizable: false,
      ...(parent ? { parent, modal: true } : {}), alwaysOnTop: true, skipTaskbar: true,
      webPreferences: { preload: path.join(root, 'preload.js'), spellcheck: false }
    });
    return new Promise(resolve => {
      const cancel = () => finish('');
      function finish(id) {
        if (pending?.win !== win) return;
        pending = null;
        parent?.removeListener('hide', cancel);
        if (!win.isDestroyed()) win.destroy();
        resolve(id);
      }
      pending = { win, finish, collect };
      parent?.once('hide', cancel);
      win.once('closed', cancel);
      win.webContents.once('render-process-gone', cancel);
      win.once('ready-to-show', () => { if (!win.isDestroyed()) win.show(); });
      win.loadFile(path.join(root, 'src', 'task-picker.html')).catch(cancel);
    });
  };
}
module.exports = { registerTaskPicker };
