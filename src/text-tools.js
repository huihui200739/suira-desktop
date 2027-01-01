'use strict';
(() => {
  const $ = id => document.getElementById(id), api = window.suira;
  let mode='convert',revision=0,modeRevision=0,busy=false,currentResult=false,providerReady=false;
  let autoTimer,composing=false,preferredTarget='zh',targetChosen=false,selectionPaste=false,requestedTarget='';
  const history=[];
  let cleared=null;
  let edited=false, delivering=false;
  const sourceField = $('tool-source');
  let sourceBaseline = sourceField.value;
  const sourceChanged = () => sourceField.value !== sourceBaseline;
  function setSource(value) {
    sourceField.value = value;
    sourceBaseline = sourceField.value;
  }
  const historyChanged = () => history.some(step => step.edited || step.source !== step.sourceBaseline);
  function allowReplace(includeSource = false, resetHistory = false) {
    if (resetHistory && historyChanged()) {
      return window.confirm('载入新内容并清空处理历史？当前和之前步骤中未保存的修改将丢失。');
    }
    const dirtySource = includeSource && sourceChanged();
    if (!edited && !dirtySource) return true;
    const what = dirtySource ? (edited ? '原文和结果' : '原文') : '结果';
    return window.confirm('替换手动修改的' + what + '？未保存的修改将丢失。');
  }
  window.addEventListener('beforeunload', event => {
    if (!edited && !sourceChanged() && !historyChanged()) return;
    event.preventDefault();
    event.returnValue=false;
  });
  const message=(text,error=false,copied=false)=>{$('tool-status').textContent=text;$('tool-status').dataset.error=String(error);if(!error&&copied)window.SuiraUI?.copyFeedback($('tool-status'));};
  function invalidate(){clearTimeout(autoTimer);++revision;busy=false;currentResult=false;}
  const quick=$('quick-convert');
  quick.onclick=event=>{
    const op=event.target.dataset.op;
    if(!op)return;
    const select=$('operation');
    select.value=op;
    select.dispatchEvent(new Event('change',{bubbles:true}));
  };
  $('live-convert').onchange=()=>{
    schedule();
    message($('live-convert').checked ? '已开启实时预览' : '按 Ctrl + Enter 转换');
  };
  function counts(){
    quick.hidden=mode!=='convert';
    for(const button of quick.querySelectorAll('[data-op]'))button.setAttribute('aria-pressed',String(button.dataset.op===$('operation').value));
    $('source-count').textContent=$('tool-source').value.length.toLocaleString()+' 字';$('result-count').textContent=$('tool-result').value.length.toLocaleString()+' 字';
    const unavailable=delivering||!currentResult||!$('tool-result').value.trim()||busy;
    $('tool-content').dataset.ready=String(!unavailable);
    $('tool-copy').disabled=$('tool-paste').disabled=unavailable;$('tool-next').hidden=unavailable;$('tool-back').hidden=!history.length;
    $('tool-run').disabled=busy||!$('tool-source').value.trim()||(mode==='translate'&&!providerReady);
    $('tool-clear').hidden=!$('tool-source').value&&!$('tool-result').value;
    $('tool-restore').hidden=!cleared;
  }
  async function run(){
    clearTimeout(autoTimer);const text=$('tool-source').value;if(!text.trim()||busy||(mode==='translate'&&!providerReady))return;
    if (!allowReplace()) { currentResult=true; counts(); return; }
    const token=++revision;busy=true;currentResult=false;message(mode==='translate'?'正在翻译…':'正在整理…');counts();
    try{
      const result=mode==='translate'?await api.translate.run({text,source:$('source-language').value,target:$('target-language').value}):await api.textTools.transform(text,$('operation').value);
      if(token!==revision)return;if(!result?.ok)throw Error(result?.error||'处理失败');
      edited=false;
      $('tool-result').value=result.text||'';currentResult=true;message(selectionPaste?'结果已就绪 · Enter 替换原选区，Shift+Enter 换行':mode==='translate'?'已翻译':'已转换');
    }catch(error){if(token===revision){currentResult=edited;message(error.message,true);}}finally{if(token===revision){busy=false;counts();}}
  }
  function schedule(){
    clearTimeout(autoTimer);
    if (edited) {
      currentResult=true;
      counts();
      message('已保留手动修改。按 Ctrl+Enter 重新处理。');
      return;
    }
    const source=$('tool-source').value;
    if(mode==='convert'&&!composing&&$('live-convert').checked&&source.trim()&&source.length<=20000)autoTimer=setTimeout(run,280);
    if(mode==='translate'&&providerReady&&!composing&&$('tool-source').value.trim())autoTimer=setTimeout(run,500);}
  async function setMode(next,process=true){
    if (!allowReplace()) { $('tab-'+mode).focus(); return; }
    edited=false;
    cleared=null;
    invalidate();mode=next==='translate'?'translate':'convert';const token=revision,generation=++modeRevision;
    window.history.replaceState(null,'','text-tools.html?mode='+mode);document.title='随序 · 文字工具';$('tool-title').textContent='文字工具';
    $('tool-mark').innerHTML=window.SuiraToolArt?.render('translate')||'';
    document.querySelectorAll('[data-tool-mode]').forEach(button=>{const active=button.dataset.toolMode===mode;button.setAttribute('aria-selected',String(active));button.tabIndex=active?0:-1;});
    $('tool-content').setAttribute('aria-labelledby','tab-'+mode);$('language-capsule').hidden=mode!=='translate';$('tool-configure').hidden=mode!=='translate';$('operation-label').hidden=mode!=='convert';
    $('tool-result').placeholder=mode==='translate'?'译文会显示在这里':'转换后可直接在这里编辑';
    $('tool-run').textContent=mode==='translate'?'翻译':'转换';$('result-label').textContent=mode==='translate'?'译文':'转换结果';$('tool-hint').textContent=mode==='translate'?'Ctrl + Enter 立即翻译':'Ctrl + Enter 转换';
    $('tool-result').value='';counts();
    if(mode==='translate'){
      providerReady=false;counts();
      try{const status=await api.translate.status();if(generation!==modeRevision)return;providerReady=Boolean(status.configured);preferredTarget=status.target||'zh';const selected=$('target-language').value;
        const targets=status.targets?.length?status.targets:[{code:'zh',label:'中文'},{code:'en',label:'英语'}];$('target-language').replaceChildren(...targets.map(entry=>new Option(entry.label,entry.code)));
        const desired = requestedTarget || (targetChosen ? selected : '');
        if (desired && targets.some(entry => entry.code === desired)) {
          $('target-language').value = desired;
          targetChosen = true;
        } else {
          $('target-language').value = SuiraTranslateLanguage.defaultTarget($('tool-source').value, preferredTarget);
        }
        requestedTarget = '';
        message(providerReady?'输入后自动翻译':'请先在设置中下载离线翻译包');
      }catch(error){if(generation!==modeRevision)return;message(error.message,true);}
    }else message('');
    counts();if(process&&generation===modeRevision){if(token===revision)await run();else schedule();}
  }
  async function load(payload){
    if (!allowReplace(!payload.switchOnly, !payload.switchOnly)) return;
    edited=false;
    selectionPaste=payload.selectionPaste===true;
    requestedTarget=typeof payload.target==='string'?payload.target.trim():'';
    if(payload.switchOnly){if(requestedTarget)targetChosen=true;await setMode(payload.mode);return;}
    invalidate();history.length=0;targetChosen=Boolean(requestedTarget);setSource(payload.text||'');$('operation').value=payload.operation||'compact';const job=setMode(payload.mode);$('tool-source').focus();await job;
  }
  document.addEventListener('pointerdown', event => {
    for(const menu of document.querySelectorAll('.text-source-menu[open]')) {
      if(!menu.contains(event.target)) menu.open=false;
    }
  });
  $('tool-run').onclick=run;$('operation').onchange=()=>{invalidate();counts();run();};
  for(const id of ['source-language','target-language'])$(id).onchange=()=>{if(id==='target-language')targetChosen=true;invalidate();run();};
  $('tool-source').oninput=()=>{if(!edited&&mode==='convert')$('tool-result').value='';cleared=null;invalidate();if(!targetChosen&&mode==='translate')$('target-language').value=SuiraTranslateLanguage.defaultTarget($('tool-source').value,preferredTarget);message(mode==='translate'?(providerReady?'输入结束后自动翻译…':'请先在设置中下载离线翻译包'):'');counts();schedule();};
  $('tool-source').addEventListener('compositionstart',()=>{composing=true;invalidate();counts();});$('tool-source').addEventListener('compositionend',()=>{composing=false;$('tool-source').oninput();});
  $('tool-result').oninput=()=>{edited=Boolean($('tool-result').value);invalidate();cleared=null;currentResult=true;counts();};
  const sourceMenu=$('tool-image').closest('details');
  $('tool-clear').onclick=()=>{
    cleared={source:sourceField.value,sourceBaseline,result:$('tool-result').value,currentResult,edited};
    edited=false;
    invalidate();sourceMenu.open=false;setSource('');$('tool-result').value='';message('已清空');counts();sourceField.focus();
  };
  $('tool-restore').onclick=()=>{
    if(!cleared)return;
    const snapshot=cleared;cleared=null;invalidate();
    sourceField.value=snapshot.source;sourceBaseline=snapshot.sourceBaseline;$('tool-result').value=snapshot.result;currentResult=snapshot.currentResult;edited=snapshot.edited;
    message('已恢复原文和结果');counts();$('tool-source').focus();
  };
  function replaceInput(text) {
    if (!allowReplace(true)) {
      message('已保留当前内容');
      sourceField.focus();
      return false;
    }
    edited=false;
    setSource(text);
    sourceField.oninput();
    return true;
  }
  $('tool-clipboard').onclick=async()=>{
    const token=revision;
    try{const clip=await api.workspace.clipboard();if(token!==revision)return;if(!clip?.ok)throw Error(clip?.error||'无法读取剪贴板');if(!clip.text?.trim()){message('剪贴板里没有文字');return;}if(replaceInput(clip.text)&&mode==='convert')run();}
    catch(error){if(token===revision)message(error.message,true);}
  };
  $('tool-capture').onclick=async()=>{invalidate();counts();try{const result=await api.textTools.capture({mode,text:$('tool-source').value,operation:$('operation').value});if(!result?.ok)throw Error(result?.error||'无法开始截图');}catch(error){message(error.message,true);}};
  $('tool-image').onclick=async()=>{
    sourceMenu.open=false;clearTimeout(autoTimer);const token=++revision;busy=true;message('正在从最近图片提取文字…');counts();
    try {
      const items=await api.content.list({limit:1,kinds:['image']});
      if(token!==revision)return;
      if(!items?.length)throw Error('还没有图片，先截图或将图片加入素材库');
      const result=await api.ocr.recognizeItem(items[0].id);
      if(token!==revision)return;
      if(!result?.ok || !result.output?.text?.trim())throw Error(result?.error||'未识别到文字，已保留当前内容');
      busy=false;
      if(replaceInput(result.output.text))await run();
    } catch(error) {
      if(token===revision)message(error.message,true);
    } finally {
      if(token===revision){busy=false;counts();}
    }
  };
  $('swap-languages').onclick=()=>{if(!currentResult||!allowReplace(true))return;const previous=sourceField.value,source=$('source-language').value,target=$('target-language').value;edited=false;setSource($('tool-result').value);$('source-language').value=target;$('target-language').value=source==='auto'?(SuiraTranslateLanguage.detectLang(previous)==='zh'?'zh':'en'):source;targetChosen=true;invalidate();run();};
  for(const button of document.querySelectorAll('[data-tool-mode]')){
    button.onclick=()=>{if(button.dataset.toolMode!==mode)setMode(button.dataset.toolMode);};
    button.onkeydown=event=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;event.preventDefault();const next=event.key==='Home'?'translate':event.key==='End'?'convert':mode==='translate'?'convert':'translate';$('tab-'+next).focus();setMode(next);};
  }
  for(const button of document.querySelectorAll('[data-next-mode]'))button.onclick=async()=>{
    if(!currentResult||!$('tool-result').value.trim())return;history.push({mode,edited,source:sourceField.value,sourceBaseline,result:$('tool-result').value,operation:$('operation').value,sourceLang:$('source-language').value,targetLang:$('target-language').value});
    edited=false;
    $('tool-next').open=false;setSource($('tool-result').value);await setMode(button.dataset.nextMode);
  };
  $('tool-back').onclick=async()=>{if(!history.length||!allowReplace(true))return;edited=false;const previous=history.pop();sourceField.value=previous.source;sourceBaseline=previous.sourceBaseline;$('operation').value=previous.operation;const job=setMode(previous.mode,false),token=revision;await job;if(token!==revision)return;$('source-language').value=previous.sourceLang;$('target-language').value=previous.targetLang;$('tool-result').value=previous.result;edited=previous.edited;currentResult=true;counts();message('已回到上一步');};
  async function copy(paste=false){const text=$('tool-result').value;if(!currentResult||!text.trim()||delivering||busy)return;
    const token=revision;
    window.suiraIcons?.copied($('tool-copy'),false);
    delivering=true;
    counts();
    try {
      const saved=await api.content.addText({text,title:mode==='translate'?'译文':'转换后的文字',source:mode==='translate'?'translate':'derived'});if(!saved?.ok)throw Error(saved?.error||'保存结果失败');
      if(token!==revision)return;
      edited=false;
      const result=paste?await api.returnTo.commit({itemId:saved.item.id,intent:'return-and-paste'}):await api.actions.run(saved.item.id,'output.copy');if(!result?.ok)throw Error(result?.error||(paste?'未能粘贴，请复制结果后手动粘贴。':'未能复制，请重试。'));
      if(token===revision&&!paste)window.suiraIcons?.copied($('tool-copy'));
      if(token===revision)message(result.message||(paste?'已粘回原处':'结果已复制'),false,!paste);
    } catch(error) {
      if(token===revision)message(error.message,true);
    } finally {
      delivering=false;
      counts();
    }
  }
  $('tool-copy').onclick=()=>copy();$('tool-paste').onclick=()=>copy(true);$('tool-configure').onclick=()=>api.textTools.configure();$('tool-min').onclick=()=>api.window.minimize();$('tool-max').onclick=()=>api.window.maximize();$('tool-close').onclick=()=>{clearTimeout(autoTimer);api.window.close();};
  document.addEventListener('keydown',event=>{
    if(event.isComposing || event.repeat)return;
    if(event.ctrlKey&&event.shiftKey&&event.code==='KeyC'){event.preventDefault();$('tool-copy').click();return;}
    if((event.ctrlKey||event.metaKey)&&event.key==='Enter'){event.preventDefault();run();}
    else if(selectionPaste&&!event.target.closest('button,select,[role=combobox]')&&event.key==='Enter'&&!event.shiftKey&&!event.altKey&&currentResult&&!busy){event.preventDefault();copy(true);}
    else if(event.key==='Escape'){
      // 先收起「更多原文操作 / 接着处理」等浮层，再关窗口；
      // 否则菜单开着按 Esc 会直接销毁窗口，未保存的原文和结果一起丢掉。
      const layer=document.querySelector('details[open], dialog[open], [popover]:popover-open');
      if(layer){event.preventDefault();if(layer.tagName==='DETAILS')layer.open=false;else if(typeof layer.hidePopover==='function')layer.hidePopover();else if(typeof layer.close==='function')layer.close();return;}
      api.window.close();
    }
  });window.addEventListener('pagehide',()=>clearTimeout(autoTimer));
  api.textTools.onInput(payload=>load(payload).catch(error=>message(error.message,true)));api.textTools.initial().then(load).catch(error=>message(error.message,true));
})();
