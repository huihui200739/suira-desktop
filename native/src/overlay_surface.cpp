#ifndef UNICODE
#define UNICODE
#endif
#include "suira_overlay.h"

#include <d2d1_1.h>
#include <d3d11.h>
#include <dwrite.h>
#include <dxgi1_2.h>
#include <wincodec.h>
#include <windowsx.h>
#include <wrl/client.h>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <exception>
#include <limits>
#include <stdexcept>
#include <unordered_map>
#include <utility>

namespace suira::overlay {
namespace {

using Microsoft::WRL::ComPtr;

constexpr float selectionDragThreshold = 4.0f;
constexpr float stepRadius = 14.0f;
constexpr Rgba accent{99, 200, 255, 255};
constexpr Rgba white{255, 255, 255, 255};
constexpr DXGI_FORMAT frameFormat = DXGI_FORMAT_B8G8R8A8_UNORM;

void check(HRESULT result, const char* operation) {
    if (FAILED(result)) {
        char code[12]{};
        std::snprintf(code, sizeof(code), "0x%08lX", static_cast<unsigned long>(result));
        throw std::runtime_error(std::string(operation) + " failed (" + code + ")");
    }
}

void checkWin32(BOOL result, const char* operation) {
    if (!result) {
        const DWORD error = GetLastError();
        check(HRESULT_FROM_WIN32(error ? error : ERROR_GEN_FAILURE), operation);
    }
}

float right(RectF r) { return r.x + r.w; }
float bottom(RectF r) { return r.y + r.h; }
bool contains(RectF r, PointF p) {
    return p.x >= r.x && p.x <= right(r) && p.y >= r.y && p.y <= bottom(r);
}
bool finite(PointF p) { return std::isfinite(p.x) && std::isfinite(p.y); }
PointF clampPoint(PointF p, RectF r) {
    return {std::clamp(p.x, r.x, right(r)), std::clamp(p.y, r.y, bottom(r))};
}
RectF box(PointF a, PointF b) {
    return {std::min(a.x, b.x), std::min(a.y, b.y), std::abs(a.x - b.x), std::abs(a.y - b.y)};
}
RectF inflate(RectF r, float margin) {
    return {r.x - margin, r.y - margin, r.w + margin * 2, r.h + margin * 2};
}
float distance(PointF a, PointF b) { return std::hypot(a.x - b.x, a.y - b.y); }

float distanceToSegment(PointF p, PointF a, PointF b) {
    const float dx = b.x - a.x, dy = b.y - a.y;
    const float squared = dx * dx + dy * dy;
    if (squared == 0) return distance(p, a);
    const float t = std::clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / squared, 0.0f, 1.0f);
    return distance(p, {a.x + t * dx, a.y + t * dy});
}

struct PixelRect {
    UINT x, y, width, height;
    bool operator==(const PixelRect&) const = default;
};

PixelRect pixels(RectF r) {
    const auto x = static_cast<UINT>(std::floor(r.x));
    const auto y = static_cast<UINT>(std::floor(r.y));
    return {x, y, static_cast<UINT>(std::ceil(right(r))) - x,
            static_cast<UINT>(std::ceil(bottom(r))) - y};
}

constexpr std::array resizeHandles{Handle::NW, Handle::NE, Handle::SE, Handle::SW,
                                   Handle::N, Handle::E, Handle::S, Handle::W};

PointF handleCenter(RectF r, Handle handle) {
    switch (handle) {
    case Handle::NW: return {r.x, r.y};
    case Handle::NE: return {right(r), r.y};
    case Handle::SE: return {right(r), bottom(r)};
    case Handle::SW: return {r.x, bottom(r)};
    case Handle::N: return {r.x + r.w / 2, r.y};
    case Handle::E: return {right(r), r.y + r.h / 2};
    case Handle::S: return {r.x + r.w / 2, bottom(r)};
    case Handle::W: return {r.x, r.y + r.h / 2};
    default: return {};
    }
}

D2D1_POINT_2F point(PointF p) { return {p.x, p.y}; }
D2D1_RECT_F rect(RectF r) { return {r.x, r.y, right(r), bottom(r)}; }
D2D1_ELLIPSE ellipse(RectF r) {
    return {{r.x + r.w / 2, r.y + r.h / 2}, r.w / 2, r.h / 2};
}
D2D1_COLOR_F color(Rgba c) {
    return {c.r / 255.0f, c.g / 255.0f, c.b / 255.0f, c.a / 255.0f};
}

struct DrawScope {
    ID2D1DeviceContext& context;
    bool active = true;
    explicit DrawScope(ID2D1DeviceContext& value) : context(value) { context.BeginDraw(); }
    ~DrawScope() { if (active) context.EndDraw(); }
    void finish() {
        active = false;
        check(context.EndDraw(), "Direct2D EndDraw");
    }
};

struct ClipScope {
    ID2D1DeviceContext& context;
    ClipScope(ID2D1DeviceContext& value, RectF bounds) : context(value) {
        context.PushAxisAlignedClip(rect(bounds), D2D1_ANTIALIAS_MODE_ALIASED);
    }
    ~ClipScope() { context.PopAxisAlignedClip(); }
};

struct Device {
    ComPtr<ID3D11Device> d3d;
    ComPtr<ID3D11DeviceContext> immediate;
    ComPtr<IDXGIDevice> dxgi;
    ComPtr<ID2D1Device> d2d;
    ComPtr<ID2D1DeviceContext> offscreen;

    Device() {
        ComPtr<ID2D1Factory1> factory;
        check(D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, factory.GetAddressOf()),
              "D2D1CreateFactory");
        HRESULT result = E_FAIL;
        for (auto driver : {D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP}) {
            result = D3D11CreateDevice(nullptr, driver, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                                       nullptr, 0, D3D11_SDK_VERSION, d3d.ReleaseAndGetAddressOf(),
                                       nullptr, immediate.ReleaseAndGetAddressOf());
            if (SUCCEEDED(result)) result = d3d.As(&dxgi);
            if (SUCCEEDED(result)) result = factory->CreateDevice(dxgi.Get(), d2d.ReleaseAndGetAddressOf());
            if (SUCCEEDED(result)) {
                result = d2d->CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE, offscreen.ReleaseAndGetAddressOf());
            }
            if (SUCCEEDED(result)) return;
        }
        check(result, "Direct3D/Direct2D device creation");
    }
};

ComPtr<ID2D1Bitmap1> targetBitmap(ID2D1DeviceContext& context, IDXGISurface& surface) {
    ComPtr<ID2D1Bitmap1> target;
    const auto properties = D2D1::BitmapProperties1(
        D2D1_BITMAP_OPTIONS_TARGET | D2D1_BITMAP_OPTIONS_CANNOT_DRAW,
        D2D1::PixelFormat(frameFormat, D2D1_ALPHA_MODE_IGNORE), 96, 96);
    check(context.CreateBitmapFromDxgiSurface(&surface, &properties, target.GetAddressOf()),
          "Direct2D target bitmap");
    return target;
}

struct ComApartment {
    HRESULT result = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    ComApartment() { if (result != RPC_E_CHANGED_MODE) check(result, "CoInitializeEx"); }
    ~ComApartment() { if (SUCCEEDED(result)) CoUninitialize(); }
};

std::vector<std::uint8_t> encodePng(UINT width, UINT height, const std::vector<std::uint8_t>& bgra) {
    ComApartment apartment;
    ComPtr<IWICImagingFactory> factory;
    check(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
                           IID_PPV_ARGS(factory.GetAddressOf())), "WIC factory");
    ComPtr<IStream> stream;
    check(CreateStreamOnHGlobal(nullptr, TRUE, stream.GetAddressOf()), "PNG memory stream");
    ComPtr<IWICBitmapEncoder> encoder;
    check(factory->CreateEncoder(GUID_ContainerFormatPng, nullptr, encoder.GetAddressOf()), "WIC PNG encoder");
    check(encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache), "WIC encoder initialization");
    ComPtr<IWICBitmapFrameEncode> frame;
    check(encoder->CreateNewFrame(frame.GetAddressOf(), nullptr), "WIC PNG frame");
    check(frame->Initialize(nullptr), "WIC frame initialization");
    check(frame->SetSize(width, height), "WIC frame dimensions");
    auto format = GUID_WICPixelFormat32bppBGRA;
    check(frame->SetPixelFormat(&format), "WIC PNG pixel format");
    if (format != GUID_WICPixelFormat32bppBGRA) throw std::runtime_error("WIC rejected BGRA PNG input");
    // WIC's write signature takes BYTE*, although the encoder only reads from this buffer.
    check(frame->WritePixels(height, width * 4, static_cast<UINT>(bgra.size()),
                             const_cast<BYTE*>(bgra.data())), "WIC write PNG pixels");
    check(frame->Commit(), "WIC frame commit");
    check(encoder->Commit(), "WIC PNG commit");
    STATSTG stat{};
    check(stream->Stat(&stat, STATFLAG_NONAME), "PNG stream size");
    if (stat.cbSize.HighPart) throw std::runtime_error("PNG exceeds stream read limit");
    std::vector<std::uint8_t> png(stat.cbSize.LowPart);
    check(stream->Seek({}, STREAM_SEEK_SET, nullptr), "PNG stream rewind");
    ULONG count = 0;
    check(stream->Read(png.data(), stat.cbSize.LowPart, &count), "PNG stream read");
    if (count != png.size()) throw std::runtime_error("Short PNG stream");
    return png;
}

