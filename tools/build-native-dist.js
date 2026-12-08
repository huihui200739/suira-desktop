'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { binaryNames, nativeDir, ensureNativeBinaries } = require('./native-start');

const root = path.resolve(__dirname, '..');
const { name, version, description } = require('../package.json');
const assetTrees = ['src', 'assets/fonts', 'assets/licenses'];
const fontFiles = ['assets/fonts/MiSansVF.ttf', 'assets/fonts/MiSans-LICENSE.pdf'];
const skipped = /^(?:__fx_.*|node_modules|tests|tessdata|(?:electron|chromium|chrome|tesseract|node)(?:[._-].*)?)$|\.(?:exe|dll|pdb|obj|lib|asar|node|cs|csproj|sln)$/i;

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function assetFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (skipped.test(entry.name)) continue;
    const relative = `${dir}/${entry.name}`;
    if (entry.isDirectory()) files.push(...assetFiles(relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files.sort();
}

function inside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function validateOutput(output) {
  if (assetTrees.some(tree => inside(fs.realpathSync(path.join(root, tree)), output)) ||
      /[\\/]native[\\/]bin[\\/]win32-x64$/i.test(output)) {
    throw new Error(`发行目录与宿主资源路径冲突：${output}`);
  }
  const existing = fs.lstatSync(output, { throwIfNoEntry: false });
  if (existing && (!existing.isDirectory() || fs.readdirSync(output).length)) {
    throw new Error(`发行目录必须为空，请选择新的 --out 路径：${output}`);
  }
}

function assemble(output, parent) {
  const stage = fs.mkdtempSync(path.join(parent, '.suira-native-'));
  const files = [];
  const recordFile = relative => {
    const file = path.join(stage, relative);
    const entry = { path: relative, bytes: fs.statSync(file).size, sha256: sha256(file) };
    files.push(entry);
    return entry;
  };
  const copy = (relative, source = path.join(root, relative)) => {
    const destination = path.join(stage, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
    return recordFile(relative);
  };

  try {
    const binaries = binaryNames.map(file => copy(file, path.join(nativeDir, file)));
    const fonts = assetFiles('assets/fonts').map(file => copy(file));
    for (const file of fontFiles) {
      if (fonts.find(entry => entry.path === file)?.sha256 !== sha256(path.join(root, file))) {
        throw new Error(`校验失败，发行包中的文件与源文件不一致：${file}`);
      }
    }
    const src = assetFiles('src');
    for (const file of ['src/index.html', 'src/webview2-bridge.js']) {
      if (!src.includes(file)) throw new Error(`缺少主界面资源：${file}`);
    }
    const webUI = [...src, 'vendor/miaoyan-windows/lib/preview.mjs',
      'assets/icon.ico', 'assets/suira-icon-runtime.png'].map(file => copy(file));
    const licenses = assetFiles('assets/licenses').map(file => copy(file));
    fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ name, version, description }, null, 2) + '\n');
    const metadata = recordFile('package.json');

    const manifest = JSON.stringify({ name, version, files }, null, 2) + '\n';
    fs.writeFileSync(path.join(stage, 'manifest.json'), manifest);
    const sum = entries => entries.reduce((total, entry) => total + entry.bytes, 0);
    const manifestBytes = Buffer.byteLength(manifest);
    const sizes = [
      ['原生二进制', sum(binaries)],
      ['字体和字体许可', sum(fonts)],
      ['网页界面和图标', sum(webUI)],
      ['其他许可和元数据', sum(licenses) + metadata.bytes + manifestBytes],
      ['总计', sum(files) + manifestBytes]
    ];

    // rmdir only removes an empty directory, including when another writer races us.
    if (fs.existsSync(output)) fs.rmdirSync(output);
    fs.renameSync(stage, output);
    console.log(`原生发行包：${output}`);
    for (const [label, bytes] of sizes) {
      console.log(`  ${label} ${(bytes / 1024 ** 2).toFixed(3)} MiB（${bytes} 字节）`);
    }
    console.log(`  MiSansVF.ttf SHA-256 ${fonts.find(entry => entry.path === fontFiles[0]).sha256}`);
  } finally {
    if (path.dirname(stage) === parent) fs.rmSync(stage, { recursive: true, force: true });
  }
}

function main(args) {
  const outputs = args.filter(arg => arg.startsWith('--out='));
  if (outputs.length > 1 || args.some(arg => arg !== '--skip-build' && !arg.startsWith('--out=')) ||
      outputs[0] === '--out=') {
    throw new Error('用法：node tools/build-native-dist.js [--skip-build] [--out=<目录>]');
  }
  const target = path.resolve(outputs[0]?.slice('--out='.length) ??
    path.join(root, 'dist-native', `Suira-${version}-native-win32-x64`));
  validateOutput(target);
  ensureNativeBinaries({ build: !args.includes('--skip-build') });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const parent = fs.realpathSync(path.dirname(target));
  const output = path.join(parent, path.basename(target));
  validateOutput(output);
  assemble(output, parent);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
