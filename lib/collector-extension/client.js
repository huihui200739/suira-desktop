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
async function picture(src,budget,origin){
  if(origin&&(origin!==location.origin||![...document.images].some(img=>
    [img.currentSrc,img.src,img.dataset.src,img.dataset.original].includes(src))))throw Error();
  const url=new URL(src);
  if(url.protocol!=='https:'||url.username||url.password)throw Error();
  const res=await fetch(url,{redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(8000)});
  const type=res.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if(!res.ok||!/^image\/(jpeg|png|webp|gif|avif|svg\+xml)$/.test(type))throw Error();
  const reader=res.body.getReader(),chunks=[];
  let size=0;
  while(true){
    const {done,value}=await reader.read();
    if(done)break;
    if((size+=value.length)>12*1024*1024){await reader.cancel();throw Error();}
    chunks.push(value);
  }
  const blob=new Blob(chunks,{type});
  let bitmap,objectUrl;
  try{
    if(type==='image/svg+xml'&&typeof Image!=='undefined'){
      // Decode as a passive image only. Never insert remote markup into the popup.
      bitmap=new Image();
      bitmap.src=objectUrl=URL.createObjectURL(blob);
      await bitmap.decode();
    }else bitmap=await createImageBitmap(blob);
    if(!bitmap.width||!bitmap.height)throw Error();
    const ratio=Math.min(1,2048/Math.max(bitmap.width,bitmap.height));
    const canvas=new OffscreenCanvas(1,1);
    const ctx=canvas.getContext('2d');
    for(const [scale,quality] of [[1,.91],[1,.75],[.75,.7],[.5,.6]]){
      canvas.width=Math.max(1,Math.round(bitmap.width*ratio*scale));
      canvas.height=Math.max(1,Math.round(bitmap.height*ratio*scale));
      ctx.fillStyle='white';
      ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
      const blob=await canvas.convertToBlob({type:'image/jpeg',quality});
      if(Math.ceil(blob.size/3)*4>budget)continue;
      const bytes=new Uint8Array(await blob.arrayBuffer());
      let binary='';
      for(let i=0;i<bytes.length;i+=32768)binary+=String.fromCharCode(...bytes.subarray(i,i+32768));
      return btoa(binary);
    }
    throw Error();
  }finally{
    bitmap?.close?.();
    if(objectUrl)URL.revokeObjectURL(objectUrl);
  }
}

const photoBudget=n=>Math.min(4096*1024,Math.floor(15*1024*1024/n));
async function pagePicture(tab,src,budget){
  // Use the original document's normal CORS access for already displayed images.
  const [answer]=await chrome.scripting.executeScript({target:{tabId:tab.id},func:picture,args:[src,budget,tab.origin]});
  if(!answer?.result)throw Error();
  return answer.result;
}
async function submit(post,progress=()=>{},tab,prepared=[]){
  const {taskId}=post;
  if(!taskId)throw Error('请先选择任务');
  if(post.mode!=='link'&&!post.text.trim()&&!post.images.length)throw Error('没有可保存的内容，请重新读取或仅收链接');
  const n=post.images.length,results=Array(n).fill(null);
  const budget=photoBudget(n);
  let next=0,done=0;
  async function download(){
    while(next<n){
      const i=next++;
      if(prepared[i])results[i]=prepared[i];
      for(let attempt=0;!results[i]&&attempt<2;attempt++){
        try{results[i]=await picture(post.images[i],budget);break;}
        catch{
          if(attempt===0){
            if(tab)results[i]=await pagePicture(tab,post.images[i],budget).catch(()=>null);
            if(!results[i])await new Promise(resolve=>setTimeout(resolve,350));
          }
        }
      }
      progress('已处理配图 '+(++done)+' / '+n);
    }
  }
  await Promise.all(Array.from({length:Math.min(3,n)},download));
  const images=results.filter(Boolean);
  const missing=results.flatMap((data,i)=>data?[]:[i]);
  if(n&&!images.length&&!post.text.trim())throw Error('配图无法读取，未保存。请检查图片权限或重试');
  const offsets=post.offsets?.filter((_,i)=>results[i]);
  // Bind retries to the same ordered source URLs without persisting those URLs.
  const batch=post.images;
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(batch)));
  const mediaKey=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
  const result=await call('collect',{...post,images,offsets,missing,mediaKey});
  return {...result,missing:result.missing??missing};
}
