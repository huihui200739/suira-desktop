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
    const executed = [];
    const fakeWin = {
      isDestroyed: () => false,
      isVisible: () => false,
      showInactive: () => {},
      hide: () => {},
      destroy: () => {},
      setAlwaysOnTop: () => {},
      setMenuBarVisibility: () => {},
      setBounds: () => {},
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
      onAction: async (actionId, ctx) => { executed.push([actionId, ctx]); return { ok: true }; }
    });
    ctrl.registerIpc();
    const shown = await ctrl.show({
      title: '截图已复制',
      durationMs: 1200,
      actions: [{ id: 'pin', label: '贴图', primary: true }],
      context: { itemId: 'item-1' }
    });
    assert.equal(shown.ok, true);
    // Disallowed action must be rejected without consuming the toast token
    const bad = await handlers['toast:action']({}, { id: shown.id, actionId: 'ocr' });
    assert.equal(bad.ok, false);
    assert.equal(executed.length, 0);
    // Hover pause keeps token alive, valid action succeeds and consumes token
    listeners['toast:hover']({}, { id: shown.id, hovering: true });
    const ok = await handlers['toast:action']({}, { id: shown.id, actionId: 'pin' });
    assert.equal(ok.ok, true);
    assert.deepEqual(executed, [['pin', { itemId: 'item-1' }]]);
    // Replay of consumed token fails as stale
    const replay = await handlers['toast:action']({}, { id: shown.id, actionId: 'pin' });
    assert.equal(replay.ok, false);
    assert.equal(replay.stale, true);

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

  console.log(`\n========== ${passed} 通过 / ${failed} 失败 ==========`);
  if (failed > 0) process.exitCode = 1;
})();
