'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const root = path.resolve(__dirname, '..');
const sources = path.join(root, 'native', 'src');
const includes = path.join(root, 'native', 'include');

function versions(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(name => /^\d+(\.\d+)+$/.test(name))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
}

function findToolchain() {
  const env = Object.fromEntries(Object.entries(process.env).map(([key, value]) => [key.toUpperCase(), value]));
  const drives = new Set([env.SYSTEMDRIVE, 'C:', 'D:'].filter(Boolean));
  const editions = ['Community', 'Professional', 'Enterprise', 'BuildTools'];
  const vsRoots = [...drives].flatMap(drive => [
    drive + '/Program Files/Microsoft Visual Studio/2022',
    drive + '/Program Files (x86)/Microsoft Visual Studio/2022',
    drive + '/develop/vs2022'
  ]);
  const installs = [env.VSINSTALLDIR, ...vsRoots.flatMap(dir => editions.map(edition => path.join(dir, edition)))];
  const msvcRoots = new Set([env.VCTOOLSINSTALLDIR].filter(Boolean));
  for (const installation of installs.filter(Boolean)) {
    const dir = path.join(installation, 'VC', 'Tools', 'MSVC');
    for (const version of versions(dir)) msvcRoots.add(path.join(dir, version));
  }
  const vc = [...msvcRoots].find(dir => [
    'bin/Hostx64/x64/cl.exe', 'include/vcruntime.h', 'lib/x64/libcmt.lib'
  ].every(file => fs.existsSync(path.join(dir, file))));
  assert.ok(vc, '找不到 VS 2022 x64 C++ 编译工具');
  const sdkRoots = [env.WINDOWSSDKDIR, ...[...drives].flatMap(drive => [
    drive + '/Program Files (x86)/Windows Kits/10', drive + '/Windows Kits/10'
  ])].filter(Boolean);
  for (const sdk of new Set(sdkRoots)) {
    const version = versions(path.join(sdk, 'Include')).find(version => [
      'Include/um/Windows.h', 'Include/ucrt/stdio.h', 'Lib/um/x64/kernel32.lib', 'Lib/ucrt/x64/ucrt.lib'
    ].every(file => {
      const [section, ...suffix] = file.split('/');
      return fs.existsSync(path.join(sdk, section, version, ...suffix));
    }));
    if (!version) continue;
    const compilerDir = path.join(vc, 'bin', 'Hostx64', 'x64');
    const sdkPath = (section, ...suffix) => path.join(sdk, section, version, ...suffix);
    return {
      compiler: path.join(compilerDir, 'cl.exe'),
      msvcVersion: path.basename(vc),
      sdkVersion: version,
      env: {
        ...env,
        // Keep the warning and CRT flags independent of developer prompt defaults.
        CL: '',
        _CL_: '',
        LINK: '',
        _LINK_: '',
        PATH: [compilerDir, sdkPath('bin', 'x64'), env.PATH].join(';'),
        INCLUDE: [path.join(vc, 'include'), ...['ucrt', 'shared', 'um', 'winrt']
          .map(dir => sdkPath('Include', dir))].join(';'),
        LIB: [path.join(vc, 'lib', 'x64'), sdkPath('Lib', 'ucrt', 'x64'), sdkPath('Lib', 'um', 'x64')].join(';')
      }
    };
  }
  throw new Error('找不到可用的 Windows 10/11 SDK');
}

