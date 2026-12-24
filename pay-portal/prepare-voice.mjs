// The public speech mirror is built independently of the desktop installer.
import { readFile, mkdir, writeFile, mkdtemp, rm, readdir, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import catalog from '../lib/offline-models.json' with {type:'json'};
import builder from '../build/bundle-voice.js';

const root=fileURLToPath(new URL('.',import.meta.url));
const out=path.join(root,'public','_voice');
const size=8388608;
const pack=catalog.voice;
const names=new Set();
const block=(hash,n)=>hash+'-'+n+'.bin';
let scratch;
await mkdir(out,{recursive:true});
try {
  for (const [name,original] of Object.entries(pack.files)) {
    const spec=pack.bundledFiles[name]||original;
    const valid=b=>b?.length===spec.size && createHash('sha256').update(b).digest('hex')===spec.sha256;
    const parts=Array.from({length:Math.ceil(spec.size/size)},(_,i)=>block(spec.sha256,i));
    for (const part of parts) names.add(part);
    const cached=await Promise.all(parts.map(p=>readFile(path.join(out,p)))).catch(()=>null);
    if (cached && valid(Buffer.concat(cached))) continue;
    let data;
    // A previous release or a local, verified pack avoids downloading weights.
    for(const base of [process.env.SUIRA_VOICE_MIRROR_SOURCE,path.resolve(root,'../dist/win-unpacked/resources/offline-models')]){
      if (!base) continue;
      data=await readFile(path.join(base,pack.model,name)).catch(()=>null);
      if(valid(data))break;
    }
    for(const host of ['download.suira.me','suira.me']){
      if(valid(data))break;
      try {
        const r=await fetch('https://'+host+'/voice/'+spec.sha256,{signal:AbortSignal.timeout(120000)});
        if(r.ok)data=Buffer.from(await r.arrayBuffer());
      }catch{}
    }
    if(!valid(data)){
      if(!scratch){
        scratch=await mkdtemp(path.join(tmpdir(),'suira-mirror-'));
        await builder.prepareMirror(scratch);
      }
      data=await readFile(path.join(scratch,'offline-models',pack.model,name));
    }
    if(!valid(data))throw Error('Invalid voice model: '+name);
    for(const [i,part] of parts.entries())await writeFile(path.join(out,part),data.subarray(i*size,(i+1)*size));
  }
  for(const name of await readdir(out))if(/^[a-f0-9]{64}-\d+\.bin$/.test(name)&&!names.has(name))await unlink(path.join(out,name));
  console.log('Verified optional voice pack in',names.size,'parts');
} finally {
  if(scratch)await rm(scratch,{recursive:true,force:true});
}
