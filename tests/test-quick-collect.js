'use strict';
const assert=require('node:assert/strict');
const {SuiraStore}=require('../lib/store');
const {createQuickCollect,webUrl}=require('../lib/quick-collect');
const {createBrowserCollector,postInputs}=require('../lib/collect-browser');
const {createSelectionReader}=require('../lib/selection');

(async()=>{
  const store=new SuiraStore(require('node:path').join(require('node:os').tmpdir(),require('node:crypto').randomUUID()+'.json'));
  let now=100,msg,choice,fail=false;
  store.save=async()=>{if(fail)throw Error('full');};
  const target=store.createTask('编程技巧');
  const qc=createQuickCollect({store,now:()=>now,chooseTask:async()=>choice,notify:v=>{msg=v;},changed(){},
    image:async()=>store.addItem({kind:'image',meta:{hash:'abc'}})});
  assert.equal(webUrl('javascript:alert(1)'),'');
  assert.equal(webUrl('https://me:secret@example.com'),'');
  const input={text:'实用编程技巧',url:'https://example.org/a',author:'随序'};
  assert.deepEqual(qc.destination(),{id:'',title:'临时收集'});
  const first=await qc.collect([input]);
  assert.equal(first.title,'临时收集');
  assert.equal(msg.context.suggestion,target.id);
  const ctx=msg.context;
  assert.equal(store.getItem(first.ids[0]).meta.collectionAuthor,'随序');
  assert.equal((await qc.collect([input])).count,0);
  await qc.act('suggest',ctx);
  assert.deepEqual(target.itemIds,first.ids);
  assert.deepEqual(store.getTask(first.taskId).itemIds,[]);
  await qc.act('continue',msg.context);
  assert.equal(qc.current().id,target.id);
  assert.deepEqual(qc.destination(),{id:target.id,title:target.title});
  const batch=await qc.collect([input,{text:'https://example.org'},{image:{},url:input.url},{files:['C:\\temp\\a.txt']}]);
  assert.equal(batch.count,3);
  assert.deepEqual(batch.ids.map(id=>store.getItem(id).kind),['link','image','files']);
  await qc.act('undo',msg.context);
  assert.deepEqual(target.itemIds,first.ids);
  assert.ok(store.getItem(batch.ids[0]));
  now+=600001;
  assert.equal(qc.current(),null);
  assert.equal(qc.destination().title,'临时收集');
  const [a,b]=await Promise.all([qc.collect([input]),qc.collect([input])]);
  assert.equal(a.count+b.count,1);
  choice=target.id;
  await qc.act('move',ctx);
  assert.equal(target.itemIds.length,1);
  qc.start(target.id,0);
  now+=999999999;
  assert.ok(qc.status().active);
  store.updateTask(target.id,{progress:'done'});
  assert.equal(qc.current(),null);
  qc.syncSession();
  store.updateTask(target.id,{progress:'active'});
  assert.equal(qc.current(),null,'reopening a completed task must not silently resume collection');
  store.updateTask(target.id,{progress:'done'});
  assert.throws(()=>qc.start(target.id,10));
  assert.throws(()=>qc.start(first.taskId,15));
  await assert.rejects(qc.collect([{text:'a'.repeat(200001)}]));
  await assert.rejects(qc.collect([{text:'test'}],{taskId:'missing'}));
  await assert.rejects(qc.collect([{text:'sk-'+'x'.repeat(32)}]),/敏感/);
  const history=require('../lib/clipboard-history').createClipboardHistory({
    clipboard:{read:async()=>[{types:['text/plain','text/html'],getType:async type=>
      new Blob([type==='text/plain'?'设计笔记':'<a href="https://example.org/post">设计笔记</a>'])}]}
  });
  assert.equal((await history.readClipboardSnapshot()).url,undefined);
  assert.equal((await history.readClipboardSnapshot({withSource:true})).url,'https://example.org/post');
  fail=true;
  await assert.rejects(qc.collect([{text:'cannot save'}]));
  assert.deepEqual(store.getTask(first.taskId).itemIds,[]);
  qc.dispose();
  let seq=1,restored=false;
  const reader=createSelectionReader({clipboard:{read:async()=>[],readText:async()=>'before',write:async()=>{restored=true;}},
    sequence:()=>seq,isCurrent:()=>true,sendCopy:async()=>{seq++;return {ok:true};},ledger:{beginTransient:()=>()=>{},record(){}}});
  const snapshot=await reader.read({hwnd:1,pid:123,processName:'editor'},{selectionEnabled:true},async()=>({imageBuffer:Buffer.from('test')}));
  assert.equal(snapshot.imageBuffer.toString(),'test');
  assert.ok(restored);
  await assert.rejects(reader.read({hwnd:1,pid:123,processName:'editor'},{selectionEnabled:true},async()=>{
    seq++;
    return {text:'unrelated copy'};
  }),/剪贴板已变化/);
  const post={...input,images:[]};
  assert.throws(()=>postInputs({...post,url:'file:///C:/test'}));
  assert.throws(()=>postInputs({...post,images:['not a jpeg']}));
  let calls=0;
  const browser=createBrowserCollector({port:0,collect:async rows=>{calls++;assert.equal(rows[0].url,input.url);return {count:1};}});
  try{
    const {code,port}=await browser.command('pair');
    assert.match(code,/^\d{8}$/);
    const send=(route,body,token='',origin='chrome-extension://'+'a'.repeat(32))=>fetch('http://127.0.0.1:'+port+'/'+route,
      {method:'POST',headers:{Origin:origin,'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(body)});
    assert.equal((await send('pair',{code},'','https://example.org')).status,403);
    assert.equal((await send('pair',{code:'wrong'})).status,403);
    const {token}=await (await send('pair',{code})).json();
    assert.ok(token);
    assert.equal((await send('pair',{code})).status,403);
    assert.equal((await send('collect',post,'wrong')).status,403);
    assert.equal((await send('collect',post,token,'chrome-extension://'+'b'.repeat(32))).status,403);
    assert.equal((await send('collect',post,token)).status,200);
    assert.equal(calls,1);
  }finally{browser.stop();}
  console.log('Quick collect: routing, deduplication, undo, temporary clipboard, browser pairing passed');
})().catch(error=>{console.error(error);process.exitCode=1;});
