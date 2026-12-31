'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {COPYFILE_EXCL} = require('node:fs').constants;

function normalizeSearch(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim();
}

function pageOf(records, options = {}) {
  const query = normalizeSearch(options.query);
  const terms = query.match(/"[^"]+"|“[^”]+”|\S+/g)?.map(term => term.replace(/^"(.+)"$|^“(.+)”$/,'$1$2'));
  const pinyin = new Set(Array.isArray(options.matches) ? options.matches.slice(0,500) : []);
  const filter = ['favorites','duplicates','captures'].includes(options.view) ? options.view : 'all';
  const rows = records.filter(item => !item.meta?.workspace);
  const byKind = { text: 0, image: 0, files: 0, link: 0 };
  for (const row of rows) if (Object.hasOwn(byKind, row.kind)) byKind[row.kind]++;
  if (options.countOnly === true) return { total: rows.length, byKind };
  const counts = new Map();
  const recognized = new Map();
  let hashed = 0;
  for (const row of rows) {
    if (query && row.kind==='text' && (row.meta?.derivedBy==='ocr.local' || row.source?.type==='ocr')) {
      const id = row.meta?.originItemId || row.parentIds?.[0];
      if (id && row.text) {
        if (!recognized.has(id)) recognized.set(id, []);
        recognized.get(id).push(row.text);
      }
    }
    if (row.kind !== 'image' || !row.meta?.hash) continue;
    hashed++;
    counts.set(row.meta.hash, (counts.get(row.meta.hash)||0)+1);
  }
  const uniqueImages = hashed === byKind.image ? counts.size : null;
  const exact = new Set();
  const matches = rows.filter(row => {
    if (Number.isFinite(options.from) && !(row.createdAt >= options.from)) return false;
    if (Number.isFinite(options.until) && !(row.createdAt < options.until)) return false;
    if (options.filter && options.filter!=='all' && row.kind!==options.filter) return false;
    if (filter==='favorites' && !row.pinned) return false;
    if (filter==='captures' && (row.kind!=='image' || row.source?.type!=='screenshot')) return false;
    if (filter==='duplicates' && (row.kind!=='image' || !(counts.get(row.meta?.hash)>1))) return false;
    if (!query) return true;
    const meta = row.meta || {};
    const fields = [row.title,row.customTitle,row.text,row.filePath,row.source?.appName,
      meta.ocrText,meta.qrText,meta.tags,meta.width && meta.height ? meta.width+'x'+meta.height : '',
      row.kind==='image' ? recognized.get(row.id) : null];
    if (row.kind==='link' && row.text?.includes('%')) {
      try { fields.push(decodeURIComponent(row.text)); } catch { /* Keep the original URL. */ }
    }
    const haystack = fields.flat().filter(v=>typeof v==='string' && v).map(normalizeSearch).join('\n');
    if (haystack.includes(query)) { exact.add(row); return true; }
    return pinyin.has(row.id) || terms.every(term=>haystack.includes(term));
  });
  // Group after filtering, so an earlier copy can still be found by date or title.
  const representatives = new Map();
  const results = [];
  for (const row of matches) {
    const hash = row.kind==='image' && row.meta?.hash;
    // History represents individual capture events, even when their pixels match.
    if (filter==='captures' || filter==='duplicates' || !hash || counts.get(hash)===1) { results.push(row); continue; }
    const prior = representatives.get(hash);
    if (!prior || (Boolean(row.pinned)!==Boolean(prior.pinned) ? row.pinned : row.createdAt>prior.createdAt)) {
      representatives.set(hash,row);
    }
  }
  for (const row of representatives.values()) results.push(row);
  results.sort((a,b)=>(query && (Number(exact.has(b))-Number(exact.has(a)))) || b.createdAt-a.createdAt);
  const size=60;
  const pages=Math.max(1,Math.ceil(results.length/size));
  const page=Math.max(0,Math.min(pages-1,Math.floor(Number(options.page)||0)));
  return {page,pages,byKind,uniqueImages,total:rows.length,count:results.length,items:results.slice(page*size,page*size+size)};
}