bool freehand(Tool tool) { return tool == Tool::Pen || tool == Tool::Highlighter; }
bool redaction(Tool tool) { return tool == Tool::Mosaic || tool == Tool::Blur; }
float lineWidth(const Annotation& a) {
    return a.tool == Tool::Highlighter ? std::max(14.0f, a.strokeWidth * 3.5f) : a.strokeWidth;
}

bool hits(const Annotation& a, PointF p) {
    if (freehand(a.tool) || a.tool == Tool::Arrow) {
        const float radius = std::max(7.0f, lineWidth(a) / 2);
        if (a.points.size() == 1) return distance(p, a.points.front()) <= radius;
        for (size_t i = 1; i < a.points.size(); ++i) {
            if (distanceToSegment(p, a.points[i - 1], a.points[i]) <= radius) return true;
        }
        return a.tool == Tool::Arrow && distance(p, a.points.back()) <= std::max(radius, a.strokeWidth * 3);
    }
    if (a.tool == Tool::Steps) return distance(p, a.points.front()) <= stepRadius + 3;
    if (a.tool == Tool::Rect) {
        const float tolerance = std::max(7.0f, a.strokeWidth / 2);
        return contains(inflate(a.bounds, tolerance), p)
            && (a.bounds.w <= tolerance * 2 || a.bounds.h <= tolerance * 2
                || !contains(inflate(a.bounds, -tolerance), p));
    }
    if (a.tool == Tool::Ellipse) {
        const auto outline = ellipse(a.bounds);
        const float dx = p.x - outline.point.x, dy = p.y - outline.point.y;
        const float tolerance = std::max(7.0f, a.strokeWidth / 2);
        const bool outside = std::hypot(dx / (outline.radiusX + tolerance), dy / (outline.radiusY + tolerance)) > 1;
        const bool inside = outline.radiusX > tolerance && outline.radiusY > tolerance
            && std::hypot(dx / (outline.radiusX - tolerance), dy / (outline.radiusY - tolerance)) < 1;
        return !outside && !inside;
    }
    return contains(a.bounds, p);
}

std::vector<std::uint8_t> pixelate(const std::vector<std::uint8_t>& frame, UINT stride,
                                  PixelRect region, UINT block) {
    const auto rowBytes = static_cast<size_t>(region.width) * 4;
    std::vector<std::uint8_t> output(rowBytes * region.height);
    for (UINT by = 0; by < region.height; by += block) {
        for (UINT bx = 0; bx < region.width; bx += block) {
            const UINT endX = std::min(bx + block, region.width);
            const UINT endY = std::min(by + block, region.height);
            const UINT count = (endY - by) * (endX - bx);
            std::array<UINT, 3> sums{};
            for (UINT y = by; y < endY; ++y) {
                const auto* row = frame.data() + static_cast<size_t>(region.y + y) * stride + region.x * 4;
                for (UINT x = bx; x < endX; ++x) {
                    for (UINT c = 0; c < 3; ++c) sums[c] += row[x * 4 + c];
                }
            }
            std::array<std::uint8_t, 4> average{
                static_cast<std::uint8_t>((sums[0] + count / 2) / count),
                static_cast<std::uint8_t>((sums[1] + count / 2) / count),
                static_cast<std::uint8_t>((sums[2] + count / 2) / count), 255};
            for (UINT y = by; y < endY; ++y) {
                auto* row = output.data() + static_cast<size_t>(y) * rowBytes;
                for (UINT x = bx; x < endX; ++x) std::copy(average.begin(), average.end(), row + x * 4);
            }
        }
    }
    return output;
}

void blurLine(const std::uint8_t* input, std::uint8_t* output, int count, size_t step, int radius) {
    const auto offset = [=](int i) { return static_cast<size_t>(std::clamp(i, 0, count - 1)) * step; };
    std::array<int, 3> sums{};
    for (int i = -radius; i <= radius; ++i) {
        for (size_t c = 0; c < sums.size(); ++c) sums[c] += input[offset(i) + c];
    }
    for (int i = 0; i < count; ++i) {
        const size_t dst = static_cast<size_t>(i) * step;
        const size_t leaving = offset(i - radius), entering = offset(i + radius + 1);
        for (size_t c = 0; c < sums.size(); ++c) {
            output[dst + c] = static_cast<std::uint8_t>((sums[c] + radius) / (2 * radius + 1));
            sums[c] += input[entering + c] - input[leaving + c];
        }
        output[dst + 3] = 255;
    }
}

std::vector<std::uint8_t> blur(const std::vector<std::uint8_t>& frame, UINT stride,
                              PixelRect region, int radius) {
    const auto rowBytes = static_cast<size_t>(region.width) * 4;
    std::vector<std::uint8_t> horizontal(rowBytes * region.height);
    std::vector<std::uint8_t> output(horizontal.size());
    for (UINT y = 0; y < region.height; ++y) {
        const auto* row = frame.data() + static_cast<size_t>(region.y + y) * stride + region.x * 4;
        blurLine(row, horizontal.data() + y * rowBytes, static_cast<int>(region.width), 4, radius);
    }
    for (UINT x = 0; x < region.width; ++x) {
        blurLine(horizontal.data() + x * 4, output.data() + x * 4,
                 static_cast<int>(region.height), rowBytes, radius);
    }
    return output;
}

} // namespace

struct OverlayEngine::Impl {
    struct SelectionGesture {
        bool active = false;
        bool dragged = false;
        Handle handle = Handle::None;
        PointF start{};
        std::optional<RectF> original;
        std::optional<RectF> snap;
    } gesture;

    struct History {
        std::vector<Annotation> items;
        std::optional<std::uint64_t> selected;
    } history;

    struct PrivacyBitmap {
        PixelRect region{};
        int size = 0;
        Tool tool = Tool::Select;
        ComPtr<ID2D1Bitmap1> bitmap;
    };

    const int width;
    const int height;
    const UINT stride;
    const std::vector<std::uint8_t> bgra;
    std::vector<SnapWindow> windows;
    std::vector<size_t> snapStack;
    size_t snapDepth = 0;
    std::optional<RectF> selection;
    std::vector<History> undoStack;
    std::vector<History> redoStack;
    std::optional<Annotation> draft;
    std::uint64_t nextId = 1;

    std::unique_ptr<Device> device;
    ComPtr<IDWriteFactory> write;
    ComPtr<ID2D1Device> bitmapDevice;
    ComPtr<ID2D1Bitmap1> screenshot;
    ComPtr<ID2D1Factory> geometryFactory;
    ComPtr<ID2D1StrokeStyle> roundStroke;
    std::unordered_map<std::uint64_t, PrivacyBitmap> privacy;
    ComPtr<ID3D11Texture2D> rasterTexture;
    ComPtr<ID3D11Texture2D> rasterStaging;
    ComPtr<ID2D1Bitmap1> rasterTarget;
    UINT rasterWidth = 0, rasterHeight = 0;

    Impl(int w, int h, std::vector<std::uint8_t> frame, std::vector<SnapWindow> snaps)
        : width(w), height(h), stride(static_cast<UINT>(w) * 4), bgra(std::move(frame)),
          windows(std::move(snaps)) {
        for (auto& window : windows) {
            auto& r = window.bounds;
            if (!finite({r.x, r.y}) || !finite({right(r), bottom(r)}) || r.w < 0 || r.h < 0) {
                r = {};
                continue;
            }
            r = box(clampPoint({r.x, r.y}, screen()), clampPoint({right(r), bottom(r)}, screen()));
        }
        std::stable_sort(windows.begin(), windows.end(), [](const SnapWindow& a, const SnapWindow& b) {
            return a.bounds.w * a.bounds.h < b.bounds.w * b.bounds.h;
        });
    }

    RectF screen() const { return {0, 0, static_cast<float>(width), static_cast<float>(height)}; }

