'use strict';

/**
 * Comprehensive verification suite for docs/design/UI-DESIGN-SYSTEM-SPEC.md
 * (Michael Filipiuk's 9 UI/UX Design Tips applied across Suira Desktop).
 *
 * Uses shared openPageSession() from tools/cdp-browser.js and verifies real
 * Chromium keyboard interactions, failure-path state retention, visible
 * geometry, forced-colors accessibility, dark-mode semantic WCAG contrast,
 * and cross-preset consistency.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { openPageSession, findChrome } = require('../tools/cdp-browser');
const tokenLint = require('../tools/token-lint');
const themeTool = require('../tools/theme-css');
const FileName = require('../src/components/filename-format');
const { filesItemFields } = require('../lib/clipboard-capture');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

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

function parseColor(str) {
  const s = String(str || '').trim();
  const hex = s.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }
  const rgb = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
  if (rgb) return { r: Number(rgb[1]), g: Number(rgb[2]), b: Number(rgb[3]) };
  throw new Error(`Unsupported color: ${s}`);
}

function luminance({ r, g, b }) {
  const lin = (v) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(a, b) {
  const l1 = luminance(parseColor(a));
  const l2 = luminance(parseColor(b));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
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

async function until(fn, timeoutMs = 8000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await wait(60);
  }
  throw new Error(`Timed out waiting for ${label}`);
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

  await test('1. 文件名中间截断：字素簇安全、复合扩展名、结构化多文件与采集全链路', () => {
    // Standard + compound extension
    const pdf = FileName.truncateMiddleFileName('2026_Q4_Product_Architecture_Review_Final_v3.pdf', 26);
    assert.ok(pdf.includes('…') && pdf.startsWith('2026_Q4') && pdf.endsWith('.pdf'));

    const compound = FileName.truncateMiddleFileName('suira-desktop-release-bundle-win32-x64.tar.gz', 24);
    assert.ok(compound.endsWith('.tar.gz'), `Must keep compound .tar.gz: ${compound}`);

    // Narrow limit degrades cleanly without throwing or overflowing
    const narrow = FileName.truncateMiddleFileName('bundle.tar.gz', 7);
    assert.ok(narrow.includes('…') && narrow.endsWith('.gz'), `Narrow fallback should stay readable: ${narrow}`);

    // ZWJ emoji grapheme cluster is never split mid-sequence
    const emojiName = '设计👩‍💻评审👩‍💻文档_最终版本_归档_2026.pdf';
    const emojiOut = FileName.truncateMiddleFileName(emojiName, 16);
    assert.ok(!emojiOut.includes('\u200d…') && !emojiOut.includes('…\u200d'), `ZWJ sequence must not be split: ${emojiOut}`);
    assert.ok(emojiOut.endsWith('.pdf'));

    // Single filename containing '、' must NOT be split into fake multiple files
    const dunhaoSingle = FileName.describeFileItem({
      kind: 'files',
      title: '设计、研发、测试联调方案_最终版_归档.docx',
      text: 'C:\\docs\\设计、研发、测试联调方案_最终版_归档.docx',
      filePath: 'C:\\docs\\设计、研发、测试联调方案_最终版_归档.docx'
    }, 16);
    assert.equal((dunhaoSingle.display.match(/…/g) || []).length, 1, `Single name with '、' should have 1 ellipsis: ${dunhaoSingle.display}`);
    assert.ok(dunhaoSingle.display.endsWith('.docx'));

    // Two files with compound extension keep both extensions cleanly
    const twoFiles = FileName.formatFileNames([
      'release-bundle-win32-x64.tar.gz',
      'checksums-manifest-final.sha256'
    ], 32);
    assert.ok(twoFiles.display.includes('.tar.gz'), `Two-file formatting must keep .tar.gz: ${twoFiles.display}`);

    // Three files keep count suffix instead of dropping middle files silently
    const threeFiles = FileName.formatFileNames([
      '2026_Q4_Architecture_Final.pdf',
      'Budget_2026.xlsx',
      'Roadmap.pptx'
    ], 26);
    assert.ok(threeFiles.display.endsWith(' 等 3 个') && threeFiles.display.includes('.pdf'), `Three-file label: ${threeFiles.display}`);

    // Capture -> describeFileItem end-to-end with >60-char filename (no double ellipsis, .pdf preserved!)
    const longFile = '2026_Q4_Enterprise_Product_Architecture_Specification_Document_Final_v3.pdf';
    const captured = filesItemFields([`C:\\Users\\demo\\Documents\\${longFile}`]);
    assert.ok(captured.title.endsWith('…'), 'Capture title tail-truncates >60 chars as expected by test-clipboard.js');
    const resolved = FileName.describeFileItem({ kind: 'files', ...captured }, 28);
    assert.equal(resolved.full, longFile, 'Tooltip full name must recover complete basename from paths');
    assert.ok(resolved.display.endsWith('.pdf'), `Rendered display must preserve .pdf: ${resolved.display}`);
    assert.equal((resolved.display.match(/…/g) || []).length, 1, `Must never produce double ellipsis: ${resolved.display}`);
  });

  await test('2. 复选框标签联动与样式约束', () => {
    const overlayHtml = read('src/overlay.html');
    assert.ok(overlayHtml.includes('<label class="beautify-row-label" for="beautify-chrome">窗口顶栏</label>'));
    const styles = read('src/styles.css');
    assert.ok(styles.includes('label.setting-row:has(input[type="checkbox"]) { cursor: pointer; user-select: none; }'));
    assert.ok(styles.includes('.completed-filter') && styles.includes('cursor:pointer; user-select:none;'));
  });

  await test('3. 令牌合规与深色模式色阶校验', () => {
    const theme = read('src/theme.css');
    assert.ok(themeTool.isCurrent(theme), 'Generated theme scales must stay current');
    const lintErrors = tokenLint.lint();
    assert.equal(lintErrors.length, 0, `token-lint errors: ${JSON.stringify(lintErrors)}`);
  });

  if (findChrome()) {
    const longCapturedName = '2026_Q4_Enterprise_Product_Architecture_Specification_Document_Final_v3.pdf';
    const capturedFields = filesItemFields([`C:\\Users\\demo\\Documents\\${longCapturedName}`]);

    const INDEX_MOCK = `(() => {
      const on = () => () => {};
      const noop = async () => ({ ok: true });
      const settings = {
        theme: 'light', themePreset: 'mist', accentSource: 'preset', panelMaterial: 'liquid',
        recordClipboard: true, sensitiveHint: true, pasteOnSelect: false, encryptLocal: true,
        panelCompact: false, panelRecent: true, selectionEnabled: false, snippetExpanderEnabled: false,
        translateProvider: 'openai', translateBaseUrl: 'https://api.openai.com/v1', voiceProvider: 'deepseek', voiceBaseUrl: ''
      };
      window.__saveCalls = [];
      const fileItem = {
        id: 'f1', kind: 'files',
        title: ${JSON.stringify(capturedFields.title)},
        text: ${JSON.stringify(capturedFields.text)},
        filePath: ${JSON.stringify(capturedFields.filePath)},
        createdAt: Date.now()
      };
      const task = { id: 't1', title: '删除验证任务', done: false, itemIds: ['f1'], items: [fileItem] };
      window.suira = {
        window: { minimize: noop, maximize: noop, close: noop, isMaximized: async () => false, onMaximized: on, resetSize: noop },
        app: { version: async () => '0.2.74', info: async () => ({ version: '0.2.74', platform: 'win32' }), openDataDir: noop, exportDiag: noop, onToast: on, onNavigate: on },
        ocr: { onProgress: on },
        settings: {
          get: async () => ({ ...settings }),
          update: async (patch) => {
            window.__saveCalls.push(patch);
            if (patch.translateBaseUrl && patch.translateBaseUrl.includes('reject.example')) {
              return { ok: false, error: '主进程拒绝该服务地址' };
            }
            if (patch.voiceBaseUrl && patch.voiceBaseUrl.includes('reject.example')) {
              return { ok: false, error: '主进程拒绝该语音地址' };
            }
            Object.assign(settings, patch);
            return { ok: true, settings: { ...settings } };
          },
          onChanged: on
        },
        theme: { get: async () => ({ theme: 'light', themePreset: 'mist', accentSource: 'preset' }), set: async (p) => ({ ok: true, ...p }), onChanged: on },
        content: { list: async () => [fileItem], addText: noop, remove: noop, undoRemove: noop, togglePin: noop, setTags: noop, onChanged: on },
        tasks: { list: async () => [task], create: noop, addItem: noop, removeItem: noop, remove: noop, onChanged: on },
        executions: { list: async () => [], onChanged: on },
        actions: { list: async () => [], run: noop },
        recipes: { list: async () => [], save: noop, remove: noop, test: noop },
        shortcuts: { list: async () => ({ bindings: {}, status: {} }), update: noop, reset: noop, onChanged: on },
        translate: { status: async () => ({ ok: true, provider: 'openai', targets: [] }), models: async () => ({ ok: true, models: [] }), test: async () => ({ ok: true, sample: 'Hello' }), clearKey: noop },
        voice: { status: async () => ({ ok: true, provider: 'deepseek' }), open: noop },
        snippets: { list: async () => [], save: noop, remove: noop },
        colors: { history: async () => [] },
        lanShare: { status: async () => ({ running: false }), toggle: async () => ({ ok: true, running: false }) },
        scripts: { run: noop },
        windowSnap: { apply: noop, layout: noop, focusMode: noop },
        updates: { check: async () => ({ phase: 'idle', current: '0.2.74' }), onState: on },
        quick: { show: noop, showMain: noop, onNavigate: on },
        workspace: {
          open: noop, list: async () => [], save: noop, remove: noop, importIcs: noop, exportIcs: noop,
          calendarSubsList: async () => ({ ok: true, subs: [] }),
          calendarSubsAdd: async () => ({ ok: false, error: '远端订阅服务不可用' }),
          openedFile: async () => '', openLink: noop, calendarDraft: async () => [], onCalendarDraft: on, onChanged: on
        },
        panel: { state: async () => ({ keys: [], tools: [], actions: [] }), onChanged: on },
        selection: { exclusions: async () => [], saveExclusions: noop }
      };
    })();`;

    const ISLAND_MOCK = `(() => {
      const items = [
        { id: '1', kind: 'file', name: 'Quarterly_Architecture_Review_Final_v3.pdf', path: 'C:\\\\Quarterly_Architecture_Review_Final_v3.pdf', addedAt: 1 },
        { id: '2', kind: 'file', name: '2026年第四季度产品架构评审终稿_v3.pdf', path: 'C:\\\\2026年第四季度产品架构评审终稿_v3.pdf', addedAt: 2 },
        { id: '3', kind: 'file', name: 'suira-desktop-release-bundle-win32.tar.gz', path: 'C:\\\\suira-desktop-release-bundle-win32.tar.gz', addedAt: 3 },
        { id: '4', kind: 'file', name: 'notes.md', path: 'C:\\\\notes.md', addedAt: 4 }
      ];
      window.suira = {
        island: {
          getState: async () => ({ ok: true, items, maxItems: 24, policy: 'copy', mode: 'sheet', expanded: true }),
          setMode: async () => ({ ok: true }),
          setPolicy: async () => ({ ok: true }),
          setPinned: async () => ({ ok: true }),
          openItem: async () => ({ ok: true }),
          removeItem: async () => ({ ok: true }),
          clear: async () => ({ ok: true }),
          onState: () => () => {},
          onMode: () => () => {},
          onExpanded: () => () => {}
        }
      };
    })();`;

    const { server, port } = await startServer({
      'index.html': INDEX_MOCK,
      'island.html': ISLAND_MOCK
    });

    try {
      await test('4. 主工作台真实交互：采集到渲染文件名、确认弹窗 Enter、服务地址失败留草稿、日历订阅闭环、对齐与跨预设', async () => {
        const session = await openPageSession({ width: 1280, height: 820 });
        try {
          await session.send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html` });
          await until(
            () => session.evaluate(`Boolean(document.documentElement.classList.contains('liquid-ui') && document.querySelector('#task-items .shelf-row .shelf-row-title-line b'))`),
            8000,
            'index.html task shelf render'
          );

          // A. Capture-to-render filename (single middle ellipsis + .pdf + full tooltip) & tabs-above-search & alignment
          const shelfAudit = await session.evaluate(`(() => {
            const filtersRect = document.querySelector('.task-filters').getBoundingClientRect();
            const searchRect = document.querySelector('.task-search').getBoundingClientRect();
            const listRect = document.querySelector('#task-list').getBoundingClientRect();
            const brandImg = document.querySelector('.titlebar .brand img').getBoundingClientRect();
            const navIcon = document.querySelector('.nav-item > [data-icon]').getBoundingClientRect();
            const colHeadH1 = document.querySelector('.column-head h1').getBoundingClientRect();
            const firstTab = document.querySelector('.task-filters button').getBoundingClientRect();
            const rowMark = document.querySelector('.task-row-mark').getBoundingClientRect();
            const cardTitle = document.querySelector('#task-items .shelf-row .shelf-row-title-line b');
            const shelfRowStyle = getComputedStyle(document.querySelector('#page-shelf .shelf-row'));
            return {
              filtersAboveSearch: filtersRect.bottom <= searchRect.top + 2,
              searchAboveList: searchRect.bottom <= listRect.top + 2,
              brandNavDelta: Math.abs(brandImg.left - navIcon.left),
              colHeadTabDelta: Math.abs(colHeadH1.left - firstTab.left),
              colHeadMarkDelta: Math.abs(colHeadH1.left - rowMark.left),
              renderedTitle: cardTitle.textContent,
              fullTitle: cardTitle.getAttribute('title') || cardTitle.getAttribute('data-hint'),
              shelfRowHeight: shelfRowStyle.height,
              shelfRowBorderTop: shelfRowStyle.borderTopWidth
            };
          })()`);

          assert.equal(shelfAudit.filtersAboveSearch, true, 'Tabs must sit above search toolbar');
          assert.equal(shelfAudit.searchAboveList, true, 'Search toolbar must sit directly above task list');
          assert.ok(shelfAudit.brandNavDelta <= 1, `Brand icon left must align with nav icon (<=1px), got ${shelfAudit.brandNavDelta}`);
          assert.ok(shelfAudit.colHeadTabDelta <= 1, `Column head must align with tab left (<=1px), got ${shelfAudit.colHeadTabDelta}`);
          assert.ok(shelfAudit.colHeadMarkDelta <= 1, `Column head must align with task row mark (<=1px), got ${shelfAudit.colHeadMarkDelta}`);
          assert.ok(shelfAudit.renderedTitle.endsWith('.pdf'), `Captured >60-char file must keep .pdf: ${shelfAudit.renderedTitle}`);
          assert.equal((shelfAudit.renderedTitle.match(/…/g) || []).length, 1, `No double ellipsis: ${shelfAudit.renderedTitle}`);
          assert.equal(shelfAudit.fullTitle, longCapturedName, 'Tooltip must recover complete untruncated filename');
          assert.equal(shelfAudit.shelfRowHeight, '76px', 'Compact shelf row height should be 76px');
          assert.equal(shelfAudit.shelfRowBorderTop, '0px', 'Shelf rows should use hairline separators without card box borders');

          // B. Actually open delete confirmation modal and press real Enter with mismatched text
          await session.evaluate(`(() => {
            document.getElementById('task-delete').click();
            const input = document.getElementById('modal-input');
            input.focus();
            input.value = '错误确认词';
            input.dispatchEvent(new Event('input', { bubbles: true }));
          })()`);
          const beforeEnter = await session.evaluate(`(() => ({
            modalOpen: !document.getElementById('modal').hidden,
            invalid: document.getElementById('modal-input').getAttribute('aria-invalid'),
            hintErr: document.getElementById('modal-hint').classList.contains('is-error')
          }))()`);
          assert.equal(beforeEnter.modalOpen, true, 'Delete confirmation modal must open');
          assert.equal(beforeEnter.invalid, null, 'Must not show aria-invalid while typing');
          assert.equal(beforeEnter.hintErr, false, 'Must not show error style while typing');

          await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
          await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
          const afterEnter = await session.evaluate(`(() => ({
            invalid: document.getElementById('modal-input').getAttribute('aria-invalid'),
            hintErr: document.getElementById('modal-hint').classList.contains('is-error'),
            hintText: document.getElementById('modal-hint').textContent
          }))()`);
          assert.equal(afterEnter.invalid, 'true', 'Pressing Enter on mismatched confirmation must set aria-invalid=true');
          assert.equal(afterEnter.hintErr, true, 'Pressing Enter on mismatched confirmation must show .is-error hint');
          assert.ok(afterEnter.hintText.includes('输入不匹配'), `Expected mismatch hint, got: ${afterEnter.hintText}`);
          await session.evaluate(`document.getElementById('modal-cancel').click()`);

          // C. Service URL change -> blur with invalid URL & main-process reject (preserve draft, isolated field errors)
          await session.evaluate(`(() => {
            document.querySelector('[data-page="settings"]').click();
            document.querySelector('[data-setting-tab="translation"]').click();
          })()`);
          await wait(120);
          // 1) Invalid URL lacking scheme -> Tab out triggers change then blur
          await session.evaluate(`(() => {
            const input = document.getElementById('setting-translate-base');
            input.focus();
            input.value = 'api.example.com/v1';
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            input.dispatchEvent(new Event('blur', { bubbles: true }));
          })()`);
          await wait(60);
          const badScheme = await session.evaluate(`(() => ({
            value: document.getElementById('setting-translate-base').value,
            invalid: document.getElementById('setting-translate-base').getAttribute('aria-invalid'),
            errText: document.getElementById('setting-translate-base-error').textContent,
            errHidden: document.getElementById('setting-translate-base-error').hidden,
            saveCount: window.__saveCalls.length
          }))()`);
          assert.equal(badScheme.value, 'api.example.com/v1', 'Draft must be preserved on validation failure');
          assert.equal(badScheme.invalid, 'true');
          assert.equal(badScheme.errHidden, false);
          assert.equal(badScheme.saveCount, 0, 'Client validator must block invalid scheme before IPC update');

          // Editing model input must NOT clear URL field error, and clicking model-list/test with invalid URL must block before IPC
          await session.evaluate(`(() => {
            const m = document.getElementById('setting-translate-model');
            m.value = 'gpt-4o-mini';
            m.dispatchEvent(new Event('input', { bubbles: true }));
            document.getElementById('setting-translate-models').click();
            document.getElementById('setting-translate-test').click();
          })()`);
          await wait(60);
          const afterModelAndTest = await session.evaluate(`(() => ({
            invalid: document.getElementById('setting-translate-base').getAttribute('aria-invalid'),
            saveCount: window.__saveCalls.length,
            draft: document.getElementById('setting-translate-base').value
          }))()`);
          assert.equal(afterModelAndTest.invalid, 'true', 'Editing model field or clicking models/test must keep URL invalid state');
          assert.equal(afterModelAndTest.saveCount, 0, 'Models/test actions must validate URL before calling settings.update');
          assert.equal(afterModelAndTest.draft, 'api.example.com/v1');

          // Switching from OpenAI to DeepL must NOT let hidden invalid OpenAI URL block Test Connection
          await session.evaluate(`(() => {
            const p = document.getElementById('setting-translate-provider');
            p.value = 'deepl';
            p.dispatchEvent(new Event('change', { bubbles: true }));
          })()`);
          await wait(60);
          await session.evaluate(`document.getElementById('setting-translate-test').click()`);
          await wait(80);
          const deeplTest = await session.evaluate(`(() => ({
            statusClass: document.getElementById('setting-translate-status').className,
            statusText: document.getElementById('setting-translate-status').textContent,
            lastPatchHasBaseUrl: Object.prototype.hasOwnProperty.call(window.__saveCalls[window.__saveCalls.length - 1] || {}, 'translateBaseUrl')
          }))()`);
          assert.ok(deeplTest.statusClass.includes('is-ok'), `DeepL test should not be blocked by hidden OpenAI URL draft: ${deeplTest.statusText}`);
          assert.equal(deeplTest.lastPatchHasBaseUrl, false, 'Non-OpenAI test patch should omit hidden translateBaseUrl');

          // Switching back to OpenAI, triggering test URL error, then fixing & saving URL must clear bottom status error
          await session.evaluate(`(() => {
            const p = document.getElementById('setting-translate-provider');
            p.value = 'openai';
            p.dispatchEvent(new Event('change', { bubbles: true }));
          })()`);
          await wait(60);
          await session.evaluate(`(() => {
            document.getElementById('setting-translate-test').click();
            const b = document.getElementById('setting-translate-base');
            b.value = 'https://api.openai.com/v1';
            b.dispatchEvent(new Event('input', { bubbles: true }));
            b.dispatchEvent(new Event('change', { bubbles: true }));
          })()`);
          await wait(80);
          const afterUrlFix = await session.evaluate(`(() => ({
            invalid: document.getElementById('setting-translate-base').getAttribute('aria-invalid'),
            statusHasError: document.getElementById('setting-translate-status').classList.contains('is-error')
          }))()`);
          assert.equal(afterUrlFix.invalid, null, 'Fixed URL must clear aria-invalid');
          assert.equal(afterUrlFix.statusHasError, false, 'Fixing & saving URL must clear stale bottom status error');

          // 2) Main-process rejection on voice URL must preserve draft even after an unrelated voice key/model save reloads settings!
          await session.evaluate(`(() => {
            document.querySelector('[data-setting-tab="voice"]').click();
            const v = document.getElementById('setting-voice-base');
            v.focus();
            v.value = 'https://reject.example/v1';
            v.dispatchEvent(new Event('input', { bubbles: true }));
            v.dispatchEvent(new Event('change', { bubbles: true }));
            v.dispatchEvent(new Event('blur', { bubbles: true }));
          })()`);
          await wait(120);
          await session.evaluate(`(() => {
            const vm = document.getElementById('setting-voice-model');
            vm.value = 'whisper-1';
            vm.dispatchEvent(new Event('change', { bubbles: true }));
          })()`);
          await wait(120);
          const voiceReject = await session.evaluate(`(() => ({
            value: document.getElementById('setting-voice-base').value,
            invalid: document.getElementById('setting-voice-base').getAttribute('aria-invalid'),
            errText: document.getElementById('setting-voice-base-error').textContent,
            errHidden: document.getElementById('setting-voice-base-error').hidden
          }))()`);
          assert.equal(voiceReject.value, 'https://reject.example/v1', 'Voice URL draft must survive main-process rejection AND unrelated settings reload');
          assert.equal(voiceReject.invalid, 'true');
          assert.equal(voiceReject.errHidden, false);
          assert.ok(voiceReject.errText.includes('主进程拒绝'), `Expected main error, got: ${voiceReject.errText}`);

          // D. Calendar subscription URL: https://%/, CGNAT 100.64.0.1, doc range 203.0.113.5, IPv4-mapped IPv6 ::ffff:127.0.0.1 all fail on blur
          await session.evaluate(`(() => {
            document.querySelectorAll('.page').forEach((p) => p.classList.toggle('is-active', p.id === 'page-calendar'));
            const panel = document.getElementById('calendar-subs-panel');
            panel.hidden = false;
            const input = document.getElementById('calendar-sub-url');
            input.value = 'https://%/';
            input.dispatchEvent(new Event('input', { bubbles: true }));
          })()`);
          const calTyping = await session.evaluate(`document.getElementById('calendar-sub-url').getAttribute('aria-invalid')`);
          assert.equal(calTyping, null, 'Calendar URL must not show invalid while typing');

          for (const badCalUrl of ['https://%/', 'https://100.64.0.1/cal.ics', 'https://203.0.113.5/cal.ics', 'https://[::ffff:127.0.0.1]/cal.ics']) {
            await session.evaluate(`(() => {
              const input = document.getElementById('calendar-sub-url');
              input.value = ${JSON.stringify(badCalUrl)};
              input.dispatchEvent(new Event('blur', { bubbles: true }));
            })()`);
            const badRes = await session.evaluate(`document.getElementById('calendar-sub-url').getAttribute('aria-invalid')`);
            assert.equal(badRes, 'true', `Calendar blur validator must reject ${badCalUrl}`);
          }

          const calAfterBlur = await session.evaluate(`(() => {
            const input = document.getElementById('calendar-sub-url');
            const err = document.getElementById('calendar-sub-error');
            const border = getComputedStyle(input).borderTopColor;
            const danger = getComputedStyle(err).color;
            return { invalid: input.getAttribute('aria-invalid'), errHidden: err.hidden, errText: err.textContent, border, danger };
          })()`);
          assert.equal(calAfterBlur.invalid, 'true');
          assert.equal(calAfterBlur.errHidden, false, 'Inline calendar sub error must be visible');
          assert.equal(calAfterBlur.border, calAfterBlur.danger, 'Mist invalid input border must match --danger color');

          await session.evaluate(`(() => {
            document.getElementById('calendar-sub-add').focus();
            document.getElementById('calendar-sub-add').click();
          })()`);
          await wait(50);
          const calFocusedId = await session.evaluate(`document.activeElement?.id`);
          assert.equal(calFocusedId, 'calendar-sub-url', 'Submitting invalid calendar sub URL must return focus to input');

          // E. Cross-preset (Ink) ring-instead-of-border + turn padding
          await session.evaluate(`(() => {
            document.documentElement.dataset.theme = 'ink';
            document.querySelector('[data-page="settings"]').click();
          })()`);
          await wait(60);
          const inkCheck = await session.evaluate(`(() => {
            const card = getComputedStyle(document.querySelector('.setting-card'));
            document.querySelector('[data-page="shelf"]').click();
            const shelfRow = getComputedStyle(document.querySelector('#page-shelf .shelf-row'));
            return { cardBorder: card.borderTopWidth, cardShadow: card.boxShadow, shelfRowHeight: shelfRow.height, shelfRowBorderTop: shelfRow.borderTopWidth };
          })()`);
          assert.equal(inkCheck.cardBorder, '0px', 'Ink preset setting-card must also use ring instead of border');
          assert.ok(inkCheck.cardShadow && inkCheck.cardShadow !== 'none', 'Ink card must retain ring+shadow');
          assert.equal(inkCheck.shelfRowHeight, '76px', 'Ink preset shelf row must keep 76px compact height');
          assert.equal(inkCheck.shelfRowBorderTop, '0px', 'Ink preset shelf row must not use card top border');

          // F. Forced-colors on Mist restores 1px solid border on setting-card & library-card
          await session.evaluate(`(() => {
            document.documentElement.dataset.theme = 'mist';
            document.querySelector('[data-page="settings"]').click();
          })()`);
          await session.send('Emulation.setEmulatedMedia', {
            features: [{ name: 'forced-colors', value: 'active' }]
          });
          await wait(60);
          const fcCheck = await session.evaluate(`(() => {
            const setBorder = getComputedStyle(document.querySelector('.setting-card')).borderTopWidth;
            document.querySelector('[data-page="library"]').click();
            const libCard = document.querySelector('.library-card');
            const libBorder = libCard ? getComputedStyle(libCard).borderTopWidth : null;
            return { setBorder, libBorder };
          })()`);
          assert.equal(fcCheck.setBorder, '1px', 'Mist setting-card must restore 1px border in forced-colors');
          if (fcCheck.libBorder !== null) {
            assert.equal(fcCheck.libBorder, '1px', 'Mist library-card must restore 1px border in forced-colors');
          }

          // G. Dark Mist calendar weekend lunar text WCAG AA >= 4.5:1
          await session.send('Emulation.setEmulatedMedia', {
            features: [
              { name: 'forced-colors', value: 'none' },
              { name: 'prefers-color-scheme', value: 'dark' }
            ]
          });
          await session.evaluate(`(async () => {
            document.querySelectorAll('.page').forEach((p) => p.classList.toggle('is-active', p.id === 'page-calendar'));
            await window.WorkspaceUI?.open?.('calendar');
          })()`);
          await until(() => session.evaluate(`Boolean(document.querySelector('#page-calendar .calendar-day.weekend:not(.outside) .lunar-day'))`), 5000, 'calendar weekend lunar cell');
          const weekendContrast = await session.evaluate(`(() => {
            const cell = document.querySelector('#page-calendar .calendar-day.weekend:not(.outside)');
            if (!cell) return null;
            const lunar = cell.querySelector('.lunar-day');
            return {
              bg: getComputedStyle(cell).backgroundColor,
              fg: lunar ? getComputedStyle(lunar).color : null,
              text: lunar ? lunar.textContent : ''
            };
          })()`);
          assert.ok(weekendContrast && weekendContrast.fg, 'Dark Mist weekend calendar cell must render lunar text');
          const wkRatio = contrast(weekendContrast.fg, weekendContrast.bg);
          assert.ok(wkRatio >= 4.5, `Dark Mist weekend lunar contrast must be >= 4.5:1, got ${wkRatio.toFixed(2)}:1 (${weekendContrast.fg} on ${weekendContrast.bg})`);
        } finally {
          await session.close();
        }
      });

      await test('5. 浮引岛 600×196 真实渲染几何验证：中英文长文件名扩展名完整可见不被裁切', async () => {
        const session = await openPageSession({ width: 600, height: 196 });
        try {
          await session.send('Page.navigate', { url: `http://127.0.0.1:${port}/island.html` });
          await until(
            () => session.evaluate(`document.querySelectorAll('.file-card .file-name-tail').length >= 4`),
            8000,
            'island.html file cards'
          );
          const rects = await session.evaluate(`(() => {
            return Array.from(document.querySelectorAll('.file-card')).map((card) => {
              const cardRect = card.getBoundingClientRect();
              const metaRect = card.querySelector('.file-meta').getBoundingClientRect();
              const tail = card.querySelector('.file-name-tail');
              const tailRect = tail ? tail.getBoundingClientRect() : null;
              return {
                fullName: card.querySelector('.file-name')?.getAttribute('title') || '',
                tailText: tail ? tail.textContent : '',
                tailVisible: Boolean(tailRect && tailRect.width > 0 && tailRect.right <= metaRect.right + 1 && tailRect.right <= cardRect.right + 1),
                tailScrollOverflow: tail ? tail.scrollWidth > tail.clientWidth + 1 : false
              };
            });
          })()`);

          assert.equal(rects.length, 4);
          for (const entry of rects) {
            assert.equal(entry.tailVisible, true, `Extension tail "${entry.tailText}" must remain visually inside card for ${entry.fullName}`);
            assert.equal(entry.tailScrollOverflow, false, `Extension tail "${entry.tailText}" must not be clipped for ${entry.fullName}`);
          }
          assert.ok(rects[0].tailText.endsWith('.pdf'), `English file tail: ${rects[0].tailText}`);
          assert.ok(rects[1].tailText.endsWith('.pdf'), `Chinese file tail: ${rects[1].tailText}`);
          assert.ok(rects[2].tailText.endsWith('.tar.gz'), `Compound ext tail: ${rects[2].tailText}`);
        } finally {
          await session.close();
        }
      });
    } finally {
      server.close();
    }
  } else {
    console.log('  SKIP  Headless browser not found; skipped live Chromium tests');
  }

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
})();
