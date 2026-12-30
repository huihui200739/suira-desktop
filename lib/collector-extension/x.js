'use strict';
(()=>{
  if(typeof globalThis.suiraXMounted==='function'){globalThis.suiraXMounted();return;}
  document.querySelectorAll('[data-suira-action]').forEach(n=>n.remove());
  const {roots,rootOf,articleRoot,cell,actionBar,identity}=globalThis.suiraTimeline;
  const mounted=new WeakMap();
  function mount(article){
    if(!article||article.parentElement?.closest(articleRoot)||article.matches(cell)&&article.querySelector(articleRoot))return;
    const {anchor,group:bar}=actionBar(article);
    const group=bar||(identity(article)&&article);
    if(!group)return;
    const prior=mounted.get(article);
    if(prior?.isConnected&&(prior.parentNode===group||prior._bar===group&&group.nextElementSibling===prior))return;
    prior?.remove();
    group.querySelectorAll('[data-suira-action]').forEach(node=>node.remove());
    const holder=document.createElement('span');
    holder.setAttribute('data-suira-action','');
    holder.style.cssText='display:inline-flex;align-items:center;flex:none;margin-inline-start:4px';
    const inline=bar&&getComputedStyle(group).display.includes('flex')&&!getComputedStyle(group).flexDirection.startsWith('column');
    if(!inline)holder.style.cssText+=';display:flex;width:fit-content;margin:4px 10px 6px auto';
    holder.style.color=inline&&anchor?getComputedStyle(anchor).color:'#428cff';
    holder.style.flexShrink='0';
    const shadow=holder.attachShadow({mode:'closed'});
    const css=document.createElement('style');
    css.textContent=`
      button{font:600 12px/1 system-ui,sans-serif;display:flex;gap:3px;align-items:center;background:transparent;
        color:inherit;white-space:nowrap;border:0;border-radius:20px;cursor:pointer;padding:6px}
      :host([data-compact]) b{display:none}
      button:hover,button:focus-visible{background:#428eff23;color:#3589ee}
      button:disabled{cursor:progress;opacity:.65}svg{width:17px;height:17px}
      button[data-done]{color:#16ab82}button[data-done] b{font-size:11px}
      output{position:absolute;z-index:2147483647;inset:auto 16px 24px auto;max-width:min(340px,80vw);
        font:500 14px/1.6 system-ui,sans-serif;background:#202634;color:white;border-radius:16px;
        box-shadow:0 4px 24px #0002;padding:10px 16px}
      output:empty{display:none}@media(max-width:420px){b{display:none}}
    `;
    holder.style.position='relative';
    const button=document.createElement('button'),tip=document.createElement('output');
    tip.style.cssText='bottom:100%;right:0;min-width:min(265px,68vw);white-space:normal';
    button.type='button';
    button.title='收进随序当前任务 · 在浏览器扩展中切换任务';
    button.setAttribute('aria-label','收集整条帖子到随序');
    const label=document.createElement('b');
    label.textContent='随序';
    const icon=document.createElementNS('http://www.w3.org/2000/svg','svg');
    const path=document.createElementNS(icon.namespaceURI,'path');
    icon.setAttribute('viewBox','0 0 24 24');
    icon.style.cssText='fill:none;stroke:currentColor;stroke-width:1.85;stroke-linejoin:round;stroke-linecap:round';
    path.setAttribute('d','M12 3v11m-4-4 4 4 4-4M4 14v5a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5');
    icon.append(path);
    button.append(icon,label);
    let timer;
    button.onclick=async event=>{
      event.preventDefault();event.stopPropagation();
      if(!event.isTrusted||button.disabled)return;
      clearTimeout(timer);
      delete button.dataset.done;
      tip.textContent='';label.textContent='…';button.disabled=true;
      try{
        const first=globalThis.suiraExtract(null,article);
        let post=first;
        for(let i=0;post.loading&&i<2;i++){
          await new Promise(resolve=>setTimeout(resolve,350));
          post=globalThis.suiraExtract(null,article);
          if(!article.isConnected||post.url!==first.url)throw Error('帖子已变化，请重新收集');
        }
        const {url,text,images,offsets,title,author,date,warning,blocked,video}=post;
        if(blocked&&!post.needsDetail)throw Error(warning);
        if(post.overflow)throw Error('超过 64 张配图，请在扩展中选择配图');
        if(!/\/status\/\d+(?:$|[/?#])/.test(url))throw Error('请点进这条帖子后再收集');
        if(post.needsDetail)tip.textContent='正在读取原帖全文…';
        const result=await chrome.runtime.sendMessage({type:'post',detail:post.needsDetail,article:post.article,post:{url,text,images,offsets,title,author,date}});
        tip.textContent='';
        if(result.error)throw Error(result.error);
        if(result.ok){
          button.dataset.done='';
          label.textContent=result.duplicate?'已收过':'已收进';
          if(result.failed)tip.textContent=result.failed+' 张配图未收进，请重试';
          else if(video||post.loading)tip.textContent=warning;
          button.title=(result.duplicate?'已收过':'已收进')+'「'+result.title+'」';
        }else label.textContent='随序';
      }catch(error){
        tip.textContent=chrome.runtime?.id&&error.message&&!error.message.includes('Receiving end')?error.message:'请刷新页面后重试';
        label.textContent='随序';
      }finally{
        button.disabled=false;
        timer=setTimeout(()=>{button.title='收进随序当前任务 · 在浏览器扩展中切换任务';tip.textContent='';delete button.dataset.done;label.textContent='随序';},4200);
      }
    };
    shadow.append(css,button,tip);
    mounted.set(article,holder);
    group.append(holder);
    if(inline&&group.scrollWidth>group.clientWidth+1)holder.dataset.compact='';
    if(inline&&group.scrollWidth>group.clientWidth+1){
      holder.style.display='flex';
      holder.style.margin='4px 10px 6px auto';
      delete holder.dataset.compact;
      group.after(holder);
      holder._bar=group;
    }
  }
  const pending=new Set();
  let frame;
  function queue(article){
    pending.add(article);
    frame??=requestAnimationFrame(()=>{
      for(const item of pending)if(item.isConnected)mount(item);
      pending.clear();frame=null;
    });
  }
  function scan(){for(const a of roots())queue(a);}
  const observer=new MutationObserver(records=>{
    if(!chrome.runtime?.id){dispose();return;}
    for(const {target,addedNodes} of records){
      const article=rootOf(target);
      if(article)queue(article);
      for(const node of addedNodes){
        if(node.nodeType!==1||node.hasAttribute('data-suira-action'))continue;
        if(node.matches(articleRoot+','+cell))queue(node);
        node.querySelectorAll(articleRoot+','+cell).forEach(queue);
      }
    }
  });
  function dispose(){
    observer.disconnect();cancelAnimationFrame(frame);
    document.querySelectorAll('[data-suira-action]').forEach(n=>n.remove());
    globalThis.suiraXMounted=false;
    chrome.runtime?.onMessage?.removeListener(onMessage);
  }
  function onMessage(msg){if(msg?.type==='hideX')dispose();}
  chrome.runtime.onMessage.addListener(onMessage);
  globalThis.suiraXMounted=scan;
  scan();
  observer.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['role','data-testid','href','data-href']});
})();
