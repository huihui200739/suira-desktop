'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const root = path.resolve(__dirname, '..');
const version = name => /^\d+(?:\.\d+){2,3}$/.test(name);
const newestFirst = (a, b) => b.localeCompare(a, 'en', { numeric: true });
const listVersions = dir => fs.existsSync(dir) ? fs.readdirSync(dir).filter(version).sort(newestFirst) : [];

function findMsvc() {
  const env = Object.fromEntries(Object.entries(process.env).map(([key, value]) => [key.toUpperCase(), value]));
  const vswhere = path.join(env['PROGRAMFILES(X86)'], 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  const vsRoots = [env.VSINSTALLDIR];
  if (fs.existsSync(vswhere)) {
    const found = spawnSync(vswhere, ['-products', '*', '-version', '[17.0,18.0)', '-latest',
      '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-utf8', '-property', 'installationPath'],
    { encoding: 'utf8', windowsHide: true });
    if (found.status === 0) vsRoots.push(found.stdout.trim());
  }
  for (const drive of [env.SYSTEMDRIVE || 'C:', 'D:']) {
    for (const base of ['Program Files/Microsoft Visual Studio/2022', 'Program Files (x86)/Microsoft Visual Studio/2022', 'develop/vs2022']) {
      for (const edition of ['Community', 'Professional', 'Enterprise', 'BuildTools']) {
        vsRoots.push(path.join(drive + '/', base, edition));
      }
    }
  }
  const installation = vsRoots.filter(Boolean).map(dir => {
    const vcRoot = path.join(dir, 'VC', 'Tools', 'MSVC');
    const vc = listVersions(vcRoot).map(name => path.join(vcRoot, name)).find(candidate =>
      ['bin/Hostx64/x64/cl.exe', 'include/vcruntime.h', 'lib/x64/libcmt.lib']
        .every(file => fs.existsSync(path.join(candidate, file))));
    return { dir, vc };
  }).find(item => item.vc);
  assert(installation, '找不到 Visual Studio 2022 x64 MSVC');

  const sdkRoots = [env.WINDOWSSDKDIR, path.join(env['PROGRAMFILES(X86)'], 'Windows Kits', '10')];
  for (const view of ['32', '64']) {
    const sdk = spawnSync('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Microsoft SDKs\\Windows\\v10.0',
      '/v', 'InstallationFolder', '/reg:' + view], { windowsHide: true, encoding: 'utf8' });
    if (sdk.status === 0) sdkRoots.push(sdk.stdout.match(/InstallationFolder\s+REG_\w+\s+([^\r\n]+)/i)?.[1]?.trim());
  }
  const sdk = sdkRoots.filter(Boolean).map(dir => ({
    dir,
    version: listVersions(path.join(dir, 'Include')).find(name =>
      [['Include', 'um/Windows.h'], ['Include', 'ucrt/stdio.h'], ['Lib', 'um/x64/kernel32.lib'], ['Lib', 'ucrt/x64/ucrt.lib']]
        .every(([section, file]) => fs.existsSync(path.join(dir, section, name, file))))
  })).find(item => item.version);
  assert(sdk, '找不到 Windows SDK');

  const bin = path.join(installation.vc, 'bin', 'Hostx64', 'x64');
  env.PATH = [bin, env.PATH].join(';');
  env.INCLUDE = [path.join(installation.vc, 'include'),
    ...['ucrt', 'shared', 'um', 'winrt'].map(part => path.join(sdk.dir, 'Include', sdk.version, part))].join(';');
  env.LIB = [path.join(installation.vc, 'lib', 'x64'),
    ...['ucrt', 'um'].map(part => path.join(sdk.dir, 'Lib', sdk.version, part, 'x64'))].join(';');
  return {
    cl: path.join(bin, 'cl.exe'), env
  };
}

