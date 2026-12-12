'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { deflateSync } = require('node:zlib');
const { buildTools } = require('../tools/build-native');

const root = path.resolve(__dirname, '..');

function run(command, args, options) {
  const result = spawnSync(command, args, {
    encoding: 'utf8', windowsHide: true, timeout: 180_000, ...options
  });
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 0, output || `${command} exited with ${result.signal}`);
  return output;
}

function compileProbe(directory) {
  const toolchain = buildTools();
  const args = ['/nologo', '/std:c++20', '/O2', '/MT', '/EHsc', '/W4', '/WX', '/utf-8',
    `/I${path.join(root, 'native', 'include')}`, 'probe.cpp',
    path.join(root, 'native', 'src', 'clipboardbar_surface.cpp'),
    path.join(root, 'native', 'src', 'image_clipboard.cpp'), '/link',
    '/MACHINE:X64', '/INCREMENTAL:NO', '/OUT:probe.exe', 'd3d11.lib', 'd2d1.lib', 'dwrite.lib',
    'windowscodecs.lib', 'dwmapi.lib', 'user32.lib', 'gdi32.lib', 'ole32.lib'];
  const response = path.join(directory, 'build.rsp');
  fs.writeFileSync(response, '\uFEFF' + args.map(arg => /\s/.test(arg) ? `"${arg}"` : arg).join(' '), 'utf16le');
  const output = run(toolchain.cl, [`@${response}`], { cwd: directory, env: toolchain.env });
  assert.doesNotMatch(output, /\bwarning\s+(?:C|LNK|D)\d+/i);
  console.log('MSVC /std:c++20 /O2 /MT /EHsc /W4 /WX /utf-8: 0 warnings');
}

function chunk(tag, data) {
  const body = Buffer.concat([Buffer.from(tag, 'ascii'), data]);
  let crc = 0xffffffff;
  for (const byte of body) {
    crc ^= byte;
    for (let bit = 0; bit < 8; ++bit) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const suffix = Buffer.alloc(4);
  suffix.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, body, suffix]);
}

