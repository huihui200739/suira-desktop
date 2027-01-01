'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const root = path.join(__dirname, '..');
const source = path.join(root, 'native', 'src', 'winrt_ocr.cpp');
const dll = path.join(root, 'native', 'bin', 'win32-x64', 'suira_winocr.dll');

function findVcvars() {
  const programFiles = process.env['ProgramFiles(x86)'];
  const vswhere = programFiles && path.join(programFiles, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  const vs = vswhere && fs.existsSync(vswhere) && childProcess.spawnSync(vswhere, [
    '-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
    '-property', 'installationPath'
  ], { encoding: 'utf8' }).stdout?.trim();
  const candidates = [process.env.SUIRA_VCVARS64, process.env.VSINSTALLDIR, vs, 'D:\\develop\\vs2022\\community'];
  return candidates.filter(Boolean).map((candidate) => /\.bat$/i.test(candidate)
    ? candidate : path.join(candidate, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat')).find((candidate) => fs.existsSync(candidate));
}

function buildIfStale() {
  if (fs.existsSync(dll) && fs.statSync(dll).mtimeMs >= fs.statSync(source).mtimeMs) return;

  const vcvars = findVcvars();
  assert.ok(vcvars, '找不到 Visual Studio 的 vcvars64.bat，请设置 SUIRA_VCVARS64');
  const args = ['/nologo', '/LD', '/O2', '/std:c++20', '/EHsc', '/MT', '/DNDEBUG', '/Fowinrt_ocr.obj',
    `"${source}"`, '/link', '/OUT:suira_winocr.dll', 'windowsapp.lib', 'ole32.lib'];
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-winocr-build-'));
  try {
    const result = childProcess.spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c',
      `"call "${vcvars}" ${process.env.SUIRA_WINSDK_VERSION || '10.0.26100.0'} && cl.exe ${args.join(' ')}"`
    ], { cwd: scratch, windowsVerbatimArguments: true, windowsHide: true, stdio: 'inherit' });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, 'suira_winocr.dll 编译失败');
    fs.mkdirSync(path.dirname(dll), { recursive: true });
    fs.copyFileSync(path.join(scratch, 'suira_winocr.dll'), dll);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function verifyLanguageMappings({ selectLanguage, resolveDll }) {
  const languages = ['zh-Hans-CN', 'zh-Hant-TW', 'en-GB', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR'];
  assert.equal(selectLanguage(languages, 'CHI_SIM + eng'), 'zh-Hans-CN');
  assert.equal(selectLanguage(languages, 'eng + chi_tra'), 'zh-Hant-TW');
  assert.equal(selectLanguage(languages, 'eng'), 'en-US');
  assert.equal(selectLanguage(languages, 'ja+eng'), 'ja-JP');
  assert.equal(selectLanguage(languages, 'kor'), 'ko-KR');
  assert.equal(selectLanguage(languages, 'fr'), 'fr-FR');
  assert.equal(selectLanguage(languages, ''), 'zh-Hans-CN');
  assert.throws(() => selectLanguage(languages, 'jpn+kor'), /language-unavailable/);
  assert.throws(() => selectLanguage(['en-US'], 'chi_sim+eng'), /language-unavailable/);

  const resourcesPath = 'C:\\Suira\\resources';
  const baseDir = path.join(resourcesPath, 'app.asar', 'lib');
  const unpacked = path.join(resourcesPath, 'app.asar.unpacked', 'native', 'bin', 'win32-x64', 'suira_winocr.dll');
  assert.equal(resolveDll({ resourcesPath, baseDir, existsSync: (candidate) => candidate === unpacked }), unpacked);
}

async function renderCrops() {
  const sharp = require('sharp');
  return Promise.all(['white', '#222'].map((background, index) => sharp(Buffer.from(`
    <svg width="220" height="60" xmlns="http://www.w3.org/2000/svg">
      <rect width="220" height="60" fill="${background}"/>
      <text x="4" y="17" fill="${index ? 'white' : 'black'}" font-family="Arial" font-size="14">Windows OCR</text>
      <text x="4" y="52" fill="${index ? 'white' : 'black'}" font-family="Arial" font-size="14">Native image test</text>
    </svg>`)).png().toBuffer()));
}

async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    console.log('跳过 WinRT OCR 测试，需使用 Windows x64');
    return;
  }
  buildIfStale();
  const adapter = require('../lib/win-ocr-native');
  verifyLanguageMappings(adapter);
  const native = adapter.loadWinOcrNative();
  assert.ok(native);

  const languages = await native.listLanguages();
  assert.ok(languages.length && languages.every((tag) => /^[a-z][a-z0-9-]*$/i.test(tag)), JSON.stringify(languages));
  const tag = languages.find((language) => /^en(?:-|$)/i.test(language)) || languages[0];
  const [light, dark] = await renderCrops();
  const fixtureFile = 'docs/screenshots/15-panel-ocr-result.png';
  require('../tools/check-pack-icons').checkImageFiles([fixtureFile]);
  const fixturePath = path.join(root, fixtureFile);
  const fixture = fs.readFileSync(fixturePath);

  // Exercise the default worker and record actual calls through its process and temp-file entry points.
  const { spawn } = childProcess;
  const { mkdtempSync } = fs;
  const { writeFile } = fsp;
  const observed = { powershell: 0, tempDirs: 0, tempPngs: 0 };
  childProcess.spawn = (command, ...args) => {
    if (/^powershell\.exe$/i.test(path.basename(command))) observed.powershell++;
    return spawn(command, ...args);
  };
  fs.mkdtempSync = (...args) => {
    observed.tempDirs++;
    return mkdtempSync(...args);
  };
  fsp.writeFile = (file, ...args) => {
    if (String(file).endsWith('.png')) observed.tempPngs++;
    return writeFile(file, ...args);
  };

  let WinOcrWorker;
  let worker;
  try {
    ({ WinOcrWorker } = require('../lib/win-ocr'));
    worker = new WinOcrWorker();
    const start = performance.now();
    const rawPending = native.recognizePng(light, tag);
    let settled = false;
    void rawPending.then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve();
    assert.equal(settled, false, '原生识别应异步执行');
    const raw = await rawPending;
    const rawMs = performance.now() - start;
    assert.equal(raw.width, 220);
    assert.equal(raw.height, 60);
    assert.equal(raw.language, tag);
    assert.match(raw.text, /Windows OCR/i);
    assert.ok(raw.lines[0].words[0].x >= 0 && raw.lines[0].words[0].x < 8, JSON.stringify(raw.lines));
    await assert.rejects(native.recognizePng(Buffer.from('broken png'), tag), (error) => error.code !== adapter.UNAVAILABLE);
    assert.ok(languages.includes(await worker.ensureStarted()));

    const workerStart = performance.now();
    const output = await worker.recognizeBuffer(dark, tag);
    const workerMs = performance.now() - workerStart;
    assert.match(output.text, /^Windows OCR\nNative image test$/i);
    assert.match(output.engine, /^windows-winrt-ocr\(/);
    assert.equal(output.boxes.length, 2);
    assert.equal(output.blocks.length, 2);
    assert.ok(output.boxes[0].x < 0.04 && output.boxes[0].y < 0.23, JSON.stringify(output.boxes[0]));
    for (const box of output.boxes) {
      for (const word of box.words) {
        assert.equal(box.text.slice(word.start, word.end), word.text);
        assert.ok(word.x >= 0 && word.y >= 0 && word.w > 0 && word.h > 0 && word.x + word.w <= 1 && word.y + word.h <= 1);
      }
    }

    const fixtureStart = performance.now();
    const image = await native.recognizePng(fixture, languages.find((language) => /^zh-Hans/i.test(language)) || tag);
    const fixtureMs = performance.now() - fixtureStart;
    assert.equal(image.width, fixture.readUInt32BE(16));
    assert.equal(image.height, fixture.readUInt32BE(20));
    assert.ok(image.text.trim());
    assert.ok((await worker.recognizeFile(fixturePath, tag)).text.trim());
    const stopping = worker.recognizeBuffer(light, tag);
    worker.kill();
    await assert.rejects(stopping, /Windows OCR 已停止/);
    assert.match((await worker.recognizeBuffer(light, tag)).text, /Windows OCR/i);
    assert.equal(worker.child, null);
    assert.deepEqual(observed, { powershell: 0, tempDirs: 0, tempPngs: 0 });

    console.log(`DLL ${(fs.statSync(dll).size / 1024).toFixed(2)} KiB`);
    console.log(`WinRT OCR 语言 ${languages.join(', ')}`);
    console.log(`原生调用 ${rawMs.toFixed(2)} ms，WinOcrWorker ${workerMs.toFixed(2)} ms，实景截图 ${fixtureMs.toFixed(2)} ms`);
    console.log('通过原生 PNG、语言、坐标、停止与重用测试。快速路径启动 0 个 PowerShell 进程，写入 0 个临时 PNG。');
  } finally {
    childProcess.spawn = spawn;
    fs.mkdtempSync = mkdtempSync;
    fsp.writeFile = writeFile;
    worker?.kill();
  }

  const { loadWinOcrNative } = adapter;
  const diagnostics = [];
  const fallback = new WinOcrWorker({ onDiagnostic: (area) => diagnostics.push(area) });
  try {
    adapter.loadWinOcrNative = () => { throw new Error('simulated DLL loader failure'); };
    const result = await fallback.recognizeBuffer(light, tag);
    assert.match(result.text, /Windows OCR/i);
    assert.ok(fallback.child);
    assert.deepEqual(diagnostics, ['win-ocr-native']);
    console.log('通过 DLL 加载失败后自动切换 PowerShell 的测试。');
  } finally {
    adapter.loadWinOcrNative = loadWinOcrNative;
    fallback.kill();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
