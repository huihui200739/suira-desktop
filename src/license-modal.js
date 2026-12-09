'use strict';

(() => {
  const api = window.suiraLicense;
  if (!api) return;

  let state = {
    activated: false,
    plan: 'free',
    maskedKey: '',
    licenseKey: '',
    maxDevices: 2,
    activeDevices: 0,
    deviceName: ''
  };

  const navBtn = document.getElementById('side-license-btn');
  const navPill = document.getElementById('side-license-pill');
  const settingCard = document.getElementById('setting-license-card');
  const settingMeta = document.getElementById('setting-license-meta');
  const settingKey = document.getElementById('setting-license-key');
  const settingOpenBtn = document.getElementById('setting-license-open');
  const settingBuyBtn = document.getElementById('setting-license-buy');

  const backdrop = document.getElementById('license-backdrop');
  const closeBtn = document.getElementById('license-close');
  const reasonEl = document.getElementById('license-reason');
  const formBox = document.getElementById('license-form-box');
  const activeBox = document.getElementById('license-active-box');
  const activeKeyEl = document.getElementById('license-active-key');
  const activeSeatsEl = document.getElementById('license-active-seats');
  const inputEl = document.getElementById('license-key-input');
  const submitBtn = document.getElementById('license-submit-btn');
  const statusEl = document.getElementById('license-status-msg');
  const footSeatsEl = document.getElementById('license-foot-seats');
  const buyBtn = document.getElementById('license-buy-btn');
  const deactivateBtn = document.getElementById('license-deactivate-btn');

  if (!backdrop || !inputEl || !submitBtn) return;

  if (navBtn) navBtn.hidden = false;
  if (settingCard) settingCard.hidden = false;

  function setStatus(message, tone) {
    if (!statusEl) return;
    if (!message) {
      statusEl.hidden = true;
      statusEl.textContent = '';
      delete statusEl.dataset.tone;
      return;
    }
    statusEl.hidden = false;
    statusEl.textContent = message;
    if (tone) statusEl.dataset.tone = tone;
    else delete statusEl.dataset.tone;
  }

  function render() {
    const isPro = Boolean(state.activated);
    if (navBtn) navBtn.classList.toggle('is-pro', isPro);
    if (navPill) navPill.textContent = isPro ? 'Pro' : '免费版';

    if (settingMeta) {
      settingMeta.textContent = isPro
        ? `已激活随序 Pro（一份授权可用于 ${state.maxDevices || 2} 台电脑）`
        : '当前为免费版，核心功能永久免费；输入买断许可证密钥即可解锁全部 Pro 功能。';
    }
    if (settingKey) {
      settingKey.hidden = !isPro || !state.maskedKey;
      settingKey.textContent = state.maskedKey || '';
    }
    if (settingOpenBtn) {
      settingOpenBtn.textContent = isPro ? '管理许可证' : '输入许可证密钥';
    }

    if (formBox) formBox.hidden = isPro;
    if (activeBox) activeBox.hidden = !isPro;
    if (buyBtn) buyBtn.hidden = isPro;
    if (deactivateBtn) deactivateBtn.hidden = !isPro;
    if (footSeatsEl) {
      footSeatsEl.textContent = `一份授权可用于 ${state.maxDevices || 2} 台电脑`;
    }
    if (activeKeyEl) activeKeyEl.textContent = state.maskedKey || state.licenseKey || '';
    if (activeSeatsEl) {
      const used = state.activeDevices || 1;
      const max = state.maxDevices || 2;
      activeSeatsEl.textContent = `已激活 ${used} / ${max} 台电脑${state.deviceName ? ` · 本机 ${state.deviceName}` : ''}`;
    }
  }

  function openModal(reason) {
    setStatus('', '');
    if (reasonEl) {
      reasonEl.hidden = !reason;
      reasonEl.textContent = reason || '';
    }
    backdrop.hidden = false;
    render();
    if (!state.activated) {
      setTimeout(() => inputEl.focus(), 30);
    }
  }

  function closeModal() {
    backdrop.hidden = true;
  }

  async function refresh() {
    let pendingKey = '';
    try {
      const next = await api.status();
      if (next && typeof next === 'object') {
        pendingKey = typeof next.pendingKey === 'string' ? next.pendingKey.trim() : '';
        state = { ...state, ...next };
      }
    } catch {
      // Keep free fallback when host cannot answer.
    }
    render();
    if (pendingKey) {
      openModal('已收到来自收银台的随序 Pro 许可证密钥，正在自动核验激活…');
      inputEl.value = pendingKey;
      await submitActivate();
    }
    return state;
  }

  async function submitActivate() {
    const key = inputEl.value.trim();
    if (!key) {
      setStatus('请先粘贴你的许可证密钥（例如 SUIRA-XXXX-XXXX-XXXX）。', 'err');
      inputEl.focus();
      return;
    }
    submitBtn.disabled = true;
    submitBtn.textContent = '正在核验…';
    setStatus('正在向支付宝即刻收核验许可证状态…', '');
    try {
      const res = await api.activate(key);
      if (res && res.activated) {
        state = { ...state, ...res, activated: true };
        inputEl.value = '';
        setStatus('随序 Pro 许可证已激活，全部高级功能已解锁。', 'ok');
        render();
      } else {
        setStatus(res?.message || '该许可证密钥尚未完成买断，请先购买后再激活。', 'err');
      }
    } catch (err) {
      setStatus(err?.message || '激活请求失败，请检查网络连接后重试。', 'err');
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = '激活';
    }
  }

  async function handleDeactivate() {
    if (!deactivateBtn) return;
    deactivateBtn.disabled = true;
    setStatus('正在解绑当前设备…', '');
    try {
      await api.deactivate();
      state = { ...state, activated: false, plan: 'free', maskedKey: '', licenseKey: '', activeDevices: 0 };
      setStatus('已解绑本机，你可以在其他电脑重新激活该许可证密钥。', '');
      render();
    } catch (err) {
      setStatus(err?.message || '解绑失败，请稍后重试。', 'err');
    } finally {
      deactivateBtn.disabled = false;
    }
  }

  navBtn?.addEventListener('click', () => openModal(''));
  settingOpenBtn?.addEventListener('click', () => openModal(''));
  settingBuyBtn?.addEventListener('click', () => api.openBuy(state.licenseKey || ''));
  buyBtn?.addEventListener('click', () => api.openBuy(inputEl.value.trim()));
  closeBtn?.addEventListener('click', closeModal);
  submitBtn.addEventListener('click', submitActivate);
  deactivateBtn?.addEventListener('click', handleDeactivate);
  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitActivate();
    }
  });
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) closeModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !backdrop.hidden) closeModal();
  });

  // Pro gate on native host for Pro-tier features (e.g., Task Context Capsule).
  for (const id of ['task-ctx-capture', 'task-ctx-suspend']) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.addEventListener('click', (event) => {
      if (state.activated) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      openModal('「工作现场胶囊」属于随序 Pro 买断功能，激活许可证后即可永久使用。');
    }, true);
  }

  window.suiraRequirePro = (featureName) => {
    if (state.activated) return true;
    openModal(featureName ? `「${featureName}」属于随序 Pro 买断功能，输入许可证密钥即可解锁。` : '');
    return false;
  };

  window.addEventListener('focus', () => { refresh(); });

  refresh();
})();
