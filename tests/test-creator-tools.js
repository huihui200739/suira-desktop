'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');

test('voice activation ignores steady low audio and isolated peaks, catches loops before paste',()=>{
  const gate=require('../src/speech-gate')();
  for (let i=0;i<500;i++) assert.equal(gate(i%50===0?.04:.004,20).detected,false);
  for (let i=0;i<8;i++) gate(.028,20);
  assert.equal(gate(0,20).detected,true);
  const soft=require('../src/speech-gate')(true);
  for (let i=0;i<8;i++) soft(.008,20);
  assert.ok(soft(.008,20).detected);
  const {loopingTail,repetitive}=require('../lib/speech-guard');
  assert.ok(loopingTail(Array.from({length:38},(_,i)=>BigInt(i%3))));
  assert.ok(repetitive('（咱们'+'先去 '.repeat(80)));
  assert.ok(!repetitive('今天先去图书馆，明天先去实验室。'));
  assert.ok(!loopingTail(Array.from({length:100},(_,i)=>i)));
});

test('subtitle offsets follow the trimmed PCM timeline; silence is not transcribed',async()=>{
  const {captions}=require('../lib/record-captions');
  const samples=new Int16Array(48000);
  samples.fill(2000,8000,16000);
  samples.fill(-2000,32000,38400);
  let calls=0;
  const result=await captions(samples.buffer,async()=>({ok:true,text:'讲解 '+ ++calls}),'zh');
  assert.equal(calls,2);
  assert.match(result,/00:00:00,500 --> 00:00:01,000/);
  assert.match(result,/00:00:02,000 --> 00:00:02,400/);
  assert.equal(samples.some(Boolean),false);
  assert.equal(await captions(samples.buffer,assert.fail,'zh'),'');
});

test('three free snapshots allow updates and never drop an existing snapshot',async()=>{
  const tasks=[1,2,3,4].map(id=>({id:String(id),itemIds:[],snapshot:id===4?null:{capturedAt:1}}));
  const store={data:{tasks},getTask:id=>tasks.find(t=>t.id===id),updateTask(id,data){return Object.assign(this.getTask(id),data);},save:async()=>{}};
  let pro=false;
  const service=require('../lib/task-snapshot').createTaskSnapshotService({store,isPro:()=>pro});
  assert.ok((await service.captureContext('4')).proRequired);
  assert.ok((await service.captureContext('2')).ok);
  pro=true;
  assert.ok((await service.captureContext('4')).ok);
  pro=false;
  assert.ok((await service.captureContext('4')).ok);
  assert.equal(tasks.filter(t=>t.snapshot).length,4);
});

test('shelf restricts before filtering; other content views are unaffected',()=>{
  const handlers={};
  let access=false;
  const store={data:{items:[]},listItems:({limit})=>Array.from({length:limit},()=>({kind:'text'}))};
  require('../lib/content-ipc').registerContentIpc({handle:(k,f)=>handlers[k]=f,store,shelfAccess:()=>access});
  const list=opts=>handlers['content:list']({},{limit:250,...opts});
  assert.equal(list({extended:true}).length,100);
  access=true;
  assert.equal(list({extended:true,shelf:true}).items.length,500);
  access=null;
  assert.equal(list({}).length,250);
});

test('Pro batch tools preserve originals, use stored paths and write distinct outputs',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'suira-batch-'));
  try {
    const filePath=path.join(root,'fixture.png');
    const sharp=require('sharp');
    await sharp({create:{width:180,height:120,channels:3,background:'red'}}).png().toFile(filePath);
    const original=await fs.readFile(filePath);
    let dir,run,pro=false;
    const store={getItem:()=>({kind:'image',filePath}),getSettings:()=>({})};
    require('../lib/clipboard-batch').registerBatch({handle:(_,fn)=>{run=fn;},store,isPro:()=>pro,windowFor:()=>({}),
      dialog:{showOpenDialog:async()=>({filePaths:[root]})},shell:{openPath:async folder=>{dir=folder;}},
      ocr:{recognizeBuffer:async()=>({text:'示例'})}});
    const act=mode=>run({},{ids:['a','b'],mode,mark:'随序'});
    assert.equal((await act('ocr')).ok,false);
    assert.equal(dir,undefined);
    pro=true;
    for (const mode of ['jpeg','png','watermark','ocr']) {
      assert.equal((await act(mode)).count,2);
      const files=await fs.readdir(dir);
      if (mode==='ocr') assert.match(await fs.readFile(path.join(dir,files[0]),'utf8'),/001　示例[\s\S]+002　示例/);
      else assert.equal(files.length,2);
    }
    assert.deepEqual(await fs.readFile(filePath),original);
  } finally {await fs.rm(root,{recursive:true,force:true});}
});

test('paid exports check the license in main even for direct IPC calls',async()=>{
  const handlers={};
  const opts={windowIpc:{handle:(k,f)=>handlers[k]=f},isPro:()=>false};
  require('../lib/stepshot-ipc').registerStepShotIpc(opts);
  require('../lib/recorder-ipc').registerRecorderIpc(opts);
  assert.match((await handlers['stepshot:pdf']({})).error,/Pro/);
  for (const args of [{advanced:true},{speech:new ArrayBuffer(2)},{format:'gif',gif:{delayCs:2}}]) {
    assert.match((await handlers['recorder:save']({},args)).error,/Pro/);
  }
});
