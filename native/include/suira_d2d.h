#pragma once

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include <d2d1_1.h>
#include <d3d11.h>
#include <dcomp.h>
#include <dwrite.h>
#include <dxgi1_2.h>
#include <wincodec.h>
#include <wrl/client.h>

#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

namespace suira::d2d {

struct Color { float r, g, b, a; };

struct ThemeTokens {
    Color surface;
    Color surfaceRaised;
    Color floatBg;
    Color floatCard;
    Color floatEdge;
    Color ink;
    Color inkMuted;
    Color accent;
    Color onAccent;
    Color border;
    Color danger;
    Color success;
    Color warning;
    bool isDark;
};

ThemeTokens getThemeTokens(bool dark) noexcept;

// Share one runtime across surfaces on its owning thread. Keep it alive until
// those surfaces have been destroyed. Initialize and release it outside DllMain.
class D2DRuntime {
public:
    // fontPath can point to the packaged asset when the working directory differs.
    explicit D2DRuntime(std::wstring fontPath = {});
    ~D2DRuntime();
    D2DRuntime(const D2DRuntime&) = delete;
    D2DRuntime& operator=(const D2DRuntime&) = delete;

    bool initialize(bool allowWarp = true);
    void shutdown() noexcept;
    // Discards GPU resources. Attached surfaces rebuild on the next draw or resize.
    bool handleDeviceLost();
    // Wait for submitted visual updates when the caller needs a synchronization point.
    HRESULT waitForComposition() const noexcept;
    bool usingWarp() const noexcept { return usingWarp_; }
    HRESULT lastError() const noexcept { return lastError_; }
    const wchar_t* fontFamily() const noexcept;

    Microsoft::WRL::ComPtr<IDWriteTextFormat> createTextFormat(
        float sizeDip, DWRITE_FONT_WEIGHT weight = DWRITE_FONT_WEIGHT_NORMAL,
        DWRITE_FONT_STYLE style = DWRITE_FONT_STYLE_NORMAL,
        DWRITE_FONT_STRETCH stretch = DWRITE_FONT_STRETCH_NORMAL,
        const wchar_t* locale = L"zh-CN") const;

private:
    friend class CompositionSurface;
    friend class OffscreenCanvas;

    HRESULT initializeGraphics();
    HRESULT ensureComposition() noexcept;
    void releaseGraphics() noexcept;
    void loadFontFile(const std::wstring& path);
    void recoverFrom(HRESULT error);

    std::wstring fontPath_;
    Microsoft::WRL::ComPtr<ID3D11Device> d3d_;
    Microsoft::WRL::ComPtr<IDXGIDevice> dxgi_;
    Microsoft::WRL::ComPtr<ID2D1Factory1> factory_;
    Microsoft::WRL::ComPtr<ID2D1Device> device_;
    Microsoft::WRL::ComPtr<IDCompositionDevice> composition_;
    Microsoft::WRL::ComPtr<IDWriteFactory> write_;
    Microsoft::WRL::ComPtr<IDWriteFontCollection> fontCollection_;
    Microsoft::WRL::ComPtr<IWICImagingFactory> wic_;
    uint64_t generation_ = 0;
    HRESULT lastError_ = S_OK;
    bool ownsCom_ = false;
    bool allowWarp_ = true;
    bool usingWarp_ = false;
};

enum class Backdrop { None, Mica, Acrylic };

class CompositionSurface {
public:
    CompositionSurface() = default;
    ~CompositionSurface();
    CompositionSurface(const CompositionSurface&) = delete;
    CompositionSurface& operator=(const CompositionSurface&) = delete;

    // width and height are physical pixels. Draw coordinates are DIPs.
    bool attach(D2DRuntime& runtime, HWND hwnd, uint32_t width, uint32_t height,
                float dpiScale = 1.0f);
    bool resize(uint32_t width, uint32_t height, float dpiScale = 1.0f);
    // DWM applies the requested material to eligible windows.
    void setBackdrop(Backdrop backdrop) noexcept;
    ID2D1DeviceContext* beginDraw();
    HRESULT endDraw(bool vsync = false);
    void detach() noexcept;
    HRESULT lastError() const noexcept { return lastError_; }

private:
    HRESULT createResources();
    HRESULT bindBackBuffer() noexcept;
    void releaseResources() noexcept;
    bool checkResult(HRESULT hr);

    D2DRuntime* runtime_ = nullptr;
    HWND hwnd_ = nullptr;
    Microsoft::WRL::ComPtr<IDXGISwapChain1> swapChain_;
    Microsoft::WRL::ComPtr<IDCompositionTarget> target_;
    Microsoft::WRL::ComPtr<IDCompositionVisual> visual_;
    Microsoft::WRL::ComPtr<ID2D1DeviceContext> context_;
    uint64_t generation_ = 0;
    uint32_t width_ = 0;
    uint32_t height_ = 0;
    float dpiScale_ = 1.0f;
    HRESULT lastError_ = S_OK;
    bool drawing_ = false;
};

class OffscreenCanvas {
public:
    OffscreenCanvas() = default;
    ~OffscreenCanvas();
    OffscreenCanvas(const OffscreenCanvas&) = delete;
    OffscreenCanvas& operator=(const OffscreenCanvas&) = delete;

    bool create(D2DRuntime& runtime, uint32_t width, uint32_t height,
                float dpiScale = 1.0f);
    ID2D1DeviceContext* beginDraw();
    HRESULT endDraw();
    // Returns tightly packed, top-down, premultiplied BGRA8 pixels.
    bool readPixelsBgra(std::vector<uint8_t>& out);
    bool savePngBytes(std::vector<uint8_t>& outPng);
    void reset() noexcept;
    HRESULT lastError() const noexcept { return lastError_; }

private:
    HRESULT createResources();
    void releaseResources() noexcept;
    bool checkResult(HRESULT hr);

    D2DRuntime* runtime_ = nullptr;
    Microsoft::WRL::ComPtr<ID2D1DeviceContext> context_;
    Microsoft::WRL::ComPtr<ID2D1Bitmap1> bitmap_;
    uint64_t generation_ = 0;
    uint32_t width_ = 0;
    uint32_t height_ = 0;
    float dpiScale_ = 1.0f;
    HRESULT lastError_ = S_OK;
    bool drawing_ = false;
    bool rendered_ = false;
};

void drawRoundedGlassCard(ID2D1DeviceContext* context, const D2D1_RECT_F& bounds,
                          float radius, const ThemeTokens& theme) noexcept;
void drawTextClipped(ID2D1DeviceContext* context, std::wstring_view text,
                     IDWriteTextFormat* format, const D2D1_RECT_F& bounds, Color ink) noexcept;
void drawPillBadge(ID2D1DeviceContext* context, std::wstring_view text, IDWriteTextFormat* format,
                   const D2D1_RECT_F& bounds, const ThemeTokens& theme) noexcept;

} // namespace suira::d2d
