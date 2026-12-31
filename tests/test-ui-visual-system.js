'use strict';

/**
 * Contract & behavioral tests for the unified UI Visual System refactor:
 * 1. Two-Tier Surface Rule tokens (Transient Acrylic Float Layer + Immersive Paper Layer)
 * 2. Tool-art semi-matte glare reduction (~25% bloom/rim/glow attenuation)
 * 3. Mini Screen Studio recorder overhaul (frameless chrome, glass-select, pill switches, ranges)
 * 4. Unified MiSans VF font strategy across all windows
 * 5. Mandatory UI Primitives layer (ui-primitives.css + window.SuiraPrimitives)
 */

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const tokenLint = require('../tools/token-lint');
const themeTool = require('../tools/theme-css');
const { connect } = require('../tools/runtime-client');
const Primitives = require('../src/components/ui-primitives');
const StudioCam = require('../src/components/studio-camera');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  FAIL  ${name} -> ${error.message}`);
  }
}

function parseColorRgb(str) {
  const s = String(str || '').trim();
  const hex = s.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
  }
  const rgb = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
  if (rgb) {
    return { r: Number(rgb[1]), g: Number(rgb[2]), b: Number(rgb[3]), a: rgb[4] === undefined ? 1 : Number(rgb[4]) };
  }
  throw new Error(`Unsupported color format: ${s}`);
}

function relativeLuminance({ r, g, b }) {
  const lin = (c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(c1, c2) {
  const l1 = relativeLuminance(typeof c1 === 'string' ? parseColorRgb(c1) : c1);
  const l2 = relativeLuminance(typeof c2 === 'string' ? parseColorRgb(c2) : c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function createMockDoc() {
  class MockClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
    _syncFromString(str) {
      this._set = new Set(String(str || '').trim().split(/\s+/).filter(Boolean));
    }
    add(...names) {
      for (const n of names) if (n) this._set.add(n);
    }
    remove(...names) {
      for (const n of names) this._set.delete(n);
    }
    toggle(name, force) {
      if (force === undefined) {
        if (this._set.has(name)) { this._set.delete(name); return false; }
        this._set.add(name); return true;
      }
      if (force) this._set.add(name);
      else this._set.delete(name);
      return Boolean(force);
    }
    contains(name) {
      return this._set.has(name);
    }
    toString() {
      return [...this._set].join(' ');
    }
  }

  class MockElement {
    constructor(tagName, ownerDocument) {
      this.tagName = tagName.toUpperCase();
      this.ownerDocument = ownerDocument;
      this.children = [];
      this.parentElement = null;
      this.attributes = new Map();
      this.dataset = {};
      this.listeners = new Map();
      this.classList = new MockClassList(this);
      this._textContent = '';
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.value = '';
      this.min = '';
      this.max = '';
      this.step = '';
      this.type = '';
      this.id = '';
      this.name = '';
      this.tabIndex = 0;
      this.focused = false;
      this._styleProps = new Map();
      this.style = {
        setProperty: (k, v) => this._styleProps.set(k, String(v)),
        getPropertyValue: (k) => this._styleProps.get(k) || ''
      };
    }
    get className() { return this.classList.toString(); }
    set className(v) { this.classList._syncFromString(v); }
    get textContent() { return this._textContent; }
    set textContent(v) { this._textContent = String(v); }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    removeAttribute(k) { this.attributes.delete(k); }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        n.parentElement = this;
        this.children.push(n);
      }
    }
    after(node) {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      node.parentElement = this.parentElement;
      this.parentElement.children.splice(idx + 1, 0, node);
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (sel === 'label' && cur.tagName === 'LABEL') return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelector(sel) {
      const cls = sel.startsWith('.') ? sel.slice(1) : null;
      for (const child of this.children) {
        if (cls && child.classList.contains(cls)) return child;
        const found = child.querySelector(sel);
        if (found) return found;
      }
      return null;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(ev) {
      const set = this.listeners.get(ev.type);
      if (set) for (const fn of set) fn(ev);
    }
    focus() {
      this.focused = true;
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
    }
  }

  return {
    activeElement: null,
    createElement(tag) { return new MockElement(tag, this); }
  };
}

(async () => {
console.log('\n== 1. Two-Tier Surface Rule 材质层级令牌 ==');
await test('theme.css 在浅色与深色模式下完整声明两层物理表面令牌，且生成色阶一致', () => {
  const theme = read('src/theme.css');
  assert.ok(themeTool.isCurrent(theme), 'Generated theme scales must match palette foundations');

  const darkIdx = theme.indexOf('@media (prefers-color-scheme: dark)');
  assert.ok(darkIdx > 0, 'theme.css must contain dark mode block');
  const lightSection = theme.slice(0, darkIdx);
  const darkSection = theme.slice(darkIdx);

  const floatTokens = [
    '--tier-float-bg:',
    '--tier-float-card:',
    '--tier-float-edge:',
    '--tier-float-control:',
    '--tier-float-shadow:'
  ];
  const paperTokens = [
    '--tier-paper-canvas:',
    '--tier-paper-sheet:',
    '--tier-paper-elevated:',
    '--tier-paper-sunk:',
    '--tier-paper-border:',
    '--tier-paper-card-shadow:',
    '--tier-paper-control-shadow:'
  ];

  for (const tok of [...floatTokens, ...paperTokens]) {
    assert.ok(lightSection.includes(tok), `light mode missing ${tok}`);
    assert.ok(darkSection.includes(tok), `dark mode missing ${tok}`);
  }
});

await test('浮层界面统一接入 --tier-float-*，纸面工作台/速记/工具窗统一接入 --tier-paper-*', () => {
  for (const file of [
    'src/quickpanel.css',
    'src/clipboardbar.css',
    'src/island.css',
    'src/action-toast.css',
    'src/voice-input.css',
    'src/recorder.css'
  ]) {
    const css = read(file);
    assert.ok(css.includes('--tier-float-'), `${file} must consume --tier-float-* tokens`);
  }
  for (const file of [
    'src/workbench-surface.css',
    'src/workspace-mist.css',
    'src/notes.css',
    'src/utility-surface.css'
  ]) {
    const css = read(file);
    assert.ok(css.includes('--tier-paper-'), `${file} must consume --tier-paper-* tokens`);
  }
  assert.equal(tokenLint.lint().length, 0, 'Zero hardcoded color literals outside theme.css / tool-art.css');
});

console.log('\n== 2. tool-art 降眩光半哑光矿物玻璃校准 ==');
await test('tool-art.css 与 tool-art.js 压低顶部泛白高光、边缘亮度和环境光晕约 25%', () => {
  const artCss = read('src/tool-art.css');
  const artJs = read('src/tool-art.js');

  const parseAlpha = (pattern, label) => {
    const m = artCss.match(pattern);
    assert.ok(m, `missing ${label} in tool-art.css`);
    return Number(m[1]);
  };

  assert.ok(parseAlpha(/\.art-ink-52\s*\{[^}]*rgba\(255,\s*255,\s*255,\s*([\d.]+)\)/, '.art-ink-52') <= 0.42);
  assert.ok(parseAlpha(/\.art-rim-faint\s*\{[^}]*rgba\(255,\s*255,\s*255,\s*([\d.]+)\)/, '.art-rim-faint') <= 0.28);
  assert.ok(parseAlpha(/\.art-rim-soft\s*\{[^}]*rgba\(255,\s*255,\s*255,\s*([\d.]+)\)/, '.art-rim-soft') <= 0.40);
  assert.ok(parseAlpha(/\.art-rim-mid\s*\{[^}]*rgba\(255,\s*255,\s*255,\s*([\d.]+)\)/, '.art-rim-mid') <= 0.48);
  assert.ok(parseAlpha(/\.art-rim-hi\s*\{[^}]*rgba\(255,\s*255,\s*255,\s*([\d.]+)\)/, '.art-rim-hi') <= 0.58);

  const lightGlowBlue = parseAlpha(/\.suira-art\.family-blue[\s\S]*?--art-glow:\s*rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)/, 'light blue glow');
  assert.ok(lightGlowBlue <= 0.20, `expected light glow <= 0.20, got ${lightGlowBlue}`);

  const darkGlowBlue = parseAlpha(/:root\[data-resolved-theme="dark"\]\s*\.suira-art\.family-blue\s*\{\s*--art-glow:\s*rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)/, 'dark blue glow');
  assert.ok(darkGlowBlue <= 0.30, `expected dark glow <= 0.30, got ${darkGlowBlue}`);

  const bloomStop = artJs.match(/art-stop-bloom"\s+stop-opacity="([\d.]+)"/);
  assert.ok(bloomStop && Number(bloomStop[1]) <= 0.50, 'SVG bloom stop-opacity must be attenuated <= 0.50');
  const rimStop = artJs.match(/id="sa-rm-[^"]+"[\s\S]*?art-stop-hi"\s+stop-opacity="([\d.]+)"/);
  assert.ok(rimStop && Number(rimStop[1]) <= 0.58, 'SVG rim stop-opacity must be attenuated <= 0.58');
});

console.log('\n== 3. Mini Screen Studio 录屏全面重塑 ==');
await test('recorder.html 接入 glass-select、ui-primitives、无边框顶栏与胶囊开关，且 CSP 零拦截', () => {
  const html = read('src/recorder.html');
  const css = read('src/recorder.css');
  const js = read('src/recorder.js');
  const ipc = read('lib/recorder-ipc.js');
  const winIpc = read('lib/window-ipc.js');

  assert.ok(html.includes("style-src 'self' 'unsafe-inline'"), 'recorder.html CSP must allow inline positioning for glass-select');
  assert.ok(html.includes("font-src 'self'"), 'recorder.html CSP must explicitly allow local MiSans VF font');
  for (const asset of [
    'href="glass-select.css"',
    'href="ui-primitives.css"',
    'href="tool-art.css"',
    'src="icons.js"',
    'src="glass-select.js"',
    'src="vendor/suira-components.js"'
  ]) {
    assert.ok(html.includes(asset), `recorder.html missing ${asset}`);
  }

  // Top bar & window controls
  for (const id of ['rec-win-min', 'rec-win-close', 'rec-live-dot', 'rec-timer', 'rec-status']) {
    assert.ok(html.includes(`id="${id}"`), `recorder.html missing #${id}`);
  }
  assert.ok(css.includes('-webkit-app-region: drag') && css.includes('-webkit-app-region: no-drag'));
  assert.ok(ipc.includes('frame: false') && ipc.includes('roundedCorners: true'));
  assert.ok(/grant\(\[[^\]]*'recorder'[^\]]*\],\s*'window:minimize/.test(winIpc), 'window-ipc must grant minimize/close to recorder');

  // All 6 selects + refresh hook
  for (const id of ['rec-source', 'rec-bg-preset', 'rec-zoom-level', 'rec-format', 'rec-review-bg', 'rec-review-format']) {
    assert.ok(html.includes(`<select id="${id}"`), `recorder.html missing select #${id}`);
  }
  assert.ok(js.includes('window.SuiraGlassSelect?.refresh'), 'recorder.js must refresh SuiraGlassSelect after dynamic option updates');

  // All 4 checkboxes preserved with Pill Switch wrapper
  for (const id of ['rec-beautify', 'rec-cursor-zoom', 'rec-key-hud', 'rec-cursor-ripple']) {
    assert.ok(
      new RegExp(`<label class="[^"]*suira-switch[^"]*">[\\s\\S]*?<input type="checkbox" id="${id}"`).test(html),
      `#${id} must remain a real checkbox wrapped in .suira-switch`
    );
  }
  // Ranges use .suira-range
  for (const id of ['rec-trim-start', 'rec-trim-end', 'rec-review-radius']) {
    assert.ok(html.includes(`id="${id}" class="suira-range"`), `#${id} must use .suira-range`);
  }
  assert.ok(js.includes('window.SuiraPrimitives?.bindRange'));
  assert.ok(js.includes('window.suira?.window?.close'));
});