    Device& graphics() {
        if (!device) device = std::make_unique<Device>();
        return *device;
    }

    Rgba sample(int x, int y) const {
        const auto* pixel = bgra.data() + static_cast<size_t>(y) * stride + static_cast<size_t>(x) * 4;
        return {pixel[2], pixel[1], pixel[0], 255};
    }

    void recordEdit() {
        undoStack.push_back(history);
        redoStack.clear();
    }

    bool restore(std::vector<History>& from, std::vector<History>& into) {
        if (from.empty()) return false;
        into.push_back(std::move(history));
        history = std::move(from.back());
        from.pop_back();
        draft.reset();
        return true;
    }

    std::vector<std::uint8_t> rasterize(PixelRect region, bool decorations, bool includeDraft);
    void paint(ID2D1DeviceContext& context, bool decorations, bool includeDraft);
    void paintAnnotation(ID2D1DeviceContext& context, ID2D1SolidColorBrush& brush, const Annotation& a);
    void paintSpotlights(ID2D1DeviceContext& context, ID2D1SolidColorBrush& brush, bool includeDraft);
    void paintDecorations(ID2D1DeviceContext& context, ID2D1SolidColorBrush& brush);
    void paintMagnifier(ID2D1DeviceContext& context, const MagnifierSample& sample, PointF cursor);
    ID2D1Bitmap1* privacyBitmap(ID2D1DeviceContext& context, const Annotation& a, PixelRect bounds);
    ComPtr<IDWriteTextFormat> textFormat(float size, bool centered);
    void drawText(ID2D1DeviceContext& context, ID2D1SolidColorBrush& brush,
                  const std::wstring& text, RectF bounds, float size, bool centered = false);
};

OverlayEngine::OverlayEngine(int width, int height, std::vector<std::uint8_t> bgra,
                             std::vector<SnapWindow> windows) {
    if (width < 1 || height < 1 || width > D3D11_REQ_TEXTURE2D_U_OR_V_DIMENSION
        || height > D3D11_REQ_TEXTURE2D_U_OR_V_DIMENSION
        || bgra.size() != static_cast<size_t>(width) * static_cast<size_t>(height) * 4) {
        throw std::invalid_argument("Invalid frozen BGRA frame");
    }
    for (size_t alpha = 3; alpha < bgra.size(); alpha += 4) bgra[alpha] = 255;
    impl_ = std::make_unique<Impl>(width, height, std::move(bgra), std::move(windows));
}

OverlayEngine::~OverlayEngine() = default;
int OverlayEngine::width() const noexcept { return impl_->width; }
int OverlayEngine::height() const noexcept { return impl_->height; }
const std::optional<RectF>& OverlayEngine::selection() const noexcept { return impl_->selection; }

const SnapWindow* OverlayEngine::hover(PointF p) {
    auto& s = *impl_;
    if (s.selection || s.gesture.active || !finite(p) || !contains(s.screen(), p)) {
        clearHover();
        return nullptr;
    }
    std::vector<size_t> candidates;
    for (size_t i = 0; i < s.windows.size(); ++i) {
        const auto r = s.windows[i].bounds;
        if (r.w >= selectionDragThreshold && r.h >= selectionDragThreshold && contains(r, p)) candidates.push_back(i);
    }
    if (candidates != s.snapStack) {
        s.snapStack = std::move(candidates);
        s.snapDepth = 0;
    }
    return snapTarget();
}

const SnapWindow* OverlayEngine::snapTarget() const noexcept {
    const auto& s = *impl_;
    return s.snapStack.empty() ? nullptr : &s.windows[s.snapStack[s.snapDepth]];
}

bool OverlayEngine::cycleSnap(int direction) noexcept {
    auto& s = *impl_;
    const auto prior = s.snapDepth;
    if (direction < 0 && s.snapDepth > 0) --s.snapDepth;
    if (direction > 0 && s.snapDepth + 1 < s.snapStack.size()) ++s.snapDepth;
    return s.snapDepth != prior;
}

void OverlayEngine::clearHover() noexcept {
    impl_->snapStack.clear();
    impl_->snapDepth = 0;
}

Handle OverlayEngine::hitTestHandle(PointF p) const noexcept {
    if (!impl_->selection) return Handle::None;
    const auto r = *impl_->selection;
    auto nearest = Handle::None;
    float tolerance = 7;
    for (const auto handle : resizeHandles) {
        const auto d = distance(p, handleCenter(r, handle));
        if (d < tolerance) {
            nearest = handle;
            tolerance = d;
        }
    }
    if (nearest != Handle::None) return nearest;
    return contains(r, p) ? Handle::Move : Handle::None;
}

bool OverlayEngine::beginSelection(PointF p) {
    auto& s = *impl_;
    if (!finite(p) || s.gesture.active || s.draft) return false;
    const Handle handle = hitTestHandle(p);
    if (handle == Handle::None && !contains(s.screen(), p)) return false;
    hover(p);
    const auto* window = snapTarget();
    s.gesture = {true, false, handle, p, s.selection,
                 window ? std::optional(window->bounds) : std::nullopt};
    if (handle == Handle::None) s.selection.reset();
    clearHover();
    return true;
}

void OverlayEngine::updateSelection(PointF p) {
    auto& s = *impl_;
    auto& g = s.gesture;
    if (!g.active || !finite(p)) return;
    const float dx = p.x - g.start.x, dy = p.y - g.start.y;
    if (g.handle == Handle::None) {
        p = clampPoint(p, s.screen());
        g.dragged = g.dragged || distance(g.start, p) >= selectionDragThreshold;
        if (g.dragged) s.selection = box(g.start, p);
        return;
    }

    const auto r = *g.original;
    if (g.handle == Handle::Move) {
        s.selection = RectF{std::clamp(r.x + dx, 0.0f, right(s.screen()) - r.w),
                            std::clamp(r.y + dy, 0.0f, bottom(s.screen()) - r.h), r.w, r.h};
        return;
    }
    float left = r.x, top = r.y, edge = right(r), base = bottom(r);
    const auto h = g.handle;
    if (h == Handle::W || h == Handle::NW || h == Handle::SW) left = std::clamp(left + dx, 0.0f, edge - 2);
    if (h == Handle::E || h == Handle::NE || h == Handle::SE) edge = std::clamp(edge + dx, left + 2, right(s.screen()));
    if (h == Handle::N || h == Handle::NE || h == Handle::NW) top = std::clamp(top + dy, 0.0f, base - 2);
    if (h == Handle::S || h == Handle::SE || h == Handle::SW) base = std::clamp(base + dy, top + 2, bottom(s.screen()));
    s.selection = RectF{left, top, edge - left, base - top};
}

bool OverlayEngine::endSelection(PointF p) {
    auto& s = *impl_;
    if (!s.gesture.active) return false;
    updateSelection(p);
    if (s.gesture.handle == Handle::None) {
        if (!s.gesture.dragged) s.selection = s.gesture.snap;
        if (s.selection && (s.selection->w < selectionDragThreshold || s.selection->h < selectionDragThreshold)) {
            s.selection.reset();
        }
        s.history = {};
        s.undoStack.clear();
        s.redoStack.clear();
    }
    s.gesture = {};
    return s.selection.has_value();
}

void OverlayEngine::cancelSelection() noexcept {
    auto& s = *impl_;
    if (!s.gesture.active) return;
    s.selection = s.gesture.original;
    s.gesture = {};
}

MagnifierSample OverlayEngine::sampleMagnifier(PointF p) const {
    const auto& s = *impl_;
    p = finite(p) ? clampPoint(p, s.screen()) : PointF{};
    const auto x = std::min(static_cast<int>(std::lround(p.x)), s.width - 1);
    const auto y = std::min(static_cast<int>(std::lround(p.y)), s.height - 1);
    const auto c = s.sample(x, y);
    char hex[8]{};
    std::snprintf(hex, sizeof(hex), "#%02X%02X%02X", static_cast<unsigned>(c.r),
                  static_cast<unsigned>(c.g), static_cast<unsigned>(c.b));
    MagnifierSample result{x, y, c, hex, {}};
    constexpr int half = MagnifierSample::side / 2;
    size_t index = 0;
    for (int dy = -half; dy <= half; ++dy) {
        for (int dx = -half; dx <= half; ++dx) {
            result.swatches[index++] = s.sample(std::clamp(x + dx, 0, s.width - 1),
                                                std::clamp(y + dy, 0, s.height - 1));
        }
    }
    return result;
}

const std::vector<Annotation>& OverlayEngine::annotations() const noexcept { return impl_->history.items; }
std::optional<std::uint64_t> OverlayEngine::selectedAnnotation() const noexcept { return impl_->history.selected; }

