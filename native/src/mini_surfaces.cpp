#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <windowsx.h>
#include <d2d1_1.h>
#include <d3d11.h>
#include <dwrite.h>
#include <dwmapi.h>
#include <dxgi.h>
#include <shellapi.h>
#include <wrl/client.h>

#include "../include/suira_mini_surfaces.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <cwctype>
#include <stdexcept>
#include <system_error>
#include <utility>

namespace suira::surfaces {
namespace {

using Microsoft::WRL::ComPtr;
using Clock = std::chrono::steady_clock;

void check(HRESULT result, const char* operation) {
    if (FAILED(result)) {
        throw std::system_error(static_cast<int>(result), std::system_category(), operation);
    }
}

void checkWin32(BOOL result, const char* operation) {
    if (!result) {
        throw std::system_error(static_cast<int>(GetLastError()), std::system_category(), operation);
    }
}

std::size_t pixelBytes(int width, int height) {
    return static_cast<std::size_t>(width) * static_cast<std::size_t>(height) * 4;
}

bool contains(RECT bounds, POINT point) {
    return PtInRect(&bounds, point) != FALSE;
}

POINT mousePoint(LPARAM value) {
    return {GET_X_LPARAM(value), GET_Y_LPARAM(value)};
}

D2D1_COLOR_F color(unsigned rgb, float alpha = 1.0f) {
    return D2D1::ColorF(rgb, alpha);
}

void premultiply(BgraImage& image, bool inverse) {
    for (std::size_t i = 0; i < image.pixels.size(); i += 4) {
        const unsigned alpha = image.pixels[i + 3];
        if (alpha == 255) continue;
        for (std::size_t channel = i; channel < i + 3; ++channel) {
            const unsigned value = image.pixels[channel];
            image.pixels[channel] = static_cast<std::uint8_t>(inverse && alpha
                ? (std::min)(255u, (value * 255 + alpha / 2) / alpha)
                : (value * alpha + 127) / 255);
        }
    }
}

class LayeredBuffer {
public:
    LayeredBuffer(int width, int height) {
        BITMAPINFO info{};
        info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        info.bmiHeader.biWidth = width;
        info.bmiHeader.biHeight = -height;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB;
        dc_ = CreateCompatibleDC(nullptr);
        checkWin32(dc_ != nullptr, "CreateCompatibleDC");
        bitmap_ = CreateDIBSection(dc_, &info, DIB_RGB_COLORS, &bits_, nullptr, 0);
        if (!bitmap_) {
            const DWORD error = GetLastError();
            DeleteDC(dc_);
            check(HRESULT_FROM_WIN32(error ? error : ERROR_NOT_ENOUGH_MEMORY), "CreateDIBSection");
        }
        previous_ = SelectObject(dc_, bitmap_);
        if (!previous_ || previous_ == HGDI_ERROR) {
            const DWORD error = GetLastError();
            DeleteObject(bitmap_);
            DeleteDC(dc_);
            check(HRESULT_FROM_WIN32(error ? error : ERROR_INVALID_HANDLE), "Select layered bitmap");
        }
    }

    ~LayeredBuffer() {
        SelectObject(dc_, previous_);
        DeleteObject(bitmap_);
        DeleteDC(dc_);
    }

    void upload(const BgraImage& image) {
        std::memcpy(bits_, image.pixels.data(), image.pixels.size());
    }

    void present(HWND target, POINT position, SIZE size, BYTE alpha) const {
        POINT source{};
        BLENDFUNCTION blend{AC_SRC_OVER, 0, alpha, AC_SRC_ALPHA};
        checkWin32(UpdateLayeredWindow(target, nullptr, &position, &size, dc_, &source, 0, &blend,
            ULW_ALPHA), "UpdateLayeredWindow");
    }

private:
    HDC dc_ = nullptr;
    HBITMAP bitmap_ = nullptr;
    HGDIOBJ previous_ = nullptr;
    void* bits_ = nullptr;
};

class GraphicsDevice {
public:
    void initialize() {
        if (device_) return;
        ComPtr<ID3D11Device> d3d;
        constexpr UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
        HRESULT result = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, flags, nullptr,
            0, D3D11_SDK_VERSION, d3d.GetAddressOf(), nullptr, nullptr);
        if (FAILED(result)) {
            check(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, flags, nullptr,
                0, D3D11_SDK_VERSION, d3d.ReleaseAndGetAddressOf(), nullptr, nullptr), "D3D11CreateDevice (WARP)");
        }
        ComPtr<IDXGIDevice> dxgi;
        check(d3d.As(&dxgi), "Query IDXGIDevice");
        ComPtr<ID2D1Factory1> factory;
        check(D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, factory.GetAddressOf()), "D2D1CreateFactory");
        ComPtr<ID2D1Device> d2d;
        check(factory->CreateDevice(dxgi.Get(), d2d.GetAddressOf()), "Direct2D CreateDevice");
        ComPtr<IDWriteFactory> write;
        check(DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory),
            reinterpret_cast<IUnknown**>(write.GetAddressOf())), "DWriteCreateFactory");
        write_ = std::move(write);
        device_ = std::move(d2d);
    }

    ComPtr<ID2D1DeviceContext> createContext() {
        initialize();
        ComPtr<ID2D1DeviceContext> context;
        check(device_->CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE, context.GetAddressOf()),
            "Direct2D CreateDeviceContext");
        return context;
    }

    IDWriteFactory& write() { return *write_.Get(); }

private:
    ComPtr<ID2D1Device> device_;
    ComPtr<IDWriteFactory> write_;
};

class Renderer {
public:
    explicit Renderer(GraphicsDevice& graphics) : context_(graphics.createContext()), write_(graphics.write()) {
        check(context_->CreateSolidColorBrush(color(0), brush_.GetAddressOf()), "CreateSolidColorBrush");
    }

    template <typename Draw>
    BgraImage render(SIZE size, Draw&& draw) {
        const auto width = static_cast<int>(size.cx);
        const auto height = static_cast<int>(size.cy);
        const auto dimensions = D2D1::SizeU(static_cast<UINT32>(width), static_cast<UINT32>(height));
        if (!target_ || !readback_ || target_->GetPixelSize().width != dimensions.width ||
            target_->GetPixelSize().height != dimensions.height) {
            target_.Reset();
            readback_.Reset();
            const auto targetProperties = properties(D2D1_BITMAP_OPTIONS_TARGET);
            check(context_->CreateBitmap(dimensions, nullptr, 0, &targetProperties, target_.GetAddressOf()),
                "Create Direct2D target");
            const auto readOptions = D2D1_BITMAP_OPTIONS_CPU_READ | D2D1_BITMAP_OPTIONS_CANNOT_DRAW;
            const auto readProperties = properties(readOptions);
            check(context_->CreateBitmap(dimensions, nullptr, 0, &readProperties, readback_.GetAddressOf()),
                "Create Direct2D readback");
        }
        context_->SetTarget(target_.Get());
        context_->BeginDraw();
        context_->Clear(color(0, 0));
        try {
            draw(*this);
        } catch (...) {
            context_->EndDraw();
            context_->SetTarget(nullptr);
            throw;
        }
        const HRESULT result = context_->EndDraw();
        context_->SetTarget(nullptr);
        check(result, "Direct2D EndDraw");
        check(readback_->CopyFromBitmap(nullptr, target_.Get(), nullptr), "Copy Direct2D readback");
        BgraImage frame{width, height, std::vector<std::uint8_t>(pixelBytes(width, height))};
        D2D1_MAPPED_RECT mapped{};
        check(readback_->Map(D2D1_MAP_OPTIONS_READ, &mapped), "Map Direct2D readback");
        const auto pitch = static_cast<std::size_t>(width) * 4;
        for (std::size_t y = 0; y < dimensions.height; ++y) {
            std::memcpy(frame.pixels.data() + y * pitch, mapped.bits + y * mapped.pitch, pitch);
        }
        check(readback_->Unmap(), "Unmap Direct2D readback");
        return frame;
    }

