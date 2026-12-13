'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { buildTools } = require('../tools/build-native.js');

const root = path.resolve(__dirname, '..');
const hostBackends = fs.readFileSync(path.join(root, 'native', 'src', 'host_backends.cpp'), 'utf8');
const popupActions = hostBackends.match(/RpcResult ExecutePopupAction\([\s\S]*?\n    \}\n\n    RpcResult PopupTargetReady\(/)?.[0] || '';
assert.ok(popupActions, 'native popup action dispatcher exists');
assert.match(popupActions, /id == "capture-translate"[\s\S]*?OpenNativeCaptureOverlay\(true\)/,
  'capture translation opens the native capture flow');
assert.match(popupActions, /id == "pin"\) return PinLatestImage\(\)/,
  'pin action delegates to the native pin implementation');
assert.match(popupActions, /id == "long-capture"[\s\S]*?POPUP_ACTION_UNAVAILABLE/,
  'long capture reports the missing native session backend');
assert.match(popupActions, /id == "shelf"\) return OpenMainPage\("shelf"\)/,
  'shelf action opens the existing native main page');
assert.match(hostBackends, /"ocr:recognize-item"[\s\S]*?"text-tools:open"/,
  'capture translation uses existing OCR and translation tool entry points');
const compiler = buildTools();
assert.ok(compiler, '找不到 VS 2022 x64 MSVC 和 Windows SDK');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-popup-host-'));
try {
  fs.mkdirSync(path.join(temp, 'obj'));
  fs.writeFileSync(path.join(temp, 'probe.cpp'), String.raw`
#include "suira_host.h"

#include <memory>
#include <string>

class TestStore final : public suira::ISuiraStoreBackend {
public:
    suira::RpcResult Request(std::string_view, std::string_view) override {
        return suira::RpcResult::Success("null");
    }
    void ClipboardChanged(const suira::ClipboardEntry&) override {}
};

class TestWebView final : public suira::ISuiraWebViewBackend {
public:
    bool Start(suira::HostRuntime&) override { return true; }
    void Stop() noexcept override {}
    suira::RpcResult Perform(suira::HostAction action, suira::IpcRole caller) override {
        if (action == suira::HostAction::Hide) return HidePopup(caller);
        return suira::RpcResult::Success("{\"ok\":true}");
    }
    suira::RpcResult PopupSearch(std::string_view query, suira::IpcRole caller) override {
        ++searchCalls;
        lastQuery = query;
        lastSearchRole = caller;
        return suira::RpcResult::Success("[{\"id\":\"saved-1\",\"kind\":\"text\",\"title\":\"Saved\"}]");
    }
    suira::RpcResult PopupExecute(std::string_view kind, std::string_view id, suira::IpcRole caller) override {
        ++executeCalls;
        lastKind = kind;
        lastId = id;
        lastExecuteRole = caller;
        if (id == "ok") return suira::RpcResult::Success("{\"ok\":true}");
        if (id == "false") return suira::RpcResult::Success("{\"ok\":false}");
        return suira::RpcResult::Error("EXECUTION_FAILED", "test failure");
    }
    suira::RpcResult HidePopup(suira::IpcRole caller) override {
        ++hideCalls;
        lastHideRole = caller;
        return suira::RpcResult::Success("{\"ok\":true}");
    }

    int searchCalls = 0;
    int executeCalls = 0;
    int hideCalls = 0;
    std::string lastQuery;
    std::string lastKind;
    std::string lastId;
    suira::IpcRole lastSearchRole = suira::IpcRole::Untrusted;
    suira::IpcRole lastExecuteRole = suira::IpcRole::Untrusted;
    suira::IpcRole lastHideRole = suira::IpcRole::Untrusted;
};

bool contains(std::string_view value, std::string_view part) {
    return value.find(part) != std::string_view::npos;
}

int wmain(int argc, wchar_t** argv) {
    if (argc != 2) return 2;
    suira::HostConfig config;
    config.version = "0.0.0";
    config.userDataDir = argv[1];
    auto webView = std::make_unique<TestWebView>();
    auto* observed = webView.get();
    suira::HostBackends backends;
    backends.store = std::make_unique<TestStore>();
    backends.webView = std::move(webView);
    suira::HostRuntime host(std::move(config), std::move(backends));

    const auto panelSearch = host.Dispatch(
        R"({"type":"invoke","id":1,"channel":"popup:search","args":["alpha"]})",
        suira::IpcRole::Panel);
    if (!contains(panelSearch, "\"ok\":true") || !contains(panelSearch, "saved-1") ||
        observed->searchCalls != 1 || observed->lastQuery != "alpha" ||
        observed->lastSearchRole != suira::IpcRole::Panel) return 3;

    const auto clipboardSearch = host.Dispatch(
        R"({"type":"invoke","id":2,"channel":"popup:search","args":["beta"]})",
        suira::IpcRole::Clipboard);
    if (!contains(clipboardSearch, "\"ok\":true") || observed->searchCalls != 2 ||
        observed->lastSearchRole != suira::IpcRole::Clipboard) return 4;

    const auto deniedSearch = host.Dispatch(
        R"({"type":"invoke","id":3,"channel":"popup:search","args":["gamma"]})",
        suira::IpcRole::Main);
    if (!contains(deniedSearch, "IPC_FORBIDDEN") || observed->searchCalls != 2) return 5;

    const auto invalidSearch = host.Dispatch(
        R"({"type":"invoke","id":4,"channel":"popup:search","args":[7]})",
        suira::IpcRole::Panel);
    if (!contains(invalidSearch, "IPC_INVALID_REQUEST") || observed->searchCalls != 2) return 6;

    const auto failedExecute = host.Dispatch(
        R"({"type":"invoke","id":5,"channel":"popup:execute","args":["action","fail"]})",
        suira::IpcRole::Panel);
    if (!contains(failedExecute, "EXECUTION_FAILED") || observed->executeCalls != 1 || observed->hideCalls != 0) return 7;

    const auto notCompleted = host.Dispatch(
        R"({"type":"invoke","id":6,"channel":"popup:execute","args":["action","false"]})",
        suira::IpcRole::Panel);
    if (!contains(notCompleted, "\"ok\":true") || observed->executeCalls != 2 || observed->hideCalls != 0) return 8;

    const auto successfulExecute = host.Dispatch(
        R"({"type":"invoke","id":7,"channel":"popup:execute","args":["text","ok"]})",
        suira::IpcRole::Clipboard);
    if (!contains(successfulExecute, "\"ok\":true") || observed->executeCalls != 3 ||
        observed->lastKind != "text" || observed->lastId != "ok" ||
        observed->lastExecuteRole != suira::IpcRole::Clipboard || observed->hideCalls != 1 ||
        observed->lastHideRole != suira::IpcRole::Clipboard) return 9;

    const auto hidden = host.Dispatch(
        R"({"type":"invoke","id":8,"channel":"window:hide","args":[]})",
        suira::IpcRole::Panel);
    if (!contains(hidden, "\"ok\":true") || observed->hideCalls != 2) return 10;

    const auto deniedHide = host.Dispatch(
        R"({"type":"invoke","id":9,"channel":"window:hide","args":[]})",
        suira::IpcRole::Main);
    if (!contains(deniedHide, "IPC_FORBIDDEN") || observed->hideCalls != 2) return 11;

    return 0;
}
`);

  const sources = [
    'host_ipc.cpp', 'host_tray.cpp', 'host_license.cpp', 'host_updater.cpp',
    'host_workspace_ipc.cpp', 'native_store.cpp', 'app_index_native.cpp'
  ].map(file => path.join(root, 'native', 'src', file));
  const args = [
    '/nologo', '/std:c++20', '/O2', '/MT', '/EHsc', '/W4', '/WX', '/utf-8',
    '/DUNICODE', '/D_UNICODE', '/DNDEBUG', '/FC', '/Fe:probe.exe', '/Foobj/',
    '/I' + path.join(root, 'native', 'include'), 'probe.cpp', ...sources,
    '/link', '/MACHINE:X64', '/INCREMENTAL:NO', 'winsqlite3.lib', 'shell32.lib',
    'ole32.lib', 'user32.lib', 'shlwapi.lib', 'crypt32.lib', 'bcrypt.lib',
    'windowscodecs.lib', 'advapi32.lib', 'gdi32.lib', 'dwmapi.lib', 'uuid.lib', 'winhttp.lib'
  ];
  const response = path.join(temp, 'compile.rsp');
  fs.writeFileSync(response, '\uFEFF' + args.map(value => /\s/.test(value) ? '"' + value + '"' : value).join('\r\n'), 'utf16le');
  const compiled = spawnSync(compiler.cl, ['@' + response], {
    cwd: temp, env: compiler.env, encoding: 'utf8', windowsHide: true, timeout: 120_000
  });
  if (compiled.error) throw compiled.error;
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
  assert.doesNotMatch(compiled.stdout, /\bwarning\s+(?:C|LNK|D)\d+/i);

  const run = spawnSync(path.join(temp, 'probe.exe'), [temp], {
    cwd: temp, encoding: 'utf8', windowsHide: true, timeout: 30_000
  });
  if (run.error) throw run.error;
  assert.equal(run.status, 0, run.stdout + run.stderr);
  console.log('宿主弹窗 IPC 角色、参数验证和成功后隐藏通过');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
