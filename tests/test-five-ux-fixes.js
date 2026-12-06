'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { autoCleanShelfText, autoCleanShelfItem, resolveShelfItemView } = require('../lib/actions');
const { registerTaskIpc } = require('../lib/task-ipc');

const ROOT = path.join(__dirname, '..');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

async function main() {
console.log('\n== 五项核心体验修复与 GPT 审查回归验证 ==');

await test('1. 任务匣文本自动整理：合并断行、去除多余空格、保留句末换行与 ZWJ 组合 emoji', () => {
  const family = '👨\u200d👩\u200d👧\u200d👦';
  const raw = `分享个  Antigravity 的小技巧 ${family}。\n就是很多人不喜欢Antigravity的交互方式，一干就是2、3个小时\n一点信息不输出。\n\n“干活时边做边说：有发现或者连\n着干了四五步时再说一句。”   `;
  const cleaned = autoCleanShelfText(raw);
  assert.ok(cleaned.includes(family), 'ZWJ 组合 emoji 不得被拆散');
  assert.ok(!cleaned.includes('2、3个小时\n一点信息不输出'), '未结束句子的断行应自动合并');
  assert.ok(cleaned.includes('2、3个小时一点信息不输出。'), '断行合并后文本连贯');
  assert.ok(cleaned.includes(`分享个 Antigravity 的小技巧 ${family}。\n就是很多人`), '句末标点后的自然换行应保留');
  assert.ok(cleaned.includes('或者连着干了四五步时再说一句。”'), '跨行拆字应合并');
  assert.ok(!cleaned.includes('  '), '多余连续空格应清理');
});

await test('1b. autoCleanShelfItem 非破坏性写入 meta.shelfText，不改写内容库原文和原标题', () => {
  const originalText = '第一行  多余空格\n接上文';
  const originalTitle = '原始内容标题';
  let updatePatch = null;
  const fakeStore = {
    items: {
      t1: { id: 't1', kind: 'text', title: originalTitle, text: originalText, meta: {} },
      img1: { id: 'img1', kind: 'image', title: '截图', text: '' }
    },
    getItem(id) { return this.items[id] || null; },
    updateItem(id, patch) {
      updatePatch = patch;
      Object.assign(this.items[id], patch);
      return this.items[id];
    }
  };
  autoCleanShelfItem(fakeStore, 't1');
  assert.ok(updatePatch && !('text' in updatePatch) && !('title' in updatePatch), '不得改写原始 text 或 title');
  assert.equal(fakeStore.items.t1.text, originalText, '内容库原文保持原样');
  assert.equal(fakeStore.items.t1.title, originalTitle, '内容库原标题保持原样');
  assert.equal(fakeStore.items.t1.meta.shelfText, '第一行多余空格接上文');
  assert.equal(fakeStore.items.t1.meta.autoCleaned, true);

  updatePatch = null;
  autoCleanShelfItem(fakeStore, 'img1');
  assert.equal(updatePatch, null, '图片条目不应触发文本自动整理');
});

await test('1c. tasks:add-item 在 taskId 无效时不整理也不落盘，且 copy-text/export 与卡片视图一致', async () => {
  let saved = 0;
  let copied = '';
  const handlers = new Map();
  const store = {
    data: {
      items: [
        { id: 'raw1', kind: 'text', title: '原始1', text: '原始断行\n未整理', meta: {} },
        { id: 'clean1', kind: 'text', title: '整理后1', text: '整理后的历史派生文本', parentIds: ['raw1'], meta: { derivedBy: 'text.clean' } },
        { id: 'img1', kind: 'image', title: '截图1', text: '', filePath: 'C:\\a.png', meta: {} },
        { id: 'ocr1', kind: 'text', title: '识别文字', text: '图片里的OCR文字', parentIds: ['img1'], source: { type: 'ocr' }, meta: {} }
      ],
      tasks: [
        { id: 'task1', title: '测试任务', itemIds: ['raw1', 'img1'] }
      ]
    },
    getTask(id) { return this.data.tasks.find((t) => t.id === id) || null; },
    getItem(id) { return this.data.items.find((i) => i.id === id) || null; },
    updateItem(id, patch) { const it = this.getItem(id); Object.assign(it, patch); return it; },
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
    chooseExportPath: async () => ({ canceled: true }),
    documentsPath: () => '.',
    taskSnapshot: null
  });

  const badRes = await handlers.get('tasks:add-item')(null, { taskId: 'missing-task', itemId: 'raw1' });
  assert.equal(badRes.ok, false, '无效 taskId 必须返回 ok:false');
  assert.equal(saved, 0, '失败路径不得落盘');
  assert.equal(store.getItem('raw1').meta.shelfText, undefined, '失败路径不得修改 item.meta');

  const viewText = resolveShelfItemView(store.getItem('raw1'), store.data.items);
  assert.equal(viewText.text, '整理后的历史派生文本');
  const copyRes = await handlers.get('tasks:copy-text')(null, 'task1');
  assert.equal(copyRes.ok, true);
  assert.ok(copied.includes('整理后的历史派生文本'), '任务级复制应优先使用历史整理派生文本');
  assert.ok(copied.includes('图片里的OCR文字'), '任务级复制应包含图片 OCR 派生文字');
});

