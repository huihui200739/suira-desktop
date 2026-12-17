'use strict';

const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {openLibrary,restoreMissing}=require('../lib/library-backup');
const {generateKey}=require('../lib/crypto-store');
const {exportLibrary,importLibrary}=require('../lib/portable-library');
const {createCaptureWorkflow}=require('../lib/capture-workflow');
const {createRemovalUndo}=require('../lib/removal-undo');

async function test() {
  const {centeredToolBounds,tileLayout,maxScaleFactor,unionBounds}=require('../lib/display-geometry');
  for (const scaleFactor of [1,1.25,1.5,2]) {
    const width=Math.round(1920/scaleFactor);
    const left={x:-width,y:-80,width,height:Math.round(1080/scaleFactor)};
    const displays=[{id:1,scaleFactor,bounds:left},{id:2,scaleFactor:1.5,bounds:{x:0,y:0,width:1707,height:1067}}];
    const [a,b]=tileLayout(displays,unionBounds(displays),maxScaleFactor(displays));
    assert.equal(a.x+a.width,b.x);
    assert.equal(a.y,0);
    const box=centeredToolBounds(left,1280,960,960,630);
    assert.ok(box.x>=left.x && box.x+box.width<=0 && box.y>=left.y && box.y+box.height<=left.y+left.height);
    assert.ok(box.minWidth<=box.width && box.minHeight<=box.height);
  }
  const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,'suira-sqlite-'));
  const filename=path.join(root,'suira-data.json');
  const key=generateKey(),secondKey=generateKey();
  let source,dest;
  try {
    source=openLibrary(filename,{key});
    const attachment=path.join(root,'sample.txt'),content=Buffer.alloc(680000,67);
    fs.writeFileSync(attachment,content);
    const item=source.addItem({id:'attachment',kind:'file',filePath:attachment,title:'asset'});
    const task=source.createTask('fixture task');
    source.addItemToTask(task.id,item.id);
    const note=source.createNote({text:'confidential fixture'});
    await source.save();
    const undo=createRemovalUndo({store:source,onChange(){},onSaveError:error=>{throw error;}});
    const sender={};
    const first=await undo.remove(sender,item.id);
    assert.equal(source.recycle.list().length,1);
    assert.ok((await undo.undo(sender,first.token)).ok);
    assert.equal(source.recycle.list().length,0);
    await undo.remove(sender,item.id);
    source.recycle.remember('notes',source.deleteNote(note.id));
    source.recycle.remember('tasks',source.deleteTask(task.id));
    await source.save();
    assert.ok(!JSON.stringify(source.data.recycle).includes('confidential fixture'));
    await source.dispose();
    source=openLibrary(filename,{key});
    assert.equal(source.recycle.list().length,3);
    for (const entry of source.recycle.list()) await source.recycle.change(entry.token);
    assert.equal(source.getNote(note.id).text,'confidential fixture');
    assert.deepEqual(source.getTask(task.id).itemIds,[item.id]);
    await undoRoundTrip(source);
    async function undoRoundTrip(store) {
      const snapshot=store.detachItem(item.id);
      const itemToken=store.recycle.remember('items',snapshot.item,snapshot.memberships);
      const taskToken=store.recycle.remember('tasks',store.deleteTask(task.id));
      await store.recycle.change(itemToken);
      await store.recycle.change(taskToken);
      assert.deepEqual(store.getTask(task.id).itemIds,[item.id]);
    }
    const file=path.join(root,'cross.suirapack'),pass='test-only-password';
    assert.equal((await exportLibrary(source,file,pass,true)).files,1);
    assert.ok(!fs.readFileSync(file,'utf8').includes('confidential fixture'));
    await assert.rejects(exportLibrary(source,file,pass,true),{code:'EEXIST'});
    const to=path.join(root,'device2');
    fs.mkdirSync(to);
    dest=openLibrary(path.join(to,'suira-data.json'),{key:secondKey});
    const restore=(f,password)=>importLibrary(dest,f,password,to,restoreMissing);
    await assert.rejects(restore(file,'incorrect-password'));
    const partial=path.join(root,'broken.suirapack');
    fs.writeFileSync(partial,fs.readFileSync(file).subarray(0,-50));
    await assert.rejects(restore(partial,pass));
    assert.equal(dest.listNotes().length,0);
    assert.equal(fs.readdirSync(to).filter(name=>name.startsWith('随序恢复-')).length,0);
    const result=await restore(file,pass);
    assert.equal(result.count,3);
    const recovered=dest.getItem(item.id).filePath;
    assert.notEqual(recovered,attachment);
    assert.deepEqual(fs.readFileSync(recovered),content);
    assert.equal((await restore(file,pass)).count,0);
    await dest.dispose();
    dest=openLibrary(path.join(to,'suira-data.json'),{key:secondKey});
    assert.equal(dest.getNote(note.id).text,'confidential fixture');
    const calls=[];
    const flow=createCaptureWorkflow({store:dest,broadcast(){},report:err=>{throw err;},actions:{
      async execute(id,action) {calls.push(action);return {ok:true,output:{id:'result'}};}
    }});
    await flow.enqueue(item.id);
    assert.equal(calls.length,0);
    await dest.updateSettings({captureWorkflow:'archive'});
    await Promise.all([flow.enqueue(item.id),flow.enqueue(item.id)]);
    assert.deepEqual(calls,['ocr.local','text.merge-lines','text.clean','output.shelf']);
    await dest.updateSettings({captureWorkflow:'translate'});
    await flow.enqueue(item.id);
    assert.equal(calls.at(-2),'text.translate');
    assert.equal(flow.status().pending,0);
    console.log('PASS persistent recycle bin, membership, cross-key recovery, multi-chunk files, interruption and workflows');
  } finally {
    await source?.dispose();
    await dest?.dispose();
    assert.equal(path.dirname(root),parent);
    fs.rmSync(root,{recursive:true,force:true,maxRetries:4});
  }
}
test().catch(error=>{console.error(error);process.exitCode=1;});
