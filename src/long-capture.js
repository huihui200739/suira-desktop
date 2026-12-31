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
  let busy=false;

  let proHintUntil=0;
  function render(next) {
    if(!next)return;
    current={...current,...next};
    const frames=Number(current.frames)||0;
    const scrolling=Boolean(current.autoScrolling);
    sizeEl.textContent=frames>0?`${frames} 段 · ${current.width} × ${current.height}`:'正在准备';
    messageEl.textContent=busy ? '正在拼接并复制长截图…' : current.message || (frames ? '滚动采集，按 Enter 完成并复制。' : '正在准备滚动采集…');
    sizeEl.title=Number.isFinite(current.overlap)?'上次拼接重叠 '+current.overlap+'% · 重新对齐 '+(current.realignments||0)+' 次':'';
    if(current.stage==='misaligned' && !busy) messageEl.textContent='画面未对齐。请往回滚动一点，让两段画面有重叠，再点「继续」。';
    // 准备阶段/暂停/对不上分别用不同颜色提示，但都不锁按钮：
    // 之前只要有命令在跑就禁用全部按钮，取消和继续一起失效，用户只能干等。
    document.body.classList.toggle('is-paused',Boolean(current.paused));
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
      if(locked&&performance.now()<proHintUntil&&!current.paused&&!current.stopped)messageEl.textContent='自动滚动需 Pro。直接滚动鼠标即可免费拼接，回车完成。';
      autoScrollEl.classList.toggle('is-scrolling',scrolling);
      autoScrollEl.setAttribute('aria-pressed',String(scrolling));
    }
    pauseEl.hidden=frames<1||Boolean(current.stopped);
    const pauseLabel=document.getElementById('long-pause-label');
    if(pauseLabel)pauseLabel.textContent=current.paused?'继续':'暂停';
    else pauseEl.textContent=current.paused?'继续':'暂停';
    pauseEl.dataset.command=current.paused?'resume':'pause';
    pauseEl.disabled=busy;
    if (autoScrollEl) autoScrollEl.disabled=busy;
    finishEl.disabled=busy||frames<1;
    cancelEl.disabled=false;
  }

  async function run(command,button) {
    if (button?.hidden || button?.disabled || (busy && command !== 'cancel')) return;
    const heavy=command==='finish';
    if (heavy) {
      busy=true;
      finishEl.setAttribute('aria-busy','true');
      render(current);
    }
    let failure = '';
    try {
      const result=command==='autoscroll'&&typeof api.toggleAutoScroll==='function'
        ? await api.toggleAutoScroll()
        : await api.command(command);
      if(result?.code==='PRO_REQUIRED') { current.canAutoScroll=false; proHintUntil=performance.now()+4200; render(current); }
      if (result?.ok === false && result.code !== 'PRO_REQUIRED' && !result.canceled) {
        failure=result.error || '操作未完成，请重试。';
      }
    } catch {
      failure=heavy ? '未能复制长截图，请再次点击「完成并复制」。' : '操作未完成，请重试。';
    } finally {
      if (heavy) {
        busy=false;
        finishEl.removeAttribute('aria-busy');
        render(current);
      }
      if (failure) messageEl.textContent=failure;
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

  api.onState(render);
  api.state().then(state=>{if(state)render(state);}).catch(()=>{});
})();