const probeSource = String.raw`
#include "suira_webview2.h"

#include <TlHelp32.h>
#include <Psapi.h>

#include <chrono>
#include <cstdio>
#include <map>
#include <string>
#include <vector>

using Clock = std::chrono::steady_clock;

double ms(Clock::duration elapsed) {
    return std::chrono::duration<double, std::milli>(elapsed).count();
}

SIZE_T workingSet() {
    PROCESS_MEMORY_COUNTERS counters{};
    K32GetProcessMemoryInfo(GetCurrentProcess(), &counters, sizeof(counters));
    return counters.WorkingSetSize;
}

std::vector<DWORD> browserProcesses(DWORD root) {
    const auto snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return {};
    std::multimap<DWORD, DWORD> children;
    PROCESSENTRY32W entry{};
    entry.dwSize = sizeof(entry);
    if (Process32FirstW(snapshot, &entry)) {
        do {
            if (_wcsicmp(entry.szExeFile, L"msedgewebview2.exe") == 0) {
                children.emplace(entry.th32ParentProcessID, entry.th32ProcessID);
            }
        } while (Process32NextW(snapshot, &entry));
    }
    CloseHandle(snapshot);
    std::vector<DWORD> tree{root};
    for (size_t i = 0; i < tree.size(); ++i) {
        const auto [first, last] = children.equal_range(tree[i]);
        for (auto child = first; child != last; ++child) tree.push_back(child->second);
    }
    if (root == GetCurrentProcessId()) tree.erase(tree.begin());
    return tree;
}

int exercise(const wchar_t* appRoot, const wchar_t* dataDir, const wchar_t* bootstrap) {
    Clock::time_point started, ping, done;
    bool finished = false;
    HRESULT error = S_OK;
    std::map<std::string, unsigned int> closeCounts;
    suira::WebView2Host* host = nullptr;
    suira::WebView2Options options;
    options.appRoot = appRoot;
    options.userDataDir = dataDir;
    options.onError = [&](auto id, HRESULT status) {
        std::fprintf(stderr, "%.*s failed: 0x%08lx\n", static_cast<int>(id.size()), id.data(), status);
        error = status;
    };
    options.onClosed = [&](auto id) { ++closeCounts[std::string(id)]; };
    options.onMessage = [&](auto id, auto json) {
        if (id != "rpc") {
            error = E_UNEXPECTED;
        } else if (json == R"({"id":1,"ping":"suira"})" && ping == Clock::time_point{}) {
            ping = Clock::now();
            error = host->postMessageJson(id, R"({"id":1,"pong":"ok"})");
        } else if (json == R"({"done":true})" && ping != Clock::time_point{}) {
            done = Clock::now();
            finished = true;
        } else {
            std::fprintf(stderr, "unexpected RPC: %.*s\n", static_cast<int>(json.size()), json.data());
            error = E_UNEXPECTED;
        }
    };
    suira::WebView2Host manager(std::move(options));
    host = &manager;
    if (manager.bootstrapMethod() != suira::WebView2Bootstrap::None || !browserProcesses(GetCurrentProcessId()).empty() ||
        std::filesystem::exists(std::filesystem::path(dataDir) / L"WebView2")) return 3;
    const auto initialMemory = workingSet();

    suira::WindowSpec window;
    window.id = "rpc";
    window.entryPath = L"/test.html";
    window.bounds = RECT{-32000, -32000, -31680, -31760};
    window.frameless = true;
    window.skipTaskbar = true;
    window.alwaysOnTop = true;
    window.transparent = true;
    window.backdrop = suira::WindowBackdrop::Acrylic;
    window.visible = false;
    started = Clock::now();
    if (FAILED(manager.openWindow(window))) return 4;
    const auto native = manager.window("rpc");
    if (!native || IsWindowVisible(native->hwnd) || !(GetWindowLongPtrW(native->hwnd, GWL_STYLE) & WS_POPUP) ||
        (GetWindowLongPtrW(native->hwnd, GWL_EXSTYLE) & (WS_EX_TOOLWINDOW | WS_EX_TOPMOST)) !=
            (WS_EX_TOOLWINDOW | WS_EX_TOPMOST)) return 5;
    if (manager.openWindow(window) != HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS)) return 6;

    // Cancel a pending window while the first window is still bootstrapping.
    window.id = "cancelled";
    if (FAILED(manager.openWindow(window)) || !manager.closeWindow(window.id) || manager.window(window.id)) return 7;
    window.id = "shared";
    window.entryPath = L"/shared.html";
    if (FAILED(manager.openWindow(window))) return 7;

    suira::WindowSpec popup;
    popup.id = "popup";
    popup.entryPath = L"/popup.html";
    popup.bounds = RECT{-32000, -32000, -31680, -31760};
    popup.frameless = true;
    popup.skipTaskbar = true;
    popup.alwaysOnTop = true;
    popup.popup = true;
    popup.visible = true;
    if (FAILED(manager.openWindow(popup))) return 7;
    const auto coldPopup = manager.window("popup");
    if (!coldPopup || IsWindowVisible(coldPopup->hwnd)) return 7;
    const RECT firstPopupBounds{120, 140, 520, 440};
    if (!manager.showPopup("popup", firstPopupBounds) || !manager.hidePopup("popup")) return 7;

    const auto deadline = started + std::chrono::seconds(30);
    while (SUCCEEDED(error) && Clock::now() < deadline) {
        MSG message;
        while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        const auto active = manager.window("rpc");
        const auto shared = manager.window("shared");
        const auto popupWindow = manager.window("popup");
        if (finished && active && active->ready && shared && shared->ready &&
            popupWindow && popupWindow->ready) break;
        MsgWaitForMultipleObjectsEx(0, nullptr, 25, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
    }
    const auto active = manager.window("rpc");
    const auto shared = manager.window("shared");
    const auto popupWindow = manager.window("popup");
    if (FAILED(error) || !finished || !active || !active->ready || !shared || !shared->ready ||
        !popupWindow || !popupWindow->ready || IsWindowVisible(popupWindow->hwnd)) return 8;
    if (!manager.showPopup("popup", firstPopupBounds) || !IsWindowVisible(popupWindow->hwnd)) return 8;
    const auto method = manager.bootstrapMethod();
    const auto loaded = GetModuleHandleW(L"WebView2Loader.dll");
    if (method != suira::WebView2Bootstrap::Loader || !loaded || std::wstring_view(bootstrap) != L"loader") return 9;
    std::printf("bootstrap=loader startup_ms=%.3f rpc_ms=%.3f open_to_done_ms=%.3f\n",
        ms(ping - started), ms(done - ping), ms(done - started));

    if (!active->browserProcessId || active->browserProcessId != shared->browserProcessId) return 10;
    const HWND popupHwnd = popupWindow->hwnd;
    const DWORD popupBrowserProcessId = popupWindow->browserProcessId;
    const RECT secondPopupBounds{180, 200, 640, 500};
    if (popupBrowserProcessId != active->browserProcessId) return 10;
    SendMessageW(popupHwnd, WM_ACTIVATE, WA_INACTIVE, 0);
    if (closeCounts["popup"] != 0 || IsWindowVisible(popupHwnd)) return 14;
    if (!manager.showPopup("popup", secondPopupBounds) || !IsWindowVisible(popupHwnd)) return 14;
    SendMessageW(popupHwnd, WM_KILLFOCUS, 0, 0);
    if (closeCounts["popup"] != 0 || IsWindowVisible(popupHwnd)) return 14;
    if (!manager.showPopup("popup", secondPopupBounds) || !IsWindowVisible(popupHwnd)) return 14;
    SendMessageW(popupHwnd, WM_CLOSE, 0, 0);
    if (closeCounts["popup"] != 0 || IsWindowVisible(popupHwnd)) return 14;
    if (!manager.showPopup("popup", secondPopupBounds)) return 14;
    const auto reusedPopup = manager.window("popup");
    if (!reusedPopup || reusedPopup->hwnd != popupHwnd ||
        reusedPopup->browserProcessId != popupBrowserProcessId || !IsWindowVisible(popupHwnd)) return 14;
    if (!manager.hidePopup("popup")) return 14;
    const auto recycleStarted = Clock::now();
    const auto recycleDeadline = recycleStarted + std::chrono::seconds(21);
    while (Clock::now() < recycleDeadline && (manager.window("popup") || IsWindow(popupHwnd))) {
        MSG message;
        while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        MsgWaitForMultipleObjectsEx(0, nullptr, 25, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
    }
    const auto recycleWait = Clock::now() - recycleStarted;
    if (manager.window("popup") || IsWindow(popupHwnd) || closeCounts["popup"] != 1 ||
        recycleWait < std::chrono::seconds(20) || !IsWindow(active->hwnd)) return 14;
    std::printf("popup_reuse=1 popup_recycle_ms=%.3f popup_closed=%u\n",
        ms(recycleWait), closeCounts["popup"]);
    if (!manager.closeWindow("shared") || IsWindow(shared->hwnd) || !IsWindow(active->hwnd)) return 11;
    const auto pids = browserProcesses(active->browserProcessId);
    if (pids.empty()) return 10;
    std::vector<HANDLE> processes;
    for (const auto pid : pids) {
        if (const auto handle = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid)) {
            processes.push_back(handle);
        }
    }
    std::printf("browser_pids=");
    for (const auto pid : pids) std::printf("%lu,", pid);
    std::printf("\n");

    // Exercise the normal native close path and keep the host alive while the browser exits.
    SendMessageW(active->hwnd, WM_CLOSE, 0, 0);
    manager.destroyAll();
    if (manager.window("rpc") || IsWindow(active->hwnd)) return 11;
    const auto closed = Clock::now();
    const auto teardownDeadline = closed + std::chrono::seconds(30);
    while (!processes.empty() && Clock::now() < teardownDeadline) {
        MSG message;
        while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        std::erase_if(processes, [](HANDLE process) {
            if (WaitForSingleObject(process, 0) != WAIT_OBJECT_0) return false;
            CloseHandle(process);
            return true;
        });
        MsgWaitForMultipleObjectsEx(0, nullptr, 25, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
    }
    const auto beforeExit = processes.size();
    for (const auto process : processes) {
        std::fprintf(stderr, "WebView2 pid %lu still active before host exit\n", GetProcessId(process));
        CloseHandle(process);
    }
    if (!initialMemory || !workingSet()) return 13;
    std::printf("idle_working_set_before=%zu idle_working_set_after=%zu helper_wait_ms=%.3f helpers_before_host_exit=%zu\n",
        initialMemory, workingSet(), ms(Clock::now() - closed), beforeExit);
    return beforeExit == 0 ? 0 : 12;
}

int exerciseBootstrapFailure(const wchar_t* appRoot, const wchar_t* dataDir, const wchar_t* mode) {
    const std::string id = std::wstring_view(mode) == L"missing-loader" ? "missing-loader" : "missing-runtime";
    HRESULT callbackError = S_OK;
    suira::WebView2Options options;
    options.appRoot = appRoot;
    options.userDataDir = dataDir;
    options.onError = [&](std::string_view windowId, HRESULT error) {
        if (windowId != id) callbackError = E_UNEXPECTED;
        else callbackError = error;
    };
    suira::WebView2Host manager(std::move(options));
    suira::WindowSpec window;
    window.id = id;
    window.entryPath = L"/test.html";
    window.visible = false;
    if (FAILED(manager.openWindow(window))) return 20;
    const HRESULT expected = std::wstring_view(mode) == L"missing-loader"
        ? HRESULT_FROM_WIN32(ERROR_MOD_NOT_FOUND) : HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND);
    if (callbackError != expected || manager.window(window.id) ||
        manager.bootstrapMethod() != suira::WebView2Bootstrap::None ||
        !browserProcesses(GetCurrentProcessId()).empty() ||
        std::filesystem::exists(std::filesystem::path(dataDir) / L"WebView2")) return 21;
    return 0;
}

int wmain(int argc, wchar_t** argv) {
    if (argc != 4) return 1;
    const auto hr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    if (FAILED(hr)) return 1;
    const std::wstring_view mode(argv[3]);
    const int result = mode == L"missing-loader" || mode == L"missing-runtime"
        ? exerciseBootstrapFailure(argv[1], argv[2], argv[3]) : exercise(argv[1], argv[2], argv[3]);
    CoUninitialize();
    return result;
}
`;

