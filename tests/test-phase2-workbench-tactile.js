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

    await test('主工作台与设置页：温润卡片、瓷白浮起胶囊（告别纯黑块）、矿晶小标、奶油提示胶囊、开关/滑杆交互', async () => {
      await client.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
      await load('index.html', 1200, 820);
      await client.evaluate('document.querySelector(".nav-item[data-page=\\"settings\\"]").click(); true');
      await wait(160);

      const mistLight = await client.evaluate(`(() => {
        const titlebar = document.querySelector('.titlebar');
        const scene = document.querySelector('.glass-scene');
        const sidebar = document.querySelector('.sidebar');
        const activeNav = document.querySelector('.nav-item.is-active');
        const sharedSel = document.querySelector('.nav > .shared-selection');
        const navBadge = document.querySelector('.nav-item[data-page="shelf"] > [data-icon]');
        const setTab = document.querySelector('.settings-nav button.is-active');
        const card = document.querySelector('#page-settings .setting-card:not([hidden])');
        const settingBadge = card.querySelector('.setting-badge');
        const sw = document.querySelector('#setting-panel-recent').closest('.suira-switch');
        const swTrack = sw.querySelector('.suira-switch-track');
        const range = document.getElementById('setting-panel-material');
        const themeBtns = Array.from(document.querySelectorAll('#theme-presets button')).map(b => ({
          h: Math.round(b.getBoundingClientRect().height),
          overflow: b.scrollWidth > b.clientWidth + 1
        }));
        // Switch to shortcuts tab to inspect warm cream notice pill
        document.querySelector('[data-setting-tab="shortcuts"]').click();
        const notice = document.getElementById('shortcut-policy-status');
        const noticeCs = getComputedStyle(notice);
        // Switch to library to inspect primary-btn and segmented filters
        document.querySelector('.nav-item[data-page="library"]').click();
        const primaryBtn = document.getElementById('library-capture');
        const primaryCs = getComputedStyle(primaryBtn);
        const activeChip = document.querySelector('#library-filters .chip.is-active');
        const chipSel = document.querySelector('#library-filters > .shared-selection');
        const chipCs = getComputedStyle(chipSel || activeChip);
        // Back to settings general
        document.querySelector('.nav-item[data-page="settings"]').click();
        document.querySelector('[data-setting-tab="general"]').click();
        const mutedEl = document.querySelector('#page-settings .setting-row small');
        return {
          titlebarH: Math.round(titlebar.getBoundingClientRect().height),
          sceneBg: getComputedStyle(scene).backgroundColor,
          sidebarBackdrop: getComputedStyle(sidebar).backdropFilter,
          sidebarW: Math.round(sidebar.getBoundingClientRect().width),
          navActiveBg: getComputedStyle(sharedSel || activeNav).backgroundColor,
          navBadgeW: Math.round(navBadge.getBoundingClientRect().width),
          navBadgeH: Math.round(navBadge.getBoundingClientRect().height),
          setTabBg: getComputedStyle(setTab).backgroundColor,
          cardRadius: getComputedStyle(card).borderRadius,
          cardShadow: getComputedStyle(card).boxShadow,
          settingBadgeW: Math.round(settingBadge.getBoundingClientRect().width),
          swChecked: document.getElementById('setting-panel-recent').checked,
          swTrackBg: getComputedStyle(swTrack).backgroundColor,
          rangePct: range.style.getPropertyValue('--range-pct'),
          themeBtns,
          noticeBg: noticeCs.backgroundColor,
          noticeInk: noticeCs.color,
          noticeRadius: parseFloat(noticeCs.borderRadius),
          primaryBg: primaryCs.backgroundColor,
          primaryInk: primaryCs.color,
          chipActiveBg: chipCs.backgroundColor,
          inkColor: getComputedStyle(document.body).color,
          mutedColor: getComputedStyle(mutedEl).color,
          cardBg: getComputedStyle(card).backgroundColor,
          numVariant: getComputedStyle(document.getElementById('setting-days')).fontVariantNumeric
        };
      })()`);

      assert.equal(mistLight.titlebarH, 40, `main titlebar height should be 40px, got ${mistLight.titlebarH}`);
      assert.equal(mistLight.sceneBg, 'rgb(252, 252, 252)', 'Mist reading canvas must remain rgb(252, 252, 252)');
      assert.equal(mistLight.sidebarBackdrop, 'none', 'Sidebar must remain matte');
      assert.equal(mistLight.cardRadius, '14px', `Card radius should be 14px, got ${mistLight.cardRadius}`);
      assert.notEqual(mistLight.cardShadow, 'none', 'Card must have subtle porcelain shadow');
      assert.notEqual(mistLight.navActiveBg, 'rgb(24, 24, 27)', 'Active nav capsule must not be harsh pure black');
      assert.notEqual(mistLight.setTabBg, 'rgb(24, 24, 27)', 'Active settings tab must not be harsh pure black');
      assert.notEqual(mistLight.chipActiveBg, 'rgb(24, 24, 27)', 'Active library chip must not be harsh pure black');
      assert.notEqual(mistLight.primaryBg, 'rgb(24, 24, 27)', 'Primary button in Mist must use warm tactile accent instead of harsh pure black');
      assert.equal(mistLight.swChecked, true);
      assert.notEqual(mistLight.swTrackBg, 'rgb(24, 24, 27)', 'Checked switch track in Mist must not be harsh pure black');
      assert.equal(mistLight.navBadgeW, 26);
      assert.equal(mistLight.navBadgeH, 26);
      assert.equal(mistLight.settingBadgeW, 24);
      assert.ok(mistLight.rangePct.endsWith('%'), `range --range-pct should be synced, got "${mistLight.rangePct}"`);
      assert.ok(mistLight.noticeRadius >= 20, `notice pill must be rounded, got ${mistLight.noticeRadius}`);
      assert.ok(mistLight.themeBtns.every((b) => b.h <= 46 && !b.overflow), `theme preset buttons overflowed: ${JSON.stringify(mistLight.themeBtns)}`);
      assert.match(mistLight.numVariant, /tabular-nums/);

      // WCAG contrast checks in Mist Light
      assert.ok(contrast(mistLight.inkColor, mistLight.cardBg) >= 4.5, 'Body ink contrast >= 4.5:1');
      assert.ok(contrast(mistLight.mutedColor, mistLight.cardBg) >= 4.5, `Muted text contrast < 4.5:1 (${mistLight.mutedColor} on ${mistLight.cardBg})`);
      assert.ok(contrast(mistLight.primaryInk, mistLight.primaryBg) >= 4.5, 'Primary button contrast >= 4.5:1');
      assert.ok(contrast(mistLight.noticeInk, mistLight.noticeBg) >= 4.5, 'Warm cream notice pill contrast >= 4.5:1');

      // Real switch & range interaction
      const interacted = await client.evaluate(`(() => {
        const cb = document.getElementById('setting-panel-recent');
        const before = cb.checked;
        cb.closest('label').click();
        const after = cb.checked;
        const rng = document.getElementById('setting-panel-material');
        rng.value = '3';
        rng.dispatchEvent(new Event('input', { bubbles: true }));
        return { before, after, pct: rng.style.getPropertyValue('--range-pct') };
      })()`);
      assert.equal(interacted.before, true);
      assert.equal(interacted.after, false);
      assert.equal(interacted.pct, '100%');
    });

    await test('WCAG AA 非文字控件与激活胶囊对比度 >= 3.0:1、正文对比度 >= 4.5:1（浅色/深色 Mist 与全预设）', async () => {
      const checkScheme = async (scheme, preset) => {
        await client.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
        await client.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(preset)}; document.documentElement.dataset.accentSource = 'preset'; true`);
        await wait(80);
        const probe = await client.evaluate(`(() => {
          document.querySelector('.nav-item[data-page="settings"]').click();
          document.querySelector('[data-setting-tab="general"]').click();
          // Ensure #setting-panel-compact is unchecked to test OFF-state switch contrast
          const offCb = document.getElementById('setting-panel-compact');
          if (offCb.checked) offCb.click();
          const card = document.querySelector('#page-settings .setting-card:not([hidden])');
          const offTrack = offCb.closest('.suira-switch').querySelector('.suira-switch-track');
          const offThumb = offCb.closest('.suira-switch').querySelector('.suira-switch-thumb');
          const sidebar = document.querySelector('.sidebar');
          const activeNav = document.querySelector('.nav > .shared-selection') || document.querySelector('.nav-item.is-active');
          const setNav = document.querySelector('.settings-nav');
          const activeSetTab = document.querySelector('.settings-nav button.is-active');
          const selectTrigger = card.querySelector('.glass-select-trigger') || document.getElementById('setting-theme');
          const muted = card.querySelector('.setting-row small');
          // Resolve range unfilled track & primary action color via temporary probe nodes
          const resolveToken = (prop) => {
            const el = document.createElement('span');
            el.style.cssText = 'position:fixed;left:-9999px;color:var(' + prop + ')';
            card.appendChild(el);
            const c = getComputedStyle(el).color;
            el.remove();
            return c;
          };
          const rangeTrackColor = resolveToken('--primitive-range-track');
          const rangeFillColor = resolveToken('--primitive-range-fill');
          const actionBgColor = resolveToken('--wb-action-bg');
          const actionInkColor = resolveToken('--wb-action-ink');
          const cardCs = getComputedStyle(card);
          const offTrackCs = getComputedStyle(offTrack);
          const offThumbCs = getComputedStyle(offThumb);
          const sidebarCs = getComputedStyle(sidebar);
          const activeNavCs = getComputedStyle(activeNav);
          const setNavCs = getComputedStyle(setNav);
          const activeSetTabCs = getComputedStyle(activeSetTab);
          const selectCs = getComputedStyle(selectTrigger);
          // Switch to library to inspect segmented filter capsule
          document.querySelector('.nav-item[data-page="library"]').click();
          const filterTrack = document.getElementById('library-filters');
          const activeChip = filterTrack.querySelector(':scope > .shared-selection') || filterTrack.querySelector('.chip.is-active');
          const filterTrackCs = getComputedStyle(filterTrack);
          const activeChipCs = getComputedStyle(activeChip);
          // Switch back to settings
          document.querySelector('.nav-item[data-page="settings"]').click();
          return {
            cardBg: cardCs.backgroundColor,
            ink: getComputedStyle(document.body).color,
            muted: getComputedStyle(muted).color,
            offTrackBg: offTrackCs.backgroundColor,
            offThumbBg: offThumbCs.backgroundColor,
            rangeTrackColor,
            rangeFillColor,
            actionBgColor,
            actionInkColor,
            selectBorder: selectCs.borderTopColor,
            sidebarBg: sidebarCs.backgroundColor,
            activeNavBg: activeNavCs.backgroundColor,
            activeNavBorder: activeNavCs.borderTopColor,
            setNavBg: setNavCs.backgroundColor,
            activeSetTabBg: activeSetTabCs.backgroundColor,
            activeSetTabBorder: activeSetTabCs.borderTopColor,
            filterTrackBg: filterTrackCs.backgroundColor,
            activeChipBg: activeChipCs.backgroundColor,
            activeChipBorder: activeChipCs.borderTopColor
          };
        })()`);

        const fallback = scheme === 'dark' ? { r: 19, g: 19, b: 21, a: 1 } : { r: 252, g: 252, b: 252, a: 1 };
        const ratios = {
          inkText: contrast(probe.ink, probe.cardBg, fallback),
          mutedText: contrast(probe.muted, probe.cardBg, fallback),
          primaryBtnText: contrast(probe.actionInkColor, probe.actionBgColor, fallback),
          switchOffTrack: contrast(probe.offTrackBg, probe.cardBg, fallback),
          switchOffThumb: contrast(probe.offThumbBg, probe.offTrackBg, fallback),
          rangeTrack: contrast(probe.rangeTrackColor, probe.cardBg, fallback),
          rangeAccent: contrast(probe.rangeFillColor, probe.cardBg, fallback),
          selectBorder: contrast(probe.selectBorder, probe.cardBg, fallback),
          navCapsuleVsRail: contrast(probe.activeNavBorder, probe.sidebarBg, fallback),
          navCapsuleVsFill: contrast(probe.activeNavBorder, probe.activeNavBg, fallback),
          setTabCapsuleVsTrack: contrast(probe.activeSetTabBorder, probe.setNavBg, fallback),
          filterCapsuleVsTrack: contrast(probe.activeChipBorder, probe.filterTrackBg, fallback)
        };
        assert.ok(ratios.inkText >= 4.5, `${preset}/${scheme} inkText ${ratios.inkText.toFixed(2)}:1 < 4.5`);
        assert.ok(ratios.mutedText >= 4.5, `${preset}/${scheme} mutedText ${ratios.mutedText.toFixed(2)}:1 < 4.5`);
        assert.ok(ratios.primaryBtnText >= 4.5, `${preset}/${scheme} primaryBtnText ${ratios.primaryBtnText.toFixed(2)}:1 < 4.5`);
        for (const key of ['switchOffTrack', 'switchOffThumb', 'rangeTrack', 'rangeAccent', 'selectBorder', 'navCapsuleVsRail', 'navCapsuleVsFill', 'setTabCapsuleVsTrack', 'filterCapsuleVsTrack']) {
          assert.ok(ratios[key] >= 3.0, `${preset}/${scheme} ${key} ${ratios[key].toFixed(2)}:1 < 3.0 (${JSON.stringify(probe)})`);
        }
        return ratios;
      };

      const report = {};
      for (const scheme of ['light', 'dark']) {
        for (const preset of ['mist', 'xuan', 'ink', 'paper', 'pine', 'midnight', 'wallpaper']) {
          report[`${preset}-${scheme}`] = await checkScheme(scheme, preset);
        }
      }
      await client.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
      await client.evaluate('document.documentElement.dataset.theme = "mist"; true');
      const fmt = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Number(v.toFixed(2))]));
      console.log('    [Contrast Mist Light]', JSON.stringify(fmt(report['mist-light'])));
      console.log('    [Contrast Mist Dark ]', JSON.stringify(fmt(report['mist-dark'])));
    });

    await test('键盘 Tab :focus-visible 焦点环对比度 >= 3.0:1（6 套主题预设 × 明暗 12 种组合，真实 Chromium 键盘聚焦）', async () => {
      const dispatchTab = async () => {
        await client.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'Tab',
          code: 'Tab',
          windowsVirtualKeyCode: 9,
          nativeVirtualKeyCode: 9
        });
        await client.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Tab',
          code: 'Tab',
          windowsVirtualKeyCode: 9,
          nativeVirtualKeyCode: 9
        });
        await wait(30);
      };

      const focusReport = {};
      for (const scheme of ['light', 'dark']) {
        await client.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
        const fallback = scheme === 'dark' ? { r: 19, g: 19, b: 21, a: 1 } : { r: 252, g: 252, b: 252, a: 1 };
        for (const preset of ['mist', 'xuan', 'ink', 'paper', 'pine', 'midnight', 'wallpaper']) {
          await client.evaluate(`(() => {
            document.documentElement.dataset.theme = ${JSON.stringify(preset)};
            document.documentElement.dataset.accentSource = 'preset';
            document.querySelector('.nav-item[data-page="settings"]').click();
            document.querySelector('[data-setting-tab="general"]').click();
            document.querySelector('.nav-item[data-page="settings"]').focus();
            return true;
          })()`);
          await wait(50);

          // Real keyboard Tab from sidebar Settings item to active settings tab (通用与外观)
          await dispatchTab();
          const tabProbe = await client.evaluate(`(() => {
            const activeTab = document.querySelector('.settings-nav button.is-active');
            const setNav = document.querySelector('.settings-nav');
            const cs = getComputedStyle(activeTab);
            return {
              isFocused: document.activeElement === activeTab,
              focusVisible: activeTab.matches(':focus-visible'),
              outlineStyle: cs.outlineStyle,
              outlineWidth: parseFloat(cs.outlineWidth),
              outlineOffset: parseFloat(cs.outlineOffset),
              outlineColor: cs.outlineColor,
              activeBorderColor: cs.borderTopColor,
              trackBg: getComputedStyle(setNav).backgroundColor
            };
          })()`);

          assert.equal(tabProbe.isFocused, true, `${preset}/${scheme} Tab did not focus .settings-nav button.is-active`);
          assert.equal(tabProbe.focusVisible, true, `${preset}/${scheme} .settings-nav button.is-active did not match :focus-visible`);
          assert.equal(tabProbe.outlineStyle, 'solid', `${preset}/${scheme} tab outlineStyle expected solid`);
          assert.ok(tabProbe.outlineWidth >= 2, `${preset}/${scheme} tab outlineWidth ${tabProbe.outlineWidth} < 2`);
          assert.ok(tabProbe.outlineOffset >= 2, `${preset}/${scheme} tab outlineOffset ${tabProbe.outlineOffset} < 2`);
          assert.notEqual(tabProbe.outlineColor, tabProbe.activeBorderColor, `${preset}/${scheme} focus ring should remain visually distinct from active capsule border`);

          // Real keyboard Tab from #setting-panel-compact to #setting-panel-recent (面板最近内容)
          await client.evaluate(`(() => {
            const prev = document.getElementById('setting-panel-compact');
            prev.scrollIntoView({ block: 'center' });
            prev.focus();
            return true;
          })()`);
          await wait(30);
          await dispatchTab();
          const switchProbe = await client.evaluate(`(() => {
            const cb = document.getElementById('setting-panel-recent');
            const track = cb.closest('.suira-switch').querySelector('.suira-switch-track');
            const card = cb.closest('.setting-card');
            const cs = getComputedStyle(track);
            return {
              isFocused: document.activeElement === cb,
              focusVisible: cb.matches(':focus-visible'),
              outlineStyle: cs.outlineStyle,
              outlineWidth: parseFloat(cs.outlineWidth),
              outlineOffset: parseFloat(cs.outlineOffset),
              outlineColor: cs.outlineColor,
              cardBg: getComputedStyle(card).backgroundColor
            };
          })()`);

          assert.equal(switchProbe.isFocused, true, `${preset}/${scheme} Tab did not focus #setting-panel-recent`);
          assert.equal(switchProbe.focusVisible, true, `${preset}/${scheme} #setting-panel-recent did not match :focus-visible`);
          assert.equal(switchProbe.outlineStyle, 'solid', `${preset}/${scheme} switch outlineStyle expected solid`);
          assert.ok(switchProbe.outlineWidth >= 2, `${preset}/${scheme} switch outlineWidth ${switchProbe.outlineWidth} < 2`);
          assert.ok(switchProbe.outlineOffset >= 2, `${preset}/${scheme} switch outlineOffset ${switchProbe.outlineOffset} < 2`);

          const tabVsTrack = contrast(tabProbe.outlineColor, tabProbe.trackBg, fallback);
          const switchVsCard = contrast(switchProbe.outlineColor, switchProbe.cardBg, fallback);
          assert.ok(tabVsTrack >= 3.0, `${preset}/${scheme} tab :focus-visible outline ${tabProbe.outlineColor} vs track ${tabProbe.trackBg} = ${tabVsTrack.toFixed(2)}:1 < 3.0`);
          assert.ok(switchVsCard >= 3.0, `${preset}/${scheme} switch :focus-visible outline ${switchProbe.outlineColor} vs card ${switchProbe.cardBg} = ${switchVsCard.toFixed(2)}:1 < 3.0`);

          focusReport[`${preset}/${scheme}`] = {
            outline: switchProbe.outlineColor,
            switchVsCard: Number(switchVsCard.toFixed(2)),
            tabVsTrack: Number(tabVsTrack.toFixed(2))
          };
        }
      }
      await client.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
      await client.evaluate('document.documentElement.dataset.theme = "mist"; true');
      for (const [k, v] of Object.entries(focusReport)) {
        console.log(`    [Focus-Visible ${k.padEnd(15)}] switch/card=${v.switchVsCard}:1  tab/track=${v.tabVsTrack}:1  outline=${v.outline}`);
      }
    });

    await test('多预设结构统一：6 套主题预设与明暗模式共享统一圆角、侧栏宽、顶栏高与胶囊结构', async () => {
      const presets = ['mist', 'xuan', 'ink', 'paper', 'pine', 'midnight', 'wallpaper'];
      const snapshots = [];
      for (const scheme of ['light', 'dark']) {
        await client.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-color-scheme', value: scheme }]
        });
        for (const preset of presets) {
          await client.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(preset)}; document.documentElement.dataset.accentSource = 'preset'; true`);
          await wait(50);
          const snap = await client.evaluate(`(() => {
            const card = document.querySelector('#page-settings .setting-card');
            const titlebar = document.querySelector('.titlebar');
            const sidebar = document.querySelector('.sidebar');
            const setTab = document.querySelector('.settings-nav button.is-active');
            const notice = document.getElementById('shortcut-policy-status');
            return {
              preset: document.documentElement.dataset.theme,
              titlebarH: Math.round(titlebar.getBoundingClientRect().height),
              sidebarW: Math.round(sidebar.getBoundingClientRect().width),
              cardRadius: getComputedStyle(card).borderRadius,
              tabRadius: getComputedStyle(setTab).borderRadius,
              cardBg: getComputedStyle(card).backgroundColor,
              ink: getComputedStyle(document.body).color,
              noticeBg: getComputedStyle(notice).backgroundColor,
              noticeInk: getComputedStyle(notice).color
            };
          })()`);
          snapshots.push({ scheme, ...snap });
          assert.equal(snap.titlebarH, 40, `${preset}/${scheme} titlebar height mismatch`);
          assert.equal(snap.sidebarW, 184, `${preset}/${scheme} sidebar width mismatch`);
          assert.equal(snap.cardRadius, '14px', `${preset}/${scheme} card radius mismatch`);
          assert.equal(snap.tabRadius, '9px', `${preset}/${scheme} settings tab radius mismatch`);
          const canvasFallback = scheme === 'dark' ? { r: 19, g: 19, b: 21, a: 1 } : { r: 252, g: 252, b: 252, a: 1 };
          const noticeCr = contrast(snap.noticeInk, snap.noticeBg, canvasFallback);
          assert.ok(noticeCr >= 4.5, `${preset}/${scheme} notice contrast ${noticeCr.toFixed(2)}:1 < 4.5:1`);
        }
      }
      await client.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
      assert.equal(snapshots.length, 12);
    });

    await test('全站顶栏 40px 统一：主工作台、日历、Markdown、OCR 窗、文字工具、录屏、步骤捕手、速记全部对齐 40px', async () => {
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
        assert.ok(Math.abs(info.height - 40) <= 1, `${w.label} titlebar height expected 40px, got ${info.height}px`);
        assert.ok(info.titleFontSize >= 13 && info.titleFontSize <= 14.5, `${w.label} title font-size expected ~13.5px, got ${info.titleFontSize}px`);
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
