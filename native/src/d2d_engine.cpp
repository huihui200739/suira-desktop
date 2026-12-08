#include "suira_d2d.h"

#include <d2d1_1helper.h>
#include <dwmapi.h>
#include <dwrite_3.h>
#include <objbase.h>

#include <algorithm>
#include <cmath>
#include <cstring>
#include <filesystem>
#include <utility>

namespace suira::d2d {
namespace {

using Microsoft::WRL::ComPtr;

constexpr auto pixelFormat = DXGI_FORMAT_B8G8R8A8_UNORM;
constexpr auto alphaMode = D2D1_ALPHA_MODE_PREMULTIPLIED;
constexpr auto miSans = L"MiSans VF";
constexpr auto yaHei = L"Microsoft YaHei UI";
constexpr auto segoe = L"Segoe UI";

constexpr Color rgb(uint32_t hex, float alpha = 1.0f) noexcept {
    return {static_cast<float>((hex >> 16) & 255) / 255.0f,
            static_cast<float>((hex >> 8) & 255) / 255.0f,
            static_cast<float>(hex & 255) / 255.0f, alpha};
}

constexpr Color floatEdge(uint32_t hex, float white) noexcept {
    const auto base = rgb(hex);
    return {std::lerp(base.r, 1.0f, white), std::lerp(base.g, 1.0f, white),
            std::lerp(base.b, 1.0f, white), 1.0f};
}

bool validSize(uint32_t width, uint32_t height, float scale) noexcept {
    return width > 0 && height > 0 && scale > 0.0f && std::isfinite(96.0f * scale);
}

D2D1_COLOR_F toD2D(Color color) noexcept {
    return D2D1::ColorF(color.r, color.g, color.b, color.a);
}

HRESULT createContext(ID2D1Device* device, float dpiScale, ID2D1DeviceContext** out) noexcept {
    const auto hr = device->CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE, out);
    if (SUCCEEDED(hr)) {
        (*out)->SetDpi(96.0f * dpiScale, 96.0f * dpiScale);
        (*out)->SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
    }
    return hr;
}

std::wstring findFontAsset() {
    namespace fs = std::filesystem;
    const auto asset = fs::path(L"assets/fonts/MiSansVF.ttf");
    std::error_code error;
    auto font = fs::absolute(asset, error);
    if (!error && fs::is_regular_file(font, error)) return font.wstring();

    std::wstring executable(32768, L'\0');
    const DWORD count = GetModuleFileNameW(nullptr, executable.data(),
                                           static_cast<DWORD>(executable.size()));
    if (count == 0 || count == executable.size()) return {};
    executable.resize(count);
    for (auto dir = fs::path(executable).parent_path(); !dir.empty(); dir = dir.parent_path()) {
        font = dir / asset;
        if (fs::is_regular_file(font, error)) return font.wstring();
        if (dir == dir.root_path()) break;
    }
    return {};
}

bool hasFamily(IDWriteFontCollection* collection, const wchar_t* name) noexcept {
    UINT32 index = 0;
    BOOL found = FALSE;
    return SUCCEEDED(collection->FindFamilyName(name, &index, &found)) && found;
}

struct BitmapMap {
    ID2D1Bitmap1* bitmap;
    ~BitmapMap() { bitmap->Unmap(); }
};

} // namespace

ThemeTokens getThemeTokens(bool dark) noexcept {
    if (dark) {
        return {rgb(0x18191b, 0.972f), rgb(0x212225), rgb(0x18191b, 0.86f),
                rgb(0x212225, 0.80f), floatEdge(0x363a3f, 0.14f), rgb(0xedeef0),
                rgb(0xb0b4ba), rgb(0x5b5bd6), rgb(0xffffff), rgb(0xedeef0, 0.09f),
                rgb(0xff9592), rgb(0x1fd8a4), rgb(0xffca16), true};
    }
    return {rgb(0xf9f9fb, 0.972f), rgb(0xfcfcfd), rgb(0xf9f9fb, 0.86f),
            rgb(0xfcfcfd, 0.80f), floatEdge(0xcdced6, 0.74f), rgb(0x1c2024),
            rgb(0x60646c), rgb(0x5b5bd6), rgb(0xffffff), rgb(0x1c2024, 0.11f),
            rgb(0xce2c31), rgb(0x208368), rgb(0xab6400), false};
}