bool OverlayEngine::selectAnnotation(std::uint64_t id) noexcept {
    auto& h = impl_->history;
    if (std::none_of(h.items.begin(), h.items.end(), [id](const Annotation& item) { return id == item.id; })) {
        h.selected.reset();
        return false;
    }
    h.selected = id;
    return true;
}

bool OverlayEngine::selectAnnotationAt(PointF p) noexcept {
    auto& s = *impl_;
    s.history.selected.reset();
    if (!s.selection || !contains(*s.selection, p)) return false;
    for (auto it = s.history.items.rbegin(); it != s.history.items.rend(); ++it) {
        if (hits(*it, p)) {
            s.history.selected = it->id;
            return true;
        }
    }
    return false;
}

void OverlayEngine::deselectAnnotation() noexcept { impl_->history.selected.reset(); }

bool OverlayEngine::beginAnnotation(Tool tool, PointF p, Rgba colorValue, float strokeWidth,
                                    int mosaicBlockSize, SpotlightShape spotlightShape) {
    auto& s = *impl_;
    if (tool == Tool::Select || !s.selection || s.gesture.active || s.draft
        || !contains(*s.selection, p) || !std::isfinite(strokeWidth) || strokeWidth <= 0) return false;
    Annotation a;
    a.id = s.nextId++;
    a.tool = tool;
    a.color = colorValue;
    a.strokeWidth = std::min(strokeWidth, 128.0f);
    a.mosaicBlockSize = std::clamp(mosaicBlockSize, 2, 256);
    a.spotlightShape = spotlightShape;
    a.points.push_back(p);
    a.bounds = {p.x, p.y, 0, 0};
    if (tool == Tool::Arrow) a.points.push_back(p);
    if (tool == Tool::Steps) {
        for (const auto& item : s.history.items) a.stepNumber = std::max(a.stepNumber, item.stepNumber);
        ++a.stepNumber;
        a.bounds = inflate(a.bounds, stepRadius);
    }
    if (tool == Tool::Text) {
        a.bounds.w = std::min(260.0f, right(*s.selection) - p.x);
        a.bounds.h = bottom(*s.selection) - p.y;
    }
    s.draft = std::move(a);
    return true;
}

void OverlayEngine::updateAnnotation(PointF p) {
    auto& s = *impl_;
    if (!s.draft || !finite(p)) return;
    auto& a = *s.draft;
    p = clampPoint(p, *s.selection);
    if (a.tool == Tool::Text || a.tool == Tool::Steps) return;
    if (freehand(a.tool)) {
        if (p == a.points.back()) return;
        a.points.push_back(p);
        a.bounds = box({std::min(p.x, a.bounds.x), std::min(p.y, a.bounds.y)},
                       {std::max(p.x, right(a.bounds)), std::max(p.y, bottom(a.bounds))});
    } else {
        a.bounds = box(a.points.front(), p);
        if (a.tool == Tool::Arrow) a.points.back() = p;
    }
}

void OverlayEngine::setAnnotationText(std::wstring text) {
    auto& a = impl_->draft;
    if (a && a->tool == Tool::Text) a->text = std::move(text);
}

bool OverlayEngine::commitAnnotation() {
    auto& s = *impl_;
    if (!s.draft) return false;
    auto a = std::move(*s.draft);
    s.draft.reset();
    if (a.tool == Tool::Text) {
        const auto first = a.text.find_first_not_of(L" \t\r\n");
        if (first == std::wstring::npos || a.bounds.w < 1 || a.bounds.h < 1) return false;
        a.text = a.text.substr(first, a.text.find_last_not_of(L" \t\r\n") - first + 1);
        auto format = s.textFormat(std::max(14.0f, a.strokeWidth * 4), false);
        ComPtr<IDWriteTextLayout> layout;
        check(s.write->CreateTextLayout(a.text.data(), static_cast<UINT32>(a.text.size()), format.Get(),
                                        a.bounds.w, a.bounds.h, layout.GetAddressOf()), "DirectWrite text layout");
        DWRITE_TEXT_METRICS metrics{};
        check(layout->GetMetrics(&metrics), "DirectWrite text metrics");
        const float linesWidth = std::ceil(metrics.widthIncludingTrailingWhitespace) + 1;
        a.bounds.w = std::min(a.bounds.w, std::max(1.0f, linesWidth));
        a.bounds.h = std::min(a.bounds.h, std::ceil(metrics.height) + 1);
    } else if (a.tool == Tool::Arrow) {
        if (distance(a.points.front(), a.points.back()) <= 4) return false;
    } else if (!freehand(a.tool) && a.tool != Tool::Steps) {
        const float minSize = redaction(a.tool) ? 4.0f : 2.0f;
        if (a.bounds.w <= minSize || a.bounds.h <= minSize) return false;
    }
    s.history.items.reserve(s.history.items.size() + 1);
    s.recordEdit();
    s.history.items.push_back(std::move(a));
    s.history.selected = freehand(s.history.items.back().tool)
        ? std::nullopt : std::optional(s.history.items.back().id);
    return true;
}

void OverlayEngine::cancelAnnotation() noexcept { impl_->draft.reset(); }
bool OverlayEngine::undo() { return impl_->restore(impl_->undoStack, impl_->redoStack); }
bool OverlayEngine::redo() { return impl_->restore(impl_->redoStack, impl_->undoStack); }

bool OverlayEngine::deleteSelected() {
    auto& s = *impl_;
    if (!s.history.selected) return false;
    const auto position = std::find_if(s.history.items.begin(), s.history.items.end(), [&](const Annotation& a) {
        return a.id == *s.history.selected;
    });
    if (position == s.history.items.end()) return false;
    s.recordEdit();
    s.history.items.erase(position);
    s.history.selected.reset();
    return true;
}

bool OverlayEngine::clearAnnotations() {
    auto& s = *impl_;
    if (s.history.items.empty()) return false;
    s.recordEdit();
    s.history = {};
    return true;
}

ComPtr<IDWriteTextFormat> OverlayEngine::Impl::textFormat(float size, bool centered) {
    if (!write) {
        check(DWriteCreateFactory(DWRITE_FACTORY_TYPE_ISOLATED, __uuidof(IDWriteFactory),
                                  reinterpret_cast<IUnknown**>(write.GetAddressOf())), "DirectWrite factory");
    }
    ComPtr<IDWriteTextFormat> format;
    check(write->CreateTextFormat(centered ? L"Segoe UI" : L"Microsoft YaHei UI", nullptr,
                                  DWRITE_FONT_WEIGHT_SEMI_BOLD, DWRITE_FONT_STYLE_NORMAL,
                                  DWRITE_FONT_STRETCH_NORMAL, size, L"", format.GetAddressOf()),
          "DirectWrite text format");
    if (centered) {
        check(format->SetTextAlignment(DWRITE_TEXT_ALIGNMENT_CENTER), "DirectWrite text alignment");
        check(format->SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER), "DirectWrite paragraph alignment");
        check(format->SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP), "DirectWrite word wrapping");
    } else {
        check(format->SetLineSpacing(DWRITE_LINE_SPACING_METHOD_UNIFORM, size * 1.35f, size),
              "DirectWrite line spacing");
    }
    return format;
}

void OverlayEngine::Impl::drawText(ID2D1DeviceContext& context, ID2D1SolidColorBrush& brush,
                                   const std::wstring& text, RectF bounds, float size, bool centered) {
    if (text.empty() || bounds.w <= 0 || bounds.h <= 0) return;
    const auto format = textFormat(size, centered);
    context.DrawText(text.data(), static_cast<UINT32>(text.size()), format.Get(), rect(bounds), &brush);
}

ID2D1Bitmap1* OverlayEngine::Impl::privacyBitmap(ID2D1DeviceContext& context, const Annotation& a, PixelRect bounds) {
    const int size = a.tool == Tool::Mosaic ? a.mosaicBlockSize
        : std::clamp(static_cast<int>(std::lround(a.strokeWidth * 2)), 3, 32);
    auto& cached = privacy[a.id];
    if (!cached.bitmap || cached.region != bounds || cached.size != size || cached.tool != a.tool) {
        const auto filtered = a.tool == Tool::Mosaic
            ? pixelate(bgra, stride, bounds, static_cast<UINT>(size))
            : blur(bgra, stride, bounds, size);
        const auto props = D2D1::BitmapProperties1(D2D1_BITMAP_OPTIONS_NONE,
                                                   D2D1::PixelFormat(frameFormat, D2D1_ALPHA_MODE_IGNORE), 96, 96);
        check(context.CreateBitmap({bounds.width, bounds.height}, filtered.data(), bounds.width * 4,
                                   props, cached.bitmap.ReleaseAndGetAddressOf()), "Direct2D redaction bitmap");
        cached.region = bounds;
        cached.size = size;
        cached.tool = a.tool;
    }
    return cached.bitmap.Get();
}

