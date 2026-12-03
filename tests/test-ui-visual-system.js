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
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const tokenLint = require('../tools/token-lint');
const themeTool = require('../tools/theme-css');
const Primitives = require('../src/components/ui-primitives');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  FAIL  ${name} -> ${error.message}`);
  }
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
    focus() { this.focused = true; }
  }

  return {
    createElement(tag) { return new MockElement(tag, this); }
  };
}

console.log('\n== 1. Two-Tier Surface Rule 材质层级令牌 ==');
test('theme.css 在浅色与深色模式下完整声明两层物理表面令牌，且生成色阶一致', () => {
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

test('浮层界面统一接入 --tier-float-*，纸面工作台/速记/工具窗统一接入 --tier-paper-*', () => {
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
test('tool-art.css 与 tool-art.js 压低顶部泛白高光、边缘亮度和环境光晕约 25%', () => {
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
test('recorder.html 接入 glass-select、ui-primitives、无边框顶栏与胶囊开关，且 CSP 零拦截', () => {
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
test('消除非主窗口回落系统字体策略，product-screenshots 同步更新全窗口断言', () => {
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
test('6 个核心窗口全部引入 ui-primitives.css，且定义 6px 极细滚动条与全部原子样式类', () => {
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

test('SuiraPrimitives 组件构建器（Switch / Segmented / EmptyState / Range）行为与无障碍属性正确', () => {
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

test('打包后的 src/vendor/suira-components.js 正确向浏览器全局暴露 window.SuiraPrimitives', () => {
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

console.log(`\n========== ${passed} 通过 / ${failed} 失败 ==========`);
if (failed > 0) process.exitCode = 1;
