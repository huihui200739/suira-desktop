'use strict';
(()=>{
  if(globalThis.suiraXMounted)return;
  globalThis.suiraXMounted=true;
  const selector='article[data-testid="tweet"]';
  const mounted=new WeakMap();
  function mount(article){
    const anchor=article.querySelector('[data-testid="like"],[data-testid="unlike"],[data-testid="reply"]');
    const group=anchor?.closest('[role="group"]')||article.querySelector('[role="group"]');
    if(!group||group.closest(selector)!==article)return;
    const prior=mounted.get(article);
    if(prior?.parentNode===group)return;
    prior?.remove();
    const holder=document.createElement('span');
    holder.setAttribute('data-suira-action','');
    holder.style.cssText='display:inline-flex;align-items:center;flex:none;margin-inline-start:4px';
    if(anchor)holder.style.color=getComputedStyle(anchor).color;
    const shadow=holder.attachShadow({mode:'closed'});
    const css=document.createElement('style');
    css.textContent=`
      button{font:600 12px/1 system-ui,sans-serif;display:flex;gap:3px;align-items:center;background:transparent;
        color:inherit;white-space:nowrap;border:0;border-radius:20px;cursor:pointer;padding:6px}
      button:hover,button:focus-visible{background:#428eff23;color:#3589ee}
      button:disabled{cursor:progress;opacity:.65}svg{width:17px;height:17px}
      button[data-done]{color:#16ab82}
      output{position:fixed;z-index:2147483647;inset:auto 16px 24px auto;max-width:min(340px,80vw);
        font:500 14px/1.6 system-ui,sans-serif;background:#202634;color:white;border-radius:16px;
        box-shadow:0 4px 24px #0002;padding:10px 16px}
      output:empty{display:none}@media(max-width:600px){b{display:none}}
    `;
    const button=document.createElement('button'),tip=document.createElement('output');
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
        const {url,text,images,title,author,date,warning}=globalThis.suiraExtract(null,article);
        if(warning)throw Error(warning);
        if(!/\/status\/\d+(?:$|[/?#])/.test(url))throw Error('请点进这条帖子后再收集');
        const result=await chrome.runtime.sendMessage({type:'post',post:{url,text,images,title,author,date}});
        if(result.error)throw Error(result.error);
        if(result.ok){
          button.dataset.done='';
          label.textContent=result.duplicate?'已收过':'已收进';
        }else label.textContent='随序';
      }catch(error){
        tip.textContent=chrome.runtime?.id&&error.message&&!error.message.includes('Receiving end')?error.message:'请刷新页面后重试';
        label.textContent='随序';
      }finally{
        button.disabled=false;
        timer=setTimeout(()=>{tip.textContent='';delete button.dataset.done;label.textContent='随序';},4200);
      }
    };
    shadow.append(css,button,tip);
    mounted.set(article,holder);
    group.append(holder);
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
  const observer=new MutationObserver(records=>{
    if(!chrome.runtime?.id){dispose();return;}
    for(const {target,addedNodes} of records){
      const article=target.closest?.(selector);
      if(article)queue(article);
      for(const node of addedNodes){
        if(node.nodeType!==1)continue;
        if(node.matches(selector))queue(node);
        else if(!article)node.querySelectorAll(selector).forEach(queue);
      }
    }
  });
  function dispose(){
    observer.disconnect();cancelAnimationFrame(frame);
    document.querySelectorAll(selector).forEach(a=>mounted.get(a)?.remove());
    globalThis.suiraXMounted=false;
    chrome.runtime?.onMessage?.removeListener(onMessage);
  }
  function onMessage(msg){if(msg?.type==='hideX')dispose();}
  chrome.runtime.onMessage.addListener(onMessage);
  document.querySelectorAll(selector).forEach(queue);
  observer.observe(document.documentElement,{childList:true,subtree:true});
})();