    void rounded(D2D1_RECT_F bounds, float radius, D2D1_COLOR_F fill) {
        brush_->SetColor(fill);
        context_->FillRoundedRectangle(D2D1::RoundedRect(bounds, radius, radius), brush_.Get());
    }

    void outline(D2D1_RECT_F bounds, float radius, D2D1_COLOR_F stroke) {
        brush_->SetColor(stroke);
        context_->DrawRoundedRectangle(D2D1::RoundedRect(bounds, radius, radius), brush_.Get());
    }

    void text(const std::wstring& text, D2D1_RECT_F bounds, float size, D2D1_COLOR_F fill,
        bool centered = false, bool wrap = false) {
        if (text.empty() || bounds.right <= bounds.left || bounds.bottom <= bounds.top) return;
        auto& format = textFormat(size, centered, wrap);
        brush_->SetColor(fill);
        context_->SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
        context_->DrawText(text.data(), static_cast<UINT32>(text.size()), &format, bounds, brush_.Get(),
            D2D1_DRAW_TEXT_OPTIONS_CLIP);
    }

    ComPtr<ID2D1Bitmap1> upload(BgraImage image) {
        if (!image.valid()) return {};
        premultiply(image, false);
        ComPtr<ID2D1Bitmap1> bitmap;
        const auto props = properties(D2D1_BITMAP_OPTIONS_NONE);
        check(context_->CreateBitmap(D2D1::SizeU(static_cast<UINT32>(image.width), static_cast<UINT32>(image.height)),
            image.pixels.data(), static_cast<UINT32>(image.width) * 4, &props, bitmap.GetAddressOf()),
            "Upload BGRA bitmap");
        return bitmap;
    }

    void image(ID2D1Bitmap1* bitmap, D2D1_RECT_F destination) {
        if (bitmap) {
            context_->DrawBitmap(bitmap, &destination, 1.0f, D2D1_INTERPOLATION_MODE_LINEAR, nullptr, nullptr);
        }
    }

private:
    struct Format {
        float size;
        bool centered;
        bool wrap;
        ComPtr<IDWriteTextFormat> value;
    };

    IDWriteTextFormat& textFormat(float size, bool centered, bool wrap) {
        for (const auto& format : formats_) {
            if (format.size == size && format.centered == centered && format.wrap == wrap) {
                return *format.value.Get();
            }
        }
        ComPtr<IDWriteTextFormat> format;
        check(write_.CreateTextFormat(L"Segoe UI", nullptr, DWRITE_FONT_WEIGHT_NORMAL,
            DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_STRETCH_NORMAL, size, L"zh-CN", format.GetAddressOf()),
            "CreateTextFormat");
        check(format->SetTextAlignment(centered ? DWRITE_TEXT_ALIGNMENT_CENTER : DWRITE_TEXT_ALIGNMENT_LEADING),
            "SetTextAlignment");
        check(format->SetParagraphAlignment(wrap ? DWRITE_PARAGRAPH_ALIGNMENT_NEAR : DWRITE_PARAGRAPH_ALIGNMENT_CENTER),
            "SetParagraphAlignment");
        check(format->SetWordWrapping(wrap ? DWRITE_WORD_WRAPPING_WRAP : DWRITE_WORD_WRAPPING_NO_WRAP),
            "SetWordWrapping");
        if (formats_.size() == 16) formats_.erase(formats_.begin());
        formats_.push_back({size, centered, wrap, std::move(format)});
        return *formats_.back().value.Get();
    }

    static D2D1_BITMAP_PROPERTIES1 properties(D2D1_BITMAP_OPTIONS options) {
        return D2D1::BitmapProperties1(options, D2D1::PixelFormat(
            DXGI_FORMAT_B8G8R8A8_UNORM, D2D1_ALPHA_MODE_PREMULTIPLIED), 96, 96);
    }

    ComPtr<ID2D1DeviceContext> context_;
    IDWriteFactory& write_;
    ComPtr<ID2D1SolidColorBrush> brush_;
    ComPtr<ID2D1Bitmap1> target_, readback_;
    std::vector<Format> formats_;
};

class SurfaceWindow {
public:
    SurfaceWindow(std::shared_ptr<GraphicsDevice> graphics, DWORD extraStyle, HWND owner = nullptr)
        : graphics_(std::move(graphics)) {
        const HINSTANCE instance = GetModuleHandleW(nullptr);
        WNDCLASSEXW windowClass{};
        windowClass.cbSize = sizeof(windowClass);
        windowClass.style = CS_DBLCLKS;
        windowClass.lpfnWndProc = dispatch;
        windowClass.hInstance = instance;
        windowClass.hCursor = LoadCursorW(nullptr, MAKEINTRESOURCEW(32512));
        windowClass.lpszClassName = L"Suira.NativeMiniSurface";
        if (!RegisterClassExW(&windowClass) && GetLastError() != ERROR_CLASS_ALREADY_EXISTS) {
            checkWin32(FALSE, "RegisterClassExW");
        }
        hwnd_ = CreateWindowExW(WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | extraStyle,
            windowClass.lpszClassName, L"", WS_POPUP, 0, 0, 1, 1, owner, nullptr, instance, this);
        checkWin32(hwnd_ != nullptr, "CreateWindowExW");
        const BOOL disableTransitions = TRUE;
        DwmSetWindowAttribute(hwnd_, DWMWA_TRANSITIONS_FORCEDISABLED, &disableTransitions, sizeof(disableTransitions));
    }

    virtual ~SurfaceWindow() {
        if (hwnd_) DestroyWindow(hwnd_);
    }

    HWND hwnd() const noexcept { return hwnd_; }
    bool visible() const noexcept { return IsWindowVisible(hwnd_) != FALSE; }
    void hide() { ShowWindow(hwnd_, SW_HIDE); }

    Renderer& renderer() {
        if (!renderer_) renderer_ = std::make_unique<Renderer>(*graphics_);
        return *renderer_;
    }

