'use strict';

const {postMarkdown}=require('./post-markdown');

const { validateImageBuffer } = require('./markdown-files');
const { TEXT_LIMIT } = require('./notes');
const { createShelfViewResolver } = require('./actions');

const pictureLimit = 32 * 1024 * 1024;

function preparePictures(images, store) {
  if (!Array.isArray(images) || images.length > 12) throw Error('一次最多收集 12 张图片');
  let total = 0;
  return Array.from(images, input => {
    if (!input || typeof input !== 'object') throw Error('图片参数无效');
    if (input.imageId !== undefined) {
      if (input.image || input.bytes || typeof input.imageId !== 'string') throw Error('图片参数无效');
      const picture = store.getItem(input.imageId);
      if (picture?.kind !== 'image' || picture.decryptFailed) throw Error('图片已失效，请重新选择');
      return { picture };
    }
    let buffer, mime;
    if (input.bytes instanceof Uint8Array) {
      buffer = Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength);
      mime = input.mime;
    } else {
      // Older single-image clients send a data URL.
      const data = input.image;
      if (typeof data !== 'string' || data.length > Math.ceil(pictureLimit / 3) * 4 + 64) throw Error('图片参数无效');
      const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([a-zA-Z0-9+/=]+)$/.exec(data);
      if (!match) throw Error('不支持的图片格式');
      mime = match[1];
      buffer = Buffer.from(match[2], 'base64');
    }
    if (typeof mime !== 'string' || !/^image\/(png|jpeg|webp|gif)$/.test(mime)) throw Error('不支持的图片格式');
    total += buffer.length;
    if (total > 64 * 1024 * 1024) throw Error('每次最多收集 64 MB 图片，请分批添加');
    const ext = mime === 'image/jpeg' ? 'jpg' : mime.slice(6);
    const info = validateImageBuffer(buffer, ext, pictureLimit);
    return { buffer, ext, info };
  });
}

async function storePicture({buffer, ext, info}, { nativeImage, addImageToStore, addImageBufferToStore }) {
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

  handle('tasks:collect', command(async ({ taskId, image, imageId, images, text }) => {
    if (typeof text !== 'string' || text.length > TEXT_LIMIT) throw Error('速记最多 2 万字');
    text = text.trim();
    if (images !== undefined && (image || imageId !== undefined)) throw Error('图片参数无效');
    if (taskId) activeTask(taskId);
    const batch = preparePictures(images === undefined ? (image || imageId !== undefined ? [{image, imageId}] : []) : images, store);
    if (!batch.length && !text) throw Error('请输入内容');
    const pictures = new Set();
    for (const part of batch) {
      const picture = part.picture || await storePicture(part, options);
      if (!picture) throw Error('图片未保存');
      pictures.add(picture.id);
    }
    const existing = taskId ? activeTask(taskId) : store.data.tasks.find(t =>
      !t.archived && t.progress !== 'done' && t.title === '临时收集');
    const task = existing || store.createTask('临时收集');
    const before = task.itemIds.slice(), updated = task.updatedAt;
    const oldCaptions = task.imageCaptions;
    let link, note;
    try {
      if (pictures.size) {
        for (const id of pictures) if (!store.addItemToTask(task.id, id)) throw Error('图片已失效');
        if (text) task.imageCaptions = { ...oldCaptions, ...Object.fromEntries([...pictures].map(id => [id, text])) };
      } else if (text && /^https?:\/\/\S+$/i.test(text) && URL.canParse(text)) {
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
      if (oldCaptions) task.imageCaptions = oldCaptions;
      else delete task.imageCaptions;
      task.updatedAt = updated;
      if (!existing) store.deleteTask(task.id);
      throw err;
    }
    const prior=new Set(before);
    options.onCollect?.(task.id,task.itemIds.filter(id=>!prior.has(id)),batch.length||1);
    if (note) broadcast('notes:changed', store.listNotes());
    if (pictures.size || link) broadcast('content:changed');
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
        if (item.caption) lines.push(item.caption, '');
        for (const child of display.ocrChildren) if (child.text) lines.push(child.text, '');
      } else {
        const body=item.meta?.collectionPost?postMarkdown(item,id=>store.getItem(id)?.kind==='image'&&'suira-image://'+id):
          display.bodyText || item.filePath || item.title;
        if(body)lines.push(body,'');
        if(item.caption)lines.push('备注：'+item.caption,'');
        if(item.meta?.collectionPost){
          lines.push([item.meta.collectionAuthor,item.meta.collectionDate,item.meta.collectionUrl].filter(Boolean).join(' · '),'');
        }
      }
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
