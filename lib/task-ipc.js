'use strict';

const {postMarkdown}=require('./post-markdown');

const path = require('node:path');
const { writeFile } = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { createShelfViewResolver } = require('./actions');

function registerTaskIpc({ onCollect, handle, store, workspace, addImageToStore, addImageBufferToStore, nativeImage, broadcast, onChange, copyText, chooseExportPath, documentsPath, taskSnapshot, isMainSender }) {
  const findTask = id => store.getTask(String(id || ''));
  function taskItems(ids) {
    if (ids.length < 2 || !Array.isArray(store.data?.items)) return ids.map(id => store.getItem(id) || store.taskNote?.(id)).filter(Boolean);
    const byId = new Map(store.data.items.map(item => [item.id, item]));
    return ids.map(id => byId.get(id) || store.taskNote?.(id)).filter(Boolean);
  }
  const withCaption = (task, item) => task.imageCaptions?.[item.id]
    ? { ...item, caption: task.imageCaptions[item.id] } : item;
  const parseTaskScope = (payload) => {
    if (typeof payload === 'string') return { taskId: payload, itemIds: undefined };
    return { taskId: String(payload?.taskId || ''), itemIds: payload?.itemIds };
  };
  const resolveScopedItems = (task, rawItemIds) => {
    if (rawItemIds === undefined) return { ok: true, items: taskItems(task.itemIds).map(item => withCaption(task, item)) };
    if (!Array.isArray(rawItemIds) || !rawItemIds.length) return { ok: false, error: '请先选择至少一条内容' };
    const owned = new Set(task.itemIds);
    const wanted = new Set();
    for (const raw of rawItemIds) {
      const id = String(raw || '').trim();
      if (!id || !owned.has(id)) return { ok: false, error: '所选内容不属于当前任务' };
      wanted.add(id);
    }
    const items = taskItems(task.itemIds.filter(id => wanted.has(id))).map(item => withCaption(task, item));
    return items.length ? { ok: true, items } : { ok: false, error: '所选内容不存在' };
  };
  const attachShelfViews = (tasks) => {
    const resolveView = createShelfViewResolver(store.data?.items);
    return (tasks || []).map((task) => ({
      ...task,
      items: (task.items || []).map((item) => {
        const view = resolveView(item);
        return {
          ...withCaption(task, item),
          ...(item.meta?.collectionPost?{photos:(item.meta.collectionPhotos||[]).map(id=>{
            const image=store.getItem(id);
            return image?.kind==='image'?{id,thumbnail:image.thumbnail,filePath:image.filePath}:{id,missing:true};
          })}:{}),
          shelfView: {
            displayItemId: view.displayItem?.id || item.id,
            title: view.title,
            text: view.text,
            bodyText: view.bodyText,
            ocrChildren: view.ocrChildren.map((child) => ({
              id: child.id,
              title: child.title,
              text: child.text || child.title || '',
              sourceType: child.source?.type || 'ocr'
            }))
          }
        };
      })
    }));
  };
  const saveChange = async result => {
    await store.save();
    onChange();
    return result;
  };

  require('./task-writing').registerTaskWriting({
    onCollect, handle, store, workspace, addImageToStore, addImageBufferToStore, nativeImage, broadcast, onChange, resolveScopedItems
  });
  handle('tasks:list', (_event, options) => attachShelfViews(store.listTasks(options || {})));
  handle('tasks:status', (_event, payload) => {
    const task = store.updateTask(String(payload?.id || ''), { progress: payload?.done ? 'done' : 'idle' });
    return saveChange({ ok: Boolean(task) });
  });
  handle('tasks:create', (_event, title) => {
    const task = store.createTask(String(title || '临时收集').trim().slice(0, 120) || '临时收集');
    return saveChange({ ok: true, task });
  });
  handle('tasks:decorate', async (_event, payload) => {
    const task = typeof payload?.id === 'string' && findTask(payload.id);
    if (!task || task.archived) return { ok:false, error:'任务不存在' };
    const style = require('../src/folder-catalog').normalize(payload.style);
    if (!style && payload.style !== null) return { ok:false, error:'请选择有效的文件夹外观' };
    // Cosmetic changes must not move a task up the recents list.
    const previous = task.folderStyle;
    if (style) task.folderStyle = style;
    else delete task.folderStyle;
    try { await store.save(); }
    catch (error) {
      if (task.folderStyle === (style || undefined)) {
        if (previous) task.folderStyle = previous;
        else delete task.folderStyle;
      }
      return { ok:false, error:error.message };
    }
    onChange();
    return { ok:true };
  });
  handle('tasks:rename', (_event, payload) => {
    const task = store.updateTask(String(payload?.id || ''), { title: payload?.title });
    return saveChange({ ok: Boolean(task), task });
  });
  handle('tasks:delete', async (_event, id) => {
    const task = store.deleteTask(String(id || ''));
    let token;
    try {
      token = store.recycle?.remember('tasks',task);
      return await saveChange({ ok: Boolean(task) });
    } catch (error) {
      if (task) store.data.tasks.unshift(task);
      store.recycle?.forget(token);
      throw error;
    }
  });
  handle('tasks:add-item', (_event, payload) => {
    const taskId = String(payload?.taskId || '');
    const itemId = String(payload?.itemId || '');
    // 先校验目标任务与条目均存在再关联并落盘；整理稿按需内存计算，不改写原条目也不落盘明文
    if (!findTask(taskId) || !(store.getItem(itemId) || store.taskNote?.(itemId))) return { ok: false, task: null };
    const task = store.addItemToTask(taskId, itemId);
    if (!task) return { ok: false, task: null };
    return saveChange({ ok: true, task });
  });
  handle('tasks:remove-item', (_event, payload) => {
    const taskId = String(payload?.taskId || '');
    if (payload?.itemIds !== undefined) {
      const task = findTask(taskId);
      if (!task) return { ok: false, task: null, error: '任务不存在' };
      const scoped = resolveScopedItems(task, payload.itemIds);
      if (!scoped.ok) return { ok: false, task: null, error: scoped.error };
      let updated = task;
      for (const item of scoped.items) {
        updated = store.removeItemFromTask(taskId, item.id);
        if (!updated) return { ok: false, task: null, error: '移出失败' };
      }
      return saveChange({ ok: true, task: updated, removedCount: scoped.items.length });
    }
    const task = store.removeItemFromTask(taskId, String(payload?.itemId || ''));
    return saveChange({ ok: Boolean(task), task });
  });
  handle('tasks:copy-text', async (_event, payload) => {
    const { taskId, itemIds } = parseTaskScope(payload);
    const task = findTask(taskId);
    if (!task) return { ok: false, error: '任务不存在' };
    const scoped = resolveScopedItems(task, itemIds);
    if (!scoped.ok) return { ok: false, error: scoped.error };
    const resolveView = createShelfViewResolver(store.data?.items);
    const chunks = [];
    for (const item of scoped.items) {
      const view = resolveView(item);
      if (item.kind === 'image') {
        if (item.caption) chunks.push(item.caption);
        for (const child of view.ocrChildren) {
          if (child?.text?.trim()) chunks.push(child.text.trim());
        }
      } else {
        if(item.caption)chunks.push(item.caption);
        const piece = view.text || item.filePath || item.title;
        if (piece && String(piece).trim()) chunks.push(String(piece).trim());
      }
    }
    const text = chunks.join('\n\n');
    if (!text.trim()) return { ok: false, error: '任务里没有可复制的文字' };
    await copyText(text);
    return { ok: true, text };
  });
  handle('tasks:export', async (_event, payload) => {
    const { taskId, itemIds } = parseTaskScope(payload);
    const task = findTask(taskId);
    if (!task) return { ok: false, error: '任务不存在' };
    const scoped = resolveScopedItems(task, itemIds);
    if (!scoped.ok) return { ok: false, error: scoped.error };
    const result = await chooseExportPath({
      title: '导出任务',
      defaultPath: path.join(documentsPath(), `随序任务-${task.title.replace(/[\\/:*?"<>|]/g, '_')}.md`),
      filters: [{ name: 'Markdown', extensions: ['md'] }]
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };
    const resolveView = createShelfViewResolver(store.data?.items);
    const lines = [`# ${task.title}`, '', `导出时间：${new Date().toLocaleString('zh-CN')}`, ''];
    for (const item of scoped.items) {
      const view = resolveView(item);
      lines.push(`## ${view.title || item.title}`, '');
      if (item.kind === 'image') {
        if (item.caption) lines.push(item.caption, '');
        if (item.filePath) lines.push(`![${item.title}](${pathToFileURL(item.filePath).href})`, '');
        for (const child of view.ocrChildren) {
          if (child?.text?.trim()) lines.push(child.text.trim(), '');
        }
      } else if (item.kind === 'files') {
        const seen = new Set();
        const paths = [];
        for (const rawLine of String(view.bodyText || '').split(/\r?\n/)) {
          const p = rawLine.trim();
          const key = process.platform === 'win32' ? p.toLowerCase() : p;
          if (p && !seen.has(key)) { seen.add(key); paths.push(p); }
        }
        const fp = String(item.filePath || '').trim();
        const fpKey = process.platform === 'win32' ? fp.toLowerCase() : fp;
        if (fp && !seen.has(fpKey)) { seen.add(fpKey); paths.push(fp); }
        if (paths.length === 1) lines.push(`文件：${paths[0]}`, '');
        else if (paths.length > 1) lines.push(...paths.map((p) => `- ${p}`), '');
      } else {
        const body = item.meta?.collectionPost ? postMarkdown(item,id=>{
          const photo=store.getItem(id);
          return photo?.filePath&&pathToFileURL(photo.filePath).href;
        }) : String(view.bodyText || '').trim();
        const fp = String(item.filePath || '').trim();
        const bodyLines = new Set(body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
        if (body) lines.push(body, '');
        if (fp && !bodyLines.has(fp)) lines.push(`文件：${fp}`, '');
      }
      if(item.kind!=='image'&&item.caption)lines.push('备注：'+item.caption,'');
      if(item.meta?.collectionPost){
        const info=[item.meta.collectionAuthor,item.meta.collectionDate].filter(Boolean).join(' · ');
        if(info)lines.push(info,'');
      }
      const source=item.meta?.collectionUrl;
      if(source && /^https?:\/\/[^<>\s]+$/i.test(source) && (item.meta.collectionPost||source!==item.text))lines.push('来源：<'+source+'>','');
    }
    await writeFile(result.filePath, lines.join('\n'), 'utf8');
    return { ok: true, filePath: result.filePath };
  });

  const changeContext = operation => async (event, payload) => {
    if (!taskSnapshot) return { ok: false, error: '工作现场胶囊服务未就绪' };
    const taskId = typeof payload === 'string' ? payload : payload?.taskId;
    if (!findTask(taskId)) return { ok: false, error: '任务不存在' };
    return taskSnapshot[operation](taskId);
  };
  handle('tasks:captureContext', changeContext('captureContext'));
  handle('tasks:suspendContext', changeContext('suspendContext'));
  handle('tasks:restoreContext', async (event, payload) => {
    if (!taskSnapshot) return { ok: false, error: '工作现场胶囊服务未就绪' };
    const taskId = typeof payload === 'string' ? payload : payload?.taskId;
    const allowRefs = typeof isMainSender === 'function' ? Boolean(isMainSender(event?.sender)) : true;
    return taskSnapshot.restoreContext(taskId, { openReferences: allowRefs && payload?.openReferences === true });
  });
}

module.exports = { registerTaskIpc };
