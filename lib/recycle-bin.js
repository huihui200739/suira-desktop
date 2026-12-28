'use strict';
const { randomUUID } = require('node:crypto');
const { encryptText, decryptText } = require('./crypto-store');
const KEEP_MS = 30 * 86400000;
const MAX_RECORDS = 100;

function createRecycleBin(store, key) {
  const entries = store.data.recycle ||= [];
  let revision=0;
  const read = entry => JSON.parse(decryptText(key, entry.payload, 'recycle:'+entry.token));
  // A multi-selection occupies one slot, so even 300 images can be undone
  // together without evicting the first 200 from the 100-entry bin.
  const itemsOf = snapshot => snapshot.table !== 'items' ? [] :
    snapshot.batch || [{ item: snapshot.record, memberships: snapshot.memberships }];
  function forget(token, purge = false) {
    const index = entries.findIndex(row => row.token === token);
    if (index < 0) return;
    const snapshot = read(entries[index]);
    entries.splice(index,1);
    revision++;
    if (purge) for (const {item} of itemsOf(snapshot)) {
      if (!store.getItem(item.id)) store.trackRemovedImage(item);
    }
    return snapshot;
  }
  function expire() {
    const cutoff = Date.now()-KEEP_MS;
    while (entries.length && (entries.length>MAX_RECORDS || entries.at(-1).at<cutoff)) forget(entries.at(-1).token,true);
  }
  function remember(table,record,memberships=[],batch) {
    if (!record) return;
    // Preserve links if the user restores an item before its deleted task.
    if (table==='tasks') {
      memberships=[];
      for (const entry of entries) {
        const deleted=read(entry);
        for (const snapshot of itemsOf(deleted).slice().reverse()) {
          const link=snapshot.memberships.find(m=>m.taskId===record.id);
          if (link) memberships.push({itemId:snapshot.item.id,index:link.index,caption:link.caption});
        }
      }
    }
    const token=randomUUID();
    const snapshot={table,record,memberships,batch};
    const payload=encryptText(key, JSON.stringify(snapshot), 'recycle:'+token);
    revision++;
    entries.unshift({token,at:Date.now(),payload});
    for (const {item} of itemsOf(snapshot)) store._removedImages.delete(store.managedImages?.keyFor(item.filePath));
    expire();
    return token;
  }
  async function removeItems(rows) {
    const previous=entries.slice();
    const images=new Map(store._removedImages);
    const old=store.data.items.slice();
    const links=store.data.tasks.map(task=>[task,task.itemIds,task.imageCaptions]);
    try {
      const batch=rows.map(row=>store.detachItem(row.id));
      if (batch.some(snapshot=>!snapshot)) throw Error('素材已变更');
      remember('items',{title:'批量删除的 '+batch.length+' 项素材'},[],batch);
      await store.save();
    } catch (error) {
      revision++;
      entries.splice(0,entries.length,...previous);
      store._removedImages=images;
      store.data.items=old;
      for (const [task,ids,captions] of links) {
        task.itemIds=ids;
        if (captions) task.imageCaptions=captions;
        else delete task.imageCaptions;
      }
      throw error;
    }
  }
  let imageRevision=-1, files=[];
  function referencedFiles() {
    if (imageRevision!==revision) {
      files=entries.flatMap(entry=>{
        const snapshot=read(entry);
        const {record,table}=snapshot;
        if (table==='items') return itemsOf(snapshot).map(({item})=>item.filePath).filter(Boolean);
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
    const snapshot=read(entry);
    const {table,record,memberships}=snapshot;
    const items=itemsOf(snapshot);
    const ids=new Set(table==='items'?items.map(({item})=>item.id):[record.id]);
    if (!purge && store.data[table].some(row=>ids.has(row.id))) throw Error('同编号记录已存在，已保留原内容');
    const previous=entries.slice();
    const images=new Map(store._removedImages);
    const old=store.data[table].slice();
    const linked=new Set(items.flatMap(row=>row.memberships.map(link=>link.taskId)));
    const links=store.data.tasks.filter(task=>linked.has(task.id)).map(task=>[task,task.itemIds.slice(),task.imageCaptions]);
    forget(token,purge);
    if (!purge) {
      if (table==='items') {
        const now=Date.now();
        // Each position was measured after detaching earlier rows.
        for (const row of items.slice().reverse()) {
          row.item.createdAt=now;
          store.restoreDetachedItem(row);
        }
      } else {
        if (table==='tasks') {
          for (const {itemId,index,caption} of memberships) {
            if (store.getItem(itemId) && !record.itemIds.includes(itemId)) {
              record.itemIds.splice(index,0,itemId);
              if (caption) record.imageCaptions = { ...record.imageCaptions, [itemId]:caption };
            }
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
      for (const [task,ids,captions] of links) {
        task.itemIds=ids;
        if (captions) task.imageCaptions=captions;
        else delete task.imageCaptions;
      }
      throw error;
    }
  }
  expire();
  return {remember,removeItems,forget,referencedFiles,list,change,expire,has:token=>entries.some(entry=>entry.token===token),get revision(){return revision;}};
}
module.exports={createRecycleBin};
