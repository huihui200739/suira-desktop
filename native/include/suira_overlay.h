#pragma once

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <array>
#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <vector>

struct ID2D1DeviceContext;

namespace suira::overlay {

enum class Tool { Select, Pen, Highlighter, Rect, Ellipse, Spotlight, Arrow, Mosaic, Blur, Steps, Text };
enum class Handle { None, N, S, E, W, NE, NW, SE, SW, Move };
enum class SpotlightShape { Rect, Ellipse };

struct RectF {
    float x, y, w, h;
    bool operator==(const RectF&) const = default;
};

struct PointF {
    float x, y;
    bool operator==(const PointF&) const = default;
};

struct Rgba {
    std::uint8_t r, g, b, a;
    bool operator==(const Rgba&) const = default;
};

struct SnapWindow {
    RectF bounds;
    std::wstring title;
};

struct Annotation {
    std::uint64_t id = 0;
    Tool tool = Tool::Select;
    Rgba color{255, 74, 97, 255};
    float strokeWidth = 3;
    std::vector<PointF> points;
    RectF bounds{};
    std::wstring text;
    int stepNumber = 0;
    int mosaicBlockSize = 8;
    SpotlightShape spotlightShape = SpotlightShape::Rect;
};

struct MagnifierSample {
    static constexpr int side = 11;
    int x, y;
    Rgba color;
    std::string hex;
    // Row-major, centered on (x, y). Samples past the frame repeat the edge pixels.
    std::array<Rgba, side * side> swatches;
};

class OverlayEngine {
public:
    // Captured pixels are tightly packed, top-down BGRA. The screenshot is treated as opaque.
    OverlayEngine(int width, int height, std::vector<std::uint8_t> bgra,
                  std::vector<SnapWindow> windows = {});
    ~OverlayEngine();
    OverlayEngine(const OverlayEngine&) = delete;
    OverlayEngine& operator=(const OverlayEngine&) = delete;

    int width() const noexcept;
    int height() const noexcept;
    const std::optional<RectF>& selection() const noexcept;
    const SnapWindow* hover(PointF point);
    const SnapWindow* snapTarget() const noexcept;
    bool cycleSnap(int direction) noexcept;
    void clearHover() noexcept;
    Handle hitTestHandle(PointF point) const noexcept;
    bool beginSelection(PointF point);
    void updateSelection(PointF point);
    bool endSelection(PointF point);
    void cancelSelection() noexcept;
    MagnifierSample sampleMagnifier(PointF point) const;

    const std::vector<Annotation>& annotations() const noexcept;
    std::optional<std::uint64_t> selectedAnnotation() const noexcept;
    bool selectAnnotation(std::uint64_t id) noexcept;
    bool selectAnnotationAt(PointF point) noexcept;
    void deselectAnnotation() noexcept;
    bool beginAnnotation(Tool tool, PointF point, Rgba color = {255, 74, 97, 255},
                         float strokeWidth = 3, int mosaicBlockSize = 8,
                         SpotlightShape spotlightShape = SpotlightShape::Rect);
    void updateAnnotation(PointF point);
    void setAnnotationText(std::wstring text);
    bool commitAnnotation();
    void cancelAnnotation() noexcept;
    bool undo();
    bool redo();
    bool deleteSelected();
    bool clearAnnotations();

    // The caller brackets this call with BeginDraw/EndDraw on a pixel-unit or 96-DPI context.
    // Drawing coordinates are frame pixels. Frame rendering includes the in-progress annotation.
    void renderToD2DContext(ID2D1DeviceContext& context, bool decorations = false);
    std::vector<std::uint8_t> renderFrameToBgra(bool decorations = false);
    // Exports the committed annotations in the current selection. No selection returns an empty vector.
    std::vector<std::uint8_t> exportCroppedPng();

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
    friend class NativeOverlayWindow;
};

// Own and operate the window on the same thread as its engine. The caller pumps Win32 messages.
// The engine must outlive the window.
class NativeOverlayWindow {
public:
    using ConfirmCallback = std::function<void(std::vector<std::uint8_t>, RectF)>;
    using CancelCallback = std::function<void()>;

    explicit NativeOverlayWindow(OverlayEngine& engine, ConfirmCallback onConfirm = {},
                                 CancelCallback onCancel = {});
    ~NativeOverlayWindow();
    NativeOverlayWindow(const NativeOverlayWindow&) = delete;
    NativeOverlayWindow& operator=(const NativeOverlayWindow&) = delete;

    // screenX/screenY are virtual-desktop coordinates. They may be negative when
    // the desktop has a monitor positioned left of or above the primary display.
    void create(int screenX = 0, int screenY = 0, bool visible = true);
    void render();
    void close() noexcept;
    HWND hwnd() const noexcept;
    Tool tool() const noexcept;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

} // namespace suira::overlay
