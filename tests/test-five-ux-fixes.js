'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');
const { pathToFileURL } = require('node:url');
const { autoCleanShelfText, resolveShelfItemView } = require('../lib/actions');
const { registerTaskIpc } = require('../lib/task-ipc');
const { registerClipboardPreviewIpc } = require('../lib/clipboard-preview-ipc');
const { createWindowBoundary } = require('../lib/window-ipc');
const { computeClipboardPreviewBounds, computeScaledPreviewBounds } = require('../lib/display-geometry');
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
    assert.ok(wideStrip.width >= 380 && wideStrip.height <= 120, `超宽任务栏截条应保持扁平比例: ${JSON.stringify(wideStrip)}`);

    const smallImg = computeClipboardPreviewBounds(
      { kind: 'image', meta: { width: 120, height: 90 } },
      { x: 0, y: 0, width: 1920, height: 1032 },
      { height: 210 }
    );
    assert.equal(smallImg.width, 144, '小图应按原图比例显示，不被强制拉宽');
    assert.equal(smallImg.height, 114, '小图应按原图比例显示，不被强制拉高');

    const zoomedUp = computeScaledPreviewBounds({
      currentBounds: { x: 600, y: 300, width: 720, height: 333 },
      naturalWidth: 696,
      naturalHeight: 309,
      scale: 1.5,
      pad: 24,
      workArea: { x: 0, y: 0, width: 1920, height: 1032 }
    });
    assert.equal(zoomedUp.appliedScale, 1.5);
    assert.equal(zoomedUp.width, Math.round(696 * 1.5) + 24, '放大应整体放大浮窗而非框内裁切');
    assert.equal(zoomedUp.height, Math.round(309 * 1.5) + 24);
    assert.ok(zoomedUp.x >= 0 && zoomedUp.x + zoomedUp.width <= 1920 && zoomedUp.y >= 0 && zoomedUp.y + zoomedUp.height <= 1032);

    const capped = computeScaledPreviewBounds({
      currentBounds: { x: 100, y: 100, width: 800, height: 600 },
      naturalWidth: 1600,
      naturalHeight: 1200,
      scale: 4,
      pad: 24,
      workArea: { x: 0, y: 0, width: 1280, height: 720 }
    });
    assert.ok(capped.width <= 1280 && capped.height <= 720, '超屏放大应按工作区等比封顶');
    assert.ok(capped.appliedScale < 1, '超屏放大返回实际生效比例');
  });

  await test('6. 源码接线核对：任务匣无中置滚动条、任务栏图标全链路、纯净图片预览无内嵌按钮可拖拽整窗缩放、随手面板无别扭现场条', () => {
    const mainJs = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    const appJs = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');
    const shelfViewJs = fs.readFileSync(path.join(ROOT, 'src', 'shelf-view.js'), 'utf8');
    const shelfCss = fs.readFileSync(path.join(ROOT, 'src', 'shelf.css'), 'utf8');
    const overlayJs = fs.readFileSync(path.join(ROOT, 'src', 'overlay.js'), 'utf8');
    const overlayCss = fs.readFileSync(path.join(ROOT, 'src', 'overlay.css'), 'utf8');
    const prevJs = fs.readFileSync(path.join(ROOT, 'src', 'clipboard-preview.js'), 'utf8');
    const stylesCss = fs.readFileSync(path.join(ROOT, 'src', 'styles.css'), 'utf8');
    const wbCss = fs.readFileSync(path.join(ROOT, 'src', 'workbench-surface.css'), 'utf8');
    const quickJs = fs.readFileSync(path.join(ROOT, 'src', 'quickpanel.js'), 'utf8');
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

    assert.ok(!appJs.includes('data-recipe="clean-text"'));
    assert.ok(appJs.includes('openPreview(itemId, { item: taskItem, shelfView: taskItemView(taskItem) })'), '任务匣详情直接传入 taskItem 绕过 300 条缓存限制');
    assert.ok(appJs.includes('window.suira?.content?.get') && shelfViewJs.includes('data-preview-ocr='), 'OCR 子卡与旧条目详情均支持按需读取与统一整理视图');
    assert.ok(!shelfCss.match(/\.shelf-inspector-body\s*\{[^}]*max-height:/), '检视区正文不得用 max-height 截断');
    assert.ok(mainJs.includes("setAlwaysOnTop(true, 'screen-saver', 1)") && mainJs.includes('applyOverlayBounds('));
    assert.ok(overlayJs.includes("state.drawing?.type === 'move'") && overlayJs.includes("setRootClass('is-annotating-drag', true)"));
    assert.ok(overlayCss.includes('#capture-root.is-annotating-drag .tool-dock'));

    // 1) 任务匣文字无中置嵌套滚动条
    const shelfTextRule = stylesCss.match(/\.shelf-text\s*\{[^}]*\}/)?.[0] || '';
    assert.ok(!shelfTextRule.includes('overflow-y: auto') && !shelfTextRule.includes('max-height:'), '任务匣文字区不得出现中置滚动条');
    const wbShelfTextRule = wbCss.match(/\.liquid-ui\.workbench\s+\.shelf-text\s*\{[^}]*\}/)?.[0] || '';
    assert.ok(!wbShelfTextRule.includes('max-width:68ch'), '任务匣文字宽度不应被 68ch 截断在中段');

    // 2) Windows 任务栏图标：asarUnpack + setAppDetails + 原生类图标
    assert.ok(Array.isArray(pkg.build?.asarUnpack) && pkg.build.asarUnpack.includes('assets/icon.ico'), '打包需解包 assets/icon.ico 供 Windows Shell 读取');
    assert.ok(mainJs.includes('defaultAppDetails: () => appWindowDetails()') && mainJs.includes('applyWindowIcon'), '主进程需下发 setAppDetails 与原生图标替换');

    // 3) 纯净图片预览：图片内部零按钮、可拖动、整窗缩放、原生右键菜单
    assert.ok(prevJs.includes('api?.move?.(movePoint)') && prevJs.includes('api.resize(') && prevJs.includes('api.showContextMenu('), '纯净图片支持直接拖动、整窗缩放与原生右键菜单');
    assert.ok(prevJs.includes('pureOpQueue') && prevJs.includes('flushPureResize'), '快速连续滚轮缩放按相对操作队列串行刷新，不丢失步数');
    assert.ok(mainJs.includes('registerClipboardPreviewIpc(') && mainJs.includes('clipboardPreviewCurrentItemId'), '主进程挂载统一剪贴板预览 IPC 模块并维护当前条目状态');

    // 4) 随手面板移除别扭的「工作现场 / 恢复」横条
    assert.ok(!quickJs.includes('data-restore-scene') && !quickJs.includes('<span class="context-scene-badge">工作现场</span>'), '随手面板不再在键位上方插入工作现场按钮条');
  });

  await test('7. 生产剪贴板预览 IPC 处理器与权限边界：真实注册回调校验错误发送方、过期 session/seq/itemId 及 setBounds 行为', async () => {
    const handlers = new Map();
    const listeners = new Map();
    const createdWins = [];
    const nativeCalls = [];
    const fakeIpcMain = {
      handle(ch, fn) { handlers.set(ch, fn); },
      on(ch, fn) { listeners.set(ch, fn); }
    };
    class FakeBrowserWindow {
      constructor(opts) {
        this.opts = opts;
        this.webContents = { id: createdWins.length + 1, mainFrame: null };
        this.setIconCalls = [];
        this.setAppDetailsCalls = [];
        this.setBoundsCalls = [];
        this.bounds = { x: 200, y: 100, width: 424, height: 224 };
        this.visible = true;
        this.destroyed = false;
        createdWins.push(this);
      }
      isDestroyed() { return this.destroyed; }
      isVisible() { return this.visible; }
      getBounds() { return { ...this.bounds }; }
      setBounds(b) { this.bounds = { ...b }; this.setBoundsCalls.push({ ...b }); }
      setPosition(x, y) { this.bounds.x = x; this.bounds.y = y; }
      setIcon(ico) { this.setIconCalls.push(ico); }
      setAppDetails(d) { this.setAppDetailsCalls.push(d); }
    }
    const srcDir = path.join(ROOT, 'src');
    const boundary = createWindowBoundary({
      ipcMain: fakeIpcMain,
      BrowserWindow: FakeBrowserWindow,
      srcDir,
      defaultIcon: 'C:\\fake\\icon.ico',
      defaultAppDetails: () => ({ appId: 'com.suira.desktop', appIconPath: 'C:\\fake\\icon.ico', appIconIndex: 0 }),
      applyNativeIcon: (win, ico) => nativeCalls.push({ win, ico })
    });
    const mainWin = boundary.create('main', { skipTaskbar: false });
    const prevWin = boundary.create('clipboardPreview', { skipTaskbar: true });
    if (process.platform === 'win32') {
      assert.equal(mainWin.setIconCalls.length, 1);
      assert.equal(mainWin.setAppDetailsCalls.length, 1);
      assert.equal(mainWin.setAppDetailsCalls[0].appIconPath, 'C:\\fake\\icon.ico');
      assert.equal(nativeCalls.length, 1);
      assert.equal(prevWin.setAppDetailsCalls.length, 0, 'skipTaskbar 浮窗不应设置任务栏 AppDetails');
    }

    mainWin.webContents.mainFrame = { url: pathToFileURL(path.join(srcDir, 'index.html')).href };
    prevWin.webContents.mainFrame = { url: pathToFileURL(path.join(srcDir, 'clipboard-preview.html')).href };

    let activeState = { session: 4, seq: 10, itemId: 'old-img' };
    let closeCount = 0;
    let expectedSize = { width: 424, height: 224 };
    const workArea = { x: 0, y: 0, width: 1920, height: 1032 };
    registerClipboardPreviewIpc({
      windowIpc: boundary,
      screen: {
        getDisplayMatching: () => ({ workArea }),
        getDisplayNearestPoint: () => ({ workArea })
      },
      Menu: { buildFromTemplate: () => ({ popup() {} }) },
      panelNative: null,
      getWindow: () => prevWin,
      getActiveState: () => ({ ...activeState }),
      nextRequestSeq: () => { activeState.seq += 1; return activeState.seq; },
      buildPayload: async (seq) => {
        activeState.itemId = 'new-img';
        return { ok: true, seq, session: activeState.session, item: { id: 'new-img', kind: 'image', meta: { width: 400, height: 200 } } };
      },
      syncBounds: (item) => {
        const next = computeClipboardPreviewBounds(item, workArea, { height: 210 });
        expectedSize = { width: next.width, height: next.height };
        prevWin.setBounds(next);
      },
      closePreview: () => { closeCount++; },
      getExpectedSize: () => expectedSize,
      setExpectedSize: (sz) => { expectedSize = sz; }
    });

    const mainEvent = { sender: mainWin.webContents, senderFrame: mainWin.webContents.mainFrame };
    const prevEvent = { sender: prevWin.webContents, senderFrame: prevWin.webContents.mainFrame };
    const resizeHandler = handlers.get('clipboard-preview:resize');
    const navHandler = handlers.get('clipboard-preview:navigate');

    // 1) 主窗口越权调用被拒且不触发 setBounds
    assert.equal((await resizeHandler(mainEvent, { naturalWidth: 400, naturalHeight: 200, scale: 1.5, session: 4, seq: 10, itemId: 'old-img' })).code, 'IPC_FORBIDDEN');
    assert.equal(prevWin.setBoundsCalls.length, 0);

    // 2) 切图到 new-img（seq 变为 11，syncBounds 设一次新图尺寸）
    const navRes = await navHandler(prevEvent, 1);
    assert.equal(navRes.ok, true);
    assert.equal(prevWin.setBoundsCalls.length, 1);
    const boundsAfterNav = prevWin.getBounds();
    const close = handlers.get('clipboard-preview:close');
    for (const stale of [{session:3},{seq:10},{itemId:'old-img'}]) {
      assert.equal((await close(prevEvent, {...activeState,...stale})).stale,true);
    }
    assert.equal(closeCount,0);
    assert.ok((await close(prevEvent,activeState)).ok);
    assert.ok((await close(prevEvent)).ok);
    assert.equal(closeCount,2);

    // 3) 过期 session / 过期 seq / 过期 itemId 全部拒绝，绝不触发 setBounds
    for (const badPayload of [
      { naturalWidth: 1000, naturalHeight: 800, scale: 1.2, session: 3, seq: 11, itemId: 'new-img' },
      { naturalWidth: 1000, naturalHeight: 800, scale: 1.2, session: 4, seq: 10, itemId: 'new-img' },
      { naturalWidth: 1000, naturalHeight: 800, scale: 1.2, session: 4, seq: 11, itemId: 'old-img' }
    ]) {
      const res = await resizeHandler(prevEvent, badPayload);
      assert.equal(res.ok, false);
      assert.equal(res.stale, true);
      assert.equal(prevWin.setBoundsCalls.length, 1, '过期缩放请求不得调用 setBounds');
      assert.deepEqual(prevWin.getBounds(), boundsAfterNav);
    }

    // 4) 合法请求恰好更新一次 setBounds
    const okRes = await resizeHandler(prevEvent, { naturalWidth: 400, naturalHeight: 200, scale: 1.5, session: 4, seq: 11, itemId: 'new-img' });
    assert.equal(okRes.ok, true);
    assert.equal(prevWin.setBoundsCalls.length, 2, '合法缩放请求应调用一次 setBounds');
    assert.equal(prevWin.getBounds().width, 624);
    assert.equal(prevWin.getBounds().height, 324);
  });

  await test('8. 剪贴板纯净图片预览真实行为测试：触顶反向/低封顶缩小/快速连滚/无尺寸排队/切图防覆写/大图0键与缩略图回退/点击拖拽语义', async () => {
    const prevSource = fs.readFileSync(path.join(ROOT, 'src', 'clipboard-preview.js'), 'utf8');
    const makeEl = (id = '') => {
      const classes = new Set();
      const listeners = new Map();
      const captured = new Set();
      const el = {
        id,
        hidden: false,
        disabled: false,
        textContent: '',
        dataset: {},
        style: { setProperty() {} },
        naturalWidth: 0,
        naturalHeight: 0,
        src: '',
        captureCount: 0,
        classList: {
          add: (...names) => names.forEach(n => classes.add(n)),
          remove: (...names) => names.forEach(n => classes.delete(n)),
          contains: (n) => classes.has(n),
          toggle: (n, force) => { if (force === undefined ? !classes.has(n) : force) classes.add(n); else classes.delete(n); }
        },
        setPointerCapture(pid) { captured.add(pid); this.captureCount += 1; },
        hasPointerCapture(pid) { return captured.has(pid); },
        releasePointerCapture(pid) { captured.delete(pid); },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        dispatch(type, evt = {}) {
          const event = { target: el, preventDefault() {}, ...evt };
          for (const fn of listeners.get(type) || []) fn(event);
        },
        removeAttribute(name) { if (name === 'src') this.src = ''; },
        scrollTo() {},
        replaceChildren() {},
        append() {},
        click() { if (typeof this.onclick === 'function') this.onclick(); }
      };
      return el;
    };

    const ids = [
      'preview-shell', 'preview-kind', 'preview-title', 'preview-sub', 'preview-index',
      'preview-prev', 'preview-next', 'preview-nav', 'preview-zoom-group', 'preview-zoom-in',
      'preview-zoom-out', 'preview-zoom-reset', 'preview-close', 'preview-stage',
      'preview-image-wrap', 'preview-image', 'preview-text-wrap', 'preview-text',
      'preview-files-wrap', 'preview-files', 'preview-empty', 'preview-hint',
      'preview-toast', 'preview-pure-toast', 'act-open', 'act-edit', 'act-pin', 'act-save', 'act-copy'
    ];
    const elements = new Map(ids.map(id => [id, makeEl(id)]));
    const docListeners = new Map();
    const winListeners = new Map();
    const pendingResizes = [];
    const movePoints = [];
    const syncIpcHandlers = new Map();
    let closeCalls = 0;
    let currentBounds = { x: 0, y: 0, width: 1024, height: 524 };
    let workArea = { x: 0, y: 0, width: 1040, height: 540 };
    let activeMainState = { session: 0, seq: 0, itemId: '' };
    let shownHandler = null;

    const ipcHandlers = new Map();
    const fakePreviewWin = {
      webContents: { id: 99, mainFrame: { url: pathToFileURL(path.join(ROOT, 'src', 'clipboard-preview.html')).href } },
      isDestroyed: () => false,
      isVisible: () => true,
      getBounds: () => ({ ...currentBounds }),
      setBounds: (b) => {
        currentBounds = { ...b };
        fakeWindow.innerWidth = b.width;
        fakeWindow.innerHeight = b.height;
      },
      setPosition: (x, y) => { currentBounds.x = x; currentBounds.y = y; }
    };
    let expectedPreviewSize = { width: 1024, height: 524 };
    registerClipboardPreviewIpc({
      windowIpc: {
        handle: (ch, fn) => ipcHandlers.set(ch, fn),
        handleSync: (ch, fn) => syncIpcHandlers.set(ch, fn),
        on: () => {}
      },
      screen: {
        getDisplayMatching: () => ({ workArea }),
        getDisplayNearestPoint: () => ({ workArea })
      },
      Menu: { buildFromTemplate: () => ({ popup() {} }) },
      panelNative: null,
      getWindow: () => fakePreviewWin,
      getActiveState: () => ({ ...activeMainState }),
      nextRequestSeq: () => { activeMainState.seq += 1; return activeMainState.seq; },
      buildPayload: async () => ({ ok: false }),
      syncBounds: () => {},
      closePreview: () => {},
      getExpectedSize: () => expectedPreviewSize,
      setExpectedSize: (sz) => { expectedPreviewSize = sz; }
    });
    const prodResizeHandler = ipcHandlers.get('clipboard-preview:resize');
    const prodEvent = { sender: fakePreviewWin.webContents, senderFrame: fakePreviewWin.webContents.mainFrame };
    const dragStartHandler = syncIpcHandlers.get('clipboard-preview:drag-start');
    assert.deepEqual(dragStartHandler(prodEvent), { started: false, bounds: fakePreviewWin.getBounds() }, '拖动启动回包应携带主进程真实窗口坐标');
    assert.equal(dragStartHandler({ sender: {} }), null, '其他窗口不得读取剪贴板预览的拖动状态');

    const fakeWindow = {
      innerWidth: 1024,
      innerHeight: 524,
      screenX: 100,
      screenY: 80,
      getSelection: () => ({ toString: () => '' }),
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      },
      dispatch(type, evt = {}) {
        const event = { preventDefault() {}, ...evt };
        for (const fn of winListeners.get(type) || []) fn(event);
      },
      suira: {
        clipboardPreview: {
          onShown: (fn) => { shownHandler = fn; },
          getData: async () => ({ ok: false }),
          navigate: async () => ({ ok: false }),
          close: () => { closeCalls += 1; },
          move: (pt) => { movePoints.push(pt); currentBounds.x = pt.x; currentBounds.y = pt.y; },
          startDrag: () => ({ started: false, bounds: { x: currentBounds.x, y: currentBounds.y } }),
          endDrag: () => false,
          showContextMenu: async () => ({ ok: true, canceled: true }),
          resize: (payload) => new Promise((resolve) => {
            pendingResizes.push({
              payload,
              resolveNext: () => resolve(prodResizeHandler(prodEvent, payload))
            });
          })
        }
      }
    };
    const fakeDoc = {
      hidden: false,
      getElementById: (id) => elements.get(id) || null,
      createElement: () => makeEl(''),
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
      dispatch(type, evt = {}) {
        const event = { preventDefault() {}, ...evt };
        for (const fn of docListeners.get(type) || []) fn(event);
      }
    };
    const tick = () => new Promise(r => setTimeout(r, 0));
    const showItem = (payload, bounds) => {
      activeMainState = { session: payload.session, seq: payload.seq, itemId: payload.item.id };
      currentBounds = { ...bounds };
      fakeWindow.innerWidth = bounds.width;
      fakeWindow.innerHeight = bounds.height;
      elements.get('preview-image').naturalWidth = 0;
      elements.get('preview-image').naturalHeight = 0;
      shownHandler(payload);
    };
    const ctx = vm.createContext({
      window: fakeWindow,
      document: fakeDoc,
      setTimeout,
      clearTimeout,
      requestAnimationFrame: (fn) => setTimeout(fn, 0),
      cancelAnimationFrame: clearTimeout,
      Math, Number, String, Boolean, Array, Object, Promise
    });
    vm.runInContext(prevSource, ctx, { filename: 'src/clipboard-preview.js' });
    assert.equal(typeof shownHandler, 'function');

    // 路径 A：上限为 100% 时，先放大一格、在回包前立即缩小一格，最终必须缩到 ~87% 而非停在 100%
    const stage = elements.get('preview-stage');
    const toast = elements.get('preview-pure-toast');
    showItem({
      ok: true, session: 1, seq: 1, index: 0, total: 2, imageDataUrl: 'data:image/png;base64,AA==',
      item: { id: 'cap-img', kind: 'image', meta: { width: 1000, height: 500 } }
    }, { x: 0, y: 0, width: 1024, height: 524 });
    stage.dispatch('wheel', { deltaY: -100 }); // 放大（触顶 100%）
    stage.dispatch('wheel', { deltaY: 100 });  // 立即反向缩小
    assert.equal(pendingResizes.length, 1, '串行队列一次只发一个在途 IPC');
    assert.equal(pendingResizes[0].payload.scale, 1.15);
    pendingResizes.shift().resolveNext(); // 主进程夹紧返回 1.0
    await tick();
    assert.equal(pendingResizes.length, 1, '首个 IPC 回包后继续消费反向缩小');
    assert.equal(pendingResizes[0].payload.scale, 0.8696, '反向缩小应基于主进程夹紧后的 1.0 计算为 0.8696');
    pendingResizes.shift().resolveNext();
    await tick();
    assert.equal(toast.textContent, '87%', '触顶后立即反向缩放最终应落到 87%');

    // 路径 B：未触顶时快速连滚 3 格放大，不丢失步数
    workArea = { x: 0, y: 0, width: 2560, height: 1440 };
    showItem({
      ok: true, session: 2, seq: 2, index: 0, total: 2, imageDataUrl: 'data:image/png;base64,AA==',
      item: { id: 'fast-img', kind: 'image', meta: { width: 500, height: 300 } }
    }, { x: 500, y: 300, width: 524, height: 324 });
    stage.dispatch('wheel', { deltaY: -100 });
    stage.dispatch('wheel', { deltaY: -100 });
    stage.dispatch('wheel', { deltaY: -100 });
    const appliedSteps = [];
    while (pendingResizes.length) {
      const req = pendingResizes.shift();
      appliedSteps.push(req.payload.scale);
      req.resolveNext();
      await tick();
    }
    assert.deepEqual(appliedSteps, [1.15, 1.3225, 1.5209], '连续快速滚轮 3 格应完整累计 3 步');

    // 路径 C：无尺寸元数据的图片，加载前先滚轮放大，图片 onload 后先自动适配再执行排队缩放
    const imgEl = elements.get('preview-image');
    showItem({
      ok: true, session: 3, seq: 3, index: 0, total: 2, imageDataUrl: 'data:image/png;base64,AA==',
      item: { id: 'nodim-img', kind: 'image', meta: {} }
    }, { x: 500, y: 300, width: 720, height: 520 });
    stage.dispatch('wheel', { deltaY: -100 });
    assert.equal(pendingResizes.length, 0, '未取得图片真实尺寸前不发无效 resize，但保留操作');
    imgEl.naturalWidth = 600;
    imgEl.naturalHeight = 400;
    imgEl.onload();
    assert.equal(pendingResizes.length, 1, 'onload 后先按真实尺寸执行 fit');
    assert.equal(pendingResizes[0].payload.scale, 1);
    pendingResizes.shift().resolveNext();
    await tick();
    assert.equal(pendingResizes.length, 1, 'fit 完成后立即补发加载前排队的放大操作');
    assert.equal(pendingResizes[0].payload.scale, 1.15);
    pendingResizes.shift().resolveNext();
    await tick();
    assert.equal(toast.textContent, '115%', '无尺寸元数据图片加载前缩放最终生效为 115%');

    // 路径 D：切图瞬间旧缩放请求到达主进程 & 旧回包到达渲染层，均不得改写新图尺寸或污染新图缩放起点
    showItem({
      ok: true, session: 4, seq: 10, index: 0, total: 2, imageDataUrl: 'data:image/png;base64,AA==',
      item: { id: 'old-img', kind: 'image', meta: { width: 1000, height: 800 } }
    }, { x: 200, y: 100, width: 1024, height: 824 });
    stage.dispatch('wheel', { deltaY: -100 });
    stage.dispatch('wheel', { deltaY: -100 });
    assert.equal(pendingResizes.length, 1);
    const staleReq = pendingResizes.shift();
    // 模拟主进程先完成 navigate 并把窗口设为新图尺寸 424×224（渲染层尚未收到新数据）
    activeMainState = { session: 4, seq: 11, itemId: 'new-img' };
    currentBounds = { x: 600, y: 300, width: 424, height: 224 };
    staleReq.resolveNext(); // 旧请求带 seq:10 / old-img，被主进程 stale 拒绝
    await tick();
    assert.deepEqual(currentBounds, { x: 600, y: 300, width: 424, height: 224 }, '过期缩放请求不得改写新图窗口尺寸');
    // 渲染层随后收到新图数据并执行一次放大，必须从新图自身 1.0 起算到 1.15
    showItem({
      ok: true, session: 4, seq: 11, index: 1, total: 2, imageDataUrl: 'data:image/png;base64,AA==',
      item: { id: 'new-img', kind: 'image', meta: { width: 400, height: 200 } }
    }, { x: 600, y: 300, width: 424, height: 224 });
    stage.dispatch('wheel', { deltaY: -100 });
    assert.equal(pendingResizes.length, 1);
    assert.equal(pendingResizes[0].payload.itemId, 'new-img');
    assert.equal(pendingResizes[0].payload.seq, 11);
    assert.equal(pendingResizes[0].payload.scale, 1.15, '新图首次缩放应从新图自身初始比例 1.0 起算');
    pendingResizes.shift().resolveNext();
    await tick();
    assert.equal(currentBounds.width, Math.round(400 * 1.15) + 24);

    // 路径 E：超大图片（12000×8000）工作区封顶低于 15%，触顶后再缩小必须能顺利继续缩小
    workArea = { x: 0, y: 0, width: 1920, height: 1032 };
    const hugeInit = computeClipboardPreviewBounds(
      { kind: 'image', meta: { width: 12000, height: 8000 } },
      workArea,
      { height: 210 }
    );
    showItem({
      ok: true, session: 5, seq: 12, index: 0, total: 1, imageDataUrl: 'data:image/png;base64,AA==',
      item: { id: 'huge-img', kind: 'image', meta: { width: 12000, height: 8000 } }
    }, hugeInit);
    // 先放大触顶（12000×8000 在 1920×1032 中封顶约 12.4%）
    stage.dispatch('wheel', { deltaY: -100 });
    stage.dispatch('wheel', { deltaY: -100 });
    stage.dispatch('wheel', { deltaY: -100 });
    stage.dispatch('wheel', { deltaY: -100 });
    while (pendingResizes.length) {
      pendingResizes.shift().resolveNext();
      await tick();
    }
    const cappedWidth = currentBounds.width;
    const cappedHeight = currentBounds.height;
    assert.ok(cappedHeight <= 1032 && cappedHeight > hugeInit.height, '超大图可放大到接近工作区封顶');
    // 触顶后再滚轮缩小，不得被 15% 下限卡死
    stage.dispatch('wheel', { deltaY: 100 });
    assert.equal(pendingResizes.length, 1);
    assert.ok(pendingResizes[0].payload.scale < 0.12, `低封顶缩小请求应低于封顶比例，实际: ${pendingResizes[0].payload.scale}`);
    pendingResizes.shift().resolveNext();
    await tick();
    assert.ok(currentBounds.width < cappedWidth && currentBounds.height < cappedHeight, '低封顶大图反向滚动后窗口应真实缩小');

    // 路径 F：大图（3000×2000）连续两次按 0：第一次放大到原始/工作区上限，第二次回到打开时的适应大小
    const largeInit = computeClipboardPreviewBounds(
      { kind: 'image', meta: { width: 3000, height: 2000 } },
      workArea,
      { height: 210 }
    );
    showItem({
      ok: true, session: 6, seq: 13, index: 0, total: 1, imageDataUrl: 'data:image/png;base64,AA==',
      item: { id: 'large-img', kind: 'image', meta: { width: 3000, height: 2000 } }
    }, largeInit);
    fakeDoc.dispatch('keydown', { key: '0' });
    assert.equal(pendingResizes.length, 1);
    assert.equal(pendingResizes[0].payload.scale, 1, '首次按 0 应尝试切到 1:1 原始大小');
    pendingResizes.shift().resolveNext();
    await tick();
    const expandedH = currentBounds.height;
    assert.ok(expandedH > largeInit.height, `首次按 0 应大于初始适应高度: ${expandedH} vs ${largeInit.height}`);
    fakeDoc.dispatch('keydown', { key: '0' });
    assert.equal(pendingResizes.length, 1);
    pendingResizes.shift().resolveNext();
    await tick();
    assert.ok(Math.abs(currentBounds.height - largeInit.height) <= 2, `第二次按 0 应切回打开时的适应高度: ${currentBounds.height} vs ${largeInit.height}`);

    // 路径 F2：大图回退到缩略图（3000×2000 原图元数据 + 320×213 缩略图解码）按 0 仍按原图基准放大与复位，不得缩到 344×237
    showItem({
      ok: true, session: 7, seq: 14, index: 0, total: 1, imageDataUrl: 'data:image/png;base64,AA==',
      item: { id: 'thumb-fallback', kind: 'image', thumbnail: 'data:image/png;base64,BB==', meta: { width: 3000, height: 2000 } }
    }, largeInit);
    imgEl.naturalWidth = 320;
    imgEl.naturalHeight = 213;
    imgEl.onload();
    fakeDoc.dispatch('keydown', { key: '0' });
    assert.equal(pendingResizes.length, 1);
    assert.equal(pendingResizes[0].payload.naturalWidth, 3000, '有有效原图元数据时不得被缩略图尺寸覆盖');
    assert.equal(pendingResizes[0].payload.naturalHeight, 2000);
    pendingResizes.shift().resolveNext();
    await tick();
    assert.ok(currentBounds.height > largeInit.height, `缩略图回退后首次按 0 仍应放大而非缩小: ${currentBounds.height} vs ${largeInit.height}`);
    fakeDoc.dispatch('keydown', { key: '0' });
    assert.equal(pendingResizes.length, 1);
    pendingResizes.shift().resolveNext();
    await tick();
    assert.ok(Math.abs(currentBounds.height - largeInit.height) <= 2, '缩略图回退后第二次按 0 仍应回到适应高度');

    // 路径 G：指针与点击语义（单击图片不捕获不关闭、双击图片关闭、点击空白关闭、拖动后不误关）
    const imgWrap = elements.get('preview-image-wrap');
    imgWrap.captureCount = 0;
    closeCalls = 0;
    movePoints.length = 0;
    // 1) 单击图片中心：不捕获指针，click 仍命中图片，不关闭
    imgWrap.dispatch('pointerdown', { button: 0, pointerId: 1, screenX: 200, screenY: 200, target: imgEl });
    assert.equal(imgWrap.captureCount, 0, '未超过拖动阈值前不得捕获指针');
    fakeWindow.dispatch('pointerup', { button: 0, pointerId: 1, screenX: 201, screenY: 200 });
    imgWrap.dispatch('click', { target: imgEl });
    assert.equal(closeCalls, 0, '单击图片不得关闭预览');
    // 2) 双击图片：关闭预览
    imgWrap.dispatch('dblclick', { button: 0, target: imgEl });
    assert.equal(closeCalls, 1, '双击图片应关闭预览');
    // 3) 单击图片外透明留白：关闭预览
    imgWrap.dispatch('pointerdown', { button: 0, pointerId: 2, screenX: 10, screenY: 10, target: imgWrap });
    fakeWindow.dispatch('pointerup', { button: 0, pointerId: 2, screenX: 10, screenY: 10 });
    imgWrap.dispatch('click', { target: imgWrap });
    assert.equal(closeCalls, 2, '点击透明留白应关闭预览');
    // 4) 拖动图片超过阈值：触发捕获与移动，松手后的 retargeted click 不得误关
    const firstDragOrigin = { x: currentBounds.x, y: currentBounds.y };
    imgWrap.dispatch('pointerdown', { button: 0, pointerId: 3, screenX: 200, screenY: 200, target: imgEl });
    fakeWindow.dispatch('pointermove', { pointerId: 3, screenX: 240, screenY: 230 });
    assert.equal(imgWrap.captureCount, 1, '超过 3px 拖动阈值后才捕获指针');
    fakeWindow.dispatch('pointerup', { pointerId: 3, screenX: 240, screenY: 230 });
    assert.ok(movePoints.length >= 1 && movePoints[movePoints.length - 1].x === firstDragOrigin.x + 40 && movePoints[movePoints.length - 1].y === firstDragOrigin.y + 30, '拖动应平滑上报新窗口坐标');
    imgWrap.dispatch('click', { target: imgWrap });
    assert.equal(closeCalls, 2, '拖动结束触发的点击不得关闭预览');
    // 5) 拖动后的首次按压误配对 dblclick 不得关闭预览；紧接着两次静止按压主动双击必须立即关闭
    imgWrap.dispatch('pointerdown', { button: 0, pointerId: 4, screenX: 240, screenY: 230, target: imgEl });
    fakeWindow.dispatch('pointerup', { button: 0, pointerId: 4, screenX: 240, screenY: 230 });
    imgWrap.dispatch('dblclick', { button: 0, target: imgEl });
    assert.equal(closeCalls, 2, '拖动后的首次按压误配对 dblclick 不得关闭预览');
    imgWrap.dispatch('pointerdown', { button: 0, pointerId: 5, screenX: 260, screenY: 230, target: imgEl });
    fakeWindow.dispatch('pointerup', { button: 0, pointerId: 5, screenX: 260, screenY: 230 });
    imgWrap.dispatch('dblclick', { button: 0, target: imgEl });
    assert.equal(closeCalls, 3, '拖完后立刻主动双击（两次静止按压）应立即关闭预览');
    const secondDragOrigin = { x: currentBounds.x, y: currentBounds.y };
    imgWrap.dispatch('pointerdown', { button: 0, pointerId: 6, screenX: 240, screenY: 230, target: imgEl });
    fakeWindow.dispatch('pointermove', { pointerId: 6, screenX: 222, screenY: 218 });
    fakeWindow.dispatch('pointerup', { pointerId: 6, screenX: 222, screenY: 218 });
    const secondDragMove = movePoints.at(-1);
    assert.ok(secondDragMove.x === secondDragOrigin.x - 18 && secondDragMove.y === secondDragOrigin.y - 12,
      '再次拖动必须从主进程最新位置起算，不能复用过期 screenX');
    await tick();
  });

  await test('9. 真实 Chromium 布局与命中验证：12×400 窄长双色图完整无裁切、点图不关、点留白即关、放大可突破原尺寸', async () => {
    const chromePath = [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
    ].find((p) => fs.existsSync(p));
    if (!chromePath || typeof WebSocket !== 'function') {
      console.log('    (跳过 Chromium 实测：未找到 Chrome/Edge 或无 WebSocket)');
      return;
    }

    // 生成真实 12×400 双色 PNG（上半红、下半蓝）
    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crcTable[n] = c >>> 0;
    }
    const crc32 = (buf) => {
      let c = 0xffffffff;
      for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };
    const pngChunk = (type, data) => {
      const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
      const t = Buffer.from(type, 'ascii');
      const body = Buffer.concat([t, data]);
      const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
      return Buffer.concat([len, body, crc]);
    };
    const makeTwoTonePng = (w, h) => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
      ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
      const rows = [];
      for (let y = 0; y < h; y++) {
        const row = Buffer.alloc(1 + w * 4);
        const top = y < h / 2;
        for (let x = 0; x < w; x++) {
          const o = 1 + x * 4;
          row[o] = top ? 220 : 30;
          row[o + 1] = top ? 40 : 110;
          row[o + 2] = top ? 40 : 230;
          row[o + 3] = 255;
        }
        rows.push(row);
      }
      const idat = zlib.deflateSync(Buffer.concat(rows));
      const png = Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', idat),
        pngChunk('IEND', Buffer.alloc(0))
      ]);
      return `data:image/png;base64,${png.toString('base64')}`;
    };

    const narrowDataUrl = makeTwoTonePng(12, 400);
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-prev-cdp-'));
    const child = spawn(chromePath, [
      '--headless=new', '--disable-gpu', '--no-sandbox', '--allow-file-access-from-files',
      '--remote-debugging-port=0', `--user-data-dir=${userDir}`, 'about:blank'
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      const wsEndpoint = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('等待 Chrome CDP 超时')), 10000);
        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString();
          const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
          if (m) { clearTimeout(timer); resolve(m[1]); }
        });
        child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome 提前退出: ${code}`)); });
      });
      const port = Number(new URL(wsEndpoint).port);
      const targets = await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}/json/list`, (res) => {
          let body = '';
          res.on('data', (d) => { body += d; });
          res.on('end', () => resolve(JSON.parse(body)));
        }).on('error', reject);
      });
      const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
      const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
      let nextId = 1;
      const pending = new Map();
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id && pending.has(msg.id)) {
          const { resolve, reject } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message));
          else resolve(msg.result);
        }
      };
      const cdp = (method, params = {}) => new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
      const evalJs = async (expression) => {
        const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'evaluate error');
        return r.result?.value;
      };
      const clickAt = async (x, y) => {
        await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
        await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
        await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      };

      await cdp('Page.enable');
      await cdp('Runtime.enable');
      await cdp('Emulation.setDeviceMetricsOverride', { width: 64, height: 424, deviceScaleFactor: 1, mobile: false });
      await cdp('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          window.__testCloseCount = 0;
          window.__emitShown = null;
          window.__pendingHostResize = null;
          window.suira = {
            clipboardPreview: {
              onShown(fn) {
                // Simulate a renderer that registers after the old 400ms sleep.
                setTimeout(() => { window.__emitShown = fn; }, 750);
              },
              getData: async () => ({ ok: false }),
              navigate: async () => ({ ok: false }),
              close() { window.__testCloseCount += 1; },
              move() {},
              resize(payload) {
                return new Promise((resolve) => {
                  window.__pendingHostResize = { payload, resolve };
                });
              },
              showContextMenu: async () => ({ ok: true, canceled: true })
            }
          };
        `
      });
      const pageUrl = pathToFileURL(path.join(ROOT, 'src', 'clipboard-preview.html')).href;
      const navigation = await cdp('Page.navigate', { url: pageUrl });
      assert.ok(!navigation.errorText, navigation.errorText);
      const readyDeadline = Date.now() + 8000;
      while (!await evalJs('typeof window.__emitShown === "function"')) {
        assert.ok(Date.now() < readyDeadline, 'Clipboard preview did not register its onShown callback');
        await new Promise(resolve => setTimeout(resolve, 50));
      }

      const layout = await evalJs(`(async () => {
        window.__emitShown({
          ok: true, session: 1, seq: 1, index: 0, total: 1,
          imageDataUrl: ${JSON.stringify(narrowDataUrl)},
          item: { id: 'narrow-1', kind: 'image', meta: { width: 12, height: 400 } }
        });
        const img = document.getElementById('preview-image');
        if (!img.complete) await new Promise(r => img.addEventListener('load', r, { once: true }));
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const r = img.getBoundingClientRect();
        const centerHit = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2))?.id;
        const marginHit = document.elementFromPoint(6, 200)?.id;
        const headDisplay = getComputedStyle(document.querySelector('.preview-head')).display;
        const footDisplay = getComputedStyle(document.querySelector('.preview-foot')).display;
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height, centerHit, marginHit, headDisplay, footDisplay };
      })()`);

      assert.ok(Math.abs(layout.width - 12) <= 1, `窄长图宽度应保持 ~12px，实际: ${JSON.stringify(layout)}`);
      assert.ok(Math.abs(layout.height - 400) <= 1, `窄长图高度应完整显示 ~400px，实际: ${JSON.stringify(layout)}`);
      assert.ok(layout.top >= 10 && layout.bottom <= 414, `窄长图上下端均在视口内无裁切: ${JSON.stringify(layout)}`);
      assert.equal(layout.headDisplay, 'none', 'Pure image mode must hide the preview header');
      assert.equal(layout.footDisplay, 'none', 'Pure image mode must hide the preview footer');
      assert.equal(layout.centerHit, 'preview-image', '图片中心命中应为 preview-image');
      assert.equal(layout.marginHit, 'preview-image-wrap', '两侧留白命中应为 preview-image-wrap');

      // 真实鼠标点击图片中心：不得关闭
      await clickAt(Math.round(layout.left + layout.width / 2), 200);
      assert.equal(await evalJs('window.__testCloseCount'), 0, '真实浏览器单击窄长图中心不得关闭预览');

      // 真实鼠标点击左侧留白：应关闭
      await clickAt(6, 200);
      assert.equal(await evalJs('window.__testCloseCount'), 1, '真实浏览器单击左侧留白应关闭预览');

      // 真实小图 12×12 在最小 64×48 视口里应保持 1:1 原尺寸（12×12），按 0 后仍为 12×12 而非被撑大到 24×24
      const tinyWorkArea = { x: 0, y: 0, width: 1920, height: 1032 };
      let cdpBounds = { x: 928, y: 400, width: 64, height: 48 };
      await cdp('Emulation.setDeviceMetricsOverride', { width: cdpBounds.width, height: cdpBounds.height, deviceScaleFactor: 1, mobile: false });
      const tinyInitRect = await evalJs(`(async () => {
        window.__emitShown({
          ok: true, session: 2, seq: 2, index: 0, total: 1,
          imageDataUrl: ${JSON.stringify(makeTwoTonePng(12, 12))},
          item: { id: 'tiny-1', kind: 'image', meta: { width: 12, height: 12 } }
        });
        const img = document.getElementById('preview-image');
        if (!img.complete) await new Promise(r => img.addEventListener('load', r, { once: true }));
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const r = img.getBoundingClientRect();
        return { width: r.width, height: r.height };
      })()`);
      assert.ok(Math.abs(tinyInitRect.width - 12) <= 1 && Math.abs(tinyInitRect.height - 12) <= 1, `12×12 小图初始应保持 1:1，实际: ${JSON.stringify(tinyInitRect)}`);

      const drainOneHostResize = async () => {
        const req = await evalJs('window.__pendingHostResize ? window.__pendingHostResize.payload : null');
        assert.ok(req, '预期渲染层发出 clipboard-preview:resize 请求');
        const next = computeScaledPreviewBounds({
          currentBounds: cdpBounds,
          naturalWidth: req.naturalWidth,
          naturalHeight: req.naturalHeight,
          scale: req.scale,
          pad: 24,
          workArea: tinyWorkArea
        });
        cdpBounds = { x: next.x, y: next.y, width: next.width, height: next.height };
        await cdp('Emulation.setDeviceMetricsOverride', { width: next.width, height: next.height, deviceScaleFactor: 1, mobile: false });
        await evalJs(`(async () => {
          const h = window.__pendingHostResize;
          window.__pendingHostResize = null;
          h.resolve(${JSON.stringify({ ok: true, ...next, scale: next.appliedScale })});
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        })()`);
        return next;
      };

      await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true, cancelable: true }))`);
      await drainOneHostResize();
      const tinyAfterZero = await evalJs(`(() => { const r = document.getElementById('preview-image').getBoundingClientRect(); return { width: r.width, height: r.height }; })()`);
      assert.ok(Math.abs(tinyAfterZero.width - 12) <= 1 && Math.abs(tinyAfterZero.height - 12) <= 1, `12×12 小图按 0 后仍应为 12×12，实际: ${JSON.stringify(tinyAfterZero)}`);

      // 对同一张已加载的 696×309 图片触发真实滚轮放大，驱动视口同步扩大并断言图片真实突破 696px 放大
      cdpBounds = { x: 600, y: 200, width: 720, height: 333 };
      await cdp('Emulation.setDeviceMetricsOverride', { width: cdpBounds.width, height: cdpBounds.height, deviceScaleFactor: 1, mobile: false });
      const beforeZoom = await evalJs(`(async () => {
        window.__emitShown({
          ok: true, session: 3, seq: 3, index: 0, total: 1,
          imageDataUrl: ${JSON.stringify(makeTwoTonePng(696, 309))},
          item: { id: 'zoom-1', kind: 'image', meta: { width: 696, height: 309 } }
        });
        const img = document.getElementById('preview-image');
        if (!img.complete) await new Promise(r => img.addEventListener('load', r, { once: true }));
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const r = img.getBoundingClientRect();
        return { width: r.width, height: r.height };
      })()`);
      assert.ok(Math.abs(beforeZoom.width - 696) <= 1 && Math.abs(beforeZoom.height - 309) <= 1, `放大前应为原始 696×309，实际: ${JSON.stringify(beforeZoom)}`);

      await evalJs(`document.getElementById('preview-stage').dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }))`);
      await drainOneHostResize();
      const afterZoom1 = await evalJs(`(() => { const r = document.getElementById('preview-image').getBoundingClientRect(); return { width: r.width, height: r.height }; })()`);
      assert.ok(afterZoom1.width >= 798 && afterZoom1.height >= 353, `同图滚轮放大一档后应真实放大至 ~800×355，实际: ${JSON.stringify(afterZoom1)}`);

      await evalJs(`document.getElementById('preview-stage').dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }))`);
      await drainOneHostResize();
      const afterZoom2 = await evalJs(`(() => { const r = document.getElementById('preview-image').getBoundingClientRect(); return { width: r.width, height: r.height }; })()`);
      assert.ok(afterZoom2.width > afterZoom1.width + 100 && afterZoom2.height > afterZoom1.height + 40, `同图再放大一档后应继续增大，实际: ${JSON.stringify(afterZoom2)}`);

      ws.close();
    } finally {
      const exited = new Promise((r) => child.once('exit', r));
      try { child.kill(); } catch {}
      await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
      try { fs.rmSync(userDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
    }
  });

  await test('10. 原生高刷拖拽在拖拽中缩放后松手保留最新尺寸并释放高精度定时器', async () => {
    const { createPanelNative } = require('../lib/panel-native');
    let cursor = { x: 200, y: 200 };
    let buttonDown = true;
    let beginCalls = 0;
    let endCalls = 0;
    let setPosFlags = 0;
    let physical = { x:100, y:100, width:320, height:200 };
    const mockKoffi = {
      struct: (spec) => spec,
      sizeof: () => 48,
      pointer: (t) => t,
      inout: (t) => t,
      out: (t) => t,
      load: (dll) => ({
        func: (...args) => {
          const name = args[1];
          if (dll === 'winmm.dll') {
            if (name === 'timeBeginPeriod') return () => { beginCalls++; return 0; };
            if (name === 'timeEndPeriod') return () => { endCalls++; return 0; };
          }
          if (name === 'GetSystemMetrics') return () => 0;
          if (name === 'GetAsyncKeyState') return () => (buttonDown ? -32768 : 0);
          if (name === 'GetCursorPos') return (pt) => { pt.x = cursor.x; pt.y = cursor.y; return 1; };
          if (name === 'GetWindowRect') return (_hwnd, rect) => {
            const {x,y,width,height}=physical;
            Object.assign(rect,{left:x,top:y,right:x+width,bottom:y+height});
            return 1;
          };
          if (name === 'SetWindowPos') return (_h, _a, x, y, _w, _hh, flags) => {
            setPosFlags = flags;
            Object.assign(physical,{x,y});
            return 1;
          };
          return () => 0;
        }
      })
    };
    const panelNative = createPanelNative({ platform: 'win32', load: () => mockKoffi });
    let liveExpected = { width: 320, height: 200 };
    let currentBounds = { x: 100, y: 100, width: 320, height: 200 };
    const setBoundsCalls = [];
    const fakeWin = {
      isDestroyed: () => false,
      isVisible: () => true,
      getNativeWindowHandle: () => { const b = Buffer.alloc(8); b.writeBigUInt64LE(12345n); return b; },
      getBounds: () => ({ ...currentBounds }),
      setBounds: (b) => { setBoundsCalls.push(b); currentBounds = { ...b }; }
    };
    let endedMoved = null;
    const handle = panelNative.startNativeDrag(fakeWin, {
      expectedSize: () => liveExpected,
      thresholdPx: 4,
      onEnd: (moved) => { endedMoved = moved; }
    });
    assert.ok(handle, 'startNativeDrag 应成功启动');
    assert.equal(beginCalls, 1, '启动拖拽应调用 timeBeginPeriod(1)');
    // 移动越过 4px 死区
    cursor = { x: 240, y: 230 };
    await new Promise(r => setTimeout(r, 35));
    assert.equal(handle.hasMoved(), true, '越过死区后应进入移动态');
    assert.equal(setPosFlags, 0x0615, 'SetWindowPos 应使用 0x0615 跳过同步 WM_WINDOWPOSCHANGING');
    // 拖拽途中滚轮缩放至 352x220，且模拟系统轻微漂移 1px
    liveExpected = { width: 352, height: 220 };
    currentBounds = { x: 140, y: 130, width: 353, height: 220 };
    buttonDown = false;
    await new Promise(r => setTimeout(r, 35));
    assert.equal(endedMoved, true, '松手应触发 onEnd(true)');
    assert.equal(endCalls, 1, '结束拖拽必须调用 timeEndPeriod(1) 避免泄漏');
    assert.deepEqual(currentBounds, { x: 140, y: 130, width: 352, height: 220 }, '松手后必须保留并校准到拖拽期间的新尺寸 352x220，绝不回退到 320x200');
    assert.equal(setBoundsCalls.length, 1);

    // Simulate Windows resizing the HWND after a 100% -> 150% crossing
    // while the pointer is held still, then moving back to the left screen.
    physical = {x:-500, y:200, width:320, height:200};
    cursor = {x:-260,y:250};
    buttonDown = true;
    const screen = {getAllDisplays:()=>[
      {scaleFactor:1, workArea:{x:-1280,y:0,width:1280,height:960}},
      {scaleFactor:1.5,workArea:{x:0,y:0,width:1707,height:1067}}
    ],dipToScreenRect:(_,area)=>area.x<0?area:{x:0,y:0,width:2560,height:1600}};
    const crossing=panelNative.startNativeDrag(fakeWin,{screen});
    try {
      cursor = {x:800,y:500};
      await new Promise(r=>setTimeout(r,35));
      physical.width=480; physical.height=300;
      await new Promise(r=>setTimeout(r,35));
      assert.equal(physical.x,440,'75% horizontal grab point should follow the cursor after DPI change');
      assert.equal(physical.y,425,'25% vertical grab point should follow the cursor after DPI change');
      cursor = {x:-260,y:250};
      await new Promise(r=>setTimeout(r,35));
      physical.width=320; physical.height=200;
      await new Promise(r=>setTimeout(r,35));
      assert.deepEqual(physical,{x:-500,y:200,width:320,height:200});
    } finally { crossing.stop(); }
    assert.equal(endCalls,2);

    const pinWinSrc = fs.readFileSync(path.join(ROOT, 'lib', 'pin-windows.js'), 'utf8');
    const previewIpcSrc = fs.readFileSync(path.join(ROOT, 'lib', 'clipboard-preview-ipc.js'), 'utf8');
    assert.ok(pinWinSrc.includes('expectedSize: () => pinExpectedSize.get(win)'), '钉图原生拖拽必须传实时尺寸 getter');
    assert.ok(previewIpcSrc.includes('expectedSize: () => getExpectedSize()'), '剪贴板预览原生拖拽必须传实时尺寸 getter');
  });

  console.log(`\n共通过 ${passed} 项验证。`);
}

main().catch((err) => { console.error(err); process.exit(1); });
