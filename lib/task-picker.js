'use strict';
const path = require('node:path');
const { folderDefaults, taskArt } = require('../src/folder-catalog');

// Only the currently open picker can answer. No item bodies leave the main process.
function registerTaskPicker({ windowIpc, BrowserWindow, screen, store, root }) {
  let pending;
  windowIpc.handle('task-picker:list', event => {
    if (pending?.win.webContents !== event.sender) return { tasks: [] };
    const defaults=folderDefaults(store.data.tasks);
    if(pending.note!=null){
      const task=store.getTask(pending.currentId);
      return {note:pending.note,title:task?.title,art:task&&taskArt(task,defaults)};
    }
    // No item bodies or thumbnails are needed for a destination chooser.
    const tasks=store.data.tasks.filter(t=>!t.archived&&(!pending.collect||t.progress!=='done'))
      .sort((a,b)=>b.updatedAt-a.updatedAt).map(t=>({
        id:t.id,title:t.title,forms:require('./search').pinyinForms(t.title),
        count:t.itemIds.length,updatedAt:t.updatedAt,done:t.progress==='done',art:taskArt(t,defaults)
      }));
    if(pending.label&&!tasks.some(t=>t.title==='临时收集')){
      const title='临时收集';
      tasks.push({id:'',title,count:0,art:taskArt({id:''},defaults),forms:require('./search').pinyinForms(title)});
    }
    return { tasks,label:pending.label, currentId:pending.currentId, optional:pending.optional, recording:store.getSettings().recordClipboard, minutes:pending.minutes, moving:pending.moving };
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
  return function chooseTask({collect=false, minutes=null, moving=false, currentId="",note=null,optional=false,label=""}={}) {
    if (pending) { pending.win.focus(); return Promise.resolve(''); }
    const parent = BrowserWindow.getFocusedWindow();
    const available=store.data.tasks.filter(task=>!task.archived&&(!collect||task.progress!=='done'));
    const count=available.length+Number(!!label&&!available.some(t=>t.title==='临时收集'));
    const area=(parent?screen.getDisplayMatching(parent.getBounds()):screen.getDisplayNearestPoint(screen.getCursorScreenPoint())).workArea;
    const width=Math.min(436,area.width);
    const height=Math.min(area.height,note!=null?296:214+(optional?58:0)+Math.min(5,Math.max(2,count))*56+(count>3?44:0));
    const win = windowIpc.create('taskPicker', {
      width,height,x:area.x+Math.round((area.width-width)/2),y:area.y+Math.round((area.height-height)/2),
      transparent:true,backgroundColor:'#00000000',thickFrame:false,hasShadow:false,
      show: false, frame: false, resizable: false,
      ...(parent ? { parent, modal: true } : {}), alwaysOnTop: true, skipTaskbar: true,
      webPreferences: { preload: path.join(root, 'preload.js'), spellcheck: false }
    });
    return new Promise(resolve => {
      const cancel = () => finish('');
      // A note editor can veto dismissal when its parent is hidden.
      const parentHidden = () => note != null ? win.close() : cancel();
      function finish(id) {
        if (pending?.win !== win) return;
        pending = null;
        parent?.removeListener('hide', parentHidden);
        if (!win.isDestroyed()) win.destroy();
        resolve(id);
      }
      pending = { win, finish, label, collect, minutes, moving, currentId, note, optional };
      parent?.once('hide', parentHidden);
      win.once('closed', cancel);
      win.webContents.once('render-process-gone', cancel);
      win.once('ready-to-show', () => { if (!win.isDestroyed()) win.show(); });
      win.loadFile(path.join(root, 'src', 'task-picker.html')).catch(cancel);
    });
  };
}
module.exports = { registerTaskPicker };
