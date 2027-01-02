'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const { registerTaskIpc } = require('../lib/task-ipc');
const { createWindowBoundary } = require('../lib/window-ipc');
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
      text: i % 10 === 0
        ? ('段落长文 ' + i + '\\n' + '这是一段较长的多行文本用于检验可变高度虚拟列表偏移计算。\\n'.repeat(6))
        : ('第 ' + i + ' 条正文内容用于虚拟化测试'),
      createdAt: 1733000000000 + i * 1000,
      source: { type: 'clipboard' },
      parentIds: [],
      meta: {}
    }));
    const mainItems = [
      { id: 'i1', kind: 'text', title: '设计讨论纪要', text: '三栏紧凑工作集方案\\n\\n  与键盘流设计', createdAt: 1733000001000, source: { type: 'clipboard' }, parentIds: [],
        meta: { collectionPost:true, collectionUrl:'https://x.com/design/status/112233', collectionPhotos:['pic1'] },
        photos: [{ id:'pic1', thumbnail:'${thumb}' }],
        shelfView: { displayItemId: 'i1', title: '设计讨论纪要', text: '三栏紧凑工作集方案与键盘流设计', bodyText: '三栏紧凑工作集方案与键盘流设计', ocrChildren: [] } },
      { id: 'i2', kind: 'image', title: '首页截图', thumbnail: '${thumb}', filePath: 'C:/tmp/home.png', createdAt: 1733000002000, source: { type: 'screenshot' }, parentIds: [], meta: {},
        shelfView: { displayItemId: 'i2', title: '首页截图', text: '', bodyText: '', ocrChildren: [{ id: 'ocr2', title: '识别文字', text: '独一无二的OCR关键词星辰', sourceType: 'ocr' }] } },
      { id: 'i3', kind: 'link', title: 'GitHub 主页', text: 'https://github.com/huihui200739/suira-desktop', createdAt: 1733000003000, source: { type: 'clipboard' }, parentIds: [], meta: { collectionPost:true, collectionUrl:'https://github.com/huihui200739/suira-desktop', collectionPhotos:[] },
        shelfView: { displayItemId: 'i3', title: 'GitHub 主页', text: 'https://github.com/huihui200739/suira-desktop', bodyText: 'https://github.com/huihui200739/suira-desktop', ocrChildren: [] } },
      { id: 'i4', kind: 'files', title: '方案终稿.pdf', filePath: 'C:/docs/方案终稿.pdf', createdAt: 1733000004000, source: { type: 'clipboard' }, parentIds: [], meta: {},
        shelfView: { displayItemId: 'i4', title: '方案终稿.pdf', text: 'C:/docs/方案终稿.pdf', bodyText: 'C:/docs/方案终稿.pdf', ocrChildren: [] } }
    ];
    let tasks = [
      { id: 'task-main', title: '设计评审', progress: 'idle', updatedAt: 1733000005000, snapshot: null, itemIds: mainItems.map(i => i.id), items: mainItems },
      { id: 'task-big', title: '超大任务2000', progress: 'idle', updatedAt: 1733000004000, snapshot: { capturedAt: 1733000003000, suspended: true, summary: '1 文档 · 1 钉图 · 1 链接', markdownDoc: { id: 'md1', title: 'GEMINI.md' }, pins: [{ pinId: 'p1', kind: 'image', alwaysOnTop: true, bounds: { x: 900, y: 120, width: 420, height: 320 } }], urls: ['https://sspai.com/post/1'] }, itemIds: largeItems.map(i => i.id), items: largeItems }
    ];
    const initialTasks = tasks;
    window.folderFixture = enabled => {
      mainItems[1].thumbnail = enabled ? '' : '${thumb}';
      tasks = enabled ? ['A','G','M','S'].map((id, i)=>({
        id, createdAt:100 + i, updatedAt:Date.now(), title:['小技巧','临时收集','竞品研究','旅行清单'][i],
        progress:'idle', items:[mainItems[i]], itemIds:[mainItems[i].id]
      })) : initialTasks;
      window.updateTasks();
    };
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
      content: { list: async options => {
        if(!options?.thumbnailsOnly) return mainItems;
        if(options.thumbnailIds.includes('i2')){
          mainItems[1].thumbnail=window.coverExample || '${thumb}';
          window.updateTasks();
        }
        return [];
      }, get: async (id) => mainItems.find(x => x.id === id) || null, addText: noop, remove: noop, undoRemove: noop, togglePin: noop, setTags: noop, onChanged: on },
      executions: { list: async () => [{ id: 'e1', actionId: 'task.add', status: 'succeeded', startedAt: 1733000002500, inputIds: ['i1'] }], retry: noop, onChanged: on },
      tasks: {
        list: async () => { window.taskReads=(window.taskReads||0)+1; return tasks; },
        create: async (title) => ({ ok: true, task: { id: 'new', title, progress: 'idle', items: [], itemIds: [] } }),
        status: noop, rename: noop, remove: noop, addItem: noop,
        removeItem: async (payload) => { window.__calls.batchRemove.push(payload); return { ok: true }; },
        copyText: async (payload) => { window.__calls.batchCopy.push(payload); return { ok: true, text: 'ok' }; },
        export: async (payload) => { window.__calls.batchExport.push(payload); return { ok: true, filePath: 'C:/tmp/out.md' }; },
        captureContext: noop, suspendContext: noop, restoreContext: noop,
        onChanged: cb => { window.updateTasks = cb; }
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
      await until(() => session.evaluate(`document.querySelectorAll('#task-list .task-jewel[data-id]').length === 2`), 8000, 'initial 2 task jewels');
      await session.evaluate("document.getElementById('station-all').click();true");

      await test('Task refresh retains keyboard focus and covers, OCR search finds the parent task', async () => {
        const result = await session.evaluate(`(async()=>{
          const row=document.querySelector('.task-row[data-id="task-main"]');
          const image=row.querySelector('img');
          row.focus();
          const reads=window.taskReads;
          updateTasks();updateTasks();updateTasks();
          await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
          const focused=document.activeElement===row && row.querySelector('img')===image;
          const field=document.getElementById('task-search');
          field.value='星辰';field.dispatchEvent(new Event('input'));
          const match=document.querySelector('.task-row mark')?.textContent;
          const count=document.querySelectorAll('.task-row').length;
          field.value='';field.dispatchEvent(new Event('input'));
          return {reads:window.taskReads-reads,focused,match,count};
        })()`);
        assert.deepEqual(result,{reads:1,focused:true,match:'星辰',count:1});
      });

      await test('Task colours survive filtering, and uncached covers load for visible cards', async () => {
        if (process.env.SUIRA_REVIEW_SHOTS) {
          const lake = fs.readFileSync(path.join(ROOT,'pay-portal/public/shots/lake.webp')).toString('base64');
          await session.evaluate('window.coverExample="data:image/webp;base64,' + lake + '";true');
        }
        await session.send('Emulation.setDeviceMetricsOverride',{width:1702,height:1028,deviceScaleFactor:1,mobile:false});
        await session.evaluate('folderFixture(true)');
        await until(() => session.evaluate('document.querySelectorAll(".task-card").length === 4 && document.querySelector(".file-sheet img")?.naturalWidth > 0'), 4000, 'four cards and an on-demand image');
        const colors = () => session.evaluate(`[...document.querySelectorAll('.task-card .file-pocket')].map(el=>getComputedStyle(el).backgroundImage)`);
        await session.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'light'}]});
        await wait(180);
        const palette = await colors();
        assert.equal(new Set(palette).size, 4);
        assert.ok(await session.evaluate(`document.querySelector('.task-card').getBoundingClientRect().width > 300
          && new Set([...document.querySelectorAll('.task-card')].map(el=>el.offsetTop)).size===1`));
        if (process.env.SUIRA_REVIEW_SHOTS) {
          fs.mkdirSync(process.env.SUIRA_REVIEW_SHOTS,{recursive:true});
          fs.writeFileSync(path.join(process.env.SUIRA_REVIEW_SHOTS,'task-cards.png'), Buffer.from((await session.send('Page.captureScreenshot',{format:'png'})).data,'base64'));
        }
        await session.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'dark'}]});
        await wait(180);
        assert.equal(new Set(await colors()).size, 4);
        await session.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'light'}]});
        await wait(180);
        await session.evaluate(`document.getElementById('task-search').value='竞品研究';
          document.getElementById('task-search').dispatchEvent(new Event('input'));true`);
        assert.deepEqual(await colors(), [palette[2]]);
        await session.evaluate(`document.getElementById('task-search').value='';
          document.getElementById('task-search').dispatchEvent(new Event('input'));folderFixture(false)`);
        await session.send('Emulation.setDeviceMetricsOverride',{width:1360,height:860,deviceScaleFactor:1,mobile:false});
        await until(() => session.evaluate('document.querySelectorAll(".task-card").length===2'),4000,'restore tasks');
      });

      await test('任务完成与恢复只提示已确认的状态，刷新和换焦点期间不重复提交', async () => {
        const result = await session.evaluate(`(async () => {
          const api=window.suira.tasks, original=api.status;
          const tasks=await api.list(), task=tasks.find(t=>t.id==='task-main');
          const button=()=>document.querySelector('.task-row[data-id="task-main"]').parentElement.querySelector('.task-card-done');
          let finish,calls=0;
          api.status=({done})=>new Promise(resolve=>{
            calls++;
            finish=ok=>{if(ok)task.progress=done?'done':'idle';resolve({ok,error:'测试失败'});};
          });
          const idle=async()=>{for(let i=0;i<40 && button().ariaBusy;i++)await new Promise(r=>setTimeout(r,10));};
          const snapshot=()=>[button().ariaPressed,button().ariaBusy,button().classList.contains('task-status-changed')];
          const results=[];
          try {
            button().focus();button().click();button().click();
            results.push(snapshot());
            finish(false);await idle();results.push(snapshot());
            button().click();document.getElementById('task-search').focus();
            finish(true);await idle();results.push(snapshot(),document.activeElement.id);
            button().click();finish(true);await idle();results.push(snapshot(),calls);
          } finally {api.status=original;}
          return results;
        })()`);
        assert.deepEqual(result,[['false','true',false],['false',null,false],['true',null,true],'task-search',['false',null,true],3]);
      });

      await test('UI: overview jewel grid, suspended filter, and open task detail with single hero primary button', async () => {
        const overview = await session.evaluate(`(() => {
          const shelf = document.getElementById('page-shelf');
          const filters = [...shelf.querySelectorAll('[data-task-filter]')].map(b => b.dataset.taskFilter);
          document.querySelector('[data-task-filter="suspended"]').click();
          const suspendedCount = document.querySelectorAll('#task-list .task-jewel[data-id]').length;
          document.querySelector('[data-task-filter="all"]').click();
          return { view: shelf.dataset.view, filters, suspendedCount, hasAddTile: Boolean(document.querySelector('#task-list .jewel-add')) };
        })()`);
        assert.equal(overview.view, 'overview');
        assert.deepEqual(overview.filters, ['all', 'active', 'suspended', 'done']);
        assert.equal(overview.suspendedCount, 1);
        assert.equal(overview.hasAddTile, true);

        await session.evaluate(`document.querySelector('#task-list .task-jewel[data-id="task-main"]').click()`);
        await until(() => session.evaluate(`document.getElementById('page-shelf').dataset.view === 'detail' && document.querySelectorAll('#task-items .shelf-row').length === 4`), 4000, 'detail 4 shelf rows');

        const res = await session.evaluate(`(() => {
          const shelf = document.getElementById('page-shelf');
          const chips = [...shelf.querySelectorAll('[data-shelf-filter]:not([hidden])')].map(b => b.textContent.replace(/\\s+/g, ' ').trim());
          const primaryBtns = [...shelf.querySelectorAll('.primary-btn')].filter(b => !b.hidden && !b.closest('[hidden]')).length;
          const rawBtn = document.querySelector('#task-items .shelf-row[data-item-id="i1"] [data-ver="raw"]');
          const cleanText = document.querySelector('#task-items .shelf-row[data-item-id="i1"] .entry-text')?.textContent || '';
          rawBtn?.click();
          const rawText = document.querySelector('#task-items .shelf-row[data-item-id="i1"] .entry-text')?.textContent || '';
          document.querySelector('#task-items .shelf-row[data-item-id="i1"] [data-ver="clean"]')?.click();
          return { view: shelf.dataset.view, chips, primaryBtns, cleanText, rawText };
        })()`);
        assert.equal(res.view, 'detail');
        assert.equal(await session.evaluate(`document.querySelector('#task-items [data-item-id="i1"] .entry-kind').textContent`), '帖子');
        assert.ok(await session.evaluate(`document.querySelector('#task-items [data-item-id="i1"] [data-photo="pic1"] img').getBoundingClientRect().width > 200`));
        assert.equal(await session.evaluate(`document.querySelector('#task-items [data-item-id="i3"] .entry-kind').textContent`), '链接');
        assert.equal(await session.evaluate(`document.querySelector('#task-items .post-link-only button').dataset.collectionUrl`), 'https://github.com/huihui200739/suira-desktop');
        assert.deepEqual(res.chips, ['全部 4', '文字 1', '图片 2', '链接 1', '文件 1']);
        assert.equal(res.primaryBtns, 1, 'At most one visible primary hero button in detail view');
        assert.equal(res.cleanText, '三栏紧凑工作集方案与键盘流设计');
        assert.equal(res.rawText, '三栏紧凑工作集方案\n\n  与键盘流设计');
      });

      await test('UI: post expansion keeps photo position and provides collapse controls at both ends', async () => {
        await session.evaluate(`(async()=>{
          const item=(await window.suira.tasks.list())[0].items[0];
          item.meta.collectionOffsets=[9];
          window.updateTasks();
        })()`);
        await until(()=>session.evaluate(`!!document.querySelector('[data-item-id="i1"] [data-fold]')`),3000,'collapsed post');
        const result=await session.evaluate(`(()=>{
          const row=()=>document.querySelector('[data-item-id="i1"]');
          row().querySelector('[data-fold]').click();
          const order=[...row().querySelectorAll('.entry-text,[data-photo]')].map(n=>n.dataset.photo||n.textContent);
          const buttons=row().querySelectorAll('[data-fold]');
          buttons[buttons.length-1].click();
          return [order,buttons.length,row().querySelector('[data-fold]').getAttribute('aria-expanded')];
        })()`);
        assert.deepEqual(result,[['三栏紧凑工作集方案','pic1','与键盘流设计'],2,'false']);
        await session.evaluate(`(async()=>{
          delete (await window.suira.tasks.list())[0].items[0].meta.collectionOffsets;
          window.updateTasks();
        })()`);
        await until(()=>session.evaluate(`!!document.querySelector('[data-item-id="i1"] [data-ver]')`),3000,'legacy post');
      });

      await test('UI: type filter, OCR search keeps parent image row & highlights inline OCR block, pinyin search works', async () => {
        await session.evaluate(`(() => {
          const input = document.getElementById('shelf-search');
          input.value = '星辰';
          input.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        const ocrMatch = await session.evaluate(`(() => ({
          rowIds: [...document.querySelectorAll('#task-items .shelf-row')].map(el => el.dataset.itemId),
          ocrMark: document.querySelector('#task-items .entry-ocr-block mark')?.textContent || ''
        }))()`);
        assert.deepEqual(ocrMatch.rowIds, ['i2']);
        assert.equal(ocrMatch.ocrMark, '星辰');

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

      await test('UI: sort modes, keyboard navigation & Ctrl+C copy, batch multi-select & Escape back to overview', async () => {
        const res = await session.evaluate(`(() => {
          const sort = document.getElementById('shelf-sort');
          sort.value = 'newest';
          sort.dispatchEvent(new Event('change', { bubbles: true }));
          const newestIds = [...document.querySelectorAll('#task-items .shelf-row')].map(el => el.dataset.itemId);

          const firstRow = document.querySelector('#task-items .shelf-row');
          firstRow.focus();
          firstRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
          const selectedAfterDown = document.querySelector('#task-items .shelf-row.is-selected')?.dataset.itemId;
          document.querySelector('#task-items .shelf-row.is-selected').dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true }));

          document.getElementById('shelf-select-toggle').click();
          const barVisible = !document.getElementById('shelf-batch-bar').hidden;
          document.querySelector('#task-items .shelf-row[data-item-id="i1"] .shelf-row-check').click();
          document.querySelector('#task-items .shelf-row[data-item-id="i3"] .shelf-row-check').click();
          const selectedCount = document.getElementById('shelf-selected-count').textContent.trim();
          document.querySelector('[data-batch-action="batch-copy"]').click();

          return { newestIds, selectedAfterDown, barVisible, selectedCount };
        })()`);
        assert.deepEqual(res.newestIds, ['i4', 'i3', 'i2', 'i1']);
        assert.equal(res.selectedAfterDown, 'i3');
        assert.equal(res.barVisible, true);
        assert.equal(res.selectedCount, '已选 2 项');
        await until(() => session.evaluate(`window.__calls.batchCopy.length === 1`), 3000, 'batch copy call');
        const calls = await session.evaluate(`window.__calls`);
        assert.equal(calls.copy.some(c => c.id === 'i3'), true, 'Ctrl+C should copy current row');
        assert.deepEqual(calls.batchCopy[0].itemIds.sort(), ['i1', 'i3']);

        // Selecting an item then switching to a filter that excludes it must NOT copy the hidden item on Ctrl+C
        const beforeFilterCopyCount = calls.copy.length;
        await session.evaluate(`(() => {
          document.getElementById('page-shelf').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          document.querySelector('#task-items .shelf-row[data-item-id="i1"]').click();
          document.querySelector('[data-shelf-filter="link"]').click();
          document.getElementById('page-shelf').dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true }));
          document.querySelector('[data-shelf-filter="all"]').click();
        })()`);
        const afterFilterCopyCount = await session.evaluate(`window.__calls.copy.length`);
        assert.equal(afterFilterCopyCount, beforeFilterCopyCount, 'Ctrl+C after filtering out selected item must not copy hidden item');

        await session.evaluate(`(() => {
          const sort = document.getElementById('shelf-sort');
          sort.value = 'order';
          sort.dispatchEvent(new Event('change', { bubbles: true }));
          document.getElementById('page-shelf').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        })()`);
        assert.equal(await session.evaluate(`document.getElementById('page-shelf').dataset.view`), 'overview', 'Escape returns to overview');
      });

      await test('UI: 2000-item variable-height virtualization, bottom-scroll search (>80 hits), & suspended hero + mini-screen hover', async () => {
        await session.evaluate(`document.querySelector('#task-list .task-jewel[data-id="task-big"]').click()`);
        await until(() => session.evaluate(`document.getElementById('task-title').textContent === '超大任务2000'`), 3000, 'switch to 2000-item task');
        const virt = await session.evaluate(`(() => {
          const mounted = document.querySelectorAll('#task-items .shelf-row').length;
          const totalLabel = document.getElementById('task-content-count').textContent.trim();
          const hero = document.getElementById('task-ctx-hero');
          const importIsQuiet = document.getElementById('shelf-import').classList.contains('quiet-btn');
          const firstChip = document.querySelector('#scene-chips .scene-chip[data-sc="0"]');
          firstChip?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
          const boxHi = document.querySelector('#scene-screen .sc-box[data-sc="0"]')?.classList.contains('is-hi');
          return { mounted, totalLabel, heroMode: hero.dataset.sceneMode, heroText: hero.textContent.trim(), importIsQuiet, chipCount: document.querySelectorAll('#scene-chips .scene-chip').length, boxHi };
        })()`);
        assert.ok(virt.mounted > 0 && virt.mounted < 100, `Expected bounded DOM rows for 2000 items, got ${virt.mounted}`);
        assert.match(virt.totalLabel, /共 2000 项/);
        assert.equal(virt.importIsQuiet, true);
        assert.equal(virt.heroMode, 'restore');
        assert.match(virt.heroText, /回到现场/);
        assert.equal(virt.chipCount, 3, 'Scene chips should list doc, pin, and link');
        assert.equal(virt.boxHi, true, 'Hovering scene chip must highlight matching desktop mini-screen box');

        const anchor = await session.evaluate(`document.getElementById('shelf-back').getBoundingClientRect().top`);
        await session.evaluate(`document.querySelector('[data-jump="1200"]').click()`);
        await until(() => session.evaluate(`document.querySelector('[data-item-id="big-1200"]')?.getBoundingClientRect().top >= document.getElementById('detail-scroll').getBoundingClientRect().top-1`), 3000, 'jump to an unmounted entry');
        await session.evaluate(`document.getElementById('reader-top').click()`);
        await until(() => session.evaluate(`document.getElementById('detail-scroll').scrollTop===0`),3000,'return to start');
        // Scroll to bottom of variable-height 2000-item list -> last row renders, then search matching 200 items (>80) -> never blank
        await session.evaluate(`(() => {
          const host = document.getElementById('detail-scroll');
          host.scrollTop = host.scrollHeight;
          host.dispatchEvent(new Event('scroll'));
        })()`);
        await until(() => session.evaluate(`Boolean(document.querySelector('#task-items .shelf-row[data-item-id="big-1999"]'))`), 3000, 'bottom variable-height item big-1999');
        assert.equal(await session.evaluate(`document.getElementById('shelf-back').getBoundingClientRect().top`),anchor);
        assert.equal(await session.evaluate(`document.getElementById('shelf-search').getBoundingClientRect().top>0`),true);

        await session.evaluate(`(() => {
          const input = document.getElementById('shelf-search');
          input.value = '段落长文';
          input.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        const afterSearch = await session.evaluate(`(() => ({
          scrollTop: document.getElementById('detail-scroll').scrollTop,
          mounted: document.querySelectorAll('#task-items .shelf-row').length,
          firstId: document.querySelector('#task-items .shelf-row')?.dataset.itemId || ''
        }))()`);
        assert.equal(afterSearch.scrollTop, 0, 'Searching from bottom of large task must reset scrollTop to 0');
        assert.ok(afterSearch.mounted > 0 && afterSearch.mounted < 100, `Expected bounded non-empty rows after bottom search, got ${afterSearch.mounted}`);
        assert.equal(afterSearch.firstId, 'big-0', 'First matching item big-0 must be mounted immediately');

        // Content growth + viewport width change must invalidate height cache and re-measure cleanly
        const beforeGrow = await session.evaluate(`(() => {
          const input = document.getElementById('shelf-search');
          input.value = '';
          input.dispatchEvent(new Event('input', { bubbles: true }));
          return Math.round(document.querySelector('#task-items .shelf-row[data-item-id="big-0"]').getBoundingClientRect().height);
        })()`);
        await session.evaluate(`(() => {
          largeItems[0].text = '动态扩展正文\\n' + '新增识别与长段正文内容，检验高度缓存随内容更新自动失效并重测。\\n'.repeat(10);
          return refreshShelf();
        })()`);
        const afterGrow = await session.evaluate(`Math.round(document.querySelector('#task-items .shelf-row[data-item-id="big-0"]').getBoundingClientRect().height)`);
        assert.ok(afterGrow > beforeGrow + 40, `Expected big-0 height to grow after content update (${beforeGrow} -> ${afterGrow})`);

        await session.send('Emulation.setDeviceMetricsOverride', { width: 540, height: 860, deviceScaleFactor: 1, mobile: false });
        await wait(120);
        await session.evaluate(`(() => {
          const host = document.getElementById('detail-scroll');
          host.scrollTop = host.scrollHeight;
          host.dispatchEvent(new Event('scroll'));
        })()`);
        await until(() => session.evaluate(`Boolean(document.querySelector('#task-items .shelf-row[data-item-id="big-1999"]'))`), 3000, 'bottom item big-1999 after narrow viewport resize');
        assert.equal(await session.evaluate(`(()=>{
          document.getElementById('outline-toggle').click();
          const index=document.getElementById('task-outline');
          const visible=index.checkVisibility();
          index.querySelector('button').click();
          return visible&&!index.checkVisibility()&&document.getElementById('detail-scroll').scrollTop<800;
        })()`),true);
      });
    } finally {
      await session.close();
    }
  } finally {
    server.close();
  }
}