    BgraImage renderToBgra() {
        auto frame = render();
        premultiply(frame, true);
        for (std::size_t i = 3; i < frame.pixels.size(); i += 4) {
            frame.pixels[i] = static_cast<std::uint8_t>((static_cast<unsigned>(frame.pixels[i]) *
                constantAlpha() + 127) / 255);
        }
        return frame;
    }

    void present() {
        auto frame = render();
        if (!buffer_ || bufferSize_.cx != frame.width || bufferSize_.cy != frame.height) {
            buffer_ = std::make_unique<LayeredBuffer>(frame.width, frame.height);
            bufferSize_ = {frame.width, frame.height};
        }
        buffer_->upload(frame);
        buffer_->present(hwnd_, position, bufferSize_, constantAlpha());
    }

    void refresh() {
        if (visible()) present();
    }

    void refreshOpacity() {
        if (visible() && buffer_) buffer_->present(hwnd_, position, bufferSize_, constantAlpha());
    }

    void show() {
        present();
        checkWin32(SetWindowPos(hwnd_, HWND_TOPMOST, 0, 0, 0, 0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW), "Show mini surface");
    }

    POINT position{};

protected:
    const std::shared_ptr<GraphicsDevice>& graphics() const noexcept { return graphics_; }
    virtual BgraImage render() { return {1, 1, std::vector<std::uint8_t>(4)}; }
    virtual BYTE constantAlpha() const { return 255; }
    virtual LRESULT message(UINT id, WPARAM wParam, LPARAM lParam) {
        return DefWindowProcW(hwnd_, id, wParam, lParam);
    }

private:
    static LRESULT CALLBACK dispatch(HWND hwnd, UINT id, WPARAM wParam, LPARAM lParam) noexcept {
        if (id == WM_NCCREATE) {
            const auto* create = reinterpret_cast<const CREATESTRUCTW*>(lParam);
            auto* self = static_cast<SurfaceWindow*>(create->lpCreateParams);
            self->hwnd_ = hwnd;
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(self));
            return DefWindowProcW(hwnd, id, wParam, lParam);
        }
        auto* self = reinterpret_cast<SurfaceWindow*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
        if (!self) return DefWindowProcW(hwnd, id, wParam, lParam);
        if (id == WM_NCDESTROY) {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            self->hwnd_ = nullptr;
            return DefWindowProcW(hwnd, id, wParam, lParam);
        }
        try {
            return self->message(id, wParam, lParam);
        } catch (const std::exception& error) {
            OutputDebugStringA(error.what());
        } catch (...) {
            OutputDebugStringA("Suira mini surface message failed");
        }
        return 0;
    }

    HWND hwnd_ = nullptr;
    std::shared_ptr<GraphicsDevice> graphics_;
    std::unique_ptr<Renderer> renderer_;
    std::unique_ptr<LayeredBuffer> buffer_;
    SIZE bufferSize_{};
};

RECT monitorWorkArea(HMONITOR monitor) {
    MONITORINFO info{};
    info.cbSize = sizeof(info);
    checkWin32(GetMonitorInfoW(monitor ? monitor : MonitorFromPoint({0, 0}, MONITOR_DEFAULTTOPRIMARY), &info),
        "GetMonitorInfoW");
    return info.rcWork;
}

std::wstring trimmed(std::wstring value) {
    const auto isSpace = [](wchar_t character) { return std::iswspace(character) != 0; };
    const auto first = std::find_if_not(value.begin(), value.end(), isSpace);
    const auto last = std::find_if_not(value.rbegin(), value.rend(), isSpace).base();
    return first < last ? std::wstring(first, last) : std::wstring{};
}

std::wstring pathKey(std::wstring path) {
    std::replace(path.begin(), path.end(), L'/', L'\\');
    const DWORD length = GetFullPathNameW(path.c_str(), 0, nullptr, nullptr);
    if (length > 0) {
        std::wstring canonical(length, L'\0');
        const DWORD written = GetFullPathNameW(path.c_str(), length, canonical.data(), nullptr);
        if (written > 0 && written < length) {
            canonical.resize(written);
            path = std::move(canonical);
        }
    }
    while (path.size() > 3 && path.back() == L'\\') path.pop_back();
    return path;
}

D2D1_RECT_F rect(RECT value) {
    return D2D1::RectF(static_cast<float>(value.left), static_cast<float>(value.top),
        static_cast<float>(value.right), static_cast<float>(value.bottom));
}

}  // namespace

bool BgraImage::valid() const noexcept {
    return width > 0 && height > 0 && pixels.size() == pixelBytes(width, height);
}

struct MiniSurfaceGraphics::Impl : GraphicsDevice {};
MiniSurfaceGraphics::MiniSurfaceGraphics() : impl_(std::make_shared<Impl>()) {}
MiniSurfaceGraphics::~MiniSurfaceGraphics() = default;

namespace {

// Windows skips a layered WS_EX_TRANSPARENT window during hit-testing.
// The owned pill stays interactive while the entire image passes input through.
class UnlockWindow final : public SurfaceWindow {
public:
    UnlockWindow(const std::shared_ptr<GraphicsDevice>& graphics, HWND owner, std::function<void()> unlock)
        : SurfaceWindow(graphics, WS_EX_NOACTIVATE, owner), unlock_(std::move(unlock)) {}

private:
    static bool hitPill(POINT point) {
        if (!contains({0, 0, 84, 26}, point)) return false;
        const LONG center = std::clamp(point.x, 13L, 71L);
        const LONG dx = point.x - center;
        const LONG dy = point.y - 13;
        return dx * dx + dy * dy < 13 * 13;
    }

    LRESULT message(UINT id, WPARAM wParam, LPARAM lParam) override {
        if (id == WM_MOUSEACTIVATE) return MA_NOACTIVATE;
        if (id == WM_NCHITTEST) {
            POINT point = mousePoint(lParam);
            ScreenToClient(hwnd(), &point);
            return hitPill(point) ? HTCLIENT : HTTRANSPARENT;
        }
        if (id == WM_LBUTTONUP && hitPill(mousePoint(lParam))) {
            unlock_();
            return 0;
        }
        return SurfaceWindow::message(id, wParam, lParam);
    }

    BgraImage render() override {
        return renderer().render({84, 26}, [](Renderer& painter) {
            const auto bounds = D2D1::RectF(0, 0, 84, 26);
            painter.rounded(bounds, 13, color(0x252833, .96f));
            painter.text(L"解除穿透", bounds, 12, color(0xffffff), true);
        });
    }

    std::function<void()> unlock_;
};

int scaledSize(int base, float scale) {
    return static_cast<int>(std::clamp(std::lround(static_cast<double>(base) * scale), 1L, 16384L));
}

int visibleDelta(const std::uint8_t* a, const std::uint8_t* b) {
    int delta = std::abs(a[3] - b[3]) * 255;
    for (int channel = 0; channel < 3; ++channel) {
        delta += std::abs(a[channel] * a[3] - b[channel] * b[3]);
    }
    return delta;
}

const std::uint8_t* pixelAt(const BgraImage& image, int x, int y) {
    return image.pixels.data() + (static_cast<std::size_t>(y) * image.width + x) * 4;
}

}  // namespace

