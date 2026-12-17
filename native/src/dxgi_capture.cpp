#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <d3d11.h>
#include <dwmapi.h>
#include <dxgi1_2.h>
#include <emmintrin.h>
#include <wrl/client.h>

#include <algorithm>
#include <array>
#include <charconv>
#include <cstdint>
#include <cstring>
#include <limits>
#include <memory>
#include <mutex>
#include <string_view>
#include <vector>

namespace {
using Microsoft::WRL::ComPtr;

// Capture returns the backend, or a nonpositive status. Buffers are packed, opaque BGRA.
constexpr int captureFailed = 0;
constexpr int invalidArgument = -1;
constexpr int dxgiBackend = 1;
constexpr int gdiBackend = 2;
constexpr int maxDimension = 16384;
constexpr int maxPixels = 40'000'000;

struct MonitorInfo {
    int32_t x, y, width, height;
};

class PhysicalCoordinates {
    DPI_AWARENESS_CONTEXT previous_ =
        SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

public:
    ~PhysicalCoordinates() {
        if (previous_) SetThreadDpiAwarenessContext(previous_);
    }
};

int widthOf(const RECT& rect) { return rect.right - rect.left; }
int heightOf(const RECT& rect) { return rect.bottom - rect.top; }

bool captureRect(int x, int y, int width, int height, const void* out, size_t capacity, RECT& rect) {
    if (!out || width < 1 || height < 1 || width > maxDimension || height > maxDimension ||
        width * height > maxPixels || capacity < size_t(width) * height * 4 ||
        x > (std::numeric_limits<LONG>::max)() - width || y > (std::numeric_limits<LONG>::max)() - height) {
        return false;
    }
    rect = {x, y, x + width, y + height};
    return true;
}

void copyOpaqueRow(uint8_t* out, const uint8_t* in, int width) {
    const __m128i alpha = _mm_set1_epi32(-16777216);
    int x = 0;
    for (; x + 4 <= width; x += 4) {
        const auto pixels = _mm_loadu_si128(reinterpret_cast<const __m128i*>(in + x * 4));
        _mm_storeu_si128(reinterpret_cast<__m128i*>(out + x * 4), _mm_or_si128(pixels, alpha));
    }
    for (; x < width; ++x) {
        std::memcpy(out + x * 4, in + x * 4, 3);
        out[x * 4 + 3] = 255;
    }
}

class GdiCapture {
    HDC memoryDc_ = nullptr;
    HGDIOBJ original_ = nullptr;
    HBITMAP bitmap_ = nullptr;
    uint8_t* pixels_ = nullptr;
    int width_ = 0;
    int height_ = 0;

    bool prepare(HDC screen, int width, int height) {
        if (bitmap_ && width_ >= width && height_ >= height) return true;
        if (!memoryDc_) memoryDc_ = CreateCompatibleDC(screen);
        if (!memoryDc_) return false;

        BITMAPINFO info{};
        info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        info.bmiHeader.biWidth = width;
        info.bmiHeader.biHeight = -height;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB;
        void* pixels = nullptr;
        const HBITMAP bitmap = CreateDIBSection(screen, &info, DIB_RGB_COLORS, &pixels, nullptr, 0);
        if (!bitmap) return false;
        const HGDIOBJ previous = SelectObject(memoryDc_, bitmap);
        if (!previous || previous == HGDI_ERROR) {
            DeleteObject(bitmap);
            return false;
        }
        if (bitmap_) DeleteObject(bitmap_);
        else original_ = previous;
        bitmap_ = bitmap;
        pixels_ = static_cast<uint8_t*>(pixels);
        width_ = width;
        height_ = height;
        return true;
    }

public:
    ~GdiCapture() {
        if (bitmap_) SelectObject(memoryDc_, original_);
        if (memoryDc_) DeleteDC(memoryDc_);
        if (bitmap_) DeleteObject(bitmap_);
    }

