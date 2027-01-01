'use strict';

/**
 * 动效与物理手感专项状态机及回归测试：
 * 1. 共享滑块键盘临界阻尼滑行（.selection-kb-gliding）与首帧/隐藏/尺寸变化/减动效抑制
 * 2. 离散弹层退场编排（SuiraUI.conceal / cancelConceal / Actionable Toast / [popover] allow-discrete）
 * 3. 跨窗口空间因果投递（SuiraUI.deliverPulse）
 * 4. 列表局部 View Transitions（SuiraUI.runListTransition 命名上限、唯一性、清理与键鼠打断）
 * 5. 浮引岛磁吸接住（is-catching / is-count-bump）、拖拽预唤醒张力（is-drag-magnet）、卡片错峰与列表补位
 * 6. prefers-reduced-motion: reduce 全面归零
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const uiMotionJs = read('src/ui-motion.js');
const uiMotionCss = read('src/ui-motion.css');
const islandJs = read('src/island.js');
const iconsJs = read('src/icons.js');
const islandCss = read('src/island.css');
const islandHtml = read('src/island.html');
const themeCss = read('src/theme.css');
const actionToastJs = read('src/components/action-toast.js');

let pass = 0;
let fail = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log('  PASS  ' + name);
    pass += 1;
  } catch (error) {
    console.log('  FAIL  ' + name + ' -> ' + (error && error.stack ? error.stack : error));
    fail += 1;
  }
}

/* ------------------------------------------------------------------ *
 * 轻量确定性 DOM 环境（供 ui-motion.js / action-toast.js / island.js 运行）
 * ------------------------------------------------------------------ */

