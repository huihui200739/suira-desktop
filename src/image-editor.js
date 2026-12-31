'use strict';
// 与截图共用标注引擎；这里仅负责图片工作台的导入、窗口外壳与自适应布局。
(() => {
  if (new URLSearchParams(location.search).get('mode') !== 'image-editor') return;
  const api = window.suira.imageEditor;
  document.body.classList.add('is-image-editor');
  const compact = new URLSearchParams(location.search).get('compact') === '1';
  document.body.classList.toggle('editor-compact', compact);
  document.querySelector('[data-tool="select"] span').textContent = '裁剪';
  document.querySelector('[data-tool="select"]').title = '裁剪区域';
  document.querySelector('[data-action="copy"]').title = '复制图片';
  const copyLabel = document.querySelector('[data-action="copy"] span');
  if (copyLabel) copyLabel.textContent = '复制图片';
  const shell = document.createElement('div');
  shell.className = 'editor-shell';
  shell.innerHTML = `<header class="editor-head">
    <div class="editor-brand"><img src="../assets/suira-icon-runtime.png" alt=""><b>改图</b><span id="editor-name">图片工作台</span></div>
    <div class="editor-actions">
      <button type="button" id="editor-compare" aria-label="按住对比原图" aria-keyshortcuts="Space" data-hint="按住对比原图 (空格)"><svg data-icon="compare"></svg><span>按住对比</span></button>
      <button type="button" id="editor-reset"><svg data-icon="reset"></svg>恢复全图</button>
    </div>
    <button type="button" id="editor-open" data-hint="打开图片 (Ctrl+O)"><svg data-icon="folder"></svg>打开图片</button>
    <div class="editor-window-controls"><button type="button" data-window="minimize" aria-label="最小化"><svg data-icon="subtract"></svg></button><button type="button" data-window="maximize" aria-label="最大化或还原"><svg data-icon="maximize"></svg></button><button type="button" data-window="close" aria-label="关闭"><svg data-icon="dismiss"></svg></button></div>
    </header>
    <main class="editor-empty" id="editor-empty">
      <section class="editor-drop">
        <svg aria-hidden="true" viewBox="0 0 64 64">
          <rect class="editor-back" x="12" y="10" width="42" height="36" rx="7" transform="rotate(-12 33 28)"/>
          <rect x="9" y="17" width="46" height="36" rx="7"/><circle cx="23" cy="29" r="3"/>
          <path d="m10 46 11-10 9 8 10-14 14 16"/>
        </svg>
        <h1>拖入图片开始编辑</h1>
        <p>裁剪、标注、打码，或为图片添加背景</p>
        <div class="editor-import">
          <button type="button" id="editor-empty-open">打开图片 <kbd>Ctrl O</kbd></button>
          <button type="button" id="editor-paste">粘贴图片 <kbd>Ctrl V</kbd></button>
        </div>
        <small>PNG · JPG · WebP · BMP</small>
      </section>
    </main>
    <footer class="editor-foot"><span id="editor-status" role="status" aria-live="polite">原图保留，编辑结果保存为新图片</span><span id="editor-size"></span></footer>`;
  document.body.appendChild(shell);
  const status = document.getElementById('editor-status');
  const report = (message, error = false) => { status.textContent = message; status.classList.toggle('is-error', error); };
  async function open(options) {
    try {
      const result = await api.open(options);
      if (!result?.ok && !result?.canceled) report(result?.error || '图片打开失败', true);
    } catch (error) { report(error.message || '图片打开失败', true); }
  }
  const pick = () => open({ pick: true });
  document.getElementById('editor-open').onclick = pick;
  document.getElementById('editor-paste').onclick = () => open({paste:true});
  document.getElementById('editor-reset').onclick = () => {
    selectWholeScreen();
    setTool('select');
    report('已恢复完整画面，标注已保留');
  };
  const compare = document.getElementById('editor-compare');
  const capsule = document.querySelector('.tool-capsule');
  const more = document.getElementById('tool-more');
  const menu = document.getElementById('tool-menu');
  menu.querySelector('#beautify-toggle').insertAdjacentHTML('afterbegin','<svg data-icon="sparkle"></svg>');
  menu.querySelector('[data-action=watermark]').insertAdjacentHTML('afterbegin','<svg data-icon="stamp"></svg>');
  menu.querySelector('[data-action=qr]').insertAdjacentHTML('afterbegin','<svg data-icon="qr"></svg>');
  menu.querySelector('[data-tool=sticker]').insertAdjacentHTML('afterbegin','<svg data-icon="sticker"></svg>');
  menu.querySelector('[data-action=fold]').insertAdjacentHTML('afterbegin','<svg data-icon="chevron_down"></svg>');
  if (compact) {
    compare.classList.add('tool-button');
    more.before(compare);
  }
  // Reparent the actual buttons so clicks, shortcuts and active state share one owner.
  const overflow = [
    ['pin','钉图',Infinity],['ocr','识别文字',Infinity],['translate','翻译',Infinity],
    ['line','直线',740],['spotlight','高光',740],['steps','序号',620],
    ['highlighter','荧光笔',560],['eraser','橡皮擦',510]
  ].map(([key,label,limit])=>{
    const button=capsule.querySelector('[data-action="'+key+'"],[data-tool="'+key+'"]');
    const marker=document.createComment(key);
    button.before(marker);
    const caption=document.createElement('span'), shortcut=document.createElement('kbd');
    caption.textContent=label;
    shortcut.textContent=button.dataset.shortcut.toUpperCase();
    button.append(caption,shortcut);
    button.classList.add('editor-secondary');
    return {button,marker,limit};
  });
  function arrangeTools() {
    const first=menu.querySelector(':scope > :not(.editor-secondary)');
    for (const {button,marker,limit} of overflow) {
      const secondary=innerWidth<limit;
      if (secondary===(button.parentElement===menu)) continue;
      if (secondary) menu.insertBefore(button,first);
      else marker.after(button);
    }
  }
  arrangeTools();
  // Return keyboard input to the canvas after a mouse tool change.
  capsule.addEventListener('click',event=>{
    if (event.detail>0) event.target.closest('button[data-tool]')?.blur();
  });

  function comparing(active) {
    document.body.classList.toggle('editor-comparing',active);
    compare.setAttribute('aria-pressed',String(active));
  }
  const endCompare = () => comparing(false);
  compare.onpointerdown = event => {
    if (event.button !== 0) return;
    compare.setPointerCapture(event.pointerId);
    comparing(true);
  };
  compare.onlostpointercapture = compare.onblur = endCompare;
  document.addEventListener('keydown', event=>{
    if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey ||
        !document.body.classList.contains('editor-has-image') || state.drawing) return;
    if (event.key!==' ' && !(event.key==='Enter' && event.target===compare)) return;
    if (event.target!==compare && event.target.closest?.('input,textarea,select,[contenteditable],button:focus-visible,[role=dialog],.capture-popover')) return;
    if (!menu.hidden || !document.getElementById('text-editor').hidden) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    comparing(true);
  },true);
  document.addEventListener('keyup',event=>{
    if (event.key===' ' || event.key==='Enter') endCompare();
  },true);
  window.addEventListener('blur',endCompare);
  document.getElementById('editor-empty-open').onclick = pick;
  shell.querySelectorAll('[data-window]').forEach(button => { button.onclick = () => api.window(button.dataset.window); });
  document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'o') { event.preventDefault(); event.stopImmediatePropagation(); if (!event.repeat) pick(); }
  }, true);
  async function importFile(file) {
    if (!file) return;
    const filePath = api.pathForFile(file);
    if (filePath) return open({ filePath });
    if (!['image/png','image/jpeg','image/webp','image/bmp'].includes(file.type)) return report('请选择 PNG、JPG、WebP 或 BMP 图片', true);
    if (file.size > 64 * 1024 * 1024) return report('图片文件超过 64 MB', true);
    try {
      const bitmap = await createImageBitmap(file);
      if (bitmap.width * bitmap.height > 40_000_000 || bitmap.width > 16384 || bitmap.height > 16384) { bitmap.close(); return report('图片尺寸过大，请先缩小图片', true); }
      const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height;
      canvas.getContext('2d').drawImage(bitmap,0,0); bitmap.close();
      await open({ dataUrl:canvas.toDataURL('image/png') }); canvas.width=canvas.height=0;
    } catch (error) { report(error.message || '图片载入失败', true); }
  }
  document.addEventListener('dragover', event => { event.preventDefault(); document.body.classList.add('editor-drag-over'); });
  document.addEventListener('dragleave', event => { if (!event.relatedTarget) document.body.classList.remove('editor-drag-over'); });
  document.addEventListener('drop', event => { event.preventDefault(); document.body.classList.remove('editor-drag-over'); importFile(event.dataTransfer.files[0]); });
  document.addEventListener('paste', event => {
    if (event.target.closest?.('textarea,input,[contenteditable="true"]')) return;
    const file = [...(event.clipboardData?.items || [])].find(item=>item.kind==='file' && item.type.startsWith('image/'))?.getAsFile();
    if (file) { event.preventDefault(); importFile(file); }
  });
  window.SuiraEditorUI = {
    report,
    layout(image) {
      arrangeTools();
      const top = compact ? 14 : 62;
      const bottomReserve = compact ? 102 : 112;
      const availableHeight = Math.max(1, innerHeight - top - bottomReserve);
      const availableWidth = Math.max(1, innerWidth - (compact ? 24 : 56));
      const scale = Math.min(Math.max(1,160/Math.max(image.width,image.height)),availableWidth/image.width,availableHeight/image.height);
      const width = Math.max(1,Math.round(image.width*scale)),height = Math.max(1,Math.round(image.height*scale));
      const left = Math.round((innerWidth - width) / 2);
      const rootTop = Math.round(top + (availableHeight - height) / 2);
      Object.assign(document.getElementById('capture-root').style,{left:`${left}px`,top:`${rootTop}px`,width:`${width}px`,height:`${height}px`});
      if (compact) {
        const head = shell.querySelector('.editor-head');
        if (head) {
          const btnSize = 28;
          const fitsInside = width >= btnSize + 12 && height >= btnSize + 12;
          const insetX = Math.min(10, Math.floor((width - btnSize) / 2));
          const insetY = Math.min(10, Math.floor((height - btnSize) / 2));
          const rawLeft = fitsInside ? left + width - btnSize - insetX : innerWidth - btnSize - 10;
          const rawTop = fitsInside ? rootTop + insetY : 10;
          const closeLeft = Math.max(8, Math.min(innerWidth - btnSize - 8, rawLeft));
          const closeTop = Math.max(8, Math.min(innerHeight - btnSize - 8, rawTop));
          head.style.left = `${closeLeft}px`;
          head.style.top = `${closeTop}px`;
          head.style.right = 'auto';
        }
      }
      document.getElementById('editor-size').textContent = `${image.width} × ${image.height} · 预览 ${Math.round(scale*100)}%`;
    },
    loaded(image,payload) {
      document.body.classList.toggle('editor-has-image',Boolean(image));
      document.getElementById('editor-empty').hidden = Boolean(image);
      document.getElementById('editor-name').textContent = payload?.name || '图片工作台';
      if (image) { this.layout(image); report('空格 对比原图　A 裁剪　P 画笔　T 文字　M 马赛克'); }
    }
  };
})();