    bool capture(const RECT& rect, uint8_t* out) {
        const int width = widthOf(rect), height = heightOf(rect);
        const HDC screen = GetDC(nullptr);
        if (!screen) return false;
        const bool copied = prepare(screen, width, height) &&
            BitBlt(memoryDc_, 0, 0, width, height, screen, rect.left, rect.top, SRCCOPY) && GdiFlush();
        ReleaseDC(nullptr, screen);
        if (!copied) return false;
        for (int row = 0; row < height; ++row) {
            copyOpaqueRow(out + size_t(row) * width * 4, pixels_ + size_t(row) * width_ * 4, width);
        }
        return true;
    }
};

struct CaptureDevice {
    LUID luid;
    std::mutex mutex;
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> immediate;
};

// Recreating a device for each DuplicateOutput leaks driver handles on some GPUs.
// Keep one device per adapter. Duplication and staging still belong to the session.
std::shared_ptr<CaptureDevice> deviceFor(IDXGIAdapter1* adapter, LUID luid) {
    static auto& mutex = *new std::mutex();
    // Never release cached D3D11 devices during DLL_PROCESS_DETACH under the OS loader lock.
    static auto& devices = *new std::vector<std::shared_ptr<CaptureDevice>>();
    std::scoped_lock lock(mutex);
    const auto existing = std::find_if(devices.begin(), devices.end(), [&](const auto& entry) {
        return entry->luid.LowPart == luid.LowPart && entry->luid.HighPart == luid.HighPart;
    });
    if (existing != devices.end()) {
        if (SUCCEEDED((*existing)->device->GetDeviceRemovedReason())) return *existing;
        devices.erase(existing);
    }
    auto entry = std::make_shared<CaptureDevice>();
    entry->luid = luid;
    if (FAILED(D3D11CreateDevice(adapter, D3D_DRIVER_TYPE_UNKNOWN, nullptr,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION,
            &entry->device, nullptr, &entry->immediate))) return {};
    devices.push_back(entry);
    return entry;
}

struct Adapter {
    ComPtr<IDXGIAdapter1> adapter;
    LUID luid;
    std::shared_ptr<CaptureDevice> captureDevice;
};

struct Output {
    HMONITOR monitor;
    RECT bounds;
    size_t adapterIndex = 0;
    ComPtr<IDXGIOutput1> output;
    ComPtr<IDXGIOutputDuplication> duplication;
    ComPtr<ID3D11Texture2D> staging;
    UINT stagingWidth = 0;
    UINT stagingHeight = 0;
    bool frameHeld = false;
    bool separatePointer = false;
    bool stagingValid = false;
    RECT stagedRect{};
    DXGI_MODE_ROTATION rotation = DXGI_MODE_ROTATION_IDENTITY;

