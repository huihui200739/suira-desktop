'use strict';
// Test the optional download in a disposable profile. Never access the microphone.
const {createModelPacks}=require('../lib/offline-packs');
const {mkdtemp,rm}=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const assert=require('node:assert/strict');

(async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'suira-voice-release-'));
  try {
    const hosts=new Set();
    const packs=createModelPacks(dir,{voiceMirror:true,fetchImpl:async(url,options)=>{
      const r=await fetch(url,options);
      if(r.ok)hosts.add(new URL(url).hostname);
      return r;
    }});
    assert.equal(packs.ready('voice'),false);
    const result=await packs.install('voice');
    assert.ok(result.ok,result.error);
    console.log('Speech download via',Array.from(hosts));
    const offline=createModelPacks(dir,{voiceMirror:true,fetchImpl:()=>assert.fail('offline check requested data')});
    assert.ok(offline.ready('voice'));
    assert.ok(await offline.verify('voice'));
    assert.equal(offline.rootFor('voice'),path.join(dir,'suira-voice-v1'));
    assert.ok((await offline.install('voice')).ok);
    console.log('PASS verified optional speech files offline after restart');
  }finally{
    await rm(dir,{recursive:true,force:true,maxRetries:3});
  }
})().catch(err=>{console.error(err.message); process.exitCode=1});