D2DRuntime::D2DRuntime(std::wstring fontPath) : fontPath_(std::move(fontPath)) {}
D2DRuntime::~D2DRuntime() { shutdown(); }

bool D2DRuntime::initialize(bool allowWarp) {
    if (device_) return true;
    if (write_) return handleDeviceLost();

    allowWarp_ = allowWarp;
    lastError_ = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    if (FAILED(lastError_) && lastError_ != RPC_E_CHANGED_MODE) return false;
    ownsCom_ = SUCCEEDED(lastError_);

    lastError_ = D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, factory_.GetAddressOf());
    if (SUCCEEDED(lastError_)) {
        lastError_ = DWriteCreateFactory(DWRITE_FACTORY_TYPE_ISOLATED, __uuidof(IDWriteFactory),
                                        reinterpret_cast<IUnknown**>(write_.GetAddressOf()));
    }
    if (SUCCEEDED(lastError_)) {
        lastError_ = CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
                                     IID_PPV_ARGS(wic_.GetAddressOf()));
    }
    if (SUCCEEDED(lastError_)) lastError_ = initializeGraphics();
    if (FAILED(lastError_)) {
        shutdown();
        return false;
    }
    loadFontFile(fontPath_.empty() ? findFontAsset() : fontPath_);
    return true;
}

HRESULT D2DRuntime::initializeGraphics() {
    const auto create = [this](D3D_DRIVER_TYPE driver) {
        auto hr = D3D11CreateDevice(nullptr, driver, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                                    nullptr, 0, D3D11_SDK_VERSION, d3d_.GetAddressOf(),
                                    nullptr, nullptr);
        if (SUCCEEDED(hr)) hr = d3d_.As(&dxgi_);
        if (SUCCEEDED(hr)) hr = factory_->CreateDevice(dxgi_.Get(), device_.GetAddressOf());
        if (FAILED(hr)) releaseGraphics();
        return hr;
    };

    auto hr = create(D3D_DRIVER_TYPE_HARDWARE);
    if (FAILED(hr) && allowWarp_) {
        hr = create(D3D_DRIVER_TYPE_WARP);
        usingWarp_ = SUCCEEDED(hr);
    }
    return hr;
}

HRESULT D2DRuntime::ensureComposition() noexcept {
    if (composition_) return S_OK;
    return DCompositionCreateDevice(dxgi_.Get(), IID_PPV_ARGS(composition_.GetAddressOf()));
}

HRESULT D2DRuntime::waitForComposition() const noexcept {
    return composition_ ? composition_->WaitForCommitCompletion() : S_FALSE;
}

void D2DRuntime::releaseGraphics() noexcept {
    ++generation_;
    composition_.Reset();
    device_.Reset();
    dxgi_.Reset();
    d3d_.Reset();
    usingWarp_ = false;
}

void D2DRuntime::shutdown() noexcept {
    releaseGraphics();
    fontCollection_.Reset();
    write_.Reset();
    wic_.Reset();
    factory_.Reset();
    if (std::exchange(ownsCom_, false)) CoUninitialize();
}

bool D2DRuntime::handleDeviceLost() {
    if (!factory_) return initialize(allowWarp_);
    releaseGraphics();
    lastError_ = initializeGraphics();
    return SUCCEEDED(lastError_);
}

void D2DRuntime::recoverFrom(HRESULT error) {
    if (error == DXGI_ERROR_DEVICE_REMOVED || error == DXGI_ERROR_DEVICE_RESET ||
        (d3d_ && FAILED(d3d_->GetDeviceRemovedReason()))) {
        handleDeviceLost();
    }
}

