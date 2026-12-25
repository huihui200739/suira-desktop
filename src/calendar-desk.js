'use strict';
(() => {
  const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  const CURRENCY_SYM = { CNY: '¥', USD: '$', HKD: 'HK$', EUR: '€', JPY: '¥' };
  const TO_CNY = { CNY: 1, USD: 7.2, HKD: 0.92, EUR: 7.8, JPY: 0.048 };
  const CYCLE_LABELS = { monthly: '每月', yearly: '每年', quarterly: '每季' };

  const BRAND_VISUALS = {
    cursor: { label: 'Cursor', svg: '<svg viewBox="0 0 24 24"><path d="M5 4l14 7.2-6.2 1.8L10.8 19 5 4z" fill="currentColor" stroke="currentColor" stroke-width="1" stroke-linejoin="round"/></svg>' },
    claude: { label: 'Claude', svg: '<svg viewBox="0 0 24 24"><path d="M12 4.5v15M4.5 12h15M6.7 6.7l10.6 10.6M17.3 6.7L6.7 17.3" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>' },
    chatgpt: { label: 'ChatGPT', svg: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="5.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 6.5v11M7.2 9.2l9.6 5.6M16.8 9.2l-9.6 5.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>' },
    notion: { label: 'Notion', svg: '<svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="4" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M8.5 16.5V8l6.2 8.5V8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>' },
    figma: { label: 'Figma', svg: '<svg viewBox="0 0 24 24"><circle class="cd-fg-blue" cx="14.5" cy="12" r="2.6"/><path class="cd-fg-red" d="M9.5 6.8a2.6 2.6 0 1 1 0 5.2H12V6.8H9.5z"/><path class="cd-fg-coral" d="M12 6.8h2.5a2.6 2.6 0 1 1 0 5.2H12V6.8z"/><path class="cd-fg-green" d="M9.5 12H12v5.2a2.6 2.6 0 1 1-2.5-5.2z"/><path class="cd-fg-purple" d="M9.5 12a2.6 2.6 0 0 1 0-5.2"/></svg>' },
    github: { label: 'GitHub', svg: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="7.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M9 15.5c1.5.7 4.5.7 6 0M9.5 10.5v1M14.5 10.5v1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>' },
    icloud: { label: 'iCloud+', svg: '<svg viewBox="0 0 24 24"><path d="M7.5 17h9.2a3.3 3.3 0 0 0 .5-6.5A4.7 4.7 0 0 0 8.3 9a3.5 3.5 0 0 0-.8 8z" fill="currentColor"/></svg>' },
    spotify: { label: 'Spotify', svg: '<svg viewBox="0 0 24 24"><path d="M6.5 9.5c3.5-1 7.6-.8 11 .8M7.5 13c2.8-.8 6.2-.6 9 .7M8.8 16.3c2.2-.5 4.7-.4 6.8.6" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/></svg>' },
    netflix: { label: 'Netflix', svg: '<svg viewBox="0 0 24 24"><path d="M8 18V6h2.6l3.4 8.2V6H16v12h-2.5L10 9.6V18H8z" fill="currentColor"/></svg>' },
    youtube: { label: 'YouTube', svg: '<svg viewBox="0 0 24 24"><path d="M10 8.5l6 3.5-6 3.5z" fill="currentColor"/></svg>' },
    bilibili: { label: 'B站大会员', svg: '<svg viewBox="0 0 24 24"><rect x="5" y="7.5" width="14" height="10.5" rx="3" fill="none" stroke="currentColor" stroke-width="2"/><path d="M9 5l2 2.5M15 5l-2 2.5M9.5 12v1.8M14.5 12v1.8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>' },
    qqvideo: { label: '腾讯视频', svg: '<svg viewBox="0 0 24 24"><path d="M9.5 8l7 4-7 4z" fill="currentColor"/></svg>' },
    iqiyi: { label: '爱奇艺', svg: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="6" fill="none" stroke="currentColor" stroke-width="2.2"/><path d="M10.5 9.5l4.5 2.5-4.5 2.5z" fill="currentColor"/></svg>' },
    netease: { label: '网易云音乐', svg: '<svg viewBox="0 0 24 24"><path d="M10 16a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5zm2.5-2.5V6.5l5-1v6.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>' },
    baidu: { label: '网盘会员', svg: '<svg viewBox="0 0 24 24"><path d="M7 16.5h10a3 3 0 0 0 .4-6A4.5 4.5 0 0 0 8.5 9.2 3.3 3.3 0 0 0 7 16.5z" fill="none" stroke="currentColor" stroke-width="2"/></svg>' },
    wps: { label: 'WPS 会员', svg: '<svg viewBox="0 0 24 24"><path d="M6 8l3 8 3-5 3 5 3-8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>' },
    aliyun: { label: '云服务器', svg: '<svg viewBox="0 0 24 24"><path d="M6.5 9h3.5l-1.5 3 1.5 3H6.5L5 12l1.5-3zm11 0H14l1.5 3-1.5 3h3.5L19 12l-1.5-3zM10 12h4" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>' },
    adobe: { label: 'Adobe', svg: '<svg viewBox="0 0 24 24"><path d="M6 18L10.5 6h3L18 18h-2.8l-1-3h-4.4l-1 3H6z" fill="currentColor"/></svg>' },
    rent: { label: '房租/账单', svg: '<svg viewBox="0 0 24 24"><path d="M4.5 11.5L12 5l7.5 6.5M7 10.5V18h10v-7.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>' },
    custom: { label: '自定义', svg: '<svg viewBox="0 0 24 24"><rect x="5" y="6.5" width="14" height="11" rx="2.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M5 10.5h14" stroke="currentColor" stroke-width="2"/></svg>' }
  };

  const STARTER_PRESETS = [
    { brand: 'cursor', short: 'Cursor', name: 'Cursor Pro', amount: 20, currency: 'USD', cycle: 'monthly' },
    { brand: 'icloud', short: 'iCloud+', name: 'iCloud+ 200GB', amount: 21, currency: 'CNY', cycle: 'monthly' },
    { brand: 'bilibili', short: 'B站大会员', name: 'B站大会员', amount: 25, currency: 'CNY', cycle: 'monthly' },
    { brand: 'spotify', short: 'Spotify', name: 'Spotify', amount: 15, currency: 'CNY', cycle: 'monthly' }
  ];

  function eventEmoji(ev) {
    const title = String(ev?.title || '');
    if (/航班|机票|高铁|火车|出发|旅行|出差|飞/.test(title)) return { emoji: '✈️', tone: 'sky' };
    if (/会|评审|讨论|同步|面试|电话|汇报/.test(title)) return { emoji: '🎙️', tone: 'blue' };
    if (/上线|发布|发版|交付|截止|deadline/i.test(title)) return { emoji: '🚀', tone: 'violet' };
    if (/生日|纪念|聚餐|晚饭|约会|电影/.test(title)) return { emoji: '🎂', tone: 'pink' };
    if (/体检|医院|看牙|复查/.test(title)) return { emoji: '🏥', tone: 'emerald' };
    if (/工资|发薪|还款|交租|房租|账单/.test(title)) return { emoji: '💰', tone: 'amber' };
    if (/快递|取件|寄/.test(title)) return { emoji: '📦', tone: 'orange' };
    const cat = ev?.meta?.category;
    if (cat === 'personal') return { emoji: '🌿', tone: 'emerald' };
    if (cat === 'study') return { emoji: '📚', tone: 'violet' };
    return { emoji: '📌', tone: 'blue' };
  }

  function dateKey(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }

  function monthKeyOf(year, month1) {
    return `${year}-${String(month1).padStart(2, '0')}`;
  }

  function daysInMonth(year, month1) {
    return new Date(year, month1, 0).getDate();
  }

  function billingOccursInMonth(item, year, month1) {
    if (!item || item.paused) return false;
    if (item.cycle === 'yearly') return item.month === month1;
    if (item.cycle === 'quarterly') {
      const start = item.month || 1;
      return (((month1 - start) % 3) + 3) % 3 === 0;
    }
    return true;
  }

  function billingInMonth(items, year, month1) {
    const maxD = daysInMonth(year, month1);
    const mKey = monthKeyOf(year, month1);
    return (items || [])
      .filter((it) => billingOccursInMonth(it, year, month1))
      .map((it) => {
        const dueDay = Math.min(Number(it.day) || 1, maxD);
        const paid = Array.isArray(it.paidMonths) && it.paidMonths.includes(mKey);
        const cny = Math.round((Number(it.amount) || 0) * (TO_CNY[it.currency] || 1) * 100) / 100;
        return { ...it, dueDay, monthKey: mKey, paid, cny };
      });
  }

  const odometerPrev = new WeakMap();
  function rollNumber(el, target, { decimals = 0, duration = 420 } = {}) {
    if (!el) return;
    const prev = odometerPrev.get(el);
    const start = typeof prev === 'number' ? prev : target;
    odometerPrev.set(el, target);
    const fmt = (v) => (decimals ? v.toFixed(decimals) : String(Math.round(v)));
    if (Math.abs(target - start) < 0.001 || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      el.textContent = fmt(target);
      return;
    }
    const t0 = performance.now();
    function step(now) {
      const p = Math.min(1, (now - t0) / duration);
      const eased = 1 - Math.pow(1 - p, 3);
      el.textContent = fmt(start + (target - start) * eased);
      if (p < 1) requestAnimationFrame(step);
      else el.textContent = fmt(target);
    }
    requestAnimationFrame(step);
  }

  function renderBrandIcon(brand, extraClass = '') {
    const key = BRAND_VISUALS[brand] ? brand : 'custom';
    return `<span class="cd-icon-tile ${extraClass}" data-brand="${key}">${BRAND_VISUALS[key].svg}</span>`;
  }

  function createSpiralRings(count) {
    return Array.from({ length: count }, () => '<span class="cd-spiral-ring"></span>').join('');
  }

  function mount(opts) {
    const { page, api, notify, getEvents, reloadEvents } = opts;
    if (!page) return null;

    const root = document.createElement('div');
    root.id = 'calendar-desk-root';
    root.innerHTML = `
      <div class="cd-full-view">
        <div class="cd-top-strip">
          <div class="cd-seg-bar" id="cd-seg-bar" data-active="subs" role="tablist" aria-label="活页日历模式">
            <div class="cd-seg-thumb" aria-hidden="true"></div>
            <button type="button" class="cd-seg-btn is-active" data-cd-tab="subs" role="tab" aria-selected="true">💳 订阅账单</button>
            <button type="button" class="cd-seg-btn" data-cd-tab="events" role="tab" aria-selected="false">📅 日程与倒数</button>
          </div>
        </div>
        <div class="cd-layout">
          <div class="cd-col-main">
            <div class="cd-hero">
              <button type="button" class="cd-hero-btn" id="cd-hero-btn" title="点击切换月度 / 年化统计">
                <div class="cd-hero-value-row">
                  <span class="cd-hero-prefix" id="cd-hero-prefix">¥</span>
                  <span class="cd-hero-num" id="cd-hero-num">0.00</span>
                  <span class="cd-hero-suffix" id="cd-hero-suffix"></span>
                </div>
                <span class="cd-hero-sub" id="cd-hero-sub">本月订阅总计</span>
              </button>
            </div>
            <div class="cd-spiral-wrap">
              <div class="cd-spiral-bar" aria-hidden="true">${createSpiralRings(12)}</div>
              <div class="cd-paper-stack">
                <div class="cd-paper" id="cd-paper">
                  <div class="cd-month-head">
                    <div class="cd-month-title-wrap">
                      <h2 class="cd-month-title" id="cd-month-title"></h2>
                      <span class="cd-month-lunar" id="cd-month-lunar"></span>
                    </div>
                    <div class="cd-month-nav">
                      <button type="button" class="cd-nav-btn" id="cd-prev" aria-label="上个月">‹</button>
                      <button type="button" class="cd-nav-btn" id="cd-today" aria-label="回到今天">今</button>
                      <button type="button" class="cd-nav-btn" id="cd-next" aria-label="下个月">›</button>
                    </div>
                  </div>
                  <div class="cd-weekdays" aria-hidden="true">
                    <span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span>
                  </div>
                  <div class="cd-grid" id="cd-grid"></div>
                </div>
              </div>
            </div>
          </div>
          <div class="cd-col-list">
            <div class="cd-list-head">
              <div class="cd-list-title-wrap">
                <span class="cd-list-title" id="cd-list-title">订阅明细</span>
                <button type="button" class="cd-filter-chip" id="cd-filter-chip" hidden></button>
              </div>
              <div class="cd-list-actions" id="cd-list-actions"></div>
            </div>
            <div id="cd-composer-host" hidden></div>
            <div class="cd-list" id="cd-list"></div>
          </div>
        </div>
      </div>
      <div class="cd-pin-view" id="cd-pin-view"></div>
    `;
    page.prepend(root);

    const state = {
      mode: 'desk',     // 'desk' | 'pin'
      showLunar: false, // inline lunar & holidays overlay inside spiral desk calendar!
      tab: 'subs',      // 'subs' | 'events'
      month: new Date(new Date().getFullYear(), new Date().getMonth(), 1),
      selectedDay: null,
      heroAnnual: false,
      sortBy: 'date',   // 'date' | 'price'
      expandedId: null,
      billingItems: [],
      composer: null,
      capturingOcr: false,
      popDay: null
    };

    const $r = (id) => root.querySelector('#' + id);

    async function loadBilling() {
      if (typeof api.calendarBillingList !== 'function') return;
      try {
        const res = await api.calendarBillingList();
        if (res?.ok && Array.isArray(res.items)) state.billingItems = res.items;
      } catch {}
    }

    function flipPaper(dir) {
      const paper = $r('cd-paper');
      if (!paper) return;
      paper.classList.remove('is-flip-next', 'is-flip-prev');
      void paper.offsetWidth;
      paper.classList.add(dir === 'prev' ? 'is-flip-prev' : 'is-flip-next');
    }

    function stepMonth(delta) {
      state.month = new Date(state.month.getFullYear(), state.month.getMonth() + delta, 1);
      state.selectedDay = null;
      flipPaper(delta > 0 ? 'next' : 'prev');
      render();
    }

    let wheelLast = 0, wheelAccum = 0, wheelLocked = false, wheelDir = 0;
    $r('cd-paper').addEventListener('wheel', (ev) => {
      if (ev.ctrlKey || ev.metaKey) return;
      const delta = Math.abs(ev.deltaY) >= Math.abs(ev.deltaX) ? ev.deltaY : ev.deltaX;
      if (!delta) return;
      ev.preventDefault();
      const now = performance.now();
      const dir = delta > 0 ? 1 : -1;
      if (now - wheelLast > 180 || dir !== wheelDir) {
        wheelLocked = false;
        wheelAccum = 0;
        wheelDir = dir;
      }
      wheelLast = now;
      if (wheelLocked) return;
      wheelAccum += delta;
      if (Math.abs(wheelAccum) >= 48) {
        wheelLocked = true;
        wheelAccum = 0;
        stepMonth(dir);
      }
    }, { passive: false });

    function getNearestCountdown() {
      const now = new Date();
      const todayUTC = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
      const todayStr = dateKey(now);
      const upcomingBuiltins = typeof window.CalendarData?.upcoming === 'function'
        ? window.CalendarData.upcoming(now)
        : [];
      const customFuture = (getEvents?.() || [])
        .filter((e) => !e.meta?.done && e.meta?.date >= todayStr)
        .map((e) => ({ title: e.title, date: e.meta.date, kind: 'custom' }));
      const all = [...customFuture, ...upcomingBuiltins]
        .filter((x) => x.date >= todayStr)
        .sort((a, b) => a.date.localeCompare(b.date));
      const next = all[0];
      if (!next) return { days: 0, title: '', label: '最近暂无倒数目标', pinHtml: '近期无倒数日' };
      const days = Math.max(0, Math.round((Date.parse(next.date + 'T00:00:00Z') - todayUTC) / 86400000));
      const label = days === 0 ? `今天 · ${next.title}` : days === 1 ? `明天 · ${next.title}` : `距离 ${next.title}`;
      const pinHtml = days === 0
        ? `今天 · <strong>${esc(next.title)}</strong>`
        : days === 1
          ? `明天 · <strong>${esc(next.title)}</strong>`
          : `${esc(next.title)} <strong>${days}天</strong>`;
      return { days, title: next.title, date: next.date, label, pinHtml };
    }

    function getNextRenewal() {
      const now = new Date();
      const todayUTC = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
      const checks = [
        [now.getFullYear(), now.getMonth() + 1],
        now.getMonth() === 11 ? [now.getFullYear() + 1, 1] : [now.getFullYear(), now.getMonth() + 2]
      ];
      let best = null;
      for (const [y, m] of checks) {
        for (const occ of billingInMonth(state.billingItems, y, m)) {
          if (occ.paid) continue;
          const targetUTC = Date.UTC(y, m - 1, occ.dueDay);
          const diff = Math.round((targetUTC - todayUTC) / 86400000);
          if (diff < 0) continue;
          if (!best || diff < best.days) {
            best = { ...occ, days: diff, sym: CURRENCY_SYM[occ.currency] || '¥' };
          }
        }
      }
      return best;
    }

    function renderPinView() {
      const host = $r('cd-pin-view');
      if (!host) return;
      const now = new Date();
      const weekday = now.toLocaleDateString('zh-CN', { weekday: 'short' });
      const dayInfo = typeof window.CalendarData?.day === 'function' ? window.CalendarData.day(now) : null;
      const lunarStr = dayInfo
        ? `${dayInfo.month}${dayInfo.lunar}${dayInfo.festival ? ' · ' + dayInfo.festival : dayInfo.term ? ' · ' + dayInfo.term : ''}`
        : '';
      const nextBill = getNextRenewal();
      const nextCd = getNearestCountdown();

      const rightTopLabel = nextBill
        ? (nextBill.days === 0 ? '今日扣费' : nextBill.days === 1 ? '明天续费' : `${nextBill.days} 天后续费`)
        : '订阅账单';
      const rightTopVal = nextBill
        ? `${nextBill.name} · ${nextBill.sym}${Number(nextBill.amount).toFixed(0)}`
        : '本月无待扣订阅';

      host.innerHTML = `
        <div class="cd-pin-card">
          <div class="cd-spiral-bar" aria-hidden="true">${createSpiralRings(8)}</div>
          <div class="cd-pin-paper">
            <div class="cd-pin-left">
              <div class="cd-pin-month-line">${now.getFullYear()} · ${now.getMonth() + 1}月 · ${esc(weekday)}</div>
              <div class="cd-pin-date-big">${now.getDate()}</div>
              <div class="cd-pin-lunar-line">${esc(lunarStr)}</div>
            </div>
            <div class="cd-pin-right">
              <div class="cd-pin-next-box">
                <div class="cd-pin-next-label">${esc(rightTopLabel)}</div>
                <div class="cd-pin-next-val" title="${esc(rightTopVal)}">${esc(rightTopVal)}</div>
              </div>
              <div class="cd-pin-countdown">${nextCd.pinHtml}</div>
            </div>
          </div>
        </div>
      `;
    }

    function openBillingComposer(initial = {}) {
      const today = new Date();
      state.tab = 'subs';
      state.composer = {
        kind: 'billing',
        data: {
          id: initial.id || '',
          name: initial.name || '',
          brand: initial.brand || 'custom',
          amount: initial.amount ?? '',
          currency: initial.currency || 'CNY',
          cycle: initial.cycle || 'monthly',
          day: initial.day || state.selectedDay || today.getDate(),
          month: initial.month || (state.month.getMonth() + 1),
          remindDays: initial.remindDays ?? 2,
          note: initial.note || '',
          paidMonths: Array.isArray(initial.paidMonths) ? initial.paidMonths : []
        }
      };
      render();
      $r('cd-bill-name')?.focus();
    }

    function openEventComposer(initial = {}) {
      const targetDate = initial.date
        || (state.selectedDay
          ? `${state.month.getFullYear()}-${String(state.month.getMonth() + 1).padStart(2, '0')}-${String(state.selectedDay).padStart(2, '0')}`
          : dateKey(new Date()));
      state.tab = 'events';
      state.composer = {
        kind: 'event',
        data: {
          id: initial.id || '',
          title: initial.title || '',
          date: targetDate,
          time: initial.time || '',
          category: initial.category || 'work',
          priority: initial.priority || 'normal',
          location: initial.location || '',
          text: initial.text || '',
          done: Boolean(initial.done)
        }
      };
      render();
      $r('cd-ev-title')?.focus();
    }

    function renderComposer() {
      const host = $r('cd-composer-host');
      if (!host) return;
      if (!state.composer) {
        host.hidden = true;
        host.innerHTML = '';
        return;
      }
      host.hidden = false;
      if (state.composer.kind === 'billing') {
        const d = state.composer.data;
        const quickBrands = ['cursor', 'claude', 'chatgpt', 'notion', 'figma', 'icloud', 'spotify', 'bilibili', 'qqvideo', 'iqiyi', 'netease', 'aliyun', 'wps', 'rent', 'custom'];
        host.innerHTML = `
          <form class="cd-composer" id="cd-bill-form">
            <div class="cd-composer-head">
              <span>${d.id ? '编辑订阅' : '贴入新订阅'}</span>
              <button type="button" class="cd-mini-btn" id="cd-parse-paste" title="从剪贴板里的账单文字自动识别">✨ 粘贴账单识别</button>
            </div>
            <div class="cd-brand-strip" role="listbox" aria-label="选择服务图标">
              ${quickBrands.map((b) => `<button type="button" class="cd-brand-chip ${d.brand === b ? 'is-active' : ''}" data-pick-brand="${b}">${esc(BRAND_VISUALS[b].label)}</button>`).join('')}
            </div>
            <div class="cd-form-grid">
              <input id="cd-bill-name" class="cd-input" placeholder="服务名称（如 Cursor Pro）" maxlength="60" value="${esc(d.name)}" required>
              <div class="cd-form-amount">
                <select id="cd-bill-currency" class="cd-input" aria-label="币种">
                  ${['CNY', 'USD', 'HKD', 'EUR', 'JPY'].map((c) => `<option value="${c}" ${d.currency === c ? 'selected' : ''}>${CURRENCY_SYM[c]} ${c}</option>`).join('')}
                </select>
                <input id="cd-bill-amount" class="cd-input" type="number" step="0.01" min="0" max="999999" placeholder="金额" value="${esc(d.amount)}" required>
              </div>
            </div>
            <div class="cd-form-grid-3">
              <select id="cd-bill-cycle" class="cd-input" aria-label="周期">
                <option value="monthly" ${d.cycle === 'monthly' ? 'selected' : ''}>每月续费</option>
                <option value="yearly" ${d.cycle === 'yearly' ? 'selected' : ''}>每年续费</option>
                <option value="quarterly" ${d.cycle === 'quarterly' ? 'selected' : ''}>每季续费</option>
              </select>
              <input id="cd-bill-day" class="cd-input" type="number" min="1" max="31" placeholder="扣费日" title="每月几号扣费" value="${esc(d.day)}" required>
              <select id="cd-bill-remind" class="cd-input" aria-label="提醒">
                <option value="2" ${Number(d.remindDays) === 2 ? 'selected' : ''}>提前2天</option>
                <option value="1" ${Number(d.remindDays) === 1 ? 'selected' : ''}>提前1天</option>
                <option value="3" ${Number(d.remindDays) === 3 ? 'selected' : ''}>提前3天</option>
                <option value="0" ${Number(d.remindDays) === 0 ? 'selected' : ''}>不提醒</option>
              </select>
            </div>
            <input id="cd-bill-note" class="cd-input" placeholder="备注（如：不想续费记得月底前取消）" maxlength="160" value="${esc(d.note)}">
            <div class="cd-composer-foot">
              <button type="button" class="cd-mini-btn" id="cd-composer-cancel">取消</button>
              <button type="submit" class="cd-action-pill is-primary">✓ 贴上活页历</button>
            </div>
          </form>
        `;
        host.querySelectorAll('[data-pick-brand]').forEach((btn) => {
          btn.onclick = () => {
            const b = btn.dataset.pickBrand;
            d.brand = b;
            const nameInput = $r('cd-bill-name');
            if (nameInput && !nameInput.value.trim() && b !== 'custom') {
              nameInput.value = BRAND_VISUALS[b].label;
              d.name = nameInput.value;
            }
            host.querySelectorAll('[data-pick-brand]').forEach((x) => x.classList.toggle('is-active', x === btn));
          };
        });
        $r('cd-parse-paste').onclick = async () => {
          try {
            const text = await navigator.clipboard.readText();
            if (!text || !text.trim()) return notify('剪贴板里没有账单文字，也可以直接点「📸 识账单」截屏');
            const parsed = await api.calendarBillingParse(text);
            if (parsed?.draft) {
              openBillingComposer({ ...d, ...parsed.draft, id: d.id });
              notify('已从剪贴板识别账单，请核对后保存');
            }
          } catch {
            notify('请先复制账单文字，或直接点「📸 识账单」截屏识别');
          }
        };
        $r('cd-composer-cancel').onclick = () => { state.composer = null; render(); };
        $r('cd-bill-form').onsubmit = async (ev) => {
          ev.preventDefault();
          const payload = {
            id: d.id || undefined,
            name: $r('cd-bill-name').value.trim(),
            brand: d.brand,
            amount: Number($r('cd-bill-amount').value || 0),
            currency: $r('cd-bill-currency').value,
            cycle: $r('cd-bill-cycle').value,
            day: Number($r('cd-bill-day').value || 1),
            month: d.month || (state.month.getMonth() + 1),
            remindDays: Number($r('cd-bill-remind').value),
            note: $r('cd-bill-note').value.trim(),
            paidMonths: d.paidMonths || []
          };
          const res = await api.calendarBillingSave(payload);
          if (!res?.ok) return notify(res?.error || '保存订阅失败', 'error');
          state.billingItems = res.items || [];
          state.composer = null;
          state.popDay = payload.day;
          state.selectedDay = payload.day;
          notify('订阅已贴上活页历');
          render();
          state.popDay = null;
        };
      } else {
        const d = state.composer.data;
        host.innerHTML = `
          <form class="cd-composer" id="cd-ev-form">
            <div class="cd-composer-head">
              <span>${d.id ? '编辑日程' : '记一条日程 / 倒数日'}</span>
            </div>
            <input id="cd-ev-title" class="cd-input" placeholder="日程或倒数日标题（如：产品评审会 / 春节）" maxlength="120" value="${esc(d.title)}" required>
            <div class="cd-form-grid">
              <input id="cd-ev-date" class="cd-input" type="date" value="${esc(d.date)}" required>
              <input id="cd-ev-time" class="cd-input" type="time" value="${esc(d.time)}" aria-label="时间（留空为全天）">
            </div>
            <div class="cd-form-grid">
              <select id="cd-ev-category" class="cd-input" aria-label="分类">
                <option value="work" ${d.category === 'work' ? 'selected' : ''}>工作</option>
                <option value="personal" ${d.category === 'personal' ? 'selected' : ''}>生活</option>
                <option value="study" ${d.category === 'study' ? 'selected' : ''}>学习</option>
              </select>
              <select id="cd-ev-priority" class="cd-input" aria-label="优先级">
                <option value="normal" ${d.priority === 'normal' ? 'selected' : ''}>普通</option>
                <option value="high" ${d.priority === 'high' ? 'selected' : ''}>重要</option>
              </select>
            </div>
            <input id="cd-ev-notes" class="cd-input" placeholder="备注或会议链接（可选）" maxlength="400" value="${esc(d.text)}">
            <div class="cd-composer-foot">
              <button type="button" class="cd-mini-btn" id="cd-composer-cancel">取消</button>
              <button type="submit" class="cd-action-pill is-primary">✓ 保存日程</button>
            </div>
          </form>
        `;
        $r('cd-composer-cancel').onclick = () => { state.composer = null; render(); };
        $r('cd-ev-form').onsubmit = async (ev) => {
          ev.preventDefault();
          const title = $r('cd-ev-title').value.trim();
          const date = $r('cd-ev-date').value;
          if (!title || !date) return;
          const res = await api.save('calendar', {
            id: d.id || undefined,
            title,
            date,
            time: $r('cd-ev-time').value,
            category: $r('cd-ev-category').value,
            priority: $r('cd-ev-priority').value,
            location: d.location || '',
            text: $r('cd-ev-notes').value.trim(),
            done: Boolean(d.done)
          });
          if (res?.ok === false) return notify(res.error || '保存日程失败', 'error');
          state.composer = null;
          const dt = new Date(date + 'T12:00:00');
          state.month = new Date(dt.getFullYear(), dt.getMonth(), 1);
          state.selectedDay = dt.getDate();
          state.popDay = dt.getDate();
          notify('日程已保存');
          await reloadEvents?.();
          render();
          state.popDay = null;
        };
      }
    }

    function render() {
      if (state.mode === 'pin') {
        renderPinView();
        return;
      }

      const now = new Date();
      const year = state.month.getFullYear();
      const month1 = state.month.getMonth() + 1;
      const mKey = monthKeyOf(year, month1);
      const totalDays = daysInMonth(year, month1);
      const firstOffset = (new Date(year, month1 - 1, 1).getDay() + 6) % 7;
      const todayKey = dateKey(now);

      const seg = $r('cd-seg-bar');
      seg.dataset.active = state.tab;
      seg.querySelectorAll('.cd-seg-btn').forEach((btn) => {
        const active = btn.dataset.cdTab === state.tab;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-selected', String(active));
      });

      // Use today's date when viewing current month, otherwise mid-month (15th) for accurate lunar month label
      $r('cd-month-title').textContent = `${year}年 ${month1}月`;
      const refDate = (year === now.getFullYear() && month1 === now.getMonth() + 1)
        ? now
        : new Date(year, month1 - 1, 15);
      const refInfo = typeof window.CalendarData?.day === 'function' ? window.CalendarData.day(refDate) : null;
      $r('cd-month-lunar').textContent = refInfo
        ? (state.showLunar ? `${refInfo.month}${year === now.getFullYear() && month1 === now.getMonth() + 1 ? refInfo.lunar : ''}` : refInfo.month)
        : '';

      const monthBills = billingInMonth(state.billingItems, year, month1);
      const allEvents = getEvents?.() || [];
      const monthEvents = allEvents.filter((e) => String(e.meta?.date || '').startsWith(mKey));

      const prefix = $r('cd-hero-prefix');
      const numEl = $r('cd-hero-num');
      const suffix = $r('cd-hero-suffix');
      const sub = $r('cd-hero-sub');

      if (state.tab === 'subs') {
        const totalCny = monthBills.reduce((a, b) => a + b.cny, 0);
        const unpaidCny = monthBills.filter((b) => !b.paid).reduce((a, b) => a + b.cny, 0);
        const allSameCurrency = monthBills.length > 0 && monthBills.every((b) => b.currency === monthBills[0].currency);
        const displaySym = allSameCurrency ? (CURRENCY_SYM[monthBills[0].currency] || '¥') : '¥';
        const displayTotal = allSameCurrency ? monthBills.reduce((a, b) => a + b.amount, 0) : totalCny;
        const displayUnpaid = allSameCurrency ? monthBills.filter((b) => !b.paid).reduce((a, b) => a + b.amount, 0) : unpaidCny;

        prefix.textContent = displaySym;
        suffix.textContent = '';
        if (!monthBills.length) {
          state.heroAnnual = false;
          rollNumber(numEl, 0, { decimals: 2 });
          sub.textContent = `${month1}月暂无待扣订阅`;
        } else if (state.heroAnnual) {
          rollNumber(numEl, displayTotal * 12, { decimals: 0 });
          sub.textContent = `按本月推算年化支出 · 点击切回月度 ↻`;
        } else {
          rollNumber(numEl, displayTotal, { decimals: 2 });
          sub.textContent = `${month1}月共 ${monthBills.length} 笔 · 待扣 ${displaySym}${displayUnpaid.toFixed(0)} ↻`;
        }
      } else {
        const cd = getNearestCountdown();
        prefix.textContent = '';
        suffix.textContent = cd.days === 0 && cd.title ? '' : '天';
        if (cd.days === 0 && cd.title) {
          numEl.textContent = cd.title;
          sub.textContent = `就是今天 · 本月 ${monthEvents.length} 项日程`;
        } else {
          rollNumber(numEl, cd.days, { decimals: 0 });
          sub.textContent = `${cd.label} · 本月 ${monthEvents.length} 项日程`;
        }
      }

      const grid = $r('cd-grid');
      grid.classList.toggle('is-lunar', state.showLunar);
      grid.innerHTML = '';
      for (let i = 0; i < firstOffset; i++) {
        grid.appendChild(document.createElement('div'));
      }

      for (let d = 1; d <= totalDays; d++) {
        const dDate = new Date(year, month1 - 1, d);
        const dKey = dateKey(dDate);
        const isToday = dKey === todayKey;
        const info = typeof window.CalendarData?.day === 'function' ? window.CalendarData.day(dDate) : null;

        const cell = document.createElement('button');
        cell.type = 'button';
        cell.className = 'cd-cell';
        cell.dataset.day = String(d);
        if (state.selectedDay === d) cell.classList.add('is-selected');
        if (info) {
          cell.title = `${month1}月${d}日 · ${info.month}${info.lunar}${info.festival ? ' · ' + info.festival : info.term ? ' · ' + info.term : ''}`;
        }

        const renderLunarNumberCell = () => {
          const numHtml = isToday
            ? `<span class="cd-day-today">${d}</span>`
            : `<span class="cd-day-num">${d}</span>`;
          if (!state.showLunar || !info) {
            return `${numHtml}${!isToday && (info?.festival || info?.term) ? '<span class="cd-day-holiday-dot" aria-hidden="true"></span>' : ''}`;
          }
          const badge = info.term || info.festival;
          const subLabel = badge || (info.lunar === '初一' ? info.month : info.lunar);
          const subClass = info.term ? 'is-term' : info.festival ? 'is-holiday' : '';
          const workBadge = info.work !== null
            ? `<span class="cd-work-dot ${info.work ? 'is-work' : 'is-rest'}">${info.work ? '班' : '休'}</span>`
            : '';
          return `${workBadge}${numHtml}<span class="cd-lunar-sub ${subClass}">${esc(subLabel)}</span>`;
        };

        if (state.tab === 'subs') {
          const dayBills = monthBills.filter((b) => b.dueDay === d);
          if (dayBills.length) {
            const workBadge = state.showLunar && info && info.work !== null
              ? `<span class="cd-work-dot ${info.work ? 'is-work' : 'is-rest'}">${info.work ? '班' : '休'}</span>`
              : '';
            cell.innerHTML = `
              ${workBadge}
              ${renderBrandIcon(dayBills[0].brand, state.popDay === d ? 'cd-tile-pop' : '')}
              <span class="cd-corner-date">${d}</span>
              ${dayBills.length > 1 ? `<span class="cd-multi-badge">+${dayBills.length - 1}</span>` : ''}
            `;
          } else {
            cell.innerHTML = renderLunarNumberCell();
          }
        } else {
          const dayEvs = monthEvents.filter((e) => e.meta?.date === dKey);
          if (dayEvs.length) {
            const visual = eventEmoji(dayEvs[0]);
            const workBadge = state.showLunar && info && info.work !== null
              ? `<span class="cd-work-dot ${info.work ? 'is-work' : 'is-rest'}">${info.work ? '班' : '休'}</span>`
              : '';
            cell.innerHTML = `
              ${workBadge}
              <span class="cd-icon-tile ${state.popDay === d ? 'cd-tile-pop' : ''}" data-ev-tone="${visual.tone}">${visual.emoji}</span>
              <span class="cd-corner-date">${d}</span>
              ${dayEvs.length > 1 ? `<span class="cd-multi-badge">+${dayEvs.length - 1}</span>` : ''}
            `;
          } else {
            cell.innerHTML = renderLunarNumberCell();
          }
        }

        cell.onclick = () => {
          state.selectedDay = state.selectedDay === d ? null : d;
          render();
          if (state.selectedDay) {
            grid.querySelector(`[data-day="${d}"]`)?.classList.add('is-pulse');
          }
        };
        grid.appendChild(cell);
      }

      const filterChip = $r('cd-filter-chip');
      if (state.selectedDay) {
        const selInfo = typeof window.CalendarData?.day === 'function'
          ? window.CalendarData.day(new Date(year, month1 - 1, state.selectedDay))
          : null;
        filterChip.hidden = false;
        filterChip.textContent = state.showLunar && selInfo
          ? `${month1}月${state.selectedDay}日 ${selInfo.month}${selInfo.lunar} ×`
          : `${month1}月${state.selectedDay}日 ×`;
        filterChip.onclick = () => { state.selectedDay = null; render(); };
      } else {
        filterChip.hidden = true;
      }

      const actionsHost = $r('cd-list-actions');
      if (state.tab === 'subs') {
        $r('cd-list-title').textContent = '订阅明细';
        const showSort = monthBills.length > 1;
        actionsHost.innerHTML = `
          ${showSort ? `<button type="button" class="cd-action-pill" id="cd-sort-btn">${state.sortBy === 'date' ? '按日期' : '按金额'}</button>` : ''}
          <button type="button" class="cd-action-pill is-primary" id="cd-ocr-btn" ${state.capturingOcr ? 'disabled' : ''}>${state.capturingOcr ? '识别中…' : '📸 识账单'}</button>
          <button type="button" class="cd-action-pill" id="cd-add-bill-btn">＋ 记一笔</button>
        `;
        if (showSort) {
          $r('cd-sort-btn').onclick = () => {
            state.sortBy = state.sortBy === 'date' ? 'price' : 'date';
            render();
          };
        }
        $r('cd-add-bill-btn').onclick = () => openBillingComposer();
        $r('cd-ocr-btn').onclick = async () => {
          if (state.capturingOcr || typeof api.calendarBillingCapture !== 'function') return;
          state.capturingOcr = true;
          render();
          try {
            const res = await api.calendarBillingCapture();
            if (res?.canceled) return;
            if (!res?.ok) return notify(res?.error || '未能识别账单截图', 'error');
            openBillingComposer(res.draft || {});
            notify(res.confidence >= 2 ? '已离线识别账单，请核对后贴上台历' : '已提取文字，请补充确认金额或扣费日');
          } finally {
            state.capturingOcr = false;
            render();
          }
        };
      } else {
        $r('cd-list-title').textContent = '本月日程';
        actionsHost.innerHTML = `
          <button type="button" class="cd-action-pill" id="cd-ics-import-btn" title="导入 .ics 日历文件">导入 .ics</button>
          <button type="button" class="cd-action-pill is-primary" id="cd-add-ev-btn">＋ 记日程</button>
        `;
        $r('cd-add-ev-btn').onclick = () => openEventComposer();
        $r('cd-ics-import-btn').onclick = async () => {
          if (typeof api.calendarImportIcs !== 'function') return;
          const res = await api.calendarImportIcs();
          if (res?.canceled) return;
          if (!res?.ok) return notify(res?.error || '导入失败', 'error');
          notify(`已导入 ${res.imported} 条日程`);
          await reloadEvents?.();
          render();
        };
      }

      renderComposer();

      const listEl = $r('cd-list');
      listEl.innerHTML = '';

      if (state.tab === 'subs') {
        let items = monthBills.slice();
        if (state.selectedDay) items = items.filter((b) => b.dueDay === state.selectedDay);
        items.sort((a, b) => (state.sortBy === 'date' ? a.dueDay - b.dueDay : b.cny - a.cny));

        if (!items.length) {
          if (!state.billingItems.length && !state.selectedDay && !state.composer) {
            listEl.innerHTML = `
              <div class="cd-empty-panel">
                <div class="cd-empty-head">
                  <b>常用订阅一键贴上</b>
                  <span>或点右上「识账单」截屏识别</span>
                </div>
                <div class="cd-starter-grid">
                  ${STARTER_PRESETS.map((p, idx) => `
                    <button type="button" class="cd-starter-tile" data-starter="${idx}" title="快速添加 ${esc(p.name)}">
                      ${renderBrandIcon(p.brand, 'is-sm')}
                      <span class="cd-starter-name">${esc(p.short)}</span>
                      <span class="cd-starter-price">${CURRENCY_SYM[p.currency]}${p.amount}/月</span>
                    </button>
                  `).join('')}
                </div>
              </div>
            `;
            listEl.querySelectorAll('[data-starter]').forEach((btn) => {
              btn.onclick = () => {
                const preset = STARTER_PRESETS[Number(btn.dataset.starter)];
                if (preset) openBillingComposer(preset);
              };
            });
          } else if (!state.composer) {
            listEl.innerHTML = `<div class="cd-empty-quiet">这一天没有扣费订阅，钱包安全 ✨</div>`;
          }
          return;
        }

        for (const item of items) {
          const sym = CURRENCY_SYM[item.currency] || '¥';
          const isOpen = state.expandedId === item.id;
          const row = document.createElement('div');
          row.className = `cd-row ${state.selectedDay === item.dueDay ? 'is-highlighted' : ''} ${item.paid ? 'is-done' : ''}`;
          row.innerHTML = `
            <div class="cd-row-main">
              <div class="cd-row-left">
                ${renderBrandIcon(item.brand)}
                <div class="cd-row-info">
                  <div class="cd-row-name-line">
                    <span class="cd-row-name">${esc(item.name)}</span>
                    ${item.paid ? '<span class="cd-tag">已扣</span>' : '<span class="cd-tag">待扣</span>'}
                  </div>
                  <div class="cd-row-sub">${esc(CYCLE_LABELS[item.cycle] || '每月')} ${item.dueDay} 日${item.note ? ' · ' + esc(item.note) : ''}</div>
                </div>
              </div>
              <div class="cd-row-right">
                <div class="cd-row-price">${sym}${Number(item.amount).toFixed(2)}</div>
                <div class="cd-row-meta">${item.remindDays > 0 ? `🔔 提前${item.remindDays}天` : '静音'}</div>
              </div>
            </div>
            ${isOpen ? `
              <div class="cd-row-drawer">
                <div class="cd-drawer-group">
                  <button type="button" class="cd-mini-btn" data-act="remind">${item.remindDays > 0 ? '🔕 关闭提醒' : '🔔 开启提前2天提醒'}</button>
                  <button type="button" class="cd-mini-btn is-accent" data-act="paid">${item.paid ? '标为待扣' : '✓ 标记本月已扣'}</button>
                </div>
                <div class="cd-drawer-group">
                  <button type="button" class="cd-mini-btn" data-act="edit">编辑</button>
                  <button type="button" class="cd-mini-btn is-danger" data-act="del">删除</button>
                </div>
              </div>
            ` : ''}
          `;
          row.onmouseenter = () => {
            grid.querySelector(`[data-day="${item.dueDay}"]`)?.classList.add('is-pulse');
          };
          row.onclick = async (ev) => {
            const btn = ev.target.closest('[data-act]');
            if (btn) {
              ev.stopPropagation();
              const act = btn.dataset.act;
              if (act === 'edit') {
                openBillingComposer(item);
                return;
              }
              if (act === 'del') {
                const res = await api.calendarBillingRemove(item.id);
                if (res?.ok) {
                  state.billingItems = res.items || [];
                  state.expandedId = null;
                  notify('已移除订阅');
                  render();
                }
                return;
              }
              if (act === 'remind') {
                const nextRemind = item.remindDays > 0 ? 0 : 2;
                const res = await api.calendarBillingSave({ ...item, remindDays: nextRemind });
                if (res?.ok) {
                  state.billingItems = res.items || [];
                  notify(nextRemind > 0 ? '已开启提前 2 天续费提醒' : '已静音此订阅提醒');
                  render();
                }
                return;
              }
              if (act === 'paid') {
                const paidSet = new Set(item.paidMonths || []);
                if (item.paid) paidSet.delete(item.monthKey);
                else paidSet.add(item.monthKey);
                const res = await api.calendarBillingSave({ ...item, paidMonths: [...paidSet] });
                if (res?.ok) {
                  state.billingItems = res.items || [];
                  notify(item.paid ? '已恢复为待扣状态' : '本月已标记处理');
                  render();
                }
                return;
              }
            }
            state.expandedId = state.expandedId === item.id ? null : item.id;
            render();
          };
          listEl.appendChild(row);
        }
      } else {
        let items = monthEvents.slice();
        if (state.selectedDay) {
          const targetKey = `${mKey}-${String(state.selectedDay).padStart(2, '0')}`;
          items = items.filter((e) => e.meta?.date === targetKey);
        }
        items.sort((a, b) => (a.meta.date + (a.meta.time || '')).localeCompare(b.meta.date + (b.meta.time || '')));

        if (!items.length) {
          if (!state.composer) {
            listEl.innerHTML = `<div class="cd-empty-quiet">${state.selectedDay ? '这一天留白，适合专注深度工作 ☕' : '本月暂无日程 · 点右上「＋ 记日程」快速安排'}</div>`;
          }
          return;
        }

        for (const ev of items) {
          const visual = eventEmoji(ev);
          const dayNum = Number(String(ev.meta?.date || '').slice(-2)) || 1;
          const isOpen = state.expandedId === ev.id;
          const row = document.createElement('div');
          row.className = `cd-row ${state.selectedDay === dayNum ? 'is-highlighted' : ''} ${ev.meta?.done ? 'is-done' : ''}`;
          row.innerHTML = `
            <div class="cd-row-main">
              <div class="cd-row-left">
                <span class="cd-icon-tile" data-ev-tone="${visual.tone}">${visual.emoji}</span>
                <div class="cd-row-info">
                  <div class="cd-row-name-line">
                    <span class="cd-row-name">${esc(ev.title)}</span>
                    ${ev.meta?.priority === 'high' ? '<span class="cd-tag">重要</span>' : ''}
                  </div>
                  <div class="cd-row-sub">${month1}月${dayNum}日 ${esc(ev.meta?.time || '全天')}${ev.meta?.location ? ' · ' + esc(ev.meta.location) : ''}</div>
                </div>
              </div>
              <div class="cd-row-right">
                <button type="button" class="cd-mini-btn ${ev.meta?.done ? 'is-accent' : ''}" data-ev-act="done">${ev.meta?.done ? '✓ 已完成' : '○ 完成'}</button>
              </div>
            </div>
            ${isOpen ? `
              <div class="cd-row-drawer">
                <span class="cd-drawer-note">${esc(ev.text || '暂无备注')}</span>
                <div class="cd-drawer-group">
                  <button type="button" class="cd-mini-btn" data-ev-act="edit">编辑</button>
                  <button type="button" class="cd-mini-btn is-danger" data-ev-act="del">删除</button>
                </div>
              </div>
            ` : ''}
          `;
          row.onclick = async (e) => {
            const btn = e.target.closest('[data-ev-act]');
            if (btn) {
              e.stopPropagation();
              const act = btn.dataset.evAct;
              if (act === 'done') {
                await api.save('calendar', { id: ev.id, title: ev.title, text: ev.text, ...ev.meta, done: !ev.meta?.done });
                await reloadEvents?.();
                render();
                return;
              }
              if (act === 'edit') {
                openEventComposer({ id: ev.id, title: ev.title, text: ev.text, ...ev.meta });
                return;
              }
              if (act === 'del') {
                await api.remove('calendar', ev.id);
                state.expandedId = null;
                await reloadEvents?.();
                notify('日程已删除');
                render();
                return;
              }
            }
            state.expandedId = state.expandedId === ev.id ? null : ev.id;
            render();
          };
          listEl.appendChild(row);
        }
      }
    }

    $r('cd-seg-bar').querySelectorAll('.cd-seg-btn').forEach((btn) => {
      btn.onclick = () => {
        state.tab = btn.dataset.cdTab;
        state.selectedDay = null;
        state.expandedId = null;
        state.composer = null;
        render();
      };
    });

    $r('cd-hero-btn').onclick = () => {
      if (state.tab === 'subs' && state.billingItems.length) {
        state.heroAnnual = !state.heroAnnual;
        render();
      }
    };

    $r('cd-prev').onclick = () => stepMonth(-1);
    $r('cd-next').onclick = () => stepMonth(1);
    $r('cd-today').onclick = () => {
      const now = new Date();
      const target = new Date(now.getFullYear(), now.getMonth(), 1);
      const dir = target.getTime() > state.month.getTime() ? 'next' : target.getTime() < state.month.getTime() ? 'prev' : null;
      state.month = target;
      state.selectedDay = null;
      if (dir) flipPaper(dir);
      render();
    };

    async function setMode(nextMode, { resizeWindow = true } = {}) {
      const safeMode = nextMode === 'pin' ? 'pin' : 'desk';
      state.mode = safeMode;
      page.dataset.calMode = safeMode;
      document.documentElement.dataset.calMode = safeMode;
      if (resizeWindow && typeof api.calendarSetWindowMode === 'function') {
        await api.calendarSetWindowMode(safeMode);
      }
      await loadBilling();
      render();
      opts.onModeChange?.(safeMode, state.showLunar);
    }

    async function setShowLunar(next, { persist = true } = {}) {
      state.showLunar = Boolean(next);
      if (persist && typeof window.suira?.settings?.update === 'function') {
        window.suira.settings.update({ calendarShowLunar: state.showLunar }).catch(() => {});
      }
      render();
      opts.onModeChange?.(state.mode, state.showLunar);
    }

    return {
      async init() {
        let initialMode = 'desk';
        let initialLunar = false;
        if (typeof api.calendarGetWindowMode === 'function') {
          try {
            const res = await api.calendarGetWindowMode();
            if (res?.ok) {
              if (res.mode === 'pin') initialMode = 'pin';
              initialLunar = Boolean(res.showLunar);
            }
          } catch {}
        }
        state.showLunar = initialLunar;
        await loadBilling();
        await setMode(initialMode, { resizeWindow: false });
      },
      async refresh() {
        await loadBilling();
        render();
      },
      setMode,
      getMode: () => state.mode,
      isLunar: () => state.showLunar,
      toggleLunar: () => setShowLunar(!state.showLunar),
      openDraft(draft) {
        if (!draft) return;
        if (state.mode === 'pin') setMode('desk');
        openEventComposer({
          title: draft.title || '',
          date: draft.date || dateKey(new Date()),
          time: draft.time || '',
          category: draft.category || 'work',
          priority: draft.priority || 'normal',
          location: draft.location || '',
          text: draft.text || ''
        });
      }
    };
  }

  window.SuiraCalendarDesk = { mount };
})();
