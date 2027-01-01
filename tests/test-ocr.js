'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker } = require('node:worker_threads');
const { EventEmitter, once } = require('node:events');
const { PNG } = require('pngjs');

const { Writable } = require('stream');
const { OcrService, ENGINE_VERSION, validatePngBuffer, cleanupLegacyTessdataCache } = require('../lib/ocr');
const { WinOcrWorker, postProcessOcrText, resolveHelperScript } = require('../lib/win-ocr');
const {
  PaddleOcrEngine,
  PADDLE_OCR_ENGINE,
  canHandleLangs: canPaddleHandleLangs,
  prepareRgbaInput: preparePaddleInput,
  restoreSpacesFromPixels,
  fixStandaloneEnglishPronounL,
  recropLineFromOriginal,
  groupRecognizedLinesSafe,
  buildNormalizedBoxes: buildPaddleBoxes,
  resolveBundledModelPaths: resolvePaddleModels
} = require('../lib/paddle-ocr');

let pass = 0, fail = 0;
const t = (name, fn) => {
  try { fn(); console.log('  PASS  ' + name); pass++; }
  catch (e) { console.log('  FAIL  ' + name + ' -> ' + e.message); fail++; }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-ocr-'));
const makeTestPng = (width, height) => {
  const png = new PNG({ width, height });
  png.data.fill(255);
  return PNG.sync.write(png);
};

t('缓存版本反映 PP-OCRv4 与 Windows OCR', () => {
  assert.strictEqual(ENGINE_VERSION, 'ppocr-v4+winrt');
});
t('postProcessOcrText 清洗全角小数点、序号、引号空格与中英间距', () => {
  assert.strictEqual(postProcessOcrText('2 ． 用 Astra 6 ． 2 的 MAX 模 式 （ 没 错 ）'), '2. 用 Astra 6.2 的 MAX 模式（没错）');
  assert.strictEqual(postProcessOcrText('Dan McAteer · 9 小 时'), 'Dan McAteer · 9小时');
  assert.strictEqual(postProcessOcrText('真正 " 赚到钱 " 的 ，我没看到'), '真正"赚到钱"的，我没看到');
});
t('postProcessOcrText 不把跨行编号或括号合并到上一行', () => {
  assert.strictEqual(postProcessOcrText('6\n． 2'), '6\n． 2');
  assert.strictEqual(postProcessOcrText('第一行\n（第二行）'), '第一行\n（第二行）');
  assert.strictEqual(postProcessOcrText('第 6\n天'), '第 6\n天');
});
t('resolveHelperScript 打包环境优先解析 app.asar.unpacked，绝不返回 ASAR 虚拟路径', () => {
  const asarBase = 'C:\\App\\resources\\app.asar\\lib';
  const unpacked = path.join('C:\\App\\resources\\app.asar.unpacked', 'assets', 'win-ocr-helper.ps1');
  const resolved = resolveHelperScript('', {
    baseDir: asarBase,
    resourcesPath: 'C:\\App\\resources',
    existsSync: () => true
  });
  assert.strictEqual(resolved, unpacked);
  assert.ok(!/app\.asar[\\/]/i.test(resolved), '不应返回 app.asar 虚拟路径: ' + resolved);

  const missingUnpacked = resolveHelperScript('', {
    baseDir: asarBase,
    resourcesPath: 'C:\\App\\resources',
    existsSync: (p) => !/app\.asar\.unpacked/i.test(p)
  });
  assert.strictEqual(missingUnpacked, '');
});

/* ---------- 识别引擎闲置回收（后台内存：worker 不能永久占住几百 MB） ---------- */
async function idleTests() {
  console.log('\n== 识别引擎闲置回收 ==');

  const createIdleService = (idleMs) => {
    const paddleOcr = {
      worker: {},
      disposed: 0,
      dispose() {
        this.worker = null;
        this.disposed += 1;
      }
    };
    return new OcrService({ paddleOcr, useWinOcr: false, idleMs });
  };
  const idle = createIdleService(60);
  idle.scheduleIdle();
  await new Promise((resolve) => setTimeout(resolve, 150));
  t('闲置到点后释放 Paddle worker', () => {
    assert.strictEqual(idle.paddleOcr.disposed, 1);
    assert.strictEqual(idle.paddleOcr.worker, null);
  });

  const busy = createIdleService(60);
  busy.pending = 1;
  busy.scheduleIdle();
  await new Promise((resolve) => setTimeout(resolve, 150));
  t('仍有识别在排队时不回收', () => {
    assert.strictEqual(busy.paddleOcr.disposed, 0);
  });

  t('cancelIdle 能取消尚未触发的计时', () => {
    const service = createIdleService(60);
    service.scheduleIdle();
    assert.ok(service.idleTimer);
    service.cancelIdle();
    assert.strictEqual(service.idleTimer, null);
  });

  t('idleMs=0 表示不自动回收', () => {
    const service = createIdleService(0);
    service.scheduleIdle();
    assert.strictEqual(service.idleTimer, null);
  });

  console.log('\n== WinRT Worker 超时重启、断管隔离与临时目录清理 ==');
  function createFakeChild({ respondDelayMs = 0, hang = false, emitEpipeOnWrite = false, emitEpipeOnEnd = false, writeTempPng = false, tempDir = '', onRequest, onTempPngCreated, onEndEpipe } = {}) {
    const child = new EventEmitter();
    child.exitCode = null;
    child.killed = false;
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stdout.ref = () => {};
    child.stdout.unref = () => {};
    child.stderr = new EventEmitter();
    child.stderr.unref = () => {};
    child.unref = () => {};
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        const line = String(chunk).trim();
        if (line === 'quit') {
          if (emitEpipeOnEnd) {
            if (onEndEpipe) onEndEpipe();
            setImmediate(() => cb(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
            return;
          }
          cb();
          return;
        }
        if (emitEpipeOnWrite) {
          setImmediate(() => cb(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
          return;
        }
        const req = JSON.parse(line);
        if (onRequest) onRequest(req);
        if (writeTempPng && tempDir && fs.existsSync(tempDir)) {
          const p = path.join(tempDir, 'suira-winocr-stuck.png');
          fs.writeFileSync(p, Buffer.from('fake-png'));
          if (onTempPngCreated) onTempPngCreated(p);
        }
        cb();
        if (hang) return;
        setTimeout(() => {
          if (child.exitCode !== null) return;
          child.stdout.emit('data', JSON.stringify({
            id: req.id,
            ok: true,
            text: `ok:${req.langs}`,
            lines: [`ok:${req.langs}`],
            language: req.langs === 'eng' ? 'en-US' : 'zh-Hans-CN'
          }) + '\n');
        }, respondDelayMs);
      }
    });
    stdin.unref = () => {};
    child.stdin = stdin;
    child.kill = () => {
      child.killed = true;
      child.exitCode = 1;
      // 模拟旧进程延迟退出，验证不会误伤新进程，同时在退出后清理临时目录
      setTimeout(() => child.emit('exit', 1), 25);
    };
    setImmediate(() => {
      child.stdout.emit('data', JSON.stringify({ ready: true, language: 'zh-Hans-CN' }) + '\n');
    });
    return child;
  }

  const spawned = [];
  const seenRequests = [];
  const tempDirs = [];
  let tempPngPath = '';
  const fakeScript = path.join(tmp, 'fake-win-ocr.ps1');
  fs.writeFileSync(fakeScript, '# stub');
  const winWorker = new WinOcrWorker({
    scriptPath: fakeScript,
    timeoutMs: 45,
    forceAvailable: true,
    spawn: (_cmd, _args, opts) => {
      const idx = spawned.length;
      const td = opts?.env?.SUIRA_OCR_TMPDIR || '';
      tempDirs.push(td);
      const child = createFakeChild({
        hang: idx === 0,
        writeTempPng: idx === 0,
        tempDir: td,
        respondDelayMs: idx === 1 ? 40 : 0,
        onRequest: (req) => seenRequests.push(req),
        onTempPngCreated: (p) => { tempPngPath = p; }
      });
      spawned.push(child);
      return child;
    }
  });

  let timedOut = false;
  try {
    await winWorker.recognizeFile(fakeScript, 'chi_sim');
  } catch (err) {
    timedOut = /超时/.test(err.message);
  }
  t('OCR 超时后会终止卡死的子进程而不是继续复用', () => {
    assert.strictEqual(timedOut, true);
    assert.strictEqual(spawned.length, 1);
    assert.strictEqual(spawned[0].killed, true);
    assert.strictEqual(winWorker.child, null);
  });

  const recovered = await winWorker.recognizeFile(fakeScript, 'eng');
  // 等待旧子进程退出并完成异步目录清理
  await new Promise((r) => setTimeout(r, 80));
  t('超时重启后下次请求拉起新进程并透传 langs，且不受旧进程延迟退出影响', () => {
    assert.strictEqual(spawned.length, 2);
    assert.strictEqual(recovered.text, 'ok:eng');
    assert.strictEqual(recovered.langs, 'en-US');
    assert.strictEqual(seenRequests[0].langs, 'chi_sim');
    assert.strictEqual(seenRequests[1].langs, 'eng');
  });
  t('超时强杀子进程退出后自动清理该子进程专属临时目录与遗留预处理图', () => {
    assert.ok(tempDirs[0], '应为子进程创建专属临时目录');
    assert.ok(tempPngPath, '超时前应已实际创建遗留预处理图片');
    assert.strictEqual(fs.existsSync(tempDirs[0]), false, '超时退出后临时目录应被删除: ' + tempDirs[0]);
  });
  winWorker.kill();

  // 真实 Node Writable 异步 EPIPE：写入阶段与超时/关闭清理阶段都不能冒出未捕获异常
  let uncaughtSeen = null;
  const onUncaught = (err) => { uncaughtSeen = err; };
  process.on('uncaughtException', onUncaught);
  try {
    const epipeWriteWorker = new WinOcrWorker({
      scriptPath: fakeScript,
      timeoutMs: 120,
      forceAvailable: true,
      spawn: () => createFakeChild({ emitEpipeOnWrite: true })
    });
    let writeErr = '';
    try {
      await epipeWriteWorker.recognizeFile(fakeScript, 'chi_sim');
    } catch (err) {
      writeErr = err.message;
    }
    await new Promise((r) => setTimeout(r, 50));
    t('stdin 写入期异步 EPIPE 转为可捕获拒绝而不是未捕获异常', () => {
      assert.match(writeErr, /EPIPE|管道/);
      assert.strictEqual(uncaughtSeen, null);
      assert.strictEqual(epipeWriteWorker.child, null);
    });

    let endEpipeFired = false;
    const epipeEndWorker = new WinOcrWorker({
      scriptPath: fakeScript,
      timeoutMs: 120,
      forceAvailable: true,
      spawn: () => createFakeChild({ emitEpipeOnEnd: true, onEndEpipe: () => { endEpipeFired = true; } })
    });
    await epipeEndWorker.ensureStarted();
    epipeEndWorker.kill();
    await new Promise((r) => setTimeout(r, 50));
    t('关闭/清理期 stdin 异步 EPIPE 不抛出未捕获异常', () => {
      assert.strictEqual(endEpipeFired, true, '必须实际触发关闭期 EPIPE 注入点');
      assert.strictEqual(uncaughtSeen, null);
      assert.strictEqual(epipeEndWorker.child, null);
    });
  } finally {
    process.removeListener('uncaughtException', onUncaught);
  }

  console.log('\n== PP-OCRv4 ONNX 主引擎路由、坐标逆映射与降级 ==');
  t('PP-OCRv4 语言路由支持中英/简体/繁体/英文，拒绝非中英组合（如 jpn+kor）', () => {
    assert.strictEqual(canPaddleHandleLangs('chi_sim+eng'), true);
    assert.strictEqual(canPaddleHandleLangs('chi_sim'), true);
    assert.strictEqual(canPaddleHandleLangs('eng'), true);
    assert.strictEqual(canPaddleHandleLangs('jpn+kor'), false);
    assert.strictEqual(canPaddleHandleLangs('jpn'), false);
  });
  t('resolveBundledModelPaths 命中内置离线 PP-OCRv4 模型且路径不含 app.asar 虚拟段', () => {
    const models = resolvePaddleModels();
    assert.ok(models && models.detectionPath && models.recognitionPath && models.dictionaryPath, '缺少内置 PP-OCRv4 模型');
    assert.strictEqual(fs.existsSync(models.detectionPath), true);
    assert.strictEqual(fs.existsSync(models.recognitionPath), true);
    assert.strictEqual(fs.existsSync(models.dictionaryPath), true);
    assert.ok(!/app\.asar[\\/]/i.test(models.detectionPath));
  });
  t('行末图标只在轮廓匹配时补入，并扩展文字框', () => {
    const width = 86, height = 32;
    const png = { width, height, data: Buffer.alloc(width*height*4, 255) };
    const line = { text: '完成', mean: .96, box: [[4,4],[38,4],[38,21],[4,21]] };
    const run = () => buildPaddleBoxes({ resizedImageWidth:width, resizedImageHeight:height, texts:[line] },
      { width, height, origW:width, origH:height, scale:1, pad:0 }, png);
    assert.equal(run().text, '完成');
    function paint(rows, color) {
      png.data.fill(255);
      rows.forEach((row,y) => [...row].forEach((ch,x) => {
        if (ch === '#') png.data.set(color, 4*((y+8)*width+x+44));
      }));
    }
    paint(['....##........','.......##.....','....#..##.....','...#...##.....','..###..##.....',
      '######.#####..','#.#.#.#####.#.','..#.#.#####.#.','#...#...#...#.','.###.....###..'], [20,60,210]);
    const bike = run();
    assert.equal(bike.text, '完成 🚲');
    assert.equal(bike.boxes[0].text, bike.text);
    assert.ok(bike.boxes[0].w > .58);
    paint(['..###..###..','.##########.','############','############','############',
      '.##########.','..########..','...######...','....####....','.....##.....'], [220,30,50]);
    assert.equal(run().text, '完成 ❤️');
    paint(['.....##.....','.....##.....','....####....','############','############',
      '..########..','...######...','..########..','..###..###..','..##....##..'], [250,195,25]);
    assert.equal(run().text, '完成 ⭐');
    paint(['..########..','.##########.','############','########..##','#######..###',
      '#..###..####','##..#..#####','###...######','####.#######','############',
      '.##########.','..########..'], [12,180,70]);
    assert.equal(run().text, '完成 ✅');
    paint(Array(10).fill('############'), [220,30,50]);
    assert.equal(run().text, '完成');
    line.text = '(/)测试';
    assert.equal(run().text, '(/)测试');
  });

  // Render independent vector fixtures through the same raster boundary as
  // screenshots. The OCR model may combine two distant cells into one line.
  const sharp = require('sharp');
  const check = '<path d="M2 9l5 5L16 3" fill="none" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>';
  const bike = '<g fill="none" stroke="#376ABB" stroke-width="1.8"><circle cx="6" cy="14" r="5"/><circle cx="22" cy="14" r="5"/></g>' +
    '<path d="M6 14l6-9 4 9H6l12-8 4 8M12 5l-1-3H8m8 1h5" stroke="#DE4456" stroke-width="1.6" fill="none"/>';
  async function raster(content, scale) {
    const width=240*scale, height=32*scale;
    const svg='<svg xmlns="http://www.w3.org/2000/svg" width="'+width+'" height="'+height+'" viewBox="0 0 240 32"><rect width="240" height="32" fill="white"/>'+content+'</svg>';
    return PNG.sync.read(await sharp(Buffer.from(svg)).png().toBuffer());
  }
  function scan(png, text, x1=224) {
    const {width,height}=png, s=height/32;
    const line={text,mean:.98,box:[[6,4],[x1,4],[x1,28],[6,28]].map(([x,y])=>[x*s,y*s])};
    return buildPaddleBoxes({resizedImageWidth:width,resizedImageHeight:height,texts:[line]},
      {width,height,origW:width,origH:height,scale:1,pad:0},png);
  }
  const cells='<path fill="#242528" d="M10 8h15v16H10zM28 8h15v16H28zM185 8h15v16h-15zM203 8h15v16h-15z"/>';
  for (const scale of [1,2,3]) {
    const ink = '<path fill="#25282d" d="M60 8h13v16H60zM76 8h13v16H76z"/>';
    const dot = '<circle cx="38" cy="16" r="4"/>';
    const outside = await raster(ink+dot,scale);
    const inside = await raster(ink+dot+'<path fill="#146ade" d="M52 9h3v14h-3z"/>',scale);
    const period = await raster(ink+'<circle cx="38" cy="23" r="4"/>',scale);
    const inline = await raster(ink+dot+'<path d="M16 8h14v16H16z"/>',scale);
    const ring = await raster(ink+'<circle cx="38" cy="16" r="4" fill="none" stroke="black"/>',scale);
    function read(png, text, x=58, extra=[]) {
      const {width,height}=png;
      const line={text,mean:.98,box:[[x,4],[92,4],[92,28],[x,28]].map(([a,b])=>[a*scale,b*scale])};
      return buildPaddleBoxes({texts:[line,...extra]},
        {width,height,origW:width,origH:height,scale:1,pad:0},png);
    }
    t('恢复行首圆点并同步全文、框选和复制内容，倍率 '+scale, () => {
      const result=read(outside,'开始');
      assert.equal(result.text,'• 开始');
      assert.equal(result.boxes[0].text,result.text);
      assert.equal(result.blocks[0].text,result.text);
      assert.ok(result.boxes[0].x*240 <= 35);
      assert.ok(Math.abs((result.boxes[0].x+result.boxes[0].w)*240-92)<.01);
      assert.equal(read(inside,'·index.html',32).text,'• index.html');
      assert.equal(read(inside,'• index.html',32).text,'• index.html');
      const isolated={text:'·',mean:.93,box:[[32,10],[44,10],[44,22],[32,22]].map(([a,b])=>[a*scale,b*scale])};
      assert.equal(read(outside,'开始',58,[isolated]).text,'• 开始');
      assert.equal(read(outside,'·开始',58,[isolated]).text,'• 开始');
      const {mergeLines}=require('../src/text-spacing');
      assert.equal(mergeLines(result.text+'\n续行\n'+read(outside,'第二项').text,{ocr:true}),'• 开始续行\n• 第二项');
    });
    t('不把低位句点、行内分隔符和空心图形当成黑圆点，倍率 '+scale, () => {
      assert.equal(read(period,'文件').text,'文件');
      assert.equal(read(inline,'姓名 · 时间',14).text,'姓名 · 时间');
      assert.equal(read(inline,'时间').text,'时间');
      assert.equal(read(ring,'项目').text,'项目');
    });
  }
  for (const scale of [1,2,3]) {
    const badge=await raster(cells+'<g transform="translate(160 7)" stroke="white"><rect width="18" height="18" rx="2" stroke="none" fill="#26BE72"/>'+check+'</g>',scale);
    const tick=await raster(cells+'<g transform="translate(160 7)" stroke="#26BE72">'+check+'</g>',scale);
    const plain=await raster(cells+'<rect x="160" y="7" width="18" height="18" fill="#26BE72"/>',scale);
    const bicycle=await raster('<rect x="10" y="8" width="36" height="16"/><path d="M52 7h3v11h-3zM52 21h3v3h-3z"/><g transform="translate(66 6)">'+bike+'</g>',scale);
    t('表格内嵌 SVG 对勾、行尾自行车与标点，倍率 '+scale, () => {
      const result=scan(badge,'版本 通过');
      assert.equal(result.text,'版本 ✅ 通过');
      assert.equal(result.boxes[0].text,result.text);
      assert.equal(result.blocks[0].text,result.text);
      assert.equal(scan(badge,'版本 ✅ 通过').text,'版本 ✅ 通过');
      assert.equal(scan(badge,'版本 < 通过').text,'版本 ✅ 通过');
      assert.equal(scan(tick,'版本 通过').text,'版本 ✓ 通过');
      assert.equal(scan(plain,'a < b').text,'a < b');
      assert.equal(scan(plain,'版本 通过').text,'版本通过');
      assert.equal(scan(bicycle,'完成 g',96).text,'完成！ 🚲');
      assert.equal(scan(bicycle,'完成！',59).text,'完成！ 🚲');
      assert.equal(scan(bicycle,'Plan A',96).text,'Plan A! 🚲');
      assert.equal(scan(bicycle,'Step 2',96).text,'Step 2! 🚲');
    });
  }

  t('buildNormalizedBoxes 精确抵消 fit:contain 留白与 pad/scale 预处理并按阅读顺序排序', () => {
    // 原始 200x50 图像 -> scale=2, pad=16 -> prep 432x132
    // 假设 Detection fit:'contain' 进 432x200 -> containScale=1, containPadX=0, containPadY=34
    // 原始区域 (20, 10) -> (120, 35) 在 prep 中为 (56, 36) -> (256, 86)，在 resized 中为 (56, 70) -> (256, 120)
    const prep = { width: 432, height: 132, origW: 200, origH: 50, scale: 2, pad: 16 };
    const mapped = buildPaddleBoxes({
      resizedImageWidth: 432,
      resizedImageHeight: 200,
      texts: [
        { text: '右半段', mean: 0.98, box: [[276, 70], [376, 70], [376, 120], [276, 120]] },
        { text: '左半段', mean: 0.96, box: [[56, 70], [256, 70], [256, 120], [56, 120]] }
      ]
    }, prep);
    assert.strictEqual(mapped.text, '左半段 右半段');
    assert.strictEqual(mapped.boxes.length, 2);
    assert.strictEqual(mapped.boxes[0].text, '左半段');
    assert.ok(Math.abs(mapped.boxes[0].x - 0.1) < 0.002, 'x 应为 0.1，实际 ' + mapped.boxes[0].x);
    assert.ok(Math.abs(mapped.boxes[0].y - 0.2) < 0.002, 'y 应为 0.2，实际 ' + mapped.boxes[0].y);
    assert.ok(Math.abs(mapped.boxes[0].w - 0.5) < 0.002, 'w 应为 0.5，实际 ' + mapped.boxes[0].w);
    assert.ok(Math.abs(mapped.boxes[0].h - 0.5) < 0.002, 'h 应为 0.5，实际 ' + mapped.boxes[0].h);
  });
  t('prepareRgbaInput 对 4K 大图自动按面积均值下采样控内存并精确逆映射坐标', () => {
    const big = { width: 3840, height: 2160, data: Buffer.alloc(3840 * 2160 * 4, 240) };
    const prep = preparePaddleInput(big);
    assert.ok(prep.scale < 0.5, '4K 图应下采样，实际 scale=' + prep.scale);
    assert.ok(prep.width <= 1472 && prep.height <= 900, `下采样后尺寸应受控，实际 ${prep.width}x${prep.height}`);
    assert.ok(prep.width * prep.height <= 1_250_000, '下采样像素数应受控');
    const x0 = prep.pad + 384 * prep.scaleX;
    const y0 = prep.pad + 432 * prep.scaleY;
    const x1 = prep.pad + 1920 * prep.scaleX;
    const y1 = prep.pad + 1080 * prep.scaleY;
    const mapped = buildPaddleBoxes({
      resizedImageWidth: prep.width,
      resizedImageHeight: prep.height,
      texts: [{ text: '4K 文字', mean: 0.99, box: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]] }]
    }, prep);
    assert.strictEqual(mapped.boxes.length, 1);
    assert.ok(Math.abs(mapped.boxes[0].x - 0.1) < 0.003);
    assert.ok(Math.abs(mapped.boxes[0].y - 0.2) < 0.003);
    assert.ok(Math.abs(mapped.boxes[0].w - 0.4) < 0.003);
    assert.ok(Math.abs(mapped.boxes[0].h - 0.3) < 0.003);
  });

  const paddleFirstService = new OcrService();
  let paddleCalls = 0, paddleWinCalls = 0, paddleDisposed = false;
  paddleFirstService.paddleOcr = {
    canHandle: (langs) => canPaddleHandleLangs(langs),
    async recognizeBuffer(_buf, langs) {
      paddleCalls++;
      return { text: 'PP-OCRv4 精确识别 4e5c9f9', confidence: 99, boxes: [{ text: 'PP-OCRv4 精确识别 4e5c9f9', x: 0.1, y: 0.2, w: 0.8, h: 0.3 }], blocks: [], engine: PADDLE_OCR_ENGINE, langs, cached: false };
    },
    dispose() { paddleDisposed = true; }
  };
  paddleFirstService.winOcr = {
    unavailable: false,
    async recognizeBuffer() { paddleWinCalls++; return { text: 'winrt', boxes: [] }; },
    kill() {}
  };
  const validPngEarly = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==', 'base64');
  const paddleRes = await paddleFirstService.recognizeBuffer(validPngEarly, 'chi_sim+eng');
  await paddleFirstService.terminate();
  t('OcrService 优先调用 PP-OCRv4 离线引擎并在 terminate 时释放', () => {
    assert.strictEqual(paddleCalls, 1);
    assert.strictEqual(paddleWinCalls, 0);
    assert.strictEqual(paddleRes.engine, PADDLE_OCR_ENGINE);
    assert.strictEqual(paddleRes.text, 'PP-OCRv4 精确识别 4e5c9f9');
    assert.strictEqual(paddleDisposed, true);
  });

  const paddleFailService = new OcrService();
  let pfPaddle = 0, pfWin = 0;
  paddleFailService.paddleOcr = {
    canHandle: () => true,
    async recognizeBuffer() { pfPaddle++; throw new Error('onnx init failed'); },
    dispose() {}
  };
  paddleFailService.winOcr = {
    unavailable: false,
    async recognizeBuffer(_b, langs) { pfWin++; return { text: 'WinRT 降级成功', langs, boxes: [] }; },
    kill() {}
  };
  const pfRes = await paddleFailService.recognizeBuffer(validPngEarly, 'chi_sim+eng');
  await paddleFailService.terminate();
  t('PP-OCRv4 异常时自动无缝降级到 WinRT OCR', () => {
    assert.strictEqual(pfPaddle, 1);
    assert.strictEqual(pfWin, 1);
    assert.strictEqual(pfRes.text, 'WinRT 降级成功');
  });

  const validPng = makeTestPng(100, 80);
  const bothFail = new OcrService({
    paddleOcr: { canHandle: canPaddleHandleLangs, async recognizeBuffer() { throw new Error('onnx init failed'); } },
    winOcr: { async recognizeBuffer() { throw new Error('language-unavailable'); } }
  });
  await assert.rejects(bothFail.recognizeBuffer(validPng), (error) => {
    assert.match(error.message, /图片文字识别失败/);
    assert.deepStrictEqual(error.cause.errors.map((err) => err.message), ['onnx init failed', 'language-unavailable']);
    return true;
  });
  await assert.rejects(bothFail.recognizeBuffer(validPng, 'jpn+kor'), /没有可用的文字识别引擎/);
  t('两项引擎失败或不支持所选语言时返回中文错误', () => {});

  let fileCalls = 0;
  let fileFallbackCalls = 0;
  const filePath = path.join(tmp, 'image.png');
  fs.writeFileSync(filePath, validPng);
  const fileService = new OcrService({
    paddleOcr: {
      canHandle: () => true,
      async recognizeFile(input, langs) {
        assert.strictEqual(input, filePath);
        assert.strictEqual(langs, 'eng');
        fileCalls++;
        return { text: '', boxes: [] };
      }
    },
    winOcr: {
      async recognizeFile(input, langs) {
        assert.strictEqual(input, filePath);
        assert.strictEqual(langs, 'eng');
        fileFallbackCalls++;
        return { text: 'WinRT 文件结果', boxes: [], cached: false };
      }
    }
  });
  const fileResult = await fileService.recognizeFile(filePath, 'eng');
  const cachedFileResult = await fileService.recognizeBuffer(validPng, 'eng');
  t('Paddle 文件识别为空后试 WinRT，文件和缓冲区共享同一内容缓存', () => {
    assert.strictEqual(fileResult.text, 'WinRT 文件结果');
    assert.deepStrictEqual(cachedFileResult, { ...fileResult, cached: true });
    assert.strictEqual(fileCalls, 1);
    assert.strictEqual(fileFallbackCalls, 1);
  });
  assert.ok(fileService.resultCache.bytes > 0);
  await fileService.terminate();
  assert.equal(fileService.resultCache.bytes,0);
  const emptyService = new OcrService({
    paddleOcr: {
      canHandle: () => true,
      async recognizeBuffer() { return { engine: PADDLE_OCR_ENGINE, text: '', boxes: [] }; }
    },
    useWinOcr: false
  });
  const emptyResult = await emptyService.recognizeBuffer(validPng);
  t('成功识别的空白图片返回空结果', () => {
    assert.deepStrictEqual(emptyResult.boxes, []);
    assert.strictEqual(emptyResult.text, '');
  });

  let notifyStarted;
  let finishPaddle;
  let cancelledWinCalls = 0;
  const paddleStarted = new Promise((resolve) => { notifyStarted = resolve; });
  const cancelledService = new OcrService({
    paddleOcr: {
      canHandle: () => true,
      recognizeBuffer: () => new Promise((_, reject) => {
        finishPaddle = reject;
        notifyStarted();
      }),
      dispose() { finishPaddle(new Error('Paddle stopped')); }
    },
    winOcr: { async recognizeBuffer() { cancelledWinCalls++; } }
  });
  const running = assert.rejects(cancelledService.recognizeBuffer(validPng), /文字识别已停止/);
  const queued = assert.rejects(cancelledService.recognizeBuffer(validPng), /文字识别已停止/);
  await paddleStarted;
  await cancelledService.terminate();
  await Promise.all([running, queued]);
  t('终止服务取消进行中及排队的识别，避免重启 WinRT', () => {
    assert.strictEqual(cancelledWinCalls, 0);
  });

  const damaged = Buffer.from(validPng);
  damaged[damaged.length - 1] ^= 1;
  t('validatePngBuffer 接受有效图片并拒绝截断、错误签名和 CRC 损坏', () => {
    assert.doesNotThrow(() => validatePngBuffer(validPng));
    assert.throws(() => validatePngBuffer(Buffer.from('not PNG')), /PNG 格式/);
    assert.throws(() => validatePngBuffer(validPng.subarray(0, -2)), /PNG/);
    assert.throws(() => validatePngBuffer(damaged), /校验失败/);
  });
  await assert.rejects(fileService.recognizeBuffer(damaged, 'eng'), /校验失败/);

  const cacheDir = path.join(tmp, 'tessdata-cache');
  const otherDir = path.join(tmp, 'other-cache');
  const fileParent = path.join(tmp, 'ordinary-file');
  const otherFile = path.join(fileParent, 'tessdata-cache');
  const linkParent = path.join(tmp, 'linked-dir');
  const cacheLink = path.join(linkParent, 'tessdata-cache');
  for (const dir of [cacheDir, otherDir, fileParent, linkParent]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(cacheDir, 'chi_sim.traineddata'), 'legacy');
  fs.writeFileSync(path.join(otherDir, 'keep.txt'), 'keep');
  fs.writeFileSync(otherFile, 'keep');
  fs.symlinkSync(otherDir, cacheLink, 'junction');
  await Promise.all([cacheDir, otherDir, otherFile, cacheLink].map(cleanupLegacyTessdataCache));
  await cleanupLegacyTessdataCache(cacheDir);
  t('旧语言缓存清理只删除同名目录，保留普通文件、其他目录和目录链接', () => {
    assert.strictEqual(fs.existsSync(cacheDir), false);
    assert.strictEqual(fs.readFileSync(path.join(otherDir, 'keep.txt'), 'utf8'), 'keep');
    assert.strictEqual(fs.readFileSync(otherFile, 'utf8'), 'keep');
    assert.ok(fs.lstatSync(cacheLink).isSymbolicLink());
  });

  fs.mkdirSync(cacheDir);
  fs.writeFileSync(path.join(cacheDir, 'eng.traineddata'), 'legacy');
  new OcrService({ cachePath: cacheDir });
  for (let attempts = 0; attempts < 20 && fs.existsSync(cacheDir); attempts++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  t('构造 OCR 服务时异步清理已配置的旧语言缓存', () => {
    assert.strictEqual(fs.existsSync(cacheDir), false);
  });

  const { findSensitiveBoxes } = require('../lib/privacy-redact');
  // 回归：字符框不完整（缺少首尾字符框）时，必须退回到相交的完整词框，绝不漏遮两端
  const partialSymMatches = findSensitiveBoxes([{
    text: '联系邮箱 alice@example.com',
    x: 0.02, y: 0.2, w: 0.84, h: 0.3,
    words: [
      { start: 0, end: 4, x: 0.02, y: 0.2, w: 0.48, h: 0.3 },
      { start: 5, end: 22, x: 0.52, y: 0.2, w: 0.34, h: 0.3 }
    ],
    // 刻意漏掉首尾各 3 个字符的 symbol 框
    symbols: [
      { start: 8, end: 19, x: 0.58, y: 0.2, w: 0.22, h: 0.3 }
    ]
  }]);
  t('字符坐标缺失首尾时回退到完整相交词框，确保不漏遮敏感两端', () => {
    assert.strictEqual(partialSymMatches.length, 1);
    assert.ok(partialSymMatches[0].x <= 0.52, '左缘应覆盖完整词框 0.52，实际: ' + partialSymMatches[0].x);
    assert.ok(partialSymMatches[0].x + partialSymMatches[0].w >= 0.86, '右缘应覆盖完整词框 0.86');
  });

  // 回归：字符框与词框均不完整时，保守覆盖整行框，不做字符比例猜测
  const incompleteBothMatches = findSensitiveBoxes([{
    text: '联系邮箱 alice@example.com',
    x: 0.04, y: 0.2, w: 0.84, h: 0.3,
    words: [
      { start: 5, end: 15, x: 0.52, y: 0.2, w: 0.20, h: 0.3 }
    ],
    symbols: [
      { start: 8, end: 12, x: 0.58, y: 0.2, w: 0.08, h: 0.3 }
    ]
  }]);
  t('字符与词坐标均不完整时保守覆盖整行框，杜绝字符比例估算漏遮', () => {
    assert.strictEqual(incompleteBothMatches.length, 1);
    assert.ok(incompleteBothMatches[0].x <= 0.04, '左缘应覆盖整行起点 0.04，实际: ' + incompleteBothMatches[0].x);
    assert.ok(incompleteBothMatches[0].x + incompleteBothMatches[0].w >= 0.88, '右缘应覆盖整行终点 0.88');
  });

  // 临时目录清理：EBUSY 重试、同路径去重（并发 kill 不重复删）、持续失败上报，以及 recognizeBuffer 输入 PNG 纳入清理重试与诊断
  const cleanupGuard = setInterval(() => {}, 100);
  try {
    let ebusyAttempts = 0;
    const retryDiags = [];
    const retryWorker = new WinOcrWorker({
      scriptPath: fakeScript,
      forceAvailable: true,
      cleanupRetries: 3,
      cleanupRetryDelayMs: 12,
      onDiagnostic: (area, err, meta) => retryDiags.push({ area, code: err?.code, dir: meta?.dir }),
      rm: async (dir, opts) => {
        ebusyAttempts += 1;
        if (ebusyAttempts < 3) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
        return fs.promises.rm(dir, opts);
      }
    });
    const retryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-ebusy-ok-'));
    const p1 = retryWorker._cleanupTempDir(retryDir);
    // 清理进行中并发调用 kill()，应共用同一次在途清理，不启动第二次删除也不误报 EBUSY
    retryWorker.kill();
    const retryOk = await p1;
    t('临时目录清理遇 EBUSY 有限重试，并发 kill() 共用同一在途清理不重复删不误报', () => {
      assert.strictEqual(retryOk, true);
      assert.strictEqual(ebusyAttempts, 3);
      assert.strictEqual(retryDiags.length, 0);
      assert.strictEqual(fs.existsSync(retryDir), false);
      assert.strictEqual(retryWorker.pendingCleanupDirs.has(retryDir), false);
      assert.strictEqual(retryWorker.lastCleanupError, null);
    });

    const diagLogs = [];
    const failCleanWorker = new WinOcrWorker({
      scriptPath: fakeScript,
      forceAvailable: true,
      cleanupRetries: 2,
      cleanupRetryDelayMs: 5,
      onDiagnostic: (area, err, meta) => diagLogs.push({ area, code: err?.code, dir: meta?.dir }),
      rm: async () => { throw Object.assign(new Error('still busy'), { code: 'EBUSY' }); }
    });
    const stuckDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-ebusy-fail-'));
    const stuckOk = await failCleanWorker._cleanupTempDir(stuckDir);
    t('临时目录重试后仍失败时保留记录并上报诊断，不静默吞错', () => {
      assert.strictEqual(stuckOk, false);
      assert.strictEqual(failCleanWorker.pendingCleanupDirs.has(stuckDir), true);
      assert.strictEqual(failCleanWorker.lastCleanupError?.dir, stuckDir);
      assert.strictEqual(diagLogs.length, 1);
      assert.strictEqual(diagLogs[0].area, 'win-ocr-cleanup');
      assert.strictEqual(diagLogs[0].code, 'EBUSY');
    });
    fs.rmSync(stuckDir, { recursive: true, force: true });

    // recognizeBuffer 超时且输入 PNG 遇到 EBUSY 时，输入 PNG 同样进入重试、补清理队列与诊断上报
    const bufCleanDiags = [];
    const bufRmCalls = [];
    const bufFailWorker = new WinOcrWorker({
      scriptPath: fakeScript,
      timeoutMs: 30,
      forceAvailable: true,
      cleanupRetries: 2,
      cleanupRetryDelayMs: 5,
      onDiagnostic: (area, err, meta) => bufCleanDiags.push({ area, code: err?.code, dir: meta?.dir }),
      spawn: () => createFakeChild({ hang: true }),
      rm: async (target, opts) => {
        bufRmCalls.push(target);
        if (target.endsWith('.png')) throw Object.assign(new Error('input png busy'), { code: 'EBUSY' });
        return fs.promises.rm(target, opts);
      }
    });
    let bufTimedOut = false;
    try {
      await bufFailWorker.recognizeBuffer(validPng, 'chi_sim');
    } catch (err) {
      bufTimedOut = /超时/.test(err.message);
    }
    const pngPath = bufRmCalls.find((p) => p.endsWith('.png'));
    const pngRmCount = bufRmCalls.filter((p) => p === pngPath).length;
    t('recognizeBuffer 超时后输入 PNG 遇 EBUSY 纳入有限重试、补清理队列并上报诊断', () => {
      assert.strictEqual(bufTimedOut, true);
      assert.ok(pngPath, '应尝试清理输入 PNG');
      assert.strictEqual(pngRmCount, 3, '应执行首次 + 2 次重试');
      assert.strictEqual(bufFailWorker.pendingCleanupDirs.has(pngPath), true);
      assert.ok(bufCleanDiags.some((d) => d.dir === pngPath && d.code === 'EBUSY'));
    });
    if (pngPath) fs.rmSync(pngPath, { force: true });
    bufFailWorker.kill();

    // writeFile 部分写入后报 ENOSPC 时，finally 仍必须清理残片（并在遇 EBUSY 时重试、入队与上报诊断）
    const enospcDiags = [];
    const enospcRmCalls = [];
    let enospcWrittenPath = '';
    const enospcWorker = new WinOcrWorker({
      scriptPath: fakeScript,
      forceAvailable: true,
      cleanupRetries: 1,
      cleanupRetryDelayMs: 5,
      onDiagnostic: (area, err, meta) => enospcDiags.push({ area, code: err?.code, dir: meta?.dir }),
      writeFile: async (target) => {
        enospcWrittenPath = target;
        fs.writeFileSync(target, Buffer.from('partial'));
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      },
      rm: async (target) => {
        enospcRmCalls.push(target);
        throw Object.assign(new Error('locked fragment'), { code: 'EBUSY' });
      }
    });
    let writeFailed = false;
    try {
      await enospcWorker.recognizeBuffer(validPng, 'chi_sim');
    } catch (err) {
      writeFailed = err.code === 'ENOSPC';
    }
    t('recognizeBuffer 写入临时 PNG 失败（ENOSPC）后仍触发残片清理、重试入队与诊断上报', () => {
      assert.strictEqual(writeFailed, true);
      assert.ok(enospcWrittenPath);
      assert.strictEqual(enospcRmCalls.filter((p) => p === enospcWrittenPath).length, 2);
      assert.strictEqual(enospcWorker.pendingCleanupDirs.has(enospcWrittenPath), true);
      assert.ok(enospcDiags.some((d) => d.dir === enospcWrittenPath && d.code === 'EBUSY'));
    });
    if (enospcWrittenPath) fs.rmSync(enospcWrittenPath, { force: true });
  } finally {
    clearInterval(cleanupGuard);
  }

}

async function paddleWorkerTests() {
  const released = [];
  const threads = [];
  const disposeReplies = [];
  // Instrument the real native session inside each dedicated worker and run the production entry point.
  function createObservedWorker(filename, options) {
    const thread = new Worker(`
      const { workerData, parentPort } = require('node:worker_threads');
      const { createRequire } = require('node:module');
      const requireFromWorker = createRequire(workerData.filename);
      const requireFromOcr = createRequire(requireFromWorker.resolve('@gutenye/ocr-node'));
      const { InferenceSession } = requireFromOcr('onnxruntime-node');
      const create = InferenceSession.create;
      InferenceSession.create = async function (modelPath, ...args) {
        const session = await create.call(this, modelPath, ...args);
        const release = session.release.bind(session);
        session.release = async () => {
          await release();
          parentPort.postMessage({ released: modelPath });
        };
        return session;
      };
      require(workerData.filename);
    `, { eval: true, workerData: { ...options.workerData, filename } });
    thread.on('message', (message) => {
      if (message.released) released.push(message.released);
      else if (message.id && message.result === undefined && !message.error) disposeReplies.push(message.id);
    });
    threads.push(thread);
    return thread;
  }

  const actual = new PaddleOcrEngine();
  const png = makeTestPng(180, 96);
  const pendingResult = actual.recognizeBuffer(png, 'eng');
  await Promise.resolve();
  const child = actual.worker.thread;
  assert.ok(child.pid && child.pid !== process.pid);
  const first = await pendingResult;
  await actual.dispose();
  t('默认入口实际在独立进程中完成 PNG 解码和离线 ONNX 推理并退出', () => {
    assert.strictEqual(first.engine, PADDLE_OCR_ENGINE);
    assert.strictEqual(first.langs, 'eng');
    assert.deepStrictEqual(first.boxes, []);
    assert.ok(child.exitCode !== null || child.signalCode);
    assert.strictEqual(actual.worker, null);
  });

  const engine = new PaddleOcrEngine({ createWorker: createObservedWorker });
  const expectedPng = Buffer.from(png);
  const source = Buffer.concat([Buffer.from([1, 2]), png, Buffer.from([3])]);
  const view = source.subarray(2, -1);
  try {
    const [english, chinese] = await Promise.all([
      engine.recognizeBuffer(view, 'eng'),
      engine.recognizeBuffer(view, 'chi_sim')
    ]);
    assert.strictEqual(english.langs, 'eng');
    assert.strictEqual(chinese.langs, 'chi_sim');
    assert.deepStrictEqual(view, expectedPng);
    assert.strictEqual(threads.length, 1);
    await assert.rejects(engine.recognizeBuffer(Buffer.from('invalid PNG')), /PNG|file/i);
    assert.strictEqual((await engine.recognizeBuffer(view)).engine, PADDLE_OCR_ENGINE);
    const exit = once(threads[0], 'exit');
    const disposing = engine.dispose();
    assert.strictEqual(engine.dispose(), disposing);
    await disposing;
    await exit;
    t('并发调用复用线程、原始 Buffer 不被转移，销毁前释放两个原生会话', () => {
      assert.strictEqual(threads[0].threadId, -1);
      assert.strictEqual(disposeReplies.length, 1);
      assert.deepStrictEqual(released.splice(0).sort(), [
        resolvePaddleModels().detectionPath,
        resolvePaddleModels().recognitionPath
      ].sort());
    });
    await engine.recognizeBuffer(view);
    assert.strictEqual(threads.length, 2, '销毁后下一次识别重新建线程');
  } finally {
    await engine.dispose();
  }

  released.length = 0;
  const models = { ...resolvePaddleModels(), recognitionPath: path.join(tmp, 'missing-rec.onnx') };
  const partial = new PaddleOcrEngine({ models, createWorker: createObservedWorker });
  try {
    await assert.rejects(partial.recognizeBuffer(png), /missing-rec\.onnx/);
    t('识别模型初始化失败时释放先前建好的检测会话', () => {
      assert.deepStrictEqual(released, [models.detectionPath]);
    });
  } finally {
    await partial.dispose();
  }

  const stalledThreads = [];
  const stalled = new PaddleOcrEngine({
    timeoutMs: 75,
    createWorker() {
      const thread = new Worker("require('node:worker_threads').parentPort.on('message', () => {})", { eval: true });
      stalledThreads.push(thread);
      return thread;
    }
  });
  await assert.rejects(stalled.recognizeBuffer(png), /超时/);
  const exit = once(stalledThreads[0], 'exit');
  await stalled.dispose();
  await exit;
  t('识别及销毁无响应时按限时退出 worker', () => {
    assert.strictEqual(stalledThreads[0].threadId, -1);
    assert.strictEqual(stalled.worker, null);
  });

  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const cancelled = new PaddleOcrEngine({
    createWorker() {
      const thread = new Worker(`
        const { parentPort } = require('node:worker_threads');
        parentPort.on('message', ({ id, type }) => {
          parentPort.postMessage(type === 'recognize' ? { started: true } : { id });
        });
      `, { eval: true });
      thread.on('message', (message) => { if (message.started) markStarted(); });
      return thread;
    }
  });
  const pending = [cancelled.recognizeBuffer(png), cancelled.recognizeBuffer(png)];
  const rejected = Promise.all(pending.map((result) => assert.rejects(result, /识别已停止/)));
  await started;
  const cancelledThread = cancelled.worker.thread;
  await cancelled.dispose();
  await rejected;
  t('大写字母的底部笔画不应形成词内空格，仍应恢复漏识别的词间空格', () => {
    const width = 66, height = 32;
    const data = Buffer.alloc(width * height * 4, 255);
    for (const x of [4, 16, 39, 51]) {
      for (let y = 5; y < 27; y++) {
        const start = (y * width + x) * 4;
        data.fill(0, start, start + (y >= 24 ? 10 : 3) * 4);
      }
    }
    const chars = [8, 20, 43, 55].map(t => ({ ch: 'L', t }));
    const result = restoreSpacesFromPixels({ width, height, data }, chars, width);
    assert.strictEqual(result.text, 'LL LL');
    assert.deepEqual(result.wordSpans.map(span => [span.start, span.end]), [[0, 2], [3, 5]]);
  });

  t('restoreSpacesFromPixels 依据真实像素留白与 CTC 时序恢复英文词间距并生成词框', () => {
    const w = 180;
    const h = 24;
    const makeLineImg = (darkBg) => {
      const data = Buffer.alloc(w * h * 4, darkBg ? 24 : 255);
      for (let i = 3; i < data.length; i += 4) data[i] = 255;
      const paint = (x0, x1) => {
        for (let y = 5; y < 19; y++) {
          for (let x = x0; x < x1; x++) {
            const off = (y * w + x) * 4;
            data[off] = data[off + 1] = data[off + 2] = darkBg ? 240 : 20;
          }
        }
      };
      // "Every" (x=6..46), 7px space, "few" (x=53..77), 7px space, ".claude" (x=84..140)
      paint(6, 46);
      paint(53, 77);
      paint(84, 140);
      return { width: w, height: h, data };
    };
    const chars = [
      { ch: 'E', t: 2 }, { ch: 'v', t: 4 }, { ch: 'e', t: 6 }, { ch: 'r', t: 8 }, { ch: 'y', t: 10 },
      { ch: 'f', t: 14 }, { ch: 'e', t: 16 }, { ch: 'w', t: 18 },
      { ch: '.', t: 21 }, { ch: 'c', t: 23 }, { ch: 'l', t: 25 }, { ch: 'a', t: 27 }, { ch: 'u', t: 29 }, { ch: 'd', t: 31 }, { ch: 'e', t: 33 }
    ];
    for (const darkBg of [false, true]) {
      const restored = restoreSpacesFromPixels(makeLineImg(darkBg), chars, 45);
      assert.strictEqual(restored.text, 'Every few .claude');
      assert.strictEqual(restored.wordSpans.length, 3);
      assert.strictEqual(restored.text.slice(restored.wordSpans[0].start, restored.wordSpans[0].end), 'Every');
      assert.strictEqual(restored.text.slice(restored.wordSpans[2].start, restored.wordSpans[2].end), '.claude');
    }
    assert.strictEqual(fixStandaloneEnglishPronounL('until l confirm.'), 'until I confirm.');
    assert.strictEqual(fixStandaloneEnglishPronounL('ls -l /tmp'), 'ls -l /tmp');

    const pad32 = preparePaddleInput({ width: 750, height: 850, data: Buffer.alloc(750 * 850 * 4, 255) });
    assert.strictEqual(pad32.width % 32, 0);
    assert.strictEqual(pad32.height % 32, 0);
    assert.strictEqual(pad32.pad, 16);

    // Column-safe horizontal grouping keeps distant sidebar/table columns separate while merging adjacent fragments
    const grouped = groupRecognizedLinesSafe([
      { mean: 0.98, text: '左侧栏', box: [[10, 100], [80, 100], [80, 120], [10, 120]] },
      { mean: 0.99, text: '正文前段', box: [[260, 100], [420, 100], [420, 120], [260, 120]] },
      { mean: 0.97, text: '正文后段', box: [[432, 100], [560, 100], [560, 120], [432, 120]] },
      { mean: 0.96, text: '右侧栏', box: [[720, 100], [820, 100], [820, 120], [720, 120]] }
    ]);
    assert.deepStrictEqual(grouped.map((g) => g.text), ['左侧栏', '正文前段 正文后段', '右侧栏']);

    // Full-res line recrop expands edge margin without invading a neighboring box on the same row
    const pngSample = { width: 400, height: 100, data: Buffer.alloc(400 * 100 * 4, 255) };
    const prepSample = { width: 400, height: 100, origW: 400, origH: 100, scale: 1, scaleX: 1, scaleY: 1, pad: 0 };
    const leftBox = [[20, 30], [120, 30], [120, 50], [20, 50]];
    const rightBox = [[126, 30], [240, 30], [240, 50], [126, 50]];
    const cropped = recropLineFromOriginal(pngSample, leftBox, prepSample, 400, 100, [leftBox, rightBox]);
    assert.ok(cropped && cropped.origX0 < 20 && cropped.origX1 <= 123, '右扩不得侵入邻框: ' + JSON.stringify(cropped));
  });

  t('WinOcrWorker 合并英文字母假断词并修正中文模型识别英文时的 0/O 与全角标点', () => {
    const worker = new WinOcrWorker({ useNativeDll: false, forceAvailable: true });
    const formatted = worker._formatResult({
      width: 750,
      height: 850,
      language: 'zh-Hans-CN',
      lines: ['Eve ry few months ， M0dels st0 p 20 ％'],
      boxes: [{
        x: 0.02, y: 0.02, w: 0.9, h: 0.025,
        text: 'Eve ry few months ， M0dels st0 p 20 ％',
        words: [
          { text: 'Eve', x: 0.02, y: 0.02, w: 0.044, h: 0.02 },
          { text: 'ry', x: 0.066, y: 0.02, w: 0.024, h: 0.02 },
          { text: 'few', x: 0.098, y: 0.02, w: 0.048, h: 0.02 },
          { text: 'months', x: 0.155, y: 0.02, w: 0.10, h: 0.02 },
          { text: '，', x: 0.257, y: 0.028, w: 0.005, h: 0.008 },
          { text: 'M0dels', x: 0.271, y: 0.02, w: 0.096, h: 0.02 },
          { text: 'st0', x: 0.376, y: 0.02, w: 0.04, h: 0.02 },
          { text: 'p', x: 0.419, y: 0.02, w: 0.014, h: 0.02 },
          { text: '20', x: 0.443, y: 0.02, w: 0.034, h: 0.02 },
          { text: '％', x: 0.479, y: 0.02, w: 0.023, h: 0.02 }
        ]
      }]
    });
    assert.strictEqual(formatted.text, 'Every few months, Models stop 20%');
    // Hex hash / code token must not be altered
    const codeFormatted = worker._formatResult({
      width: 600,
      height: 100,
      language: 'zh-Hans-CN',
      lines: ['commit 4e5c9f9 0x10 v2.0'],
      boxes: [{
        x: 0.02, y: 0.2, w: 0.5, h: 0.2,
        text: 'commit 4e5c9f9 0x10 v2.0',
        words: [
          { text: 'commit', x: 0.02, y: 0.2, w: 0.08, h: 0.2 },
          { text: '4e5c9f9', x: 0.115, y: 0.2, w: 0.09, h: 0.2 },
          { text: '0x10', x: 0.22, y: 0.2, w: 0.05, h: 0.2 },
          { text: 'v2.0', x: 0.285, y: 0.2, w: 0.05, h: 0.2 }
        ]
      }]
    });
    assert.strictEqual(codeFormatted.text, 'commit 4e5c9f9 0x10 v2.0');
  });

  t('主动销毁取消进行中与排队的识别并退出线程', () => {
    assert.strictEqual(cancelledThread.threadId, -1);
    assert.strictEqual(cancelled.worker, null);
  });
}

idleTests().then(paddleWorkerTests).finally(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
}).then(() => {
  console.log('\n========== ' + pass + ' 通过 / ' + fail + ' 失败 ==========');
  process.exitCode = fail ? 1 : 0;
}).catch((error) => {
  console.error('FAIL ' + (error && error.stack ? error.stack : error));
  process.exitCode = 1;
});
