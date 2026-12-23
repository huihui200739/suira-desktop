'use strict';

// The workbench and the quick panel use the same modal and persisted plan.
// Practice runs entirely on the illustration and never requests a screenshot.
(() => {
  const dialog = document.getElementById('panel-guide');
  if (!dialog) return;
  const glyph = path => '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.7"><path d="'+path+'"/></svg>';
  const crop = glyph('M3 8V5q0-2 2-2h3m8 0h3q2 0 2 2v3m0 8v3q0 2-2 2h-3m-8 0H5q-2 0-2-2v-3M7 7h10v10H7z');
  const mic = glyph('M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0zM5 11v1a7 7 0 0 0 14 0v-1m-7 8v3');
  const arrow = glyph('M4 12h16m-6-6 6 6-6 6');
  const check = glyph('m5 12 4 4L19 6');
  const scenes = {
    balanced:['日常办公','提取截图文字，整理段落，去掉空行。','M3 7h18v13H3zM9 7V4h6v3M3 12q9 4 18 0m-9 0v3'],
    developer:['开发编程','格式化 JSON、提取链接，把常用操作放到数字键。','m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16'],
    designer:['视觉设计','截图取色、钉图对照，随时提取图片中的文字。','m3 3 15 4 3 8-6 6-8-3zM3 3l8 8m0 2a2 2 0 1 0 4 0 2 2 0 1 0-4 0m2 6 6-6'],
    minimal:['极简截图','隐藏空白键位，只显示已绑定的工具。','M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6m5-7h8v8H8z'],
    study:['学习阅读','提取课程截图中的文字，整理段落和参考链接。','M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5Q16 3 12 6v14']
  };
  const titles = ['欢迎使用随序','试着框选一片风景','你最常用电脑做什么？','设置快捷键与离线模型'];
  const captions = ['截图、提字、语音输入，常用工具就在手边。','在上方拖动鼠标，练习截图。这里不会读取真实屏幕。','随序会补充常用工具，保留你已绑定的键位。','下载可选，稍后也能在「设置 → AI 与语音」中管理。'];
  const actions = ['开始体验','下一步','下一步','完成设置'];
  const $ = id => dialog.querySelector('#'+id);
  let step = 0, chosen, previous, pending = false, opening = false, onFinish, pointer, data, settings;
  let dismissed = false;
  function mount() {
    if ($('guide-title')) return;
    dialog.innerHTML = `
      <div class="guide-card">
        <header class="tour-bar">
          <span class="tour-brand"><img src="../assets/suira-icon-runtime.png" alt="">随序</span>
          <button type="button" id="guide-close">跳过引导</button>
        </header>
        <div class="tour-art" id="tour-art">
          <div class="tour-keys" aria-hidden="true">
            <span>${crop}</span><img src="../assets/suira-icon-runtime.png" alt=""><span>${mic}</span>
          </div>
          <button type="button" id="tour-practice" aria-label="框选练习，按回车或单击查看示范" hidden>
            <i id="tour-box"><b></b><b></b><b></b><b></b></i>
            <span id="tour-result">${check} 已框选</span>
          </button>
        </div>
        <div class="tour-main">
          <section class="tour-copy" aria-live="polite" aria-atomic="true">
            <h2 id="guide-title"></h2><p id="tour-caption"></p>
          </section>
          <section id="tour-scenes" hidden>
            <div id="guide-presets" role="group" aria-label="使用场景"></div>
            <p id="tour-detail" aria-live="polite"></p>
          </section>
          <section id="tour-options" hidden>
            <label><span class="tour-symbol">${glyph('M2 5h20v14H2zM6 9h.1M10 9h.1M14 9h.1M18 9h.1M8 15h8')}</span><span><b>全局快捷键</b><small id="tour-chord"></small></span><input id="guide-global-toggle" type="checkbox" role="switch"></label>
            <label><span class="tour-symbol">${glyph('M2 12q10-15 20 0-10 15-20 0zm7 0a3 3 0 1 0 6 0 3 3 0 1 0-6 0')}</span><span><b>键位速览</b><small>轻点 Alt 打开面板，按住预览键位。</small></span><input id="guide-peek-toggle" type="checkbox" role="switch"></label>
            <div id="tour-models" hidden>
              <span class="tour-symbol">${glyph('M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5')}</span>
              <span><b>离线模型</b><small id="tour-model-info" role="status"></small></span>
              <button type="button" id="tour-download">一键下载</button>
            </div>
            <p id="tour-note" role="status"></p>
          </section>
          <p id="tour-error" role="alert" hidden></p>
        </div>
        <footer class="tour-foot">
          <button id="tour-back" type="button">${arrow}上一步</button>
          <div id="tour-progress" role="progressbar" aria-label="引导进度" aria-valuemin="1" aria-valuemax="4"><i></i><i></i><i></i><i></i></div>
          <button id="guide-apply" type="button"><span></span>${arrow}</button>
        </footer>
      </div>`;
    $('guide-close').onclick = skip;
    $('tour-back').onclick = () => go(step-1);
    $('guide-apply').onclick = () => step < 3 ? go(step+1) : save(false);
    $('guide-global-toggle').onchange = refreshOptions;
    dialog.oncancel = event => { event.preventDefault(); skip(); };
    dialog.addEventListener('pointerdown', () => dialog.classList.remove('tour-keyboard'),true);
    dialog.addEventListener('keydown', event => {
      dialog.classList.add('tour-keyboard');
      event.stopPropagation();
      if (event.key === 'Escape') { event.preventDefault(); skip(); }
      if (event.repeat && ['Enter',' '].includes(event.key)) event.preventDefault();
    });
    wirePractice();
  }
  function wirePractice() {
    const pad = $('tour-practice'), box = $('tour-box');
    const position = (x,y,w,h) => Object.assign(box.style, {
      left:x+'%',top:y+'%',width:w+'%',height:h+'%'
    });
    const reset = () => { pointer = null; pad.dataset.phase = 'idle'; position(35,25,30,51); };
    function finish() {
      pad.dataset.phase = 'done';
      $('guide-title').textContent = '框选成功';
      $('tour-caption').textContent = '正式截图时，框选后按 Enter 就能复制。再拖一次可以重选。';
    }
    const demo = () => { position(30,19,42,65); finish(); };
    pad.onpointerdown = e => {
      if (e.button !== 0 || !e.isPrimary || pointer) return;
      const rect = pad.getBoundingClientRect();
      pointer = {id:e.pointerId,rect,x:e.clientX-rect.left,y:e.clientY-rect.top};
      pad.setPointerCapture(e.pointerId);
      pad.dataset.phase = 'drawing';
      position(0,0,0,0);
    };
    pad.onpointermove = e => {
      if (pointer?.id !== e.pointerId) return;
      const {rect,x,y} = pointer;
      const dx = Math.min(rect.width,Math.max(0,e.clientX-rect.left));
      const dy = Math.min(rect.height,Math.max(0,e.clientY-rect.top));
      const w = Math.abs(dx-x), h = Math.abs(dy-y);
      pointer.valid = w >= 12 && h >= 12;
      position(100*Math.min(x,dx)/rect.width,100*Math.min(y,dy)/rect.height,100*w/rect.width,100*h/rect.height);
    };
    pad.onpointerup = e => {
      if (pointer?.id !== e.pointerId) return;
      pad.onpointermove(e);
      if (pointer.valid) finish(); else demo();
      pointer = null;
    };
    pad.onpointercancel = () => { reset(); $('guide-title').textContent=titles[1]; $('tour-caption').textContent=captions[1]; };
    pad.onclick = e => { if (e.detail === 0) demo(); };
    pad.resetDemo = reset;
  }
  function refreshOptions() {
    const enabled = $('guide-global-toggle').checked;
    const conflicts = data.conflictPreview?.filter(e=>e.state==='conflict') || [];
    $('guide-peek-toggle').disabled = !enabled;
    $('tour-note').textContent = !enabled ? '关闭时，可以双击系统托盘里的随序图标。'
      : conflicts.length ? '检测到 '+conflicts.length+' 个快捷键冲突。已占用的键不会被抢占，可在设置中改键。'
      : '启用后，Alt 组合键可能影响其他应用的菜单快捷键。';
  }
  function select(id) {
    chosen = id;
    for (const btn of $('guide-presets').children) btn.setAttribute('aria-pressed',String(btn.dataset.presetId===id));
    $('tour-detail').textContent = scenes[id]?.[1] || '';
  }
  let packTimer, packRevision = 0, packNotice = '';
  async function updateDownloads() {
    const revision = ++packRevision;
    clearTimeout(packTimer);
    const api = window.suira?.models;
    if (step !== 3 || !dialog.open || !api?.installMissing) return;
    const button = $('tour-download'), info = $('tour-model-info');
    $('tour-models').hidden = false;
    button.disabled = true;
    try {
      const packs = await api.status();
      if (revision !== packRevision || !dialog.open) return;
      const missing = packs.filter(p => !p.ready);
      const busy = packs.find(p => p.downloading);
      const amount = Math.ceil(missing.reduce((n,p) => n + p.size, 0) / 1e6);
      button.textContent = busy ? (busy.batch ? '暂停' : '下载中') : !missing.length ? '已就绪' : packNotice ? '继续下载' : '一键下载';
      info.textContent = busy ? busy.label + '  ' + Math.floor(busy.received / busy.size * 100) + '%，完成设置后继续下载'
        : !missing.length ? '听写、翻译与写作均可在本机运行' : packNotice || missing.map(p => p.label).join('、') + '（约 ' + amount + ' MB）';
      button.disabled = busy ? !busy.batch : !missing.length;
      button.onclick = async () => {
        button.disabled = true;
        packNotice = '';
        try {
          const task = busy ? api.cancelBatch() : api.installMissing();
          packTimer = setTimeout(updateDownloads, 180);
          const result = await task;
          if (result?.cancelled) packNotice = '下载已暂停，已下载的部分会保留';
          else if (result?.error) packNotice = result.error;
        } catch { packNotice = '下载失败，请检查网络后重试'; }
        void updateDownloads();
      };
      if (busy) packTimer = setTimeout(updateDownloads, 500);
    } catch {
      info.textContent = '暂时无法读取模型状态';
      button.textContent = '重试';
      button.disabled = false;
      button.onclick = updateDownloads;
    }
  }

  function go(next) {
    if (pending || next < 0 || next > 3) return;
    const direction = step > next ? -1 : 1;
    const swap = (step < 2) !== (next < 2);
    step = next;
    dialog.dataset.step = next;
    $('guide-title').textContent = titles[next];
    $('tour-caption').textContent = captions[next];
    $('guide-apply').querySelector('span').textContent = actions[next];
    $('tour-back').disabled = next === 0;
    $('tour-practice').hidden = next !== 1;
    if (next===1) $('tour-practice').resetDemo();
    $('tour-scenes').hidden = next !== 2;
    $('tour-options').hidden = next !== 3;
    void updateDownloads();
    $('tour-error').hidden = true;
    const progress = $('tour-progress');
    progress.setAttribute('aria-valuenow',next+1);
    [...progress.children].forEach((el,i)=>el.classList.toggle('current',i===next));
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const main = dialog.querySelector('.tour-main');
      main.getAnimations().forEach(a=>a.cancel());
      main.animate([{opacity:0,transform:'translateX('+direction*14+'px)'},{opacity:1,transform:'none'}],{duration:swap?360:230,easing:'cubic-bezier(.2,.75,.25,1)'});
    }
    dialog.querySelector('.tour-main').scrollTop = 0;
    $('guide-apply').focus({preventScroll:true});
  }
  function errorMessage(text) {
    $('tour-error').hidden = false;
    $('tour-error').textContent = text;
    $('tour-error').scrollIntoView({block:'nearest'});
  }
  function skip() { return save(true); }
  async function save(skipped) {
    if (pending || !dialog.open) return;
    pending = true;
    const controls = [...dialog.querySelectorAll('input:enabled,button:enabled')];
    controls.forEach(el=>el.disabled=true);
    try {
      const result = skipped ? await window.suira.settings.update({panelGuideSeen:true})
        : await window.suira.onboarding.apply({presetId:chosen,enableGlobalShortcuts:$('guide-global-toggle').checked,altHoldPeek:$('guide-peek-toggle').checked});
      if (!result?.ok) throw Error(result?.error || '未能保存，请重试。');
      dismissed = true;
      dialog.close();
      dialog.hidden = true;
      if (previous?.isConnected) previous.focus({preventScroll:true});
      if (!skipped) await onFinish?.(result);
    } catch (err) {
      if (dialog.open) errorMessage(err.message || '保存失败，请重试。');
    } finally {
      pending = false;
      controls.forEach(el=>el.disabled=false);
      if (dialog.open) (skipped ? $('guide-close') : $('guide-apply')).focus();
    }
  }
  async function open({automatic=false,trigger=document.activeElement,finish,canShow}={}) {
    if (opening || pending || dialog.open || (automatic && dismissed)) return;
    opening = true;
    try {
      settings = await window.suira.settings.get();
      if (automatic && (!settings || settings.panelGuideSeen)) return;
      mount();
      previous = trigger;
      onFinish = finish;
      data = await window.suira.onboarding.presets();
      if (Array.isArray(data)) data = {presets:data};
      if (!data?.presets?.length) throw Error('无法读取引导配置，请稍后重试。');
      const host = $('guide-presets');
      host.replaceChildren();
      for (const plan of data.presets) {
        const [name,,icon] = scenes[plan.id] || [plan.name,'','M4 4h16v16H4z'];
        const btn = document.createElement('button');
        btn.type='button';
        btn.className='guide-preset-card';
        btn.dataset.presetId=plan.id;
        btn.innerHTML = glyph(icon)+'<span></span>';
        btn.querySelector('span').textContent = name;
        btn.onclick = () => select(plan.id);
        host.append(btn);
      }
      select(data.presets.find(p=>p.id===settings.onboardingPreset)?.id || data.presets[0].id);
      $('guide-global-toggle').checked = settings.panelGuideSeen ? data.globalEnabled===true : true;
      $('guide-peek-toggle').checked = data.altHoldPeek !== false;
      const capture = data.conflictPreview?.find(item=>item.name==='capture');
      $('tour-chord').textContent = capture && !['conflict','protected','duplicate'].includes(capture.state)
        ? '在其他应用中按 '+capture.accelerator.replaceAll('+',' + ')+' 截图。' : '在其他应用中也能使用随序快捷键。';
      refreshOptions();
      if (canShow && !canShow()) return;
      dialog.classList.remove('tour-keyboard');
      dialog.hidden = false;
      dialog.showModal();
      go(0);
    } finally { opening = false; }
  }
  window.SuiraTour = { open, skip };
})();
