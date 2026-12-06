'use strict';

/**
 * Verification suite for the UI/UX Design Specification (docs/design/UI-DESIGN-SYSTEM-SPEC.md)
 * derived from Michael Filipiuk's design principles & tips.
 *
 * Covers:
 * 1. Middle truncation for long file names (preserving extension & version suffix)
 * 2. Checkbox label association & clickable hit-area ergonomics
 * 3. Deferred form validation ("don't show an error while someone is still typing")
 * 4. Restrained dark mode contrast (softened contrast while maintaining WCAG AA >= 4.5:1)
 * 5. Ring-instead-of-border on shadowed cards + forced-colors fallback
 * 6. Sidebar & list column header optical left-edge alignment
 * 7. Toolbar belongs to the list, not to the tabs (DOM & layout order)
 * 8. Card title-to-description proximity & turn-based item spacing
 * 9. Real headless Chrome behavioral verification (middle truncation, checkbox label toggle, deferred validation)
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { connect } = require('../tools/runtime-client');
const tokenLint = require('../tools/token-lint');
const themeTool = require('../tools/theme-css');
const FileName = require('../src/components/filename-format');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
];
const CHROME = CHROME_CANDIDATES.find((c) => fs.existsSync(c));

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${name}\n    ${err.stack || err.message}`);
  }
}

function parseHex(hex) {
  const m = String(hex).trim().match(/^#([0-9a-f]{6})$/i);
  assert.ok(m, `Expected 6-digit hex color, got: ${hex}`);
  const n = parseInt(m[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function luminance({ r, g, b }) {
  const lin = (v) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(a, b) {
  const l1 = luminance(parseHex(a));
  const l2 = luminance(parseHex(b));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

async function freePort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ttf': 'font/ttf'
};

function startServer(mocks = {}) {
  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    const rel = decodeURIComponent(parsed.pathname).replace(/^\/+/, '');
    if (rel === '__mock.js') {
      const page = parsed.searchParams.get('page') || '';
      res.writeHead(200, { 'Content-Type': MIME['.js'] });
      res.end(mocks[page] || '');
      return;
    }
    const candidates = [path.join(ROOT, 'src', rel), path.join(ROOT, rel)];
    const filePath = candidates.find((p) => p.startsWith(ROOT) && fs.existsSync(p) && fs.statSync(p).isFile());
    if (!filePath) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    if (ext === '.html' && mocks[rel]) {
      const html = fs.readFileSync(filePath, 'utf8');
      res.end(html.replace('<head>', `<head><script src="/__mock.js?page=${encodeURIComponent(rel)}"></script>`));
      return;
    }
    res.end(fs.readFileSync(filePath));
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: server.address().port })));
}

(async () => {
  console.log('\n== 随序 SUIRA 设计规范专项验证（Michael Filipiuk 9 项准则） ==');

  await test('文档存在且包含全部 9 项实战准则与落地矩阵', () => {
    const doc = read('docs/design/UI-DESIGN-SYSTEM-SPEC.md');
    for (const phrase of [
      'truncate long file names in the middle',
      "clicking a checkbox's label should tick the box",
      "don't show an error while someone is still typing",
      'dark mode needs less contrast than you think',
      'use a ring instead of a border',
      'line the section headers up with the icons',
      'the toolbar belongs to the list, not to the tabs',
      "a card's title belongs with its description",
      'space an AI chat by turn'
    ]) {
      assert.ok(doc.includes(phrase), `Spec doc missing tip quote: ${phrase}`);
    }
  });

  await test('1. 文件名中间截断：保留开头与扩展名/版本后缀，不丢失文件类型', () => {
    const pdf = FileName.truncateMiddleFileName('2026_Q4_Product_Architecture_Review_Final_v3.pdf', 26);
    assert.ok(pdf.includes('…'), 'Long file name must include middle ellipsis');
    assert.ok(pdf.startsWith('2026_Q4'), `Expected recognizable prefix, got: ${pdf}`);
    assert.ok(pdf.endsWith('.pdf'), `Must preserve .pdf extension, got: ${pdf}`);
    assert.ok(Array.from(pdf).length <= 26, `Expected <= 26 chars, got ${Array.from(pdf).length}: ${pdf}`);

    const compound = FileName.truncateMiddleFileName('suira-desktop-release-bundle-win32-x64.tar.gz', 24);
    assert.ok(compound.endsWith('.tar.gz'), `Must preserve compound .tar.gz extension, got: ${compound}`);

    const short = FileName.truncateMiddleFileName('notes.md', 24);
    assert.equal(short, 'notes.md', 'Short file name should remain untouched');

    const noExt = FileName.truncateMiddleFileName('README_VERY_LONG_CONFIGURATION_DOCUMENT', 18);
    assert.ok(noExt.includes('…') && noExt.startsWith('README') && noExt.endsWith('UMENT'));

    const multi = FileName.formatFileLabel('Quarterly_Financial_Statement_2026.xlsx、Executive_Summary_Deck_Final.pptx', 30);
    assert.ok(multi.includes('.xlsx') && multi.includes('.pptx'), `Multi-file label must keep both extensions: ${multi}`);

    for (const htmlFile of ['src/index.html', 'src/clipboardbar.html', 'src/island.html']) {
      assert.ok(read(htmlFile).includes('components/filename-format.js'), `${htmlFile} must load filename-format.js`);
    }
  });

  await test('2. 复选框标签联动：套壳窗口顶栏与主窗口开关标签均关联控件且具可点击指针', () => {
    const overlayHtml = read('src/overlay.html');
    assert.ok(
      overlayHtml.includes('<label class="beautify-row-label" for="beautify-chrome">窗口顶栏</label>'),
      'overlay.html beautify-chrome row label must associate with #beautify-chrome'
    );
    const styles = read('src/styles.css');
    assert.ok(styles.includes('label.setting-row:has(input[type="checkbox"]) { cursor: pointer; user-select: none; }'));
    assert.ok(styles.includes('.completed-filter') && styles.includes('cursor:pointer; user-select:none;'));
  });

  await test('3. 输入进行中不抛红错：仅在失焦/提交展示错误，重输入即清除', () => {
    const appJs = read('src/app.js');
    assert.ok(appJs.includes('bindDeferredUrlValidation'), 'app.js must bind deferred blur validation');
    assert.ok(appJs.includes('input.onblur = () =>'), 'openModal must defer mismatch error until blur/submit');
    assert.ok(appJs.includes("input.removeAttribute('aria-invalid')"), 'input edits must clear aria-invalid');
    const wsJs = read('src/workspace.js');
    assert.ok(wsJs.includes("subUrlInput.addEventListener('blur'"), 'calendar subscription URL must validate on blur');
  });

  await test('4. 深色模式柔和对比度：降低炫光与硬边同时严守 WCAG AA (>= 4.5:1) 且不破坏生成色阶', () => {
    const theme = read('src/theme.css');
    assert.ok(themeTool.isCurrent(theme), 'Generated theme scales must stay current');
    const lintErrors = tokenLint.lint();
    assert.equal(lintErrors.length, 0, `token-lint must pass with zero hardcoded color literals: ${JSON.stringify(lintErrors)}`);

    const darkStart = theme.indexOf('--t3-canvas: #131315;');
    assert.ok(darkStart > 0, 'Dark Mist tokens block must exist');
    const darkBlock = theme.slice(darkStart, darkStart + 1000);
    const pick = (name) => {
      const m = darkBlock.match(new RegExp(`${name}:\\s*(#[0-9a-f]{6})`, 'i'));
      assert.ok(m, `Missing dark token ${name}`);
      return m[1];
    };

    const card = pick('--t3-card');
    const ink = pick('--t3-ink');
    const secondary = pick('--t3-secondary');
    const muted = pick('--t3-muted');
    const accent = pick('--t3-accent');
    const onAccent = pick('--t3-on-accent');

    // Softer than harsh #f5f5f5 / #ffffff while preserving strong readability
    assert.notEqual(ink.toLowerCase(), '#ffffff');
    assert.notEqual(ink.toLowerCase(), '#f5f5f5');
    assert.ok(contrast(ink, card) >= 10, `Dark primary ink contrast should be >= 10, got ${contrast(ink, card).toFixed(2)}`);
    assert.ok(contrast(secondary, card) >= 7, `Dark secondary ink contrast should be >= 7, got ${contrast(secondary, card).toFixed(2)}`);
    assert.ok(contrast(muted, card) >= 4.5, `Dark muted ink contrast must pass WCAG AA (>= 4.5), got ${contrast(muted, card).toFixed(2)}`);
    assert.ok(contrast(accent, onAccent) >= 10, `Dark primary button contrast must be >= 10, got ${contrast(accent, onAccent).toFixed(2)}`);
  });

  await test('5. 带阴影卡片用 Ring 替 Border，且在 forced-colors 下有实边无障碍兜底', () => {
    const theme = read('src/theme.css');
    assert.ok(theme.includes('--tier-paper-card-ring-shadow:'), 'theme.css must define ring-merged card shadow token');
    const wb = read('src/workbench-surface.css');
    assert.ok(wb.includes('border:0; box-shadow:0 0 0 1px var(--wb-tactile-card-edge), var(--wb-tactile-card-shadow)'), 'workbench cards must use ring shadow without border');
    assert.ok(wb.includes('@media(forced-colors:active){.liquid-ui.workbench :is(.setting-card,.summary-card,.trail-row,.library-card){border:1px solid CanvasText}}'));
    const mist = read('src/workspace-mist.css');
    assert.ok(mist.includes('box-shadow: var(--tier-paper-card-ring-shadow)'), 'Mist cards must use ring shadow token');
  });

  await test('6. 侧边栏品牌/标题与导航图标对齐；任务匣列头与任务行左基线对齐', () => {
    const wb = read('src/workbench-surface.css');
    // Sidebar padding-left 10px + nav-item padding-left 12px = 22px (space-1 * 5.5)
    assert.ok(wb.includes('padding:0 var(--space-3) 0 calc(var(--space-1) * 5.5)'), 'Brand mark must align to 22px nav icon axis');
    assert.ok(wb.includes('.liquid-ui.workbench .sidebar-label { padding:0 var(--space-3) var(--space-2); }'));
    // Task column head, filters, and task row share var(--space-3) left inset
    assert.ok(wb.includes('.liquid-ui.workbench .column-head { display:flex; align-items:baseline; gap:var(--space-2); padding:0 0 var(--space-3) var(--space-3);'));
    assert.ok(wb.includes('.task-filters { display:flex; gap:var(--space-4); margin:0 0 var(--space-3); padding:0 var(--space-3);'));
  });

  await test('7. 工具栏归属列表而非标签页：任务匣状态标签位于搜索框上方', () => {
    const html = read('src/index.html');
    const filtersIdx = html.indexOf('class="task-filters"');
    const searchIdx = html.indexOf('class="task-search"');
    const listIdx = html.indexOf('class="task-list"');
    assert.ok(filtersIdx > 0 && searchIdx > 0 && listIdx > 0);
    assert.ok(filtersIdx < searchIdx && searchIdx < listIdx, 'task-filters (tabs) must precede task-search (toolbar), which directly precedes task-list');
  });

  await test('8. 卡片标题紧贴正文 + 按轮次留白', () => {
    const wb = read('src/workbench-surface.css');
    assert.ok(wb.includes('.liquid-ui.workbench .library-card .shelf-text { font-size:13px; margin-top:calc(var(--space-1) * 1.5); }'));
    assert.ok(wb.includes('.liquid-ui.workbench .shelf-text { margin:calc(var(--space-1) * 1.5) 0 0;'));
    const prim = read('src/ui-primitives.css');
    assert.ok(prim.includes('margin-top: var(--space-3);'), 'Empty state action must separate cleanly from title+desc group');
  });

  if (CHROME) {
    await test('9. 真实无头浏览器验证：文件名中间截断渲染、复选框标签点击切换、确认弹窗输入期不报错', async () => {
      const INDEX_MOCK = `(() => {
        const on = () => () => {};
        const noop = async () => ({ ok: true });
        const settings = {
          theme: 'light', themePreset: 'mist', accentSource: 'preset', panelMaterial: 'liquid',
          recordClipboard: true, sensitiveHint: true, pasteOnSelect: false, encryptLocal: true,
          panelCompact: false, panelRecent: true, selectionEnabled: false, snippetExpanderEnabled: false,
          translateProvider: 'openai', translateBaseUrl: ''
        };
        const fileItem = {
          id: 'f1', kind: 'files',
          title: '2026_Q4_Quarterly_Financial_Architecture_Report_Final_v3.pdf',
          text: 'C:\\\\docs\\\\report.pdf', filePath: 'C:\\\\docs\\\\report.pdf', createdAt: Date.now()
        };
        const task = { id: 't1', title: '设计验证', done: false, itemIds: ['f1'], items: [fileItem] };
        window.suira = {
          window: { minimize: noop, maximize: noop, close: noop, isMaximized: async () => false, onMaximized: on, resetSize: noop },
          app: { version: async () => '0.2.72', info: async () => ({ version: '0.2.72', platform: 'win32' }), openDataDir: noop, exportDiag: noop, onToast: on, onNavigate: on },
          ocr: { onProgress: on },
          settings: {
            get: async () => ({ ...settings }),
            update: async (patch) => { Object.assign(settings, patch); return { ok: true, settings: { ...settings } }; },
            onChanged: on
          },
          theme: { get: async () => ({ theme: 'light', themePreset: 'mist', accentSource: 'preset' }), set: async (p) => ({ ok: true, ...p }), onChanged: on },
          content: { list: async () => [fileItem], addText: noop, remove: noop, undoRemove: noop, togglePin: noop, setTags: noop, onChanged: on },
          tasks: { list: async () => [task], create: noop, addItem: noop, removeItem: noop, onChanged: on },
          executions: { list: async () => [], onChanged: on },
          actions: { list: async () => [], run: noop },
          recipes: { list: async () => [], save: noop, remove: noop, test: noop },
          shortcuts: { list: async () => ({ bindings: {}, status: {} }), update: noop, reset: noop, onChanged: on },
          translate: { status: async () => ({ ok: true, provider: 'openai', targets: [] }), models: async () => ({ ok: true, models: [] }), test: noop, clearKey: noop },
          voice: { status: async () => ({ ok: true, provider: 'deepseek' }), open: noop },
          snippets: { list: async () => [], save: noop, remove: noop },
          colors: { history: async () => [] },
          lanShare: { status: async () => ({ running: false }), toggle: async () => ({ ok: true, running: false }) },
          scripts: { run: noop },
          windowSnap: { apply: noop, layout: noop, focusMode: noop },
          updates: { check: async () => ({ phase: 'idle', current: '0.2.72' }), onState: on },
          quick: { show: noop, showMain: noop, onNavigate: on },
          workspace: {
            open: noop, list: async () => [], save: noop, remove: noop, importIcs: noop, exportIcs: noop,
            openedFile: async () => '', openLink: noop, calendarDraft: async () => [], onCalendarDraft: on, onChanged: on
          },
          panel: { state: async () => ({ keys: [], tools: [], actions: [] }), onChanged: on },
          selection: { exclusions: async () => [], saveExclusions: noop }
        };
      })();`;

      const { server, port } = await startServer({ 'index.html': INDEX_MOCK });
      const debugPort = await freePort();
      const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-design-spec-'));
      const chrome = spawn(CHROME, [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${userDataDir}`,
        `http://127.0.0.1:${port}/index.html`
      ], { stdio: 'ignore' });

      try {
        let target = null;
        for (let i = 0; i < 60 && !target; i += 1) {
          await wait(120);
          try {
            const resp = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
            const list = await resp.json();
            target = list.find((t) => t.type === 'page' && String(t.url).includes('index.html'));
          } catch {}
        }
        assert.ok(target, 'Headless browser page target should open');
        const cdp = await connect(debugPort, (t) => t.type === 'page' && String(t.url).includes('index.html'));
        try {
          let ready = false;
          for (let i = 0; i < 60 && !ready; i += 1) {
            ready = await cdp.evaluate(`Boolean(document.querySelector('.task-filters') && document.querySelector('#task-items .shelf-card-head b'))`);
            if (!ready) await wait(100);
          }
          assert.ok(ready, 'index.html should finish rendering task shelf card');
          const result = await cdp.evaluate(`(() => {
            // A. Verify task-filters precedes task-search visually (top Y)
            const filtersRect = document.querySelector('.task-filters').getBoundingClientRect();
            const searchRect = document.querySelector('.task-search').getBoundingClientRect();
            const listRect = document.querySelector('#task-list').getBoundingClientRect();

            // B. Verify checkbox label click toggles checkbox
            const cb = document.getElementById('setting-record');
            const labelText = cb.closest('label').querySelector('b');
            const beforeChecked = cb.checked;
            labelText.click();
            const afterChecked = cb.checked;

            // C. Verify middle-truncated file title in task card preserves .pdf
            const cardTitle = document.querySelector('#task-items .shelf-card-head b');
            const renderedTitle = cardTitle ? cardTitle.textContent : '';
            const fullTitle = cardTitle ? (cardTitle.getAttribute('title') || cardTitle.getAttribute('data-hint')) : '';

            // D. Verify deferred URL validation: typing invalid string does NOT set aria-invalid until blur
            const urlInput = document.getElementById('setting-translate-base');
            urlInput.value = 'bad url with spaces';
            urlInput.dispatchEvent(new Event('input', { bubbles: true }));
            const invalidWhileTyping = urlInput.getAttribute('aria-invalid');
            urlInput.dispatchEvent(new Event('blur', { bubbles: true }));
            const invalidAfterBlur = urlInput.getAttribute('aria-invalid');
            urlInput.value = 'https://api.openai.com/v1';
            urlInput.dispatchEvent(new Event('input', { bubbles: true }));
            const invalidAfterFixInput = urlInput.getAttribute('aria-invalid');

            // E. Verify shadowed setting-card uses box-shadow ring & zero border
            const settingCardStyle = getComputedStyle(document.querySelector('.setting-card'));

            return {
              filtersAboveSearch: filtersRect.bottom <= searchRect.top + 2,
              searchAboveList: searchRect.bottom <= listRect.top + 2,
              checkboxToggledByLabel: beforeChecked !== afterChecked,
              renderedTitle,
              fullTitle,
              invalidWhileTyping,
              invalidAfterBlur,
              invalidAfterFixInput,
              cardBorderWidth: settingCardStyle.borderTopWidth,
              cardBoxShadow: settingCardStyle.boxShadow
            };
          })()`);

          assert.equal(result.filtersAboveSearch, true, 'Tabs (.task-filters) must render above search toolbar (.task-search)');
          assert.equal(result.searchAboveList, true, 'Search toolbar (.task-search) must sit directly above list (#task-list)');
          assert.equal(result.checkboxToggledByLabel, true, 'Clicking checkbox label text must toggle checkbox');
          assert.ok(result.renderedTitle.includes('…') && result.renderedTitle.endsWith('.pdf'), `Task file card must middle-truncate keeping .pdf, got: ${result.renderedTitle}`);
          assert.equal(result.fullTitle, '2026_Q4_Quarterly_Financial_Architecture_Report_Final_v3.pdf', 'Full file name must remain in title tooltip');
          assert.equal(result.invalidWhileTyping, null, 'Must NOT show aria-invalid while user is still typing');
          assert.equal(result.invalidAfterBlur, 'true', 'Must mark aria-invalid after blur on invalid URL');
          assert.equal(result.invalidAfterFixInput, null, 'Must immediately clear aria-invalid as soon as user resumes typing');
          assert.equal(result.cardBorderWidth, '0px', 'Shadowed card should use ring in box-shadow instead of border');
          assert.ok(result.cardBoxShadow && result.cardBoxShadow !== 'none', 'Shadowed card must have ring + shadow');
        } finally {
          try { cdp.ws.close(); } catch {}
        }
      } finally {
        try { chrome.kill(); } catch {}
        await new Promise((resolve) => {
          if (chrome.exitCode !== null || chrome.killed) return setTimeout(resolve, 250);
          const t = setTimeout(resolve, 1000);
          chrome.once('exit', () => { clearTimeout(t); resolve(); });
        });
        server.close();
        try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 }); } catch {}
      }
    });
  } else {
    console.log('  SKIP  Headless browser not found; skipped live DOM check');
  }

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
})();
