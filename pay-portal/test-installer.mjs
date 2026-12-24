import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import worker from './worker.js';
import current from './public/installer.json' with {type:'json'};
import {readRange} from './installer.mjs';

const {artifact,bytes,blockSize,blocks,sha256}=current;
const manifest=JSON.parse(await readFile(new URL('../docs/release-'+current.version+'.json',import.meta.url)));
assert.equal(manifest.sha256,sha256);
assert.equal(manifest.artifact,artifact);
assert.equal(manifest.bytes,bytes);
const root='https://suira.me/download/'+artifact;
const asset=async request=>{
  const url=new URL(request.url);
  const key=url.pathname.split('/').pop();
  assert.equal(url.origin,'https://suira.me');
  assert.equal(url.search,'');
  assert.ok(!request.headers.has('cookie') && !request.headers.has('authorization'));
  const i=blocks.indexOf(key.slice(0,-4));
  assert.ok(i>=0);
  const data=Buffer.alloc(Math.min(blockSize,bytes-i*blockSize),i);
  return new Response(data,{headers:{'Content-Length':String(data.length)}});
};
const call=(range,method='GET',fetch=asset)=>worker.fetch(new Request(root+'?from=probe',{
  method,headers:{...(range ? {Range:range}:{}),Cookie:'private',Authorization:'private'}
}),{ASSETS:{fetch}});
const realFetch=global.fetch;
global.fetch=async()=>{throw Error('unexpected upstream')};
try {
  const head=await call('','HEAD');
  assert.equal(head.body,null);
  assert.equal(head.headers.get('content-length'),String(bytes));
  for(const range of ['bytes=-0','bytes=10-1','bytes=-','bytes='+bytes+'-','bytes=0-1,2-3']){
    const r=await call(range);
    assert.equal(r.status,416);
    assert.equal(r.headers.get('content-range'),'bytes */'+bytes);
  }
  for(const range of ['bytes=0-15','bytes=-8','bytes='+(bytes-7)+'-','bytes='+(blockSize-7)+'-'+(blockSize+12)]){
    const r=await call(range);
    const {start,end}=readRange(range,bytes);
    assert.equal(r.status,206);
    assert.equal(r.headers.get('content-range'),'bytes '+start+'-'+end+'/'+bytes);
    const data=Buffer.from(await r.arrayBuffer());
    assert.equal(data.length,end-start+1);
    assert.ok(data.every((b,i)=>b===Math.floor((start+i)/blockSize)));
  }
  const streamed=await call('bytes=0-15','GET',async req=>new Response((await asset(req)).body));
  assert.equal(streamed.headers.get('X-Suira-Source'),'assets');
  assert.equal((await streamed.arrayBuffer()).byteLength,16);
  const missing=await call('bytes=0-1','GET',async()=>new Response('Not found',{status:404}));
  assert.equal(missing.status,502);
  if(process.argv.includes('--assets')){
    const response=await call(null,'GET',async req=>{
      const data=await readFile(new URL('./public'+new URL(req.url).pathname,import.meta.url));
      return new Response(data,{headers:{'Content-Length':String(data.length)}});
    });
    assert.equal(response.status,200);
    const hash=createHash('sha256');
    for await(const chunk of response.body) hash.update(chunk);
    assert.equal(hash.digest('hex').toUpperCase(),sha256);
    console.log('PASS full streamed installer hash',sha256);
  }
} finally {global.fetch=realFetch;}
console.log('PASS first-party installer, HEAD, ranges, invalid ranges, header isolation, missing asset');

const base='https://download.suira.me';
const direct=(path,options={})=>worker.fetch(new Request(base+path, options),{ASSETS:{fetch:asset}});
const stable=await direct('/Suira-Setup.exe?test=1');
assert.equal(stable.status,307);
assert.equal(stable.headers.get('location'),base+'/'+artifact);
assert.equal(stable.headers.get('cache-control'),'no-store');
assert.equal((await direct('/api/health')).status,404);
assert.equal((await direct('/voice/unknown')).status,404);
assert.equal((await direct('/'+artifact,{method:'POST'})).status,405);
const head=await direct('/'+artifact,{method:'HEAD'});
assert.equal(head.headers.get('content-length'),String(bytes));
assert.match(head.headers.get('cache-control'),/31536000/);
const oldCache=globalThis.caches;
try {
  const data=new Uint8Array(16);
  let lookup;
  globalThis.caches={default:{match:async request=>{
    lookup=request.url;
    assert.equal(request.headers.get('Range'),'bytes=0-15');
    assert.ok(!request.headers.has('Cookie'));
    return new Response(data,{status:206,headers:{
      ETag:'"'+sha256+'"','Content-Length':'16','Content-Range':'bytes 0-15/'+bytes
    }});
  }}};
  const hit=await direct('/'+artifact+'?ignore=1',{headers:{Range:'bytes=0-15',Cookie:'private'}});
  assert.equal(lookup,base+'/'+artifact);
  assert.equal(hit.status,206);
  assert.equal(hit.headers.get('access-control-allow-origin'),'*');
  assert.equal(hit.headers.get('access-control-expose-headers'),'Content-Range');
  assert.equal(hit.headers.get('x-suira-source'),'cache');
  assert.equal((await hit.arrayBuffer()).byteLength,16);
} finally { globalThis.caches=oldCache; }
console.log('PASS dedicated domain, stable link, cache hit, request isolation');

