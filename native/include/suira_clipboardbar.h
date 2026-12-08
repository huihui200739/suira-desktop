#pragma once

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_set>
#include <vector>

namespace suira::clipboardbar {

enum class LayoutOrientation { Horizontal, Vertical };
enum class ItemFilter { All, Text, Image, Link, Pinned };
enum class Theme { Light, Dark };

struct ClipboardItem {
    std::string id;
    std::string kind;
    std::wstring title;
    std::wstring text;
    std::wstring filePath;
    std::wstring sourceApp;
    std::int64_t updatedAt = 0;
    bool pinned = false;
};

struct VisibleRange {
    std::size_t first = 0;
    std::size_t last = 0;
    std::size_t renderedCount = 0;
};

struct Thumbnail {
    unsigned width = 0;
    unsigned height = 0;
    std::vector<std::uint8_t> pixels;
};

class ThumbnailCache {
public:
    explicit ThumbnailCache(std::size_t maxEntries = 64, std::size_t maxBytes = 16 * 1024 * 1024);
    ~ThumbnailCache();

    // Pixels use premultiplied BGRA. The pointer is valid until the entry is evicted or cleared.
    const Thumbnail* get(const std::wstring& path);
    bool contains(const std::wstring& path) const;
    std::size_t entries() const noexcept;
    std::size_t decodedBytes() const noexcept;
    void clear() noexcept;

private:
    struct State;
    std::unique_ptr<State> state_;
};

struct BgraFrame {
    unsigned width = 0;
    unsigned height = 0;
    unsigned stride = 0;
    std::vector<std::uint8_t> pixels;
    VisibleRange range;
};

class ClipboardBarEngine {
public:
    ClipboardBarEngine();
    ~ClipboardBarEngine();

    void setItems(std::vector<ClipboardItem> items);
    // Invalid JSON leaves the existing items and selection intact.
    bool setItemsFromJson(std::string_view json);
    void setFilter(ItemFilter filter);
    void setQuery(std::wstring query);
    void setViewport(float width, float height);
    void setOrientation(LayoutOrientation orientation);
    void setScrollOffset(float offset);
    void scrollBy(float delta);

    ItemFilter filter() const noexcept { return filter_; }
    const std::wstring& query() const noexcept { return query_; }
    LayoutOrientation orientation() const noexcept { return orientation_; }
    float scrollOffset() const noexcept { return scrollOffset_; }
    float viewportWidth() const noexcept { return width_; }
    float viewportHeight() const noexcept { return height_; }
    std::size_t itemCount() const noexcept { return filtered_.size(); }
    const ClipboardItem* itemAt(std::size_t index) const noexcept;
    std::optional<std::size_t> selectedIndex() const noexcept { return selected_; }
    VisibleRange computeVisibleRange() const noexcept;
    std::optional<std::size_t> hitTestCard(float x, float y) const noexcept;

    void selectIndex(std::size_t index);
    void moveSelection(std::ptrdiff_t delta);
    void home();
    void end();
    bool toggleMultiSelect(const std::string& id);
    void ensureSelectedVisible();
    bool isMultiSelected(const std::string& id) const;
    std::size_t multiSelectedCount() const noexcept { return multiSelected_.size(); }
    bool handleKey(unsigned virtualKey);
    void toggleSelectedPin();

    // The host handles persistence and paste, and can refresh items from inside a callback.
    std::function<void(const ClipboardItem&)> onPaste;
    std::function<void(const ClipboardItem&)> onPinToggle;
    std::function<void(const ClipboardItem&)> onDelete;
    std::function<void()> onDismiss;

    HRESULT renderToBgra(unsigned width, unsigned height, Theme theme, BgraFrame& frame);

private:
    friend class NativeClipboardBarWindow;
    void rebuildFilter(const std::string& preserveId);
    std::string selectedId() const;
    float maxScroll() const noexcept;

    std::vector<ClipboardItem> items_;
    std::vector<std::size_t> filtered_;
    std::unordered_set<std::string> ids_;
    std::unordered_set<std::string> multiSelected_;
    std::optional<std::size_t> selected_;
    std::wstring query_;
    ItemFilter filter_ = ItemFilter::All;
    LayoutOrientation orientation_ = LayoutOrientation::Horizontal;
    float width_ = 0;
    float height_ = 0;
    float scrollOffset_ = 0;
    struct RenderState;
    std::unique_ptr<RenderState> render_;
    struct WindowRenderState;
    std::unique_ptr<WindowRenderState> windowRender_;
};

// The HWND and its engine are used on the thread that creates the window.
class NativeClipboardBarWindow {
public:
    explicit NativeClipboardBarWindow(ClipboardBarEngine& engine);
    ~NativeClipboardBarWindow();

    HRESULT create(const RECT& bounds, Theme theme, bool activate = true);
    HRESULT render();
    void destroy() noexcept;
    HWND hwnd() const noexcept;

private:
    struct State;
    std::unique_ptr<State> state_;
};

} // namespace suira::clipboardbar
