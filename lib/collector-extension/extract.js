'use strict';
(()=>{
  const articleRoot='article,[role="article"],[data-testid="tweet"]';
  const cell='[data-testid="cellInnerDiv"]';
  function rootOf(node){
    let root=node?.closest?.(articleRoot);
    // Some layouts split role=article and testid=tweet across two wrappers.
    while(root?.parentElement?.closest(articleRoot)){
      const outer=root.parentElement.closest(articleRoot);
      // X wraps a presentational article inside the clickable timeline row.
      if(outer.matches('article,[role="article"]')&&root.matches('article,[role="article"]')&&
        !root.matches('article[role="none"],article[role="presentation"]'))break;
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
      if(p.matches('[data-testid="quoteTweet"],[data-testid="quotedTweet"],[data-slot="embedded-tweet-frame"],[hidden],[aria-hidden="true"]'))return false;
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
    const row=a?.dataset?.href&&parse(a.dataset.href);
    if(row)return row;
    const links=all(a,'a[href*="/status/"]').filter(n=>!n.closest('[data-testid="tweetText"],[data-testid="twitterArticleRichTextView"],[data-article-part="body"],div[lang],p[lang]'));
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
  // Keep positions in UTF-16 units so edits, task rendering and export use the same indices.
  function readFlow(root,extra=[]){
    const images=[],offsets=[],seen=new Set();
    let text='',breaks=0;
    function append(s,pre){
      if(!pre)s=s.replace(/\s+/g,' ');
      if(!text||breaks||text.endsWith(' '))s=pre?s:s.trimStart();
      if(!s)return;
      if(breaks&&text)text=text.trimEnd()+'\n'.repeat(breaks);
      breaks=0;
      text+=s;
    }
    function image(img){
      const src=[img.dataset.src,img.currentSrc,img.src,img.dataset.original].find(s=>s?.startsWith('https://'));
      if(/emoji/i.test(img.className+' '+src)){if(img.alt)append(img.alt);return;}
      if(!src||seen.has(src)||img.closest('.avatar,[data-testid*=Avatar]')||
          /qrcode|qr-code|二维码|profile_images/i.test(src+' '+img.alt)||
          (/avatar/i.test(src)&&!img.closest('figure'))||
          (!img.dataset.src&&img.naturalWidth&&Math.max(img.naturalWidth,img.naturalHeight)<100))return;
      seen.add(src);
      images.push(src);
      offsets.push(text.trimEnd().length);
    }
    function walk(el,pre=false){
      if(el.nodeType===3){append(el.nodeValue,pre);return;}
      if(el.nodeType!==1)return;
      if(el!==root&&(el.matches('script,style,noscript,svg,iframe,form,button,nav,aside,footer,header,h1,article,[role="navigation"],[hidden],[aria-hidden="true"],.meta,[data-testid="quoteTweet"]')||
        /(?:^|[\s_-])(comments?|replies|related|recommend(?:ed|ations)?|share|ads?|advertisement|avatar|author-info|qrcode|toolbar|landing-row-item-icon)(?:$|[\s_-])/i.test(el.id+' '+el.className)||
        getComputedStyle(el).display==='none'||getComputedStyle(el).visibility==='hidden'))return;
      if(el.tagName==='IMG'){image(el);return;}
      if(el.tagName==='BR'){breaks=Math.min(2,breaks+1);return;}
      const gap=el.matches('p,blockquote,figure,pre,h2,h3,h4,h5,h6,section,ul,ol')?2:el.matches('li,div,tr,figcaption')?1:0;
      breaks=Math.max(breaks,gap);
      for(const child of el.childNodes)walk(child,pre||el.tagName==='PRE');
      breaks=Math.max(breaks,gap);
    }
    if(root?.matches('.article__main__content')){
      for(const node of root.children){
        if(node.matches('p')&&/^(?:如果你也想分享「新玩意」|>\s*下载少数派)/.test(node.innerText.trim()))break;
        walk(node);
      }
    }else if(root)walk(root);
    for(const img of extra)image(img);
    const left=text.length-text.trimStart().length;
    text=text.trim();
    return {text,images,offsets:offsets.map(n=>Math.max(0,Math.min(n-left,text.length)))};
  }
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
    const stamp=all(a,'a[href*="/status/"]').find(n=>parse(n.href)?.id===ref?.id&&/\d{1,2}:\d{2}/.test(n.innerText));
    const date=all(a,'time')[0]?.getAttribute('datetime')||stamp?.innerText.trim().slice(0,60)||'';
    const rendered=el=>el.getClientRects().length&&getComputedStyle(el).visibility!=='hidden';
    // The body wrapper uses display:contents and has no bounding box of its own.
    const rich=all(a,'[data-article-part="body"],[data-testid="twitterArticleRichTextView"],.x-article-body')
      .find(n=>rendered(n)||rendered(n.querySelector('p,figure,img')||n));
    const headline=all(a,'[data-article-part="title"],[data-testid="twitter-article-title"]')[0]?.innerText.trim();
    const teaser=!rich&&(headline||all(a,'a[href*="/status/"]').some(link=>
      parse(link.href)?.id===ref?.id&&/^(文章|Article)\s/i.test(link.innerText.trim())&&link.querySelector('img')));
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
    const flow=rich&&readFlow(rich.querySelector('[data-article-body-html]')||rich);
    const text=flow?flow.text:read(body);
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
    const loading=pending||expected>images.size||placeholders.length>images.size;
    if(!a||!ref&&!main)warnings.push('没有定位到原帖，请点进帖子后重新读取');
    else if(teaser||rich&&!text)warnings.push('文章正文尚未加载，请打开文章后收集全文');
    else if(folded)warnings.push('正文已折叠，请先在 X 展开全文');
    else if(!text&&!images.size)warnings.push('未读到帖子内容，请等待页面加载或选择文字');
    else if(text.length>200000)warnings.push('正文超过 20 万字，请选择部分文字或保存链接');
    const blocked=!!warnings.length;
    if(images.size>64)warnings.push('共 '+images.size+' 张配图，仅预览前 64 张');
    if(!blocked&&loading)warnings.push('部分配图尚未加载，可重新读取或先保存已加载的内容');
    if(video)warnings.push(images.size?'视频仅收封面，原帖链接会一并保存':'视频请通过原帖链接观看');
    const cover=all(a,'[data-article-part="cover"] img')[0];
    const ordered=[...images.values()].map(src=>({src,at:src===(cover?.currentSrc||cover?.src)?0:flow?.offsets[flow.images.indexOf(src)]??text.length}))
      .sort((a,b)=>a.at-b.at).slice(0,64);
    return {url,author,handle,date,loading,title:headline||author||'X 帖子',selection:selection.slice(0,200000),blocked,video,
      needsDetail:!!(ref&&!main&&(teaser||folded)),article:!!(rich||teaser),overflow:images.size>64,
      text:text.slice(0,200000),images:ordered.map(p=>p.src),
      offsets:ordered.map(p=>p.at),warning:warnings.join('。')};
  }
  globalThis.suiraExtract=function extract(intent,exact){
    const sel=getSelection(),selection=sel?.toString().trim()||'';
    const host=location.hostname;
    const x=/(^|\.)(x\.com|twitter\.com)$/.test(host);
    if(x)return readX(intent,exact,sel,selection);
    const red=/(^|\.)xiaohongshu\.com$/.test(host),zh=/(^|\.)zhihu\.com$/.test(host);
    const wx=host==='mp.weixin.qq.com',sky=host==='bsky.app',mast=host==='mastodon.social';
    const selector=red?'#noteContainer,.note-detail-mask,article':zh?'.AnswerItem,.Post-Main,article':
      wx?'#js_article,#page-content':sky?'[data-testid^="postThreadItem-by-"]':mast?'article':'[itemprop="articleBody"],article';
    const visible=el=>{
      const r=el.getBoundingClientRect();
      return r.width&&r.right>0&&r.left<innerWidth?Math.max(0,Math.min(innerHeight,r.bottom)-Math.max(0,r.top)):0;
    };
    const roots=[...document.querySelectorAll(selector)];
    const candidates=roots.filter(visible);
    // A single lazy photo may have a real URL but no intrinsic height yet.
    if(!candidates.length&&roots.length===1&&roots[0].getBoundingClientRect().width&&
      roots[0].querySelector('img[data-src],img[loading="lazy"]'))candidates.push(roots[0]);
    const clicked=intent&&candidates.find(el=>el.matches(':hover')||
      [...el.querySelectorAll('img,a')].some(n=>(intent.src&&n.currentSrc===intent.src)||(intent.href&&n.href===intent.href)));
    const siteArticle=document.querySelector('#article-root .markdown-body,.article__main__content,.devsite-article-body')?.closest('article');
    const main=mast?document.querySelector('article[class*="status__variantPage"],[class*="mainStatus"] article'):
      sky?document.querySelector('[data-testid$="-expanded"]')?.closest(selector):siteArticle;
    const article=exact||clicked||main||(selection&&sel.anchorNode?.parentElement?.closest(selector))||
      candidates.sort((a,b)=>visible(b)-visible(a))[0]||document.querySelector('main');
    const find=q=>article?.querySelector(q);
    const body=red?find('#detail-desc,.note-text,.desc'):zh?find('.RichContent-inner,.RichText,.Post-RichTextContainer'):
      wx?find('#js_content'):mast?find('[class*="status_content__text"],.status__content'):
      sky?find('[data-testid="postText"]')||[...article?.querySelectorAll('div[dir="auto"]')||[]].find(n=>
        !n.closest('a,button,[role="button"]')&&n.innerText.trim()):
      find('#article-root .markdown-body,.article__main__content,[itemprop="articleBody"],.entry-content,.post-content,.devsite-article-body')||article;
    const by=sky?find('a[href^="/profile/"]:not(:has(img))'):find('[class*="status_header__name"],.devsite-article-body a[href*="/authors/"],.author-info-block .username,.nickname,.author .name,.AuthorInfo-name,#js_name,[rel="author"]');
    const author=(by?.innerText||find('.meta')?.innerText.match(/By:\s*([^\n,]+)/)?.[1]||
      document.querySelector('meta[name="author"]')?.content||'').trim().split('\n')[0].split(/\s+关注(?:\s|$)/)[0].trim();
    const time=find('time,#publish_time,.ContentItem-time,.date');
    const date=time?.getAttribute('datetime')||time?.innerText?.trim()||'';
    const permalink=sky?find('a[href*="/post/"]')?.href:time?.closest('a')?.href||find('a[href*="/answer/"]')?.href;
    const url=!main&&permalink&&new URL(permalink).origin===location.origin?permalink:location.href;
    const title=(sky||mast?author:find('#activity-name,#detail-title,h1,h2')?.innerText?.trim())||document.title;
    const gallery=red?'.swiper-slide img,.note-slider img,.media-container img':mast?'.media-gallery img,[class*="media_gallery"] img,[class*="mediaGallery"] img':
      sky?'img[src*="/img/feed_thumbnail/"],img[src*="/img/feed_fullsize/"]':'';
    const extra=gallery&&article?article.querySelectorAll(gallery):document.contentType.startsWith('image/')?document.images:[];
    const {text:full,images:sources,offsets}=readFlow(body,extra);
    const warnings=[];
    if(!full&&!sources.length)warnings.push('未读到正文，可选择文字或保存链接');
    if(full.length>200000)warnings.push('正文仅保留前 20 万字');
    if(sources.length>20)warnings.push('共 '+sources.length+' 张，预览前 20 张');
    const folded=!!find('.ContentItem-expandButton');
    if(folded)warnings.push('正文有折叠，请先展开');
    if(body===article&&!main&&!exact&&!clicked&&candidates.length>1&&!selection)warnings.push('已选择可见面积最大的帖子，请核对');
    return {url,author,date,title:title.slice(0,100),selection:selection.slice(0,200000),blocked:folded||!full&&!sources.length,
      text:full.slice(0,200000).trimEnd(),images:sources.slice(0,20),offsets:offsets.slice(0,20),warning:warnings.join(' · ')};
  };
})();
