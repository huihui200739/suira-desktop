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

// Exercise the production hostname guard, including a reset after the headers.
const {runInNewContext}=await import('node:vm');
const script=await readFile(new URL('./public/navigation.js',import.meta.url),'utf8');
const third='https://www.suira.me/download/'+artifact;
async function route(main,edge,expected,other='reset',slow=false) {
  const latest={pathname:'/download/'+artifact,href:'/download/'+artifact};
  const pinned={...latest};
  const historical={href:base+'/Suira-0.1.0-x64.exe'};
  const calls=[];
  const document={querySelectorAll:()=>[latest,pinned],getElementById:()=>null};
  const deadlines=new Map();
  const clock={timeout(ms){const c=new AbortController();deadlines.set(ms,c);return c.signal;}};
  runInNewContext(script,{document,location:{hostname:'suira.me'},window:{AbortSignal},AbortSignal:clock,AbortController,
    performance,fetch:async (url,options)=>{
      calls.push([url,options.headers.Range,options.credentials]);
      const result=url===third?other:url.startsWith(base)?edge:main;
      if(result==='reset') throw Error('ECONNRESET');
      const data=new Uint8Array(49152);
      if(result!=='invalid')data.set([77,90]);
      if(result==='broken')return {status:206,headers:new Headers({'Content-Range':'bytes 0-49151/'+bytes,
        'Content-Length':'49152'}),arrayBuffer:async()=>{throw Error('Interrupted')}};
      const response=new Response(data,{status:206,headers:{'Content-Range':'bytes 0-49151/'+bytes,'Content-Length':'49152','X-Suira-Route':result}});
      if(slow && url===base+'/'+artifact)response.arrayBuffer=async()=>{
        deadlines.get(3500).abort();
        if(slow==='expired')deadlines.get(7000).abort();
        options.signal.throwIfAborted();
        return data.buffer;
      };
      return response;
    }});
  assert.equal(latest.href,'/download/'+artifact);
  await new Promise(resolve=>setImmediate(resolve));
  const urls=['/download/'+artifact,base+'/'+artifact];
  if([main,edge].includes('LAX'))urls.push(third);
  assert.deepEqual(calls, urls.map(u=>[u,'bytes=0-49151','omit']));
  assert.equal(latest.href,expected);
  assert.equal(pinned.href,expected);
  assert.equal(historical.href,base+'/Suira-0.1.0-x64.exe');
}
await route('ok','ok',base+'/'+artifact);
await route('ok','reset','/download/'+artifact);
await route('reset','ok',base+'/'+artifact);
await route('ok','broken','/download/'+artifact);
await route('invalid','broken','/download-fast.html#start');
await route('HKG','LAX','/download/'+artifact);
await route('LAX','HKG',base+'/'+artifact);
await route('LAX','LAX',third,'HKG');
await route('ok','LAX','/download/'+artifact);
await route('LAX','reset','/download/'+artifact);
await route('ok','HKG',base+'/'+artifact,'reset',true);
await route('ok','HKG','/download/'+artifact,'reset','expired');
await route('ok','ok','/download/'+artifact,'reset',true);
for(const country of ['CN','JP']){
  const req=new Request(base+'/'+artifact,{headers:{Range:'bytes=0-49151'}});
  Object.defineProperty(req,'cf',{value:{country,colo:'HKG'}});
  const sample=await worker.fetch(req,{ASSETS:{fetch:asset}});
  assert.equal(sample.headers.get('X-Suira-Route'),country==='CN'?'HKG':null);
  assert.equal(sample.headers.get('Cache-Control'),'private, no-store');
  await sample.arrayBuffer();
}
console.log('PASS installer routing before probe, verified ranges, resets, interrupted bodies and both routes unavailable');
