'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
const {syncCollectorFiles} = require('./collector-files');
const {webUrl} = require('./quick-collect');
const {validateImageBuffer} = require('./markdown-files');

function postInputs(body) {
  const url = webUrl(body.url);
  if (!url || typeof body.text!=='string'||body.text.length>200000 ||
      !Array.isArray(body.images)||body.images.length>64) throw Error('invalid post');
  if(body.mode!=='link'&&!body.text.trim()&&!body.images.length)throw Error('empty post');
  const source={type:'user',appName:new URL(url).hostname,acquisitionMethod:'browser-collect'};
  const base={source,url,author:String(body.author||'').slice(0,120)};
  const pictures=[];
  const {offsets,missing=[],mediaKey}=body;
  if(!Array.isArray(missing)||missing.length+body.images.length>64||
    missing.some((n,i)=>!Number.isInteger(n)||n<0||n>=missing.length+body.images.length||i&&n<=missing[i-1]))throw Error('invalid count');
  if(mediaKey!==undefined&&(typeof mediaKey!=='string'||!/^[a-f0-9]{64}$/.test(mediaKey)))throw Error('invalid media');
  if(offsets!==undefined&&(!Array.isArray(offsets)||offsets.length!==body.images.length||
    offsets.some((n,i)=>!Number.isInteger(n)||n<0||n>body.text.trim().length||i&&n<offsets[i-1])))throw Error('invalid offsets');
  const inputs=[{...base,pictures,post:body.mode==='link'||body.mode==='selection'?null:{offsets,missing,mediaKey,date:String(body.date||'').slice(0,60)},note:String(body.note||"").slice(0,20000),text:body.text.trim()||url,title:String(body.title||'').trim().slice(0,100)}];
  for(const image of body.images){
    if(typeof image!=='string'||image.length>4096*1024)throw Error('invalid size');
    const bytes=Buffer.from(image,'base64');
    const {width,height}=validateImageBuffer(bytes,'jpg');
    if(width>2560||height>2560)throw Error('invalid dimensions');
    pictures.push(bytes);
  }
  if(body.mode==='image'){
    if(pictures.length!==1)throw Error('expected one picture');
    return [{...base,photo:pictures[0],title:inputs[0].title||'网页图片'}];
  }
  return inputs;
}

// A paired extension can see destination names and folder tones, never task contents.
function createBrowserCollector({directory,open,collect,port=49378,storage,actions={}}) {
  let sync = Promise.resolve(), extensionVersion, extensionError;
  function updateFiles(manual) {
    sync = sync.then(async()=>{
      try {
        extensionVersion = await syncCollectorFiles(directory,manual);
        extensionError = '';
      } catch {
        extensionError = '扩展同步失败，请检查文件夹权限后重试';
      }
    });
    return sync;
  }
  let server,code='',token='',origin='',timer,attempts=0,busy=false,remembered='';
  function stop(){
    clearTimeout(timer);
    code=token=origin=remembered='';
    server?.close();
    server?.closeAllConnections();
    server=null;
  }
  function remember(id=''){
    storage?.save({token,origin,id});
    remembered=id;
  }
  function revoke(){
    storage?.clear();
    stop();
  }
  async function request(req,res){
    const send=(status,body={})=>{
      res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','Connection':'close'});
      res.end(JSON.stringify(body));
    };
    const client=req.headers.origin;
    const pairing=req.url==='/pair';
    if(!server||req.socket.server!==server||req.headers.host!=='127.0.0.1:'+server.address()?.port ||
       !/^chrome-extension:\/\/[a-p]{32}$/.test(client)||req.method!=='POST'||
       req.headers['content-type']!=='application/json'||
       !['/pair','/collect','/tasks','/target','/pick','/disconnect'].includes(req.url))return send(403);
    if(pairing?!code:(!token||client!==origin||req.headers.authorization!=='Bearer '+token))return send(403);
    const size=Number(req.headers['content-length']);
    if(!Number.isInteger(size)||size<2||size>(req.url==='/collect'?17*1024*1024:2048))return send(413);
    if(busy)return send(429);
    busy=true;
    try{
      const chunks=[];
      for await(const chunk of req)chunks.push(chunk);
      if(req.socket.server!==server)return send(403);
      const body=JSON.parse(Buffer.concat(chunks).toString());
      if(pairing){
        if(!code||body.code!==code){
          if(++attempts>=5)code='';
          return send(403);
        }
        token=crypto.randomBytes(32).toString('hex');
        origin=client;
        try{remember(actions.defaultId?.());}catch{token=origin='';return send(500);}
        code='';
        clearTimeout(timer);
        return send(200,{token});
      }
      if(req.url==='/disconnect'){
        storage?.clear();
        send(200);
        stop();
        return;
      }
      if(req.url==='/tasks')return send(200,actions.tasks());
      if(req.url==='/target'||req.url==='/pick'){
        const pick=req.url==='/pick';
        const result=await actions.target(pick?null:body,()=>req.socket.server===server&&!res.destroyed);
        if(req.socket.server!==server||res.destroyed)return;
        if(result?.remember)remember(result.id);
        return send(200,result?{id:result.id}:{canceled:true});
      }
      const result=await collect(postInputs(body),body.taskId);
      send(200,{count:result.count,missing:result.missing,repaired:result.repaired,noted:result.noted,title:result.title});
    }catch{send(400);}
    finally{busy=false;}
  }
  async function listen(){
    const host=http.createServer({requestTimeout:15000,headersTimeout:5000},request);
    host.maxConnections=4;
    server=host;
    await new Promise((resolve,reject)=>{
      host.once('error',reject);
      host.listen(port,'127.0.0.1',resolve);
    });
    if(server!==host)throw Error('配对已取消');
  }
  async function command(action){
    try{
      if(action==='folder'){
        await updateFiles(true);
        if(extensionError)return {ok:false,error:extensionError};
        if(await open(directory))throw Error('无法打开扩展目录');
      }else if(action==='stop')revoke();
      else if(action==='restore'){
        if(directory)await updateFiles(false);
        const saved=storage?.load();
        if(saved&&!server){
          await listen();
          ({token,origin,id:remembered}=saved);
          if(remembered)actions.restore(remembered);
        }
      }else if(action==='pair'){
        if(token)return {ok:false,error:'请先断开已配对的浏览器'};
        stop();
        await listen();
        attempts=0;
        code=String(crypto.randomInt(10000000,100000000));
        timer=setTimeout(stop,300000);
        timer.unref();
      }
      return {ok:true,code,connected:Boolean(token),port:server?.address()?.port,extensionVersion,extensionError};
    }catch{
      if(action==='pair'||action==='restore')stop();
      return {ok:false,error:action==='folder'?'扩展目录打开失败':'本地连接不可用，请检查端口或重新配对'};
    }
  }
  function rememberTarget(id){
    if(token&&remembered!==id)remember(id);
  }
  return {command,stop,rememberTarget};
}