function createDomEnv({ reducedMotion = false, supportsViewTransition = true } = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const timers = new Map();
  const frames = new Map();
  const mutationObservers = [];
  const resizeObservers = [];
  let seq = 0;
  let nowMs = 0;
  let reduced = Boolean(reducedMotion);
  const mediaListeners = new Set();
  const performanceMock = { now: () => nowMs };

  const onMap = (map, type, fn) => {
    if (!map.has(type)) map.set(type, new Set());
    map.get(type).add(fn);
  };
  const offMap = (map, type, fn) => {
    map.get(type)?.delete(fn);
  };

  class ClassList {
    constructor(el) {
      this.el = el;
      this.set = new Set();
    }
    _sync() {
      this.el._className = [...this.set].join(' ');
    }
    _fromString(value) {
      this.set = new Set(String(value || '').split(/\s+/).filter(Boolean));
      this._sync();
    }
    add(...names) {
      for (const n of names) if (n) this.set.add(n);
      this._sync();
    }
    remove(...names) {
      for (const n of names) this.set.delete(n);
      this._sync();
    }
    contains(name) {
      return this.set.has(name);
    }
    toggle(name, force) {
      const next = force === undefined ? !this.set.has(name) : Boolean(force);
      if (next) this.set.add(name);
      else this.set.delete(name);
      this._sync();
      return next;
    }
  }

  class Style {
    constructor() {
      this._props = new Map();
    }
    setProperty(name, value) {
      this._props.set(name, String(value));
      this[name] = String(value);
    }
    getPropertyValue(name) {
      return this._props.get(name) || '';
    }
    removeProperty(name) {
      this._props.delete(name);
      delete this[name];
    }
  }

  class Element {
    constructor(tagName, ownerDoc) {
      this.nodeType = 1;
      this.tagName = String(tagName || 'div').toUpperCase();
      this.ownerDocument = ownerDoc;
      this.parentElement = null;
      this.children = [];
      this.attributes = new Map();
      this.dataset = {};
      this.style = new Style();
      this.events = new Map();
      this.classList = new ClassList(this);
      this._className = '';
      this._textContent = '';
      this._innerHTML = '';
      this.hidden = false;
      this.disabled = false;
      this.inert = false;
      this.visible = true;
      this.focusVisible = false;
      this.scrollLeft = 0;
      this.scrollTop = 0;
      this.clientLeft = 0;
      this.clientTop = 0;
      this.clientHeight = 100;
      this.scrollHeight = 100;
      this.box = { left: 0, top: 0, right: 120, bottom: 36, width: 120, height: 36, x: 0, y: 0 };
      this.namespaceURI = 'http://www.w3.org/1999/xhtml';
    }
    get id() { return this.getAttribute('id') || ''; }
    set id(v) { this.setAttribute('id', v); }
    get className() { return this._className; }
    set className(v) { this.classList._fromString(v); }
    get textContent() { return this._textContent; }
    set textContent(v) { this._textContent = String(v ?? ''); }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(v) {
      this._innerHTML = String(v ?? '');
      // 极简解析：支持 island.js 渲染的 .file-card 以便测试 data-id / --item-idx / querySelectorAll
      for (const child of [...this.children]) child.remove();
      const cardRe = /<div\s+class="file-card"[^>]*data-id="([^"]+)"[^>]*style="([^"]*)"[^>]*>/g;
      let match;
      while ((match = cardRe.exec(this._innerHTML)) !== null) {
        const card = new Element('div', this.ownerDocument);
        card.className = 'file-card';
        card.setAttribute('data-id', match[1]);
        card.dataset.id = match[1];
        card.setAttribute('style', match[2]);
        const idxMatch = /--item-idx:\s*(\d+)/.exec(match[2]);
        if (idxMatch) card.style.setProperty('--item-idx', idxMatch[1]);
        card.box = { left: 0, top: this.children.length * 46, right: 120, bottom: (this.children.length + 1) * 46, width: 120, height: 42 };
        this.append(card);
      }
    }
    get parentNode() { return this.parentElement; }
    get firstElementChild() { return this.children[0] || null; }
    get offsetWidth() { return this.box.width; }
    get isConnected() {
      for (let node = this; node; node = node.parentElement) {
        if (node === this.ownerDocument.documentElement) return true;
      }
      return false;
    }
    setAttribute(name, value) {
      const str = String(value);
      this.attributes.set(name, str);
      if (name === 'class') this.classList._fromString(str);
      if (name === 'hidden') this.hidden = true;
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[key] = str;
      }
    }
    getAttribute(name) {
      if (name === 'class') return this._className;
      if (name === 'hidden') return this.hidden ? '' : null;
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    hasAttribute(name) {
      if (name === 'hidden') return Boolean(this.hidden);
      return this.attributes.has(name);
    }
    removeAttribute(name) {
      this.attributes.delete(name);
      if (name === 'hidden') this.hidden = false;
    }
    append(...nodes) {
      for (const node of nodes) {
        if (!node || typeof node === 'string') continue;
        node.remove();
        node.parentElement = this;
        this.children.push(node);
      }
    }
    prepend(...nodes) {
      for (const node of nodes.reverse()) {
        if (!node || typeof node === 'string') continue;
        node.remove();
        node.parentElement = this;
        this.children.unshift(node);
      }
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    replaceChildren(...nodes) {
      for (const child of [...this.children]) child.remove();
      this.append(...nodes);
    }
    contains(node) {
      for (let cur = node; cur; cur = cur.parentElement) if (cur === this) return true;
      return false;
    }
    matches(selector) {
      return String(selector).split(',').some((part) => {
        const s = part.trim();
        if (!s) return false;
        if (s === '*') return true;
        if (s === ':focus-visible') return Boolean(this.focusVisible);
        if (s === ':disabled') return Boolean(this.disabled);
        if (s.startsWith('#')) return this.id === s.slice(1);
        if (s.startsWith('.')) {
          const classes = s.slice(1).split('.');
          return classes.every((c) => this.classList.contains(c));
        }
        const m = /^([a-z0-9_-]+)?(?:\.([a-z0-9_-]+))?(?:\[([^=\]]+)(?:="([^"]*)")?\])?$/i.exec(s);
        if (!m) return false;
        if (m[1] && this.tagName.toLowerCase() !== m[1].toLowerCase()) return false;
        if (m[2] && !this.classList.contains(m[2])) return false;
        if (m[3]) {
          const val = this.getAttribute(m[3]);
          if (m[4] === undefined) {
            if (val === null) return false;
          } else if (val !== m[4]) {
            return false;
          }
        }
        return true;
      });
    }
    closest(selector) {
      for (let cur = this; cur; cur = cur.parentElement) if (cur.matches(selector)) return cur;
      return null;
    }
    querySelectorAll(selector) {
      const normalized = String(selector).replace(/^:scope\s*>\s*/, '');
      const directOnly = String(selector).trim().startsWith(':scope >');
      if (directOnly) return this.children.filter((c) => c.matches(normalized));
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (child.matches(normalized)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
    addEventListener(type, fn) {
      if (!this.events.has(type)) this.events.set(type, new Set());
      this.events.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.events.get(type)?.delete(fn);
    }
    dispatchEvent(event) {
      const ev = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...event };
      if (!ev.target) ev.target = this;
      for (const fn of [...(this.events.get(ev.type) || [])]) fn(ev);
      return !ev.defaultPrevented;
    }
    checkVisibility() {
      if (!this.isConnected) return false;
      for (let cur = this; cur; cur = cur.parentElement) {
        if (!cur.visible || cur.hidden) return false;
      }
      return true;
    }
    getClientRects() {
      return this.checkVisibility() ? [this.box] : [];
    }
    getBoundingClientRect() {
      return { ...this.box };
    }
    focus() {
      this.ownerDocument.activeElement = this;
    }
  }

  const document = {
    hidden: false,
    readyState: 'complete',
    activeElement: null,
    documentElement: null,
    body: null,
    createElement(tag) { return new Element(tag, document); },
    createElementNS(ns, tag) { const el = new Element(tag, document); el.namespaceURI = ns; return el; },
    querySelector(sel) { return document.documentElement.querySelector(sel); },
    querySelectorAll(sel) { return document.documentElement.querySelectorAll(sel); },
    getElementById(id) { return document.documentElement.querySelector('#' + id); },
    elementFromPoint() { return document.body; },
    addEventListener(type, fn) { onMap(docListeners, type, fn); },
    removeEventListener(type, fn) { offMap(docListeners, type, fn); },
    dispatchEvent(event) {
      const ev = { target: document.body, preventDefault() {}, stopImmediatePropagation() {}, ...event };
      for (const fn of [...(docListeners.get(ev.type) || [])]) fn(ev);
      return true;
    }
  };
  document.documentElement = new Element('html', document);
  document.body = new Element('body', document);
  document.documentElement.append(document.body);
  document.activeElement = document.body;

  const viewTransitions = [];
  if (supportsViewTransition) {
    document.startViewTransition = (updateCb) => {
      let resolveFinished;
      const finished = new Promise((resolve) => { resolveFinished = resolve; });
      const vt = {
        skipped: false,
        finished,
        ready: Promise.resolve(),
        updateCallbackDone: Promise.resolve(),
        snapshotBefore: [],
        snapshotAfter: [],
        skipTransition() {
          this.skipped = true;
          resolveFinished();
        },
        complete() {
          resolveFinished();
        }
      };
      // 捕获切换前已赋予 view-transition-name 的元素快照
      vt.snapshotBefore = document.querySelectorAll('*')
        .filter((el) => el.style.viewTransitionName)
        .map((el) => ({ id: el.getAttribute('data-id'), name: el.style.viewTransitionName }));
      updateCb();
      vt.snapshotAfter = document.querySelectorAll('*')
        .filter((el) => el.style.viewTransitionName)
        .map((el) => ({ id: el.getAttribute('data-id'), name: el.style.viewTransitionName }));
      viewTransitions.push(vt);
      return vt;
    };
  }

  const matchMedia = (query) => {
    const mql = {
      media: query,
      get matches() { return query.includes('prefers-reduced-motion') ? reduced : false; },
      addEventListener(type, fn) { if (type === 'change') mediaListeners.add(fn); },
      removeEventListener(type, fn) { if (type === 'change') mediaListeners.delete(fn); }
    };
    return mql;
  };

  const setTimeoutMock = (fn, delay = 0) => {
    const id = ++seq;
    const ms = Math.max(0, Number(delay) || 0);
    timers.set(id, { fn, delay: ms, runAt: nowMs + ms });
    return id;
  };
  const clearTimeoutMock = (id) => {
    timers.delete(id);
  };
  const requestAnimationFrameMock = (fn) => {
    const id = ++seq;
    frames.set(id, fn);
    return id;
  };
  const cancelAnimationFrameMock = (id) => {
    frames.delete(id);
  };

  const window = {
    document,
    innerWidth: 900,
    innerHeight: 600,
    matchMedia,
    performance: performanceMock,
    setTimeout: setTimeoutMock,
    clearTimeout: clearTimeoutMock,
    requestAnimationFrame: requestAnimationFrameMock,
    cancelAnimationFrame: cancelAnimationFrameMock,
    addEventListener(type, fn) { onMap(winListeners, type, fn); },
    removeEventListener(type, fn) { offMap(winListeners, type, fn); },
    dispatchEvent(event) {
      for (const fn of [...(winListeners.get(event.type) || [])]) fn(event);
    }
  };

  const context = {
    window,
    document,
    matchMedia,
    performance: performanceMock,
    innerWidth: 900,
    innerHeight: 600,
    setTimeout: setTimeoutMock,
    clearTimeout: clearTimeoutMock,
    setInterval: () => ++seq,
    clearInterval: () => {},
    requestAnimationFrame: requestAnimationFrameMock,
    cancelAnimationFrame: cancelAnimationFrameMock,
    getComputedStyle: (el) => ({ position: el.style.position || 'static', display: el.hidden ? 'none' : (el.style.display || 'flex') }),
    MutationObserver: class {
      constructor(cb) { this.cb = cb; this.active = false; mutationObservers.push(this); }
      observe(target, options) { this.target = target; this.options = options || {}; this.active = true; }
      disconnect() { this.active = false; }
    },
    ResizeObserver: class {
      constructor(cb) { this.cb = cb; this.targets = new Set(); resizeObservers.push(this); }
      observe(target) { this.targets.add(target); }
      disconnect() { this.targets.clear(); }
    },
    console,
    Date,
    Math,
    Set,
    Map,
    WeakMap,
    WeakSet,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    Error,
    encodeURI
  };

  function runScript(code, filename) {
    vm.runInNewContext(code, context, { filename });
  }

  function advanceTime(ms) {
    const target = nowMs + Math.max(0, Number(ms) || 0);
    while (true) {
      let nextId = null;
      let nextEntry = null;
      for (const [id, entry] of timers.entries()) {
        if (entry.runAt <= target && (!nextEntry || entry.runAt < nextEntry.runAt || (entry.runAt === nextEntry.runAt && id < nextId))) {
          nextId = id;
          nextEntry = entry;
        }
      }
      if (!nextEntry) break;
      timers.delete(nextId);
      nowMs = nextEntry.runAt;
      nextEntry.fn();
    }
    nowMs = target;
  }

  function flushTimers() {
    const entries = [...timers.entries()];
    timers.clear();
    for (const [, entry] of entries) entry.fn();
  }

  function flushFrames(count = 1) {
    for (let i = 0; i < count; i += 1) {
      const entries = [...frames.entries()];
      frames.clear();
      for (const [, fn] of entries) fn();
    }
  }

  function notifyMutations(records) {
    for (const obs of [...mutationObservers]) {
      if (!obs.active) continue;
      const matched = records.filter((rec) => {
        if (!obs.target.contains(rec.target)) return false;
        if (rec.type === 'attributes' && obs.options.attributeFilter && !obs.options.attributeFilter.includes(rec.attributeName)) return false;
        return true;
      });
      if (matched.length) obs.cb(matched);
    }
  }

  function setReducedMotion(next) {
    reduced = Boolean(next);
    for (const fn of [...mediaListeners]) fn({ matches: reduced });
  }

  return {
    window,
    document,
    context,
    timers,
    frames,
    viewTransitions,
    mutationObservers,
    resizeObservers,
    runScript,
    advanceTime,
    getNow: () => nowMs,
    flushTimers,
    flushFrames,
    notifyMutations,
    setReducedMotion
  };
}

/* ------------------------------------------------------------------ *
 * 1. CSS 物理曲线与令牌契约
 * ------------------------------------------------------------------ */

async function runAll() {
  console.log('\n== 1. CSS 令牌与物理曲线契约 ==');

  await test('theme.css 定义浮引岛发光与投递脉冲语义令牌', () => {
    for (const token of ['--island-catch-halo', '--island-magnet-glow', '--island-magnet-ring', '--deliver-pulse-glow']) {
      assert.ok(themeCss.includes(token), `theme.css 缺少令牌 ${token}`);
    }
  });

  await test('ui-motion.css 定义键盘临界阻尼曲线、离散退场、投递脉冲与列表过渡', () => {
    assert.ok(uiMotionCss.includes('--dur-kb-glide: 110ms'), '缺少 --dur-kb-glide');
    assert.ok(uiMotionCss.includes('--ease-kb-glide: cubic-bezier(0.2, 0.9, 0.3, 1)'), '缺少 --ease-kb-glide');
    assert.ok(uiMotionCss.includes('.shared-selection.selection-kb-gliding'), '缺少 .selection-kb-gliding 规则');
    assert.ok(uiMotionCss.includes('transition-behavior: allow-discrete'), '缺少 [popover] allow-discrete 退场支持');
    assert.ok(uiMotionCss.includes('.is-concealing'), '缺少 .is-concealing 退场规则');
    assert.ok(uiMotionCss.includes('pointer-events: none !important'), '退场期间未强制 pointer-events: none');
    assert.ok(uiMotionCss.includes('.is-delivering'), '缺少 .is-delivering 投递微反馈样式');
    assert.ok(uiMotionCss.includes('::view-transition-group(*)'), '缺少列表 View Transitions 组时长');
  });

  await test('island.css 定义磁吸接住脉冲、拖拽张力态与卡片错峰延迟', () => {
    assert.ok(islandCss.includes('.island.is-catching .sheet'), '缺少 is-catching 脉冲样式');
    assert.ok(islandCss.includes('scale3d(1.045, 1.06, 1)'), '缺少弹性扩张关键帧');
    assert.ok(islandCss.includes('.island-catch-halo'), '缺少环形光波样式');
    assert.ok(islandCss.includes('.foot-count.is-count-bump'), '缺少计数微跳样式');
    assert.ok(islandCss.includes('.island.is-drag-magnet .sheet'), '缺少 is-drag-magnet 磁吸张力样式');
    assert.ok(islandCss.includes('scaleX(1.03)'), '缺少横向舒展 scaleX(1.03)');
    assert.ok(islandCss.includes('--item-idx') && islandCss.includes('18ms') && islandCss.includes('120ms'), '缺少卡片错峰 stagger 规则');
    assert.ok(islandHtml.includes('id="island-catch-halo"'), 'island.html 缺少 #island-catch-halo');
  });

  /* ------------------------------------------------------------------ *
   * 2. 共享滑块键盘临界阻尼滑行 (.selection-kb-gliding)
   * ------------------------------------------------------------------ */

  console.log('\n== 2. 共享滑块键盘临界阻尼滑行 ==');

  await test('首次挂载 0ms 落位；鼠标切换走 selection-moving；键盘切换走 selection-kb-gliding', () => {
    const env = createDomEnv();
    const group = env.document.createElement('div');
    group.setAttribute('data-selection-group', '');
    group.box = { left: 0, top: 0, right: 300, bottom: 40, width: 300, height: 40 };
    const b1 = env.document.createElement('button');
    const b2 = env.document.createElement('button');
    const b3 = env.document.createElement('button');
    b1.box = { left: 0, top: 0, right: 90, bottom: 36, width: 90, height: 36 };
    b2.box = { left: 100, top: 0, right: 190, bottom: 36, width: 90, height: 36 };
    b3.box = { left: 200, top: 0, right: 290, bottom: 36, width: 90, height: 36 };
    b1.setAttribute('aria-pressed', 'true');
    b2.setAttribute('aria-pressed', 'false');
    b3.setAttribute('aria-pressed', 'false');
    group.append(b1, b2, b3);
    env.document.body.append(group);

    env.runScript(uiMotionJs, 'src/ui-motion.js');
    const indicator = group.querySelector('.shared-selection');
    assert.ok(indicator, '应创建共享滑块 .shared-selection');
    assert.equal(indicator.hidden, false);
    assert.equal(indicator.classList.contains('selection-moving'), false, '首次挂载不触发弹簧滑行');
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false, '首次挂载不触发键盘滑行');

    // 鼠标切换 b1 -> b2
    env.document.dispatchEvent({ type: 'pointerdown' });
    b1.setAttribute('aria-pressed', 'false');
    b2.setAttribute('aria-pressed', 'true');
    env.notifyMutations([{ type: 'attributes', target: b2, attributeName: 'aria-pressed' }]);
    assert.equal(indicator.classList.contains('selection-moving'), true, '鼠标切换应启用 selection-moving');
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false, '鼠标切换不应启用 selection-kb-gliding');

    // 键盘切换 b2 -> b3
    env.document.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    b2.setAttribute('aria-pressed', 'false');
    b3.setAttribute('aria-pressed', 'true');
    b3.focusVisible = true;
    env.notifyMutations([{ type: 'attributes', target: b3, attributeName: 'aria-pressed' }]);
    assert.equal(indicator.classList.contains('selection-kb-gliding'), true, '键盘切换应启用 selection-kb-gliding');
    assert.equal(indicator.classList.contains('selection-moving'), false, '键盘切换不应启用 selection-moving');

    // transitionend 清理
    indicator.dispatchEvent({ type: 'transitionend', target: indicator });
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false, 'transitionend 应清理 selection-kb-gliding');
  });

  await test('从隐藏态恢复、容器尺寸变化或滚动时键盘切换仍保持 0ms 瞬时落位', () => {
    const env = createDomEnv();
    const group = env.document.createElement('div');
    group.setAttribute('data-selection-group', '');
    group.box = { left: 0, top: 0, right: 300, bottom: 40, width: 300, height: 40 };
    const b1 = env.document.createElement('button');
    const b2 = env.document.createElement('button');
    b1.box = { left: 0, top: 0, right: 90, bottom: 36, width: 90, height: 36 };
    b2.box = { left: 100, top: 0, right: 190, bottom: 36, width: 90, height: 36 };
    b1.setAttribute('aria-pressed', 'true');
    b2.setAttribute('aria-pressed', 'false');
    group.append(b1, b2);
    env.document.body.append(group);

    env.runScript(uiMotionJs, 'src/ui-motion.js');
    const indicator = group.querySelector('.shared-selection');

    // 隐藏态恢复：previous 被清空 -> 0ms snap
    group.hidden = true;
    env.window.SuiraUI.syncSelections();
    assert.equal(indicator.hidden, true);
    group.hidden = false;
    env.document.dispatchEvent({ type: 'keydown', key: 'Tab' });
    b1.setAttribute('aria-pressed', 'false');
    b2.setAttribute('aria-pressed', 'true');
    env.notifyMutations([{ type: 'attributes', target: b2, attributeName: 'aria-pressed' }]);
    assert.equal(indicator.hidden, false);
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false, '从隐藏态恢复时必须 0ms 瞬时落位');
    assert.equal(indicator.classList.contains('selection-moving'), false);

    // 容器宽度变化（resize）同时切换 -> sameLayout 为 false -> 0ms snap
    group.box = { left: 0, top: 0, right: 420, bottom: 40, width: 420, height: 40 };
    b2.setAttribute('aria-pressed', 'false');
    b1.setAttribute('aria-pressed', 'true');
    env.notifyMutations([{ type: 'attributes', target: b1, attributeName: 'aria-pressed' }]);
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false, '容器 resize 时必须 0ms 落位');

    // 容器滚动位置变化 -> sameLayout 为 false -> 0ms snap
    group.scrollLeft = 24;
    b1.setAttribute('aria-pressed', 'false');
    b2.setAttribute('aria-pressed', 'true');
    env.notifyMutations([{ type: 'attributes', target: b2, attributeName: 'aria-pressed' }]);
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false, '容器 scroll 变化时必须 0ms 落位');
  });

  await test('切换滑块动效模式时旧过渡 transitioncancel / 滞后事件不误清当前新动效类', () => {
    const env = createDomEnv();
    const group = env.document.createElement('div');
    group.setAttribute('data-selection-group', '');
    group.box = { left: 0, top: 0, right: 360, bottom: 40, width: 360, height: 40 };
    const b1 = env.document.createElement('button');
    const b2 = env.document.createElement('button');
    const b3 = env.document.createElement('button');
    b1.box = { left: 0, top: 0, right: 90, bottom: 36, width: 90, height: 36 };
    b2.box = { left: 100, top: 0, right: 220, bottom: 36, width: 120, height: 36 };
    b3.box = { left: 230, top: 0, right: 350, bottom: 36, width: 120, height: 36 };
    b1.setAttribute('aria-pressed', 'true');
    b2.setAttribute('aria-pressed', 'false');
    b3.setAttribute('aria-pressed', 'false');
    group.append(b1, b2, b3);
    env.document.body.append(group);

    env.runScript(uiMotionJs, 'src/ui-motion.js');
    const indicator = group.querySelector('.shared-selection');

    // 1) 指针触发 .selection-moving 尚未结束时，立即键盘切到 b3 启用 .selection-kb-gliding
    env.document.dispatchEvent({ type: 'pointerdown' });
    b1.setAttribute('aria-pressed', 'false');
    b2.setAttribute('aria-pressed', 'true');
    env.notifyMutations([{ type: 'attributes', target: b2, attributeName: 'aria-pressed' }]);
    assert.equal(indicator.classList.contains('selection-moving'), true);
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false);

    env.document.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    b2.setAttribute('aria-pressed', 'false');
    b3.setAttribute('aria-pressed', 'true');
    b3.focusVisible = true;
    env.notifyMutations([{ type: 'attributes', target: b3, attributeName: 'aria-pressed' }]);
    assert.equal(indicator.classList.contains('selection-kb-gliding'), true);
    assert.equal(indicator.classList.contains('selection-moving'), false);

    // 紧接着派发旧过渡的 transitioncancel（含 transform / width / 省略 propertyName，及第 1 帧窗口内）
    indicator.dispatchEvent({ type: 'transitioncancel', target: indicator, propertyName: 'transform' });
    indicator.dispatchEvent({ type: 'transitioncancel', target: indicator, propertyName: 'width' });
    indicator.dispatchEvent({ type: 'transitioncancel', target: indicator });
    env.flushFrames(1);
    indicator.dispatchEvent({ type: 'transitioncancel', target: indicator, propertyName: 'transform' });
    assert.equal(indicator.classList.contains('selection-kb-gliding'), true, '旧指针过渡的 transitioncancel 绝不能误清 .selection-kb-gliding');
    assert.equal(indicator.classList.contains('selection-moving'), false);

    // 旧属性 width 的 transitionend 也不得提前清掉主属性 transform 的滑行类
    indicator.dispatchEvent({ type: 'transitionend', target: indicator, propertyName: 'width' });
    assert.equal(indicator.classList.contains('selection-kb-gliding'), true, '非主属性 width 的 transitionend 不得提前清理 .selection-kb-gliding');

    // 正常抵达终点（transform transitionend）后干净回收类名
    env.flushFrames(1);
    indicator.dispatchEvent({ type: 'transitionend', target: indicator, propertyName: 'transform' });
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false, '正常 transform transitionend 应清理 .selection-kb-gliding');
    assert.equal(indicator.classList.contains('selection-moving'), false);

    // 2) 反向：键盘触发 .selection-kb-gliding 尚未结束时，立即指针切到 b1 启用 .selection-moving
    env.document.dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
    b3.setAttribute('aria-pressed', 'false');
    b2.setAttribute('aria-pressed', 'true');
    b3.focusVisible = false;
    b2.focusVisible = true;
    env.notifyMutations([{ type: 'attributes', target: b2, attributeName: 'aria-pressed' }]);
    assert.equal(indicator.classList.contains('selection-kb-gliding'), true);

    env.document.dispatchEvent({ type: 'pointerdown' });
    b2.setAttribute('aria-pressed', 'false');
    b2.focusVisible = false;
    b1.setAttribute('aria-pressed', 'true');
    env.notifyMutations([{ type: 'attributes', target: b1, attributeName: 'aria-pressed' }]);
    assert.equal(indicator.classList.contains('selection-moving'), true);
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false);

    // 旧键盘过渡的 transitioncancel 不得误删刚启用的 .selection-moving
    indicator.dispatchEvent({ type: 'transitioncancel', target: indicator, propertyName: 'transform' });
    indicator.dispatchEvent({ type: 'transitioncancel', target: indicator });
    assert.equal(indicator.classList.contains('selection-moving'), true, '旧键盘过渡的 transitioncancel 绝不能误清 .selection-moving');
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false);

    // 正常 transitionend 后干净回收 .selection-moving
    env.flushFrames(2);
    indicator.dispatchEvent({ type: 'transitionend', target: indicator, propertyName: 'transform' });
    assert.equal(indicator.classList.contains('selection-moving'), false, '正常 transform transitionend 应清理 .selection-moving');

    // 3) 浏览器完整事件流：旧过渡已触发 transitionstart，新过渡接管前旧 transform transitionend 滞后抵达也不误清
    env.document.dispatchEvent({ type: 'pointerdown' });
    b1.setAttribute('aria-pressed', 'false');
    b2.setAttribute('aria-pressed', 'true');
    env.notifyMutations([{ type: 'attributes', target: b2, attributeName: 'aria-pressed' }]);
    indicator.dispatchEvent({ type: 'transitionstart', target: indicator, propertyName: 'transform' });

    env.document.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    b2.setAttribute('aria-pressed', 'false');
    b3.setAttribute('aria-pressed', 'true');
    b3.focusVisible = true;
    env.notifyMutations([{ type: 'attributes', target: b3, attributeName: 'aria-pressed' }]);
    // 旧过渡滞后的 transform transitionend 到达
    indicator.dispatchEvent({ type: 'transitionend', target: indicator, propertyName: 'transform' });
    assert.equal(indicator.classList.contains('selection-kb-gliding'), true, '旧代次滞后 transform transitionend 不得误清新一轮 .selection-kb-gliding');

    // 新代次落稳后，正常 transitionend（或显式 hideIndicator）可干净清理
    env.flushFrames(2);
    indicator.dispatchEvent({ type: 'transitionend', target: indicator, propertyName: 'transform' });
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false);

    // 4) 显式强制清理能力：隐藏/不可见时即使未落稳也必须立即清空动效类
    env.document.dispatchEvent({ type: 'pointerdown' });
    b3.setAttribute('aria-pressed', 'false');
    b3.focusVisible = false;
    b1.setAttribute('aria-pressed', 'true');
    env.notifyMutations([{ type: 'attributes', target: b1, attributeName: 'aria-pressed' }]);
    assert.equal(indicator.classList.contains('selection-moving'), true);
    group.hidden = true;
    env.window.SuiraUI.syncSelections();
    assert.equal(indicator.hidden, true);
    assert.equal(indicator.classList.contains('selection-moving'), false, 'hideIndicator 必须显式强制清理动效类');
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false);
  });

  await test('新动效 settled 之后迟到的旧 transitioncancel / transitionend 绝不误清，三重守卫与兜底定时器完整生效', () => {
    const env = createDomEnv();
    const group = env.document.createElement('div');
    group.setAttribute('data-selection-group', '');
    group.box = { left: 0, top: 0, right: 420, bottom: 40, width: 420, height: 40 };
    const b1 = env.document.createElement('button');
    const b2 = env.document.createElement('button');
    const b3 = env.document.createElement('button');
    const b4 = env.document.createElement('button');
    b1.box = { left: 0, top: 0, right: 90, bottom: 36, width: 90, height: 36 };
    b2.box = { left: 100, top: 0, right: 190, bottom: 36, width: 90, height: 36 };
    b3.box = { left: 200, top: 0, right: 290, bottom: 36, width: 90, height: 36 };
    b4.box = { left: 300, top: 0, right: 390, bottom: 36, width: 90, height: 36 };
    const buttons = [b1, b2, b3, b4];
    b1.setAttribute('aria-pressed', 'true');
    for (const b of buttons.slice(1)) b.setAttribute('aria-pressed', 'false');
    group.append(...buttons);
    env.document.body.append(group);

    env.runScript(uiMotionJs, 'src/ui-motion.js');
    const indicator = group.querySelector('.shared-selection');

    const switchTo = (targetBtn, mode) => {
      if (mode === 'keyboard') {
        env.document.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
      } else {
        env.document.dispatchEvent({ type: 'pointerdown' });
      }
      for (const b of buttons) {
        const active = b === targetBtn;
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
        b.focusVisible = active && mode === 'keyboard';
      }
      env.notifyMutations([{ type: 'attributes', target: targetBtn, attributeName: 'aria-pressed' }]);
    };

    // a) 指针(.selection-moving) -> 立即键盘(.selection-kb-gliding) -> 先双帧 flushFrames(2) 进入 settled === true
    //    -> 此时才派发旧过渡迟到的 transitioncancel -> .selection-kb-gliding 必须依然保留
    switchTo(b2, 'pointer');
    assert.equal(indicator.classList.contains('selection-moving'), true);
    switchTo(b3, 'keyboard');
    assert.equal(indicator.classList.contains('selection-kb-gliding'), true);
    assert.equal(indicator.classList.contains('selection-moving'), false);

    env.flushFrames(2);
    indicator.dispatchEvent({ type: 'transitioncancel', target: indicator, propertyName: 'transform' });
    assert.equal(indicator.classList.contains('selection-kb-gliding'), true, 'settled 后迟到的旧 transitioncancel 绝不能误清 .selection-kb-gliding');

    // 随后新动效自身 transitionend 到达，干净清除
    indicator.dispatchEvent({ type: 'transitionend', target: indicator, propertyName: 'transform' });
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false, '新动效自身 transitionend 应干净清除 .selection-kb-gliding');

    // 同场景：迟到旧事件消费后，新动效自身正常 transitioncancel 也能干净清除
    switchTo(b2, 'pointer');
    switchTo(b1, 'keyboard');
    env.flushFrames(2);
    indicator.dispatchEvent({ type: 'transitioncancel', target: indicator, propertyName: 'transform' });
    assert.equal(indicator.classList.contains('selection-kb-gliding'), true, '第 1 个迟到旧 transitioncancel 不得误清');
    indicator.dispatchEvent({ type: 'transitioncancel', target: indicator, propertyName: 'transform' });
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false, '新动效自身正常 transitioncancel 应干净清除');

    // b) 反向：键盘(.selection-kb-gliding) -> 立即指针(.selection-moving) -> flushFrames(2) 后旧事件迟到
    switchTo(b2, 'keyboard');
    assert.equal(indicator.classList.contains('selection-kb-gliding'), true);
    switchTo(b3, 'pointer');
    assert.equal(indicator.classList.contains('selection-moving'), true);
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false);

    env.flushFrames(2);
    indicator.dispatchEvent({ type: 'transitioncancel', target: indicator, propertyName: 'transform' });
    assert.equal(indicator.classList.contains('selection-moving'), true, '反向：settled 后迟到的旧键盘 transitioncancel 绝不能误清 .selection-moving');
    indicator.dispatchEvent({ type: 'transitionend', target: indicator, propertyName: 'transform' });
    assert.equal(indicator.classList.contains('selection-moving'), false, '反向：新指针动效自身 transitionend 应干净清除 .selection-moving');

    // c) 连续切换 3 次（A -> B -> C -> flushFrames(2) -> 连续到达 2 个旧 transitioncancel）时 C 类名存活，第 3 个终态事件干净清除
    switchTo(b1, 'pointer'); // A (第 1 次切换)
    assert.equal(indicator.classList.contains('selection-moving'), true);
    switchTo(b2, 'keyboard'); // B (第 2 次切换，supersededPending = 1)
    assert.equal(indicator.classList.contains('selection-kb-gliding'), true);
    switchTo(b4, 'pointer'); // C (第 3 次切换，supersededPending = 2)
    assert.equal(indicator.classList.contains('selection-moving'), true);
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false);

    env.flushFrames(2);
    indicator.dispatchEvent({ type: 'transitioncancel', target: indicator, propertyName: 'transform' });
    assert.equal(indicator.classList.contains('selection-moving'), true, '3 连切后第 1 个迟到旧 transitioncancel 不得误清 C');
    indicator.dispatchEvent({ type: 'transitioncancel', target: indicator, propertyName: 'transform' });
    assert.equal(indicator.classList.contains('selection-moving'), true, '3 连切后第 2 个迟到旧 transitioncancel 不得误清 C');
    indicator.dispatchEvent({ type: 'transitionend', target: indicator, propertyName: 'transform' });
    assert.equal(indicator.classList.contains('selection-moving'), false, '3 连切后第 3 个终态事件到达应干净清除 C');

    // d) settled 后滞后的旧 transitionend（早于最小合理时长）同样只消费债务，不误清新动效
    switchTo(b1, 'pointer');
    switchTo(b2, 'keyboard');
    env.flushFrames(2);
    indicator.dispatchEvent({ type: 'transitionend', target: indicator, propertyName: 'transform' });
    assert.equal(indicator.classList.contains('selection-kb-gliding'), true, 'settled 后早于合理完成时长的滞后旧 transitionend 不得误清');
    indicator.dispatchEvent({ type: 'transitionend', target: indicator, propertyName: 'transform' });
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false, '新动效自身 transitionend 到达后应干净清除');

    // e) 引擎真值 getAnimations() 与 transitionrun 在途计数守卫
    let mockRunning = true;
    indicator.getAnimations = () => (mockRunning
      ? [{ transitionProperty: 'transform', playState: 'running' }]
      : [{ transitionProperty: 'transform', playState: 'finished' }]);
    switchTo(b3, 'pointer');
    indicator.dispatchEvent({ type: 'transitionrun', target: indicator, propertyName: 'transform' });
    env.flushFrames(2);
    indicator.dispatchEvent({ type: 'transitioncancel', target: indicator, propertyName: 'transform' });
    assert.equal(indicator.classList.contains('selection-moving'), true, 'getAnimations() 显示 transform 仍在 running 时绝不能误清');
    mockRunning = false;
    indicator.dispatchEvent({ type: 'transitionend', target: indicator, propertyName: 'transform' });
    assert.equal(indicator.classList.contains('selection-moving'), false, '引擎过渡结束后应正常回收类名');
    delete indicator.getAnimations;

    // f) 代次专属兜底回收定时器：双帧 settled 后起算，丢事件不永久残留，且被新代次覆盖时旧定时器已取消
    switchTo(b1, 'pointer');
    assert.equal(indicator.classList.contains('selection-moving'), true);
    assert.equal(env.timers.size, 0, '双帧落稳前不应提前启动兜底定时器');
    env.flushFrames(2);
    const timerAfterPointer = [...env.timers.values()];
    assert.equal(timerAfterPointer.length, 1, '双帧落稳后应注册 1 个代次兜底定时器');
    assert.equal(timerAfterPointer[0].delay, 290, '弹簧滑行兜底定时器应为 210 + 80 = 290ms');

    switchTo(b2, 'keyboard');
    assert.equal(indicator.classList.contains('selection-kb-gliding'), true);
    assert.equal(env.timers.size, 0, '新代次覆盖时必须 clearTimeout 清理旧代次兜底定时器，且未 settled 前不提前启动新定时器');
    env.flushFrames(2);
    const timerAfterKb = [...env.timers.values()];
    assert.equal(timerAfterKb.length, 1, '新代次双帧落稳后应注册 1 个兜底定时器');
    assert.equal(timerAfterKb[0].delay, 190, '键盘滑行兜底定时器应为 110 + 80 = 190ms');

    // 模拟浏览器彻底吞掉事件 -> 兜底定时器触发干净回收，且不会影响后续切换
    env.flushTimers();
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false, '丢事件时兜底定时器必须干净回收类名');
    assert.equal(indicator.classList.contains('selection-moving'), false);
    assert.equal(env.timers.size, 0, '回收后不得残留定时器');
  });

  await test('回归用例 A：首帧阻塞 140ms 或 getAnimations 仍 running/pending 时，第 195ms 不提前摘除 .selection-kb-gliding，待第 250ms 动画结束干净回收', async () => {
    const env = createDomEnv();
    const group = env.document.createElement('div');
    group.setAttribute('data-selection-group', '');
    group.box = { left: 0, top: 0, right: 360, bottom: 40, width: 360, height: 40 };
    const b1 = env.document.createElement('button');
    const b2 = env.document.createElement('button');
    const b3 = env.document.createElement('button');
    b1.box = { left: 0, top: 0, right: 90, bottom: 36, width: 90, height: 36 };
    b2.box = { left: 100, top: 0, right: 190, bottom: 36, width: 90, height: 36 };
    b3.box = { left: 200, top: 0, right: 290, bottom: 36, width: 90, height: 36 };
    const buttons = [b1, b2, b3];
    b1.setAttribute('aria-pressed', 'true');
    b2.setAttribute('aria-pressed', 'false');
    b3.setAttribute('aria-pressed', 'false');
    group.append(...buttons);
    env.document.body.append(group);

    env.runScript(uiMotionJs, 'src/ui-motion.js');
    const indicator = group.querySelector('.shared-selection');

    const kbSwitchTo = (targetBtn) => {
      env.document.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
      for (const b of buttons) {
        const active = b === targetBtn;
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
        b.focusVisible = active;
      }
      env.notifyMutations([{ type: 'attributes', target: targetBtn, attributeName: 'aria-pressed' }]);
    };

    // 场景 A1：模拟首帧阻塞 140ms 后才跑完双帧并启动真实过渡，第 195ms 绝不提前摘除，第 250ms transitionend 干净回收
    let animState = 'running';
    indicator.getAnimations = () => [{ transitionProperty: 'transform', playState: animState }];

    const t0 = env.getNow();
    kbSwitchTo(b2);
    assert.equal(indicator.classList.contains('selection-kb-gliding'), true);
    assert.equal(env.timers.size, 0, 'update() 同步阶段不得过早启动 fallbackTimer');

    // 首帧阻塞 140ms 后才完成双帧落稳与真实过渡启动
    env.advanceTime(140);
    env.flushFrames(2);
    indicator.dispatchEvent({ type: 'transitionrun', target: indicator, propertyName: 'transform' });
    indicator.dispatchEvent({ type: 'transitionstart', target: indicator, propertyName: 'transform' });

    // update() 后第 195ms：真实过渡仍在运行（140ms -> 250ms）
    env.advanceTime(55);
    assert.equal(env.getNow() - t0, 195);
    assert.equal(indicator.classList.contains('selection-kb-gliding'), true, '第 195ms 过渡仍在进行，.selection-kb-gliding 绝不能被提前摘除');

    // 第 250ms：动画自然结束并派发 transitionend
    env.advanceTime(55);
    assert.equal(env.getNow() - t0, 250);
    animState = 'finished';
    indicator.dispatchEvent({ type: 'transitionend', target: indicator, propertyName: 'transform' });
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false, '第 250ms 动画结束时应干净回收 .selection-kb-gliding');
    assert.equal(env.timers.size, 0, '正常结束后应清理兜底定时器');

    // 场景 A2：即便双帧很早落稳使 fallbackTimer 在第 195ms 前到期，只要 getAnimations() 报告 pending/running，
    //          仍不得提前摘除，并优先等待 Animation.finished 在第 250ms 干净回收（即便 transitionend 丢失）
    let resolveFinished;
    const animObj = {
      transitionProperty: 'transform',
      playState: 'pending',
      finished: new Promise((resolve) => { resolveFinished = resolve; })
    };
    indicator.getAnimations = () => [animObj];

    const t1 = env.getNow();
    kbSwitchTo(b3);
    env.flushFrames(2); // 极早落稳，fallbackTimer 设在 t1 + 190ms
    assert.equal(env.timers.size, 1);

    // 推进到第 195ms（已跨过 190ms 兜底点）：playState 仍为 pending，必须保留类名并延后核验
    env.advanceTime(195);
    assert.equal(env.getNow() - t1, 195);
    assert.equal(indicator.classList.contains('selection-kb-gliding'), true, 'fallbackTimer 到期时若主属性为 pending 绝不提前清类');

    // 推进到第 230ms，转为 running，仍保留
    animObj.playState = 'running';
    env.advanceTime(35);
    assert.equal(indicator.classList.contains('selection-kb-gliding'), true, '主属性处于 running 时绝不提前清类');

    // 第 250ms：无 transitionend，仅通过 Animation.finished 与 playState: 'finished' 结束
    env.advanceTime(20);
    assert.equal(env.getNow() - t1, 250);
    animObj.playState = 'finished';
    resolveFinished();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false, 'Animation.finished 落定且无运行中动画时应干净回收');
    assert.equal(env.timers.size, 0, 'Animation.finished 回收后不得残留轮询定时器');

    // 场景 A3：无 Animation.finished Promise 时，依赖 80ms 轮询等待 playState 从 running 变为 finished 后干净回收
    let plainRunning = true;
    indicator.getAnimations = () => [{ transitionProperty: 'transform', playState: plainRunning ? 'running' : 'finished' }];
    kbSwitchTo(b1);
    env.flushFrames(2);
    env.advanceTime(195); // 跨越 190ms 兜底点，延后 80ms 至 270ms
    assert.equal(indicator.classList.contains('selection-kb-gliding'), true, '无 finished Promise 但仍 running 时必须延后轮询而不提前清类');
    plainRunning = false;
    env.advanceTime(80); // 触发下一次 80ms 轮询核验
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false, 'running 结束后下一次轮询应干净回收类名');
    assert.equal(env.timers.size, 0);

    // 场景 A4：无 getAnimations 时，inFlightTransitions 在途且距 transitionstart 未超 expectedMs + 120ms(230ms) 不提前回收，超时后兜底回收
    delete indicator.getAnimations;
    kbSwitchTo(b2);
    env.flushFrames(2);
    indicator.dispatchEvent({ type: 'transitionrun', target: indicator, propertyName: 'transform' });
    indicator.dispatchEvent({ type: 'transitionstart', target: indicator, propertyName: 'transform' });
    env.advanceTime(195); // 距 transitionstart 195ms < 230ms -> 延后 80ms
    assert.equal(indicator.classList.contains('selection-kb-gliding'), true, 'inFlightTransitions 在途且未超 expectedMs + 120ms 时不提前清类');
    env.advanceTime(80); // 275ms >= 230ms -> 兜底回收
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false, '超过 expectedMs + 120ms 仍丢失结束事件时应兜底回收');
    assert.equal(env.timers.size, 0);
  });

  await test('回归用例 B：双帧 settled 后引擎无运行中过渡且 transitionend 丢失时，兜底定时器干净回收类名不泄漏', () => {
    const env = createDomEnv();
    const group = env.document.createElement('div');
    group.setAttribute('data-selection-group', '');
    group.box = { left: 0, top: 0, right: 300, bottom: 40, width: 300, height: 40 };
    const b1 = env.document.createElement('button');
    const b2 = env.document.createElement('button');
    const b3 = env.document.createElement('button');
    b1.box = { left: 0, top: 0, right: 90, bottom: 36, width: 90, height: 36 };
    b2.box = { left: 100, top: 0, right: 190, bottom: 36, width: 90, height: 36 };
    b3.box = { left: 200, top: 0, right: 290, bottom: 36, width: 90, height: 36 };
    b1.setAttribute('aria-pressed', 'true');
    b2.setAttribute('aria-pressed', 'false');
    b3.setAttribute('aria-pressed', 'false');
    group.append(b1, b2, b3);
    env.document.body.append(group);

    env.runScript(uiMotionJs, 'src/ui-motion.js');
    const indicator = group.querySelector('.shared-selection');

    // 1) getAnimations() 返回空数组且不派发 transitionend
    indicator.getAnimations = () => [];
    env.document.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    b1.setAttribute('aria-pressed', 'false');
    b2.setAttribute('aria-pressed', 'true');
    b2.focusVisible = true;
    env.notifyMutations([{ type: 'attributes', target: b2, attributeName: 'aria-pressed' }]);
    assert.equal(indicator.classList.contains('selection-kb-gliding'), true);
    assert.equal(env.timers.size, 0, '双帧落稳前不应提前挂兜底定时器');

    env.flushFrames(2);
    assert.equal(env.timers.size, 1, '双帧落稳后应按 expectedMs + 80ms 启动兜底定时器');

    // 未到 190ms 前类名保留
    env.advanceTime(180);
    assert.equal(indicator.classList.contains('selection-kb-gliding'), true);

    // 到达 190ms 兜底时刻，引擎无运行中过渡且无 transitionend -> 干净回收
    env.advanceTime(15);
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false, '无运行中过渡且丢 transitionend 时兜底定时器必须回收 .selection-kb-gliding');
    assert.equal(env.timers.size, 0, '回收后不得残留定时器');

    // 2) getAnimations() 仅含已 finished 动画且不派发 transitionend -> 同样干净回收，且不阻塞下一轮切换
    indicator.getAnimations = () => [{ transitionProperty: 'transform', playState: 'finished' }];
    env.document.dispatchEvent({ type: 'pointerdown' });
    b2.setAttribute('aria-pressed', 'false');
    b2.focusVisible = false;
    b3.setAttribute('aria-pressed', 'true');
    env.notifyMutations([{ type: 'attributes', target: b3, attributeName: 'aria-pressed' }]);
    assert.equal(indicator.classList.contains('selection-moving'), true);
    env.flushFrames(2);
    env.advanceTime(289);
    assert.equal(indicator.classList.contains('selection-moving'), true);
    env.advanceTime(2); // 291ms >= 210 + 80
    assert.equal(indicator.classList.contains('selection-moving'), false, '弹簧过渡丢 transitionend 且引擎已 finished 时应兜底回收 .selection-moving');
    assert.equal(env.timers.size, 0, '回收后不得残留定时器');
  });

  /* ------------------------------------------------------------------ *
   * 3. 离散弹层退场编排 (SuiraUI.conceal / Actionable Toast)
   * ------------------------------------------------------------------ */

  console.log('\n== 3. 离散弹层退场编排与重开打断 ==');

  await test('SuiraUI.conceal 立即生效 hidden/inert，85ms 后清理，重开立即打断且不触发旧 onDone', () => {
    const env = createDomEnv();
    env.runScript(uiMotionJs, 'src/ui-motion.js');
    const menu = env.document.createElement('div');
    menu.hidden = false;
    env.document.body.append(menu);

    let doneCount = 0;
    const started = env.window.SuiraUI.conceal(menu, { duration: 85, onDone: () => { doneCount += 1; } });
    assert.equal(started, true);
    assert.equal(menu.hidden, true, '业务 hidden 状态必须同步立即生效');
    assert.equal(menu.inert, true, '退场期间元素应设为 inert');
    assert.equal(menu.classList.contains('is-concealing'), true, '退场期间应挂 .is-concealing');
    assert.equal(menu.style.getPropertyValue('--dur-conceal'), '85ms');
    assert.equal(doneCount, 0);

    // 正常播完退场
    env.flushTimers();
    assert.equal(menu.classList.contains('is-concealing'), false, '播完后应清理 .is-concealing');
    assert.equal(menu.inert, false, '播完后应还原 inert');
    assert.equal(doneCount, 1, '播完后应回调 onDone');

    // 重开打断：尚未播完即重新打开（通过将 hidden 设为 false 触发 MutationObserver）
    menu.hidden = false;
    let interruptedDone = 0;
    env.window.SuiraUI.conceal(menu, { duration: 85, onDone: () => { interruptedDone += 1; } });
    assert.equal(menu.classList.contains('is-concealing'), true);
    menu.hidden = false;
    env.notifyMutations([{ type: 'attributes', target: menu, attributeName: 'hidden' }]);
    assert.equal(menu.classList.contains('is-concealing'), false, '重开应立刻取消退场类');
    assert.equal(menu.inert, false, '重开应立刻恢复交互态');
    env.flushTimers();
    assert.equal(interruptedDone, 0, '被打断的退场绝不能再执行旧 onDone');
  });

  await test('Actionable Toast 退场接入 conceal 且快速重开不清空新消息', () => {
    const env = createDomEnv();
    env.runScript(uiMotionJs, 'src/ui-motion.js');
    env.runScript(iconsJs, 'src/icons.js');
    env.runScript(actionToastJs, 'src/components/action-toast.js');
    const host = env.document.createElement('div');
    host.hidden = true;
    env.document.body.append(host);

    const ctrl = env.window.SuiraActionToast.mount(host);
    ctrl.show({ title: '第一条通知' });
    assert.equal(host.hidden, false);
    assert.equal(host.children.length, 1);

    // 关闭时业务 hidden 立即 true，DOM 保留用于 85ms 退场
    ctrl.hide(false);
    assert.equal(host.hidden, true);
    assert.equal(host.classList.contains('is-concealing'), true);
    assert.equal(host.children.length, 1, '退场期间应保留卡片内容避免白帧闪烁');

    // 退场未播完立刻弹出第二条通知 -> 取消旧退场且刷新后仍保留新卡片
    ctrl.show({ title: '第二条通知' });
    assert.equal(host.hidden, false);
    assert.equal(host.classList.contains('is-concealing'), false);
    env.flushTimers();
    // 注意：flushTimers 会触发第二条的自动过期 timer，这里只校验未在 show 时被旧 onDone 清空
    ctrl.show({ title: '第三条通知' });
    assert.equal(host.hidden, false);
    assert.equal(host.children.length, 1);
  });

  /* ------------------------------------------------------------------ *
   * 4. 跨窗口投递微反馈 & 列表 View Transitions
   * ------------------------------------------------------------------ */

  console.log('\n== 4. 跨窗口投递脉冲与列表 View Transitions ==');

  await test('SuiraUI.deliverPulse 触发向上投递微反馈并在结束后清理', () => {
    const env = createDomEnv();
    env.runScript(uiMotionJs, 'src/ui-motion.js');
    const btn = env.document.createElement('button');
    env.document.body.append(btn);

    assert.equal(env.window.SuiraUI.deliverPulse(btn, { direction: 'up' }), true);
    assert.equal(btn.classList.contains('is-delivering'), true);
    assert.equal(btn.dataset.deliverDir, 'up');

    env.flushTimers();
    assert.equal(btn.classList.contains('is-delivering'), false);
    assert.equal('deliverDir' in btn.dataset, false);
  });

  await test('SuiraUI.runListTransition 严格限制 maxItems=14、唯一安全命名并支持键鼠立即打断', async () => {
    const env = createDomEnv();
    env.runScript(uiMotionJs, 'src/ui-motion.js');
    const list = env.document.createElement('div');
    list.box = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    for (let i = 0; i < 20; i += 1) {
      const card = env.document.createElement('article');
      card.className = 'bar-card';
      card.setAttribute('data-id', `C:\\测试 目录\\卡片 (${i}).png`);
      list.append(card);
    }
    env.document.body.append(list);

    let mutated = false;
    const vt = env.window.SuiraUI.runListTransition(list, () => {
      mutated = true;
      list.children[0].remove();
    }, { itemSelector: '.bar-card', idAttr: 'data-id', maxItems: 14 });

    assert.ok(vt, '支持 startViewTransition 时应返回 transition 对象');
    assert.equal(mutated, true);
    assert.equal(vt.snapshotBefore.length, 14, '切换前仅对前 14 项赋 view-transition-name');
    assert.equal(vt.snapshotAfter.length, 14, '切换后仅对前 14 项赋 view-transition-name');
    assert.equal(new Set(vt.snapshotBefore.map((x) => x.name)).size, 14, 'view-transition-name 必须全局唯一');
    for (const item of vt.snapshotBefore) {
      assert.match(item.name, /^[a-zA-Z][a-zA-Z0-9_-]*$/, 'view-transition-name 必须是合法 CSS custom-ident');
    }

    // 期间发生新的键盘输入 -> 立刻 skipTransition() 并清理所有内联 view-transition-name
    env.document.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    assert.equal(vt.skipped, true, '新键鼠输入必须立即 skipTransition()');
    await vt.finished;
    const remaining = list.querySelectorAll('.bar-card').filter((c) => c.style.viewTransitionName);
    assert.equal(remaining.length, 0, '结束后必须彻底清理所有 view-transition-name');
  });

  /* ------------------------------------------------------------------ *
   * 5. 浮引岛磁吸接住 / 拖拽预唤醒张力 / 错峰浮现 / 列表重排
   * ------------------------------------------------------------------ */

  console.log('\n== 5. 浮引岛磁吸脉冲、拖拽张力与列表重排 ==');

  await test('浮引岛 island:state 新增条目触发 is-catching + is-count-bump，首帧加载不误触发', async () => {
    const env = createDomEnv();
    // 构造浮引岛核心 DOM
    const root = env.document.createElement('main'); root.id = 'island'; root.className = 'island';
    const beacon = env.document.createElement('div'); beacon.id = 'island-beacon';
    const halo = env.document.createElement('div'); halo.id = 'island-catch-halo';
    const rail = env.document.createElement('button'); rail.id = 'rail';
    const railCount = env.document.createElement('span'); railCount.id = 'rail-count';
    const railPolicy = env.document.createElement('span'); railPolicy.id = 'rail-policy';
    rail.append(railCount, railPolicy);
    const sheet = env.document.createElement('section'); sheet.id = 'sheet'; sheet.hidden = true;
    const wrap = env.document.createElement('div'); wrap.className = 'shelf-wrap';
    const shelf = env.document.createElement('div'); shelf.id = 'shelf';
    const empty = env.document.createElement('div'); empty.id = 'empty';
    const emptyTitle = env.document.createElement('b'); emptyTitle.id = 'empty-title';
    const emptyHint = env.document.createElement('p'); emptyHint.id = 'empty-hint';
    const retry = env.document.createElement('button'); retry.id = 'retry';
    empty.append(emptyTitle, emptyHint, retry);
    wrap.append(shelf, empty);
    const footCount = env.document.createElement('span'); footCount.id = 'foot-count';
    const clearBtn = env.document.createElement('button'); clearBtn.id = 'clear';
    const undoBtn = env.document.createElement('button'); undoBtn.id = 'undo';
    const toastEl = env.document.createElement('div'); toastEl.id = 'toast';
    sheet.append(wrap, footCount, clearBtn, undoBtn);
    root.append(beacon, halo, rail, sheet, toastEl);
    env.document.body.append(root);

    let onStateCb = null;
    const initialItems = [
      { id: 'i-1', name: 'a.png', path: 'C:/a.png', kind: 'image', addedAt: 1 },
      { id: 'i-2', name: 'b.pdf', path: 'C:/b.pdf', kind: 'document', addedAt: 2 }
    ];
    let currentItems = [...initialItems];
    env.window.suira = {
      island: {
        getState: async () => ({ items: currentItems, policy: 'copy', mode: 'sheet', maxItems: 24 }),
        setMode: async (m) => ({ ok: true, mode: m }),
        ping: () => {},
        addPaths: async (paths) => {
          currentItems = [{ id: 'i-drop', name: 'drop.txt', path: paths[0], kind: 'file', addedAt: 4 }, ...currentItems];
          const payload = { items: currentItems, policy: 'copy', mode: 'sheet', maxItems: 24 };
          if (onStateCb) onStateCb(payload);
          return payload;
        },
        pathForFile: (f) => 'C:/dropped/' + f.name,
        onState: (cb) => { onStateCb = cb; return () => {}; },
        onMode: () => () => {}
      }
    };

    env.runScript(uiMotionJs, 'src/ui-motion.js');
    env.runScript(iconsJs, 'src/icons.js');
    env.runScript(islandJs, 'src/island.js');
    await new Promise((resolve) => setTimeout(resolve, 0));

    // 首帧加载不触发 is-catching
    assert.equal(root.classList.contains('is-catching'), false, '首次加载不应误触发 is-catching');
    const cards0 = shelf.querySelectorAll('.file-card');
    assert.equal(cards0.length, 2);
    assert.equal(cards0[0].style.getPropertyValue('--item-idx'), '0');
    assert.equal(cards0[1].style.getPropertyValue('--item-idx'), '1');

    // 主进程广播新增条目 -> 触发 is-catching + is-count-bump + 列表 View Transition
    currentItems = [
      { id: 'i-3', name: 'new.png', path: 'C:/new.png', kind: 'image', addedAt: 3 },
      ...currentItems
    ];
    const vtBefore = env.viewTransitions.length;
    onStateCb({ items: currentItems, policy: 'copy', mode: 'sheet', maxItems: 24 });
    assert.equal(root.classList.contains('is-catching'), true, '条目增加时应触发 is-catching');
    assert.equal(footCount.classList.contains('is-count-bump'), true, '计数应触发 is-count-bump');
    assert.equal(railCount.classList.contains('is-count-bump'), true);
    assert.ok(env.viewTransitions.length > vtBefore, '浮引岛条目变化应走 runListTransition');

    // 260ms 后自动清理
    env.flushTimers();
    assert.equal(root.classList.contains('is-catching'), false);
    assert.equal(footCount.classList.contains('is-count-bump'), false);

    // 拖拽进入 -> 开启 is-drag-magnet；松手落入 -> 撤销 is-drag-magnet 并无缝衔接 is-catching
    const dt = { types: ['Files'], files: [{ name: 'drop.txt' }] };
    root.dispatchEvent({ type: 'dragenter', dataTransfer: dt });
    assert.equal(root.classList.contains('is-drag-magnet'), true, 'dragenter 应赋予 is-drag-magnet 预唤醒张力态');
    assert.equal(root.classList.contains('is-drop'), true);

    root.dispatchEvent({ type: 'drop', dataTransfer: dt });
    assert.equal(root.classList.contains('is-drag-magnet'), false, 'drop 瞬间应释放 is-drag-magnet');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(root.classList.contains('is-catching'), true, 'drop 落入后应衔接 is-catching 弹性接住');
  });

  /* ------------------------------------------------------------------ *
   * 6. prefers-reduced-motion: reduce 全面归零
   * ------------------------------------------------------------------ */

  console.log('\n== 6. prefers-reduced-motion 全面归零 ==');

  await test('prefers-reduced-motion: reduce 下所有动效均 0ms 归零且不启动补播', async () => {
    const env = createDomEnv({ reducedMotion: true });
    const group = env.document.createElement('div');
    group.setAttribute('data-selection-group', '');
    group.box = { left: 0, top: 0, right: 300, bottom: 40, width: 300, height: 40 };
    const b1 = env.document.createElement('button');
    const b2 = env.document.createElement('button');
    b1.box = { left: 0, top: 0, right: 90, bottom: 36, width: 90, height: 36 };
    b2.box = { left: 100, top: 0, right: 190, bottom: 36, width: 90, height: 36 };
    b1.setAttribute('aria-pressed', 'true');
    group.append(b1, b2);
    env.document.body.append(group);

    // 浮引岛元素
    const root = env.document.createElement('main'); root.id = 'island';
    const rail = env.document.createElement('button'); rail.id = 'rail';
    const railCount = env.document.createElement('span'); railCount.id = 'rail-count';
    const railPolicy = env.document.createElement('span'); railPolicy.id = 'rail-policy';
    rail.append(railCount, railPolicy);
    const sheet = env.document.createElement('section'); sheet.id = 'sheet';
    const wrap = env.document.createElement('div');
    const shelf = env.document.createElement('div'); shelf.id = 'shelf';
    const empty = env.document.createElement('div'); empty.id = 'empty';
    const emptyTitle = env.document.createElement('b'); emptyTitle.id = 'empty-title';
    const emptyHint = env.document.createElement('p'); emptyHint.id = 'empty-hint';
    const retry = env.document.createElement('button'); retry.id = 'retry';
    empty.append(emptyTitle, emptyHint, retry);
    wrap.append(shelf, empty);
    const footCount = env.document.createElement('span'); footCount.id = 'foot-count';
    const clearBtn = env.document.createElement('button'); clearBtn.id = 'clear';
    const undoBtn = env.document.createElement('button'); undoBtn.id = 'undo';
    const toastEl = env.document.createElement('div'); toastEl.id = 'toast';
    sheet.append(wrap, footCount, clearBtn, undoBtn);
    root.append(rail, sheet, toastEl);
    env.document.body.append(root);

    let onStateCb = null;
    env.window.suira = {
      island: {
        getState: async () => ({ items: [{ id: 'r1', name: 'a.txt', path: 'C:/a.txt', kind: 'file', addedAt: 1 }], policy: 'copy', mode: 'sheet', maxItems: 24 }),
        setMode: async (m) => ({ ok: true, mode: m }),
        ping: () => {},
        onState: (cb) => { onStateCb = cb; return () => {}; },
        onMode: () => () => {}
      }
    };

    env.runScript(uiMotionJs, 'src/ui-motion.js');
    env.runScript(iconsJs, 'src/icons.js');
    env.runScript(islandJs, 'src/island.js');
    await new Promise((resolve) => setTimeout(resolve, 0));

    // 1) 共享滑块不加 selection-kb-gliding / selection-moving
    const indicator = group.querySelector('.shared-selection');
    env.document.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    b1.setAttribute('aria-pressed', 'false');
    b2.setAttribute('aria-pressed', 'true');
    env.notifyMutations([{ type: 'attributes', target: b2, attributeName: 'aria-pressed' }]);
    assert.equal(indicator.classList.contains('selection-kb-gliding'), false);
    assert.equal(indicator.classList.contains('selection-moving'), false);

    // 2) conceal 0ms 立即隐藏并同步回调 onDone
    const popup = env.document.createElement('div');
    popup.hidden = false;
    env.document.body.append(popup);
    let doneSync = false;
    assert.equal(env.window.SuiraUI.conceal(popup, { duration: 85, onDone: () => { doneSync = true; } }), false);
    assert.equal(popup.hidden, true);
    assert.equal(popup.classList.contains('is-concealing'), false);
    assert.equal(doneSync, true);

    // 3) deliverPulse 不加 is-delivering
    assert.equal(env.window.SuiraUI.deliverPulse(b1), false);
    assert.equal(b1.classList.contains('is-delivering'), false);

    // 4) runListTransition 直接执行 mutateFn，不触发 startViewTransition
    let ran = false;
    assert.equal(env.window.SuiraUI.runListTransition(shelf, () => { ran = true; }, { itemSelector: '.file-card' }), null);
    assert.equal(ran, true);
    assert.equal(env.viewTransitions.length, 0);

    // 5) 浮引岛拖拽与接住均不启用 is-drag-magnet / is-catching / is-count-bump
    const dt = { types: ['Files'], files: [{ name: 'x.txt' }] };
    root.dispatchEvent({ type: 'dragenter', dataTransfer: dt });
    assert.equal(root.classList.contains('is-drag-magnet'), false);
    onStateCb({
      items: [
        { id: 'r1', name: 'a.txt', path: 'C:/a.txt', kind: 'file', addedAt: 1 },
        { id: 'r2', name: 'b.txt', path: 'C:/b.txt', kind: 'file', addedAt: 2 }
      ],
      policy: 'copy',
      mode: 'sheet',
      maxItems: 24
    });
    assert.equal(root.classList.contains('is-catching'), false);
    assert.equal(footCount.classList.contains('is-count-bump'), false);
  });

  console.log(`\n========== ${pass} 通过 / ${fail} 失败 ==========`);
  process.exit(fail ? 1 : 0);
}

runAll().catch((error) => {
  console.error(error);
  process.exit(1);
});