void OverlayEngine::Impl::paintAnnotation(ID2D1DeviceContext& context, ID2D1SolidColorBrush& brush,
                                          const Annotation& a) {
    brush.SetColor(color(a.color));
    const auto bounds = rect(a.bounds);
    switch (a.tool) {
    case Tool::Pen:
    case Tool::Highlighter: {
        if (a.tool == Tool::Highlighter) brush.SetOpacity(0.36f);
        const float widthValue = lineWidth(a);
        if (a.points.size() == 1) {
            context.FillEllipse({point(a.points.front()), widthValue / 2, widthValue / 2}, &brush);
        } else {
            ComPtr<ID2D1PathGeometry> path;
            ComPtr<ID2D1GeometrySink> sink;
            check(geometryFactory->CreatePathGeometry(path.GetAddressOf()), "Direct2D stroke path");
            check(path->Open(sink.GetAddressOf()), "Direct2D stroke sink");
            sink->BeginFigure(point(a.points.front()), D2D1_FIGURE_BEGIN_HOLLOW);
            for (size_t i = 1; i + 1 < a.points.size(); ++i) {
                const auto p = a.points[i], next = a.points[i + 1];
                sink->AddQuadraticBezier({point(p), {(p.x + next.x) / 2, (p.y + next.y) / 2}});
            }
            sink->AddLine(point(a.points.back()));
            sink->EndFigure(D2D1_FIGURE_END_OPEN);
            check(sink->Close(), "Direct2D stroke geometry");
            context.DrawGeometry(path.Get(), &brush, widthValue, roundStroke.Get());
        }
        brush.SetOpacity(1);
        break;
    }
    case Tool::Rect:
        context.DrawRectangle(bounds, &brush, a.strokeWidth, roundStroke.Get());
        break;
    case Tool::Ellipse:
        if (a.bounds.w > 0 && a.bounds.h > 0) context.DrawEllipse(ellipse(a.bounds), &brush, a.strokeWidth);
        break;
    case Tool::Arrow: {
        const auto start = a.points.front(), tip = a.points.back();
        const float length = distance(start, tip);
        if (length == 0) break;
        const float dx = (tip.x - start.x) / length, dy = (tip.y - start.y) / length;
        const float head = std::min(length, std::max(12.0f, a.strokeWidth * 4));
        const PointF base{tip.x - dx * head * 0.8660254f, tip.y - dy * head * 0.8660254f};
        const float half = head / 2;
        context.DrawLine(point(start), point(base), &brush, a.strokeWidth, roundStroke.Get());
        ComPtr<ID2D1PathGeometry> path;
        ComPtr<ID2D1GeometrySink> sink;
        check(geometryFactory->CreatePathGeometry(path.GetAddressOf()), "Direct2D arrowhead path");
        check(path->Open(sink.GetAddressOf()), "Direct2D arrowhead sink");
        sink->BeginFigure(point(tip), D2D1_FIGURE_BEGIN_FILLED);
        sink->AddLine({base.x - dy * half, base.y + dx * half});
        sink->AddLine({base.x + dy * half, base.y - dx * half});
        sink->EndFigure(D2D1_FIGURE_END_CLOSED);
        check(sink->Close(), "Direct2D arrowhead geometry");
        context.FillGeometry(path.Get(), &brush);
        break;
    }
    case Tool::Mosaic:
    case Tool::Blur: {
        if (a.bounds.w <= 4 || a.bounds.h <= 4) break;
        const auto region = pixels(a.bounds);
        auto* bitmap = privacyBitmap(context, a, region);
        const auto target = D2D1::RectF(static_cast<float>(region.x), static_cast<float>(region.y),
                                       static_cast<float>(region.x + region.width),
                                       static_cast<float>(region.y + region.height));
        context.DrawBitmap(bitmap, target, 1, D2D1_BITMAP_INTERPOLATION_MODE_NEAREST_NEIGHBOR);
        break;
    }
    case Tool::Steps:
        context.FillEllipse({point(a.points.front()), stepRadius, stepRadius}, &brush);
        brush.SetColor(color(white));
        drawText(context, brush, std::to_wstring(a.stepNumber), a.bounds, 14, true);
        break;
    case Tool::Text:
        drawText(context, brush, a.text, a.bounds, std::max(14.0f, a.strokeWidth * 4));
        break;
    default:
        break;
    }
}

void OverlayEngine::Impl::paintSpotlights(ID2D1DeviceContext& context, ID2D1SolidColorBrush& brush,
                                          bool includeDraft) {
    ComPtr<ID2D1Geometry> mask;
    const auto subtract = [&](const Annotation& a) {
        if (a.tool != Tool::Spotlight || a.bounds.w <= 2 || a.bounds.h <= 2) return;
        if (!mask) {
            ComPtr<ID2D1RectangleGeometry> base;
            check(geometryFactory->CreateRectangleGeometry(rect(*selection), base.GetAddressOf()), "Direct2D spotlight base");
            mask = std::move(base);
        }
        ComPtr<ID2D1Geometry> hole;
        if (a.spotlightShape == SpotlightShape::Ellipse) {
            ComPtr<ID2D1EllipseGeometry> shape;
            check(geometryFactory->CreateEllipseGeometry(ellipse(a.bounds), shape.GetAddressOf()), "Direct2D spotlight ellipse");
            hole = std::move(shape);
        } else {
            ComPtr<ID2D1RoundedRectangleGeometry> shape;
            const float radius = std::min({8.0f, a.bounds.w / 2, a.bounds.h / 2});
            check(geometryFactory->CreateRoundedRectangleGeometry({rect(a.bounds), radius, radius}, shape.GetAddressOf()),
                  "Direct2D spotlight rectangle");
            hole = std::move(shape);
        }
        ComPtr<ID2D1PathGeometry> path;
        ComPtr<ID2D1GeometrySink> sink;
        check(geometryFactory->CreatePathGeometry(path.GetAddressOf()), "Direct2D spotlight path");
        check(path->Open(sink.GetAddressOf()), "Direct2D spotlight sink");
        check(mask->CombineWithGeometry(hole.Get(), D2D1_COMBINE_MODE_EXCLUDE, nullptr, sink.Get()),
              "Direct2D spotlight exclusion");
        check(sink->Close(), "Direct2D spotlight geometry");
        mask = std::move(path);
    };
    for (const auto& a : history.items) subtract(a);
    if (includeDraft && draft) subtract(*draft);
    if (mask) {
        brush.SetColor(color({0, 0, 0, 145}));
        context.FillGeometry(mask.Get(), &brush);
    }
}

void OverlayEngine::Impl::paintDecorations(ID2D1DeviceContext& context, ID2D1SolidColorBrush& brush) {
    const auto* snapped = snapStack.empty() ? nullptr : &windows[snapStack[snapDepth]];
    const auto visible = selection ? selection : snapped ? std::optional(snapped->bounds) : std::nullopt;
    if (!visible || visible->w <= 0 || visible->h <= 0) {
        brush.SetColor(color({0, 0, 0, 60}));
        context.FillRectangle(rect(screen()), &brush);
        return;
    }

    const auto s = *visible;
    const auto full = screen();
    brush.SetColor(color({0, 0, 0, 128}));
    context.FillRectangle({0, 0, full.w, s.y}, &brush);
    context.FillRectangle({0, bottom(s), full.w, full.h}, &brush);
    context.FillRectangle({0, s.y, s.x, bottom(s)}, &brush);
    context.FillRectangle({right(s), s.y, full.w, bottom(s)}, &brush);
    brush.SetColor(color(accent));
    context.DrawRectangle(rect(s), &brush, 1.5f);
    if (snapped && !snapped->title.empty()) {
        const RectF badge{s.x + 3, std::max(0.0f, s.y - 24), std::max(0.0f, std::min(260.0f, full.w - s.x - 3)), 22};
        brush.SetColor(color({22, 27, 36, 240}));
        context.FillRectangle(rect(badge), &brush);
        const ClipScope clip(context, badge);
        brush.SetColor(color(white));
        drawText(context, brush, snapped->title, {badge.x + 5, badge.y + 2, badge.w - 10, badge.h}, 13);
    }
    if (selection && !gesture.active) {
        for (const auto h : resizeHandles) {
            const auto p = handleCenter(s, h);
            const D2D1_ELLIPSE dot{point(p), 3.5f, 3.5f};
            brush.SetColor(color(white));
            context.FillEllipse(dot, &brush);
            brush.SetColor(color(accent));
            context.DrawEllipse(dot, &brush, 1.25f);
        }
        if (history.selected && !draft) {
            const auto a = std::find_if(history.items.begin(), history.items.end(), [&](const Annotation& item) {
                return item.id == *history.selected;
            });
            if (a != history.items.end()) {
                const ClipScope clip(context, s);
                context.DrawRectangle(rect(inflate(a->bounds, 4)), &brush, 1.25f);
            }
        }
    }
}