function build(temp, toolchain) {
  const cpp = path.join(temp, 'probe.cpp');
  const exe = path.join(temp, 'probe.exe');
  fs.writeFileSync(cpp, probeSource);
  const args = ['/nologo', '/std:c++20', '/EHsc', '/O2', '/MT', '/W4', '/WX', '/utf-8',
    '/DUNICODE', '/D_UNICODE', '/DNOMINMAX', '/I' + path.join(root, 'native/include'), cpp,
    path.join(root, 'native/src/webview2_host.cpp'), '/link', '/MACHINE:X64', '/OUT:' + exe,
    'user32.lib', 'ole32.lib', 'dwmapi.lib', 'advapi32.lib', 'shlwapi.lib'];
  const rsp = path.join(temp, 'compile.rsp');
  fs.writeFileSync(rsp, '\uFEFF' + args.map(arg => /\s/.test(arg) ? '"' + arg + '"' : arg).join(' '), 'utf16le');
  const result = spawnSync(toolchain.cl, ['@' + rsp], {
    cwd: temp, env: toolchain.env, stdio: 'inherit', windowsHide: true, timeout: 30000
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, 'WebView2 宿主编译失败');
  return exe;
}

function writeFixture(app) {
  fs.mkdirSync(path.join(app, 'src'), { recursive: true });
  fs.writeFileSync(path.join(app, 'src/webview2-bridge.js'), 'window.suira = Object.freeze({ ready: true });\n');
  fs.writeFileSync(path.join(app, 'test.html'), [
    '<!doctype html><meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\'">',
    '<title>Suira WebView2 RPC test</title><script src="/test.js"></script>'
  ].join('\n'));
  fs.writeFileSync(path.join(app, 'shared.html'), '<!doctype html><title>Second Suira WebView2 window</title>\n');
  fs.writeFileSync(path.join(app, 'popup.html'), '<!doctype html><title>Popup lifecycle test</title>\n');
  fs.writeFileSync(path.join(app, 'test.js'), [
    'if (location.origin !== "https://suira.app" || !window.suira?.ready) throw new Error("Bridge was not ready");',
    'const rpc = window.chrome.webview;',
    'rpc.addEventListener("message", ({ data }) => {',
    '  if (data.id === 1 && data.pong === "ok") rpc.postMessage({ done: true });',
    '});',
    'rpc.postMessage({ id: 1, ping: "suira" });'
  ].join('\n'));
}

function matchingProcesses(profile, browserPids) {
  const command = [
    '$ErrorActionPreference = "Stop"',
    '$pids = ([string]$env:SUIRA_TEST_BROWSER_PIDS).Split(",")',
    '$profile = $env:SUIRA_TEST_PROFILE',
    'Get-CimInstance Win32_Process -Filter "Name = \'msedgewebview2.exe\'" | Where-Object {',
    '  ($pids -contains [string]$_.ProcessId) -or',
    '  ($_.CommandLine -and $_.CommandLine.IndexOf($profile, [StringComparison]::OrdinalIgnoreCase) -ge 0)',
    '} | Select-Object -ExpandProperty ProcessId'
  ].join('\n');
  const found = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    env: { ...process.env, SUIRA_TEST_PROFILE: profile, SUIRA_TEST_BROWSER_PIDS: browserPids },
    encoding: 'utf8', windowsHide: true, timeout: 10000
  });
  if (found.error) throw found.error;
  assert.equal(found.status, 0, found.stderr);
  return found.stdout.trim();
}