void D2DRuntime::loadFontFile(const std::wstring& path) {
    if (path.empty()) return;
    ComPtr<IDWriteFactory5> factory;
    ComPtr<IDWriteFontFile> file;
    ComPtr<IDWriteFontSetBuilder1> builder;
    ComPtr<IDWriteFontSet> fontSet;
    ComPtr<IDWriteFontCollection1> collection;
    std::error_code error;
    const auto absolute = std::filesystem::absolute(path, error);
    if (!error && SUCCEEDED(write_.As(&factory)) &&
        SUCCEEDED(factory->CreateFontFileReference(absolute.c_str(), nullptr, file.GetAddressOf())) &&
        SUCCEEDED(factory->CreateFontSetBuilder(builder.GetAddressOf())) &&
        SUCCEEDED(builder->AddFontFile(file.Get())) &&
        SUCCEEDED(builder->CreateFontSet(fontSet.GetAddressOf())) &&
        SUCCEEDED(factory->CreateFontCollectionFromFontSet(fontSet.Get(), collection.GetAddressOf())) &&
        hasFamily(collection.Get(), miSans)) {
        fontCollection_ = std::move(collection);
    }
}

const wchar_t* D2DRuntime::fontFamily() const noexcept {
    if (fontCollection_) return miSans;
    ComPtr<IDWriteFontCollection> system;
    if (write_ && SUCCEEDED(write_->GetSystemFontCollection(system.GetAddressOf())) &&
        hasFamily(system.Get(), yaHei)) return yaHei;
    return segoe;
}

ComPtr<IDWriteTextFormat> D2DRuntime::createTextFormat(float sizeDip, DWRITE_FONT_WEIGHT weight,
    DWRITE_FONT_STYLE style, DWRITE_FONT_STRETCH stretch, const wchar_t* locale) const {
    ComPtr<IDWriteTextFormat> format;
    if (write_) {
        write_->CreateTextFormat(fontFamily(), fontCollection_.Get(), weight, style, stretch,
                                 sizeDip, locale, format.GetAddressOf());
    }
    return format;
}

CompositionSurface::~CompositionSurface() { detach(); }

bool CompositionSurface::attach(D2DRuntime& runtime, HWND hwnd, uint32_t width,
                                uint32_t height, float dpiScale) {
    if (!hwnd || !IsWindow(hwnd) || !validSize(width, height, dpiScale)) {
        lastError_ = E_INVALIDARG;
        return false;
    }
    detach();
    runtime_ = &runtime;
    hwnd_ = hwnd;
    width_ = width;
    height_ = height;
    dpiScale_ = dpiScale;
    const auto corners = DWMWCP_ROUND;
    DwmSetWindowAttribute(hwnd_, DWMWA_WINDOW_CORNER_PREFERENCE, &corners, sizeof(corners));
    if (checkResult(createResources())) return true;
    detach();
    return false;
}

void CompositionSurface::setBackdrop(Backdrop backdrop) noexcept {
    if (!hwnd_) return;
    auto type = DWMSBT_NONE;
    if (backdrop == Backdrop::Mica) type = DWMSBT_MAINWINDOW;
    if (backdrop == Backdrop::Acrylic) type = DWMSBT_TRANSIENTWINDOW;
    DwmSetWindowAttribute(hwnd_, DWMWA_SYSTEMBACKDROP_TYPE, &type, sizeof(type));
}