void OverlayEngine::Impl::paint(ID2D1DeviceContext& context, bool decorations, bool includeDraft) {
    ComPtr<ID2D1Device> currentDevice;
    context.GetDevice(currentDevice.GetAddressOf());
    if (currentDevice.Get() != bitmapDevice.Get()) {
        screenshot.Reset();
        privacy.clear();
        bitmapDevice = std::move(currentDevice);
    }
    ComPtr<ID2D1Factory> factory;
    context.GetFactory(factory.GetAddressOf());
    if (factory.Get() != geometryFactory.Get()) {
        roundStroke.Reset();
        geometryFactory = std::move(factory);
    }
    if (!roundStroke) {
        const auto style = D2D1::StrokeStyleProperties(D2D1_CAP_STYLE_ROUND, D2D1_CAP_STYLE_ROUND,
                                                       D2D1_CAP_STYLE_ROUND, D2D1_LINE_JOIN_ROUND);
        check(geometryFactory->CreateStrokeStyle(style, nullptr, 0, roundStroke.GetAddressOf()), "Direct2D stroke style");
    }
    if (!screenshot) {
        const auto props = D2D1::BitmapProperties1(D2D1_BITMAP_OPTIONS_NONE,
                                                   D2D1::PixelFormat(frameFormat, D2D1_ALPHA_MODE_IGNORE), 96, 96);
        check(context.CreateBitmap({static_cast<UINT>(width), static_cast<UINT>(height)}, bgra.data(),
                                   stride, props, screenshot.GetAddressOf()), "Direct2D frozen screen bitmap");
    }
    context.DrawBitmap(screenshot.Get(), rect(screen()), 1, D2D1_BITMAP_INTERPOLATION_MODE_NEAREST_NEIGHBOR);
    ComPtr<ID2D1SolidColorBrush> brush;
    check(context.CreateSolidColorBrush(color(white), brush.GetAddressOf()), "Direct2D overlay brush");
    if (selection && selection->w > 0 && selection->h > 0 && (!gesture.active || gesture.handle != Handle::None)) {
        const ClipScope clip(context, *selection);
        paintSpotlights(context, *brush.Get(), includeDraft);
        for (const auto& a : history.items) paintAnnotation(context, *brush.Get(), a);
        if (includeDraft && draft) paintAnnotation(context, *brush.Get(), *draft);
    }
    std::erase_if(privacy, [&](const auto& entry) {
        if (draft && entry.first == draft->id) return false;
        return std::none_of(history.items.begin(), history.items.end(), [&](const Annotation& a) {
            return a.id == entry.first;
        });
    });
    if (decorations) paintDecorations(context, *brush.Get());
}

void OverlayEngine::Impl::paintMagnifier(ID2D1DeviceContext& context, const MagnifierSample& sample, PointF cursor) {
    constexpr float cell = 9, side = cell * MagnifierSample::side, pad = 5, label = 20;
    constexpr float widthValue = side + pad * 2, heightValue = side + pad * 2 + label;
    if (screen().w < widthValue || screen().h < heightValue) return;
    const auto position = [](float value, float limit, float size) {
        return std::clamp(value + 18 + size <= limit ? value + 18 : value - 18 - size, 0.0f, limit - size);
    };
    const float x = position(cursor.x, screen().w, widthValue), y = position(cursor.y, screen().h, heightValue);
    const RectF panel{x, y, widthValue, heightValue};
    ComPtr<ID2D1SolidColorBrush> brush;
    check(context.CreateSolidColorBrush(color({22, 27, 36, 246}), brush.GetAddressOf()), "Direct2D magnifier brush");
    context.FillRectangle(rect(panel), brush.Get());
    const float left = x + pad, top = y + pad;
    for (int row = 0; row < MagnifierSample::side; ++row) {
        for (int column = 0; column < MagnifierSample::side; ++column) {
            const auto index = static_cast<size_t>(row * MagnifierSample::side + column);
            brush->SetColor(color(sample.swatches[index]));
            const float px = left + static_cast<float>(column) * cell, py = top + static_cast<float>(row) * cell;
            context.FillRectangle({px, py, px + cell, py + cell}, brush.Get());
        }
    }
    const float center = cell * (MagnifierSample::side / 2);
    brush->SetColor(color(white));
    context.DrawRectangle({left + center, top + center, left + center + cell, top + center + cell}, brush.Get(), 1);
    const auto hex = std::wstring(sample.hex.begin(), sample.hex.end());
    drawText(context, *brush.Get(), hex, {left, top + side + 2, side, label}, 13, true);
}

std::vector<std::uint8_t> OverlayEngine::Impl::rasterize(PixelRect region, bool decorations, bool includeDraft) {
    auto& gpu = graphics();
    auto& context = *gpu.offscreen.Get();
    if (!rasterTarget || rasterWidth != region.width || rasterHeight != region.height) {
        ComPtr<ID3D11Texture2D> texture, staging;
        D3D11_TEXTURE2D_DESC desc{};
        desc.Width = region.width;
        desc.Height = region.height;
        desc.MipLevels = 1;
        desc.ArraySize = 1;
        desc.Format = frameFormat;
        desc.SampleDesc.Count = 1;
        desc.BindFlags = D3D11_BIND_RENDER_TARGET;
        check(gpu.d3d->CreateTexture2D(&desc, nullptr, texture.GetAddressOf()), "Direct3D render texture");
        ComPtr<IDXGISurface> surface;
        check(texture.As(&surface), "DXGI render surface");
        auto target = targetBitmap(context, *surface.Get());

        desc.Usage = D3D11_USAGE_STAGING;
        desc.BindFlags = 0;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        check(gpu.d3d->CreateTexture2D(&desc, nullptr, staging.GetAddressOf()), "Direct3D readback texture");
        rasterTexture = std::move(texture);
        rasterStaging = std::move(staging);
        rasterTarget = std::move(target);
        rasterWidth = region.width;
        rasterHeight = region.height;
    }

    context.SetTarget(rasterTarget.Get());
    context.SetUnitMode(D2D1_UNIT_MODE_PIXELS);
    context.SetDpi(96, 96);
    context.SetTransform(D2D1::Matrix3x2F::Translation(-static_cast<float>(region.x), -static_cast<float>(region.y)));
    try {
        DrawScope draw(context);
        context.Clear(color({0, 0, 0, 255}));
        paint(context, decorations, includeDraft);
        draw.finish();
    } catch (...) {
        context.SetTarget(nullptr);
        throw;
    }
    context.SetTarget(nullptr);
    gpu.immediate->CopyResource(rasterStaging.Get(), rasterTexture.Get());

    const size_t rowBytes = static_cast<size_t>(region.width) * 4;
    std::vector<std::uint8_t> result(rowBytes * region.height);
    D3D11_MAPPED_SUBRESOURCE mapped{};
    check(gpu.immediate->Map(rasterStaging.Get(), 0, D3D11_MAP_READ, 0, &mapped), "Direct3D readback map");
    for (UINT y = 0; y < region.height; ++y) {
        std::memcpy(result.data() + y * rowBytes,
                    static_cast<const std::uint8_t*>(mapped.pData) + static_cast<size_t>(y) * mapped.RowPitch,
                    rowBytes);
    }
    gpu.immediate->Unmap(rasterStaging.Get(), 0);
    return result;
}

void OverlayEngine::renderToD2DContext(ID2D1DeviceContext& context, bool decorations) {
    impl_->paint(context, decorations, true);
}

std::vector<std::uint8_t> OverlayEngine::renderFrameToBgra(bool decorations) {
    return impl_->rasterize(pixels(impl_->screen()), decorations, true);
}

std::vector<std::uint8_t> OverlayEngine::exportCroppedPng() {
    if (!impl_->selection || impl_->gesture.active) return {};
    const auto region = pixels(*impl_->selection);
    auto bgra = impl_->rasterize(region, false, false);
    return encodePng(region.width, region.height, bgra);
}