    HRESULT releaseFrame() {
        if (!frameHeld) return S_OK;
        frameHeld = false;
        return duplication->ReleaseFrame();
    }
};

bool sameRect(const RECT& a, const RECT& b) {
    return EqualRect(&a, &b) != FALSE;
}

bool contains(const RECT& outer, const RECT& inner) {
    return outer.left <= inner.left && outer.top <= inner.top &&
        outer.right >= inner.right && outer.bottom >= inner.bottom;
}

// DXGI can also supply a frame with a software cursor baked in.
bool visibleCursorIntersects(const RECT& rect) {
    CURSORINFO cursor{};
    cursor.cbSize = sizeof(cursor);
    if (!GetCursorInfo(&cursor)) return true;
    if (!(cursor.flags & CURSOR_SHOWING)) return false;
    ICONINFO icon{};
    if (!GetIconInfo(cursor.hCursor, &icon)) return true;
    BITMAP bitmap{};
    const bool measured = GetObjectW(icon.hbmColor ? icon.hbmColor : icon.hbmMask,
        sizeof(bitmap), &bitmap) == sizeof(bitmap);
    if (icon.hbmColor) DeleteObject(icon.hbmColor);
    if (icon.hbmMask) DeleteObject(icon.hbmMask);
    if (!measured) return true;
    const LONG x = cursor.ptScreenPos.x - LONG(icon.xHotspot);
    const LONG y = cursor.ptScreenPos.y - LONG(icon.yHotspot);
    RECT intersection{};
    const RECT shape{x, y, x + bitmap.bmWidth, y + bitmap.bmHeight / (icon.hbmColor ? 1 : 2)};
    return IntersectRect(&intersection, &rect, &shape) != FALSE;
}

// Convert upright desktop coordinates into the unrotated duplication texture.
D3D11_BOX sourceBox(RECT rect, DXGI_MODE_ROTATION rotation, LONG width, LONG height) {
    switch (rotation) {
    case DXGI_MODE_ROTATION_ROTATE90:
        rect = {rect.top, height - rect.right, rect.bottom, height - rect.left};
        break;
    case DXGI_MODE_ROTATION_ROTATE180:
        rect = {width - rect.right, height - rect.bottom, width - rect.left, height - rect.top};
        break;
    case DXGI_MODE_ROTATION_ROTATE270:
        rect = {width - rect.bottom, rect.left, width - rect.top, rect.right};
        break;
    default:
        break;
    }
    return {UINT(rect.left), UINT(rect.top), 0, UINT(rect.right), UINT(rect.bottom), 1};
}

void copyFrame(const D3D11_MAPPED_SUBRESOURCE& map, DXGI_MODE_ROTATION rotation,
               int width, int height, uint8_t* out) {
    const auto* pixels = static_cast<const uint8_t*>(map.pData);
    const ptrdiff_t pitch = map.RowPitch;
    ptrdiff_t origin = 0, columnStep = 4, rowStep = pitch;
    switch (rotation) {
    case DXGI_MODE_ROTATION_ROTATE90:
        origin = (width - 1) * pitch;
        columnStep = -pitch;
        rowStep = 4;
        break;
    case DXGI_MODE_ROTATION_ROTATE180:
        origin = (height - 1) * pitch + (width - 1) * 4;
        columnStep = -4;
        rowStep = -pitch;
        break;
    case DXGI_MODE_ROTATION_ROTATE270:
        origin = (height - 1) * 4;
        columnStep = pitch;
        rowStep = -4;
        break;
    default:
        break;
    }
    for (int row = 0; row < height; ++row) {
        const auto* source = pixels + origin + row * rowStep;
        if (columnStep == 4) {
            copyOpaqueRow(out, source, width);
        } else {
            for (int x = 0; x < width; ++x) {
                std::memcpy(out + x * 4, source + x * columnStep, 3);
                out[x * 4 + 3] = 255;
            }
        }
        out += size_t(width) * 4;
    }
}

struct GdiMonitorList {
    std::vector<Output>& outputs;
    bool failed = false;
};

BOOL CALLBACK addGdiMonitor(HMONITOR monitor, HDC, LPRECT rect, LPARAM data) noexcept {
    auto& list = *reinterpret_cast<GdiMonitorList*>(data);
    try {
        if (std::none_of(list.outputs.begin(), list.outputs.end(),
                [monitor](const Output& output) { return output.monitor == monitor; })) {
            list.outputs.push_back(Output{monitor, *rect});
        }
        return TRUE;
    } catch (...) {
        list.failed = true;
        return FALSE;
    }
}

struct CaptureContext {
    std::mutex mutex;
    ComPtr<IDXGIFactory1> factory;
    std::vector<Adapter> adapters;
    std::vector<Output> outputs;
    GdiCapture gdi;
    bool refreshNeeded = true;

    ~CaptureContext() { releaseOutputs(); }

    void releaseOutputs() {
        for (auto& output : outputs) {
            if (!output.duplication) continue;
            auto& device = *adapters[output.adapterIndex].captureDevice;
            std::scoped_lock lock(device.mutex);
            output.releaseFrame();
            output.staging.Reset();
            output.duplication.Reset();
            device.immediate->Flush();
        }
        outputs.clear();
    }