HRESULT CompositionSurface::createResources() {
    if (!runtime_->initialize(runtime_->allowWarp_)) return runtime_->lastError();
    auto hr = runtime_->ensureComposition();
    if (FAILED(hr)) return hr;

    generation_ = runtime_->generation_;
    ComPtr<IDXGIAdapter> adapter;
    ComPtr<IDXGIFactory2> factory;
    hr = runtime_->dxgi_->GetAdapter(adapter.GetAddressOf());
    if (SUCCEEDED(hr)) hr = adapter->GetParent(IID_PPV_ARGS(factory.GetAddressOf()));
    const DXGI_SWAP_CHAIN_DESC1 desc{width_, height_, pixelFormat, FALSE, {1, 0},
        DXGI_USAGE_RENDER_TARGET_OUTPUT, 2, DXGI_SCALING_STRETCH,
        DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL, DXGI_ALPHA_MODE_PREMULTIPLIED, 0};
    if (SUCCEEDED(hr)) {
        hr = factory->CreateSwapChainForComposition(runtime_->d3d_.Get(), &desc, nullptr,
                                                    swapChain_.GetAddressOf());
    }
    if (SUCCEEDED(hr)) hr = createContext(runtime_->device_.Get(), dpiScale_, context_.GetAddressOf());
    if (SUCCEEDED(hr)) hr = bindBackBuffer();
    auto* composition = runtime_->composition_.Get();
    if (SUCCEEDED(hr)) hr = composition->CreateTargetForHwnd(hwnd_, TRUE, target_.GetAddressOf());
    if (SUCCEEDED(hr)) hr = composition->CreateVisual(visual_.GetAddressOf());
    if (SUCCEEDED(hr)) hr = visual_->SetContent(swapChain_.Get());
    if (SUCCEEDED(hr)) hr = target_->SetRoot(visual_.Get());
    if (SUCCEEDED(hr)) hr = composition->Commit();
    return hr;
}

HRESULT CompositionSurface::bindBackBuffer() noexcept {
    ComPtr<IDXGISurface> backBuffer;
    auto hr = swapChain_->GetBuffer(0, IID_PPV_ARGS(backBuffer.GetAddressOf()));
    if (FAILED(hr)) return hr;
    const auto properties = D2D1::BitmapProperties1(
        D2D1_BITMAP_OPTIONS_TARGET | D2D1_BITMAP_OPTIONS_CANNOT_DRAW,
        D2D1::PixelFormat(pixelFormat, alphaMode), 96.0f * dpiScale_, 96.0f * dpiScale_);
    ComPtr<ID2D1Bitmap1> bitmap;
    hr = context_->CreateBitmapFromDxgiSurface(backBuffer.Get(), &properties, bitmap.GetAddressOf());
    if (SUCCEEDED(hr)) context_->SetTarget(bitmap.Get());
    return hr;
}

bool CompositionSurface::resize(uint32_t width, uint32_t height, float dpiScale) {
    if (!runtime_ || drawing_ || !validSize(width, height, dpiScale)) {
        lastError_ = E_INVALIDARG;
        return false;
    }
    const bool resized = width != width_ || height != height_;
    const bool changedDpi = dpiScale != dpiScale_;
    width_ = width;
    height_ = height;
    dpiScale_ = dpiScale;
    if (!context_ || generation_ != runtime_->generation_) {
        releaseResources();
        return checkResult(createResources());
    }
    if (!resized && !changedDpi) return true;

    context_->SetTarget(nullptr);
    auto hr = resized ? swapChain_->ResizeBuffers(0, width, height, DXGI_FORMAT_UNKNOWN, 0) : S_OK;
    if (SUCCEEDED(hr)) {
        context_->SetDpi(96.0f * dpiScale_, 96.0f * dpiScale_);
        hr = bindBackBuffer();
    }
    return checkResult(hr);
}

ID2D1DeviceContext* CompositionSurface::beginDraw() {
    if (!runtime_ || drawing_) {
        lastError_ = D2DERR_WRONG_STATE;
        return nullptr;
    }
    if (!context_ || generation_ != runtime_->generation_) {
        releaseResources();
        if (!checkResult(createResources())) return nullptr;
    }
    context_->BeginDraw();
    drawing_ = true;
    lastError_ = S_OK;
    return context_.Get();
}

HRESULT CompositionSurface::endDraw(bool vsync) {
    if (!drawing_) return lastError_ = D2DERR_WRONG_STATE;
    drawing_ = false;
    auto hr = context_->EndDraw();
    if (generation_ != runtime_->generation_) {
        releaseResources();
        return lastError_ = D2DERR_RECREATE_TARGET;
    }
    if (SUCCEEDED(hr)) hr = swapChain_->Present(vsync ? 1u : 0u, 0);
    checkResult(hr);
    return hr;
}

