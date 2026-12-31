'use strict';
(() => {
  const el=id=>document.getElementById(id);
  const trigger=el('settings-find');
  const dialog=document.createElement('dialog');
  dialog.id='settings-finder';
  dialog.setAttribute('aria-label','搜索设置');
  dialog.innerHTML='<form><input type="search" autocomplete="off" aria-label="输入设置名称" placeholder="搜索设置，如截图、翻译、备份"><button type="button" aria-label="关闭搜索">Esc</button></form><div role="listbox" aria-label="匹配设置"></div><footer>↑ ↓ 选择　 Enter 定位</footer>';
  document.body.append(dialog);
  const field=dialog.querySelector('input'), list=dialog.querySelector('[role=listbox]');
  field.setAttribute('role','combobox');
  field.setAttribute('aria-expanded','true');
  field.setAttribute('aria-controls',list.id='settings-results');
  const categories={general:'通用',data:'数据',shortcuts:'快捷键',ai:'AI 与语音'};
  let index=[],results=[],active=0;
  const searchable = [
    '.setting-title b', '.setting-row b', '.shortcut-edit-copy b', 'label > b',
    'details:not(.setting-help-inline) > summary', '.setting-disclosure-body > b', '.voice-launch-title b',
    '#tour-replay', '#setting-voice-open', '#voice-test-fn', '#web-guide-settings', '#reset-window-size'
  ].join(',');
  function collect() {
    index=[];
    const seen=new Set();
    for (const card of document.querySelectorAll('.settings-grid > [data-category]')) {
      const tab=card.dataset.category;
      const title=card.querySelector('.setting-title b')?.textContent.trim();
      for(const label of card.querySelectorAll(searchable)) {
        const caption=label.querySelector('b') || label;
        const name=caption.textContent.trim().replace(/\s+/g,' ').slice(0,52);
        const key=tab+' '+name;
        if (!name || !categories[tab] || seen.has(key)) continue;
        seen.add(key);
        const hint=(name.includes('图片存储')?' 截图 保存目录 路径 迁移 ': '')+
          (/识字|文字识别/.test(name)?' OCR ':'')+(/快捷键/.test(name)?' 热键 改键 ':'');
        index.push({tab,name,label,group:title && title!==name ? title : categories[tab],key:(key+hint+' '+(label.querySelector('small')?.textContent || '')+' '+categories[tab]).toLowerCase()});
      }
    }
  }
  function mark(i) {
    if (!results.length) return;
    active=(i+results.length)%results.length;
    [...list.children].forEach((node,n)=>node.setAttribute('aria-selected',String(n===active)));
    const current=list.children[active];
    field.setAttribute('aria-activedescendant',current.id);
    current.scrollIntoView({block:'nearest'});
  }
  function openResult(i) {
    const entry=results[i];
    if (!entry) return;
    dialog.close();
    window.SuiraSettingsTab(entry.tab);
    for(let p=entry.label.parentElement;p;p=p.parentElement) if(p.tagName==='DETAILS') p.open=true;
    const row=entry.label.closest('.setting-row,.shortcut-edit-row,.voice-position,.voice-launch-title,summary,button,.setting-disclosure-body > b,.setting-card') || entry.label;
    if (!row.hasAttribute('tabindex') && row.tabIndex < 0) row.tabIndex=-1;
    row.focus({preventScroll:true});
    row.scrollIntoView({block:'center'});
    row.classList.add('find-hit');
    setTimeout(()=>row.classList.remove('find-hit'),1800);
  }
  function render() {
    const q=field.value.trim().toLowerCase();
    results=index.filter(entry=>q.split(/\s+/).every(term=>entry.key.includes(term)))
      .sort((a,b)=>Number(b.name.toLowerCase().includes(q))-Number(a.name.toLowerCase().includes(q)));
    list.replaceChildren();
    field.removeAttribute('aria-activedescendant');
    results.forEach((entry,i)=>{
      const row=document.createElement('button');
      row.id='setting-match-'+i;
      row.type='button';
      row.tabIndex=-1;
      row.setAttribute('role','option');
      const name=document.createElement('span'),group=document.createElement('small');
      name.textContent=entry.name;
      group.textContent=entry.group;
      row.append(name,group);
      row.onclick=()=>openResult(i);
      list.append(row);
    });
    if (!results.length) list.textContent='未找到匹配项，试试更短的关键词';
    mark(0);
  }
  trigger.onclick=()=>{
    collect();
    field.value='';
    dialog.showModal();
    field.focus();
    render();
  };
  dialog.querySelector('button').onclick=()=>dialog.close();
  dialog.onclose=()=>{index=[];results=[];list.replaceChildren();};
  field.oninput=render;
  dialog.querySelector('form').onsubmit=event=>{event.preventDefault();openResult(active);};
  document.addEventListener('keydown',event=>{
    if (event.isComposing) return;
    if(dialog.open) {
      event.stopImmediatePropagation();
      if(event.key==='Escape'){event.preventDefault();dialog.close();}
      if(event.key==='ArrowDown'||event.key==='ArrowUp'){event.preventDefault();mark(active+(event.key==='ArrowDown'?1:-1));}
    } else if(event.ctrlKey && event.key.toLowerCase()==='f' && el('page-settings').classList.contains('is-active')) {
      event.preventDefault();event.stopImmediatePropagation();trigger.click();
    }
  },true);
})();