async function runSettingsIpcBoundaryTests() {
  await test('IPC boundary: standalone settings role allows full settings/shortcuts/license and denies tasks/content/actions', async () => {
    const ipcMain = new EventEmitter();
    const handlers = new Map();
    ipcMain.handle = (ch, fn) => handlers.set(ch, fn);
    const boundary = createWindowBoundary({
      ipcMain,
      srcDir: SRC,
      BrowserWindow: class { constructor() { this.webContents = {}; } }
    });
    const settingsWin = boundary.create('settings', {});
    settingsWin.webContents.mainFrame = { url: `${pathToFileURL(path.join(SRC, 'index.html')).href}?tool=settings&tab=general` };
    const event = { sender: settingsWin.webContents, senderFrame: settingsWin.webContents.mainFrame };
    boundary.handle('settings:update', (_e, patch) => ({ ok: true, patch }));
    boundary.handle('shortcuts:get', () => ({ ok: true }));
    boundary.handle('lan:status', () => ({ ok: true }));
    boundary.handle('lan:share-clipboard-image', () => ({ ok: true }));
    boundary.handle('lan:pick-files', () => ({ ok: true }));
    boundary.handle('lan:remove-shared', () => ({ ok: true }));
    boundary.handle('translate:run', () => ({ ok: true }));
    boundary.handle('updates:install', () => ({ ok: true }));
    boundary.handle('tasks:list', () => ({ ok: true }));
    boundary.handle('content:list', () => ({ ok: true }));
    boundary.handle('actions:run', () => ({ ok: true }));

    const upd = await handlers.get('settings:update')(event, { recordClipboard: true, encryptContent: true });
    const updateFrom = (role, patch) => {
      const sender = boundary.create(role, {}).webContents;
      sender.mainFrame = { url: pathToFileURL(path.join(SRC,'index.html')).href + '?tool=' + role };
      return handlers.get('settings:update')({sender,senderFrame:sender.mainFrame},patch);
    };
    assert.ok((await updateFrom('calendar',{calendarShowLunar:true})).ok);
    assert.ok((await updateFrom('calendar',{calendarShowLunar:false})).ok);
    assert.equal((await updateFrom('calendar',{calendarShowLunar:'true'})).code,'IPC_FORBIDDEN');
    assert.equal((await updateFrom('calendar',{calendarShowLunar:true,recordClipboard:true})).code,'IPC_FORBIDDEN');
    assert.equal((await updateFrom('markdown',{calendarShowLunar:true})).code,'IPC_FORBIDDEN');
    assert.equal(upd.ok, true, 'settings role must be allowed full settings:update');
    const sc = await handlers.get('shortcuts:get')(event);
    assert.equal(sc.ok, true, 'settings role must be allowed shortcuts:get');
    const lanSt = await handlers.get('lan:status')(event);
    assert.equal(lanSt.ok, true, 'settings role must be allowed lan:status');
    for (const forbidden of ['lan:share-clipboard-image', 'lan:pick-files', 'lan:remove-shared', 'translate:run', 'updates:install', 'tasks:list', 'content:list', 'actions:run']) {
      const res = await handlers.get(forbidden)(event, {});
      assert.equal(res.code, 'IPC_FORBIDDEN', `settings role must be denied ${forbidden}`);
    }
  });
}

(async () => {
  await runSettingsIpcBoundaryTests();
  await runBatchIpcTests();
  await runUiTests();
  console.log('PASS test-shelf-view');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
