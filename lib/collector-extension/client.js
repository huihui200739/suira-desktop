'use strict';
// Loaded by trusted extension pages and the worker only, never injected into a tab.
const xOrigins=['https://x.com/*','https://twitter.com/*'];
const vault=chrome.storage.local;
const privateAccess=vault.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'});
async function call(route,data={}){
  await privateAccess;
  const {token}=await vault.get('token');
  if(!token&&route!=='pair')throw Error('请打开随序扩展，连接电脑上的随序');
  const response=await fetch('http://127.0.0.1:49378/'+route,{
    method:'POST',redirect:'error',credentials:'omit',signal:AbortSignal.timeout(route==='pick'?28000:20000),
    headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},
    body:JSON.stringify(data)
  });
  if(response.status===403){
    if(route!=='pair')await vault.remove('token');
    throw Error(route==='pair'?'配对码错误或已过期，请重新生成':'授权已失效，请打开扩展重新连接');
  }
  if(response.status===429)throw Error('上一条仍在收集，请稍后再试');
  if(!response.ok)throw Error('收集未完成，请检查目标任务、图片大小或敏感内容设置');
  return response.json();
}
function problem(e){
  return e.name==='TimeoutError'?'等待超时，请检查随序中的收集结果':e instanceof TypeError?'请先启动随序，再重试连接':e.message;
}
async function picture(src,budget){
  const url=new URL(src);
  if(url.protocol!=='https:'||url.username||url.password)throw Error();
  const res=await fetch(url,{redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(8000)});
  if(!res.ok||!/^image\/(jpeg|png|webp|gif)/i.test(res.headers.get('Content-Type')))throw Error();
  const reader=res.body.getReader(),chunks=[];
  let size=0;
  while(true){
    const {done,value}=await reader.read();
    if(done)break;
    if((size+=value.length)>12*1024*1024){await reader.cancel();throw Error();}
    chunks.push(value);
  }
  const bitmap=await createImageBitmap(new Blob(chunks));
  const ratio=Math.min(1,2048/Math.max(bitmap.width,bitmap.height));
  const canvas=new OffscreenCanvas(Math.max(1,Math.round(bitmap.width*ratio)),Math.max(1,Math.round(bitmap.height*ratio)));
  const ctx=canvas.getContext('2d');
  ctx.fillStyle='white';
  ctx.fillRect(0,0,canvas.width,canvas.height);
  ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
  bitmap.close();
  for(const quality of [.91,.78,.6,.45]){
    const blob=await canvas.convertToBlob({type:'image/jpeg',quality});
    if(Math.ceil(blob.size/3)*4>budget)continue;
    const bytes=new Uint8Array(await blob.arrayBuffer());
    let binary='';
    for(let i=0;i<bytes.length;i+=32768)binary+=String.fromCharCode(...bytes.subarray(i,i+32768));
    return btoa(binary);
  }
  throw Error();
}

async function submit(post,progress=()=>{}){
  const {taskId}=post;
  if(!taskId)throw Error('请先选择任务');
  if(post.mode!=='link'&&!post.text.trim()&&!post.images.length)throw Error('没有可保存的内容，请重新读取或仅收链接');
  const images=[];
  let remaining=15*1024*1024;
  for(const [i,src] of post.images.entries()){
    progress('处理配图 '+(i+1)+' / '+post.images.length);
    const data=await picture(src,Math.min(4096*1024,remaining/(post.images.length-i)))
      .catch(()=>{throw Error('第 '+(i+1)+' 张配图无法读取，请重试或在预览中取消勾选');});
    remaining-=data.length;
    images.push(data);
  }
  return call('collect',{...post,images});
}
