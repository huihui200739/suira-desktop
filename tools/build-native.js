'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const native = path.join(root, 'native');
const output = path.join(native, 'bin', 'win32-x64');
const pkgVersion = require('../package.json').version || '0.0.0';
const targets = {
  input: { kind: 'dll', out: 'suira_input.dll', sources: ['input_events.cpp'], libs: ['user32.lib', 'kernel32.lib', 'dwmapi.lib'] },
  capture: { kind: 'dll', out: 'suira_capture.dll', sources: ['dxgi_capture.cpp'], libs: ['d3d11.lib', 'dxgi.lib', 'dwmapi.lib', 'user32.lib', 'gdi32.lib'] },
  stitch: { kind: 'dll', out: 'suira_stitch.dll', sources: ['simd_stitch.cpp'], libs: ['kernel32.lib'] },
  winocr: { kind: 'dll', out: 'suira_winocr.dll', sources: ['winrt_ocr.cpp'], libs: ['windowsapp.lib', 'ole32.lib', 'runtimeobject.lib'] },
  host: {
    kind: 'exe',
    out: 'suira-host.exe',
    sources: [
      'host_tray.cpp',
      'host_ipc.cpp',
      'host_backends.cpp',
      'suira_host_main.cpp',
      'native_store.cpp',
      'image_clipboard.cpp',
      'webview2_host.cpp',
      'app_index_native.cpp',
      'http_bridge.cpp',
      'd2d_engine.cpp',
      'overlay_surface.cpp',
      'mini_surfaces.cpp',
      'quickpanel_surface.cpp',
      'clipboardbar_surface.cpp',
      'host_workspace_ipc.cpp',
      'host_license.cpp',
      'host_updater.cpp',
      'host_worker.cpp'
    ],
    defines: ['UNICODE', '_UNICODE', 'SUIRA_HOST_FULL', `SUIRA_HOST_VERSION=\\"${pkgVersion}\\"`],
    libs: [
      'user32.lib', 'shell32.lib', 'gdi32.lib', 'dwmapi.lib', 'advapi32.lib',
      'ole32.lib', 'kernel32.lib', 'uuid.lib', 'winsqlite3.lib', 'bcrypt.lib',
      'crypt32.lib', 'windowscodecs.lib', 'ws2_32.lib', 'shlwapi.lib',
      'd3d11.lib', 'dxgi.lib', 'd2d1.lib', 'dcomp.lib', 'dwrite.lib', 'winhttp.lib'
    ]
  }
};

function findOnPath(file, env) {
  return (env.PATH || '').split(';').filter(Boolean)
    .map(dir => path.join(dir.replace(/^"|"$/g, ''), file)).find(file => fs.existsSync(file));
}

function vcvarsCandidates(env) {
  const roots = ['C:', 'D:'];
  const vswhere = findOnPath('vswhere.exe', env) || roots
    .map(drive => `${drive}/Program Files (x86)/Microsoft Visual Studio/Installer/vswhere.exe`)
    .find(file => fs.existsSync(file));
  const installations = [];
  if (vswhere) {
    const found = spawnSync(vswhere, ['-products', '*', '-version', '[17.0,18.0)', '-latest',
      '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-utf8', '-property', 'installationPath'],
    { encoding: 'utf8', windowsHide: true });
    if (found.status === 0 && found.stdout.trim()) installations.push(found.stdout.trim());
  }
  for (const drive of roots) {
    for (const base of ['Program Files/Microsoft Visual Studio/2022', 'Program Files (x86)/Microsoft Visual Studio/2022', 'develop/vs2022']) {
      for (const edition of ['Community', 'Professional', 'Enterprise', 'BuildTools']) {
        installations.push(`${drive}/${base}/${edition}`);
      }
    }
  }
  return installations.map(dir => path.resolve(dir, 'VC/Auxiliary/Build/vcvars64.bat'))
    .filter(file => fs.existsSync(file));
}

function vcvarsEnvironment(file, env) {
  const cmd = env.COMSPEC || 'cmd.exe';
  const setup = spawnSync(cmd, ['/d', '/u', '/s', '/c', `""${file}" >nul && set"`], {
    env, windowsHide: true, windowsVerbatimArguments: true, encoding: 'utf16le'
  });
  if (setup.status !== 0) return null;
  return Object.fromEntries(setup.stdout.split(/\r?\n/).filter(line => /^[^=]+=/.test(line)).map(line => {
    const split = line.indexOf('=');
    return [line.slice(0, split).toUpperCase(), line.slice(split + 1)];
  }));
}

