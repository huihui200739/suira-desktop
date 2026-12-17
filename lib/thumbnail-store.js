'use strict';

const {stat}=require('node:fs/promises');
const {encryptText,decryptText}=require('./crypto-store');

// A disposable derivative of the managed original. Never persist external previews.
function createThumbnailStore(store) {
  let statements, generation=0;
  function open() {
    if (statements) return statements;
    const db=store.db;
    db.exec(`CREATE TABLE IF NOT EXISTS image_previews (
      id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
      stamp TEXT NOT NULL, payload TEXT NOT NULL, created INTEGER NOT NULL
    )`);
    statements={
      get:db.prepare('SELECT payload FROM image_previews WHERE id=? AND stamp=?'),
      put:db.prepare('INSERT OR REPLACE INTO image_previews VALUES(?,?,?,?)'),
      prune:db.prepare('DELETE FROM image_previews WHERE rowid IN (SELECT rowid FROM image_previews ORDER BY created DESC,rowid DESC LIMIT -1 OFFSET 128)'),
      clear:db.prepare('DELETE FROM image_previews')
    };
    return statements;
  }
  async function load(item,decode) {
    const file=item.filePath;
    const epoch=generation;
    const key=store.db && store.managedImages?.owned(item) && store._key?.();
    if(!key) return decode(file);
    const info=await stat(file).catch(()=>null);
    if(!info?.isFile() || item.filePath!==file) return '';
    const stamp=[info.ino,info.mtimeMs,info.size].join('/');
    const aad='preview-v1:'+item.id+':'+stamp;
    try {
      const row=open().get.get(item.id,stamp);
      if(row) return decryptText(key,JSON.parse(row.payload),aad);
    } catch { /* Missing or unreadable cache is always rebuildable. */ }
    const value=await decode(file);
    if (value && value.length<=128*1024 && generation===epoch && item.filePath===file) {
      try {
        const cache=open();
        cache.put.run(item.id,stamp,JSON.stringify(encryptText(key,value,aad)),Date.now());
        cache.prune.run();
      } catch { /* A concurrent deletion or full disk must not break the preview. */ }
    }
    return value;
  }
  function clear() {
    generation++;
    if (store.db) open().clear.run();
  }
  return {load,clear};
}

module.exports={createThumbnailStore};