    void refresh() {
        if (!refreshNeeded && factory && factory->IsCurrent()) return;
        ComPtr<IDXGIFactory1> nextFactory;
        std::vector<Adapter> nextAdapters;
        std::vector<Output> nextOutputs;
        if (SUCCEEDED(CreateDXGIFactory1(IID_PPV_ARGS(&nextFactory)))) {
            for (UINT i = 0;; ++i) {
                ComPtr<IDXGIAdapter1> adapter;
                if (FAILED(nextFactory->EnumAdapters1(i, &adapter))) break;
                const size_t adapterIndex = nextAdapters.size();
                for (UINT j = 0;; ++j) {
                    ComPtr<IDXGIOutput> output;
                    if (FAILED(adapter->EnumOutputs(j, &output))) break;
                    DXGI_OUTPUT_DESC desc{};
                    if (FAILED(output->GetDesc(&desc)) || !desc.AttachedToDesktop) continue;
                    Output entry{desc.Monitor, desc.DesktopCoordinates, adapterIndex};
                    output.As(&entry.output);
                    nextOutputs.push_back(std::move(entry));
                }
                if (!nextOutputs.empty() && nextOutputs.back().adapterIndex == adapterIndex) {
                    DXGI_ADAPTER_DESC1 desc{};
                    if (FAILED(adapter->GetDesc1(&desc))) {
                        // Geometry and GDI fallback are still available.
                        for (auto& entry : nextOutputs) {
                            if (entry.adapterIndex == adapterIndex) entry.output.Reset();
                        }
                    }
                    nextAdapters.push_back(Adapter{std::move(adapter), desc.AdapterLuid});
                }
            }
        }
        GdiMonitorList gdiMonitors{nextOutputs};
        EnumDisplayMonitors(nullptr, nullptr, addGdiMonitor, reinterpret_cast<LPARAM>(&gdiMonitors));
        if (gdiMonitors.failed) throw std::bad_alloc();
        releaseOutputs();
        outputs = std::move(nextOutputs);
        adapters = std::move(nextAdapters);
        factory = std::move(nextFactory);
        refreshNeeded = false;
    }

    bool copyStaged(CaptureDevice& device, Output& output, const RECT& rect, uint8_t* out) {
        auto* immediate = device.immediate.Get();
        D3D11_MAPPED_SUBRESOURCE map{};
        if (FAILED(immediate->Map(output.staging.Get(), 0, D3D11_MAP_READ, 0, &map))) {
            refreshNeeded = true;
            return false;
        }
        copyFrame(map, output.rotation, widthOf(rect), heightOf(rect), out);
        immediate->Unmap(output.staging.Get(), 0);
        return true;
    }