function windowsSdk(env) {
  const roots = [env.WINDOWSSDKDIR];
  for (const view of ['32', '64']) {
    const sdk = spawnSync('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Microsoft SDKs\\Windows\\v10.0',
      '/v', 'InstallationFolder', `/reg:${view}`], { encoding: 'utf8', windowsHide: true });
    if (sdk.status === 0) roots.push(sdk.stdout.match(/InstallationFolder\s+REG_\w+\s+([^\r\n]+)/i)?.[1]?.trim());
  }
  roots.push('C:/Program Files (x86)/Windows Kits/10', 'D:/Program Files (x86)/Windows Kits/10', 'D:/Windows Kits/10');
  for (const dir of new Set(roots.filter(Boolean))) {
    const incDir = path.join(dir, 'Include');
    if (!fs.existsSync(incDir)) continue;
    const versions = fs.readdirSync(incDir);
    const ordered = versions.filter(version => /^10(?:\.\d+){3}$/.test(version))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    const version = ordered.find(version => ['Include/um/Windows.h', 'Include/ucrt/stdio.h', 'Lib/um/x64/kernel32.Lib',
      'Lib/ucrt/x64/ucrt.lib'].every(file => {
      const [section, ...suffix] = file.split('/');
      return fs.existsSync(path.join(dir, section, version, ...suffix));
    }));
    if (version) return { dir, version };
  }
  return null;
}

function findDirectMsvc(env) {
  const roots = ['C:', 'D:'];
  const bases = ['Program Files/Microsoft Visual Studio/2022', 'Program Files (x86)/Microsoft Visual Studio/2022', 'develop/vs2022'];
  const editions = ['Community', 'Professional', 'Enterprise', 'BuildTools'];
  const candidates = [];
  const onPath = findOnPath('cl.exe', env);
  if (onPath && path.basename(path.dirname(onPath)).toLowerCase() === 'x64') candidates.push(onPath);
  for (const drive of roots) {
    for (const base of bases) {
      for (const edition of editions) {
        const msvcRoot = path.join(`${drive}/${base}/${edition}`, 'VC', 'Tools', 'MSVC');
        if (!fs.existsSync(msvcRoot)) continue;
        const versions = fs.readdirSync(msvcRoot);
        versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
        for (const ver of versions) {
          const cl = path.join(msvcRoot, ver, 'bin', 'Hostx64', 'x64', 'cl.exe');
          if (fs.existsSync(cl)) candidates.push(cl);
        }
      }
    }
  }
  const sdk = windowsSdk(env);
  if (!sdk) return null;
  for (const cl of candidates) {
    const vc = path.resolve(path.dirname(cl), '../../..');
    if (!fs.existsSync(path.join(vc, 'include', 'vcruntime.h'))) continue;
    const sdkIncludes = ['ucrt', 'shared', 'um', 'winrt', 'cppwinrt'].map(part => path.join(sdk.dir, 'Include', sdk.version, part));
    const sdkLibs = ['ucrt', 'um'].map(part => path.join(sdk.dir, 'Lib', sdk.version, part, 'x64'));
    const nextEnv = { ...env };
    nextEnv.PATH = [path.dirname(cl), path.join(sdk.dir, 'bin', sdk.version, 'x64'), env.PATH].filter(Boolean).join(';');
    nextEnv.INCLUDE = [path.join(vc, 'include'), ...sdkIncludes, env.INCLUDE].filter(Boolean).join(';');
    nextEnv.LIB = [path.join(vc, 'lib', 'x64'), ...sdkLibs, env.LIB].filter(Boolean).join(';');
    nextEnv.WINDOWSSDKDIR = sdk.dir.endsWith(path.sep) ? sdk.dir : sdk.dir + path.sep;
    nextEnv.WINDOWSSDKVERSION = sdk.version;
    return { cl, env: nextEnv };
  }
  return null;
}

function buildTools() {
  const env = Object.fromEntries(Object.entries(process.env).map(([key, value]) => [key.toUpperCase(), value]));
  const onPath = findOnPath('cl.exe', env);
  if (onPath && env.VSCMD_ARG_TGT_ARCH === 'x64' && env.INCLUDE && env.LIB && env.WINDOWSSDKVERSION) {
    return { cl: onPath, env };
  }
  const direct = findDirectMsvc(env);
  if (direct) return direct;
  for (const file of new Set(vcvarsCandidates(env))) {
    const configured = vcvarsEnvironment(file, env);
    const cl = configured && findOnPath('cl.exe', configured);
    if (cl && configured.INCLUDE && configured.LIB && configured.WINDOWSSDKVERSION) return { cl, env: configured };
  }
  throw new Error('Visual Studio 2022 x64 MSVC tools or Windows SDK not found. Install the Desktop development with C++ workload.');
}

function latestHeader(dir) {
  if (!fs.existsSync(dir)) return 0;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  return entries.reduce((latest, entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return Math.max(latest, latestHeader(file));
    return /\.(?:h|hh|hpp|hxx|inl|inc)$/i.test(entry.name) ? Math.max(latest, fs.statSync(file).mtimeMs) : latest;
  }, 0);
}