struct NativePinWindow::Impl final : SurfaceWindow {
    explicit Impl(const std::shared_ptr<GraphicsDevice>& graphics) : SurfaceWindow(graphics, 0) {}

    BgraImage image;
    ComPtr<ID2D1Bitmap1> bitmap;
    std::wstring note;
    float zoom = 1;
    float opacity = 1;
    bool passthrough = false;
    bool collapsed = false;
    std::unique_ptr<UnlockWindow> unlock;
    bool dragging = false;
    bool moved = false;
    POINT dragStart{}, dragOrigin{};

    SIZE size() const {
        if (collapsed) return {120, 32};
        const bool hasImage = image.valid();
        return {scaledSize(hasImage ? image.width : 300, zoom),
            scaledSize(hasImage ? image.height : 200, zoom)};
    }

    RECT unlockBounds() const {
        const LONG right = (std::max)(84L, size().cx - 5);
        return {right - 84, 5, right, 31};
    }

    void updateUnlock() {
        if (!passthrough || !visible()) {
            if (unlock) unlock->hide();
            return;
        }
        const RECT bounds = unlockBounds();
        unlock->position = {position.x + bounds.left, position.y + bounds.top};
        unlock->show();
    }

    void setPassthrough(bool enabled) {
        if (passthrough == enabled || (enabled && collapsed)) return;
        if (enabled && !unlock) {
            unlock = std::make_unique<UnlockWindow>(graphics(), hwnd(), [this] { setPassthrough(false); });
        }
        const LONG_PTR style = GetWindowLongPtrW(hwnd(), GWL_EXSTYLE);
        SetLastError(ERROR_SUCCESS);
        const LONG_PTR previous = SetWindowLongPtrW(hwnd(), GWL_EXSTYLE,
            enabled ? (style | WS_EX_TRANSPARENT) : (style & ~static_cast<LONG_PTR>(WS_EX_TRANSPARENT)));
        if (!previous && GetLastError() != ERROR_SUCCESS) checkWin32(FALSE, "Set click-through window style");
        passthrough = enabled;
        if (enabled && GetCapture() == hwnd()) ReleaseCapture();
        updateUnlock();
    }

    void setCollapsed(bool value) {
        if (collapsed == value) return;
        if (value) setPassthrough(false);
        collapsed = value;
        refresh();
    }

    void setZoom(float value) {
        if (std::isnan(value)) return;
        const float clamped = std::clamp(value, .25f, 3.f);
        if (zoom == clamped) return;
        zoom = clamped;
        refresh();
        updateUnlock();
    }

    void setOpacity(float value) {
        if (std::isnan(value)) return;
        const float clamped = std::clamp(value, .25f, 1.f);
        if (opacity == clamped) return;
        opacity = clamped;
        refreshOpacity();
    }

    BYTE constantAlpha() const override { return static_cast<BYTE>(std::lround(opacity * 255)); }

    BgraImage render() override {
        const SIZE bounds = size();
        const float w = static_cast<float>(bounds.cx);
        const float h = static_cast<float>(bounds.cy);
        if (!collapsed && image.valid() && !bitmap) bitmap = renderer().upload(image);
        return renderer().render(bounds, [&](Renderer& painter) {
            const auto full = D2D1::RectF(0, 0, w, h);
            if (collapsed) {
                painter.rounded(full, 16, color(0x252833, .96f));
                painter.text(L"恢复钉图", full, 13, color(0xffffff), true);
            } else if (bitmap) {
                painter.image(bitmap.Get(), full);
            } else {
                painter.rounded(full, 10, color(0xfff6d8));
                const float margin = 14 * zoom;
                painter.text(note, D2D1::RectF(margin, margin, w - margin, h - margin),
                    15 * zoom, color(0x312a20), false, true);
            }
        });
    }

    LRESULT message(UINT id, WPARAM wParam, LPARAM lParam) override {
        switch (id) {
        case WM_NCHITTEST:
            if (passthrough) return HTTRANSPARENT;
            break;
        case WM_CLOSE:
            hide();
            updateUnlock();
            return 0;
        case WM_LBUTTONDBLCLK:
            if (!collapsed && !passthrough) setCollapsed(true);
            return 0;
        case WM_LBUTTONDOWN:
            if (passthrough) return 0;
            dragStart = mousePoint(lParam);
            ClientToScreen(hwnd(), &dragStart);
            dragOrigin = position;
            dragging = true;
            moved = false;
            SetCapture(hwnd());
            return 0;
        case WM_MOUSEMOVE:
            if (dragging) {
                POINT point = mousePoint(lParam);
                ClientToScreen(hwnd(), &point);
                const LONG dx = point.x - dragStart.x;
                const LONG dy = point.y - dragStart.y;
                if (moved || std::abs(dx) >= GetSystemMetrics(SM_CXDRAG) ||
                    std::abs(dy) >= GetSystemMetrics(SM_CYDRAG)) {
                    moved = true;
                    position = {dragOrigin.x + dx, dragOrigin.y + dy};
                    SetWindowPos(hwnd(), nullptr, position.x, position.y, 0, 0,
                        SWP_NOACTIVATE | SWP_NOSIZE | SWP_NOZORDER);
                }
            }
            return 0;
        case WM_LBUTTONUP:
            if (dragging) {
                const bool restore = !moved && collapsed && contains({0, 0, size().cx, size().cy}, mousePoint(lParam));
                ReleaseCapture();
                if (restore) setCollapsed(false);
            }
            return 0;
        case WM_CAPTURECHANGED:
            dragging = false;
            return 0;
        case WM_MOUSEWHEEL:
            if (!collapsed && !passthrough && GET_WHEEL_DELTA_WPARAM(wParam) != 0) {
                const float direction = GET_WHEEL_DELTA_WPARAM(wParam) > 0 ? 1.f : -1.f;
                if ((GET_KEYSTATE_WPARAM(wParam) & (MK_CONTROL | MK_SHIFT)) || GetKeyState(VK_MENU) < 0) {
                    setOpacity(std::round((opacity + direction * .05f) * 100) / 100);
                } else {
                    setZoom(std::round((zoom + direction * .1f) * 100) / 100);
                }
            }
            return 0;
        case WM_KEYDOWN:
            if (wParam == 'T' || wParam == VK_SPACE) {
                setPassthrough(!passthrough);
                return 0;
            }
            if (wParam == VK_ESCAPE) {
                hide();
                updateUnlock();
                return 0;
            }
            break;
        default:
            break;
        }
        return SurfaceWindow::message(id, wParam, lParam);
    }
};

NativePinWindow::NativePinWindow(const MiniSurfaceGraphics& graphics)
    : impl_(std::make_unique<Impl>(graphics.impl_)) {}
