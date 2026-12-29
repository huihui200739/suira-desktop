'use strict';
const path = require('node:path');
const { folderDefaults, taskTone } = require('../src/folder-catalog');

// Only the currently open picker can answer. No item bodies leave the main process.
function registerTaskPicker({ windowIpc, BrowserWindow, store, root }) {
  let pending;
  windowIpc.handle('task-picker:list', event => {
    if (pending?.win.webContents !== event.sender) return { tasks: [] };
    if(pending.note!=null)return {note:pending.note,title:store.getTask(pending.currentId)?.title};
    const list = store.listTasks();
    const defaults = folderDefaults(list);
    const tasks = list.filter(t => !pending.collect || t.progress !== 'done').map(t => ({
      id:t.id, title:t.title, forms:require("./search").pinyinForms(t.title), count:t.items.length, updatedAt:t.updatedAt,
      done:t.progress === 'done', tone:taskTone(t, defaults)
    }));
    return { tasks, currentId:pending.currentId, optional:pending.optional, recording:store.getSettings().recordClipboard, minutes:pending.minutes, moving:pending.moving };
  });
  windowIpc.handle('task-picker:select', (event, choice) => {
    if (pending?.win.webContents !== event.sender) return false;
    if(pending.note!=null){
      pending.finish(typeof choice?.note==='string'?{note:choice.note.slice(0,20000)}:null);
      return true;
    }
    const title = String(choice?.title || '').trim().slice(0, 120);
    const task = choice?.id ? store.getTask(choice.id) : title ? store.createTask(title) : null;
    if (choice && (!task || task.archived || (pending.collect && task.progress === 'done'))) return false;
    pending.finish(task&&pending.optional?{id:task.id,auto:choice.auto===true}:task?.id || '');
    return true;
  });
  return function chooseTask({collect=false, minutes=null, moving=false, currentId="",note=null,optional=false}={}) {
    if (pending) { pending.win.focus(); return Promise.resolve(''); }
    const parent = BrowserWindow.getFocusedWindow();
    const count = store.data.tasks.filter(task => !task.archived && (!collect || task.progress !== 'done')).length;
    const win = windowIpc.create('taskPicker', {
      width: 400, height: note!=null?284:(optional?242:192) + Math.min(5, Math.max(2, count)) * 56,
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
      pending = { win, finish, collect, minutes, moving, currentId, note, optional };
      parent?.once('hide', cancel);
      win.once('closed', cancel);
      win.webContents.once('render-process-gone', cancel);
      win.once('ready-to-show', () => { if (!win.isDestroyed()) win.show(); });
      win.loadFile(path.join(root, 'src', 'task-picker.html')).catch(cancel);
    });
  };
}
module.exports = { registerTaskPicker };
