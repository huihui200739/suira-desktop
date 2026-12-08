#pragma once

#include <Windows.h>

#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace suira::surfaces {

// Top-down, tightly packed BGRA8 with straight alpha. Rendered pixels use
// the same representation as input pixels.
struct BgraImage {
    int width = 0;
    int height = 0;
    std::vector<std::uint8_t> pixels;
    bool valid() const noexcept;
};

struct EdgeDistances { int left, right, up, down; };
struct PointMeasurement { std::int64_t dx, dy; double dist; };
struct PixelDiff {
    std::size_t count;
    double ratio;
    BgraImage overlay;
};

// Create one graphics owner on the host's message-pumping thread and pass it to
// every mini surface on that thread. Surfaces retain the shared graphics state.
class MiniSurfaceGraphics {
public:
    MiniSurfaceGraphics();
    ~MiniSurfaceGraphics();
    MiniSurfaceGraphics(const MiniSurfaceGraphics&) = delete;
    MiniSurfaceGraphics& operator=(const MiniSurfaceGraphics&) = delete;

private:
    friend class NativePinWindow;
    friend class NativeIslandSurface;
    friend class NativeToastSurface;
    struct Impl;
    std::shared_ptr<Impl> impl_;
};

// Operate surfaces on the graphics owner's Win32 message-pumping thread.
// Window creation and drawing failures throw std::system_error or std::runtime_error.
class NativePinWindow {
public:
    explicit NativePinWindow(const MiniSurfaceGraphics& graphics);
    ~NativePinWindow();
    HWND hwnd() const noexcept;
    void show(int screenX, int screenY);
    void hide();
    void setImage(BgraImage image);
    void setText(std::wstring text);
    void setZoom(float zoom);
    float zoom() const noexcept;
    void setOpacity(float opacity);
    float opacity() const noexcept;
    void setPassthrough(bool enabled);
    bool passthrough() const noexcept;
    RECT unlockBounds() const noexcept;
    void setCollapsed(bool collapsed);
    bool collapsed() const noexcept;
    std::optional<EdgeDistances> measureFourWayEdges(int x, int y) const;
    static PointMeasurement measureTwoPoints(POINT p1, POINT p2) noexcept;
    std::optional<PixelDiff> computePixelDiff(const BgraImage& otherBgra, std::uint8_t tolerance = 18) const;
    BgraImage renderToBgra();

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

enum class StagedKind { path, text };
struct StagedItem { std::uint64_t id; StagedKind kind; std::wstring value; };

class NativeIslandSurface {
public:
    static constexpr std::size_t maxItems = 64;
    explicit NativeIslandSurface(const MiniSurfaceGraphics& graphics);
    ~NativeIslandSurface();
    HWND hwnd() const noexcept;
    void show(HMONITOR monitor = nullptr);
    void hide();
    void setExpanded(bool expanded);
    bool expanded() const noexcept;
    SIZE layoutSize() const noexcept;
    bool animating() const noexcept;
    std::size_t addStagedPaths(const std::vector<std::wstring>& paths);
    bool addStagedText(std::wstring text);
    bool removeStagedItem(std::uint64_t id);
    void clearStagedItems();
    const std::vector<StagedItem>& stagedItems() const noexcept;
    void setOnItemClick(std::function<void(const StagedItem&)> callback);
    void setOnStagingChanged(std::function<void()> callback);
    BgraImage renderToBgra();

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

enum class ToastType { info, success, error };
struct ToastAction { std::wstring id, label; };
struct ToastSpec {
    std::wstring id, title, subtitle;
    ToastType type = ToastType::info;
    std::uint32_t durationMs = 4000;
    std::vector<ToastAction> actions;
};
struct PreviewSpec {
    BgraImage thumbnail;
    bool isLong = false;
    int origW = 0;
    int origH = 0;
    std::uint32_t durationMs = 4000;
};

class NativeToastSurface {
public:
    explicit NativeToastSurface(const MiniSurfaceGraphics& graphics);
    ~NativeToastSurface();
    HWND hwnd() const noexcept;
    void showToast(ToastSpec spec);
    void showCapturePreview(PreviewSpec spec);
    void dismiss();
    bool visible() const noexcept;
    void setHovered(bool hovered);
    std::uint32_t remainingMs() const noexcept;
    std::optional<RECT> actionBounds(std::size_t index) const noexcept;
    void setOnAction(std::function<void(const std::wstring& toastId, const std::wstring& actionId)> callback);
    void setOnPreviewClick(std::function<void()> callback);
    BgraImage renderToBgra();

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace suira::surfaces