// Stored outside the directory exported to Chrome. Windows protects the grant
// for the current OS account. Revocation removes it, ordinary app exit keeps it.
function pairingStorage(file,safeStorage){
  const disk=require('node:fs');
  return {
    load(){
      if(!disk.existsSync(file))return;
      const value=JSON.parse(safeStorage.decryptString(disk.readFileSync(file)));
      if(!/^chrome-extension:\/\/[a-p]{32}$/.test(value.origin)||!/^[a-f0-9]{64}$/.test(value.token))return;
      return value;
    },
    save(value){
      if(!safeStorage.isEncryptionAvailable())throw Error('无法保护配对信息');
      const temp=file+'.tmp';
      try{
        disk.writeFileSync(temp,safeStorage.encryptString(JSON.stringify(value)),{mode:0o600});
        disk.renameSync(temp,file);
      }finally{disk.rmSync(temp,{force:true});}
    },
    clear(){disk.rmSync(file,{force:true});}
  };
}

function browserActions(store,quickCollect,changed=()=>{}){
  const {folderDefaults,taskTone}=require('../src/folder-catalog');
  const available=t=>t&&!t.archived&&t.progress!=='done';
  return {
    defaultId:()=>quickCollect.current()?'':quickCollect.destination().id,
    restore(id){if(available(store.getTask(id))&&!quickCollect.destination().id)quickCollect.select(id);},
    tasks(){
      const defaults=folderDefaults(store.data.tasks);
      const tasks=store.data.tasks.filter(available).sort((a,b)=>b.updatedAt-a.updatedAt)
        .map(t=>({id:t.id,title:t.title,tone:taskTone(t,defaults)}));
      return {tasks,current:quickCollect.destination().id,continuous:!!quickCollect.current()};
    },
    async target(choice,valid){
      const current=quickCollect.destination().id;
      if(!choice&&current)return {id:current};
      let id=choice?.id;
      if(!choice)id=await quickCollect.resolveGesture({ask:true,id:''},'网页收集');
      else if(!id&&typeof choice.title==='string'&&choice.title.trim()){
        const title=choice.title.trim().slice(0,120);
        id=(store.data.tasks.find(t=>available(t)&&t.title===title)||store.createTask(title)).id;
      }
      if(!valid()||!id)return null;
      if(!available(store.getTask(id)))throw Error('任务已关闭');
      await store.save();
      if(!valid())return null;
      quickCollect.select(id);
      changed();
      return {id,remember:!quickCollect.current()};
    }
  };
}
module.exports={createBrowserCollector,postInputs,pairingStorage,browserActions};
