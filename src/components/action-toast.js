'use strict';

/**
 * Shared Actionable Toast component (SuiraActionToast).
 * Supports thumbnail preview, status indicator, interactive action buttons,
 * optional live countdown label (e.g. "撤销 30s"), and hover-to-pause auto-dismiss.
 */
(function initActionToast(root) {
  function formatCountdownLabel(baseLabel, remainingMs) {
    const secs = Math.max(1, Math.ceil(remainingMs / 1000));
    return `${baseLabel} ${secs}s`;
  }

  function createToastTimer({ durationMs = 4500, onTick = () => {}, onExpire = () => {} } = {}) {
    let remaining = Math.max(800, Number(durationMs) || 4500);
    let startedAt = 0;
    let paused = false;
    let timer = null;
    let tickTimer = null;

    function stopTimers() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    }

    function start() {
      stopTimers();
      paused = false;
      startedAt = Date.now();
      onTick(remaining, durationMs);
      timer = setTimeout(() => {
        remaining = 0;
        stopTimers();
        onExpire();
      }, remaining);
      tickTimer = setInterval(() => {
        if (paused) return;
        const left = Math.max(0, remaining - (Date.now() - startedAt));
        onTick(left, durationMs);
      }, 250);
    }

    function pause() {
      if (paused || !timer) return;
      paused = true;
      remaining = Math.max(200, remaining - (Date.now() - startedAt));
      stopTimers();
      onTick(remaining, durationMs);
    }

    function resume() {
      if (!paused || remaining <= 0) return;
      start();
    }

    function cancel() {
      remaining = 0;
      paused = false;
      stopTimers();
    }

    return { start, pause, resume, cancel, get paused() { return paused; }, get remaining() { return remaining; } };
  }

  function mount(hostEl, { onHoverChange = () => {}, onDismiss = () => {} } = {}) {
    let activeTimer = null;
    let currentToken = 0;
    let returnFocus = null;

    function hide(notify = false) {
      currentToken += 1;
      if (activeTimer) { activeTimer.cancel(); activeTimer = null; }
      if (hostEl) {
        const restore = hostEl.contains(document.activeElement) && returnFocus?.isConnected;
        hostEl.classList.remove('is-visible');
        const hideToken = currentToken;
        if (!hostEl.hidden && root.SuiraUI?.conceal) {
          root.SuiraUI.conceal(hostEl, {
            duration: 85,
            onDone: () => {
              if (hideToken === currentToken && hostEl.hidden) hostEl.replaceChildren();
            }
          });
        } else {
          root.SuiraUI?.cancelConceal?.(hostEl);
          hostEl.hidden = true;
          hostEl.replaceChildren();
        }
        if (restore) returnFocus.focus({ preventScroll: true });
        returnFocus = null;
      }
      if (notify) onDismiss();
    }

    function show(payload = {}) {
      if (!hostEl) return null;
      const token = ++currentToken;
      if (activeTimer) { activeTimer.cancel(); activeTimer = null; }
      root.SuiraUI?.cancelConceal?.(hostEl);

      const title = String(payload.title || payload.message || '').trim();
      const subtitle = String(payload.subtitle || '').trim();
      const type = String(payload.type || 'info');
      const thumbnail = typeof payload.thumbnail === 'string' && payload.thumbnail.startsWith('data:image/') ? payload.thumbnail : '';
      const actions = Array.isArray(payload.actions) ? payload.actions.slice(0, payload.destination ? 4 : 3) : [];
      const durationMs = Math.max(1200, Number(payload.durationMs) || (actions.length ? 5200 : 2800));

      if (!hostEl.contains(document.activeElement)) returnFocus = document.activeElement;
      hostEl.replaceChildren();
      const card = document.createElement('div');
      card.className = `suira-atoast-card is-${type}`;
      card.setAttribute('role', type === 'error' ? 'alert' : 'status');

      let hovering = false, focused = false, pending = false, paused = false;
      function syncPause() {
        if (token !== currentToken) return;
        const next = hovering || focused || pending;
        if (paused === next) return;
        paused = next;
        if (paused) activeTimer?.pause();
        else activeTimer?.resume();
        onHoverChange(paused);
      }

      async function perform(btn, act) {
        if (pending || token !== currentToken) return;
        pending = true;
        syncPause();
        btn.setAttribute('aria-busy', 'true');
        const controls = card.querySelectorAll('[data-toast-action], button.suira-atoast-title');
        controls.forEach(el => el.setAttribute('aria-disabled', 'true'));
        const failure = card.querySelector('.suira-atoast-failure');
        if (failure) failure.remove();
        try {
          const result = typeof act.onClick === 'function'
            ? await act.onClick()
            : await payload.onAction?.(act.id, act);
          if (result?.ok === false && !result.canceled) throw new Error(result.error);
          if (token === currentToken && act.keepOpen !== true) hide(true);
        } catch (error) {
          if (token !== currentToken) return;
          const detail = document.createElement('span');
          detail.setAttribute('role', 'alert');
          detail.className = 'suira-atoast-failure';
          detail.textContent = /[\u4e00-\u9fff]/.test(error?.message) ? error.message : '操作未完成，请重试。';
          main.append(detail);
        } finally {
          if (token === currentToken) {
            pending = false;
            btn.removeAttribute('aria-busy');
            controls.forEach(el => el.removeAttribute('aria-disabled'));
            syncPause();
          }
        }
      }

      if (thumbnail) {
        const thumbWrap = document.createElement('div');
        thumbWrap.className = 'suira-atoast-thumb';
        const img = document.createElement('img');
        img.src = thumbnail;
        img.alt = '';
        img.decoding = 'async';
        thumbWrap.append(img);
        card.append(thumbWrap);
      }

      const main = document.createElement('div');
      main.className = 'suira-atoast-main';
      const head = document.createElement('div');
      head.className = 'suira-atoast-head';
      const destination = payload.destination;
      const titleEl = document.createElement(destination ? 'button' : 'b');
      titleEl.className = 'suira-atoast-title';
      titleEl.textContent = title || '已完成';
      if (destination) {
        titleEl.type = 'button';
        titleEl.title = '打开任务「' + destination.title + '」';
        titleEl.setAttribute('aria-label', titleEl.title);
        titleEl.dataset.paint = destination.tone;
        const folder = document.createElement('i');
        folder.className = 'task-folder-mark';
        folder.setAttribute('aria-hidden','true');
        const name = document.createElement('span');
        name.textContent = titleEl.textContent;
        titleEl.replaceChildren(folder, name);
        titleEl.addEventListener('click', () => perform(titleEl, { id: 'open-task', keepOpen: true }));
      }
      head.append(titleEl);

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'suira-atoast-close';
      closeBtn.setAttribute('aria-label', '关闭提示');
      closeBtn.dataset.icon = 'dismiss';
      closeBtn.innerHTML = root.suiraIcons.svg('dismiss');
      closeBtn.addEventListener('click', () => hide(true));
      head.append(closeBtn);
      main.append(head);
      if(destination?.preview){
        const {text,thumbnail}=destination.preview;
        const line=document.createElement('div');
        line.className='collection-preview';
        if(typeof thumbnail==='string'&&/^data:image\/(?:png|jpeg|webp);base64,/i.test(thumbnail)){
          const picture=document.createElement('img');
          picture.src=thumbnail;picture.alt='';
          line.append(picture);
        }
        const snippet=document.createElement('span');
        snippet.textContent=text;
        line.append(snippet);main.append(line);
      }

      if (subtitle) {
        const subEl = document.createElement('p');
        subEl.className = 'suira-atoast-sub';
        subEl.textContent = subtitle;
        main.append(subEl);
      }

      let countdownBtn = null;
      let countdownBase = '';
      if (actions.length) {
        const row = document.createElement('div');
        row.className = 'suira-atoast-actions';
        for (const act of actions) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'suira-atoast-btn' + (act.primary ? ' is-primary' : '');
          btn.dataset.toastAction = String(act.id || '');
          const baseLabel = String(act.label || act.id || '继续');
          btn.textContent = act.countdown ? formatCountdownLabel(baseLabel, durationMs) : baseLabel;
          if (act.countdown && !countdownBtn) {
            countdownBtn = btn;
            countdownBase = baseLabel;
          }
          btn.addEventListener('click', () => perform(btn, act));
          row.append(btn);
        }
        main.append(row);
      }

      const bar = document.createElement('div');
      bar.className = 'suira-atoast-progress';
      const fill = document.createElement('span');
      bar.append(fill);

      card.append(main, bar);
      card.addEventListener('pointerenter', () => { hovering = true; syncPause(); });
      card.addEventListener('pointerleave', () => { hovering = false; syncPause(); });
      card.addEventListener('focusin', () => { focused = true; syncPause(); });
      card.addEventListener('focusout', event => {
        focused = card.contains(event.relatedTarget);
        syncPause();
      });
      card.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || token !== currentToken) return;
        event.preventDefault();
        event.stopPropagation();
        hide(true);
      });

      hostEl.append(card);
      hostEl.hidden = false;
      hostEl.classList.add('is-visible');

      activeTimer = createToastTimer({
        durationMs,
        onTick: (left, total) => {
          if (token !== currentToken) return;
          const pct = Math.max(0, Math.min(100, (left / Math.max(1, total)) * 100));
          fill.style.width = `${pct.toFixed(1)}%`;
          if (countdownBtn) {
            const label = formatCountdownLabel(countdownBase, left);
            if (countdownBtn.textContent !== label) countdownBtn.textContent = label;
          }
        },
        onExpire: () => {
          if (token === currentToken) hide(true);
        }
      });
      activeTimer.start();
      return token;
    }

    return { show, hide };
  }

  const api = { formatCountdownLabel, createToastTimer, mount };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SuiraActionToast = api;
})(typeof window !== 'undefined' ? window : globalThis);
