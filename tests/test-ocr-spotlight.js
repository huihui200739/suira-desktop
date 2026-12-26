'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PNG } = require('pngjs');
const LiveText = require('../src/components/live-text-layer');
const { sanitizeOcrWindowPayload, registerOcrWindowIpc } = require('../lib/ocr-window-ipc');
const { createWindowBoundary } = require('../lib/window-ipc');

let passed = 0;
let failed = 0;

function makePngDataUrl(w = 4, h = 4) {
  const png = new PNG({ width: w, height: h });
  png.data.fill(255);
  return 'data:image/png;base64,' + PNG.sync.write(png).toString('base64');
}

async function test(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed += 1;
  } catch (error) {
    console.error(`  FAIL  ${name}\n        ${error.stack || error.message}`);
    failed += 1;
  }
}

(async () => {
  console.log('\n== 1. 原地文字聚光分块算法（段落合并 + 窄列距表格分离） ==');

  await test('相邻段落行自动聚合成单个圆角亮块，而表格左右列与独立行保持分离', () => {
    const boxes = [
      { x: 0.04, y: 0.05, w: 0.88, h: 0.05, text: '已按第一张图的 PGC 清单审查并修改三篇文章' },
      { x: 0.04, y: 0.11, w: 0.56, h: 0.05, text: '分支提交 edf8c2f，没有改官方源码仓库。' },
      { x: 0.04, y: 0.28, w: 0.08, h: 0.045, text: 'REW' },
      { x: 0.34, y: 0.28, w: 0.60, h: 0.045, text: '修复失效的真机补丁链接，区分历史构建步骤。' },
      { x: 0.34, y: 0.335, w: 0.56, h: 0.045, text: '只写已验证的启动与 Soundcard 设置页显示。' },
      { x: 0.04, y: 0.48, w: 0.10, h: 0.045, text: 'Olex2' },
      { x: 0.34, y: 0.48, w: 0.58, h: 0.045, text: '补齐固定版本检出、构建和真机签名步骤。' }
    ];
    const blocks = LiveText.groupBoxesIntoSpotlightBlocks(boxes, { x: 0, y: 0, w: 800, h: 500 });
    assert.equal(blocks.length, 5, `expected 5 blocks, got ${blocks.length}: ${JSON.stringify(blocks)}`);
    assert.ok(blocks[0].h >= 50 && blocks[0].w >= 680);
    assert.ok(blocks[1].x + blocks[1].w < blocks[2].x - 40);
  });

  await test('列距仅 18px 的紧凑两列表格仍拆分为独立列亮块，不合并成整行', () => {
    // 400x200 视口，每行高 18px（0.09），两列内容区间距 18px（扣除左右各 5px padding 后净距 8px -> 不应合并? 检验真实像素坐标）
    // 列 1: x=20..100 (0.05..0.25), 列 2: x=118..240 (0.295..0.60), 两列净间距 18px
    const boxes = [
      { x: 20 / 400, y: 20 / 200, w: 80 / 400, h: 18 / 200, text: '名称' },
      { x: 118 / 400, y: 20 / 200, w: 122 / 400, h: 18 / 200, text: '说明内容' },
      { x: 20 / 400, y: 64 / 200, w: 80 / 400, h: 18 / 200, text: 'REW' },
      { x: 118 / 400, y: 64 / 200, w: 122 / 400, h: 18 / 200, text: '音频测量工具' }
    ];
    const blocks = LiveText.groupBoxesIntoSpotlightBlocks(boxes, { x: 0, y: 0, w: 400, h: 200 });
    assert.equal(blocks.length, 4, `18px-spaced 2x2 table must stay 4 distinct blocks, got ${blocks.length}: ${JSON.stringify(blocks)}`);
  });

  await test('groupBoxesIntoParagraphs 合并自然段换行、保留列表项与双列表格分离，并统一译文块排版', () => {
    const boxes = [
      { x: 0.02, y: 0.02, w: 0.90, h: 0.024, text: 'Every few months, you should be deleting 20% to 30% of your agent' },
      { x: 0.02, y: 0.054, w: 0.22, h: 0.024, text: 'rules and skills.' },
      { x: 0.02, y: 0.12, w: 0.88, h: 0.024, text: 'Models keep getting smarter. Old guardrails and step-' },
      { x: 0.02, y: 0.154, w: 0.84, h: 0.024, text: 'by-step workarounds stop helping.' },
      { x: 0.02, y: 0.20, w: 0.86, h: 0.024, text: '1. Audit what loads on every turn first.' },
      { x: 0.02, y: 0.24, w: 0.86, h: 0.024, text: '2. Cut defaults, never cut constraints.' }
    ];
    const groups = LiveText.groupBoxesIntoParagraphs(boxes);
    assert.equal(groups.length, 4);
    assert.equal(groups[0].text, 'Every few months, you should be deleting 20% to 30% of your agent rules and skills.');
    assert.equal(groups[1].text, 'Models keep getting smarter. Old guardrails and step-by-step workarounds stop helping.');
    assert.deepEqual(groups[0].lineIndices, [0, 1]);
    assert.deepEqual(groups[1].lineIndices, [2, 3]);
    assert.deepEqual(groups[2].lineIndices, [4]);
    assert.deepEqual(groups[3].lineIndices, [5]);

    LiveText.applyParagraphTranslations(boxes, groups, ['每隔几个月删除规则和技能。', '模型越来越聪明。', '1. 先审计加载项。', '2. 删默认不删约束。']);
    assert.equal(boxes[0].translated, '每隔几个月删除规则和技能。');
    assert.ok(boxes[0].translatedRect && boxes[0].translatedRect.lineH < boxes[0].translatedRect.h);
    assert.equal(boxes[1].translatedMerged, true);
    assert.equal(LiveText.collectBoxText(boxes, { translated: true }), '每隔几个月删除规则和技能。\n\n模型越来越聪明。\n\n1. 先审计加载项。\n\n2. 删默认不删约束。');

    const layouts = LiveText.translatedLayouts(boxes, { x: 0, y: 0, w: 750, h: 850 });
    assert.ok(layouts[0] && layouts[0].fontSize <= 22);
    assert.equal(layouts[1], undefined);

    // Table rows with two columns must stay separate
    const tableBoxes = [
      { x: 0.05, y: 0.1, w: 0.2, h: 0.08, text: 'Key' },
      { x: 0.35, y: 0.1, w: 0.5, h: 0.08, text: 'Value' }
    ];
    assert.equal(LiveText.groupBoxesIntoParagraphs(tableBoxes).length, 2);

    // sanitizeOcrWindowPayload preserves valid translatedRect & translatedMerged
    const sanitized = sanitizeOcrWindowPayload({
      dataUrl: makePngDataUrl(8, 6),
      width: 600,
      height: 400,
      boxes: [
        { x: 0.02, y: 0.02, w: 0.9, h: 0.03, text: 'Line 1', translated: '段落译文', translatedRect: { x: 0.02, y: 0.02, w: 0.9, h: 0.08, lineH: 0.03 } },
        { x: 0.02, y: 0.06, w: 0.3, h: 0.03, text: 'Line 2', translated: '', translatedMerged: true }
      ],
      mode: 'translate'
    });
    assert.equal(sanitized.ok, true);
    assert.equal(sanitized.data.boxes[0].translatedRect.h, 0.08);
    assert.equal(sanitized.data.boxes[1].translatedMerged, true);
  });

  console.log('\n== 2. 独立对照窗载荷净化、边界裁剪、失败保护与 IPC 隔离 ==');

  await test('sanitizeOcrWindowPayload 拒绝空/伪造 PNG（即使附带非空文本）、裁剪 x+w/y+h 不越界 1 并过滤注入色值', () => {
    assert.equal(sanitizeOcrWindowPayload({}).ok, false);
    assert.equal(sanitizeOcrWindowPayload({ dataUrl: 'javascript:alert(1)' }).ok, false);
    assert.equal(sanitizeOcrWindowPayload({ dataUrl: 'javascript:alert(1)', text: '附带文本仍须拒绝' }).ok, false);
    assert.equal(sanitizeOcrWindowPayload({ dataUrl: 'data:image/png;base64,' }).ok, false, 'empty PNG must fail');
    assert.equal(sanitizeOcrWindowPayload({ dataUrl: 'data:image/png;base64,iVBORw0KGgo=' }).ok, false, 'truncated PNG must fail');
    assert.equal(
      sanitizeOcrWindowPayload({ dataUrl: 'data:image/png;base64,iVBORw0KGgo=', text: '合法识别文字' }).ok,
      false,
      'truncated PNG paired with non-empty text must fail instead of silently stripping image'
    );
    assert.equal(
      sanitizeOcrWindowPayload({ dataUrl: 'data:image/png;base64,iVBORw0KGgo=', text: '合法识别文字', closeOverlay: false }).ok,
      false,
      'corrupt PNG must fail even when closeOverlay is false'
    );
    assert.equal(
      sanitizeOcrWindowPayload({ text: '缺少图片的截图交接' }).ok,
      false,
      'capture overlay handoff without valid image must fail'
    );
    const textOnlyExplicit = sanitizeOcrWindowPayload({ text: '仅文字非截图交接', closeOverlay: false });
    assert.equal(textOnlyExplicit.ok, true);
    assert.equal(textOnlyExplicit.data.dataUrl, '');
    assert.deepEqual(textOnlyExplicit.data.boxes, []);

    const validPng = makePngDataUrl(8, 6);
    const ok = sanitizeOcrWindowPayload({
      dataUrl: validPng,
      width: 640,
      height: 400,
      text: 'Hello\u0000World',
      boxes: [
        { x: -0.2, y: 0.1, w: 0.5, h: 0.08, text: 'Line 1', colors: { bgCss: 'rgba(255, 255, 255, 0.96)', inkCss: 'rgb(20, 24, 30)' } },
        { x: 0.85, y: 0.9, w: 0.5, h: 0.4, text: 'Overflow box', colors: { bgCss: 'red; background:url(x)', inkCss: 'rgb(0,0,0)' } },
        { x: 0.1, y: 0.3, w: 0, h: 0.08, text: 'Zero width dropped' }
      ],
      mode: 'translate'
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.data.dataUrl, validPng);
    assert.equal(ok.data.text, 'HelloWorld');
    assert.equal(ok.data.mode, 'translate');
    assert.equal(ok.data.boxes.length, 2);
    assert.equal(ok.data.boxes[0].x, 0);
    assert.equal(ok.data.boxes[0].colors.bgCss, 'rgba(255, 255, 255, 0.96)');
    assert.ok(ok.data.boxes[1].x + ok.data.boxes[1].w <= 1 + 1e-9, 'x + w must not exceed 1');
    assert.ok(ok.data.boxes[1].y + ok.data.boxes[1].h <= 1 + 1e-9, 'y + h must not exceed 1');
    assert.equal(ok.data.boxes[1].colors, undefined, 'CSS injection string must be stripped');
  });

  await test('registerOcrWindowIpc 加载失败不关闭原截图层；成功后才收起截图层并推送递增 seq', async () => {
    const handlers = new Map();
    const sent = [];
    let overlayClosed = 0;
    let copiedText = '';
    let shelfItem = null;
    let alwaysOnTopState = false;
    let shouldFailLoad = true;
    const makeFakeWin = () => ({
      isDestroyed: () => false,
      isMinimized: () => false,
      restore: () => {},
      show: () => {},
      focus: () => {},
      destroy: () => {},
      setMenuBarVisibility: () => {},
      setAlwaysOnTop: (v) => { alwaysOnTopState = v; },
      on: () => {},
      loadFile: async () => {
        if (shouldFailLoad) throw new Error('simulated load failure');
      },
      webContents: { send: (ch, data) => sent.push([ch, data]) }
    });
    const ctrl = registerOcrWindowIpc({
      windowIpc: {
        create: () => makeFakeWin(),
        handle: (ch, fn) => handlers.set(ch, fn)
      },
      screen: {
        getCursorScreenPoint: () => ({ x: 100, y: 100 }),
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } })
      },
      nativeImage: { createFromDataURL: () => ({ isEmpty: () => false }) },
      writeClipboardText: async (t) => { copiedText = t; },
      writeClipboardImage: async () => {},
      addTextToShelf: async (p) => { shelfItem = p; return { ok: true, id: 'shelf-1' }; },
      closeCaptureOverlay: () => { overlayClosed += 1; },
      srcDir: path.join(__dirname, '..', 'src')
    });

    const validPng = makePngDataUrl(12, 8);
    const failedOpen = await handlers.get('ocr-window:open')(null, {
      dataUrl: validPng,
      width: 600,
      height: 360,
      text: '加载失败不应丢图'
    });
    assert.equal(failedOpen.ok, false);
    assert.equal(overlayClosed, 0, 'capture overlay must remain intact when ocr-window fails to load');

    shouldFailLoad = false;
    const opened = await handlers.get('ocr-window:open')(null, {
      dataUrl: validPng,
      width: 600,
      height: 360,
      text: '第一行\n第二行',
      boxes: [{ x: 0.1, y: 0.1, w: 0.5, h: 0.1, text: '第一行' }]
    });
    assert.equal(opened.ok, true);
    assert.equal(overlayClosed, 1, 'capture overlay closes only after ocr-window loads and receives data');
    assert.equal(sent.length, 1);
    assert.equal(sent[0][0], 'ocr-window:data');
    assert.ok(sent[0][1].seq >= 2);

    const pulled = await handlers.get('ocr-window:data')();
    assert.equal(pulled.ok, true);
    assert.equal(pulled.seq, sent[0][1].seq);
    assert.equal(pulled.text, '第一行\n第二行');

    const pinRes = await handlers.get('ocr-window:pin')(null, true);
    assert.equal(pinRes.ok, true);
    assert.equal(pinRes.pinned, true);
    assert.equal(alwaysOnTopState, true);

    const copyRes = await handlers.get('ocr-window:copy-text')(null, '校对后的全文');
    assert.equal(copyRes.ok, true);
    assert.equal(copiedText, '校对后的全文');

    const shelfRes = await handlers.get('ocr-window:to-shelf')(null, { text: '校对后的全文', title: '提取文字' });
    assert.equal(shelfRes.ok, true);
    assert.equal(shelfItem.text, '校对后的全文');

    ctrl.cleanup();
  });

  await test('ocr-window:copy-text / to-shelf 在底层抛错时安全返回 ok:false 不产生未捕获拒绝', async () => {
    const handlers = new Map();
    const ctrl = registerOcrWindowIpc({
      windowIpc: {
        create: () => ({}),
        handle: (ch, fn) => handlers.set(ch, fn)
      },
      screen: {
        getCursorScreenPoint: () => ({ x: 0, y: 0 }),
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } })
      },
      nativeImage: { createFromDataURL: () => ({ isEmpty: () => false }) },
      writeClipboardText: async () => { throw new Error('clipboard locked'); },
      writeClipboardImage: async () => { throw new Error('image clipboard locked'); },
      addTextToShelf: async () => { throw new Error('shelf db busy'); },
      closeCaptureOverlay: () => {},
      srcDir: path.join(__dirname, '..', 'src')
    });
    const copyFail = await handlers.get('ocr-window:copy-text')(null, '测试文本');
    assert.equal(copyFail.ok, false);
    assert.match(copyFail.error, /clipboard locked/);
    const shelfFail = await handlers.get('ocr-window:to-shelf')(null, { text: '测试文本' });
    assert.equal(shelfFail.ok, false);
    assert.match(shelfFail.error, /shelf db busy/);
    ctrl.cleanup();
  });

  await test('并发 ocr-window:open 在首次 loadFile 未完成时不得提前关闭截图层；非法 PNG+非空文本也不得关闭截图层', async () => {
    const handlers = new Map();
    const sent = [];
    let overlayClosed = 0;
    let resolveLoad = null;
    let rejectLoad = null;
    const makeDeferredWin = () => {
      let destroyed = false;
      const listeners = new Map();
      return {
        isDestroyed: () => destroyed,
        isMinimized: () => false,
        restore: () => {},
        show: () => {},
        focus: () => {},
        destroy: () => {
          destroyed = true;
          const onClosed = listeners.get('closed');
          if (onClosed) onClosed();
        },
        setMenuBarVisibility: () => {},
        setAlwaysOnTop: () => {},
        on: (ev, fn) => listeners.set(ev, fn),
        loadFile: () => new Promise((res, rej) => {
          resolveLoad = res;
          rejectLoad = rej;
        }),
        webContents: { send: (ch, data) => sent.push([ch, data]) }
      };
    };

    const ctrl = registerOcrWindowIpc({
      windowIpc: {
        create: () => makeDeferredWin(),
        handle: (ch, fn) => handlers.set(ch, fn)
      },
      screen: {
        getCursorScreenPoint: () => ({ x: 100, y: 100 }),
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } })
      },
      nativeImage: { createFromDataURL: () => ({ isEmpty: () => false }) },
      writeClipboardText: async () => {},
      writeClipboardImage: async () => {},
      addTextToShelf: async () => ({ ok: true }),
      closeCaptureOverlay: () => { overlayClosed += 1; },
      srcDir: path.join(__dirname, '..', 'src')
    });

    // 1. 截断 PNG + 非空文本：必须直接拒绝且不关闭截图层
    const badPngRes = await handlers.get('ocr-window:open')(null, {
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      width: 600,
      height: 360,
      text: '有文字但图片截断'
    });
    assert.equal(badPngRes.ok, false);
    assert.equal(overlayClosed, 0, 'corrupt PNG with text must not close capture overlay');

    // 2. 首次 loadFile 尚未结束时并发再次 open，随后 loadFile 失败：两次调用均返回失败且绝不关闭截图层
    const validPng = makePngDataUrl(12, 8);
    const firstPending = handlers.get('ocr-window:open')(null, {
      dataUrl: validPng,
      width: 600,
      height: 360,
      text: '首次交接'
    });
    const secondPending = handlers.get('ocr-window:open')(null, {
      dataUrl: validPng,
      width: 600,
      height: 360,
      text: '并发第二次交接'
    });
    assert.equal(overlayClosed, 0, 'concurrent open while loadFile pending must not close overlay early');
    assert.equal(sent.length, 0, 'must not push data to unloaded window');
    rejectLoad(new Error('loadFile boom'));
    const [r1, r2] = await Promise.all([firstPending, secondPending]);
    assert.equal(r1.ok, false);
    assert.equal(r2.ok, false);
    assert.equal(overlayClosed, 0, 'failed pending loadFile must leave capture overlay open for both callers');

    // 3. 首次 loadFile 尚未结束时并发再次 open，随后 loadFile 成功：只推送最新载荷并在加载完成后关闭截图层
    const okPending1 = handlers.get('ocr-window:open')(null, {
      dataUrl: validPng,
      width: 600,
      height: 360,
      text: '旧载荷'
    });
    const okPending2 = handlers.get('ocr-window:open')(null, {
      dataUrl: validPng,
      width: 600,
      height: 360,
      text: '最新并发载荷'
    });
    assert.equal(overlayClosed, 0, 'overlay must stay open until loadFile resolves');
    resolveLoad();
    const [s1, s2] = await Promise.all([okPending1, okPending2]);
    assert.equal(s1.ok, true);
    assert.equal(s2.ok, true);
    assert.ok(overlayClosed >= 1, 'overlay closes after loadFile succeeds');
    assert.equal(sent.length, 1, 'latest seq sent once without duplicate stale overwrite');
    assert.equal(sent[0][1].text, '最新并发载荷');

    ctrl.cleanup();
  });

  await test('window-ipc 权限矩阵最小化授权 ocrWindow（拒绝 actions:run 与 content:add-text）', () => {
    const registered = new Map();
    const boundary = createWindowBoundary({
      ipcMain: {
        handle: (ch, fn) => registered.set(ch, fn),
        on: () => {}
      },
      BrowserWindow: class {},
      srcDir: path.join(__dirname, '..', 'src')
    });
    assert.ok(boundary);
    const ipcSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'window-ipc.js'), 'utf8');
    const ocrWindowLine = ipcSrc.slice(
      ipcSrc.indexOf('ocrWindow: `'),
      ipcSrc.indexOf('longOutline:')
    );
    assert.ok(ocrWindowLine.includes('ocr-window:data') && ocrWindowLine.includes('ocr:extractTable'));
    assert.equal(ocrWindowLine.includes('actions:run'), false, 'ocrWindow must not be granted generic actions:run');
    assert.equal(ocrWindowLine.includes('content:add-text'), false, 'ocrWindow must not be granted generic content:add-text');
    assert.equal(ocrWindowLine.includes('text-tools:configure'), false, 'ocrWindow must not be granted unused text-tools:configure');
  });

  console.log(`\n========== ${passed} 通过 / ${failed} 失败 ==========`);
  if (failed > 0) process.exitCode = 1;
})();
