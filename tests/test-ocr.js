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
t('postProcessOcrText 清洗全角小数点、序号与中英间距', () => {
  assert.strictEqual(postProcessOcrText('2 ． 用 Astra 6 ． 2 的 MAX 模 式 （ 没 错 ）'), '2. 用 Astra 6.2 的 MAX 模式（没错）');
  assert.strictEqual(postProcessOcrText('Dan McAteer · 9 小 时'), 'Dan McAteer · 9小时');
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

  console.log('\n== WinRT 语言包缺失与双语降级 ==');
  const fallbackService = new OcrService({ langPath: langDir, cachePath: cacheDir });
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

  // 双语 chi_sim+eng：即使只装中文的 WinRT 能返回非空文本，文件和缓冲两条入口都必须走双语 Tesseract
  const bilingualService = new OcrService({ langPath: langDir, cachePath: cacheDir });
  let winCalledForBilingual = 0;
  let tessCallsForBilingual = 0;
  bilingualService.winOcr = {
    unavailable: false,
    async recognizeFile() { winCalledForBilingual++; return { text: '仅中文部分结果', langs: 'zh-Hans-CN' }; },
    async recognizeBuffer() { winCalledForBilingual++; return { text: '仅中文部分结果', langs: 'zh-Hans-CN' }; },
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
  t('双语请求（chi_sim+eng）不接受单语言 WinRT 非空结果，文件与截图缓冲均走离线双语 Tesseract', () => {
    assert.strictEqual(winCalledForBilingual, 0);
    assert.strictEqual(tessCallsForBilingual, 2);
    assert.strictEqual(biFileRes.text, '双语 Tesseract 结果 Hello');
    assert.strictEqual(biBufRes.text, '双语 Tesseract 结果 Hello');
  });

  const { findSensitiveBoxes } = require('../lib/privacy-redact');
  // 200x100 最小合法 PNG（仅用于验证 IHDR 尺寸解析与归一化坐标输出）
  const bboxPng = (() => {
    const w = 200, h = 100;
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
  })();
  const bboxPngPath = path.join(tmp, 'redact-sample.png');
  fs.writeFileSync(bboxPngPath, bboxPng);
  const redactService = new OcrService({ langPath: langDir, cachePath: cacheDir });
  redactService.worker = {
    async recognize() {
      return {
        data: {
          text: '联系邮箱 alice@example.com',
          confidence: 92,
          lines: [{ text: '联系邮箱 alice@example.com', bbox: { x0: 20, y0: 10, x1: 180, y1: 40 } }],
          blocks: [{ text: '联系邮箱 alice@example.com', confidence: 92, bbox: { x0: 20, y0: 10, x1: 180, y1: 40 } }]
        }
      };
    },
    async terminate() {}
  };
  redactService.workerLangs = 'chi_sim+eng';
  const redactBufRes = await redactService.recognizeBuffer(bboxPng, 'chi_sim+eng');
  const redactFileRes = await redactService.recognizeFile(bboxPngPath, 'chi_sim+eng');
  const redactMatches = findSensitiveBoxes(redactBufRes.boxes);
  t('默认双语 Tesseract（缓冲与文件）均输出归一化 boxes，智能脱敏能准确命中邮箱', () => {
    assert.strictEqual(Array.isArray(redactBufRes.boxes), true);
    assert.strictEqual(redactBufRes.boxes.length, 1);
    assert.strictEqual(redactBufRes.boxes[0].x, 0.1);
    assert.strictEqual(redactBufRes.boxes[0].y, 0.1);
    assert.strictEqual(redactBufRes.boxes[0].w, 0.8);
    assert.strictEqual(redactBufRes.boxes[0].h, 0.3);
    assert.strictEqual(redactFileRes.boxes.length, 1);
    assert.strictEqual(redactMatches.length, 1);
    assert.strictEqual(redactMatches[0].kind, 'email');
  });

  // 临时目录清理遇到 EBUSY 时有限重试，成功则移除记录；持续失败则保留记录并上报诊断
  const cleanupGuard = setInterval(() => {}, 100);
  try {
    let ebusyAttempts = 0;
    const retryWorker = new WinOcrWorker({
      scriptPath: fakeScript,
      forceAvailable: true,
      cleanupRetries: 3,
      cleanupRetryDelayMs: 10,
      rm: async (dir, opts) => {
        ebusyAttempts += 1;
        if (ebusyAttempts < 3) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
        return fs.promises.rm(dir, opts);
      }
    });
    const retryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-ebusy-ok-'));
    const retryOk = await retryWorker._cleanupTempDir(retryDir);
    t('临时目录清理遇 EBUSY 后有限重试并最终清理干净', () => {
      assert.strictEqual(retryOk, true);
      assert.strictEqual(ebusyAttempts, 3);
      assert.strictEqual(fs.existsSync(retryDir), false);
      assert.strictEqual(retryWorker.pendingCleanupDirs.has(retryDir), false);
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