NativePinWindow::~NativePinWindow() = default;
HWND NativePinWindow::hwnd() const noexcept { return impl_->hwnd(); }
void NativePinWindow::show(int screenX, int screenY) {
    impl_->position = {screenX, screenY};
    impl_->show();
    impl_->updateUnlock();
}
void NativePinWindow::hide() {
    impl_->hide();
    impl_->updateUnlock();
}
void NativePinWindow::setImage(BgraImage image) {
    if (!image.valid()) throw std::invalid_argument("Invalid pin BGRA buffer");
    impl_->image = std::move(image);
    impl_->note.clear();
    impl_->bitmap.Reset();
    impl_->refresh();
    impl_->updateUnlock();
}
void NativePinWindow::setText(std::wstring text) {
    impl_->note = std::move(text);
    impl_->image = {};
    impl_->bitmap.Reset();
    impl_->refresh();
    impl_->updateUnlock();
}
void NativePinWindow::setZoom(float zoom) { impl_->setZoom(zoom); }
float NativePinWindow::zoom() const noexcept { return impl_->zoom; }
void NativePinWindow::setOpacity(float opacity) { impl_->setOpacity(opacity); }
float NativePinWindow::opacity() const noexcept { return impl_->opacity; }
void NativePinWindow::setPassthrough(bool enabled) { impl_->setPassthrough(enabled); }
bool NativePinWindow::passthrough() const noexcept { return impl_->passthrough; }
RECT NativePinWindow::unlockBounds() const noexcept { return impl_->unlockBounds(); }
void NativePinWindow::setCollapsed(bool collapsed) { impl_->setCollapsed(collapsed); }
bool NativePinWindow::collapsed() const noexcept { return impl_->collapsed; }
BgraImage NativePinWindow::renderToBgra() { return impl_->renderToBgra(); }

std::optional<EdgeDistances> NativePinWindow::measureFourWayEdges(int x, int y) const {
    const auto& image = impl_->image;
    if (!image.valid()) return std::nullopt;
    x = std::clamp(x, 0, image.width - 1);
    y = std::clamp(y, 0, image.height - 1);
    const auto* base = pixelAt(image, x, y);
    const auto scan = [&](int dx, int dy) {
        int px = x, py = y, distance = 0;
        const auto* previous = base;
        for (;;) {
            px += dx;
            py += dy;
            if (px < 0 || py < 0 || px >= image.width || py >= image.height) break;
            const auto* next = pixelAt(image, px, py);
            if (visibleDelta(next, base) > 48 * 255 || visibleDelta(next, previous) > 37 * 255) break;
            previous = next;
            ++distance;
        }
        return distance;
    };
    return EdgeDistances{scan(-1, 0), scan(1, 0), scan(0, -1), scan(0, 1)};
}

PointMeasurement NativePinWindow::measureTwoPoints(POINT p1, POINT p2) noexcept {
    const auto dx = static_cast<std::int64_t>(p2.x) - p1.x;
    const auto dy = static_cast<std::int64_t>(p2.y) - p1.y;
    return {dx, dy, std::round(std::hypot(static_cast<double>(dx), static_cast<double>(dy)) * 10) / 10};
}

std::optional<PixelDiff> NativePinWindow::computePixelDiff(const BgraImage& other, std::uint8_t tolerance) const {
    const auto& image = impl_->image;
    if (!image.valid() || !other.valid()) return std::nullopt;
    const int w = (std::max)(image.width, other.width);
    const int h = (std::max)(image.height, other.height);
    if (pixelBytes(w, h) / 4 > 16'000'000) return std::nullopt;
    PixelDiff result{0, 0, {w, h, std::vector<std::uint8_t>(pixelBytes(w, h))}};
    std::size_t total = 0;
    for (int y = 0; y < h; ++y) {
        for (int x = 0; x < w; ++x) {
            const bool inA = x < image.width && y < image.height;
            const bool inB = x < other.width && y < other.height;
            if (!inA && !inB) continue;
            ++total;
            auto* out = result.overlay.pixels.data() + (static_cast<std::size_t>(y) * w + x) * 4;
            if (!inA || !inB) {
                ++result.count;
                out[0] = 128; out[1] = 52; out[2] = 235; out[3] = 225;
                continue;
            }
            const auto* a = pixelAt(image, x, y);
            const int delta = visibleDelta(a, pixelAt(other, x, y));
            if (delta > tolerance * 3 * 255) {
                ++result.count;
                out[0] = 112; out[1] = 36;
                out[2] = static_cast<std::uint8_t>((std::min)(255, 165 + (delta + 510) / 1020));
                out[3] = 235;
            } else {
                const double luma = std::round(.299 * a[2] + .587 * a[1] + .114 * a[0]);
                const auto muted = static_cast<std::uint8_t>(std::round(luma * .55 + 48));
                out[0] = muted; out[1] = muted; out[2] = muted; out[3] = 245;
            }
        }
    }
    result.ratio = static_cast<double>(result.count) / static_cast<double>(total);
    return result;
}

namespace {

constexpr SIZE collapsedIsland{122, 28};
constexpr SIZE expandedIsland{364, 166};
constexpr UINT_PTR springTimer = 1;
constexpr UINT_PTR countdownTimer = 1;
constexpr std::size_t islandColumns = 2;
constexpr std::size_t visibleChips = 6;

constexpr auto glass = 0x20222b;
constexpr auto foreground = 0xf4f5f9;
constexpr auto secondary = 0xb8bdcd;
constexpr auto accent = 0x91aaff;

void paintGlass(Renderer& painter, float w, float h, float radius) {
    painter.rounded(D2D1::RectF(0, 0, w, h), radius, color(glass, .94f));
    painter.outline(D2D1::RectF(.5f, .5f, w - .5f, h - .5f), radius, color(0xffffff, .20f));
}

void startTimer(HWND hwnd, UINT_PTR id, UINT ms) {
    checkWin32(SetTimer(hwnd, id, ms, nullptr) != 0, "SetTimer");
}

class DroppedFiles {
public:
    explicit DroppedFiles(HDROP drop) : drop_(drop) {}
    ~DroppedFiles() { DragFinish(drop_); }

    std::vector<std::wstring> paths() const {
        const UINT count = DragQueryFileW(drop_, 0xffffffff, nullptr, 0);
        std::vector<std::wstring> result;
        for (UINT i = 0; i < count; ++i) {
            const UINT length = DragQueryFileW(drop_, i, nullptr, 0);
            if (!length) continue;
            std::wstring path(static_cast<std::size_t>(length) + 1, L'\0');
            const UINT copied = DragQueryFileW(drop_, i, path.data(), length + 1);
            if (!copied) continue;
            path.resize(copied);
            result.push_back(std::move(path));
        }
        return result;
    }

private:
    HDROP drop_;
};

}  // namespace

struct NativeIslandSurface::Impl final : SurfaceWindow {
    explicit Impl(const std::shared_ptr<GraphicsDevice>& graphics) : SurfaceWindow(graphics, WS_EX_NOACTIVATE) {
        DragAcceptFiles(hwnd(), TRUE);
    }