console.log('\n== 4. 全站统一 MiSans VF 字体策略 ==');
await test('消除非主窗口回落系统字体策略，product-screenshots 同步更新全窗口断言', () => {
  const theme = read('src/theme.css');
  const utilCss = read('src/utility-surface.css');
  const shots = read('tools/product-screenshots.js');

  assert.ok(!theme.includes(':root:not(.workbench)'), 'theme.css must not downgrade non-workbench windows to system font');
  assert.match(theme, /--font-ui:\s*"MiSans VF"/, '--font-ui must prioritize MiSans VF');
  assert.ok(utilCss.includes('MiSans VF') && utilCss.includes('tabular-nums'));
  assert.ok(shots.includes("assert.equal(facts.fontLoaded,true,"), 'product-screenshots.js must assert MiSans VF loaded across all windows');
  assert.ok(!shots.includes('MiSans on main workbench only'), 'stale fontPolicy string must be updated');
});

console.log('\n== 5. 标准 UI 原子原语层（UI Primitives） ==');
await test('6 个核心窗口全部引入 ui-primitives.css，且定义 6px 极细滚动条与全部原子样式类', () => {
  for (const htmlFile of [
    'src/index.html',
    'src/quickpanel.html',
    'src/clipboardbar.html',
    'src/notes.html',
    'src/text-tools.html',
    'src/recorder.html'
  ]) {
    assert.ok(read(htmlFile).includes('href="ui-primitives.css"'), `${htmlFile} must include ui-primitives.css`);
  }
  const primCss = read('src/ui-primitives.css');
  assert.ok(primCss.includes('@layer components {'));
  assert.ok(primCss.includes('width: 6px;') && primCss.includes('height: 6px;'), 'must define 6px modern scrollbar');
  for (const cls of ['.suira-switch', '.suira-segmented', '.suira-empty', '.suira-range']) {
    assert.ok(primCss.includes(cls), `ui-primitives.css missing ${cls}`);
  }
});

