'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { hosts } = require('../lib/native-hosts');
const { ensureNativeHost } = require('../lib/key-watch');

const windowsLocales = Object.freeze(['en-US.pak', 'zh-CN.pak', 'zh-TW.pak']);
const koffiSourceDirs = ['doc', 'vendor', 'lib/native', 'src/abi'];

function removeEntry(directory, name) {
  fs.rmSync(path.join(directory, name), { recursive: true, force: true });
}

function pruneDirectoryEntries(directory, keep) {
  if (!fs.existsSync(directory)) return;
  for (const name of fs.readdirSync(directory)) {
    if (!keep.includes(name)) removeEntry(directory, name);
  }
}

function prunePackagedDir(stageDir) {
  pruneDirectoryEntries(path.join(stageDir, 'locales'), windowsLocales);

  const modules = path.join(stageDir, 'resources', 'app.asar.unpacked', 'node_modules');
  const onnxBinaries = path.join(modules, 'onnxruntime-node', 'bin', 'napi-v6');
  pruneDirectoryEntries(onnxBinaries, ['win32']);
  pruneDirectoryEntries(path.join(onnxBinaries, 'win32'), ['x64']);

  // Only the optional DirectML backend uses this private compiler. Electron
  // ships a different dxcompiler.dll at the application root for graphics.
  for (const name of ['DirectML.dll', 'dxcompiler.dll']) removeEntry(path.join(onnxBinaries, 'win32', 'x64'), name);

  const koffi = path.join(modules, 'koffi');
  for (const name of koffiSourceDirs) removeEntry(koffi, name);

  if (!fs.existsSync(modules)) return;
  for (const entry of fs.readdirSync(modules, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const relative = path.relative(modules, entry.parentPath);
    const inKoffi = relative === 'koffi' || relative.startsWith(`koffi${path.sep}`);
    if (/\.(?:d\.ts|map|test\.js)$/.test(entry.name) ||
        (inKoffi && /(?:^CMakeLists\.txt$|\.(?:md|h|hh|S)$)/.test(entry.name))) {
      fs.unlinkSync(path.join(entry.parentPath, entry.name));
    }
  }
}

// electron-builder locks the differential NSIS dictionary to 1 MiB. Keep
// per-file compression and the normal blockmap generator. Scope the change
// to the synchronous option selection in this target, even on build failure.
function configureInstaller(target) {
  if (target.name !== 'nsis' || !target.isBuildDifferentialAware) return;
  const differential = require('app-builder-lib/out/targets/differentialUpdateInfoBuilder');
  const buildPackage = target.buildAppPackage;
  target.buildAppPackage = function (...args) {
    const configure = differential.configureDifferentialAwareArchiveOptions;
    try {
      differential.configureDifferentialAwareArchiveOptions = options => ({
        ...configure(options), dictSize: 64, solid: false
      });
      return buildPackage.apply(this, args);
    } finally {
      differential.configureDifferentialAwareArchiveOptions = configure;
    }
  };
}

async function afterPack(context) {
  // NSIS may build through an ASCII junction to the checkout. Check the
  // actual destination, including any redirect inside the staging tree.
  const stage = fs.realpathSync(context.appOutDir);
  const dist = path.resolve(__dirname, '../dist');
  if (!stage.startsWith(dist + path.sep)) throw Error('Unexpected package staging directory');

  // Custom Electron distributions can include the runtime owner's Chromium cache.
  for (const name of ['udata', 'debug.log']) removeEntry(stage, name);
  if (context.electronPlatformName !== 'win32') return;

  for (const target of context.targets) configureInstaller(target);
  prunePackagedDir(stage);
  await require('./bundle-voice').copyNotices(path.join(stage, 'resources'));
  const sourceDir = path.resolve(__dirname, '../assets');
  await Promise.all(Object.entries(hosts).map(async ([name, { references }]) => {
    const result = await ensureNativeHost({
      sourcePath: path.join(sourceDir, `${name}.cs`),
      targetPath: path.join(stage, 'resources', 'native-hosts', `${name}.exe`),
      references, exact: true,
      onError: message => { throw Error(`Cannot compile ${name}: ${message}`); }
    });
    if (!result) throw Error(`Missing Windows helper: ${name}`);
  }));
}

module.exports = afterPack;
afterPack.prunePackagedDir = prunePackagedDir;
afterPack.configureInstaller = configureInstaller;
afterPack.windowsLocales = windowsLocales;