function compile(toolchain, target, spec, sources, artifact) {
  const buildParent = fs.realpathSync(os.tmpdir());
  const temporary = fs.mkdtempSync(path.join(buildParent, 'suira-native-build-'));
  try {
    const built = path.join(temporary, path.basename(artifact));
    const isExe = spec.kind === 'exe';
    const defines = (spec.defines || []).map(def => `/D${def}`);
    const args = ['/nologo', ...(isExe ? [] : ['/LD']), '/O2', '/std:c++20', '/EHsc', '/MT', '/DNDEBUG',
      '/W4', '/utf-8', ...defines, `/I${path.join(native, 'include')}`,
      ...(isExe ? [`/Fo${temporary}\\`] : [`/Fo${path.join(temporary, `${target}.obj`)}`]),
      ...sources, '/link', ...(isExe ? [`/SUBSYSTEM:${spec.subsystem || 'WINDOWS'}`] : []), '/MACHINE:X64', '/INCREMENTAL:NO', `/OUT:${built}`,
      ...(isExe ? [] : [`/IMPLIB:${path.join(temporary, `${target}.lib`)}`]), ...spec.libs];
    const quote = arg => /\s/.test(arg) ? `"${arg}"` : arg;
    const response = path.join(temporary, 'compile.rsp');
    // UTF-16 keeps source, include and output paths intact in non-ASCII checkouts.
    fs.writeFileSync(response, '\uFEFF' + args.map(quote).join(' '), 'utf16le');
    console.log(`${quote(toolchain.cl)} ${args.map(quote).join(' ')}`);
    const result = spawnSync(toolchain.cl, [`@${response}`], {
      cwd: temporary, env: toolchain.env, stdio: 'inherit', windowsHide: true
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${target} compilation failed (${result.status ?? result.signal})`);
    try {
      fs.renameSync(built, artifact);
    } catch (err) {
      if (err && err.code === 'EXDEV') {
        fs.copyFileSync(built, artifact);
      } else {
        throw err;
      }
    }
    console.log(`${target}: built ${path.relative(root, artifact)} (${fs.statSync(artifact).size} bytes)`);
  } finally {
    if (path.dirname(temporary) === buildParent) fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function main(args) {
  const selection = args.find(arg => arg.startsWith('--target='))?.slice(9) ?? 'all';
  if ((selection !== 'all' && !Object.hasOwn(targets, selection)) ||
      args.some(arg => arg !== '--force' && arg !== `--target=${selection}`)) {
    throw new Error('Usage: node tools/build-native.js [--target=input|capture|stitch|winocr|host|all] [--force]');
  }
  if (process.platform !== 'win32') throw new Error('The native build requires Windows x64 MSVC.');
  const changed = Math.max(fs.statSync(__filename).mtimeMs, latestHeader(path.join(native, 'include')),
    latestHeader(path.join(native, 'src')));
  let toolchain;
  for (const target of selection === 'all' ? Object.keys(targets) : [selection]) {
    const spec = targets[target];
    const sources = spec.sources.map(file => path.join(native, 'src', file));
    const artifact = path.join(output, spec.out);
    const inputStats = sources.map(src => fs.statSync(src, { throwIfNoEntry: false }));
    if (inputStats.some(st => !st)) {
      const missing = spec.sources.filter((_, idx) => !inputStats[idx]).join(', ');
      console.log(`${target}: skipped (${missing} not present)`);
      continue;
    }
    const newestInput = Math.max(changed, ...inputStats.map(st => st.mtimeMs));
    const outStat = fs.statSync(artifact, { throwIfNoEntry: false });
    if (!args.includes('--force') && outStat && outStat.mtimeMs >= newestInput) {
      console.log(`${target}: up to date (${outStat.size} bytes)`);
      continue;
    }
    if (!toolchain) {
      toolchain = buildTools();
      console.log(`Windows SDK ${toolchain.env.WINDOWSSDKVERSION.replace(/[\\/]+$/, '')}`);
    }
    fs.mkdirSync(output, { recursive: true });
    compile(toolchain, target, spec, sources, artifact);
  }
  if (selection === 'all' || selection === 'host') {
    const loader = path.join(native, 'vendor', 'webview2', '1.0.4370.26', 'x64', 'WebView2Loader.dll');
    if (!fs.statSync(loader, { throwIfNoEntry: false })?.isFile()) throw new Error('Pinned WebView2 Loader is missing.');
    const loaderHash = createHash('sha256').update(fs.readFileSync(loader)).digest('hex');
    if (loaderHash !== '37996d81f0f3a13e93549f74f722fce25d70b00e93e4a470c34b75d7231bfd1d') {
      throw new Error('Pinned WebView2 Loader failed its SHA-256 check.');
    }
    fs.mkdirSync(output, { recursive: true });
    const destination = path.join(output, 'WebView2Loader.dll');
    fs.copyFileSync(loader, destination);
    console.log('webview2-loader: staged ' + path.relative(root, destination));
  }
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { buildTools, compile, targets, native, output };