async function exportRows(rows, root) {
  const dir=await fs.mkdtemp(path.join(root,'随序素材-'));
  let count=0;
  for (const [index,row] of rows.entries()) {
    const name=String(row.customTitle||row.title||'素材').replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').slice(0,70);
    const base=path.join(dir,String(index+1).padStart(3,'0')+'-'+name);
    try {
      if (row.kind==='image') {
        const ext=path.extname(row.filePath).toLowerCase();
        if (!/^\.(png|jpe?g|webp|gif|bmp|avif|ico)$/.test(ext) || !(await fs.lstat(row.filePath)).isFile()) continue;
        await fs.copyFile(row.filePath,base+ext,COPYFILE_EXCL);
      } else {
        const text=row.text || row.filePath;
        if (!text) continue;
        await fs.writeFile(base+'.txt',text,{flag:'wx'});
      }
      count++;
    } catch { /* Unavailable originals are counted separately. */ }
  }
  if (!count) await fs.rmdir(dir).catch(()=>{});
  return {ok:count>0,count,failed:rows.length-count,dir:count?dir:'',error:count?'':'没有可导出的素材'};
}

function registerCollection({handle,store,dialog,broadcast,senderWindow,enrich}) {
  handle('content:page',(_event,options)=>{
    const result=pageOf(store.data.items,options||{});
    if (result.items) enrich(result.items,{thumbnailLimit:12});
    return result;
  });
  let exporting=false;
  let removing=false;
  handle('content:batch',async(event,{ids,action}={})=>{
    if (!Array.isArray(ids) || !ids.length || ids.length>300) return {ok:false,error:'请选择 1 至 300 项素材'};
    const wanted=new Set(ids);
    const rows=store.data.items.filter(row=>wanted.has(row.id) && !row.meta?.workspace);
    if (rows.length!==wanted.size) return {ok:false,error:'部分素材已移除，请重新选择'};
    if (action==='remove') {
      if (removing || !store.recycle?.removeItems) return {ok:false,error:'暂时无法移入回收站'};
      removing=true;
      try {
        const favorites=rows.filter(row=>row.pinned).length;
        const tasks=store.data.tasks.filter(task=>task.itemIds.some(id=>wanted.has(id))).length;
        const result=await dialog.showMessageBox(senderWindow(event),{
          type:'warning',buttons:['取消','移入回收站'],cancelId:0,defaultId:0,
          message:'确定删除选中的 '+rows.length+' 项素材吗？',
          detail:[favorites?'包括 '+favorites+' 项收藏。':'',tasks?'将从 '+tasks+' 个任务中移除关联。':'',
            '仅删除选中的记录，外部原文件不受影响。可在设置的回收站中整批恢复。'].join('')
        });
        if (result.response!==1) return {canceled:true};
        if (rows.some(row=>store.getItem(row.id)!==row || row.meta?.workspace)) {
          return {ok:false,error:'素材已变更，请重新选择'};
        }
        await store.recycle.removeItems(rows);
        broadcast('content:changed',{});
        broadcast('tasks:changed',{});
        return {ok:true,count:rows.length};
      } catch { return {ok:false,error:'删除失败，请刷新素材库后重试'}; }
      finally { removing=false; }
    }
    if (action==='favorite' || action==='unfavorite') {
      const old=rows.map(row=>row.pinned);
      for (const row of rows) row.pinned=action==='favorite';
      try { await store.save(); }
      catch { rows.forEach((row,i)=>row.pinned=old[i]); return {ok:false,error:'收藏保存失败'}; }
      broadcast('content:changed',{});
      return {ok:true,count:rows.length};
    }
    if (action!=='export' || exporting) return {ok:false,error:'当前无法导出，请稍后重试'};
    exporting=true;
    try {
      const result=await dialog.showOpenDialog(senderWindow(event),{title:'导出图片原件与文字（文件条目仅导出路径）',properties:['openDirectory','createDirectory']});
      if (result.canceled || !result.filePaths?.length) return {canceled:true};
      return await exportRows(rows,result.filePaths[0]);
    } catch {return {ok:false,error:'导出失败，请检查写入权限和磁盘空间'};}
    finally {exporting=false;}
  });
}

module.exports={pageOf,exportRows,registerCollection};
