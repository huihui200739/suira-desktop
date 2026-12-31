'use strict';

const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {pageOf,registerCollection,exportRows}=require('../lib/collection');
const {createThumbnailStore}=require('../lib/thumbnail-store');
const {createRegionMemory}=require('../lib/capture-region-memory');
const {createImageWriteCoordinator}=require('../lib/image-write-coordinator');
const {createManagedImages}=require('../lib/managed-images');
const {pinGroupMenu}=require('../lib/pin-groups');
const {openLibrary}=require('../lib/library-backup');
const {generateKey}=require('../lib/crypto-store');

async function run() {
  const rows=Array.from({length:10000},(_,i)=>({id:String(i),createdAt:i,title:'文档 '+i,kind:'text',text:'示例'}));
  const mixed = [...rows, {id:'md',meta:{workspace:'markdown'}}];
  assert.deepEqual(pageOf(mixed,{countOnly:true}),{total:10000,byKind:{text:10000,files:0,link:0,image:0}});
  const library = pageOf([...mixed,{kind:'image'},{kind:'image'},{kind:'link'},{kind:'files'}],{filter:'image'});
  assert.equal(library.count,2);
  assert.equal(library.total,10004);
  assert.equal(library.uniqueImages,null);
  assert.deepEqual(library.byKind,{text:10000,image:2,files:1,link:1});
  assert.equal(pageOf(mixed,{query:'文档 0'}).total, pageOf(mixed,{countOnly:true}).total);
  const times=[];
  for(let i=0;i<101;i++){
    const start=performance.now();
    const result=pageOf(rows,{page:i});
    times.push(performance.now()-start);
    assert.equal(result.items.length,60);
    assert.equal(result.pages,167);
  }
  assert.ok(times.slice(1).sort((a,b)=>a-b)[94]<15,'10k pagination p95 exceeded 15 ms');
  console.log('10k in-memory items, 60 per page, p95 '+times.slice(1).sort((a,b)=>a-b)[94].toFixed(2)+'ms');
  assert.equal(pageOf(rows,{page:999}).items.length,40);
  assert.equal(pageOf(rows,{query:'文档 0'}).items[0].id,'0');
  const copies=[0,1,2].map(i=>({id:'im'+i,kind:'image',meta:{hash:i?'a':'b'}}));
  assert.equal(pageOf(copies).uniqueImages,2);
  assert.equal(pageOf(copies,{view:'duplicates'}).count,2);
  const captures=Array.from({length:61},(_,i)=>({
    id:'shot'+i,createdAt:i+1,kind:'image',meta:{hash:'same'},
    source:{type:'screenshot',acquisitionMethod:i?'screen-capture':'long-capture'}
  }));
  const history=[...captures,...copies,{kind:'image',source:{type:'clipboard'}},
    {kind:'text',source:{type:'screenshot'}},{...captures[0],meta:{workspace:'markdown'}}];
  assert.equal(pageOf(history,{view:'captures'}).count,61);
  assert.deepEqual(pageOf(history,{view:'captures',page:1}).items,[captures[0]]);
  assert.deepEqual(pageOf(history,{view:'captures',from:60,until:61}).items,[captures[59]]);
  assert.equal(pageOf(history,{view:'captures',query:'无匹配'}).count,0);
  copies[1].pinned=true;
  copies[1].createdAt=10;
  copies[2].createdAt=20;
  assert.deepEqual(pageOf(copies).items.map(row=>row.id).sort(),['im0','im1']);
  assert.deepEqual(pageOf(copies,{from:20,until:21}).items.map(row=>row.id),['im2']);
  assert.equal(pageOf(copies,{from:10,until:20}).count,1);
  const ocr={kind:'text',text:'会 议  预 算  ２０２６',meta:{derivedBy:'ocr.local',originItemId:'im1'}};
  copies[1].meta.tags=['项目'];
  const find=query=>pageOf([...copies,ocr],{query,filter:'image'}).count;
  assert.equal(find('项目 2026'),1);
  assert.equal(find('"预 算"'),1);
  assert.equal(find('“议 会”'),0);
  assert.equal(find('项目 未知'),0);
  assert.equal(pageOf([{kind:'link',text:'https://suira.me/%E7%AC%94%E8%AE%B0'}],{query:'笔记'}).count,1);
  const memory=createRegionMemory();
  const session={bounds:{x:-100,width:900,height:600},scaleFactor:1.25};
  const rect={x:5,y:8,w:390,h:220};
  memory.remember(session,rect);
  memory.remember(session,{...rect,x:Infinity});
  assert.deepEqual(memory.get(session),rect);
  assert.equal(memory.get({...session,scaleFactor:2}),null);
  assert.equal(memory.get({...session,reedit:true}),null);
  const coordinator=createImageWriteCoordinator(),events=[];
  let release;
  const running=coordinator.write(()=>new Promise(resolve=>{release=resolve;}));
  const move=coordinator.migrate(()=>{events.push(1);throw Error('fixture');});
  await new Promise(resolve=>setImmediate(resolve));
  const saved=coordinator.write(()=>events.push(2));
  release();
  await running;
  await assert.rejects(move,/fixture/);
  await saved;
  assert.deepEqual(events,[1,2]);

  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'suira-studio-'));
  const key=generateKey(),filename=path.join(temp,'suira-data.json');
  const open=()=>openLibrary(filename,{key,managedImages:createManagedImages({imageStorageDir:temp})});
  let store=open();
  try {
    const filePath=path.join(temp,'capture-2026-01-02T03-04-05-006Z.png');
    await fs.writeFile(filePath,'fixture');
    const image=store.addItem({kind:'image',title:'preview',filePath,source:{acquisitionMethod:'screen-capture'}});
    const item=store.addItem({kind:'text',title:'example',text:'searchable'});
    await store.save();
    const cache=createThumbnailStore(store);
    const value='data:image/png;base64,example';
    assert.equal(await cache.load(image,()=>value),value);
    assert.ok(!store.db.prepare('SELECT payload FROM image_previews').get().payload.includes('example'));
    const handles={};
    registerCollection({store,handle:(name,fn)=>handles[name]=fn,broadcast(){},enrich(){}});
    let writes=0;
    const index=store._indexItem.bind(store);
    store._indexItem=(...args)=>{writes++;return index(...args);};
    await handles['content:batch'](null,{ids:[image.id,item.id],action:'favorite'});
    assert.equal(writes,0);
    assert.equal(pageOf(store.data.items,{view:'favorites'}).count,2);
    item.text='edited text';
    await store.save();
    assert.equal(writes,1);
    const exported=await exportRows([item,image],temp);
    assert.equal(exported.count,2);
    assert.equal(await fs.readFile(path.join(exported.dir,'001-example.txt'),'utf8'),'edited text');
    const pins={getSnapshots:()=>[{kind:'image',filePath,pinId:'sample',bounds:{x:0,y:0,width:240,height:200}}]};
    const menu=pinGroupMenu({store,pins,notify(){},changed(){}});
    await menu.submenu[1].click();
    assert.equal(store.data.tasks[0].snapshot.pins[0].pinId,'sample');
    await store.dispose();
    store=open();
    assert.equal(store.data.tasks[0].snapshot.pins[0].pinId,'sample');
    const reopened=createThumbnailStore(store);
    assert.equal(await reopened.load(store.getItem(image.id),()=>assert.fail('cache miss')),value);
    await fs.writeFile(filePath,'changed bytes');
    assert.equal(await reopened.load(store.getItem(image.id),()=>value+'2'),value+'2');
    store.removeItem(image.id);
    await store.save();
    assert.equal(store.db.prepare('SELECT count(*) n FROM image_previews').get().n,0);
    const originalPath=path.join(temp,'capture-2026-01-02T03-04-05-007Z.png');
    await fs.writeFile(originalPath,'batch fixture');
    const photos=Array.from({length:120},(_,i)=>store.addItem({kind:'image',title:'photo '+i,
      filePath:originalPath,source:{acquisitionMethod:'screen-capture'}}));
    const ids=photos.map(row=>row.id);
    const task=store.createTask('batch');
    const original=[ids[1],item.id,ids[0],ids[2]];
    task.itemIds=original.slice();
    await store.save();
    let confirmed=false;
    registerCollection({store,handle:(name,fn)=>handles[name]=fn,broadcast(){},enrich(){},
      senderWindow:()=>({}),dialog:{showMessageBox:async()=>({response:Number(confirmed)})}});
    const remove=selection=>handles['content:batch']({}, {action:'remove',ids:selection});
    assert.equal((await remove(ids)).canceled,true);
    assert.equal((await remove([...ids,'missing'])).ok,false);
    confirmed=true;
    const save=store.save;
    store.save=async()=>{throw Error('disk full');};
    assert.equal((await remove(ids)).ok,false);
    store.save=save;
    assert.deepEqual(task.itemIds,original);
    assert.equal(store.recycle.list().length,0);
    assert.deepEqual(await remove(ids),{ok:true,count:120});
    assert.deepEqual(task.itemIds,[item.id]);
    assert.equal(store.recycle.list().length,1);
    await store.dispose();
    store=open();
    assert.ok(store.recycle.referencedFiles().includes(originalPath));
    await store.recycle.change(store.recycle.list()[0].token);
    assert.deepEqual(store.getTask(task.id).itemIds,original);
    assert.ok(ids.every(id=>store.getItem(id)));
    assert.equal(await fs.readFile(originalPath,'utf8'),'batch fixture');
  } finally {
    await store.dispose();
    assert.equal(path.dirname(temp),path.resolve(os.tmpdir()));
    await fs.rm(temp,{recursive:true,force:true,maxRetries:4});
  }
  console.log('PASS pagination, selection, encrypted cache, FTS, export, pin groups, regions and migration coordination');
}
run().catch(error=>{console.error(error);process.exitCode=1;});