struct NativeOverlayWindow::Impl {
    OverlayEngine& engine;
    ConfirmCallback onConfirm;
    CancelCallback onCancel;
    HWND window = nullptr;
    HWND textEdit = nullptr;
    WNDPROC originalEditProc = nullptr;
    HINSTANCE instance = GetModuleHandleW(nullptr);
    std::wstring className;
    ATOM windowClass = 0;
    Tool activeTool = Tool::Select;
    bool selecting = false;
    bool drawing = false;
    std::optional<PointF> cursor;
    std::exception_ptr pendingError;
    ComPtr<IDXGISwapChain1> swapchain;
    ComPtr<ID2D1DeviceContext> context;
    ComPtr<ID2D1Bitmap1> target;

    Impl(OverlayEngine& e, ConfirmCallback confirm, CancelCallback cancel)
        : engine(e), onConfirm(std::move(confirm)), onCancel(std::move(cancel)),
          className(L"Suira.NativeOverlay." + std::to_wstring(reinterpret_cast<std::uintptr_t>(this))) {}

    void create(int x, int y, bool visible);
    void render();
    void close() noexcept;
    void redraw() const noexcept { if (window) InvalidateRect(window, nullptr, FALSE); }
    void mouseDown(PointF p);
    void mouseMove(PointF p);
    void mouseUp(PointF p);
    void cancelGesture() noexcept;
    void confirm();
    void cancel();
    bool handleKey(WPARAM key);
    void openText(PointF p);
    void finishText(bool commit);
    LRESULT dispatch(UINT message, WPARAM wParam, LPARAM lParam);
    static LRESULT CALLBACK windowProc(HWND hwnd, UINT message, WPARAM wParam, LPARAM lParam) noexcept;
    static LRESULT CALLBACK editProc(HWND hwnd, UINT message, WPARAM wParam, LPARAM lParam) noexcept;
};

namespace {

struct DpiScope {
    DPI_AWARENESS_CONTEXT previous = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    ~DpiScope() { if (previous) SetThreadDpiAwarenessContext(previous); }
};

PointF cursorFrom(LPARAM packed) {
    return {static_cast<float>(GET_X_LPARAM(packed)), static_cast<float>(GET_Y_LPARAM(packed))};
}

LPCWSTR cursorType(Handle h) {
    switch (h) {
    case Handle::N:
    case Handle::S: return IDC_SIZENS;
    case Handle::E:
    case Handle::W: return IDC_SIZEWE;
    case Handle::NW:
    case Handle::SE: return IDC_SIZENWSE;
    case Handle::NE:
    case Handle::SW: return IDC_SIZENESW;
    case Handle::Move: return IDC_SIZEALL;
    default: return IDC_CROSS;
    }
}

std::optional<Tool> keyboardTool(WPARAM key) {
    switch (key) {
    case 'V': return Tool::Select;
    case 'P': return Tool::Pen;
    case 'H': return Tool::Highlighter;
    case 'R': return Tool::Rect;
    case 'E': return Tool::Ellipse;
    case 'K': return Tool::Spotlight;
    case 'A': return Tool::Arrow;
    case 'M': return Tool::Mosaic;
    case 'B': return Tool::Blur;
    case 'N': return Tool::Steps;
    case 'T': return Tool::Text;
    default: return std::nullopt;
    }
}

struct PaintScope {
    HWND window;
    PAINTSTRUCT info{};
    explicit PaintScope(HWND hwnd) : window(hwnd) { BeginPaint(window, &info); }
    ~PaintScope() { EndPaint(window, &info); }
};

} // namespace

void NativeOverlayWindow::Impl::create(int x, int y, bool visible) {
    if (window) throw std::logic_error("The native overlay is already open");
    close();
    pendingError = nullptr;
    activeTool = Tool::Select;
    cursor.reset();
    const DpiScope dpi;
    WNDCLASSEXW registration{};
    registration.cbSize = sizeof(registration);
    registration.lpfnWndProc = windowProc;
    registration.hInstance = instance;
    registration.hCursor = LoadCursorW(nullptr, IDC_CROSS);
    registration.lpszClassName = className.c_str();
    windowClass = RegisterClassExW(&registration);
    checkWin32(windowClass != 0, "RegisterClassExW");
    try {
        const HWND created = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_TOPMOST, className.c_str(), L"Suira",
                                             WS_POPUP, x, y, engine.width(), engine.height(),
                                             nullptr, nullptr, instance, this);
        checkWin32(created != nullptr, "CreateWindowExW");
        auto& graphics = engine.impl_->graphics();
        ComPtr<IDXGIAdapter> adapter;
        check(graphics.dxgi->GetAdapter(adapter.GetAddressOf()), "DXGI adapter");
        ComPtr<IDXGIFactory2> factory;
        check(adapter->GetParent(IID_PPV_ARGS(factory.GetAddressOf())), "DXGI swapchain factory");
        DXGI_SWAP_CHAIN_DESC1 desc{};
        desc.Width = static_cast<UINT>(engine.width());
        desc.Height = static_cast<UINT>(engine.height());
        desc.Format = frameFormat;
        desc.SampleDesc.Count = 1;
        desc.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
        // A windowed blt chain keeps short-lived overlays off DXGI's flip queue.
        desc.BufferCount = 1;
        desc.SwapEffect = DXGI_SWAP_EFFECT_DISCARD;
        desc.AlphaMode = DXGI_ALPHA_MODE_IGNORE;
        check(factory->CreateSwapChainForHwnd(graphics.d3d.Get(), created, &desc, nullptr, nullptr,
                                              swapchain.GetAddressOf()), "DXGI overlay swapchain");
        check(factory->MakeWindowAssociation(created, DXGI_MWA_NO_ALT_ENTER), "DXGI overlay window association");
        check(graphics.d2d->CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE, context.GetAddressOf()),
              "Direct2D overlay context");
        ComPtr<IDXGISurface> surface;
        check(swapchain->GetBuffer(0, IID_PPV_ARGS(surface.GetAddressOf())), "DXGI overlay back buffer");
        target = targetBitmap(*context.Get(), *surface.Get());
        context->SetTarget(target.Get());
        context->SetUnitMode(D2D1_UNIT_MODE_PIXELS);
        context->SetDpi(96, 96);
        if (visible) {
            render();
            ShowWindow(window, SW_SHOW);
            SetForegroundWindow(window);
            SetFocus(window);
        }
    } catch (...) {
        close();
        throw;
    }
}

void NativeOverlayWindow::Impl::render() {
    if (pendingError) std::rethrow_exception(std::exchange(pendingError, nullptr));
    if (!window || !context) return;
    DrawScope draw(*context.Get());
    context->Clear(color({0, 0, 0, 255}));
    engine.renderToD2DContext(*context.Get(), true);
    const bool framing = selecting && engine.impl_->gesture.handle == Handle::None;
    if (cursor && !drawing && !textEdit && (!engine.selection() || framing)) {
        const auto sample = engine.sampleMagnifier(*cursor);
        engine.impl_->paintMagnifier(*context.Get(), sample, *cursor);
    }
    draw.finish();
    check(swapchain->Present(0, 0), "DXGI overlay present");
}

void NativeOverlayWindow::Impl::close() noexcept {
    if (window) DestroyWindow(window);
    if (windowClass && UnregisterClassW(className.c_str(), instance)) windowClass = 0;
}

void NativeOverlayWindow::Impl::mouseDown(PointF p) {
    if (textEdit) finishText(true);
    if (selecting || drawing) return;
    const bool selected = engine.selection().has_value();
    const auto handle = engine.hitTestHandle(p);
    if (selected && activeTool == Tool::Select && (handle == Handle::Move || handle == Handle::None)
        && engine.selectAnnotationAt(p)) {
        redraw();
        return;
    }
    if (!selected || activeTool == Tool::Select || (handle != Handle::None && handle != Handle::Move)) {
        selecting = engine.beginSelection(p);
    } else if (engine.beginAnnotation(activeTool, p)) {
        if (activeTool == Tool::Steps) engine.commitAnnotation();
        else if (activeTool == Tool::Text) openText(p);
        else drawing = true;
    }
    if (selecting || drawing) SetCapture(window);
    redraw();
}

void NativeOverlayWindow::Impl::mouseMove(PointF p) {
    cursor = p;
    if (selecting) engine.updateSelection(p);
    else if (drawing) engine.updateAnnotation(p);
    else engine.hover(p);
    TRACKMOUSEEVENT track{sizeof(track), TME_LEAVE, window, 0};
    TrackMouseEvent(&track);
    redraw();
}

void NativeOverlayWindow::Impl::mouseUp(PointF p) {
    const bool wasSelecting = std::exchange(selecting, false);
    const bool wasDrawing = std::exchange(drawing, false);
    if (GetCapture() == window) ReleaseCapture();
    if (wasSelecting) {
        const auto& gesture = engine.impl_->gesture;
        const bool newSelection = gesture.handle == Handle::None;
        if (engine.endSelection(p) && newSelection) activeTool = Tool::Pen;
    }
    if (wasDrawing) {
        engine.updateAnnotation(p);
        engine.commitAnnotation();
    }
    redraw();
}