// Use a virtual clock to separate connection latency from data transfer.
const {runInNewContext}=await import('node:vm');
const script=await readFile(new URL('./public/navigation.js',import.meta.url),'utf8');
const urls=['/download/'+artifact,base+'/'+artifact,'https://www.suira.me/download/'+artifact];
const fallback='/download-fast.html#start';
const size=262144;
const sampleRange='bytes=0-'+(size-1);
const tick=()=>new Promise(resolve=>setImmediate(resolve));
async function route(timings,expected,{early=false,refresh=false}={}) {
  const handlers={},assigned=[],calls=[],jobs=[],status={};
  let now=0;
  const latest={pathname:urls[0],href:urls[0],addEventListener:(name,cb)=>{handlers[name]=cb;},
    setAttribute(){},removeAttribute(){}};
  const pinned={...latest};
  const document={querySelectorAll:s=>s==='a[data-auto-download]'?[latest,pinned]:[],
    getElementById:id=>id==='download-route'?status:null};
  const location={hostname:'suira.me',href:'https://suira.me/',assign:u=>assigned.push(u)};
  const clock={timeout(ms){
    assert.equal(ms,6000);
    const controller=new AbortController();
    jobs.push([now+ms,()=>controller.abort()]);
    return controller.signal;
  }};
  const later=(ms,fn)=>new Promise(resolve=>jobs.push([now+ms,()=>resolve(fn())]));
  runInNewContext(script,{document,location,URL,window:{AbortSignal},AbortSignal:clock,
    performance:{now:()=>now},fetch:async (url,options)=>{
      const i=urls.findIndex(u=>url===u+'?probe=1');
      calls.push([url,options.headers.Range,options.credentials,options.cache]);
      const [setup,body,error]=timings[i];
      if(error==='reset')throw Error('reset');
      const data=new Uint8Array(error==='short'?16:size);
      if(error!=='invalid')data.set([77,90]);
      return later(setup,()=>({
        status:error==='status'?200:206,
        headers:new Headers({'Content-Range':'bytes 0-262143/'+bytes,'Content-Length':String(size)}),
        arrayBuffer:async()=>{
          if(error==='broken')throw Error('interrupted');
          return later(body,()=>data.buffer);
        }
      }));
    }});
  assert.equal(latest.href,urls[0]);
  const click=()=>handlers.click({button:0,preventDefault(){}});
  if(early){click();click();assert.deepEqual(assigned,[]);}
  async function drain(){
    while(jobs.length){
      jobs.sort((a,b)=>a[0]-b[0]);
      const [t,job]=jobs.shift();
      now=t;job();await tick();
    }
  }
  await drain();
  assert.deepEqual(calls,urls.map(u=>[u+'?probe=1',sampleRange,'omit','no-store']));
  assert.equal(latest.href,expected);
  assert.equal(pinned.href,expected);
  assert.deepEqual(assigned,early?[expected]:[]);
  handlers.focus();
  assert.equal(calls.length,3);
  if(refresh){
    now+=121000;
    timings[0]=[10,1];
    handlers.pointerenter();
    await drain();
    assert.equal(calls.length,6);
    assert.equal(latest.href,urls[0]);
  }
}
await route([[20,400],[50,200],[800,80]],urls[2],{early:true,refresh:true});
await route([[800,50],[10,120],[5,110]],urls[0]);
await route([[30,100],[20,100],[40,200]],urls[1]);
await route([[1,1,'short'],[30,80],[0,1,'reset']],urls[1]);
await route([[1,1,'invalid'],[1,1,'status'],[0,50]],urls[2]);
await route([[5500,550],[1,2,'broken'],[0,0,'reset']],fallback,{early:true});
for(const url of [base+'/'+artifact,root,'https://www.suira.me/download/'+artifact]){
  const req=new Request(url+'?probe=1',{headers:{Range:sampleRange}});
  const sample=await worker.fetch(req,{ASSETS:{fetch:asset}});
  assert.equal(sample.status,206);
  assert.equal(sample.headers.get('access-control-allow-origin'),'*');
  assert.equal(sample.headers.get('access-control-expose-headers'),'Content-Range');
  assert.equal(sample.headers.get('Cache-Control'),'private, no-store');
  assert.equal((await sample.arrayBuffer()).byteLength,size);
}
console.log('PASS fastest throughput across three hosts, latency ties, repeat clicks, refresh and failed transfers');
