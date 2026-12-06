'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { autoCleanShelfText, autoCleanShelfItem } = require('../lib/actions');

const ROOT = path.join(__dirname, '..');

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

console.log('\n== 五项核心体验修复专项验证 ==');

test('1. 任务匣文本入匣自动整理：合并断行、去除中文多余空格、保留句末换行', () => {
  const raw = '分享个  Antigravity 的小技巧。\n就是很多人不喜欢Antigravity的交互方式，一干就是2、3个小时\n一点信息不输出。\n\n“干活时边做边说：有发现或者连\n着干了四五步时再说一句。”   ';
  const cleaned = autoCleanShelfText(raw);
  assert.ok(!cleaned.includes('2、3个小时\n一点信息不输出'), '未结束句子的断行应自动合并');
  assert.ok(cleaned.includes('2、3个小时一点信息不输出。'), '断行合并后文本连贯');
  assert.ok(cleaned.includes('分享个 Antigravity 的小技巧。\n就是很多人'), '句末标点后的自然换行应保留，并折叠多余空格');
  assert.ok(cleaned.includes('或者连着干了四五步时再说一句。”'), '跨行拆字应合并');
  assert.ok(!cleaned.includes('  '), '多余连续空格应清理');
});

test('1b. autoCleanShelfItem 自动更新文本条目并跳过非文本条目', () => {
  let updated = null;
  const fakeStore = {
    items: {
      t1: { id: 't1', kind: 'text', title: '旧标题', text: '第一行  多余空格\n接上文', meta: {} },
      img1: { id: 'img1', kind: 'image', title: '截图', text: '' }
    },
    getItem(id) { return this.items[id] || null; },
    updateItem(id, patch) { updated = { id, ...patch }; Object.assign(this.items[id], patch); return this.items[id]; }
  };
  autoCleanShelfItem(fakeStore, 't1');
  assert.ok(updated && updated.id === 't1', '文本条目进入任务匣时应自动整理');
  assert.equal(updated.text, '第一行多余空格接上文');
  assert.equal(updated.meta.autoCleaned, true);

  updated = null;
  autoCleanShelfItem(fakeStore, 'img1');
  assert.equal(updated, null, '图片条目不应触发文本自动整理');
});

test('1c. 任务匣渲染层已移除手动「整理文字」按钮并折叠历史重复整理灰框', () => {
  const appJs = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');
  assert.ok(!appJs.includes('data-recipe="clean-text"'), '任务匣卡片不应再出现单独的整理文字按钮');
  assert.ok(appJs.includes('useCleanBody'), '存在历史整理派生版本时应直接展示整理正文避免重复');
});

test('2. 工作现场快捷恢复已接入托盘菜单、随手面板上下文栏与搜索', () => {
  const mainJs = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const qpJs = fs.readFileSync(path.join(ROOT, 'src', 'quickpanel.js'), 'utf8');
  assert.ok(mainJs.includes('function listRecentTaskScenes(') && mainJs.includes('refreshTrayMenu()'));
  assert.ok(mainJs.includes('action: `task-restore:${task.id}`'));
  assert.ok(qpJs.includes('data-restore-scene=') && qpJs.includes("action.startsWith('task-restore:')"));
});

test('3. Windows 窗口图标优先使用多尺寸 icon.ico 并显式 setIcon', () => {
  const mainJs = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.ok(mainJs.includes('function appWindowIcon()') && mainJs.includes("assetPath('icon.ico')"));
  assert.ok(mainJs.includes('mainWindow.setIcon(appWindowIcon())'));
  assert.ok(fs.existsSync(path.join(ROOT, 'assets', 'icon.ico')), 'assets/icon.ico 必须存在');
});

test('4. 截图覆盖层确保覆盖任务栏，且框选/调整/标注拖拽时隐藏编辑栏', () => {
  const mainJs = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const overlayJs = fs.readFileSync(path.join(ROOT, 'src', 'overlay.js'), 'utf8');
  const overlayCss = fs.readFileSync(path.join(ROOT, 'src', 'overlay.css'), 'utf8');
  assert.ok(mainJs.includes("setAlwaysOnTop(true, 'screen-saver', 1)") && mainJs.includes('applyOverlayBounds('));
  assert.ok(overlayJs.includes("state.drawing?.type === 'move'") && overlayJs.includes("setRootClass('is-annotating-drag', true)"));
  assert.ok(overlayCss.includes('#capture-root.is-annotating-drag .tool-dock'));
});

test('5. 剪贴板图片预览采用无白框纯净原图模式并按原图比例自适应窗口', () => {
  const mainJs = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'src', 'clipboard-preview.css'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'src', 'clipboard-preview.js'), 'utf8');
  assert.ok(mainJs.includes('function computeClipboardPreviewBounds(') && mainJs.includes('syncClipboardPreviewBounds('));
  assert.ok(css.includes('.preview-shell.is-pure-image') && css.includes('background: transparent;'));
  assert.ok(js.includes("classList.add('is-pure-image')"));
});

console.log(`\n共通过 ${passed} 项验证。`);