void NativeOverlayWindow::Impl::cancelGesture() noexcept {
    if (std::exchange(selecting, false)) engine.cancelSelection();
    if (std::exchange(drawing, false)) engine.cancelAnnotation();
    if (window && GetCapture() == window) ReleaseCapture();
    redraw();
}

void NativeOverlayWindow::Impl::confirm() {
    if (textEdit) finishText(true);
    if (!engine.selection() || selecting || drawing) return;
    const auto selection = *engine.selection();
    auto png = engine.exportCroppedPng();
    auto callback = onConfirm;
    close();
    if (callback) callback(std::move(png), selection);
}

void NativeOverlayWindow::Impl::cancel() {
    auto callback = onCancel;
    close();
    if (callback) callback();
}

bool NativeOverlayWindow::Impl::handleKey(WPARAM key) {
    const bool ctrl = (GetKeyState(VK_CONTROL) & 0x8000) != 0;
    const bool shift = (GetKeyState(VK_SHIFT) & 0x8000) != 0;
    if (key == VK_ESCAPE) { cancel(); return true; }
    if (key == VK_RETURN) { confirm(); return true; }
    if (ctrl && (key == 'Z' || key == 'Y')) {
        cancelGesture();
        if (key == 'Y' || shift) engine.redo();
        else engine.undo();
    } else if (!ctrl && (key == VK_DELETE || key == VK_BACK)) {
        if (!engine.deleteSelected() && key == VK_BACK) engine.undo();
    } else if (!ctrl) {
        const auto next = keyboardTool(key);
        if (!next) return false;
        cancelGesture();
        activeTool = *next;
        engine.deselectAnnotation();
    } else {
        return false;
    }
    redraw();
    return true;
}

void NativeOverlayWindow::Impl::openText(PointF p) {
    const auto bounds = *engine.selection();
    const int w = std::min(engine.width(), std::max(80, static_cast<int>(std::min(260.0f, right(bounds) - p.x))));
    const int h = std::min(50, engine.height());
    const int x = std::clamp(static_cast<int>(p.x), 0, engine.width() - w);
    const int y = std::clamp(static_cast<int>(p.y), 0, engine.height() - h);
    try {
        textEdit = CreateWindowExW(WS_EX_CLIENTEDGE, L"EDIT", nullptr,
                                   WS_CHILD | WS_VISIBLE | ES_LEFT | ES_MULTILINE | ES_AUTOVSCROLL,
                                   x, y, w, h, window, nullptr, instance, nullptr);
        checkWin32(textEdit != nullptr, "CreateWindowExW text input");
        SetWindowLongPtrW(textEdit, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(this));
        originalEditProc = reinterpret_cast<WNDPROC>(SetWindowLongPtrW(
            textEdit, GWLP_WNDPROC, reinterpret_cast<LONG_PTR>(editProc)));
        checkWin32(originalEditProc != nullptr, "Overlay text input window procedure");
        SendMessageW(textEdit, WM_SETFONT, reinterpret_cast<WPARAM>(GetStockObject(DEFAULT_GUI_FONT)), TRUE);
        SendMessageW(textEdit, EM_SETLIMITTEXT, 8192, 0);
        SetFocus(textEdit);
    } catch (...) {
        finishText(false);
        throw;
    }
}

void NativeOverlayWindow::Impl::finishText(bool commit) {
    if (!textEdit) {
        if (!commit) engine.cancelAnnotation();
        return;
    }
    std::wstring text;
    if (commit) {
        const auto length = GetWindowTextLengthW(textEdit);
        text.resize(static_cast<size_t>(length) + 1);
        text.resize(static_cast<size_t>(GetWindowTextW(textEdit, text.data(), length + 1)));
    }
    const HWND edit = std::exchange(textEdit, nullptr);
    DestroyWindow(edit);
    originalEditProc = nullptr;
    if (window) SetFocus(window);
    if (commit) {
        engine.setAnnotationText(std::move(text));
        engine.commitAnnotation();
    } else {
        engine.cancelAnnotation();
    }
    redraw();
}

LRESULT NativeOverlayWindow::Impl::dispatch(UINT message, WPARAM wParam, LPARAM lParam) {
    switch (message) {
    case WM_ERASEBKGND:
        return 1;
    case WM_PAINT: {
        const PaintScope paintScope(window);
        render();
        return 0;
    }
    case WM_CLOSE:
        cancel();
        return 0;
    case WM_LBUTTONDOWN:
        mouseDown(cursorFrom(lParam));
        return 0;
    case WM_MOUSEMOVE:
        mouseMove(cursorFrom(lParam));
        return 0;
    case WM_LBUTTONUP:
        mouseUp(cursorFrom(lParam));
        return 0;
    case WM_MOUSELEAVE:
        cursor.reset();
        engine.clearHover();
        redraw();
        return 0;
    case WM_MOUSEWHEEL:
        if (engine.cycleSnap(GET_WHEEL_DELTA_WPARAM(wParam) < 0 ? 1 : -1)) redraw();
        return 0;
    case WM_CANCELMODE:
    case WM_CAPTURECHANGED:
        cancelGesture();
        return 0;
    case WM_SETCURSOR:
        if (LOWORD(lParam) == HTCLIENT) {
            POINT p{};
            GetCursorPos(&p);
            ScreenToClient(window, &p);
            const auto handle = engine.hitTestHandle({static_cast<float>(p.x), static_cast<float>(p.y)});
            const auto type = handle == Handle::Move && activeTool != Tool::Select ? IDC_CROSS : cursorType(handle);
            SetCursor(LoadCursorW(nullptr, type));
            return TRUE;
        }
        break;
    case WM_KEYDOWN:
        if (handleKey(wParam)) return 0;
        break;
    }
    return DefWindowProcW(window, message, wParam, lParam);
}

LRESULT CALLBACK NativeOverlayWindow::Impl::windowProc(HWND hwnd, UINT message, WPARAM wParam, LPARAM lParam) noexcept {
    auto* self = reinterpret_cast<Impl*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
    if (message == WM_NCCREATE) {
        self = static_cast<Impl*>(reinterpret_cast<const CREATESTRUCTW*>(lParam)->lpCreateParams);
        self->window = hwnd;
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(self));
        return TRUE;
    }
    if (!self) return DefWindowProcW(hwnd, message, wParam, lParam);
    if (message == WM_NCDESTROY) {
        self->window = nullptr;
        self->textEdit = nullptr;
        self->cancelGesture();
        self->engine.cancelAnnotation();
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
        if (self->context) self->context->SetTarget(nullptr);
        self->target.Reset();
        self->context.Reset();
        self->swapchain.Reset();
        return DefWindowProcW(hwnd, message, wParam, lParam);
    }
    try {
        return self->dispatch(message, wParam, lParam);
    } catch (...) {
        self->pendingError = std::current_exception();
        return 0;
    }
}

LRESULT CALLBACK NativeOverlayWindow::Impl::editProc(HWND hwnd, UINT message, WPARAM wParam, LPARAM lParam) noexcept {
    auto* self = reinterpret_cast<Impl*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
    if (!self || !self->originalEditProc) return DefWindowProcW(hwnd, message, wParam, lParam);
    if (message == WM_KEYDOWN) {
        const bool shift = (GetKeyState(VK_SHIFT) & 0x8000) != 0;
        if (wParam == VK_ESCAPE || (wParam == VK_RETURN && !shift)) {
            try {
                self->finishText(wParam == VK_RETURN);
            } catch (...) {
                self->pendingError = std::current_exception();
            }
            return 0;
        }
    }
    return CallWindowProcW(self->originalEditProc, hwnd, message, wParam, lParam);
}

NativeOverlayWindow::NativeOverlayWindow(OverlayEngine& engine, ConfirmCallback onConfirm, CancelCallback onCancel)
    : impl_(std::make_unique<Impl>(engine, std::move(onConfirm), std::move(onCancel))) {}
NativeOverlayWindow::~NativeOverlayWindow() { close(); }
void NativeOverlayWindow::create(int screenX, int screenY, bool visible) { impl_->create(screenX, screenY, visible); }
void NativeOverlayWindow::render() { impl_->render(); }
void NativeOverlayWindow::close() noexcept { impl_->close(); }
HWND NativeOverlayWindow::hwnd() const noexcept { return impl_->window; }
Tool NativeOverlayWindow::tool() const noexcept { return impl_->activeTool; }

} // namespace suira::overlay
