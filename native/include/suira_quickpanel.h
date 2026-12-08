#pragma once

#include <Windows.h>

#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace suira::quickpanel {

enum class PanelMode { Actions, Apps };
enum class PanelTheme { Light, Dark };

struct KeyBinding {
    std::string key;
    std::string actionId;
    std::wstring label;
    std::wstring hint;
    std::string category;
    bool bound = false;
};

struct AppItem {
    std::wstring name;
    std::wstring path;
    std::wstring targetPath;
};

struct KeyCapRect {
    std::string key;
    float x, y, w, h;
    int row;
    int col;
};

class NativeQuickPanelWindow;

class QuickPanelEngine {
public:
    QuickPanelEngine();
    ~QuickPanelEngine();
    QuickPanelEngine(const QuickPanelEngine&) = delete;
    QuickPanelEngine& operator=(const QuickPanelEngine&) = delete;

    // Layout and hit-test coordinates are in DIPs. Compact mode keeps all 38 keys.
    const std::vector<KeyCapRect>& layoutKeyCaps(float width, float height, bool compact);
    std::optional<std::string> hitTestKey(float x, float y) const;
    std::optional<std::size_t> hitTestApp(float x, float y) const;
    const std::vector<KeyBinding>& bindings() const noexcept;
    // The override list is relative to defaults. An empty actionId clears that key.
    void setBindings(const std::vector<KeyBinding>& overrides);
    void resetDefaultBindings();

    void setApps(std::vector<AppItem> apps);
    const std::vector<AppItem>& apps() const noexcept;
    const std::vector<std::size_t>& matchingBindings() const noexcept;
    const std::vector<std::size_t>& matchingApps() const noexcept;
    void setQuery(const std::wstring& query);
    const std::wstring& query() const noexcept;
    void setMode(PanelMode mode);
    PanelMode mode() const noexcept;
    bool nextPage();
    bool prevPage();
    std::size_t page() const noexcept;
    std::size_t pageCount() const noexcept;
    void setPeekMode(bool peek);
    bool peekMode() const noexcept;

    // The host can forward keys from its Alt-hold input handler during Peek.
    bool handleKeyPress(wchar_t ch, UINT vk);

    std::function<void(const std::string& actionId, const std::string& key)> onAction;
    std::function<void(const AppItem& app)> onLaunchApp;
    std::function<void()> onDismiss;

    // Call prepareRenderer to initialize graphics before the first show if desired.
    // Frames are packed, top-down BGRA with width * 4 bytes per row.
    HRESULT prepareRenderer(bool forceWarp = false);
    bool usingWarp() const noexcept;
    HRESULT renderToBgra(UINT width, UINT height, PanelTheme theme,
                         std::vector<std::uint8_t>& pixels, bool compact = false);

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
    friend class NativeQuickPanelWindow;
};

// Use the window, its engine, and callbacks on the creating UI thread. Keep this
// object across shows and HWND lifetimes to reuse its graphics device.
class NativeQuickPanelWindow {
public:
    NativeQuickPanelWindow();
    ~NativeQuickPanelWindow();
    NativeQuickPanelWindow(const NativeQuickPanelWindow&) = delete;
    NativeQuickPanelWindow& operator=(const NativeQuickPanelWindow&) = delete;

    // x/y are screen pixels. width/height are DIPs.
    HRESULT create(int x, int y, UINT width = 940, UINT height = 380);
    HRESULT show();
    void hide();
    void destroy();
    HWND hwnd() const noexcept;
    QuickPanelEngine& engine() noexcept;
    void setTheme(PanelTheme theme);
    void setCompact(bool compact);
    void setPeekMode(bool peek);
    void refresh();

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace suira::quickpanel
