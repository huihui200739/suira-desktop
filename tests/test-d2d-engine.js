'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const font = path.join(root, 'assets', 'fonts', 'MiSansVF.ttf');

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
  const vswhere = path.join(env['PROGRAMFILES(X86)'] || 'C:/Program Files (x86)',
    'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  const detected = fs.existsSync(vswhere) && spawnSync(vswhere, [
    '-products', '*', '-version', '[17.0,18.0)', '-latest', '-requires',
    'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-utf8', '-property', 'installationPath'
  ], { encoding: 'utf8', windowsHide: true });
  const installations = [env.VSINSTALLDIR, detected?.stdout?.trim(),
    ...vsRoots.flatMap(dir => editions.map(edition => path.join(dir, edition)))];
  const tools = new Set([env.VCTOOLSINSTALLDIR].filter(Boolean));
  for (const installation of installations.filter(Boolean)) {
    const dir = path.join(installation, 'VC', 'Tools', 'MSVC');
    for (const version of versions(dir)) tools.add(path.join(dir, version));
  }
  const vc = [...tools].find(dir => ['bin/Hostx64/x64/cl.exe', 'include/vcruntime.h',
    'lib/x64/libcmt.lib'].every(file => fs.existsSync(path.join(dir, file))));
  assert.ok(vc, 'Visual Studio 2022 x64 MSVC tools are required');

  const sdkRoots = new Set([env.WINDOWSSDKDIR, ...[...drives].flatMap(drive => [
    drive + '/Program Files (x86)/Windows Kits/10', drive + '/Windows Kits/10'
  ])].filter(Boolean));
  for (const view of ['32', '64']) {
    const result = spawnSync('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Microsoft SDKs\\Windows\\v10.0',
      '/v', 'InstallationFolder', `/reg:${view}`], { encoding: 'utf8', windowsHide: true });
    const sdk = result.stdout?.match(/InstallationFolder\s+REG_\w+\s+([^\r\n]+)/i)?.[1]?.trim();
    if (result.status === 0 && sdk) sdkRoots.add(sdk);
  }
  for (const sdk of sdkRoots) {
    const version = versions(path.join(sdk, 'Include')).find(candidate =>
      ['Include/um/dwrite_3.h', 'Include/um/dcomp.h', 'Include/ucrt/stdio.h',
        'Lib/um/x64/dcomp.lib', 'Lib/ucrt/x64/ucrt.lib'].every(file => {
        const [section, ...suffix] = file.split('/');
        return fs.existsSync(path.join(sdk, section, candidate, ...suffix));
      }));
    if (!version) continue;
    const clDir = path.join(vc, 'bin', 'Hostx64', 'x64');
    const sdkPath = (section, ...suffix) => path.join(sdk, section, version, ...suffix);
    return {
      cl: path.join(clDir, 'cl.exe'),
      msvcVersion: path.basename(path.resolve(vc)),
      sdkVersion: version,
      env: {
        ...env,
        CL: '', _CL_: '', LINK: '', _LINK_: '',
        PATH: [clDir, sdkPath('bin', 'x64'), env.PATH].join(';'),
        INCLUDE: [path.join(vc, 'include'), ...['ucrt', 'shared', 'um', 'winrt'].map(part =>
          sdkPath('Include', part))].join(';'),
        LIB: [path.join(vc, 'lib', 'x64'), ...['ucrt', 'um'].map(part =>
          sdkPath('Lib', part, 'x64'))].join(';')
      }
    };
  }
  throw new Error('Windows SDK with DirectWrite and DirectComposition is required');
}

