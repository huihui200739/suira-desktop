'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

function findToolchain() {
  const env = Object.fromEntries(Object.entries(process.env).map(([key, value]) => [key.toUpperCase(), value]));
  const vswhere = path.join(env['PROGRAMFILES(X86)'] || 'C:/Program Files (x86)',
    'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  const install = spawnSync(vswhere, [
    '-latest', '-utf8', '-version', '[17.0,18.0)', '-products', '*',
    '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'
  ], { encoding: 'utf8', windowsHide: true, timeout: 15000 }).stdout?.trim();
  const registry = spawnSync('reg.exe', [
    'query', 'HKLM\\SOFTWARE\\Microsoft\\Windows Kits\\Installed Roots', '/v', 'KitsRoot10', '/reg:64'
  ], { encoding: 'utf8', windowsHide: true, timeout: 15000 }).stdout;
  const sdk = env.WINDOWSSDKDIR || registry?.match(/KitsRoot10\s+REG_\w+\s+([^\r\n]+)/i)?.[1].trim();
  const newest = (dir, available) => fs.readdirSync(dir, { throwIfNoEntry: false })
    ?.filter(name => /^\d+(\.\d+)+$/.test(name))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true })).find(available);
  const tools = install && path.join(install, 'VC', 'Tools', 'MSVC');
  const msvc = tools && newest(tools, name => fs.existsSync(path.join(tools, name, 'bin/Hostx64/x64/cl.exe')));
  const version = sdk && newest(path.join(sdk, 'Include'), name =>
    fs.existsSync(path.join(sdk, 'Include', name, 'um/d2d1_1.h')) &&
    fs.existsSync(path.join(sdk, 'Lib', name, 'um/x64/d2d1.lib')));
  assert.ok(msvc && version, 'VS 2022 x64 compiler and Windows SDK are required');
  const vc = path.join(tools, msvc);
  const bin = path.join(vc, 'bin/Hostx64/x64');
  Object.assign(env, {
    CL: '', _CL_: '', LINK: '', _LINK_: '',
    PATH: [bin, path.join(sdk, 'bin', version, 'x64'), env.PATH].join(';'),
    INCLUDE: [path.join(vc, 'include'), ...['shared', 'ucrt', 'um', 'winrt']
      .map(part => path.join(sdk, 'Include', version, part))].join(';'),
    LIB: [path.join(vc, 'lib/x64'), ...['um', 'ucrt']
      .map(part => path.join(sdk, 'Lib', version, part, 'x64'))].join(';')
  });
  return { compiler: path.join(bin, 'cl.exe'), env, msvc, version };
}

