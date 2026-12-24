import catalog from '../lib/offline-models.json' with {type:'json'};
import current from './public/installer.json' with {type:'json'};

// HTTP byte intervals are inclusive. Only one interval is accepted.
export function readRange(range,size) {
  if (!range) return {start:0,end:size-1};
  const match=/^bytes=(\d*)-(\d*)$/i.exec(range);
  if (!match || (!match[1] && !match[2])) return null;
  const start=match[1] ? Number(match[1]) : Math.max(0,size-Number(match[2]));
  const end=match[1] && match[2] ? Math.min(size-1,Number(match[2])) : size-1;
  return start<=end ? {start,end} : null;
}

// The asset binding receives a new request without cookies, authorization,
// query strings or hostnames supplied by a visitor.
async function getBlock(assets,index,start,end,file) {
  const {blocks,blockSize,bytes}=file;
  const offset=index*blockSize;
  const size=Math.min(blockSize,bytes-offset);
  const from=Math.max(0,start-offset), to=Math.min(end-offset,size-1);
  const partial=from>0 || to<size-1;
  const url=file===current ? 'https://suira.me/_installer/'+blocks[index]+'.bin'
    : 'https://suira.me/_voice/'+file.sha256+'-'+index+'.bin';
  const headers=partial ? {Range:'bytes='+from+'-'+to} : {};
  const response=await assets.fetch(new Request(url,{headers}));
  // The internal asset binding can omit Content-Length on streamed bodies.
  const length=response.headers.get('Content-Length');
  const matches=n=>length===null || Number(length)===n;
  if (response.status===200 && matches(size) && response.body) {
    if (!partial) return response.body;
    // Some asset backends ignore Range. Bound this read to one block.
    const data=await response.arrayBuffer();
    if (data.byteLength!==size) throw new Error('Unexpected block length');
    return new Response(data.slice(from,to+1)).body;
  }
  if (response.status===206 && matches(to-from+1) && response.body &&
      response.headers.get('Content-Range')==='bytes '+from+'-'+to+'/'+size) return response.body;
  await response.body?.cancel();
  throw new Error('Installer asset unavailable');
}

export async function localInstaller(request,assets,installer,bytes,range) {
  if (!assets || installer!==current.artifact || bytes!==current.bytes) return null;
  return streamFile(request,assets,current,range);
}

const speech = new Map(Object.entries(catalog.voice.files).map(([name,spec])=>{
  const {size,sha256}=catalog.voice.bundledFiles[name] || spec;
  return [sha256,{bytes:size,sha256,blockSize:8388608}];
}));
export async function voiceFile(request,assets,hash){
  const file=speech.get(hash);
  if(!file)return new Response(null,{status:404});
  if(!['GET','HEAD'].includes(request.method))return new Response(null,{status:405});
  const range=request.headers.get('Range');
  if(!readRange(range,file.bytes))return new Response(null,{status:416,headers:{'Content-Range':'bytes */'+file.bytes}});
  try{
    const result=await streamFile(request,assets,file,range);
    result.headers.set('Content-Type','application/octet-stream');
    result.headers.set('Cache-Control','public, max-age=31536000, immutable');
    result.headers.set('Accept-Ranges','bytes');
    return result;
  }catch{return new Response(null,{status:503});}
}

async function streamFile(request,assets,file,range){
  const {bytes,blockSize}=file;
  const etag='"'+file.sha256+'"';
  const ifRange=request.headers.get('If-Range');
  if (ifRange && ifRange!==etag) range=null;
  const {start,end}=readRange(range,bytes);
  const length=end-start+1;
  const headers=new Headers({'ETag':etag, 'Content-Length':String(length),'X-Suira-Source':'assets'});
  if (range) headers.set('Content-Range','bytes '+start+'-'+end+'/'+bytes);
  const init={status:range ? 206 : 200,headers};
  if (request.method==='HEAD') return new Response(null,init);
  const first=Math.floor(start/blockSize), last=Math.floor(end/blockSize);
  const body=await getBlock(assets,first,start,end,file);
  // Cloudflare derives Content-Length from this stream. Pipe one asset at a
  // time with backpressure, so even a full GET never buffers the full .exe.
  const stream=typeof FixedLengthStream==='function' ? new FixedLengthStream(length) : new TransformStream();
  async function send() {
    for (let i=first;i<=last;i++) {
      const part=i===first ? body : await getBlock(assets,i,start,end,file);
      await part.pipeTo(stream.writable,{preventClose:i!==last});
    }
  }
  send().catch(error=>stream.writable.abort(error)).catch(()=>{});
  return new Response(stream.readable,init);
}

export const downloadHost='download.suira.me';
export const latestFile=current.artifact;
const filling=new Set();

// Cache only an entire verified release. A separate, bounded pipeline avoids
// teeing a large response into a queue behind a slow or disconnected visitor.
export async function fromEdge(request,assets,name,bytes,range,ctx,cache=globalThis.caches?.default) {
  if (!cache || name!==current.artifact || bytes!==current.bytes || request.method!=='GET') return null;
  const url='https://'+downloadHost+'/'+name;
  const etag='"'+current.sha256+'"';
  if (request.headers.has('If-Range') && request.headers.get('If-Range')!==etag) return null;
  const probe=new Request(url,{headers:range?{Range:range}:{}});
  const hit=await cache.match(probe).catch(()=>null);
  if(hit) {
    const {start,end}=readRange(range,bytes);
    if(hit.status===(range?206:200) && hit.headers.get('ETag')===etag &&
       Number(hit.headers.get('Content-Length'))===end-start+1 &&
       (!range || hit.headers.get('Content-Range')==='bytes '+start+'-'+end+'/'+bytes))return hit;
    await hit.body?.cancel();
  }
  if (!range && ctx && !filling.has(url) && current.blocks.length<=22) {
    filling.add(url);
    ctx.waitUntil((async()=>{
      const src=await localInstaller(probe,assets,name,bytes,null);
      if(!src || src.status!==200)return;
      src.headers.set('Cache-Control','public, max-age=31536000, immutable');
      src.headers.set('Content-Type','application/octet-stream');
      src.headers.set('Accept-Ranges','bytes');
      await cache.put(new Request(url),src);
    })().catch(()=>{}).finally(()=>filling.delete(url)));
  }
  return null;
}