async function run(exe, app, temp, method) {
  const profile = path.join(temp, 'profile-' + method);
  fs.mkdirSync(profile);
  const result = spawnSync(exe, [app, profile, method], {
    cwd: temp, encoding: 'utf8', windowsHide: true, timeout: 65000
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  const pids = result.stdout?.match(/^browser_pids=([\d,]+)/m)?.[1] || '';
  let remaining;
  for (let attempt = 0; attempt < 4; ++attempt) {
    remaining = matchingProcesses(profile, pids);
    if (!remaining) break;
    await delay(250);
  }
  assert.equal(remaining, '', method + ' 测试留下了 WebView2 进程');
  if (result.error) throw result.error;
  assert.equal(result.status, 0, method + ' 测试失败，退出码 ' + result.status);
  if (method === 'loader') assert(pids, method + ' 测试未记录到真实的 WebView2 进程');
  else assert.equal(pids, '', method + ' 失败测试不应启动 WebView2 进程');
  console.log(method + ': 退出码 0，残留 WebView2 进程 0');
}

async function main() {
  assert.equal(process.platform, 'win32', 'WebView2 测试需要 Windows');
  assert.equal(process.arch, 'x64', 'WebView2 测试需要 Windows x64');
  const toolchain = findMsvc();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-webview2-test-'));
  try {
    const app = path.join(temp, 'app');
    writeFixture(app);
    const exe = build(temp, toolchain);
    const loader = path.join(root, 'native/vendor/webview2/1.0.4370.26/x64/WebView2Loader.dll');
    assert.ok(fs.statSync(loader).size > 100_000, '缺少固定版本的 x64 WebView2 Loader');
    fs.copyFileSync(loader, path.join(temp, 'WebView2Loader.dll'));
    await run(exe, app, temp, 'loader');

    const missingLoaderDir = path.join(temp, 'without-loader');
    fs.mkdirSync(missingLoaderDir);
    const missingLoaderExe = path.join(missingLoaderDir, 'probe.exe');
    fs.copyFileSync(exe, missingLoaderExe);
    await run(missingLoaderExe, app, missingLoaderDir, 'missing-loader');

    const failingLoaderDir = path.join(temp, 'missing-runtime');
    fs.mkdirSync(failingLoaderDir);
    const failingLoaderSource = path.join(failingLoaderDir, 'failing-loader.cpp');
    const failingLoaderDll = path.join(failingLoaderDir, 'WebView2Loader.dll');
    fs.writeFileSync(failingLoaderSource, [
      '#include "suira_webview2_abi.h"',
      'using namespace suira::webview2_abi;',
      'extern "C" __declspec(dllexport) HRESULT STDAPICALLTYPE CreateCoreWebView2EnvironmentWithOptions(',
      '  PCWSTR, PCWSTR, ICoreWebView2EnvironmentOptions*, ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler* handler) {',
      '  return handler->Invoke(HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND), nullptr);',
      '}'
    ].join('\n'));
    const fakeArgs = ['/nologo', '/std:c++20', '/EHsc', '/O2', '/MT', '/W4', '/WX', '/LD',
      '/I' + path.join(root, 'native/include'), failingLoaderSource, '/link', '/MACHINE:X64', '/OUT:' + failingLoaderDll];
    const fakeRsp = path.join(failingLoaderDir, 'failing-loader.rsp');
    fs.writeFileSync(fakeRsp, '\uFEFF' + fakeArgs.map(arg => /\s/.test(arg) ? '"' + arg + '"' : arg).join(' '), 'utf16le');
    const fakeBuild = spawnSync(toolchain.cl, ['@' + fakeRsp], {
      cwd: failingLoaderDir, env: toolchain.env, stdio: 'inherit', windowsHide: true, timeout: 30000
    });
    if (fakeBuild.error) throw fakeBuild.error;
    assert.equal(fakeBuild.status, 0, 'WebView2 Runtime 缺失模拟器编译失败');
    const missingRuntimeExe = path.join(failingLoaderDir, 'probe.exe');
    fs.copyFileSync(exe, missingRuntimeExe);
    await run(missingRuntimeExe, app, failingLoaderDir, 'missing-runtime');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