    bool captureDxgi(Output& output, const RECT& rect, uint8_t* out) {
        if (!output.output) return false;
        auto& adapter = adapters[output.adapterIndex];
        if (!adapter.captureDevice) adapter.captureDevice = deviceFor(adapter.adapter.Get(), adapter.luid);
        if (!adapter.captureDevice) return false;
        auto& device = *adapter.captureDevice;
        std::scoped_lock lock(device.mutex);
        if (!output.duplication &&
            FAILED(output.output->DuplicateOutput(device.device.Get(), &output.duplication))) {
            if (FAILED(device.device->GetDeviceRemovedReason())) refreshNeeded = true;
            return false;
        }

        // Hold the frame until the next acquisition to avoid background desktop copies.
        if (FAILED(output.releaseFrame())) {
            refreshNeeded = true;
            return false;
        }
        DXGI_OUTDUPL_FRAME_INFO frame{};
        ComPtr<IDXGIResource> resource;
        const HRESULT acquired = output.duplication->AcquireNextFrame(0, &frame, &resource);
        if (acquired == DXGI_ERROR_WAIT_TIMEOUT) {
            return output.stagingValid && sameRect(output.stagedRect, rect) &&
                copyStaged(device, output, rect, out);
        }
        if (FAILED(acquired)) {
            refreshNeeded = true;
            return false;
        }
        output.frameHeld = true;
        output.stagingValid = false;
        if (frame.LastMouseUpdateTime.QuadPart != 0) {
            output.separatePointer = frame.PointerPosition.Visible != FALSE;
        }
        if (!output.separatePointer && visibleCursorIntersects(rect)) return false;

        ComPtr<ID3D11Texture2D> texture;
        if (FAILED(resource.As(&texture))) return false;
        D3D11_TEXTURE2D_DESC desc{};
        texture->GetDesc(&desc);
        DXGI_OUTDUPL_DESC duplicationDesc{};
        output.duplication->GetDesc(&duplicationDesc);
        const auto rotation = duplicationDesc.Rotation;
        const bool sideways = rotation == DXGI_MODE_ROTATION_ROTATE90 || rotation == DXGI_MODE_ROTATION_ROTATE270;
        if (desc.Width != UINT(sideways ? heightOf(output.bounds) : widthOf(output.bounds)) ||
            desc.Height != UINT(sideways ? widthOf(output.bounds) : heightOf(output.bounds))) {
            refreshNeeded = true;
            return false;
        }
        RECT local = rect;
        OffsetRect(&local, -output.bounds.left, -output.bounds.top);
        const auto box = sourceBox(local, rotation, desc.Width, desc.Height);
        const UINT width = box.right - box.left, height = box.bottom - box.top;
        if (!output.staging || output.stagingWidth < width || output.stagingHeight < height) {
            D3D11_TEXTURE2D_DESC stagingDesc{};
            stagingDesc.Width = width;
            stagingDesc.Height = height;
            stagingDesc.MipLevels = 1;
            stagingDesc.ArraySize = 1;
            stagingDesc.Format = desc.Format;
            stagingDesc.SampleDesc.Count = 1;
            stagingDesc.Usage = D3D11_USAGE_STAGING;
            stagingDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
            if (FAILED(device.device->CreateTexture2D(&stagingDesc, nullptr,
                    output.staging.ReleaseAndGetAddressOf()))) return false;
            output.stagingWidth = width;
            output.stagingHeight = height;
        }
        device.immediate->CopySubresourceRegion(output.staging.Get(), 0, 0, 0, 0, texture.Get(), 0, &box);
        output.rotation = rotation;
        if (!copyStaged(device, output, rect, out)) return false;
        output.stagedRect = rect;
        output.stagingValid = true;
        return true;
    }

    int capture(Output* output, const RECT& rect, uint8_t* out) {
        if (output && !refreshNeeded && captureDxgi(*output, rect, out)) return dxgiBackend;
        if (gdi.capture(rect, out)) return gdiBackend;
        // A display transition can invalidate both duplication and the cached DC.
        // Retry once with fresh GDI objects, keeping the normal frame path unchanged.
        refreshNeeded = true;
        GdiCapture retry;
        return retry.capture(rect, out) ? gdiBackend : captureFailed;
    }
};

class JsonBuffer {
    char* cursor_;
    char* end_;

public:
    bool full = false;
    JsonBuffer(char* buffer, int capacity) : cursor_(buffer), end_(buffer + capacity) {}

    void append(std::string_view text) {
        if (full) return;
        if (end_ - cursor_ < ptrdiff_t(text.size())) {
            full = true;
            return;
        }
        std::memcpy(cursor_, text.data(), text.size());
        cursor_ += text.size();
    }

    void integer(int64_t value) {
        if (full) return;
        const auto result = std::to_chars(cursor_, end_, value);
        full = result.ec != std::errc{};
        cursor_ = result.ptr;
    }

    void bounds(const RECT& rect) {
        append(",\"x\":");
        integer(rect.left);
        append(",\"y\":");
        integer(rect.top);
        append(",\"width\":");
        integer(widthOf(rect));
        append(",\"height\":");
        integer(heightOf(rect));
    }

    int sizeSince(const char* start) const { return int(cursor_ - start); }
};

struct Child {
    HWND hwnd;
    HWND parent;
    RECT bounds;
};

struct WindowChildren {
    HWND root;
    RECT bounds;
    std::array<Child, 48> children;
    size_t count = 0;
    std::vector<HWND>& walked;
    bool failed = false;

