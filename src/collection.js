(() => {
  const api=window.suira?.collection;
  if(!api)return;
  const el=id=>document.getElementById('collect-'+id);
  const tool=document.documentElement.dataset.tool;
  if(tool)return;
  const menu=el('menu'),trigger=el('open');
  let timer;
  async function refresh(){
    const {active,hasSummary}=await api.status();
    el("review").hidden=!!active||!hasSummary;
    clearTimeout(timer);
    const left=active?.until?Math.max(0,Math.ceil((active.until-Date.now())/60000)):0;
    const title=active?'连续收进「'+active.title+'」'+(left?' · '+left+' 分钟':''):'收集前选择任务';
    trigger.querySelector('span').textContent=active?'收集中 · '+active.title:'随手收集';
    trigger.classList.toggle('collecting',!!active);
    trigger.title=el('heading').textContent=title;
    el('end').hidden=!active;
    el('policy').textContent=active?.auto?(active.paused?'自动收集已暂停，仍可主动收集。':'正在自动收集外部复制内容，可在收集条暂停。'):
      '单次收集先选任务。连续收集期间，内容直接收进选好的任务。';
    if(left&&!document.hidden)timer=setTimeout(refresh,30000);
  }
  menu.addEventListener('toggle',async()=>{
    if(!menu.matches(':popover-open'))return;
    const {right,bottom}=trigger.getBoundingClientRect();
    menu.style.top=(bottom+6)+'px';
    menu.style.right=Math.max(12,Math.min(innerWidth-330,innerWidth-right))+'px';
    refresh();
    const [keys,settings]=await Promise.all([window.suira.shortcuts.get(),window.suira.settings.get()]);
    for(const [id,name] of [['clip','collect'],['region','collectCapture']]){
      const key=el(id).querySelector('kbd');
      key.textContent=keys.globalEnabled&&keys.status?.[name]?.ok?keys.bindings[name]||'':'';
      key.hidden=!key.textContent;
    }
    el('tip').textContent=!keys.globalEnabled?'全局快捷键已关闭，可在设置里开启。':
      settings.collectSelection!==false?'使用快捷键时优先收集选区。收集后可改放或撤销。':'收集后可在提示中改放或撤销。';
  });
  menu.addEventListener('click',async event=>{
    const button=event.target.closest('button');
    if(!button)return;
    menu.hidePopover();
    if(button===el('clip'))await api.clipboard();
    else if(button===el('region')){
      const result=await window.suira.capture.start({intent:'shelf'});
      if(!result.ok&&!result.canceled)showGlobalToast(result.error||'截图未启动','error');
    }else if(button===el('settings'))openStandaloneSettings('shortcuts');
    else if(button===el('review'))await api.control('review');
    else if(button===el('end'))await api.session('',0);
    else if(button.hasAttribute('data-minutes'))await api.session('pick',Number(button.dataset.minutes));
  });
  api.onChanged(refresh);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh();});
  refresh();
})();
