'use strict';
(() => {
  const api = window.suira?.lanTransfer;
  const $ = (id) => document.getElementById(id);
  let state = { running: false, url: '', qrDataUrl: '', receivedCount: 0, sharedItems: [] };
  let noticeTimer = null;
  const removing = new Set();

  function showNotice(message, isError = false) {
    clearTimeout(noticeTimer);
    const el = $('lan-notice');
    if (!el || !message) return;
    el.textContent = message;
    el.classList.toggle('is-error', Boolean(isError));
    el.hidden = false;
    noticeTimer = setTimeout(() => { el.hidden = true; }, isError ? 5000 : 2200);
  }

  function formatSize(bytes) {
    const n = Number(bytes) || 0;
    if (!n) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1048576).toFixed(1)} MB`;
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
    ));
  }

  function render(next) {
    if (!next) return;
    state = { ...state, ...next };
    const running = Boolean(state.running);
    $('lan-dot').classList.toggle('is-live', running);
    $('lan-sub').textContent = running
      ? `直连运行中 · 已收 ${state.receivedCount || 0} 次 · 已共享 ${(state.sharedItems || []).length} 项`
      : '扫码服务已暂停';
    $('lan-toggle').textContent = running ? '停止' : '开启';
    $('lan-qr').hidden = !running || !state.qrDataUrl;
    $('lan-qr-empty').hidden = running && Boolean(state.qrDataUrl);
    $('lan-qr-empty').textContent = !running ? '扫码服务未开启'
      : state.url ? '二维码暂不可用，请复制地址在手机上打开。' : '暂无可用地址，请检查局域网连接。';
    if (running && state.qrDataUrl) $('lan-qr').src = state.qrDataUrl;
    $('lan-url').textContent = running ? (state.url?.split('?')[0] || '—') : '服务未启动';
    $('lan-copy-url').disabled = !running || !state.url;

    const items = Array.isArray(state.sharedItems) ? state.sharedItems : [];
    $('lan-shared-count').textContent = String(items.length);
    const list = $('lan-shared-list');
    const focused = document.activeElement;
    const focusIndex = [...list.querySelectorAll('[data-remove-id]')].indexOf(focused);
    if (!items.length) {
      list.innerHTML = '<div class="lan-shared-empty">扫码后，手机可以查看这里的共享内容</div>';
      if (focusIndex >= 0) $('lan-text').focus({ preventScroll:true });
      return;
    }
    const kindLabel = { image: '原图', file: '文件', text: '文本' };
    list.innerHTML = items.map((item) => `
      <div class="lan-shared-row">
        <span class="lan-shared-tag">${escapeHtml(kindLabel[item.kind] || '文件')}</span>
        <div class="lan-shared-info">
          <b>${escapeHtml(item.kind === 'text' ? item.text?.trim() || item.name : item.name)}</b>
          <small>${escapeHtml(formatSize(item.size))}</small>
        </div>
        <button type="button" class="lan-icon-btn" data-remove-id="${escapeHtml(item.id)}" title="移除共享" aria-label="移除共享">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
        </button>
      </div>
    `).join('');
    const buttons = [...list.querySelectorAll('[data-remove-id]')];
    buttons.forEach(btn => {
      const id = btn.dataset.removeId;
      if (removing.has(id)) btn.setAttribute('aria-busy', 'true');
      btn.addEventListener('click', async () => {
        if (removing.has(id)) return;
        removing.add(id);
        btn.setAttribute('aria-busy', 'true');
        try {
          const res = await api.removeShared(id);
          if (!res?.ok) throw Error(res?.error);
          render(res);
          showNotice('已停止共享此项');
        } catch {
          showNotice('未能移除共享，请重试。', true);
        } finally {
          removing.delete(id);
          for (const item of list.querySelectorAll('[data-remove-id]')) {
            if (item.dataset.removeId === id) item.removeAttribute('aria-busy');
          }
        }
      });
    });
    if (focusIndex >= 0) {
      const next = buttons.find(b => b.dataset.removeId === focused.dataset.removeId);
      (next || buttons[focusIndex] || buttons.at(-1)).focus({ preventScroll:true });
    }
  }

  function closeWindow() {
    if (typeof window.suira?.window?.close === 'function') {
      window.suira.window.close();
    } else {
      window.close();
    }
  }

  $('lan-close')?.addEventListener('click', closeWindow);
  $('lan-toggle')?.addEventListener('click', async () => {
    const btn = $('lan-toggle');
    btn.disabled = true;
    try {
      const res = state.running ? await api.stop() : await api.start();
      if (res?.ok === false) throw new Error(res.error || '操作失败');
      render(res);
    } catch (error) {
      showNotice(error.message || '操作失败', true);
    } finally {
      btn.disabled = false;
    }
  });
  $('lan-copy-url')?.addEventListener('click', async () => {
    if (!state.url) return;
    try {
      await navigator.clipboard.writeText(state.url);
      showNotice('已复制局域网访问地址');
    } catch {
      showNotice('未能复制地址，请重试。', true);
    }
  });
  const draft=$('lan-text'),send=$('lan-send');
  window.addEventListener('beforeunload', event => {
    if (!draft.value.trim()) return;
    event.preventDefault();
    event.returnValue = false;
  });
  draft.oninput=()=>{send.disabled=!draft.value.trim();};
  draft.onkeydown=event=>{
    if(event.ctrlKey&&event.key==='Enter'&&!event.isComposing&&event.keyCode!==229&&!event.repeat){event.preventDefault();send.click();}
  };
  $('lan-compose').onsubmit=async event=>{
    event.preventDefault();
    if(send.disabled||draft.readOnly)return;
    if (document.activeElement === send) draft.focus({ preventScroll:true });
    send.disabled=draft.readOnly=true;
    send.setAttribute('aria-busy','true');
    send.textContent='发送中';
    try{
      const res=await api.shareText(draft.value);
      if(!res?.ok)throw Error(res?.error||'文字共享失败');
      render(res);draft.value='';showNotice('文字已共享，可在手机上复制');
    } catch (error) {
      showNotice(/[\u4e00-\u9fff]/.test(error?.message) ? error.message : '发送失败，请检查局域网连接后重试。', true);
    } finally {
      send.textContent='发送';
      send.removeAttribute('aria-busy');
      draft.readOnly=false;
      draft.oninput();
    }
  };
  $('lan-share-clip')?.addEventListener('click', async () => {
    const btn = $('lan-share-clip');
    btn.disabled = true;
    try {
      const res = await api.shareClipboardImage();
      if (!res?.ok) throw new Error(res?.error || '剪贴板里当前没有图片');
      render(res);
      showNotice('已推送剪贴板原图，手机刷新即可保存');
    } catch (error) {
      showNotice(error.message || '共享失败', true);
    } finally {
      btn.disabled = false;
    }
  });
  $('lan-share-files')?.addEventListener('click', async () => {
    const btn = $('lan-share-files');
    btn.disabled = true;
    try {
      const res = await api.pickFiles();
      if (res?.canceled) return;
      if (!res?.ok) throw new Error(res?.error || '添加共享文件失败');
      render(res);
      showNotice(`已添加 ${res.added || 0} 个文件到手机下载列表`);
    } catch (error) {
      showNotice(error.message || '添加文件失败', true);
    } finally {
      btn.disabled = false;
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeWindow();
    }
  });

  api?.onStatus?.(render);
  api?.status?.().then(render).catch(() => {
    $('lan-sub').textContent = '未能读取共享状态';
    showNotice('请关闭并重新打开扫码互传。', true);
  });
})();
