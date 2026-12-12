'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { buildTools, compile } = require('../tools/build-native.js');
const { makeCompilerArgs, writeFeed } = require('../tools/build-native-installer.js');

const root = path.resolve(__dirname, '..');
const native = path.join(root, 'native');
const version = require('../package.json').version;

const probeSource = String.raw`
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include "suira_updater.h"
#include "suira_worker.h"
#include <fstream>
#include <iostream>
#include <string>
#include <utility>

namespace suira {
RpcResult RpcResult::Success(std::string value) { return {std::move(value), {}, {}}; }
RpcResult RpcResult::Error(std::string_view code, std::string_view message) {
    return {"null", std::string(code), std::string(message)};
}
}

namespace {
std::string ReadStdin() {
    std::string value;
    char buffer[4096];
    for (;;) {
        DWORD read = 0;
        if (!ReadFile(GetStdHandle(STD_INPUT_HANDLE), buffer, sizeof(buffer), &read, nullptr) || !read) break;
        value.append(buffer, read);
    }
    return value;
}

std::string Quote(std::string_view value) {
    std::string out = "\"";
    for (const unsigned char ch : value) {
        if (ch == '"' || ch == '\\') out.push_back('\\');
        if (ch == '\n') out += "\\n";
        else if (ch == '\r') out += "\\r";
        else if (ch >= 0x20) out.push_back(static_cast<char>(ch));
    }
    return out + '"';
}

std::wstring ModulePath() {
    std::wstring path(32768, L'\0');
    const DWORD length = GetModuleFileNameW(nullptr, path.data(), static_cast<DWORD>(path.size()));
    if (!length || length >= path.size()) return {};
    path.resize(length);
    return path;
}

int Update(int argc, wchar_t** argv) {
    if (argc < 3) return 2;
    const std::string currentVersion = argc >= 4 ? "0.2.82" : "0.2.81";
    suira::NativeUpdater updater(currentVersion, argv[2]);
    const auto check = updater.HandleUpdatesCheck();
    if (std::wstring_view(argv[1]) == L"--update-check") {
        std::cout << check.json << std::endl;
        return 0;
    }
    const auto download = updater.HandleUpdatesDownload();
    std::cout << "{\"check\":" << check.json << ",\"download\":" << download.json << '}' << std::endl;
    return 0;
}

int WorkerChild(int argc, wchar_t** argv) {
    if (argc < 3) return 2;
    if (std::wstring_view(argv[2]) == L"timeout") Sleep(600);
    if (std::wstring_view(argv[2]) == L"crash") return 73;
    std::cout << "{\"echo\":" << Quote(ReadStdin()) << '}' << std::endl;
    return 0;
}

int Worker(int argc, wchar_t** argv) {
    const std::wstring executable = ModulePath();
    const std::wstring mode = argc >= 3 ? argv[2] : L"success";
    const auto timeout = mode == L"timeout" ? 100u : 3000u;
    const auto result = suira::RunShortLivedWorker(executable, {L"--worker-child", mode},
        "{\"probe\":true}", timeout);
    std::cout << "{\"started\":" << (result.started ? "true" : "false")
        << ",\"timedOut\":" << (result.timedOut ? "true" : "false")
        << ",\"crashed\":" << (result.crashed ? "true" : "false")
        << ",\"exitCode\":" << result.exitCode
        << ",\"stdout\":" << Quote(result.stdoutText)
        << ",\"error\":" << Quote(result.error) << '}' << std::endl;
    return 0;
}
}

int wmain(int argc, wchar_t** argv) {
    if (argc < 2) return 2;
    const std::wstring_view command(argv[1]);
    if (command == L"--worker-child") return WorkerChild(argc, argv);
    if (command == L"--worker") return Worker(argc, argv);
    if (command == L"--update-check" || command == L"--update-download") return Update(argc, argv);
    return 2;
}
`;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', windowsHide: true, ...options });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout || `${command} failed`);
  return result.stdout.trim();
}