await test('SuiraPrimitives 组件构建器（Switch / Segmented / EmptyState / Range）行为与无障碍属性正确', () => {
  const doc = createMockDoc();

  // 1. Pill Switch
  const events = [];
  const sw = Primitives.createSwitch({
    doc,
    id: 'demo-sw',
    label: '圆角套壳',
    variant: 'chip',
    checked: true,
    onChange: (val) => events.push(val)
  });
  assert.equal(sw.root.classList.contains('suira-switch'), true);
  assert.equal(sw.root.classList.contains('is-chip'), true);
  assert.equal(sw.root.classList.contains('is-checked'), true);
  assert.equal(sw.input.id, 'demo-sw');
  assert.equal(sw.isChecked(), true);
  sw.setChecked(false, { emit: true });
  assert.equal(sw.isChecked(), false);
  assert.equal(sw.root.classList.contains('is-checked'), false);
  assert.deepEqual(events, [false]);
  sw.setDisabled(true);
  assert.equal(sw.root.classList.contains('is-disabled'), true);

  // 2. enhanceSwitch preserves existing checkbox node
  const rawLabel = doc.createElement('label');
  const rawCb = doc.createElement('input');
  rawCb.type = 'checkbox';
  rawCb.checked = true;
  rawLabel.append(rawCb);
  const enhanced = Primitives.enhanceSwitch(rawCb, { doc, variant: 'chip' });
  assert.equal(enhanced.input, rawCb);
  assert.equal(rawLabel.classList.contains('suira-switch'), true);
  assert.equal(rawLabel.classList.contains('is-checked'), true);
  assert.ok(rawLabel.querySelector('.suira-switch-track'));

  // 3. Segmented control click & keyboard navigation
  const segChanges = [];
  const seg = Primitives.createSegmented({
    doc,
    ariaLabel: '格式',
    value: 'webm',
    options: [
      { value: 'webm', label: 'WebM' },
      { value: 'gif', label: 'GIF', disabled: true },
      { value: 'mp4', label: 'MP4' }
    ],
    onChange: (v) => segChanges.push(v)
  });
  assert.equal(seg.getValue(), 'webm');
  assert.equal(seg.buttons[0].getAttribute('aria-checked'), 'true');
  // ArrowRight skips disabled GIF and selects MP4
  seg.root.dispatchEvent({ type: 'keydown', key: 'ArrowRight', preventDefault() {} });
  assert.equal(seg.getValue(), 'mp4');
  assert.equal(seg.buttons[2].getAttribute('aria-checked'), 'true');
  assert.deepEqual(segChanges, ['mp4']);
  // Home jumps back to WebM
  seg.root.dispatchEvent({ type: 'keydown', key: 'Home', preventDefault() {} });
  assert.equal(seg.getValue(), 'webm');

  // 4. EmptyState
  let actionClicked = 0;
  const empty = Primitives.createEmptyState({
    doc,
    title: '暂无录屏',
    description: '选择画面源后开始录制',
    actionLabel: '刷新源',
    onAction: () => { actionClicked += 1; }
  });
  assert.equal(empty.titleEl.textContent, '暂无录屏');
  assert.equal(empty.descEl.textContent, '选择画面源后开始录制');
  empty.actionBtn.dispatchEvent({ type: 'click' });
  assert.equal(actionClicked, 1);
  empty.setContent({ title: '已刷新', description: '' });
  assert.equal(empty.titleEl.textContent, '已刷新');
  assert.equal(empty.descEl.hidden, true);

  // 5. Range binding & percentage math
  assert.equal(Primitives.computeRangePercent(16, 0, 32), 50);
  const rng = Primitives.createRange({ doc, min: 0, max: 28, step: 2, value: 14 });
  assert.equal(rng.input.style.getPropertyValue('--range-pct'), '50%');
  rng.setValue(28);
  assert.equal(rng.input.style.getPropertyValue('--range-pct'), '100%');
});

