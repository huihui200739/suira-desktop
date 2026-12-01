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

  console.log('\n== WinRT Worker 超时重启与语言透传 ==');
  function createFakeChild({ respondDelayMs = 0, hang = false, onRequest } = {}) {
    const child = new EventEmitter();
    child.exitCode = null;
    child.killed = false;
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stdout.ref = () => {};
    child.stdout.unref = () => {};
    child.stderr = { unref() {} };
    child.unref = () => {};
    child.stdin = {
      unref() {},
      end() {},
      write(chunk) {
        const req = JSON.parse(String(chunk).trim());
        if (onRequest) onRequest(req);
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
    };
    child.kill = () => {
      child.killed = true;
      child.exitCode = 1;
      // 模拟旧进程延迟退出，验证不会误伤新进程
      setTimeout(() => child.emit('exit', 1), 25);
    };
    setImmediate(() => {
      child.stdout.emit('data', JSON.stringify({ ready: true, language: 'zh-Hans-CN' }) + '\n');
    });
    return child;
  }

  const spawned = [];
  const seenRequests = [];
  const fakeScript = path.join(tmp, 'fake-win-ocr.ps1');
  fs.writeFileSync(fakeScript, '# stub');
  const winWorker = new WinOcrWorker({
    scriptPath: fakeScript,
    timeoutMs: 45,
    forceAvailable: true,
    spawn: () => {
      const idx = spawned.length;
      const child = createFakeChild({
        hang: idx === 0,
        respondDelayMs: idx === 1 ? 40 : 0,
        onRequest: (req) => seenRequests.push(req)
      });
      spawned.push(child);
      return child;
    }
  });

  let timedOut = false;
  try {
    await winWorker.recognizeFile(fakeScript, 'chi_sim+eng');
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
  t('超时重启后下次请求拉起新进程并透传 langs，且不受旧进程延迟退出影响', () => {
    assert.strictEqual(spawned.length, 2);
    assert.strictEqual(recovered.text, 'ok:eng');
    assert.strictEqual(recovered.langs, 'en-US');
    assert.strictEqual(seenRequests[0].langs, 'chi_sim+eng');
    assert.strictEqual(seenRequests[1].langs, 'eng');
  });
  winWorker.kill();

  console.log('\n== WinRT 语言包缺失时自动降级到 Tesseract ==');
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
  t('WinRT 返回 language-unavailable 时自动降级到已配置语言的 Tesseract', () => {
    assert.strictEqual(winOcrLangReceived, 'eng');
    assert.strictEqual(tesseractLangReceived, 'eng');
    assert.strictEqual(fallbackRes.text, 'fallback ok');
  });
  await fallbackService.terminate();
}

idleTests().then(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\n========== ' + pass + ' 通过 / ' + fail + ' 失败 ==========');
  process.exit(fail ? 1 : 0);
}).catch((error) => {
  console.error('FAIL ' + (error && error.stack ? error.stack : error));
  process.exit(1);
});