await test('1d. 任务匣渲染层移除手动整理按钮，使用 output.copy-shelf 复制非破坏性整理稿', () => {
  const appJs = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');
  assert.ok(!appJs.includes('data-recipe="clean-text"'), '任务匣卡片不应再出现单独的整理文字按钮');
  assert.ok(appJs.includes("output.copy-shelf"), '任务匣卡片复制应走 output.copy-shelf');
});

await test('2. 工作现场快捷恢复已接入托盘菜单、随手面板上下文栏与搜索', () => {
  const mainJs = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const qpJs = fs.readFileSync(path.join(ROOT, 'src', 'quickpanel.js'), 'utf8');
  assert.ok(mainJs.includes('function listRecentTaskScenes(') && mainJs.includes('refreshTrayMenu()'));
  assert.ok(mainJs.includes('action: `task-restore:${task.id}`'));
  assert.ok(qpJs.includes('data-restore-scene=') && qpJs.includes("action.startsWith('task-restore:')"));
});

await test('3. Windows 窗口边界统一注入多尺寸 icon.ico 并覆盖钉图等全部非 skipTaskbar 窗口', () => {
  const mainJs = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const winIpcJs = fs.readFileSync(path.join(ROOT, 'lib', 'window-ipc.js'), 'utf8');
  assert.ok(mainJs.includes('defaultIcon: () => appWindowIcon()'), 'windowIpc 应统一接收默认图标');
  assert.ok(winIpcJs.includes('defaultIcon') && winIpcJs.includes('win.setIcon(resolvedIcon)'), 'window-ipc 应为全部非 skipTaskbar 窗口注入 icon 并 setIcon');
  assert.ok(fs.existsSync(path.join(ROOT, 'assets', 'icon.ico')), 'assets/icon.ico 必须存在');
});

await test('4. 截图覆盖层确保覆盖任务栏，且框选/调整/标注拖拽时隐藏编辑栏', () => {
  const mainJs = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const overlayJs = fs.readFileSync(path.join(ROOT, 'src', 'overlay.js'), 'utf8');
  const overlayCss = fs.readFileSync(path.join(ROOT, 'src', 'overlay.css'), 'utf8');
  assert.ok(mainJs.includes("setAlwaysOnTop(true, 'screen-saver', 1)") && mainJs.includes('applyOverlayBounds('));
  assert.ok(overlayJs.includes("state.drawing?.type === 'move'") && overlayJs.includes("setRootClass('is-annotating-drag', true)"));
  assert.ok(overlayCss.includes('#capture-root.is-annotating-drag .tool-dock'));
});

await test('5. 剪贴板图片预览采用无白框纯净原图模式且为小图保留足够胶囊空间避免裁切', () => {
  const mainJs = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'src', 'clipboard-preview.css'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'src', 'clipboard-preview.js'), 'utf8');
  assert.ok(mainJs.includes('Math.max(380,') && mainJs.includes('Math.max(168,'), '小图预览最小窗口尺寸应足够容纳操作胶囊');
  assert.ok(css.includes('.preview-shell.is-pure-image') && css.includes('max-width: calc(100% - 16px)'));
  assert.ok(js.includes("classList.add('is-pure-image')"));
});

console.log(`\n共通过 ${passed} 项验证。`);
}

main().catch((err) => { console.error(err); process.exit(1); });
