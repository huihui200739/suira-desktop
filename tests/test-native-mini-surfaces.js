'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const native = path.resolve(__dirname, '..', 'native');

function directories(root) {
  if (!root || !fs.existsSync(root)) return [];
  return fs.readdirSync(root).filter(name => /^\d+(?:\.\d+)+$/.test(name))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
    .map(name => path.join(root, name));
}

function findToolchain() {
  const env = Object.fromEntries(Object.entries(process.env).map(([key, value]) => [key.toUpperCase(), value]));
  const drives = [...new Set([env.SYSTEMDRIVE, 'C:', 'D:'].filter(Boolean))];
  const editions = ['Community', 'Professional', 'Enterprise', 'BuildTools'];
  const installs = drives.flatMap(drive => [
    drive + '/Program Files/Microsoft Visual Studio/2022',
    drive + '/Program Files (x86)/Microsoft Visual Studio/2022',
    drive + '/develop/vs2022'
  ]).flatMap(root => editions.map(edition => path.join(root, edition)));
  const vc = [env.VCTOOLSINSTALLDIR, ...[env.VSINSTALLDIR, ...installs].filter(Boolean)
    .flatMap(root => directories(path.join(root, 'VC', 'Tools', 'MSVC')))].find(root =>
    root && fs.existsSync(path.join(root, 'bin', 'Hostx64', 'x64', 'cl.exe')));
  assert.ok(vc, 'VS 2022 x64 MSVC toolchain is required');

  const sdkRoots = [env.WINDOWSSDKDIR, ...drives.flatMap(drive => [
    drive + '/Program Files (x86)/Windows Kits/10', drive + '/Windows Kits/10'
  ])].filter(Boolean);
  for (const root of new Set(sdkRoots)) {
    for (const includeRoot of directories(path.join(root, 'Include'))) {
      const version = path.basename(includeRoot);
      const library = path.join(root, 'Lib', version);
      if (![path.join(includeRoot, 'um', 'd2d1_1.h'), path.join(includeRoot, 'ucrt', 'stdio.h'),
        path.join(library, 'um', 'x64', 'd3d11.lib'), path.join(library, 'ucrt', 'x64', 'ucrt.lib')]
        .every(file => fs.existsSync(file))) continue;
      const bin = path.join(vc, 'bin', 'Hostx64', 'x64');
      return {
        compiler: path.join(bin, 'cl.exe'),
        msvc: path.basename(path.resolve(vc)),
        sdk: version,
        env: {
          ...env, CL: '', _CL_: '', LINK: '', _LINK_: '',
          PATH: [bin, path.join(root, 'bin', version, 'x64'), env.PATH].join(';'),
          INCLUDE: [path.join(vc, 'include'), ...['ucrt', 'shared', 'um', 'winrt'].map(dir => path.join(includeRoot, dir))].join(';'),
          LIB: [path.join(vc, 'lib', 'x64'), path.join(library, 'ucrt', 'x64'), path.join(library, 'um', 'x64')].join(';')
        }
      };
    }
  }
  throw new Error('Windows SDK with Direct2D and D3D11 is required');
}

