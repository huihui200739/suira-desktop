'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { randomBytes, scrypt } = require('node:crypto');
const { promisify } = require('node:util');
const { createInterface } = require('node:readline');
const { encryptText, decryptText } = require('./crypto-store');

const derive = async (pass,salt) => {
  if (typeof pass !== 'string' || pass.length<12) throw Error('请输入至少 12 位备份口令');
  return promisify(scrypt)(pass,salt,32,{N:65536,r:8,p:1,maxmem:128*1024*1024});
};

async function exportLibrary(store, destination, pass, external) {
  const salt=randomBytes(16);
  const key=await derive(pass,salt);
  const dir=path.dirname(destination);
  const scratch=path.join(dir,'.suira-'+randomBytes(16).toString('hex')+'.partial');
  const out=await fsp.open(scratch,'wx',0o600);
  let sequence=0, skipped=0, files=0;
  const send=async obj=>{
    const encrypted=encryptText(key,JSON.stringify(obj),'portable-v1:'+sequence++);
    await out.writeFile(JSON.stringify(encrypted)+'\n');
  };
  try {
    await out.writeFile('SUIRA1 '+salt.toString('hex')+'\n');
    const tables=['items','notes','tasks'];
    const records=tables.flatMap(table=>store.data[table].map(row=>({table,record:structuredClone({...row})})));
    const seen=new Map();
    async function attach(record,source) {
      let file=0;
      if (source && path.isAbsolute(source) && (external || store.managedImages?.owned(record))) {
        if (seen.has(source)) file=seen.get(source);
        else {
          const stat=await fsp.lstat(source).catch(()=>null);
          if (!stat?.isFile() || path.resolve(source)===path.resolve(destination)) skipped++;
          else {
            file=++files;
            seen.set(source,file);
            await send({type:'file',file,name:path.basename(source),size:stat.size});
            for await (const part of fs.createReadStream(source,{highWaterMark:256*1024})) {
              await send({type:'chunk',data:part.toString('base64')});
            }
            const after=await fsp.stat(source);
            if (after.size!==stat.size || after.mtimeMs!==stat.mtimeMs) throw Error('附件在备份期间发生变化');
          }
        }
      } else if (source) skipped++;
      return file;
    }
    for (const {table,record} of records) {
      const source=record.filePath || record.meta?.externalPath;
      const references=record.kind==='files' ? [...new Set([source,...(record.text||'').split(/\r?\n/)].filter(Boolean))] : [source];
      const parts=[];
      for (const name of references) {
        const ref=await attach(record,name);
        if (ref) parts.push(ref);
      }
      if (record.filePath) record.filePath='';
      if (record.meta?.externalPath) {
        record.meta={...record.meta};
        delete record.meta.externalPath;
      }
      if (table==='tasks') delete record.snapshot;
      await send({type:'record',table,record,parts,externalDoc:!!source && record.meta?.workspace==='markdown'});
    }
    await send({type:'end',files,skipped});
    await out.sync();
    await out.close();
    await fsp.copyFile(scratch,destination,fs.constants.COPYFILE_EXCL);
    return {files,skipped,count:records.length};
  } finally {
    key.fill(0);
    await out.close();
    await fsp.unlink(scratch).catch(()=>{});
  }
}

async function importLibrary(store, source, pass, root, restoreMissing) {
  const data={items:[],notes:[],tasks:[]};
  const ids=new Set();
  const existing=Object.fromEntries(Object.keys(data).map(table=>[table,new Set(store.data[table].map(row=>row.id))]));
  const files=new Map(), used=new Set();
  const input=fs.createReadStream(source);
  const lines=createInterface({input,crlfDelay:Infinity});
  let key,sequence=0,current,dir,end,committed=false;
  const finishFile=async()=>{
    if (!current) return;
    await current.handle.close();
    if (current.left!==0) throw Error('附件不完整');
    current=null;
  };
  try {
    for await (const line of lines) {
      if (!key) {
        if (!/^SUIRA1 [a-f0-9]{32}$/.test(line)) throw Error('备份格式不正确');
        key=await derive(pass,Buffer.from(line.slice(7),'hex'));
        continue;
      }
      if (end) throw Error('备份尾部异常');
      const part=JSON.parse(decryptText(key,JSON.parse(line),'portable-v1:'+sequence++));
      if (part.type==='chunk') {
        const bytes=Buffer.from(part.data,'base64');
        if (!current || bytes.length>current.left) throw Error('附件不完整');
        await current.handle.writeFile(bytes);
        current.left-=bytes.length;
        continue;
      }
      await finishFile();
      if (part.type==='file') {
        if (part.file!==files.size+1) throw Error('附件顺序错误');
        if (!dir) {
          await fsp.mkdir(root,{recursive:true});
          dir=await fsp.mkdtemp(path.join(root,'随序恢复-'));
        }
        const name=path.basename(part.name).replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').slice(-120);
        const target=path.join(dir,part.file+'-'+name);
        current={handle:await fsp.open(target,'wx',0o600),left:part.size};
        files.set(part.file,target);
      } else if (part.type==='record') {
        const {table,record,parts}=part;
        if (!Object.hasOwn(data,table) || !record?.id || ids.has(table+':'+record.id)) throw Error('记录重复或无效');
        ids.add(table+':'+record.id);
        if (existing[table].has(record.id)) continue;
        const restored=parts.map(number=>{
          if (!files.has(number)) throw Error('找不到附件');
          used.add(number);
          return files.get(number);
        });
        if (restored.length) {
          if (part.externalDoc) record.meta.externalPath=restored[0];
          else record.filePath=restored[0];
          if (record.kind==='files') record.text=restored.join('\n');
        }
        data[table].push(record);
      } else if (part.type==='end' && part.files===files.size) end=part;
      else throw Error('数据格式错误');
    }
    if (!end) throw Error('备份不完整');
    const count=await restoreMissing(store,data);
    committed=true;
    return {count,files:used.size,skipped:end.skipped};
  } finally {
    key?.fill(0);
    lines.close();
    input.destroy();
    await current?.handle.close();
    for (const [number,file] of files) if (!committed || !used.has(number)) await fsp.unlink(file).catch(()=>{});
    if (dir) await fsp.rmdir(dir).catch(()=>{});
  }
}

module.exports={exportLibrary,importLibrary};
