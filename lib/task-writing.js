'use strict';

const { validateImageBuffer } = require('./markdown-files');
const { TEXT_LIMIT } = require('./notes');
const { createShelfViewResolver } = require('./actions');

async function storePicture(data, { nativeImage, addImageToStore, addImageBufferToStore }) {
  if (typeof data !== 'string' || data.length > 4 * 1024 * 1024 + 64) throw Error('图片需在 3 MB 以内');
  const match = /^data:image\/(png|jpeg|webp|gif);base64,([a-zA-Z0-9+/=]+)$/.exec(data);
  if (!match) throw Error('不支持的图片格式');
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  const buffer = Buffer.from(match[2], 'base64');
  const info = validateImageBuffer(buffer, ext);
  const source = { type: 'user', acquisitionMethod: 'station', confidence: 'certain' };
  if (ext === 'png' || ext === 'jpg') {
    const image = nativeImage.createFromBuffer(buffer);
    if (image.isEmpty()) throw Error('图片无法读取');
    return addImageToStore(image, source, '任务图片');
  }
  return addImageBufferToStore(buffer, ext, info, source, '任务图片');
}

function registerTaskWriting(options) {
  const { handle, store, workspace, broadcast, onChange, resolveScopedItems } = options;
  const command = run => async (_event, input) => {
    try {
      if (!input || typeof input.taskId !== 'string') throw Error('请选择任务');
      return await run(input);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  };
  const activeTask = id => {
    const task = store.getTask(id);
    if (!task || task.archived) throw Error('任务已不存在');
    return task;
  };

  handle('tasks:collect', command(async ({ taskId, image, imageId, text }) => {
    if (typeof text !== 'string' || text.length > TEXT_LIMIT) throw Error('速记最多 2 万字');
    text = text.trim();
    if (!image && !imageId && !text) throw Error('请输入内容');
    if (taskId) activeTask(taskId);
    let picture = null;
    if (imageId !== undefined) {
      if (image || typeof imageId !== 'string') throw Error('图片参数无效');
      picture = store.getItem(imageId);
      if (picture?.kind !== 'image' || picture.decryptFailed) throw Error('图片已失效，请重新选择');
    } else if (image) {
      picture = await storePicture(image, options);
      if (!picture) throw Error('图片未保存');
    }
    const existing = taskId ? activeTask(taskId) : store.data.tasks.find(t =>
      !t.archived && t.progress !== 'done' && t.title === '临时收集');
    const task = existing || store.createTask('临时收集');
    const before = task.itemIds.slice(), updated = task.updatedAt;
    let link, note;
    try {
      if (picture && !store.addItemToTask(task.id, picture.id)) throw Error('图片已失效');
      if (text && !picture && /^https?:\/\/\S+$/i.test(text) && URL.canParse(text)) {
        link = store.addItem({ kind: 'link', title: text, text, source: { type: 'user' } });
        if (!store.addItemToTask(task.id, link.id)) throw Error('无法添加链接');
      } else if (text) {
        note = store.createNote({ text }, { taskId: task.id });
        if (!note) throw Error('无法新建速记，请检查速记容量');
      }
      await store.save();
    } catch (err) {
      if (note) store.deleteNote(note.id);
      if (link) store.removeItem(link.id);
      task.itemIds = before;
      task.updatedAt = updated;
      if (!existing) store.deleteTask(task.id);
      throw err;
    }
    if (note) broadcast('notes:changed', store.listNotes());
    if (picture || link) broadcast('content:changed');
    onChange();
    return { ok: true, taskId: task.id, title: task.title };
  }));

  handle('tasks:compose', command(async ({ taskId, itemIds }) => {
    const task = activeTask(taskId);
    if (!Array.isArray(itemIds) || itemIds.length > task.itemIds.length) throw Error('请选择任务内容');
    const scoped = resolveScopedItems(task, itemIds);
    if (!scoped.ok) return scoped;
    if (scoped.items.length !== new Set(itemIds).size) throw Error('所选内容发生变化，请重新选择');
    const view = createShelfViewResolver(store.data.items);
    const lines = ['# ' + task.title, ''];
    const sourceNoteIds = [];
    for (const item of scoped.items) {
      if (item.decryptFailed) throw Error('无法读取所选内容');
      const display = view(item);
      if (item.meta?.noteId) sourceNoteIds.push(item.meta.noteId);
      if (item.kind === 'image') {
        const alt = item.title.replace(/[\r\n\]\\]/g, '');
        lines.push('![' + alt + '](suira-image://' + item.id + ')', '');
        for (const child of display.ocrChildren) if (child.text) lines.push(child.text, '');
      } else lines.push(display.bodyText || item.filePath || item.title, '');
    }
    const updated = task.updatedAt;
    const doc = workspace.save('markdown', { title: task.title + ' · 整理稿', text: lines.join('\n') });
    if (sourceNoteIds.length) doc.meta.sourceNoteIds = sourceNoteIds;
    store.addItemToTask(task.id, doc.id);
    try { await store.save(); }
    catch (err) { store.removeItem(doc.id); task.updatedAt = updated; throw err; }
    broadcast('content:changed');
    onChange();
    return { ok: true, id: doc.id };
  }));
}

module.exports = { registerTaskWriting };
