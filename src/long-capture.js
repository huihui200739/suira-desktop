'use strict';
(() => {
  const api=window.suira.longCapture;
  const sizeEl=document.getElementById('long-size');
  const messageEl=document.getElementById('long-message');
  const autoScrollEl=document.getElementById('long-autoscroll');
  const pauseEl=document.getElementById('long-pause');
  const finishEl=document.getElementById('long-finish');
  const cancelEl=document.querySelector('[data-command="cancel"]');
  const buttons=[...document.querySelectorAll('[data-command]')];
  let current={frames:0,width:0,height:0,paused:false,stopped:false,autoScrolling:false,stage:'preparing',message:''};
  let pending='';
  let canceling=false;
  const motion=matchMedia('(prefers-reduced-motion: reduce)');
  const dot=document.querySelector('.hud-dot');
  let frameCue;
  motion.addEventListener('change',()=>frameCue?.cancel());

  function setBusy(button, active) {
    if (!button) return;
    if (active) button.setAttribute('aria-busy','true');
    else button.removeAttribute('aria-busy');
  }

  let proHintUntil=0;
  function render(next) {
    if(!next)return;
    const before=current.frames;
    current={...current,...next};
    const frames=Number(current.frames)||0;
    const busy=pending==='finish'||current.stage==='finishing';
    const scrolling=Boolean(current.autoScrolling)&&!current.paused&&!busy&&!current.stopped;
    sizeEl.textContent=frames>0?`${frames} 段 · ${current.width} × ${current.height}`:'正在准备';
    let message=current.message || (frames ? '滚动采集，按 Enter 完成并复制。' : '正在准备滚动采集…');
    sizeEl.title=Number.isFinite(current.overlap)?'上次拼接重叠 '+current.overlap+'% · 重新对齐 '+(current.realignments||0)+' 次':'';
    if(current.stage==='misaligned') message='画面未对齐。请往回滚动一点，让两段画面有重叠，再点「继续」。';
    document.body.classList.toggle('is-finishing',busy);
    document.body.classList.toggle('is-paused',Boolean(current.paused)&&!busy);
    document.body.classList.toggle('is-preparing',current.stage==='preparing');
    document.body.classList.toggle('is-misaligned',current.stage==='misaligned');
    document.body.classList.toggle('is-autoscrolling',scrolling);
    if(autoScrollEl){
      autoScrollEl.hidden=frames<1||Boolean(current.stopped);
      const locked=!scrolling&&!current.canAutoScroll;
      autoScrollEl.textContent=scrolling?'暂停滚动':'自动滚动';
      autoScrollEl.classList.toggle('is-pro-only',locked);
      autoScrollEl.title=locked?'Pro 专享 · 免费版可直接滚动鼠标拼接':'';
      autoScrollEl.setAttribute('aria-label',locked?'自动滚动，Pro 专享':autoScrollEl.textContent);
      if(locked&&performance.now()<proHintUntil&&!current.paused&&!current.stopped)message='自动滚动需 Pro。直接滚动鼠标即可免费拼接，回车完成。';
      autoScrollEl.classList.toggle('is-scrolling',scrolling);
      autoScrollEl.setAttribute('aria-pressed',String(scrolling));
    }
    pauseEl.hidden=frames<1||Boolean(current.stopped);
    const pauseLabel=document.getElementById('long-pause-label');
    if(pauseLabel)pauseLabel.textContent=current.paused?'继续':'暂停';
    else pauseEl.textContent=current.paused?'继续':'暂停';
    pauseEl.dataset.command=current.paused?'resume':'pause';
    if (busy) message='正在拼接并复制长截图…';
    if (canceling) message='正在取消长截图…';
    if (messageEl.textContent!==message) messageEl.textContent=message;
    setBusy(finishEl,busy);
    setBusy(pauseEl,!busy && (pending==='pause'||pending==='resume'));
    setBusy(autoScrollEl,!busy && pending==='autoscroll');
    setBusy(cancelEl,canceling);
    for(const button of buttons) {
      const blocked=button===cancelEl ? canceling : Boolean(pending)||busy||canceling;
      if (blocked) button.setAttribute('aria-disabled','true');
      else button.removeAttribute('aria-disabled');
    }
    pauseEl.disabled=busy;
    if (autoScrollEl) autoScrollEl.disabled=busy;
    finishEl.disabled=busy||frames<1;
    if (motion.matches||busy||current.paused||current.stopped||canceling) frameCue?.cancel();
    else if (frames>before) {
      frameCue?.cancel();
      frameCue=dot.animate([{transform:'scale(1)'},{transform:'scale(1.4)'},{transform:'scale(1)'}],
        {id:'long-frame',duration:180,easing:'ease-out'});
    }
  }

  async function run(command,button) {
    if (!button || button.hidden || button.disabled || button.getAttribute('aria-disabled')==='true') return;
    const heavy=command==='finish';
    if (command==='cancel') canceling=true;
    else pending=command;
    render(current);
    let failure = '';
    try {
      const result=command==='autoscroll'&&typeof api.toggleAutoScroll==='function'
        ? await api.toggleAutoScroll()
        : await api.command(command);
      if(result?.code==='PRO_REQUIRED') { current.canAutoScroll=false; proHintUntil=performance.now()+4200; }
      if (result?.ok === false && result.code !== 'PRO_REQUIRED' && !result.canceled) {
        failure=result.error || '操作未完成，请重试。';
      }
    } catch {
      failure=heavy ? '未能复制长截图，请再次点击「完成并复制」。' : '操作未完成，请重试。';
    } finally {
      if (command==='cancel') canceling=false;
      else pending='';
      render(current);
      if (failure && !canceling && current.stage!=='finishing') messageEl.textContent=failure;
    }
  }

  for(const button of buttons)button.addEventListener('click',event=>{
    event.preventDefault();
    run(button.dataset.command,button);
  });

  // 工具条现在可以拿到焦点（旧版 focusable:false + 每帧隐藏导致按钮点不动），
  // 键盘同样能操作：Esc 取消，空格暂停/继续，回车完成。
  document.addEventListener('keydown',event=>{
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.repeat && ['Escape',' ','Enter'].includes(event.key)) { event.preventDefault(); return; }
    if (event.target?.closest?.('button') && event.key !== 'Escape') return;
    if(event.key==='Escape'){event.preventDefault();run('cancel',cancelEl);}
    else if(event.key===' '){event.preventDefault();run(current.paused?'resume':'pause',pauseEl);}
    else if(event.key==='Enter'){event.preventDefault();run('finish',finishEl);}
  });

  // A pushed frame can arrive before the initial state request resolves.
  let receivedState=false;
  api.onState(state=>{if(state){receivedState=true;render(state);}});
  api.state().then(state=>{if(!receivedState&&state)render(state);}).catch(()=>{});
})();