    template<class Visit>
    void visitParents(HWND child, Visit visit) {
        walked.clear();
        for (HWND parent = GetParent(child); parent && parent != root; parent = GetParent(parent)) {
            if (std::find(walked.begin(), walked.end(), parent) != walked.end() || !visit(parent)) break;
            walked.push_back(parent);
        }
    }
};

BOOL CALLBACK addChild(HWND hwnd, LPARAM data) noexcept {
    auto& window = *reinterpret_cast<WindowChildren*>(data);
    if (window.count == window.children.size()) return FALSE;
    RECT clipped{};
    if (!IsWindowVisible(hwnd) || !GetWindowRect(hwnd, &clipped) ||
        !IntersectRect(&clipped, &clipped, &window.bounds)) return TRUE;
    try {
        bool visible = true;
        window.visitParents(hwnd, [&](HWND parent) {
            if (!IsWindowVisible(parent)) {
                visible = false;
                return false;
            }
            RECT rect{};
            return !GetWindowRect(parent, &rect) || IntersectRect(&clipped, &clipped, &rect) != FALSE;
        });
        if (!visible || widthOf(clipped) < 16 || heightOf(clipped) < 16 || sameRect(clipped, window.bounds)) {
            return TRUE;
        }
        const auto end = window.children.begin() + window.count;
        if (std::none_of(window.children.begin(), end,
                [&](const Child& child) { return sameRect(child.bounds, clipped); })) {
            window.children[window.count++] = {hwnd, window.root, clipped};
        }
        return TRUE;
    } catch (...) {
        window.failed = true;
        return FALSE;
    }
}

struct WindowScan {
    JsonBuffer& json;
    uint32_t excludePid;
    int count = 0;
    bool failed = false;
    std::vector<HWND> walked;
};

BOOL CALLBACK addWindow(HWND hwnd, LPARAM data) noexcept {
    auto& scan = *reinterpret_cast<WindowScan*>(data);
    if (scan.count == 28 || scan.json.full) return FALSE;
    if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) return TRUE;
    if (scan.excludePid) {
        DWORD pid = 0;
        GetWindowThreadProcessId(hwnd, &pid);
        if (pid == scan.excludePid) return TRUE;
    }
    DWORD cloaked = 0;
    if (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked) return TRUE;
    constexpr LONG_PTR clickThrough = WS_EX_TRANSPARENT | WS_EX_LAYERED;
    if ((GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & clickThrough) == clickThrough) return TRUE;
    wchar_t className[128]{};
    GetClassNameW(hwnd, className, int(std::size(className)));
    const std::wstring_view name(className);
    if (name == L"Progman" || name == L"WorkerW" || name == L"EdgeUiInputTopWndClass") return TRUE;

    RECT rect{};
    if (DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &rect, sizeof(rect)) != S_OK ||
        widthOf(rect) <= 0 || heightOf(rect) <= 0) {
        if (!GetWindowRect(hwnd, &rect)) return TRUE;
    }
    if (widthOf(rect) < 16 || heightOf(rect) < 16) return TRUE;
    try {
        WindowChildren window{hwnd, rect, {}, 0, scan.walked};
        EnumChildWindows(hwnd, addChild, reinterpret_cast<LPARAM>(&window));
        if (window.failed) {
            scan.failed = true;
            return FALSE;
        }
        auto& json = scan.json;
        if (scan.count++) json.append(",");
        json.append("{\"id\":");
        json.integer(reinterpret_cast<intptr_t>(hwnd));
        json.bounds(rect);
        json.append(",\"children\":[");
        const auto end = window.children.begin() + window.count;
        for (auto child = window.children.begin(); child != end; ++child) {
            window.visitParents(child->hwnd, [&](HWND parent) {
                if (std::none_of(window.children.begin(), end,
                        [parent](const Child& entry) { return entry.hwnd == parent; })) return true;
                child->parent = parent;
                return false;
            });
            if (child != window.children.begin()) json.append(",");
            json.append("{\"id\":");
            json.integer(reinterpret_cast<intptr_t>(child->hwnd));
            json.append(",\"parent\":");
            json.integer(reinterpret_cast<intptr_t>(child->parent));
            json.bounds(child->bounds);
            json.append("}");
        }
        json.append("]}");
        return TRUE;
    } catch (...) {
        scan.failed = true;
        return FALSE;
    }
}
} // namespace

