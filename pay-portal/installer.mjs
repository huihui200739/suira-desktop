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
async function getBlock(assets,index,start,end) {
  const {blocks,blockSize,bytes}=current;
  const offset=index*blockSize;
  const size=Math.min(blockSize,bytes-offset);
  const from=Math.max(0,start-offset), to=Math.min(end-offset,size-1);
  const partial=from>0 || to<size-1;
  const url='https://suira.me/_installer/'+blocks[index]+'.bin';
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
  const etag='"'+current.sha256+'"';
  const ifRange=request.headers.get('If-Range');
  if (ifRange && ifRange!==etag) range=null;
  const {start,end}=readRange(range,bytes);
  const length=end-start+1;
  const headers=new Headers({'ETag':etag, 'Content-Length':String(length),'X-Suira-Source':'assets'});
  if (range) headers.set('Content-Range','bytes '+start+'-'+end+'/'+bytes);
  const init={status:range ? 206 : 200,headers};
  if (request.method==='HEAD') return new Response(null,init);
  const first=Math.floor(start/current.blockSize), last=Math.floor(end/current.blockSize);
  const body=await getBlock(assets,first,start,end);
  // Cloudflare derives Content-Length from this stream. Pipe one asset at a
  // time with backpressure, so even a full GET never buffers the full .exe.
  const stream=typeof FixedLengthStream==='function' ? new FixedLengthStream(length) : new TransformStream();
  async function send() {
    for (let i=first;i<=last;i++) {
      const part=i===first ? body : await getBlock(assets,i,start,end);
      await part.pipeTo(stream.writable,{preventClose:i!==last});
    }
  }
  send().catch(error=>stream.writable.abort(error)).catch(()=>{});
  return new Response(stream.readable,init);
}
