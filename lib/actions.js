'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

function mergeLines(text) {
  const source = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!source) return '';
  const paragraphs = source.split(/\n\s*\n/).map((paragraph) => paragraph.trim()).filter(Boolean);
  return paragraphs.map((paragraph) => {
    const lines = paragraph.split('\n').map((line) => line.trim()).filter(Boolean);
    if (!lines.length) return '';
    // 原先每轮 result.slice(-1) 会把累积的 ConsString 整条摊平，
    // 2 万行文本退化成 O(n²)（实测约 357ms）。用数组累积，只记住末字符。
    const parts = [lines[0]];
    let previous = lines[0].slice(-1);
    for (let index = 1; index < lines.length; index += 1) {
      const line = lines[index];
      const isCjk = /[\u3000-\u9fff\uff00-\uffef]/.test(previous + line[0]);
      const needsSpace = !isCjk && /[A-Za-z0-9,.;:!?)]$/.test(previous) && /^[A-Za-z0-9(]/.test(line);
      if (needsSpace) parts.push(' ');
      parts.push(line);
      previous = line.slice(-1);
    }
    return parts.join('');
  }).join('\n\n');
}

function cleanText(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

const CLEAN_DERIVED_ACTIONS = new Set(['text.clean', 'text.merge-lines', 'shelf.auto-clean']);

function autoCleanShelfText(text) {
  const source = String(text || '')
    .replace(/\r\n?/g, '\n')
    // 保留 \u200c (ZWNJ) 与 \u200d (ZWJ)，避免破坏波斯语等连写与组合 emoji；仅移除零宽空格与 BOM
    .replace(/[\u200b\u2060\ufeff]/g, '')
    .replace(/[\u00a0\u3000]/g, ' ')
    .replace(/(?<=[\u3400-\u9fff])[ \t]+(?=[\u3400-\u9fff，。！？；：、])/gu, '')
    .replace(/(?<=[，。！？；：、])[ \t]+(?=[\u3400-\u9fff])/gu, '')
    .trim();
  if (!source) return '';
  const paragraphs = source.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const cleaned = paragraphs.map((paragraph) => {
    const rawLines = paragraph.split('\n').map((line) => line.trim().replace(/[ \t]{2,}/g, ' ')).filter(Boolean);
    if (!rawLines.length) return '';
    const merged = [rawLines[0]];
    for (let i = 1; i < rawLines.length; i += 1) {
      const prev = merged[merged.length - 1];
      const line = rawLines[i];
      const prevEnded = /[。！？：；.!?…）」』】"']$/.test(prev);
      const isListOrHeading = /^(?:[-*•·]|#+\s|\d+[.、)）])/.test(line);
      if (prevEnded || isListOrHeading) {
        merged.push(line);
      } else {
        const lastChar = prev.slice(-1);
        const isCjk = /[\u3000-\u9fff\uff00-\uffef]/.test(lastChar + line[0]);
        const needsSpace = !isCjk && /[A-Za-z0-9,.;:!?)]$/.test(lastChar) && /^[A-Za-z0-9(]/.test(line);
        merged[merged.length - 1] = `${prev}${needsSpace ? ' ' : ''}${line}`;
      }
    }
    return merged.join('\n');
  }).join('\n\n');
  return cleaned
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/**
 * 统一从内存中已解密的原文按需生成任务视图（零额外磁盘明文副本）：
 * - 按 createdAt 升序确定性地选择最新历史整理派生版本；
 * - 无历史派生版本时，文本条目按需实时整理；
 * - 区分正文（bodyText）与路径（filePath），供卡片、详情、单卡复制、整任务复制与 Markdown 导出共用。
 */
function resolveShelfItemView(item, allItems = []) {
  if (!item) return { displayItem: null, text: '', bodyText: '', title: '', ocrChildren: [] };
  const list = Array.isArray(allItems) ? allItems : [];
  const childrenOf = (id) => list
    .map((entry, idx) => ({ entry, idx }))
    .filter(({ entry }) => Array.isArray(entry?.parentIds) && entry.parentIds.includes(id))
    .sort((a, b) => ((Number(a.entry?.createdAt) || 0) - (Number(b.entry?.createdAt) || 0)) || (a.idx - b.idx))
    .map(({ entry }) => entry);

  const latestCleanDescendant = (rootId) => {
    const visited = new Set([rootId]);
    const queue = [rootId];
    const found = [];
    while (queue.length) {
      const cur = queue.shift();
      for (const child of childrenOf(cur)) {
        if (!child?.id || visited.has(child.id)) continue;
        visited.add(child.id);
        if (CLEAN_DERIVED_ACTIONS.has(child.meta?.derivedBy) && String(child.text || '').trim()) {
          found.push(child);
          queue.push(child.id);
        }
      }
    }
    if (!found.length) return null;
    const indexMap = new Map(list.map((entry, idx) => [entry?.id, idx]));
    found.sort((a, b) => ((Number(a.createdAt) || 0) - (Number(b.createdAt) || 0)) || ((indexMap.get(a.id) ?? 0) - (indexMap.get(b.id) ?? 0)));
    return found[found.length - 1];
  };

  const children = childrenOf(item.id);
  const otherChildren = children.filter((c) => !CLEAN_DERIVED_ACTIONS.has(c.meta?.derivedBy));
  const latestClean = latestCleanDescendant(item.id);

  if (item.kind === 'text') {
    if (latestClean) {
      const cleaned = autoCleanShelfText(latestClean.text) || latestClean.text;
      return {
        displayItem: latestClean,
        text: cleaned,
        bodyText: cleaned,
        title: item.title || latestClean.title || safeTitle(cleaned, '文字'),
        ocrChildren: otherChildren
      };
    }
    const cleaned = autoCleanShelfText(item.text || '');
    const text = cleaned || item.text || '';
    return {
      displayItem: item,
      text,
      bodyText: text,
      title: item.title || (cleaned ? safeTitle(cleaned, '文字') : '文字'),
      ocrChildren: otherChildren
    };
  }

  if (item.kind === 'link') {
    if (latestClean) {
      return {
        displayItem: latestClean,
        text: latestClean.text,
        bodyText: latestClean.text,
        title: item.title || latestClean.title || '链接',
        ocrChildren: otherChildren
      };
    }
    const text = String(item.text || '').trim();
    return {
      displayItem: item,
      text,
      bodyText: text,
      title: item.title || '链接',
      ocrChildren: otherChildren
    };
  }

  if (item.kind === 'files') {
    const bodyText = String(item.text || '').trim();
    return {
      displayItem: item,
      text: bodyText || item.filePath || '',
      bodyText,
      title: item.title || '文件',
      ocrChildren: otherChildren
    };
  }

  const ocrChildren = item.kind === 'image'
    ? otherChildren.map((child) => {
        const chosen = latestCleanDescendant(child.id) || child;
        const cleaned = chosen.kind === 'text' && chosen.text ? (autoCleanShelfText(chosen.text) || chosen.text) : (chosen.text || '');
        return cleaned === chosen.text ? chosen : { ...chosen, text: cleaned };
      })
    : otherChildren;
  return {
    displayItem: item,
    text: item.text || item.filePath || '',
    bodyText: item.text || '',
    title: item.title || '图片',
    ocrChildren
  };
}

function normalizeForCompare(text) {
  return String(text || '').replace(/\s+/g, '').toLowerCase();
}

function sha1(buffer) {
  return crypto.createHash('sha1').update(buffer).digest('hex');
}

function safeTitle(text, fallback = '文字') {
  const first = String(text || '').split('\n').find((line) => line.trim()) || fallback;
  return first.trim().slice(0, 42) || fallback;
}

function createActionRegistry({ store, chooseTask, ocr, translate, ai, clipboard, shell, nativeImage, openPath, pinImage, pinText, appendMarkdown, openCalendarDraft, prepareNotes, broadcast, assetPath, capturesDir, makeId }) {
  const actions = new Map();

  function register(id, definition) {
    actions.set(id, { id, ...definition });
  }

  function listForItem(item) {
    if (!item) return [];
    const common = [];
    if (item.kind === 'text' || item.kind === 'link') {
      common.push('output.copy', 'text.translate', 'text.to-note', 'text.to-markdown', 'text.to-calendar', 'text.pin', 'text.merge-lines', 'text.clean', 'output.shelf');
      common.push(...Object.keys(require('./ai-actions').AI_ACTIONS).map(id=>'ai.'+id),...Object.keys(require('./text-tools').OPERATION_LABELS).map(id=>'text.convert.'+id));
      if(item.meta?.qrUrl||item.qrUrl)common.unshift('qr.open');
      if(item.kind==='link')common.push('output.open');
    } else if (item.kind === 'image') {
      // 图片也能直接翻：先离线取词，再交给翻译引擎（图片取词翻译）
      common.push('ocr.local', 'text.translate', 'image.pin', 'output.copy', 'output.shelf');
    } else if (item.kind === 'files') {
      common.push('files.reveal', 'output.copy', 'output.shelf');
    }
    return common;
  }

  async function addTextItem(text, source = {}, extra = {}) {
    const value = String(text || '').trim();
    if (!value) throw new Error('没有可用的文字');
    const item = store.addItem({
      kind: extra.kind || 'text',
      title: extra.title || safeTitle(value),
      text: value,
      source,
      parentIds: extra.parentIds || [],
      meta: extra.meta || {}
    });
    await store.save();
    return item;
  }

  async function addImageItem(filePath, source = {}, extra = {}) {
    const buffer = await fsp.readFile(filePath);
    const hash = sha1(buffer);
    const existing = store.data.items.find((item) => item.kind === 'image' && item.meta?.hash === hash && item.filePath === filePath);
    if (existing) return existing;
    const image = nativeImage.createFromBuffer(buffer);
    const size = image.getSize();
    const item = store.addItem({
      kind: 'image',
      title: extra.title || '图片',
      filePath,
      source,
      parentIds: extra.parentIds || [],
      meta: { hash, width: size.width, height: size.height, byteSize: buffer.length, ...(extra.meta || {}) }
    });
    await store.save();
    return item;
  }

  async function execute(itemId, actionId, options = {}) {
    const item = store.getItem(itemId);
    if (!item) return { ok: false, error: '内容不存在或已被清理', execution: null };
    let destinationTask;
    if (actionId === 'output.shelf') {
      if (options.autoCollect) {
        destinationTask = store.data.tasks.find(t => !t.archived && t.title === '临时收集') || store.createTask('临时收集');
      } else {
        const id = options.taskId || await chooseTask?.();
        if (!id) return { ok:false, canceled:true, error:'已取消', execution:null };
        destinationTask = store.getTask(id);
        if (!destinationTask || destinationTask.archived) return { ok:false, error:'目标任务已不存在', execution:null };
      }
    }
    const startedAt = Date.now();
    const execution = store.recordExecution({
      jobId: makeId('job'),
      actionId,
      inputIds: [item.id],
      status: 'running',
      startedAt
    });
    broadcast?.('executions:changed');
    try {
      let output = null;
      let message = '';
      let draft=null,destination=null,qr=null;
      if (actionId === 'output.copy') {
        if (item.kind === 'image' && item.filePath) {
          const image = nativeImage.createFromPath(item.filePath);
          if (image.isEmpty()) throw new Error('图片读取失败');
          await clipboard.writeImage(image);
        } else {
          await clipboard.writeText(item.text || item.filePath || '');
        }
        message = '已复制';
      } else if (actionId === 'output.copy-shelf') {
        if (item.kind === 'image' && item.filePath) {
          const image = nativeImage.createFromPath(item.filePath);
          if (image.isEmpty()) throw new Error('图片读取失败');
          await clipboard.writeImage(image);
        } else {
          const view = resolveShelfItemView(item, store.data.items);
          await clipboard.writeText(view.text || item.text || item.filePath || '');
        }
        message = '已复制';
      } else if (['text.to-note','text.to-markdown','text.to-calendar','text.pin'].includes(actionId)) {
        if(!['text','link'].includes(item.kind)||!item.text?.trim())throw Error('这条内容没有可用的文字');
        if(actionId==='text.to-note'){
          await prepareNotes?.();
          const notes=require('./notes'),recent=notes.sortNotes(store.listNotes())[0];
          const text=notes.appendNoteText(recent,item.text);
          const note=recent?store.updateNoteText(recent.id,text,undefined,notes.appendRichText(recent,text)):store.createNote({text});
          destination={type:'note',id:note.id};broadcast?.('notes:changed',store.listNotes());message='已追加到最近速记';
        }else if(actionId==='text.to-markdown'){
          if(!appendMarkdown)throw Error('Markdown 未接入');destination=await appendMarkdown(item.text,item);message='已追加到 Markdown';
        }else if(actionId==='text.to-calendar'){
          draft=require('./date-parse').calendarDraft(item.text);if(!openCalendarDraft)throw Error('日历未接入');await openCalendarDraft(draft);message='已打开日程草稿，请确认后保存';
        }else{if(!pinText)throw Error('文字钉图未接入');await pinText(item.text,item);message='文字已钉在桌面';}
      } else if(actionId.startsWith('ai.')){
        const mode=actionId.slice(3);if(!require('./ai-actions').AI_ACTIONS[mode]||!ai)throw Error('AI 动作尚未配置');
        if(!['text','link'].includes(item.kind))throw Error('AI 动作需要文字内容');
        const result=await ai(mode,item.text);if(!result?.ok)throw Error(result?.error||'AI 处理失败');
        output=await addTextItem(result.text,{type:'derived',acquisitionMethod:actionId},{title:require('./ai-actions').AI_ACTIONS[mode].label,parentIds:[item.id],meta:{derivedBy:actionId,originItemId:item.id,provider:result.provider,model:result.model}});message='AI 结果已生成，请检查后使用';
      } else if(actionId.startsWith('text.convert.')){
        if(!['text','link'].includes(item.kind))throw Error('转换需要文字内容');const operation=actionId.slice(13),tools=require('./text-tools');
        const text=tools.transformText(item.text,operation);output=await addTextItem(text,{type:'derived',acquisitionMethod:operation},{title:tools.OPERATION_LABELS[operation],parentIds:[item.id],meta:{derivedBy:actionId,originItemId:item.id}});message='已生成转换结果';
      } else if(actionId==='qr.open'){
        const value=item.meta?.qrUrl||item.qrUrl;let url;try{url=new URL(value);}catch{throw Error('二维码中没有可打开的链接');}if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw Error('二维码链接只支持 http / https');await shell.openExternal(url.href);message='已打开二维码链接';
      } else if (actionId === 'text.merge-lines') {
        const text = mergeLines(item.text);
        const existing = store.data.items.find(
          (entry) => entry.kind === 'text' && entry.meta?.derivedBy === 'text.merge-lines'
            && entry.meta?.originItemId === item.id && entry.text === text
        );
        output = existing || await addTextItem(text, { type: 'derived', acquisitionMethod: 'merge-lines' }, {
          title: '合并换行后的文字',
          parentIds: [item.id],
          meta: { derivedBy: 'text.merge-lines', originItemId: item.id }
        });
        message = existing ? '已复用合并换行结果' : '已生成合并换行版本';
      } else if (actionId === 'text.clean') {
        const text = cleanText(item.text);
        const existing = store.data.items.find(
          (entry) => entry.kind === 'text' && entry.meta?.derivedBy === 'text.clean'
            && entry.meta?.originItemId === item.id && entry.text === text
        );
        output = existing || await addTextItem(text, { type: 'derived', acquisitionMethod: 'clean-text' }, {
          title: '清理后的文字',
          parentIds: [item.id],
          meta: { derivedBy: 'text.clean', originItemId: item.id }
        });
        message = existing ? '已复用清理结果' : '已生成清理版本';
      } else if (actionId === 'text.translate') {
        // 图片走「取词 → 翻译」两段：OCR 结果先落一条内容，译文再挂在这条内容下面，
        // 这样处理轨迹里能看出"译文来自哪张图、识别成了什么"
        let sourceText = String(item.text || '');
        let originId = item.id;
        let ocrMeta = null;
        if (item.kind === 'image') {
          if (!item.filePath) throw new Error('这张图片没有可读取的文件');
          const recognized = await ocr.recognizeFile(item.filePath, store.getSettings().ocrLangs);
          if (!recognized.text) throw new Error('没有从这张图片里识别到文字');
          const ocrItem = await addTextItem(recognized.text, { type: 'ocr', acquisitionMethod: 'offline-ocr', confidence: 'certain' }, {
            title: '截图文字',
            parentIds: [item.id],
            meta: { derivedBy: 'ocr.local', originItemId: item.id, engine: recognized.engine, cached: recognized.cached }
          });
          sourceText = recognized.text;
          originId = ocrItem.id;
          ocrMeta = { clientSideOcrItemId: ocrItem.id };
        }
        if (!sourceText.trim()) throw new Error('这条内容没有可翻译的文字');
        if (typeof translate !== 'function') throw new Error('翻译引擎未接入');
        const translated = await translate(sourceText);
        if (!translated?.ok) throw new Error(translated?.error || '翻译失败');
        output = await addTextItem(translated.text, { type: 'derived', acquisitionMethod: 'translate' }, {
          title: `译文 · ${safeTitle(translated.text)}`,
          parentIds: [originId],
          meta: {
            derivedBy: 'text.translate',
            originItemId: originId,
            translateProvider: translated.provider,
            from: translated.from,
            to: translated.to,
            // 只留一段用于对照展示，避免把整篇原文再存一遍
            sourceText: sourceText.slice(0, 2000),
            ...(ocrMeta || {})
          }
        });
        message = `已翻译为${translated.to === 'zh' ? '中文' : translated.to === 'en' ? '英文' : translated.to}`;
      } else if (actionId === 'ocr.local') {
        if (!item.filePath) throw new Error('这张图片没有可读取的文件');
        const [result,code]=await Promise.all([ocr.recognizeFile(item.filePath,store.getSettings().ocrLangs).catch(error=>({text:'',error:error.message})),require('./qr').scanImage(nativeImage?.createFromPath?.(item.filePath)).catch(()=>null)]);qr=code;
        if (!result.text&&!qr?.text) throw new Error(result.error||'没有识别到文字或二维码');
        let extracted=result.text||qr?.text;
        let format='text';
        if (options?.layout && Array.isArray(result.boxes) && result.boxes.length) {
          const layout=require('./table-extract').extractVisualStructure(result.boxes);
          if (layout.isTable && layout.tsv) {format='tsv';extracted=layout.tsv;}
          else if (layout.code && layout.code.replace(/\s/g,'')===extracted.replace(/\s/g,'')) {
            format='indented';extracted=layout.code;
          }
        }
        output = await addTextItem(extracted, { type: 'ocr', acquisitionMethod: 'offline-ocr', confidence: 'certain' }, {
          title: format==='tsv'?'截图表格':'截图文字',
          kind:!result.text&&qr?.url?'link':'text',
          parentIds: [item.id],
          meta: { derivedBy: 'ocr.local', originItemId: item.id, format, confidence: result.confidence, blocks: result.blocks, engine: result.engine, cached: result.cached,qrUrl:qr?.url||'',qrText:qr?.text||'' }
        });
        message = result.cached ? '已复用识别结果' : '识别完成';
      } else if (actionId === 'image.pin') {
        if (!item.filePath) throw new Error('图片文件不存在');
        await pinImage(item.filePath, item.meta?.width, item.meta?.height);
        message = '已钉在桌面';
      } else if (actionId === 'files.reveal') {
        if (!item.filePath) throw new Error('文件路径不存在');
        shell.showItemInFolder(item.filePath);
        message = '已在资源管理器中定位';
      } else if (actionId === 'output.open') {
        if (item.kind === 'link') {
          const candidate = item.text.trim().match(/^https?:\/\/[^\s<>"']+/i)?.[0];
          const url = URL.parse(candidate || '');
          if (!url || url.username || url.password) throw new Error('这条记录没有可打开的网页链接');
          await shell.openExternal(url.href);
        } else if (item.filePath) {
          const error = await openPath(item.filePath);
          if (error) throw new Error(error);
        } else {
          throw new Error('这个内容没有可打开的地址');
        }
        message = '已打开';
      } else if (actionId === 'output.shelf') {
        if (!store.addItemToTask(destinationTask.id, item.id)) throw new Error('内容或任务已不存在');
        message = '已加入「' + destinationTask.title + '」';
      } else {
        throw new Error('未知动作');
      }
      execution.status = 'done';
      execution.finishedAt = Date.now();
      execution.outputIds = output ? [output.id] : [];
      await store.save();
      broadcast?.('content:changed', { itemId: item.id, outputId: output?.id || '' });
      broadcast?.('tasks:changed');
      broadcast?.('executions:changed');
      return { ok: true, message, item, output, execution, draft, destination,qr };
    } catch (error) {
      execution.status = 'failed';
      execution.error = error?.message || '执行失败';
      execution.finishedAt = Date.now();
      // A storage failure can be the original action error, or happen while
      // recording another failure. In either case return the normal failure
      // result instead of rejecting again and losing the user-facing error.
      try {
        await store.save();
      } catch (saveError) {
        execution.error += `；执行记录保存失败：${saveError?.message || '保存失败'}`;
      }
      broadcast?.('executions:changed');
      return { ok: false, error: execution.error, execution };
    }
  }

  register('output.copy', { label: '复制', hint: '复制到剪贴板', execute });
  register('output.copy-shelf', { label: '复制整理稿', hint: '复制任务整理后的内容', execute });
  register('qr.open',{label:'打开二维码链接',hint:'只在点击后打开二维码中的 http / https 链接',execute});
  for(const [id,action] of Object.entries(require('./ai-actions').AI_ACTIONS))register('ai.'+id,{label:action.label,hint:'点击后将这份文字发送到已配置的 OpenAI 兼容服务，结果保留处理轨迹',execute});
  for(const [id,label] of Object.entries(require('./text-tools').OPERATION_LABELS))register('text.convert.'+id,{label,hint:'在本机生成新版本，原文保持不变',execute});
  register('text.to-note', { label:'追加到速记', hint:'接到最近编辑的速记末尾',execute });
  register('text.to-markdown', { label:'追加到 Markdown', hint:'接到当前文档，没有打开的文档时接到今天',execute });
  register('text.to-calendar', { label:'加到日历', hint:'识别日期，确认草稿后保存',execute });
  register('text.pin', { label:'钉在桌面', hint:'文字保持置顶',execute });
  register('text.merge-lines', { label: '合并换行', hint: '把断行接成自然段', execute });
  register('text.clean', { label: '清理文字', hint: '去掉多余空格和空行', execute });
  register('text.translate', { label: '翻译', hint: '图片先取词再翻译，文字直接翻', execute });
  register('ocr.local', { label: '提取文字', hint: '本地离线 OCR', execute });
  register('image.pin', { label: '钉在桌面', hint: '保持图片置顶', execute });
  register('files.reveal', { label: '定位文件', hint: '在资源管理器中显示', execute });
  register('output.open', { label: '打开', hint: '用系统应用打开', execute });
  register('output.shelf', { label: '加入任务', hint: '选择已有任务或新建任务', execute });

  return { actions, register, listForItem, execute, mergeLines, cleanText, autoCleanShelfText, resolveShelfItemView, normalizeForCompare, safeTitle };
}

module.exports = { createActionRegistry, mergeLines, cleanText, autoCleanShelfText, resolveShelfItemView, normalizeForCompare, safeTitle };