function build(scratch) {
  const started = performance.now();
  const { compiler, msvcVersion, sdkVersion, env } = findToolchain();
  const discoveryMs = performance.now() - started;
  const response = path.join(scratch, 'compile.rsp');
  const dll = path.join(scratch, 'suira_services.dll');
  const args = ['/nologo', '/LD', '/MT', '/O2', '/std:c++20', '/EHsc', '/W4', '/WX', '/utf-8', '/DNDEBUG',
    '/DSUIRA_SERVICES_DLL', '/I' + includes, path.join(sources, 'app_index_native.cpp'),
    path.join(sources, 'http_bridge.cpp'), '/link', '/MACHINE:X64', '/INCREMENTAL:NO', '/WX', '/OUT:suira_services.dll',
    'ole32.lib', 'shell32.lib', 'user32.lib', 'gdi32.lib', 'windowscodecs.lib', 'ws2_32.lib', 'iphlpapi.lib', 'uuid.lib'];
  fs.writeFileSync(response, '\uFEFF' + args.map(arg => /\s/.test(arg) ? '"' + arg + '"' : arg).join(' '), 'utf16le');
  const result = spawnSync(compiler, ['@' + response], { cwd: scratch, env, encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  const log = result.stdout + result.stderr;
  assert.equal(result.status, 0, log);
  assert.doesNotMatch(log, /\b(?:warning|警告)\s+[A-Z]+\d+/i);
  console.log('MSVC %s / SDK %s，直接发现 %s ms', msvcVersion, sdkVersion, discoveryMs.toFixed(3));
  console.log('DLL %d 字节，/W4 /WX 零警告', fs.statSync(dll).size);
  return dll;
}

function verifyApps(readString, scan) {
  const started = performance.now();
  const json = readString(scan);
  const elapsed = performance.now() - started;
  const apps = JSON.parse(json);
  const { isNoiseShortcut, startMenuDirs } = require('../lib/app-index');
  const startMenu = apps.filter(app => app.source.endsWith('-start-menu'));
  assert.ok(startMenu.length > 0, '应从真实开始菜单读取应用');
  assert.ok(startMenu.some(app => /\.lnk$/i.test(app.filePath) && path.isAbsolute(app.targetPath)),
    '至少一个开始菜单快捷方式应解析出真实目标');
  const names = new Set();
  for (const app of apps) {
    assert.equal(typeof app.name, 'string');
    assert.equal(typeof app.targetPath, 'string');
    assert.equal(typeof app.iconLocation, 'string');
    assert.ok(Number.isInteger(app.iconIndex));
    assert.ok(['user-start-menu', 'common-start-menu', 'desktop'].includes(app.source));
    assert.ok(path.isAbsolute(app.filePath) && /\.(lnk|url)$/i.test(app.filePath));
    assert.ok(fs.statSync(app.filePath).isFile());
    assert.ok(!isNoiseShortcut(app.name), '应过滤快捷方式 ' + app.name);
    const name = app.name.toLowerCase();
    assert.ok(!names.has(name), '重复的应用名称 ' + app.name);
    names.add(name);
  }
  const roots = startMenuDirs();
  assert.ok(startMenu.some(app => roots.some(dir => app.filePath.toLowerCase().startsWith(dir.toLowerCase() + '\\'))));
  console.log('应用扫描 %s ms，开始菜单 %d 项，桌面 %d 项', elapsed.toFixed(3), startMenu.length, apps.length - startMenu.length);
}

async function verifyIcon(readString, extract) {
  const candidates = [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'notepad.exe'),
    path.join(root, 'assets', 'icon.ico')];
  for (const file of candidates) {
    const started = performance.now();
    const url = readString(() => extract(file, 0));
    const elapsed = performance.now() - started;
    if (!url) continue;
    assert.match(url, /^data:image\/png;base64,iVBOR/);
    const png = Buffer.from(url.slice('data:image/png;base64,'.length), 'base64');
    assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    assert.equal(png.readUInt32BE(8), 13, 'IHDR chunk length');
    assert.equal(png.toString('ascii', 12, 16), 'IHDR');
    const width = png.readUInt32BE(16);
    assert.ok([48, 64].includes(width));
    assert.equal(png.readUInt32BE(20), width);
    const { data, info } = await require('sharp')(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.equal(info.width, width);
    assert.ok(data.some((value, index) => index % 4 === 3 && value > 0), '图标不应全透明');
    console.log('图标 %s，%dx%d，%s ms', path.basename(file), width, width, elapsed.toFixed(3));
    return png;
  }
  assert.fail('记事本和项目图标均未返回 PNG');
}

function connect(port) {
  const socket = net.createConnection({ host: '127.0.0.1', port });
  socket.setTimeout(3000, () => socket.destroy(new Error('HTTP 测试连接超时')));
  return socket;
}

async function rawRequest(port, target) {
  const socket = connect(port);
  try {
    await once(socket, 'connect');
    socket.write('GET ' + target + ' HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
    const chunks = [];
    for await (const chunk of socket) chunks.push(chunk);
    const response = Buffer.concat(chunks).toString('latin1');
    assert.match(response, /\r\n\r\n/);
    return response;
  } finally {
    socket.destroy();
  }
}

async function verifyHttp(native, png, scratch) {
  let server = native.start();
  assert.ok(server, 'HTTP 服务启动失败');
  let stalled;
  let downloading;
  try {
    const port = native.port(server);
    assert.ok(port > 0);
    const text = Buffer.from('随序，本地服务 🌐\n');
    const file = path.join(scratch, '中文大图.PNG');
    // A file larger than a write batch exercises streaming offsets across events.
    const fileBody = Buffer.concat([png, Buffer.alloc(3 * 1024 * 1024, 0x80), png]);
    fs.writeFileSync(file, fileBody);
    assert.equal(native.setRoute(server, '/text', 'text/plain; charset=utf-8', text, text.length), 1);
    assert.equal(native.setRoute(server, '/thumb/icon.png', null, png, png.length), 1);
    assert.equal(native.setRoute(server, '/thumb/%2e%2e/text', null, text, text.length), 0);
    assert.equal(native.setRoute(server, '/bad-header', 'text/plain\r\nInjected: yes', text, text.length), 0);
    assert.equal(native.setFileRoute(server, '/file/token', null, file), 1);
    assert.equal(native.setFileRoute(server, '/file/missing', null, file + '.missing'), 0);

    const base = 'http://127.0.0.1:' + port;
    const request = (route, options) => fetch(base + route, { signal: AbortSignal.timeout(3000), ...options });
    const verifyBody = async (route, status, mime, expected) => {
      const response = await request(route);
      assert.equal(response.status, status, route);
      assert.equal(response.headers.get('content-type'), mime, route);
      assert.equal(response.headers.get('content-length'), String(expected.length), route);
      assert.equal(response.headers.get('cache-control'), 'no-store', route);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected, route);
    };

    // Keep an unfinished request connected while other clients fetch complete responses.
    stalled = connect(port);
    await once(stalled, 'connect');
    stalled.write('GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n');
    const started = performance.now();
    await Promise.all([
      verifyBody('/health', 200, 'application/json; charset=utf-8', Buffer.from('{"ok":true}')),
      verifyBody('/text', 200, 'text/plain; charset=utf-8', text),
      verifyBody('/thumb/icon.png?cache=1', 200, 'image/png', png),
      verifyBody('/file/token', 200, 'image/png', fileBody),
      verifyBody('/unknown', 404, 'text/plain; charset=utf-8', Buffer.alloc(0)),
      verifyBody('/../', 404, 'text/plain; charset=utf-8', Buffer.alloc(0))
    ]);
    const roundtrip = performance.now() - started;
    const head = await request('/file/token', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(fileBody.length));
    assert.equal((await head.arrayBuffer()).byteLength, 0);

    // Fetch normalizes dot segments; raw targets must be rejected before route lookup.
    for (const target of ['/thumb/../file/token', '/thumb/%2e%2e/file/token', '/thumb/%2e%2e%2ffile/token',
      '/thumb/%2e%2e%5cfile/token', '/thumb/%252e%252e/file/token', '//file/token']) {
      assert.match(await rawRequest(port, target), /^HTTP\/1\.1 404 Not Found\r\n/);
    }
    const method = await request('/health', { method: 'POST' });
    assert.equal(method.status, 405);
    assert.equal(method.headers.get('allow'), 'GET, HEAD');

    downloading = connect(port);
    await once(downloading, 'connect');
    downloading.write('GET /file/token HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
    const [first] = await once(downloading, 'data');
    assert.match(first.toString('latin1'), /^HTTP\/1\.1 200 OK\r\n/);
    downloading.pause();
    const closed = once(stalled, 'close');
    const last = performance.now();
    native.stop(server);
    const shutdown = performance.now() - last;
    server = null;
    assert.ok(shutdown < 100, 'HTTP 服务关闭耗时 ' + shutdown.toFixed(3) + ' ms');
    await closed;
    await assert.rejects(request('/health'), error => error.cause?.code === 'ECONNREFUSED');
    // An open route denies new write handles. This also verifies release of its file handle.
    fs.closeSync(fs.openSync(file, 'r+'));
    console.log('HTTP 文本、PNG、文件、HEAD、404 和路径检查通过，并发请求 %s ms，关闭 %s ms',
      roundtrip.toFixed(3), shutdown.toFixed(3));
  } finally {
    downloading?.destroy();
    stalled?.destroy();
    if (server) native.stop(server);
  }
}

function verifyHttpHandles(koffi, native) {
  const kernel = koffi.load('kernel32.dll');
  try {
    const currentProcess = kernel.func('GetCurrentProcess', 'void *', []);
    const getHandleCount = kernel.func('GetProcessHandleCount', 'int', ['void *',
      koffi.out(koffi.pointer('uint32_t'))]);
    const processHandle = currentProcess();
    const countHandles = () => {
      const count = [0];
      assert.ok(getHandleCount(processHandle, count));
      return count[0];
    };
    const cycle = () => {
      const handle = native.start();
      assert.ok(handle);
      native.stop(handle);
    };
    cycle();
    const before = countHandles();
    for (let i = 0; i < 8; i++) cycle();
    assert.equal(countHandles(), before, 'HTTP 启停不应残留句柄');
    console.log('重复启停 8 次，进程句柄净增加 0');
  } finally {
    kernel.unload();
  }
}

async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    console.log('跳过原生服务测试，需要 Windows x64');
    return;
  }
  const koffi = require('koffi');
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'suira-native-services-'));
  let library;
  try {
    library = koffi.load(build(scratch));
    const free = library.func('suira_services_free', 'void', ['void *']);
    const readString = call => {
      const result = call();
      if (!result) return null;
      try {
        return koffi.decode(result, 'char', -1);
      } finally {
        free(result);
      }
    };
    const scan = library.func('suira_apps_scan_json', 'void *', []);
    const extract = library.func('suira_icon_extract_dataurl', 'void *', ['str16', 'int']);
    const native = {
      start: library.func('suira_http_start', 'void *', []),
      port: library.func('suira_http_port', 'uint16_t', ['void *']),
      setRoute: library.func('suira_http_set_route', 'int', ['void *', 'str', 'str', 'void *', 'size_t']),
      setFileRoute: library.func('suira_http_set_file_route', 'int', ['void *', 'str', 'str', 'str16']),
      stop: library.func('suira_http_stop', 'void', ['void *'])
    };
    verifyApps(readString, scan);
    assert.equal(readString(() => extract(path.join(scratch, 'missing.ico'), 0)), null);
    await verifyHttp(native, await verifyIcon(readString, extract), scratch);
    verifyHttpHandles(koffi, native);
  } finally {
    library?.unload();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
