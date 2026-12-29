'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const {webUrl} = require('./quick-collect');
const {validateImageBuffer} = require('./markdown-files');

function postInputs(body) {
  const url = webUrl(body.url);
  if (!url || typeof body.text!=='string'||body.text.length>200000 ||
      !Array.isArray(body.images)||body.images.length>20) throw Error('invalid post');
  const source={type:'user',appName:new URL(url).hostname,acquisitionMethod:'browser-collect'};
  const base={source,url,author:String(body.author||'').slice(0,120)};
  const pictures=[];
  const inputs=[{...base,pictures,post:body.mode==='link'||body.mode==='selection'?null:{date:String(body.date||'').slice(0,60)},note:String(body.note||"").slice(0,20000),text:body.text.trim()||url,title:String(body.title||'').trim().slice(0,100)}];
  for(const image of body.images){
    if(typeof image!=='string'||image.length>4096*1024)throw Error('invalid size');
    const bytes=Buffer.from(image,'base64');
    const {width,height}=validateImageBuffer(bytes,'jpg');
    if(width>2560||height>2560)throw Error('invalid dimensions');
    pictures.push(bytes);
  }
  return inputs;
}

// Only listen while the user is pairing or a paired browser is connected.
// No persistent secrets, read API, arbitrary URL fetching or wildcard CORS.
function createBrowserCollector({directory,open,collect,port=49378}) {
  let server,code='',token='',origin='',timer,attempts=0,busy=false;
  function stop(){
    clearTimeout(timer);
    code=token=origin='';
    server?.close();
    server?.closeAllConnections();
    server=null;
  }
  async function request(req,res){
    const send=(status,body={})=>{
      res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','Connection':'close'});
      res.end(JSON.stringify(body));
    };
    const client=req.headers.origin;
    const pairing=req.url==='/pair';
    if(req.socket.server!==server||req.headers.host!=='127.0.0.1:'+server.address()?.port ||
       !/^chrome-extension:\/\/[a-p]{32}$/.test(client)||req.method!=='POST'||
       req.headers['content-type']!=='application/json'||(!pairing&&req.url!=='/collect'))return send(403);
    if(pairing?!code:(!token||client!==origin||req.headers.authorization!=='Bearer '+token))return send(403);
    const size=Number(req.headers['content-length']);
    if(!Number.isInteger(size)||size<2||size>(pairing?128:17*1024*1024))return send(413);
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
        code='';
        clearTimeout(timer);
        origin=client;
        token=crypto.randomBytes(32).toString('hex');
        return send(200,{token});
      }
      const result=await collect(postInputs(body));
      send(200,{count:result.count,noted:result.noted});
    }catch{send(400);}
    finally{busy=false;}
  }
  async function command(action){
    try{
      if(action==='folder'){
        await fs.mkdir(directory,{recursive:true});
        for(const file of ['manifest.json','popup.html','popup.js','popup.css','menu.js']){
          await fs.copyFile(path.join(__dirname,'collector-extension',file),path.join(directory,file));
        }
        if(await open(directory))throw Error('无法打开扩展目录');
      }else if(action==='stop')stop();
      else if(action==='pair'){
        stop();
        const host=http.createServer({requestTimeout:15000,headersTimeout:5000},request);
        host.maxConnections=4;
        server=host;
        await new Promise((resolve,reject)=>{
          host.once('error',reject);
          host.listen(port,'127.0.0.1',resolve);
        });
        if(server!==host)throw Error('配对已取消');
        attempts=0;
        code=String(crypto.randomInt(10000000,100000000));
        timer=setTimeout(stop,300000);
        timer.unref();
      }
      return {ok:true,code,connected:Boolean(token),port:server?.address()?.port};
    }catch{
      if(action==='pair')stop();
      return {ok:false,error:action==='folder'?'扩展目录打开失败':'本地连接不可用，请检查端口是否被占用'};
    }
  }
  return {command,stop};
}
module.exports={createBrowserCollector,postInputs};
