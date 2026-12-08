'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DEFAULT_KEY_BINDINGS, KEY_ROWS, PANEL_ACTIONS } = require('../lib/keybindings');

const root = path.resolve(__dirname, '..');

function run(file, args, options = {}) {
  const result = spawnSync(file, args, {
    encoding: 'utf8', windowsHide: true, timeout: 120_000, ...options
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, [file, result.signal, result.stdout, result.stderr].filter(Boolean).join('\n'));
  return result.stdout;
}

function toolchain() {
  const env = Object.fromEntries(Object.entries(process.env).map(([key, value]) => [key.toUpperCase(), value]));
  const installer = path.join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)',
    'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  const installation = run(installer, ['-latest', '-products', '*', '-version', '[17.0,18.0)',
    '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath',
    '-utf8']).trim();
  assert.ok(installation, '找不到 VS 2022 C++ x64 工具链');
  const newest = (dir, available) => fs.readdirSync(dir).filter(name => /^\d+(\.\d+){2,3}$/.test(name))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true })).find(available);
  const tools = path.join(installation, 'VC', 'Tools', 'MSVC');
  const msvc = newest(tools, version => fs.existsSync(path.join(tools, version, 'bin/Hostx64/x64/cl.exe')));
  const installedSdk = run('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Microsoft SDKs\\Windows\\v10.0',
    '/v', 'InstallationFolder', '/reg:32']);
  const sdk = env.WINDOWSSDKDIR || installedSdk.match(/InstallationFolder\s+REG_\w+\s+([^\r\n]+)/i)?.[1].trim();
  assert.ok(msvc && sdk, '找不到 MSVC 或 Windows SDK');
  const version = newest(path.join(sdk, 'Include'), name =>
    fs.existsSync(path.join(sdk, 'Include', name, 'um', 'dcomp.h')) &&
    fs.existsSync(path.join(sdk, 'Lib', name, 'um/x64/dcomp.lib')) &&
    fs.existsSync(path.join(sdk, 'Lib', name, 'ucrt/x64/ucrt.lib')));
  assert.ok(version, '找不到包含 DirectComposition 的 Windows SDK');
  const vc = path.join(tools, msvc);
  const bin = path.join(vc, 'bin', 'Hostx64', 'x64');
  Object.assign(env, {
    CL: '', _CL_: '', LINK: '', _LINK_: '', VCTOOLSVERSION: msvc, WINDOWSSDKVERSION: version,
    PATH: [bin, path.join(sdk, 'bin', version, 'x64'), env.PATH].join(';'),
    INCLUDE: [path.join(vc, 'include'), ...['shared', 'ucrt', 'um', 'winrt']
      .map(part => path.join(sdk, 'Include', version, part))].join(';'),
    LIB: [path.join(vc, 'lib/x64'), ...['um', 'ucrt'].map(part => path.join(sdk, 'Lib', version, part, 'x64'))].join(';')
  });
  const compiler = path.join(bin, 'cl.exe');
  return { compiler, env };
}

const quoted = value => JSON.stringify(value);
const rows = KEY_ROWS.map(row => quoted(row.join(''))).join(', ');
const defaults = Object.entries(DEFAULT_KEY_BINDINGS).map(([key, action]) =>
  `{${quoted(key)}, ${quoted(action)}, L${quoted(PANEL_ACTIONS[action].label)}}`).join(',\n        ');

