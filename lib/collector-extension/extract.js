'use strict';
globalThis.suiraExtract=function extract(intent,exact){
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
  const candidates=exact?[]:[...document.querySelectorAll(selector)].filter(visible);
  const clicked=intent&&candidates.find(el=>el.matches(':hover')||
    [...el.querySelectorAll('img,a')].some(n=>(intent.src&&n.currentSrc===intent.src)||(intent.href&&n.href===intent.href)));
  const article=exact||clicked||(selection&&sel.anchorNode?.parentElement?.closest(selector))||
    candidates.sort((a,b)=>visible(b)-visible(a))[0];
  const own=el=>!x||(!el.closest('[data-testid="quoteTweet"]')&&el.closest('article')===article&&
    !el.closest('div[role="link"]')?.querySelector('[data-testid="User-Name"]'));
  const find=q=>article&&[...article.querySelectorAll(q)].find(own);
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
  const sources=[...new Set(images.filter(img=>img&&(!article||own(img))&&!img.closest('[data-testid*=Avatar],.avatar')&&
    (x||img.dataset.src||img.naturalWidth>=120&&img.naturalHeight>=90)).map(img=>img.dataset.src||img.currentSrc||img.src)
    .filter(src=>/^https?:\/\//.test(src)))];
  // X renders emoji as inline images, which innerText would drop.
  function content(){
    if(!body)return '';
    if(!x||!body.querySelector('img[alt]'))return body.innerText;
    const copy=body.cloneNode(true);
    for(const img of copy.querySelectorAll('img[alt]'))img.replaceWith(img.alt);
    for(const br of copy.querySelectorAll('br'))br.replaceWith('\n');
    for(const block of copy.querySelectorAll('p,div'))block.append('\n');
    return copy.textContent;
  }
  const full=content().trim();
  const warnings=[];
  if(!full&&!sources.length)warnings.push('未读到正文，可选择文字或保存链接');
  if(x&&exact&&(!permalink||permalink!==url))warnings.push('请打开原帖再收集');
  if(x&&images.some(img=>own(img)&&!/^https?:/.test(img.dataset.src||img.currentSrc||img.src)))warnings.push('配图尚未加载');
  if(full.length>200000)warnings.push('正文仅保留前 20 万字');
  if(sources.length>20)warnings.push('共 '+sources.length+' 张，预览前 20 张');
  if(find('[data-testid="tweet-text-show-more-link"],.ContentItem-expandButton'))warnings.push('正文有折叠，请先展开');
  if(!exact&&!clicked&&candidates.length>1&&!selection)warnings.push('已选择可见面积最大的帖子，请核对');
  return {url,author,date,title:title.slice(0,100),selection:selection.slice(0,200000),
    text:full.slice(0,200000),images:sources.slice(0,20),warning:warnings.join(' · ')};
};
