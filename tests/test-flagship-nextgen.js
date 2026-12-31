'use strict';

/**
 * 第五部分：破界旗舰四大杀手锏综合单元测试与集成测试
 * 1. StepShot · 步骤捕手（点击采样、双层聚光序号 PNG、步骤增删改序、Markdown SOP 与长图拼接）
 * 2. 结构化视觉提取 Visual-to-Structure（多行列/空缺格表格重建、TSV/HTML 防 XSS/Markdown 导出、代码缩进还原）
 * 3. 工作现场胶囊 Resumable Task Context（捕获、持久化重载、挂起清屏、边界安全恢复、协议/路径安全过滤）
 * 4. 38 键桌搭生态（Quicklinks 动态参数编码、.suira-keymap.json 脱敏导出与严格白名单导入、38 键名片海报）
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PNG } = require('pngjs');

const {
  StepShotSession,
  annotateStepPng,
  mapClickToImageCoords,
  exportStepShotMarkdown,
  exportStepShotLongImage
} = require('../lib/stepshot');
const { registerStepShotIpc } = require('../lib/stepshot-ipc');

const {
  extractStructuredTable,
  toTsv,
  toHtmlTable,
  toMarkdownTable,
  reconstructCodeIndentation,
  extractVisualStructure
} = require('../lib/table-extract');

const {
  isSafeHttpUrl,
  cleanTaskSnapshot,
  summarizeSnapshot,
  clampBoundsToDisplays,
  createTaskSnapshotService
} = require('../lib/task-snapshot');

const { SuiraStore } = require('../lib/store');
const {
  cleanBinding,
  isQuicklinkTemplate,
  resolveQuicklinkUrl
} = require('../lib/panel-bindings');
const {
  exportKeymapPackage,
  readKeymapPackage,
  validateAndParseKeymapPackage,
  mergeImportedKeymap
} = require('../lib/keymap-share');
const KeymapPoster = require('../src/components/keymap-poster');
const keybindings = require('../lib/keybindings');
const searchLib = require('../lib/search');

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

function makeSolidPng(width, height, r = 240, g = 244, b = 248) {
  const png = new PNG({ width, height });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = r;
    png.data[i + 1] = g;
    png.data[i + 2] = b;
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

function pixelAt(png, x, y) {
  const idx = (y * png.width + x) * 4;
  return [png.data[idx], png.data[idx + 1], png.data[idx + 2], png.data[idx + 3]];
}

(async () => {
  /* ====================================================================== */
  console.log('\n== 1. StepShot · 步骤捕手引擎与导出 ==');
  /* ====================================================================== */

  await test('mapClickToImageCoords 正确处理多屏偏移、DPI 缩放与边缘防裁切', () => {
    // 副屏位于 x=1920..3840 (逻辑 1920×1080)，物理图像 2880×1620 (1.5x DPI)
    const mapped = mapClickToImageCoords({
      x: 2880,
      y: 540,
      imgWidth: 2880,
      imgHeight: 1620,
      displayBounds: { x: 1920, y: 0, width: 1920, height: 1080 },
      badgeRadius: 20
    });
    assert.equal(mapped.clickX, 1440);
    assert.equal(mapped.clickY, 810);

    // 紧贴右上角 (w-2, 2)：序号章必须自动向左下方翻转，不被图像边缘裁切
    const edge = mapClickToImageCoords({
      x: 318,
      y: 2,
      imgWidth: 320,
      imgHeight: 200,
      badgeRadius: 16
    });
    assert.ok(edge.badgeX <= 320 - 18, `badgeX=${edge.badgeX} should stay inside right edge`);
    assert.ok(edge.badgeY >= 18, `badgeY=${edge.badgeY} should stay inside top edge`);
  });

  await test('annotateStepPng 绘制双层高亮聚光圆环与实心序号圆章，且不篡改原图', () => {
    const raw = makeSolidPng(320, 200, 240, 244, 248);
    const rawCopy = Buffer.from(raw);
    const res = annotateStepPng(raw, { x: 120, y: 100, stepNumber: 3 });
    assert.ok(raw.equals(rawCopy), 'input PNG buffer must remain immutable');
    const decoded = PNG.sync.read(res.buffer);
    assert.equal(decoded.width, 320);
    assert.equal(decoded.height, 200);

    // 点击中心应绘制醒目红色中心点
    const center = pixelAt(decoded, res.clickX, res.clickY);
    assert.ok(center[0] > 200 && center[1] < 120, `expected red center pixel, got ${center}`);

    // 序号圆章区域应存在高亮红色背景与白色数字像素
    let redBadgePixels = 0;
    let whiteDigitPixels = 0;
    for (let y = Math.max(0, res.badgeY - 14); y <= Math.min(199, res.badgeY + 14); y += 1) {
      for (let x = Math.max(0, res.badgeX - 14); x <= Math.min(319, res.badgeX + 14); x += 1) {
        const [r, g, b] = pixelAt(decoded, x, y);
        if (r > 200 && g < 100 && b < 100) redBadgePixels += 1;
        if (r > 245 && g > 245 && b > 245) whiteDigitPixels += 1;
      }
    }
    assert.ok(redBadgePixels > 80, `expected solid red badge circle, got ${redBadgePixels}`);
    assert.ok(whiteDigitPixels > 15, `expected crisp white numeral inside badge, got ${whiteDigitPixels}`);
  });

  await test('StepShotSession 点击采样、防自身误点、增删改序重绘与 Markdown/长图导出', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-stepshot-'));
    try {
      const frames = [
        makeSolidPng(360, 220, 245, 248, 252),
        makeSolidPng(420, 260, 236, 242, 248),
        makeSolidPng(360, 220, 250, 246, 240)
      ];
      let frameIdx = 0;
      let emitEvent = null;
      const titles = ['设置 - Windows', 'Visual Studio Code', '随序工作台'];

      const session = new StepShotSession({
        minIntervalMs: 50,
        ownPid: 9999,
        ignoreOwnPid: true,
        getIgnoreBounds: () => ({ x: 0, y: 0, width: 40, height: 40 }),
        createWatcher: (opts) => {
          emitEvent = opts.onEvent;
          return {
            start: async () => true,
            stop: () => {}
          };
        },
        captureFrame: async () => ({ buffer: frames[frameIdx++ % frames.length], scaleFactor: 1 }),
        getForegroundWindow: async () => ({ title: titles[(frameIdx) % titles.length], pid: 1234 })
      });

      const started = await session.start();
      assert.equal(started.ok, true);
      assert.equal(session.isRecording, true);

      // 1) 点在控制窗忽略区域 -> 应自动跳过
      const ignoredBounds = await session.recordClick({ x: 10, y: 10, ts: 1000 });
      assert.equal(ignoredBounds.ignored, true);

      // 2) 点在自身 PID -> 应自动跳过
      const ignoredPid = await session.recordClick({ x: 100, y: 100, ts: 1100, pid: 9999, windowTitle: 'StepShot' });
      assert.equal(ignoredPid.ignored, true);

      // 3) 真实采样 3 步
      const s1 = await session.recordClick({ x: 80, y: 90, ts: 1200, windowTitle: '系统设置', pid: 2001 });
      assert.equal(s1.ok, true);
      assert.match(s1.step.caption, /^步骤 1：在「系统设置」中点击操作$/);

      // 过快防抖
      const debounced = await session.recordClick({ x: 90, y: 90, ts: 1210, windowTitle: '系统设置', pid: 2001 });
      assert.equal(debounced.ignored, true);

      const s2 = await session.recordClick({ x: 200, y: 140, ts: 1500, windowTitle: '浏览器', pid: 2002 });
      assert.equal(s2.ok, true);
      assert.equal(s2.step.index, 2);

      const s3 = await session.recordClick({ x: 280, y: 160, ts: 1900, windowTitle: '导出弹窗', pid: 2003 });
      assert.equal(s3.ok, true);
      assert.equal(s3.step.index, 3);
      assert.equal(typeof emitEvent, 'function');

      session.stop();
      assert.equal(session.isRecording, false);
      assert.equal(session.steps.length, 3);

      // 4) 编辑文案、调换顺序、删除误点（均触发自动重编号与 PNG 重绘）
      const edited = session.updateStepCaption(s1.step.id, '步骤 1：打开系统网络配置');
      assert.equal(edited.ok, true);
      assert.equal(session.steps[0].caption, '步骤 1：打开系统网络配置');

      const s3PngBefore = Buffer.from(session.steps[2].annotatedPng);
      const moved = session.moveStep(2, 0);
      assert.equal(moved.ok, true);
      assert.equal(session.steps[0].id, s3.step.id);
      assert.equal(session.steps[0].index, 1);
      assert.match(session.steps[0].caption, /^步骤 1：/);
      assert.ok(!session.steps[0].annotatedPng.equals(s3PngBefore), 'reordered step must re-render badge numeral');

      const deleted = session.deleteStep(1);
      assert.equal(deleted.ok, true);
      assert.equal(session.steps.length, 2);
      assert.deepEqual(session.steps.map((s) => s.index), [1, 2]);

      assert.equal(session.getStatus().canRestore, true);
      assert.deepEqual(session.restoreStep(), { ok: true, restoredId: deleted.removedId });
      assert.equal(session.steps[1].id, deleted.removedId);
      assert.deepEqual(session.steps.map(s => s.index), [1, 2, 3]);
      assert.equal(session.restoreStep().ok, false);
      session.deleteStep(1);

      // 5) 导出 Markdown 图文 SOP
      const mdFile = path.join(tmpDir, 'sop-demo.md');
      const mdRes = await exportStepShotMarkdown(session.steps, {
        title: '配置代理操作教程',
        outputFile: mdFile
      });
      assert.equal(mdRes.ok, true);
      assert.equal(mdRes.stepCount, 2);
      assert.ok(fs.existsSync(mdFile));
      assert.equal(mdRes.imagePaths.length, 2);
      for (const imgPath of mdRes.imagePaths) {
        assert.ok(fs.existsSync(imgPath), `missing asset ${imgPath}`);
        const imgDecoded = PNG.sync.read(fs.readFileSync(imgPath));
        assert.ok(imgDecoded.width > 0 && imgDecoded.height > 0);
      }
      const mdText = fs.readFileSync(mdFile, 'utf8');
      assert.ok(mdText.includes('# 配置代理操作教程'));
      assert.ok(mdText.includes('step-01.png') && mdText.includes('step-02.png'));

      // 6) 导出高清纵向拼接步骤长图 PNG
      const longFile = path.join(tmpDir, 'sop-long.png');
      const longRes = await exportStepShotLongImage(session.steps, {
        outputFile: longFile,
        maxWidth: 400
      });
      assert.equal(longRes.ok, true);
      assert.equal(longRes.stepCount, 2);
      assert.ok(fs.existsSync(longFile));
      const stitched = PNG.sync.read(longRes.buffer);
      assert.equal(stitched.width, longRes.width);
      assert.equal(stitched.height, longRes.height);
      assert.ok(stitched.height > 500, `expected tall vertical stitched guide, got ${stitched.height}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  /* ====================================================================== */
  console.log('\n== 2. 结构化视觉提取 Visual-to-Structure ==');
  /* ====================================================================== */

  await test('extractStructuredTable 精准重建多行列含空缺单元格表格并导出 TSV/HTML/Markdown', () => {
    // 4 行 × 3 列（第 3 行中间列缺失，单元格含特殊字符测试防 XSS 与管道符转义）
    const boxes = [
      // Row 0 (header)
      { text: '产品', x: 20, y: 20, w: 60, h: 20 },
      { text: '单价', x: 200, y: 21, w: 56, h: 20 },
      { text: '备注', x: 380, y: 19, w: 64, h: 20 },
      // Row 1
      { text: '随序', x: 22, y: 60, w: 58, h: 20 },
      { text: 'Pro', x: 84, y: 60, w: 30, h: 20 }, // 同格相邻词应合并为 "随序 Pro"
      { text: '¥99', x: 204, y: 61, w: 48, h: 20 },
      { text: 'A|B <script>x</script>', x: 382, y: 60, w: 180, h: 20 },
      // Row 2 (中间列空缺！)
      { text: '基础版', x: 21, y: 102, w: 72, h: 20 },
      { text: '免费 & 开源', x: 381, y: 100, w: 110, h: 20 },
      // Row 3 (右对齐数字)
      { text: '企业版', x: 20, y: 142, w: 70, h: 20 },
      { text: '¥299', x: 206, y: 141, w: 54, h: 20 },
      { text: '定制支持', x: 384, y: 142, w: 80, h: 20 }
    ];

    const table = extractStructuredTable(boxes);
    assert.equal(table.isTable, true);
    assert.ok(table.confidence > 0.7, `expected high table confidence, got ${table.confidence}`);
    assert.equal(table.rowCount, 4);
    assert.equal(table.colCount, 3);
    assert.deepEqual(table.rows, [
      ['产品', '单价', '备注'],
      ['随序 Pro', '¥99', 'A|B <script>x</script>'],
      ['基础版', '', '免费 & 开源'],
      ['企业版', '¥299', '定制支持']
    ]);

    const tsv = toTsv(table);
    const tsvLines = tsv.split('\n');
    assert.equal(tsvLines.length, 4);
    assert.equal(tsvLines[2], '基础版\t\t免费 & 开源');

    const html = toHtmlTable(table);
    assert.ok(html.startsWith('<table><thead><tr><th>产品</th><th>单价</th><th>备注</th></tr></thead><tbody>'));
    assert.ok(!html.includes('<script>'), 'HTML table must escape XSS tags');
    assert.ok(html.includes('&lt;script&gt;x&lt;/script&gt;'));
    assert.ok(html.includes('免费 &amp; 开源'));
    assert.ok(html.includes('<td></td>'), 'empty cell preserved in HTML table');

    const md = toMarkdownTable(table);
    assert.ok(md.includes('| 产品 | 单价 | 备注 |'));
    assert.ok(md.includes('| --- | --- | --- |'));
    assert.ok(md.includes('A\\|B &lt;script&gt;x&lt;/script&gt;'), 'Markdown cells must escape both pipes and HTML');
  });

  await test('extractStructuredTable 兼容 0..1 归一化坐标与行内 words 子框，且不把普通段落误判为表格', () => {
    const normBoxes = [
      {
        text: 'Name Score',
        x: 0.05, y: 0.10, w: 0.65, h: 0.05,
        words: [
          { start: 0, end: 4, x: 0.05, y: 0.10, w: 0.12, h: 0.05 },
          { start: 5, end: 10, x: 0.55, y: 0.10, w: 0.15, h: 0.05 }
        ]
      },
      {
        text: 'Alice 98',
        x: 0.05, y: 0.22, w: 0.60, h: 0.05,
        words: [
          { start: 0, end: 5, x: 0.05, y: 0.22, w: 0.13, h: 0.05 },
          { start: 6, end: 8, x: 0.56, y: 0.22, w: 0.08, h: 0.05 }
        ]
      }
    ];
    const t = extractStructuredTable(normBoxes);
    assert.equal(t.isTable, true);
    assert.deepEqual(t.rows, [['Name', 'Score'], ['Alice', '98']]);

    // 普通单列段落文本不能误判为表格
    const prose = [
      { text: '这是一段普通的文章第一行', x: 20, y: 20, w: 300, h: 20 },
      { text: '这是文章的第二行正文内容', x: 20, y: 50, w: 310, h: 20 },
      { text: '这是最后一行结尾。', x: 20, y: 80, w: 200, h: 20 }
    ];
    const notTable = extractStructuredTable(prose);
    assert.equal(notTable.isTable, false);
  });

  await test('reconstructCodeIndentation 自动推算并补齐 2/4 空格层级缩进', () => {
    // 模拟等宽字体（单字符宽 ~10px）：4 空格缩进 Python 代码
    const pyBoxes = [
      { text: 'def greet(name):', x: 40, y: 10, w: 160, h: 18 },
      { text: 'if name:', x: 80, y: 36, w: 80, h: 18 },
      { text: 'return f"Hi {name}"', x: 120, y: 62, w: 190, h: 18 },
      { text: 'return "Hello"', x: 80, y: 88, w: 140, h: 18 }
    ];
    const pyRes = reconstructCodeIndentation(pyBoxes);
    assert.equal(pyRes.indentSize, 4);
    assert.deepEqual(pyRes.lines, [
      'def greet(name):',
      '    if name:',
      '        return f"Hi {name}"',
      '    return "Hello"'
    ]);

    // 2 空格缩进 JS 代码（归一化 0..1 坐标，每字符 ~0.01）
    const jsBoxes = [
      { text: 'function run() {', x: 0.10, y: 0.10, w: 0.16, h: 0.03 },
      { text: 'const x = 1;', x: 0.12, y: 0.16, w: 0.12, h: 0.03 },
      { text: 'if (x > 0) {', x: 0.12, y: 0.22, w: 0.12, h: 0.03 },
      { text: 'return x;', x: 0.14, y: 0.28, w: 0.09, h: 0.03 },
      { text: '}', x: 0.12, y: 0.34, w: 0.01, h: 0.03 },
      { text: '}', x: 0.10, y: 0.40, w: 0.01, h: 0.03 }
    ];
    const jsRes = extractVisualStructure(jsBoxes);
    assert.equal(jsRes.codeMeta.indentSize, 2);
    assert.equal(jsRes.code, [
      'function run() {',
      '  const x = 1;',
      '  if (x > 0) {',
      '    return x;',
      '  }',
      '}'
    ].join('\n'));
  });

  /* ====================================================================== */
  console.log('\n== 3. 工作现场胶囊 Resumable Task Context ==');
  /* ====================================================================== */

  await test('clampBoundsToDisplays 拔掉副屏后安全拉回主屏可见区域，isSafeHttpUrl 严防危险协议', () => {
    const displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }];
    const offscreen = clampBoundsToDisplays({ x: 2500, y: -300, width: 500, height: 400 }, displays);
    assert.ok(offscreen.x >= 0 && offscreen.x + offscreen.width <= 1920);
    assert.ok(offscreen.y >= 0 && offscreen.y + offscreen.height <= 1040);

    assert.equal(isSafeHttpUrl('https://github.com/suira'), true);
    assert.equal(isSafeHttpUrl('http://localhost:3000/docs'), true);
    assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
    assert.equal(isSafeHttpUrl('file:///C:/Windows/System32/cmd.exe'), false);
    assert.equal(isSafeHttpUrl('https://user:secret@example.com'), false);
    assert.equal(isSafeHttpUrl('cmd://calc.exe'), false);
  });

  await test('task-snapshot 完整生命周期：捕获 → Store 持久化重载 → 挂起清屏 → 坐标安全与协议过滤恢复', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-taskctx-'));
    try {
      const refFolder = path.join(tmpDir, 'ref-docs');
      fs.mkdirSync(refFolder);
      const dataFile = path.join(tmpDir, 'store.json');
      const store = new SuiraStore(dataFile);
      const task = store.createTask('需求评审现场');
      const linkItem = store.addItem({ kind: 'link', title: '参考文档', text: 'https://example.com/spec 以及 javascript:alert(1)' });
      const dirItem = store.addItem({ kind: 'files', title: '设计稿目录', filePath: refFolder });
      store.addItemToTask(task.id, linkItem.id);
      store.addItemToTask(task.id, dirItem.id);

      let activePins = [
        {
          kind: 'image',
          url: 'data:image/png;base64,' + makeSolidPng(40, 30).toString('base64'),
          bounds: { x: 2400, y: 120, width: 400, height: 300 }, // 模拟曾经在副屏
          alwaysOnTop: true,
          passthrough: true,
          opacity: 0.85
        },
        {
          kind: 'text',
          text: '待确认接口字段：status / updatedAt',
          bounds: { x: 100, y: 120, width: 260, height: 140 },
          alwaysOnTop: false,
          passthrough: false,
          opacity: 1
        }
      ];

      const restoredLog = { pins: [], docs: [], urls: [], folders: [] };
      const svc = createTaskSnapshotService({
        store,
        getPinSnapshots: () => activePins,
        closePinWindows: () => { const n = activePins.length; activePins = []; return n; },
        restorePinWindow: async (pin) => { restoredLog.pins.push(pin); return { ok: true }; },
        getActiveMarkdownDoc: () => ({ id: 'md-1', title: '评审纪要.md', filePath: path.join(tmpDir, 'review.md') }),
        openMarkdownDoc: async (doc) => { restoredLog.docs.push(doc); return true; },
        openExternalUrl: async (url) => { restoredLog.urls.push(url); },
        openFolderPath: async (dir) => { restoredLog.folders.push(dir); return ''; },
        getDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }]
      });

      // 1) 捕获现场
      const cap = await svc.captureContext(task.id, {
        urls: ['https://docs.suira.app/guide', 'javascript:evil()', 'file:///C:/Windows/cmd.exe'],
        folders: [refFolder, path.join(tmpDir, 'non-existent-folder')]
      });
      assert.equal(cap.ok, true);
      assert.equal(cap.snapshot.pins.length, 2);
      assert.equal(cap.snapshot.markdownDoc.id, 'md-1');
      assert.deepEqual(cap.snapshot.urls, ['https://example.com/spec', 'https://docs.suira.app/guide']);
      assert.ok(cap.summary.includes('2 张钉图') && cap.summary.includes('1 篇文档') && cap.summary.includes('2 个链接'));

      // 2) 挂起清屏
      const sus = await svc.suspendContext(task.id);
      assert.equal(sus.ok, true);
      assert.equal(sus.closedPins, 2);
      assert.equal(activePins.length, 0);
      assert.equal(sus.snapshot.suspended, true);

      // 3) 持久化重载 Store 后快照完好
      const reloaded = new SuiraStore(dataFile);
      const savedTask = reloaded.getTask(task.id);
      assert.ok(savedTask?.snapshot, 'snapshot must persist across store reload');
      assert.equal(savedTask.snapshot.suspended, true);
      assert.equal(savedTask.snapshot.pins.length, 2);
      assert.equal(summarizeSnapshot(savedTask.snapshot), cap.summary);

      // 篡改一个危险 URL 到内存中测试恢复层二次纵深防御
      savedTask.snapshot.urls.push('javascript:pwned()');
      const svc2 = createTaskSnapshotService({
        store: reloaded,
        restorePinWindow: async (pin) => { restoredLog.pins.push(pin); return { ok: true }; },
        openMarkdownDoc: async (doc) => { restoredLog.docs.push(doc); return true; },
        openExternalUrl: async (url) => { restoredLog.urls.push(url); },
        openFolderPath: async (dir) => { restoredLog.folders.push(dir); return ''; },
        getDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }]
      });

      const res = await svc2.restoreContext(task.id);
      assert.deepEqual(restoredLog.urls, []);
      assert.deepEqual(restoredLog.folders, []);
      assert.equal(res.ok, true);
      assert.equal(res.restoredPins, 2);
      assert.equal(res.restoredDoc, true);
      assert.equal(restoredLog.pins.length, 2);
      // 副屏钉图已被安全拉回 1920 主屏内，且保留了 passthrough & opacity
      assert.ok(restoredLog.pins[0].bounds.x + restoredLog.pins[0].bounds.width <= 1920);
      assert.equal(restoredLog.pins[0].passthrough, true);
      assert.equal(restoredLog.pins[0].opacity, 0.85);
      // 仅打开了 2 个安全 https 链接和 1 个真实存在的目录，恶意链接与不存在目录全部被拦截
      await svc2.restoreContext(task.id, { openReferences: true });
      assert.deepEqual(restoredLog.urls, ['https://example.com/spec', 'https://docs.suira.app/guide']);
      assert.deepEqual(restoredLog.folders, [refFolder]);
      assert.equal(reloaded.getTask(task.id).snapshot.suspended, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  /* ====================================================================== */
  console.log('\n== 4. 38 键桌搭生态：Quicklinks + 键位包分享 + 名片海报 ==');
  /* ====================================================================== */

  await test('Quicklinks 动态参数网页支持 {selection}/{clipboard}/{query} 安全编码替换并拦截非法协议', () => {
    const cleaned = cleanBinding({
      type: 'url',
      target: 'https://github.com/search?q={clipboard}&type=code',
      name: 'GitHub 搜剪贴板'
    });
    assert.ok(cleaned);
    assert.equal(cleaned.target, 'https://github.com/search?q={clipboard}&type=code');
    assert.equal(isQuicklinkTemplate(cleaned.target), true);

    const resolved = resolveQuicklinkUrl(cleaned.target, {
      clipboard: '随序 C++ & Node.js / test?#1'
    });
    assert.equal(resolved.ok, true);
    assert.equal(
      resolved.url,
      'https://github.com/search?q=%E9%9A%8F%E5%BA%8F%20C%2B%2B%20%26%20Node.js%20%2F%20test%3F%231&type=code'
    );

    // {selection} 只使用选区，不把剪贴板内容发给网站
    const selRes = resolveQuicklinkUrl('https://www.bing.com/search?q={selection}', {
      selection: 'Windows 截图',
      clipboard: 'ignored'
    });
    assert.equal(selRes.ok, true);
    assert.ok(selRes.url.endsWith(encodeURIComponent('Windows 截图')));
    assert.equal(resolveQuicklinkUrl('https://example.com/?q={query}', { clipboard: 'private' }).ok, false);
    assert.equal(resolveQuicklinkUrl('https://example.com/?q={query}', { query: 'a & b' }).url, 'https://example.com/?q=a%20%26%20b');
    assert.equal(resolveQuicklinkUrl('https://example.com/?q={selection}', { clipboard: 'private' }).ok, false);
    assert.equal(cleanBinding({ type: 'url', target: 'https://{query}.example.com/' }), null);

    // 危险协议与凭证必须拒绝
    assert.equal(cleanBinding({ type: 'url', target: 'javascript:alert({clipboard})' }), null);
    assert.equal(cleanBinding({ type: 'url', target: 'file:///{clipboard}' }), null);
    assert.equal(resolveQuicklinkUrl('https://user:pass@evil.com/?q={query}', { query: 'x' }).ok, false);
  });

  await test('.suira-keymap.json 导出自动脱敏本机路径，导入严格执行 Schema 白名单校验', async () => {
    const exported = exportKeymapPackage({
      name: '前端高效桌搭',
      themePreset: 'pine',
      bindings: {
        Q: { type: 'url', target: 'https://github.com/search?q={clipboard}', name: 'GitHub 搜索' },
        W: { type: 'app', target: 'C:\\Users\\SecretUser\\AppData\\Local\\Code.exe', name: 'VS Code' },
        E: { type: 'folder', target: 'D:\\Private\\Tax2026', name: '隐私目录' },
        R: { type: 'recipe', id: 'user.clean_copy', name: '清洗并复制' },
        C: { type: 'action', id: 'stepshot' },
        Z: { type: 'none' }
      },
      recipes: [
        {
          id: 'user.clean_copy',
          title: '清洗并复制',
          steps: [{ action: 'text.merge-lines', onError: 'stop' }, { action: 'text.clean', onError: 'continue' }],
          commit: { action: 'output.copy', explicit: true }
        }
      ]
    });

    const jsonStr = JSON.stringify(exported);
    assert.ok(!jsonStr.includes('SecretUser'), 'private user path must NEVER leak into exported keymap');
    assert.ok(!jsonStr.includes('Tax2026'), 'private folder path must NEVER leak into exported keymap');
    assert.equal(exported.stats.strippedLocalCount, 2);
    assert.equal(exported.portableLocalHints.length, 2);
    assert.equal(exported.bindings.Q.target, 'https://github.com/search?q={clipboard}');
    assert.equal(exported.bindings.C.id, 'stepshot');
    assert.equal(exported.recipes.length, 1);

    const noLinks = exportKeymapPackage({bindings:exported.bindings,recipes:exported.recipes,includeUrls:false});
    assert.equal(noLinks.bindings.Q,undefined);
    assert.equal(noLinks.bindings.C.id,'stepshot');
    const recipesOnly = exportKeymapPackage({bindings:exported.bindings,recipes:exported.recipes,recipesOnly:true});
    assert.equal(recipesOnly.stats.overrideCount,0);
    assert.equal(recipesOnly.stats.recipeCount,1);

    // 正常导入
    const parsed = validateAndParseKeymapPackage(jsonStr);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.bindings.Q.type, 'url');
    assert.equal(parsed.bindings.R.type, 'recipe');
    assert.equal(parsed.bindings.C.id, 'stepshot');
    assert.equal(parsed.recipes.length, 1);
    const preserved = mergeImportedKeymap({currentBindings:{Q:{type:'none'}},currentRecipes:parsed.recipes,imported:parsed,mode:'preserve'});
    assert.equal(preserved.bindings.C,undefined);
    assert.equal(preserved.bindings.Q.type,'url');
    assert.equal(preserved.stats.importedRecipes,0);
    assert.equal(preserved.stats.importedBindings,Object.keys(preserved.bindings).length);

    // 恶意导入包攻击测试：原型污染 + 本地可执行文件注入 + javascript URL + 未知动作 + 孤儿配方
    const malicious = JSON.stringify({
      format: 'suira-keymap',
      version: 1,
      bindings: {
        __proto__: { polluted: true },
        Q: { type: 'app', target: 'C:\\Windows\\System32\\cmd.exe', name: 'evil' },
        W: { type: 'file', target: 'C:\\evil.bat', name: 'bat' },
        E: { type: 'url', target: 'javascript:alert(1)', name: 'xss' },
        R: { type: 'action', id: 'nonexistent-action' },
        T: { type: 'recipe', id: 'user.not_included', name: 'orphan' },
        Y: { type: 'url', target: 'https://developer.mozilla.org/search?q={selection}', name: 'MDN' }
      },
      recipes: [{ id: 'bad-id', title: 'x', steps: [{ action: 'evil.exec' }] }]
    });
    const checked = validateAndParseKeymapPackage(malicious);
    assert.equal(checked.ok, true);
    assert.deepEqual(Object.keys(checked.bindings), ['Y'], 'only safe whitelisted binding Y may pass');
    assert.equal(checked.recipes.length, 0);
    assert.equal(({}).polluted, undefined, 'must not pollute Object.prototype');

    // 错误格式与超限文件必须拒绝
    assert.equal(validateAndParseKeymapPackage('{"format":"other","version":1}').ok, false);
    assert.equal(validateAndParseKeymapPackage('{"format":"suira-keymap","version":99}').ok, false);
    assert.equal(validateAndParseKeymapPackage('x'.repeat(600 * 1024)).ok, false);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-keymap-test-'));
    try {
      const file = path.join(dir, 'keymap.json');
      fs.writeFileSync(file, '\uFEFF' + jsonStr);
      assert.deepEqual((await readKeymapPackage(file)).bindings, parsed.bindings);
      fs.writeFileSync(file, Buffer.alloc(512 * 1024 + 1));
      assert.equal((await readKeymapPackage(file)).ok, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    // 合并导入测试
    const merged = mergeImportedKeymap({
      currentBindings: { A: { type: 'url', target: 'https://a.example', name: 'A' } },
      currentRecipes: [],
      imported: parsed,
      mode: 'merge'
    });
    assert.equal(merged.ok, true);
    assert.ok(merged.bindings.A && merged.bindings.Q);
  });

  await test('SuiraKeymapPoster 38 键排版几何模型与 2× 高清 Canvas 渲染（零硬编码色值）', () => {
    const layout = keybindings.keyLayout(() => true, {
      Q: { type: 'url', target: 'https://github.com/search?q={clipboard}', name: 'GitHub' }
    });
    const model = KeymapPoster.buildPosterModel({
      keys: layout.keys,
      recipes: [{ id: 'user.r1', title: '测试配方' }],
      themeName: 'mist'
    });
    assert.equal(model.tiles.length, 38);
    for (const i of [0,1,2,3]) {
      const row = model.tiles.filter(tile => tile.row === i);
      assert.ok(Math.abs(row[0].x + row.at(-1).x + row.at(-1).w - model.width) <= 1);
    }
    assert.equal(model.stats.totalKeys, 38);
    assert.ok(model.stats.boundCount >= 16);
    assert.equal(model.stats.customCount, 1);
    assert.equal(model.stats.recipeCount, 1);
    for (const tile of model.tiles) {
      assert.ok(tile.x >= model.board.x && tile.x + tile.w <= model.board.x + model.board.w);
      assert.ok(tile.y >= model.board.y && tile.y + tile.h <= model.board.y + model.board.h);
    }

    // 使用 Mock 2D Context 验证 Canvas 渲染完整绘制 38 键与徽章
    const drawnTexts = [];
    const mockCtx = {
      save() {},
      restore() {},
      scale() {},
      beginPath() {},
      closePath() {},
      moveTo() {},
      lineTo() {},
      quadraticCurveTo() {},
      arc() {},
      fill() {},
      stroke() {},
      fillRect() {},
      createLinearGradient: () => ({ addColorStop() {} }),
      measureText: (txt) => ({ width: String(txt).length * 9 }),
      fillText: (txt) => drawnTexts.push(String(txt))
    };
    const mockCanvas = { width: 0, height: 0, getContext: () => mockCtx };
    const palette = {
      '--paper': 'var(--paper)',
      '--paper-raised': 'var(--paper-raised)',
      '--paper-soft': 'var(--paper-soft)',
      '--ink': 'var(--ink)',
      '--ink-soft': 'var(--ink-soft)',
      '--ink-muted': 'var(--ink-muted)',
      '--line': 'var(--line)',
      '--line-strong': 'var(--line-strong)',
      '--accent-9': 'var(--accent-9)',
      '--on-accent': 'var(--on-accent)'
    };
    const rendered = KeymapPoster.renderKeymapPoster(mockCanvas, model, { scale: 2, palette });
    assert.equal(rendered.width, 2560);
    assert.equal(rendered.height, 1440);
    assert.ok(drawnTexts.includes('GitHub'), 'custom Quicklink label should appear on poster');
    assert.ok(drawnTexts.includes('C') && drawnTexts.includes('M'), 'keycap letters should appear on poster');
    assert.ok(drawnTexts.some((t) => t.includes('组合动作 1')));
    assert.ok(drawnTexts.some((t) => t.includes('suira.me')), 'suira.me brand link should appear on poster');

    // 验证 5 套皮肤定义、4:3 社媒卡片画幅、25x25 二维码矩阵、智能人设推断与 0 配方自动隐藏
    assert.equal(KeymapPoster.POSTER_SKINS.length, 5);
    assert.equal(KeymapPoster.SUIRA_QR_MATRIX.length, 25);
    assert.ok(KeymapPoster.SUIRA_QR_MATRIX.every((r) => r.length === 25));
    const cardModel = KeymapPoster.buildPosterModel({
      keys: layout.keys,
      recipes: [],
      skin: 'aurora',
      aspect: '4:3',
      hideEmpty: true
    });
    assert.equal(cardModel.width, 1200);
    assert.equal(cardModel.height, 900);
    assert.equal(cardModel.isCard, true);
    assert.equal(cardModel.persona, '轻简专注流');
    const cardTexts = [];
    const cardMockCtx = { ...mockCtx, fillText: (txt) => cardTexts.push(String(txt)) };
    const cardRendered = KeymapPoster.renderKeymapPoster({ width: 0, height: 0, getContext: () => cardMockCtx }, cardModel, { scale: 2, palette });
    assert.equal(cardRendered.width, 2400);
    assert.equal(cardRendered.height, 1800);
    assert.ok(!cardTexts.some((t) => t.includes('组合动作 0')), '0 组合动作不应显示尴尬计数');
  });

  await test('四大杀手锏入口注册、IPC 接线与颜色令牌铁律契约校验', () => {
    assert.ok(keybindings.PANEL_ACTIONS.stepshot?.implemented);
    assert.ok(keybindings.TOOLBOX_TOOLS.some((t) => t.id === 'stepshot'));
    assert.ok(searchLib.COMMANDS.some((c) => c.action === 'stepshot'));

    const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
    assert.ok(preloadSrc.includes('stepshot:open') && preloadSrc.includes('ocr:extractTable'));
    assert.ok(preloadSrc.includes('tasks:captureContext') && preloadSrc.includes('tasks:suspendContext') && preloadSrc.includes('tasks:restoreContext'));
    assert.ok(preloadSrc.includes('panel:keymap:export') && preloadSrc.includes('panel:keymap:import') && preloadSrc.includes('panel:poster:copy'));

    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    assert.ok(mainSrc.includes('registerStepShotIpc') && mainSrc.includes("windowIpc.handle('ocr:extractTable'"));
    assert.ok(mainSrc.includes('createTaskSnapshotService') && mainSrc.includes('resolveQuicklinkUrl'));
    assert.ok(mainSrc.includes("windowIpc.handle('panel:keymap:export'") && mainSrc.includes("windowIpc.handle('panel:keymap:import'"));

    const tokenLint = require('../tools/token-lint');
    assert.deepEqual(tokenLint.lint(), [], 'all authored src/ files must pass token-lint with zero hardcoded colors');
  });

  await test('StepShot IPC open-in-markdown 实跑闭环：写入相对图床目录、空白标题回退并打开工作区', async () => {
    const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-stepshot-ipc-'));
    const handlers = new Map();
    const openedFiles = [];
    const controller = registerStepShotIpc({
      windowIpc: {
        handle: (channel, fn) => handlers.set(channel, fn),
        create: () => { throw new Error('unexpected window creation'); }
      },
      desktopCapturer: { getSources: async () => [] },
      dialog: { showSaveDialog: async () => ({ canceled: true }) },
      shell: { showItemInFolder: () => {} },
      app: { getPath: () => tmpUserData },
      screen: { getAllDisplays: () => [], getDisplayNearestPoint: () => ({ id: 1, bounds: { x: 0, y: 0, width: 320, height: 200 }, scaleFactor: 1 }) },
      nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) },
      writeClipboardImage: async () => {},
      foregroundProbe: { queryAt: async () => null },
      readyCaptureHost: async () => null,
      resolveHudHost: async () => null,
      openMarkdownSop: async ({ filePath }) => {
        openedFiles.push(filePath);
        return { ok: true, id: 'doc-sop-1' };
      },
      toastToUser: () => {},
      srcDir: path.join(__dirname, '..', 'src')
    });
    try {
      const stateRes = await handlers.get('stepshot:state')();
      assert.equal(stateRes.ok, true);
      const session = controller.getSession();
      const raw = makeSolidPng(160, 100);
      const recorded = await session.recordClick({
        force: true,
        x: 64,
        y: 48,
        frameBuffer: raw,
        displayBounds: { x: 0, y: 0, width: 160, height: 100 },
        scaleFactor: 1,
        windowTitle: '设置窗口'
      });
      assert.equal(recorded.ok, true);

      const opened = await handlers.get('stepshot:open-in-markdown')(null, { title: '   ' });
      assert.equal(opened.ok, true);
      assert.equal(opened.id, 'doc-sop-1');
      assert.equal(opened.stepCount, 1);
      assert.equal(openedFiles.length, 1);
      assert.equal(openedFiles[0], opened.filePath);
      assert.ok(opened.filePath.startsWith(path.join(tmpUserData, 'stepshot-assets', 'sop-')));
      assert.equal(fs.existsSync(opened.filePath), true);
      assert.equal(opened.imagePaths.length, 1);
      assert.equal(fs.existsSync(opened.imagePaths[0]), true);
      const md = fs.readFileSync(opened.filePath, 'utf8');
      assert.match(md, /^# 步骤教程 · /);
      assert.ok(md.includes('step-01.png'));
    } finally {
      controller.cleanup();
      fs.rmSync(tmpUserData, { recursive: true, force: true });
    }
  });

  await test('收口守卫：导出键位包与保存海报防面板失焦隐藏，OCR 表格回退代码单次执行', () => {
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    const exportBlock = mainSrc.slice(
      mainSrc.indexOf("windowIpc.handle('panel:keymap:export'"),
      mainSrc.indexOf("windowIpc.handle('panel:keymap:import'")
    );
    assert.ok(exportBlock.includes('panelBindingPickerOpen = true'), 'panel:keymap:export must guard blur while save dialog is open');
    assert.ok(exportBlock.includes('panelBindingPickerOpen = false'), 'panel:keymap:export must clear blur guard in finally');

    const posterSaveBlock = mainSrc.slice(
      mainSrc.indexOf("windowIpc.handle('panel:poster:save'"),
      mainSrc.indexOf('function panelQuickFolderRoots()')
    );
    assert.ok(posterSaveBlock.includes('panelBindingPickerOpen = true'), 'panel:poster:save must guard blur while save dialog is open');
    assert.ok(posterSaveBlock.includes('panelBindingPickerOpen = false'), 'panel:poster:save must clear blur guard in finally');

    const extractBlock = mainSrc.slice(
      mainSrc.indexOf("windowIpc.handle('ocr:extractTable'"),
      mainSrc.indexOf('const workspace = require')
    );
    assert.ok(extractBlock.includes("copiedFormat = 'code'") && extractBlock.includes('!extracted.isTable'), 'ocr:extractTable should fallback-copy code in one pass');

    const overlaySrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'overlay.js'), 'utf8');
    const overlayExtractBlock = overlaySrc.slice(
      overlaySrc.indexOf("$('#ocr-extract-table')?.addEventListener"),
      overlaySrc.indexOf("$('#ocr-result-shelf').addEventListener")
    );
    const extractCalls = overlayExtractBlock.match(/window\.suira\.ocr\.extractTable\(/g) || [];
    assert.equal(extractCalls.length, 1, 'overlay must not run OCR twice when falling back from table to code');
  });

  console.log(`\n========== ${passed} 通过 / ${failed} 失败 ==========`);
  if (failed > 0) process.exitCode = 1;
})();
