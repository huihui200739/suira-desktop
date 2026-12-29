'use strict';
(()=>{
  const articleRoot='article,[role="article"],[data-testid="tweet"]';
  const cell='[data-testid="cellInnerDiv"]';
  function rootOf(node){
    let root=node?.closest?.(articleRoot);
    // Some layouts split role=article and testid=tweet across two wrappers.
    while(root?.parentElement?.closest(articleRoot)){
      const outer=root.parentElement.closest(articleRoot);
      if(outer.matches('article,[role="article"]')&&root.matches('article,[role="article"]'))break;
      root=outer;
    }
    return root||node?.closest?.(cell);
  }
  const roots=()=>[...document.querySelectorAll(articleRoot+','+cell)].filter(a=>
    !a.parentElement?.closest(articleRoot)&&(!a.matches(cell)||!a.querySelector(articleRoot)));
  // Only check quoted cards *inside* the post. A clickable timeline wrapper
  // outside it can also have role=link and must never hide the entire body.
  function own(a,node){
    if(!node||rootOf(node)!==a)return false;
    for(let p=node;p&&p!==a;p=p.parentElement){
      if(p.matches('[data-testid="quoteTweet"],[data-testid="quotedTweet"],[hidden],[aria-hidden="true"]'))return false;
      if(p.matches('div[role="link"]')&&p.querySelector('[data-testid="User-Name"],time')&&
          !p.querySelector('[data-testid="reply"],[data-testid="like"],[role="group"]'))return false;
    }
    return true;
  }
  const all=(a,q)=>a?[...a.querySelectorAll(q)].filter(el=>own(a,el)):[];
  function parse(url){
    try{
      const u=new URL(url,location.href);
      if(u.origin!==location.origin)return;
      const match=u.pathname.match(/^\/([\w]+|i\/web)\/status\/(\d+)(?:\/|$)/);
      if(match)return {id:match[2],handle:match[1]==='i/web'?'':'@'+match[1],url:u.origin+'/'+match[1]+'/status/'+match[2]};
    }catch{}
  }
  function identity(a){
    const links=all(a,'a[href*="/status/"]').filter(n=>!n.closest('[data-testid="tweetText"],[data-testid="twitterArticleRichTextView"]'));
    const link=links.find(el=>el.querySelector('time'))||links.find(el=>/\/status\/\d+\/?(?:[?#].*)?$/.test(el.href))||
      links.find(el=>/\/status\/\d+\/(?:photo|video)\//.test(el.href));
    return link&&parse(link.href);
  }
  function actionBar(a){
    const actions=all(a,'[data-testid="like"],[data-testid="unlike"],[data-testid="reply"],[data-testid="retweet"],[data-testid="bookmark"]');
    const buttons='button,[role="button"]';
    const anchor=actions[0]||all(a,buttons).find(b=>/回复|喜欢|点赞|转帖|\brepl(?:y|ies)\b|\blikes?\b/i.test(b.getAttribute('aria-label')||''));
    let group=anchor?.closest('[role="group"]');
    if(!group||!a.contains(group))group=all(a,'[role="group"]').find(g=>g.querySelectorAll(buttons).length>=2);
    if(!group&&anchor){
      for(let p=anchor.parentElement;p&&p!==a;p=p.parentElement){
        if(p.querySelectorAll(buttons).length>=3){group=p;break;}
      }
    }
    return {group,anchor};
  }
  globalThis.suiraTimeline={roots,rootOf,articleRoot,cell,actionBar,identity};
  function readX(intent,exact,sel,selection){
    const detail=parse(location.href);
    const visible=el=>{
      const r=el.getBoundingClientRect();
      return r.width&&r.right>0&&r.left<innerWidth?Math.max(0,Math.min(innerHeight,r.bottom)-Math.max(0,r.top)):0;
    };
    const list=roots();
    const shown=list.filter(visible);
    const clicked=intent&&shown.find(a=>a.matches(':hover')||all(a,'img,a').some(n=>
      (intent.src&&n.currentSrc===intent.src)||(intent.href&&n.href===intent.href)));
    const selected=selection&&rootOf(sel.anchorNode?.parentElement);
    // On detail pages a reply can fill the screen while its parent is loading.
    const match=detail&&list.find(t=>identity(t)?.id===detail.id);
    const lone=detail&&list.length===1&&!identity(list[0])&&all(list[0],'time').length&&
      all(list[0],'a[href]').some(n=>n.pathname?.toLowerCase()==='/'+detail.handle.slice(1).toLowerCase())&&list[0];
    let a=exact||clicked||match||lone||(selected&&list.includes(selected)&&selected);
    if(!a&&!detail)a=shown.sort((l,r)=>visible(r)-visible(l))[0];
    const ref=identity(a);
    const main=detail&&a&&(a===lone||ref?.id===detail.id);
    const url=ref?.url||(main?detail.url:location.href);
    const handle=ref?.handle||(main?detail.handle:'');
    const name=all(a,'[data-testid="User-Name"],[data-testid="UserName"]')[0]||
      all(a,'a[href]').find(n=>handle&&n.pathname?.toLowerCase()==='/'+handle.slice(1).toLowerCase()&&n.innerText.trim());
    const author=name?.innerText?.trim().split('\n')[0].split(' @')[0].trim()||handle;
    const date=all(a,'time')[0]?.getAttribute('datetime')||'';
    const rendered=el=>el.getClientRects().length&&getComputedStyle(el).visibility!=='hidden';
    const rich=all(a,'[data-testid="twitterArticleRichTextView"]').find(rendered);
    const blocks=all(a,'[data-testid="tweetText"],[data-testid="tweetTranslation"],[data-testid="translatedTweetText"]').filter(rendered);
    const body=rich||blocks.at(-1)||all(a,'div[lang],p[lang],span[lang]').find(n=>rendered(n)&&n.innerText.trim()&&
      !n.closest('[data-testid="User-Name"],[data-testid="UserName"],[role="group"],[role="button"],button,time,[data-testid="card.wrapper"]')&&!n.closest('a'));
    function read(node){
      if(!node)return '';
      if(!node.querySelector('img[alt]'))return node.innerText.trim();
      const copy=node.cloneNode(true);
      copy.querySelectorAll('[hidden],[aria-hidden="true"]:not(img),script,style').forEach(n=>n.remove());
      for(const img of copy.querySelectorAll('img[alt]'))img.replaceWith(img.alt);
      for(const br of copy.querySelectorAll('br'))br.replaceWith('\n');
      for(const block of copy.querySelectorAll('p,div'))block.append('\n');
      return copy.textContent.trim();
    }
    const text=read(body);
    const images=new Map();
    let pending=false,video=false;
    function add(src){
      if(!src||!src.startsWith('https://pbs.twimg.com/'))return false;
      const path=new URL(src).pathname;
      if(/\/(?:ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\//.test(path))video=true;
      if(!images.has(path))images.set(path,src);
      return true;
    }
    for(const img of all(a,'img')){
      const src=img.currentSrc||img.dataset.src||img.src;
      if(!img.closest('[data-testid="tweetPhoto"],[data-testid="twitterArticleRichTextView"],a[href*="/photo/"]')&&
        !/^https:\/\/pbs\.twimg\.com\/(?:media|ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\//.test(src))continue;
      if(img.closest('[data-testid*="Avatar"]')||/\/(?:profile_images|emoji)\//.test(src))continue;
      if(!add(src))pending=true;
    }
    for(const media of all(a,'video,[data-testid="videoPlayer"],[data-testid="videoComponent"]')){
      video=true;
      add(media.poster);
    }
    for(const background of all(a,'[style*="pbs.twimg.com"]')){
      const src=background.style.backgroundImage.match(/url\(["']?(https:\/\/pbs\.twimg\.com\/(?:media|ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\/[^"')]+)["']?\)/)?.[1];
      if(src)add(src);
    }
    const photos=all(a,'[data-testid="tweetPhoto"],a[href*="/photo/"]');
    const placeholders=photos.filter(n=>n.matches('[data-testid="tweetPhoto"]'));
    const expected=new Set(photos.map(n=>n.closest('a')?.pathname).filter(p=>p?.includes('/photo/'))).size;
    const folded=all(a,'[data-testid="tweet-text-show-more-link"],button,[role="button"],a').some(el=>
      rendered(el)&&(el.dataset.testid==='tweet-text-show-more-link'||/^(显示更多|展开全文|Show more)$/i.test(el.innerText.trim())));
    const warnings=[];
    if(!a||!ref&&!main)warnings.push('没有定位到原帖，请点进帖子后重新读取');
    else if(folded)warnings.push('正文已折叠，请先在 X 展开全文');
    else if(pending||expected>images.size||placeholders.length>images.size)warnings.push('配图还未加载，请稍后重新读取');
    else if(!text&&!images.size)warnings.push('未读到帖子内容，请等待页面加载或选择文字');
    else if(text.length>200000||images.size>20)warnings.push('内容过长，请选择部分文字或保存链接');
    const blocked=!!warnings.length;
    if(video)warnings.push(images.size?'视频仅收封面，原帖链接会一并保存':'视频请通过原帖链接观看');
    return {url,author,handle,date,title:author||'X 帖子',selection:selection.slice(0,200000),blocked,video,
      text:text.slice(0,200000),images:[...images.values()].slice(0,20),warning:warnings.join('。')};
  }
  globalThis.suiraExtract=function extract(intent,exact){
    const sel=getSelection(),selection=sel?.toString().trim()||'';
    const host=location.hostname;
    const x=/(^|\.)(x\.com|twitter\.com)$/.test(host);
    if(x)return readX(intent,exact,sel,selection);
    const red=/(^|\.)xiaohongshu\.com$/.test(host);
    const zh=/(^|\.)zhihu\.com$/.test(host);
    const wx=host==='mp.weixin.qq.com';
    const selector=red?'#noteContainer,.note-detail-mask,article':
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
    const find=q=>article?.querySelector(q);
    const body=red?find('#detail-desc,.note-text,.desc'):zh?find('.RichContent-inner,.RichText,.Post-RichTextContainer'):
      wx?find('#js_content'):article;
    const author=find('[data-testid="User-Name"],.author .name,.AuthorInfo-name,#js_name,[rel="author"]')?.innerText?.trim().split('\n')[0]||'';
    const time=find('time,#publish_time,.ContentItem-time,.date');
    const date=time?.getAttribute('datetime')||time?.innerText?.trim()||'';
    const permalink=time?.closest('a')?.href||find('a[href*="/answer/"]')?.href;
    const url=permalink&&new URL(permalink).origin===location.origin?permalink:location.href;
    const title=find('#activity-name,#detail-title,h1,h2')?.innerText?.trim()||document.title;
    const images=article?[...(red?article.querySelectorAll('.swiper-slide img,.note-slider img,.media-container img'):(body||article).querySelectorAll('img'))]:
      document.contentType.startsWith('image/')?[document.images[0]]:[];
    const sources=[...new Set(images.filter(img=>img&&!img.closest('[data-testid*=Avatar],.avatar')&&
      (img.dataset.src||img.naturalWidth>=120&&img.naturalHeight>=90)).map(img=>img.dataset.src||img.currentSrc||img.src)
      .filter(src=>/^https?:\/\//.test(src)))];
    const full=body?.innerText?.trim()||'';
    const warnings=[];
    if(!full&&!sources.length)warnings.push('未读到正文，可选择文字或保存链接');
    if(full.length>200000)warnings.push('正文仅保留前 20 万字');
    if(sources.length>20)warnings.push('共 '+sources.length+' 张，预览前 20 张');
    if(find('.ContentItem-expandButton'))warnings.push('正文有折叠，请先展开');
    if(!exact&&!clicked&&candidates.length>1&&!selection)warnings.push('已选择可见面积最大的帖子，请核对');
    return {url,author,date,title:title.slice(0,100),selection:selection.slice(0,200000),
      text:full.slice(0,200000),images:sources.slice(0,20),warning:warnings.join(' · ')};
  };
})();