function run(program, args, options) {
  const result = spawnSync(program, args, {
    windowsHide: true, encoding: 'utf8', timeout: 90_000, killSignal: 'SIGKILL', ...options
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'));
  return result.stdout;
}

const probe = String.raw`
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include "suira_mini_surfaces.h"

#include <windows.h>
#include <shellapi.h>
#include <shlobj.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <iostream>
#include <stdexcept>
#include <string>

using namespace suira::surfaces;
using Clock = std::chrono::steady_clock;
using namespace std::chrono_literals;

void require(bool condition, const char* detail) {
    if (!condition) throw std::runtime_error(detail);
}

template <class Predicate>
bool pumpUntil(Predicate done, Clock::duration timeout) {
    const auto deadline = Clock::now() + timeout;
    do {
        MSG message{};
        while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        if (done()) return true;
        MsgWaitForMultipleObjectsEx(0, nullptr, 8, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
    } while (Clock::now() < deadline);
    return done();
}

BgraImage solid(int w, int h, std::uint32_t bgra) {
    BgraImage result{w, h, std::vector<std::uint8_t>(static_cast<std::size_t>(w) * h * 4)};
    for (std::size_t i = 0; i < result.pixels.size(); i += 4) {
        std::memcpy(result.pixels.data() + i, &bgra, 4);
    }
    return result;
}

std::uint32_t pixel(const BgraImage& image, int x, int y) {
    std::uint32_t value = 0;
    std::memcpy(&value, image.pixels.data() + (static_cast<std::size_t>(y) * image.width + x) * 4, 4);
    return value;
}

bool hasInk(const BgraImage& image) {
    for (std::size_t i = 3; i < image.pixels.size(); i += 4) {
        if (image.pixels[i] > 200) return true;
    }
    return false;
}

LPARAM coords(LONG x, LONG y) {
    return MAKELPARAM(static_cast<WORD>(x), static_cast<WORD>(y));
}

void click(HWND hwnd, LONG x, LONG y) {
    SendMessageW(hwnd, WM_LBUTTONDOWN, MK_LBUTTON, coords(x, y));
    SendMessageW(hwnd, WM_LBUTTONUP, 0, coords(x, y));
}

struct Handles { DWORD gdi, user, process; };

Handles handles() {
    const auto process = GetCurrentProcess();
    Handles result{GetGuiResources(process, GR_GDIOBJECTS), GetGuiResources(process, GR_USEROBJECTS), 0};
    require(GetProcessHandleCount(process, &result.process) != FALSE, "GetProcessHandleCount");
    return result;
}

double elapsed(Clock::time_point started) {
    return std::chrono::duration<double, std::milli>(Clock::now() - started).count();
}

void testPin(const MiniSurfaceGraphics& graphics, const BgraImage& sample) {
    NativePinWindow pin(graphics);
    auto patterned = sample;
    patterned.pixels[0] = 17;
    patterned.pixels[patterned.pixels.size() - 2] = 59;
    pin.setImage(patterned);
    const auto captured = pin.renderToBgra();
    require(captured.width == patterned.width && captured.height == patterned.height &&
        captured.pixels == patterned.pixels, "Pin image BGRA roundtrip");
    require((GetWindowLongPtrW(pin.hwnd(), GWL_STYLE) & WS_POPUP) != 0, "Pin window style");
    pin.show(42, 48);
    require(IsWindowVisible(pin.hwnd()) != FALSE, "Pin HWND did not show");
    pin.setZoom(0.1f);
    require(pin.zoom() == .25f && pin.renderToBgra().width == 24, "Pin minimum zoom");
    pin.setZoom(20);
    require(pin.zoom() == 3 && pin.renderToBgra().width == 288, "Pin maximum zoom");
    pin.setZoom(1);
    pin.setOpacity(.1f);
    require(pin.opacity() == .25f && (pixel(pin.renderToBgra(), 0, 0) >> 24) == 64, "Pin minimum opacity");
    pin.setOpacity(2.f);
    require(pin.opacity() == 1.f, "Pin maximum opacity");
    SendMessageW(pin.hwnd(), WM_MOUSEWHEEL, MAKEWPARAM(MK_CONTROL, static_cast<WORD>(-WHEEL_DELTA)), 0);
    require(pin.zoom() == 1.f && pin.opacity() == .95f, "Pin modifier-wheel opacity");
    SendMessageW(pin.hwnd(), WM_MOUSEWHEEL, MAKEWPARAM(0, WHEEL_DELTA), 0);
    require(pin.zoom() == 1.1f && pin.opacity() == .95f, "Pin wheel zoom");
    pin.setZoom(1.f);
    pin.setOpacity(1.f);

    click(pin.hwnd(), 10, 10);
    SendMessageW(pin.hwnd(), WM_LBUTTONDOWN, MK_LBUTTON, coords(10, 10));
    SendMessageW(pin.hwnd(), WM_MOUSEMOVE, MK_LBUTTON, coords(30, 27));
    SendMessageW(pin.hwnd(), WM_LBUTTONUP, 0, coords(10, 10));
    RECT screen{};
    GetWindowRect(pin.hwnd(), &screen);
    require(screen.left == 62 && screen.top == 65, "Pin drag-to-move");
    pin.setPassthrough(true);
    require(pin.passthrough() && (GetWindowLongPtrW(pin.hwnd(), GWL_EXSTYLE) & WS_EX_TRANSPARENT),
        "Pin click-through style");
    const auto unlock = pin.unlockBounds();
    POINT point{unlock.left + 42, unlock.top + 13};
    ClientToScreen(pin.hwnd(), &point);
    HWND pill = nullptr;
    // An unrelated topmost window can cover the probe on a shared desktop.
    for (auto window = GetTopWindow(nullptr); window; window = GetWindow(window, GW_HWNDNEXT)) {
        if (GetWindow(window, GW_OWNER) == pin.hwnd() && IsWindowVisible(window)) {
            pill = window;
            break;
        }
    }
    RECT pillRect{};
    require(pill && GetWindowRect(pill, &pillRect) &&
        pillRect.left == screen.left + unlock.left && pillRect.top == screen.top + unlock.top &&
        pillRect.right == screen.left + unlock.right && pillRect.bottom == screen.top + unlock.bottom &&
        SendMessageW(pill, WM_NCHITTEST, 0, coords(point.x, point.y)) == HTCLIENT &&
        SendMessageW(pill, WM_NCHITTEST, 0, coords(pillRect.left, pillRect.top)) == HTTRANSPARENT,
        "Pin unlock hit testing");
    POINT imagePoint{screen.left + 2, screen.top + 41};
    require(SendMessageW(pin.hwnd(), WM_NCHITTEST, 0, coords(imagePoint.x, imagePoint.y)) == HTTRANSPARENT &&
        WindowFromPoint(imagePoint) != pin.hwnd(), "Pin body intercepted mouse hit testing");
    click(pill, 42, 13);
    require(!pin.passthrough() && !(GetWindowLongPtrW(pin.hwnd(), GWL_EXSTYLE) & WS_EX_TRANSPARENT),
        "Pin unlock click");
    SendMessageW(pin.hwnd(), WM_LBUTTONDBLCLK, MK_LBUTTON, coords(15, 15));
    require(pin.collapsed() && pin.renderToBgra().height == 32, "Pin collapse");
    click(pin.hwnd(), 55, 15);
    require(!pin.collapsed() && pin.renderToBgra().height == sample.height, "Pin restore");

    auto box = solid(11, 9, 0xff101010);
    for (int y = 2; y <= 6; ++y) {
        for (int x = 2; x <= 8; ++x) box.pixels[(static_cast<std::size_t>(y) * 11 + x) * 4] = 240;
    }
    pin.setImage(box);
    const auto edges = pin.measureFourWayEdges(4, 3);
    require(edges && edges->left == 2 && edges->right == 4 && edges->up == 1 && edges->down == 3,
        "Pin exact four-way ruler");
    const auto measured = pin.measureTwoPoints({4, 5}, {1, 9});
    require(measured.dx == -3 && measured.dy == 4 && measured.dist == 5, "Pin two-point ruler");
    auto different = box;
    different.pixels[0] = 255;
    different.pixels[4] = 19;
    const auto diff = pin.computePixelDiff(different, 18);
    require(diff && diff->count == 1 && std::abs(diff->ratio - 1. / 99) < 1e-9 &&
        (pixel(diff->overlay, 0, 0) & 0x00ff0000) > (pixel(diff->overlay, 0, 0) & 0x000000ff) * 65536,
        "Pin pixel diff, tolerance and highlight");
    const auto unionDiff = pin.computePixelDiff(solid(9, 10, 0xff101010), 255);
    require(unionDiff && unionDiff->count == 27 && unionDiff->overlay.width == 11 &&
        unionDiff->overlay.height == 10 && pixel(unionDiff->overlay, 10, 9) == 0, "Pin different-size diff union");
    pin.setText(L"随序 · 原生钉图\nA text note");
    const auto note = pin.renderToBgra();
    pin.setText(L"");
    const auto blank = pin.renderToBgra();
    require(note.width == 300 && hasInk(note) && note.pixels != blank.pixels, "Pin UTF-16 text render");
    require(!pin.measureFourWayEdges(0, 0), "Pin text must have no pixel ruler");
}

void dropTestFile(HWND hwnd) {
    constexpr wchar_t name[] = L"C:\\mini-surfaces\\dropped.txt\0";
    const HGLOBAL block = GlobalAlloc(GHND, sizeof(DROPFILES) + sizeof(name));
    require(block != nullptr, "Allocate test drop");
    auto* bytes = static_cast<unsigned char*>(GlobalLock(block));
    if (!bytes) {
        GlobalFree(block);
        require(false, "Lock test drop");
    }
    auto* drop = reinterpret_cast<DROPFILES*>(bytes);
    drop->pFiles = sizeof(DROPFILES);
    drop->fWide = TRUE;
    std::memcpy(bytes + sizeof(DROPFILES), name, sizeof(name));
    GlobalUnlock(block);
    SendMessageW(hwnd, WM_DROPFILES, reinterpret_cast<WPARAM>(block), 0);
}

void testIsland(const MiniSurfaceGraphics& graphics) {
    NativeIslandSurface island(graphics);
    int changes = 0;
    std::wstring clicked;
    island.setOnStagingChanged([&] { ++changes; });
    island.setOnItemClick([&](const StagedItem& item) { clicked = item.value; });
    const SIZE collapsed = island.layoutSize();
    const auto pill = island.renderToBgra();
    require(pill.width == collapsed.cx && pill.height == collapsed.cy && hasInk(pill), "Island collapsed render");
    island.show();
    require(island.addStagedPaths({L"C:\\mini-surfaces\\One.png", L"c:/MINI-SURFACES/./one.PNG",
        L"C:\\mini-surfaces\\Two.jpg"}) == 2, "Island Windows path dedupe");
    require(island.addStagedText(L"  staged note  ") && !island.addStagedText(L"staged note"),
        "Island text dedupe");
    require(changes == 2, "Island stage callbacks");
    dropTestFile(island.hwnd());
    require(island.expanded() && island.animating() && island.stagedItems().size() == 4,
        "Island Win32 dropped file");
    require(pumpUntil([&] { return island.layoutSize().cx > collapsed.cx && island.animating(); }, 500ms),
        "Island spring intermediate geometry");
    require(pumpUntil([&] { return !island.animating(); }, 1500ms), "Island spring completion");
    const SIZE expanded = island.layoutSize();
    const auto sheet = island.renderToBgra();
    require(expanded.cx > collapsed.cx && expanded.cy > collapsed.cy &&
        sheet.width == expanded.cx && sheet.height == expanded.cy && hasInk(sheet), "Island expanded render");
    MONITORINFO monitor{};
    monitor.cbSize = sizeof(monitor);
    RECT screen{};
    require(GetMonitorInfoW(MonitorFromWindow(island.hwnd(), MONITOR_DEFAULTTOPRIMARY), &monitor) &&
        GetWindowRect(island.hwnd(), &screen) &&
        screen.left == monitor.rcWork.left + (monitor.rcWork.right - monitor.rcWork.left - expanded.cx) / 2,
        "Island stays centered through the spring");
    click(island.hwnd(), 24, 56);
    require(clicked == L"C:\\mini-surfaces\\One.png", "Island chip click");
    const auto removed = island.stagedItems()[1].id;
    require(island.removeStagedItem(removed) && !island.removeStagedItem(removed), "Island item removal");
    for (std::size_t i = island.stagedItems().size(); i < NativeIslandSurface::maxItems; ++i) {
        require(island.addStagedText(std::to_wstring(i)), "Island staging before capacity");
    }
    require(!island.addStagedText(L"overflow") && island.stagedItems().size() == NativeIslandSurface::maxItems,
        "Island 64 item capacity");
    SendMessageW(island.hwnd(), WM_MOUSEWHEEL, MAKEWPARAM(0, static_cast<WORD>(-WHEEL_DELTA)), 0);
    click(island.hwnd(), 24, 56);
    require(clicked == L"C:\\mini-surfaces\\dropped.txt", "Island wheel reaches later chips");
    click(island.hwnd(), (expanded.cx - 34) / 2 + 2, 56);
    require(island.stagedItems().size() == NativeIslandSurface::maxItems - 1, "Island chip remove button");
    click(island.hwnd(), expanded.cx - 30, 18);
    require(island.stagedItems().empty(), "Island clear button");
    click(island.hwnd(), 30, 16);
    require(!island.expanded() && pumpUntil([&] { return !island.animating(); }, 1500ms) &&
        island.layoutSize().cx == collapsed.cx, "Island animated collapse");
}

ToastSpec toastSpec(std::uint32_t duration) {
    return {L"capture-1", L"截图已复制", L"Save or open", ToastType::success, duration,
        {{L"save", L"保存"}, {L"open", L"打开"}}};
}

void testToast(const MiniSurfaceGraphics& graphics, const BgraImage& sample) {
    NativeToastSurface toast(graphics);
    const HWND foreground = GetForegroundWindow();
    std::wstring clickedId, clickedAction;
    toast.setOnAction([&](const std::wstring& id, const std::wstring& action) {
        clickedId = id;
        clickedAction = action;
    });
    toast.showToast(toastSpec(900));
    require(toast.visible() && (GetWindowLongPtrW(toast.hwnd(), GWL_EXSTYLE) & WS_EX_NOACTIVATE) &&
        SendMessageW(toast.hwnd(), WM_MOUSEACTIVATE, 0, 0) == MA_NOACTIVATE &&
        GetForegroundWindow() == foreground, "Toast stole foreground focus");
    toast.setHovered(true);
    const auto paused = toast.remainingMs();
    const auto pausedFrame = toast.renderToBgra();
    require(paused > 0, "Toast expired before hover");
    pumpUntil([] { return false; }, 100ms);
    require(toast.remainingMs() == paused && toast.visible() &&
        toast.renderToBgra().pixels == pausedFrame.pixels, "Toast hover pauses time and progress pixels");
    const auto second = toast.actionBounds(1);
    require(second && !toast.actionBounds(2), "Toast button layout");
    click(toast.hwnd(), (second->left + second->right) / 2, (second->top + second->bottom) / 2);
    require(clickedId == L"capture-1" && clickedAction == L"open", "Toast exact action callback");
    toast.setHovered(false);
    require(pumpUntil([&] { return toast.remainingMs() < paused; }, 200ms), "Toast did not resume");
    require(pumpUntil([&] { return toast.remainingMs() < paused * 2 / 3; }, 600ms) &&
        toast.renderToBgra().pixels != pausedFrame.pixels, "Toast progress bar did not advance");
    require(pumpUntil([&] { return !toast.visible(); }, 1500ms) && toast.remainingMs() == 0,
        "Toast countdown did not auto-dismiss");
    bool previewClicked = false;
    toast.setOnPreviewClick([&] { previewClicked = true; });
    toast.showCapturePreview({sample, true, 1200, 6300, 2000});
    const auto preview = toast.renderToBgra();
    require(preview.valid() && hasInk(preview) && pixel(preview, preview.width / 2, preview.height / 2) ==
        pixel(sample, sample.width / 2, sample.height / 2) && !toast.actionBounds(0),
        "Toast long capture preview pixels");
    click(toast.hwnd(), preview.width / 2, preview.height / 2);
    require(previewClicked && GetForegroundWindow() == foreground, "Toast preview callback or focus");
    toast.dismiss();
    require(!toast.visible(), "Toast manual dismiss");
}

int main() {
    try {
        const auto sample = solid(96, 56, 0xff90552a);
        MiniSurfaceGraphics graphics;
        double pinMs = 0, islandMs = 0, toastMs = 0;
        {
            auto started = Clock::now();
            NativePinWindow pin(graphics);
            pin.setImage(sample);
            pin.show(42, 48);
            pinMs = elapsed(started);
            require(IsWindowVisible(pin.hwnd()) != FALSE, "Cold pin render");

            started = Clock::now();
            NativeIslandSurface island(graphics);
            island.show();
            islandMs = elapsed(started);
            require(IsWindowVisible(island.hwnd()) != FALSE, "Cold island render");

            started = Clock::now();
            NativeToastSurface toast(graphics);
            toast.showToast(toastSpec(2000));
            toastMs = elapsed(started);
            require(toast.visible(), "Cold toast render");
        }

        testPin(graphics, sample);
        testIsland(graphics);
        testToast(graphics, sample);
        pumpUntil([] { return false; }, 80ms);
        const auto baseline = handles();
        constexpr int cycles = 15;
        for (int i = 0; i < cycles; ++i) {
            NativePinWindow pin(graphics);
            pin.setImage(sample);
            pin.show(42, 48);
            pin.setPassthrough(true);
            require(pin.renderToBgra().valid(), "Pin lifecycle render");
            NativeIslandSurface island(graphics);
            island.setExpanded(true);
            island.addStagedText(L"lifecycle");
            island.show();
            require(island.renderToBgra().valid(), "Island lifecycle render");
            NativeToastSurface toast(graphics);
            toast.showToast(toastSpec(2000));
            toast.showCapturePreview({sample, false, 96, 56, 2000});
            require(toast.renderToBgra().valid(), "Toast lifecycle render");
        }
        pumpUntil([] { return false; }, 80ms);
        const auto final = handles();
        std::cout << "{\"pinColdMs\":" << pinMs << ",\"islandColdMs\":" << islandMs
            << ",\"toastColdMs\":" << toastMs << ",\"cycles\":" << cycles
            << ",\"baseline\":{\"gdi\":" << baseline.gdi << ",\"user\":" << baseline.user
            << ",\"process\":" << baseline.process << "},\"final\":{\"gdi\":" << final.gdi
            << ",\"user\":" << final.user << ",\"process\":" << final.process << "}}\n";
        require(baseline.gdi == final.gdi && baseline.user == final.user && baseline.process == final.process,
            "Handle count changed after 15 full lifecycle cycles");
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
`;

function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    console.log('Native mini surfaces require Windows x64');
    return;
  }
  const tempRoot = fs.realpathSync(os.tmpdir());
  const scratch = fs.mkdtempSync(path.join(tempRoot, 'suira-mini-surfaces-'));
  const safeScratch = fs.realpathSync(scratch);
  assert.equal(path.dirname(safeScratch), tempRoot);
  try {
    const { compiler, msvc, sdk, env } = findToolchain();
    const source = path.join(scratch, 'probe.cpp');
    const response = path.join(scratch, 'probe.rsp');
    const executable = path.join(scratch, 'probe.exe');
    fs.writeFileSync(source, probe, 'utf8');
    const libraries = ['d3d11', 'd2d1', 'dwrite', 'windowscodecs', 'dwmapi', 'user32', 'gdi32', 'shell32', 'ole32'];
    const args = ['/nologo', '/std:c++20', '/O2', '/MT', '/EHsc', '/W4', '/WX', '/utf-8',
      '/I' + path.join(native, 'include'), source, path.join(native, 'src', 'mini_surfaces.cpp'),
      '/Fe' + executable, '/link', '/INCREMENTAL:NO', '/WX', ...libraries.map(name => name + '.lib')];
    fs.writeFileSync(response, '\ufeff' + args.map(arg => '"' + arg + '"').join('\r\n'), 'utf16le');
    run(compiler, ['@' + response], { cwd: scratch, env });
    const metrics = JSON.parse(run(executable, [], { cwd: scratch }));
    assert.equal(metrics.cycles, 15);
    assert.deepEqual(metrics.final, metrics.baseline);
    console.log(JSON.stringify({ msvc, sdk, ...metrics }, null, 2));
  } finally {
    fs.rmSync(safeScratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

main();
