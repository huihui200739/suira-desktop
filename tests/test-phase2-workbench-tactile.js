'use strict';

/**
 * Phase 2 verification suite:
 * Warm tactile workbench & settings unification, multi-preset structural consistency,
 * unified 40px derivative window titlebars, ui-primitives adoption, WCAG contrast & red-line guards.
 */

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { openPageSession } = require('../tools/cdp-browser');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    pass += 1;
  } catch (err) {
    console.error(`  FAIL  ${name}\n    ${err.stack || err.message}`);
    fail += 1;
  }
}

function parseColor(str) {
  const s = String(str || '').trim();
  const srgb = s.match(/^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)$/i);
  if (srgb) {
    return {
      r: Number(srgb[1]) * 255,
      g: Number(srgb[2]) * 255,
      b: Number(srgb[3]) * 255,
      a: srgb[4] === undefined ? 1 : Number(srgb[4])
    };
  }
  const rgb = s.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i);
  if (rgb) {
    return {
      r: Number(rgb[1]),
      g: Number(rgb[2]),
      b: Number(rgb[3]),
      a: rgb[4] === undefined ? 1 : Number(rgb[4])
    };
  }
  throw new Error(`Unsupported color: ${s}`);
}

function blendOver(fg, bg) {
  const a = fg.a ?? 1;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1
  };
}