    std::vector<StagedItem> items;
    std::vector<std::wstring> pathKeys;
    std::function<void(const StagedItem&)> onItemClick;
    std::function<void()> onStagingChanged;
    std::uint64_t nextId = 1;
    std::size_t firstItem = 0;
    HMONITOR monitor = nullptr;
    bool expanded = false;
    bool animating = false;
    double width = collapsedIsland.cx;
    double height = collapsedIsland.cy;
    double widthVelocity = 0;
    double heightVelocity = 0;
    Clock::time_point lastFrame;

    SIZE size() const noexcept {
        return {std::lround(width), std::lround(height)};
    }

    void anchor() {
        const RECT work = monitorWorkArea(monitor);
        position = {work.left + (work.right - work.left - size().cx) / 2, work.top + 5};
    }

    void setExpanded(bool value) {
        if (expanded == value) return;
        expanded = value;
        if (!visible()) {
            finishMotion();
            return;
        }
        lastFrame = Clock::now();
        startTimer(hwnd(), springTimer, 16);
        animating = true;
    }

    void finishMotion() {
        KillTimer(hwnd(), springTimer);
        animating = false;
        const SIZE goal = expanded ? expandedIsland : collapsedIsland;
        width = goal.cx;
        height = goal.cy;
        widthVelocity = 0;
        heightVelocity = 0;
    }

    void tick() {
        const auto now = Clock::now();
        const double dt = std::clamp(std::chrono::duration<double>(now - lastFrame).count(), 0., .05);
        lastFrame = now;
        const SIZE goal = expanded ? expandedIsland : collapsedIsland;
        const auto spring = [dt](double& value, double& velocity, double target) {
            constexpr double rate = 21.0;
            const double offset = value - target;
            const double intermediate = velocity + rate * offset;
            const double decay = std::exp(-rate * dt);
            value = target + (offset + intermediate * dt) * decay;
            velocity = (velocity - rate * intermediate * dt) * decay;
        };
        spring(width, widthVelocity, goal.cx);
        spring(height, heightVelocity, goal.cy);
        if (std::abs(width - goal.cx) < .3 && std::abs(height - goal.cy) < .3 &&
            std::abs(widthVelocity) < 5 && std::abs(heightVelocity) < 5) finishMotion();
        anchor();
        refresh();
    }

    std::size_t lastPageStart() const {
        return items.size() <= visibleChips ? 0
            : ((items.size() - visibleChips + islandColumns - 1) / islandColumns) * islandColumns;
    }

    void changed() {
        firstItem = (std::min)(firstItem, lastPageStart());
        refresh();
        auto callback = onStagingChanged;
        if (callback) callback();
    }

    std::size_t addPaths(const std::vector<std::wstring>& paths) {
        std::size_t added = 0;
        for (const auto& path : paths) {
            if (items.size() == maxItems) break;
            if (path.empty() || path.find(L'\0') != std::wstring::npos) continue;
            auto key = pathKey(path);
            const bool duplicate = std::any_of(pathKeys.begin(), pathKeys.end(), [&](const auto& previous) {
                return CompareStringOrdinal(previous.c_str(), -1, key.c_str(), -1, TRUE) == CSTR_EQUAL;
            });
            if (duplicate) continue;
            append(StagedKind::path, path, std::move(key));
            ++added;
        }
        if (added) changed();
        return added;
    }

    void append(StagedKind kind, std::wstring value, std::wstring key) {
        items.push_back({nextId, kind, std::move(value)});
        try {
            pathKeys.push_back(std::move(key));
        } catch (...) {
            items.pop_back();
            throw;
        }
        ++nextId;
    }

    bool addText(std::wstring text) {
        text = trimmed(std::move(text));
        if (text.empty() || items.size() == maxItems ||
            std::any_of(items.begin(), items.end(), [&](const auto& item) {
                return item.kind == StagedKind::text && item.value == text;
            })) return false;
        append(StagedKind::text, std::move(text), {});
        changed();
        return true;
    }

    bool remove(std::uint64_t id) {
        const auto item = std::find_if(items.begin(), items.end(), [id](const auto& staged) { return staged.id == id; });
        if (item == items.end()) return false;
        pathKeys.erase(pathKeys.begin() + (item - items.begin()));
        items.erase(item);
        changed();
        return true;
    }

    void clear() {
        if (items.empty()) return;
        items.clear();
        pathKeys.clear();
        changed();
    }

    RECT chipBounds(std::size_t slot) const {
        const LONG chipWidth = (size().cx - 34) / 2;
        const LONG left = 13 + static_cast<LONG>(slot % islandColumns) * (chipWidth + 8);
        const LONG top = 43 + static_cast<LONG>(slot / islandColumns) * 38;
        return {left, top, left + chipWidth, top + 31};
    }

    RECT clearBounds() const {
        return {size().cx - 62, 7, size().cx - 12, 31};
    }

    BgraImage render() override {
        const SIZE dimensions = size();
        const float w = static_cast<float>(dimensions.cx);
        const float h = static_cast<float>(dimensions.cy);
        return renderer().render(dimensions, [&](Renderer& painter) {
            paintGlass(painter, w, h, 14);
            const bool showSheet = dimensions.cx >= 242 && dimensions.cy >= 76;
            const std::wstring title = items.empty() ? L"浮引岛" : L"浮引岛  ·  " + std::to_wstring(items.size());
            if (!showSheet) {
                painter.text(title, D2D1::RectF(4, 0, w - 4, h), 12, color(foreground), true);
                return;
            }
            painter.text(title, D2D1::RectF(15, 5, w - 75, 34), 14, color(foreground));
            if (items.empty()) {
                painter.text(L"拖入文件暂存", D2D1::RectF(14, 40, w - 14, h - 10), 13, color(secondary), true);
                return;
            }
            const auto clearRect = rect(clearBounds());
            painter.rounded(clearRect, 7, color(0xffffff, .08f));
            painter.text(L"清空", clearRect, 12, color(secondary), true);
            for (std::size_t slot = 0; slot < visibleChips && firstItem + slot < items.size(); ++slot) {
                const auto bounds = chipBounds(slot);
                if (bounds.bottom > dimensions.cy - 4) break;
                const auto& item = items[firstItem + slot];
                const auto b = rect(bounds);
                auto label = item.value;
                if (item.kind == StagedKind::path) {
                    const auto slash = label.find_last_of(L"\\/");
                    if (slash != std::wstring::npos && slash + 1 < label.size()) label.erase(0, slash + 1);
                }
                const auto newline = label.find_first_of(L"\r\n");
                if (newline != std::wstring::npos) label.resize(newline);
                painter.rounded(b, 7, color(0xffffff, .09f));
                painter.text(label, D2D1::RectF(b.left + 9, b.top, b.right - 26, b.bottom), 12, color(foreground));
                painter.text(L"×", D2D1::RectF(b.right - 25, b.top, b.right, b.bottom), 14, color(secondary), true);
            }
        });
    }

