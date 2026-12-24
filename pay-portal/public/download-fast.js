'use strict';
const el=id=>document.getElementById(id);
const button=el('action');
const message=text=>{ el('status').textContent=text; };
const mb=n=>(n/1048576).toFixed(1)+' MB';
const hash=async data=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),
  n=>n.toString(16).padStart(2,'0')).join('').toUpperCase();
const cacheName='suira-installer-v1';
const pathFor=id=>'/_installer/'+id+'.bin';
let info,cache,active,saveLink;
let loaded=0,received=0;
const parts=[];

function progress() {
  el('bar').value=loaded/info.bytes;
  el('amount').textContent=Math.floor(100*loaded/info.bytes)+'% · '+mb(loaded)+' / '+mb(info.bytes);
}

async function fetchPart(index,size,signal,report) {
  const id=info.blocks[index];
  const key=pathFor(id);
  try {
    const stored=await cache?.match(key);
    if (stored) {
      const data=await stored.arrayBuffer();
      if (data.byteLength===size && await hash(data)===id) return new Blob([data]);
      await cache.delete(key);
    }
  } catch { /* Private browsing or storage limits can disable caching. */ }

  for (let attempt=0;attempt<4;attempt++) {
    signal.throwIfAborted();
    const controller=new AbortController();
    const abort=()=>controller.abort();
    signal.addEventListener('abort',abort,{once:true});
    let timer;
    const reset=()=>{
      clearTimeout(timer);
      timer=setTimeout(abort,20000);
    };
    try {
      reset();
      // If the main site's transfer stalls, retry that block on the separate
      // host. Keep the final retry on the main site even if the host is down.
      const alternate=attempt===2 && ['suira.me','www.suira.me'].includes(location.hostname);
      const ranged=alternate || (index===0 ? attempt===0 : attempt>=2);
      const start=index*info.blockSize, end=start+size-1;
      const url=alternate ? 'https://download.suira.me/'+info.artifact : ranged ? '/download/'+info.artifact : key;
      const response=await fetch(url,{
        signal:controller.signal,cache:'no-store',credentials:'omit',redirect:'error',
        headers:ranged ? {Range:'bytes='+start+'-'+end} : {}
      });
      if (ranged ? response.status!==206 || response.headers.get('Content-Range')!=='bytes '+start+'-'+end+'/'+info.bytes
                 : response.status!==200) throw Error('Invalid range');
      const data=new Uint8Array(size);
      const reader=response.body.getReader();
      let offset=0;
      while (true) {
        const {value,done}=await reader.read();
        if (done) break;
        reset();
        data.set(value,offset);
        received+=value.length;
        offset+=value.length;
        report(offset);
      }
      clearTimeout(timer);
      if (offset!==size || await hash(data)!==id) throw Error('Invalid block');
      const blob=new Blob([data]);
      try { await cache?.put(key,new Response(blob)); } catch { /* Still resumable in this tab. */ }
      return blob;
    } catch (error) {
      abort();
      report(0);
      signal.throwIfAborted();
      if (attempt===3) throw error;
      message('部分分段未完成，正在自动重试…');
      await new Promise(resolve=>setTimeout(resolve,400*(attempt+1)));
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort',abort);
    }
  }
}

async function download() {
  active=new AbortController();
  const {signal}=active;
  button.textContent='暂停';
  message('正在下载并校验分段…');
  let next=0;
  loaded=parts.reduce((sum,p)=>sum+p.size,0);
  let last=received, time=performance.now();
  const tick=setInterval(()=>{
    const now=performance.now();
    el('speed').textContent=mb((received-last)*1000/(now-time))+'/s';
    last=received;
    time=now;
    progress();
  },500);
  const job=async()=>{
    while (next<info.blocks.length) {
      signal.throwIfAborted();
      const index=next++;
      if (parts[index]) continue;
      const size=Math.min(info.blockSize,info.bytes-index*info.blockSize);
      let partial=0;
      const report=n=>{ loaded+=n-partial; partial=n; };
      parts[index]=await fetchPart(index,size,signal,report);
      report(size);
    }
  };
  const jobs=Array.from({length:4},job);
  try {
    await Promise.all(jobs);
    signal.throwIfAborted();
    button.disabled=true;
    message('正在校验完整安装包…');
    progress();
    const file=new Blob(parts,{type:'application/octet-stream'});
    if (file.size!==info.bytes || await hash(await file.arrayBuffer())!==info.sha256) throw Error('Checksum');
    saveLink=document.createElement('a');
    saveLink.download=info.artifact;
    saveLink.href=URL.createObjectURL(file);
    button.textContent='重新保存安装包';
    message('校验通过。如果浏览器没有开始保存，请点击下方按钮。');
    saveLink.click();
    parts.length=0;
    if (cache) caches.delete(cacheName).catch(()=>{});
  } catch {
    const paused=signal.aborted;
    active.abort();
    await Promise.allSettled(jobs);
    loaded=parts.reduce((sum,p)=>sum+p.size,0);
    button.textContent='继续下载';
    message(paused ? '已暂停，已校验的分段会保留。' : '下载或校验未完成。请检查网络后继续，或使用普通下载。');
  } finally {
    clearInterval(tick);
    progress();
    el('speed').textContent='';
    button.disabled=false;
    active=null;
  }
}

button.onclick=()=>{
  if (saveLink) return saveLink.click();
  if (active) { button.disabled=true; active.abort(); return; }
  if (!info) return location.reload();
  download();
};

async function init() {
  const response=await fetch('/installer.json',{cache:'no-store',signal:AbortSignal.timeout(15000)});
  const m=await response.json();
  if (!response.ok || !/^Suira-\d+\.\d+\.\d+-x64\.exe$/.test(m.artifact) ||
      !Number.isSafeInteger(m.bytes) || m.bytes<=0 || !Number.isSafeInteger(m.blockSize) ||
      m.blockSize<=0 || m.blocks.length!==Math.ceil(m.bytes/m.blockSize) ||
      ![m.sha256,...m.blocks].every(id=>/^[A-F0-9]{64}$/.test(id))) throw Error('Bad manifest');
  el('normal').href='/download/'+m.artifact;
  el('normal').textContent='普通下载';
  el('version').textContent='Windows 11 x64 · v'+m.version+' · '+mb(m.bytes);
  el('hash').textContent=m.sha256;
  el('hash').parentElement.hidden=false;
  if (!crypto.subtle) throw Error('No Web Crypto');
  info=m;
  try {
    cache=await caches.open(cacheName);
    const keep=new Set(m.blocks.map(pathFor));
    for (const key of await cache.keys()) if (!keep.has(new URL(key.url).pathname)) await cache.delete(key);
  } catch { /* Cache storage is optional. */ }
  progress();
  message('准备就绪，可自动重试中断的分段。');
  button.disabled=false;
  if (location.hash==='#start') download();
}
init().catch(()=>{
  message('无法加载下载信息，请刷新或使用官网普通下载。');
  button.textContent='重新加载';
  button.disabled=false;
});
