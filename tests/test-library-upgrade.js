'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { openLibrary, needsOriginalKey, createArchive, readArchive, restoreMissing } = require('../lib/library-backup');
const { dueEvents } = require('../lib/calendar-reminders');
const { parseIcs } = require('../lib/ics-parser');
const { generateKey } = require('../lib/crypto-store');
const { applySyncedEventsToWorkspace } = require('../lib/calendar-sync');

async function verify() {
  const bounds=require('../lib/display-geometry').centeredToolBounds({x:-640,y:0,width:640,height:480},1180,860,800,600);
  assert.deepEqual(bounds,{width:600,height:440,minWidth:600,minHeight:440,x:-620,y:20});
  const meetings=['10:00','10:05'].map((time,id)=>({id,time,date:'2026-12-17'}));
  const sent = new Map();
  for (const event of dueEvents(meetings,new Date(2026,11,17,9,50),sent)) sent.set(event.key,event.at);
  assert.deepEqual(dueEvents(meetings,new Date(2026,11,17,9,55),sent).map(e=>e.time),['10:05']);
  assert.equal(dueEvents(meetings,new Date(2026,11,17,10,10),sent).length,1);
  assert.equal(dueEvents(meetings,new Date(2026,11,17,10,21),sent).length,0);
  const recurring = parseIcs(['BEGIN:VEVENT','UID:work','SUMMARY:晨会','DTSTART;TZID=America/New_York:20260307T090000',
    'RRULE:FREQ=DAILY;COUNT=3','EXDATE;TZID=America/New_York:20260308T090000','END:VEVENT'].join('\n'),{tzOffsetMinutes:480});
  assert.deepEqual(recurring.map(e=>e.time),['22:00','21:00']);
  assert.notEqual(recurring[0].uid,recurring[1].uid);
  const result=applySyncedEventsToWorkspace({list:()=>[],save:()=>{throw Error('容量不足');}},'sub',recurring);
  assert.equal(result.failed,2);
  assert.match(result.error,/容量不足/);
  const parent=fs.realpathSync(os.tmpdir()), dir=fs.mkdtempSync(path.join(parent,'suira-sqlite-'));
  const filename=path.join(dir,'suira-data.json'), key=generateKey();
  let db;
  try {
    const legacy=new (require('../lib/store').SuiraStore)(filename);
    legacy.addItem({id:'old',kind:'text',text:'old value',title:'first'});
    await legacy.save();
    await legacy.dispose();
    db=openLibrary(filename,{key});
    assert.equal(db.getItem('old').text,'old value');
    db.addItem({id:'new',kind:'text',text:'new value',title:'second'});
    await db.save();
    const backup=createArchive(db,key);
    assert.ok(!backup.includes('new value'));
    assert.throws(()=>readArchive(backup,generateKey()));
    db.detachItem('old');
    await db.save();
    assert.equal(await restoreMissing(db,readArchive(backup,key)),1);
    assert.equal(await restoreMissing(db,readArchive(backup,key)),0);
    await db.dispose();
    assert.ok(needsOriginalKey(filename));
    fs.writeFileSync(filename,'{}');
    db=openLibrary(filename,{key});
    assert.equal(db.legacyChanged,true);
    assert.equal(db.getItem('new').text,'new value');
    assert.equal(db.getItem('old').text,'old value');
  } finally {
    await db?.dispose();
    assert.equal(path.dirname(dir),parent);
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});
  }
  const jobs = require('../lib/job-process');
  const local = require('../lib/offline-tasks').createLocalTasks({
    root: dir, models: {verify: async () => false, label: id => id}, runJob: jobs.runJob
  });
  const pcm=Buffer.alloc(64,3);
  const invalid=await local.transcribe({pcm});
  assert.equal(invalid.ok,false);
  assert.ok(pcm.every(byte=>byte===0));
  const controller=new AbortController();
  const pending=local.transcribe({pcm:Buffer.alloc(64),signal:controller.signal});
  controller.abort();
  assert.equal((await pending).cancelled,true);
  const { encodeGifAsync } = require('../lib/recorder-export');
  const buf = await encodeGifAsync({width:16,height:16,framesBase64:[Buffer.alloc(1024,255).toString('base64')]});
  assert.equal(buf.toString('ascii',0,3),'GIF');
  await require('../lib/job-process').stopJobs();
  assert.equal(require('../lib/job-process').metrics().active,0);
  console.log('PASS SQLite migration, backup, reminders, time zones, recurrence, sync errors and GIF isolation');
}
verify().catch(error=>{console.error(error);process.exitCode=1;});
