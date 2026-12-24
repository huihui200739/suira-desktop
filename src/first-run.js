'use strict';

// Unified onboarding experience for both the standalone desktop stage window
// (onboarding.html) and the inline modal inside quickpanel / workbench.
// Practice runs entirely on the mock card and never requests a real screenshot.
(() => {
  const dialog = document.getElementById('panel-guide');
  if (!dialog) return;

  const glyph = path =>
    '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.7"><path d="' + path + '"/></svg>';
  const arrow = glyph('M4 12h16m-6-6 6 6-6 6');
  const check = glyph('m5 12 4 4L19 6');
  const soundOnIcon = glyph('M11 5 6 9H3v6h3l5 4V5zm4.5 3.5a5 5 0 0 1 0 7m2.8-9.8a9 9 0 0 1 0 12.6');
  const soundOffIcon = glyph('M11 5 6 9H3v6h3l5 4V5zm11 4-6 6m0-6 6 6');

  const HERO_KEYS = [
    { key: 'Alt', sub: '面板', tip: '轻点 Alt 打开随手面板，按住可随时预览键位' },
    { key: 'C', sub: '截图', tip: 'Alt + C · 随时框选截图、离线提字与精准取色' },
    { key: 'V', sub: '剪贴', tip: 'Alt + V · 呼出底部剪贴板历史条，随手回粘' },
    { key: 'K', sub: '浮引岛', tip: 'Alt + K · 屏幕顶部暂存文件与图片，跨应用直拖' }
  ];

  const scenes = {
    balanced: [
      '日常办公',
      '提取截图文字、整理段落、去掉空行，保留完整 38 键记忆。',
      'M3 7h18v13H3zM9 7V4h6v3M3 12q9 4 18 0m-9 0v3',
      [['Alt+1', '提字整理'], ['Alt+2', '去空行简体'], ['Alt+C', '截图提字'], ['Alt+V', '剪贴板'], ['Alt+K', '浮引岛']]
    ],
    developer: [
      '开发编程',
      '数字键直达 JSON 格式化与链接去重，搭配文本转换和 Markdown 文档。',
      'm7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',
      [['Alt+1', 'JSON 格式化'], ['Alt+2', '提取链接'], ['Alt+3', '提字整理'], ['Alt+X', '文本转换'], ['Alt+M', '文档工作台']]
    ],
    designer: [
      '视觉设计',
      '聚焦截图取色、改图美化、钉图对照，以及浮引岛素材暂存。',
      'm3 3 15 4 3 8-6 6-8-3zM3 3l8 8m0 2a2 2 0 1 0 4 0 2 2 0 1 0-4 0m2 6 6-6',
      [['Alt+C', '截图取色'], ['Alt+I', '改图美化'], ['Alt+P', '桌面钉图'], ['Alt+G', '滚动长截图'], ['Alt+K', '浮引岛']]
    ],
    minimal: [
      '极简截图',
      '开启紧凑面板，隐藏空白键位，只保留最高频的核心工具。',
      'M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6m5-7h8v8H8z',
      [['Alt+C', '截图提字'], ['Alt+P', '桌面钉图'], ['Alt+V', '剪贴板'], ['紧凑', '已隐藏空键'], ['盲打', '全局有效']]
    ],
    study: [
      '学习阅读',
      '一键提取课程截图文字、合并断行转简体，并汇总参考链接。',
      'M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5Q16 3 12 6v14',
      [['Alt+1', '提字整理'], ['Alt+2', '转简体'], ['Alt+3', '参考链接'], ['Alt+C', '课程截图'], ['Alt+M', '笔记文档']]
    ]
  };

  const titles = ['欢迎使用随序', '试着框选卡片内容', '你最常用电脑做什么？', '确认快捷键与离线能力'];
  const captions = [
    '截图、提字、剪贴板与浮引岛，常用工具就在指尖。',
    '在上方卡片拖动鼠标框选，体验提字与取色反馈（不读取真实屏幕）。',
    '点击场景，看看你的随序键位会自动配成什么样。',
    '已完成智能预检，离线模型可在后台静默下载，不打断使用。'
  ];
  const actions = ['开始体验', '下一步', '下一步', '完成设置'];

  const $ = id => dialog.querySelector('#' + id);
  const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Lightweight procedural WebAudio feedback (zero external audio files).
  const sound = (() => {
    let ctx = null;
    let muted = false;
    function ensure() {
      if (muted || reducedMotion()) return null;
      const Ctor = window.AudioContext || window.webkitAudioContext;
      if (!Ctor) return null;
      if (!ctx) ctx = new Ctor();
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      return ctx;
    }
    function tone(freq, endFreq, duration, gainPeak, type = 'triangle', delay = 0) {
      try {
        const audio = ensure();
        if (!audio) return;
        const now = audio.currentTime + delay;
        const osc = audio.createOscillator();
        const gain = audio.createGain();
        osc.type = type;
        osc.frequency.setValueAtTime(freq, now);
        osc.frequency.exponentialRampToValueAtTime(Math.max(40, endFreq), now + duration);
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.linearRampToValueAtTime(gainPeak, now + 0.008);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
        osc.connect(gain);
        gain.connect(audio.destination);
        osc.start(now);
        osc.stop(now + duration + 0.01);
      } catch {}
    }
    return {
      isMuted: () => muted,
      toggle() { muted = !muted; return muted; },
      pop() { tone(520, 290, 0.055, 0.05, 'triangle'); },
      shutter() {
        tone(880, 420, 0.045, 0.055, 'sine', 0);
        tone(1180, 740, 0.075, 0.045, 'triangle', 0.055);
      },
      complete() {
        tone(587.3, 587.3, 0.14, 0.045, 'sine', 0);
        tone(880, 880, 0.22, 0.05, 'sine', 0.09);
      }
    };
  })();

  let step = 0, chosen, previous, pending = false, opening = false, onFinish, pointer, data, settings;
  let dismissed = false;
  let isStandalone = false;
  let packTimer, packRevision = 0, packNotice = '';

  function renderHeroKeyMarkup() {
    const renderKey = (item, slot) =>
      `<button type="button" class="tour-hero-key" data-slot="${slot}" data-tip="${item.tip}" aria-label="${item.key} ${item.sub}">` +
      `<span class="tour-hero-key-shell" aria-hidden="true"><span class="tour-hero-key-face"><b>${item.key}</b><small>${item.sub}</small></span></span></button>`;
    const left = HERO_KEYS.slice(0, 2).map((item, i) => renderKey(item, i)).join('');
    const right = HERO_KEYS.slice(2, 4).map((item, i) => renderKey(item, i + 2)).join('');
    return `${left}<div class="tour-logo-orb" id="tour-logo-orb"><img src="../assets/suira-icon-runtime.png" alt=""></div>${right}`;
  }

  function mount() {
    if ($('guide-title')) return;
    dialog.innerHTML = `
      <div class="guide-card">
        <header class="tour-bar">
          <span class="tour-brand"><img src="../assets/suira-icon-runtime.png" alt="">随序 SUIRA</span>
          <div class="tour-bar-actions">
            <button type="button" id="tour-mute" class="tour-mute" aria-label="切换引导音效" aria-pressed="false" hidden>${soundOnIcon}</button>
            <button type="button" id="guide-close">跳过引导</button>
          </div>
        </header>
        <div class="tour-art" id="tour-art">
          <div class="tour-sheen" aria-hidden="true"></div>
          <div class="tour-keys" id="tour-keys">
            <div class="tour-stage-deck" id="tour-deck">${renderHeroKeyMarkup()}</div>
            <span class="tour-hero-hint" id="tour-hero-hint">悬停或轻点上方键帽，感受随序触感</span>
          </div>
          <button type="button" id="tour-practice" aria-label="框选练习，按回车或单击查看示范" hidden>
            <div class="tour-mock-scene" aria-hidden="true">
              <div class="tour-mock-card">
                <span class="tour-mock-tag">随序 · 模拟内容卡</span>
                <strong>下午 3:00 评审新版设计稿</strong>
                <span>截图后可直接离线提字、复制文本或钉在桌面。</span>
              </div>
              <div class="tour-mock-card">
                <span class="tour-mock-tag">设计师色卡</span>
                <strong>随序蓝 · 视觉主色</strong>
                <div class="tour-mock-swatches">
                  <i class="tour-swatch is-a"></i>
                  <i class="tour-swatch is-b"></i>
                  <i class="tour-swatch is-c"></i>
                </div>
              </div>
            </div>
            <i id="tour-box"><b></b><b></b><b></b><b></b><span class="tour-scan"></span><em id="tour-dims"></em></i>
            <span id="tour-result">${check}<span>已框选</span><em class="tour-result-pill" id="tour-result-ocr">提字：评审新版设计稿</em><em class="tour-result-pill" id="tour-result-color">色卡 · 随序蓝</em></span>
          </button>
        </div>
        <div class="tour-main">
          <section class="tour-copy" aria-live="polite" aria-atomic="true">
            <h2 id="guide-title"></h2><p id="tour-caption"></p>
          </section>
          <section id="tour-scenes" hidden>
            <div class="tour-keystage" id="tour-keystage" aria-label="当前场景键位预览"></div>
            <div id="guide-presets" role="group" aria-label="使用场景"></div>
            <p id="tour-detail" aria-live="polite"></p>
          </section>
          <section id="tour-options" hidden>
            <div class="tour-status-pill" id="tour-status-pill"><i class="tour-status-dot"></i><span id="tour-status-text">核心快捷键已就绪</span></div>
            <div class="tour-option-sheet">
              <label><span class="tour-symbol">${glyph('M2 5h20v14H2zM6 9h.1M10 9h.1M14 9h.1M18 9h.1M8 15h8')}</span><span><b>全局快捷键</b><small id="tour-chord"></small></span><input id="guide-global-toggle" type="checkbox" role="switch"></label>
              <label><span class="tour-symbol">${glyph('M2 12q10-15 20 0-10 15-20 0zm7 0a3 3 0 1 0 6 0 3 3 0 1 0-6 0')}</span><span><b>键位速览</b><small>轻点 Alt 打开面板，按住预览键位。</small></span><input id="guide-peek-toggle" type="checkbox" role="switch"></label>
              <div id="tour-models" hidden>
                <span class="tour-symbol">${glyph('M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5')}</span>
                <span class="tour-model-body"><b>离线模型（后台静默准备）</b><small id="tour-model-info" role="status"></small><div class="tour-model-track" id="tour-model-track" hidden><div class="tour-model-fill" id="tour-model-fill"></div></div></span>
                <button type="button" id="tour-download">一键下载</button>
              </div>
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
    $('tour-back').onclick = () => { sound.pop(); go(step - 1); };
    $('guide-apply').onclick = () => {
      if (step < 3) { sound.pop(); go(step + 1); }
      else save(false);
    };
    $('guide-global-toggle').onchange = () => { sound.pop(); refreshOptions(); };
    $('guide-peek-toggle').onchange = () => sound.pop();
    $('tour-mute').onclick = () => {
      const muted = sound.toggle();
      $('tour-mute').innerHTML = muted ? soundOffIcon : soundOnIcon;
      $('tour-mute').setAttribute('aria-pressed', String(muted));
      if (!muted) sound.pop();
    };
    dialog.oncancel = event => { event.preventDefault(); skip(); };
    dialog.addEventListener('pointerdown', () => dialog.classList.remove('tour-keyboard'), true);
    dialog.addEventListener('keydown', event => {
      dialog.classList.add('tour-keyboard');
      event.stopPropagation();
      if (event.key === 'Escape') { event.preventDefault(); skip(); }
      if (event.repeat && ['Enter', ' '].includes(event.key)) event.preventDefault();
    });
    wireHeroStage();
    wirePractice();
  }

  function wireHeroStage() {
    const art = $('tour-art');
    const deck = $('tour-deck');
    const orb = $('tour-logo-orb');
    const hint = $('tour-hero-hint');
    if (!art || !deck) return;
    // Keep parallax strictly on the non-interactive center logo orb so keycap hitboxes never shift under the pointer.
    art.addEventListener('pointermove', event => {
      if (step !== 0 || reducedMotion() || !orb) return;
      const rect = art.getBoundingClientRect();
      const nx = ((event.clientX - rect.left) / Math.max(1, rect.width) - 0.5) * 2;
      const ny = ((event.clientY - rect.top) / Math.max(1, rect.height) - 0.5) * 2;
      orb.style.setProperty('--orb-x', (nx * 4).toFixed(2) + 'px');
      orb.style.setProperty('--orb-y', (ny * 3).toFixed(2) + 'px');
    });
    art.addEventListener('pointerleave', () => {
      if (!orb) return;
      orb.style.setProperty('--orb-x', '0px');
      orb.style.setProperty('--orb-y', '0px');
    });
    deck.querySelectorAll('.tour-hero-key').forEach(btn => {
      const showTip = () => {
        if (hint) hint.textContent = btn.dataset.tip || '';
      };
      btn.addEventListener('pointerenter', showTip);
      btn.addEventListener('focus', showTip);
      btn.addEventListener('click', () => {
        showTip();
        sound.pop();
        btn.classList.remove('is-demo-hit');
        void btn.offsetWidth;
        btn.classList.add('is-demo-hit');
        setTimeout(() => btn.classList.remove('is-demo-hit'), 220);
      });
    });
  }

  function wirePractice() {
    const pad = $('tour-practice'), box = $('tour-box'), dims = $('tour-dims');
    const position = (x, y, w, h) => {
      Object.assign(box.style, { left: x + '%', top: y + '%', width: w + '%', height: h + '%' });
      const rect = pad.getBoundingClientRect();
      const pxW = Math.max(1, Math.round((rect.width || 660) * w / 100));
      const pxH = Math.max(1, Math.round((rect.height || 260) * h / 100));
      if (dims) dims.textContent = pxW + ' × ' + pxH;
    };
    const reset = () => {
      pointer = null;
      pad.dataset.phase = 'idle';
      position(22, 26, 46, 54);
    };
    function finish(xPercent) {
      pad.dataset.phase = 'done';
      sound.shutter();
      const ocrLabel = $('tour-result-ocr');
      const colorLabel = $('tour-result-color');
      if (ocrLabel && colorLabel) {
        const rightSide = xPercent > 52;
        ocrLabel.textContent = rightSide ? '提字：随序蓝 · 视觉主色' : '提字：评审新版设计稿';
        colorLabel.textContent = rightSide ? '取色：冰川青 · 暖琥珀' : '取色：随序蓝';
      }
      $('guide-title').textContent = '框选成功';
      $('tour-caption').textContent = '正式截图时，框选后按 Enter 直接复制，还能一键提字、取色或钉图。再拖一次可重选。';
    }
    const demo = () => { position(14, 24, 52, 58); finish(14); };
    pad.onpointerdown = e => {
      if (e.button !== 0 || !e.isPrimary || pointer) return;
      const rect = pad.getBoundingClientRect();
      pointer = { id: e.pointerId, rect, x: e.clientX - rect.left, y: e.clientY - rect.top, xPct: 20 };
      pad.setPointerCapture(e.pointerId);
      pad.dataset.phase = 'drawing';
      position(0, 0, 0, 0);
    };
    pad.onpointermove = e => {
      if (pointer?.id !== e.pointerId) return;
      const { rect, x, y } = pointer;
      const dx = Math.min(rect.width, Math.max(0, e.clientX - rect.left));
      const dy = Math.min(rect.height, Math.max(0, e.clientY - rect.top));
      const w = Math.abs(dx - x), h = Math.abs(dy - y);
      pointer.valid = w >= 12 && h >= 12;
      pointer.xPct = 100 * Math.min(x, dx) / rect.width;
      position(pointer.xPct, 100 * Math.min(y, dy) / rect.height, 100 * w / rect.width, 100 * h / rect.height);
    };
    pad.onpointerup = e => {
      if (pointer?.id !== e.pointerId) return;
      pad.onpointermove(e);
      if (pointer.valid) finish(pointer.xPct);
      else demo();
      pointer = null;
    };
    pad.onpointercancel = () => {
      reset();
      $('guide-title').textContent = titles[1];
      $('tour-caption').textContent = captions[1];
    };
    pad.onclick = e => { if (e.detail === 0) demo(); };
    pad.resetDemo = reset;
  }

  function renderKeystage(id, animate = true) {
    const host = $('tour-keystage');
    if (!host) return;
    const caps = scenes[id]?.[3] || scenes.balanced[3];
    const isMinimal = id === 'minimal';
    host.replaceChildren();
    caps.forEach(([chord, label], index) => {
      const cap = document.createElement('div');
      cap.className = 'tour-mini-cap' + (isMinimal && index >= 3 ? ' is-ghost' : '') + (animate ? ' is-flipping' : '');
      if (animate) cap.style.animationDelay = (index * 38) + 'ms';
      const face = document.createElement('div');
      face.className = 'tour-mini-cap-face';
      const b = document.createElement('b');
      b.textContent = chord;
      const small = document.createElement('small');
      small.textContent = label;
      face.append(b, small);
      cap.append(face);
      host.append(cap);
    });
  }

  function refreshOptions() {
    const enabled = $('guide-global-toggle').checked;
    const conflicts = data.conflictPreview?.filter(e => e.state === 'conflict') || [];
    const capture = data.conflictPreview?.find(item => item.name === 'capture');
    const captureChord = capture && !['conflict', 'protected', 'duplicate'].includes(capture.state)
      ? capture.accelerator.replaceAll('+', ' + ')
      : 'Alt + C';
    $('guide-peek-toggle').disabled = !enabled;

    const pill = $('tour-status-pill');
    const statusText = $('tour-status-text');
    if (pill && statusText) {
      const warn = !enabled || conflicts.length > 0;
      pill.classList.toggle('is-warn', warn);
      statusText.textContent = !enabled
        ? '仅使用托盘与面板内操作（未启用全局快捷键）'
        : conflicts.length
          ? '检测到 ' + conflicts.length + ' 个快捷键占用，已自动避让，可随时在设置中改键'
          : '快捷键已就绪 · ' + captureChord + ' 截图 · 轻点 Alt 唤起面板';
    }
    $('tour-note').textContent = !enabled
      ? '关闭时，可随时双击系统托盘里的随序图标唤起。'
      : conflicts.length
        ? '已占用的系统组合不会被抢占，稍后可在「设置 → 快捷键」中微调。'
        : '随时可在「设置 → 快捷键」中自定义或关闭任意组合键。';
  }

  function select(id, withSound = false) {
    chosen = id;
    for (const btn of $('guide-presets').children) {
      btn.setAttribute('aria-pressed', String(btn.dataset.presetId === id));
    }
    const presetObj = data?.presets?.find(p => p.id === id);
    const detail = presetObj?.highlights?.length
      ? presetObj.highlights.slice(0, 2).join(' · ')
      : (scenes[id]?.[1] || '');
    $('tour-detail').textContent = detail;
    renderKeystage(id, withSound || step === 2);
    if (withSound) sound.pop();
  }

  async function updateDownloads() {
    const revision = ++packRevision;
    clearTimeout(packTimer);
    const api = window.suira?.models;
    if (step !== 3 || !dialog.open || !api?.installMissing) return;
    const button = $('tour-download'), info = $('tour-model-info');
    const track = $('tour-model-track'), fill = $('tour-model-fill');
    $('tour-models').hidden = false;
    button.disabled = true;
    try {
      const packs = await api.status();
      if (revision !== packRevision || !dialog.open) return;
      const missing = packs.filter(p => !p.ready);
      const busy = packs.find(p => p.downloading);
      const amount = Math.ceil(missing.reduce((n, p) => n + p.size, 0) / 1e6);
      const pct = busy && busy.size ? Math.min(100, Math.max(4, Math.floor(busy.received / busy.size * 100))) : 0;
      if (track && fill) {
        track.hidden = !busy;
        fill.style.width = pct + '%';
      }
      button.textContent = busy ? (busy.batch ? '暂停' : '下载中') : !missing.length ? '已就绪' : packNotice ? '继续下载' : '一键下载';
      info.textContent = busy
        ? busy.label + '  ' + pct + '%，完成设置后将在后台继续'
        : !missing.length
          ? '听写、翻译与离线写作均已在本机就绪'
          : packNotice || missing.map(p => p.label).join('、') + '（约 ' + amount + ' MB）';
      button.disabled = busy ? !busy.batch : !missing.length;
      button.onclick = async () => {
        sound.pop();
        button.disabled = true;
        packNotice = '';
        try {
          const task = busy ? api.cancelBatch() : api.installMissing();
          packTimer = setTimeout(updateDownloads, 180);
          const result = await task;
          if (result?.cancelled) packNotice = '下载已暂停，已下载的部分会保留';
          else if (result?.error) packNotice = result.error;
        } catch {
          packNotice = '下载失败，请检查网络后重试';
        }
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
    if (next === 1) $('tour-practice').resetDemo();
    $('tour-scenes').hidden = next !== 2;
    if (next === 2) renderKeystage(chosen || 'balanced', true);
    $('tour-options').hidden = next !== 3;
    void updateDownloads();
    $('tour-error').hidden = true;
    const progress = $('tour-progress');
    progress.setAttribute('aria-valuenow', next + 1);
    [...progress.children].forEach((el, i) => el.classList.toggle('current', i === next));
    if (!reducedMotion()) {
      const main = dialog.querySelector('.tour-main');
      main.getAnimations().forEach(a => a.cancel());
      main.animate(
        [{ opacity: 0, transform: 'translateX(' + direction * 14 + 'px)' }, { opacity: 1, transform: 'none' }],
        { duration: swap ? 340 : 220, easing: 'cubic-bezier(.2, .78, .25, 1)' }
      );
    }
    dialog.querySelector('.tour-main').scrollTop = 0;
    $('guide-apply').focus({ preventScroll: true });
  }

  function errorMessage(text) {
    $('tour-error').hidden = false;
    $('tour-error').textContent = text;
    $('tour-error').scrollIntoView({ block: 'nearest' });
  }

  function skip() { return save(true); }

  async function exitAndClose({ completed, skipped }) {
    if (isStandalone) {
      if (completed) sound.complete();
      if (!reducedMotion()) {
        dialog.classList.add('is-exiting-tray');
        await new Promise(resolve => setTimeout(resolve, 330));
      }
      dialog.close();
      dialog.hidden = true;
      await window.suira?.onboarding?.close?.({
        completed,
        skipped,
        presetId: chosen || 'balanced'
      });
      return;
    }
    if (completed) sound.complete();
    dialog.close();
    dialog.hidden = true;
  }

  async function save(skipped) {
    if (pending || !dialog.open) return;
    pending = true;
    const controls = [...dialog.querySelectorAll('input:enabled,button:enabled')];
    controls.forEach(el => { el.disabled = true; });
    try {
      const result = skipped
        ? await window.suira.settings.update({ panelGuideSeen: true })
        : await window.suira.onboarding.apply({
            presetId: chosen,
            enableGlobalShortcuts: $('guide-global-toggle').checked,
            altHoldPeek: $('guide-peek-toggle').checked
          });
      if (!result?.ok) throw Error(result?.error || '未能保存，请重试。');
      dismissed = true;
      await exitAndClose({ completed: !skipped, skipped });
      if (previous?.isConnected) previous.focus({ preventScroll: true });
      if (!skipped) await onFinish?.(result);
    } catch (err) {
      if (dialog.open) errorMessage(err.message || '保存失败，请重试。');
    } finally {
      pending = false;
      controls.forEach(el => { el.disabled = false; });
      if (dialog.open) (skipped ? $('guide-close') : $('guide-apply')).focus();
    }
  }

  async function open({ automatic = false, standalone = false, replay = false, trigger = document.activeElement, finish, canShow } = {}) {
    if (opening || pending || dialog.open || (automatic && dismissed)) return;
    opening = true;
    isStandalone = Boolean(standalone || dialog.classList.contains('is-standalone'));
    try {
      settings = await window.suira.settings.get();
      if (automatic && (!settings || settings.panelGuideSeen)) return;
      mount();
      $('tour-mute').hidden = !isStandalone;
      previous = trigger;
      onFinish = finish;
      data = await window.suira.onboarding.presets();
      if (Array.isArray(data)) data = { presets: data };
      if (!data?.presets?.length) throw Error('无法读取引导配置，请稍后重试。');
      const host = $('guide-presets');
      host.replaceChildren();
      for (const plan of data.presets) {
        const [name, , icon] = scenes[plan.id] || [plan.name, '', 'M4 4h16v16H4z'];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'guide-preset-card';
        btn.dataset.presetId = plan.id;
        btn.innerHTML = glyph(icon) + '<span></span>';
        btn.querySelector('span').textContent = name;
        btn.onclick = () => select(plan.id, true);
        host.append(btn);
      }
      select(data.presets.find(p => p.id === settings.onboardingPreset)?.id || data.presets[0].id, false);
      $('guide-global-toggle').checked = (settings.panelGuideSeen && !replay) ? data.globalEnabled === true : true;
      $('guide-peek-toggle').checked = data.altHoldPeek !== false;
      const capture = data.conflictPreview?.find(item => item.name === 'capture');
      $('tour-chord').textContent = capture && !['conflict', 'protected', 'duplicate'].includes(capture.state)
        ? '在其他应用中按 ' + capture.accelerator.replaceAll('+', ' + ') + ' 截图。'
        : '在其他应用中也能使用随序快捷键。';
      refreshOptions();
      if (canShow && !canShow()) return;
      dialog.classList.remove('tour-keyboard', 'is-exiting-tray');
      dialog.hidden = false;
      if (isStandalone) document.body.classList.add('is-entering');
      dialog.showModal();
      go(0);
    } finally {
      opening = false;
    }
  }

  window.SuiraTour = { open, skip };
})();
