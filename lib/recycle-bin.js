'use strict';
const { randomUUID } = require('node:crypto');
const { encryptText, decryptText } = require('./crypto-store');
const KEEP_MS = 30 * 86400000;
const MAX_RECORDS = 100;

function createRecycleBin(store, key) {
  const entries = store.data.recycle ||= [];
  let revision=0;
  const read = entry => JSON.parse(decryptText(key, entry.payload, 'recycle:'+entry.token));
  function forget(token, purge = false) {
    const index = entries.findIndex(row => row.token === token);
    if (index < 0) return;
    const snapshot = read(entries[index]);
    entries.splice(index,1);
    revision++;
    if (purge && snapshot.table === 'items' && !store.getItem(snapshot.record.id)) store.trackRemovedImage(snapshot.record);
    return snapshot;
  }
  function expire() {
    const cutoff = Date.now()-KEEP_MS;
    while (entries.length && (entries.length>MAX_RECORDS || entries.at(-1).at<cutoff)) forget(entries.at(-1).token,true);
  }
  function remember(table,record,memberships=[]) {
    if (!record) return;
    // Preserve links if the user restores an item before its deleted task.
    if (table==='tasks') {
      memberships=[];
      for (const entry of entries) {
        const deleted=read(entry);
        if (deleted.table!=='items') continue;
        const link=deleted.memberships.find(m=>m.taskId===record.id);
        if (link) memberships.push({itemId:deleted.record.id,index:link.index});
      }
    }
    const token=randomUUID();
    const payload=encryptText(key, JSON.stringify({table,record,memberships}), 'recycle:'+token);
    revision++;
    entries.unshift({token,at:Date.now(),payload});
    if (table==='items') store._removedImages.delete(store.managedImages?.keyFor(record.filePath));
    expire();
    return token;
  }
  let imageRevision=-1, files=[];
  function referencedFiles() {
    if (imageRevision!==revision) {
      files=entries.flatMap(entry=>{
        const {record,table}=read(entry);
        if (table==='tasks') return (record.snapshot?.pins||[]).map(pin=>pin.filePath);
        return record.filePath?[record.filePath]:[];
      });
      imageRevision=revision;
    }
    return files;
  }
  function list() {
    return entries.map(entry=>{
      const {table,record}=read(entry);
      return {token:entry.token,at:entry.at,kind:record.meta?.workspace || table,
        title:String(record.customTitle || record.title || '未命名').slice(0,90)};
    });
  }
  async function change(token, purge=false) {
    const entry=entries.find(e=>e.token===token);
    if (!entry) throw Error('记录已恢复或已过期');
    const {table,record,memberships}=read(entry);
    if (!purge && store.data[table].some(row=>row.id===record.id)) throw Error('同编号记录已存在，已保留原内容');
    const previous=entries.slice();
    const images=new Map(store._removedImages);
    const old=store.data[table].slice();
    const links=memberships.map(({taskId})=>store.getTask(taskId)).filter(Boolean).map(task=>[task,task.itemIds.slice()]);
    forget(token,purge);
    if (!purge) {
      if (table==='items') {
        record.createdAt=Date.now();
        store.restoreDetachedItem({item:record,memberships});
      } else {
        if (table==='tasks') {
          for (const {itemId,index} of memberships) {
            if (store.getItem(itemId) && !record.itemIds.includes(itemId)) record.itemIds.splice(index,0,itemId);
          }
        }
        store.data[table].unshift(record);
      }
    }
    try { await store.save(); }
    catch (error) {
      revision++;
      entries.splice(0,entries.length,...previous);
      store._removedImages=images;
      store.data[table]=old;
      for (const [task,ids] of links) task.itemIds=ids;
      throw error;
    }
  }
  expire();
  return {remember,forget,referencedFiles,list,change,expire,has:token=>entries.some(entry=>entry.token===token),get revision(){return revision;}};
}
module.exports={createRecycleBin};