    LRESULT message(UINT id, WPARAM wParam, LPARAM lParam) override {
        switch (id) {
        case WM_MOUSEACTIVATE:
            return MA_NOACTIVATE;
        case WM_TIMER:
            if (wParam == springTimer && animating) tick();
            return 0;
        case WM_DROPFILES: {
            const DroppedFiles drop(reinterpret_cast<HDROP>(wParam));
            setExpanded(true);
            addPaths(drop.paths());
            return 0;
        }
        case WM_MOUSEWHEEL:
            if (expanded && lastPageStart() > 0) {
                if (GET_WHEEL_DELTA_WPARAM(wParam) < 0) {
                    firstItem = (std::min)(firstItem + islandColumns, lastPageStart());
                } else if (firstItem >= islandColumns) {
                    firstItem -= islandColumns;
                }
                refresh();
            }
            return 0;
        case WM_LBUTTONUP: {
            const POINT point = mousePoint(lParam);
            if (!expanded || point.y < 38) {
                if (expanded && !items.empty() && size().cx >= 242 && contains(clearBounds(), point)) clear();
                else setExpanded(!expanded);
                return 0;
            }
            for (std::size_t slot = 0; slot < visibleChips && firstItem + slot < items.size(); ++slot) {
                const RECT bounds = chipBounds(slot);
                if (bounds.bottom > size().cy - 4 || !contains(bounds, point)) continue;
                const StagedItem item = items[firstItem + slot];
                if (point.x >= bounds.right - 25) remove(item.id);
                else {
                    auto callback = onItemClick;
                    if (callback) callback(item);
                }
                break;
            }
            return 0;
        }
        case WM_CLOSE:
            hide();
            finishMotion();
            return 0;
        default:
            return SurfaceWindow::message(id, wParam, lParam);
        }
    }
};

NativeIslandSurface::NativeIslandSurface(const MiniSurfaceGraphics& graphics)
    : impl_(std::make_unique<Impl>(graphics.impl_)) {}
NativeIslandSurface::~NativeIslandSurface() = default;
HWND NativeIslandSurface::hwnd() const noexcept { return impl_->hwnd(); }
void NativeIslandSurface::show(HMONITOR monitor) {
    impl_->monitor = monitor;
    impl_->anchor();
    impl_->show();
}
void NativeIslandSurface::hide() {
    impl_->hide();
    impl_->finishMotion();
}
void NativeIslandSurface::setExpanded(bool expanded) { impl_->setExpanded(expanded); }
bool NativeIslandSurface::expanded() const noexcept { return impl_->expanded; }
SIZE NativeIslandSurface::layoutSize() const noexcept { return impl_->size(); }
bool NativeIslandSurface::animating() const noexcept { return impl_->animating; }
std::size_t NativeIslandSurface::addStagedPaths(const std::vector<std::wstring>& paths) { return impl_->addPaths(paths); }
bool NativeIslandSurface::addStagedText(std::wstring text) { return impl_->addText(std::move(text)); }
bool NativeIslandSurface::removeStagedItem(std::uint64_t id) { return impl_->remove(id); }
void NativeIslandSurface::clearStagedItems() { impl_->clear(); }
const std::vector<StagedItem>& NativeIslandSurface::stagedItems() const noexcept { return impl_->items; }
void NativeIslandSurface::setOnItemClick(std::function<void(const StagedItem&)> callback) {
    impl_->onItemClick = std::move(callback);
}
void NativeIslandSurface::setOnStagingChanged(std::function<void()> callback) {
    impl_->onStagingChanged = std::move(callback);
}
BgraImage NativeIslandSurface::renderToBgra() { return impl_->renderToBgra(); }

namespace {

constexpr LONG toastWidth = 352;
constexpr LONG buttonHeight = 31;
constexpr LONG buttonsPerRow = 3;
constexpr LONG previewWidth = 276;
constexpr LONG previewHeight = 216;

unsigned toastAccent(ToastType type) {
    switch (type) {
    case ToastType::success: return 0x80dab4;
    case ToastType::error: return 0xffa1ac;
    default: return accent;
    }
}

}  // namespace

struct NativeToastSurface::Impl final : SurfaceWindow {
    explicit Impl(const std::shared_ptr<GraphicsDevice>& graphics) : SurfaceWindow(graphics, WS_EX_NOACTIVATE) {}

    ToastSpec toast;
    std::optional<PreviewSpec> preview;
    ComPtr<ID2D1Bitmap1> thumbnail;
    std::function<void(const std::wstring&, const std::wstring&)> onAction;
    std::function<void()> onPreviewClick;
    std::uint32_t durationMs = 0;
    Clock::duration timeLeft{};
    Clock::time_point deadline{};
    bool active = false;
    bool hovered = false;

    Clock::duration remaining() const noexcept {
        if (!active) return {};
        if (hovered) return timeLeft;
        return (std::max)(Clock::duration::zero(), deadline - Clock::now());
    }

    std::uint32_t remainingMs() const noexcept {
        return static_cast<std::uint32_t>(std::chrono::ceil<std::chrono::milliseconds>(remaining()).count());
    }

    SIZE size() const noexcept {
        if (preview) return {previewWidth, previewHeight};
        const auto rows = static_cast<LONG>((toast.actions.size() + buttonsPerRow - 1) / buttonsPerRow);
        return {toastWidth, 85 + (rows ? 5 + rows * (buttonHeight + 6) : 0)};
    }

    std::optional<RECT> actionBounds(std::size_t index) const noexcept {
        if (preview || index >= toast.actions.size()) return std::nullopt;
        const auto row = index / buttonsPerRow;
        const auto column = static_cast<LONG>(index % buttonsPerRow);
        const auto columns = static_cast<LONG>((std::min)(toast.actions.size() - row * buttonsPerRow,
            static_cast<std::size_t>(buttonsPerRow)));
        const LONG width = (toastWidth - 30 - (columns - 1) * 6) / columns;
        const LONG left = 15 + column * (width + 6);
        const LONG top = 71 + static_cast<LONG>(row) * (buttonHeight + 6);
        return RECT{left, top, left + width, top + buttonHeight};
    }

    RECT closeBounds() const noexcept { return {size().cx - 34, 8, size().cx - 8, 34}; }

    RECT previewBounds() const noexcept { return {12, 36, previewWidth - 12, previewHeight - 28}; }

    void begin(std::uint32_t duration) {
        KillTimer(hwnd(), countdownTimer);
        const SIZE bounds = size();
        const RECT work = monitorWorkArea(MonitorFromWindow(GetForegroundWindow(), MONITOR_DEFAULTTOPRIMARY));
        position = {work.right - bounds.cx - 16, (std::max)(work.top, work.bottom - bounds.cy - 16)};
        durationMs = duration;
        timeLeft = std::chrono::milliseconds(duration);
        hovered = false;
        active = duration != 0;
        if (!active) {
            hide();
            return;
        }
        // The first frame shows a full bar even if the graphics device is cold.
        hovered = true;
        try {
            show();
            deadline = Clock::now() + timeLeft;
            hovered = false;
            POINT pointer{};
            if (GetCursorPos(&pointer) && WindowFromPoint(pointer) == hwnd()) {
                trackHover();
            }
            if (!hovered) startTimer(hwnd(), countdownTimer, 32);
        } catch (...) {
            dismiss();
            throw;
        }
    }