(() => {
  const el=id=>document.getElementById(id);
  const grid=el('library-grid'),bar=el('collection-batch'),select=el('library-select'),pager=el('collection-pager');
  const selected=new Map();
  let rows=[],busy=false,stop=false;
  function paint() {
    const enabled=!bar.hidden;
    const updateCards = enabled || grid.classList.contains('selecting');
    grid.classList.toggle('selecting',enabled);
    if (updateCards) for(const card of grid.querySelectorAll('.library-card')) {
      const checked=selected.has(card.dataset.id);
      card.classList.toggle('chosen',checked);
      let check=card.querySelector('.collection-check');
      if (!enabled) {check?.remove();continue;}
      if(!check){
        check=document.createElement('button');
        check.type='button';
        check.className='collection-check';
        check.setAttribute('aria-label','选择 '+card.querySelector('b')?.textContent);
        card.append(check);
      }
      check.setAttribute('aria-pressed',String(checked));
      check.textContent=checked?'✓':'';
    }
    if (!busy) bar.querySelector('b').textContent='已选 '+selected.size+' 项';
    const hasImage=[...selected.values()].includes('image');
    for (const button of bar.querySelectorAll('button')) {
      const name=button.dataset.batch;
      if(name!=='stop') button.disabled=busy || (name==='ocr'&&!hasImage) || (name==='page'?!rows.length:!selected.size);
    }
    bar.querySelector('[data-batch=page]').textContent=rows.length && rows.every(row=>selected.has(row.id))?'取消本页':'全选本页';
    select.disabled=busy;
  }
  function sync(items,result) {
    rows=items;
    pager.hidden=!(result?.pages>1);
    if(result) {
      el('collection-jump').max=result.pages;
      el('collection-jump').value=result.page+1;
      pager.querySelector('span').textContent=' / '+result.pages+' 页';
      el('collection-prev').disabled=!result.page;
      el('collection-next').disabled=result.page+1>=result.pages;
    }
    paint();
  }
  function toggle(row,on) {
    if(!on) selected.delete(row.id);
    else if(selected.size<300) selected.set(row.id,row.kind);
    else showGlobalToast('一次最多选择 300 项','error');
  }
  grid.addEventListener('click',event=>{
    const card=event.target.closest('.library-card');
    if(bar.hidden || !card) return;
    event.preventDefault(); event.stopImmediatePropagation();
    if(busy) return;
    const row=rows.find(item=>item.id===card.dataset.id);
    if(row) toggle(row,!selected.has(row.id));
    paint();
  },true);
  select.onclick=()=>{
    bar.hidden=!bar.hidden;
    select.textContent=bar.hidden?'多选':'完成';
    select.setAttribute('aria-pressed',String(!bar.hidden));
    if(bar.hidden) selected.clear();
    paint();
  };
  const layouts=document.querySelectorAll('.gallery-layout button');
  const search=el('library-search');
  const allPlaceholder=search.placeholder;
  for (const button of layouts) button.onclick=()=>{
    grid.dataset.arrange=button.dataset.arrange;
    for (const option of layouts) option.setAttribute('aria-pressed',String(option===button));
  };
  for (const button of document.querySelectorAll('.collection-views button')) button.onclick=()=>{
    collectionView=button.dataset.view;
    el('library-heading').textContent=button.textContent.trim();
    for(const node of button.parentElement.children) node.setAttribute('aria-pressed',String(node===button));
    const filters=el('library-filters');
    filters.hidden=collectionView==='duplicates'||collectionView==='captures';
    search.placeholder=filters.hidden?'搜索图片内容、标签或来源':allPlaceholder;
    // Cleanup is library-wide, independent of the current view.
    el('library-clear').hidden=collectionView!=='recent';
    if (filters.hidden && state.filter!=='all') filters.querySelector('[data-filter=all]').click();
    el('main-scroll').scrollTop=0;
    updateCollection();
  };
  const from=el('dates-from'),to=el('dates-to'),custom=el('dates-custom');
  function setDates(button) {
    const manual=button===custom;
    el('date-range').hidden=!manual;
    custom.setAttribute('aria-expanded',String(manual));
    for(const option of button.parentElement.children) option.setAttribute('aria-pressed',String(option===button));
    const today=new Date();
    const midnight=(offset)=>new Date(today.getFullYear(),today.getMonth(),today.getDate()+offset).getTime();
    const days=Number(button.dataset.days);
    if(!manual) from.value=to.value='';
    const start=from.value ? new Date(from.value+'T00:00:00') : null;
    const end=to.value ? new Date(to.value+'T00:00:00') : null;
    if(start && end && start>end) {
      to.value=from.value;
      end.setTime(start.getTime());
      showGlobalToast('结束日期已调整到开始日期','success');
    }
    collectionDates.from=start ? start.getTime() : days ? midnight(1-days) : null;
    collectionDates.until=end ? end.setDate(end.getDate()+1) : days ? midnight(1) : null;
    el('main-scroll').scrollTop=0;
    updateCollection();
  }
  const resetDates=()=>setDates(document.querySelector('.collection-dates [data-days="0"]'));
  el('dates-clear').onclick=resetDates;
  for(const option of document.querySelectorAll('.collection-dates button')) option.onclick=()=>setDates(option);
  from.onchange=to.onchange=()=>setDates(custom);
  el('collection-jump').onkeydown=event=>{
    if(event.key==='Enter'){
      event.preventDefault();
      const page=event.target.valueAsNumber;
      if(Number.isInteger(page) && page>=1 && page<=collectionResult.pages) turn(page-1-collectionPage);
      else event.target.reportValidity();
    }
  };
  async function turn(delta) {
    collectionPage=Math.max(0,Math.min(collectionResult.pages-1,collectionPage+delta));
    await refreshLibrary();
    el('main-scroll').scrollTop=0;
  }
  el('collection-prev').onclick=()=>turn(-1);
  el('collection-next').onclick=()=>turn(1);
  bar.onclick=async event=>{
    const action=event.target.closest('button')?.dataset.batch;
    if(action==='stop') {stop=true;return;}
    if(!action || busy) return;
    if(action==='page'){
      const on=!rows.every(row=>selected.has(row.id));
      for(const row of rows) toggle(row,on);
      paint();return;
    }
    const ids=[...selected.keys()];
    busy=true;stop=false;paint();
    const cancel=bar.querySelector('[data-batch=stop]');
    try {
      if(action==='ocr') {
        const images=ids.filter(id=>selected.get(id)==='image');
        if(!images.length) throw Error('请先选择图片');
        cancel.hidden=false;
        let done=0,failed=0;
        for(const id of images) {
          if(stop) break;
          bar.querySelector('b').textContent='识字 '+(done+failed+1)+' / '+images.length;
          try {
            const result=await window.suira.ocr.recognizeItem(id,true);
            if(!result?.ok) throw Error();
            done++;
          } catch {failed++;}
        }
        showGlobalToast((stop?'已停止，':'')+'识字成功 '+done+' 张，失败 '+failed+' 张',failed?'error':'success');
        await refreshLibrary();
      } else {
        const result=await window.suira.content.batch({action,ids});
        if(result.canceled) return;
        if(!result.ok) throw Error(result.error);
        if (action==='remove') {
          selected.clear();
          showGlobalToast('已将 '+result.count+' 项素材移入回收站，可从托盘撤销删除','success');
          await refreshLibrary();
          return;
        }
        const verb={export:'导出',favorite:'收藏',unfavorite:'取消收藏'}[action];
        showGlobalToast('已'+verb+' '+result.count+' 项'+(result.failed?'，失败 '+result.failed+' 项':''),result.failed?'error':'success');
        if(!result.failed) selected.clear();
      }
    }catch(error){showGlobalToast(error.message,'error');}
    finally{busy=false;cancel.hidden=true;paint();}
  };
  window.SuiraCollection={sync,paint,resetDates};
})();