const probe = String.raw`
#define NOMINMAX
#include "suira_quickpanel.h"
#include <dwmapi.h>
#include <windowsx.h>
#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <stdexcept>
#include <string_view>

using namespace suira::quickpanel;
using Clock = std::chrono::steady_clock;

void check(bool condition, const char* info) {
    if (!condition) throw std::runtime_error(info);
}

void checkHr(HRESULT hr, const char* info) {
    if (SUCCEEDED(hr)) return;
    std::fprintf(stderr, "%s HRESULT=0x%08lX\n", info, static_cast<unsigned long>(hr));
    throw std::runtime_error(info);
}

double ms(Clock::time_point since) {
    return std::chrono::duration<double, std::milli>(Clock::now() - since).count();
}

void testLayout(QuickPanelEngine& engine) {
    constexpr std::array<std::string_view, 4> rows{${rows}};
    constexpr std::array sizes{std::pair{940.0f, 380.0f}, std::pair{680.0f, 310.0f},
                               std::pair{680.0f, 500.0f}, std::pair{800.0f, 310.0f},
                               std::pair{380.0f, 200.0f}};
    for (const auto& [width, height] : sizes) {
        for (const bool compact : {false, true}) {
            const auto& keys = engine.layoutKeyCaps(width, height, compact);
            check(keys.size() == 38, "38 keycaps");
            std::size_t index = 0;
            float previousOffset = -1.0f;
            for (std::size_t row = 0; row < rows.size(); ++row) {
                check(keys[index].x > previousOffset, "physical row stagger");
                previousOffset = keys[index].x;
                for (std::size_t col = 0; col < rows[row].size(); ++col, ++index) {
                    const auto& key = keys[index];
                    check(key.key == rows[row].substr(col, 1) && key.row == static_cast<int>(row) &&
                          key.col == static_cast<int>(col), "exact physical key layout");
                    check(key.x >= 0.0f && key.y >= 0.0f && key.w > 0.0f && key.h > 0.0f &&
                          key.x + key.w <= width && key.y + key.h <= height, "key contained by viewport");
                    check(engine.hitTestKey(key.x + key.w / 2, key.y + key.h / 2) == key.key, "hit-test each center");
                    for (std::size_t j = 0; j < index; ++j) {
                        const auto& other = keys[j];
                        const bool overlap = key.x < other.x + other.w && other.x < key.x + key.w &&
                                             key.y < other.y + other.h && other.y < key.y + key.h;
                        check(!overlap, "no pairwise AABB overlap");
                    }
                }
            }
            check(!engine.hitTestKey(keys.front().x + keys.front().w + 0.1f, keys.front().y + 0.1f), "gap stays empty");
        }
    }
    check(engine.layoutKeyCaps(0, 100, false).empty(), "reject degenerate layout");
    engine.layoutKeyCaps(940, 380, false);
}

void testDispatch(QuickPanelEngine& engine) {
    struct Expected { std::string_view key, action; std::wstring_view label; };
    constexpr Expected expected[]{
        ${defaults}
    };
    static_assert(std::size(expected) == 15);
    check(engine.bindings().size() == 38 && engine.matchingBindings().size() == 15, "15 default bindings");
    for (const auto& entry : expected) {
        const auto binding = std::find_if(engine.bindings().begin(), engine.bindings().end(),
            [&](const KeyBinding& item) { return item.key == entry.key; });
        check(binding != engine.bindings().end() && binding->bound && binding->actionId == entry.action &&
              binding->label == entry.label, "default matches JS source");
    }
    std::string action, key;
    std::wstring launched;
    int dismissals = 0;
    engine.onAction = [&](const std::string& id, const std::string& source) { action = id; key = source; };
    engine.onLaunchApp = [&](const AppItem& app) { launched = app.name; };
    engine.onDismiss = [&] { ++dismissals; };
    check(engine.handleKeyPress(L'c', 'C') && action == "capture" && key == "C", "C dispatches capture");
    check(engine.handleKeyPress(0, 'V') && action == "clipboard" && key == "V", "V dispatches clipboard");
    check(!engine.handleKeyPress(0, '1') && action == "clipboard", "unbound number does nothing");
    check(engine.handleKeyPress(0, VK_ESCAPE) && dismissals == 1, "Esc dispatches dismiss");
    engine.setBindings({{"q", "calibrate", L"校准", L"校准尺寸", "custom"},
                        {"C", "", L"", L"", ""}, {"=", "note", L"", L"", ""}});
    check(engine.handleKeyPress(0, 'Q') && action == "calibrate" && key == "Q", "custom key override");
    check(!engine.handleKeyPress(L'C', 'C'), "explicit override can clear a default");
    check(engine.handleKeyPress(L'+', VK_OEM_PLUS) && action == "note" && key == "=", "OEM key override");
    check(engine.handleKeyPress(0, 'V') && action == "clipboard", "other defaults preserved");
    engine.resetDefaultBindings();
    check(engine.handleKeyPress(0, 'C') && action == "capture", "restore defaults");

    std::vector<AppItem> apps;
    for (int i = 0; i < 26; ++i) apps.push_back({L"工具 " + std::to_wstring(i), L"工具.lnk", L"工具.exe"});
    apps.push_back({L"Visual Studio Code", L"Code.lnk", L"Code.exe"});
    apps.push_back({L"截图画板", L"画板.lnk", L"画板.exe"});
    engine.setApps(std::move(apps));
    engine.setQuery(L"截图");
    check(engine.matchingBindings().size() == 3, "Chinese substring finds three screenshot actions");
    check(engine.matchingApps().size() == 1, "cross-mode search also finds an app");
    check(engine.hitTestKey(50, 85) == "C", "search action hit test and exact-match priority");
    check(engine.handleKeyPress(0, VK_RETURN) && action == "capture", "launch selected action from search");
    engine.setQuery(L"Markdown");
    check(engine.matchingBindings().size() == 1, "Markdown finds one action");
    engine.setQuery(L"md");
    check(engine.matchingBindings().size() == 1, "fuzzy subsequence matches Markdown");
    engine.setQuery(L"capture-translate");
    check(engine.matchingBindings().size() == 1, "lookup by action id");
    engine.setQuery(L"k");
    check(!engine.matchingBindings().empty() && engine.bindings()[engine.matchingBindings().front()].key == "K", "lookup by physical key");
    engine.setQuery(L"");
    check(engine.handleKeyPress(L' ', VK_SPACE) && engine.mode() == PanelMode::Apps, "Space enters Apps");
    check(engine.pageCount() == 3 && engine.page() == 0 && !engine.prevPage(), "first page boundary");
    check(engine.hitTestApp(50, 85) == 0, "app hit test page one");
    check(engine.nextPage() && engine.page() == 1 && engine.hitTestApp(50, 85) == 12, "app hit test page two");
    check(engine.handleKeyPress(0, VK_NEXT) && engine.page() == 2 && !engine.nextPage(), "last page boundary");
    check(engine.hitTestApp(50, 85) == 24 && !engine.hitTestApp(50, 250), "empty tile on final page");
    check(engine.prevPage() && engine.page() == 1, "previous page");
    engine.setQuery(L"STUDIO code");
    check(engine.page() == 0 && engine.pageCount() == 1 && engine.matchingApps().size() == 1 &&
          engine.apps()[engine.matchingApps()[0]].targetPath == L"Code.exe", "app query resets page");
    check(engine.hitTestApp(50, 85) == 26, "search result app hit test");
    check(engine.handleKeyPress(0, VK_RETURN) && launched == L"Visual Studio Code", "launch app from keyboard search");
    engine.setQuery(L"");
    check(engine.handleKeyPress(0, VK_SPACE) && engine.mode() == PanelMode::Actions, "Space returns to Actions");
    engine.onAction = {};
    engine.onLaunchApp = {};
    engine.onDismiss = {};
}

double luminance(const std::vector<std::uint8_t>& frame, UINT width, UINT height) {
    check(frame.size() == static_cast<std::size_t>(width) * height * 4, "packed BGRA dimensions");
    std::array<bool, 256> shades{};
    std::size_t opaque = 0;
    double sum = 0;
    for (std::size_t i = 0; i < frame.size(); i += 4) {
        if (frame[i + 3] != 255) continue;
        ++opaque;
        shades[frame[i + 1]] = true;
        sum += 0.0722 * frame[i] + 0.7152 * frame[i + 1] + 0.2126 * frame[i + 2];
    }
    check(opaque > frame.size() / 5, "opaque panel interior");
    check(std::count(shades.begin(), shades.end(), true) > 24, "non-blank antialiased text and shapes");
    return sum / static_cast<double>(opaque);
}

void testRender() {
    constexpr UINT width = 940, height = 380;
    QuickPanelEngine engine;
    std::vector<std::uint8_t> frame;
    auto start = Clock::now();
    checkHr(engine.prepareRenderer(), "initialize graphics");
    const double graphicsMs = ms(start);
    start = Clock::now();
    checkHr(engine.renderToBgra(width, height, PanelTheme::Light, frame), "cold Light frame");
    const double coldMs = ms(start);
    const double light = luminance(frame, width, height);
    start = Clock::now();
    checkHr(engine.renderToBgra(width, height, PanelTheme::Dark, frame), "Dark frame");
    const double warmMs = ms(start);
    const double dark = luminance(frame, width, height);
    check(light > 195.0 && dark < 85.0 && light - dark > 100.0, "distinct Radix palettes");
    checkHr(engine.renderToBgra(680, 310, PanelTheme::Dark, frame, true), "resize and compact render");
    luminance(frame, 680, 310);
    check(engine.renderToBgra(0, height, PanelTheme::Light, frame) == E_INVALIDARG && frame.empty(), "reject invalid frame");
    std::printf("%s init %.3f ms, cold BGRA %.3f ms (target <5 ms: %s), warm BGRA %.3f ms, luminance %.2f / %.2f\n",
                engine.usingWarp() ? "WARP" : "Hardware", graphicsMs, coldMs, coldMs < 5.0 ? "met" : "missed",
                warmMs, light, dark);

    QuickPanelEngine warp;
    checkHr(warp.prepareRenderer(true), "explicit WARP initialization");
    check(warp.usingWarp(), "WARP selected");
    checkHr(warp.renderToBgra(680, 310, PanelTheme::Light, frame), "WARP BGRA");
    luminance(frame, 680, 310);
}

void pump() {
    MSG message{};
    while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
}

std::array<DWORD, 3> handles() {
    const auto process = GetCurrentProcess();
    DWORD count = 0;
    check(GetProcessHandleCount(process, &count) != FALSE, "read process handles");
    return {GetGuiResources(process, GR_GDIOBJECTS), GetGuiResources(process, GR_USEROBJECTS), count};
}

void windowCycle(NativeQuickPanelWindow& window, int cycle) {
    window.setPeekMode(true);
    window.setTheme(cycle % 2 == 0 ? PanelTheme::Light : PanelTheme::Dark);
    window.setCompact(cycle % 2 != 0);
    const auto foreground = GetForegroundWindow();
    checkHr(window.create(24, 24, 680, 310), "create native HWND");
    const auto hwnd = window.hwnd();
    check(IsWindow(hwnd) != FALSE, "valid HWND");
    check((GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_NOACTIVATE) != 0, "Peek extended style");
    checkHr(window.show(), "show native window with DComp");
    pump();
    check(IsWindowVisible(hwnd) != FALSE, "window shown");
    check(GetForegroundWindow() != hwnd && (!foreground || GetForegroundWindow() == foreground),
          "Peek show preserves foreground");
    check(SendMessageW(hwnd, WM_MOUSEACTIVATE, 0, 0) == MA_NOACTIVATE, "Peek click cannot activate");
    std::string action;
    window.engine().onAction = [&](const std::string& id, const std::string&) { action = id; };
    check(window.engine().handleKeyPress(0, 'C') && action == "capture", "forwarded Alt Peek key");
    const auto& caps = window.engine().layoutKeyCaps(680, 310, cycle % 2 != 0);
    const auto v = std::find_if(caps.begin(), caps.end(), [](const KeyCapRect& cap) { return cap.key == "V"; });
    check(v != caps.end(), "visible V keycap");
    const float scale = static_cast<float>(GetDpiForWindow(hwnd)) / 96.0f;
    const auto vPoint = MAKELPARAM(std::lround((v->x + v->w / 2) * scale),
                                   std::lround((v->y + v->h / 2) * scale));
    SendMessageW(hwnd, WM_LBUTTONDOWN, MK_LBUTTON, vPoint);
    SendMessageW(hwnd, WM_LBUTTONUP, 0, MAKELPARAM(1, 1));
    check(action == "capture", "release outside does not activate a key");
    SendMessageW(hwnd, WM_LBUTTONDOWN, MK_LBUTTON, vPoint);
    SendMessageW(hwnd, WM_LBUTTONUP, 0, vPoint);
    check(action == "clipboard", "native pointer dispatch");
    window.engine().setPeekMode(false);
    check((GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_NOACTIVATE) == 0, "normal extended style");
    check(SendMessageW(hwnd, WM_MOUSEACTIVATE, 0, 0) == MA_ACTIVATE, "normal can activate");
    SendMessageW(hwnd, WM_KEYDOWN, VK_SPACE, 0);
    check(window.engine().mode() == PanelMode::Apps, "live HWND keyboard dispatch");
    window.engine().setApps({{L"截图画板", L"画板.lnk", L"画板.exe"}});
    SendMessageW(hwnd, WM_CHAR, L'截', 0);
    SendMessageW(hwnd, WM_CHAR, L'图', 0);
    check(window.engine().query() == L"截图" && window.engine().matchingApps().size() == 1, "live HWND Chinese search");
    UpdateWindow(hwnd);
    SendMessageW(hwnd, WM_KEYDOWN, VK_ESCAPE, 0);
    check(window.engine().query().empty(), "Esc clears HWND search");
    SendMessageW(hwnd, WM_KEYDOWN, VK_ESCAPE, 0);
    check(IsWindowVisible(hwnd) == FALSE, "Esc hides HWND");
    window.setPeekMode(true);
    checkHr(window.show(), "show again");
    window.hide();
    check(IsWindowVisible(hwnd) == FALSE, "window hidden");
    window.destroy();
    check(!window.hwnd() && !IsWindow(hwnd), "HWND destroyed");
    window.engine().onAction = {};
}

void testWindows() {
    NativeQuickPanelWindow window;
    // Establish both light and dark compositor resources before the leak check.
    for (int cycle = 0; cycle < 2; ++cycle) {
        windowCycle(window, cycle);
        DwmFlush();
        pump();
    }
    const auto before = handles();
    for (int cycle = 0; cycle < 15; ++cycle) {
        windowCycle(window, cycle);
        DwmFlush();
        pump();
        check(handles() == before, "each window cycle returns to the same handle counts");
    }
    const auto after = handles();
    std::printf("15 HWND lifecycles: GDI %lu -> %lu, USER %lu -> %lu, process handles %lu -> %lu\n",
                before[0], after[0], before[1], after[1], before[2], after[2]);
    check(before == after, "window cycles leak no GDI, USER or process handles");

    NativeQuickPanelWindow warp;
    checkHr(warp.engine().prepareRenderer(true), "prepare WARP window");
    windowCycle(warp, 0);
}

int main() {
    try {
        QuickPanelEngine engine;
        testLayout(engine);
        testDispatch(engine);
        std::puts("38 keys, 15 default actions, overrides, search and app paging passed");
        testRender();
        testWindows();
        return 0;
    } catch (const std::exception& error) {
        std::fprintf(stderr, "%s\n", error.what());
        return 1;
    }
}
`;

