'use strict';
const assert = require('node:assert/strict');
const { setTimeout: wait } = require('node:timers/promises');
const { buffer } = require('node:stream/consumers');
const { InstallerRoutes, releaseRoutes, routedRequest } = require('../lib/update-routes');
const { TransferMeter, UpdateController } = require('../lib/update-controller');
const { EventEmitter } = require('node:events');

const size = 1024 * 1024, sample = 128 * 1024;
const info = { version:'1.2.3', files:[{url:'Suira-1.2.3-x64.exe', size, sha512:'digest'}] };
const release = releaseRoutes(info);
const [first, second, third, github] = release.urls;
const data = Buffer.alloc(size, '0123456789abcdef');
data.write('MZ');
function partial(start, end, body = data.subarray(start, end+1)) {
  return new Response(body, {status:206,headers:{
    'content-length':String(end-start+1), 'content-range':'bytes '+start+'-'+end+'/'+size
  }});
}

(async () => {
  assert.equal(releaseRoutes({...info,version:'../test'}),null);
  assert.equal(releaseRoutes({...info,files:[{...info.files[0],sha512:''}]}),null);
  const states=[], signal=new AbortController().signal;
  const selection = new InstallerRoutes(release, async (url, options) => {
    assert.equal(options.headers.Range,'bytes=0-131071');
    assert.equal(options.credentials,'omit');
    if(url===github)throw Error('blocked');
    if(url.startsWith(third))return new Response(data);
    const response=partial(0,sample-1);
    const get=response.arrayBuffer.bind(response);
    response.arrayBuffer=async()=>{ await wait(url.startsWith(first)?55:5);return get(); };
    return response;
  },s=>states.push(s),signal);
  await selection.measure();
  assert.deepEqual(selection.routes.map(r=>r.url),[second,first]);
  assert.equal(states.at(-1).host,'suira.me');
  const base={protocol:'https:',hostname:'github.com',path:new URL(github).pathname};
  assert.equal(routedRequest(selection,{...base,path:base.path+'.blockmap'}),null);
  assert.equal(routedRequest(selection,{...base,path:'/different.exe'}),null);
  assert.equal(routedRequest(selection,{...base,headers:{range:'bytes=0-1,3-4'}}),null);
  const ranges=[];
  selection.fetch=async(url,opts)=>{
    ranges.push(opts.headers.Range);
    if(url===second)return partial(9,899,data.subarray(9,365));
    assert.equal(url,first);
    return partial(365,899);
  };
  const body=await new Promise((resolve,reject)=>{
    const req=routedRequest(selection,{...base,headers:{range:'bytes=9-899'}},res=>{
      assert.equal(res.statusCode,206);
      buffer(res).then(resolve,reject);
    });
    req.end();
  });
  assert.deepEqual(body,data.subarray(9,900));
  assert.deepEqual(ranges,['bytes=9-899','bytes=365-899']);
  assert.equal(states.at(-1).switched,true);

  let now=0;
  const slow = new InstallerRoutes(release,async(url,opts)=>{
    if(url===first)return partial(0,999,new ReadableStream({
      pull(controller){ now+=6500;controller.enqueue(data.subarray(0,20));controller.close(); }
    }));
    assert.equal(opts.headers.Range,'bytes=20-999');
    return partial(20,999);
  },()=>{},signal,()=>now);
  slow.routes=[{url:first},{url:second,rate:1e6}];
  assert.deepEqual(await buffer(slow.bytes(0,999)),data.subarray(0,1000));
  assert.equal(slow.host,'suira.me');
  const bad=new InstallerRoutes(release,async()=>partial(1,sample),()=>{},signal);
  await bad.measure();
  assert.equal(bad.routes.length,0);
  assert.equal(routedRequest(bad,base),null);
  assert.equal(bad.host,'github.com');
  const meter = new TransferMeter();
  meter.read(0,0,0);
  assert.deepEqual(meter.read(200,1000,1000),{total:1000,transferred:200,bytesPerSecond:200,remainingSeconds:4});
  assert.equal(meter.read(200,1000,5500).remainingSeconds,null);
  assert.equal(meter.read(25,2000,6000).bytesPerSecond,0);

  const engine=new EventEmitter();
  const c=new UpdateController({version:'1.2.2',supported:()=>true,factory:()=>engine});
  engine.checkForUpdates=()=>engine.emit('update-available',info);
  engine.downloadUpdate=()=>{
    engine.emit('installer-route',{testing:true});
    assert.equal(c.snapshot().testing,true);
    engine.emit('installer-route',{testing:false,host:'suira.me',mode:'delta'});
    engine.emit('download-progress',{total:1000,transferred:600,percent:60});
    engine.emit('installer-route',{host:'github.com',switched:true});
    assert.equal(c.snapshot().percent,60);
    engine.emit('installer-route',{mode:'full'});
    assert.equal(c.snapshot().total,0);
    assert.equal(c.snapshot().percent,0);
    engine.emit('update-downloaded',info);
  };
  await c.check();await c.download();
  assert.equal(c.tick,null);
  assert.equal(c.snapshot().phase,'ready');
  assert.equal(c.snapshot().host,'');
  console.log('PASS installer throughput selection, precise range failover, slow route, native fallback, speed and ETA');
})().catch(error=>{console.error(error);process.exitCode=1;});
