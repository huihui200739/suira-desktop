'use strict';
const PROJECT_ROOT = require('node:path').resolve(__dirname, '..');

/*
 * OCR 语言缓存预热测试（不启动 Electron、不跑真正识别）。
 *
 * 背景：tesseract.js 用 is-electron 判断环境，在 Electron 主进程里会把本地
 * langPath 当成 URL 去 fetch，报 "Only absolute URLs are supported" 并让
 * createWorker 永远等不到就绪（截图提字一直转圈）。OcrService 现在先把
 * 随应用附带的 .traineddata.gz 解压进 cachePath，缓存命中就不会再走 fetch。
 *
 * 用法：node test-ocr.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const { EventEmitter } = require('events');
const { Writable } = require('stream');
const { OcrService, ENGINE_VERSION } = require('../lib/ocr');
const { WinOcrWorker, postProcessOcrText, resolveHelperScript } = require('../lib/win-ocr');
const {
  PaddleOcrEngine,
  PADDLE_OCR_ENGINE,
  canHandleLangs: canPaddleHandleLangs,
  prepareRgbaInput: preparePaddleInput,
  buildNormalizedBoxes: buildPaddleBoxes,
  resolveBundledModelPaths: resolvePaddleModels
} = require('../lib/paddle-ocr');

let pass = 0, fail = 0;
const t = (name, fn) => {
  try { fn(); console.log('  PASS  ' + name); pass++; }
  catch (e) { console.log('  FAIL  ' + name + ' -> ' + e.message); fail++; }
};

const tmp = path.join(os.tmpdir(), 'suira-ocr-' + process.pid + '-' + Date.now());
const langDir = path.join(tmp, 'assets');
const cacheDir = path.join(tmp, 'cache');
fs.mkdirSync(langDir, { recursive: true });
fs.mkdirSync(cacheDir, { recursive: true });
fs.writeFileSync(path.join(langDir, 'eng.traineddata.gz'), zlib.gzipSync(Buffer.from('fake-dict-eng')));
fs.writeFileSync(path.join(langDir, 'chi_sim.traineddata.gz'), zlib.gzipSync(Buffer.from('fake-dict-chi')));

const service = new OcrService({ langPath: langDir, cachePath: cacheDir });

console.log('\n== 语言缓存预热 ==');
t('首次预热把 .gz 解压成 tesseract 认的缓存文件', () => {
  const prepared = service.prepareLanguageCache('eng');
  assert.deepStrictEqual(prepared, ['eng']);
  assert.strictEqual(fs.readFileSync(path.join(cacheDir, 'eng.traineddata'), 'utf8'), 'fake-dict-eng');
});
t('多语言（chi_sim+eng）都预热', () => {
  const prepared = service.prepareLanguageCache('chi_sim+eng');
  assert.deepStrictEqual(prepared.sort(), ['chi_sim', 'eng']);
  assert.strictEqual(fs.readFileSync(path.join(cacheDir, 'chi_sim.traineddata'), 'utf8'), 'fake-dict-chi');
});
t('缓存命中后不重复解压（源文件变了也不覆盖）', () => {
  fs.writeFileSync(path.join(langDir, 'eng.traineddata.gz'), zlib.gzipSync(Buffer.from('changed-dict')));
  service.prepareLanguageCache('eng');
  assert.strictEqual(fs.readFileSync(path.join(cacheDir, 'eng.traineddata'), 'utf8'), 'fake-dict-eng');
});
t('缓存文件为空时按未命中重建', () => {
  fs.writeFileSync(path.join(cacheDir, 'eng.traineddata'), '');
  fs.writeFileSync(path.join(langDir, 'eng.traineddata.gz'), zlib.gzipSync(Buffer.from('rebuilt-dict')));
  service.prepareLanguageCache('eng');
  assert.strictEqual(fs.readFileSync(path.join(cacheDir, 'eng.traineddata'), 'utf8'), 'rebuilt-dict');
});
t('缺少语言包时给出可读错误', () => {
  assert.throws(() => service.prepareLanguageCache('jpn'), /缺少离线语言包 jpn/);
});
t('空语言参数报错', () => {
  assert.throws(() => service.prepareLanguageCache(''), /没有指定 OCR 语言/);
});
t('未配置语言包目录时报错', () => {
  assert.throws(() => new OcrService({}).prepareLanguageCache('eng'), /未配置/);
});
t('损坏的 gz 不会被静默吞掉', () => {
  fs.writeFileSync(path.join(langDir, 'bad.traineddata.gz'), Buffer.from('not-gzip'));
  assert.throws(() => service.prepareLanguageCache('bad'));
});

console.log('\n== 随应用附带的真实语言包 ==');
for (const lang of ['chi_sim', 'eng']) {
  t(`assets/tessdata/${lang}.traineddata.gz 存在且是 gzip`, () => {
    const file = path.join(PROJECT_ROOT, 'assets', 'tessdata', `${lang}.traineddata.gz`);
    assert.ok(fs.existsSync(file), '缺少 ' + file);
    const size = fs.statSync(file).size;
    assert.ok(size > 1024 * 1024, `${lang} 语言包过小：${size}`);
    const head = fs.readFileSync(file).subarray(0, 2);
    assert.strictEqual(head[0], 0x1f);
    assert.strictEqual(head[1], 0x8b);
  });
}
t('ENGINE_VERSION 标明引擎与语言包版本', () => {
  assert.match(ENGINE_VERSION, /tesseract\.js@\d/);
  assert.match(ENGINE_VERSION, /tessdata/);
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

  const fakeWorker = { terminated: false, async terminate() { this.terminated = true; } };
  const idle = new OcrService({ langPath: langDir, cachePath: cacheDir, idleMs: 60 });
  idle.worker = fakeWorker;
  idle.workerLangs = 'eng';
  idle.scheduleIdle();
  await new Promise((resolve) => setTimeout(resolve, 150));
  t('闲置到点后 worker 被 terminate（把 ~230MB 还回去）', () => {
    assert.strictEqual(fakeWorker.terminated, true);
  });
  t('terminate 后 worker 引用清空，下次识别会重建', () => {
    assert.strictEqual(idle.worker, null);
    assert.strictEqual(idle.workerLangs, '');
  });

  const busyWorker = { terminated: false, async terminate() { this.terminated = true; } };
  const busy = new OcrService({ langPath: langDir, cachePath: cacheDir, idleMs: 60 });
  busy.worker = busyWorker;
  busy.workerLangs = 'eng';
  busy.pending = 1; // 队列里还有识别任务
  busy.scheduleIdle();
  await new Promise((resolve) => setTimeout(resolve, 150));
  t('仍有识别在排队（pending>0）时不回收', () => {
    assert.strictEqual(busyWorker.terminated, false);
  });

  t('cancelIdle 能取消尚未触发的计时', () => {
    const service2 = new OcrService({ langPath: langDir, cachePath: cacheDir, idleMs: 60 });
    service2.worker = { terminate: async () => {} };
    service2.workerLangs = 'eng';
    service2.scheduleIdle();
    assert.ok(service2.idleTimer, '应当已有计时器');
    service2.cancelIdle();
    assert.strictEqual(service2.idleTimer, null);
  });

  t('idleMs=0 表示不自动回收（显式关闭）', () => {
    const service3 = new OcrService({ langPath: langDir, cachePath: cacheDir, idleMs: 0 });
    service3.worker = { terminate: async () => {} };
    service3.workerLangs = 'eng';
    service3.scheduleIdle();
    assert.strictEqual(service3.idleTimer, null);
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

  const paddleFirstService = new OcrService({ langPath: langDir, cachePath: cacheDir });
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

  const paddleFailService = new OcrService({ langPath: langDir, cachePath: cacheDir });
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

  console.log('\n== WinRT 语言包缺失与双语降级 ==');
  const fallbackService = new OcrService({ langPath: langDir, cachePath: cacheDir, usePaddleOcr: false });
  let winOcrLangReceived = '';
  let tesseractLangReceived = '';
  fallbackService.winOcr = {
    unavailable: false,
    async recognizeFile(_p, langs) {
      winOcrLangReceived = langs;
      throw new Error('language-unavailable:' + langs);
    },
    kill() {}
  };
  // 通过覆盖 worker（保持原型 ensureWorker）验证 WinRT 报错后自动走 Tesseract
  fallbackService.worker = {
    async recognize() {
      tesseractLangReceived = fallbackService.workerLangs;
      return { data: { text: 'fallback ok', confidence: 90, blocks: [] } };
    },
    async terminate() {}
  };
  fallbackService.workerLangs = 'eng';
  const fallbackRes = await fallbackService.recognizeFile(fakeScript, 'eng');
  t('单语言 WinRT 返回 language-unavailable 时自动降级到已配置语言的 Tesseract', () => {
    assert.strictEqual(winOcrLangReceived, 'eng');
    assert.strictEqual(tesseractLangReceived, 'eng');
    assert.strictEqual(fallbackRes.text, 'fallback ok');
  });

  // 双语 chi_sim+eng：Windows WinRT 中文引擎原生识别中英混排（小字如 Eddy 显著优于 Tesseract 4），
  // 若 WinRT 缺少中文语言包或失败再自动降级离线双语 Tesseract；非中/日/韩+英的多语组合（如 jpn+kor）仍直接走 Tesseract。
  const bilingualService = new OcrService({ langPath: langDir, cachePath: cacheDir, usePaddleOcr: false });
  let winCalledForBilingual = 0;
  let tessCallsForBilingual = 0;
  bilingualService.winOcr = {
    unavailable: false,
    async recognizeFile(_p, langs) { winCalledForBilingual++; return { text: `WinRT中英结果 Eddy (${langs})`, langs: 'zh-Hans-CN', boxes: [] }; },
    async recognizeBuffer(_b, langs) { winCalledForBilingual++; return { text: `WinRT中英结果 Eddy (${langs})`, langs: 'zh-Hans-CN', boxes: [] }; },
    kill() {}
  };
  bilingualService.worker = {
    async recognize() {
      tessCallsForBilingual++;
      return { data: { text: '双语 Tesseract 结果 Hello', confidence: 91, blocks: [] } };
    },
    async terminate() {}
  };
  bilingualService.workerLangs = 'chi_sim+eng';
  const validPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==', 'base64');
  const biFileRes = await bilingualService.recognizeFile(fakeScript, 'chi_sim+eng');
  const biBufRes = await bilingualService.recognizeBuffer(validPng, 'chi_sim+eng');
  t('中英混排请求（chi_sim+eng）优先走 Windows WinRT 识别小字与中英混排', () => {
    assert.strictEqual(winCalledForBilingual, 2);
    assert.strictEqual(tessCallsForBilingual, 0);
    assert.strictEqual(biFileRes.text, 'WinRT中英结果 Eddy (chi_sim+eng)');
    assert.strictEqual(biBufRes.text, 'WinRT中英结果 Eddy (chi_sim+eng)');
  });

  // WinRT 不可用或缺少对应语言包时，chi_sim+eng 自动降级离线双语 Tesseract；非 CJK+eng 多语组合直接走 Tesseract
  const biFallbackService = new OcrService({ langPath: langDir, cachePath: cacheDir, usePaddleOcr: false });
  let biFallbackWinCalls = 0;
  let biFallbackTessCalls = 0;
  biFallbackService.winOcr = {
    unavailable: false,
    async recognizeBuffer(_b, langs) {
      biFallbackWinCalls++;
      throw new Error('language-unavailable:' + langs);
    },
    kill() {}
  };
  biFallbackService.worker = {
    async recognize() {
      biFallbackTessCalls++;
      return { data: { text: '降级 Tesseract 双语 Hello', confidence: 90, blocks: [] } };
    },
    async terminate() {}
  };
  biFallbackService.workerLangs = 'chi_sim+eng';
  const biFallbackRes = await biFallbackService.recognizeBuffer(validPng, 'chi_sim+eng');
  assert.strictEqual(biFallbackService.canUseWinOcr('jpn+kor'), false);
  t('chi_sim+eng 在 WinRT 缺失语言包时无缝降级双语 Tesseract，非 CJK+eng 多语组合不走 WinRT', () => {
    assert.strictEqual(biFallbackWinCalls, 1);
    assert.strictEqual(biFallbackTessCalls, 1);
    assert.strictEqual(biFallbackRes.text, '降级 Tesseract 双语 Hello');
  });
  await biFallbackService.terminate();

  const { findSensitiveBoxes } = require('../lib/privacy-redact');
  const makeTestPng = (w, h) => {
    const raw = Buffer.alloc(h * (1 + w * 4));
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8; ihdr[9] = 6;
    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); crcTable[n] = c >>> 0; }
    const chunk = (type, data) => {
      const tBuf = Buffer.from(type, 'ascii');
      const body = Buffer.concat([tBuf, data]);
      let c = 0xffffffff;
      for (let i = 0; i < body.length; i++) c = crcTable[(c ^ body[i]) & 0xff] ^ (c >>> 8);
      const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
      const crc = Buffer.alloc(4); crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
      return Buffer.concat([len, body, crc]);
    };
    return Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk('IHDR', ihdr),
      chunk('IDAT', zlib.deflateSync(raw)),
      chunk('IEND', Buffer.alloc(0))
    ]);
  };
  const bufPng = makeTestPng(1000, 100);
  const filePng = makeTestPng(800, 120); // 不同内容和尺寸，确保 recognizeFile 不命中 buffer 缓存
  const filePngPath = path.join(tmp, 'redact-file-distinct.png');
  fs.writeFileSync(filePngPath, filePng);
  let redactRecognizeCalls = 0;
  const redactService = new OcrService({ langPath: langDir, cachePath: cacheDir, usePaddleOcr: false, useWinOcr: false });
  redactService.worker = {
    async recognize(input) {
      redactRecognizeCalls += 1;
      if (Buffer.isBuffer(input)) {
        // 模拟真实排布：中文前缀很宽占左侧 20..500，而邮箱实际在 520..900（若按字符数比例推算，左侧会漏掉大段像素）
        const emailWord = 'alice@example.com';
        const syms = [...emailWord].map((ch, idx) => ({
          text: ch,
          bbox: { x0: 520 + idx * 20, y0: 20, x1: 540 + idx * 20, y1: 50 }
        }));
        return {
          data: {
            text: '联系邮箱 alice@example.com',
            confidence: 92,
            lines: [{
              text: '联系邮箱 alice@example.com',
              bbox: { x0: 20, y0: 20, x1: 860, y1: 50 },
              words: [
                { text: '联系邮箱', bbox: { x0: 20, y0: 20, x1: 500, y1: 50 } },
                { text: emailWord, bbox: { x0: 520, y0: 20, x1: 860, y1: 50 }, symbols: syms }
              ]
            }],
            blocks: [{ text: '联系邮箱 alice@example.com', confidence: 92, bbox: { x0: 20, y0: 20, x1: 860, y1: 50 } }]
          }
        };
      }
      return {
        data: {
          text: 'Tel 13812345678',
          confidence: 94,
          lines: [{
            text: 'Tel 13812345678',
            bbox: { x0: 40, y0: 24, x1: 640, y1: 60 },
            words: [
              { text: 'Tel', bbox: { x0: 40, y0: 24, x1: 120, y1: 60 } },
              { text: '13812345678', bbox: { x0: 240, y0: 24, x1: 640, y1: 60 } }
            ]
          }],
          blocks: [{ text: 'Tel 13812345678', confidence: 94, bbox: { x0: 40, y0: 24, x1: 640, y1: 60 } }]
        }
      };
    },
    async terminate() {}
  };
  redactService.workerLangs = 'chi_sim+eng';
  const redactBufRes = await redactService.recognizeBuffer(bufPng, 'chi_sim+eng');
  const redactFileRes = await redactService.recognizeFile(filePngPath, 'chi_sim+eng');
  const redactBufMatches = findSensitiveBoxes(redactBufRes.boxes);
  const redactFileMatches = findSensitiveBoxes(redactFileRes.boxes);
  t('默认双语 Tesseract（缓冲与独立文件，无缓存复用）使用词/字符真实坐标精准遮罩敏感内容', () => {
    assert.strictEqual(redactRecognizeCalls, 2, '文件入口必须真正走文件识别，不得复用缓冲区缓存');
    assert.strictEqual(redactBufMatches.length, 1);
    assert.strictEqual(redactBufMatches[0].kind, 'email');
    // 邮箱实际横坐标 0.52..0.86，遮罩必须完整覆盖 0.52..0.86（左边缘不得晚于 0.52，右边缘不得早于 0.86）
    assert.ok(redactBufMatches[0].x <= 0.52, '遮罩左缘应覆盖邮箱起点 0.52，实际: ' + redactBufMatches[0].x);
    assert.ok(redactBufMatches[0].x >= 0.49, '遮罩不应错位到左侧中文区域，实际: ' + redactBufMatches[0].x);
    assert.ok(redactBufMatches[0].x + redactBufMatches[0].w >= 0.86, '遮罩右缘应覆盖邮箱终点 0.86');

    assert.strictEqual(redactFileMatches.length, 1);
    assert.strictEqual(redactFileMatches[0].kind, 'phone');
    // 手机号在 800px 图中实际为 240..640（0.30..0.80）
    assert.ok(redactFileMatches[0].x <= 0.30 && redactFileMatches[0].x >= 0.28);
    assert.ok(redactFileMatches[0].x + redactFileMatches[0].w >= 0.80);
  });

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

  // 回归：词坐标分支必须保留全角句点归一化并同步映射坐标（如 192．168．10．10）
  const ipv4Png = makeTestPng(600, 100);
  const ipv4Service = new OcrService({ langPath: langDir, cachePath: cacheDir, usePaddleOcr: false, useWinOcr: false });
  ipv4Service.worker = {
    async recognize() {
      return {
        data: {
          text: '节点 192．168．10．10',
          confidence: 93,
          lines: [{
            text: '节点 192．168．10．10',
            bbox: { x0: 20, y0: 20, x1: 560, y1: 60 },
            words: [
              { text: '节点', bbox: { x0: 20, y0: 20, x1: 120, y1: 60 } },
              { text: '192．168．10．10', bbox: { x0: 180, y0: 20, x1: 540, y1: 60 } }
            ]
          }],
          blocks: []
        }
      };
    },
    async terminate() {}
  };
  ipv4Service.workerLangs = 'chi_sim+eng';
  const ipv4Res = await ipv4Service.recognizeBuffer(ipv4Png, 'chi_sim+eng');
  const ipv4Matches = findSensitiveBoxes(ipv4Res.boxes);
  t('词坐标分支保留全角句点归一化并检出 IPv4 且精确映射词坐标', () => {
    assert.strictEqual(ipv4Res.boxes[0].text, '节点 192.168.10.10');
    assert.strictEqual(ipv4Matches.length, 1);
    assert.strictEqual(ipv4Matches[0].kind, 'ipv4');
    // IPv4 在 600px 图中位于 180..540（0.30..0.90）
    assert.ok(ipv4Matches[0].x <= 0.30 && ipv4Matches[0].x >= 0.28);
    assert.ok(ipv4Matches[0].x + ipv4Matches[0].w >= 0.90);
  });
  await ipv4Service.terminate();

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

  await redactService.terminate();
  await fallbackService.terminate();
  await bilingualService.terminate();
}

idleTests().then(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\n========== ' + pass + ' 通过 / ' + fail + ' 失败 ==========');
  process.exit(fail ? 1 : 0);
}).catch((error) => {
  console.error('FAIL ' + (error && error.stack ? error.stack : error));
  process.exit(1);
});