function runAsync(command, args, { timeoutMs = 30_000, ...options } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, windowsHide: true, ...options });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error(`${command} timed out after ${timeoutMs} ms`));
      if (code !== 0) return reject(new Error(stderr || stdout || `${command} failed (${code ?? signal})`));
      resolve(stdout.trim());
    });
  });
}

function compileProbe(directory) {
  const source = path.join(directory, 'delivery-probe.cpp');
  const executable = path.join(directory, 'delivery-probe.exe');
  fs.writeFileSync(source, probeSource, 'utf8');
  const toolchain = buildTools();
  compile(toolchain, 'delivery-probe', {
    kind: 'exe',
    subsystem: 'CONSOLE',
    defines: ['UNICODE', '_UNICODE'],
    libs: ['kernel32.lib', 'shell32.lib', 'winhttp.lib', 'bcrypt.lib', 'crypt32.lib']
  }, [source, path.join(native, 'src', 'host_updater.cpp'), path.join(native, 'src', 'host_worker.cpp')], executable);
  return executable;
}

function startFeed(payload, badDigest = false) {
  const digest = crypto.createHash('sha512').update(payload).digest('base64');
  const feed = [
    'version: 0.2.82',
    'path: installer.exe',
    `sha512: ${badDigest ? Buffer.alloc(64).toString('base64') : digest}`,
    `size: ${payload.length}`,
    'files:',
    '  - url: installer.exe',
    `    sha512: ${badDigest ? Buffer.alloc(64).toString('base64') : digest}`,
    `    size: ${payload.length}`,
    ''
  ].join('\n');
  const server = http.createServer((request, response) => {
    if (request.url === '/latest.yml') {
      response.writeHead(200, { 'content-type': 'text/yaml; charset=utf-8' });
      response.end(feed);
    } else if (request.url === '/installer.exe') {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.end(payload);
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/latest.yml` }));
  });
}

async function testUpdater(probe, directory) {
  const payload = Buffer.from('native installer test payload\n', 'utf8');
  const feed = await startFeed(payload);
  const profile = path.join(directory, 'update-ok');
  fs.mkdirSync(profile);
  try {
    const output = JSON.parse(await runAsync(probe, ['--update-download', profile], {
      env: { ...process.env, SUIRA_UPDATE_FEED_URL: feed.url }
    }));
    assert.equal(output.check.phase, 'available', JSON.stringify(output.check));
    assert.equal(output.check.version, '0.2.82');
    assert.equal(output.download.phase, 'ready', JSON.stringify(output.download));
    assert.equal(output.download.percent, 100);
    assert.ok(fs.existsSync(output.download.path));
    assert.deepEqual(fs.readFileSync(output.download.path), payload);
  } finally {
    await new Promise(resolve => feed.server.close(resolve));
  }

  const mismatch = await startFeed(payload, true);
  const mismatchProfile = path.join(directory, 'update-mismatch');
  fs.mkdirSync(mismatchProfile);
  try {
    const output = JSON.parse(await runAsync(probe, ['--update-download', mismatchProfile], {
      env: { ...process.env, SUIRA_UPDATE_FEED_URL: mismatch.url }
    }));
    assert.equal(output.check.phase, 'available', JSON.stringify(output.check));
    assert.equal(output.download.phase, 'error');
    assert.match(output.download.message, /SHA-512/);
    assert.equal(fs.existsSync(path.join(mismatchProfile, 'updates', 'installer.exe')), false);
  } finally {
    await new Promise(resolve => mismatch.server.close(resolve));
  }

  const current = await startFeed(payload);
  try {
    const currentProfile = path.join(directory, 'update-current');
    fs.mkdirSync(currentProfile);
    const output = JSON.parse(await runAsync(probe, ['--update-check', currentProfile, 'same-version'], {
      env: { ...process.env, SUIRA_UPDATE_FEED_URL: current.url }
    }));
    assert.equal(output.phase, 'current');
  } finally {
    await new Promise(resolve => current.server.close(resolve));
  }
  console.log('Native updater feed, download, and SHA-512 rejection passed');
}

function testWorker(probe) {
  const success = JSON.parse(run(probe, ['--worker', 'success']));
  assert.equal(success.started, true);
  assert.equal(success.timedOut, false);
  assert.equal(success.crashed, false);
  assert.deepEqual(JSON.parse(success.stdout), { echo: '{"probe":true}' });

  const timeout = JSON.parse(run(probe, ['--worker', 'timeout']));
  assert.equal(timeout.started, true);
  assert.equal(timeout.timedOut, true);
  assert.equal(timeout.crashed, false);

  const crash = JSON.parse(run(probe, ['--worker', 'crash']));
  assert.equal(crash.started, true);
  assert.equal(crash.timedOut, false);
  assert.equal(crash.crashed, true);
  console.log('Native Job Object worker success, timeout, and crash isolation passed');
}

function testInstaller(directory) {
  const compiler = makeCompilerArgs('stage', 'output', 'installer.nsi');
  assert.deepEqual(compiler.args.slice(0, 2), ['/INPUTCHARSET', 'UTF8']);
  assert.equal(compiler.args.at(-1), 'installer.nsi');
  const output = path.join(directory, 'installer-output');
  const result = spawnSync(process.execPath, [path.join(root, 'tools', 'build-native-installer.js'), '--dry-run', `--out=${output}`], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 180_000
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const reportStart = result.stdout.lastIndexOf('\n{') + 1;
  const report = JSON.parse(result.stdout.slice(reportStart));
  assert.equal(report.ok, true);
  assert.equal(report.dryRun, true);
  assert.equal(report.version, version);
  assert.equal(report.fontHashes.length, 2);
  assert.equal(report.fontHashes[0].source, report.fontHashes[0].staged);
  assert.equal(report.fontHashes[1].source, report.fontHashes[1].staged);
  assert.ok(report.files >= 10);
  const script = fs.readFileSync(path.join(root, 'build', 'native-installer.nsi'), 'utf8');
  assert.match(script, /Software\\Classes\\suira/);
  assert.doesNotMatch(script, /\$APPDATA|suira\.db/);
  console.log(`Native NSIS dry-run passed with ${report.files} staged files`);
}

function testUpdateFeed(directory) {
  const output = path.join(directory, 'update-feed');
  fs.mkdirSync(output);
  const installer = path.join(directory, `Suira-Native-${version}-x64.exe`);
  const payload = Buffer.from('native feed fixture', 'utf8');
  fs.writeFileSync(installer, payload);
  writeFeed(output, installer);

  const latestPath = path.join(output, 'latest.yml');
  const latestLines = fs.readFileSync(latestPath, 'utf8').trim().split(/\r?\n/);
  const digest = crypto.createHash('sha512').update(payload).digest('base64');
  assert.ok(latestLines.includes(`version: ${version}`));
  assert.ok(latestLines.includes(`path: ${path.basename(installer)}`));
  assert.ok(latestLines.includes(`sha512: ${digest}`));
  assert.ok(latestLines.includes(`size: ${payload.length}`));

  const sums = fs.readFileSync(path.join(output, 'SHA256SUMS.txt'), 'utf8');
  for (const file of [installer, latestPath]) {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    assert.ok(sums.includes(`${hash}  ${path.basename(file)}`));
  }
  console.log('Native updater feed and SHA-256SUMS generation passed');
}

async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    console.log('Native delivery gate test requires Windows x64');
    return;
  }
  const temporary = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'suira-native-delivery-'));
  try {
    if (!process.argv.includes('--probe-only')) {
      console.log(run(process.execPath, [path.join(root, 'tools', 'build-native.js'), '--target=host']));
      console.log(run(process.execPath, [path.join(root, 'tests', 'test-native-host-daemon.js')], { timeout: 120_000 }));
      console.log(run(process.execPath, [path.join(root, 'tests', 'test-native-dist.js')], { timeout: 120_000 }));
    }
    const probe = compileProbe(temporary);
    await testUpdater(probe, temporary);
    testWorker(probe);
    testUpdateFeed(temporary);
    testInstaller(temporary);
    console.log('Native delivery gates passed');
  } finally {
    if (path.dirname(temporary) === fs.realpathSync(os.tmpdir())) fs.rmSync(temporary, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