bool CompositionSurface::checkResult(HRESULT hr) {
    lastError_ = hr;
    if (SUCCEEDED(hr)) return true;
    releaseResources();
    runtime_->recoverFrom(hr);
    return false;
}

void CompositionSurface::releaseResources() noexcept {
    if (std::exchange(drawing_, false)) context_->EndDraw();
    if (context_) context_->SetTarget(nullptr);
    if (target_) target_->SetRoot(nullptr);
    if (visual_) visual_->SetContent(nullptr);
    const bool hadCompositionResources = target_ || visual_;
    const bool hadSwapChain = swapChain_ != nullptr;
    visual_.Reset();
    target_.Reset();
    context_.Reset();
    swapChain_.Reset();
    if (hadCompositionResources && generation_ == runtime_->generation_ && runtime_->composition_) {
        runtime_->composition_->Commit();
    }
    if (hadSwapChain && generation_ == runtime_->generation_) {
        // D3D11 defers flip-chain destruction until the immediate context flushes.
        ComPtr<ID3D11DeviceContext> immediate;
        runtime_->d3d_->GetImmediateContext(immediate.GetAddressOf());
        immediate->ClearState();
        immediate->Flush();
    }
}

void CompositionSurface::detach() noexcept {
    releaseResources();
    runtime_ = nullptr;
    hwnd_ = nullptr;
}

OffscreenCanvas::~OffscreenCanvas() { reset(); }

bool OffscreenCanvas::create(D2DRuntime& runtime, uint32_t width, uint32_t height, float dpiScale) {
    if (!validSize(width, height, dpiScale)) {
        lastError_ = E_INVALIDARG;
        return false;
    }
    reset();
    runtime_ = &runtime;
    width_ = width;
    height_ = height;
    dpiScale_ = dpiScale;
    if (checkResult(createResources())) return true;
    reset();
    return false;
}

HRESULT OffscreenCanvas::createResources() {
    if (!runtime_->initialize(runtime_->allowWarp_)) return runtime_->lastError();
    ComPtr<ID2D1DeviceContext> context;
    auto hr = createContext(runtime_->device_.Get(), dpiScale_, context.GetAddressOf());
    if (FAILED(hr)) return hr;
    const auto properties = D2D1::BitmapProperties1(D2D1_BITMAP_OPTIONS_TARGET,
        D2D1::PixelFormat(pixelFormat, alphaMode), 96.0f * dpiScale_, 96.0f * dpiScale_);
    hr = context->CreateBitmap(D2D1::SizeU(width_, height_), nullptr, 0, properties,
                               bitmap_.GetAddressOf());
    if (FAILED(hr)) return hr;
    context->SetTarget(bitmap_.Get());
    context_ = std::move(context);
    generation_ = runtime_->generation_;
    return S_OK;
}

ID2D1DeviceContext* OffscreenCanvas::beginDraw() {
    if (!runtime_ || drawing_) {
        lastError_ = D2DERR_WRONG_STATE;
        return nullptr;
    }
    if (!context_ || generation_ != runtime_->generation_) {
        releaseResources();
        if (!checkResult(createResources())) return nullptr;
    }
    context_->BeginDraw();
    drawing_ = true;
    lastError_ = S_OK;
    return context_.Get();
}

HRESULT OffscreenCanvas::endDraw() {
    if (!drawing_) return lastError_ = D2DERR_WRONG_STATE;
    drawing_ = false;
    const auto hr = context_->EndDraw();
    if (generation_ != runtime_->generation_) {
        releaseResources();
        return lastError_ = D2DERR_RECREATE_TARGET;
    }
    rendered_ = checkResult(hr);
    return hr;
}

