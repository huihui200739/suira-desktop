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
  const firstMigration=!fs.existsSync(marker);
  if (firstMigration && fs.existsSync(jsonPath)) {
    digest = crypto.createHash('sha256').update(fs.readFileSync(jsonPath)).digest('hex');
    {
      const copy = jsonPath + '.' + digest + '.bak';
      if (!fs.existsSync(copy)) fs.copyFileSync(jsonPath, copy, fs.constants.COPYFILE_EXCL);
      if (crypto.createHash('sha256').update(fs.readFileSync(copy)).digest('hex') !== digest) throw Error('旧数据备份校验失败');
    }
  }
  const newLibrary = firstMigration && !fs.existsSync(dbPath) && !fs.existsSync(jsonPath);
  const store = new SqliteSuiraStore(jsonPath, options);
  store.newLibrary = newLibrary;
  try {
    if (!fs.existsSync(marker)) fs.writeFileSync(marker, digest, {flag:'wx'});
    const previous = fs.readFileSync(marker,'utf8');
    // The immutable migration marker remains authoritative. Skip hashing a large
    // legacy JSON on every launch unless the file identity or timestamps change.
    const info=fs.statSync(jsonPath,{throwIfNoEntry:false,bigint:true});
    if (info) {
      const stamp=[info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join('/');
      const saved=store.db.prepare("SELECT value FROM kv_meta WHERE key='legacy_fingerprint'").get()?.value;
      const cached=saved?.startsWith(stamp+'|') ? saved.slice(stamp.length+1) : '';
      if (!digest && !firstMigration) digest=cached || crypto.createHash('sha256').update(fs.readFileSync(jsonPath)).digest('hex');
      if (digest && !cached && !firstMigration) store.db.prepare("INSERT OR REPLACE INTO kv_meta(key,value) VALUES('legacy_fingerprint',?)").run(stamp+'|'+digest);
    }
    store.legacyChanged = !!digest && previous !== digest;
    store.recycle = require('./recycle-bin').createRecycleBin(store,options.getEncryptionKey?.() || options.key);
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

function registerLibraryTools({ windowIpc, store, recoveryCenter, report, key, dialog, broadcast, app, clipboardCacheStats, clearClipboardCaches, captureWorkflow, ocr }) {
  function refresh() {
    for (const channel of ['content:changed','tasks:changed']) broadcast(channel,{});
    broadcast('notes:changed',store.listNotes());
    for (const type of ['calendar','markdown']) broadcast('workspace:changed',{type});
  }
  let busy = false;
  async function run(_event, action, options={}) {
    if (busy) return {ok:false,error:'正在处理上一次请求'};
    busy = true;
    try {
      if (action === 'trash') return {ok:true,entries:store.recycle.list()};
      if (action === 'recover' || action === 'purge') {
        if (action==='purge') {
          const decision=await dialog.showMessageBox({type:'warning',buttons:['取消','永久删除'],cancelId:0,defaultId:0,message:'此操作无法撤销。确定删除这条回收站记录吗？'});
          if (decision.response!==1) return {canceled:true};
        }
        await store.recycle.change(options.token,action==='purge');
        refresh();
        return {ok:true};
      }
      if (action === 'clear-cache') { clearClipboardCaches(); store.previews?.clear(); ocr?.resultCache.clear(); return {ok:true}; }
      if (action === 'portable-save' || action === 'portable-load') {
        const portable=require('./portable-library');
        const filters=[{name:'随序跨设备备份',extensions:['suirapack']}];
        if (action==='portable-save') {
          const file=await dialog.showSaveDialog({title:'导出跨设备备份',defaultPath:'随序-'+Date.now()+'.suirapack',filters});
          if (file.canceled) return {canceled:true};
          return {ok:true,...await portable.exportLibrary(store,file.filePath,options.password,options.external===true)};
        }
        const file=await dialog.showOpenDialog({title:'选择跨设备备份',properties:['openFile'],filters});
        if (file.canceled) return {canceled:true};
        const confirm=await dialog.showMessageBox({type:'question',buttons:['取消','补回记录'],defaultId:0,cancelId:0,
          message:'只导入可信的个人备份。附件会解压到数据目录的新文件夹，同编号现有内容不变。'});
        if (confirm.response!==1) return {canceled:true};
        const result=await portable.importLibrary(store,file.filePaths[0],options.password,path.join(path.dirname(store.dbPath),'recovered'),restoreMissing);
        refresh();
        return {ok:true,...result};
      }
      if (action === 'status') {
        const log=await fs.promises.readFile(path.join(path.dirname(store.dbPath),'diagnostics.log'),'utf8').catch(()=>'');
        const warnings=log.trim().split('\n').slice(-30).reverse().flatMap(line=>{
          try { const {level,at,event}=JSON.parse(line);return ['warn','fatal','error'].includes(level)?[{at,event}]:[]; }
          catch {return [];}
        }).slice(0,3);
        const memory = app.getAppMetrics().reduce((sum,p) => sum + p.memory.workingSetSize, 0);
        return {ok:true,recovery:await recoveryCenter?.status(),warnings,cache:{...clipboardCacheStats(),ocrBytes:ocr?.resultCache.bytes || 0},workflow:captureWorkflow.status(), jobs:require('./job-process').metrics(), counts:tables.map(t=>store.data[t].length), memory:Math.round(memory/1024), legacyChanged:store.legacyChanged};
      }
      if (action==='daily-on' || action==='daily-off') {
        await recoveryCenter.configure(action==='daily-on');
        return {ok:true};
      }
      if (action==='verify-point') {
        await recoveryCenter.read(options.token);
        return {ok:true};
      }
      if (action === 'backup') {
        const result = await dialog.showSaveDialog({title:'保存本机加密备份',defaultPath:'随序-'+Date.now()+'.suira',filters:[{name:'随序备份',extensions:['suira']}]});
        if (result.canceled) return {canceled:true};
        const payload = createArchive(store,key);
        const file=await fs.promises.open(result.filePath,'wx');
        try {
          try {await file.writeFile(payload);await file.sync();}
          finally {await file.close();}
          readArchive(await fs.promises.readFile(result.filePath,'utf8'),key);
        } catch(error) {
          await fs.promises.unlink(result.filePath).catch(()=>{});
          throw error;
        }
        return {ok:true};
      }
      let data;
      if (action==='restore-point') data=await recoveryCenter.read(options.token);
      else {
        if (action !== 'restore') throw Error('未知操作');
        const result = await dialog.showOpenDialog({title:'选取本机备份',properties:['openFile'],filters:[{name:'随序备份',extensions:['suira']}]});
        if (result.canceled) return {canceled:true};
        data = readArchive(await fs.promises.readFile(result.filePaths[0],'utf8'),key);
      }
      const confirm = await dialog.showMessageBox({type:'question',buttons:['取消','恢复缺失记录'],defaultId:0,cancelId:0,
        message:'仅补回缺失的内容、任务与速记，同编号的现有记录将保留。恢复的内容会置顶，以免被自动清理。'});
      if (confirm.response !== 1) return {canceled:true};
      const count = await restoreMissing(store,data);
      refresh();
      return {ok:true,count};
    } catch (error) {
      report?.('warn','library-maintenance',error);
      if (action==='verify-point'||action==='restore-point')return {ok:false,error:'恢复点不可用，请检查备份完整性、本机密钥或磁盘空间'};
      if (action==='portable-load') return {ok:false,error:'请检查口令、备份完整性和可用磁盘空间'};
      if (['recover','purge','trash'].includes(action)) return {ok:false,error:'无法处理该记录，请刷新回收站后重试'};
      return {ok:false,error:error.code === 'EEXIST' ? '请使用新的文件名，避免覆盖备份' :
        action === 'restore' ? '恢复失败，请检查备份、本机密钥和磁盘空间' : '备份失败，请检查保存位置与可用空间'};
    } finally { busy = false; }
  }
  windowIpc.handle('library:maintenance',run);
  return async function undoLast() {
    const token=store.data.recycle[0]?.token;
    if (!token) return {ok:false,error:'暂无可撤销的删除'};
    return run(null,'recover',{token});
  };
}
module.exports = { openLibrary, needsOriginalKey, registerLibraryTools, createArchive, readArchive, restoreMissing };
