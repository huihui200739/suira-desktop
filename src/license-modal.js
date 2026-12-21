'use strict';

(() => {
  const api = window.suira?.license || window.suiraLicense;
  if (!api) return;

  let state = {
    activated: false,
    plan: 'free',
    maskedKey: '',
    licenseKey: '',
    maxDevices: 2,
    activeDevices: 0,
    deviceName: '',
    trials: {}
  };

  const navBtn = document.getElementById('side-license-btn');
  const quickBtn = document.getElementById('quick-license-btn');
  const navPill = document.getElementById('side-license-pill');
  const settingCard = document.getElementById('setting-license-card');
  const settingMeta = document.getElementById('setting-license-meta');
  const settingKey = document.getElementById('setting-license-key');
  const settingBoundary = document.getElementById('setting-license-boundary');
  const settingTrials = document.getElementById('setting-license-trials');
  const settingOpenBtn = document.getElementById('setting-license-open');
  const settingBuyBtn = document.getElementById('setting-license-buy');

  const backdrop = document.getElementById('license-backdrop');
  const closeBtn = document.getElementById('license-close');
  const reasonEl = document.getElementById('license-reason');
  const formBox = document.getElementById('license-form-box');
  const activeBox = document.getElementById('license-active-box');
  const activeKeyEl = document.getElementById('license-active-key');
  const activeSeatsEl = document.getElementById('license-active-seats');
  const seatFillEl = document.getElementById('license-seat-fill');
  const copyBtn = document.getElementById('license-copy-btn');
  const verifyBtn = document.getElementById('license-verify-btn');
  const freeBenefits = document.getElementById('license-free-benefits');
  const trialsList = document.getElementById('license-trials-list');
  const proBoundary = document.getElementById('license-pro-boundary');
  const inputEl = document.getElementById('license-key-input');
  const submitBtn = document.getElementById('license-submit-btn');
  const statusEl = document.getElementById('license-status-msg');
  const footSeatsEl = document.getElementById('license-foot-seats');
  const buyBtn = document.getElementById('license-buy-btn');
  const deactivateBtn = document.getElementById('license-deactivate-btn');

  if (!backdrop || !inputEl || !submitBtn) return;

  if (navBtn) navBtn.hidden = false;
  if (quickBtn) quickBtn.hidden = false;
  if (settingCard) settingCard.hidden = false;
  let returnFocus;
  let pendingActivation = '';
  let version = 0;
  let deactivateTimer = 0;
  let deactivateConfirmAt = 0;

  function renderTrials(target, isPro) {
    if (!target) return;
    target.replaceChildren();
    if (isPro) return;
    for (const { label, remaining, limit } of Object.values(state.trials || {})) {
      const row = document.createElement('div');
      row.className = 'license-trial-row';
      const name = document.createElement('span');
      name.textContent = label;
      const count = document.createElement('b');
      count.textContent = remaining ? `剩余 ${remaining}/${limit} 次` : '今日已用完';
      row.dataset.empty = String(remaining === 0);
      row.append(name, count);
      target.append(row);
    }
  }

  function resetDeactivateConfirm() {
    clearTimeout(deactivateTimer);
    deactivateTimer = 0;
    deactivateConfirmAt = 0;
    if (!deactivateBtn) return;
    deactivateBtn.dataset.confirming = 'false';
    deactivateBtn.textContent = '解绑本机';
  }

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
    document.documentElement.dataset.licensePlan = isPro ? 'pro' : 'free';
    if (navBtn) navBtn.classList.toggle('is-pro', isPro);
    if (navBtn) navBtn.dataset.hint = isPro ? '许可证 · Pro 已激活' : '许可证 · 免费版';
    if (navPill) navPill.textContent = isPro ? 'Pro' : '免费';
    if (quickBtn) {
      quickBtn.classList.toggle('is-pro', isPro);
      quickBtn.textContent = isPro ? 'Pro 已激活' : '免费版 · 升级 Pro';
      quickBtn.dataset.hint = isPro ? '随序 Pro 已激活' : '免费版 · 升级 Pro';
    }

    const starter = !isPro && state.quotaMode === 'starter';
    const signed = !isPro && state.quotaMode === 'signed';
    const quotaTitle = starter ? '首次离线额度，联网后同步剩余次数'
      : signed ? '每日免费额度，北京时间零点联网刷新' : '本机免费额度，每天零点恢复';
    const heading = document.getElementById('license-quota-title');
    if (heading) heading.textContent = quotaTitle;
    if (settingBuyBtn) settingBuyBtn.hidden = isPro;
    const title = document.getElementById('license-dialog-title');
    if (title) title.textContent = isPro ? '管理 Pro 许可证' : '免费版与 Pro';
    if (settingMeta) {
      settingMeta.textContent = isPro
        ? (state.offlineUnbound ? '随序 Pro 已激活，不限设备数。' : `随序 Pro 已激活，可用于 ${state.maxDevices || 2} 台电脑。`)
        : quotaTitle + '。Pro 解锁长截图自动滚动、截图水印和一键智能脱敏，语音和写作不限次数。';
    }
    if (settingKey) {
      settingKey.hidden = !isPro || !state.maskedKey;
      settingKey.textContent = state.maskedKey || '';
    }
    if (settingOpenBtn) {
      settingOpenBtn.textContent = isPro ? '管理许可证' : '输入许可证密钥';
    }
    if (settingBoundary) {
      settingBoundary.textContent = isPro
        ? '已解锁自动滚动、截图水印、一键智能脱敏、智能分类、批量处理、步骤 PDF、高帧录制和讲解字幕。语音、写作和工作现场不限。'
        : starter ? '首次离线可试用 24 小时。已用次数会计入首次同步的额度。' : '手动长截图、单张识字和翻译不限。免费版显示最近 100 条剪贴板历史，可保存 3 个工作现场。';
    }
    const allowance = document.getElementById('local-ai-allowance');
    const { voice, writing } = state.trials || {};
    if (allowance && voice && writing) {
      allowance.textContent = isPro ? 'Pro 已解锁语音和写作次数。'
        : `${starter ? '首次离线' : '今天'}语音剩余 ${voice.remaining}/${voice.limit} 次，AI 写作剩余 ${writing.remaining}/${writing.limit} 次。`;
    }
    renderTrials(settingTrials, isPro);
    renderTrials(trialsList, isPro);

    if (formBox) formBox.hidden = isPro;
    if (activeBox) activeBox.hidden = !isPro;
    if (freeBenefits) freeBenefits.hidden = isPro;
    if (proBoundary) proBoundary.hidden = !isPro;
    if (buyBtn) buyBtn.hidden = isPro;
    if (deactivateBtn) deactivateBtn.hidden = !isPro;
    if (verifyBtn) verifyBtn.hidden = !isPro;
    if (footSeatsEl) {
      if (!isPro) {
        footSeatsEl.textContent = '一次买断，最多 2 台电脑';
      } else if (state.offlineUnbound) {
        footSeatsEl.textContent = '离线通用赠码 · 不限设备数';
      } else if (isPro && state.offlineGrant) {
        footSeatsEl.textContent = `离线授权已绑定 ${state.maxDevices || 1} 台设备`;
      } else {
        footSeatsEl.textContent = `一份授权可用于 ${state.maxDevices || 2} 台电脑`;
      }
    }
    if (activeKeyEl) activeKeyEl.textContent = state.maskedKey || state.licenseKey || '';
    if (activeSeatsEl) {
      const used = state.activeDevices || 1;
      const max = Number.isInteger(state.maxDevices) ? state.maxDevices : 2;
      if (state.offlineUnbound || max === 0) {
        activeSeatsEl.textContent = `离线通用赠码 · 不限设备数${state.deviceName ? ` · 本机 ${state.deviceName}` : ''}`;
        if (seatFillEl) seatFillEl.style.width = '100%';
      } else if (state.offlineGrant) {
        activeSeatsEl.textContent = `离线授权 · 已绑定本机（限 ${max} 台）${state.deviceName ? ` · 本机 ${state.deviceName}` : ''}`;
        if (seatFillEl) seatFillEl.style.width = `${Math.min(100, Math.max(0, (used / max) * 100))}%`;
      } else {
        activeSeatsEl.textContent = `已激活 ${used} / ${max} 台电脑${state.deviceName ? ` · 本机 ${state.deviceName}` : ''}`;
        if (seatFillEl) seatFillEl.style.width = `${Math.min(100, Math.max(0, (used / max) * 100))}%`;
      }
    }
    window.dispatchEvent(new CustomEvent('suira:license-updated', { detail: { activated: isPro } }));
  }

  function openModal(reason) {
    if (backdrop.hidden) returnFocus = document.activeElement;
    resetDeactivateConfirm();
    setStatus('', '');
    if (reasonEl) {
      reasonEl.hidden = !reason;
      reasonEl.textContent = reason || '';
    }
    backdrop.hidden = false;
    render();
    const focusTarget = state.activated || reason ? closeBtn : inputEl;
    focusTarget?.focus({ preventScroll: true });
    backdrop.querySelector('.license-sheet').scrollTop = 0;
  }

  function closeModal() {
    backdrop.hidden = true;
    returnFocus?.focus();
  }

  function activatePendingKey() {
    if (!pendingActivation || submitBtn.disabled || deactivateBtn?.disabled) return;
    const key = pendingActivation;
    pendingActivation = '';
    openModal('已收到来自收银台的许可证密钥，正在核验。');
    inputEl.value = key;
    void submitActivate();
  }

  function applyStatus(next) {
    if (typeof next?.activated !== 'boolean') return;
    const { pendingKey, blockedReason, trialMessage, ...status } = next;
    state = { ...state, ...status };
    render();
    if (trialMessage) notify(trialMessage);
    if (blockedReason && !state.activated) openModal(blockedReason);
    if (pendingKey) pendingActivation = pendingKey;
    activatePendingKey();
  }

  async function refresh(manual = false) {
    const revision = version;
    try {
      const next = manual && api.verify ? await api.verify() : await api.status();
      if (revision === version) {
        if (manual && state.activated && next?.activated === false) {
          if (next?.offline && next?.ok === false) {
            applyStatus(next);
            setStatus(next.message || '离线许可证已失效，请重新激活。', 'err');
            return;
          }
          setStatus(next.message || '当前无法连接授权服务器，本机已保留离线 Pro 权益。', 'ok');
          return;
        }
        applyStatus(next);
        if (manual) {
          const message = next?.message || (next?.online
            ? '许可证权益已核验。'
            : '本机授权状态已刷新，Pro 权益仍有效。');
          setStatus(message, 'ok');
        }
      }
      else if (next?.pendingKey) {
        pendingActivation = next.pendingKey;
        activatePendingKey();
      }
    } catch {
      if (manual && revision === version) setStatus('核验暂时失败，已保留上次授权状态。请检查网络后重试。', 'err');
    }
  }

  async function submitActivate() {
    if (submitBtn.disabled || deactivateBtn?.disabled) return;
    const key = inputEl.value.trim();
    if (!key) {
      setStatus('请先粘贴你的许可证密钥（例如 SUIRA-XXXX-XXXX-XXXX）。', 'err');
      inputEl.focus();
      return;
    }
    submitBtn.disabled = true;
    submitBtn.textContent = '正在核验…';
    setStatus('正在核验许可证状态…', '');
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
      activatePendingKey();
    }
  }

  async function handleDeactivate() {
    if (!deactivateBtn || deactivateBtn.disabled || submitBtn.disabled) return;
    if (deactivateBtn.dataset.confirming !== 'true') {
      deactivateBtn.dataset.confirming = 'true';
      deactivateBtn.textContent = '再次点击确认解绑本机';
      deactivateConfirmAt = Date.now();
      setStatus('再次点击确认解绑本机，4 秒内有效。', '');
      clearTimeout(deactivateTimer);
      deactivateTimer = setTimeout(resetDeactivateConfirm, 4000);
      return;
    }
    if (Date.now() - deactivateConfirmAt < 650) return;
    resetDeactivateConfirm();
    deactivateBtn.disabled = true;
    setStatus('正在解绑当前设备…', '');
    try {
      const result = await api.deactivate();
      if (!result?.deactivated) throw new Error(result?.message || '解绑失败，请稍后重试。');
      state = { ...state, activated: false, plan: 'free', maskedKey: '', licenseKey: '', activeDevices: 0 };
      setStatus('已解绑本机，你可以在其他电脑重新激活该许可证密钥。', '');
      render();
      void refresh();
    } catch (err) {
      setStatus(err?.message || '解绑失败，请稍后重试。', 'err');
    } finally {
      deactivateBtn.disabled = false;
      activatePendingKey();
    }
  }

  const openBuy = async key => {
    try { await api.openBuy(key); }
    catch {
      if (backdrop.hidden) openModal('');
      setStatus('无法打开购买页面，请稍后重试。', 'err');
    }
  };
  navBtn?.addEventListener('click', () => openModal(''));
  quickBtn?.addEventListener('click', () => openModal(''));
  settingOpenBtn?.addEventListener('click', () => openModal(''));
  settingBuyBtn?.addEventListener('click', () => openBuy(state.licenseKey));
  buyBtn?.addEventListener('click', () => openBuy(inputEl.value.trim()));
  closeBtn?.addEventListener('click', closeModal);
  submitBtn.addEventListener('click', submitActivate);
  copyBtn?.addEventListener('click', async () => {
    const key = state.licenseKey;
    if (!key) return;
    try {
      await navigator.clipboard?.writeText(key);
      if (!navigator.clipboard) throw new Error('clipboard unavailable');
      setStatus('许可证密钥已复制。', 'ok');
    } catch {
      const area = document.createElement('textarea');
      area.value = key;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      const copied = document.execCommand('copy');
      area.remove();
      setStatus(copied ? '许可证密钥已复制。' : '复制失败，请手动选择密钥。', copied ? 'ok' : 'err');
    }
  });
  verifyBtn?.addEventListener('click', async () => {
    if (verifyBtn.disabled) return;
    verifyBtn.disabled = true;
    setStatus('正在核验权益…', '');
    await refresh(true);
    verifyBtn.disabled = false;
  });
  deactivateBtn?.addEventListener('click', handleDeactivate);
  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing && !e.repeat) {
      e.preventDefault();
      submitActivate();
    }
  });
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) closeModal();
  });
  document.addEventListener('keydown', (e) => {
    if (backdrop.hidden || e.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      closeModal();
    }
    if (e.key === 'Tab') {
      const controls = [...backdrop.querySelectorAll('button:not([disabled]), input:not([disabled])')]
        .filter(el => el.getClientRects().length);
      const edge = e.shiftKey ? controls.at(-1) : controls[0];
      const opposite = e.shiftKey ? controls[0] : controls.at(-1);
      if (edge && (document.activeElement === opposite || !controls.includes(document.activeElement))) {
        e.preventDefault();
        edge.focus();
      }
    }
  }, true);

  const notify = (message, type) => (window.showGlobalToast || window.toast)?.(message, type);

  window.suiraShowProBlock = result => {
    if (!result?.proRequired && !result?.exhausted) return false;
    const reason = result.message || result.error || '';
    if (backdrop.hidden || reasonEl?.textContent !== reason) openModal(reason);
    return true;
  };

  window.suiraGatePro = async (featureId) => {
    try {
      const result = await api.consumeTrial(featureId);
      if (result.allowed) {
        if (result.trial && result.remaining <= 1) notify(result.message);
        return true;
      }
      window.suiraShowProBlock(result);
    } catch {
      notify('无法读取免费额度，请重试。', 'error');
    }
    return false;
  };

  window.suiraRequirePro = (featureName) => {
    if (state.activated) return true;
    openModal(featureName ? `「${featureName}」属于随序 Pro 买断功能，输入许可证密钥即可解锁。` : '');
    return false;
  };

  api.onUpdated?.(next => { version++; applyStatus(next); });
  window.addEventListener('focus', () => refresh(false));
  // Keep an open quota view accurate across local midnight.
  function refreshAtMidnight() {
    const midnight = new Date();
    midnight.setHours(24, 0, 0, 0);
    setTimeout(() => {
      if (!document.hidden) void refresh();
      refreshAtMidnight();
    }, Math.max(1000, midnight.getTime() - Date.now() + 100));
  }
  refreshAtMidnight();

  refresh();
})();