function buildAndTest(scratch) {
  const { compiler, env } = toolchain();
  const source = path.join(scratch, 'probe.cpp');
  const response = path.join(scratch, 'compile.rsp');
  fs.writeFileSync(source, probe, 'utf8');
  const args = ['/nologo', '/std:c++20', '/O2', '/MT', '/EHsc', '/W4', '/WX', '/utf-8',
    '/I' + path.join(root, 'native', 'include'), source,
    path.join(root, 'native', 'src', 'quickpanel_surface.cpp'), '/link', '/MACHINE:X64', '/WX',
    '/OUT:quickpanel-probe.exe', 'd3d11.lib', 'd2d1.lib', 'dwrite.lib', 'windowscodecs.lib',
    'dwmapi.lib', 'user32.lib', 'gdi32.lib', 'ole32.lib'];
  fs.writeFileSync(response, '\uFEFF' + args.map(arg => /\s/.test(arg) ? `"${arg}"` : arg).join(' '), 'utf16le');
  const buildLog = run(compiler, ['@' + response], { cwd: scratch, env });
  const executable = path.join(scratch, 'quickpanel-probe.exe');
  assert.ok(fs.existsSync(executable), buildLog);
  console.log(`MSVC ${env.VCTOOLSVERSION}, Windows SDK ${env.WINDOWSSDKVERSION?.replace(/[\\/]+$/, '')}, /W4 /WX`);
  process.stdout.write(run(executable, [], { cwd: scratch }));
}

if (process.platform !== 'win32') {
  console.log('SKIP: the native quick panel requires Windows');
} else {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-quickpanel-'));
  try {
    buildAndTest(scratch);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}
