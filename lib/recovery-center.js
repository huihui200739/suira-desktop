'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {createArchive,readArchive}=require('./library-backup');
const day=86400000;
const pattern=/^(daily|upgrade)-(\d{13})-([a-f0-9-]{36})\.suira$/;

// SQLite replays committed WAL frames on open. Check the recovered database before
// starting migrations, retention sweeps or any application writes.
async function beginSession(root,report) {
  const marker=path.join(root,'desktop.running');
  let interrupted=false;
  try { await fs.writeFile(marker,'1',{flag:'wx',flush:true}); }
  catch(error) {
    if(error.code!=='EEXIST') throw error;
    interrupted=true;
    report('warn','previous-exit');
    const file=path.join(root,'suira.db');
    if(await fs.stat(file).catch(error=>{if(error.code!=='ENOENT') throw error;})) {
      const db=new (require('node:sqlite').DatabaseSync)(file);
      try {
        if(db.prepare('PRAGMA quick_check(1)').get().quick_check!=='ok')
          throw Error('异常退出后数据库检查未通过。请保留数据目录及 WAL 文件，使用已验证的备份恢复。');
      } finally {db.close();}
    }
  }
  return {interrupted,finish:()=>fs.unlink(marker)};
}

function createRecoveryCenter({store,key,report,version,interrupted,now=Date.now}) {
  const dir=path.join(path.dirname(store.dbPath),'recovery');
  const get=name=>store.db.prepare('SELECT value FROM kv_meta WHERE key=?').get(name)?.value;
  const set=(name,value)=>store.db.prepare('INSERT OR REPLACE INTO kv_meta(key,value) VALUES(?,?)').run(name,value);
  let enabled=get('daily_backup')==='1', timer, pending, stopped=false;
  const previous=get('update_from');
  const rolledBack=!!previous && previous===version;
  if(rolledBack) report('warn','upgrade-incomplete');
  async function list(kind) {
    let files;
    try {files=await fs.readdir(dir,{withFileTypes:true});}
    catch(error){if(error.code==='ENOENT')return [];throw error;}
    return files.flatMap(entry=>{
      const m=entry.isFile() && pattern.exec(entry.name);
      return m && (!kind || kind===m[1])?[{name:entry.name,kind:m[1],at:Number(m[2])}]:[];
    }).sort((a,b)=>b.at-a.at);
  }
  async function read(name) {
    if(!pattern.test(name)) throw Error('无效的恢复点');
    const file=path.join(dir,name);
    if(!(await fs.lstat(file)).isFile())throw Error('无效的恢复点');
    return readArchive(await fs.readFile(file,'utf8'),key);
  }
  async function write(kind) {
    if(!key) throw Error('本机密钥不可用');
    await fs.mkdir(dir,{recursive:true});
    const old=await list(kind);
    const name=kind+'-'+now()+'-'+randomUUID()+'.suira';
    const file=path.join(dir,name),temp=file+'.partial';
    const payload=createArchive(store,key);
    await fs.writeFile(temp,payload,{flag:'wx',flush:true}).catch(async error=>{
      if(error.code!=='EEXIST') await fs.unlink(temp).catch(()=>{});
      throw error;
    });
    try {
      const saved=await fs.readFile(temp,'utf8');
      if(saved!==payload) throw Error('备份写入不完整');
      readArchive(saved,key);
      await fs.rename(temp,file);
    } finally {await fs.unlink(temp).catch(()=>{});}
    // Never prune a known good copy on a failed write.
    for(const row of old.slice(kind==='daily'?6:1))
      await fs.unlink(path.join(dir,row.name)).catch(error=>report('warn','backup-prune',error));
    return name;
  }
  function run(kind) {
    if(stopped) return Promise.reject(Error('正在退出'));
    if(pending) return pending.then(()=>run(kind));
    pending=(async()=>{
      if(kind==='daily'){
        if(!enabled)return;
        const latest=(await list(kind))[0];
        if(latest && now()>=latest.at && now()-latest.at<day) return;
      }
      await store.save();
      const name=await write(kind);
      if(kind==='upgrade')set('update_from',version);
      return name;
    })().finally(()=>{pending=null;});
    return pending;
  }
  function schedule(delay=60000) {
    clearTimeout(timer);
    if(!enabled || stopped) return;
    timer=setTimeout(tick,delay);
    timer.unref?.();
  }
  async function tick() {
    if(stopped || !enabled)return;
    try {await run('daily');}
    catch(error){report('error','daily-backup',error);}
    finally {schedule(15*60000);}
  }
  return {
    async start(){
      if(previous) set('update_from','');
      schedule();
      if(interrupted || rolledBack) {
        for(const row of await list()){
          try {await read(row.name);break;}
          catch(error){report('warn','backup-invalid',error);}
        }
      }
    },
    async configure(value){
      if(!value) {
        set('daily_backup','0');
        enabled=false;
        clearTimeout(timer);
        return;
      }
      if(enabled)return;
      enabled=true;
      try {await run('daily');set('daily_backup','1');schedule();}
      catch(error){enabled=false;throw error;}
    },
    async status(){return {enabled,interrupted,rolledBack,points:await list()};},
    read, tick, beforeUpdate:()=>run('upgrade'),
    cancelUpdate(){set('update_from','');},
    async stop(){stopped=true;clearTimeout(timer);await pending?.catch(()=>{});},
    restart(){stopped=false;schedule();}
  };
}
module.exports={beginSession,createRecoveryCenter};
