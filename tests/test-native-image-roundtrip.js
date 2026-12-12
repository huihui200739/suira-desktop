'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { deflateSync } = require('node:zlib');
const { buildTools } = require('../tools/build-native');

const root = path.resolve(__dirname, '..');

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8', windowsHide: true, timeout: 180_000, ...options
  });
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 0, output || `${command} exited with ${result.signal}`);
  return output;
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
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, body, checksum]);
}

function pngFixture() {
  const width = 4, height = 3;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const row = Buffer.from([0, 192, 32, 16, 255, 192, 32, 16, 255,
    192, 32, 16, 255, 192, 32, 16, 255]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))
  ]);
}

const probe = String.raw`
#include "suira_clipboardbar.h"
#include "suira_image_clipboard.h"
#include "suira_store.h"

#include <windows.h>

#include <filesystem>
#include <fstream>
#include <iostream>
#include <iterator>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

#define CHECK(condition) do { \
    if (!(condition)) throw std::runtime_error("line " + std::to_string(__LINE__) + ": " #condition); \
} while (false)

std::string utf8(const std::wstring& value) {
    if (value.empty()) return {};
    const int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(),
        static_cast<int>(value.size()), nullptr, 0, nullptr, nullptr);
    CHECK(size > 0);
    std::string result(static_cast<std::size_t>(size), '\0');
    CHECK(WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(),
        static_cast<int>(value.size()), result.data(), size, nullptr, nullptr) == size);
    return result;
}

std::string quote(std::string_view value) {
    std::string result = "\"";
    for (const char ch : value) {
        if (ch == '\\' || ch == '\"') result += '\\';
        if (static_cast<unsigned char>(ch) < 0x20) {
            static constexpr char hex[] = "0123456789abcdef";
            const auto byte = static_cast<unsigned char>(ch);
            result += "\\u00";
            result += hex[byte >> 4];
            result += hex[byte & 15];
        } else result += ch;
    }
    result += '\"';
    return result;
}

int wmain(int argc, wchar_t** argv) {
    const HRESULT apartment = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    if (FAILED(apartment)) return 2;
    int result = 0;
    try {
        CHECK(argc == 4);
        const std::filesystem::path databasePath(argv[1]);
        const std::filesystem::path imageDirectory(argv[2]);
        const std::filesystem::path fixturePath(argv[3]);
        std::ifstream input(fixturePath, std::ios::binary);
        CHECK(input.good());
        const std::vector<std::uint8_t> captured((std::istreambuf_iterator<char>(input)), {});
        CHECK(!captured.empty());

        suira::clipboard::ImagePayload capturePayload;
        CHECK(SUCCEEDED(suira::clipboard::PrepareImagePayload(captured, capturePayload)));
        CHECK(capturePayload.width == 4 && capturePayload.height == 3);
        CHECK(capturePayload.pngBytes == captured);

        suira::NativeStore store;
        store.open(databasePath.wstring(), nullptr, false);
        std::filesystem::create_directories(imageDirectory);
        store.updateSettingsJson("{\"imageStorageDir\":" + quote(utf8(imageDirectory.wstring())) + "}");
        const auto inserted = store.addImagePngItem("原生截图 E2E", captured,
            R"({"type":"capture","acquisitionMethod":"native-overlay"})");
        CHECK(inserted.find("\"kind\":\"image\"") != std::string::npos);
        CHECK(store.itemCount() == 1);
        store.close();

        // Reopen to prove that both the SQLite row and its managed PNG survive a store restart.
        store.open(databasePath.wstring(), nullptr, false);
        CHECK(store.itemCount() == 1);
        const auto rows = store.listItemsJson("image", "", 80);
        suira::clipboardbar::ClipboardBarEngine bar;
        CHECK(bar.setItemsFromJson(rows));
        CHECK(bar.itemCount() == 1);
        bar.selectIndex(0);
        const auto* selected = bar.itemAt(*bar.selectedIndex());
        CHECK(selected && selected->kind == "image" && !selected->filePath.empty());
        CHECK(std::filesystem::is_regular_file(selected->filePath));

        int pasteCalls = 0;
        suira::clipboard::ImagePayload pastePayload;
        bar.onPaste = [&](const suira::clipboardbar::ClipboardItem& item) {
            ++pasteCalls;
            CHECK(item.id == selected->id);
            CHECK(item.kind == "image");
            // This is the exact bounded file-read/decode routine used by the host's paste callback.
            CHECK(SUCCEEDED(suira::clipboard::PrepareImagePayloadFromFile(item.filePath, pastePayload)));
            CHECK(pastePayload.width == capturePayload.width && pastePayload.height == capturePayload.height);
            CHECK(pastePayload.pngBytes == captured);
            CHECK(pastePayload.dibV5.size() == sizeof(BITMAPV5HEADER) + 4 * 3 * 4);
            const auto* pixel = pastePayload.dibV5.data() + sizeof(BITMAPV5HEADER);
            CHECK(pixel[0] == 16 && pixel[1] == 32 && pixel[2] == 192 && pixel[3] == 255);
        };
        CHECK(bar.handleKey(VK_RETURN));
        CHECK(pasteCalls == 1);
        wchar_t publishToClipboard[2]{};
        const DWORD publishSettingSize = GetEnvironmentVariableW(L"SUIRA_TEST_SYSTEM_CLIPBOARD",
            publishToClipboard, static_cast<DWORD>(std::size(publishToClipboard)));
        if (publishSettingSize == 1 && publishToClipboard[0] == L'1') {
            CHECK(suira::clipboard::SetImageClipboard(pastePayload));
            CHECK(OpenClipboard(nullptr));
            const UINT pngFormat = RegisterClipboardFormatW(L"PNG");
            const HGLOBAL pngHandle = pngFormat ? static_cast<HGLOBAL>(GetClipboardData(pngFormat)) : nullptr;
            const HGLOBAL dibHandle = static_cast<HGLOBAL>(GetClipboardData(CF_DIBV5));
            bool clipboardMatches = pngHandle && dibHandle && GlobalSize(pngHandle) == captured.size();
            if (clipboardMatches) {
                const auto* clipboardPng = static_cast<const std::uint8_t*>(GlobalLock(pngHandle));
                if (!clipboardPng) clipboardMatches = false;
                else {
                    clipboardMatches = std::equal(captured.begin(), captured.end(), clipboardPng);
                    GlobalUnlock(pngHandle);
                }
            }
            CloseClipboard();
            CHECK(clipboardMatches);
            std::cout << "PASS Windows clipboard contains matching PNG and CF_DIBV5 image formats\n";
        } else {
            std::cout << "PASS system clipboard left unchanged\n";
        }
        store.close();
        std::cout << "PASS capture PNG decode -> managed file + SQLite -> SQLite reopen -> ClipboardBar selection -> production image-file decode\n";
    } catch (const std::exception& error) {
        std::cerr << "FAIL: " << error.what() << '\n';
        result = 1;
    }
    CoUninitialize();
    return result;
}
`;

