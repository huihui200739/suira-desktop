'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const nativeDir = path.join(root, 'native', 'bin', 'win32-x64');
const binaryNames = [
  'suira-host.exe',
  'suira_input.dll',
  'suira_capture.dll',
  'suira_stitch.dll',
  'suira_winocr.dll',
  'WebView2Loader.dll'
];

function ensureNativeBinaries({ build = false, force = false, buildIfMissing = false } = {}) {
  const missingBinaries = () => binaryNames.filter(name => {
    const stat = fs.statSync(path.join(nativeDir, name), { throwIfNoEntry: false });
    return !stat?.isFile() || stat.size === 0;
  });
  if (build || force || (buildIfMissing && missingBinaries().length)) {
    const args = [path.join(__dirname, 'build-native.js'), '--target=all'];
    if (force) args.push('--force');
    const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit', windowsHide: true });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`原生构建失败（${result.status ?? result.signal}）`);
  }
  const missing = missingBinaries();
  if (missing.length) throw new Error(`缺少原生文件：${missing.join('、')}。请运行 node tools/build-native.js --target=all。`);
}

function main(args) {
  if (process.platform !== 'win32') throw new Error('原生启动器需要 Windows。');
  ensureNativeBinaries({ buildIfMissing: true, force: args.includes('--rebuild') });
  const executable = path.join(nativeDir, binaryNames[0]);
  if (args.includes('--check')) {
    console.log(`已核对原生宿主和 ${binaryNames.length - 1} 个依赖 DLL：${nativeDir}`);
    return;
  }

  const forwarded = args.filter(arg => arg !== '--rebuild');
  const diagnostic = forwarded.some(arg => ['--diag', '--smoke-test', '--ipc-selftest'].includes(arg));
  const host = spawn(executable, forwarded, {
    detached: true,
    stdio: diagnostic ? 'inherit' : 'ignore'
  });
  host.once('error', error => fail(new Error(`无法启动原生宿主：${error.message}`)));
  host.once('spawn', () => {
    const message = `已启动随序原生宿主（PID ${host.pid}）：${executable}`;
    if (diagnostic) console.error(message);
    else {
      console.log(message);
      host.unref();
    }
  });
  if (diagnostic) {
    host.once('exit', (code, signal) => {
      if (signal) fail(new Error(`原生宿主因 ${signal} 退出`));
      else process.exitCode = code;
    });
  }
}

function fail(error) {
  console.error(error.message);
  process.exitCode = 1;
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    fail(error);
  }
}

module.exports = { binaryNames, nativeDir, ensureNativeBinaries };
