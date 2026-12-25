'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FileMatcher, getNodeModuleFileMatcher } = require('app-builder-lib/out/fileMatcher');
const pkg = require('../package.json');
const afterPack = require('../build/after-pack');

const root = path.resolve(__dirname, '..');
const onnx = 'node_modules/onnxruntime-node/bin/napi-v6';
const unpacked = 'resources/app.asar.unpacked';
const unpackedModules = `${unpacked}/node_modules`;
const locales = ['en-US.pak', 'zh-CN.pak', 'zh-TW.pak'];
const unwantedOnnx = [
  `${onnx}/win32/x64/DirectML.dll`,
  `${onnx}/win32/x64/dxcompiler.dll`,
  `${onnx}/linux/x64/libonnxruntime.so`,
  `${onnx}/darwin/arm64/libonnxruntime.dylib`,
  `${onnx}/win32/arm64/onnxruntime.dll`
];

assert.equal(typeof afterPack, 'function');
const differential = require('app-builder-lib/out/targets/differentialUpdateInfoBuilder');
const original = differential.configureDifferentialAwareArchiveOptions;
const target = {
  name: 'nsis', isBuildDifferentialAware: true,
  buildAppPackage() { return differential.configureDifferentialAwareArchiveOptions({ withoutDir: true }); }
};
afterPack.configureInstaller(target);
assert.deepEqual(target.buildAppPackage(), { withoutDir: true, solid: false, compression: 'normal', dictSize: 64 });
assert.equal(differential.configureDifferentialAwareArchiveOptions, original);
assert.ok(!Object.hasOwn(pkg.dependencies, 'tesseract.js'));
assert.ok(pkg.dependencies['@gutenye/ocr-node']);
for (const rules of [pkg.build.files, pkg.build.asarUnpack]) {
  assert.ok(rules.includes('assets/fonts/**/*'));
  assert.ok(!rules.some(rule => rule.includes('assets/tessdata')));
}

const includeModule = getNodeModuleFileMatcher(root, root, value => value, {}, {
  config: pkg.build, debugLogger: { isEnabled: false }
}).createFilter();
const unpack = new FileMatcher(root, root, value => value, pkg.build.asarUnpack).createFilter();
const fileStat = { isDirectory: () => false };
for (const name of ['opencc-js', 'opencc-js/t2cn', 'pinyin-pro', 'pngjs', 'protobufjs', 'dompurify', '@techstark/opencv-js']) {
  assert.equal(includeModule(require.resolve(name), fileStat), true, name);
}
for (const file of unwantedOnnx) {
  assert.equal(includeModule(path.join(root, file), fileStat), false, file);
  assert.equal(unpack(path.join(root, file), fileStat), false, file);
}
for (const file of [
  'node_modules/opencc-js/dist/esm/full.js',
  'node_modules/opencc-js/dist/esm-lib/dict/STPhrases.js',
  'node_modules/opencc-js/dist/umd/cn2t.js',
  'node_modules/pinyin-pro/dist/esm/data/dict1.mjs',
  'node_modules/pngjs/browser.js',
  'node_modules/qrcode/node_modules/pngjs/browser.js',
  'node_modules/protobufjs/dist/protobuf.js',
  'node_modules/dompurify/dist/purify.cov.cjs.js',
  'node_modules/koffi/lib/native/CMakeLists.txt',
  'node_modules/koffi/src/koffi/ffi.hh',
  'node_modules/onnxruntime-node/dist/binding.js.map'
]) {
  assert.equal(includeModule(path.join(root, file), fileStat), false, file);
}
for (const file of [
  `${onnx}/win32/x64/onnxruntime.dll`,
  `${onnx}/win32/x64/onnxruntime_binding.node`,
  'node_modules/@gutenye/ocr-models/assets/ch_PP-OCRv4_rec_infer.onnx',
  'node_modules/@img/sharp-win32-x64/lib/sharp-win32-x64.node',
  'node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node',
  'node_modules/koffi/src/koffi/index.cjs'
]) {
  assert.equal(includeModule(path.join(root, file), fileStat), true, file);
  assert.equal(unpack(path.join(root, file), fileStat), true, file);
}
assert.equal(includeModule(path.join(root, 'node_modules/onnxruntime-node/dist/binding.js'), fileStat), true);
console.log('PASS packaging filters retain the Windows x64 offline OCR runtime, Koffi and fonts');

const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-package-diet-'));
try {
  const retained = new Map([
    ['dxcompiler.dll', Buffer.from('Electron graphics')],
    ...locales.map(name => [`locales/${name}`, Buffer.from(name)]),
    ...[
      `${onnx}/win32/x64/onnxruntime.dll`,
      `${onnx}/win32/x64/onnxruntime_binding.node`,
      'node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node',
      'node_modules/koffi/src/koffi/index.cjs',
      'node_modules/koffi/LICENSE.txt',
      'node_modules/@gutenye/ocr-models/assets/ch_PP-OCRv4_rec_infer.onnx',
      'node_modules/@img/sharp-win32-x64/lib/sharp-win32-x64.node'
    ].map(file => [`${unpacked}/${file}`, Buffer.from(file)]),
    ...['MiSansVF.ttf', 'MiSans-LICENSE.pdf'].map(name => {
      const file = `assets/fonts/${name}`;
      return [`${unpacked}/${file}`, fs.readFileSync(path.join(root, file))];
    })
  ]);
  const removed = [
    'locales/de.pak', 'locales/ja.pak', 'locales/extra/info.txt',
    ...unwantedOnnx.map(file => `${unpacked}/${file}`),
    ...[
      'koffi/doc/guide.txt', 'koffi/vendor/library.txt', 'koffi/lib/native/backend.cpp',
      'koffi/src/abi/description.txt', 'koffi/src/koffi/README.md', 'koffi/src/koffi/ffi.h',
      'koffi/src/koffi/ffi.hh', 'koffi/src/koffi/ffi.S', 'koffi/src/koffi/CMakeLists.txt',
      'koffi/index.d.ts', 'sharp/lib/index.js.map', 'sharp/lib/index.test.js'
    ].map(file => `${unpackedModules}/${file}`)
  ];
  for (const [file, bytes] of [...retained, ...removed.map(file => [file, Buffer.from(file)])]) {
    const target = path.join(stage, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
  }

  afterPack.prunePackagedDir(stage);
  assert.deepEqual(fs.readdirSync(path.join(stage, 'locales')).sort(), locales);
  assert.deepEqual(fs.readdirSync(path.join(stage, unpacked, onnx)), ['win32']);
  assert.deepEqual(fs.readdirSync(path.join(stage, unpacked, onnx, 'win32')), ['x64']);
  for (const file of removed) assert.ok(!fs.existsSync(path.join(stage, file)), file);
  for (const [file, bytes] of retained) assert.deepEqual(fs.readFileSync(path.join(stage, file)), bytes, file);
  console.log('PASS pruning removes extra platforms, locales and build files while preserving runtime files and original font bytes');
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
