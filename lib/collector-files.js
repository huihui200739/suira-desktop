'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const source = path.join(__dirname, 'collector-extension');
const manifest = require('./collector-extension/manifest.json');
const files = ['suira.png', ...Object.values(manifest.icons), 'popup.html', 'popup.js', 'popup.css',
  'menu.js', 'client.js', 'extract.js', 'x.js', 'manifest.json'];

async function inspect(file) {
  try { return await fs.lstat(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

// Only update the fixed unpacked installation. The browser derives its ID
// from this path. Never replace the directory, pairing grant or user files.
async function syncCollectorFiles(directory, manual = false) {
  const folder = await inspect(directory);
  if (!folder) {
    if (!manual) return;
    await fs.mkdir(directory, {recursive:true});
  } else if (!folder.isDirectory() || folder.isSymbolicLink()) throw Error('扩展目录不可用');
  const target = path.join(directory, 'manifest.json');
  const existing = await inspect(target);
  if (!existing && !manual) return;
  if (existing) {
    if (!existing.isFile()) throw Error('扩展清单不可用');
    const old = JSON.parse(await fs.readFile(target,'utf8'));
    if (old.name !== manifest.name || old.background?.service_worker !== 'menu.js' ||
        !/^\d+\.\d+\.\d+$/.test(old.version)) throw Error('请检查随序扩展目录');
    const previous = old.version.split('.').map(Number);
    const diff = manifest.version.split('.').map((n,i)=>Number(n)-previous[i]).find(n=>n);
    if (diff < 0 || (!diff && !manual)) return old.version;
  }
  // Stage every changed file before replacing anything. The extension reads
  // the manifest as its commit marker, so an interrupted update is retried.
  const staged = [];
  try {
    for (const name of files) {
      const to = path.join(directory,name);
      const from = name === 'suira.png' ? path.join(__dirname,'../assets/suira-icon-runtime.png') : path.join(source,name);
      const data = await fs.readFile(from);
      const stat = await inspect(to);
      if (stat && !stat.isFile()) throw Error('扩展文件不可用');
      const original = stat && await fs.readFile(to);
      if (original?.equals(data)) continue;
      const temp = to + '.' + randomUUID() + '.tmp';
      staged.push({temp,to,original});
      await fs.writeFile(temp,data,{flag:'wx'});
    }
    for (const entry of staged) {
      await fs.rename(entry.temp,entry.to);
      entry.committed = true;
    }
  } catch (error) {
    for (const {temp,to,original,committed} of staged.reverse()) {
      if (!committed) continue;
      if (original) await fs.writeFile(temp,original,{flag:'wx'}).then(()=>fs.rename(temp,to)).catch(()=>{});
      else await fs.unlink(to).catch(()=>{});
    }
    throw error;
  } finally {
    await Promise.all(staged.map(({temp})=>fs.unlink(temp).catch(()=>{})));
  }
  return manifest.version;
}
module.exports = {syncCollectorFiles};