function relLum({ r, g, b }) {
  const lin = (v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(fgStr, bgStr, canvasBg = { r: 252, g: 252, b: 252, a: 1 }) {
  const bg = blendOver(parseColor(bgStr), canvasBg);
  const fg = blendOver(parseColor(fgStr), bg);
  const l1 = relLum(fg);
  const l2 = relLum(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf'
};

const WORKBENCH_MOCK = `
(() => {
  const on = () => () => {};
  const noop = async () => ({ ok: true });
  const settings = {
    theme: 'light', themePreset: 'mist', accentSource: 'preset', panelMaterial: 'liquid',
    recordClipboard: true, pauseSensitive: true, pasteAfterCopy: false, encryptContent: true,
    retentionDays: 30, maxItems: 2000, ocrLangs: 'chi_sim+eng',
    panelCompact: false, panelRecent: true, selectionEnabled: false,
    globalShortcutsEnabled: false, altHoldPeek: true, snippetExpanderEnabled: false
  };
  const win = { minimize: noop, maximize: noop, close: noop, isMaximized: async () => false, onMaximized: on, resetSize: noop };
  window.suira = {
    window: win,
    app: { version: async () => '0.2.72', info: async () => ({ version: '0.2.72', platform: 'win32', userData: 'C:\\\\demo', dataPath: 'C:\\\\demo\\\\suira-data.json' }), openDataDir: noop, exportDiag: noop, onToast: on, onNavigate: on },
    ocr: { onProgress: on },
    settings: {
      get: async () => ({ ...settings }),
      update: async (patch) => { Object.assign(settings, patch); return { ok: true, settings: { ...settings } }; },
      onChanged: on
    },
    theme: {
      state: async () => ({ theme: settings.theme, themePreset: settings.themePreset, accentSource: settings.accentSource, accentAvailable: true, wallpaperAvailable: true }),
      get: async () => ({ theme: settings.theme, themePreset: settings.themePreset, accentSource: settings.accentSource }),
      set: async (p) => ({ ok: true, ...p }),
      onChanged: on
    },
    content: { list: async () => [], addText: noop, remove: noop, undoRemove: noop, togglePin: noop, setTags: noop, onChanged: on },
    tasks: { list: async () => [], create: noop, addItem: noop, removeItem: noop, onChanged: on },
    executions: { list: async () => [], onChanged: on },
    actions: { list: async () => [], run: noop },
    recipes: { list: async () => [], catalog: async () => ({}), save: noop, remove: noop, preview: noop },
    shortcuts: { get: async () => ({ globalEnabled: false, bindings: { quick: 'CommandOrControl+Alt+Space', capture: 'CommandOrControl+Shift+A' }, status: { quick: { ok: true }, capture: { ok: true } } }), set: noop, clear: noop, restoreDefault: noop, capture: noop, onChanged: on },
    translate: { status: async () => ({ ok: true, configured: false, provider: 'none', targets: [{ code: 'zh', label: '中文' }] }), models: async () => ({ ok: true, models: [] }), test: noop, clearKey: noop },
    voice: { status: async () => ({ ok: true, configured: false, provider: 'deepseek' }), open: noop },
    snippets: { list: async () => [], save: noop, remove: noop },
    colors: { list: async () => [], history: async () => [] },
    lanShare: { status: async () => ({ running: false }), toggle: async () => ({ ok: true, running: false }) },
    scripts: { run: noop },
    windowSnap: { apply: noop, layout: noop, focusMode: noop },
    updates: { check: async () => ({ phase: 'idle', current: '0.2.72' }), onState: on },
    quick: { show: noop, showMain: noop, onNavigate: on },
    workspace: { open: noop, list: async () => [], save: noop, remove: noop, openedFile: async () => '', openLink: noop, calendarDraft: async () => [], folders: async () => [], onCalendarDraft: on, onChanged: on },
    panel: { state: async () => ({ keys: [], tools: [], actions: [] }), onChanged: on },
    selection: { exclusions: async () => [], saveExclusions: noop },
    notes: { list: async () => [], get: async () => null, create: noop, update: noop, togglePin: noop, remove: noop, minimizeWindow: noop, hideWindow: noop, onOpened: on, onChanged: on },
    ocrWindow: { getData: async () => ({ text: '示例 OCR 文本', lines: [] }), close: noop, minimize: noop, maximize: noop, onData: on },
    textTools: { getInitial: async () => ({ mode: 'convert', text: '' }), run: noop, copy: noop, paste: noop, configure: noop, minimize: noop, maximize: noop, close: noop, onConfigure: on, onInit: on },
    recorder: { sources: async () => [{ id: 'screen:0', name: 'Main Screen', kind: 'screen' }], startHud: noop, stopHud: noop, onHudEvent: on, save: noop },
    stepshot: { getState: async () => ({ recording: false, steps: [] }), start: noop, stop: noop, clear: noop, onState: on }
  };
})();
`;

function startServer() {
  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    const rel = decodeURIComponent(parsed.pathname).replace(/^\/+/, '');
    if (rel === '__mock.js') {
      res.writeHead(200, { 'Content-Type': MIME['.js'] });
      res.end(WORKBENCH_MOCK);
      return;
    }
    const candidates = [path.join(ROOT, 'src', rel), path.join(ROOT, rel)];
    const filePath = candidates.find((p) => p.startsWith(ROOT) && fs.existsSync(p) && fs.statSync(p).isFile());
    if (!filePath) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    if (ext === '.html') {
      const html = fs.readFileSync(filePath, 'utf8');
      res.end(html.replace('<head>', '<head>\n<script src="/__mock.js"></script>'));
      return;
    }
    res.end(fs.readFileSync(filePath));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

(async () => {
  console.log('\n== 二阶段：静态红线与原语落地核验 ==');

  await test('红线守卫：随手面板未改动且工作现场条未被重新启用', () => {
    const diff = execFileSync('git', ['diff', 'origin/main', '--', 'src/quickpanel.html', 'src/quickpanel.css', 'src/quickpanel.js'], {
      cwd: ROOT,
      encoding: 'utf8'
    }).trim();
    assert.equal(diff, '', 'quickpanel.* must remain completely untouched relative to origin/main');
    const qpJs = read('src/quickpanel.js');
    assert.ok(!qpJs.includes('data-restore-scene'), 'quickpanel.js must keep removed task-scene restore buttons absent');
  });

  await test('theme.css 统一 40px 顶栏令牌与浅/深色温润触感桌搭令牌', () => {
    const theme = read('src/theme.css');
    assert.match(theme, /--titlebar-height:\s*40px;/, 'theme.css must declare --titlebar-height: 40px');
    const t3Start = theme.indexOf('/* T3 workspace colors.');
    assert.ok(t3Start > 0, 'theme.css missing T3 section');
    const t3Slice = theme.slice(t3Start, theme.indexOf('/* BEGIN GENERATED THEME SCALES */'));
    const t3DarkIdx = t3Slice.indexOf('@media (prefers-color-scheme: dark)');
    const light = t3Slice.slice(0, t3DarkIdx);
    const dark = t3Slice.slice(t3DarkIdx);
    for (const tok of [
      '--wb-tactile-card-bg:',
      '--wb-capsule-track:',
      '--wb-capsule-active-bg:',
      '--wb-notice-bg:',
      '--mineral-blue-bg:',
      '--mineral-green-bg:',
      '--mineral-orange-bg:',
      '--mineral-violet-bg:'
    ]) {
      assert.ok(light.includes(tok), `light T3 section missing ${tok}`);
      assert.ok(dark.includes(tok), `dark T3 section missing ${tok}`);
    }
  });

  await test('index.html 全面落地 .suira-switch / .suira-segmented / .suira-range 与矿晶小标', () => {
    const html = read('src/index.html');
    const settingToggles = [
      'setting-record', 'setting-sensitive', 'setting-paste', 'setting-encrypt',
      'setting-panel-compact', 'setting-panel-recent', 'setting-currency',
      'setting-snippet-expander', 'setting-selection', 'setting-global-shortcuts',
      'setting-alt-hold-peek'
    ];
    for (const id of settingToggles) {
      assert.match(
        html,
        new RegExp(`<span class="suira-switch"><input[^>]*id="${id}"[^>]*><span class="suira-switch-track"`),
        `#${id} must adopt .suira-switch`
      );
    }
    assert.ok(html.includes('id="setting-panel-material" class="suira-range"'), '#setting-panel-material must adopt .suira-range');
    assert.ok(html.includes('class="filter-chips suira-segmented"'), '#library-filters must adopt .suira-segmented');
    assert.ok(html.includes('class="view-switch suira-segmented"'), '.view-switch must adopt .suira-segmented');
    assert.ok((html.match(/class="setting-badge"/g) || []).length >= 10, 'Settings section headings must include mineral-crystal badges');
    assert.ok(!html.includes('·'), 'index.html must not contain middle dot');
  });

  console.log('\n== 二阶段：真实无头浏览器渲染、多预设一致性、顶栏统一与对比度验证 ==');
  const { server, port } = await startServer();
  const baseUrl = `http://127.0.0.1:${port}`;
  let client = null;

  try {
    client = await openPageSession({ width: 1200, height: 820 });
    const load = async (relUrl, width = 1200, height = 820) => {
      await client.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await client.send('Page.navigate', { url: `${baseUrl}/${relUrl}` });
      for (let i = 0; i < 80; i += 1) {
        const ready = await client.evaluate('document.readyState === "complete"').catch(() => false);
        if (ready) break;
        await wait(40);
      }
      await wait(240);
    };

    const probe = (fn, ...args) => client.evaluate('(' + fn.toString() + ')(...' + JSON.stringify(args) + ')');
    const scheme = value => client.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] });
    const presets = ['mist', 'xuan', 'ink', 'paper', 'pine', 'midnight', 'wallpaper'];
    const settings = () => load('index.html?tool=settings', 890, 728);
    const library = async () => {
      await load('index.html');
      await probe(() => document.querySelector('.win-tabs [data-page="library"]').click());
      await wait(300);
    };
    const themes = async fn => {
      for (const mode of ['light', 'dark']) {
        await scheme(mode);
        for (const preset of presets) {
          await probe(name => {
            document.documentElement.dataset.theme = name;
            document.body.offsetWidth;
            for (const a of document.getAnimations()) if (a instanceof CSSTransition) a.finish();
          }, preset);
          await fn(preset + '/' + mode);
        }
      }
      await scheme('light');
    };

    await test('主工作台、素材库和独立设置窗的选中态、卡片、开关与滑杆交互', async () => {
      await scheme('light');
      await library();
      const main = await probe(() => {
        const css = s => getComputedStyle(document.querySelector(s));
        const badge = document.querySelector('.win-tabs .nav-item.is-active .cnt');
        return {
          canvas: css('.glass-scene').backgroundColor, filter: css('.win-tabs').backdropFilter,
          badge: [badge.offsetWidth, badge.offsetHeight], primary: css('#library-capture').backgroundColor,
          ink: css('#page-library').color,
          active: ['.win-tabs', '#library-filters'].map(s => css(s + ' > .shared-selection').backgroundColor)
        };
      });
      assert.equal(main.canvas, 'rgb(255, 255, 255)');
      assert.equal(main.filter, 'none');
      assert.deepEqual(main.badge, [0, 0], 'Non-urgent counts stay hidden on the bottom capsule');
      // Studio uses the preset's ink for the primary action and the settings switch.
      assert.equal(main.primary, main.ink);
      assert.ok(contrast(main.primary, main.canvas) >= 4.5);
      assert.deepEqual(main.active, ['rgb(255, 255, 255)', 'rgb(255, 255, 255)']);

      await settings();
      const info = await probe(() => {
        const cb = document.querySelector('#setting-panel-recent');
        const card = cb.closest('.setting-card');
        const rng = document.querySelector('#setting-panel-material');
        const before = cb.checked;
        const track = getComputedStyle(cb.nextElementSibling).backgroundColor;
        const sample = document.createElement('span');
        sample.style.backgroundColor = 'var(--nav-current)';
        card.append(sample);
        const navCurrent = getComputedStyle(sample).backgroundColor;
        sample.remove();
        const initial = rng.style.getPropertyValue('--range-pct');
        cb.closest('label').click();
        rng.value = rng.max;
        rng.dispatchEvent(new Event('input', { bubbles: true }));
        return {
          before, after: cb.checked, track, initial, pct: rng.style.getPropertyValue('--range-pct'),
          radius: getComputedStyle(card).borderRadius, shadow: getComputedStyle(card).boxShadow,
          badge: card.querySelector('.setting-badge').offsetWidth, navCurrent,
          labelSize: parseFloat(getComputedStyle(card.querySelector('.setting-row b')).fontSize),
          hintSize: parseFloat(getComputedStyle(card.querySelector('.setting-row small')).fontSize),
          active: getComputedStyle(document.querySelector('.settings-nav > .shared-selection')).backgroundColor,
          nums: getComputedStyle(document.querySelector('#setting-days')).fontVariantNumeric
        };
      });
      assert.equal(info.radius, '0px');
      assert.equal(info.shadow, 'none');
      assert.equal(info.badge, 0, 'Studio hides legacy group badges');
      assert.equal(info.active, info.navCurrent);
      assert.notEqual(info.active, 'rgba(0, 0, 0, 0)');
      assert.deepEqual([info.labelSize, info.hintSize], [14, 13]);
      assert.equal(info.track, main.primary);
      assert.deepEqual([info.before, info.after, info.initial, info.pct], [true, false, '33%', '100%']);
      assert.match(info.nums, /tabular-nums/);
      for (const width of [890, 680]) {
        await client.send('Emulation.setDeviceMetricsOverride', { width, height: 728, deviceScaleFactor: 1, mobile: false });
        await wait(150);
        const buttons = await probe(() => Array.from(document.querySelectorAll('#theme-presets button'), el =>
          [el.offsetHeight, el.scrollWidth - el.clientWidth, el.getBoundingClientRect().right]));
        assert.equal(buttons.length, presets.length);
        assert.ok(buttons.every(([h, overflow, right]) => h > 0 && h <= 46 && overflow <= 1 && right <= width), JSON.stringify(buttons));
      }
      await probe(() => document.querySelector('[data-setting-tab=shortcuts]').click());
      await wait(240);
      const notice = await probe(() => {
        const c = getComputedStyle(document.querySelector('#shortcut-policy-status'));
        return [parseFloat(c.borderRadius), c.color, c.backgroundColor];
      });
      assert.ok(notice[0] >= 20 && contrast(notice[1], notice[2]) >= 4.5);
    });

    await test('七套预设明暗两色下正文对比度 ≥ 4.5，控件和选中标记 ≥ 3', async () => {
      const failures = [];
      const check = (name, { canvas, ...pairs }) => {
        for (const [label, [fg, bg, min = 3]] of Object.entries(pairs)) {
          const ratio = contrast(fg, bg, parseColor(canvas));
          if (ratio < min) failures.push([name, label, ratio.toFixed(2), fg, bg].join(' '));
        }
      };
      await library();
      await themes(async name => check(name, await probe(() => {
        const css = s => getComputedStyle(document.querySelector(s));
        const primary = css('#library-capture');
        const pairs = { canvas: css('.glass-scene').backgroundColor, primary: [primary.color, primary.backgroundColor, 4.5] };
        for (const group of ['.win-tabs', '#library-filters']) {
          const selected = css(group + ' > .shared-selection');
          const active = css(group + ' .is-active');
          pairs[group + ' rail'] = [selected.borderTopColor, css(group).backgroundColor];
          pairs[group + ' fill'] = [selected.borderTopColor, selected.backgroundColor];
          pairs[group + ' label'] = [active.color, selected.backgroundColor, 4.5];
        }
        return pairs;
      })));
      await settings();
      await themes(async name => check(name, await probe(() => {
        const css = (el, pseudo) => getComputedStyle(el, pseudo);
        const off = document.querySelector('#setting-panel-compact');
        const card = off.closest('.setting-card');
        const bg = css(card).backgroundColor;
        const track = css(off.nextElementSibling).backgroundColor;
        const tab = document.querySelector('.settings-nav button.is-active');
        const selected = document.querySelector('.settings-nav > .shared-selection');
        if (!selected?.offsetWidth || !selected.offsetHeight) throw new Error('Missing settings selection capsule');
        const token = key => {
          const el = document.createElement('span');
          el.style.color = 'var(' + key + ')';
          card.append(el);
          const value = css(el).color;
          el.remove();
          return value;
        };
        return {
          canvas: css(document.querySelector('.glass-scene')).backgroundColor,
          body: [css(card).color, bg, 4.5], muted: [css(card.querySelector('.setting-row small')).color, bg, 4.5],
          switchOffTrack: [track, bg], switchOffThumb: [css(off.nextElementSibling.firstElementChild).backgroundColor, track],
          selectBorder: [css(card.querySelector('.glass-select-trigger')).borderTopColor, bg],
          rangeTrack: [token('--primitive-range-track'), bg], rangeAccent: [token('--primitive-range-fill'), bg],
          tabLabel: [css(tab).color, css(selected).backgroundColor, 4.5]
        };
      })));
      assert.equal(failures.length, 0, failures.join('\n'));
    });

    await test('真实 Tab 聚焦设置导航和开关，14 种配色均显示清晰焦点环', async () => {
      await settings();
      const tabTo = async selector => {
        await probe(s => {
          const nodes = Array.from(document.querySelectorAll('button, input, select, a[href], [tabindex]'))
            .filter(el => !el.disabled && el.tabIndex >= 0 && el.checkVisibility() && !el.closest('[inert]'));
          nodes[nodes.indexOf(document.querySelector(s)) - 1].focus();
        }, selector);
        for (const type of ['keyDown', 'keyUp']) {
          await client.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
        }
        return probe(s => {
          const el = document.querySelector(s);
          const ring = getComputedStyle(el.matches('input') ? el.nextElementSibling : el);
          const bg = document.querySelector('.sw-top');
          return {
            focused: el === document.activeElement && el.matches(':focus-visible'),
            style: ring.outlineStyle, width: parseFloat(ring.outlineWidth), offset: parseFloat(ring.outlineOffset),
            color: ring.outlineColor, edge: ring.borderTopColor, bg: getComputedStyle(bg).backgroundColor
          };
        }, selector);
      };
      await themes(async name => {
        for (const s of ['.settings-nav button.is-active', '#setting-panel-recent']) {
          const ring = await tabTo(s);
          const msg = name + ' ' + s + ' ' + JSON.stringify(ring);
          assert.ok(ring.focused && ring.style === 'solid' && ring.width >= 2 && ring.offset >= 2, msg);
          assert.notEqual(ring.color, ring.edge, msg);
          assert.ok(contrast(ring.color, ring.bg) >= 3, msg);
        }
      });
    });

    await test('七套预设切换明暗模式后，设置侧栏、卡片、胶囊和工作台导航尺寸保持一致', async () => {
      const checkGeometry = async selectors => {
        let first;
        let count = 0;
        await themes(async name => {
          const geometry = await probe(list => list.map(s => {
            const el = document.querySelector(s);
            return [el.offsetWidth, el.offsetHeight, getComputedStyle(el).borderRadius];
          }), selectors);
          assert.ok(geometry.every(([w, h]) => w > 0 && h > 0), name);
          first ||= geometry;
          assert.deepEqual(geometry, first, name);
          count++;
        });
        assert.equal(count, 14);
        return first;
      };
      await settings();
      const [rail] = await checkGeometry(['.sw-top', '.settings-nav', '.settings-nav > .shared-selection',
        '.setting-card:has(#setting-panel-recent)', '#setting-panel-recent + span']);
      assert.ok(rail[0] >= 184 && rail[0] <= 216, 'Settings column follows the responsive 184–216px rail');
      await library();
      const [bar] = await checkGeometry(['.titlebar', '.win-tabs', '.win-tabs > .shared-selection', '#library-filters > .shared-selection']);
      assert.equal(bar[1], 52);
    });

    await test('工作台导航顶栏 52px，七个独立工具窗顶栏 40px，无横向溢出', async () => {
      const windows = [
        { url: 'index.html', sel: '.titlebar', titleSel: '.brand b', label: '主工作台' },
        { url: 'index.html?tool=calendar', sel: '.titlebar', titleSel: '.brand b', label: '日历独立窗' },
        { url: 'index.html?tool=markdown', sel: '.titlebar', titleSel: '.brand b', label: 'Markdown 独立窗' },
        { url: 'ocr-window.html', sel: '.ocr-win-header', titleSel: '.ocr-win-brand h1', label: 'OCR 结果窗' },
        { url: 'text-tools.html', sel: '.utility-head', titleSel: '#tool-title', label: '文字工具窗' },
        { url: 'recorder.html', sel: '.rec-head', titleSel: '.rec-head h1', label: '录屏窗' },
        { url: 'stepshot.html', sel: '.ss-head', titleSel: '.ss-head h1', label: '步骤捕手窗' },
        { url: 'notes.html', sel: '.note-head', titleSel: '.note-title', label: '速记窗' }
      ];
      for (const w of windows) {
        await load(w.url, 1080, 720);
        const info = await client.evaluate(`(() => {
          const bar = document.querySelector(${JSON.stringify(w.sel)});
          const title = document.querySelector(${JSON.stringify(w.titleSel)});
          if (!bar) return { missing: true };
          const r = bar.getBoundingClientRect();
          return {
            height: Math.round(r.height),
            titleFontSize: title ? parseFloat(getComputedStyle(title).fontSize) : 0,
            overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth
          };
        })()`);
        assert.ok(!info.missing, `${w.label} missing titlebar ${w.sel}`);
        const height = w.url === 'index.html' ? 52 : 40;
        const size = w.url === 'index.html' ? 14 : w.url === 'recorder.html' ? 15 : 13.5;
        assert.equal(info.height, height, w.label + ' titlebar height');
        assert.equal(info.titleFontSize, size, w.label + ' title font');
        assert.ok(info.overflowX <= 1, `${w.label} has horizontal overflow ${info.overflowX}px`);
      }
    });
  } finally {
    if (client) await client.close().catch(() => {});
    server.close();
  }

  console.log(`\n========== Phase 2 验收: ${pass} 通过 / ${fail} 失败 ==========`);
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
