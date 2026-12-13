'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { registerTaskIpc } = require('../lib/task-ipc');
const { openPageSession } = require('../tools/cdp-browser');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');

async function test(name, fn) {
  await fn();
  console.log(`  PASS  ${name}`);
}

async function until(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await wait(40);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function startStaticServer(mockScript) {
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ttf': 'font/ttf',
    '.mjs': 'application/javascript; charset=utf-8'
  };
  const server = http.createServer((req, res) => {
    const clean = (req.url || '/').split('?')[0].replace(/^\/+/, '');
    if (clean === '__fx_shelf_mock.js') {
      res.writeHead(200, { 'content-type': mime['.js'] });
      res.end(mockScript);
      return;
    }
    if (clean === 'index.html') {
      const html = fs.readFileSync(path.join(SRC, 'index.html'), 'utf8')
        .replace('<script src="vendor/marked.js"></script>', '<script src="__fx_shelf_mock.js"></script><script src="vendor/marked.js"></script>');
      res.writeHead(200, { 'content-type': mime['.html'] });
      res.end(html);
      return;
    }
    const target = clean.startsWith('assets/') || clean.startsWith('vendor/')
      ? path.join(ROOT, clean)
      : path.join(SRC, clean);
    if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'content-type': mime[path.extname(target).toLowerCase()] || 'application/octet-stream' });
    res.end(fs.readFileSync(target));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

async function runBatchIpcTests() {
  const handlers = new Map();
  let saveCalls = 0;
  let changeCalls = 0;
  let copied = '';
  const items = [
    { id: 't1', kind: 'text', title: 'Alpha', text: 'First text', createdAt: 100, parentIds: [], meta: {} },
    { id: 't2', kind: 'image', title: 'Shot', filePath: 'C:\\tmp\\shot.png', createdAt: 200, parentIds: [], meta: {} },
    { id: 'o2', kind: 'text', title: 'OCR', text: 'Detected OCR', createdAt: 210, parentIds: ['t2'], source: { type: 'ocr' }, meta: {} },
    { id: 't3', kind: 'link', title: 'Docs', text: 'https://example.com', createdAt: 300, parentIds: [], meta: {} },
    { id: 'other', kind: 'text', title: 'Outside', text: 'Secret outside task', createdAt: 400, parentIds: [], meta: {} }
  ];
  const tasks = [
    { id: 'task-1', title: 'Main Task', progress: 'idle', itemIds: ['t1', 't2', 't3'], updatedAt: 300 }
  ];
  const store = {
    data: { items, tasks },
    getTask: (id) => tasks.find((t) => t.id === id) || null,
    getItem: (id) => items.find((i) => i.id === id) || null,
    listTasks: () => tasks.map((t) => ({ ...t, items: t.itemIds.map((id) => items.find((i) => i.id === id)).filter(Boolean) })),
    removeItemFromTask: (taskId, itemId) => {
      const task = tasks.find((t) => t.id === taskId);
      if (!task || !task.itemIds.includes(itemId)) return null;
      task.itemIds = task.itemIds.filter((id) => id !== itemId);
      return task;
    },
    save: async () => { saveCalls += 1; }
  };
  const tmpExport = path.join(os.tmpdir(), `suira-shelf-batch-${Date.now()}.md`);
  registerTaskIpc({
    handle: (ch, fn) => handlers.set(ch, fn),
    store,
    onChange: () => { changeCalls += 1; },
    copyText: async (text) => { copied = text; },
    chooseExportPath: async () => ({ canceled: false, filePath: tmpExport }),
    documentsPath: () => os.tmpdir()
  });

  try {
    await test('Batch IPC: copyText respects task order and rejects foreign itemIds', async () => {
      const rejected = await handlers.get('tasks:copy-text')({}, { taskId: 'task-1', itemIds: ['t1', 'other'] });
      assert.equal(rejected.ok, false);
      assert.equal(copied, '');

      const ok = await handlers.get('tasks:copy-text')({}, { taskId: 'task-1', itemIds: ['t3', 't1'] });
      assert.equal(ok.ok, true);
      assert.equal(copied, 'First text\n\nhttps://example.com');
    });

    await test('Batch IPC: export writes only selected items in task order and rejects foreign itemIds', async () => {
      const rejected = await handlers.get('tasks:export')({}, { taskId: 'task-1', itemIds: ['other'] });
      assert.equal(rejected.ok, false);
      assert.equal(fs.existsSync(tmpExport), false);

      const ok = await handlers.get('tasks:export')({}, { taskId: 'task-1', itemIds: ['t2', 't1'] });
      assert.equal(ok.ok, true);
      const md = fs.readFileSync(tmpExport, 'utf8');
      assert.ok(md.includes('First text') && md.includes('Detected OCR'));
      assert.ok(!md.includes('https://example.com') && !md.includes('Secret outside task'));
      assert.ok(md.indexOf('First text') < md.indexOf('Detected OCR'));
    });

    await test('Batch IPC: removeItem validates all ids atomically and saves once', async () => {
      const rejected = await handlers.get('tasks:remove-item')({}, { taskId: 'task-1', itemIds: ['t1', 'other'] });
      assert.equal(rejected.ok, false);
      assert.deepEqual(tasks[0].itemIds, ['t1', 't2', 't3']);
      assert.equal(saveCalls, 0);

      const ok = await handlers.get('tasks:remove-item')({}, { taskId: 'task-1', itemIds: ['t1', 't3'] });
      assert.equal(ok.ok, true);
      assert.equal(ok.removedCount, 2);
      assert.deepEqual(tasks[0].itemIds, ['t2']);
      assert.equal(saveCalls, 1);
      assert.equal(changeCalls, 1);
    });
  } finally {
    fs.rmSync(tmpExport, { force: true });
  }
}

async function runUiTests() {
  const thumb = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const mockScript = `
    window.__calls = { copy: [], batchCopy: [], batchExport: [], batchRemove: [] };
    const largeItems = Array.from({ length: 2000 }, (_, i) => ({
      id: 'big-' + i,
      kind: 'text',
      title: '大任务条目 ' + i,
      text: '第 ' + i + ' 条正文内容用于虚拟化测试',
      createdAt: 1733000000000 + i * 1000,
      source: { type: 'clipboard' },
      parentIds: [],
      meta: {}
    }));
    const mainItems = [
      { id: 'i1', kind: 'text', title: '设计讨论纪要', text: '三栏紧凑工作集方案与键盘流设计', createdAt: 1733000001000, source: { type: 'clipboard' }, parentIds: [], meta: {},
        shelfView: { displayItemId: 'i1', title: '设计讨论纪要', text: '三栏紧凑工作集方案与键盘流设计', bodyText: '三栏紧凑工作集方案与键盘流设计', ocrChildren: [] } },
      { id: 'i2', kind: 'image', title: '首页截图', thumbnail: '${thumb}', filePath: 'C:/tmp/home.png', createdAt: 1733000002000, source: { type: 'screenshot' }, parentIds: [], meta: {},
        shelfView: { displayItemId: 'i2', title: '首页截图', text: '', bodyText: '', ocrChildren: [{ id: 'ocr2', title: '识别文字', text: '独一无二的OCR关键词星辰', sourceType: 'ocr' }] } },
      { id: 'i3', kind: 'link', title: 'GitHub 主页', text: 'https://github.com/huihui200739/suira-desktop', createdAt: 1733000003000, source: { type: 'clipboard' }, parentIds: [], meta: {},
        shelfView: { displayItemId: 'i3', title: 'GitHub 主页', text: 'https://github.com/huihui200739/suira-desktop', bodyText: 'https://github.com/huihui200739/suira-desktop', ocrChildren: [] } },
      { id: 'i4', kind: 'files', title: '方案终稿.pdf', filePath: 'C:/docs/方案终稿.pdf', createdAt: 1733000004000, source: { type: 'clipboard' }, parentIds: [], meta: {},
        shelfView: { displayItemId: 'i4', title: '方案终稿.pdf', text: 'C:/docs/方案终稿.pdf', bodyText: 'C:/docs/方案终稿.pdf', ocrChildren: [] } }
    ];
    let tasks = [
      { id: 'task-main', title: '设计评审', progress: 'idle', updatedAt: 1733000005000, snapshot: null, itemIds: mainItems.map(i => i.id), items: mainItems },
      { id: 'task-big', title: '超大任务2000', progress: 'idle', updatedAt: 1733000004000, snapshot: { capturedAt: 1733000003000, suspended: true, summary: '2 张钉图' }, itemIds: largeItems.map(i => i.id), items: largeItems }
    ];
    const noop = async () => ({ ok: true });
    const on = () => () => {};
    window.suira = {
      app: { version: async () => '0.2.81', info: async () => ({ version: '0.2.81', shortcut: 'Ctrl+Alt+Space', ocrModel: 'winocr', dataDir: 'C:/tmp', platform: 'win32' }), openDataDir: noop, exportDiag: noop, onToast: on, onNavigate: on, onState: on },
      window: { minimize: noop, maximize: noop, close: noop, isMaximized: async () => false, onMaximized: on, resetSize: noop },
      theme: { state: async () => ({ preset: 'mist', accentSource: 'preset', revision: 1 }), get: async () => ({ theme: 'light', themePreset: 'mist', accentSource: 'preset' }), set: noop, onChanged: on },
      license: { status: async () => ({ tier: 'pro', active: true }), onChanged: on },
      updates: { check: async () => ({ phase: 'idle', current: '0.2.81' }), onState: on },
      update: { status: async () => ({ state: 'idle' }), onChanged: on },
      settings: { get: async () => ({ theme: 'light', themePreset: 'mist', accentSource: 'preset', encryptData: true }), update: async (p) => ({ ok: true, settings: p }), onChanged: on },
      shortcuts: { list: async () => ({ bindings: {}, status: {} }), update: noop, reset: noop, onChanged: on },
      content: { list: async () => mainItems, get: async (id) => mainItems.find(x => x.id === id) || null, addText: noop, remove: noop, undoRemove: noop, togglePin: noop, setTags: noop, onChanged: on },
      executions: { list: async () => [{ id: 'e1', actionId: 'task.add', status: 'succeeded', startedAt: 1733000002500, inputIds: ['i1'] }], retry: noop, onChanged: on },
      tasks: {
        list: async () => tasks,
        create: async (title) => ({ ok: true, task: { id: 'new', title, progress: 'idle', items: [], itemIds: [] } }),
        status: noop, rename: noop, remove: noop, addItem: noop,
        removeItem: async (payload) => { window.__calls.batchRemove.push(payload); return { ok: true }; },
        copyText: async (payload) => { window.__calls.batchCopy.push(payload); return { ok: true, text: 'ok' }; },
        export: async (payload) => { window.__calls.batchExport.push(payload); return { ok: true, filePath: 'C:/tmp/out.md' }; },
        captureContext: noop, suspendContext: noop, restoreContext: noop,
        onChanged: on
      },
      actions: { list: async () => [], run: async (id, action) => { window.__calls.copy.push({ id, action }); return { ok: true }; } },
      recipes: { list: async () => [], save: noop, remove: noop, test: noop },
      search: { query: async (q) => q === 'sjtl' ? [{ kind: 'content', id: 'i1' }] : [] },
      ocr: { recognizeItem: noop, onProgress: on },
      imageEditor: { open: noop },
      returnTo: { commit: async () => ({ ok: true, message: '已回贴' }) },
      translate: { status: async () => ({ ok: true, provider: 'openai', targets: [] }), models: async () => ({ ok: true, models: [] }), test: noop, clearKey: noop },
      voice: { status: async () => ({ ok: true, provider: 'deepseek' }), open: noop },
      snippets: { list: async () => [], save: noop, remove: noop },
      colors: { history: async () => [] },
      lanShare: { status: async () => ({ running: false }), toggle: async () => ({ ok: true, running: false }) },
      scripts: { run: noop },
      windowSnap: { apply: noop, layout: noop, focusMode: noop },
      quick: { show: noop, showMain: noop, onNavigate: on },
      panel: { state: async () => ({ keys: [], tools: [], actions: [] }), onChanged: on },
      selection: { exclusions: async () => [], saveExclusions: noop },
      workspace: { open: noop, list: async () => [], save: noop, remove: noop, importIcs: noop, exportIcs: noop, calendarSubsList: async () => ({ ok: true, subs: [] }), calendarSubsAdd: noop, folders: async () => [], calendarDraft: async () => [], onCalendarDraft: on, openedFile: async () => '', openLink: noop, onChanged: on },
      clipboard: { list: async () => [], onChanged: on }
    };
  `;
  const { server, port } = await startStaticServer(mockScript);
  try {
    const session = await openPageSession({ width: 1360, height: 860 });
    try {
      await session.send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html` });
      await until(() => session.evaluate(`document.querySelectorAll('#task-items .shelf-row').length === 4`), 8000, 'initial 4 shelf rows');

      await test('UI: wide layout (>=980px), single primary button, type filter chips & counts', async () => {
        const res = await session.evaluate(`(() => {
          const shelf = document.getElementById('page-shelf');
          const chips = [...shelf.querySelectorAll('[data-shelf-filter]')].map(b => b.textContent.trim());
          const primaryBtns = [...shelf.querySelectorAll('.primary-btn')].filter(b => !b.hidden && !b.closest('[hidden]')).length;
          return {
            layout: shelf.dataset.layout,
            inspectorHidden: document.getElementById('shelf-inspector').getAttribute('aria-hidden'),
            chips,
            primaryBtns,
            rowHeight: getComputedStyle(shelf.querySelector('.shelf-row')).height
          };
        })()`);
        assert.equal(res.layout, 'wide');
        assert.equal(res.inspectorHidden, 'false');
        assert.deepEqual(res.chips, ['全部 4', '文字 1', '图片 1', '链接 1', '文件 1']);
        assert.equal(res.primaryBtns, 1, 'At most one visible primary button in normal shelf state');
        assert.equal(res.rowHeight, '76px');
      });

      await test('UI: type filter, OCR search keeps parent image row & highlights OCR in inspector, pinyin search works', async () => {
        await session.evaluate(`(() => {
          const input = document.getElementById('shelf-search');
          input.value = '星辰';
          input.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        const ocrMatch = await session.evaluate(`(() => ({
          rowIds: [...document.querySelectorAll('#task-items .shelf-row')].map(el => el.dataset.itemId),
          inspectorHasMark: document.querySelector('#shelf-inspector-content .shelf-ocr-detail > div mark')?.textContent || '',
          matchBadge: document.querySelector('#shelf-inspector-content .shelf-match-label')?.textContent || ''
        }))()`);
        assert.deepEqual(ocrMatch.rowIds, ['i2']);
        assert.equal(ocrMatch.inspectorHasMark, '星辰');
        assert.equal(ocrMatch.matchBadge, '搜索命中');

        await session.evaluate(`(() => {
          const input = document.getElementById('shelf-search');
          input.value = 'sjtl';
          input.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await until(() => session.evaluate(`document.querySelectorAll('#task-items .shelf-row').length === 1 && document.querySelector('#task-items .shelf-row').dataset.itemId === 'i1'`), 3000, 'pinyin search match');

        await session.evaluate(`(() => {
          const input = document.getElementById('shelf-search');
          input.value = '';
          input.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('[data-shelf-filter="link"]').click();
        })()`);
        const linkOnly = await session.evaluate(`[...document.querySelectorAll('#task-items .shelf-row')].map(el => el.dataset.itemId)`);
        assert.deepEqual(linkOnly, ['i3']);

        await session.evaluate(`document.querySelector('[data-shelf-filter="all"]').click()`);
      });

      await test('UI: density toggle, sort modes, keyboard navigation & Ctrl+C copy, batch multi-select & Escape', async () => {
        const res = await session.evaluate(`(() => {
          const density = document.getElementById('shelf-density');
          density.value = 'comfortable';
          density.dispatchEvent(new Event('change', { bubbles: true }));
          const comfHeight = getComputedStyle(document.querySelector('#task-items .shelf-row')).height;

          const sort = document.getElementById('shelf-sort');
          sort.value = 'newest';
          sort.dispatchEvent(new Event('change', { bubbles: true }));
          const newestIds = [...document.querySelectorAll('#task-items .shelf-row')].map(el => el.dataset.itemId);

          const firstRow = document.querySelector('#task-items .shelf-row');
          firstRow.focus();
          firstRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
          const selectedAfterDown = document.querySelector('#task-items .shelf-row.is-current')?.dataset.itemId;
          document.querySelector('#task-items .shelf-row.is-current').dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true }));

          document.getElementById('shelf-select-toggle').click();
          const barVisible = !document.getElementById('shelf-batch-bar').hidden;
          document.querySelector('[data-select-item="i1"]').click();
          document.querySelector('[data-select-item="i3"]').click();
          const selectedCount = document.getElementById('shelf-selected-count').textContent.trim();
          document.querySelector('[data-batch-action="batch-copy"]').click();

          return { comfHeight, newestIds, selectedAfterDown, barVisible, selectedCount };
        })()`);
        assert.equal(res.comfHeight, '92px');
        assert.deepEqual(res.newestIds, ['i4', 'i3', 'i2', 'i1']);
        assert.equal(res.selectedAfterDown, 'i3');
        assert.equal(res.barVisible, true);
        assert.equal(res.selectedCount, '已选 2 项');
        await until(() => session.evaluate(`window.__calls.batchCopy.length === 1`), 3000, 'batch copy call');
        const calls = await session.evaluate(`window.__calls`);
        assert.equal(calls.copy.some(c => c.id === 'i3'), true, 'Ctrl+C should copy current row');
        assert.deepEqual(calls.batchCopy[0].itemIds.sort(), ['i1', 'i3']);
      });

      await test('UI: 2000-item virtualization & suspended context single-primary-button promotion', async () => {
        await session.evaluate(`document.querySelector('#task-list .task-row[data-id="task-big"]').click()`);
        await until(() => session.evaluate(`document.getElementById('task-title').textContent === '超大任务2000'`), 3000, 'switch to 2000-item task');
        const virt = await session.evaluate(`(() => {
          const mounted = document.querySelectorAll('#task-items .shelf-row').length;
          const totalLabel = document.getElementById('task-content-count').textContent.trim();
          const importPrimary = document.getElementById('shelf-import').classList.contains('primary-btn');
          const restorePrimary = document.getElementById('task-ctx-restore').classList.contains('primary-btn');
          return { mounted, totalLabel, importPrimary, restorePrimary };
        })()`);
        assert.ok(virt.mounted > 0 && virt.mounted < 100, `Expected bounded DOM rows for 2000 items, got ${virt.mounted}`);
        assert.equal(virt.totalLabel, '2000 项');
        assert.equal(virt.importPrimary, false, 'Suspended context demotes import button to quiet');
        assert.equal(virt.restorePrimary, true, 'Suspended context promotes restore button to sole primary');
      });

      await test('UI: responsive container breakpoints (mid drawer & narrow mutually exclusive drawers)', async () => {
        await session.send('Emulation.setDeviceMetricsOverride', { width: 1060, height: 820, deviceScaleFactor: 1, mobile: false });
        await until(() => session.evaluate(`document.getElementById('page-shelf').dataset.layout === 'mid'`), 4000, 'mid layout');
        await session.evaluate(`document.querySelector('#task-items .shelf-row').click()`);
        const midOpen = await session.evaluate(`document.getElementById('page-shelf').dataset.inspectorOpen`);
        assert.equal(midOpen, 'true');
        await session.evaluate(`document.getElementById('page-shelf').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
        const midClosed = await session.evaluate(`document.getElementById('page-shelf').dataset.inspectorOpen`);
        assert.equal(midClosed, 'false');

        await session.send('Emulation.setDeviceMetricsOverride', { width: 880, height: 820, deviceScaleFactor: 1, mobile: false });
        await until(() => session.evaluate(`document.getElementById('page-shelf').dataset.layout === 'narrow'`), 4000, 'narrow layout');
        await session.evaluate(`document.getElementById('shelf-task-toggle').click()`);
        const narrowState = await session.evaluate(`({
          taskOpen: document.getElementById('page-shelf').dataset.taskDrawerOpen,
          inspOpen: document.getElementById('page-shelf').dataset.inspectorOpen
        })`);
        assert.equal(narrowState.taskOpen, 'true');
        assert.equal(narrowState.inspOpen, 'false');
      });
    } finally {
      await session.close();
    }
  } finally {
    server.close();
  }
}

(async () => {
  await runBatchIpcTests();
  await runUiTests();
  console.log('PASS test-shelf-view');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