extern "C" {
__declspec(dllexport) CaptureContext* suira_capture_create() noexcept {
    try {
        const PhysicalCoordinates coordinates;
        auto context = std::make_unique<CaptureContext>();
        context->refresh();
        return context.release();
    } catch (...) {
        return nullptr;
    }
}

__declspec(dllexport) void suira_capture_destroy(CaptureContext* context) noexcept {
    delete context;
}

__declspec(dllexport) int suira_capture_region_bgra(CaptureContext* context, int x, int y,
    int width, int height, uint8_t* out, size_t capacity) noexcept {
    RECT rect{};
    if (!context || !captureRect(x, y, width, height, out, capacity, rect)) return invalidArgument;
    try {
        std::scoped_lock lock(context->mutex);
        const PhysicalCoordinates coordinates;
        context->refresh();
        const auto output = std::find_if(context->outputs.begin(), context->outputs.end(),
            [&](const Output& entry) { return contains(entry.bounds, rect); });
        return context->capture(output == context->outputs.end() ? nullptr : &*output, rect, out);
    } catch (...) {
        return captureFailed;
    }
}

__declspec(dllexport) int suira_capture_monitor_count(CaptureContext* context) noexcept {
    if (!context) return invalidArgument;
    try {
        std::scoped_lock lock(context->mutex);
        const PhysicalCoordinates coordinates;
        context->refresh();
        return int(context->outputs.size());
    } catch (...) {
        return invalidArgument;
    }
}

__declspec(dllexport) int suira_capture_monitor_info(CaptureContext* context, int index, MonitorInfo* info) noexcept {
    if (!context || index < 0 || !info) return invalidArgument;
    try {
        std::scoped_lock lock(context->mutex);
        if (size_t(index) >= context->outputs.size()) return invalidArgument;
        const RECT& bounds = context->outputs[index].bounds;
        *info = {bounds.left, bounds.top, widthOf(bounds), heightOf(bounds)};
        return 1;
    } catch (...) {
        return captureFailed;
    }
}

__declspec(dllexport) int suira_capture_monitor_bgra(CaptureContext* context, int index,
    uint8_t* out, size_t capacity) noexcept {
    if (!context || index < 0) return invalidArgument;
    try {
        std::scoped_lock lock(context->mutex);
        if (size_t(index) >= context->outputs.size()) return invalidArgument;
        const PhysicalCoordinates coordinates;
        auto& output = context->outputs[index];
        MONITORINFO current{};
        current.cbSize = sizeof(current);
        if (!GetMonitorInfoW(output.monitor, &current) || !sameRect(current.rcMonitor, output.bounds)) {
            context->refreshNeeded = true;
            return captureFailed;
        }
        const RECT& bounds = output.bounds;
        RECT rect{};
        if (!captureRect(bounds.left, bounds.top, widthOf(bounds), heightOf(bounds), out, capacity, rect)) {
            return invalidArgument;
        }
        return context->capture(&output, rect, out);
    } catch (...) {
        return captureFailed;
    }
}

// Returns the UTF-8 byte count, -1 on failure, or -2 if the caller's buffer is too small.
__declspec(dllexport) int suira_enum_windows_json(uint32_t excludePid, char* out, int capacity) noexcept {
    if (!out || capacity < 1) return invalidArgument;
    const PhysicalCoordinates coordinates;
    JsonBuffer json(out, capacity);
    WindowScan scan{json, excludePid};
    json.append("[");
    // On locked or restricted desktops EnumWindows can return FALSE with 0 windows;
    // match capture-host.cs by returning an empty JSON array unless an internal error occurred.
    EnumWindows(addWindow, reinterpret_cast<LPARAM>(&scan));
    json.append("]");
    if (scan.failed) return invalidArgument;
    return json.full ? -2 : json.sizeSince(out);
}
} // extern "C"