bool OffscreenCanvas::checkResult(HRESULT hr) {
    lastError_ = hr;
    if (SUCCEEDED(hr)) return true;
    if (hr == D2DERR_RECREATE_TARGET || hr == DXGI_ERROR_DEVICE_REMOVED ||
        hr == DXGI_ERROR_DEVICE_RESET ||
        (runtime_->d3d_ && FAILED(runtime_->d3d_->GetDeviceRemovedReason()))) {
        releaseResources();
        runtime_->recoverFrom(hr);
    }
    return false;
}

bool OffscreenCanvas::readPixelsBgra(std::vector<uint8_t>& out) {
    out.clear();
    if (!rendered_ || drawing_ || generation_ != runtime_->generation_) {
        lastError_ = D2DERR_WRONG_STATE;
        return false;
    }

    const auto properties = D2D1::BitmapProperties1(
        D2D1_BITMAP_OPTIONS_CPU_READ | D2D1_BITMAP_OPTIONS_CANNOT_DRAW,
        D2D1::PixelFormat(pixelFormat, alphaMode));
    ComPtr<ID2D1Bitmap1> staging;
    auto hr = context_->CreateBitmap(D2D1::SizeU(width_, height_), nullptr, 0, properties,
                                     staging.GetAddressOf());
    if (SUCCEEDED(hr)) hr = staging->CopyFromBitmap(nullptr, bitmap_.Get(), nullptr);
    D2D1_MAPPED_RECT mapped{};
    if (SUCCEEDED(hr)) hr = staging->Map(D2D1_MAP_OPTIONS_READ, &mapped);
    if (!checkResult(hr)) return false;

    const BitmapMap unmap{staging.Get()};
    const size_t stride = static_cast<size_t>(width_) * 4;
    out.resize(stride * height_);
    for (size_t row = 0; row < height_; ++row) {
        std::memcpy(out.data() + row * stride, mapped.bits + row * mapped.pitch, stride);
    }
    return true;
}

bool OffscreenCanvas::savePngBytes(std::vector<uint8_t>& outPng) {
    outPng.clear();
    std::vector<uint8_t> pixels;
    if (!readPixelsBgra(pixels)) return false;
    if (pixels.size() > UINT32_MAX) return checkResult(E_INVALIDARG);

    // Direct2D readback is premultiplied. WIC converts to the straight BGRA used by PNG.
    auto* wic = runtime_->wic_.Get();
    ComPtr<IWICBitmap> bitmap;
    ComPtr<IWICFormatConverter> converted;
    ComPtr<IStream> stream;
    ComPtr<IWICBitmapEncoder> encoder;
    ComPtr<IWICBitmapFrameEncode> frame;
    auto hr = wic->CreateBitmapFromMemory(width_, height_, GUID_WICPixelFormat32bppPBGRA,
                                         width_ * 4, static_cast<UINT>(pixels.size()), pixels.data(),
                                         bitmap.GetAddressOf());
    if (SUCCEEDED(hr)) hr = wic->CreateFormatConverter(converted.GetAddressOf());
    if (SUCCEEDED(hr)) {
        hr = converted->Initialize(bitmap.Get(), GUID_WICPixelFormat32bppBGRA,
                                   WICBitmapDitherTypeNone, nullptr, 0, WICBitmapPaletteTypeCustom);
    }
    if (SUCCEEDED(hr)) hr = CreateStreamOnHGlobal(nullptr, TRUE, stream.GetAddressOf());
    if (SUCCEEDED(hr)) hr = wic->CreateEncoder(GUID_ContainerFormatPng, nullptr, encoder.GetAddressOf());
    if (SUCCEEDED(hr)) hr = encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache);
    if (SUCCEEDED(hr)) hr = encoder->CreateNewFrame(frame.GetAddressOf(), nullptr);
    if (SUCCEEDED(hr)) hr = frame->Initialize(nullptr);
    if (SUCCEEDED(hr)) hr = frame->SetSize(width_, height_);
    if (SUCCEEDED(hr)) {
        WICPixelFormatGUID format = GUID_WICPixelFormat32bppBGRA;
        hr = frame->SetPixelFormat(&format);
        if (SUCCEEDED(hr) && !IsEqualGUID(format, GUID_WICPixelFormat32bppBGRA)) {
            hr = WINCODEC_ERR_UNSUPPORTEDPIXELFORMAT;
        }
    }
    if (SUCCEEDED(hr)) hr = frame->WriteSource(converted.Get(), nullptr);
    if (SUCCEEDED(hr)) hr = frame->Commit();
    if (SUCCEEDED(hr)) hr = encoder->Commit();
    STATSTG stats{};
    if (SUCCEEDED(hr)) hr = stream->Stat(&stats, STATFLAG_NONAME);
    if (!checkResult(hr)) return false;
    if (stats.cbSize.HighPart != 0) return checkResult(E_FAIL);
    if (!checkResult(stream->Seek({}, STREAM_SEEK_SET, nullptr))) return false;

    std::vector<uint8_t> png(stats.cbSize.LowPart);
    ULONG bytesRead = 0;
    hr = stream->Read(png.data(), stats.cbSize.LowPart, &bytesRead);
    if (SUCCEEDED(hr) && bytesRead != stats.cbSize.LowPart) hr = STG_E_READFAULT;
    if (!checkResult(hr)) return false;
    outPng.swap(png);
    return true;
}

