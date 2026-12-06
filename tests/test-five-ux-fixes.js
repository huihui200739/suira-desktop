'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { autoCleanShelfText, resolveShelfItemView } = require('../lib/actions');
const { registerTaskIpc } = require('../lib/task-ipc');
const { createWindowBoundary } = require('../lib/window-ipc');
const { computeClipboardPreviewBounds } = require('../lib/display-geometry');
const { SuiraStore } = require('../lib/store');
const { encryptItem, decryptItem } = require('../lib/crypto-store');

const ROOT = path.join(__dirname, '..');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

async function main() {
  console.log('\n== 五项核心体验修复与 GPT 二次复审行为回归测试 ==');

  await test('1. autoCleanShelfText：合并断行、去多余空格，同时保留 ZWJ 组合 emoji 与 ZWNJ 连写控制符', () => {
    const family = '👨\u200d👩\u200d👧\u200d👦';
    const persian = 'می\u200cخواهم';
    const raw = `分享个  Antigravity 的小技巧 ${family} ${persian}。\n就是很多人不喜欢Antigravity的交互方式，一干就是2、3个小时\n一点信息不输出。\n\n“干活时边做边说：有发现或者连\n着干了四五步时再说一句。”   `;
    const cleaned = autoCleanShelfText(raw);
    assert.ok(cleaned.includes(family), 'ZWJ 组合 emoji 不得被拆散');
    assert.ok(cleaned.includes(persian), 'ZWNJ (U+200C) 不得被删除');
    assert.ok(!cleaned.includes('2、3个小时\n一点信息不输出'), '未结束句子的断行应自动合并');
    assert.ok(cleaned.includes('2、3个小时一点信息不输出。'), '断行合并后文本连贯');
    assert.ok(cleaned.includes(`分享个 Antigravity 的小技巧 ${family} ${persian}。\n就是很多人`), '句末标点后的自然换行应保留');
    assert.ok(cleaned.includes('或者连着干了四五步时再说一句。”'), '跨行拆字应合并');
    assert.ok(!cleaned.includes('  '), '多余连续空格应清理');
  });

  await test('2. 加密存储落盘零明文泄漏：入匣整理不写盘副本，并自动迁移清理历史 meta.shelfText/shelfTitle', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-five-fixes-'));
    try {
      const dataPath = path.join(tmpDir, 'store.json');
      const key = crypto.randomBytes(32);
      const codec = {
        isReady: () => true,
        encode: (it) => encryptItem(key, it),
        decode: (it) => decryptItem(key, it)
      };
      const store = new SuiraStore(dataPath, { codec });
      const secretToken = 'SECRET_SHELF_TOKEN_9911';
      const item = store.addItem({
        kind: 'text',
        title: `标题_${secretToken}`,
        text: `第一行  ${secretToken}\n第二行接续`,
        source: { type: 'clipboard' }
      });
      const task = store.createTask('加密任务');
      store.addItemToTask(task.id, item.id);
      await store.save();

      const rawDisk = fs.readFileSync(dataPath, 'utf8');
      assert.ok(!rawDisk.includes(secretToken), '加密模式下磁盘文件绝对不能包含任何明文正文或标题');
      assert.ok(!rawDisk.includes('shelfText') && !rawDisk.includes('shelfTitle'), '磁盘文件不得落盘未加密的 shelfText/shelfTitle');

      // 模拟历史版本曾落盘的明文 meta.shelfText / meta.shelfTitle，验证重载时自动剥离并重写磁盘
      const parsed = JSON.parse(rawDisk);
      parsed.items[0].meta = { ...(parsed.items[0].meta || {}), shelfText: 'LEGACY_PLAINTEXT_7744', shelfTitle: 'LEGACY_TITLE_7744' };
      fs.writeFileSync(dataPath, JSON.stringify(parsed), 'utf8');

      const reloaded = new SuiraStore(dataPath, { codec });
      await reloaded.dispose();
      const cleanedDisk = fs.readFileSync(dataPath, 'utf8');
      assert.ok(!cleanedDisk.includes('LEGACY_PLAINTEXT_7744'), '升级重载后历史明文 meta.shelfText 必须被重写清除');
      assert.ok(!cleanedDisk.includes('LEGACY_TITLE_7744'), '升级重载后历史明文 meta.shelfTitle 必须被重写清除');
      assert.equal(reloaded.getItem(item.id).text, `第一行  ${secretToken}\n第二行接续`, '内容库原文解密后应保持原样');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('3. 真实 IPC 边界：随手面板可恢复现场（强制 openReferences:false），越权参数与其他窗口一律拒绝', async () => {
    const handlers = new Map();
    const ipcMain = {
      handle: (ch, fn) => handlers.set(ch, fn),
      on: (ch, fn) => handlers.set(ch, fn)
    };
    const createdIcons = [];
    const setIcons = [];
    class FakeBrowserWindow {
      constructor(opts) {
        this.opts = opts;
        createdIcons.push(opts.icon);
        this.webContents = { mainFrame: null };
      }
      setIcon(icon) { setIcons.push({ title: this.opts.title, icon }); }
    }
    const srcDir = path.join(ROOT, 'src');
    const boundary = createWindowBoundary({ ipcMain, BrowserWindow: FakeBrowserWindow, srcDir, defaultIcon: 'C:\\fake\\icon.ico' });

    const panelWin = boundary.create('panel', { title: '面板', skipTaskbar: true });
    const mainWin = boundary.create('main', { title: '主窗', skipTaskbar: false });
    const pinWin = boundary.create('pin', { title: '钉图', skipTaskbar: false });
    const overlayWin = boundary.create('overlay', { title: '覆盖层', skipTaskbar: true });

    const makeEvent = (win, file) => {
      const frame = { url: pathToFileURL(path.join(srcDir, file)).href };
      win.webContents.mainFrame = frame;
      return { sender: win.webContents, senderFrame: frame };
    };

    // 验证钉图与主窗均获得默认图标且在 Windows 上调用 setIcon
    assert.equal(pinWin.opts.icon, 'C:\\fake\\icon.ico', '钉图窗口必须自动注入默认图标');
    if (process.platform === 'win32') {
      assert.ok(setIcons.some((entry) => entry.title === '钉图' && entry.icon === 'C:\\fake\\icon.ico'), '钉图窗口在 Windows 下应显式调用 setIcon');
    }

    const restoreCalls = [];
    registerTaskIpc({
      handle: boundary.handle,
      store: { data: { items: [], tasks: [] }, listTasks: () => [], getTask: () => null, getItem: () => null, save: async () => {} },
      onChange: () => {},
      copyText: async () => {},
      chooseExportPath: async () => ({ canceled: true }),
      documentsPath: () => '.',
      isMainSender: (sender) => boundary.roleOf(sender) === 'main',
      taskSnapshot: {
        captureContext: async () => ({ ok: true }),
        suspendContext: async () => ({ ok: true }),
        restoreContext: async (taskId, opts) => { restoreCalls.push({ taskId, opts }); return { ok: true }; }
      }
    });

    const restoreHandler = handlers.get('tasks:restoreContext');
    const panelOk = await restoreHandler(makeEvent(panelWin, 'quickpanel.html'), { taskId: 't1', openReferences: false });
    assert.equal(panelOk.ok, true, '随手面板调用 tasks:restoreContext(openReferences:false) 必须放行');
    assert.deepEqual(restoreCalls[0], { taskId: 't1', opts: { openReferences: false } });

    const panelOpenRefsDenied = await restoreHandler(makeEvent(panelWin, 'quickpanel.html'), { taskId: 't1', openReferences: true });
    assert.equal(panelOpenRefsDenied.code, 'IPC_FORBIDDEN', '随手面板不允许传 openReferences:true');

    const pinDenied = await restoreHandler(makeEvent(pinWin, 'pin.html'), { taskId: 't1', openReferences: false });
    assert.equal(pinDenied.code, 'IPC_FORBIDDEN', '钉图窗口不得调用 tasks:restoreContext');

    const overlayDenied = await restoreHandler(makeEvent(overlayWin, 'overlay.html'), { taskId: 't1', openReferences: false });
    assert.equal(overlayDenied.code, 'IPC_FORBIDDEN', '覆盖层不得调用 tasks:restoreContext');

    const mainOk = await restoreHandler(makeEvent(mainWin, 'index.html'), { taskId: 't1', openReferences: true });
    assert.equal(mainOk.ok, true, '主窗口允许带 openReferences:true 恢复现场');
    assert.deepEqual(restoreCalls[1], { taskId: 't1', opts: { openReferences: true } });
  });

  await test('4. 任务匣视图、单卡/整任务复制与真实 Markdown 导出完全一致，且文件条目不重复路径、无效入匣不落盘', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-export-'));
    try {
      const exportPath = path.join(tmpDir, 'out.md');
      let saved = 0;
      let copied = '';
      const handlers = new Map();
      const store = {
        data: {
          items: [
            { id: 'raw1', kind: 'text', title: '原始1', text: '原始断行\n未整理', createdAt: 100, meta: {} },
            // 故意让较新的整理版本排在数组前面，验证按 createdAt 确定性选择最新派生版本
            { id: 'clean-new', kind: 'text', title: '较新整理稿', text: '最新的整理结果', createdAt: 300, parentIds: ['raw1'], meta: { derivedBy: 'text.clean' } },
            { id: 'clean-old', kind: 'text', title: '较旧整理稿', text: '较旧的整理结果', createdAt: 200, parentIds: ['raw1'], meta: { derivedBy: 'text.clean' } },
            { id: 'raw2', kind: 'text', title: 'Protected existing record', text: '第一段\n接续行\n\n第二段正文', createdAt: 150, meta: {} },
            { id: 'link1', kind: 'link', title: '原始链接标题', text: 'https://example.com', createdAt: 155, meta: {} },
            { id: 'link1-clean', kind: 'text', title: '清理后的文字', text: 'https://example.com', createdAt: 156, parentIds: ['link1'], meta: { derivedBy: 'text.clean' } },
            { id: 'file1', kind: 'files', title: '报告.pdf', text: 'C:\\docs\\report.pdf', filePath: 'C:\\docs\\report.pdf', createdAt: 160, meta: {} },
            { id: 'file2', kind: 'files', title: 'a.txt、b.txt', text: 'C:\\docs\\a.txt\nC:\\docs\\b.txt', filePath: 'C:\\docs\\a.txt', createdAt: 165, meta: {} },
            { id: 'img1', kind: 'image', title: '截图1', text: '', filePath: 'C:\\a.png', createdAt: 170, meta: {} },
            { id: 'ocr1', kind: 'text', title: '识别文字', text: 'Heading.\n- item', createdAt: 180, parentIds: ['img1'], source: { type: 'ocr' }, meta: {} },
            { id: 'ocr1-c1', kind: 'text', title: '清理后的文字', text: 'Heading.\n\n- item', createdAt: 190, parentIds: ['ocr1'], meta: { derivedBy: 'text.clean' } },
            { id: 'ocr1-c2', kind: 'text', title: '合并换行后的文字', text: 'Heading.- item\n\nSecond para', createdAt: 200, parentIds: ['ocr1-c1'], meta: { derivedBy: 'text.merge-lines' } }
          ],
          tasks: [
            { id: 'task1', title: '测试任务', itemIds: ['raw1', 'raw2', 'link1', 'file1', 'file2', 'img1'] }
          ]
        },
        listTasks() {
          return this.data.tasks.map((t) => ({ ...t, items: t.itemIds.map((id) => this.getItem(id)).filter(Boolean) }));
        },
        getTask(id) { return this.data.tasks.find((t) => t.id === id) || null; },
        getItem(id) { return this.data.items.find((i) => i.id === id) || null; },
        addItemToTask(tid, iid) {
          const t = this.getTask(tid);
          if (!t || !this.getItem(iid)) return null;
          if (!t.itemIds.includes(iid)) t.itemIds.push(iid);
          return t;
        },
        async save() { saved += 1; }
      };

      registerTaskIpc({
        handle: (ch, fn) => handlers.set(ch, fn),
        store,
        onChange: () => {},
        copyText: async (txt) => { copied = txt; },
        chooseExportPath: async () => ({ canceled: false, filePath: exportPath }),
        documentsPath: () => tmpDir,
        taskSnapshot: null
      });

      const badRes = await handlers.get('tasks:add-item')(null, { taskId: 'missing-task', itemId: 'raw1' });
      assert.equal(badRes.ok, false, '无效 taskId 返回 ok:false');
      assert.equal(saved, 0, '失败路径不得落盘');

      const listed = handlers.get('tasks:list')(null, {});
      const listedRaw1 = listed[0].items.find((it) => it.id === 'raw1');
      const listedRaw2 = listed[0].items.find((it) => it.id === 'raw2');
      const listedLink = listed[0].items.find((it) => it.id === 'link1');
      const listedImg = listed[0].items.find((it) => it.id === 'img1');
      assert.equal(listedRaw1.shelfView.text, '最新的整理结果', '历史派生版本应按 createdAt 确定性选取最新项');
      assert.equal(listedRaw2.shelfView.text, '第一段接续行\n\n第二段正文', '无历史派生项时按需整理并保留段间空行');
      assert.equal(listedRaw2.shelfView.title, 'Protected existing record', '文本已有非空标题不得被正文覆盖');
      assert.equal(listedLink.shelfView.title, '原始链接标题', '带整理派生项的链接应保留原有标题');
      assert.equal(listedImg.shelfView.ocrChildren[0].id, 'ocr1-c2', '多级 OCR 派生链应收敛到最末级整理项');
      assert.equal(listedImg.shelfView.ocrChildren[0].text, 'Heading.- item\n\nSecond para');
      // 模拟单卡复制调用 resolveShelfItemView(chosenId) 必须与父图片视图逐字一致
      const leafCopyView = resolveShelfItemView(store.getItem(listedImg.shelfView.ocrChildren[0].id), store.data.items);
      assert.equal(leafCopyView.text, listedImg.shelfView.ocrChildren[0].text, 'OCR 子卡复制与卡片展示必须逐字一致');

      const copyRes = await handlers.get('tasks:copy-text')(null, 'task1');
      assert.equal(copyRes.ok, true);
      assert.ok(copied.includes('最新的整理结果'));
      assert.ok(copied.includes('第一段接续行\n\n第二段正文'));
      assert.ok(copied.includes('Heading.- item\n\nSecond para'), '任务级复制应与多级 OCR 整理稿一致并保留段间空行');

      const exportRes = await handlers.get('tasks:export')(null, 'task1');
      assert.equal(exportRes.ok, true);
      const md = fs.readFileSync(exportPath, 'utf8');
      assert.ok(md.includes('## Protected existing record'), 'Markdown 导出应保留已有文本标题');
      assert.ok(md.includes('## 原始链接标题'), 'Markdown 导出应保留已有链接标题');
      assert.ok(md.includes('最新的整理结果'), 'Markdown 导出应使用最新整理结果');
      assert.ok(md.includes('第一段接续行\n\n第二段正文'), 'Markdown 导出应保留段间空行');
      assert.ok(md.includes('Heading.- item\n\nSecond para'), 'Markdown 导出应与多级 OCR 子卡完全一致');
      assert.equal(md.split('C:\\docs\\report.pdf').length - 1, 1, '单文件条目路径只能出现 1 次');
      assert.equal(md.split('C:\\docs\\a.txt').length - 1, 1, '多文件条目首个路径只能出现 1 次');
      assert.equal(md.split('C:\\docs\\b.txt').length - 1, 1, '多文件条目第二个路径只能出现 1 次');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('5. 窄工作区与极端比例图片的预览窗口边界严格落在 workArea 内', () => {
    const cases = [
      { area: { x: 0, y: 0, width: 300, height: 240 }, item: { kind: 'image', meta: { width: 40, height: 40 } }, bar: { height: 100 } },
      { area: { x: 100, y: 50, width: 300, height: 220 }, item: { kind: 'image', meta: { width: 2559, height: 72 } }, bar: { height: 120 } },
      { area: { x: 0, y: 0, width: 1920, height: 1032 }, item: { kind: 'image', meta: { width: 2559, height: 72 } }, bar: { height: 210 } },
      { area: { x: 0, y: 0, width: 1920, height: 1032 }, item: { kind: 'image', meta: { width: 40, height: 40 } }, bar: { height: 210 } },
      { area: { x: 0, y: 0, width: 300, height: 240 }, item: { kind: 'text' }, bar: { height: 90 } }
    ];
    for (const { area, item, bar } of cases) {
      const b = computeClipboardPreviewBounds(item, area, bar);
      assert.ok(b.width > 0 && b.width <= area.width, `width 越界: ${JSON.stringify(b)} vs ${JSON.stringify(area)}`);
      assert.ok(b.height > 0 && b.height <= area.height, `height 越界: ${JSON.stringify(b)} vs ${JSON.stringify(area)}`);
      assert.ok(b.x >= area.x && b.x + b.width <= area.x + area.width, `x 越界: ${JSON.stringify(b)} vs ${JSON.stringify(area)}`);
      assert.ok(b.y >= area.y && b.y + b.height <= area.y + area.height, `y 越界: ${JSON.stringify(b)} vs ${JSON.stringify(area)}`);
    }
    const wideStrip = computeClipboardPreviewBounds(
      { kind: 'image', meta: { width: 2559, height: 72 } },
      { x: 0, y: 0, width: 1920, height: 1032 },
      { height: 210 }
    );
    assert.ok(wideStrip.width >= 380 && wideStrip.height <= 200, `超宽任务栏截条应保持扁平比例: ${JSON.stringify(wideStrip)}`);
  });

  await test('6. 源码接线核对：任务匣详情走 shelfView、覆盖层覆任务栏且拖拽隐藏编辑栏、纯净图片预览就绪', () => {
    const mainJs = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    const appJs = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');
    const overlayJs = fs.readFileSync(path.join(ROOT, 'src', 'overlay.js'), 'utf8');
    const overlayCss = fs.readFileSync(path.join(ROOT, 'src', 'overlay.css'), 'utf8');
    const prevCss = fs.readFileSync(path.join(ROOT, 'src', 'clipboard-preview.css'), 'utf8');
    assert.ok(!appJs.includes('data-recipe="clean-text"'));
    assert.ok(appJs.includes('openPreview(id, { item: taskItem, shelfView: view })'), '任务匣详情直接传入 taskItem 绕过 300 条缓存限制');
    assert.ok(appJs.includes('window.suira?.content?.get') && appJs.includes('data-preview-ocr='), 'OCR 子卡与旧条目详情均支持按需读取与统一整理视图');
    assert.ok(mainJs.includes("setAlwaysOnTop(true, 'screen-saver', 1)") && mainJs.includes('applyOverlayBounds('));
    assert.ok(overlayJs.includes("state.drawing?.type === 'move'") && overlayJs.includes("setRootClass('is-annotating-drag', true)"));
    assert.ok(overlayCss.includes('#capture-root.is-annotating-drag .tool-dock'));
    assert.ok(prevCss.includes('.preview-shell.is-pure-image .preview-toast') && prevCss.includes('bottom: calc(100% + 6px)'), '反馈提示移出按钮行避免窄屏挤出按钮');
  });

  console.log(`\n共通过 ${passed} 项验证。`);
}

main().catch((err) => { console.error(err); process.exit(1); });
