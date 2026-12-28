'use strict';

/**
 * Unit & contract tests for the flagship top-tier wave:
 * - CSS @layer cascade architecture
 * - lib/clipboard-image-cache.js (bounded reader & byte-capped LRU cache)
 * - lib/alt-peek-controller.js (dual Alt tap/hold state machine)
 * - src/components/live-text-layer.js (pixel sampling, marker-aligned translation, auto-fit)
 * - src/components/pin-ruler-diff.js (4-way edge scanner, 2-point measure, pixel diff engine)
 * - src/components/action-toast.js (countdown formatting & pause/resume timer)
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createByteBoundedCache, readFileBounded, createClipboardImageLoader } = require('../lib/clipboard-image-cache');
const { createAltPeekController } = require('../lib/alt-peek-controller');
const LiveText = require('../src/components/live-text-layer');
const PinRuler = require('../src/components/pin-ruler-diff');
const ActionToast = require('../src/components/action-toast');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  FAIL  ${name} -> ${error.message}`);
  }
}

function makeSolidRgba(w, h, r, g, b, a = 255) {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = a;
  }
  return buf;
}

function fillRectRgba(buf, w, h, rx, ry, rw, rh, r, g, b, a = 255) {
  for (let y = Math.max(0, ry); y < Math.min(h, ry + rh); y += 1) {
    for (let x = Math.max(0, rx); x < Math.min(w, rx + rw); x += 1) {
      const i = (y * w + x) * 4;
      buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = a;
    }
  }
}

(async () => {
  console.log('\n== 1. CSS @layer 架构收口 ==');
  await test('theme.css 顶部声明统一 7 层顺序并包裹 tokens 层', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'theme.css'), 'utf8');
    assert.ok(css.startsWith('@layer tokens, reset, layout, surfaces, components, motion, overrides;'));
    assert.ok(css.includes('@layer tokens {'));
  });
  await test('主工作台与组件样式表全部归入对应 @layer', () => {
    const expected = {
      'src/styles.css': '@layer layout {',
      'src/quickpanel.css': '@layer layout {',
      'src/liquid-glass.css': '@layer surfaces {',
      'src/workbench-surface.css': '@layer surfaces {',
      'src/stage-tools.css': '@layer components {',
      'src/panel-context.css': '@layer components {',
      'src/action-toast.css': '@layer components {',
      'src/ui-motion.css': '@layer motion {',
      'src/workspace-mist.css': '@layer overrides {'
    };
    for (const [rel, marker] of Object.entries(expected)) {
      const text = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
      assert.ok(text.includes(marker), `${rel} missing ${marker}`);
    }
  });

  console.log('\n== 2. 受限图片读取与字节有界缓存 ==');
  await test('createByteBoundedCache 同时执行条数与字节上限并按 LRU 淘汰', () => {
    const cache = createByteBoundedCache(3, 100);
    cache.set('a', 'A', 40);
    cache.set('b', 'B', 40);
    assert.equal(cache.get('a'), 'A'); // refresh 'a', so 'b' is now oldest
    cache.set('c', 'C', 40); // total 120 > 100 -> evicts 'b'
    assert.equal(cache.get('b'), undefined);
    assert.equal(cache.get('a'), 'A');
    assert.equal(cache.get('c'), 'C');
    assert.equal(cache.bytes, 80);
    cache.set('huge', 'H', 200); // > maxBytes -> never inserted
    assert.equal(cache.get('huge'), undefined);
  });
  await test('readFileBounded 拒绝超限文件且不截断合法文件', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-bound-'));
    try {
      const okFile = path.join(tmpDir, 'ok.png');
      const bigFile = path.join(tmpDir, 'big.png');
      fs.writeFileSync(okFile, Buffer.alloc(1024, 7));
      fs.writeFileSync(bigFile, Buffer.alloc(4096, 9));
      const res = await readFileBounded(okFile, 2048);
      assert.equal(res.buffer.length, 1024);
      await assert.rejects(() => readFileBounded(bigFile, 2048, '超限'), /超限/);
      const loader = createClipboardImageLoader({ nativeImage: { createFromBuffer: () => ({ isEmpty: () => false, getSize: () => ({ width: 2, height: 2 }) }) } });
      const dataUrl = await loader.readImagePreviewDataUrl(okFile);
      assert.ok(dataUrl.startsWith('data:image/png;base64,'));
      assert.equal(loader.previewCache.size, 1);
      const hash = buffer => require('node:crypto').createHash('sha1').update(buffer).digest('hex');
      const item = { filePath:okFile, meta:{hash:'unknown', width:2, height:2} };
      assert.equal(await loader.readStoredPng(item, hash), null);
      const { PNG } = require('pngjs');
      const png = PNG.sync.write(new PNG({ width:2, height:2 }));
      fs.writeFileSync(okFile, png);
      assert.equal(await loader.readStoredPng(item, hash), null);
      item.meta.hash = hash(png);
      assert.deepStrictEqual(await loader.readStoredPng(item, hash), png);
      assert.equal(loader.nativeCache.size, 0);
      item.meta.width = 3;
      assert.equal(await loader.readStoredPng(item, hash), null);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  console.log('\n== 3. Alt 点按 / 长按双模式状态机 ==');
  await test('短点按纯净 Alt 切换打开与关闭；组合键污染 UP TAINT 不触发', () => {
    let clock = 1000;
    let visible = false;
    const events = [];
    const ctrl = createAltPeekController({
      holdDelayMs: 320,
      tapMaxMs: 300,
      now: () => clock,
      setTimer: (fn) => ({ fn }),
      clearTimer: () => {},
      isPanelVisible: () => visible,
      showPanel: (opts) => { visible = true; events.push(['show', opts.focus]); },
      hidePanel: () => { visible = false; events.push(['hide']); },
      sendPeek: (v) => events.push(['peek', v])
    });
    // Clean short tap opens with focus
    ctrl.onDown();
    clock += 120;
    assert.equal(ctrl.onUp({ tainted: false }), 'tap-show');
    assert.deepEqual(events, [['show', true]]);
    // Clean short tap while visible closes
    ctrl.onDown();
    clock += 100;
    assert.equal(ctrl.onUp({ tainted: false }), 'tap-hide');
    assert.deepEqual(events, [['show', true], ['hide']]);
    // Tainted Alt+E / Alt+Click must NOT toggle
    ctrl.onDown();
    clock += 90;
    assert.equal(ctrl.onUp({ tainted: true }), 'ignored');
    assert.equal(visible, false);
  });
  await test('长按 Alt 进入非聚焦预览，松手立刻收起且不卡死状态', async () => {
    let clock = 1000;
    let visible = false;
    let scheduled = null;
    const events = [];
    const ctrl = createAltPeekController({
      holdDelayMs: 320,
      tapMaxMs: 300,
      now: () => clock,
      setTimer: (fn) => { scheduled = fn; return 1; },
      clearTimer: () => { scheduled = null; },
      isPanelVisible: () => visible,
      showPanel: async (opts) => { visible = true; events.push(['show', opts.focus]); },
      hidePanel: () => { visible = false; events.push(['hide']); },
      sendPeek: (v) => events.push(['peek', v])
    });
    ctrl.onDown();
    assert.ok(typeof scheduled === 'function');
    clock += 350;
    await scheduled();
    assert.equal(ctrl.isPeekOpen, true);
    assert.deepEqual(events, [['show', false], ['peek', true]]);
    assert.equal(ctrl.onUp({ tainted: false }), 'dismiss-peek');
    assert.equal(ctrl.isPeekOpen, false);
    assert.equal(visible, false);
    assert.deepEqual(events, [['show', false], ['peek', true], ['peek', false], ['hide']]);
  });

  console.log('\n== 4. 原地实况文本 & 原地覆盖翻译引擎 ==');
  await test('sampleBoxColors 准确提取浅底与深底中位背景色并选择高对比度字色', () => {
    const lightBuf = makeSolidRgba(100, 60, 244, 246, 250);
    // Put a dark text stroke inside the box; perimeter remains light
    fillRectRgba(lightBuf, 100, 60, 20, 20, 60, 16, 20, 20, 20);
    const lightSample = LiveText.sampleBoxColors(lightBuf, 100, 60, { x: 0.2, y: 0.33, w: 0.6, h: 0.27 });
    assert.equal(lightSample.isDark, false);
    assert.deepEqual(lightSample.bg, [244, 246, 250]);
    assert.ok(lightSample.ink[0] < 40);

    const darkBuf = makeSolidRgba(100, 60, 24, 28, 36);
    fillRectRgba(darkBuf, 100, 60, 20, 20, 60, 16, 245, 245, 245);
    const darkSample = LiveText.sampleBoxColors(darkBuf, 100, 60, { x: 0.2, y: 0.33, w: 0.6, h: 0.27 });
    assert.equal(darkSample.isDark, true);
    assert.deepEqual(darkSample.bg, [24, 28, 36]);
    assert.ok(darkSample.ink[0] > 230);
  });
  await test('packTranslationLines / unpackTranslationLines 精确对齐多行译文不错位且不误拆正文 [2]', () => {
    const boxes = [{ text: 'Settings' }, { text: 'Privacy [2] & Security' }, { text: 'Save Changes' }];
    const packed = LiveText.packTranslationLines(boxes);
    assert.ok(packed.includes('⟪§1⟫ Settings') && packed.includes('⟪§3⟫ Save Changes'));
    const translated = '⟪§1⟫ 设置\n⟪§2⟫ 隐私 [2] 与\n安全中心\n⟪§3⟫ 保存更改';
    const unpacked = LiveText.unpackTranslationLines(translated, boxes);
    assert.deepEqual([...unpacked], ['设置', '隐私 [2] 与 安全中心', '保存更改']);
    assert.equal(unpacked.aligned, true);
    assert.equal(unpacked.missingCount, 0);

    // Partial marker response: ONLY marker 3 returned -> must map to slot 2, NEVER slot 0!
    const mixed = LiveText.unpackTranslationLines('⟪§1⟫ 设置 « § ２ » 隐私 《§3》 保存', boxes);
    assert.deepEqual([...mixed], ['设置', '隐私', '保存']);
    assert.ok(mixed.aligned);
    const preserved = [{text:'《§1》 示例'}];
    const packedExample = LiveText.packTranslationLines(preserved);
    assert.deepEqual([...LiveText.unpackTranslationLines(packedExample,preserved)], ['《§1》 示例']);

    const partial = LiveText.unpackTranslationLines('⟪§3⟫ 仅保存', boxes);
    assert.deepEqual([...partial], ['Settings', 'Privacy [2] & Security', '仅保存']);
    assert.equal(partial.aligned, false);
    assert.equal(partial.missingCount, 2);

    // Blank line (middle AND leading) without markers preserves index alignment instead of shifting lines
    const withBlank = LiveText.unpackTranslationLines('设置\n\n保存更改', boxes);
    assert.deepEqual([...withBlank], ['设置', 'Privacy [2] & Security', '保存更改']);
    assert.equal(withBlank.aligned, false);
    assert.equal(withBlank.missingCount, 1);

    const withLeadingBlank = LiveText.unpackTranslationLines('\n译文二\n译文三', boxes);
    assert.deepEqual([...withLeadingBlank], ['Settings', '译文二', '译文三']);
    assert.equal(withLeadingBlank.aligned, false);
    assert.equal(withLeadingBlank.missingCount, 1);

    const translateLib = require('../lib/translate');
    const parsedOpenAi = translateLib.parseResponse('openai', {
      choices: [{ message: { content: '\n译文二\n译文三' } }]
    }, { preserveLines: true });
    assert.equal(parsedOpenAi.ok, true);
    assert.equal(parsedOpenAi.rawText, '\n译文二\n译文三');

    // Short RGBA buffer / NaN coords never produce NaN CSS colors
    const safeColor = LiveText.sampleBoxColors(new Uint8ClampedArray(4), 10, 10, { x: 0.1, y: 0.1, w: 0.5, h: 0.2 });
    assert.ok(!safeColor.bgCss.includes('NaN') && !safeColor.inkCss.includes('NaN'));
  });
  await test('fitTextLines 与 computeTranslatedPatchLayout 在画布顶边也不裁出边界', () => {
    const fitted = LiveText.fitTextLines('这是一段需要自动适配原图框大小的译文内容', 90, 44);
    assert.ok(fitted.fontSize >= 9 && fitted.fontSize <= 32);
    assert.ok(fitted.lines.length >= 2);
    const layout = LiveText.computeTranslatedPatchLayout(
      { x: 0.01, y: 0.0, w: 0.2, h: 0.05, translated: '这是一段位于图片最顶边的非常长的多行中文翻译内容，不能向上溢出画布边界' },
      { x: 0, y: 0, w: 300, h: 120 },
      { padding: 3 }
    );
    assert.ok(layout.patchX >= 0 && layout.patchX + layout.patchW <= 300);
    assert.ok(layout.patchY >= 0 && layout.patchY + layout.patchH <= 120);
  });

  await test('截图译文按单词换行，紧邻行和独立列互不覆盖', () => {
    const boxes = [0.15,0.35,0.55].map(y=>({x:.1,y,w:.4,h:.14,translated:'Quick notes redesign with filters and search'}));
    boxes.push({...boxes[0], x:.7, y:.2, w:.25});
    const result = LiveText.translatedLayouts(boxes, {x:0,y:0,w:600,h:140});
    assert.ok(result[0].patchY+result[0].patchH <= result[1].patchY);
    assert.ok(result[1].patchY+result[1].patchH <= result[2].patchY);
    assert.ok(result[3].patchH >= 19);
    assert.ok(result[0].lines[0].endsWith('redesign') || boxes[0].translated.startsWith(result[0].lines[0]+' '));
  });

  console.log('\n== 5. 钉图像素标尺 & 叠图找茬引擎 ==');
  await test('scanFourWayEdges 测距准确，支持透明边缘、一维图并拒绝短缓冲', () => {
    const buf = makeSolidRgba(120, 80, 250, 250, 250);
    // Draw a crisp dark card border from x=20..99, y=15..64
    fillRectRgba(buf, 120, 80, 20, 15, 80, 50, 30, 35, 45);
    // Inner white area x=24..95 (w=72), y=19..60 (h=42)
    fillRectRgba(buf, 120, 80, 24, 19, 72, 42, 250, 250, 250);
    const edges = PinRuler.scanFourWayEdges(buf, 120, 80, 50, 35);
    assert.equal(edges.left, 24);
    assert.equal(edges.right, 95);
    assert.equal(edges.top, 19);
    assert.equal(edges.bottom, 60);
    assert.equal(edges.spanW, 72);
    assert.equal(edges.spanH, 42);
    assert.equal(edges.distLeft, 26);
    assert.equal(edges.distTop, 16);

    // Pure alpha edge (same RGB, alpha 255 -> 0) on a 1D horizontal image (10x1)
    const row = makeSolidRgba(10, 1, 200, 200, 200, 255);
    fillRectRgba(row, 10, 1, 0, 0, 2, 1, 200, 200, 200, 0);
    fillRectRgba(row, 10, 1, 8, 0, 2, 1, 200, 200, 200, 0);
    const e1d = PinRuler.scanFourWayEdges(row, 10, 1, 5, 0);
    assert.ok(e1d);
    assert.equal(e1d.left, 2);
    assert.equal(e1d.right, 7);
    assert.equal(e1d.spanW, 6);
    assert.equal(PinRuler.scanFourWayEdges(new Uint8ClampedArray(4), 10, 10, 1, 1), null);
  });
  await test('measureTwoPoints 与 computePixelDiff 精确计算并集差异、容差区分与越界校验', () => {
    const m = PinRuler.measureTwoPoints({ x: 10, y: 20 }, { x: 40, y: 60 });
    assert.deepEqual(m, { dx: 30, dy: 40, width: 30, height: 40, distance: 50 });

    const a = makeSolidRgba(20, 20, 100, 120, 140);
    const b = makeSolidRgba(20, 20, 100, 120, 140);
    const same = PinRuler.computePixelDiff(a, 20, 20, b, 20, 20);
    assert.equal(same.exactMatch, true);
    assert.equal(same.withinTolerance, true);
    assert.equal(same.diffPixels, 0);

    // Within tolerance (delta=6 <= 54) -> withinTolerance true, exactMatch FALSE!
    const slight = makeSolidRgba(20, 20, 102, 122, 142);
    const tolRes = PinRuler.computePixelDiff(a, 20, 20, slight, 20, 20);
    assert.equal(tolRes.exactMatch, false);
    assert.equal(tolRes.withinTolerance, true);
    assert.equal(tolRes.diffPixels, 0);

    // 3x1 vs 1x3 with identical (0,0) -> valid union = 5 pixels, 4 mismatched (NOT 8/9!)
    const h3 = makeSolidRgba(3, 1, 50, 60, 70);
    const v3 = makeSolidRgba(1, 3, 50, 60, 70);
    const cross = PinRuler.computePixelDiff(h3, 3, 1, v3, 1, 3);
    assert.equal(cross.totalPixels, 5);
    assert.equal(cross.diffPixels, 4);
    assert.equal(cross.exactMatch, false);

    // Change a 10x4 block = 40 / 400 = 10%
    fillRectRgba(b, 20, 20, 5, 5, 10, 4, 240, 20, 20);
    const diff = PinRuler.computePixelDiff(a, 20, 20, b, 20, 20);
    assert.equal(diff.exactMatch, false);
    assert.equal(diff.withinTolerance, false);
    assert.equal(diff.diffPixels, 40);
    assert.equal(diff.diffPercent, 10);
  });

  console.log('\n== 6. 可交互灵动反馈条计时器、主进程校验与契约测试 ==');
  await test('ActionToast 倒计时文案与悬停暂停/恢复计时器行为正确', async () => {
    assert.equal(ActionToast.formatCountdownLabel('撤销', 29400), '撤销 30s');
    assert.equal(ActionToast.formatCountdownLabel('撤销', 400), '撤销 1s');
    let expired = false;
    const t = ActionToast.createToastTimer({ durationMs: 900, onExpire: () => { expired = true; } });
    t.start();
    await new Promise(r => setTimeout(r, 80));
    t.pause();
    assert.equal(t.paused, true);
    const leftWhilePaused = t.remaining;
    await new Promise(r => setTimeout(r, 120));
    assert.equal(t.remaining, leftWhilePaused);
    assert.equal(expired, false);
    t.cancel();
  });
  await test('桌面 Toast 主进程强校验动作白名单、有效期与悬停暂停', async () => {
    const { createToastWindowController } = require('../lib/toast-window');
    const handlers = {};
    const listeners = {};
    const sent = [];
    const shapes = [];
    const executed = [];
    const dragged = [];
    let hidden = 0;
    const fakeWin = {
      isDestroyed: () => false,
      isVisible: () => false,
      showInactive: () => {},
      hide: () => { hidden += 1; },
      destroy: () => {},
      setAlwaysOnTop: () => {},
      setMenuBarVisibility: () => {},
      setBounds: () => {},
      setShape: (shape) => shapes.push(shape),
      on: () => {},
      loadFile: () => Promise.resolve(),
      webContents: { send: (ch, data) => sent.push([ch, data]) }
    };
    const ctrl = createToastWindowController({
      windowIpc: {
        create: () => fakeWin,
        handle: (ch, fn) => { handlers[ch] = fn; },
        on: (ch, fn) => { listeners[ch] = fn; }
      },
      screen: {
        getCursorScreenPoint: () => ({ x: 100, y: 100 }),
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 720 } })
      },
      onAction: async (actionId, ctx) => { executed.push([actionId, ctx]); return { ok: true }; },
      startDrag: (sender, context) => dragged.push([sender, context])
    });
    ctrl.registerIpc();
    const shown = await ctrl.show({
      preview: { src: 'data:image/png;base64,example', width: 40, height: 800 },
      durationMs: 1200,
      actions: [{ id: 'pin', label: '贴图', primary: true }],
      context: { itemId: 'item-1' }
    });
    assert.equal(shown.ok, true);
    assert.deepEqual(sent.at(-1)[1].preview, {
      src: 'data:image/png;base64,example', width: 8, height: 160, compact: true, inset: 22, toolbarHeight: 46
    });
    const imageBounds = { x: 218, y: 46, width: 52, height: 204 };
    if (process.platform === 'win32') assert.deepEqual(shapes.at(-1), [imageBounds]);
    // Disallowed action must be rejected without consuming the toast token
    const bad = await handlers['toast:action']({}, { id: shown.id, actionId: 'ocr' });
    assert.equal(bad.ok, false);
    assert.equal(executed.length, 0);
    // Hover pause keeps token alive, valid action succeeds and consumes token
    listeners['toast:hover']({}, { id: shown.id, hovering: true });
    if (process.platform === 'win32') assert.deepEqual(shapes.at(-1), [
      imageBounds, { x: 0, y: 0, width: 270, height: 68 }
    ]);
    listeners['toast:drag']({ sender: {} }, { id: shown.id });
    listeners['toast:drag']({ sender: fakeWin.webContents }, { id: 'old-id' });
    assert.equal(dragged.length, 0);
    listeners['toast:drag']({ sender: fakeWin.webContents }, { id: shown.id });
    assert.deepEqual(dragged, [[fakeWin.webContents, { itemId: 'item-1' }]]);
    const ok = await handlers['toast:action']({}, { id: shown.id, actionId: 'pin' });
    assert.equal(ok.ok, true);
    assert.deepEqual(executed, [['pin', { itemId: 'item-1' }]]);
    // Replay of consumed token fails as stale
    const replay = await handlers['toast:action']({}, { id: shown.id, actionId: 'pin' });
    assert.equal(replay.ok, false);
    assert.equal(replay.stale, true);
    assert.deepEqual(sent.at(-1), ['toast:show', { id: shown.id, exiting: true }]);
    assert.equal(hidden, 0);

    // A new card replaces the previous exit animation without being hidden by its timer.
    const longShown = await ctrl.show({
      preview: { src: 'data:image/png;base64,long', width: 680, height: 3800, isLong: true, frames: 8 },
      durationMs: 1200,
      actions: [{ id: 'pin' }, { id: 'save' }, { id: 'edit' }],
      context: { itemId: 'item-long' }
    });
    assert.equal(longShown.ok, true);
    assert.deepEqual(sent.at(-1)[1].preview, {
      src: 'data:image/png;base64,long',
      width: 244,
      height: 188,
      compact: false,
      inset: 22,
      toolbarHeight: 0,
      isLong: true,
      origWidth: 680,
      origHeight: 3800,
      frames: 8
    });
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(hidden, 0);
    const tallShown = await ctrl.show({
      preview: { src: 'data:image/png;base64,tall', width: 480, height: 1400 },
      durationMs: 1200,
      actions: [{ id: 'pin' }],
      context: { itemId: 'item-tall' }
    });
    assert.equal(tallShown.ok, true);
    assert.equal(sent.at(-1)[1].preview.isLong, true);
    assert.equal(sent.at(-1)[1].preview.compact, false);
    assert.equal(sent.at(-1)[1].preview.width, 244);
    assert.equal(sent.at(-1)[1].preview.height, 188);
    ctrl.hide();
    assert.deepEqual(sent.at(-1), ['toast:show', { id: tallShown.id, exiting: true }]);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(hidden, 1);

    // Expiry & hover-resume branches (with simulated clock)
    const realNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;
    try {
      const t2 = await ctrl.show({
        title: '超时校验',
        durationMs: 1200,
        actions: [{ id: 'pin', label: '贴图' }],
        context: { itemId: 'item-2' }
      });
      // Advance 600ms, hover pause, advance 5000ms -> still valid while paused (within 60s hard limit)
      fakeNow += 600;
      listeners['toast:hover']({}, { id: t2.id, hovering: true });
      fakeNow += 5000;
      // Resume with 600ms left, then advance 700ms without renderer dismiss -> expired!
      listeners['toast:hover']({}, { id: t2.id, hovering: false });
      fakeNow += 700;
      const expiredRes = await handlers['toast:action']({}, { id: t2.id, actionId: 'pin' });
      assert.equal(expiredRes.ok, false);
      assert.equal(expiredRes.expired, true);

      // Hard-expiry cap even while hovered
      const t3 = await ctrl.show({
        title: '硬期限校验',
        durationMs: 1200,
        actions: [{ id: 'pin', label: '贴图' }],
        context: { itemId: 'item-3' }
      });
      listeners['toast:hover']({}, { id: t3.id, hovering: true });
      fakeNow += 61000;
      const hardRes = await handlers['toast:action']({}, { id: t3.id, actionId: 'pin' });
      assert.equal(hardRes.ok, false);
      assert.equal(hardRes.expired, true);
    } finally {
      Date.now = realNow;
    }
    ctrl.dispose();
  });
  await test('覆盖层实况文本 redactBoxes 参数契约、ui-motion @layer reset 与键盘模式零位移合成事件保护', () => {
    const overlaySrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'overlay.js'), 'utf8');
    const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
    const motionCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui-motion.css'), 'utf8');
    const motionJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui-motion.js'), 'utf8');
    assert.ok(preloadSrc.includes("redactBoxes: (dataUrl) => ipcRenderer.invoke('ocr:redact-boxes', { dataUrl })"));
    assert.ok(!overlaySrc.includes('redactBoxes({ dataUrl })'), 'overlay.js must pass raw dataUrl, not double-wrapped object');
    assert.ok(overlaySrc.includes('window.suira.ocr.redactBoxes(dataUrl)'));
    const resetStart = motionCss.indexOf('@layer reset {');
    const motionStart = motionCss.indexOf('@layer motion {');
    const genericRule = motionCss.indexOf(':where(button:not(.key), input[type="checkbox"])');
    assert.ok(resetStart >= 0 && motionStart > resetStart && genericRule > resetStart && genericRule < motionStart);
    assert.ok(motionJs.includes('isZeroDisplacementSynthetic'));
    assert.ok(motionJs.includes('event.clientX === 0 && event.clientY === 0'));
    assert.ok(motionJs.includes('Math.abs(event.clientX - pointer.x) < 1 && Math.abs(event.clientY - pointer.y) < 1'));
    assert.ok(/pointerdown'[\s\S]{0,120}pointer\s*=\s*\{\s*x:\s*event\.clientX,\s*y:\s*event\.clientY\s*\}/.test(motionJs));
    const pinSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'pin.js'), 'utf8');
    assert.ok(pinSrc.includes('if (!headDims) {'), 'pin drop must fail closed when image header dimensions cannot be parsed');

    // Behavioral regression: BMP BITMAPCOREHEADER (12-byte, 16-bit dims) vs BITMAPINFOHEADER (40-byte, 32-bit dims) & unknown header
    const bmpCore = new Uint8Array(26);
    bmpCore[0] = 0x42; bmpCore[1] = 0x4d;
    const coreView = new DataView(bmpCore.buffer);
    coreView.setUint32(14, 12, true); // BITMAPCOREHEADER
    coreView.setUint16(18, 1, true);  // width = 1
    coreView.setUint16(20, 1, true);  // height = 1
    coreView.setUint16(22, 1, true);  // planes = 1
    coreView.setUint16(24, 24, true); // bpp = 24
    assert.deepEqual(PinRuler.parseImageHeaderDims(bmpCore), { w: 1, h: 1 });

    const bmpInfo = new Uint8Array(26);
    bmpInfo[0] = 0x42; bmpInfo[1] = 0x4d;
    const infoView = new DataView(bmpInfo.buffer);
    infoView.setUint32(14, 40, true);  // BITMAPINFOHEADER
    infoView.setInt32(18, 320, true);
    infoView.setInt32(22, -240, true); // top-down negative height
    assert.deepEqual(PinRuler.parseImageHeaderDims(bmpInfo), { w: 320, h: 240 });

    assert.equal(PinRuler.parseImageHeaderDims(new Uint8Array(32)), null);
  });

  console.log('\n== 7. 顶级消费级体验九项打磨回归 ==');
  await test('SuiraSmartCard 精准识别多语言语法高亮、URL 域名徽章与文件卡片', () => {
    const SmartCard = require('../src/components/smart-card');
    const jsonLang = SmartCard.detectCodeLanguage('{"name": "suira", "version": 2}');
    assert.equal(jsonLang?.lang, 'JSON');
    const jsTokens = SmartCard.tokenizeCode('const x = 42; // hi\nreturn "ok";', 'JS');
    assert.ok(jsTokens.some(t => t.type === 'kw' && t.value === 'const'));
    assert.ok(jsTokens.some(t => t.type === 'num' && t.value === '42'));
    assert.ok(jsTokens.some(t => t.type === 'com' && t.value.includes('// hi')));
    assert.ok(jsTokens.some(t => t.type === 'str' && t.value === '"ok"'));

    const urlCard = SmartCard.parseUrlCard('https://docs.github.com/en/actions?utm_source=test');
    assert.equal(urlCard?.domain, 'docs.github.com');
    assert.equal(urlCard?.monogram, 'GI');
    assert.ok(urlCard?.pathSummary.startsWith('/en/actions'));

    const fileCard = SmartCard.describeItem({ kind: 'files', filePath: 'C:\\Users\\demo\\Projects\\spec.pdf', meta: { size: 1536 * 1024 } });
    assert.equal(fileCard?.type, 'file');
    assert.equal(fileCard?.badge, 'PDF');
    assert.equal(fileCard?.category, '文档');
    assert.equal(fileCard?.sizeLabel, '1.5 MB');
    assert.equal(fileCard?.parentDir, 'demo/Projects');
  });

  await test('SuiraCommandDrawer 模糊排序、安全高亮与多级子菜单钻取/返回', () => {
    const Drawer = require('../src/components/command-drawer');
    const items = [
      { id: 'tr', title: '翻译最近内容', keywords: 'fanyi translate', children: [{ id: 'en', title: '翻译为 English' }, { id: 'ja', title: '翻译为 日本語' }] },
      { id: 'cap', title: '区域截图', keywords: 'screenshot' }
    ];
    const filtered = Drawer.filterItems(items, 'fanyi');
    assert.equal(filtered[0]?.id, 'tr');
    const picked = [];
    const inst = Drawer.createDrawer({ items, onSelect: (c) => picked.push(c.id) });
    assert.equal(inst.depth, 0);
    // Enter on parent drills down to depth 1
    inst.handleKey({ key: 'Enter', preventDefault() {} });
    assert.equal(inst.depth, 1);
    // ArrowDown -> select Japanese -> Enter
    inst.handleKey({ key: 'ArrowDown', preventDefault() {} });
    inst.handleKey({ key: 'Enter', preventDefault() {} });
    assert.deepEqual(picked, ['ja']);
    // Backspace on empty query steps back to depth 0
    inst.handleKey({ key: 'Backspace', preventDefault() {} });
    assert.equal(inst.depth, 0);
  });

  await test('SuiraStudioCamera 弹簧缓动光标、自动缩放与裁剪帧切片精确', () => {
    const StudioCam = require('../src/components/studio-camera');
    const cam = StudioCam.createStudioCamera({ zoomFactor: 1.8, holdMs: 1200 });
    cam.onMove(0.2, 0.3, 100);
    cam.onClick(0.75, 0.25, 200, { autoZoom: true });
    let snap;
    for (let i = 0; i < 30; i += 1) {
      snap = cam.step(0.016, 200 + i * 16, { autoZoom: true });
    }
    assert.ok(snap.zoom > 1.45 && snap.zoom <= 1.9, `expected zoomed camera, got ${snap.zoom}`);
    const crop = cam.computeCrop(1920, 1080);
    assert.ok(crop.sx >= 0 && crop.sy >= 0 && crop.sx + crop.sw <= 1920.01 && crop.sy + crop.sh <= 1080.01);
    // After dwell expires, zooms smoothly back toward 1.0
    for (let i = 0; i < 60; i += 1) {
      snap = cam.step(0.02, 2000 + i * 20, { autoZoom: true });
    }
    assert.ok(snap.zoom < 1.08, `expected pull-back near 1.0, got ${snap.zoom}`);

    // Changing the paint rate must not change the zoom curve or move the click.
    const curves = [10,20,30,60].map(fps => {
      const c = StudioCam.createStudioCamera();
      c.onClick(.88,.17,0);
      for(let i=1;i<=fps/2;i++) {
        c.step(1/fps,i*1000/fps);
        const {sx,sy,sw,sh}=c.computeCrop(1920,1080);
        assert.ok(Math.abs((.88*1920-sx)/sw-.88)<1e-6);
        assert.ok(Math.abs((.17*1080-sy)/sh-.17)<1e-6);
      }
      return c.computeCrop(1920,1080).zoom;
    });
    assert.ok(Math.max(...curves)-Math.min(...curves)<1e-6);

    const range = StudioCam.normalizeTrimRange(10, 2.5, 6.5);
    assert.deepEqual(range, { start: 2.5, end: 6.5, span: 4 });
    const fakeFrames = Array.from({ length: 100 }, (_, i) => `f${i}`);
    const sliced = StudioCam.sliceGifFramesForTrim(fakeFrames, 10, 2.0, 5.0);
    assert.equal(sliced.length, 30);
    assert.equal(sliced[0], 'f20');
    assert.equal(sliced[sliced.length - 1], 'f49');
  });

  await test('SuiraVoiceWave 声学频段映射、噪声门限抑制与弹簧起伏响应', () => {
    const VoiceWave = require('../src/components/voice-wave');
    const eng = VoiceWave.createVoiceWaveEngine({ barCount: 17, noiseFloor: 0.05 });
    const silent = new Uint8Array(128);
    const rest = eng.step(silent, 0.002, 0.016);
    assert.equal(rest.length, 17);
    assert.ok(rest.every(v => v >= 0.12 && v <= 0.18));

    const voiced = new Uint8Array(128);
    for (let i = 2; i < 24; i += 1) voiced[i] = 210;
    let active;
    for (let k = 0; k < 12; k += 1) active = eng.step(voiced, 0.55, 0.016);
    assert.ok(active[8] > 0.55 && active[8] > active[0], 'center vocal bars should peak higher than outer edges');
  });

  await test('应用杂项过滤、空键位暗纹、积木流拖拽与三套画风校准契约', () => {
    const appIndex = require('../lib/app-index');
    assert.equal(appIndex.isNoiseShortcut('Python 3.12 Manuals (64-bit)'), true);
    assert.equal(appIndex.isNoiseShortcut('卸载 微信'), true);
    assert.equal(appIndex.isNoiseShortcut('用户手册'), true);
    assert.equal(appIndex.isNoiseShortcut('Visual Studio Code'), false);

    const keycapCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'keycap-material.css'), 'utf8');
    assert.ok(!keycapCss.includes('.panel .key .key-face { position: relative; }'), 'key-face must keep absolute bevel positioning');
    assert.ok(keycapCss.includes('.is-alt-reveal') && keycapCss.includes('border:1px solid var(--line)'));
    const stageJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'stage-tools.js'), 'utf8');
    assert.ok(stageJs.includes('row.draggable') && stageJs.includes('recipe-connector') && stageJs.includes('is-drop-active'));
    const voiceCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'voice-input.css'), 'utf8');
    assert.ok(voiceCss.includes('.voice-capsule') && voiceCss.includes('.is-fading-out'));
    assert.ok(voiceCss.includes('.dictation[data-phase="transcribing"] .voice-capsule-ring'), 'capsule spin must only run in transcribing phase');
  });

  await test('用户实测体验修复回归：任务匣无大框、悬浮板原版亮色、剪贴板队列/失焦/预览、主窗防闪烁、录屏内置、浮引岛升级与框图多框圆点', () => {
    const shelfCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'shelf.css'), 'utf8');
    const shelfRowRule = shelfCss.match(/#page-shelf \.shelf-row\s*\{[^}]*\}/)?.[0] || '';
    assert.ok(shelfRowRule.includes('border: 0;') && shelfRowRule.includes('border-bottom: 1px solid'));
    const qpCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'quickpanel.css'), 'utf8');
    assert.ok(qpCss.includes('@layer overrides {') && qpCss.includes('--selection-fill:var(--panel-seg-active)'));
    const qpHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'quickpanel.html'), 'utf8');
    assert.ok(qpHtml.includes('<span>工具箱</span>'));
    const kb = require('../lib/keybindings');
    assert.ok(kb.PANEL_ACTIONS.recorder && kb.PANEL_ACTIONS.recorder.implemented);
    assert.ok(kb.TOOLBOX_TOOLS.some(t => t.id === 'recorder'));
    const mainJs = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    assert.ok(mainJs.includes('mainWindow.__wasMaximized') && mainJs.includes('mainWindow.__requestedShow'));
    assert.ok(mainJs.includes('island:start-drag-all') && mainJs.includes('island:pick-files') && mainJs.includes('island:set-pinned'));
    assert.ok(mainJs.includes('islandPickingFiles') && mainJs.includes('const blurSession = clipboardPreviewSession;'));
    const overlayJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'overlay.js'), 'utf8');
    assert.ok(overlayJs.includes('findAnyAnnotationHandle') && overlayJs.includes("themePaint('accent-deep')"));
    assert.ok(overlayJs.includes('handleOffset:') && overlayJs.includes('if (!state.drawing.moved && dist < 2) return;'));
    const barJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'clipboardbar.js'), 'utf8');
    assert.ok(!barJs.includes('renderCards('), 'clipboardbar.js must call render(), not undefined renderCards()');
    assert.ok(barJs.includes('prevStack && nextStack'));
    const barHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'clipboardbar.html'), 'utf8');
    assert.ok(barHtml.includes('id="bar-stack-clear"'));
    const prevCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'clipboard-preview.css'), 'utf8');
    assert.ok(prevCss.includes('width: 100%; height: 100%; min-width: 0; min-height: 0;'));

    // Behavioral check: OverlayTools 28px midpoint handles & multi-box hit testing
    const OverlayTools = require('../src/overlay-annotations');
    const smallRect = { id: 'r1', type: 'rect', x: 10, y: 10, w: 32, h: 32 };
    const handles = OverlayTools.annotationHandles(smallRect);
    assert.equal(handles.length, 8, '32x32 rect must expose all 4 corners + 4 mid-edge handles');
    assert.equal(OverlayTools.hitTestAnnotationHandle(smallRect, { x: 26, y: 10 }, 9)?.id, 'n');
    const twoBoxes = [
      { id: 'b1', type: 'rect', x: 20, y: 20, w: 80, h: 60 },
      { id: 'b2', type: 'rect', x: 200, y: 20, w: 80, h: 60 }
    ];
    assert.equal(OverlayTools.hitTestAnnotations(twoBoxes, { x: 20, y: 50 }, 10)?.id, 'b1');
    assert.equal(OverlayTools.hitTestAnnotations(twoBoxes, { x: 280, y: 50 }, 10)?.id, 'b2');

    // Behavioral check: PasteStack enqueue, pop, stale prune, and clear
    const { PasteStack } = require('../src/smart-paste');
    const stack = new PasteStack(10);
    stack.toggle({ id: 'a' });
    stack.toggle({ id: 'b' });
    assert.equal(stack.size, 2);
    assert.equal(stack.peek().id, 'a');
    stack.remove('a');
    assert.equal(stack.peek().id, 'b');
    stack.clear();
    assert.equal(stack.size, 0);
  });

  await test('R1/R2 专项回归：色值 RGB/HSL、URL 净化、线性复杂度语言检测、采样率 FFT 映射与主链路契约', () => {
    const SmartPaste = require('../src/smart-paste');
    globalThis.SuiraSmartPaste = SmartPaste;
    const SmartCard = require('../src/components/smart-card');
    const VoiceWave = require('../src/components/voice-wave');
    const StudioCam = require('../src/components/studio-camera');

    // 1. RGB / HSL color parsing in SmartCard
    const rgbCard = SmartCard.parseColorSwatch('rgb(255, 0, 0)');
    assert.equal(rgbCard?.hex, '#FF0000');
    const hslCard = SmartCard.parseColorSwatch('hsl(120, 100%, 25%)');
    assert.equal(hslCard?.hex, '#008000');

    // 2. URL tracking purification via SuiraSmartPaste.purifyUrl
    const urlCard = SmartCard.parseUrlCard('https://example.com/post?id=42&utm_source=twitter&utm_medium=social');
    assert.equal(urlCard?.cleaned, true);
    assert.equal(urlCard?.actionLabel, '净化链接');
    assert.equal(urlCard?.cleanUrl, 'https://example.com/post?id=42');

    // 3. Adversarial 20,000-char non-CSS text must NOT stall detectCodeLanguage (O(N) bounded)
    const adversarial = 'plain header\n' + 'a'.repeat(20000) + ' no braces here';
    const t0 = performance.now();
    const res = SmartCard.detectCodeLanguage(adversarial);
    const elapsed = performance.now() - t0;
    assert.equal(res, null);
    assert.ok(elapsed < 25, `detectCodeLanguage took ${elapsed.toFixed(1)}ms on 20k input`);

    // 4. VoiceWave sample-rate-aware FFT mapping (48kHz / 256 FFT -> bin 38 is 7125Hz > 3800Hz speech formant ceiling)
    const eng = VoiceWave.createVoiceWaveEngine({ barCount: 17, noiseFloor: 0.05, sampleRate: 48000, fftSize: 256 });
    const highFreqOnly = new Uint8Array(128);
    highFreqOnly[38] = 255;
    let outHigh;
    for (let k = 0; k < 10; k += 1) outHigh = eng.step(highFreqOnly, 0, 0.016, { sampleRate: 48000, fftSize: 256 });
    assert.ok(outHigh.every(v => v <= 0.15), `7125Hz bin should not drive speech bars: max=${Math.max(...outHigh)}`);
    const vocalOnly = new Uint8Array(128);
    vocalOnly[10] = 220; // ~1875 Hz vocal formant
    let outVocal;
    for (let k = 0; k < 12; k += 1) outVocal = eng.step(vocalOnly, 0, 0.016, { sampleRate: 48000, fftSize: 256 });
    assert.ok(Math.max(...outVocal) > 0.35, 'vocal formant bin ~1875Hz must lift bars');

    // 5. All Studio background tokens exist in src/theme.css and styles.css has no undefined --jade-8
    const themeCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'theme.css'), 'utf8');
    const stylesCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'styles.css'), 'utf8');
    assert.ok(!stylesCss.includes('--jade-8'), 'styles.css must not reference undefined --jade-8');
    for (const bg of Object.values(StudioCam.STUDIO_BACKGROUNDS)) {
      if (bg.tokenA) assert.ok(themeCss.includes(`${bg.tokenA}:`), `missing token ${bg.tokenA}`);
      if (bg.tokenB) assert.ok(themeCss.includes(`${bg.tokenB}:`), `missing token ${bg.tokenB}`);
    }

    // 6. Contract checks: index.html loads action-strip.css, clipboardbar calls files.reveal,
    //    quickpanel resets appPage before setMode, workspace forwards Backspace & tracks slashEnd
    const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.html'), 'utf8');
    assert.ok(indexHtml.includes('href="action-strip.css"'));
    assert.ok(indexHtml.includes('data-glass-setting'));
    const barJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'clipboardbar.js'), 'utf8');
    assert.ok(barJs.includes("window.suira.actions.run(item.id, 'files.reveal')"));
    assert.ok(!barJs.includes('state.actionsApi'));
    const qpJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'quickpanel.js'), 'utf8');
    const resetIdx = qpJs.indexOf('state.appPage = 0;', qpJs.indexOf('onPrepare'));
    const setModeIdx = qpJs.indexOf("setMode(nextMode)", qpJs.indexOf('onPrepare'));
    assert.ok(resetIdx > 0 && setModeIdx > resetIdx, 'appPage must reset before setMode in onPrepare');
    const wsJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'workspace.js'), 'utf8');
    assert.ok(wsJs.includes('isSlashCaretValid') && wsJs.includes("'Backspace'"));
    const recJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'recorder.js'), 'utf8');
    assert.ok(recJs.includes('stopReviewLoop()') && recJs.includes('parseReviewRadius') && recJs.includes('stageCanvas'));
  });

  await test('第二轮实测体验修复：6 主题轻盈侧栏、速记双色渐变、最大化缩窗、桌面 Alt 唤起与剪贴板直贴', () => {
    const themeCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'theme.css'), 'utf8');
    const wbCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'workbench-surface.css'), 'utf8');
    const motionCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui-motion.css'), 'utf8');
    const notesCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'notes.css'), 'utf8');
    const mainJs = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    const panelNativeJs = fs.readFileSync(path.join(__dirname, '..', 'lib', 'panel-native.js'), 'utf8');
    const qpJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'quickpanel.js'), 'utf8');
    const barJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'clipboardbar.js'), 'utf8');
    const fgCs = fs.readFileSync(path.join(__dirname, '..', 'assets', 'foreground-host.cs'), 'utf8');

    // 1. All 5 non-mist themes have bespoke light/dark airy rail gradients (no #252a31 black sidebar)
    //    and active nav label uses --selection-ink instead of hardcoding --on-accent on light pills
    assert.ok(!themeCss.includes('--wb-graphite: #252a31;'), 'black sidebar literal must be removed');
    for (const preset of ['ink', 'paper', 'pine', 'midnight', 'wallpaper']) {
      assert.ok(themeCss.includes(`.liquid-ui.workbench[data-theme="${preset}"]`), `missing workbench theme ${preset}`);
    }
    assert.ok(wbCss.includes('var(--wb-rail-bg, var(--wb-graphite))'));
    assert.ok(wbCss.includes('--selection-ink:var(--ink)') && wbCss.includes('--selection-fill:var(--wb-capsule-active-bg)') && wbCss.includes('--selection-edge:var(--wb-capsule-active-edge)'), 'active navigation uses the current capsule fill, edge, and readable ink tokens');
    assert.ok(motionCss.includes('color:var(--selection-ink, var(--on-accent))'));

    // 2. Keep the Air Bloom stationery wash subtle and tied to the current page tone.
    for (let i = 0; i < 6; i++) {
      assert.ok(themeCss.includes('--note-tone-' + i + '-accent:'));
      assert.ok(themeCss.includes('--note-tone-' + i + '-bloom:'));
    }
    assert.ok(themeCss.includes('--writing-muted: var(--paper-muted);'));
    assert.doesNotMatch(notesCss, /--note-page-wash|--note-card-bg/);
    assert.match(notesCss, /\.note-page\s*\{[^}]*background:var\(--note-bloom\),\s*var\(--note-paper\)/);

    // 3. Maximized frameless window edge resize: zero-displacement guard, cleanup on crash/blur, and async save guard
    assert.ok(mainJs.includes('win.exitMaximizeInPlace(drag.bounds)'));
    assert.ok(mainJs.includes('Math.abs(dx) < 2 && Math.abs(dy) < 2'));
    assert.ok(mainJs.includes('clearEdgeResize(win)'));
    assert.ok(mainJs.includes('win.__stateSaveGen'));

    // 4. Desktop Alt tap: seamless tap/hold boundary (even at 361ms before hold timer fires),
    //    scoped AllowSetForegroundWindow(process.pid) + IsHungAppWindow guard (no ASFW_ANY)
    let nowMs = 1000;
    const shown = [];
    const ctrl = createAltPeekController({
      holdDelayMs: 360,
      tapMaxMs: 360,
      now: () => nowMs,
      setTimer: () => 1,
      clearTimer: () => {},
      showPanel: (o) => shown.push(o)
    });
    ctrl.onDown();
    nowMs += 361; // timer still pending -> seamless tap, zero dead zone
    assert.equal(ctrl.onUp({ tainted: false }), 'tap-show');
    assert.equal(shown.length, 1);
    const { createPanelNative } = require('../lib/panel-native');
    const nativeApi = createPanelNative({ platform: 'linux' });
    assert.equal(typeof nativeApi.isDesktopForeground, 'function');
    assert.equal(typeof nativeApi.forceForeground, 'function');
    assert.ok(!panelNativeJs.includes('allowForeground(0xffffffff)'), 'must not call AllowSetForegroundWindow(ASFW_ANY)');
    assert.ok(panelNativeJs.includes('IsHungAppWindow'));
    assert.ok(mainJs.includes('panelNative.forceForeground(win)'));
    assert.ok(mainJs.includes('snapshot ? snapshot.isDesktop : panelNative.isDesktopForeground()'));

    // 5. Clipboard bar image click pastes directly without stealing stale targets or reusing old sessions
    const openClipFn = qpJs.slice(qpJs.indexOf('async function openClipboardBar()'), qpJs.indexOf('/* ---------- 翻译结果'));
    assert.ok(!openClipFn.includes('await window.suira.quick.hide()'), 'openClipboardBar must not hide quick panel before showClipboardBar captures target');
    assert.ok(!mainJs.includes('quickLastHiddenAt'), 'standalone Alt+V must never inherit old quick panel target via timer');
    assert.ok(mainJs.includes('fromPanel && quickWindow'));
    assert.ok(!mainJs.includes("nativePaste.error === 'focus-failed'"), 'paste failure must never forcibly steal focus back');
    assert.ok(barJs.includes("if ((state.pasteStack?.size || 0) === 0) state.stackMode = false;"));
    assert.ok(fgCs.includes('ActivateTarget(target)') && fgCs.includes('IsHungAppWindow'));
  });

  console.log(`\n========== ${passed} 通过 / ${failed} 失败 ==========`);
  if (failed > 0) process.exitCode = 1;
})();