const source = String.raw`
#include "suira_d2d.h"
#include <dwmapi.h>

#include <algorithm>
#include <array>
#include <chrono>
#include <cstdio>
#include <iostream>
#include <stdexcept>
#include <string>

using namespace suira::d2d;

void require(bool condition, const char* operation, HRESULT hr = S_OK) {
    if (condition) return;
    char error[16]{};
    std::snprintf(error, sizeof(error), "0x%08lx", static_cast<unsigned long>(hr));
    throw std::runtime_error(std::string(operation) + " (" + error + ")");
}

struct Handles {
    DWORD gdi;
    DWORD user;
    DWORD process;
};

Handles countHandles() {
    const auto process = GetCurrentProcess();
    DWORD count = 0;
    require(GetProcessHandleCount(process, &count) != FALSE, "GetProcessHandleCount");
    SetLastError(ERROR_SUCCESS);
    const DWORD gdi = GetGuiResources(process, GR_GDIOBJECTS);
    require(gdi != 0 || GetLastError() == ERROR_SUCCESS, "GetGuiResources(GDI)");
    SetLastError(ERROR_SUCCESS);
    const DWORD user = GetGuiResources(process, GR_USEROBJECTS);
    require(user != 0 || GetLastError() == ERROR_SUCCESS, "GetGuiResources(USER)");
    return {gdi, user, count};
}

void flushDesktop(const D2DRuntime& runtime) {
    const auto committed = runtime.waitForComposition();
    require(SUCCEEDED(committed), "WaitForCommitCompletion", committed);
    MSG message{};
    while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
    const auto hr = DwmFlush();
    require(SUCCEEDED(hr), "DwmFlush", hr);
}

struct WindowClass {
    HINSTANCE instance = GetModuleHandleW(nullptr);
    const wchar_t* name = L"SuiraD2DEngineProbe";

    WindowClass() {
        WNDCLASSW wc{};
        wc.lpfnWndProc = DefWindowProcW;
        wc.hInstance = instance;
        wc.lpszClassName = name;
        require(RegisterClassW(&wc) != 0, "RegisterClassW", HRESULT_FROM_WIN32(GetLastError()));
    }

    ~WindowClass() { UnregisterClassW(name, instance); }
};

struct Window {
    HWND hwnd;
    ~Window() { if (hwnd) DestroyWindow(hwnd); }
};

using Format = Microsoft::WRL::ComPtr<IDWriteTextFormat>;
using Pixels = std::vector<uint8_t>;
constexpr uint32_t width = 240;
constexpr uint32_t height = 112;
constexpr D2D1_RECT_F card{12, 12, 224, 96};
constexpr D2D1_RECT_F textArea{24, 22, 212, 49};

void draw(ID2D1DeviceContext* ctx, const Format& text, const Format& badge, bool dark) {
    const auto theme = getThemeTokens(dark);
    ctx->Clear(D2D1::ColorF(0.0f, 0.0f, 0.0f, 0.0f));
    drawRoundedGlassCard(ctx, card, 14.0f, theme);
    drawTextClipped(ctx, L"随序截图 · 原生渲染", text.Get(), textArea, theme.ink);
    drawPillBadge(ctx, L"预览", badge.Get(), {24, 60, 75, 83}, theme);
}

size_t pixel(uint32_t x, uint32_t y) {
    return (static_cast<size_t>(y) * width + x) * 4;
}

double sampleLuminance(const Pixels& pixels) {
    const auto p = pixel(190, 74);
    return (0.0722 * pixels[p] + 0.7152 * pixels[p + 1] + 0.2126 * pixels[p + 2])
        / pixels[p + 3];
}

void verifyPng(const Pixels& bytes) {
    constexpr std::array<uint8_t, 8> signature{137, 80, 78, 71, 13, 10, 26, 10};
    require(bytes.size() > 33 && std::equal(signature.begin(), signature.end(), bytes.begin()),
            "PNG signature");
    require(bytes[16] == 0 && bytes[17] == 0 && bytes[18] == 0 && bytes[19] == width &&
            bytes[20] == 0 && bytes[21] == 0 && bytes[22] == 0 && bytes[23] == height &&
            bytes[25] == 6, "PNG IHDR (240x112 RGBA)");
}

void verifyPixels(const Pixels& pixels, bool dark) {
    require(pixels.size() == width * height * 4, "packed BGRA size");
    require(pixels[3] == 0, "transparent canvas corner");
    const auto sample = pixel(190, 74);
    require(pixels[sample + 3] > 180 && pixels[sample + 3] < 230 &&
            pixels[sample] > 0, "translucent card body");
    const auto pill = pixel(63, 72);
    require(pixels[pill + 3] == 255 && pixels[pill] > pixels[pill + 2] + 30, "Iris badge pixel");

    // Count glyph pixels within the first Chinese character, away from the card's edge.
    size_t glyphPixels = 0;
    for (uint32_t y = 23; y < 48; ++y) {
        for (uint32_t x = 24; x < 44; ++x) {
            const auto i = pixel(x, y);
            if (pixels[i + 3] > 220 && (dark ? pixels[i] > 90 : pixels[i] < 170)) ++glyphPixels;
        }
    }
    require(glyphPixels > 15, "Chinese text pixels");
}

void renderWindow(CompositionSurface& surface, const Format& text, const Format& badge,
                  bool dark, bool vsync) {
    auto* context = surface.beginDraw();
    require(context != nullptr, "CompositionSurface::beginDraw", surface.lastError());
    draw(context, text, badge, dark);
    const auto hr = surface.endDraw(vsync);
    require(SUCCEEDED(hr), "CompositionSurface::endDraw (draw and present)", hr);
}

Window makeWindow(const WindowClass& wc) {
    const auto hwnd = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOREDIRECTIONBITMAP, wc.name,
        L"Suira D2D hidden probe", WS_POPUP, -30000, -30000, 360, 168,
        nullptr, nullptr, wc.instance, nullptr);
    require(hwnd != nullptr, "CreateWindowExW", HRESULT_FROM_WIN32(GetLastError()));
    return {hwnd};
}

void cycle(D2DRuntime& runtime, const WindowClass& wc, const Format& text, const Format& badge,
           bool dark) {
    const auto window = makeWindow(wc);
    CompositionSurface surface;
    require(surface.attach(runtime, window.hwnd, width, height), "CompositionSurface::attach",
            surface.lastError());
    surface.setBackdrop(dark ? Backdrop::Acrylic : Backdrop::Mica);
    renderWindow(surface, text, badge, dark, false);
    require(surface.resize(360, 168, 1.5f), "CompositionSurface::resize", surface.lastError());
    renderWindow(surface, text, badge, dark, true);
    float dpiX = 0.0f;
    float dpiY = 0.0f;
    auto* context = surface.beginDraw();
    require(context != nullptr, "beginDraw after present", surface.lastError());
    context->GetDpi(&dpiX, &dpiY);
    const auto size = context->GetPixelSize();
    require(dpiX == 144.0f && dpiY == 144.0f && size.width == 360 && size.height == 168,
            "physical resize and DPI");
    draw(context, text, badge, dark);
    const auto hr = surface.endDraw();
    require(SUCCEEDED(hr), "present second resized frame", hr);
    surface.detach();
}

int wmain(int argc, wchar_t** argv) {
    try {
        require(argc == 2, "expected absolute path to MiSansVF.ttf");
        using Clock = std::chrono::steady_clock;
        using Milliseconds = std::chrono::duration<double, std::milli>;
        const auto start = Clock::now();
        D2DRuntime runtime(argv[1]);
        require(runtime.initialize(), "D2DRuntime::initialize", runtime.lastError());
        const auto initialized = Clock::now();
        std::cout << "Device: " << (runtime.usingWarp() ? "WARP" : "hardware")
                  << " | initialize: " << Milliseconds(initialized - start).count() << " ms" << std::endl;
        require(std::wstring_view(runtime.fontFamily()) == L"MiSans VF", "load private MiSans VF");
        const auto text = runtime.createTextFormat(20.0f, DWRITE_FONT_WEIGHT_SEMI_BOLD);
        const auto badge = runtime.createTextFormat(14.0f);
        require(text && badge, "create text formats");
        Microsoft::WRL::ComPtr<IDWriteFontCollection> fonts;
        require(SUCCEEDED(text->GetFontCollection(fonts.GetAddressOf())) && fonts->GetFontFamilyCount() == 1,
                "text format uses private font collection");
        UINT32 index = 0;
        BOOL exists = FALSE;
        require(SUCCEEDED(fonts->FindFamilyName(L"MiSans VF", &index, &exists)) && exists,
                "private font collection family");
        Microsoft::WRL::ComPtr<IDWriteFontFamily> family;
        Microsoft::WRL::ComPtr<IDWriteFont> face;
        require(SUCCEEDED(fonts->GetFontFamily(index, family.GetAddressOf())) &&
                SUCCEEDED(family->GetFirstMatchingFont(DWRITE_FONT_WEIGHT_SEMI_BOLD,
                    DWRITE_FONT_STRETCH_NORMAL, DWRITE_FONT_STYLE_NORMAL, face.GetAddressOf())),
                "get MiSans VF font face");
        BOOL containsChinese = FALSE;
        require(SUCCEEDED(face->HasCharacter(0x968f, &containsChinese)) && containsChinese,
                "MiSans VF contains the first Chinese glyph");
        std::cout << "Font: MiSans VF (private, Chinese glyph verified)\n";

        OffscreenCanvas canvas;
        double light = 0.0;
        for (bool dark : {false, true}) {
            const auto renderStart = Clock::now();
            require(canvas.create(runtime, width, height), "OffscreenCanvas::create", canvas.lastError());
            auto* context = canvas.beginDraw();
            require(context != nullptr, "OffscreenCanvas::beginDraw", canvas.lastError());
            draw(context, text, badge, dark);
            const auto hr = canvas.endDraw();
            require(SUCCEEDED(hr), "OffscreenCanvas::endDraw", hr);
            Pixels pixels;
            require(canvas.readPixelsBgra(pixels), "readPixelsBgra", canvas.lastError());
            const auto elapsed = Clock::now() - renderStart;
            verifyPixels(pixels, dark);
            Pixels png;
            require(canvas.savePngBytes(png), "savePngBytes", canvas.lastError());
            verifyPng(png);
            const double luminance = sampleLuminance(pixels);
            if (!dark) light = luminance;
            if (dark) require(light - luminance > 0.65, "light and dark card luminance");
            std::cout << (dark ? "Dark" : "Light (cold)") << " render + readback: "
                      << Milliseconds(elapsed).count() << " ms | luminance: " << luminance
                      << " | PNG: " << png.size() << " bytes\n";
        }

        WindowClass wc;
        {
            // Explicit recreation exercises the same generation boundary as device removal.
            const auto window = makeWindow(wc);
            CompositionSurface surface;
            require(surface.attach(runtime, window.hwnd, width, height), "attach before recreate",
                    surface.lastError());
            renderWindow(surface, text, badge, false, false);
            require(runtime.handleDeviceLost(), "recreate device", runtime.lastError());
            renderWindow(surface, text, badge, true, false);
            Pixels pixels;
            require(!canvas.readPixelsBgra(pixels), "invalidated canvas readback");
            auto* context = canvas.beginDraw();
            require(context != nullptr, "recreate offscreen target", canvas.lastError());
            draw(context, text, badge, true);
            const auto hr = canvas.endDraw();
            require(SUCCEEDED(hr), "draw after device recreation", hr);
            require(canvas.readPixelsBgra(pixels), "read after device recreation", canvas.lastError());
            verifyPixels(pixels, true);
            canvas.reset();
        }

        // Warm each path once to exclude first-use process and driver caches.
        for (int i = 0; i < 4; ++i) cycle(runtime, wc, text, badge, i % 2 != 0);
        flushDesktop(runtime);
        const auto before = countHandles();
        constexpr int cycles = 20;
        for (int i = 0; i < cycles; ++i) cycle(runtime, wc, text, badge, i % 2 != 0);
        flushDesktop(runtime);
        const auto after = countHandles();
        std::cout << cycles << " hidden HWND cycles | GDI " << before.gdi << " -> " << after.gdi
                  << " | USER " << before.user << " -> " << after.user
                  << " | process " << before.process << " -> " << after.process << '\n';
        require(after.gdi == before.gdi && after.user == before.user && after.process == before.process,
                "GDI, USER and process handle counts must be unchanged");

        D2DRuntime fallback(L"missing-MiSansVF.ttf");
        require(fallback.initialize(), "initialize without bundled font", fallback.lastError());
        const std::wstring_view familyName(fallback.fontFamily());
        require((familyName == L"Microsoft YaHei UI" || familyName == L"Segoe UI") &&
                fallback.createTextFormat(20.0f), "system font fallback");
        std::wcout << L"Missing-font fallback: " << familyName << L'\n';
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
`;

