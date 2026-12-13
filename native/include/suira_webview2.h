#pragma once

#include <Windows.h>

#include <filesystem>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <string_view>

namespace suira {

enum class WindowBackdrop { None, Mica, Acrylic };
enum class WebView2Bootstrap { None, Loader };

struct WindowSpec {
    std::string id;
    std::wstring title = L"Suira";
    std::wstring entryPath = L"/src/index.html";
    std::optional<RECT> bounds; // Outer window bounds in screen pixels.
    WindowBackdrop backdrop = WindowBackdrop::None;
    bool frameless = false;
    bool customTitlebar = false;
    bool roundedCorners = true;
    bool transparent = false;
    bool skipTaskbar = false;
    bool alwaysOnTop = false;
    bool visible = true;
    bool popup = false;
    bool contextMenu = false;
    bool devTools = false;
    bool statusBar = false;
    bool zoomControl = false;
    std::filesystem::path iconPath;
};

struct WebView2Window {
    HWND hwnd;
    bool ready; // The initial document finished loading.
    DWORD browserProcessId; // Zero until the controller is available.
};

struct WebView2Options {
    std::filesystem::path appRoot;
    std::filesystem::path userDataDir;
    bool releaseEnvironmentWhenIdle = true;
    std::function<void(std::string_view windowId, std::string_view jsonUtf8)> onMessage;
    std::function<void(std::string_view windowId)> onReady;
    std::function<void(std::string_view windowId)> onClosed;
    std::function<void(std::string_view windowId, HRESULT error)> onError;
    std::function<void()> onRuntimeUpdate;
};

// Create, use, and destroy the host on a single COM STA UI thread with a Win32 message pump.
// Callback string views are valid for the duration of the call.
class WebView2Host {
public:
    explicit WebView2Host(WebView2Options options);
    ~WebView2Host();
    WebView2Host(const WebView2Host&) = delete;
    WebView2Host& operator=(const WebView2Host&) = delete;

    // The most recent successful bootstrap, or None before the first one.
    WebView2Bootstrap bootstrapMethod() const noexcept;

    // Success accepts the request and creates the HWND. Later failures go to onError.
    HRESULT openWindow(const WindowSpec& spec);
    std::optional<WebView2Window> window(std::string_view id) const;
    HRESULT postMessageJson(std::string_view id, std::string_view jsonUtf8);
    void startWindowDrag(std::string_view id);
    void startWindowResize(std::string_view id, std::string_view edge);
    bool isWindowMaximized(std::string_view id) const;
    bool resetWindowBounds(std::string_view id, int width, int height);
    bool showPopup(std::string_view id, const RECT& bounds);
    bool hidePopup(std::string_view id);
    bool closeWindow(std::string_view id);
    void destroyAll();

private:
    struct State;
    std::shared_ptr<State> state_;
};

using WebView2Manager = WebView2Host;

} // namespace suira
