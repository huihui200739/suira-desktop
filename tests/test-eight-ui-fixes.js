'use strict';

/**
 * Regression test suite for the 8 real-device UI/UX defects (0.2.68 Part 2).
 *
 * Part 1: Fast unit / model / contract checks.
 * Part 2: Real headless Chrome DOM, layout geometry, and interaction checks across
 *         clipboardbar.html, quickpanel.html, index.html (settings & calendar), and notes.html.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
const { connect } = require('../tools/runtime-client');
const { QUICK_PANEL_SIZE } = require('../lib/display-geometry');
const { keyLayout, TOOLBOX_TOOLS } = require('../lib/keybindings');
const { ONBOARDING_PRESETS } = require('../lib/onboarding-presets');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
];
const CHROME = CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate));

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

async function freePort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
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
  '.woff': 'font/woff',
  '.ttf': 'font/ttf'
};

function startFixtureServer(injectByPath) {
  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    const rel = decodeURIComponent(parsed.pathname).replace(/^\/+/, '');
    if (rel === '__mock.js') {
      const page = parsed.searchParams.get('page') || '';
      res.writeHead(200, { 'Content-Type': MIME['.js'] });
      res.end(injectByPath[page] || '');
      return;
    }
    const candidates = [
      path.join(ROOT, 'src', rel),
      path.join(ROOT, rel)
    ];
    const filePath = candidates.find((p) => p.startsWith(ROOT) && fs.existsSync(p) && fs.statSync(p).isFile());
    if (!filePath) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    if (ext === '.html' && injectByPath[rel]) {
      const source = fs.readFileSync(filePath, 'utf8');
      const html = parsed.searchParams.has('testClassicCalendar')
        ? source.replace('<script src="calendar-desk.js"></script>', '') : source;
      const injected = html.replace('<head>', `<head>\n<script src="/__mock.js?page=${encodeURIComponent(rel)}"></script>`);
      res.end(injected);
      return;
    }
    res.end(fs.readFileSync(filePath));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

async function until(fn, timeoutMs = 8000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await wait(50);
  }
  throw lastErr || new Error(`Timed out waiting for ${label}`);
}

const CLIPBOARD_MOCK = `
(() => {
  const now = Date.now();
  const thumb = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="380"><rect width="640" height="380" fill="#2d6cdf"/></svg>');
  const items = [
    {
      id: 'img-1', kind: 'image', title: '屏幕截图 640×380', text: '', thumbnail: thumb,
      createdAt: now - 1000, pinned: false, source: { type: 'screenshot', appName: 'Suira' },
      meta: { width: 640, height: 380, byteSize: 13210 }
    },
    {
      id: 'link-utm', kind: 'link', title: 'https://github.com/huihui200739/suira-desktop/issues/123?utm_source=twitter&utm_medium=social',
      text: 'https://github.com/huihui200739/suira-desktop/issues/123?utm_source=twitter&utm_medium=social',
      createdAt: now - 2000, pinned: false, source: { type: 'clipboard', appName: 'Chrome' }, meta: {}
    },
    {
      id: 'link-clean', kind: 'link', title: 'https://example.org/docs/guide',
      text: 'https://example.org/docs/guide',
      createdAt: now - 3000, pinned: false, source: { type: 'clipboard', appName: 'Edge' }, meta: {}
    },
    {
      id: 'code-1', kind: 'text', title: 'const answer = 42;',
      text: 'const answer = 42;\\nfunction greet(name) {\\n  return "hi " + name;\\n}',
      createdAt: now - 4000, pinned: false, source: { type: 'clipboard', appName: 'Code' }, meta: {}
    },
    {
      id: 'txt-1', kind: 'text', title: '这是一段很长的剪贴板正文',
      text: '这是一段很长的剪贴板正文，用于验证双栏视图单行截断且不会把第二行文字拦腰切掉。\\n第二行说明文字也不应被半截裁切。',
      createdAt: now - 5000, pinned: false, source: { type: 'clipboard', appName: 'Notepad' }, meta: {}
    }
  ];
  const listeners = {};
  const on = (k) => (cb) => { (listeners[k] = listeners[k] || []).push(cb); return () => {}; };
  window.__copied = [];
  window.suira = {
    settings: { get: async () => ({ theme: 'light', themePreset: 'mist', accentSource: 'preset', clipboardView: 'gallery' }), onChanged: on('settings') },
    content: {
      list: async () => items.slice(),
      addText: async (p) => ({ ok: true, item: { id: 'derived-1', ...p } }),
      togglePin: async () => ({ ok: true }),
      setTags: async () => ({ ok: true }),
      onChanged: on('content')
    },
    clipboardBar: {
      hide: async () => ({ ok: true }),
      copyText: async (text) => { window.__copied.push(text); return { ok: true }; },
      saveImage: async () => ({ ok: true }),
      sourceIcons: async () => ({}),
      onShow: on('bar:show'),
      onShown: on('bar:shown'),
      onPrepare: on('bar:prepare'),
      prepared: () => {}
    },
    returnTarget: {
      commit: async () => ({ ok: true }),
      share: async () => ({ ok: true })
    },
    actions: { list: async () => [], run: async () => ({ ok: true }) },
    quick: { showMain: async () => ({ ok: true }) }
  };
})();
`;

const QUICKPANEL_MOCK = `
(() => {
  const handlers = {};
  const on = (k) => (cb) => { (handlers[k] = handlers[k] || []).push(cb); return () => {}; };
  window.__handlers = handlers;
  window.__openedApps = [];
  window.__licenseCalls = [];
  window.__deactivateCalls = 0;
  window.__copiedLicenses = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async value => { window.__copiedLicenses.push(value); } }
  });
  const apps = [
    { name: 'LiveCaptions', filePath: 'C:\\\\Start\\\\Accessibility\\\\LiveCaptions.lnk', launchCount: 0, lastUsed: 0 },
    { name: 'VoiceAccess', filePath: 'C:\\\\Start\\\\Accessibility\\\\VoiceAccess.lnk', launchCount: 0, lastUsed: 0 },
    { name: 'Administrative Tools', filePath: 'C:\\\\Start\\\\Administrative Tools.lnk', launchCount: 0, lastUsed: 0 },
    { name: 'Chrome', filePath: 'C:\\\\Start\\\\Chrome.lnk', launchCount: 0, lastUsed: 0 },
    { name: 'Visual Studio Code', filePath: 'C:\\\\Start\\\\VSCode.lnk', launchCount: 4, lastUsed: 5000 },
    { name: '微信', filePath: 'C:\\\\Start\\\\WeChat.lnk', launchCount: 0, lastUsed: 0 },
    { name: '飞书', filePath: 'C:\\\\Start\\\\Feishu.lnk', launchCount: 0, lastUsed: 0 },
    { name: 'Obsidian', filePath: 'C:\\\\Start\\\\Obsidian.lnk', launchCount: 0, lastUsed: 0 },
    { name: 'Word', filePath: 'C:\\\\Start\\\\Word.lnk', launchCount: 0, lastUsed: 0 },
    { name: 'Excel', filePath: 'C:\\\\Start\\\\Excel.lnk', launchCount: 0, lastUsed: 0 },
    { name: '记事本', filePath: 'C:\\\\Start\\\\Notepad.lnk', launchCount: 0, lastUsed: 0 },
    { name: '终端', filePath: 'C:\\\\Start\\\\Terminal.lnk', launchCount: 0, lastUsed: 0 },
    { name: '计算器', filePath: 'C:\\\\Start\\\\Calc.lnk', launchCount: 0, lastUsed: 0 },
    { name: '画图', filePath: 'C:\\\\Start\\\\Paint.lnk', launchCount: 0, lastUsed: 0 },
    { name: '网易云音乐', filePath: 'C:\\\\Start\\\\Music.lnk', launchCount: 0, lastUsed: 0 }
  ];
  const iconSvg = 'data:image/svg+xml;base64,' + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect width="48" height="48" rx="10" fill="#2d6cdf"/></svg>');
  const settingsState = { theme: 'light', themePreset: 'mist', accentSource: 'preset', panelMaterial: 'soft', panelCompact: false, panelGuideSeen: false, globalShortcutsEnabled: false, altHoldPeek: true };
  window.suira = {
    license: {
      status: async () => ({ activated: false, trials: Object.fromEntries([
        ['voice', { label: '语音输入', limit: 5, used: 2, remaining: 3 }],
        ['writing', { label: 'AI 写作', limit: 5, used: 5, remaining: 0 }]
      ]) }),
      onUpdated: on('license:updated'),
      activate: async key => {
        window.__licenseCalls.push(key);
        return { activated: true, plan: 'pro', licenseKey: 'SUIRA-TEST-KEY', maskedKey: 'SUIRA-TEST••••FLOW', activeDevices: 1, maxDevices: 2 };
      },
      verify: async () => ({ activated: true, plan: 'pro', licenseKey: 'SUIRA-TEST-KEY', maskedKey: 'SUIRA-TEST••••FLOW', activeDevices: 1, maxDevices: 2, message: '许可证权益已核验' }),
      deactivate: async () => { window.__deactivateCalls += 1; return { ok: true, deactivated: true }; }
    },
    quick: {
      hide: async () => ({ ok: true }),
      show: async () => ({ ok: true }),
      showMain: async () => ({ ok: true }),
      openApp: async (p) => { window.__openedApps.push(p); return { ok: true, path: p }; },
      presentation: async () => ({ mode: 'window' }),
      setPresentation: async (mode) => ({ ok: true, mode }),
      onShown: on('quick:shown'),
      onPrepare: on('quick:prepare'),
      onMode: on('quick:mode'),
      onPresentation: on('quick:presentation'),
      onSelection: on('quick:selection'),
      onPeek: on('quick:peek'),
      prepared: () => {}
    },
    panel: {
      state: async () => (${JSON.stringify({ ...keyLayout(), tools: TOOLBOX_TOOLS, actions: [], globalEnabled: false, altHoldPeek: true, conflictCount: 0 })}),
      run: async () => ({ ok: true }),
      onChanged: on('panel:changed'),
      onResult: on('panel:result')
    },
    models: {
      status: async () => [{id:'voice',ready:true,size:145000000},{id:'ai',label:'写作与多语翻译',size:627000000,ready:!!window.batchDone}],
      installMissing: async () => {window.batchDone=true;return {ok:true}}
    },
    onboarding: {
      presets: async () => (${JSON.stringify({ presets: ONBOARDING_PRESETS })}),
      apply: async () => ({ ok: true, state: { conflictCount: 0 } })
    },
    apps: {
      list: async () => [apps[4], apps[3], ...apps.slice(5), ...apps.slice(0, 3)],
      search: async () => apps.slice(),
      icons: async (paths) => Object.fromEntries(paths.filter((p) => !p.includes('Obsidian')).map((p) => [p, iconSvg]))
    },
    search: { query: async () => [], execute: async () => ({ ok: true }) },
    content: { list: async () => [], addText: async (p) => ({ ok: true, item: { id: 'x', ...p } }), openOriginal: async () => ({ ok: true }), onChanged: on('content:changed') },
    actions: { list: async () => [], run: async () => ({ ok: true }) },
    recipes: { list: async () => [], run: async () => ({ ok: true, steps: [] }) },
    island: { toggle: async () => ({ ok: true }), getState: async () => ({ ok: true, items: [] }), onState: on('island:state'), onMode: on('island:mode'), onExpanded: on('island:expanded') },
    translate: { status: async () => ({ ok: true, targets: [] }), run: async () => ({ ok: true, text: '' }) },
    settings: {
      get: async () => ({ ...settingsState }),
      update: async (patch) => { Object.assign(settingsState, patch); return { ok: true, settings: { ...settingsState } }; },
      onChanged: on('settings:changed')
    },
    updates: { check: async () => ({ phase: 'idle', current: '0.2.68' }), onState: on('updates:state') },
    workspace: { open: async () => ({ ok: true }) }
  };
})();
`;

const INDEX_MOCK = `
(() => {
  const on = () => () => {};
  const noop = async () => ({ ok: true });
  const settings = {
    theme: 'light', themePreset: 'mist', accentSource: 'preset', panelMaterial: 'liquid',
    recordClipboard: true, sensitiveHint: true, pasteOnSelect: false, encryptLocal: true,
    panelCompact: false, panelRecent: true, selectionEnabled: false, snippetExpanderEnabled: false
  };
  const win = {
    minimize: noop, maximize: noop, close: noop, isMaximized: async () => false, onMaximized: on,
    resetSize: noop
  };
  window.suira = {
    window: win,
    app: { version: async () => '0.2.68', info: async () => ({ version: '0.2.68', platform: 'win32' }), openDataDir: noop, exportDiag: noop, onToast: on, onNavigate: on },
    ocr: { onProgress: on },
    license: {
      status: async () => ({ activated: false, trials: Object.fromEntries([
        ['voice', { label: '语音输入', limit: 5, used: 2, remaining: 3 }],
        ['writing', { label: 'AI 写作', limit: 5, used: 5, remaining: 0 }]
      ]) }),
      onUpdated: callback => { window.__updateIndexLicense = callback; }
    },
    settings: {
      get: async () => ({ ...settings }),
      update: async (patch) => { Object.assign(settings, patch); return { ok: true, settings: { ...settings } }; },
      onChanged: on
    },
    theme: {
      get: async () => ({ theme: 'light', themePreset: 'mist', accentSource: 'preset' }),
      set: async (p) => ({ ok: true, ...p }),
      onChanged: on
    },
    content: { list: async () => [], addText: noop, remove: noop, undoRemove: noop, togglePin: noop, setTags: noop, onChanged: on },
    tasks: { list: async () => [], create: noop, addItem: noop, removeItem: noop, onChanged: on },
    executions: { list: async () => [], onChanged: on },
    actions: { list: async () => [], run: noop },
    recipes: { list: async () => [], save: noop, remove: noop, test: noop },
    shortcuts: { list: async () => ({ bindings: {}, status: {} }), update: noop, reset: noop, onChanged: on },
    translate: { status: async () => ({ ok: true, provider: 'none', targets: [] }), models: async () => ({ ok: true, models: [] }), test: noop, clearKey: noop },
    voice: { status: async () => ({ ok: true, provider: 'deepseek' }), open: noop },
    snippets: { list: async () => [], save: noop, remove: noop },
    colors: { history: async () => [] },
    lanShare: { status: async () => ({ running: false }), toggle: async () => ({ ok: true, running: false }) },
    scripts: { run: noop },
    windowSnap: { apply: noop, layout: noop, focusMode: noop },
    updates: { check: async () => ({ phase: 'idle', current: '0.2.68' }), onState: on },
    quick: { show: noop, showMain: noop, onNavigate: on },
    workspace: {
      open: noop,
      list: async (kind) => kind === 'calendar' ? [] : [],
      save: async (_kind, payload) => ({ ok: true, item: { id: 'ev-1', ...payload } }),
      remove: noop,
      importIcs: noop,
      exportIcs: noop,
      openedFile: async () => '',
      openLink: noop,
      calendarDraft: async () => [],
      onCalendarDraft: cb => { window.sendCalendarDraft = cb; },
      onChanged: on
    },
    panel: { state: async () => ({ keys: [], tools: [], actions: [] }), onChanged: on },
    selection: { exclusions: async () => [], saveExclusions: noop }
  };
})();
`;

const NOTES_MOCK = `
(() => {
  const now = Date.now();
  const notes = [
    { id: 'n1', title: '单行速记内容', text: '单行速记内容', customTitle: '', createdAt: now - 60000, updatedAt: now - 30000, pinned: false },
    { id: 'n2', title: '第一行标题', text: '第一行标题\\n第二行才是摘要内容', customTitle: '', createdAt: now - 50000, updatedAt: now - 20000, pinned: false },
    { id: 'n3', title: '自定义标题', text: '正文第一句', customTitle: '自定义标题', createdAt: now - 40000, updatedAt: now - 10000, pinned: true }
  ];
  const openedCbs = [];
  window.__openNote = (id) => openedCbs.forEach((cb) => cb({ id }));
  window.suira = {
    settings: { get: async () => ({ theme: 'light', themePreset: 'mist' }), onChanged: () => () => {} },
    notes: {
      list: async () => JSON.parse(JSON.stringify(notes)),
      get: async (id) => JSON.parse(JSON.stringify(notes.find((n) => n.id === id) || null)),
      open: async (id) => ({ ok: true, id }),
      openLatest: async () => ({ ok: true }),
      create: async () => ({ ok: true, id: 'n4' }),
      update: async (payload) => {
        const target = notes.find((n) => n.id === payload?.id);
        if (target) Object.assign(target, payload, { updatedAt: Date.now() });
        return { ok: true, note: target ? JSON.parse(JSON.stringify(target)) : null };
      },
      togglePin: async (id) => ({ ok: true, note: notes.find((n) => n.id === id) }),
      remove: async () => ({ ok: true }),
      minimizeWindow: async () => ({ ok: true }),
      hideWindow: async () => ({ ok: true }),
      onOpened: (cb) => openedCbs.push(cb),
      onChanged: () => () => {}
    },
    actions: { list: async () => [], run: async () => ({ ok: true }) }
  };
})();
`;

async function runBrowserChecks() {
  if (!CHROME) {
    throw new Error('Headless Chrome/Edge not found; required for real DOM & geometry verification');
  }
  console.log('\n== 真实无头浏览器 DOM / 渲染几何 / 交互核验 ==');
const { openPageSession } = require('../tools/cdp-browser');
  const { server, port: httpPort } = await startFixtureServer({
    'clipboardbar.html': CLIPBOARD_MOCK,
    'quickpanel.html': QUICKPANEL_MOCK,
    'index.html': INDEX_MOCK,
    'notes.html': NOTES_MOCK
  });
  const baseUrl = `http://127.0.0.1:${httpPort}`;
  let client = null;
  try {
    client = await openPageSession({ width: 1280, height: 800 });
    const pageErrors = [];
    client.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.method === 'Runtime.exceptionThrown') {
        const desc = msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'unknown';
        pageErrors.push(desc);
        console.error('  [PAGE ERR]', desc);
      }
    });

    const loadPage = async (relUrl, width, height) => {
      await client.send('Emulation.setDeviceMetricsOverride', {
        width, height, deviceScaleFactor: 1, mobile: false
      });
      await client.send('Page.navigate', { url: `${baseUrl}/${relUrl}` });
      await until(() => client.evaluate('document.readyState === "complete"'), 8000, `load ${relUrl}`);
      await wait(220);
    };

    // Real DOM check for Defects 1 & 2: Clipboard Gallery + Split View
    await test('实机 DOM 验收 1 & 2：剪贴板画廊去重/语法高亮/去字节噪音 + 双栏缩略图与零半截字', async () => {
      await loadPage('clipboardbar.html', 1280, 340);
      await until(() => client.evaluate('document.querySelectorAll(".bar-card").length === 5'), 5000, 'clipboard cards');
      await wait(120);

      const gallery = await client.evaluate(`(() => {
        const byId = (id) => document.querySelector('.bar-card[data-id="' + id + '"]');
        const imgCard = byId('img-1');
        const linkUtm = byId('link-utm');
        const linkClean = byId('link-clean');
        const codeCard = byId('code-1');
        const txtCard = byId('txt-1');
        const countOccurrences = (str, needle) => (String(str || '').match(new RegExp(needle.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&'), 'gi')) || []).length;
        return {
          imgFull: imgCard.querySelector('.card-metadata')?.dataset.hint || imgCard.querySelector('.card-metadata')?.title,
          imgMeta: imgCard.querySelector('.card-metadata')?.textContent || '',
          linkUtmDomainCount: countOccurrences(linkUtm.textContent, 'github.com'),
          linkUtmCaption: linkUtm.querySelector('.card-caption')?.textContent || '',
          linkUtmMeta: linkUtm.querySelector('.card-metadata')?.textContent || '',
          linkCleanDomainCount: countOccurrences(linkClean.textContent, 'example.org'),
          linkCleanHasSmartBar: Boolean(linkClean.querySelector('.card-smart-bar')),
          codeTokens: {
            kw: codeCard.querySelectorAll('.card-code-host .smart-code-pre.is-compact .tok-kw').length,
            num: codeCard.querySelectorAll('.card-code-host .smart-code-pre.is-compact .tok-num').length,
            str: codeCard.querySelectorAll('.card-code-host .smart-code-pre.is-compact .tok-str').length
          },
          codeSmartText: codeCard.querySelector('.card-smart-bar')?.textContent || '',
          codeHasDuplicateSummary: Boolean(codeCard.querySelector('.card-smart-text')),
          txtMeta: txtCard.querySelector('.card-metadata')?.textContent || ''
        };
      })()`);

      assert.ok(gallery.imgFull.includes('640×380 · 12.9 KB') && gallery.imgMeta.includes('640×380') && !gallery.imgMeta.includes('KB'), `image meta should keep resolution & KB: ${gallery.imgMeta}`);
      assert.equal(gallery.linkUtmDomainCount, 1, `github.com must appear once on link card, got ${gallery.linkUtmDomainCount}`);
      assert.ok(gallery.linkUtmCaption.startsWith('/huihui200739/'), `link caption should start with path: ${gallery.linkUtmCaption}`);
      assert.doesNotMatch(gallery.linkUtmMeta, /\bB\b|KB|MB/, `link meta must omit UTF-8 byte count: ${gallery.linkUtmMeta}`);
      assert.equal(gallery.linkCleanDomainCount, 1, `example.org must appear once on clean link card, got ${gallery.linkCleanDomainCount}`);
      assert.equal(gallery.linkCleanHasSmartBar, false, 'clean URL without tracking params should not render redundant smart bar');
      assert.ok(gallery.codeTokens.kw >= 2 && gallery.codeTokens.num >= 1 && gallery.codeTokens.str >= 1,
        `code card must render syntax tokens: ${JSON.stringify(gallery.codeTokens)}`);
      assert.equal((gallery.codeSmartText.match(/4 行/g) || []).length, 1, `code smart bar must show line count once: ${gallery.codeSmartText}`);
      assert.equal(gallery.codeHasDuplicateSummary, false, 'code card must not render duplicate .card-smart-text');
      assert.doesNotMatch(gallery.txtMeta, /\bB\b|KB|MB/, `text meta must omit UTF-8 byte count: ${gallery.txtMeta}`);

      // Toggle into Split View and verify geometry
      await client.evaluate('document.getElementById("bar-view-toggle").click(); true');
      await until(() => client.evaluate('document.getElementById("bar").dataset.view === "split"'), 3000, 'split view');
      await wait(120);

      const split = await client.evaluate(`(() => {
        const bar = document.getElementById('bar');
        const imgSlot = document.querySelector('.bar-card[data-id="img-1"] .card-image-slot');
        const imgThumb = imgSlot.querySelector('.card-thumb');
        const imgMeta = document.querySelector('.bar-card[data-id="img-1"] .card-image-meta');
        const slotRect = imgSlot.getBoundingClientRect();
        const cards = Array.from(document.querySelectorAll('.bar-card')).map((card) => {
          const cr = card.getBoundingClientRect();
          const texts = Array.from(card.querySelectorAll('.card-name, .card-caption, .card-snippet, .card-image-title, .card-image-sub, .smart-code-pre.is-compact'))
            .filter((el) => getComputedStyle(el).display !== 'none')
            .map((el) => {
              const r = el.getBoundingClientRect();
              return {
                cls: el.className,
                top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height),
                insideCard: r.top >= cr.top - 1 && r.bottom <= cr.bottom + 1
              };
            });
          return { id: card.dataset.id, height: Math.round(cr.height), texts };
        });
        return {
          hasSplitClass: bar.classList.contains('is-split-view'),
          slotWidth: Math.round(slotRect.width),
          slotHeight: Math.round(slotRect.height),
          thumbObjectFit: getComputedStyle(imgThumb).objectFit,
          imgMetaDisplay: getComputedStyle(imgMeta).display,
          cards
        };
      })()`);

      assert.equal(split.hasSplitClass, true);
      assert.equal(split.slotWidth, 48, `split thumbnail slot width should be 48px, got ${split.slotWidth}`);
      assert.equal(split.slotHeight, 36, `split thumbnail slot height should be 36px, got ${split.slotHeight}`);
      assert.equal(split.thumbObjectFit, 'contain');
      assert.equal(split.imgMetaDisplay, 'flex');
      for (const c of split.cards) {
        assert.equal(c.height, 56, `split card ${c.id} height should be 56px, got ${c.height}`);
        for (const t of c.texts) {
          assert.equal(t.insideCard, true, `text ${t.cls} in card ${c.id} must stay strictly inside card bounds (no half-sliced glyphs)`);
          assert.ok(t.height <= 22, `text ${t.cls} in card ${c.id} must be single-line <=22px, got ${t.height}px`);
        }
      }
    });

    // Real DOM check for Defects 3, 4, 6: QuickPanel shared slider, onboarding zero-scroll, app launcher MRU + 0/-/=
    await test('实机 DOM 验收 3、4、6：三段合一滑块、冷启动引导一屏无滚动、启动台排序与 0/-/= 触发', async () => {
      await loadPage('quickpanel.html', QUICK_PANEL_SIZE.width, QUICK_PANEL_SIZE.height);
      await until(() => client.evaluate('document.querySelectorAll("#key-grid .key").length === 38'), 5000, 'quickpanel keys');
      await wait(120);

      // Defect 4: Trigger onboarding on default 1160x620 viewport and assert zero vertical scrollbar overflow
      await client.evaluate('(window.__handlers["quick:shown"] || []).forEach(fn => fn()); true');
      await until(() => client.evaluate('!document.getElementById("panel-guide").hidden && document.querySelectorAll("#guide-presets .guide-preset-card").length >= 4'), 5000, 'onboarding guide');
      await wait(120);

      assert.ok(await client.evaluate(`(() => {
        const style = getComputedStyle(document.querySelector('dialog.panel-guide'));
        const current = document.querySelector('#tour-progress .current');
        return ['tone', 'sub', 'line', 'soft', 'blue', 'active'].every(name =>
          style.getPropertyValue('--tour-' + name).trim()) &&
          current && getComputedStyle(current).backgroundColor !== 'rgba(0, 0, 0, 0)';
      })()`), 'The guide theme and current step indicator must be visible');
      const guide = await client.evaluate(`(() => {
        const card = document.querySelector('.guide-card');
        const rect = card.getBoundingClientRect();
        const peekText = document.getElementById('guide-peek-toggle')?.closest('label')?.textContent || '';
        return {
          scrollHeight: card.scrollHeight,
          clientHeight: card.clientHeight,
          bottom: Math.round(rect.bottom),
          innerHeight: window.innerHeight,
          peekText
        };
      })()`);
      assert.ok(guide.scrollHeight <= guide.clientHeight + 1,
        `onboarding .guide-card must fit on one screen without scrollbar (scrollHeight=${guide.scrollHeight}, clientHeight=${guide.clientHeight})`);
      assert.ok(guide.bottom <= guide.innerHeight, `guide-card bottom (${guide.bottom}) must fit viewport (${guide.innerHeight})`);
      assert.ok(guide.peekText.includes('轻点 Alt') && guide.peekText.includes('按住预览'), `peek copy mismatch: ${guide.peekText}`);

      // Short viewport (961x480) check: .guide-card must also fit with zero vertical scrollbar overflow
      await client.send('Emulation.setDeviceMetricsOverride', {
        width: 961, height: 480, deviceScaleFactor: 1, mobile: false
      });
      await wait(120);
      const shortGuide = await client.evaluate(`(() => {
        const card = document.querySelector('.guide-card');
        const rect = card.getBoundingClientRect();
        return {
          scrollHeight: card.scrollHeight,
          clientHeight: card.clientHeight,
          top: Math.round(rect.top),
          bottom: Math.round(rect.bottom),
          innerHeight: window.innerHeight
        };
      })()`);
      assert.ok(shortGuide.scrollHeight <= shortGuide.clientHeight + 1,
        `onboarding .guide-card at 961x480 must fit without scrollbar (scrollHeight=${shortGuide.scrollHeight}, clientHeight=${shortGuide.clientHeight})`);
      assert.ok(shortGuide.top >= 0 && shortGuide.bottom <= shortGuide.innerHeight,
        `guide-card at 961x480 must stay inside viewport (top=${shortGuide.top}, bottom=${shortGuide.bottom}, innerHeight=${shortGuide.innerHeight})`);
      await client.send('Emulation.setDeviceMetricsOverride', {
        width: QUICK_PANEL_SIZE.width, height: QUICK_PANEL_SIZE.height, deviceScaleFactor: 1, mobile: false
      });
      await wait(80);

      // Walk the shared modal in a short window. Exercise pointer capture,
      // back navigation and preserving the selected preset without applying it.
      const tourClick = id => client.evaluate(`document.getElementById("${id}").click();true`);
      await tourClick('guide-apply');
      await wait(470);
      const area=await client.evaluate('document.getElementById("tour-practice").getBoundingClientRect().toJSON()');
      for (const [type,fx,fy] of [['mousePressed',.2,.35],['mouseMoved',.64,.8],['mouseReleased',.64,.8]]) {
        await client.send('Input.dispatchMouseEvent',{type,x:area.x+area.width*fx,y:area.y+area.height*fy,button:'left',buttons:type==='mouseReleased'?0:1,clickCount:1});
      }
      assert.equal(await client.evaluate('document.getElementById("tour-practice").dataset.phase'),'done');
      await tourClick('guide-apply');
      await client.evaluate('document.querySelector("[data-preset-id=developer]").click();true');
      await tourClick('guide-apply');
      await tourClick('tour-back');
      assert.equal(await client.evaluate('document.querySelector("[data-preset-id=developer]").getAttribute("aria-pressed")'),'true');
      await tourClick('guide-apply');
      await wait(480);
      assert.equal(await client.evaluate('document.getElementById("panel-guide").dataset.step'),'3');
      assert.match(await client.evaluate('document.getElementById("tour-model-info").textContent'), /627 MB/);
      await tourClick('tour-download');
      await until(() => client.evaluate('document.getElementById("tour-download").textContent==="已就绪"'), 2000,'guide models');
      // Dismiss onboarding
      await client.evaluate('document.getElementById("guide-close").click(); true');
      await until(() => client.evaluate('document.getElementById("panel-guide").hidden'), 3000, 'guide closed');

      // A canceled IME session must not swallow the first action key after re-opening.
      assert.ok(await client.evaluate(`(async()=>{
        const prepare=async token=>Promise.all(window.__handlers['quick:prepare'].map(fn=>fn({mode:'window',token})));
        await prepare(1);
        const field=document.getElementById('search');
        field.focus();
        field.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
        await prepare(2);
        const event=new KeyboardEvent('keydown',{key:'F3',code:'F3',bubbles:true,cancelable:true});
        document.body.dispatchEvent(event);
        const focused=document.activeElement===field;
        field.value='旧查询';
        field.dispatchEvent(new Event('input',{bubbles:true}));
        await prepare(3);
        return focused && document.activeElement!==field && !field.value && !document.getElementById('key-grid').hidden;
      })()`), 'Reopen must release IME, accept F3 and clear the previous query');

      // Defect 3: Unified 3-segment shared slider [动作 | 应用 | 工具箱]
      await client.evaluate('document.querySelector("[data-menu-action=keymap-poster]").click(); true');
      await until(() => client.evaluate('!document.getElementById("poster-dialog").hidden'),3000,'keymap poster');
      const poster = await client.evaluate(`(() => {
        const canvas = document.getElementById('poster-canvas');
        const initial = canvas.width;
        const size = document.getElementById('poster-size');
        size.value='1';
        size.dispatchEvent(new Event('input',{bubbles:true}));
        canvas.flush();
        const result=[initial,canvas.width,canvas.height,canvas.getBoundingClientRect().width>300];
        document.getElementById('poster-close').click();
        return result;
      })()`);
      assert.deepEqual(poster,[2560,1280,720,true]);
      await client.evaluate('document.getElementById("toolbox").click(); true');
      await wait(180);
      const toolboxState = await client.evaluate(`(() => {
        const modes = document.querySelector('.panel-modes[data-selection-group]');
        const slider = modes.querySelector(':scope > .shared-selection');
        const tb = document.getElementById('toolbox');
        const tbRect = tb.getBoundingClientRect();
        const slRect = slider.getBoundingClientRect();
        return {
          inGroup: modes.contains(tb),
          pressed: {
            actions: document.getElementById('mode-actions').getAttribute('aria-pressed'),
            apps: document.getElementById('mode-apps').getAttribute('aria-pressed'),
            toolbox: tb.getAttribute('aria-pressed')
          },
          toolboxVisible: !document.getElementById('toolbox-panel').hidden,
          sliderHidden: slider.hidden,
          leftDelta: Math.abs(slRect.left - tbRect.left),
          widthDelta: Math.abs(slRect.width - tbRect.width)
        };
      })()`);
      assert.equal(toolboxState.inGroup, true);
      assert.deepEqual(toolboxState.pressed, { actions: 'false', apps: 'false', toolbox: 'true' });
      assert.equal(toolboxState.toolboxVisible, true);
      assert.equal(toolboxState.sliderHidden, false, 'shared slider must stay visible on #toolbox');
      assert.ok(toolboxState.leftDelta <= 2 && toolboxState.widthDelta <= 2,
        `shared slider must align onto #toolbox (leftDelta=${toolboxState.leftDelta}, widthDelta=${toolboxState.widthDelta})`);

      // Cycle from the tab selected with the mouse. Rebind while the panel stays open.
      await client.evaluate("(window.__handlers['quick:mode']||[]).forEach(f=>f('next'));true");
      assert.equal(await client.evaluate("document.querySelector('#panel').dataset.mode"), 'actions');
      await client.evaluate(`(async()=>{
        const panel = window.suira.panel;
        window.__keyTest = await panel.state();
        window.__keyTest.globalEnabled = true;
        panel.state = async () => window.__keyTest;
      })()`);
      for (const [accel, badge] of [['RightCtrl','右 Ctrl'], ['LeftCtrl','左 Ctrl'], ['F8','F8'], ['Alt+U','U']]) {
        await client.evaluate(`(()=>{const voice=window.__keyTest.keys.find(k=>k.actionId==='voice');
          voice.accelerator='${accel}';voice.shortcutStatus={ok:true};
          (window.__handlers['panel:changed']||[]).forEach(f=>f());return true;})()`);
        await until(()=>client.evaluate(`document.querySelector('[data-action=voice] .key-badge')?.textContent==='${badge}'`),2000,'live shortcut badge '+badge);
      }

      // Defect 6: Apps mode MRU boost + system utility demotion + 1..9/0/-/= badges & Alt+0/-/= launch + monogram
      await client.evaluate('document.getElementById("mode-apps").click(); true');
      await until(() => client.evaluate('document.querySelectorAll("#apps-grid .app-item").length === 15'), 5000, 'apps full list');
      await wait(160);

      const appsInfo = await client.evaluate(`(() => {
        const items = Array.from(document.querySelectorAll('#apps-grid .app-item'));
        return {
          names: items.map((el) => el.querySelector('.app-name')?.textContent || ''),
          keys: items.map((el) => el.querySelector('.app-launch-number')?.textContent || ''),
          hasMonogram: Boolean(document.querySelector('#apps-grid .app-monogram[data-tone]'))
        };
      })()`);
      assert.equal(appsInfo.names[0], 'Visual Studio Code', `Initial index order should be preserved, got ${appsInfo.names[0]}`);
      for (const demoted of ['LiveCaptions', 'VoiceAccess', 'Administrative Tools']) {
        assert.ok(appsInfo.names.indexOf(demoted) >= 12, `unlaunched system utility ${demoted} must follow regular apps`);
      }
      assert.deepEqual(appsInfo.keys.slice(0, 12), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '-', '=']);
      assert.equal(appsInfo.hasMonogram, true, 'app without icon must render soft .app-monogram[data-tone]');

      // When #search is focused and empty in apps mode, plain 1/0/-/= (without Alt) must NEVER launch apps or preventDefault
      const focusedPlainKeys = await client.evaluate(`(() => {
        const search = document.getElementById('search');
        search.value = '';
        search.focus();
        window.__openedApps = [];
        const targetEvents = [];
        for (const [key, code] of [['1', 'Digit1'], ['0', 'Digit0'], ['-', 'Minus'], ['=', 'Equal']]) {
          const evInput = new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true });
          search.dispatchEvent(evInput);
          const evDoc = new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true });
          document.dispatchEvent(evDoc);
          targetEvents.push({ key, inputPrevented: evInput.defaultPrevented, docPrevented: evDoc.defaultPrevented });
        }
        return {
          activeIsSearch: document.activeElement === search,
          opened: window.__openedApps.slice(),
          targetEvents
        };
      })()`);
      assert.equal(focusedPlainKeys.activeIsSearch, true, '#search must be focused in apps mode');
      assert.deepEqual(focusedPlainKeys.opened, [], `plain 1/0/-/= while #search is focused must not launch apps, got ${JSON.stringify(focusedPlainKeys.opened)}`);
      for (const item of focusedPlainKeys.targetEvents) {
        assert.equal(item.inputPrevented, false, `plain "${item.key}" on focused #search must not call preventDefault()`);
        assert.equal(item.docPrevented, false, `plain "${item.key}" on document while #search is focused must not call preventDefault()`);
      }

      // Real browser keyboard input (CDP Input.dispatchKeyEvent) while #search is focused must type characters, not launch apps
      await client.evaluate('window.__openedApps = []; const s = document.getElementById("search"); s.value = ""; s.focus(); true');
      for (const [key, code, vk] of [['-', 'Minus', 189], ['0', 'Digit0', 48], ['=', 'Equal', 187]]) {
        await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, text: key, windowsVirtualKeyCode: vk });
        await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk });
      }
      await wait(80);
      const typedResult = await client.evaluate(`(() => ({
        value: document.getElementById('search').value,
        opened: window.__openedApps.slice()
      }))()`);
      assert.equal(typedResult.value, '-0=', `typing -0= into focused #search must populate input, got "${typedResult.value}"`);
      assert.deepEqual(typedResult.opened, [], `typing -0= into focused #search must not launch apps, got ${JSON.stringify(typedResult.opened)}`);
      // Clear search and keep #search focused
      await client.evaluate(`(() => {
        const s = document.getElementById('search');
        s.value = '';
        s.dispatchEvent(new Event('input', { bubbles: true }));
        s.focus();
        return true;
      })()`);
      await wait(80);

      // Trigger Alt+0, Alt+-, Alt+= while #search is focused to launch slots 10, 11, 12 (each exactly once)
      const launchedWithAlt = await client.evaluate(`(() => {
        const search = document.getElementById('search');
        search.focus();
        const expectedSlots = Array.from(document.querySelectorAll('#apps-grid .app-item'))
          .slice(9, 12)
          .map((el) => el.dataset.path);
        window.__openedApps = [];
        for (const [key, code] of [['0', 'Digit0'], ['-', 'Minus'], ['=', 'Equal']]) {
          search.dispatchEvent(new KeyboardEvent('keydown', { key, code, altKey: true, bubbles: true, cancelable: true }));
        }
        return { expectedSlots, opened: window.__openedApps.slice() };
      })()`);
      assert.equal(launchedWithAlt.opened.length, 3, `Alt+0/-/= while #search focused must launch slots 10-12 once each, got ${JSON.stringify(launchedWithAlt.opened)}`);
      assert.deepEqual(launchedWithAlt.opened, launchedWithAlt.expectedSlots,
        `Alt+0/-/= must launch rendered slots 10-12 (${JSON.stringify(launchedWithAlt.expectedSlots)}), got ${JSON.stringify(launchedWithAlt.opened)}`);

      // Wait for openApp MRU usage update to settle and refresh rendered grid so DOM matches current slots 10-12
      await wait(60);
      await client.evaluate('document.getElementById("mode-actions").click(); document.getElementById("mode-apps").click(); true');
      await until(() => client.evaluate('document.querySelectorAll("#apps-grid .app-item").length === 15'), 3000, 'apps re-rendered');
      await wait(80);

      // When #search is blurred, plain 0/-/= directly on panel must launch slots 10, 11, 12 (and Shift+- must not)
      const launchedBlurred = await client.evaluate(`(() => {
        const search = document.getElementById('search');
        search.blur();
        const expectedSlots = Array.from(document.querySelectorAll('#apps-grid .app-item'))
          .slice(9, 12)
          .map((el) => el.dataset.path);
        window.__openedApps = [];
        const prevented = [];
        const shiftMinus = new KeyboardEvent('keydown', { key: '_', code: 'Minus', shiftKey: true, bubbles: true, cancelable: true });
        document.dispatchEvent(shiftMinus);
        for (const [key, code] of [['0', 'Digit0'], ['-', 'Minus'], ['=', 'Equal']]) {
          const ev = new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true });
          document.dispatchEvent(ev);
          prevented.push(ev.defaultPrevented);
        }
        return {
          activeIsSearch: document.activeElement === search,
          shiftMinusPrevented: shiftMinus.defaultPrevented,
          expectedSlots,
          opened: window.__openedApps.slice(),
          prevented
        };
      })()`);
      assert.equal(launchedBlurred.activeIsSearch, false, '#search must be blurred');
      assert.equal(launchedBlurred.shiftMinusPrevented, false, 'Shift+- must not trigger slot 11');
      assert.deepEqual(launchedBlurred.prevented, [true, true, true], 'blurred panel direct 0/-/= must preventDefault');
      assert.deepEqual(launchedBlurred.opened, launchedBlurred.expectedSlots,
        `blurred direct 0/-/= must launch current slots 10-12 (${JSON.stringify(launchedBlurred.expectedSlots)}), got ${JSON.stringify(launchedBlurred.opened)}`);
    });

    await test('启动台 7×5、自适应布局、拖动与跨页、按住 Alt、快速输入回车', async () => {
      await client.evaluate(`(() => {
        window.__openedApps = [];
        const apps = Array.from({length:73}, (_,i) => ({name:'软件 '+i,filePath:'fixture'+i}));
        window.suira.apps.list = async () => apps;
        window.suira.apps.layout = async () => window.__layout || [];
        window.suira.apps.saveLayout = async entries => {window.__layout=entries;return {ok:true}};
        return loadApps().then(() => layoutWrites);
      })()`);
      const count = () => client.evaluate("document.querySelectorAll('#apps-grid .app-item').length");
      assert.equal(await count(), 35);
      const badge = () => client.evaluate("getComputedStyle(document.querySelector('.app-launch-number')).display");
      assert.equal(await badge(), 'none');
      for (const type of ['keydown','keyup']) {
        await client.evaluate(`document.dispatchEvent(new KeyboardEvent('${type}',{key:'Alt'}))`);
        assert.equal(await badge(), type === 'keydown' ? 'grid' : 'none');
      }
      const point = index => client.evaluate(`(() => {
        const r = document.querySelectorAll('#apps-grid .app-item')[${index}].querySelector('.app-icon').getBoundingClientRect();
        return {x:r.x+r.width/2,y:r.y+r.height/2};
      })()`);
      const mouse = (type, point) => client.send('Input.dispatchMouseEvent', {
        type, button:'left', buttons:type==='mouseReleased'?0:1, clickCount:1, ...point
      });
      const first = await point(0), second = await point(1);
      await mouse('mousePressed',first);
      await mouse('mouseMoved',second);
      await mouse('mouseReleased',second);
      assert.deepEqual(await client.evaluate("layoutSnapshot()[0].paths"), ['fixture1','fixture0']);
      await client.evaluate("document.querySelector('#apps-grid button').click();true");
      const inside = await point(1);
      await mouse('mousePressed',inside);
      await mouse('mouseMoved',first);
      await mouse('mouseReleased',first);
      assert.deepEqual(await client.evaluate("layoutSnapshot().slice(0,2)"), ['fixture1','fixture0']);
      await mouse('mousePressed',await point(1));
      const before = {...first,x:first.x-50};
      await mouse('mouseMoved',before);
      await mouse('mouseReleased',before);
      assert.deepEqual(await client.evaluate("layoutSnapshot().slice(0,2)"), ['fixture0','fixture1']);
      await mouse('mousePressed',await point(0));
      await mouse('mouseMoved',{x:1140,y:220});
      await until(()=>client.evaluate('state.appPage === 1'),2000,'edge turn');
      await mouse('mouseMoved',before);
      await mouse('mouseReleased',before);
      assert.equal(await client.evaluate("layoutSnapshot().indexOf('fixture0')"),35);
      assert.equal(await client.evaluate('window.__openedApps.length'),0);
      await client.send('Input.dispatchMouseEvent',{type:'mouseWheel',x:240,y:260,deltaX:0,deltaY:120});
      await until(()=>client.evaluate('state.appPage===2'),2000,'mouse wheel snap');
      assert.equal(await count(),3);
      await client.send('Input.dispatchMouseEvent',{type:'mouseWheel',x:240,y:260,deltaX:-360,deltaY:0});
      await until(()=>client.evaluate('state.appPage===1'),2000,'horizontal swipe snap');
      await client.send('Emulation.setDeviceMetricsOverride',{width:720,height:510,deviceScaleFactor:1,mobile:false});
      await until(async()=>await count()===20,2000,'small screen grid');
      assert.equal(await client.evaluate("document.getElementById('apps-grid').scrollHeight <= document.getElementById('apps-grid').clientHeight+1"),true);
      await client.evaluate(`(() => {
        window.suira.search.query = async value => [{title:value,kind:'app',appPath:value,id:'app:'+value}];
        const search=document.getElementById('search');
        search.focus();
        search.value='wx';
        search.dispatchEvent(new Event('input'));
        search.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
      })()`);
      await until(()=>client.evaluate('window.__openedApps.length===1'),1500,'fast enter');
      assert.deepEqual(await client.evaluate('window.__openedApps'),['wx']);
    });

    await test('随手面板许可证胶囊、键盘隔离与回链自动激活', async () => {
      await loadPage('quickpanel.html', QUICK_PANEL_SIZE.width, QUICK_PANEL_SIZE.height);
      await until(() => client.evaluate('document.querySelectorAll(".key").length === 38'), 4000, 'license panel keys');
      await client.evaluate('document.getElementById("guide-close").click(); true');
      const layout = await client.evaluate(`(() => {
        const badge = document.getElementById('quick-license-btn');
        const chip = document.getElementById('hotkey-status-chip');
        const right = badge.getBoundingClientRect();
        return { text: badge.textContent, hidden:chip.hidden, bottom: innerHeight - right.bottom };
      })()`);
      assert.equal(layout.text, '免费版 · 升级 Pro');
      assert.ok(layout.hidden && layout.bottom < 30, JSON.stringify(layout));
      const freeSummary = await client.evaluate(`(() => ({
        rows: document.querySelectorAll('#license-trials-list .license-trial-row').length,
        exhausted: [...document.querySelectorAll('#license-trials-list .license-trial-row')].some(row => row.textContent.includes('已用完')),
        core: document.querySelector('.license-core-benefits')?.textContent || ''
      }))()`);
      assert.equal(freeSummary.rows, 2);
      assert.equal(freeSummary.exhausted, true);
      assert.ok(await client.evaluate('document.getElementById("license-trials-list").textContent.includes("剩余 3/5 次")'));
      assert.ok(await client.evaluate('document.getElementById("license-buy-btn").textContent.includes("¥9.90")'));
      assert.ok(freeSummary.core.includes('长截图') && freeSummary.core.includes('录屏'));
      await client.evaluate('document.getElementById("toolbox").click(); true');
      await wait(120);
      assert.equal(await client.evaluate('document.querySelectorAll("#tool-grid .tool-pro-badge").length'), 3);
      for (const scheme of ['dark', 'light']) {
        await client.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
        await client.evaluate('document.getElementById("quick-license-btn").click(); true');
        assert.equal(await client.evaluate('document.activeElement.id'), 'license-key-input');
        await client.send('Input.insertText', { text: 'sui ra' });
        assert.equal(await client.evaluate('document.getElementById("license-key-input").value'), 'sui ra');
        await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        assert.equal(await client.evaluate('document.getElementById("license-backdrop").hidden'), true);
        await client.evaluate('document.getElementById("license-key-input").value = ""; true');
      }
      await client.send('Emulation.setEmulatedMedia', { features: [] });
      await client.evaluate('window.__handlers["license:updated"][0]({ activated: false, pendingKey: "SUIRA-TEST-FLOW" }); true');
      await until(() => client.evaluate('document.getElementById("quick-license-btn").textContent === "Pro 已激活"'), 2000, 'license activated');
      assert.deepEqual(await client.evaluate('window.__licenseCalls'), ['SUIRA-TEST-FLOW']);
      assert.equal(await client.evaluate('document.getElementById("license-active-box").hidden'), false);
      assert.equal(await client.evaluate('document.getElementById("license-buy-btn").hidden'), true);
      await client.evaluate('document.getElementById("license-copy-btn").click(); document.getElementById("license-verify-btn").click(); true');
      await until(() => client.evaluate('window.__copiedLicenses.length === 1'), 2000, 'license copied');
      assert.deepEqual(await client.evaluate('window.__copiedLicenses'), ['SUIRA-TEST-KEY']);
      assert.equal(await client.evaluate('document.getElementById("license-active-seats").textContent'), '已激活 1 / 2 台电脑');
      assert.equal(await client.evaluate('document.getElementById("license-seat-fill").style.width'), '50%');
      assert.equal(await client.evaluate('document.getElementById("license-pro-boundary").textContent'), '自动滚动、批量处理、步骤 PDF、高帧录制、讲解字幕、智能分类和更多历史已解锁。工作现场、语音和写作不限。');
      assert.equal(await client.evaluate('document.querySelectorAll("#tool-grid .tool-pro-badge").length'), 0);
      await client.evaluate('document.getElementById("license-deactivate-btn").click(); true');
      assert.equal(await client.evaluate('document.getElementById("license-deactivate-btn").textContent'), '再次点击确认解绑本机');
      assert.equal(await client.evaluate('window.__deactivateCalls'), 0);
      await client.evaluate('document.getElementById("license-deactivate-btn").click(); true');
      assert.equal(await client.evaluate('window.__deactivateCalls'), 0);
      await wait(4100);
      assert.equal(await client.evaluate('document.getElementById("license-deactivate-btn").textContent'), '解绑本机');
      assert.equal(await client.evaluate('window.__deactivateCalls'), 0);
      await client.evaluate('document.getElementById("license-deactivate-btn").click(); true');
      assert.equal(await client.evaluate('window.__deactivateCalls'), 0);
      await wait(700);
      await client.evaluate('document.getElementById("license-deactivate-btn").click(); true');
      await until(() => client.evaluate('window.__deactivateCalls === 1'), 2000, 'safe unbind');
      await client.evaluate('window.__handlers["license:updated"][0]({ activated: false, plan: "free" }); true');
      assert.equal(await client.evaluate('document.getElementById("quick-license-btn").textContent'), '免费版 · 升级 Pro');
    });

    await test('设置开关失败回退、重复触发、数字范围和确认反馈', async () => {
      await loadPage('index.html?tool=settings', 540, 680);
      await until(()=>client.evaluate("document.getElementById('setting-record').checked"),6000,'settings ready');
      await client.evaluate(`document.querySelector('[data-setting-tab="data"]').click();true`);
      await until(()=>client.evaluate("document.getElementById('setting-record').getClientRects().length>0"),3000,'clipboard setting visible');
      const result=await client.evaluate(`(async()=>{
        const api=window.suira.settings,record=document.getElementById('setting-record');
        const days=document.getElementById('setting-days'),out=[];
        let calls=0,finish;
        api.update=()=>new Promise(resolve=>{calls++;finish=resolve;});
        const tick=()=>new Promise(r=>setTimeout(r,25));
        record.focus();record.click();record.click();
        out.push(calls,record.ariaBusy,record.checked);
        finish({ok:false,error:'无法保存设置'});await tick();
        out.push(record.checked,record.ariaBusy,document.activeElement===record);
        record.click();finish({ok:true,settings:{recordClipboard:false}});await tick();
        out.push(record.checked,record.ariaBusy,!!document.querySelector('#global-toast .icon-copied'));
        days.value='0';days.dispatchEvent(new Event('change'));out.push(calls);
        days.value='100';days.dispatchEvent(new Event('change'));finish({ok:true,settings:{retentionDays:90}});await tick();
        out.push(days.value,days.readOnly,calls);
        return out;
      })()`);
      assert.deepEqual(result,[1,'true',false,true,null,true,false,null,true,2,'90',false,3]);
    });

    await test('独立设置小窗中许可证卡片完整显示且可打开激活弹层', async () => {
      await loadPage('index.html?tool=settings', 540, 680);
      await until(() => client.evaluate('document.documentElement.classList.contains("settings-window") && document.getElementById("page-settings").classList.contains("is-active")'), 4000, 'standalone settings window');
      assert.equal(await client.evaluate('getComputedStyle(document.querySelector(".titlebar")).display'), 'none', 'Standalone settings hides workbench titlebar');
      assert.equal(await client.evaluate('document.querySelectorAll(".sw-tabs [data-setting-tab]").length'), 4, 'Standalone settings shows 4 top pill tabs');
      assert.equal(await client.evaluate('document.querySelectorAll("#setting-license-trials .license-trial-row").length'), 2);
      assert.equal(await client.evaluate('document.getElementById("setting-license-boundary").textContent'), '手动长截图、单张识字和翻译不限。免费版显示最近 100 条剪贴板历史，可保存 3 个工作现场。');
      await client.evaluate('document.getElementById("setting-license-open").click(); true');
      assert.equal(await client.evaluate('document.getElementById("license-backdrop").hidden'), false);
      await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      assert.equal(await client.evaluate('document.getElementById("license-backdrop").hidden'), true);
    });

    await test('宽版设置显示独立侧栏，方向键切换标题和内容', async () => {
      await loadPage('index.html?tool=settings',886,734);
      await until(() => client.evaluate('document.documentElement.classList.contains("settings-window")'),4000,'settings');
      const result = await client.evaluate(`(() => {
        const tab = document.querySelector('[data-setting-tab=general]');
        tab.click();
        tab.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));
        const area = document.querySelector('#page-settings .settings-layout');
        return [document.getElementById('sw-title').textContent, tab.getBoundingClientRect().right <= area.getBoundingClientRect().left, area.scrollWidth<=area.clientWidth];
      })()`);
      assert.deepEqual(result,['AI 与语音',true,true]);
    });

    // Real DOM check for Defect 5: Standalone settings theme button single-line + split cards
    await test('实机 DOM 验收 5：独立设置小窗「跟随壁纸」单行不折行 + 短语展开/窗口排布双独立卡片', async () => {
      await loadPage('index.html?tool=settings', 540, 680);
      await until(() => client.evaluate('document.getElementById("page-settings").classList.contains("is-active")'), 4000, 'settings page');
      await wait(120);

      const themeBtns = await client.evaluate(`(() => {
        return Array.from(document.querySelectorAll('#theme-presets button')).map((btn) => {
          const r = btn.getBoundingClientRect();
          return {
            preset: btn.dataset.preset,
            text: btn.textContent.trim(),
            height: Math.round(r.height),
            scrollWidth: btn.scrollWidth,
            clientWidth: btn.clientWidth
          };
        });
      })()`);
      assert.ok(themeBtns.length >= 6);
      for (const b of themeBtns) {
        assert.ok(b.height <= 46, `theme button "${b.text}" wrapped vertically (height=${b.height}px)`);
        assert.ok(b.scrollWidth <= b.clientWidth + 1, `theme button "${b.text}" overflowed horizontally (${b.scrollWidth} > ${b.clientWidth})`);
      }

      // Snippets and window-layout cards are distinct cards under the general tab
      await wait(60);
      const splitCards = await client.evaluate(`(() => {
        const s = document.getElementById('snippets-card');
        const w = document.getElementById('window-layout-card');
        return {
          distinct: s && w && s !== w,
          snippetsVisible: Boolean(s && !s.hidden && s.getBoundingClientRect().height > 0),
          layoutVisible: Boolean(w && !w.hidden && w.getBoundingClientRect().height > 0),
          snippetsHasIds: ['setting-snippet-expander', 'snippet-trigger', 'snippet-body', 'snippet-save-btn', 'snippet-list']
            .every((id) => Boolean(s?.querySelector('#' + id))),
          layoutHasIds: Boolean(w?.querySelector('#window-focus-mode-btn') && w?.querySelector('#script-run-btn') && w?.querySelectorAll('[data-workspace-layout]').length === 3)
        };
      })()`);
      assert.deepEqual(splitCards, {
        distinct: true,
        snippetsVisible: true,
        layoutVisible: true,
        snippetsHasIds: true,
        layoutHasIds: true
      });
    });

    await test('应用更新显示增量大小、下载速度、剩余时间和线路，完成后清除速度', async () => {
      await loadPage('quickpanel.html', QUICK_PANEL_SIZE.width, QUICK_PANEL_SIZE.height);
      await until(() => client.evaluate('typeof renderUpdate === "function"'), 6000, 'updater');
      const transfer = await client.evaluate(`(() => {
        const get = id => document.getElementById('update-'+id);
        get('dialog').hidden = false;
        const update = {phase:'downloading',current:'1.0.0',version:'1.0.1'};
        renderUpdate({...update,testing:true});
        const scanning = get('message').textContent;
        renderUpdate({...update,mode:'delta',host:'download.suira.me',total:12000000,transferred:3000000,
          percent:25,bytesPerSecond:1500000,remainingSeconds:6});
        const text = get('transfer').innerText;
        const fits = get('transfer').scrollWidth <= get('transfer').clientWidth + 1;
        const progress = get('progress').value;
        renderUpdate({...update,phase:'ready'});
        return {scanning,text,fits,progress,hidden:get('transfer').hidden};
      })()`);
      assert.match(transfer.scanning,/测速/);
      for(const item of ['增量更新','download.suira.me','3.0 / 12.0 MB','1.50 MB/s','约剩 6 秒']) {
        assert.ok(transfer.text.includes(item), transfer.text);
      }
      assert.equal(transfer.progress,25);
      assert.ok(transfer.fits && transfer.hidden);
    });

    await test('日历翻月方向、农历和钉住失败后保持原视图并可重试', async () => {
      await loadPage('index.html?tool=calendar',460,714);
      await until(()=>client.evaluate('!!document.querySelector("#cd-grid .cd-cell")'),6000,'calendar ready');
      const result=await client.evaluate(`(async()=>{
        const el=id=>document.getElementById(id),out=[];
        const lunar=el('calendar-mode-lunar-btn'),pin=el('calendar-mode-pin-btn');
        const tick=()=>new Promise(r=>setTimeout(r,35));
        const animations=()=>getComputedStyle(el('cd-grid')).animationName;
        el('cd-next').click();
        out.push(animations(),el('cd-next').querySelector('svg').getAttribute('aria-hidden'));
        el('cd-prev').click();
        out.push(el('cd-paper').classList.contains('is-flip-prev'));
        let finish,changes=0;
        const wait=()=>new Promise(resolve=>{finish=resolve;changes++;});
        window.suira.settings.update=wait;
        window.suira.workspace.calendarSetWindowMode=wait;
        lunar.click();lunar.click();await tick();
        out.push(changes,lunar.ariaBusy,lunar.ariaPressed);
        finish({ok:false,error:'保存失败'});await tick();
        out.push(lunar.ariaBusy,lunar.ariaPressed);
        lunar.click();await tick();finish({ok:true});await tick();out.push(lunar.ariaPressed);
        pin.focus();pin.click();pin.click();await tick();
        out.push(changes,pin.ariaBusy,document.documentElement.dataset.calMode);
        finish({ok:false,error:'无法钉住'});await tick();
        out.push(pin.ariaBusy,document.documentElement.dataset.calMode);
        pin.click();await tick();finish({ok:true});await tick();
        out.push(document.documentElement.dataset.calMode,document.activeElement.id);
        window.suira.workspace.calendarDraft=async()=>[{date:'2027-01-04',title:'确认截图'}];
        window.sendCalendarDraft();await tick();
        finish({ok:false,error:'展开失败'});await tick();
        out.push(document.documentElement.dataset.calMode);
        el('calendar-mode-expand-btn').click();await tick();finish({ok:true});await tick();
        out.push(document.activeElement.id,el('cd-ev-title').value);
        return out;
      })()`);
      const reduce = await client.evaluate("matchMedia('(prefers-reduced-motion:reduce)').matches");
      assert.deepEqual(result,[reduce?'none':'cd-month-in','true',!reduce,1,'true','false',null,'false','true',
        3,'true','desk',null,'desk','pin','calendar-mode-expand-btn','pin','cd-ev-title','确认截图']);
    });

    await test('日历选日、保存、检索、切换保护、扣费月份和双周期额度', async () => {
      await loadPage('index.html?tool=calendar', 460, 714);
      await until(() => client.evaluate('!!document.querySelector("#cd-grid .cd-cell")'), 6000, 'calendar ready');
      const value = await client.evaluate(`(async () => {
        const el = id => document.getElementById(id);
        const tab = name => document.querySelector('[data-cd-tab="'+name+'"]').click();
        const tick = () => new Promise(resolve => setTimeout(resolve, 40));
        const type = (id, text) => {
          el(id).value = text;
          el(id).dispatchEvent(new Event('input', { bubbles:true }));
        };
        const out = {};
        const api = window.suira.workspace;
        window.showGlobalToast ??= () => {};
        api.save = async (_, payload) => {
          out.saved = payload;
          api.list = async () => [{ id:'a', title:payload.title, text:payload.text, meta:payload }];
          return {ok:true};
        };
        tab('events');
        el('cd-next').click();
        const month = el('cd-jump').value.slice(0,7);
        document.querySelector('#cd-grid [data-day="14"]').click();
        el('cd-add-ev-btn').click();
        out.date = el('cd-ev-date').value === month+'-14';
        type('cd-ev-title','团队例会');
        type('cd-ev-location','会议室 A');
        type('cd-ev-notes','第一行\\n第二行');
        el('calendar-mode-lunar-btn').click();
        await tick();
        tab('subs');
        out.prompt = Boolean(document.querySelector('.cd-confirm[open]'));
        document.querySelector('.cd-confirm [value=cancel]').click();
        await tick();
        out.preserved = el('cd-ev-title').value;
        el('cd-ev-form').requestSubmit();
        await tick();
        type('cd-search','无匹配');
        out.empty = !!document.querySelector('#cd-list .cd-empty-quiet');
        type('cd-search','会议室 a');
        out.found = document.querySelector('#cd-list .cd-row-name')?.textContent;
        document.querySelector('#cd-status [data-index="2"]').click();
        out.filtered = !document.querySelector('#cd-list .cd-row');
        document.querySelector('#cd-status [data-index="0"]').click();
        document.querySelector('#cd-list .cd-row-left').click();
        document.querySelector('#cd-list [data-ev-act="del"]').click();
        out.deletePrompt = Boolean(document.querySelector('.cd-confirm[open]'));
        document.querySelector('.cd-confirm [value=cancel]').click();
        await tick();
        el('cd-next').click();
        out.crossMonth = document.querySelector('#cd-list .cd-row-name')?.textContent;
        tab('subs');
        el('cd-add-bill-btn').click();
        type('cd-bill-name','年费');
        type('cd-bill-amount','99');
        el('cd-bill-cycle').value='yearly';
        el('cd-bill-cycle').dispatchEvent(new Event('change',{bubbles:true}));
        type('cd-bill-month','2');
        type('cd-bill-day','31');
        api.calendarBillingSave = async bill => { out.bill = bill; return {ok:true,items:[bill]}; };
        el('cd-bill-form').requestSubmit();
        await tick();
        out.due = document.querySelector('#cd-grid .is-selected')?.dataset.day;
        el('cd-hero-btn').click();
        await new Promise(resolve => setTimeout(resolve, 500));
        out.annual = el('cd-hero-num').textContent;
        tab('quotas');
        el('cd-add-quota-btn').click();
        type('cd-q-name','我的账号');
        for (const key of ['short','week']) {
          const check = el('cd-q-en-'+key);
          if (!check.checked) check.click();
        }
        type('cd-q-reset-short','2031-04-10T05:00');
        type('cd-q-reset-week','2031-04-15T09:00');
        api.calendarQuotaSave = async acc => {
          out.times = acc.windows.slice(0,2).map(w => new Date(w.resetAt).getDate());
          return {ok:true,accounts:[acc]};
        };
        el('cd-quota-form').requestSubmit();
        await tick();
        el('calendar-mode-pin-btn').click();
        await tick();
        document.querySelector('.cd-pin-left').click();
        await tick();
        out.expanded = document.documentElement.dataset.calMode === 'desk' && el('cd-seg-bar').dataset.active === 'events';
        return out;
      })()`);
      assert.ok(value.date && value.prompt && value.expanded, JSON.stringify(value));
      assert.equal(value.preserved,'团队例会');
      assert.equal(value.saved.location,'会议室 A');
      assert.equal(value.saved.text,'第一行\n第二行');
      assert.ok(value.empty && value.filtered);
      assert.equal(value.found,'团队例会');
      assert.ok(value.deletePrompt);
      assert.equal(value.crossMonth, value.found);
      assert.equal(value.bill.month,2);
      assert.equal(value.annual,'99.00');
      assert.ok(['28','29'].includes(value.due));
      assert.deepEqual(value.times,[10,15]);
    });

    // Real DOM check for Defect 7: Calendar standalone tool window single-row quick form + HH:mm clock
    await test('实机 DOM 验收 7：日历右栏单行快速输入与详细按钮不折行、标题栏无跳秒', async () => {
      await loadPage('index.html?tool=calendar', 1180, 800);
      await until(() => client.evaluate('document.querySelectorAll("#calendar-grid .calendar-day").length > 0 && Boolean(document.getElementById("calendar-quick-form")) && Boolean(document.getElementById("calendar-clock")?.textContent)'), 6000, 'calendar tool window');
      await until(() => client.evaluate('document.documentElement.dataset.calMode === "desk" && Boolean(document.getElementById("cd-month-title")?.textContent)'), 6000, 'desk calendar data');
      await client.evaluate('document.getElementById("calendar-mode-lunar-btn").click(); true');
      await until(() => client.evaluate('document.documentElement.dataset.calMode === "desk" && document.querySelector("#cd-grid.is-lunar .cd-lunar-sub")?.offsetWidth > 0'), 6000, 'inline lunar dates');
      // The desk now shows lunar dates inline. Exercise the classic layout
      // separately with the optional desk renderer absent.
      await loadPage('index.html?tool=calendar&testClassicCalendar=1', 1180, 800);
      await until(() => client.evaluate('document.querySelector("#calendar-grid .calendar-day") && document.getElementById("calendar-quick-title").offsetWidth > 0'), 6000, 'classic calendar');

      const cal = await client.evaluate(`(() => {
        const clockText = document.getElementById('calendar-clock')?.textContent?.trim() || '';
        const form = document.getElementById('calendar-quick-form');
        const newBtn = document.getElementById('calendar-new');
        const titleInput = document.getElementById('calendar-quick-title');
        const children = Array.from(form.children).filter((el) => !el.hidden && getComputedStyle(el).display !== 'none');
        const tops = children.map((el) => Math.round(el.getBoundingClientRect().top));
        const formRect = form.getBoundingClientRect();
        const newBtnRect = newBtn.getBoundingClientRect();
        const titleRect = titleInput.getBoundingClientRect();
        newBtn.click();
        const eventFormVisible = !document.getElementById('event-form').hidden;
        return {
          clockText,
          newBtnInsideForm: form.contains(newBtn),
          newBtnText: newBtn.textContent.trim(),
          newBtnWidth: Math.round(newBtnRect.width),
          titleWidth: Math.round(titleRect.width),
          formScrollW: form.scrollWidth,
          formClientW: form.clientWidth,
          sameRow: tops.every((t) => Math.abs(t - tops[0]) <= 3),
          formHeight: Math.round(formRect.height),
          eventFormVisible
        };
      })()`);
      assert.match(cal.clockText, /^\d{2}:\d{2}$/, `titlebar clock must be HH:mm without seconds: ${cal.clockText}`);
      assert.equal(cal.newBtnInsideForm, true, '#calendar-new must live inside #calendar-quick-form');
      assert.equal(cal.newBtnText, '详细');
      assert.ok(cal.newBtnWidth < 90, `#calendar-new must be compact inline button, not full-width bar (${cal.newBtnWidth}px)`);
      assert.equal(cal.sameRow, true, 'quick-add inputs and detail button must sit on a single row');
      assert.ok(cal.formHeight <= 40, `quick-add row height should be single-line <=40px, got ${cal.formHeight}px`);
      assert.ok(cal.formScrollW <= cal.formClientW + 1, `quick-add row must not overflow horizontally (${cal.formScrollW} > ${cal.formClientW})`);
      assert.ok(cal.titleWidth >= 60, `quick-title input must retain usable width (>=60px), got ${cal.titleWidth}px`);
      assert.equal(cal.eventFormVisible, true, 'clicking 详细 must still expand #event-form');
    });

    // Real DOM check for Defect 8: Notes subtle empty-title placeholder + sidebar first-line-as-title & no "无摘要"
    await test('实机 DOM 验收 8：速记本收敛空标题占位、侧栏首行即标题且零「无摘要」', async () => {
      await loadPage('notes.html', 640, 460);
      await until(() => client.evaluate('typeof window.__openNote === "function"'), 5000, 'notes mock');
      await client.evaluate('window.__openNote("n1"); true');
      await until(() => client.evaluate('document.getElementById("note").dataset.state === "ready"'), 5000, 'note ready');
      await wait(120);

      const notesRes = await client.evaluate(`(async () => {
        const titleInput = document.getElementById('note-page-title');
        titleInput.blur();
        const emptyFontSize = parseFloat(getComputedStyle(titleInput).fontSize);
        const emptyHasTitle = titleInput.dataset.hasTitle;
        // Open index drawer if hidden
        if (document.getElementById('note-index').hidden) {
          document.getElementById('note-all')?.click();
          await new Promise((r) => setTimeout(r, 120));
        }
        const cards = Array.from(document.querySelectorAll('#note-pages button')).map((btn) => ({
          id: btn.dataset.id,
          title: btn.querySelector('b')?.textContent || '',
          preview: btn.querySelector('.note-page-preview')?.textContent || '',
          isTime: Boolean(btn.querySelector('.note-page-preview.is-time'))
        }));
        const allPagesText = document.getElementById('note-pages')?.textContent || '';
        // Simulate typing into #note-page-title to confirm input listener compatibility
        titleInput.value = '手动标题';
        titleInput.dispatchEvent(new Event('input', { bubbles: true }));
        const filledHasTitle = titleInput.dataset.hasTitle;
        return { emptyFontSize, emptyHasTitle, filledHasTitle, cards, allPagesText };
      })()`);

      assert.equal(notesRes.emptyHasTitle, 'false');
      assert.equal(notesRes.emptyFontSize, 12, `unfocused empty #note-page-title should shrink to 12px, got ${notesRes.emptyFontSize}px`);
      assert.equal(notesRes.filledHasTitle, 'true', 'typing into #note-page-title must update data-has-title to true');
      assert.ok(!notesRes.allPagesText.includes('无摘要'), 'sidebar cards must never display 无摘要');
      const byId = Object.fromEntries(notesRes.cards.map((c) => [c.id, c]));
      assert.equal(byId.n1.title, '单行速记内容');
      assert.equal(byId.n1.isTime, true);
      assert.equal(byId.n2.title, '第一行标题');
      assert.equal(byId.n2.preview, '第二行才是摘要内容');
      assert.equal(byId.n3.title, '自定义标题');
      assert.equal(byId.n3.preview, '正文第一句');
    });

    await test('实机浏览器零未捕获异常', () => {
      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join(' | ')}`);
    });
  } finally {
    if (client) await client.close().catch(() => {});
    try { server.close(); } catch {}
  }
}

(async () => {
  console.log('\n== 8 处实机 UI/UX 硬伤回归验收 ==');

  // 1. 剪贴板双栏视图（Split View）左栏缩略图与截断修复
  await test('硬伤 1：剪贴板双栏视图左栏固定比例缩略图槽与防半截字裁切', () => {
    const css = read('src/clipboardbar.css');
    const js = read('src/clipboardbar.js');

    assert.match(css, /\.bar:is\(\[data-view="split"\],\s*\.is-split-view\)\s+\.bar-card\s*\{[^}]*height:\s*56px/);
    assert.match(css, /\.bar:is\(\[data-view="split"\],\s*\.is-split-view\)\s+\.card-image-slot\s*\{[^}]*width:\s*48px;[^}]*height:\s*36px/);
    assert.match(css, /\.bar:is\(\[data-view="split"\],\s*\.is-split-view\)\s+\.card-image-slot\s+\.card-thumb\s*\{[^}]*object-fit:\s*contain/);
    assert.match(css, /\.bar:is\(\[data-view="split"\],\s*\.is-split-view\)\s+\.card-image-meta\s*\{[^}]*display:\s*flex/);
    assert.match(css, /\.bar:is\(\[data-view="split"\],\s*\.is-split-view\)\s+\.card-snippet\s*\{[^}]*display:\s*block[^}]*text-overflow:\s*ellipsis/);
    assert.match(js, /classList\.toggle\('is-split-view',\s*isSplit\)/);
    assert.match(js, /card-image-slot/);
    assert.match(js, /card-image-meta/);
    const imageFn = js.slice(js.indexOf('function imageVisual('), js.indexOf('function cardButton('));
    assert.doesNotMatch(imageFn, /card-caption/);
  });

  // 2. 剪贴板画廊卡片：去域名三重复、代码语法高亮去重徽章、底栏去字节噪音
  await test('硬伤 2：剪贴板画廊卡片去域名重复、代码高亮与底栏元数据净化', () => {
    const SmartCard = require('../src/components/smart-card');
    const js = read('src/clipboardbar.js');
    const css = read('src/clipboardbar.css');
    const vendor = read('src/vendor/suira-components.js');

    const codeText = 'const answer = 42;\nfunction greet(name) {\n  return "hi " + name;\n}';
    const codeDesc = SmartCard.describeItem({ kind: 'text', text: codeText });
    assert.equal(codeDesc?.type, 'code');
    assert.equal(codeDesc.badge, 'JS · 4 行');
    assert.equal(codeDesc.summary, '', 'code card summary must not repeat lang and line count');
    assert.ok(codeDesc.actionLabel, 'code card provides quick copy action');

    const fakeDoc = {
      createElement(tag) {
        return {
          tagName: tag.toUpperCase(),
          className: '',
          textContent: '',
          children: [],
          append(...nodes) { this.children.push(...nodes); }
        };
      },
      createTextNode(text) { return { nodeType: 3, textContent: text }; }
    };
    const origDoc = global.document;
    global.document = fakeDoc;
    let rendered;
    try {
      rendered = SmartCard.renderHighlightedCode(codeText, { lang: 'JS', maxLines: 5, compact: true });
    } finally {
      if (origDoc === undefined) delete global.document;
      else global.document = origDoc;
    }
    assert.ok(rendered?.node);
    assert.equal(rendered.node.className, 'smart-code-pre is-compact');
    const codeNode = rendered.node.children[0];
    assert.ok(codeNode.children.some((n) => n.className === 'tok-kw' && n.textContent === 'const'));
    assert.ok(codeNode.children.some((n) => n.className === 'tok-num' && n.textContent === '42'));
    assert.ok(codeNode.children.some((n) => n.className === 'tok-str' && n.textContent === '"hi "'));

    const detailsStart = js.indexOf('  function formatSize(');
    const detailsEnd = js.indexOf('  function linkDomain(', detailsStart);
    assert.ok(detailsStart > 0 && detailsEnd > detailsStart);
    const detailsSandbox = {
      sizeFormat: new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 }),
      fileCount: () => 2
    };
    vm.runInNewContext(js.slice(detailsStart, detailsEnd) + '\nthis.textDetails = textDetails; this.cardDetails = cardDetails;', detailsSandbox);
    const singleLine = detailsSandbox.textDetails('hello world');
    assert.equal(singleLine, '11 字符');
    assert.doesNotMatch(singleLine, /\bB\b|KB|MB/, 'single-line text must not display UTF-8 byte count');
    const multiLine = detailsSandbox.textDetails('line 1\nline 2\nline 3');
    assert.equal(multiLine, '3 行 · 20 字符');
    assert.doesNotMatch(multiLine, /\bB\b|KB|MB/, 'multi-line text must not display UTF-8 byte count');
    const imgMeta = detailsSandbox.cardDetails({ kind: 'image', meta: { width: 640, height: 380, byteSize: 13210 } });
    assert.equal(imgMeta, '640×380 · 12.9 KB', 'image metadata must preserve resolution and KB size');

    assert.match(js, /function linkPath\(url\)/);
    assert.match(js, /function hydrateCodeCards\(\)/);
    assert.match(css, /\.card-code-host\s+\.smart-code-pre\.is-compact/);
    const vendorSandbox = { globalThis: null, window: {} };
    vendorSandbox.globalThis = vendorSandbox;
    vm.runInNewContext(vendor, vendorSandbox);
    const vendorDesc = vendorSandbox.SuiraSmartCard?.describeItem?.({ kind: 'text', text: codeText });
    assert.equal(vendorDesc?.actionLabel, '复制代码', 'vendor bundle must be rebuilt after updating smart-card.js');
    assert.equal(vendorDesc?.summary, '', 'vendor bundle code summary must not repeat lang and line count');
  });

  // 3. 随手面板顶栏模式切换器三段合一
  await test('硬伤 3：随手面板顶栏模式切换器 [动作 | 应用 | 工具箱] 三段合一共享滑块', () => {
    const html = read('src/quickpanel.html');
    const css = read('src/quickpanel.css');
    const js = read('src/quickpanel.js');

    const modesMatch = html.match(/<div class="panel-modes"[^>]*data-selection-group[^>]*>([\s\S]*?)<\/div>/);
    assert.ok(modesMatch, '.panel-modes[data-selection-group] must exist');
    const modesInner = modesMatch[1];
    assert.match(modesInner, /id="mode-actions"/);
    assert.match(modesInner, /id="mode-apps"/);
    assert.match(modesInner, /id="toolbox"/);
    assert.equal((html.match(/id="toolbox"/g) || []).length, 1);
    assert.match(js, /\$?\('#mode-actions'\)\?\.setAttribute\('aria-pressed'/);
    assert.match(js, /\$?\('#mode-apps'\)\?\.setAttribute\('aria-pressed'/);
    assert.match(js, /\$?\('#toolbox'\)\.setAttribute\('aria-pressed'/);
    assert.match(css, /\.panel\[data-presentation="window"\]\s+\.panel-modes\s+\.toolbox-btn\s*\{[^}]*background:\s*transparent/);
  });

  // 4. 首次冷启动引导弹窗去滚动条与 Alt 轻点与按住说明
  await test('硬伤 4：首次冷启动引导弹窗紧凑布局与 Alt 轻点与按住说明', () => {
    const guide = read('src/first-run.js');
    const css = read('src/first-run.css');
    assert.match(guide, /轻点 Alt 打开面板，按住预览键位/);
    assert.doesNotMatch(guide, /0\.45\s*秒/);
    assert.match(guide, /dialog\.showModal/);
    assert.match(css, /@media\(max-height:520px\)/);
    assert.match(css, /prefers-reduced-motion:reduce/);
  });

  // 5. 设置页孤字折行修复与短语 / 窗口排布卡片拆分
  await test('硬伤 5：设置页主题按钮不折行与短语/分屏脚本卡片拆分', () => {
    const css = read('src/theme-settings.css');
    const html = read('src/index.html');
    const ws = read('src/workspace.js');

    assert.match(css, /\.theme-presets button\s*\{[^}]*white-space:\s*nowrap/);
    assert.doesNotMatch(css, /\.theme-presets button\s*\{[^}]*overflow-wrap:\s*anywhere/);

    const snippetsMatch = html.match(/<section class="setting-card" id="snippets-card"[^>]*>([\s\S]*?)<\/section>/);
    const layoutMatch = html.match(/<section class="setting-card" id="window-layout-card"[^>]*>([\s\S]*?)<\/section>/);
    assert.ok(snippetsMatch, '#snippets-card must exist');
    assert.ok(layoutMatch, '#window-layout-card must exist as a separate card');
    assert.match(snippetsMatch[0], /data-category="tools"/);
    assert.match(layoutMatch[0], /data-category="tools"/);
    assert.match(snippetsMatch[1], /全局短语自动展开（Snippets）/);
    assert.match(layoutMatch[1], /桌面窗口排布与本地脚本/);

    for (const id of ['setting-snippet-expander', 'snippet-trigger', 'snippet-body', 'snippet-save-btn', 'snippet-list']) {
      assert.ok(snippetsMatch[1].includes(`id="${id}"`), `#snippets-card must preserve #${id}`);
    }
    for (const token of ['data-workspace-layout="ide-browser-60-40"', 'data-workspace-layout="split-50-50"', 'data-workspace-layout="triple-studio"', 'id="window-focus-mode-btn"', 'id="script-run-btn"']) {
      assert.ok(layoutMatch[1].includes(token), `#window-layout-card must preserve ${token}`);
    }
    assert.doesNotMatch(snippetsMatch[1], /data-workspace-layout/, 'window layout buttons must not stay mixed inside snippets card');
    assert.match(ws, /normalizeSettingTab/);
  });

  // 6. 应用启动台智能排序（MRU 提权 + Windows 系统辅助工具降权）与 10-12 快捷键角标
  await test('硬伤 6：应用启动台智能排序与 10-12 位快捷键角标 (0/-/=)', () => {
    const { isLowPrioritySystemApp, sortLaunchedApps } = require('../lib/app-launcher');
    const { sortAppsByUsage } = require('../lib/app-index');
    const qjs = read('src/quickpanel.js');
    const qcss = read('src/quickpanel.css');

    for (const name of ['LiveCaptions', 'VoiceAccess', 'Administrative Tools', 'Windows Tools', 'Magnifier', 'Narrator', 'On-Screen Keyboard', 'Character Map', 'Steps Recorder']) {
      assert.equal(isLowPrioritySystemApp({ name }), true, `${name} should be classified as low-priority system app`);
    }
    assert.equal(isLowPrioritySystemApp({ name: 'Visual Studio Code', filePath: 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Visual Studio Code\\Visual Studio Code.lnk' }), false);

    const apps = [
      { name: 'Administrative Tools', filePath: 'C:\\Start\\Administrative Tools.lnk' },
      { name: 'LiveCaptions', filePath: 'C:\\Start\\Accessibility\\LiveCaptions.lnk' },
      { name: 'VoiceAccess', filePath: 'C:\\Start\\Accessibility\\VoiceAccess.lnk' },
      { name: 'Chrome', filePath: 'C:\\Start\\Chrome.lnk' },
      { name: 'Visual Studio Code', filePath: 'C:\\Start\\VSCode.lnk' },
      { name: 'WeChat', filePath: 'C:\\Start\\WeChat.lnk' }
    ];
    const usage = {
      'c:\\start\\wechat.lnk': { count: 5, lastUsed: 1000 },
      'c:\\start\\vscode.lnk': { count: 2, lastUsed: 2000 }
    };
    const ranked = sortLaunchedApps(apps, usage);
    assert.deepEqual(ranked.slice(0, 3).map((a) => a.name), ['WeChat', 'Visual Studio Code', 'Chrome']);
    assert.deepEqual(ranked.slice(3).map((a) => a.name), ['Administrative Tools', 'LiveCaptions', 'VoiceAccess']);

    const viaIndex = sortAppsByUsage(apps, usage);
    assert.deepEqual(viaIndex.map((a) => a.name), ranked.map((a) => a.name));

    const withExplicitLaunch = sortLaunchedApps(
      [{ name: 'Magnifier', filePath: 'C:\\Start\\Magnifier.lnk' }, { name: 'Chrome', filePath: 'C:\\Start\\Chrome.lnk' }],
      { 'c:\\start\\magnifier.lnk': { count: 1, lastUsed: 5000 } }
    );
    assert.equal(withExplicitLaunch[0].name, 'Magnifier');

    assert.match(qjs, /APP_LAUNCH_KEYS\s*=\s*\['1',\s*'2',\s*'3',\s*'4',\s*'5',\s*'6',\s*'7',\s*'8',\s*'9',\s*'0',\s*'-',\s*'='\]/);
    assert.match(qjs, /event\.code === 'Digit0' \|\| event\.key === '0'/);
    assert.match(qjs, /event\.code === 'Minus' \|\| event\.key === '-'/);
    assert.match(qjs, /event\.code === 'Equal' \|\| event\.key === '='/);
    assert.match(qjs, /function appMonogram\(/);
    assert.match(qcss, /\.app-monogram\[data-tone="0"\]/);
  });

  // 7. 日历右栏单行统一输入入口与标题栏去跳秒时钟
  await test('硬伤 7：日历右栏单行快速输入+详细按钮与标题栏去跳秒 HH:mm 时钟', () => {
    const ws = read('src/workspace.js');
    const css = read('src/styles.css');
    const calDataSrc = read('src/calendar-data.js');

    const sandbox = { window: {} };
    vm.runInNewContext(calDataSrc, sandbox);
    assert.equal(sandbox.window.CalendarData.clockHM(new Date(2026, 5, 15, 15, 24, 2)), '15:24');
    assert.equal(sandbox.window.CalendarData.clockHM(new Date(2026, 0, 1, 0, 5, 59)), '00:05');

    const clockStart = ws.indexOf('      let tick;');
    const clockEnd = ws.indexOf('      updateClock();', clockStart);
    const clockCode = ws.slice(clockStart, clockEnd) + '\n      updateClock();';
    let scheduledDelay = null;
    const clockEl = { dateTime: '', textContent: '' };
    class MidMinuteDate extends Date {
      constructor() { super(2026, 5, 15, 15, 24, 10, 0); }
    }
    vm.runInNewContext(clockCode, {
      Date: MidMinuteDate,
      clock: clockEl,
      clearTimeout() {},
      setTimeout(_fn, delay) { scheduledDelay = delay; return 1; },
      document: { hidden: false, addEventListener() {} },
      window: { CalendarData: sandbox.window.CalendarData, addEventListener() {} }
    });
    assert.equal(clockEl.textContent, '15:24', 'clock must render HH:mm without seconds');
    assert.equal(scheduledDelay, 50000, 'clock at 15:24:10.000 must schedule 50000ms to next minute, not 1000ms');

    assert.match(ws, /quickForm\.append\(\$\('calendar-new'\)\)/);
    assert.match(ws, /aside\.prepend\(quickForm\)/);
    assert.match(css, /\.calendar-quick-form\s*\{[^}]*flex-wrap:\s*nowrap/);
    assert.match(css, /\.tool-window #calendar-new\s*\{[^}]*width:\s*auto/);
  });

  // 8. 速记本“首行即标题”弱化占位头与消除“无摘要”
  await test('硬伤 8：速记本弱化空标题占位与卡片标题/摘要提取去“无摘要”', () => {
    const html = read('src/notes.html');
    const css = read('src/notes.css');
    const js = read('src/notes.js');

    assert.match(html, /id="note-page-title"/, '#note-page-title must remain in DOM for compatibility');
    assert.match(css, /\.note-page-title\[data-has-title="false"\]:not\(:focus\)\s*\{[^}]*font-size:\s*12px/);
    assert.doesNotMatch(js, /'无摘要'/, 'awkward literal "无摘要" must be completely removed');

    const start = js.indexOf('function renderIndex()');
    const end = js.indexOf('async function openIndex()', start);
    const fmtStart = js.indexOf('function formatNoteTime(');
    const fmtEnd = js.indexOf('function syncActiveMeta(', fmtStart);
    const toneStart = js.indexOf('function noteToneIndex(');
    const toneEnd = js.indexOf('function formatNoteTime(', toneStart);
    const escStart = js.indexOf('function escapeHtml(');
    const escEnd = js.indexOf('async function closeWindow(', escStart);

    const listEl = { innerHTML: '', scrollTop: 0, contains: () => false, querySelectorAll: () => [] };
    const countEl = { textContent: '' };
    const pageMetaEl = { textContent: '' };
    const searchEl = { value: '' };
    const sandbox = {
      state: { id: 'n1' },
      indexNotes: [
        { id: 'n1', title: '单行速记内容', text: '单行速记内容', customTitle: '', updatedAt: new Date(2026, 5, 15, 14, 30).getTime() },
        { id: 'n2', title: '第一行标题', text: '第一行标题\n第二行才是摘要内容', customTitle: '', updatedAt: new Date(2026, 5, 15, 14, 31).getTime() },
        { id: 'n3', title: '自定义标题', text: '正文第一句', customTitle: '自定义标题', updatedAt: new Date(2026, 5, 15, 14, 32).getTime() }
      ],
      document: { activeElement: null },
      $: (sel) => ({ '#note-search': searchEl, '#note-index-count': countEl, '#note-meta-page': pageMetaEl, '#note-pages': listEl }[sel])
    };
    vm.runInNewContext(
      js.slice(toneStart, toneEnd) + '\n' +
      js.slice(fmtStart, fmtEnd) + '\n' +
      js.slice(escStart, escEnd) + '\n' +
      js.slice(start, end) + '\nrenderIndex();',
      sandbox
    );

    assert.ok(!listEl.innerHTML.includes('无摘要'), 'rendered index cards must never contain 无摘要');
    assert.ok(listEl.innerHTML.includes('<b>单行速记内容</b>'));
    assert.ok(listEl.innerHTML.includes('<b>第一行标题</b>'));
    assert.ok(listEl.innerHTML.includes('<span class="note-page-preview">第二行才是摘要内容</span>'));
    assert.ok(listEl.innerHTML.includes('<b>自定义标题</b>'));
    assert.ok(listEl.innerHTML.includes('<span class="note-page-preview">正文第一句</span>'));
    assert.ok(listEl.innerHTML.includes('class="note-page-preview is-time"'));
  });

  await runBrowserChecks();

  console.log(`\n========== ${pass} 通过 / ${fail} 失败 ==========`);
  if (fail > 0) process.exit(1);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
