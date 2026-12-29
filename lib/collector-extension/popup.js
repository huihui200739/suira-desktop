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
function extract(intent){
  const sel=getSelection(),selection=sel?.toString().trim()||'';
  const host=location.hostname;
  const x=/(^|\.)(x\.com|twitter\.com)$/.test(host);
  const red=/(^|\.)xiaohongshu\.com$/.test(host);
  const zh=/(^|\.)zhihu\.com$/.test(host);
  const wx=host==='mp.weixin.qq.com';
  const selector=x?'article[data-testid="tweet"],article':red?'#noteContainer,.note-detail-mask,article':
    zh?'.AnswerItem,.Post-Main,article':wx?'#js_article,#page-content':'article,[itemprop="articleBody"],main';
  const visible=el=>{
    const r=el.getBoundingClientRect();
    return r.width&&r.right>0&&r.left<innerWidth?Math.max(0,Math.min(innerHeight,r.bottom)-Math.max(0,r.top)):0;
  };
  const candidates=[...document.querySelectorAll(selector)].filter(visible);
  const clicked=intent&&candidates.find(el=>el.matches(':hover')||
    [...el.querySelectorAll('img,a')].some(n=>(intent.src&&n.currentSrc===intent.src)||(intent.href&&n.href===intent.href)));
  const article=clicked||(selection&&sel.anchorNode?.parentElement?.closest(selector))||
    candidates.sort((a,b)=>visible(b)-visible(a))[0];
  const find=q=>article?.querySelector(q);
  const body=x?find('[data-testid="tweetText"],[data-testid="twitterArticleRichTextView"]'):
    red?find('#detail-desc,.note-text,.desc'):zh?find('.RichContent-inner,.RichText,.Post-RichTextContainer'):
    wx?find('#js_content'):article;
  const author=find('[data-testid="User-Name"],.author .name,.AuthorInfo-name,#js_name,[rel="author"]')?.innerText?.trim().split('\n')[0]||'';
  const time=find('time,#publish_time,.ContentItem-time,.date');
  const date=time?.getAttribute('datetime')||time?.innerText?.trim()||'';
  const permalink=time?.closest('a')?.href||find('a[href*="/answer/"]')?.href;
  const url=permalink&&new URL(permalink).origin===location.origin?permalink:location.href;
  const title=find('#activity-name,#detail-title,h1,h2')?.innerText?.trim()||(x&&author?author:document.title);
  const images=article?[...(x?article.querySelectorAll('[data-testid="tweetPhoto"] img,[data-testid="twitterArticleRichTextView"] img'):
    red?article.querySelectorAll('.swiper-slide img,.note-slider img,.media-container img'):(body||article).querySelectorAll('img'))]:
    document.contentType.startsWith('image/')?[document.images[0]]:[];
  const sources=[...new Set(images.filter(img=>img&&!img.closest('[data-testid*=Avatar],.avatar')&&
    (img.dataset.src||img.naturalWidth>=120&&img.naturalHeight>=90)).map(img=>img.dataset.src||img.currentSrc)
    .filter(src=>/^https?:\/\//.test(src)))];
  const full=body?.innerText?.trim()||'';
  const warnings=[];
  if(!full)warnings.push('未读到正文，可选择文字或保存链接');
  if(full.length>200000)warnings.push('正文仅保留前 20 万字');
  if(sources.length>20)warnings.push('共 '+sources.length+' 张，预览前 20 张');
  if(find('[data-testid="tweet-text-show-more-link"],.ContentItem-expandButton'))warnings.push('正文有折叠，请先展开');
  if(!clicked&&candidates.length>1&&!selection)warnings.push('已选择可见面积最大的帖子，请核对');
  return {url,author,date,title:title.slice(0,100),selection:selection.slice(0,200000),
    text:full.slice(0,200000),images:sources.slice(0,20),warning:warnings.join(' · ')};
}
let partial=false;
function mode(part){
  partial=part;
  $('whole').setAttribute('aria-pressed',String(!part));
  $('part').setAttribute('aria-pressed',String(part));
  $('body').value=part?post.selection:post.text;
  $('pictures').hidden=part;
  $('hint').textContent=part?'只保存所选文字和来源。':post.warning||'只保存预览内容，长帖请先展开。可取消勾选配图。';
}
async function prepare(){
  ({token}=await chrome.storage.session.get('token'));
  $('pair').hidden=!!token;
  $('disconnect').hidden=!token;
  if(!token)return;
  const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
  if(!/^https?:\/\//.test(tab.url))throw Error('请在网页中打开收集工具');
  const {intent}=await chrome.storage.session.get('intent');
  await chrome.storage.session.remove('intent');
  const click=intent?.tab===tab.id&&Date.now()-intent.at<15000?intent:null;
  const [result]=await chrome.scripting.executeScript({target:{tabId:tab.id},func:extract,args:[click]});
  post=result.result;
  $('preview').hidden=false;
  $('origin').textContent=[post.title,post.author,post.date,post.url].filter(Boolean).join(' · ');
  $('part').disabled=!post.selection;
  mode(!!post.selection&&!click);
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
  $('body').oninput=()=>{post[partial?'selection':'text']=$('body').value;};
  $('whole').onclick=()=>mode(false);
  $('part').onclick=()=>mode(true);
}
async function picture(src,budget){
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
  let data=canvas.toDataURL('image/jpeg',.9).split(',')[1];
  for(const quality of [.78,.6,.45])if(data.length>budget)data=canvas.toDataURL('image/jpeg',quality).split(',')[1];
  if(data.length>budget)throw Error();
  return data;
}
async function send(link){
  $('send').disabled=$('link').disabled=true;
  $('msg').textContent='正在收集…';
  try{
    const payload={mode:link?'link':partial?'selection':'post',url:post.url,title:post.title,author:post.author,date:post.date,note:$('note').value,text:link?'':$('body').value};
    const selected=link||partial?[]:post.images.filter((_,i)=>$('pictures').children[i].querySelector('input').checked);
    const images=[];
    let remaining=15*1024*1024;
    for(const [index,src] of selected.entries()){
      $('msg').textContent='正在处理配图 '+(index+1)+' / '+selected.length;
      const value=await picture(src,Math.min(4096*1024,remaining/(selected.length-index))).catch(()=>null);
      if(value){images.push(value);remaining-=value.length;}
    }
    const result=await call('collect',{...payload,images});
    $('msg').textContent=(result.noted?'已为原件补充备注':result.count?'已收进 '+result.count+' 项':'已跳过重复内容')+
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
