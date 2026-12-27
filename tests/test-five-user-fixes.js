'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const EventEmitter = require('node:events');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const { registerRecorderIpc } = require('../lib/recorder-ipc');
const { createWindowBoundary } = require('../lib/window-ipc');
const { LanTransferServer } = require('../lib/lan-transfer');
const {
  parseTasklistCsv,
  matchConflictingApps,
  diagnoseShortcutConflicts
} = require('../lib/shortcut-conflicts');

async function run() {
  let passed = 0;
  async function test(name, fn) {
    await fn();
    passed += 1;
    console.log('  PASS ', name);
  }

  // 1. Screen Recorder recursion prevention
  await test('recorder:sources 过滤录屏窗口自身并将屏幕源排在窗口源前面', async () => {
    const handlers = new Map();
    const createdWins = [];
    const excludedCalls = [];

    class FakeWin extends EventEmitter {
      constructor(opts) {
        super();
        this.opts = opts;
        this.destroyed = false;
        this.contentProtection = false;
        this.webContents = { send() {} };
      }
      isDestroyed() { return this.destroyed; }
      setMenuBarVisibility() {}
      setContentProtection(v) { this.contentProtection = Boolean(v); }
      getMediaSourceId() { return 'window:999:0'; }
      async loadFile() {}
      show() { this.emit('show'); }
      focus() {}
      destroy() { this.destroyed = true; }
    }

    const windowIpc = {
      create(_role, opts) {
        const w = new FakeWin(opts);
        createdWins.push(w);
        return w;
      },
      handle(ch, fn) { handlers.set(ch, fn); }
    };

    const panelNative = {
      setExcludeFromCapture(win, exclude) {
        excludedCalls.push({ win, exclude });
        return true;
      }
    };

    registerRecorderIpc({
      windowIpc,
      requireTrial: null,
      desktopCapturer: {
        async getSources() {
          return [
            { id: 'window:999:0', name: 'Arbitrary Title' },
            { id: 'window:100:0', name: '随序 · 轻量美化录屏' },
            { id: 'window:200:0', name: 'Visual Studio Code' },
            { id: 'screen:0:0', name: 'Entire screen', display_id: '1' }
          ];
        }
      },
      dialog: {},
      shell: {},
      app: { getPath: () => ROOT },
      screen: {
        getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }],
        getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 } })
      },
      panelNative,
      getMainWindow: () => null,
      addIslandPaths: async () => {},
      resolveHudHost: async () => null,
      srcDir: path.join(ROOT, 'src')
    });

    const openRes = await handlers.get('recorder:open')({ sender: {} });
    assert.equal(openRes.ok, true);
    assert.equal(createdWins.length, 1);
    assert.equal(createdWins[0].opts.webPreferences.backgroundThrottling, false);
    assert.equal(excludedCalls.length, 0);

    createdWins[0].emit('ready-to-show');
    createdWins[0].emit('show');
    assert.equal(excludedCalls.length, 0, 'setup stays visible to screenshots');

    const srcRes = await handlers.get('recorder:sources')();
    assert.equal(srcRes.ok, true);
    assert.deepEqual(srcRes.sources.map((s) => s.id), ['screen:0:0', 'window:200:0']);
    assert.equal(srcRes.sources[0].kind, 'screen');
  });

  // 2. LAN QR Transfer layout & close
  await test('lan-share.css 约束 Grid 列宽防横向溢出，且关闭按钮具备兜底逻辑', () => {
    const css = read('src/lan-share.css');
    const js = read('src/lan-share.js');
    const mainJs = read('main.js');
    assert.match(css, /\.lan-shell\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    assert.match(css, /\.lan-qr-card\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    assert.match(css, /\.lan-url-row\s*\{[^}]*min-width:\s*0/);
    assert.ok(js.includes('function closeWindow()'));
    assert.ok(js.includes('window.close()'));
    assert.ok(mainJs.includes('useContentSize: true'));
    assert.ok(mainJs.includes('Array.isArray(options?.itemIds)'));

    const lan = new LanTransferServer();
    const tinyPng = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    for (let i = 0; i < 30; i += 1) {
      lan.shareImage({ id: `item-batch-${i}`, name: `batch-${i}.png`, buffer: tinyPng, mime: 'image/png' });
    }
    for (let j = 0; j < 10; j += 1) {
      lan.shareImage({ id: `island-auto-${j}`, name: `auto-${j}.png`, buffer: tinyPng, mime: 'image/png', auto: true });
    }
    const ids = new Set(lan.listSharedItems().map((x) => x.id));
    for (let i = 0; i < 30; i += 1) {
      assert.ok(ids.has(`item-batch-${i}`), `批量分享项 item-batch-${i} 不应被自动同步项挤出`);
    }
    for (let i = 30; i < 48; i += 1) {
      lan.shareImage({ id: `item-batch-${i}`, name: `batch-${i}.png`, buffer: tinyPng, mime: 'image/png' });
    }
    assert.equal(lan.shareImage({ id: 'auto-overflow', name: 'auto.png', buffer: tinyPng, mime: 'image/png', auto: true }), null);
    assert.equal(lan.listSharedItems().filter((x) => x.id.startsWith('item-batch-')).length, 48);

    const lanCollision = new LanTransferServer();
    lanCollision.shareImage({ id: 'clip-image', name: 'manual-clip.png', buffer: tinyPng, mime: 'image/png', auto: false });
    assert.equal(lanCollision.shareImage({ id: 'clip-image', name: 'auto-clip.png', buffer: tinyPng, mime: 'image/png', auto: true }), null);
    assert.equal(lanCollision.listSharedItems().find((x) => x.id === 'clip-image')?.name, 'manual-clip.png');
    lanCollision.shareImage({ id: 'auto-slot', name: 'auto-v1.png', buffer: tinyPng, mime: 'image/png', auto: true });
    assert.ok(lanCollision.shareImage({ id: 'auto-slot', name: 'auto-v2.png', buffer: tinyPng, mime: 'image/png', auto: true }));
    assert.equal(lanCollision.listSharedItems().find((x) => x.id === 'auto-slot')?.name, 'auto-v2.png');
  });

  // 3. Product Taskbar & Window Icons
  await test('window-ipc 为所有 Win32 窗口施加原生图标并在 ready-to-show 与 show 重申品牌信息', () => {
    const nativeCalls = [];
    const appDetailCalls = [];
    const setIconCalls = [];

    class FakeBrowserWindow extends EventEmitter {
      constructor(opts) {
        super();
        this.opts = opts;
        this.webContents = {};
      }
      isDestroyed() { return false; }
      setIcon(ico) { setIconCalls.push(ico); }
      setAppDetails(d) { appDetailCalls.push(d); }
    }

    const boundary = createWindowBoundary({
      ipcMain: { handle() {}, on() {} },
      BrowserWindow: FakeBrowserWindow,
      srcDir: path.join(ROOT, 'src'),
      defaultIcon: () => 'C:\\suira\\suira-app.ico',
      defaultAppDetails: () => ({ appId: 'com.suira.desktop', appIconPath: 'C:\\suira\\suira-app.ico', appIconIndex: 0 }),
      applyNativeIcon: (win, ico) => nativeCalls.push({ skip: Boolean(win.opts.skipTaskbar), ico })
    });

    if (process.platform === 'win32') {
      const hiddenPanel = boundary.create('panel', { skipTaskbar: true });
      const visibleWin = boundary.create('lanShare', { skipTaskbar: false });
      assert.equal(nativeCalls.filter((c) => c.skip).length, 0);
      assert.equal(nativeCalls.filter((c) => !c.skip).length, 1);
      assert.equal(setIconCalls.length, 1);
      assert.equal(appDetailCalls.length, 1);

      visibleWin.emit('ready-to-show');
      visibleWin.emit('show');
      assert.equal(nativeCalls.filter((c) => !c.skip).length, 3);
      assert.equal(appDetailCalls.length, 3);
      hiddenPanel.emit('show');
      assert.equal(nativeCalls.filter((c) => c.skip).length, 0);
    }

    const panelNativeSrc = read('lib/panel-native.js');
    assert.ok(panelNativeSrc.includes('sendMessage(hwnd,0x0080,2,icons.small)'));
    assert.ok(panelNativeSrc.includes('setExcludeFromCapture'));
    const mainSrc = read('main.js');
    assert.ok(mainSrc.includes('ensureAsciiIconPath'));
  });

  await test('独立听写键冲突不会误导用户移动面板字母', async () => {
    for (const accelerator of ['RightCtrl', 'LeftCtrl', 'F8']) {
      const result = await diagnoseShortcutConflicts({
        panelKeys: [{key:'H', state:'bound', label:'语音输入', shortcutName:'voice'}, {key:'Q',state:'unbound'}],
        shortcutStatus: {voice:{ok:false, accelerator, error:'侦测失败'}},
        listProcesses: async () => []
      });
      assert.equal(result.conflicts[0].scope,'global');
      assert.equal(result.conflicts[0].key,'');
      assert.deepEqual(result.conflicts[0].suggestedKeys,[]);
    }
  });

  // 4. Hotkey Conflict Details & Running-Software Detection
  await test('shortcut-conflicts 准确解析运行进程并匹配冲突软件、内部重复与空闲推荐键', async () => {
    const csv = '"LZTray.exe","1234","Console","1","12,000 K"\r\n"NVIDIA Overlay.exe","4567","Console","1","45,000 K"\r\n"Weixin.exe","7890","Console","1","120,000 K"\r\n';
    const procs = parseTasklistCsv(csv);
    assert.equal(procs.has('lztray.exe'), true);
    assert.equal(procs.has('nvidia overlay.exe'), true);
    assert.equal(procs.has('weixin.exe'), true);

    const matched = matchConflictingApps('Alt+G', procs);
    assert.ok(matched.suspectedApps.some((a) => a.name.includes('Legion Zone')));

    const ctrlProcs = new Set(['qq.exe', 'feishu.exe', 'powertoys.exe']);
    const qqMatch = matchConflictingApps('Ctrl+Alt+A', ctrlProcs);
    assert.ok(qqMatch.suspectedApps.some((a) => a.name.includes('QQ')), 'Ctrl+Alt+A 规范化后应命中 QQ');
    const feishuMatch = matchConflictingApps('CommandOrControl+Shift+A', ctrlProcs);
    assert.ok(feishuMatch.suspectedApps.some((a) => a.name.includes('飞书')), 'CommandOrControl+Shift+A 规范化后应命中飞书');
    const ptMatch = matchConflictingApps('Win+Shift+C', ctrlProcs);
    assert.ok(ptMatch.suspectedApps.some((a) => a.name.includes('PowerToys')), 'Win+Shift+C 规范化后应命中 PowerToys');

    const diag = await diagnoseShortcutConflicts({
      panelKeys: [
        { key: 'G', state: 'bound', label: '长截图', shortcutName: 'longCapture' },
        { key: 'Z', state: 'bound', label: '截图', shortcutName: 'capture' },
        { key: 'J', state: 'unbound', label: '' },
        { key: 'K', state: 'unbound', label: '' }
      ],
      shortcutBindings: {
        longCapture: 'Alt+G',
        capture: 'Alt+Z',
        quick: 'Alt+Space',
        voice: 'Alt+H',
        pinnedToggle: 'Alt+H'
      },
      shortcutStatus: {
        longCapture: { ok: false, accelerator: 'Alt+G', error: '已被占用' },
        capture: { ok: false, accelerator: 'Alt+Z', error: '已被占用' },
        quick: { ok: true, accelerator: 'Alt+Space' },
        voice: { ok: true, accelerator: 'Alt+H' },
        pinnedToggle: { ok: false, accelerator: 'Alt+H', error: '重复' }
      },
      globalEnabled: true,
      listProcesses: async () => procs
    });

    assert.equal(diag.ok, true);
    assert.equal(diag.conflicts.length, 3);
    const altG = diag.conflicts.find((c) => c.name === 'longCapture');
    assert.ok(altG);
    assert.equal(altG.key, 'G');
    assert.ok(altG.suspectedApps.some((a) => a.name.includes('Legion Zone')));
    assert.deepEqual(altG.suggestedKeys, ['J', 'K']);

    const altZ = diag.conflicts.find((c) => c.name === 'capture');
    assert.ok(altZ.suspectedApps.some((a) => a.name.includes('NVIDIA')));

    const dup = diag.conflicts.find((c) => c.name === 'pinnedToggle');
    assert.ok(dup.internalConflictWith && dup.internalConflictWith.name === 'voice');

    const qpHtml = read('src/quickpanel.html');
    const qpJs = read('src/quickpanel.js');
    assert.ok(qpHtml.includes('id="conflict-dialog"'));
    assert.ok(qpJs.includes('openConflictDialog'));
    assert.ok(qpJs.includes('window.suira.panel.conflicts'));
    assert.ok(qpJs.includes('moveBinding({ fromKey: from, toKey: to })'), '一键换位必须传递 fromKey/toKey');
  });

  // 5. Clipboard Multi-Image Batch Send
  await test('剪贴板支持多选发图入口、一次发送多张图片 IPC 及向后兼容的分享菜单', () => {
    const barHtml = read('src/clipboardbar.html');
    const barJs = read('src/clipboardbar.js');
    const preload = read('preload.js');
    const winIpc = read('lib/window-ipc.js');
    const mainJs = read('main.js');
    const pkg = JSON.parse(read('package.json'));

    assert.ok(barHtml.includes('id="bar-multi-image"'));
    assert.ok(barHtml.includes('id="bar-send-images"'));
    assert.ok(barHtml.includes('id="bar-share-images"'));
    assert.ok(barJs.includes('sendCheckedImages'));
    assert.ok(barJs.includes('enterMultiImageMode'));
    assert.ok(barJs.includes('shareCheckedImagesToLan'));
    assert.ok(barJs.includes('truncatedCount'));
    assert.ok(preload.includes('clipboard-bar:send-images'));
    assert.ok(winIpc.includes('clipboard-bar:send-images'));
    assert.ok(mainJs.includes("windowIpc.handle('clipboard-bar:send-images'"));
    assert.ok(mainJs.includes('truncatedCount'));
    assert.ok(pkg.scripts['test:serial'].includes('tests/test-five-user-fixes.js'));
  });

  // 6. Main window layout, dev AUMID isolation, and floating island white-edge guard
  await test('主窗口顶栏不塌陷、开发态 AUMID 隔离与浮引岛无白边防护均已生效', () => {
    const stylesCss = read('src/styles.css');
    const workbenchCss = read('src/workbench-surface.css');
    const sidebarJs = read('src/sidebar.js');
    const islandCss = read('src/island.css');
    const mainJs = read('main.js');
    const installerNsh = read('build/installer.nsh');
    const panelNativeSrc = read('lib/panel-native.js');

    assert.ok(stylesCss.includes('.visually-hidden'), 'styles.css 必须定义 .visually-hidden 防止隐藏计数露出');
    assert.ok(sidebarJs.includes("root.classList.remove('sidebar-collapsed')"), '无侧边栏主窗口必须清除残留 sidebar-collapsed');
    assert.ok(/\.liquid-ui\.workbench\s+\.titlebar\s+\.win-tabs\s*\{[^}]*flex-direction\s*:\s*row/.test(workbenchCss), '顶栏导航必须保持横向排列');
    assert.ok(workbenchCss.includes(':not(.win-btn-primary)'), '顶栏主按钮不得被全局 36px 按钮规则撑大');

    assert.ok(mainJs.includes("app && app.isPackaged ? 'com.suira.desktop' : 'com.suira.desktop.dev'"), '开发态必须隔离 AUMID，防止抢占正式版任务栏图标');
    assert.ok(installerNsh.includes('SHChangeNotify'), '安装包需刷新 Windows Shell 图标缓存');

    assert.ok(/\.island\[data-mode="sleep"\]\s+\.island-beacon\s*\{[^}]*opacity\s*:\s*0/.test(islandCss), '休眠态浮引岛不得显示常亮顶边光条');
    assert.ok(panelNativeSrc.includes('disableWindowBorder('), 'panel-native 必须提供 DWM 去边框能力');
    assert.ok(panelNativeSrc.includes('isWindowMoveSizeActive(') && panelNativeSrc.includes('foregroundRect('), 'panel-native 必须提供窗口拖拽侦测');
    assert.ok(mainJs.includes('roundedCorners: false') && mainJs.includes('disableWindowBorder(') && mainJs.includes('shouldArmReceiver('), '浮引岛主进程必须禁用 DWM 圆角边框并拦截非文件拖拽');
  });

  // 7. Header proportion, library filter visibility/card rhythm, and settings symmetry/scrollbar
  await test('主窗口顶栏比例、素材库筛选文字与等高卡片、设置页居中对称与极细滚动条均已锁定', () => {
    const wbCss = read('src/workbench-surface.css');
    const mistCss = read('src/workspace-mist.css');
    const motionCss = read('src/ui-motion.css');
    const primCss = read('src/ui-primitives.css');
    const appJs = read('src/app.js');

    assert.ok(wbCss.includes('grid-template-rows:52px minmax(0,1fr)'), '主工作台顶栏应为 52px 舒适比例');
    assert.ok(wbCss.includes('.win-tabs .win-tab.is-active::after { display:none; }'), '顶栏激活胶囊不得残留旧侧栏竖条');
    assert.ok(wbCss.includes('.filter-chips') && wbCss.includes('--selection-ink:var(--ink)'), '素材库筛选条必须声明 --selection-ink:var(--ink) 防止“全部”文字变白不可见');
    assert.ok(motionCss.includes(':not(.shared-hover):not(.shared-selection)'), '共享悬停层不得将 .shared-selection 抬升到按钮文字之上');

    assert.ok(appJs.includes('extractLibraryLinkHost') && appJs.includes('extractLibraryLinkMonogram') && appJs.includes('extractLibraryFileExt') && appJs.includes('lib-card-meta') && appJs.includes('is-short-snippet') && appJs.includes('is-auto-excerpt'), '素材库卡片应按内容类型呈现实体物件（站点徽标、扩展名图标、短码令牌与纸质摘录）');
    assert.ok(mistCss.includes('#page-library .library-card') && mistCss.includes('.lib-site-badge') && mistCss.includes('.lib-file-doc') && mistCss.includes('-webkit-line-clamp: 5'), '素材库卡片需保持统一高度、分类型质感与长文截断');
    assert.ok(wbCss.includes('html.settings-window .main-scroll') && wbCss.includes('scrollbar-gutter:auto'), '设置窗须复位 scrollbar-gutter 防止整体偏左');
    assert.ok(primCss.includes('scrollbar-width: auto;') && primCss.includes('*::-webkit-scrollbar-button'), '滚动条须避免 Chromium 回退原生粗灰箭头滚动条');
  });

  // 8. Tactile physical micro-interactions (scene zipper, inline progress pill, token ink bloom, multi-image gather)
  await test('物理微动效（任务卡片聚焦、工作现场拉链、内嵌进度胶囊、短码墨水涟漪与多图堆叠聚合）均已接线', () => {
    const motionJs = read('src/ui-motion.js');
    const motionCss = read('src/ui-motion.css');
    const indexHtml = read('src/index.html');
    const shelfCss = read('src/shelf.css');
    const mistCss = read('src/workspace-mist.css');
    const appJs = read('src/app.js');
    const barJs = read('src/clipboardbar.js');
    const barCss = read('src/clipboardbar.css');

    assert.ok(motionJs.includes('function morphProgressButton(') && motionJs.includes('morphProgressButton,'), 'ui-motion.js 需暴露 morphProgressButton 内嵌进度胶囊控制器');
    assert.ok(motionCss.includes('.is-morph-progress') && motionCss.includes('.is-morph-done'), 'ui-motion.css 需定义内嵌进度胶囊与落定微弹样式');
    assert.ok(indexHtml.includes('id="scene-zipper"') && shelfCss.includes('suira-zip-shut') && shelfCss.includes('suira-zip-open'), '任务详情工作现场需具备物理拉链封口/展开动效');
    assert.ok(shelfCss.includes('.task-card:hover') && shelfCss.includes('button:focus-visible') && shelfCss.includes('prefers-reduced-motion'), '任务卡片需具备悬停、键盘聚焦和减少动态效果支持');
    assert.ok(appJs.includes('playSceneZipper(') && appJs.includes('morphProgressButton'), 'app.js 需把现场封存、展开、导出与复制接入物理微动效');
    assert.ok(mistCss.includes('.is-tactile-copied') && mistCss.includes('clip-path: circle(135%'), '素材库短码卡需具备圆形墨水涟漪复制反馈');
    assert.ok(barJs.includes('playGatherCheckedCards(') && barCss.includes('suira-card-gather'), '剪贴板多图发送需具备堆叠聚合与按钮内嵌打包进度动效');
  });

  // 9. QuickPanel custom keycap polish, external drag-and-drop binding, and conflict auto-move plan
  await test('随手面板自定义键下标常显、站点徽章、外部拖放即绑定与冲突批量换位方案均已生效', async () => {
    const { keyLayout } = require('../lib/keybindings');
    const { parseInternetShortcutUrl, classifyDroppedTarget } = require('../lib/panel-bindings');
    const { diagnoseShortcutConflicts } = require('../lib/shortcut-conflicts');

    const layout = keyLayout(() => true, {
      '1': { type: 'url', target: 'https://www.douyin.com/', name: 'douyin.com' },
      '2': { type: 'app', target: 'C:\\WeChat\\WeChat.exe', name: '微信' }
    });
    const k1 = layout.keys.find((k) => k.key === '1');
    const k2 = layout.keys.find((k) => k.key === '2');
    assert.equal(k1.state, 'custom');
    assert.equal(k1.customType, 'url');
    assert.equal(k1.customTarget, 'https://www.douyin.com/');
    assert.equal(k2.customType, 'app');
    assert.equal(k2.appPath, 'C:\\WeChat\\WeChat.exe');

    assert.equal(parseInternetShortcutUrl('[InternetShortcut]\r\nURL=https://x.com/home\r\n'), 'https://x.com/home');
    assert.equal(parseInternetShortcutUrl('URL=javascript:alert(1)'), '');

    const droppedFolder = classifyDroppedTarget({ filePath: 'D:\\Projects\\Suira', isDirectory: true });
    assert.deepEqual(droppedFolder, { type: 'folder', target: 'D:\\Projects\\Suira', name: 'Suira' });
    const droppedShortcutApp = classifyDroppedTarget({
      filePath: 'C:\\Users\\demo\\Desktop\\微信.lnk',
      resolvedTarget: 'C:\\Program Files\\Tencent\\WeChat\\WeChat.exe',
      isDirectory: false
    });
    assert.deepEqual(droppedShortcutApp, { type: 'app', target: 'C:\\Program Files\\Tencent\\WeChat\\WeChat.exe', name: '微信' });
    const droppedUrl = classifyDroppedTarget({ text: '# comment\nhttps://github.com/openai' });
    assert.deepEqual(droppedUrl, { type: 'url', target: 'https://github.com/openai', name: 'github.com' });
    const droppedFile = classifyDroppedTarget({ filePath: 'D:\\Docs\\plan.pdf', isDirectory: false });
    assert.deepEqual(droppedFile, { type: 'file', target: 'D:\\Docs\\plan.pdf', name: 'plan.pdf' });

    const diag = await diagnoseShortcutConflicts({
      panelKeys: [
        { key: 'G', state: 'bound', label: '长截图', shortcutName: 'longCapture' },
        { key: 'Z', state: 'bound', label: '截图', shortcutName: 'capture' },
        { key: '7', state: 'unbound', label: '' },
        { key: '8', state: 'unbound', label: '' }
      ],
      shortcutBindings: { longCapture: 'Alt+G', capture: 'Alt+Z', clipboardBar: 'Alt+Shift+V' },
      shortcutStatus: {
        longCapture: { ok: false, accelerator: 'Alt+G', error: '占用' },
        capture: { ok: false, accelerator: 'Alt+Z', error: '占用' },
        clipboardBar: { ok: false, accelerator: 'Alt+Shift+V', error: '占用' }
      },
      globalEnabled: true,
      listProcesses: async () => new Set()
    });
    assert.equal(diag.conflicts.find((c) => c.name === 'longCapture').scope, 'panel');
    assert.equal(diag.conflicts.find((c) => c.name === 'clipboardBar').scope, 'global');
    assert.equal(diag.autoMovePlan.length, 2);
    assert.notEqual(diag.autoMovePlan[0].toKey, diag.autoMovePlan[1].toKey);

    const keycapCss = read('src/keycap-material.css');
    const qpCss = read('src/quickpanel.css');
    const qpHtml = read('src/quickpanel.html');
    const qpJs = read('src/quickpanel.js');
    const preload = read('preload.js');
    const winIpc = read('lib/window-ipc.js');
    const mainJs = read('main.js');

    assert.ok(keycapCss.includes('.key:is(.is-bound,.is-custom) .key-badge'), '自定义键位 .is-custom 必须常显右下角键位下标');
    assert.ok(keycapCss.includes('.is-external-dragging') && keycapCss.includes('.is-ext-drop-over'), '外部拖放必须具备键帽高亮反馈');
    assert.ok(qpCss.includes('.key-url-monogram') && qpCss.includes('border-radius: 22%'), '网页徽章与外部应用圆角样式必须存在');
    assert.ok(qpHtml.includes('id="conflict-move-all"') && qpJs.includes('urlSiteVisual(') && qpJs.includes('setupExternalKeyDrop('), '面板需接入站点徽章、批量换位与外部拖放绑定');
    assert.ok(preload.includes('panel:binding:inspect-drop') && winIpc.includes('panel:binding:inspect-drop') && mainJs.includes("windowIpc.handle('panel:binding:inspect-drop'"), '外部拖放解析 IPC 必须贯通主进程与白名单');
    assert.ok(mainJs.includes('conflictPreview'), 'panelState 须返回 conflictPreview 以便底栏展示完整冲突摘要');
  });

  // 10. Task detail reading stream visual polish (tokens & layer compliant)
  await test('主工作台任务详情流语义标签、按钮触感与行聚焦交互均已打磨到位', () => {
    const shelfCss = read('src/shelf.css');
    assert.ok(shelfCss.includes('#page-shelf .entry-kind.text') && shelfCss.includes('var(--kind-blue-bg)'), '任务详情流文字类型标签须使用语义淡彩令牌');
    assert.ok(shelfCss.includes('#page-shelf .entry-kind.image') && shelfCss.includes('#page-shelf .entry-kind.link') && shelfCss.includes('#page-shelf .entry-kind.files'), '任务详情流四类内容标签须全部覆盖');
    assert.ok(shelfCss.includes('#page-shelf .shelf-row:not(:hover, :focus-visible, :has(:focus-visible))') && shelfCss.includes('#page-shelf .entry-thumb-btn:hover img'), '任务详情操作随悬停和键盘焦点显示，缩略图保留微缩放');
  });

  // 11. Isolated local preview mode & dev hot reload
  await test('独立预览启动器（隔离数据目录、热刷新分类与防抢正式版热键）均已就绪', () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { classifyAssetChange, buildCssSwapScript } = require('../lib/dev-hot-reload');
    const { preparePreviewProfile, buildPreviewArgs } = require('../tools/preview-start');

    assert.deepEqual(classifyAssetChange('quickpanel.css'), { kind: 'css', file: 'quickpanel.css', relPath: 'quickpanel.css' });
    assert.deepEqual(classifyAssetChange('sub\\shelf.js'), { kind: 'reload', file: 'shelf.js', relPath: 'sub/shelf.js' });
    assert.equal(classifyAssetChange('.hidden.css'), null);
    assert.equal(classifyAssetChange('__fx_tmp.css'), null);
    assert.equal(classifyAssetChange('notes.txt'), null);
    assert.ok(buildCssSwapScript('quickpanel.css', 123).includes('quickpanel.css') && buildCssSwapScript('quickpanel.css', 123).includes('?_hr='));

    const parsed = buildPreviewArgs(['--panel', '--sync', '--with-hotkeys']);
    assert.equal(parsed.sync, true);
    assert.equal(parsed.fresh, false);
    assert.deepEqual(parsed.passThrough, ['--panel', '--with-hotkeys']);

    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-preview-test-'));
    try {
      const prodDir = path.join(tmpBase, 'prod');
      const legacyProdDir = path.join(tmpBase, 'legacy');
      const previewDir = path.join(tmpBase, 'preview');
      fs.mkdirSync(prodDir, { recursive: true });
      fs.mkdirSync(legacyProdDir, { recursive: true });
      fs.writeFileSync(path.join(prodDir, 'suira-data.json'), '{"v":1}');
      fs.writeFileSync(path.join(prodDir, 'suira-data.key'), 'prod-key');
      fs.writeFileSync(path.join(legacyProdDir, 'suira.db'), 'prod-db-v1');

      const first = preparePreviewProfile({ previewDir, prodDir, legacyProdDir });
      assert.deepEqual(first.copied, ['suira-data.json', 'suira-data.key', 'suira.db']);
      assert.equal(fs.readFileSync(path.join(previewDir, 'suira-data.json'), 'utf8'), '{"v":1}');
      assert.equal(fs.readFileSync(path.join(previewDir, 'suira.db'), 'utf8'), 'prod-db-v1');

      // Modifying preview does not affect prod; subsequent launch without --sync keeps preview edits
      fs.writeFileSync(path.join(previewDir, 'suira-data.json'), '{"v":2}');
      const second = preparePreviewProfile({ previewDir, prodDir, legacyProdDir });
      assert.deepEqual(second.copied, []);
      assert.equal(fs.readFileSync(path.join(previewDir, 'suira-data.json'), 'utf8'), '{"v":2}');
      assert.equal(fs.readFileSync(path.join(prodDir, 'suira-data.json'), 'utf8'), '{"v":1}');

      // --sync refreshes preview from prod; --fresh wipes preview clean
      const synced = preparePreviewProfile({ previewDir, prodDir, legacyProdDir, sync: true });
      assert.ok(synced.copied.includes('suira-data.json') && synced.copied.includes('suira.db'));
      assert.equal(fs.readFileSync(path.join(previewDir, 'suira-data.json'), 'utf8'), '{"v":1}');

      const fresh = preparePreviewProfile({ previewDir, prodDir, legacyProdDir, fresh: true });
      assert.equal(fresh.fresh, true);
      assert.equal(fs.existsSync(path.join(previewDir, 'suira-data.json')), false);

      // Real WAL-mode SQLite database: uncommitted-to-main WAL frames must appear in the preview snapshot
      const { DatabaseSync } = require('node:sqlite');
      const walProdDir = path.join(tmpBase, 'wal-prod');
      const walPreviewDir = path.join(tmpBase, 'wal-preview');
      fs.mkdirSync(walProdDir, { recursive: true });
      const liveDbPath = path.join(walProdDir, 'suira.db');
      const writer = new DatabaseSync(liveDbPath);
      try {
        writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE kv_config(key TEXT PRIMARY KEY, value_json TEXT); INSERT INTO kv_config VALUES ('settings', '{\"theme\":\"wal-live\"}');");
        assert.equal(fs.existsSync(`${liveDbPath}-wal`), true, 'test setup must keep writes in WAL');
        const walSync = preparePreviewProfile({ previewDir: walPreviewDir, prodDir: walProdDir, sync: true });
        assert.ok(walSync.copied.includes('suira.db'));
        assert.equal(fs.existsSync(path.join(walPreviewDir, 'suira.db-wal')), false);
        const snapDb = new DatabaseSync(path.join(walPreviewDir, 'suira.db'));
        try {
          const row = snapDb.prepare("SELECT value_json FROM kv_config WHERE key = 'settings'").get();
          assert.equal(row.value_json, '{"theme":"wal-live"}');
        } finally {
          snapDb.close();
        }
      } finally {
        writer.close();
      }
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }

    const mainJs = read('main.js');
    const pkg = JSON.parse(read('package.json'));
    assert.ok(mainJs.includes('IS_PREVIEW_MODE') && mainJs.includes('startDevHotReload') && mainJs.includes('devHotReloader?.close()'));
    assert.equal(pkg.scripts.preview, 'node tools/preview-start.js');
    assert.equal(pkg.scripts['preview:panel'], 'node tools/preview-start.js --panel');
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'preview.cmd')));
  });

  // 12. Overview surfaces real task metadata and keeps the latest meaningful subtitle.
  await test('任务总览提供直接操作、卡片与列表视图、两行摘要和智能最新内容', () => {
    const vm = require('node:vm');
    const shelfCss = read('src/shelf.css');
    const appJs = read('src/app.js');
    assert.ok(shelfCss.includes('-webkit-line-clamp: 2;'));
    assert.ok(shelfCss.includes('[data-layout="list"] .task-meta'));
    assert.ok(appJs.includes('card.append(btn, rename, check)'));
    assert.ok(appJs.includes('taskStateLabel(task)'));
    const startIdx = appJs.indexOf('function hostFromUrl(');
    const endIdx = appJs.indexOf('function buildJewelInner(');
    assert.ok(startIdx > 0 && endIdx > startIdx);
    const sandbox = {
      URL,
      relativeTime: () => '11/27',
      taskItemView: (it) => it
    };
    vm.runInNewContext(appJs.slice(startIdx, endIdx), sandbox);
    const { taskSummarySubtitle } = sandbox;

    // 1) Empty saved scene must NOT show robotic "已保存空现场" when meaningful item exists
    assert.equal(taskSummarySubtitle({
      updatedAt: 1000,
      snapshot: { capturedAt: 1000, summary: '已保存空现场（无钉图/文档/链接）' },
      items: [
        { kind: 'image', title: '较早截图', createdAt: 100 },
        { kind: 'image', title: '竞品首页首屏截图', createdAt: 200 }
      ]
    }), '最新：竞品首页首屏截图');

    // 2) Non-empty valid scene summary stays primary with relative time
    assert.equal(taskSummarySubtitle({
      updatedAt: 1000,
      snapshot: { capturedAt: 1000, summary: '3 钉图 · 2 链接' },
      items: [{ kind: 'text', title: '备忘', text: '内容', createdAt: 200 }]
    }), '3 钉图 · 2 链接 · 11/27');

    // 3) Generic auto-generated screenshot titles fall back to clean count + time
    assert.equal(taskSummarySubtitle({
      updatedAt: 1000,
      items: [
        { kind: 'image', title: '截图 22:15', createdAt: 100 },
        { kind: 'image', title: '屏幕截图 22:16', createdAt: 200 }
      ]
    }), '2 图 · 11/27');

    // 4) Text note without custom title uses first line; link uses clean hostname
    assert.equal(taskSummarySubtitle({
      updatedAt: 1000,
      items: [{ kind: 'text', title: '文字', text: 'Alt + C 连续截图\n第二行', createdAt: 200 }]
    }), '最新：Alt + C 连续截图');
    assert.equal(taskSummarySubtitle({
      updatedAt: 1000,
      items: [{ kind: 'link', title: 'https://github.com/huihui200739/suira-desktop', text: 'https://github.com/huihui200739/suira-desktop', createdAt: 200 }]
    }), '最新：github.com');

    // 5) Empty task (even with empty scene) stays "空任务 · 日期"
    assert.equal(taskSummarySubtitle({
      updatedAt: 1000,
      snapshot: { capturedAt: 1000, summary: '已保存空现场（无钉图/文档/链接）' },
      items: []
    }), '空任务 · 11/27');
  });

  // 13. Library L1+L2+L3 refinements: image dimension caption, date grouping, and toolbar clear placement
  await test('素材库 L1 图片尺寸底栏、L2 按日期分组头与 L3 清理按钮移至筛选栏最右均已生效', () => {
    const vm = require('node:vm');
    const appJs = read('src/app.js');
    const indexHtml = read('src/index.html');
    const stylesCss = read('src/styles.css');
    const mistCss = read('src/workspace-mist.css');

    // L3: #library-clear moved out of #page-library .page-actions into #page-library .toolbar after #library-filters
    const libPageMatch = indexHtml.match(/<section class="page" id="page-library"[\s\S]*?<\/section>/);
    assert.ok(libPageMatch, '应存在 #page-library 页面');
    const libHtml = libPageMatch[0];
    const headMatch = libHtml.match(/<div class="page-head">[\s\S]*?<\/div>\s*<div class="toolbar">/);
    const toolbarMatch = libHtml.match(/<div class="toolbar">[\s\S]*?<\/div>\s*<div class="library-grid"/);
    assert.ok(headMatch && !headMatch[0].includes('id="library-clear"'), 'L3: #library-clear 不得再紧挨主按钮放在 .page-head');
    assert.ok(toolbarMatch && toolbarMatch[0].includes('id="library-filters"') && toolbarMatch[0].includes('id="library-clear"'), 'L3: #library-clear 应位于 .toolbar 内');
    assert.ok(toolbarMatch[0].indexOf('id="library-filters"') < toolbarMatch[0].indexOf('id="library-clear"'), 'L3: #library-clear 应排在 #library-filters 右侧');
    assert.ok(mistCss.includes('html.workbench #page-library .toolbar') && mistCss.includes('justify-content: flex-start') && mistCss.includes('html.workbench #page-library .toolbar .filter-chips { margin-left: auto; }'), 'L3: 工具栏应保持左对齐并把筛选条与清理按钮自然推到右侧');
    assert.ok(stylesCss.includes('.lib-date-group') && stylesCss.includes('grid-column: 1 / -1'), 'L2: 分组头应横跨整个素材库网格');
    assert.ok(!appJs.includes('cardDetails: true'), 'L1: 首次刷新素材库无需等待原图尺寸探测');
    assert.ok(appJs.includes('item.thumbnail ? `<img class="shelf-thumb"') && appJs.includes('meta?.width'), 'library cards use thumbnails while dimensions remain sourced from original metadata');
    assert.ok(appJs.includes('IntersectionObserver') && appJs.includes('library-load-more'), 'library hydrates thumbnails only as cards approach the viewport and mounts cards in bounded pages');
    assert.ok(appJs.includes('requestIdleCallback(hydrateSecondarySettings') && appJs.includes('refreshShortcuts().catch(() => {})'), 'settings secondary metadata and shortcut probing hydrate after first paint / on demand');

    // Extract & execute pure L1/L2 helpers from src/app.js
    const startIdx = appJs.indexOf('const LIBRARY_GENERIC_IMAGE_TITLES =');
    const endIdx = appJs.indexOf('function createLibraryCard(', startIdx);
    assert.ok(startIdx > 0 && endIdx > startIdx, '应在 src/app.js 中找到 L1/L2 纯函数片段');
    const sandbox = {};
    vm.runInNewContext(appJs.slice(startIdx, endIdx), sandbox);
    const { formatLibraryImageCaption, libraryDateBucket } = sandbox;

    // L1: Generic image titles -> original dimensions; missing dims -> blank (+ natural fallback only if filePath exists); custom title -> preserved
    const caption = (item) => ({ ...formatLibraryImageCaption(item) });
    assert.deepEqual(caption({ kind: 'image', title: '剪贴板图片', meta: { width: 1440, height: 900 } }), {
      text: '1440×900',
      isMeta: true,
      needsNaturalFallback: false
    });
    assert.deepEqual(caption({ kind: 'image', title: '屏幕截图', meta: { width: 1920, height: 1080 } }), {
      text: '1920×1080',
      isMeta: true,
      needsNaturalFallback: false
    });
    assert.deepEqual(caption({ kind: 'image', title: '剪贴板图片', filePath: 'C:\\a.png', meta: {} }), {
      text: '',
      isMeta: true,
      needsNaturalFallback: false
    });
    assert.deepEqual(caption({ kind: 'image', title: '剪贴板图片', thumbnail: 'data:image/png;base64,xx', meta: {} }), {
      text: '',
      isMeta: true,
      needsNaturalFallback: false
    });
    assert.deepEqual(caption({ kind: 'image', title: '首页设计稿.png', meta: { width: 1200, height: 800 } }), {
      text: '首页设计稿.png',
      isMeta: false,
      needsNaturalFallback: false
    });

    // L2: Date bucketing (today / specific dates) using local midnight boundaries
    const now = new Date(2026, 11, 16, 15, 30, 0).getTime();
    assert.equal(libraryDateBucket(new Date(2026, 11, 16, 0, 1, 0).getTime(), now), '今天');
    assert.equal(libraryDateBucket(new Date(2026, 11, 15, 23, 59, 0).getTime(), now), '2026年12月15日');
    assert.equal(libraryDateBucket(new Date(2026, 11, 15, 0, 0, 0).getTime(), now), '2026年12月15日');
    assert.equal(libraryDateBucket(new Date(2026, 11, 14, 23, 59, 59).getTime(), now), '2026年12月14日');
    assert.equal(libraryDateBucket(0, now), '日期未知');
  });

  console.log(`\nPASS test-five-user-fixes (${passed} tests)`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