await test('打包后的 src/vendor/suira-components.js 正确向浏览器全局暴露 window.SuiraPrimitives', () => {
  const bundle = read('src/vendor/suira-components.js');
  const sandbox = {
    window: {},
    document: createMockDoc(),
    performance: { now: () => 0 }
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.runInNewContext(bundle, sandbox);
  assert.ok(sandbox.SuiraPrimitives, 'bundle must expose SuiraPrimitives on globalThis/window');
  for (const fn of ['createSwitch', 'enhanceSwitch', 'createSegmented', 'createEmptyState', 'bindRange', 'createRange']) {
    assert.equal(typeof sandbox.SuiraPrimitives[fn], 'function', `missing SuiraPrimitives.${fn}`);
  }
});

console.log('\n== 6. 终审返修硬核单测（裁剪精度 / 无障碍焦点 / 幂等销毁 / WCAG 对比度 / 减透明与强制色） ==');
await test('normalizeTrimRange 精确支持非整步时长 2.56s、显式归零、空值回退与单端钳制不推走另一端', () => {
  // Non-0.1-multiple duration reaches exact 100% endpoint
  assert.deepEqual(StudioCam.normalizeTrimRange(2.56, 0, 2.56, 0.3), { start: 0, end: 2.56, span: 2.56 });

  // Explicit 0 and '0' are treated as finite zero (never jump to full duration)
  assert.deepEqual(StudioCam.normalizeTrimRange(2.56, 0, 0, 0.3, { activeHandle: 'end' }), { start: 0, end: 0.3, span: 0.3 });
  assert.deepEqual(StudioCam.normalizeTrimRange(2.56, 0, '0', 0.3, { activeHandle: 'end' }), { start: 0, end: 0.3, span: 0.3 });
  assert.deepEqual(StudioCam.normalizeTrimRange(2.56, 0, 0, 0, { activeHandle: 'end' }), { start: 0, end: 0, span: 0 });

  // Empty / null / undefined / NaN fallback to full duration (for end) or 0 (for start)
  for (const missing of [null, undefined, '', '   ', NaN]) {
    assert.deepEqual(StudioCam.normalizeTrimRange(2.56, missing, missing, 0.3), { start: 0, end: 2.56, span: 2.56 });
  }

  // Dragging start past end ONLY clamps start (never pushes end)
  assert.deepEqual(
    StudioCam.normalizeTrimRange(2.56, 2.3, 1.8, 0.3, { activeHandle: 'start' }),
    { start: 1.5, end: 1.8, span: 0.3 }
  );

  // Dragging end below start or to 0 ONLY clamps end (never pushes start and never jumps to 2.56)
  assert.deepEqual(
    StudioCam.normalizeTrimRange(2.56, 1.2, 0.4, 0.3, { activeHandle: 'end' }),
    { start: 1.2, end: 1.5, span: 0.3 }
  );
  assert.deepEqual(
    StudioCam.normalizeTrimRange(2.56, 1.2, 0, 0.3, { activeHandle: 'end' }),
    { start: 1.2, end: 1.5, span: 0.3 }
  );

  // recorder.html uses 0.01 step so 2.56 is reachable without 0.1 truncation
  const recHtml = read('src/recorder.html');
  assert.ok(recHtml.includes('id="rec-trim-start" class="suira-range" type="range" min="0" max="100" step="0.01"'));
  assert.ok(recHtml.includes('id="rec-trim-end" class="suira-range" type="range" min="0" max="100" step="0.01"'));
});

await test('createSegmented 首项禁用/无效初值均保留可 Tab 焦点，且 role="radio" 无冗余 aria-pressed', () => {
  const doc = createMockDoc();

  // Case 1: First option disabled, no initial value -> picks first enabled option
  const seg1 = Primitives.createSegmented({
    doc,
    ariaLabel: '格式',
    options: [
      { value: 'a', label: 'A', disabled: true },
      { value: 'b', label: 'B' },
      { value: 'c', label: 'C' }
    ]
  });
  assert.equal(seg1.getValue(), 'b');
  assert.equal(seg1.buttons[0].tabIndex, -1);
  assert.equal(seg1.buttons[1].tabIndex, 0);
  assert.equal(seg1.buttons[2].tabIndex, -1);
  for (const btn of seg1.buttons) {
    assert.equal(btn.getAttribute('role'), 'radio');
    assert.equal(btn.getAttribute('aria-pressed'), null, 'role="radio" must not set redundant aria-pressed');
  }

  // Case 2: Explicit value lands on disabled item -> roving tabIndex=0 falls back to first enabled item
  const seg2 = Primitives.createSegmented({
    doc,
    value: 'a',
    options: [
      { value: 'a', label: 'A', disabled: true },
      { value: 'b', label: 'B' },
      { value: 'c', label: 'C' }
    ]
  });
  assert.equal(seg2.buttons[0].tabIndex, -1);
  assert.equal(seg2.buttons[1].tabIndex, 0);
  assert.equal(seg2.buttons[2].tabIndex, -1);

  // Case 3: Nonexistent initial value -> roving tabIndex=0 falls back to first enabled item
  const seg3 = Primitives.createSegmented({
    doc,
    value: 'does-not-exist',
    options: [
      { value: 'x', label: 'X' },
      { value: 'y', label: 'Y' }
    ]
  });
  assert.equal(seg3.buttons[0].tabIndex, 0);
  assert.equal(seg3.buttons[1].tabIndex, -1);
  assert.equal(seg3.buttons[0].getAttribute('aria-checked'), 'false');
  assert.equal(seg3.buttons[0].getAttribute('aria-pressed'), null);
});

await test('enhanceSwitch 与 bindRange 基于 WeakMap 重复绑定幂等且支持 destroy() 彻底解绑', () => {
  const doc = createMockDoc();

  // Switch re-binding idempotency
  const label = doc.createElement('label');
  const cb = doc.createElement('input');
  cb.type = 'checkbox';
  cb.checked = false;
  label.append(cb);

  const swEvents1 = [];
  const swEvents2 = [];
  const h1 = Primitives.enhanceSwitch(cb, { doc, onChange: (v) => swEvents1.push(v) });
  const h2 = Primitives.enhanceSwitch(cb, { doc, variant: 'chip', onChange: (v) => swEvents2.push(v) });
  assert.equal(typeof h1.destroy, 'function');
  assert.equal(typeof h2.destroy, 'function');

  cb.checked = true;
  cb.dispatchEvent({ type: 'change' });
  assert.deepEqual(swEvents1, [], 'stale enhanceSwitch handler must be cleaned up on re-bind');
  assert.deepEqual(swEvents2, [true], 'latest enhanceSwitch handler fires exactly once');
  assert.equal(cb.listeners.get('change')?.size, 1);

  // Calling stale h1.destroy() must NOT break active h2
  h1.destroy();
  cb.checked = false;
  cb.dispatchEvent({ type: 'change' });
  assert.deepEqual(swEvents2, [true, false]);

  // Destroying active h2 removes listener completely
  h2.destroy();
  cb.checked = true;
  cb.dispatchEvent({ type: 'change' });
  assert.deepEqual(swEvents2, [true, false]);
  assert.equal(cb.listeners.get('change')?.size || 0, 0);

  // Range re-binding idempotency
  const rng = doc.createElement('input');
  rng.type = 'range';
  rng.min = '0';
  rng.max = '10';
  rng.value = '5';
  const rEvents1 = [];
  const rEvents2 = [];
  const r1 = Primitives.bindRange(rng, { onInput: (v) => rEvents1.push(v), onChange: (v) => rEvents1.push(`c:${v}`) });
  const r2 = Primitives.bindRange(rng, { onInput: (v) => rEvents2.push(v), onChange: (v) => rEvents2.push(`c:${v}`) });
  rng.value = '8';
  rng.dispatchEvent({ type: 'input' });
  rng.dispatchEvent({ type: 'change' });
  assert.deepEqual(rEvents1, [], 'stale bindRange listeners must be removed on re-bind');
  assert.deepEqual(rEvents2, [8, 'c:8'], 'latest bindRange listeners fire exactly once');
  assert.equal(rng.listeners.get('input')?.size, 1);
  assert.equal(rng.listeners.get('change')?.size, 1);

  r1.destroy();
  rng.value = '4';
  rng.dispatchEvent({ type: 'input' });
  assert.deepEqual(rEvents2, [8, 'c:8', 4]);

  r2.destroy();
  rng.value = '2';
  rng.dispatchEvent({ type: 'input' });
  rng.dispatchEvent({ type: 'change' });
  assert.deepEqual(rEvents2, [8, 'c:8', 4]);
  assert.equal(rng.listeners.get('input')?.size || 0, 0);
  assert.equal(rng.listeners.get('change')?.size || 0, 0);
});

await test('危险按钮令牌 (--danger-btn-bg / --danger-btn-hover / --on-danger) 浅深色 WCAG 对比度均 >= 4.5:1', () => {
  const theme = read('src/theme.css');
  const darkIdx = theme.indexOf('@media (prefers-color-scheme: dark)');
  const lightSection = theme.slice(0, darkIdx);
  const darkSection = theme.slice(darkIdx);
  const readHex = (sec, name) => {
    const m = sec.match(new RegExp(`${name}:\\s*(#[0-9a-f]{6})`, 'i'));
    assert.ok(m, `missing hex token ${name}`);
    return m[1];
  };

  for (const [label, sec] of [['light', lightSection], ['dark', darkSection]]) {
    const bg = readHex(sec, '--danger-btn-bg');
    const hover = readHex(sec, '--danger-btn-hover');
    const fg = readHex(sec, '--on-danger');
    const crDefault = contrastRatio(fg, bg);
    const crHover = contrastRatio(fg, hover);
    assert.ok(crDefault >= 4.5, `${label} --danger-btn-bg contrast ${crDefault.toFixed(2)}:1 < 4.5:1`);
    assert.ok(crHover >= 4.5, `${label} --danger-btn-hover contrast ${crHover.toFixed(2)}:1 < 4.5:1`);
  }

  const recCss = read('src/recorder.css');
  assert.ok(recCss.includes('background: var(--danger-btn-bg);') && recCss.includes('color: var(--on-danger);'));
  assert.ok(recCss.includes('background: var(--danger-btn-hover);'));
});

await test('forced-colors 与 prefers-reduced-transparency 覆盖开关滑块、录屏壳层、语音条与动作提示条', () => {
  const primCss = read('src/ui-primitives.css');
  const fcSection = primCss.slice(primCss.indexOf('@media (forced-colors: active)'));
  assert.ok(fcSection.includes('forced-color-adjust: none;'), 'forced-colors must set forced-color-adjust: none on switch');
  assert.ok(fcSection.includes('background: Highlight;') && fcSection.includes('background: HighlightText;'));
  assert.ok(fcSection.includes('background: Canvas;') && fcSection.includes('background: ButtonText;'));

  const recCss = read('src/recorder.css');
  const motionCss = read('src/ui-motion.css');
  const voiceCss = read('src/voice-input.css');
  const toastCss = read('src/action-toast.css');
  const themeCss = read('src/theme.css');
  assert.ok(recCss.includes('@media (prefers-reduced-transparency: reduce)') && recCss.includes('backdrop-filter: none;'));
  assert.ok(voiceCss.includes('@media (prefers-reduced-transparency: reduce)') && voiceCss.includes('backdrop-filter: none;'));
  assert.ok(toastCss.includes('@media (prefers-reduced-transparency: reduce)') && toastCss.includes('backdrop-filter: none;'));
  assert.ok(motionCss.includes('.rec-shell') && motionCss.includes('.dictation') && motionCss.includes('.suira-atoast-card'));
  const rtSection = themeCss.slice(themeCss.indexOf('@media(prefers-reduced-transparency:reduce)'));
  assert.ok(rtSection.includes('--tier-float-control-hover: var(--surface-hover);'));

  const pkg = JSON.parse(read('package.json'));
  const runsVisualSystem = pkg.scripts.test.includes('node tests/test-ui-visual-system.js') ||
    (pkg.scripts.test.includes('tools/run-tests.js') && String(pkg.scripts['test:serial'] || '').includes('node tests/test-ui-visual-system.js'));
  assert.ok(runsVisualSystem, 'default npm test must include test-ui-visual-system.js');
});

console.log('\n== 7. 真实 Electron / Chromium 渲染与交互行为验证 ==');
await test('真实 Electron 验证录屏 2.56s 裁剪/归零/交叉钳制、分段焦点、幂等绑定、危险按钮对比度、减透明与强制色', async () => {
  const electronBin = process.env.SUIRA_ELECTRON || [
    'C:\\suira-electron\\electron.exe',
    path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
  ].find(fs.existsSync);
  assert.ok(electronBin && fs.existsSync(electronBin), 'Electron executable must be available for real UI behavioral verification');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-visual-electron-'));
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));

  const preloadPath = path.join(tmp, 'preload.js');
  const entryPath = path.join(tmp, 'main.js');
  fs.writeFileSync(preloadPath, [
    "'use strict';",
    "const { contextBridge } = require('electron');",
    "contextBridge.exposeInMainWorld('suira', {",
    "  window: { minimize: () => {}, close: () => {} },",
    "  recorder: {",
    "    sources: async () => [{ id: 'screen:0:0', name: 'Fixture Screen', kind: 'screen', bounds: { x: 0, y: 0, width: 640, height: 360 } }],",
    "    startHud: async () => ({ ok: true }),",
    "    stopHud: async () => ({ ok: true }),",
    "    onHudEvent: () => () => {},",
    "    save: async () => ({ ok: true, name: 'fixture.webm' })",
    "  },",
    "  voice: { status: async () => ({ configured: true }), transcribe: async () => ({ ok: true }), onStop: () => () => {}, close: () => {}, openSettings: () => {} },",
    "  toast: { onShow: () => () => {}, hover: () => {}, action: async () => ({ ok: true }), dismiss: () => {} }",
    "});"
  ].join('\n'));

  fs.writeFileSync(entryPath, [
    "'use strict';",
    "const path = require('node:path');",
    "const { app, BrowserWindow } = require('electron');",
    `app.setPath('userData', ${JSON.stringify(path.join(tmp, 'profile'))});`,
    "app.whenReady().then(async () => {",
    "  const makeWin = (file, width = 900, height = 640) => {",
    "    const w = new BrowserWindow({",
    "      width, height, show: false, frame: false, transparent: true,",
    `      webPreferences: { preload: ${JSON.stringify(preloadPath)}, contextIsolation: true, nodeIntegration: false }`,
    "    });",
    `    w.loadFile(path.join(${JSON.stringify(path.join(root, 'src'))}, file));`,
    "    return w;",
    "  };",
    "  global.__wins = [",
    "    makeWin('recorder.html', 960, 680),",
    "    makeWin('voice-input.html', 240, 80),",
    "    makeWin('toast-overlay.html', 400, 120)",
    "  ];",
    "});"
  ].join('\n'));

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const logFd = fs.openSync(path.join(tmp, 'electron.log'), 'w');
  const child = spawn(electronBin, [entryPath, `--remote-debugging-port=${port}`], {
    cwd: root,
    env,
    windowsHide: true,
    stdio: ['ignore', logFd, logFd]
  });
  fs.closeSync(logFd);

  const sockets = [];
  const errors = [];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, label) => {
    let last;
    for (let i = 0; i < 150; i += 1) {
      try {
        const v = await fn();
        if (v) return v;
      } catch (e) {
        last = e;
      }
      await wait(40);
    }
    throw last || new Error(`Timed out waiting for ${label}`);
  };
  const openPage = async (suffix) => {
    const client = await until(() => connect(port, (t) => t.url.includes(suffix)), suffix);
    sockets.push(client.ws);
    await client.send('Runtime.enable');
    client.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method === 'Runtime.exceptionThrown') {
        errors.push(`${suffix}: ${msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text}`);
      }
    });
    await until(() => client.evaluate('document.readyState === "complete"'), `${suffix} load`);
    return client;
  };

  try {
    const rec = await openPage('/recorder.html');
    await until(() => rec.evaluate('Boolean(window.SuiraPrimitives && window.SuiraStudioCamera && document.querySelector("#rec-source option"))'), 'recorder init');

    // 1. Real 2.56s recording -> post-record review trim precision, zero handling & single-handle clamping
    const trimResult = await rec.evaluate(`(async () => {
      const fakeSrc = document.createElement('canvas');
      fakeSrc.width = 640;
      fakeSrc.height = 360;
      const fctx = fakeSrc.getContext('2d');
      fctx.fillStyle = '#336699';
      fctx.fillRect(0, 0, 640, 360);
      const fakeStream = fakeSrc.captureStream(30);
      navigator.mediaDevices.getUserMedia = async () => fakeStream;

      let virtualNow = 1000000;
      Date.now = () => virtualNow;

      document.getElementById('rec-start').click();
      for (let i = 0; i < 100; i += 1) {
        if (!document.getElementById('rec-stop').disabled) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      if (document.getElementById('rec-stop').disabled) throw new Error('recorder did not start');
      await new Promise((r) => setTimeout(r, 80));
      virtualNow += 2560; // exact 2.56s non-0.1-multiple duration
      document.getElementById('rec-stop').click();
      for (let i = 0; i < 120; i += 1) {
        if (!document.getElementById('rec-studio-review').hidden) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      if (document.getElementById('rec-studio-review').hidden) throw new Error('review panel did not open');

      const s = document.getElementById('rec-trim-start');
      const e = document.getElementById('rec-trim-end');
      const span = document.getElementById('rec-trim-span');
      const readout = document.getElementById('rec-trim-readout');
      const snap = () => ({
        startMax: s.max,
        endMax: e.max,
        startVal: Number(s.value),
        endVal: Number(e.value),
        endPct: e.style.getPropertyValue('--range-pct'),
        spanLeft: span.style.left,
        spanWidth: span.style.width,
        readout: readout.textContent
      });

      const initial = snap();

      // Drag end to 0 -> must clamp to 0.30, NEVER jump back to 2.56
      e.value = '0';
      e.dispatchEvent(new Event('input', { bubbles: true }));
      const afterEndZero = snap();

      // Set end to 1.80, then drag start past end to 2.40 -> start clamps to 1.50, end stays 1.80
      e.value = '1.80';
      e.dispatchEvent(new Event('input', { bubbles: true }));
      s.value = '2.40';
      s.dispatchEvent(new Event('input', { bubbles: true }));
      const afterStartPastEnd = snap();

      // Drag end below start to 0.50 -> end clamps to 1.80, start stays 1.50
      e.value = '0.50';
      e.dispatchEvent(new Event('input', { bubbles: true }));
      const afterEndBelowStart = snap();

      // Accept the discard prompt only for this synthetic recording.
      const originalConfirm = window.confirm;
      window.confirm = () => true;
      try { document.getElementById('rec-discard').click(); } finally { window.confirm = originalConfirm; }
      fakeStream.getTracks().forEach((t) => t.stop());

      return { initial, afterEndZero, afterStartPastEnd, afterEndBelowStart };
    })()`);

    assert.equal(trimResult.initial.endMax, '2.56');
    assert.equal(trimResult.initial.endVal, 2.56, '2.56s end slider must reach exact 2.56 without 0.1 quantization');
    assert.equal(trimResult.initial.endPct, '100%');
    assert.equal(trimResult.initial.spanLeft, '0%');
    assert.equal(trimResult.initial.spanWidth, '100%');
    assert.ok(trimResult.initial.readout.includes('00:02.56') && trimResult.initial.readout.includes('2.56s'), `unexpected readout: ${trimResult.initial.readout}`);

    assert.equal(trimResult.afterEndZero.startVal, 0);
    assert.equal(trimResult.afterEndZero.endVal, 0.3, 'dragging end to 0 must NOT jump to full duration');

    assert.equal(trimResult.afterStartPastEnd.startVal, 1.5, 'dragging start past end must clamp start to end - minSpan');
    assert.equal(trimResult.afterStartPastEnd.endVal, 1.8, 'dragging start past end must NEVER push end');

    assert.equal(trimResult.afterEndBelowStart.startVal, 1.5, 'dragging end below start must NEVER push start');
    assert.equal(trimResult.afterEndBelowStart.endVal, 1.8, 'dragging end below start must clamp end to start + minSpan');

    // 2. Real DOM SuiraPrimitives segmented focus & WeakMap idempotency
    const primCheck = await rec.evaluate(`(() => {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const segDis = window.SuiraPrimitives.createSegmented({
        value: 'a',
        options: [{ value: 'a', label: 'A', disabled: true }, { value: 'b', label: 'B' }, { value: 'c', label: 'C' }]
      });
      const segBad = window.SuiraPrimitives.createSegmented({
        value: 'missing',
        options: [{ value: 'x', label: 'X' }, { value: 'y', label: 'Y' }]
      });
      host.append(segDis.root, segBad.root);
      segDis.buttons[1].focus();
      const focusedOk = document.activeElement === segDis.buttons[1];

      const lbl = document.createElement('label');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      lbl.append(cb);
      host.append(lbl);
      let swCalls = 0;
      const sw1 = window.SuiraPrimitives.enhanceSwitch(cb, { onChange: () => { swCalls += 100; } });
      const sw2 = window.SuiraPrimitives.enhanceSwitch(cb, { onChange: () => { swCalls += 1; } });
      cb.checked = true;
      cb.dispatchEvent(new Event('change'));
      sw1.destroy();
      cb.checked = false;
      cb.dispatchEvent(new Event('change'));
      sw2.destroy();
      cb.checked = true;
      cb.dispatchEvent(new Event('change'));

      const rng = document.createElement('input');
      rng.type = 'range';
      rng.min = '0';
      rng.max = '100';
      rng.value = '25';
      host.append(rng);
      let rngCalls = 0;
      const r1 = window.SuiraPrimitives.bindRange(rng, { onInput: () => { rngCalls += 100; } });
      const r2 = window.SuiraPrimitives.bindRange(rng, { onInput: () => { rngCalls += 1; } });
      rng.value = '50';
      rng.dispatchEvent(new Event('input'));
      r1.destroy();
      rng.value = '75';
      rng.dispatchEvent(new Event('input'));
      r2.destroy();
      rng.value = '90';
      rng.dispatchEvent(new Event('input'));

      const out = {
        disTab: segDis.buttons.map((b) => b.tabIndex),
        disPressed: segDis.buttons.map((b) => b.getAttribute('aria-pressed')),
        badTab: segBad.buttons.map((b) => b.tabIndex),
        badPressed: segBad.buttons.map((b) => b.getAttribute('aria-pressed')),
        focusedOk,
        swCalls,
        rngCalls
      };
      host.remove();
      return out;
    })()`);
    assert.deepEqual(primCheck.disTab, [-1, 0, -1]);
    assert.deepEqual(primCheck.disPressed, [null, null, null]);
    assert.deepEqual(primCheck.badTab, [0, -1]);
    assert.deepEqual(primCheck.badPressed, [null, null]);
    assert.equal(primCheck.focusedOk, true);
    assert.equal(primCheck.swCalls, 2);
    assert.equal(primCheck.rngCalls, 2);

    // 3. Real computed .rec-danger WCAG contrast >= 4.5:1 in light & dark (default + :hover)
    await rec.send('DOM.enable');
    await rec.send('CSS.enable');
    const docNode = await rec.send('DOM.getDocument');
    const stopNode = await rec.send('DOM.querySelector', { nodeId: docNode.root.nodeId, selector: '#rec-stop' });
    await rec.evaluate('document.getElementById("rec-stop").disabled = false;');
    for (const scheme of ['light', 'dark']) {
      await rec.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
      await wait(40);
      const defColors = await rec.evaluate(`(() => {
        const s = getComputedStyle(document.getElementById('rec-stop'));
        return { bg: s.backgroundColor, fg: s.color };
      })()`);
      const crDef = contrastRatio(defColors.fg, defColors.bg);
      assert.ok(crDef >= 4.5, `${scheme} .rec-danger default contrast ${crDef.toFixed(2)}:1 < 4.5:1 (${defColors.fg} on ${defColors.bg})`);

      await rec.send('CSS.forcePseudoState', { nodeId: stopNode.nodeId, forcedPseudoClasses: ['hover'] });
      await wait(40);
      const hovColors = await rec.evaluate(`(() => {
        const s = getComputedStyle(document.getElementById('rec-stop'));
        return { bg: s.backgroundColor, fg: s.color };
      })()`);
      await rec.send('CSS.forcePseudoState', { nodeId: stopNode.nodeId, forcedPseudoClasses: [] });
      const crHov = contrastRatio(hovColors.fg, hovColors.bg);
      assert.ok(crHov >= 4.5, `${scheme} .rec-danger :hover contrast ${crHov.toFixed(2)}:1 < 4.5:1 (${hovColors.fg} on ${hovColors.bg})`);
    }
    await rec.evaluate('document.getElementById("rec-stop").disabled = true;');

    // 4. Real prefers-reduced-transparency: reduce in light & dark -> backdrop-filter: none & 100% opaque tokens
    for (const scheme of ['light', 'dark']) {
      await rec.send('Emulation.setEmulatedMedia', {
        features: [
          { name: 'prefers-color-scheme', value: scheme },
          { name: 'prefers-reduced-transparency', value: 'reduce' }
        ]
      });
      await wait(40);
      const rt = await rec.evaluate(`(() => {
        const shell = getComputedStyle(document.querySelector('.rec-shell'));
        const badge = getComputedStyle(document.querySelector('.rec-stage-badge'));
        const probe = document.createElement('div');
        probe.style.background = 'var(--tier-float-control-hover)';
        document.body.appendChild(probe);
        const hoverBg = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return { shellBlur: shell.backdropFilter, shellBg: shell.backgroundColor, badgeBlur: badge.backdropFilter, hoverBg };
      })()`);
      assert.equal(rt.shellBlur, 'none', `${scheme} .rec-shell must disable backdrop-filter under reduced transparency`);
      assert.equal(rt.badgeBlur, 'none', `${scheme} .rec-stage-badge must disable backdrop-filter under reduced transparency`);
      assert.equal(parseColorRgb(rt.shellBg).a, 1, `${scheme} .rec-shell background must be 100% opaque, got ${rt.shellBg}`);
      assert.equal(parseColorRgb(rt.hoverBg).a, 1, `${scheme} --tier-float-control-hover must be 100% opaque, got ${rt.hoverBg}`);
    }

    // 5. Real forced-colors: active (light) -> switch thumb visibly distinct from track in BOTH checked and unchecked states
    await rec.send('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-color-scheme', value: 'light' },
        { name: 'forced-colors', value: 'active' }
      ]
    });
    await wait(40);
    const fc = await rec.evaluate(`(() => {
      const onCb = document.getElementById('rec-beautify');
      const offCb = document.getElementById('rec-key-hud');
      onCb.checked = true;
      offCb.checked = false;
      onCb.dispatchEvent(new Event('change'));
      offCb.dispatchEvent(new Event('change'));
      const readPair = (cb) => {
        const track = cb.closest('label').querySelector('.suira-switch-track');
        const thumb = track.querySelector('.suira-switch-thumb');
        return {
          trackBg: getComputedStyle(track).backgroundColor,
          thumbBg: getComputedStyle(thumb).backgroundColor
        };
      };
      return { checked: readPair(onCb), unchecked: readPair(offCb) };
    })()`);
    assert.notEqual(fc.checked.trackBg, fc.checked.thumbBg, `forced-colors checked switch thumb (${fc.checked.thumbBg}) must contrast against track (${fc.checked.trackBg})`);
    assert.notEqual(fc.unchecked.trackBg, fc.unchecked.thumbBg, `forced-colors unchecked switch thumb (${fc.unchecked.thumbBg}) must contrast against track (${fc.unchecked.trackBg})`);

    // 6. Real voice-input.html & toast-overlay.html under prefers-reduced-transparency: reduce
    const voice = await openPage('/voice-input.html');
    await voice.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }] });
    await wait(40);
    const voiceRt = await voice.evaluate(`(() => {
      const s = getComputedStyle(document.querySelector('.dictation'));
      return { blur: s.backdropFilter, bg: s.backgroundColor };
    })()`);
    assert.equal(voiceRt.blur, 'none', 'voice .dictation must disable backdrop-filter under reduced transparency');
    assert.equal(parseColorRgb(voiceRt.bg).a, 1, `voice .dictation must be 100% opaque, got ${voiceRt.bg}`);

    const toast = await openPage('/toast-overlay.html');
    await toast.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }] });
    await wait(40);
    const toastRt = await toast.evaluate(`(() => {
      let card = document.querySelector('.suira-atoast-card');
      if (!card) {
        card = document.createElement('div');
        card.className = 'suira-atoast-card';
        document.body.appendChild(card);
      }
      const s = getComputedStyle(card);
      return { blur: s.backdropFilter, bg: s.backgroundColor };
    })()`);
    assert.equal(toastRt.blur, 'none', 'toast .suira-atoast-card must disable backdrop-filter under reduced transparency');
    assert.equal(parseColorRgb(toastRt.bg).a, 1, `toast .suira-atoast-card must be 100% opaque, got ${toastRt.bg}`);

    assert.deepEqual(errors, [], `zero renderer/CSP exceptions expected, got: ${errors.join('; ')}`);
  } finally {
    sockets.forEach((ws) => { try { ws.close(); } catch {} });
    if (child && child.exitCode === null) {
      const done = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await Promise.race([done, wait(3000)]);
    }
    await wait(200);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
  }
});

console.log(`\n========== ${passed} 通过 / ${failed} 失败 ==========`);
if (failed > 0) process.exitCode = 1;
})();