void OffscreenCanvas::releaseResources() noexcept {
    if (std::exchange(drawing_, false)) context_->EndDraw();
    if (context_) context_->SetTarget(nullptr);
    bitmap_.Reset();
    context_.Reset();
    rendered_ = false;
}

void OffscreenCanvas::reset() noexcept {
    releaseResources();
    runtime_ = nullptr;
}

void drawRoundedGlassCard(ID2D1DeviceContext* context, const D2D1_RECT_F& bounds,
                          float radius, const ThemeTokens& theme) noexcept {
    ComPtr<ID2D1SolidColorBrush> brush;
    if (!context || FAILED(context->CreateSolidColorBrush(toD2D(theme.floatCard),
                                                          brush.GetAddressOf()))) return;
    const auto rounded = D2D1::RoundedRect(bounds, radius, radius);
    context->FillRoundedRectangle(rounded, brush.Get());
    brush->SetColor(toD2D(theme.floatEdge));
    context->DrawRoundedRectangle(rounded, brush.Get(), 1.0f);
}

void drawTextClipped(ID2D1DeviceContext* context, std::wstring_view text,
                     IDWriteTextFormat* format, const D2D1_RECT_F& bounds, Color ink) noexcept {
    if (!context || !format || text.empty() || text.size() > UINT32_MAX) return;
    ComPtr<ID2D1SolidColorBrush> brush;
    if (FAILED(context->CreateSolidColorBrush(toD2D(ink), brush.GetAddressOf()))) return;
    context->DrawText(text.data(), static_cast<UINT32>(text.size()), format, bounds, brush.Get(),
                      D2D1_DRAW_TEXT_OPTIONS_CLIP);
}

void drawPillBadge(ID2D1DeviceContext* context, std::wstring_view text, IDWriteTextFormat* format,
                   const D2D1_RECT_F& bounds, const ThemeTokens& theme) noexcept {
    const auto radius = 0.5f * std::min(bounds.right - bounds.left, bounds.bottom - bounds.top);
    ComPtr<ID2D1SolidColorBrush> brush;
    if (!context || radius <= 0.0f ||
        FAILED(context->CreateSolidColorBrush(toD2D(theme.accent), brush.GetAddressOf()))) return;
    context->FillRoundedRectangle(D2D1::RoundedRect(bounds, radius, radius), brush.Get());
    auto textBounds = bounds;
    const auto padding = std::min(8.0f, radius * 0.5f);
    textBounds.left += padding;
    textBounds.right -= padding;
    drawTextClipped(context, text, format, textBounds, theme.onAccent);
}

} // namespace suira::d2d
