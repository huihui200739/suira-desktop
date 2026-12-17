'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { SqliteSuiraStore } = require('./sqlite-store');
const { encryptText, decryptText } = require('./crypto-store');
const tables = ['items','tasks','notes'];
const aad = 'suira-library-v1';

function needsOriginalKey(jsonPath) {
  const dbPath = path.join(path.dirname(jsonPath), 'suira.db');
  if (!fs.existsSync(dbPath)) return false;
  const db = new (require('node:sqlite').DatabaseSync)(dbPath, { readOnly:true });
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kv_meta'").get()
      && !!db.prepare("SELECT 1 FROM kv_meta WHERE key='encrypt_content' AND value='1'").get();
  } finally { db.close(); }
}

function openLibrary(jsonPath, options) {
  // Retain the legacy file for older builds. A changed source must never silently replace the DB.
  const marker = jsonPath + '.migrated';
  const dbPath = path.join(path.dirname(jsonPath), 'suira.db');
  if (fs.existsSync(marker) && !fs.existsSync(dbPath)) throw Error('找不到已迁移的 suira.db，请先恢复原数据库');
  let digest = '';
  if (fs.existsSync(jsonPath)) {
    digest = crypto.createHash('sha256').update(fs.readFileSync(jsonPath)).digest('hex');
    if (!fs.existsSync(marker)) {
      const copy = jsonPath + '.' + digest + '.bak';
      if (!fs.existsSync(copy)) fs.copyFileSync(jsonPath, copy, fs.constants.COPYFILE_EXCL);
      if (crypto.createHash('sha256').update(fs.readFileSync(copy)).digest('hex') !== digest) throw Error('旧数据备份校验失败');
    }
  }
  const store = new SqliteSuiraStore(jsonPath, options);
  try {
    if (!fs.existsSync(marker)) fs.writeFileSync(marker, digest, {flag:'wx'});
    const previous = fs.readFileSync(marker,'utf8');
    store.legacyChanged = !!digest && previous !== digest;
    return store;
  } catch (error) { store.db.close(); throw error; }
}

function createArchive(store, key) {
  const data = Object.fromEntries(tables.map(t => [t, store.data[t]]));
  return JSON.stringify(encryptText(key, JSON.stringify(data), aad));
}

function readArchive(text, key) {
  const data = JSON.parse(decryptText(key, JSON.parse(text), aad));
  for (const table of tables) {
    if (!Array.isArray(data[table]) || data[table].some(row => !row?.id)) throw Error('备份记录无效');
  }
  return data;
}

async function restoreMissing(store, data) {
  const old = {};
  let count = 0;
  for (const table of tables) {
    old[table] = store.data[table];
    const ids = new Set(old[table].map(row => row.id));
    const extra = data[table].filter(row => !ids.has(row.id)).map(row=>table==='items' ? {...row,pinned:true} : row);
    count += extra.length;
    store.data[table] = old[table].concat(extra);
  }
  try { await store.save(); }
  catch (error) {
    for (const table of tables) store.data[table] = old[table];
    throw error;
  }
  return count;
}

function registerLibraryTools({ windowIpc, store, key, dialog, broadcast, app }) {
  let busy = false;
  windowIpc.handle('library:maintenance', async (_event, action) => {
    if (busy) return {ok:false,error:'正在处理上一次请求'};
    busy = true;
    try {
      if (action === 'status') {
        const memory = app.getAppMetrics().reduce((sum,p) => sum + p.memory.workingSetSize, 0);
        return {ok:true, jobs:require('./job-process').metrics(), counts:tables.map(t=>store.data[t].length), memory:Math.round(memory/1024), legacyChanged:store.legacyChanged};
      }
      if (action === 'backup') {
        const result = await dialog.showSaveDialog({title:'保存本机加密备份',defaultPath:'随序-'+Date.now()+'.suira',filters:[{name:'随序备份',extensions:['suira']}]});
        if (result.canceled) return {canceled:true};
        const payload = createArchive(store,key);
        await fs.promises.writeFile(result.filePath,payload,{flag:'wx',flush:true});
        return {ok:true};
      }
      if (action !== 'restore') throw Error('未知操作');
      const result = await dialog.showOpenDialog({title:'选取本机备份',properties:['openFile'],filters:[{name:'随序备份',extensions:['suira']}]});
      if (result.canceled) return {canceled:true};
      const data = readArchive(await fs.promises.readFile(result.filePaths[0],'utf8'),key);
      const confirm = await dialog.showMessageBox({type:'question',buttons:['取消','恢复缺失记录'],defaultId:0,cancelId:0,
        message:'仅补回缺失的内容、任务与速记，同编号的现有记录将保留。恢复的内容会置顶，以免被自动清理。'});
      if (confirm.response !== 1) return {canceled:true};
      const count = await restoreMissing(store,data);
      for (const channel of ['content:changed','tasks:changed']) broadcast(channel,{});
      broadcast('notes:changed',store.listNotes());
      for (const type of ['calendar','markdown']) broadcast('workspace:changed',{type});
      return {ok:true,count};
    } catch (error) {
      return {ok:false,error:error.code === 'EEXIST' ? '请使用新的文件名，避免覆盖备份' :
        action === 'restore' ? '恢复失败，请检查备份、本机密钥和磁盘空间' : '备份失败，请检查保存位置与可用空间'};
    } finally { busy = false; }
  });
}
module.exports = { openLibrary, needsOriginalKey, registerLibraryTools, createArchive, readArchive, restoreMissing };
