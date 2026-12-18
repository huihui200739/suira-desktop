'use strict';
(() => {
  const api = window.suira?.lanTransfer;
  const $ = (id) => document.getElementById(id);
  let state = { running: false, url: '', qrDataUrl: '', receivedCount: 0, sharedItems: [] };
  let noticeTimer = null;

  function showNotice(message, isError = false) {
    clearTimeout(noticeTimer);
    const el = $('lan-notice');
    if (!el || !message) return;
    el.textContent = message;
    el.classList.toggle('is-error', Boolean(isError));
    el.hidden = false;
    noticeTimer = setTimeout(() => { el.hidden = true; }, 2200);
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
    if (running && state.qrDataUrl) $('lan-qr').src = state.qrDataUrl;
    $('lan-url').textContent = running ? (state.url?.split('?')[0] || '—') : '服务未启动';
    $('lan-copy-url').disabled = !running || !state.url;

    const items = Array.isArray(state.sharedItems) ? state.sharedItems : [];
    $('lan-shared-count').textContent = String(items.length);
    const list = $('lan-shared-list');
    if (!items.length) {
      list.innerHTML = '<div class="lan-shared-empty">扫码后，手机可以查看这里的共享内容</div>';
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
    list.querySelectorAll('[data-remove-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await api?.removeShared?.(btn.dataset.removeId);
        if (res?.ok) render(res);
      });
    });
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
      render(await api.status());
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
      showNotice('复制失败', true);
    }
  });
  const draft=$('lan-text'),send=$('lan-send');
  draft.oninput=()=>{send.disabled=!draft.value.trim();};
  draft.onkeydown=event=>{
    if(event.ctrlKey&&event.key==='Enter'&&!event.isComposing){event.preventDefault();send.click();}
  };
  $('lan-compose').onsubmit=async event=>{
    event.preventDefault();
    if(send.disabled||draft.readOnly)return;
    send.disabled=draft.readOnly=true;
    try{
      const res=await api.shareText(draft.value);
      if(!res?.ok)throw Error(res?.error||'文字共享失败');
      render(res);draft.value='';showNotice('文字已共享，可在手机上复制');
    }catch(error){showNotice(error.message,true);}
    finally{draft.readOnly=false;draft.oninput();draft.focus();}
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
    if (event.key === 'Escape') {
      event.preventDefault();
      closeWindow();
    }
  });

  api?.onStatus?.(render);
  api?.status?.().then(render).catch(() => {});
})();
