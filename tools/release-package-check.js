'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto'),{execFileSync}=require('node:child_process'),asar=require('@electron/asar');
const { windowsLocales } = require('../build/after-pack');
const root=path.resolve(__dirname,'..'),version=require('../package.json').version;
const output=path.resolve(process.env.SUIRA_CHECK_DIST || path.join(root,'dist'));
const stage=path.join(output,'win-unpacked');
const payload=path.join(stage,'resources','app.asar'),installer=path.join(output,`Suira-${version}-x64.exe`);
const unpacked=path.join(path.dirname(payload),'app.asar.unpacked');
for(const name of ['udata','debug.log'])assert.equal(fs.existsSync(path.join(stage,name)),false,'Runtime-owner cache must not ship: '+name);
assert.deepEqual(fs.readdirSync(path.join(stage, 'locales')).sort(), windowsLocales, 'Unexpected packaged Electron locales');
assert.ok(!fs.existsSync(path.join(stage,'resources','offline-models')), 'Speech packs must stay out of the installer');
const files=asar.listPackage(payload).map(file=>file.replace(/\\/g,'/').replace(/^\//,''));
assert.ok(!files.some(file=>/(^|\/)(?:__fx_[^/]*|suira-data\.(?:json|key)|\.workbuddy|\.git|shortcut-fallback[^/]*)(?:\/|$)/.test(file)),'Development files or obsolete fallback leaked into payload');
const onnxRoot = 'node_modules/onnxruntime-node/bin/napi-v6';
for (const file of [...files, ...fs.readdirSync(unpacked, { recursive: true }).map(file => file.replace(/\\/g, '/'))]) {
  assert.ok(!/(?:^|\/)(?:tessdata|tesseract\.js(?:-core)?|win32\/arm64)(?:\/|$)/.test(file) &&
    !/(?:^|\/)(?:linux\/.*\.so(?:\.[^/]*)?|darwin\/.*\.dylib)$/.test(file), `Unexpected packaged file: ${file}`);
  if (file.startsWith(`${onnxRoot}/`)) {
    const binaryPath = file.slice(onnxRoot.length + 1);
    assert.doesNotMatch(binaryPath, /\/(?:DirectML|dxcompiler)\.dll$/i, 'Unexpected GPU-only ONNX library');
    assert.match(binaryPath, /^win32(?:\/x64(?:\/|$)|$)/, `Unexpected packaged ONNX platform: ${file}`);
  }
}
for (const file of [
  `${onnxRoot}/win32/x64/onnxruntime.dll`,
  `${onnxRoot}/win32/x64/onnxruntime_binding.node`,
  'node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node',
  'node_modules/@img/sharp-win32-x64/lib/sharp-win32-x64.node',
  ...['ch_PP-OCRv4_det_infer.onnx', 'ch_PP-OCRv4_rec_infer.onnx', 'ch_ppocr_mobile_v2.0_cls_infer.onnx', 'ppocr_keys_v1.txt']
    .map(name => `node_modules/@gutenye/ocr-models/assets/${name}`)
]) {
  assert.ok(fs.statSync(path.join(unpacked, file), { throwIfNoEntry: false })?.isFile(), `Missing packaged runtime file: ${file}`);
}
console.log('PASS Windows locales and offline OCR payload');
const nativeDlls = ['input', 'capture', 'stitch', 'winocr']
  .map(name => `native/bin/win32-x64/suira_${name}.dll`);
for (const file of nativeDlls) {
  const artifact = fs.readFileSync(path.join(unpacked, file));
  assert.equal(artifact.subarray(0, 2).toString('ascii'), 'MZ', `Invalid Windows DLL: ${file}`);
  assert.deepEqual(artifact, fs.readFileSync(path.join(root, file)), `Packaged DLL differs: ${file}`);
}

const packagedPaths = new Set(files);
const { checkPackagedIcons } = require('./check-pack-icons');
checkPackagedIcons(root, payload, [installer, path.join(stage, '随序.exe')]);
const checkedPackages = new Set();
function checkProductionDependencies(manifestPath) {
  if (checkedPackages.has(manifestPath)) return;
  checkedPackages.add(manifestPath);
  const manifest = JSON.parse(asar.extractFile(payload, path.normalize(manifestPath)));
  for (const name of Object.keys(manifest.dependencies || {})) {
    if (Object.hasOwn(manifest.optionalDependencies || {}, name)) continue;
    // Electron uses the Node export, with the browser-only ONNX backend excluded by package.json.
    if (manifestPath === 'node_modules/@huggingface/transformers/package.json' && name === 'onnxruntime-web') {
      execFileSync(path.join(stage, '随序.exe'), ['-e', `
        const load = require('node:module').createRequire(process.argv[1]);
        for (const [pkg, api] of [['@huggingface/transformers','pipeline'], ['onnxruntime-node','Tensor']]) {
          if (!load.resolve(pkg).startsWith(process.argv[2]) || typeof load(pkg)[api] !== 'function') throw Error(pkg);
        }
      `, path.join(payload, 'lib', 'offline-worker.js'), payload + path.sep],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, timeout: 30000 });
      continue;
    }
    let directory = path.posix.dirname(manifestPath);
    while (true) {
      if (path.posix.basename(directory) !== 'node_modules') {
        const candidate = path.posix.join(directory, 'node_modules', name, 'package.json');
        if (packagedPaths.has(candidate)) {
          checkProductionDependencies(candidate);
          break;
        }
      }
      assert.notEqual(directory, '.', `Missing packaged dependency ${name} (required by ${manifestPath}). Run npm ci in the build checkout and rebuild.`);
      directory = path.posix.dirname(directory);
    }
  }
}
checkProductionDependencies('package.json');
console.log(`PASS ${checkedPackages.size - 1} required production packages are present`);
let checked=0;
for(const file of files.filter(file=>/^(main\.js|preload\.js|voice-preload\.js|pin-preload\.js|lib\/|src\/|assets\/licenses\/|assets\/foreground-helper\.ps1)/.test(file))){
  const native=path.normalize(file),stat=asar.statFile(payload,native);if(stat.files)continue;
  assert.deepEqual(asar.extractFile(payload,native),fs.readFileSync(path.join(root,file)),'Payload differs: '+file);checked++;
}
assert.equal(JSON.parse(asar.extractFile(payload,'package.json')).version,version);
for (const name of Object.keys(require('../lib/native-hosts').hosts)) {
  assert.ok(!files.includes(`assets/${name}.cs`), 'Packaged app must not compile its own hosts');
  const executable = fs.readFileSync(path.join(path.dirname(payload), 'native-hosts', `${name}.exe`));
  assert.equal(executable.subarray(0, 2).toString('ascii'), 'MZ', `Missing executable: ${name}`);
}
assert.ok(files.includes('assets/licenses/miaoyan.txt'));
const fontSource=require('../src/vendor/foundation-sources.json').misans;
for(const [name,expected] of [['MiSansVF.ttf',fontSource.sha256],['MiSans-LICENSE.pdf',fontSource.licenseSha256]]){
  const font=asar.extractFile(payload,path.join('assets','fonts',name));
  assert.equal(crypto.createHash('sha256').update(font).digest('hex'),expected,'Packaged original font asset differs: '+name);
  assert.deepEqual(font,fs.readFileSync(path.join(root,'assets','fonts',name)));
}
assert.ok(!fs.existsSync(path.join(unpacked,'assets','shortcut-fallback-host.cs')));
const sevenZip=path.join(root,'node_modules','electron-winstaller','vendor','7z-x64.exe');
execFileSync(sevenZip,['t',installer],{stdio:'ignore',windowsHide:true,timeout:90000});
// Read the font bytes out of the actual NSIS payload, not only the staging tree.
// The local 7z runtime inherits the workspace integrity label; keep its scratch
// files in the same workspace rather than a higher-integrity system temp path.
const scratch=path.join(root,'.workbuddy');fs.mkdirSync(scratch,{recursive:true});
const fontCheckDir=fs.mkdtempSync(path.join(scratch,'package-font-'));
try{
  const archive = path.join(fontCheckDir, 'app-64.7z');
  const output = fs.openSync(archive, 'wx');
  try {
    execFileSync(sevenZip, ['e', '-so', installer, '$PLUGINSDIR\\app-64.7z'], {
      stdio: ['ignore', output, 'pipe'], windowsHide: true, timeout: 90000
    });
  } finally { fs.closeSync(output); }
  const listing = execFileSync(sevenZip, ['l', '-slt', archive], { encoding: 'utf8', windowsHide: true });
  assert.match(listing, /^Solid = -\r?$/m, 'Differential updates require independent file streams');
  assert.match(listing, /LZMA2:26\b/, 'Expected 64 MiB NSIS compression dictionary');
  assert.ok(fs.statSync(installer).size < 145_000_000, 'Installer exceeded the 145 MB release budget');
  const installedAsar = execFileSync(sevenZip, ['e', '-so', archive, 'resources/app.asar'],
    { windowsHide: true, timeout: 90000, maxBuffer: 64 * 1024 * 1024 });
  assert.ok(installedAsar.equals(fs.readFileSync(payload)), 'Installer includes stale application code');
  for(const [name,expected] of [['MiSansVF.ttf',fontSource.sha256],['MiSans-LICENSE.pdf',fontSource.licenseSha256]]){
    const bytes=execFileSync(sevenZip,['e','-so',archive,'resources/app.asar.unpacked/assets/fonts/'+name],{windowsHide:true,timeout:90000,maxBuffer:32*1024*1024});
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),expected,'Installer font bytes differ: '+name);
  }
  for (const file of nativeDlls) {
    const bytes = execFileSync(sevenZip, ['e', '-so', archive, 'resources/app.asar.unpacked/' + file],
      { windowsHide: true, timeout: 90000 });
    assert.deepEqual(bytes, fs.readFileSync(path.join(root, file)), `Installer DLL differs: ${file}`);
  }
  console.log('PASS all four native DLLs match the Windows installer');
}finally{
  assert.equal(path.dirname(path.resolve(fontCheckDir)),path.resolve(scratch));
  fs.rmSync(fontCheckDir,{recursive:true,force:true,maxRetries:4,retryDelay:200});
}
const sha256=crypto.createHash('sha256').update(fs.readFileSync(installer)).digest('hex').toUpperCase();
const fileHash=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();
const yaml=require('js-yaml'),feed=yaml.load(fs.readFileSync(path.join(output,'latest.yml'),'utf8')),config=yaml.load(fs.readFileSync(path.join(stage,'resources','app-update.yml'),'utf8'));
const publish=require('../package.json').build.publish[0],sha512=crypto.createHash('sha512').update(fs.readFileSync(installer)).digest('base64');
assert.equal(config.provider,publish.provider);assert.equal(config.owner,publish.owner);assert.equal(config.repo,publish.repo);assert.equal(feed.version,version);
const updateFile=feed.files.find(file=>file.url===path.basename(installer));assert.ok(updateFile);assert.equal(updateFile.sha512,sha512);assert.equal(updateFile.size,fs.statSync(installer).size);assert.ok(fs.existsSync(installer+'.blockmap'));assert.ok(files.includes('node_modules/electron-updater/out/main.js'));
const executable = path.join(stage, '随序.exe');
// Run outside the build checkout, as an installed application would. Keep
// Chromium profile files and runtime-generated caches out of the staged bundle.
const startup = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'suira-package-startup-'));
const profile = path.join(startup,'profile');
try {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const isolatedStage = path.join(startup,'app');
  fs.cpSync(stage, isolatedStage, { recursive:true, errorOnExist:true, force:false });
  const isolatedExe = path.join(isolatedStage,path.basename(executable));
  assert.equal(fileHash(isolatedExe),fileHash(executable));
  assert.equal(fileHash(path.join(isolatedStage,'resources','app.asar')),fileHash(payload));
  // Exercise real CPU inference and CJS dictionaries outside the checkout.
  // Running the packaged executable prevents fallback to development modules.
  const smokeOutput = execFileSync(isolatedExe, ['-e', `
    const assert = require('node:assert/strict');
    const load = require('node:module').createRequire(process.argv[1]);
    const { PaddleOcrEngine } = load('./lib/paddle-ocr');
    async function check() {
      assert.equal(load('opencc-js').Converter({ from: 'cn', to: 'tw' })('软件'), '軟件');
      assert.equal(load('opencc-js/t2cn').Converter({ from: 'tw', to: 'cn' })('測試'), '测试');
      assert.equal(load('pinyin-pro').pinyin('微信', { pattern: 'first', type: 'array' }).join(''), 'wx');
      assert.ok((await load('qrcode').toBuffer('Suira')).length);
      const image = await load('sharp')(Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="100">' +
        '<rect width="400" height="100" fill="white"/>' +
        '<text x="20" y="70" font-family="Arial" font-size="52">12345678</text></svg>'
      )).png().toBuffer();
      const engine = new PaddleOcrEngine();
      try {
        const result = await engine.recognizeBuffer(image);
        assert.match(result.text, /12345678/);
      } finally {
        await engine.dispose();
      }
    }
    check().then(() => console.log('OCR passed'), error => { console.error(error); process.exitCode = 1; });
  `, path.join(isolatedStage,'resources','app.asar','main.js')], {
    cwd: isolatedStage, env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true,
    timeout: 60000, encoding: 'utf8'
  });
  assert.match(smokeOutput, /OCR passed/, 'Packaged OCR did not finish');
  console.log('PASS packaged offline inference, pinyin, character conversion and QR encoding');
  execFileSync(isolatedExe, ['--diag', `--user-data-dir=${profile}`], {
    cwd: isolatedStage, env, encoding: 'utf8', windowsHide: true, timeout: 45000,
  });
  const report = fs.readFileSync(path.join(profile, 'diag-report.txt'), 'utf8');
  assert.equal(report.match(/^应用版本\s+([^\r\n]+)/m)?.[1]?.trim(), version, 'Packaged startup reported the wrong version');
  console.log('PASS packaged application starts with an isolated profile');
} finally {
  assert.equal(path.dirname(startup),path.resolve(require('node:os').tmpdir()));
  fs.rmSync(startup, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
}
const requireSignature = process.argv.includes('--require-signature');
function authenticodeStatus(file) {
  const pathLiteral = file.replace(/'/g, "''");
  const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference = 'Stop'; Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1'); " +
    `(Get-AuthenticodeSignature -LiteralPath '${pathLiteral}').Status.ToString()`
  ], { encoding: 'utf8', windowsHide: true, timeout: 30000 }).trim();
}
const installerStatus = authenticodeStatus(installer);
const executableStatus = authenticodeStatus(executable);
for (const [label, status] of [['Installer', installerStatus], ['Application', executableStatus]]) {
  assert.ok(status === 'Valid' || (!requireSignature && status === 'NotSigned'), `${label} Authenticode: ${status}`);
}
assert.equal(installerStatus, executableStatus, 'Installer and application must both be signed or both be unsigned');
console.log(`PASS Authenticode: installer and application = ${installerStatus}`);
const manifest = {
  version, artifact: path.basename(installer), bytes: fs.statSync(installer).size, sha256, sha512,
  platform: 'win32', arch: 'x64', electron: '45.0.0', checkedSourceFiles: checked,
  checks: ['windows-icon-groups-and-renderer-assets', 'source-payload-byte-match', 'no-test-profile-or-obsolete-key-hook', 'installer-archive-crc',
    'updater-feed-and-sha512-match', 'original-font-and-license-sha256-in-nsis-payload',
    'required-production-dependency-closure', 'windows-locales-and-offline-ocr-payload', 'native-dll-nsis-byte-match',
    'non-solid-64m-nsis', 'isolated-cpu-ocr-and-dictionaries', 'isolated-packaged-startup', 'authenticode-verified-status'],
  fontSha256: fontSource.sha256, signature: installerStatus === 'Valid' ? 'valid' : 'unsigned', published: false,
  payloadSha256: fileHash(payload), executableSha256: fileHash(executable)
};
if (!process.argv.includes('--check-only')) fs.writeFileSync(path.join(root,'docs',`release-${version}.json`),JSON.stringify(manifest,null,2)+'\n');
console.log('PASS packaged source matches '+checked+' files; no private/test data or obsolete fallback; installer CRC verified');
console.log(JSON.stringify(manifest,null,2));
