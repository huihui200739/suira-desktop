'use strict';

(() => {
  const PROVIDER_ORDER = ['claude', 'antigravity', 'gpt'];
  const PROVIDER_LABELS = { claude: 'Claude', antigravity: '反重力', gpt: 'GPT' };

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#039;'
    }[ch]));
  }

  function formatClock(timestamp) {
    const num = Number(timestamp);
    if (!Number.isFinite(num) || num <= 0) return '--:--';
    const d = new Date(num);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function formatDateTime(timestamp) {
    const num = Number(timestamp);
    if (!Number.isFinite(num) || num <= 0) return '未知';
    const d = new Date(num);
    return `${d.getMonth() + 1}月${d.getDate()}日 ${formatClock(num)}`;
  }

  function formatDuration(ms) {
    const totalMin = Math.max(0, Math.floor(Number(ms || 0) / 60000));
    if (totalMin < 60) return `${totalMin} 分`;
    const hours = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    return mins > 0 ? `${hours} 小时 ${mins} 分` : `${hours} 小时`;
  }

  function safeTone(tone) {
    const allowed = new Set(['amber', 'blue', 'teal', 'violet', 'pink', 'green', 'indigo', 'coral']);
    return allowed.has(tone) ? tone : 'blue';
  }

  function safeStatus(status) {
    const allowed = new Set(['waiting', 'running', 'background', 'result', 'done_today', 'stopped_today', 'stale']);
    return allowed.has(status) ? status : 'stale';
  }

  function renderStatusPill(item) {
    const status = safeStatus(item?.status);
    const label = String(item?.statusLabel || '').trim() || ({
      waiting: `等你 · ${formatClock(item?.updatedAt)}`,
      running: `正在干 ${formatDuration(item?.durationMs)}`,
      background: '后台在跑',
      result: '有结果',
      done_today: '今天办完',
      stopped_today: '今日已停',
      stale: '一天以上没动'
    }[status] || '已暂停');
    const showDot = status === 'running' || status === 'background' || status === 'result';
    return `<span class="ar-status-pill" data-status="${status}">${showDot ? '<span class="ar-status-dot" aria-hidden="true"></span>' : ''}${escapeHtml(label)}</span>`;
  }

  function renderAvatar(item, small = false) {
    const ch = String(item?.badgeChar || item?.title || 'A').trim().slice(0, 1) || 'A';
    return `<span class="ar-avatar${small ? ' is-sm' : ''}" data-tone="${safeTone(item?.badgeTone)}" aria-hidden="true">${escapeHtml(ch)}</span>`;
  }

  function mount(root, options = {}) {
    if (!root) return null;
    const onToast = typeof options.onToast === 'function' ? options.onToast : () => {};
    const onBadgeUpdate = typeof options.onBadgeUpdate === 'function' ? options.onBadgeUpdate : () => {};

    const ui = {
      active: false,
      loading: false,
      snapshot: null,
      providerFilter: 'all',
      view: 'groups',
      metricFilter: '',
      searchQuery: '',
      expandedProviders: new Set(),
      doneExpanded: false,
      editingName: false,
      selectedSessionId: '',
      unsubscribe: null,
      requestSeq: 0
    };

    const $ = (sel) => root.querySelector(sel);

    function findSessionById(sessionId) {
      if (!sessionId || !ui.snapshot) return null;
      for (const provider of ui.snapshot.providers || []) {
        const hit = (provider.allItems || []).find((item) => item.id === sessionId);
        if (hit) return hit;
      }
      const inWaiting = (ui.snapshot.waitingItems || []).find((item) => item.id === sessionId);
      if (inWaiting) return inWaiting;
      const inDone = (ui.snapshot.doneTodayHighlight?.items || []).find((item) => item.id === sessionId);
      return inDone || null;
    }

    function matchesSearch(item, q) {
      if (!q) return true;
      const hay = `${item.title || ''} ${item.summary || ''} ${item.waitingPrompt || ''} ${item.projectName || ''} ${item.model || ''} ${item.providerName || ''}`.toLowerCase();
      return hay.includes(q);
    }

    function matchesMetric(item) {
      if (!ui.metricFilter) return true;
      if (ui.metricFilter === 'waiting') return item.status === 'waiting' && !item.dismissed;
      if (ui.metricFilter === 'result') return item.status === 'result';
      if (ui.metricFilter === 'running') return item.status === 'running' || item.status === 'background';
      return true;
    }

    function syncHeader(snap) {
      const waiting = Number(snap?.summary?.waiting || 0);
      const running = Number(snap?.summary?.running || 0);
      const doneToday = Number(snap?.summary?.doneToday || 0);
      const urgent = waiting > 0;

      const emblem = $('#ar-hero-emblem');
      if (emblem) {
        emblem.dataset.urgent = String(urgent);
      }
      const titleEl = $('#ar-hero-title');
      if (titleEl) titleEl.textContent = snap?.greeting?.headline || 'AI 看板';
      const subEl = $('#ar-hero-sub');
      if (subEl) {
        subEl.textContent = snap?.greeting?.subline || '正在扫描本机 Claude / 反重力 / GPT 会话…';
        subEl.dataset.urgent = String(urgent);
      }

      $('#ar-stat-result').textContent = String(snap?.summary?.result || 0);
      $('[data-ar-stat="result"]').setAttribute('aria-pressed', String(ui.metricFilter === 'result'));
      const statWaiting = $('#ar-stat-waiting');
      const statRunning = $('#ar-stat-running');
      const statDone = $('#ar-stat-done');
      if (statWaiting) statWaiting.textContent = String(waiting);
      if (statRunning) statRunning.textContent = String(running);
      if (statDone) statDone.textContent = String(doneToday);

      const tileWaiting = $('[data-ar-stat="waiting"]');
      const tileRunning = $('[data-ar-stat="running"]');
      const tileDone = $('[data-ar-stat="done"]');
      if (tileWaiting) {
        tileWaiting.dataset.hasValue = String(waiting > 0);
        tileWaiting.setAttribute('aria-pressed', String(ui.metricFilter === 'waiting'));
      }
      if (tileRunning) {
        tileRunning.setAttribute('aria-pressed', String(ui.metricFilter === 'running'));
      }
      if (tileDone) {
        tileDone.setAttribute('aria-pressed', String(ui.doneExpanded));
      }

      const updatedEl = $('#ar-updated-label');
      if (updatedEl) {
        updatedEl.textContent = snap?.updatedLabel ? `更新于 ${snap.updatedLabel}` : '准备就绪';
      }

      const notifyBtn = $('#ar-notify-btn');
      if (notifyBtn) {
        const enabled = Boolean(snap?.settings?.notifyWaiting);
        notifyBtn.setAttribute('aria-pressed', String(enabled));
        notifyBtn.title = enabled ? '已开启：有 AI 等你回话时桌面提醒' : '点击开启等待回话桌面提醒';
      }

      const nameForm = $('#ar-name-form');
      const nameRow = $('#ar-greeting-row');
      if (nameForm && nameRow) {
        nameForm.hidden = !ui.editingName;
        nameRow.hidden = ui.editingName;
      }

      onBadgeUpdate({
        waiting,
        running,
        activeTotal: Number(snap?.summary?.activeTotal || 0)
      });
    }

    function renderWaitingInbox(snap) {
      const host = $('#ar-inbox-card');
      const restoreBtn = $('#ar-restore-dismissed');
      if (!host) return;
      const items = Array.isArray(snap?.waitingItems) ? snap.waitingItems : [];
      const dismissedCount = Number(snap?.dismissedWaitingCount || 0);

      if (restoreBtn) {
        restoreBtn.hidden = dismissedCount <= 0;
        restoreBtn.textContent = `恢复已处理 (${dismissedCount})`;
      }

      if (!items.length) {
        host.innerHTML = `
          <div class="ar-inbox-empty">
            <span class="ar-inbox-check" aria-hidden="true">
              <svg viewBox="0 0 24 24"><path d="m5.5 12.5 4.2 4.2L18.5 8"/></svg>
            </span>
            <b>现在没有事等你</b>
            <p>各条线都在自己往前走</p>
          </div>
        `;
        return;
      }

      host.innerHTML = `<div class="ar-waiting-list">${items.map((item) => {
        const promptText = item.waitingPrompt || item.summary || '等待你的回复或确认';
        const projPart = item.projectName ? `<span>${escapeHtml(item.projectName)}</span>` : '';
        return `
          <article class="ar-waiting-item" data-session-id="${escapeHtml(item.id)}">
            <div class="ar-waiting-item-top">
              ${renderAvatar(item)}
              <div class="ar-waiting-item-body">
                <div class="ar-waiting-item-head">
                  <span class="ar-waiting-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</span>
                  ${renderStatusPill(item)}
                </div>
                <p class="ar-waiting-prompt">${escapeHtml(promptText)}</p>
              </div>
            </div>
            <div class="ar-waiting-actions">
              <span class="ar-waiting-meta">
                <span class="ar-provider-dot" data-provider="${escapeHtml(item.provider)}" aria-hidden="true"></span>
                <span>${escapeHtml(item.providerName || PROVIDER_LABELS[item.provider] || item.provider)}</span>
                ${projPart}
              </span>
              <div class="ar-mini-btns">
                ${item.cwd ? `<button class="ar-mini-btn" type="button" data-ar-act="open-dir" data-sid="${escapeHtml(item.id)}">目录</button>` : ''}
                <button class="ar-mini-btn" type="button" data-ar-act="detail" data-sid="${escapeHtml(item.id)}">详情</button>
                <button class="ar-mini-btn is-done" type="button" data-ar-act="dismiss-waiting" data-sid="${escapeHtml(item.id)}">已处理</button>
              </div>
            </div>
          </article>
        `;
      }).join('')}</div>`;
    }

    function renderDoneBanner(snap) {
      const banner = $('#ar-done-banner');
      const countEl = $('#ar-done-count');
      const previewEl = $('#ar-done-preview');
      const listEl = $('#ar-done-list');
      const toggleBtn = $('#ar-done-toggle');
      if (!banner || !countEl || !previewEl || !listEl || !toggleBtn) return;

      const highlight = snap?.doneTodayHighlight || { count: 0, latestTitle: '', latestSummary: '', items: [] };
      const count = Number(highlight.count || 0);
      const items = Array.isArray(highlight.items) ? highlight.items : [];

      banner.dataset.expanded = String(ui.doneExpanded && items.length > 0);
      toggleBtn.setAttribute('aria-expanded', String(ui.doneExpanded && items.length > 0));
      countEl.textContent = `今天办完 ${count} 件`;
      previewEl.textContent = count > 0
        ? (highlight.latestTitle || highlight.latestSummary || '点击查看今日已完成记录')
        : '今天还没有办完的会话记录';

      if (!ui.doneExpanded || !items.length) {
        listEl.hidden = true;
        listEl.innerHTML = '';
        return;
      }

      listEl.hidden = false;
      listEl.innerHTML = items.map((item) => {
        const providerLabel = item.providerName || PROVIDER_LABELS[item.provider] || item.provider || '';
        return `
        <button class="ar-done-row" type="button" data-ar-open-detail="${escapeHtml(item.id)}">
          <span class="ar-provider-dot ar-done-dot" data-provider="${escapeHtml(item.provider)}" title="${escapeHtml(providerLabel)}" aria-hidden="true"></span>
          ${renderAvatar(item, true)}
          <span class="ar-done-row-copy">
            <b>${escapeHtml(item.title)}</b>
            <span>${escapeHtml(item.summary || item.providerName || '')}</span>
          </span>
          <span class="ar-done-row-time">${escapeHtml(formatClock(item.updatedAt))}</span>
        </button>
      `;
      }).join('');
    }

    function renderSourcesBar(snap) {
      const host = $('#ar-sources-chips');
      if (!host) return;
      const providers = Array.isArray(snap?.providers) ? snap.providers : [];
      host.innerHTML = providers.map((p) => `
        <span class="ar-source-chip" data-detected="${String(Boolean(p.detected))}" title="${escapeHtml((p.sources || []).join('\n') || '未检测到本地目录')}">
          <span class="ar-provider-dot" data-provider="${escapeHtml(p.id)}" aria-hidden="true"></span>
          <span>${escapeHtml(p.name)} ${p.detected ? `(${Number(p.counts?.total || 0)})` : '未发现'}</span>
        </span>
      `).join('');
    }

    function renderFilterPills(snap) {
      const host = $('#ar-filter-pills');
      if (!host) return;
      const providers = Array.isArray(snap?.providers) ? snap.providers : [];
      const totalAll = Number(snap?.summary?.totalSessions || 0);
      const allCount = totalAll || providers.reduce((n,p) => n + (p.counts?.total || 0),0);

      const pills = [`
        <button class="ar-filter-pill" type="button" data-ar-filter="all" aria-pressed="${String(ui.providerFilter === 'all')}">
          <span>全部</span>
          <span class="ar-pill-count is-neutral">${allCount}</span>
        </button>
      `];

      for (const p of providers) {
        const total = Number(p.counts?.total || 0);
        const count = '<span class="ar-pill-count is-neutral">' + total + '</span>';

        pills.push(`
          <button class="ar-filter-pill" type="button" data-ar-filter="${escapeHtml(p.id)}" aria-pressed="${String(ui.providerFilter === p.id)}">
            <span class="ar-provider-dot" data-provider="${escapeHtml(p.id)}" aria-hidden="true"></span>
            <span>${escapeHtml(p.name)}</span>
            ${count}
          </button>
        `);
      }

      host.innerHTML = pills.join('');
    }

    function sessionLine(value) {
      const text = String(value || '').replace(/(?:request[_ -]?id|trace[_ -]?id)\s*[:=]\s*[\w-]+/ig, '')
        .replace(/!?\[([^\]]*)\]\([^)]+\)/g, '$1').replace(/https?:\/\/\S+/g, '')
        .replace(/[*~\x60#]+/g, ' ').replace(/^\s*[-+>]+\s*/, '').replace(/\s+/g, ' ').trim();
      if (/402\s+Insufficient Balance/i.test(text)) return '余额不足，请检查账户';
      if (/^Generate a short git branch name/i.test(text)) return '生成 Git 分支名';
      return text.split(/\s*\|.*\|/)[0].trim().replace(/[（(]\s*[）)]/g, '');
    }

    function renderSessionRow(item) {
      const summary = sessionLine(item.status === 'waiting' ? item.waitingPrompt || item.summary : item.summary);
      const title = sessionLine(item.title);
      const generic = !title || /^(GPT|Claude|反重力)\s*会话$/i.test(title);
      const task = (generic && summary ? summary : title) || '未命名会话';
      const project = item.projectName !== '本地会话' ? item.projectName : '';
      const detail = summary !== task && !/^(我是\s*Gemini|I am Gemini)/i.test(summary) ? summary : '';
      const subtitle = [project, detail || (item.status === 'waiting' ? '等待你的确认' : '')].filter(Boolean).join(' · ');
      return `
        <div class="ar-session-row" role="button" tabindex="0" data-status="${safeStatus(item.status)}" data-ar-open-detail="${escapeHtml(item.id)}">
          ${renderAvatar(item)}
          <div class="ar-session-body">
            <div class="ar-session-title-line">
              ${ui.view === 'recent' ? '<span class="ar-source-name">' + escapeHtml(item.providerName || PROVIDER_LABELS[item.provider] || item.provider) + '</span>' : ''}
              <span class="ar-session-title" title="${escapeHtml(item.title)}">${escapeHtml(task)}</span>
            </div>
            ${subtitle ? '<div class="ar-session-summary" title="' + escapeHtml(subtitle) + '">' + escapeHtml(subtitle) + '</div>' : ''}
          </div>
          <div class="ar-session-right">
            ${renderStatusPill(item)}
            ${ui.view === 'recent' ? '<span class="ar-update-time">' + formatDateTime(item.updatedAt) + '</span>' : ''}
          </div>
        </div>
      `;
    }

    function renderProviderGroups(snap) {
      const host = $('#ar-groups');
      if (!host) return;
      const providers = Array.isArray(snap?.providers) ? snap.providers : [];
      const q = ui.searchQuery.trim().toLowerCase();
      const filteredProviders = providers.filter((p) => ui.providerFilter === 'all' || p.id === ui.providerFilter);

      const filtering = Boolean(q || ui.metricFilter);
      const matches = filteredProviders.map(provider => ({
        provider, items:(provider.allItems || []).filter(item => matchesSearch(item,q) && matchesMetric(item))
      }));
      const loaded = matches.reduce((n, group) => n + group.items.length,0);
      const hasFilter = filtering || ui.providerFilter !== 'all';
      $('#ar-clear').hidden = !hasFilter;
      const recent = ui.view === 'recent';
      $('#ar-match-count').textContent = filtering ? '已载入的会话中匹配 ' + loaded + ' 条'
        : recent ? '已载入 ' + loaded + ' 条' : '';
      if ((!filteredProviders.length || hasFilter || recent) && !loaded) {
        host.innerHTML = '<div class="ar-group-card"><div class="ar-group-empty">' +
          (hasFilter ? '没有符合条件的会话，试试清除筛选' : '还没有会话。打开 AI 工具开始一次对话即可。') + '</div></div>';
        return;
      }
      if (recent) {
        const ordered = matches.flatMap(group => group.items)
          .sort((a,b) => (Number(b.updatedAt)||0) - (Number(a.updatedAt)||0));
        host.innerHTML = '<section class="ar-group-card ar-recent" aria-label="最近更新的会话"><div class="ar-session-list">' +
          ordered.map(renderSessionRow).join('') + '</div></section>';
        return;
      }
      host.innerHTML = matches.filter(group => !filtering || group.items.length).map(({provider, items}) => {
        const rows = filtering || ui.expandedProviders.has(provider.id) ? items : (provider.visibleItems || []);
        const total = Number(provider.counts?.total || (provider.allItems || []).length || 0);
        const loadedCount = (provider.allItems || []).length;
        const truncatedCount = Math.max(0, Number(provider.truncatedCount ?? (total - loadedCount)) || 0);
        const isTruncated = truncatedCount > 0;
        const hasMore = !q && !ui.metricFilter && loadedCount > (provider.visibleItems || []).length;

        const bodyHtml = rows.length
          ? `<div class="ar-session-list">${rows.map(renderSessionRow).join('')}</div>`
          : `<div class="ar-group-empty">${
            q || ui.metricFilter
              ? '当前筛选条件下没有匹配的会话'
              : (provider.detected ? '目前还没有活跃会话，启动一次对话后会自动出现' : `未在本机检测到 ${escapeHtml(provider.name)} 会话目录`)
          }</div>`;

        let footHtml = '';
        if (!q && !ui.metricFilter && (hasMore || ui.expandedProviders.has(provider.id) || isTruncated)) {
          const expanded = ui.expandedProviders.has(provider.id);
          const leftCopy = expanded
            ? (isTruncated
              ? `已展示最近 ${rows.length} 条（共发现 ${total} 条，另有 ${truncatedCount} 条更早记录未载入）`
              : `已展示全部 ${rows.length} 条记录`)
            : (provider.footerLine || (hasMore
              ? `另有 ${loadedCount - (provider.visibleItems || []).length} 条已载入历史记录${isTruncated ? ` · 另有 ${truncatedCount} 条更早记录未载入` : ''}`
              : `已展示最近 ${rows.length} 条（共发现 ${total} 条，另有 ${truncatedCount} 条更早记录未载入）`));
          const toggleLabel = expanded ? '收起 ↑' : (isTruncated ? `展开最近 ${loadedCount} 条 →` : '展开全部 →');
          const toggleBtnHtml = (hasMore || expanded)
            ? `<button class="ar-text-link" type="button" data-ar-toggle-group="${escapeHtml(provider.id)}">${toggleLabel}</button>`
            : '';
          footHtml = `
            <div class="ar-group-foot">
              <span>${escapeHtml(leftCopy)}</span>
              ${toggleBtnHtml}
            </div>
          `;
        }

        const headerToggleTitle = isTruncated
          ? `展开或收起最近 ${loadedCount} 条已载入会话（共发现 ${total} 条）`
          : '展开或收起全部会话';
        const manuallyExpanded = ui.expandedProviders.has(provider.id);
        const headerTotalLabel = (q || ui.metricFilter)
          ? `匹配 ${rows.length} / 共 ${total} 条`
          : manuallyExpanded
            ? (isTruncated ? `收起 · 最近 ${rows.length} / 共 ${total} 条 ↑` : `收起 · 共 ${total} 条 ↑`)
            : (rows.length < total ? `显示 ${rows.length} / 共 ${total} 条 →` : `共 ${total} 条`);

        return `
          <section class="ar-group-card" data-provider="${escapeHtml(provider.id)}" aria-label="${escapeHtml(provider.name)}">
            <header class="ar-group-head">
              <div class="ar-group-head-left">
                <span class="ar-group-bar" data-provider="${escapeHtml(provider.id)}" aria-hidden="true"></span>
                <span class="ar-group-name">${escapeHtml(provider.name)}</span>
                <span class="ar-group-summary">${escapeHtml(provider.summaryLine || '暂无活跃会话')}</span>
              </div>
              <button class="ar-group-total-btn" type="button" data-ar-toggle-group="${escapeHtml(provider.id)}" ${hasMore || manuallyExpanded && !filtering ? `aria-expanded="${manuallyExpanded}" title="${escapeHtml(headerToggleTitle)}"` : "disabled"}>
                ${escapeHtml(headerTotalLabel)}
              </button>
            </header>
            ${bodyHtml}
            ${footHtml}
          </section>
        `;
      }).join('');
    }

    function renderDetailModal() {
      const backdrop = $('#ar-detail-backdrop');
      if (!backdrop) return;
      const item = findSessionById(ui.selectedSessionId);
      if (!item) {
        backdrop.hidden = true;
        return;
      }
      backdrop.hidden = false;

      const avatarHost = $('#ar-detail-avatar');
      const titleEl = $('#ar-detail-title');
      const badgesEl = $('#ar-detail-badges');
      const summaryEl = $('#ar-detail-summary');
      const promptBlock = $('#ar-detail-prompt-block');
      const promptEl = $('#ar-detail-prompt');
      const metaEl = $('#ar-detail-meta');
      const openDirBtn = $('#ar-detail-open-dir');
      const revealBtn = $('#ar-detail-reveal');
      const dismissBtn = $('#ar-detail-dismiss');

      if (avatarHost) avatarHost.innerHTML = renderAvatar(item);
      if (titleEl) titleEl.textContent = item.title || '未命名会话';
      if (badgesEl) {
        badgesEl.innerHTML = `
          <span class="ar-source-chip">
            <span class="ar-provider-dot" data-provider="${escapeHtml(item.provider)}" aria-hidden="true"></span>
            <span>${escapeHtml(item.providerName || PROVIDER_LABELS[item.provider] || item.provider)}</span>
          </span>
          ${renderStatusPill(item)}
        `;
      }
      if (summaryEl) {
        summaryEl.textContent = item.summary || '暂无更多摘要';
      }
      if (promptBlock && promptEl) {
        const hasPrompt = Boolean(item.waitingPrompt);
        promptBlock.hidden = !hasPrompt;
        promptEl.textContent = item.waitingPrompt || '';
      }
      if (metaEl) {
        const metaRows = [
          { label: '项目目录', value: item.cwd || '未记录' },
          { label: '模型 / 引擎', value: item.model || item.providerName || '自动识别' },
          { label: '开始时间', value: formatDateTime(item.startedAt) },
          { label: '最近活跃', value: formatDateTime(item.updatedAt) }
        ];
        metaEl.innerHTML = metaRows.map((m) => `
          <div class="ar-detail-meta-item" title="${escapeHtml(m.value)}">
            <span>${escapeHtml(m.label)}</span>
            <b>${escapeHtml(m.value)}</b>
          </div>
        `).join('');
      }
      if (openDirBtn) openDirBtn.hidden = !item.cwd;
      if (revealBtn) revealBtn.hidden = !item.sourcePath;
      if (dismissBtn) {
        const showDismiss = item.status === 'waiting';
        dismissBtn.hidden = !showDismiss;
        if (showDismiss) {
          dismissBtn.dataset.action = item.dismissed ? 'restore-waiting' : 'dismiss-waiting';
          dismissBtn.textContent = item.dismissed ? '恢复等待提醒' : '标记已处理';
        }
      }
    }

    function renderSnapshot(snap) {
      if (!snap || snap.ok === false) return;
      const focused = document.activeElement;
      const attribute = ['data-ar-open-detail','data-ar-filter','data-ar-toggle-group'].find(name => focused?.hasAttribute(name));
      const value = attribute && focused.getAttribute(attribute);
      ui.snapshot = snap;
      syncHeader(snap);
      renderWaitingInbox(snap);
      renderDoneBanner(snap);
      renderSourcesBar(snap);
      renderFilterPills(snap);
      renderProviderGroups(snap);
      if (ui.selectedSessionId) renderDetailModal();
      else if (value && !focused.isConnected) {
        root.querySelector('['+attribute+'="'+CSS.escape(value)+'"]')?.focus({preventScroll:true});
      }
    }

    async function refresh(force = false) {
      if (!window.suira?.agents?.snapshot) return null;
      const seq = ++ui.requestSeq;
      const refreshBtn = $('#ar-refresh-btn');
      if (force && refreshBtn) refreshBtn.classList.add('is-spinning');
      try {
        const snap = await window.suira.agents.snapshot({ force: Boolean(force) });
        if (seq !== ui.requestSeq) return snap;
        if (snap?.ok) renderSnapshot(snap);
        return snap;
      } catch (error) {
        onToast(error?.message || '扫描本机 AI 会话失败', 'error');
        return null;
      } finally {
        if (refreshBtn) refreshBtn.classList.remove('is-spinning');
      }
    }

    async function runAction(type, sessionId) {
      if (!window.suira?.agents?.action) return;
      try {
        const res = await window.suira.agents.action({ type, sessionId });
        if (res?.canceled) return;
        if (!res?.ok) {
          onToast(res?.error || '操作未完成', 'error');
          return;
        }
        if (res.snapshot) renderSnapshot(res.snapshot);
        if (type === 'copy-summary') onToast('已复制会话摘要', 'copied');
        else if (type === 'to-shelf') onToast(res.message || '已加入任务', 'success');
        else if (type === 'dismiss-waiting') onToast('已标记处理，有新进展时会自动再提醒', 'success');
        else if (type === 'restore-waiting') onToast('已恢复等待提醒', 'success');
      } catch (error) {
        onToast(error?.message || '执行操作失败', 'error');
      }
    }

    async function saveGreetingName() {
      const input = $('#ar-name-input');
      if (!input || !window.suira?.agents?.updateSettings) {
        ui.editingName = false;
        if (ui.snapshot) syncHeader(ui.snapshot);
        return;
      }
      const greetingName = input.value.trim().slice(0, 24);
      ui.editingName = false;
      try {
        const res = await window.suira.agents.updateSettings({ greetingName });
        if (res?.ok && res.snapshot) {
          renderSnapshot(res.snapshot);
          onToast(greetingName ? `问候称呼已改为「${greetingName}」` : '已恢复默认称呼', 'success');
        } else if (ui.snapshot) {
          syncHeader(ui.snapshot);
        }
      } catch (error) {
        onToast(error?.message || '保存称呼失败', 'error');
        if (ui.snapshot) syncHeader(ui.snapshot);
      }
    }

    async function toggleNotifyWaiting() {
      if (!window.suira?.agents?.updateSettings) return;
      const next = !Boolean(ui.snapshot?.settings?.notifyWaiting);
      try {
        const res = await window.suira.agents.updateSettings({ notifyWaiting: next });
        if (res?.ok && res.snapshot) {
          renderSnapshot(res.snapshot);
          onToast(next ? '已开启：有窗口等你回话时弹出桌面提醒' : '已关闭等待回话桌面提醒', 'success');
        }
      } catch (error) {
        onToast(error?.message || '更新提醒设置失败', 'error');
      }
    }

    let detailTrigger;
    function openDetail(sessionId, trigger) {
      detailTrigger = trigger;
      if (!sessionId) return;
      ui.selectedSessionId = sessionId;
      renderDetailModal();
      $('#ar-detail-close')?.focus();
    }

    function closeDetail() {
      if (!ui.selectedSessionId) return false;
      const last = ui.selectedSessionId;
      ui.selectedSessionId = '';
      const backdrop = $('#ar-detail-backdrop');
      if (backdrop) backdrop.hidden = true;
      if (ui.active) {
        const trigger = detailTrigger?.isConnected ? detailTrigger
          : root.querySelector('[data-ar-open-detail="' + CSS.escape(last) + '"]');
        (trigger || $('#ar-search-input'))?.focus({preventScroll:true});
      }
      detailTrigger = null;
      return true;
    }

    function bindEvents() {
      root.addEventListener('click', (event) => {
        const target = event.target;
        if (!(target instanceof Element)) return;

        const view = target.closest('[data-ar-view]');
        if (view) {
          ui.view = view.dataset.arView;
          root.querySelectorAll('[data-ar-view]').forEach(btn => btn.setAttribute('aria-pressed', String(btn === view)));
          if (ui.snapshot) renderProviderGroups(ui.snapshot);
          return;
        }
        if (target.closest('#ar-clear')) {
          ui.metricFilter = '';
          ui.providerFilter = 'all';
          ui.searchQuery = '';
          $('#ar-search-input').value = '';
          if (ui.snapshot) {
            syncHeader(ui.snapshot);
            renderFilterPills(ui.snapshot);
            renderProviderGroups(ui.snapshot);
          }
          $('#ar-search-input').focus({preventScroll:true});
          return;
        }
        const statBtn = target.closest('[data-ar-stat]');
        if (statBtn) {
          const metric = statBtn.dataset.arStat;
          if (metric === 'done') {
            ui.doneExpanded = !ui.doneExpanded;
            if (ui.snapshot) {
              syncHeader(ui.snapshot);
              renderDoneBanner(ui.snapshot);
            }
          } else {
            ui.metricFilter = ui.metricFilter === metric ? '' : metric;
            if (ui.snapshot) {
              syncHeader(ui.snapshot);
              renderProviderGroups(ui.snapshot);
            }
          }
          return;
        }

        const filterBtn = target.closest('[data-ar-filter]');
        if (filterBtn) {
          ui.providerFilter = filterBtn.dataset.arFilter || 'all';
          if (ui.snapshot) {
            renderFilterPills(ui.snapshot);
            renderProviderGroups(ui.snapshot);
            root.querySelector('[data-ar-filter="' + CSS.escape(ui.providerFilter) + '"]')?.focus({preventScroll:true});
          }
          return;
        }

        const toggleGroupBtn = target.closest('[data-ar-toggle-group]');
        if (toggleGroupBtn) {
          const pid = toggleGroupBtn.dataset.arToggleGroup;
          if (pid) {
            if (ui.expandedProviders.has(pid)) ui.expandedProviders.delete(pid);
            else ui.expandedProviders.add(pid);
            if (ui.snapshot) renderProviderGroups(ui.snapshot);
            root.querySelector('[data-ar-toggle-group="' + CSS.escape(pid) + '"]')?.focus({preventScroll:true});
          }
          return;
        }

        const actBtn = target.closest('[data-ar-act]');
        if (actBtn) {
          const act = actBtn.dataset.arAct;
          const sid = actBtn.dataset.sid || '';
          if (act === 'detail') openDetail(sid, actBtn);
          else if (act) runAction(act, sid);
          return;
        }

        const openDetailEl = target.closest('[data-ar-open-detail]');
        if (openDetailEl) {
          openDetail(openDetailEl.dataset.arOpenDetail || '', openDetailEl);
          return;
        }

        if (target.closest('#ar-done-toggle')) {
          ui.doneExpanded = !ui.doneExpanded;
          if (ui.snapshot) {
            syncHeader(ui.snapshot);
            renderDoneBanner(ui.snapshot);
          }
          return;
        }

        if (target.closest('#ar-refresh-btn')) {
          refresh(true);
          return;
        }

        if (target.closest('#ar-notify-btn')) {
          toggleNotifyWaiting();
          return;
        }

        if (target.closest('#ar-restore-dismissed')) {
          runAction('restore-waiting', '');
          return;
        }

        if (target.closest('#ar-name-edit-btn')) {
          ui.editingName = true;
          if (ui.snapshot) syncHeader(ui.snapshot);
          const input = $('#ar-name-input');
          if (input) {
            input.value = ui.snapshot?.settings?.greetingName || '';
            input.focus();
            input.select();
          }
          return;
        }

        if (target.closest('#ar-detail-close') || target === $('#ar-detail-backdrop')) {
          closeDetail();
          return;
        }

        if (target.closest('#ar-detail-open-dir')) {
          runAction('open-dir', ui.selectedSessionId);
          return;
        }
        if (target.closest('#ar-detail-reveal')) {
          runAction('reveal-log', ui.selectedSessionId);
          return;
        }
        if (target.closest('#ar-detail-copy')) {
          runAction('copy-summary', ui.selectedSessionId);
          return;
        }
        if (target.closest('#ar-detail-shelf')) {
          runAction('to-shelf', ui.selectedSessionId);
          return;
        }
        if (target.closest('#ar-detail-dismiss')) {
          const btn = $('#ar-detail-dismiss');
          const act = btn?.dataset.action || 'dismiss-waiting';
          runAction(act, ui.selectedSessionId);
        }
      });

      root.addEventListener('keydown', (event) => {
        const target = event.target;
        if (!(target instanceof Element)) return;
        if (target.id === 'ar-name-input' && event.key === 'Escape') {
          event.preventDefault();
          ui.editingName = false;
          if (ui.snapshot) syncHeader(ui.snapshot);
          return;
        }
        const row = target.closest('.ar-session-row[data-ar-open-detail]');
        if (row && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          openDetail(row.dataset.arOpenDetail || '', row);
        }
      });

      $('#ar-name-form')?.addEventListener('submit', (event) => {
        event.preventDefault();
        saveGreetingName();
      });

      $('#ar-search-input')?.addEventListener('input', (event) => {
        ui.searchQuery = String(event.target.value || '');
        if (ui.snapshot) renderProviderGroups(ui.snapshot);
      });
    }

    function activate() {
      ui.active = true;
      if (!ui.unsubscribe && window.suira?.agents?.onUpdated) {
        ui.unsubscribe = window.suira.agents.onUpdated((snap) => {
          if (snap?.ok) renderSnapshot(snap);
        });
      }
      window.suira?.agents?.watch?.(true)?.catch?.(() => {});
      return refresh(false);
    }

    function deactivate() {
      ui.active = false;
      window.suira?.agents?.watch?.(false)?.catch?.(() => {});
    }

    bindEvents();

    return {
      activate,
      deactivate,
      refresh,
      closeDetail,
      renderSnapshot,
      getState: () => ({ ...ui, providerOrder: PROVIDER_ORDER })
    };
  }

  window.SuiraAgentRadar = { mount, formatDuration, formatClock };
})();
