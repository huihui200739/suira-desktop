#pragma once

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <cstddef>
#include <cstdint>
#include <cstring>
#include <limits>
#include <optional>
#include <utility>
#include <vector>

namespace suira {

// A tightly packed, top-down BGRA snapshot of the complete virtual desktop.
// left/top are virtual-screen coordinates and may be negative on multi-monitor setups.
struct VirtualDesktopCapture {
    int left = 0;
    int top = 0;
    int width = 0;
    int height = 0;
    std::vector<std::uint8_t> bgra;

    bool valid() const noexcept {
        constexpr int maxDimension = 16384;
        constexpr std::size_t maxPixels = 40'000'000;
        if (width < 1 || height < 1 || width > maxDimension || height > maxDimension) return false;
        const auto pixelCount = static_cast<std::size_t>(width) * static_cast<std::size_t>(height);
        return pixelCount <= maxPixels &&
            pixelCount <= (std::numeric_limits<std::size_t>::max)() / 4 &&
            bgra.size() == pixelCount * 4;
    }
};

namespace desktop_capture_detail {

constexpr int maxDimension = 16384;
constexpr std::size_t maxPixels = 40'000'000;

struct DpiAwarenessScope {
    DPI_AWARENESS_CONTEXT previous = SetThreadDpiAwarenessContext(
        DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

    ~DpiAwarenessScope() noexcept {
        if (previous) SetThreadDpiAwarenessContext(previous);
    }
};

struct ScreenDc {
    HDC handle = GetDC(nullptr);

    ScreenDc() noexcept = default;

    ~ScreenDc() noexcept {
        if (handle) ReleaseDC(nullptr, handle);
    }

    ScreenDc(const ScreenDc&) = delete;
    ScreenDc& operator=(const ScreenDc&) = delete;
};

struct MemoryDc {
    HDC handle = nullptr;

    explicit MemoryDc(HDC screen) : handle(CreateCompatibleDC(screen)) {}

    ~MemoryDc() noexcept {
        if (handle) DeleteDC(handle);
    }

    MemoryDc(const MemoryDc&) = delete;
    MemoryDc& operator=(const MemoryDc&) = delete;
};

struct SelectedBitmap {
    HDC dc = nullptr;
    HBITMAP bitmap = nullptr;
    HGDIOBJ previous = nullptr;
    bool selected = false;

    SelectedBitmap() noexcept = default;

    ~SelectedBitmap() noexcept {
        if (selected) SelectObject(dc, previous);
        if (bitmap) DeleteObject(bitmap);
    }

    SelectedBitmap(const SelectedBitmap&) = delete;
    SelectedBitmap& operator=(const SelectedBitmap&) = delete;

    bool restore() noexcept {
        if (!selected) return true;
        const HGDIOBJ replaced = SelectObject(dc, previous);
        if (!replaced || replaced == HGDI_ERROR) return false;
        selected = false;
        return true;
    }
};

inline bool checkedGeometry(int width, int height, std::size_t& bytes) noexcept {
    if (width < 1 || height < 1 || width > maxDimension || height > maxDimension) return false;
    const auto pixelCount = static_cast<std::size_t>(width) * static_cast<std::size_t>(height);
    if (pixelCount > maxPixels || pixelCount > (std::numeric_limits<std::size_t>::max)() / 4) {
        return false;
    }
    bytes = pixelCount * 4;
    return true;
}

} // namespace desktop_capture_detail

// Capture the full virtual desktop in physical pixels. The function is deliberately
// self-contained so callers do not need to own GDI objects or a capture context.
inline std::optional<VirtualDesktopCapture> CaptureVirtualDesktop() noexcept {
    using namespace desktop_capture_detail;

    try {
        const DpiAwarenessScope dpi;
        const int left = GetSystemMetrics(SM_XVIRTUALSCREEN);
        const int top = GetSystemMetrics(SM_YVIRTUALSCREEN);
        const int width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        const int height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        std::size_t bytes = 0;
        if (!checkedGeometry(width, height, bytes)) return std::nullopt;

        ScreenDc screen;
        if (!screen.handle) return std::nullopt;
        MemoryDc memory(screen.handle);
        if (!memory.handle) return std::nullopt;

        BITMAPINFO info{};
        info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        info.bmiHeader.biWidth = width;
        info.bmiHeader.biHeight = -height;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB;

        void* bits = nullptr;
        SelectedBitmap target;
        target.dc = memory.handle;
        target.bitmap = CreateDIBSection(screen.handle, &info, DIB_RGB_COLORS, &bits, nullptr, 0);
        if (!target.bitmap || !bits) return std::nullopt;
        target.previous = SelectObject(memory.handle, target.bitmap);
        if (!target.previous || target.previous == HGDI_ERROR) return std::nullopt;
        target.selected = true;

        if (!BitBlt(memory.handle, 0, 0, width, height, screen.handle, left, top,
                    SRCCOPY | CAPTUREBLT) || !GdiFlush()) {
            return std::nullopt;
        }

        std::vector<std::uint8_t> bgra(bytes);
        std::memcpy(bgra.data(), bits, bytes);
        for (std::size_t offset = 3; offset < bgra.size(); offset += 4) {
            bgra[offset] = 255;
        }
        if (!target.restore()) return std::nullopt;

        VirtualDesktopCapture result;
        result.left = left;
        result.top = top;
        result.width = width;
        result.height = height;
        result.bgra = std::move(bgra);
        return result;
    } catch (...) {
        return std::nullopt;
    }
}

} // namespace suira
