'use strict';
const $=id=>document.getElementById(id);
let post,token;
async function call(route,data){
  const response=await fetch('http://127.0.0.1:49378/'+route,{
    method:'POST',redirect:'error',credentials:'omit',signal:AbortSignal.timeout(20000),
    headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},
    body:JSON.stringify(data)
  });
  if(!response.ok){
    if(response.status===403)await reset();
    throw Error(response.status===403?'请重新生成配对码并连接':'收集未完成，请检查图片大小或敏感内容设置');
  }
  return response.json();
}
// Runs in the active tab's isolated world only when the popup is opened.
function extract(){
  const sel=getSelection(),text=sel?.toString().trim();
  const visible=el=>{
    const r=el.getBoundingClientRect();
    return Math.max(0,Math.min(innerHeight,r.bottom)-Math.max(0,r.top));
  };
  const article=text?sel.anchorNode?.parentElement?.closest('article'):
    [...document.querySelectorAll('article')].filter(visible).sort((a,b)=>visible(b)-visible(a))[0];
  const tweet=article?.querySelector('[data-testid="tweetText"]');
  const author=article?.querySelector('[data-testid="User-Name"],[rel=author]')?.innerText.split('\n')[0]||'';
  const permalink=article?.querySelector('time')?.closest('a')?.href;
  const url=permalink&&new URL(permalink).origin===location.origin?permalink:location.href;
  const images=article?[...article.querySelectorAll(tweet?'[data-testid="tweetPhoto"] img':'img')]:
    document.contentType.startsWith('image/')?[document.images[0]]:[];
  return {url,author,title:text?'':(tweet?author:document.title).slice(0,100),
    text:(text||tweet?.innerText||article?.innerText||'').trim().slice(0,200000),
    images:[...new Set(images.filter(img=>img?.naturalWidth>=120&&img.naturalHeight>=90&&!img.closest('[data-testid*=Avatar]'))
      .map(img=>img.currentSrc).filter(src=>/^https?:\/\//.test(src)))].slice(0,4)};
}
async function prepare(){
  ({token}=await chrome.storage.session.get('token'));
  $('pair').hidden=!!token;
  $('disconnect').hidden=!token;
  if(!token)return;
  const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
  if(!/^https?:\/\//.test(tab.url))throw Error('请在网页中打开收集工具');
  const [result]=await chrome.scripting.executeScript({target:{tabId:tab.id},func:extract});
  post=result.result;
  $('preview').hidden=false;
  $('origin').textContent=[post.author,post.url].filter(Boolean).join(' · ');
  $('body').value=post.text;
  $('body').placeholder='可补充文字，留空保存链接';
  $('pictures').replaceChildren();
  post.images.forEach((src,index)=>{
    const label=document.createElement('label'),img=document.createElement('img'),check=document.createElement('input');
    img.referrerPolicy='no-referrer';
    img.src=src;
    img.alt='配图 '+(index+1);
    check.type='checkbox';
    check.checked=true;
    label.append(img,check);
    $('pictures').append(label);
  });
  $('hint').textContent='仅收集预览内容，长帖请先展开。可取消勾选配图。';
}
async function picture(src){
  const res=await fetch(src,{credentials:'omit',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(8000)});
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
  const canvas=document.createElement('canvas');
  const ratio=Math.min(1,2048/Math.max(bitmap.width,bitmap.height));
  canvas.width=Math.max(1,Math.round(bitmap.width*ratio));
  canvas.height=Math.max(1,Math.round(bitmap.height*ratio));
  const ctx=canvas.getContext('2d');
  ctx.fillStyle='white';
  ctx.fillRect(0,0,canvas.width,canvas.height);
  ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
  bitmap.close();
  const data=canvas.toDataURL('image/jpeg',.9).split(',')[1];
  if(data.length>4096*1024)throw Error();
  return data;
}
async function send(link){
  $('send').disabled=$('link').disabled=true;
  $('msg').textContent='正在收集…';
  try{
    const selected=link?[]:post.images.filter((_,i)=>$('pictures').children[i].querySelector('input').checked);
    const images=(await Promise.all(selected.map(src=>picture(src).catch(()=>null)))).filter(Boolean);
    const result=await call('collect',{...post,text:link?'':$('body').value,images});
    $('msg').textContent=(result.count?'已收进 '+result.count+' 项':'已跳过重复内容')+
      (images.length<selected.length?' · '+(selected.length-images.length)+' 张图片无法读取，可用框选收集':'');
  }catch(e){report(e);}
  finally{$('send').disabled=$('link').disabled=false;}
}
async function reset(){
  await chrome.storage.session.remove('token');
  token='';
  $('pair').hidden=false;
  $('preview').hidden=$('disconnect').hidden=true;
  $('msg').textContent='';
}
function report(e){$('msg').textContent=e instanceof TypeError?'连接失败，请检查随序配对状态':e.message;}
$('pair').onsubmit=async e=>{
  e.preventDefault();
  try{
    const result=await call('pair',{code:$('code').value});
    await chrome.storage.session.set({token:result.token});
    $('code').value=$('msg').textContent='';
    await prepare();
  }catch(error){report(error);}
};
$('disconnect').onclick=reset;
$('send').onclick=()=>send(false);
$('link').onclick=()=>send(true);
prepare().catch(report);