function checksum(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function run(file, args, options) {
  const result = spawnSync(file, args, { ...options, stdio: 'inherit', windowsHide: true, timeout: 120_000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${path.basename(file)} failed (${result.signal || result.status})`);
}

function main() {
  assert.equal(process.platform, 'win32', 'The Direct2D integration test requires Windows');
  assert.equal(process.arch, 'x64', 'The Direct2D integration test requires a Windows x64 Node.js process');
  const { cl, env, msvcVersion, sdkVersion } = findToolchain();
  const before = checksum(font);
  const tempRoot = fs.realpathSync(os.tmpdir());
  const temporary = fs.mkdtempSync(path.join(tempRoot, 'suira-d2d-probe-'));
  try {
    fs.writeFileSync(path.join(temporary, 'probe.cpp'), source, 'utf8');
    const args = ['/nologo', '/std:c++20', '/O2', '/MT', '/EHsc', '/W4', '/WX', '/utf-8',
      `/I${path.join(root, 'native', 'include')}`, 'probe.cpp',
      path.join(root, 'native', 'src', 'd2d_engine.cpp'),
      '/link', '/MACHINE:X64', '/INCREMENTAL:NO', '/OUT:probe.exe', 'd3d11.lib', 'dxgi.lib',
      'd2d1.lib', 'dcomp.lib', 'dwrite.lib', 'windowscodecs.lib', 'dwmapi.lib', 'user32.lib', 'ole32.lib'];
    // MSVC's UTF-16 response file preserves non-ASCII checkout paths.
    fs.writeFileSync(path.join(temporary, 'compile.rsp'), '\uFEFF' + args.map(arg =>
      /\s/.test(arg) ? `"${arg}"` : arg).join(' '), 'utf16le');
    console.log(`MSVC ${msvcVersion} / Windows SDK ${sdkVersion} (/W4 /WX)`);
    run(cl, ['@compile.rsp'], { cwd: temporary, env });
    run(path.join(temporary, 'probe.exe'), [font], { cwd: temporary });
  } finally {
    assert.equal(path.dirname(temporary), tempRoot);
    fs.rmSync(temporary, { recursive: true, force: true });
    assert.equal(checksum(font), before, 'MiSansVF.ttf changed during the probe');
    console.log(`MiSansVF.ttf SHA-256 unchanged: ${before}`);
  }
}

main();
