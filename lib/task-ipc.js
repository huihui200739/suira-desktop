'use strict';

const path = require('node:path');
const { writeFile } = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { autoCleanShelfItem, resolveShelfItemView } = require('./actions');

function registerTaskIpc({ handle, store, onChange, copyText, chooseExportPath, documentsPath, taskSnapshot }) {
  const findTask = id => store.getTask(String(id || ''));
  const taskItems = task => task.itemIds.map(id => store.getItem(id)).filter(Boolean);
  const saveChange = async result => {
    await store.save();
    onChange();
    return result;
  };

  handle('tasks:list', (_event, options) => store.listTasks(options || {}));
  handle('tasks:status', (_event, payload) => {
    const task = store.updateTask(String(payload?.id || ''), { progress: payload?.done ? 'done' : 'idle' });
    return saveChange({ ok: Boolean(task) });
  });
  handle('tasks:create', (_event, title) => {
    const task = store.createTask(String(title || '临时收集').trim().slice(0, 120) || '临时收集');
    return saveChange({ ok: true, task });
  });
  handle('tasks:rename', (_event, payload) => {
    const task = store.updateTask(String(payload?.id || ''), { title: payload?.title });
    return saveChange({ ok: Boolean(task), task });
  });
  handle('tasks:delete', (_event, id) => {
    const task = store.deleteTask(String(id || ''));
    return saveChange({ ok: Boolean(task) });
  });
  handle('tasks:add-item', (_event, payload) => {
    const taskId = String(payload?.taskId || '');
    const itemId = String(payload?.itemId || '');
    // 先校验目标任务与条目均存在，再进行非破坏性入匣整理并落盘，避免无效调用产生副作用
    if (!findTask(taskId) || !store.getItem(itemId)) return { ok: false, task: null };
    autoCleanShelfItem(store, itemId);
    const task = store.addItemToTask(taskId, itemId);
    if (!task) return { ok: false, task: null };
    return saveChange({ ok: true, task });
  });
  handle('tasks:remove-item', (_event, payload) => {
    const task = store.removeItemFromTask(String(payload?.taskId || ''), String(payload?.itemId || ''));
    return saveChange({ ok: Boolean(task), task });
  });
  handle('tasks:copy-text', async (_event, taskId) => {
    const task = findTask(taskId);
    if (!task) return { ok: false, error: '任务不存在' };
    const allItems = store.data?.items || [];
    const chunks = [];
    for (const item of taskItems(task)) {
      const view = resolveShelfItemView(item, allItems);
      if (item.kind === 'image') {
        for (const child of view.ocrChildren) {
          if (child?.text?.trim()) chunks.push(child.text.trim());
        }
      } else {
        const piece = view.text || item.filePath || item.title;
        if (piece && String(piece).trim()) chunks.push(String(piece).trim());
      }
    }
    const text = chunks.join('\n\n');
    if (!text.trim()) return { ok: false, error: '任务里没有可复制的文字' };
    await copyText(text);
    return { ok: true, text };
  });
  handle('tasks:export', async (_event, taskId) => {
    const task = findTask(taskId);
    if (!task) return { ok: false, error: '任务不存在' };
    const result = await chooseExportPath({
      title: '导出任务匣',
      defaultPath: path.join(documentsPath(), `随序任务-${task.title.replace(/[\\/:*?"<>|]/g, '_')}.md`),
      filters: [{ name: 'Markdown', extensions: ['md'] }]
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };
    const allItems = store.data?.items || [];
    const lines = [`# ${task.title}`, '', `导出时间：${new Date().toLocaleString('zh-CN')}`, ''];
    for (const item of taskItems(task)) {
      const view = resolveShelfItemView(item, allItems);
      lines.push(`## ${view.title || item.title}`, '');
      if (item.kind === 'image') {
        if (item.filePath) lines.push(`![${item.title}](${pathToFileURL(item.filePath).href})`, '');
        for (const child of view.ocrChildren) {
          if (child?.text?.trim()) lines.push(child.text.trim(), '');
        }
      } else {
        if (view.text) lines.push(view.text, '');
        if (item.filePath) lines.push(`文件：${item.filePath}`, '');
      }
    }
    await writeFile(result.filePath, lines.join('\n'), 'utf8');
    return { ok: true, filePath: result.filePath };
  });

  handle('tasks:captureContext', async (_event, payload) => {
    if (!taskSnapshot) return { ok: false, error: '工作现场胶囊服务未就绪' };
    const taskId = typeof payload === 'string' ? payload : payload?.taskId;
    return taskSnapshot.captureContext(taskId);
  });
  handle('tasks:suspendContext', async (_event, payload) => {
    if (!taskSnapshot) return { ok: false, error: '工作现场胶囊服务未就绪' };
    const taskId = typeof payload === 'string' ? payload : payload?.taskId;
    return taskSnapshot.suspendContext(taskId);
  });
  handle('tasks:restoreContext', async (_event, payload) => {
    if (!taskSnapshot) return { ok: false, error: '工作现场胶囊服务未就绪' };
    const taskId = typeof payload === 'string' ? payload : payload?.taskId;
    return taskSnapshot.restoreContext(taskId, { openReferences: payload?.openReferences === true });
  });
}

module.exports = { registerTaskIpc };
