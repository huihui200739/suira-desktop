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
  assert.deepEqual(pageOf(mixed,{countOnly:true}),{total:10000});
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
  assert.equal(pageOf(copies,{view:'duplicates'}).count,2);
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
  } finally {
    await store.dispose();
    assert.equal(path.dirname(temp),path.resolve(os.tmpdir()));
    await fs.rm(temp,{recursive:true,force:true,maxRetries:4});
  }
  console.log('PASS pagination, selection, encrypted cache, FTS, export, pin groups, regions and migration coordination');
}
run().catch(error=>{console.error(error);process.exitCode=1;});
