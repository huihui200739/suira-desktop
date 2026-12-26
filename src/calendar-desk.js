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
    gemini: { label: 'Gemini', svg: '<svg viewBox="0 0 24 24"><path d="M12 3.5c1.1 4.6 3.9 7.4 8.5 8.5-4.6 1.1-7.4 3.9-8.5 8.5-1.1-4.6-3.9-7.4-8.5-8.5 4.6-1.1 7.4-3.9 8.5-8.5z" fill="currentColor"/></svg>' },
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

  const QUOTA_PRESETS = [
    {
      id: 'chatgpt_plus', short: 'GPT Plus', desc: '5h + 每周', provider: 'chatgpt',
      name: 'OpenAI #1', planLabel: 'Plus · 5h+周',
      windows: [
        { id: 'w_short', kind: 'rolling', label: '5小时窗口', enabled: true, durationHours: 5, resetAt: null },
        { id: 'w_week', kind: 'rolling', label: '每周额度', enabled: true, durationHours: 168, resetAt: null },
        { id: 'w_month', kind: 'monthly', label: '每月充值/重置', enabled: false, monthlyDay: 1 }
      ]
    },
    {
      id: 'chatgpt_100', short: 'GPT $100', desc: '无5h · 周/月', provider: 'chatgpt',
      name: 'OpenAI $100', planLabel: '$100 · 无5h',
      windows: [
        { id: 'w_short', kind: 'rolling', label: '5小时窗口', enabled: false, durationHours: 5, resetAt: null },
        { id: 'w_week', kind: 'rolling', label: '每周额度', enabled: true, durationHours: 168, resetAt: null },
        { id: 'w_month', kind: 'monthly', label: '每月充值/重置', enabled: true, monthlyDay: 1 }
      ]
    },
    {
      id: 'claude_pro', short: 'Claude', desc: '5h + 每周', provider: 'claude',
      name: 'Claude #1', planLabel: 'Pro · 5h+周',
      windows: [
        { id: 'w_short', kind: 'rolling', label: '5小时窗口', enabled: true, durationHours: 5, resetAt: null },
        { id: 'w_week', kind: 'rolling', label: '每周额度', enabled: true, durationHours: 168, resetAt: null },
        { id: 'w_month', kind: 'monthly', label: '每月充值/重置', enabled: false, monthlyDay: 1 }
      ]
    },
    {
      id: 'custom', short: '自定义规则', desc: '自由组合', provider: 'custom',
      name: '我的 AI 账号', planLabel: '自定义',
      windows: [
        { id: 'w_short', kind: 'rolling', label: '短周期窗口', enabled: true, durationHours: 5, resetAt: null },
        { id: 'w_week', kind: 'rolling', label: '每周额度', enabled: false, durationHours: 168, resetAt: null },
        { id: 'w_month', kind: 'monthly', label: '每月充值/重置', enabled: false, monthlyDay: 1 }
      ]
    },
    {
      id: 'cursor_pro', short: 'Cursor', desc: '按月重置', provider: 'cursor',
      name: 'Cursor Pro', planLabel: '按月重置',
      windows: [
        { id: 'w_short', kind: 'rolling', label: '短周期窗口', enabled: false, durationHours: 5, resetAt: null },
        { id: 'w_week', kind: 'rolling', label: '每周额度', enabled: false, durationHours: 168, resetAt: null },
        { id: 'w_month', kind: 'monthly', label: '每月充值/重置', enabled: true, monthlyDay: 1 }
      ]
    },
    {
      id: 'gemini_pro', short: 'Gemini', desc: '24h 重置', provider: 'gemini',
      name: 'Gemini #1', planLabel: '24h 窗口',
      windows: [
        { id: 'w_short', kind: 'rolling', label: '24小时额度', enabled: true, durationHours: 24, resetAt: null },
        { id: 'w_week', kind: 'rolling', label: '每周额度', enabled: false, durationHours: 168, resetAt: null },
        { id: 'w_month', kind: 'monthly', label: '每月充值/重置', enabled: false, monthlyDay: 1 }
      ]
    }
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

  function pad2(n) { return String(n).padStart(2, '0'); }

  function formatRemaining(ms) {
    if (ms <= 0) return '已恢复';
    const totalMins = Math.ceil(ms / 60000);
    const days = Math.floor(totalMins / 1440);
    const hours = Math.floor((totalMins % 1440) / 60);
    const mins = totalMins % 60;
    if (days >= 1) return `${days}天${hours ? hours + '时' : ''}`;
    if (hours >= 1) return `${hours}时${pad2(mins)}分`;
    return `${mins}分钟`;
  }

  function formatResetClock(ts, nowMs) {
    const d = new Date(ts);
    const now = new Date(nowMs);
    const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const isTomorrow = d.getFullYear() === tomorrow.getFullYear() && d.getMonth() === tomorrow.getMonth() && d.getDate() === tomorrow.getDate();
    const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    if (sameDay) return `今天 ${hm}`;
    if (isTomorrow) return `明天 ${hm}`;
    return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  }

  function toDatetimeLocalValue(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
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

  function quotaEventsInMonth(accounts, year, month1, nowMs) {
    const maxD = daysInMonth(year, month1);
    const byDay = new Map();
    const push = (day, entry) => {
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(entry);
    };
    for (const acc of accounts || []) {
      for (const w of acc.windows || []) {
        if (!w.enabled) continue;
        if (w.kind === 'rolling' && w.resetAt && w.resetAt > nowMs) {
          const dt = new Date(w.resetAt);
          if (dt.getFullYear() === year && dt.getMonth() + 1 === month1) {
            push(dt.getDate(), { acc, w, kind: 'rolling' });
          }
        } else if (w.kind === 'monthly') {
          push(Math.min(Number(w.monthlyDay) || 1, maxD), { acc, w, kind: 'monthly' });
        }
      }
    }
    return byDay;
  }

  function getQuotaSummary(accounts, nowMs) {
    let coolingAccounts = 0;
    let loggedInCount = 0;
    let nearest = null;
    for (const acc of accounts || []) {
      if (acc.loggedIn) loggedInCount += 1;
      let accCooling = false;
      for (const w of acc.windows || []) {
        if (!w.enabled || w.kind !== 'rolling' || !w.resetAt) continue;
        const rem = w.resetAt - nowMs;
        if (rem > 0) {
          accCooling = true;
          if (!nearest || rem < nearest.rem) {
            nearest = { acc, w, rem, resetAt: w.resetAt };
          }
        }
      }
      if (accCooling) coolingAccounts += 1;
    }
    return {
      total: (accounts || []).length,
      coolingAccounts,
      availableAccounts: Math.max(0, (accounts || []).length - coolingAccounts),
      loggedInCount,
      nearest
    };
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

  function cloneNextAccountName(baseName, existingAccounts) {
    const used = new Set((existingAccounts || []).map((a) => a.name));
    const m = String(baseName || 'AI 账号').match(/^(.*?)(\d+)$/);
    if (m) {
      let n = Number(m[2]) + 1;
      while (used.has(`${m[1]}${n}`)) n += 1;
      return `${m[1]}${n}`;
    }
    let n = 2;
    while (used.has(`${baseName} #${n}`)) n += 1;
    return `${baseName} #${n}`;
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
            <button type="button" class="cd-seg-btn is-active" data-cd-tab="subs" role="tab" aria-selected="true">💳 订阅</button>
            <button type="button" class="cd-seg-btn" data-cd-tab="quotas" role="tab" aria-selected="false">⚡ 额度</button>
            <button type="button" class="cd-seg-btn" data-cd-tab="events" role="tab" aria-selected="false">📅 日程</button>
          </div>
        </div>
        <div class="cd-layout">
          <div class="cd-col-main">
            <div class="cd-hero">
              <button type="button" class="cd-hero-btn" id="cd-hero-btn" title="点击切换统计口径">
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
      showLunar: false,
      tab: 'subs',      // 'subs' | 'quotas' | 'events'
      month: new Date(new Date().getFullYear(), new Date().getMonth(), 1),
      selectedDay: null,
      heroAnnual: false,
      sortBy: 'date',
      expandedId: null,
      calibratingKey: null, // `${accId}:${winId}`
      billingItems: [],
      quotaAccounts: [],
      composer: null,       // null | { kind: 'billing'|'quota'|'event', data: {...}, ocrNotice?: {...} }
      capturingOcr: false,
      capturingQuotaOcr: false,
      popDay: null
    };

    const $r = (id) => root.querySelector('#' + id);

    // Allow Esc key to cleanly close any open composer sheet
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && state.composer && state.mode === 'desk') {
        ev.preventDefault();
        state.composer = null;
        render();
      }
    });

    // Live 30s countdown refresh for active quota timers (pauses when hidden)
    const quotaTick = setInterval(() => {
      if (document.hidden || state.composer) return;
      if (state.mode === 'pin' || state.tab === 'quotas') {
        const hasCooling = state.quotaAccounts.some((acc) =>
          (acc.windows || []).some((w) => w.enabled && w.kind === 'rolling' && w.resetAt && w.resetAt > Date.now() - 60000)
        );
        if (hasCooling) render();
      }
    }, 30000);
    window.addEventListener('beforeunload', () => clearInterval(quotaTick));

    async function loadBillingAndQuotas() {
      const tasks = [];
      if (typeof api.calendarBillingList === 'function') {
        tasks.push(api.calendarBillingList().then((res) => {
          if (res?.ok && Array.isArray(res.items)) state.billingItems = res.items;
        }).catch(() => {}));
      }
      if (typeof api.calendarQuotaList === 'function') {
        tasks.push(api.calendarQuotaList().then((res) => {
          if (res?.ok && Array.isArray(res.accounts)) state.quotaAccounts = res.accounts;
        }).catch(() => {}));
      }
      await Promise.all(tasks);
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
      const nowMs = now.getTime();
      const weekday = now.toLocaleDateString('zh-CN', { weekday: 'short' });
      const dayInfo = typeof window.CalendarData?.day === 'function' ? window.CalendarData.day(now) : null;
      const lunarStr = dayInfo
        ? `${dayInfo.month}${dayInfo.lunar}${dayInfo.festival ? ' · ' + dayInfo.festival : dayInfo.term ? ' · ' + dayInfo.term : ''}`
        : '';
      const qSum = getQuotaSummary(state.quotaAccounts, nowMs);
      const nextBill = getNextRenewal();
      const nextCd = getNearestCountdown();

      let rightTopLabel, rightTopVal;
      if (qSum.nearest) {
        rightTopLabel = `⚡ ${qSum.nearest.acc.name} · ${qSum.nearest.w.label}`;
        rightTopVal = `剩 ${formatRemaining(qSum.nearest.rem)}`;
      } else if (nextBill) {
        rightTopLabel = nextBill.days === 0 ? '今日扣费' : nextBill.days === 1 ? '明天续费' : `${nextBill.days} 天后续费`;
        rightTopVal = `${nextBill.name} · ${nextBill.sym}${Number(nextBill.amount).toFixed(0)}`;
      } else {
        rightTopLabel = qSum.total > 0 ? 'AI 额度状态' : '订阅账单';
        rightTopVal = qSum.total > 0 ? `${qSum.availableAccounts}/${qSum.total} 账号满血` : '本月无待扣订阅';
      }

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

    function openQuotaComposer(initial = {}, ocrNotice = null) {
      const preset = QUOTA_PRESETS[0];
      const baseWins = Array.isArray(initial.windows) && initial.windows.length
        ? initial.windows.map((w) => ({ ...w }))
        : preset.windows.map((w) => ({ ...w }));
      const shortWin = baseWins.find((w) => w.kind === 'rolling' && w.durationHours < 72)
        || { id: 'w_short', kind: 'rolling', label: '5小时窗口', enabled: false, durationHours: 5, resetAt: null, remainingPercent: null };
      const weekWin = baseWins.find((w) => w.kind === 'rolling' && w.durationHours >= 72)
        || { id: 'w_week', kind: 'rolling', label: '每周额度', enabled: false, durationHours: 168, resetAt: null, remainingPercent: null };
      const monthWin = baseWins.find((w) => w.kind === 'monthly')
        || { id: 'w_month', kind: 'monthly', label: '每月充值/重置', enabled: false, monthlyDay: new Date().getDate() };

      state.tab = 'quotas';
      state.composer = {
        kind: 'quota',
        ocrNotice,
        data: {
          id: initial.id || '',
          name: initial.name || '',
          provider: initial.provider || 'chatgpt',
          planLabel: initial.planLabel || '',
          loggedIn: initial.loggedIn !== undefined ? Boolean(initial.loggedIn) : state.quotaAccounts.filter((a) => a.loggedIn).length < 2,
          remindOnReset: initial.remindOnReset !== false,
          note: initial.note || '',
          shortWin: { ...shortWin },
          weekWin: { ...weekWin },
          monthWin: { ...monthWin }
        }
      };
      render();
      $r('cd-q-name')?.focus();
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
      const fullView = root.querySelector('.cd-full-view');
      if (!host) return;
      if (!state.composer) {
        fullView?.classList.remove('is-composing');
        host.hidden = true;
        host.innerHTML = '';
        return;
      }
      fullView?.classList.add('is-composing');
      host.hidden = false;

      if (state.composer.kind === 'billing') {
        const d = state.composer.data;
        const quickBrands = ['cursor', 'claude', 'chatgpt', 'gemini', 'notion', 'figma', 'icloud', 'spotify', 'bilibili', 'qqvideo', 'iqiyi', 'netease', 'aliyun', 'wps', 'rent', 'custom'];
        host.innerHTML = `
          <form class="cd-composer" id="cd-bill-form">
            <div class="cd-composer-head">
              <span>${d.id ? '编辑订阅' : '贴入新订阅'}</span>
              <div class="cd-composer-head-actions">
                <button type="button" class="cd-mini-btn" id="cd-parse-paste" title="从剪贴板里的账单文字自动识别">✨ 粘贴识别</button>
                <button type="button" class="cd-mini-btn" id="cd-composer-back">← 返回</button>
              </div>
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
              <button type="submit" class="cd-btn-solid">✓ 贴上活页历</button>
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
        $r('cd-composer-back').onclick = () => { state.composer = null; render(); };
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
        return;
      }

      if (state.composer.kind === 'quota') {
        const d = state.composer.data;
        const ocr = state.composer.ocrNotice;
        const providers = ['chatgpt', 'claude', 'cursor', 'gemini', 'github', 'custom'];
        const activeResetTs = d.weekWin.resetAt || d.shortWin.resetAt || null;
        const activeResetLabel = d.weekWin.resetAt ? '每周额度重置时间' : (d.shortWin.resetAt ? '短周期重置时间' : '可选：直接指定恢复时间');
        const bannerHtml = ocr
          ? `<div class="cd-ocr-banner ${ocr.matched ? 'is-matched' : ''}">${esc(ocr.text)}</div>`
          : '';
        host.innerHTML = `
          <form class="cd-composer" id="cd-quota-form">
            <div class="cd-composer-head">
              <span>${d.id ? '更新额度状态' : '新增 AI 额度账号'}</span>
              <div class="cd-composer-head-actions">
                <button type="button" class="cd-mini-btn" id="cd-q-paste-parse" title="从剪贴板里的额度文字自动识别">✨ 粘贴识别</button>
                <button type="button" class="cd-mini-btn" id="cd-composer-back">← 返回</button>
              </div>
            </div>
            ${bannerHtml}
            <div class="cd-brand-strip" role="listbox" aria-label="快捷方案模板">
              ${QUOTA_PRESETS.map((p) => `<button type="button" class="cd-brand-chip" data-q-preset="${p.id}">${esc(p.short)} · ${esc(p.desc)}</button>`).join('')}
            </div>
            <div class="cd-form-grid">
              <input id="cd-q-name" class="cd-input" placeholder="账号名称（如 Quan Pham / OpenAI #1）" maxlength="60" value="${esc(d.name)}" required>
              <div class="cd-form-provider">
                <select id="cd-q-provider" class="cd-input" aria-label="平台">
                  ${providers.map((p) => `<option value="${p}" ${d.provider === p ? 'selected' : ''}>${esc(BRAND_VISUALS[p].label)}</option>`).join('')}
                </select>
                <input id="cd-q-plan" class="cd-input" placeholder="档位（如 $100无5h）" maxlength="30" value="${esc(d.planLabel)}">
              </div>
            </div>
            <div class="cd-rule-box">
              <div class="cd-rule-line">
                <label class="cd-rule-check"><input type="checkbox" class="cd-switch" id="cd-q-en-short" ${d.shortWin.enabled ? 'checked' : ''}>短周期</label>
                <input id="cd-q-lbl-short" class="cd-input" value="${esc(d.shortWin.label)}" placeholder="如 5小时窗口" maxlength="20">
                <div class="cd-unit-field"><input id="cd-q-hrs-short" class="cd-input" type="number" step="0.5" min="0.5" max="72" value="${esc(d.shortWin.durationHours || 5)}" title="滚动小时数"><span class="cd-unit-tag">小时</span></div>
              </div>
              <div class="cd-rule-line">
                <label class="cd-rule-check"><input type="checkbox" class="cd-switch" id="cd-q-en-week" ${d.weekWin.enabled ? 'checked' : ''}>每周限</label>
                <input id="cd-q-lbl-week" class="cd-input" value="${esc(d.weekWin.label)}" placeholder="如 每周额度" maxlength="20">
                <div class="cd-unit-field"><input id="cd-q-days-week" class="cd-input" type="number" min="1" max="31" value="${esc(Math.max(1, Math.round((d.weekWin.durationHours || 168) / 24)))}" title="滚动天数（默认7天）"><span class="cd-unit-tag">天</span></div>
              </div>
              <div class="cd-rule-line">
                <label class="cd-rule-check"><input type="checkbox" class="cd-switch" id="cd-q-en-month" ${d.monthWin.enabled ? 'checked' : ''}>月重置</label>
                <input id="cd-q-lbl-month" class="cd-input" value="${esc(d.monthWin.label)}" placeholder="如 每月充值/重置" maxlength="20">
                <div class="cd-unit-field"><input id="cd-q-day-month" class="cd-input" type="number" min="1" max="31" value="${esc(d.monthWin.monthlyDay || 1)}" title="每月几号重置"><span class="cd-unit-tag">日</span></div>
              </div>
            </div>
            <div class="cd-form-grid">
              <div class="cd-unit-field"><input id="cd-q-pct-short" class="cd-input" type="number" min="0" max="100" placeholder="5h剩余" value="${d.shortWin.remainingPercent !== null && d.shortWin.remainingPercent !== undefined ? esc(d.shortWin.remainingPercent) : ''}"><span class="cd-unit-tag">5h%</span></div>
              <div class="cd-unit-field"><input id="cd-q-pct-week" class="cd-input" type="number" min="0" max="100" placeholder="周剩余" value="${d.weekWin.remainingPercent !== null && d.weekWin.remainingPercent !== undefined ? esc(d.weekWin.remainingPercent) : ''}"><span class="cd-unit-tag">周%</span></div>
            </div>
            <input id="cd-q-reset-at" class="cd-input" type="datetime-local" title="${esc(activeResetLabel)}" aria-label="${esc(activeResetLabel)}" value="${activeResetTs ? esc(toDatetimeLocalValue(activeResetTs)) : ''}">
            <div class="cd-check-row">
              <label><input type="checkbox" class="cd-switch" id="cd-q-login" ${d.loggedIn ? 'checked' : ''}>当前已登录</label>
              <label><input type="checkbox" class="cd-switch" id="cd-q-remind" ${d.remindOnReset ? 'checked' : ''}>额度恢复时系统提醒</label>
            </div>
            <input id="cd-q-note" class="cd-input" placeholder="备注（如邮箱尾号 / 额度余额）" maxlength="160" value="${esc(d.note)}">
            <div class="cd-composer-foot">
              <button type="button" class="cd-mini-btn" id="cd-composer-cancel">取消</button>
              <button type="submit" class="cd-btn-solid">${d.id ? '✓ 更新账号状态' : '✓ 保存账号'}</button>
            </div>
          </form>
        `;
        host.querySelectorAll('[data-q-preset]').forEach((btn) => {
          btn.onclick = () => {
            const p = QUOTA_PRESETS.find((x) => x.id === btn.dataset.qPreset);
            if (!p) return;
            const suggestedName = d.id ? d.name : cloneNextAccountName(p.name, state.quotaAccounts);
            openQuotaComposer({
              id: d.id,
              name: $r('cd-q-name').value.trim() || suggestedName,
              provider: p.provider,
              planLabel: p.planLabel,
              loggedIn: $r('cd-q-login').checked,
              remindOnReset: $r('cd-q-remind').checked,
              note: $r('cd-q-note').value.trim(),
              windows: p.windows.map((w) => ({ ...w }))
            });
          };
        });
        $r('cd-q-paste-parse').onclick = async () => {
          try {
            const text = await navigator.clipboard.readText();
            if (!text || !text.trim()) return notify('剪贴板里没有额度文字，也可以直接点「📸 识额度」截图');
            const parsed = await api.calendarQuotaParse(text);
            if (parsed?.draft) {
              const notice = {
                matched: Boolean(parsed.matchedAccountId),
                text: parsed.matchedAccountId
                  ? `✓ 已匹配已有账号「${parsed.matchedAccountName}」${parsed.summary ? ' · ' + parsed.summary : ''}`
                  : `✨ 已识别账号「${parsed.draft.name}」${parsed.summary ? ' · ' + parsed.summary : ''}`
              };
              openQuotaComposer(parsed.draft, notice);
            }
          } catch {
            notify('请先复制额度弹窗文字，或直接点「📸 识额度」截屏');
          }
        };
        $r('cd-composer-back').onclick = () => { state.composer = null; render(); };
        $r('cd-composer-cancel').onclick = () => { state.composer = null; render(); };
        $r('cd-quota-form').onsubmit = async (ev) => {
          ev.preventDefault();
          const name = $r('cd-q-name').value.trim();
          if (!name) return;
          const shortEn = $r('cd-q-en-short').checked;
          const weekEn = $r('cd-q-en-week').checked;
          const monthEn = $r('cd-q-en-month').checked;
          if (!shortEn && !weekEn && !monthEn) {
            return notify('请至少勾选一个重置周期（短周期 / 每周 / 每月）', 'error');
          }
          const shortHrs = Math.max(0.5, Number($r('cd-q-hrs-short').value || 5));
          const weekDays = Math.max(1, Number($r('cd-q-days-week').value || 7));
          const monthDay = Math.max(1, Math.min(31, Number($r('cd-q-day-month').value || 1)));
          const rawShortPct = $r('cd-q-pct-short').value;
          const rawWeekPct = $r('cd-q-pct-week').value;
          const shortPct = rawShortPct === '' ? null : Math.max(0, Math.min(100, Math.round(Number(rawShortPct))));
          const weekPct = rawWeekPct === '' ? null : Math.max(0, Math.min(100, Math.round(Number(rawWeekPct))));
          const rawResetVal = $r('cd-q-reset-at').value;
          const parsedReset = rawResetVal ? Date.parse(rawResetVal) : NaN;
          let shortReset = shortEn ? d.shortWin.resetAt : null;
          let weekReset = weekEn ? d.weekWin.resetAt : null;
          if (Number.isFinite(parsedReset)) {
            const diffHrs = (parsedReset - Date.now()) / 3600000;
            if (weekEn && (weekPct === 0 || !shortEn || diffHrs > shortHrs + 1)) {
              weekReset = parsedReset;
              if (shortPct !== null && shortPct > 0) shortReset = null;
            } else if (shortEn) {
              shortReset = parsedReset;
            }
          }
          const payload = {
            id: d.id || undefined,
            name,
            provider: $r('cd-q-provider').value,
            planLabel: $r('cd-q-plan').value.trim(),
            loggedIn: $r('cd-q-login').checked,
            remindOnReset: $r('cd-q-remind').checked,
            note: $r('cd-q-note').value.trim(),
            windows: [
              { id: d.shortWin.id || 'w_short', kind: 'rolling', label: $r('cd-q-lbl-short').value.trim() || `${shortHrs}小时窗口`, enabled: shortEn, durationHours: shortHrs, resetAt: shortReset, remainingPercent: shortEn ? shortPct : null },
              { id: d.weekWin.id || 'w_week', kind: 'rolling', label: $r('cd-q-lbl-week').value.trim() || '每周额度', enabled: weekEn, durationHours: weekDays * 24, resetAt: weekReset, remainingPercent: weekEn ? weekPct : null },
              { id: d.monthWin.id || 'w_month', kind: 'monthly', label: $r('cd-q-lbl-month').value.trim() || '每月充值/重置', enabled: monthEn, monthlyDay: monthDay }
            ]
          };
          const res = await api.calendarQuotaSave(payload);
          if (!res?.ok) return notify(res?.error || '保存账号失败', 'error');
          state.quotaAccounts = res.accounts || [];
          state.composer = null;
          const focusReset = weekReset || shortReset;
          if (focusReset && focusReset > Date.now()) {
            const dt = new Date(focusReset);
            state.month = new Date(dt.getFullYear(), dt.getMonth(), 1);
            state.popDay = dt.getDate();
          }
          notify(d.id ? `已更新「${name}」的最新额度状态` : `已保存账号「${name}」`);
          render();
          state.popDay = null;
        };
        return;
      }

      const d = state.composer.data;
      host.innerHTML = `
        <form class="cd-composer" id="cd-ev-form">
          <div class="cd-composer-head">
            <span>${d.id ? '编辑日程' : '记一条日程 / 倒数日'}</span>
            <button type="button" class="cd-mini-btn" id="cd-composer-back">← 返回</button>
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
            <button type="submit" class="cd-btn-solid">✓ 保存日程</button>
          </div>
        </form>
      `;
      $r('cd-composer-back').onclick = () => { state.composer = null; render(); };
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

    async function mutateQuotaWindow(acc, winId, updater, toastMsg) {
      const nextAcc = {
        ...acc,
        windows: (acc.windows || []).map((w) => (w.id === winId ? updater({ ...w }) : { ...w }))
      };
      const res = await api.calendarQuotaSave(nextAcc);
      if (!res?.ok) return notify(res?.error || '更新额度状态失败', 'error');
      state.quotaAccounts = res.accounts || [];
      if (toastMsg) notify(toastMsg);
      render();
    }

    function render() {
      if (state.mode === 'pin') {
        renderPinView();
        return;
      }

      const now = new Date();
      const nowMs = now.getTime();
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
      const quotaByDay = quotaEventsInMonth(state.quotaAccounts, year, month1, nowMs);
      const qSummary = getQuotaSummary(state.quotaAccounts, nowMs);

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
      } else if (state.tab === 'quotas') {
        prefix.textContent = '';
        suffix.textContent = '';
        if (!qSummary.total) {
          numEl.textContent = '0 账号';
          sub.textContent = '支持按需配置 5h / 每周 / 每月或无 5h 档位';
        } else if (qSummary.nearest) {
          numEl.textContent = formatRemaining(qSummary.nearest.rem);
          sub.textContent = `${qSummary.nearest.acc.name} ${qSummary.nearest.w.label}恢复 · ${qSummary.availableAccounts}可用 / ${qSummary.loggedInCount}已登`;
        } else {
          numEl.textContent = `${qSummary.availableAccounts}/${qSummary.total} 可用`;
          sub.textContent = `全部满血 · 当前已登录 ${qSummary.loggedInCount} 个账号`;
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

        const workBadgeHtml = state.showLunar && info && info.work !== null
          ? `<span class="cd-work-dot ${info.work ? 'is-work' : 'is-rest'}">${info.work ? '班' : '休'}</span>`
          : '';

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
          return `${workBadgeHtml}${numHtml}<span class="cd-lunar-sub ${subClass}">${esc(subLabel)}</span>`;
        };

        if (state.tab === 'subs') {
          const dayBills = monthBills.filter((b) => b.dueDay === d);
          if (dayBills.length) {
            cell.innerHTML = `
              ${workBadgeHtml}
              ${renderBrandIcon(dayBills[0].brand, state.popDay === d ? 'cd-tile-pop' : '')}
              <span class="cd-corner-date">${d}</span>
              ${dayBills.length > 1 ? `<span class="cd-multi-badge">+${dayBills.length - 1}</span>` : ''}
            `;
          } else {
            cell.innerHTML = renderLunarNumberCell();
          }
        } else if (state.tab === 'quotas') {
          const dayQuotas = quotaByDay.get(d) || [];
          if (dayQuotas.length) {
            cell.innerHTML = `
              ${workBadgeHtml}
              ${renderBrandIcon(dayQuotas[0].acc.provider, state.popDay === d ? 'cd-tile-pop' : '')}
              <span class="cd-corner-date">${d}</span>
              ${dayQuotas.length > 1 ? `<span class="cd-multi-badge">+${dayQuotas.length - 1}</span>` : ''}
            `;
          } else {
            cell.innerHTML = renderLunarNumberCell();
          }
        } else {
          const dayEvs = monthEvents.filter((e) => e.meta?.date === dKey);
          if (dayEvs.length) {
            const visual = eventEmoji(dayEvs[0]);
            cell.innerHTML = `
              ${workBadgeHtml}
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
          <button type="button" class="cd-action-pill" id="cd-add-bill-btn" ${state.composer?.kind === 'billing' ? 'hidden' : ''}>＋ 记一笔</button>
        `;
        if (showSort) {
          $r('cd-sort-btn').onclick = () => {
            state.sortBy = state.sortBy === 'date' ? 'price' : 'date';
            render();
          };
        }
        $r('cd-add-bill-btn').onclick = () => {
          if (state.composer?.kind === 'billing') { state.composer = null; render(); }
          else openBillingComposer();
        };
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
      } else if (state.tab === 'quotas') {
        $r('cd-list-title').textContent = `账号额度 (${state.quotaAccounts.length})`;
        actionsHost.innerHTML = `
          <button type="button" class="cd-action-pill is-primary" id="cd-quota-ocr-btn" ${state.capturingQuotaOcr ? 'disabled' : ''}>${state.capturingQuotaOcr ? '识别中…' : '📸 识额度'}</button>
          <button type="button" class="cd-action-pill" id="cd-add-quota-btn" ${state.composer?.kind === 'quota' ? 'hidden' : ''}>＋ 添加账号</button>
        `;
        $r('cd-add-quota-btn').onclick = () => {
          if (state.composer?.kind === 'quota') { state.composer = null; render(); }
          else openQuotaComposer();
        };
        $r('cd-quota-ocr-btn').onclick = async () => {
          if (state.capturingQuotaOcr || typeof api.calendarQuotaCapture !== 'function') return;
          state.capturingQuotaOcr = true;
          render();
          try {
            const res = await api.calendarQuotaCapture();
            if (res?.canceled) return;
            if (!res?.ok) return notify(res?.error || '未能识别额度截图', 'error');
            const notice = {
              matched: Boolean(res.matchedAccountId),
              text: res.matchedAccountId
                ? `✓ 已匹配已有账号「${res.matchedAccountName}」${res.summary ? ' · ' + res.summary : ''}`
                : `✨ 已从截图自动识别「${res.draft?.name || 'AI 账号'}」${res.summary ? ' · ' + res.summary : ''}`
            };
            openQuotaComposer(res.draft || {}, notice);
            notify(res.matchedAccountId ? `已自动匹配「${res.matchedAccountName}」，请确认更新` : '已离线识别账号与额度状态，核对后保存');
          } finally {
            state.capturingQuotaOcr = false;
            render();
          }
        };
      } else {
        $r('cd-list-title').textContent = '本月日程';
        actionsHost.innerHTML = `
          <button type="button" class="cd-action-pill" id="cd-ics-import-btn" title="导入 .ics 日历文件">导入 .ics</button>
          <button type="button" class="cd-action-pill is-primary" id="cd-add-ev-btn" ${state.composer?.kind === 'event' ? 'hidden' : ''}>＋ 记日程</button>
        `;
        $r('cd-add-ev-btn').onclick = () => {
          if (state.composer?.kind === 'event') { state.composer = null; render(); }
          else openEventComposer();
        };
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
        return;
      }

      if (state.tab === 'quotas') {
        let accounts = state.quotaAccounts.slice();
        if (state.selectedDay) {
          const ids = new Set((quotaByDay.get(state.selectedDay) || []).map((e) => e.acc.id));
          accounts = accounts.filter((a) => ids.has(a.id));
        }

        if (!accounts.length) {
          if (!state.quotaAccounts.length && !state.selectedDay && !state.composer) {
            const topPresets = QUOTA_PRESETS.slice(0, 4);
            listEl.innerHTML = `
              <div class="cd-empty-panel">
                <div class="cd-empty-head">
                  <b>添加你的 AI 额度账号</b>
                  <span>点右上「📸 识额度」直接截弹窗自动录入</span>
                </div>
                <div class="cd-starter-grid">
                  ${topPresets.map((p) => `
                    <button type="button" class="cd-starter-tile" data-q-starter="${p.id}" title="${esc(p.short)} · ${esc(p.desc)}">
                      ${renderBrandIcon(p.provider, 'is-sm')}
                      <span class="cd-starter-name">${esc(p.short)}</span>
                      <span class="cd-starter-price">${esc(p.desc)}</span>
                    </button>
                  `).join('')}
                </div>
              </div>
            `;
            listEl.querySelectorAll('[data-q-starter]').forEach((btn) => {
              btn.onclick = () => {
                const preset = QUOTA_PRESETS.find((x) => x.id === btn.dataset.qStarter);
                if (preset) {
                  openQuotaComposer({
                    name: preset.name,
                    provider: preset.provider,
                    planLabel: preset.planLabel,
                    windows: preset.windows.map((w) => ({ ...w }))
                  });
                }
              };
            });
          } else if (!state.composer) {
            listEl.innerHTML = `<div class="cd-empty-quiet">这一天没有额度重置记录 · 点「＋ 添加账号」补充</div>`;
          }
          return;
        }

        for (const acc of accounts) {
          const isOpen = state.expandedId === acc.id;
          const enabledWins = (acc.windows || []).filter((w) => w.enabled);
          const row = document.createElement('div');
          row.className = 'cd-row';

          const windowsHtml = enabledWins.map((w) => {
            const calKey = `${acc.id}:${w.id}`;
            const isCal = state.calibratingKey === calKey;
            if (w.kind === 'monthly') {
              return `
                <div class="cd-qwin-row is-monthly">
                  <div class="cd-qwin-left">
                    <span class="cd-qwin-label">${esc(w.label)}</span>
                    <span class="cd-qwin-status">每月 ${w.monthlyDay} 日重置</span>
                  </div>
                </div>
              `;
            }
            const rem = w.resetAt ? w.resetAt - nowMs : 0;
            const cooling = rem > 0;
            const hasPct = w.remainingPercent !== null && w.remainingPercent !== undefined;
            const pct = hasPct ? Math.max(0, Math.min(100, Number(w.remainingPercent))) : null;
            const fillTone = pct === 0 ? 'is-zero' : (pct !== null && pct <= 25 ? 'is-warn' : '');
            const statusText = cooling
              ? `${hasPct ? `剩 ${pct}% · ` : ''}剩 ${formatRemaining(rem)} (${formatResetClock(w.resetAt, nowMs)})`
              : (hasPct ? `剩 ${pct}%` : '● 满血可用');
            const defaultTriggerLabel = w.durationHours >= 24 ? `记+${Math.round(w.durationHours / 24)}天` : `⚡ 触限+${w.durationHours}h`;
            return `
              <div>
                <div class="cd-qwin-row ${cooling || pct === 0 ? 'is-cooling' : ''}">
                  <div class="cd-qwin-meta-wrap">
                    <div class="cd-qwin-left">
                      <span class="cd-qwin-label">${esc(w.label)}</span>
                      <span class="cd-qwin-status">${esc(statusText)}</span>
                    </div>
                    ${hasPct ? `<div class="cd-qwin-bar"><div class="cd-qwin-fill ${fillTone}" style="width:${pct}%"></div></div>` : ''}
                  </div>
                  <div class="cd-qwin-actions">
                    ${cooling
                      ? `<button type="button" class="cd-qwin-btn" data-qwin-act="clear" data-wid="${esc(w.id)}">↺ 恢复</button>`
                      : `<button type="button" class="cd-qwin-btn" data-qwin-act="trigger" data-wid="${esc(w.id)}">${esc(defaultTriggerLabel)}</button>`}
                    <button type="button" class="cd-qwin-btn" data-qwin-act="cal" data-wid="${esc(w.id)}" title="手动校准具体恢复时间">🕒</button>
                  </div>
                </div>
                ${isCal ? `
                  <div class="cd-qwin-calibrate" data-cal-box="${esc(w.id)}">
                    <div class="cd-qwin-cal-row">
                      <input type="datetime-local" class="cd-input" data-cal-input="${esc(w.id)}" value="${esc(toDatetimeLocalValue(cooling ? w.resetAt : nowMs + (w.durationHours || 5) * 3600000))}" style="flex:1;height:27px">
                      <button type="button" class="cd-mini-btn is-accent" data-qwin-act="cal-save" data-wid="${esc(w.id)}">定此时间</button>
                    </div>
                    <div class="cd-qwin-cal-row">
                      ${w.durationHours <= 24 ? `
                        <button type="button" class="cd-mini-btn" data-qwin-act="offset" data-wid="${esc(w.id)}" data-hrs="${Math.max(0.5, w.durationHours - 1)}">1h前触限</button>
                        <button type="button" class="cd-mini-btn" data-qwin-act="offset" data-wid="${esc(w.id)}" data-hrs="${Math.max(0.5, w.durationHours - 2)}">2h前触限</button>
                      ` : `
                        <button type="button" class="cd-mini-btn" data-qwin-act="offset" data-wid="${esc(w.id)}" data-hrs="${Math.max(24, w.durationHours - 24)}">昨天触限</button>
                        <button type="button" class="cd-mini-btn" data-qwin-act="offset" data-wid="${esc(w.id)}" data-hrs="${Math.max(24, w.durationHours - 72)}">3天前触限</button>
                      `}
                      <button type="button" class="cd-mini-btn" data-qwin-act="cal-close" data-wid="${esc(w.id)}">收起</button>
                    </div>
                  </div>
                ` : ''}
              </div>
            `;
          }).join('');

          row.innerHTML = `
            <div class="cd-row-main">
              <div class="cd-row-left">
                ${renderBrandIcon(acc.provider, 'is-sm')}
                <div class="cd-row-info">
                  <div class="cd-row-name-line">
                    <span class="cd-row-name">${esc(acc.name)}</span>
                    ${acc.planLabel ? `<span class="cd-tag">${esc(acc.planLabel)}</span>` : ''}
                  </div>
                  ${acc.note ? `<div class="cd-row-sub">${esc(acc.note)}</div>` : ''}
                </div>
              </div>
              <button type="button" class="cd-quota-login ${acc.loggedIn ? 'is-on' : ''}" data-q-act="login" title="点击切换该账号当前是否已登录">${acc.loggedIn ? '🟢 已登录' : '⚪ 未登录'}</button>
            </div>
            <div class="cd-quota-windows">${windowsHtml}</div>
            ${isOpen ? `
              <div class="cd-row-drawer">
                <div class="cd-drawer-group">
                  <button type="button" class="cd-mini-btn is-accent" data-q-act="clone">＋ 同款再加1个</button>
                  <button type="button" class="cd-mini-btn" data-q-act="edit">编辑规则</button>
                </div>
                <div class="cd-drawer-group">
                  <button type="button" class="cd-mini-btn is-danger" data-q-act="del">删除</button>
                </div>
              </div>
            ` : ''}
          `;

          row.onclick = async (ev) => {
            // Ignore clicks inside datetime input so user can type/pick freely
            if (ev.target.closest('input')) { ev.stopPropagation(); return; }

            const qwinBtn = ev.target.closest('[data-qwin-act]');
            if (qwinBtn) {
              ev.stopPropagation();
              const act = qwinBtn.dataset.qwinAct;
              const wid = qwinBtn.dataset.wid;
              const targetWin = (acc.windows || []).find((x) => x.id === wid);
              if (!targetWin) return;
              if (act === 'trigger') {
                const nextReset = Date.now() + (targetWin.durationHours || 5) * 3600000;
                state.calibratingKey = null;
                await mutateQuotaWindow(acc, wid, (w) => ({ ...w, triggeredAt: Date.now(), resetAt: nextReset }), `${acc.name} · ${targetWin.label}已开始倒计时`);
                return;
              }
              if (act === 'clear') {
                state.calibratingKey = null;
                await mutateQuotaWindow(acc, wid, (w) => ({ ...w, resetAt: null }), `${acc.name} · ${targetWin.label}已恢复可用`);
                return;
              }
              if (act === 'cal') {
                const key = `${acc.id}:${wid}`;
                state.calibratingKey = state.calibratingKey === key ? null : key;
                render();
                return;
              }
              if (act === 'cal-close') {
                state.calibratingKey = null;
                render();
                return;
              }
              if (act === 'cal-save') {
                const inp = row.querySelector(`[data-cal-input="${wid}"]`);
                const parsed = inp ? Date.parse(inp.value) : NaN;
                if (!Number.isFinite(parsed)) return notify('请选择有效的恢复时间', 'error');
                state.calibratingKey = null;
                await mutateQuotaWindow(acc, wid, (w) => ({ ...w, resetAt: parsed }), `已校准恢复时间为 ${formatResetClock(parsed, Date.now())}`);
                return;
              }
              if (act === 'offset') {
                const hrs = Number(qwinBtn.dataset.hrs);
                if (!Number.isFinite(hrs) || hrs <= 0) return;
                const nextReset = Date.now() + hrs * 3600000;
                state.calibratingKey = null;
                await mutateQuotaWindow(acc, wid, (w) => ({ ...w, resetAt: nextReset }), `已校准为 ${formatResetClock(nextReset, Date.now())} 恢复`);
                return;
              }
            }

            const qBtn = ev.target.closest('[data-q-act]');
            if (qBtn) {
              ev.stopPropagation();
              const act = qBtn.dataset.qAct;
              if (act === 'login') {
                const res = await api.calendarQuotaSave({ ...acc, loggedIn: !acc.loggedIn });
                if (res?.ok) {
                  state.quotaAccounts = res.accounts || [];
                  render();
                }
                return;
              }
              if (act === 'clone') {
                const clonedName = cloneNextAccountName(acc.name, state.quotaAccounts);
                const payload = {
                  name: clonedName,
                  provider: acc.provider,
                  planLabel: acc.planLabel,
                  loggedIn: state.quotaAccounts.filter((a) => a.loggedIn).length < 2,
                  remindOnReset: acc.remindOnReset,
                  note: acc.note,
                  windows: (acc.windows || []).map((w) => ({ ...w, resetAt: null, triggeredAt: null }))
                };
                const res = await api.calendarQuotaSave(payload);
                if (res?.ok) {
                  state.quotaAccounts = res.accounts || [];
                  notify(`已快速新建同款账号「${clonedName}」`);
                  render();
                }
                return;
              }
              if (act === 'edit') {
                openQuotaComposer(acc);
                return;
              }
              if (act === 'del') {
                const res = await api.calendarQuotaRemove(acc.id);
                if (res?.ok) {
                  state.quotaAccounts = res.accounts || [];
                  state.expandedId = null;
                  notify('已移除额度账号');
                  render();
                }
                return;
              }
            }

            state.expandedId = state.expandedId === acc.id ? null : acc.id;
            render();
          };
          listEl.appendChild(row);
        }
        return;
      }

      // Events Tab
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

    $r('cd-seg-bar').querySelectorAll('.cd-seg-btn').forEach((btn) => {
      btn.onclick = () => {
        state.tab = btn.dataset.cdTab;
        state.selectedDay = null;
        state.expandedId = null;
        state.calibratingKey = null;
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
      await loadBillingAndQuotas();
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
        // The first desk render calls CalendarData.day before events may load.
        await window.CalendarData.ready();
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
        await loadBillingAndQuotas();
        await setMode(initialMode, { resizeWindow: false });
      },
      async refresh() {
        await loadBillingAndQuotas();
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