if (process.platform !== 'win32' || process.arch !== 'x64') {
  console.log('SKIP native image roundtrip probe requires Windows x64');
} else {
  const toolchain = buildTools();
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'suira-native-image-roundtrip-'));
  try {
    const fixturePath = path.join(temporary, 'captured.png');
    fs.writeFileSync(fixturePath, pngFixture());
    fs.writeFileSync(path.join(temporary, 'probe.cpp'), probe, 'utf8');
    const args = ['/nologo', '/std:c++20', '/O2', '/MT', '/EHsc', '/W4', '/WX', '/utf-8',
      `/I${path.join(root, 'native', 'include')}`, 'probe.cpp',
      path.join(root, 'native', 'src', 'native_store.cpp'),
      path.join(root, 'native', 'src', 'clipboardbar_surface.cpp'),
      path.join(root, 'native', 'src', 'image_clipboard.cpp'), '/link',
      '/MACHINE:X64', '/INCREMENTAL:NO', '/OUT:probe.exe',
      'winsqlite3.lib', 'bcrypt.lib', 'crypt32.lib', 'uuid.lib', 'advapi32.lib',
      'd3d11.lib', 'd2d1.lib', 'dwrite.lib', 'windowscodecs.lib',
      'dwmapi.lib', 'user32.lib', 'gdi32.lib', 'ole32.lib'];
    const response = path.join(temporary, 'build.rsp');
    fs.writeFileSync(response, '\uFEFF' + args.map(arg => /\s/.test(arg) ? `"${arg}"` : arg).join(' '), 'utf16le');
    const build = run(toolchain.cl, [`@${response}`], { cwd: temporary, env: toolchain.env });
    assert.doesNotMatch(build, /\bwarning\s+(?:C|LNK|D)\d+/i);
    console.log('MSVC /W4 /WX, zero warnings');
    console.log(run(path.join(temporary, 'probe.exe'), [
      path.join(temporary, 'suira.db'), path.join(temporary, 'images'), fixturePath
    ], { cwd: temporary }).trim());
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