function run(program, args, options) {
  const result = spawnSync(program, args, { windowsHide: true, encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  assert.equal(result.status, 0, program + ' failed');
  return result.stdout + result.stderr;
}

const probe = String.raw`
#include "suira_overlay.h"
#include "suira_desktop_capture.h"

#include <wincodec.h>
#include <wrl/client.h>

#include <algorithm>
#include <array>
#include <chrono>
#include <cstdlib>
#include <iostream>
#include <stdexcept>
#include <string_view>
#include <utility>

using namespace suira::overlay;
using suira::VirtualDesktopCapture;
using Microsoft::WRL::ComPtr;

namespace {

constexpr int width = 1920;
constexpr int height = 1080;
constexpr RectF crop{120, 100, 1000, 720};
constexpr Rgba base{180, 190, 200, 255};
constexpr Rgba red{250, 20, 30, 255};
constexpr Rgba green{20, 250, 30, 255};
constexpr Rgba blue{20, 40, 250, 255};
constexpr Rgba purple{190, 40, 220, 255};

void require(bool result, std::string_view message) {
    if (!result) throw std::runtime_error(std::string(message));
}

void checked(HRESULT hr, std::string_view message) { require(SUCCEEDED(hr), message); }

std::vector<std::uint8_t> makeFrame() {
    std::vector<std::uint8_t> data(static_cast<size_t>(width) * height * 4);
    for (int y = 0; y < height; ++y) {
        for (int x = 0; x < width; ++x) {
            auto c = x < 100 ? Rgba{0x12, 0x34, 0x56, 255} : base;
            if (x >= 800 && x < 960 && y >= 520 && y < 650) {
                const auto value = static_cast<std::uint8_t>((x + y) % 2 == 0 ? 0 : 255);
                c = {value, value, value, 255};
            }
            const auto index = (static_cast<size_t>(y) * width + static_cast<size_t>(x)) * 4;
            data[index] = c.b;
            data[index + 1] = c.g;
            data[index + 2] = c.r;
            data[index + 3] = 0; // Desktop capture may leave alpha undefined.
        }
    }
    return data;
}

void select(OverlayEngine& engine, PointF a, PointF b, RectF expected) {
    require(engine.beginSelection(a), "begin selection");
    require(engine.endSelection(b), "end selection");
    require(engine.selection() == expected, "selection bounds");
}

void selectionAndMagnifier() {
    OverlayEngine engine(width, height, makeFrame(), {
        {{40, 40, 600, 440}, L"Outer"},
        {{90, 70, 250, 200}, L"Inner"}
    });
    require(!engine.hover({700, 500}), "hover outside windows");
    require(engine.hover({100, 100})->title == L"Inner", "smallest enclosing snap");
    require(engine.cycleSnap(1) && engine.snapTarget()->title == L"Outer", "wheel to outer snap");
    require(engine.hover({101, 101})->title == L"Outer", "preserve wheel depth for the same snap stack");
    require(engine.cycleSnap(-1) && engine.snapTarget()->title == L"Inner", "wheel to inner snap");
    select(engine, {100, 100}, {102, 101}, {90, 70, 250, 200});
    require(!engine.hover({100, 100}), "suppress snap when selected");
    select(engine, {700, 600}, {400, 300}, {400, 300, 300, 300});

    struct Resize {
        Handle handle;
        PointF start, end;
        RectF expected;
    };
    constexpr std::array<Resize, 8> cases{{
        {Handle::N, {550, 300}, {550, 280}, {400, 280, 300, 320}},
        {Handle::S, {550, 600}, {550, 620}, {400, 300, 300, 320}},
        {Handle::E, {700, 450}, {720, 450}, {400, 300, 320, 300}},
        {Handle::W, {400, 450}, {380, 450}, {380, 300, 320, 300}},
        {Handle::NE, {700, 300}, {720, 280}, {400, 280, 320, 320}},
        {Handle::NW, {400, 300}, {380, 280}, {380, 280, 320, 320}},
        {Handle::SE, {700, 600}, {720, 620}, {400, 300, 320, 320}},
        {Handle::SW, {400, 600}, {380, 620}, {380, 300, 320, 320}}
    }};
    for (const auto& row : cases) {
        require(engine.hitTestHandle(row.start) == row.handle, "hit resize handle");
        select(engine, row.start, row.end, row.expected);
        select(engine, row.end, row.start, {400, 300, 300, 300});
    }

    select(engine, {400, 300}, {-30, -40}, {0, 0, 700, 600});
    select(engine, {400, 400}, {2500, 1400}, {1220, 480, 700, 600});
    select(engine, {1920, 1080}, {1100, 430}, {1220, 480, 2, 2});
    require(engine.beginSelection({850, 650}), "start replacement selection");
    engine.updateSelection({1000, 750});
    engine.cancelSelection();
    require(engine.selection() == RectF{1220, 480, 2, 2}, "cancel recovers prior selection");
    const auto sample = engine.sampleMagnifier({99.2f, 100.4f});
    require(sample.x == 99 && sample.y == 100, "magnifier coordinates");
    require(sample.hex == "#123456" && sample.color == Rgba{0x12, 0x34, 0x56, 255}, "magnifier RGB and HEX");
    require(sample.swatches.size() == 121 && sample.swatches[60] == sample.color
            && sample.swatches[61] == base, "magnifier 11x11 sampling across color boundary");
    const auto edge = engine.sampleMagnifier({-20, -20});
    require(edge.x == 0 && edge.y == 0 && edge.swatches.front() == edge.color, "magnifier edge clamping");
    std::cout << "PASS snap, drag, eight resize handles, clamped move, magnifier RGB/HEX and swatches\n";
}

void virtualDesktopCaptureValueValidation() {
    VirtualDesktopCapture empty;
    require(!empty.valid(), "empty virtual desktop capture is invalid");

    VirtualDesktopCapture frame;
    frame.left = -1280;
    frame.top = -96;
    frame.width = 2;
    frame.height = 3;
    frame.bgra.resize(24, 255);
    require(frame.valid(), "well-formed virtual desktop capture is valid");
    frame.bgra.pop_back();
    require(!frame.valid(), "truncated virtual desktop capture is invalid");
    frame.width = 16385;
    require(!frame.valid(), "oversized virtual desktop capture is invalid");
    std::cout << "PASS virtual desktop capture geometry and BGRA size validation\n";
}

struct Image {
    UINT w, h;
    std::vector<std::uint8_t> bgra;
    Rgba pixel(int x, int y) const {
        require(x >= 0 && y >= 0 && static_cast<UINT>(x) < w && static_cast<UINT>(y) < h, "pixel out of bounds");
        const auto offset = (static_cast<size_t>(y) * w + static_cast<size_t>(x)) * 4;
        return {bgra[offset + 2], bgra[offset + 1], bgra[offset], bgra[offset + 3]};
    }
    Rgba screenPixel(int x, int y) const {
        return pixel(x - static_cast<int>(crop.x), y - static_cast<int>(crop.y));
    }
};

Image decode(std::vector<std::uint8_t>& png) {
    constexpr std::array<std::uint8_t, 8> signature{137, 80, 78, 71, 13, 10, 26, 10};
    require(png.size() >= signature.size() && std::equal(signature.begin(), signature.end(), png.begin()), "PNG signature");
    ComPtr<IWICImagingFactory> factory;
    checked(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
                             IID_PPV_ARGS(factory.GetAddressOf())), "WIC decoder factory");
    ComPtr<IWICStream> stream;
    checked(factory->CreateStream(stream.GetAddressOf()), "WIC decoder stream");
    checked(stream->InitializeFromMemory(png.data(), static_cast<DWORD>(png.size())), "WIC memory input");
    ComPtr<IWICBitmapDecoder> decoder;
    checked(factory->CreateDecoderFromStream(stream.Get(), nullptr, WICDecodeMetadataCacheOnLoad,
                                              decoder.GetAddressOf()), "decode PNG");
    ComPtr<IWICBitmapFrameDecode> source;
    checked(decoder->GetFrame(0, source.GetAddressOf()), "decode PNG frame");
    ComPtr<IWICFormatConverter> converter;
    checked(factory->CreateFormatConverter(converter.GetAddressOf()), "WIC BGRA converter");
    checked(converter->Initialize(source.Get(), GUID_WICPixelFormat32bppBGRA, WICBitmapDitherTypeNone,
                                  nullptr, 0, WICBitmapPaletteTypeCustom), "convert PNG pixels");
    Image image{};
    checked(converter->GetSize(&image.w, &image.h), "decoded dimensions");
    image.bgra.resize(static_cast<size_t>(image.w) * image.h * 4);
    checked(converter->CopyPixels(nullptr, image.w * 4, static_cast<UINT>(image.bgra.size()), image.bgra.data()),
            "decoded pixel read");
    return image;
}

void shape(OverlayEngine& engine, Tool tool, PointF a, PointF b, Rgba c = red, float stroke = 4,
           int mosaic = 8, SpotlightShape spotlight = SpotlightShape::Rect) {
    require(engine.beginAnnotation(tool, a, c, stroke, mosaic, spotlight), "begin annotation");
    engine.updateAnnotation(b);
    require(engine.commitAnnotation(), "commit annotation");
}

template<class F>
double measure(F action) {
    std::array<double, 5> times{};
    for (auto& ms : times) {
        const auto start = std::chrono::steady_clock::now();
        action();
        ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - start).count();
    }
    std::sort(times.begin(), times.end());
    return times[times.size() / 2];
}

void annotationsAndExport(OverlayEngine& engine) {
    require(engine.exportCroppedPng().empty(), "no PNG without selection");
    select(engine, {120, 100}, {1120, 820}, crop);
    require(!engine.beginAnnotation(Tool::Pen, {30, 30}), "annotation constrained to selection");
    require(engine.beginAnnotation(Tool::Pen, {170, 160}, blue, 6), "begin pen");
    engine.updateAnnotation({210, 170});
    engine.updateAnnotation({255, 160});
    require(engine.commitAnnotation(), "smooth pen");
    shape(engine, Tool::Highlighter, {300, 175}, {410, 175}, red, 5);
    shape(engine, Tool::Rect, {170, 240}, {270, 305}, red);
    shape(engine, Tool::Ellipse, {310, 240}, {430, 320}, green);
    shape(engine, Tool::Arrow, {470, 260}, {630, 260}, blue, 6);
    shape(engine, Tool::Spotlight, {145, 130}, {1080, 730});
    shape(engine, Tool::Spotlight, {700, 750}, {800, 805}, red, 4, 8, SpotlightShape::Ellipse);
    shape(engine, Tool::Mosaic, {810, 530}, {866, 570}, red, 4, 8);
    shape(engine, Tool::Blur, {890, 530}, {946, 570}, red, 4);
    shape(engine, Tool::Steps, {240, 370}, {240, 370}, purple);
    require(engine.annotations().back().stepNumber == 1, "first step number");
    shape(engine, Tool::Steps, {290, 370}, {290, 370}, purple);
    require(engine.annotations().back().stepNumber == 2, "second step number");
    require(engine.beginAnnotation(Tool::Text, {450, 370}, green, 8), "begin UTF-16 text");
    engine.setAnnotationText(L"Suira \u622a\u56fe");
    require(engine.commitAnnotation(), "commit UTF-16 text");
    const auto textId = engine.annotations().back().id;
    require(engine.annotations().size() == 12, "all tools committed");
    require(engine.undo() && engine.annotations().size() == 11, "undo text");
    require(engine.redo() && engine.annotations().back().id == textId, "redo text with stable ID");
    require(engine.selectAnnotationAt({454, 375}) && engine.selectedAnnotation() == textId, "hit text");
    require(engine.deleteSelected() && engine.annotations().size() == 11, "delete selected text");
    require(engine.undo() && engine.annotations().size() == 12, "undo selected deletion");
    require(engine.clearAnnotations() && engine.annotations().empty(), "clear annotations");
    require(engine.undo() && engine.annotations().size() == 12, "undo clear");
    require(engine.redo() && engine.annotations().empty(), "redo clear");
    require(engine.undo() && engine.annotations().size() == 12, "restore annotations for export");

    auto png = engine.exportCroppedPng();
    const auto image = decode(png);
    require(image.w == 1000 && image.h == 720, "cropped PNG dimensions");
    require(image.screenPixel(185, 240) == red, "rectangle stroke pixel");
    require(image.screenPixel(370, 240).g > 220, "ellipse stroke pixel");
    require(image.screenPixel(510, 260) == blue && image.screenPixel(612, 254) == blue, "arrow shaft and triangular head");
    require(image.screenPixel(201, 167).b > 230, "smooth pen pixel");
    const auto highlighted = image.screenPixel(340, 175);
    require(highlighted.r > base.r && highlighted.r < red.r && highlighted.g < base.g && highlighted.g > red.g,
            "highlighter alpha blend");
    for (int y = 530; y < 538; ++y) {
        for (int x = 810; x < 818; ++x) {
            require(image.screenPixel(x, y) == Rgba{128, 128, 128, 255}, "mosaic block is the mean of its source pixels");
        }
    }
    const auto blurPixel = image.screenPixel(920, 550);
    require(blurPixel.r > 115 && blurPixel.r < 140 && blurPixel.r == blurPixel.g, "blur reduces contrast");
    require(image.screenPixel(620, 450) == base, "rect spotlight interior");
    require(image.screenPixel(750, 775) == base, "ellipse spotlight interior");
    const auto dimmed = image.screenPixel(130, 115);
    require(dimmed.r < 100 && dimmed.g < 110 && dimmed.b < 120 && dimmed.a == 255, "spotlight dims outside");
    require(image.screenPixel(702, 752).r < 100, "ellipse leaves its bounding box corners dimmed");
    require(image.screenPixel(231, 371) == purple, "step badge fill");
    int whiteStepPixels = 0;
    int greenLatinPixels = 0, greenCjkPixels = 0;
    for (int y = 360; y < 380; ++y) {
        for (int x = 234; x < 246; ++x) {
            const auto c = image.screenPixel(x, y);
            if (c.r > 235 && c.g > 235 && c.b > 235) ++whiteStepPixels;
        }
    }
    for (int y = 370; y < 418; ++y) {
        for (int x = 450; x < 610; ++x) {
            const auto c = image.screenPixel(x, y);
            if (c.g > 225 && c.r < 80 && c.b < 80) {
                if (x < 530) ++greenLatinPixels;
                else ++greenCjkPixels;
            }
        }
    }
    require(whiteStepPixels > 10, "step badge white glyph");
    require(greenLatinPixels > 40 && greenCjkPixels > 40, "DirectWrite renders UTF-16 text glyphs");
    require(engine.beginAnnotation(Tool::Rect, {180, 410}), "begin preview rectangle");
    engine.updateAnnotation({280, 455});
    require(engine.exportCroppedPng() == png, "draft excluded from export");
    engine.cancelAnnotation();
    require(engine.annotations().size() == 12, "cancel draft leaves history intact");
    require(engine.undo(), "undo before branching history");
    shape(engine, Tool::Rect, {180, 410}, {280, 455});
    require(!engine.redo(), "new edit clears redo history");
    require(engine.undo() && engine.undo() && engine.redo(), "navigate snapshots after branching history");

    const double render = measure([&] {
        require(engine.renderFrameToBgra().size() == static_cast<size_t>(width) * height * 4, "full frame readback");
    });
    const double exported = measure([&] { require(!engine.exportCroppedPng().empty(), "benchmark PNG export"); });
    std::cout << "PASS all ten annotation tools, history, and decoded WIC PNG pixels\n";
    std::cout << "Median of five: 1920x1080 D2D+readback " << render
              << " ms; 1000x720 crop+PNG " << exported << " ms (" << png.size() << " bytes)\n";
}

struct Resources {
    DWORD gdi, user, handles;
    bool operator==(const Resources&) const = default;
};

Resources resources() {
    const auto proc = GetCurrentProcess();
    Resources counts{GetGuiResources(proc, GR_GDIOBJECTS), GetGuiResources(proc, GR_USEROBJECTS), 0};
    require(GetProcessHandleCount(proc, &counts.handles) != 0, "process handles");
    return counts;
}

void pump() {
    MSG msg{};
    while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
}

void windowLifecycle(OverlayEngine& engine) {
    const auto lifecycle = [&] {
        NativeOverlayWindow native(engine);
        native.create(0, 0, false);
        const HWND hwnd = native.hwnd();
        require(IsWindow(hwnd) != 0, "native HWND");
        const auto style = GetWindowLongPtrW(hwnd, GWL_STYLE);
        require((style & WS_POPUP) != 0 && (style & WS_CAPTION) == 0, "frameless Win32 window");
        require((GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0, "topmost Win32 window");
        native.render();
        native.close();
        require(!native.hwnd() && !IsWindow(hwnd), "destroy native HWND");
        pump();
    };
    lifecycle(); // Warm up Windows, DXGI and font caches before counting resources.
    const auto before = resources();
    for (int i = 0; i < 10; ++i) lifecycle();
    const auto after = resources();
    const auto delta = [](DWORD a, DWORD b) { return static_cast<long long>(b) - static_cast<long long>(a); };
    std::cout << "10 HWND create/render/destroy cycles: GDI " << delta(before.gdi, after.gdi)
              << ", USER " << delta(before.user, after.user) << ", process handles "
              << delta(before.handles, after.handles) << " net change\n";
    require(before == after, "window lifecycle changed process resource counts");
}

void negativeVirtualDesktopOrigin() {
    OverlayEngine engine(width, height, makeFrame());
    NativeOverlayWindow native(engine);
    constexpr int originX = -1280;
    constexpr int originY = -96;
    native.create(originX, originY, false);
    RECT bounds{};
    require(GetWindowRect(native.hwnd(), &bounds) != FALSE, "negative-origin overlay bounds");
    require(bounds.left == originX && bounds.top == originY &&
                bounds.right - bounds.left == width && bounds.bottom - bounds.top == height,
            "overlay preserves virtual-desktop origin and size");
    native.render();
    native.close();
    pump();
    std::cout << "PASS overlay window uses negative virtual-desktop origin\n";
}

void press(HWND hwnd, WPARAM key) { SendMessageW(hwnd, WM_KEYDOWN, key, 0); }

void windowInput() {
    OverlayEngine engine(width, height, makeFrame());
    bool confirmed = false, canceled = false;
    std::vector<std::uint8_t> result;
    RectF selection{};
    NativeOverlayWindow native(engine, [&](std::vector<std::uint8_t> png, RectF r) {
        confirmed = true;
        result = std::move(png);
        selection = r;
    }, [&] { canceled = true; });
    native.create(0, 0, false);
    const auto hwnd = native.hwnd();
    SendMessageW(hwnd, WM_LBUTTONDOWN, MK_LBUTTON, MAKELPARAM(120, 100));
    SendMessageW(hwnd, WM_MOUSEMOVE, MK_LBUTTON, MAKELPARAM(1120, 820));
    SendMessageW(hwnd, WM_LBUTTONUP, 0, MAKELPARAM(1120, 820));
    require(engine.selection() == crop && native.tool() == Tool::Pen, "Win32 mouse selection");
    constexpr std::array keys{
        std::pair{'P', Tool::Pen}, std::pair{'H', Tool::Highlighter}, std::pair{'R', Tool::Rect},
        std::pair{'E', Tool::Ellipse}, std::pair{'K', Tool::Spotlight}, std::pair{'A', Tool::Arrow},
        std::pair{'M', Tool::Mosaic}, std::pair{'B', Tool::Blur}, std::pair{'N', Tool::Steps},
        std::pair{'T', Tool::Text}
    };
    for (const auto& [key, tool] : keys) {
        press(hwnd, static_cast<WPARAM>(key));
        require(native.tool() == tool, "Win32 keyboard tool");
    }
    SendMessageW(hwnd, WM_LBUTTONDOWN, MK_LBUTTON, MAKELPARAM(250, 160));
    const auto editor = FindWindowExW(hwnd, nullptr, L"Edit", nullptr);
    require(editor != nullptr && SetWindowTextW(editor, L"\u539f\u751f Suira"), "native Unicode edit control");
    press(editor, VK_RETURN);
    require(!IsWindow(editor) && engine.annotations().size() == 1, "Enter commits native text");
    std::array<BYTE, 256> keysBefore{};
    require(GetKeyboardState(keysBefore.data()) != 0, "read keyboard state");
    auto ctrl = keysBefore;
    ctrl[VK_CONTROL] = 0x80;
    require(SetKeyboardState(ctrl.data()) != 0, "set Ctrl key state");
    press(hwnd, 'Z');
    const bool undone = engine.annotations().empty();
    press(hwnd, 'Y');
    const bool redone = engine.annotations().size() == 1;
    require(SetKeyboardState(keysBefore.data()) != 0, "restore keyboard state");
    require(undone && redone, "native Ctrl+Z / Ctrl+Y");
    native.render();
    press(hwnd, VK_RETURN);
    require(confirmed && !canceled && !IsWindow(hwnd) && selection == crop, "Enter confirms and closes overlay");
    const auto png = decode(result);
    require(png.w == 1000 && png.h == 720, "confirm callback delivers cropped PNG");
    native.create(0, 0, false);
    press(native.hwnd(), VK_ESCAPE);
    require(canceled && !native.hwnd(), "Esc cancels and closes overlay");
    std::cout << "PASS Win32 pointer selection, tool shortcuts, Unicode edit, undo/redo, Enter callback, Esc cancellation\n";
}

} // namespace

int main() {
    const HRESULT apartment = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    if (FAILED(apartment)) return 2;
    int result = 0;
    try {
        selectionAndMagnifier();
        virtualDesktopCaptureValueValidation();
        OverlayEngine engine(width, height, makeFrame());
        annotationsAndExport(engine);
        windowInput();
        negativeVirtualDesktopOrigin();
        windowLifecycle(engine);
    } catch (const std::exception& error) {
        std::cerr << "FAIL: " << error.what() << '\n';
        result = 1;
    }
    CoUninitialize();
    return result;
}
`;

if (process.platform !== 'win32' || process.arch !== 'x64') {
  console.log('SKIP native overlay probe requires Windows x64');
} else {
  const { compiler, env, msvc, version } = findToolchain();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-native-overlay-'));
  try {
    fs.writeFileSync(path.join(temp, 'probe.cpp'), probe, 'utf8');
    const args = [
      '/nologo', '/std:c++20', '/O2', '/MT', '/EHsc', '/W4', '/WX', '/utf-8',
      '/I"' + path.join(root, 'native', 'include') + '"',
      'probe.cpp', '"' + path.join(root, 'native', 'src', 'overlay_surface.cpp') + '"',
      '/link', '/WX', '/OUT:probe.exe', 'd3d11.lib', 'd2d1.lib', 'dwrite.lib', 'windowscodecs.lib',
      'user32.lib', 'gdi32.lib', 'ole32.lib'
    ];
    fs.writeFileSync(path.join(temp, 'overlay.rsp'), '\uFEFF' + args.join(' '), 'utf16le');
    const build = run(compiler, ['@overlay.rsp'], { cwd: temp, env, timeout: 120000 });
    assert.doesNotMatch(build, /\b(?:warning|警告)\s+[A-Z]+\d+/i);
    console.log('MSVC %s, Windows SDK %s, /W4 /WX, zero warnings', msvc, version);
    run(path.join(temp, 'probe.exe'), [], { cwd: temp, timeout: 60000 });
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