    void dismiss() {
        KillTimer(hwnd(), countdownTimer);
        active = false;
        hovered = false;
        hide();
    }

    void setHovered(bool value) {
        if (!active || hovered == value) return;
        if (value) {
            timeLeft = remaining();
            if (timeLeft <= Clock::duration::zero()) {
                dismiss();
                return;
            }
            KillTimer(hwnd(), countdownTimer);
        } else {
            deadline = Clock::now() + timeLeft;
            startTimer(hwnd(), countdownTimer, 32);
        }
        hovered = value;
        refresh();
    }

    void trackHover() {
        TRACKMOUSEEVENT tracking{sizeof(tracking), TME_LEAVE, hwnd(), 0};
        if (TrackMouseEvent(&tracking)) setHovered(true);
    }

    BgraImage render() override {
        const SIZE bounds = size();
        const float w = static_cast<float>(bounds.cx);
        const float h = static_cast<float>(bounds.cy);
        if (preview && !thumbnail) thumbnail = renderer().upload(preview->thumbnail);
        return renderer().render(bounds, [&](Renderer& painter) {
            paintGlass(painter, w, h, 13);
            const unsigned barColor = preview ? accent : toastAccent(toast.type);
            if (preview) {
                std::wstring title = preview->isLong ? L"长截图" : L"截图预览";
                if (preview->origW > 0 && preview->origH > 0) {
                    title += L" · " + std::to_wstring(preview->origW) + L"×" + std::to_wstring(preview->origH);
                }
                painter.text(title, D2D1::RectF(13, 5, w - 38, 33), 13, color(foreground));
                const auto box = rect(previewBounds());
                const float iw = static_cast<float>(preview->thumbnail.width);
                const float ih = static_cast<float>(preview->thumbnail.height);
                const float scale = (std::min)((box.right - box.left) / iw, (box.bottom - box.top) / ih);
                const float x = (box.left + box.right - iw * scale) / 2;
                const float y = (box.top + box.bottom - ih * scale) / 2;
                painter.image(thumbnail.Get(), D2D1::RectF(x, y, x + iw * scale, y + ih * scale));
            } else {
                painter.rounded(D2D1::RectF(15, 20, 23, 28), 4, color(barColor));
                painter.text(toast.title, D2D1::RectF(30, 9, w - 39, 39), 15, color(foreground));
                painter.text(toast.subtitle, D2D1::RectF(15, 40, w - 15, 65), 13, color(secondary));
                for (std::size_t i = 0; i < toast.actions.size(); ++i) {
                    const auto button = rect(*actionBounds(i));
                    painter.rounded(button, 7, color(barColor, .17f));
                    painter.text(toast.actions[i].label,
                        D2D1::RectF(button.left + 4, button.top, button.right - 4, button.bottom),
                        13, color(foreground), true);
                }
            }
            painter.text(L"×", rect(closeBounds()), 16, color(secondary), true);
            painter.rounded(D2D1::RectF(13, h - 12, w - 13, h - 9), 1.5f, color(0xffffff, .14f));
            const auto ratio = durationMs ? static_cast<float>(remainingMs()) / static_cast<float>(durationMs) : 0.f;
            if (ratio > 0) {
                painter.rounded(D2D1::RectF(13, h - 12, 13 + (w - 26) * ratio, h - 9), 1.5f, color(barColor));
            }
        });
    }

    void click(POINT point) {
        if (contains(closeBounds(), point)) {
            dismiss();
            return;
        }
        if (preview) {
            auto callback = onPreviewClick;
            if (callback && contains(previewBounds(), point)) callback();
            return;
        }
        for (std::size_t i = 0; i < toast.actions.size(); ++i) {
            if (!contains(*actionBounds(i), point)) continue;
            auto callback = onAction;
            if (callback) {
                const auto toastId = toast.id;
                const auto actionId = toast.actions[i].id;
                callback(toastId, actionId);
            }
            return;
        }
    }

    LRESULT message(UINT id, WPARAM wParam, LPARAM lParam) override {
        switch (id) {
        case WM_MOUSEACTIVATE: return MA_NOACTIVATE;
        case WM_MOUSEMOVE:
            if (!hovered) trackHover();
            return 0;
        case WM_MOUSELEAVE:
            setHovered(false);
            return 0;
        case WM_LBUTTONUP:
            if (active) click(mousePoint(lParam));
            return 0;
        case WM_CLOSE:
            dismiss();
            return 0;
        case WM_TIMER:
            if (wParam == countdownTimer && active && !hovered) {
                if (remaining() <= Clock::duration::zero()) dismiss();
                else refresh();
            }
            return 0;
        default:
            return SurfaceWindow::message(id, wParam, lParam);
        }
    }
};

NativeToastSurface::NativeToastSurface(const MiniSurfaceGraphics& graphics)
    : impl_(std::make_unique<Impl>(graphics.impl_)) {}
NativeToastSurface::~NativeToastSurface() = default;
HWND NativeToastSurface::hwnd() const noexcept { return impl_->hwnd(); }
void NativeToastSurface::showToast(ToastSpec spec) {
    impl_->preview.reset();
    impl_->thumbnail.Reset();
    impl_->toast = std::move(spec);
    impl_->begin(impl_->toast.durationMs);
}
void NativeToastSurface::showCapturePreview(PreviewSpec spec) {
    if (!spec.thumbnail.valid()) throw std::invalid_argument("Invalid capture preview BGRA buffer");
    impl_->toast = {};
    impl_->thumbnail.Reset();
    impl_->preview = std::move(spec);
    impl_->begin(impl_->preview->durationMs);
}
void NativeToastSurface::dismiss() { impl_->dismiss(); }
bool NativeToastSurface::visible() const noexcept { return impl_->visible(); }
void NativeToastSurface::setHovered(bool hovered) { impl_->setHovered(hovered); }
std::uint32_t NativeToastSurface::remainingMs() const noexcept { return impl_->remainingMs(); }
std::optional<RECT> NativeToastSurface::actionBounds(std::size_t index) const noexcept {
    return impl_->actionBounds(index);
}
void NativeToastSurface::setOnAction(std::function<void(const std::wstring&, const std::wstring&)> callback) {
    impl_->onAction = std::move(callback);
}
void NativeToastSurface::setOnPreviewClick(std::function<void()> callback) { impl_->onPreviewClick = std::move(callback); }
BgraImage NativeToastSurface::renderToBgra() { return impl_->renderToBgra(); }

}  // namespace suira::surfaces