function png(width, height) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const stride = width * 4 + 1;
  const pixels = Buffer.alloc(stride * height);
  for (let row = 0; row < height; ++row) {
    pixels.fill(Buffer.from([192, 32, 16, 255]), row * stride + 1, (row + 1) * stride);
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

function fixtures(directory) {
  const large = png(440, 280);
  for (const file of ['图一.png', '图二.png', '图三.png']) fs.writeFileSync(path.join(directory, file), large);
  fs.writeFileSync(path.join(directory, 'small.png'), png(12, 10));
  const items = Array.from({ length: 2000 }, (_, index) => {
    const kind = ['text', 'link', 'image', 'files'][index % 4];
    return {
      id: `item-${index}`, kind, title: index === 57 ? '随序标题 🚀' : `标题 ${index}`,
      text: index === 89 ? 'NeedleASCII\n预览第二行' : '混合内容\n可见的预览文字\n第三行',
      filePath: kind === 'image' ? path.join(directory, '图一.png') : (index === 75 ? 'C:\\文档\\FileNeedle.txt' : ''),
      source: { type: 'clipboard', appName: index === 37 ? '源程序 Chromium-Unique' : 'Suira' },
      updatedAt: 1_764_000_000_000 + index, pinned: index % 17 === 0,
      parentIds: [], meta: { measures: [-1.23e-12, true, null] }
    };
  });
  const json = JSON.stringify(items).replace('🚀', '\\uD83D\\uDE80');
  fs.writeFileSync(path.join(directory, 'items.json'), json, 'utf8');
}

const probe = String.raw`
#include "suira_clipboardbar.h"
#include "suira_image_clipboard.h"
#include <dwmapi.h>
#include <windowsx.h>

#include <algorithm>
#include <array>
#include <chrono>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <iterator>
#include <limits>
#include <stdexcept>
#include <utility>

using namespace suira::clipboardbar;

#define CHECK(condition) do { \
    if (!(condition)) throw std::runtime_error("line " + std::to_string(__LINE__) + ": " #condition); \
} while (false)

void ok(HRESULT result, const char* action) {
    if (FAILED(result)) {
        std::cerr << action << " HRESULT=0x" << std::hex << static_cast<unsigned>(result) << std::endl;
        throw std::runtime_error(action);
    }
}

void range(const ClipboardBarEngine& engine, std::size_t first, std::size_t last) {
    const auto visible = engine.computeVisibleRange();
    CHECK(visible.first == first && visible.last == last);
    CHECK(visible.renderedCount == last - first && visible.renderedCount <= 12);
}

void validateImageClipboardPayload() {
    std::ifstream input("small.png", std::ios::binary);
    CHECK(input.good());
    const std::vector<std::uint8_t> bytes((std::istreambuf_iterator<char>(input)),
        std::istreambuf_iterator<char>());
    suira::clipboard::ImagePayload payload;
    CHECK(SUCCEEDED(suira::clipboard::PrepareImagePayload(bytes, payload)));
    CHECK(payload.width == 12 && payload.height == 10);
    CHECK(payload.pngBytes == bytes);
    CHECK(payload.dibV5.size() == sizeof(BITMAPV5HEADER) + 12u * 10u * 4u);
    BITMAPV5HEADER header{};
    std::memcpy(&header, payload.dibV5.data(), sizeof(header));
    CHECK(header.bV5Size == sizeof(BITMAPV5HEADER));
    CHECK(header.bV5Width == 12 && header.bV5Height == -10);
    CHECK(header.bV5Compression == BI_BITFIELDS && header.bV5BitCount == 32);
    CHECK(header.bV5AlphaMask == 0xff000000);
    const auto* pixel = payload.dibV5.data() + sizeof(BITMAPV5HEADER);
    CHECK(pixel[0] == 16 && pixel[1] == 32 && pixel[2] == 192 && pixel[3] == 255);

    const std::array<std::uint8_t, 4> invalid{1, 2, 3, 4};
    CHECK(FAILED(suira::clipboard::PrepareImagePayload(invalid, payload)));
    CHECK(payload.dibV5.empty() && payload.pngBytes.empty());
    std::cout << "WIC clipboard payload decodes PNG to top-down CF_DIBV5 without touching the system clipboard" << std::endl;
}
void validateEngine(ClipboardBarEngine& engine) {
    std::ifstream input("items.json", std::ios::binary);
    CHECK(input.good());
    const std::string json((std::istreambuf_iterator<char>(input)), std::istreambuf_iterator<char>());
    CHECK(engine.setItemsFromJson(json) && engine.itemCount() == 2000);
    CHECK(!engine.setItemsFromJson("[{\"meta\":[0,]}]"));
    CHECK(!engine.setItemsFromJson("[{\"title\":\"\\uD800\"}]"));
    CHECK(engine.itemCount() == 2000 && engine.selectedIndex() == 0);
    CHECK(engine.itemAt(57)->title == L"随序标题 🚀");
    CHECK(engine.itemAt(57)->updatedAt == 1'764'000'000'057);
    CHECK(engine.itemAt(37)->sourceApp == L"源程序 Chromium-Unique");

    engine.setViewport(1200, 280);
    range(engine, 0, 8);
    CHECK(engine.hitTestCard(12, 54) == 0);
    CHECK(!engine.hitTestCard(230, 54));
    CHECK(engine.hitTestCard(240, 54) == 1);
    CHECK(!engine.hitTestCard(12, 42));
    engine.setScrollOffset(218);
    range(engine, 0, 9);
    CHECK(!engine.hitTestCard(12, 54) && engine.hitTestCard(22, 54) == 1);
    engine.scrollBy(1000 * 228.0f - 218);
    range(engine, 998, 1008);
    CHECK(engine.hitTestCard(12, 54) == 1000);
    CHECK(engine.handleKey(VK_END));
    CHECK(engine.selectedIndex() == 1999 && engine.hitTestCard(1100, 60) == 1999);
    range(engine, 1992, 2000);
    CHECK(engine.handleKey(VK_LEFT) && engine.selectedIndex() == 1998);
    CHECK(engine.handleKey(VK_HOME) && engine.selectedIndex() == 0 && engine.scrollOffset() == 0);
    CHECK(engine.handleKey(VK_RIGHT) && engine.selectedIndex() == 1);
    engine.moveSelection((std::numeric_limits<std::ptrdiff_t>::min)());
    CHECK(engine.selectedIndex() == 0);

    engine.setOrientation(LayoutOrientation::Vertical);
    engine.setViewport(360, 680);
    engine.home();
    range(engine, 0, 6);
    CHECK(engine.hitTestCard(12, 88) == 0);
    CHECK(!engine.hitTestCard(12, 230));
    CHECK(engine.hitTestCard(12, 240) == 1);
    CHECK(engine.handleKey(VK_DOWN) && engine.selectedIndex() == 1);
    CHECK(engine.handleKey(VK_UP) && engine.selectedIndex() == 0);
    CHECK(engine.handleKey(VK_END) && engine.selectedIndex() == 1999);
    range(engine, 1994, 2000);
    CHECK(engine.hitTestCard(100, 620) == 1999);
    engine.setScrollOffset(0);
    engine.ensureSelectedVisible();
    CHECK(engine.hitTestCard(100, 620) == 1999);
    engine.setViewport(360, 100);
    range(engine, 0, 0);
    engine.setViewport(360, 190);
    engine.ensureSelectedVisible();
    CHECK(engine.hitTestCard(12, 88) == 1999);
    CHECK(engine.handleKey(VK_HOME));

    CHECK(engine.handleKey(VK_SPACE) && engine.isMultiSelected("item-0"));
    CHECK(engine.toggleMultiSelect("item-34") && engine.multiSelectedCount() == 2);
    CHECK(!engine.toggleMultiSelect("missing"));
    CHECK(engine.handleKey(VK_SPACE) && !engine.isMultiSelected("item-0"));
    engine.setFilter(ItemFilter::Pinned);
    CHECK(engine.itemCount() == 118 && engine.itemAt(2)->pinned && engine.isMultiSelected("item-34"));
    engine.setFilter(ItemFilter::Link);
    CHECK(engine.itemCount() == 500 && engine.itemAt(0)->kind == "link");
    engine.setFilter(ItemFilter::Image);
    CHECK(engine.itemCount() == 500 && engine.itemAt(0)->kind == "image");
    engine.setFilter(ItemFilter::Text);
    CHECK(engine.itemCount() == 500 && engine.itemAt(0)->kind == "text");
    engine.setFilter(ItemFilter::All);
    engine.setQuery(L" 随序标题 ");
    CHECK(engine.itemCount() == 1 && engine.itemAt(0)->id == "item-57");
    engine.setQuery(L"nEEDLEascii");
    CHECK(engine.itemCount() == 1 && engine.itemAt(0)->id == "item-89");
    engine.setQuery(L"源程序 chromium-unique");
    CHECK(engine.itemCount() == 1 && engine.itemAt(0)->id == "item-37");
    engine.setQuery(L"文档\\fileneedle");
    CHECK(engine.itemCount() == 1 && engine.itemAt(0)->id == "item-75");
    engine.setFilter(ItemFilter::Image);
    CHECK(engine.itemCount() == 0 && !engine.selectedIndex());
    range(engine, 0, 0);
    engine.setFilter(ItemFilter::All);
    engine.setQuery(L"");

    int paste = 0, pin = 0, remove = 0, dismiss = 0;
    engine.home();
    engine.onPaste = [&](const ClipboardItem& item) {
        CHECK(item.id == "item-0");
        ++paste;
        engine.onPaste = {};
    };
    engine.onPinToggle = [&](const ClipboardItem& item) { CHECK(item.pinned); ++pin; };
    engine.onDelete = [&](const ClipboardItem& item) { CHECK(item.id == "item-0"); ++remove; };
    engine.onDismiss = [&] { ++dismiss; };
    CHECK(engine.handleKey(VK_RETURN));
    engine.toggleSelectedPin();
    CHECK(engine.handleKey(VK_DELETE) && engine.handleKey(VK_ESCAPE));
    CHECK(paste == 1 && pin == 1 && remove == 1 && dismiss == 1);
    CHECK(!engine.handleKey(VK_F12));
    engine.onPinToggle = {};
    engine.onDelete = {};
    engine.onDismiss = {};

    ClipboardBarEngine direct;
    ClipboardItem item;
    item.id = "direct";
    item.kind = "text";
    item.title = L"直接加载";
    direct.setItems({item});
    CHECK(direct.itemCount() == 1 && direct.toggleMultiSelect("direct"));
    direct.onDelete = [&](const ClipboardItem& selected) {
        direct.setItems({});
        CHECK(selected.id == "direct");
    };
    CHECK(direct.handleKey(VK_DELETE));
    CHECK(!direct.selectedIndex() && direct.multiSelectedCount() == 0);
    CHECK(direct.setItemsFromJson(" [] ") && direct.itemCount() == 0);
    std::cout << "2,000 UTF-8 items, exact horizontal/vertical ranges, navigation, callbacks, live search and filters passed\n";
}

void validateCache() {
    constexpr std::size_t bytes = 220 * 140 * 4;
    const std::wstring a = L"图一.png", b = L"图二.png", c = L"图三.png";
    ThumbnailCache entryLimited(2, 4 * bytes);
    const auto* image = entryLimited.get(a);
    CHECK(image && image->width == 220 && image->height == 140 && image->pixels.size() == bytes);
    CHECK(image->pixels[0] == 16 && image->pixels[1] == 32 && image->pixels[2] == 192 && image->pixels[3] == 255);
    CHECK(entryLimited.get(b) && entryLimited.get(a) == image && entryLimited.get(c));
    CHECK(entryLimited.entries() == 2 && entryLimited.decodedBytes() == 2 * bytes);
    CHECK(entryLimited.contains(a) && !entryLimited.contains(b) && entryLimited.contains(c));

    ThumbnailCache byteLimited(64, 2 * bytes);
    CHECK(byteLimited.get(a) && byteLimited.get(b) && byteLimited.get(a) && byteLimited.get(c));
    CHECK(byteLimited.entries() == 2 && byteLimited.decodedBytes() == 2 * bytes);
    CHECK(byteLimited.contains(a) && !byteLimited.contains(b));
    const auto* smallImage = byteLimited.get(L"small.png");
    CHECK(smallImage && smallImage->width == 12 && smallImage->height == 10);
    CHECK(!byteLimited.contains(a) && byteLimited.contains(c));
    CHECK(byteLimited.decodedBytes() == bytes + 12 * 10 * 4);
    CHECK(!byteLimited.get(L"missing.png"));
    byteLimited.clear();
    CHECK(byteLimited.entries() == 0 && byteLimited.decodedBytes() == 0);
    ThumbnailCache undersized(64, bytes - 1);
    ThumbnailCache disabled(0, bytes);
    CHECK(!undersized.get(a) && !disabled.get(a));
    CHECK(undersized.decodedBytes() == 0 && disabled.entries() == 0);
    std::cout << "WIC PNG 440x280 -> 220x140 BGRA, " << bytes << " bytes; both LRU limits passed\n";
}

void benchmark(ClipboardBarEngine& engine) {
    engine.setOrientation(LayoutOrientation::Horizontal);
    engine.setViewport(1200, 280);
    engine.home();
    BgraFrame frame;
    ok(engine.renderToBgra(1200, 280, Theme::Light, frame), "initial offscreen render");
    CHECK(frame.width == 1200 && frame.height == 280 && frame.stride == 4800);
    CHECK(frame.pixels.size() == 1200 * 280 * 4);
    const auto light = frame.pixels;
    ok(engine.renderToBgra(1200, 280, Theme::Dark, frame), "dark offscreen render");
    CHECK(light != frame.pixels && frame.pixels[3] == 255);
    // The fixture's distinctive thumbnail color must survive Direct2D composition and GPU readback.
    std::size_t imagePixels = 0;
    for (std::size_t index = 0; index < frame.pixels.size(); index += 4) {
        if (frame.pixels[index] == 16 && frame.pixels[index + 1] == 32 &&
            frame.pixels[index + 2] == 192 && frame.pixels[index + 3] == 255) ++imagePixels;
    }
    CHECK(imagePixels > 1000);

    constexpr int frameCount = 90;
    for (const auto theme : {Theme::Light, Theme::Dark}) {
        std::array<float, 3> offsets{0, 1000 * 228.0f, 0};
        engine.end();
        offsets[2] = engine.scrollOffset();
        std::size_t maxRendered = 0;
        double milliseconds = 0;
        for (int index = 0; index < frameCount; ++index) {
            engine.setScrollOffset(offsets[static_cast<std::size_t>(index) % offsets.size()]);
            const auto start = std::chrono::steady_clock::now();
            ok(engine.renderToBgra(1200, 280, theme, frame), "timed offscreen render");
            milliseconds += std::chrono::duration<double, std::milli>(
                std::chrono::steady_clock::now() - start).count();
            const auto expected = engine.computeVisibleRange();
            CHECK(frame.range.first == expected.first && frame.range.last == expected.last);
            CHECK(frame.range.renderedCount == expected.renderedCount && frame.range.renderedCount <= 12);
            maxRendered = (std::max)(maxRendered, frame.range.renderedCount);
        }
        std::cout << (theme == Theme::Light ? "Light" : "Dark") << ' ' << std::fixed
            << std::setprecision(4) << milliseconds / frameCount << " ms/frame ("
            << frameCount << " frames, largest render range " << maxRendered << " of 2000)\n";
    }
    engine.setOrientation(LayoutOrientation::Vertical);
    engine.home();
    ok(engine.renderToBgra(360, 680, Theme::Light, frame), "vertical offscreen render");
    CHECK(frame.range.first == 0 && frame.range.last == 6 && frame.range.renderedCount == 6);
}

void pump() {
    MSG message{};
    while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
}

struct Counts {
    DWORD gdi, user, process;
};

Counts counts() {
    const auto process = GetCurrentProcess();
    Counts result{GetGuiResources(process, GR_GDIOBJECTS), GetGuiResources(process, GR_USEROBJECTS), 0};
    CHECK(GetProcessHandleCount(process, &result.process));
    return result;
}


void validateWindow(ClipboardBarEngine& engine) {
    NativeClipboardBarWindow window(engine);
    const RECT bounds{40, 40, 1240, 320};
    engine.setOrientation(LayoutOrientation::Horizontal);
    engine.home();
    ok(window.create(bounds, Theme::Light, false), "warm live window");
    const HWND hwnd = window.hwnd();
    CHECK(IsWindow(hwnd) && IsWindowVisible(hwnd));
    const auto style = GetWindowLongPtrW(hwnd, GWL_STYLE);
    CHECK((style & WS_POPUP) && !(style & WS_CAPTION));
    CHECK((GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0);
    DWM_SYSTEMBACKDROP_TYPE backdrop{};
    DWM_WINDOW_CORNER_PREFERENCE corners{};
    ok(DwmGetWindowAttribute(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, &backdrop, sizeof(backdrop)), "read backdrop");
    ok(DwmGetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, &corners, sizeof(corners)), "read corners");
    CHECK(backdrop == DWMSBT_TRANSIENTWINDOW && corners == DWMWCP_ROUND);

    const HWND edit = FindWindowExW(hwnd, nullptr, L"EDIT", nullptr);
    CHECK(edit && SetWindowTextW(edit, L"随序标题"));
    pump();
    CHECK(engine.itemCount() == 1 && engine.itemAt(0)->id == "item-57");
    CHECK(SetWindowTextW(edit, L""));
    SendMessageW(hwnd, WM_LBUTTONDOWN, 0, MAKELPARAM(1150, 20));
    CHECK(engine.filter() == ItemFilter::Pinned && engine.itemCount() == 118);
    engine.setFilter(ItemFilter::All);
    engine.home();
    int pins = 0, pastes = 0;
    engine.onPinToggle = [&](const ClipboardItem& item) { if (item.id == "item-0") ++pins; };
    engine.onPaste = [&](const ClipboardItem& item) { if (item.id == "item-0") ++pastes; };
    SendMessageW(hwnd, WM_LBUTTONDOWN, 0, MAKELPARAM(210, 72));
    CHECK(engine.isMultiSelected("item-0"));
    SendMessageW(hwnd, WM_LBUTTONDOWN, 0, MAKELPARAM(180, 72));
    CHECK(pins == 1 && pastes == 0);
    SendMessageW(hwnd, WM_LBUTTONDOWN, 0, MAKELPARAM(60, 115));
    CHECK(pastes == 1);
    CHECK(!engine.toggleMultiSelect("item-0"));
    engine.onPinToggle = {};
    engine.onPaste = {};
    SendMessageW(hwnd, WM_KEYDOWN, VK_END, 0);
    CHECK(engine.selectedIndex() == 1999);
    const auto atEnd = engine.scrollOffset();
    SendMessageW(hwnd, WM_MOUSEWHEEL, MAKEWPARAM(0, WHEEL_DELTA), 0);
    CHECK(engine.scrollOffset() < atEnd);
    CHECK(SetWindowPos(hwnd, nullptr, 0, 0, 1000, 300, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE));
    ok(window.render(), "resized live composition surface");
    pump();
    SendMessageW(hwnd, WM_KEYDOWN, VK_ESCAPE, 0);
    CHECK(!window.hwnd() && !IsWindow(hwnd));
    pump();
    ok(DwmFlush(), "flush compositor");
    const RECT side{40, 40, 400, 720};
    const auto runCycle = [&](bool horizontal) {
        NativeClipboardBarWindow dock(engine);
        engine.setOrientation(horizontal ? LayoutOrientation::Horizontal : LayoutOrientation::Vertical);
        ok(dock.create(horizontal ? bounds : side, horizontal ? Theme::Light : Theme::Dark, false), "live window create");
        const HWND handle = dock.hwnd();
        CHECK(IsWindow(handle));
        pump();
        engine.home();
        ok(dock.render(), "live first frame");
        engine.end();
        ok(dock.render(), "live last frame");
        dock.destroy();
        CHECK(!dock.hwnd() && !IsWindow(handle));
        pump();
    };
    // Prime the same first and last frames in both sizes before counting lifetime handles.
    runCycle(true);
    runCycle(false);
    ok(DwmFlush(), "flush compositor after warmup");
    const Counts before = counts();
    for (int cycle = 0; cycle < 15; ++cycle) runCycle(cycle % 2 == 0);
    ok(DwmFlush(), "flush compositor after cycles");
    const Counts after = counts();
    std::cout << "15 HWND cycles, GDI " << before.gdi << " -> " << after.gdi
        << ", USER " << before.user << " -> " << after.user
        << ", process handles " << before.process << " -> " << after.process << std::endl;
    // Windows can release cached handles asynchronously. Growth is a leak regression.
    CHECK(after.gdi <= before.gdi && after.user <= before.user && after.process <= before.process);
}

int main() {
    try {
        ClipboardBarEngine engine;
        validateImageClipboardPayload();
        validateEngine(engine);
        validateCache();
        benchmark(engine);
        validateWindow(engine);
        return EXIT_SUCCESS;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return EXIT_FAILURE;
    }
}
`;

function main() {
  assert.equal(process.platform, 'win32', 'The native clipboard bar probe requires Windows');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-clipboardbar-'));
  try {
    fixtures(directory);
    fs.writeFileSync(path.join(directory, 'probe.cpp'), probe, 'utf8');
    compileProbe(directory);
    process.stdout.write(run(path.join(directory, 'probe.exe'), [], { cwd: directory }));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
}

main();
