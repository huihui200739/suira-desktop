#include "suira_webview2.h"
#include "suira_webview2_abi.h"

#include <dwmapi.h>
#include <windowsx.h>
#include <wrl/client.h>

#include <algorithm>
#include <atomic>
#include <climits>
#include <fstream>
#include <iterator>
#include <map>
#include <new>
#include <utility>

namespace suira {
namespace {

using namespace webview2_abi;
using Microsoft::WRL::ComPtr;
namespace fs = std::filesystem;

constexpr wchar_t kHost[] = L"suira.app";
constexpr std::wstring_view kOrigin = L"https://suira.app/";
constexpr wchar_t kWindowClass[] = L"Suira.WebView2";
constexpr UINT kProcessFailedMessage = WM_APP + 0x2D1;
constexpr UINT kPopupRecycleDelayMs = 20'000;
constexpr auto kProgrammaticFocus = static_cast<COREWEBVIEW2_MOVE_FOCUS_REASON>(0);
fs::path adjacentLoader() {
    std::wstring filename(32768, L'\0');
    const DWORD length = GetModuleFileNameW(nullptr, filename.data(), static_cast<DWORD>(filename.size()));
    if (!length || length >= filename.size()) return {};
    filename.resize(length);
    return fs::path(filename).parent_path() / L"WebView2Loader.dll";
}

using EnvironmentHandler = ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler;
using CreateEnvironment = HRESULT(STDAPICALLTYPE*)(PCWSTR, PCWSTR, ICoreWebView2EnvironmentOptions*, EnvironmentHandler*);

HRESULT bootstrap(const fs::path& dll, const fs::path& profile, EnvironmentHandler* handler) {
    if (!dll.is_absolute()) return HRESULT_FROM_WIN32(ERROR_MOD_NOT_FOUND);
    HMODULE module = LoadLibraryExW(dll.c_str(), nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
    if (!module) return HRESULT_FROM_WIN32(GetLastError());
    const auto symbol = GetProcAddress(module, "CreateCoreWebView2EnvironmentWithOptions");
    if (!symbol) {
        const auto error = HRESULT_FROM_WIN32(GetLastError());
        FreeLibrary(module);
        return error;
    }

    // Runtime callbacks and COM objects can outlive a window, even after cancellation.
    HMODULE pinned = nullptr;
    const BOOL pinnedOk = GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_PIN,
        reinterpret_cast<LPCWSTR>(symbol), &pinned);
    const auto result = pinnedOk ? S_OK : HRESULT_FROM_WIN32(GetLastError());
    FreeLibrary(module);
    if (FAILED(result)) return result;

    // GetProcAddress returns FARPROC regardless of the export signature.
#pragma warning(suppress : 4191)
    return reinterpret_cast<CreateEnvironment>(symbol)(nullptr, profile.c_str(), nullptr, handler);
}

template<class Interface, class Fn, class... Args>
class Handler final : public Interface {
public:
    explicit Handler(Fn fn) : fn_(std::move(fn)) {}

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID iid, void** out) override {
        if (!out) return E_POINTER;
        *out = nullptr;
        if (iid != __uuidof(Interface) && iid != __uuidof(IUnknown)) return E_NOINTERFACE;
        *out = static_cast<Interface*>(this);
        AddRef();
        return S_OK;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
    ULONG STDMETHODCALLTYPE Release() override {
        const auto remaining = --refs_;
        if (!remaining) delete this;
        return remaining;
    }
    HRESULT STDMETHODCALLTYPE Invoke(Args... args) noexcept override {
        AddRef();
        HRESULT result;
        try { result = fn_(args...); }
        catch (const std::bad_alloc&) { result = E_OUTOFMEMORY; }
        catch (...) { result = E_FAIL; }
        Release();
        return result;
    }

private:
    std::atomic<ULONG> refs_{1};
    Fn fn_;
};

template<class Interface, class Fn, class... Args>
ComPtr<Interface> makeHandler(Fn fn, HRESULT (STDMETHODCALLTYPE Interface::*)(Args...) = &Interface::Invoke) {
    ComPtr<Interface> handler;
    handler.Attach(new Handler<Interface, Fn, Args...>(std::move(fn)));
    return handler;
}

std::wstring widen(std::string_view text) {
    if (text.empty() || text.size() > INT_MAX || text.find('\0') != std::string_view::npos) return {};
    const auto size = static_cast<int>(text.size());
    const int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), size, nullptr, 0);
    std::wstring wide(length, L'\0');
    if (length) MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), size, wide.data(), length);
    return wide;
}

std::string narrow(const wchar_t* text) {
    const int length = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text, -1, nullptr, 0, nullptr, nullptr);
    if (length <= 1) return {};
    std::string bytes(length, '\0');
    WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text, -1, bytes.data(), length, nullptr, nullptr);
    bytes.pop_back();
    return bytes;
}

struct TaskString {
    wchar_t* value = nullptr;
    ~TaskString() { CoTaskMemFree(value); }
    bool isLocal() const { return value && std::wstring_view(value).starts_with(kOrigin); }
};

HRESULT readBridge(const fs::path& root, std::wstring& bridge) {
    std::ifstream input(root / L"src/webview2-bridge.js", std::ios::binary);
    if (!input) return HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND);
    std::string bytes{std::istreambuf_iterator<char>(input), std::istreambuf_iterator<char>()};
    if (input.bad()) return HRESULT_FROM_WIN32(ERROR_READ_FAULT);
    if (bytes.starts_with("\xef\xbb\xbf")) bytes.erase(0, 3);
    bridge = widen(bytes);
    return bridge.empty() ? HRESULT_FROM_WIN32(ERROR_INVALID_DATA) : S_OK;
}

bool isSystemDarkMode() {
    DWORD light = 1;
    DWORD bytes = sizeof(light);
    if (RegGetValueW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
        L"AppsUseLightTheme", RRF_RT_REG_DWORD, nullptr, &light, &bytes) != ERROR_SUCCESS) return false;
    return light == 0;
}

int dpiMetric(HWND hwnd, int index) {
    const UINT dpi = GetDpiForWindow(hwnd);
    if (dpi) return GetSystemMetricsForDpi(index, dpi);
    return GetSystemMetrics(index);
}

void applyMaterial(HWND hwnd, const WindowSpec& spec) {
    const auto corners = spec.roundedCorners ? DWMWCP_ROUND : DWMWCP_DONOTROUND;
    DwmSetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, &corners, sizeof(corners));
    const BOOL darkMode = isSystemDarkMode() ? TRUE : FALSE;
    constexpr DWORD kImmersiveDarkMode = 20;
    DwmSetWindowAttribute(hwnd, kImmersiveDarkMode, &darkMode, sizeof(darkMode));
    if (spec.backdrop != WindowBackdrop::None) {
        const auto backdrop = spec.backdrop == WindowBackdrop::Mica ? DWMSBT_MAINWINDOW : DWMSBT_TRANSIENTWINDOW;
        DwmSetWindowAttribute(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, &backdrop, sizeof(backdrop));
    }
    if (spec.transparent || spec.backdrop != WindowBackdrop::None) {
        const MARGINS margins{-1, -1, -1, -1};
        DwmExtendFrameIntoClientArea(hwnd, &margins);
    } else if (spec.customTitlebar) {
        const MARGINS margins{0, 0, 1, 0};
        DwmExtendFrameIntoClientArea(hwnd, &margins);
    }
}

} // namespace

struct WebView2Host::State : std::enable_shared_from_this<State> {
    explicit State(WebView2Options config) : options(std::move(config)) {}

    struct Window {
        std::weak_ptr<State> owner;
        WindowSpec spec;
        std::wstring bridge;
        HWND hwnd = nullptr;
        HICON iconBig = nullptr;
        HICON iconSmall = nullptr;
        bool attaching = false;
        bool ready = false;
        bool showRequested = false;
        bool hidingPopup = false;
        bool closing = false;
        UINT_PTR recycleTimer = 0;
        UINT_PTR recycleTimerSequence = 0;
        bool processFailedRegistered = false;
        EventRegistrationToken processFailedToken{};
        EventRegistrationToken windowCloseToken{};
        bool windowCloseRegistered = false;
        UINT32 browserProcessId = 0;
        ComPtr<ICoreWebView2Controller> controller;
        ComPtr<ICoreWebView2> web;

        void releaseIcons() noexcept {
            if (iconBig) {
                DestroyIcon(iconBig);
                iconBig = nullptr;
            }
            if (iconSmall) {
                DestroyIcon(iconSmall);
                iconSmall = nullptr;
            }
        }

        HRESULT resize() const {
            RECT client{};
            if (!GetClientRect(hwnd, &client)) return HRESULT_FROM_WIN32(GetLastError());
            return controller->put_Bounds(client);
        }
    };

    WebView2Options options;
    std::map<std::string, std::shared_ptr<Window>, std::less<>> windows;
    ComPtr<ICoreWebView2Environment> environment;
    EventRegistrationToken runtimeUpdateToken{};
    bool runtimeUpdateRegistered = false;
    unsigned int pendingControllers = 0;
    bool creatingEnvironment = false;
    unsigned int attempt = 0;
    WebView2Bootstrap method = WebView2Bootstrap::None;

    static LRESULT CALLBACK windowProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
        if (msg == WM_NCCREATE) {
            const auto create = reinterpret_cast<const CREATESTRUCTW*>(lp);
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(create->lpCreateParams));
        }
        const auto window = reinterpret_cast<Window*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
        if (!window) return DefWindowProcW(hwnd, msg, wp, lp);
        switch (msg) {
        case WM_NCCALCSIZE:
            if (window->spec.customTitlebar && wp == TRUE && lp) {
                auto* params = reinterpret_cast<NCCALCSIZE_PARAMS*>(lp);
                const LONG originalTop = params->rgrc[0].top;
                const LRESULT result = DefWindowProcW(hwnd, msg, wp, lp);
                if (IsZoomed(hwnd)) {
                    const int frameY = dpiMetric(hwnd, SM_CYSIZEFRAME) + dpiMetric(hwnd, SM_CXPADDEDBORDER);
                    params->rgrc[0].top = originalTop + frameY;
                } else {
                    params->rgrc[0].top = originalTop;
                }
                return result;
            }
            break;
        case WM_NCACTIVATE:
            if (window->spec.customTitlebar) {
                return DefWindowProcW(hwnd, msg, wp, static_cast<LPARAM>(-1));
            }
            break;
        case WM_NCHITTEST:
            if (window->spec.customTitlebar && !IsZoomed(hwnd)) {
                const LRESULT hit = DefWindowProcW(hwnd, msg, wp, lp);
                if (hit != HTCLIENT) return hit;
                RECT rect{};
                if (GetWindowRect(hwnd, &rect)) {
                    const int x = GET_X_LPARAM(lp);
                    const int y = GET_Y_LPARAM(lp);
                    const int border = (std::max)(6, dpiMetric(hwnd, SM_CYSIZEFRAME) + dpiMetric(hwnd, SM_CXPADDEDBORDER));
                    if (y >= rect.top && y < rect.top + border) {
                        if (x < rect.left + border * 2) return HTTOPLEFT;
                        if (x >= rect.right - border * 2) return HTTOPRIGHT;
                        return HTTOP;
                    }
                }
                return HTCLIENT;
            }
            break;
        case WM_GETMINMAXINFO:
            if (window->spec.customTitlebar && lp) {
                auto* info = reinterpret_cast<MINMAXINFO*>(lp);
                const UINT dpi = GetDpiForWindow(hwnd);
                const int scale = dpi ? static_cast<int>(dpi) : 96;
                info->ptMinTrackSize.x = MulDiv(720, scale, 96);
                info->ptMinTrackSize.y = MulDiv(500, scale, 96);
                return 0;
            }
            break;
        case WM_CLOSE:
            if (auto state = window->owner.lock()) {
                if (window->spec.popup) state->hidePopup(window->spec.id);
                else state->close(window->spec.id);
            }
            return 0;
        case WM_ACTIVATE:
            if (window->spec.popup && LOWORD(wp) == WA_INACTIVE && window->showRequested && !window->hidingPopup) {
                if (auto state = window->owner.lock()) state->hidePopup(window->spec.id);
            }
            break;
        case WM_KILLFOCUS:
            if (window->spec.popup && window->showRequested && !window->hidingPopup) {
                const auto next = reinterpret_cast<HWND>(wp);
                const bool remainsInside = next && GetAncestor(next, GA_ROOT) == hwnd;
                if (!remainsInside) {
                    if (auto state = window->owner.lock()) state->hidePopup(window->spec.id);
                }
            }
            break;
        case WM_TIMER:
            if (window->spec.popup && window->recycleTimer == static_cast<UINT_PTR>(wp)) {
                const auto timer = std::exchange(window->recycleTimer, 0);
                KillTimer(hwnd, timer);
                if (!window->showRequested) {
                    if (auto state = window->owner.lock()) state->close(window->spec.id);
                }
                return 0;
            }
            break;
        case kProcessFailedMessage:
            if (auto state = window->owner.lock()) {
                const auto found = state->windows.find(window->spec.id);
                if (found != state->windows.end()) {
                    state->fail(found->second, HRESULT_FROM_WIN32(ERROR_PROCESS_ABORTED));
                }
            }
            return 0;
        case WM_NCDESTROY:
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            window->releaseIcons();
            if (window->hwnd == hwnd) {
                window->hwnd = nullptr;
                if (auto state = window->owner.lock()) state->close(window->spec.id);
            }
            break;
        case WM_SIZE:
            if (window->controller) {
                BOOL visible = wp != SIZE_MINIMIZED && IsWindowVisible(hwnd);
                if (window->spec.popup && !window->showRequested) visible = FALSE;
                window->controller->put_IsVisible(visible);
                if (wp != SIZE_MINIMIZED) window->resize();
            }
            break;
        case WM_SHOWWINDOW:
            if (window->controller) {
                BOOL visible = wp && !IsIconic(hwnd);
                if (window->spec.popup && !window->showRequested) visible = FALSE;
                window->controller->put_IsVisible(visible);
            }
            break;
        case WM_MOVE:
            if (window->controller) window->controller->NotifyParentWindowPositionChanged();
            break;
        case WM_DPICHANGED: {
            const auto bounds = reinterpret_cast<const RECT*>(lp);
            SetWindowPos(hwnd, nullptr, bounds->left, bounds->top, bounds->right - bounds->left,
                bounds->bottom - bounds->top, SWP_NOACTIVATE | SWP_NOZORDER);
            if (window->controller) window->resize();
            return 0;
        }
        }
        return DefWindowProcW(hwnd, msg, wp, lp);
    }

    HRESULT createWindow(const std::shared_ptr<Window>& window) {
        const auto module = GetModuleHandleW(nullptr);
        WNDCLASSW windowClass{};
        windowClass.lpfnWndProc = windowProc;
        windowClass.hInstance = module;
        windowClass.hCursor = LoadCursorW(nullptr, MAKEINTRESOURCEW(32512));
        windowClass.lpszClassName = kWindowClass;
        if (!RegisterClassW(&windowClass) && GetLastError() != ERROR_CLASS_ALREADY_EXISTS) {
            return HRESULT_FROM_WIN32(GetLastError());
        }

        const auto& spec = window->spec;
        const DWORD style = spec.frameless ? WS_POPUP : WS_OVERLAPPEDWINDOW;
        DWORD exStyle = spec.skipTaskbar ? WS_EX_TOOLWINDOW : WS_EX_APPWINDOW;
        if (spec.alwaysOnTop) exStyle |= WS_EX_TOPMOST;
        const auto bounds = spec.bounds.value_or(RECT{spec.frameless ? 100 : CW_USEDEFAULT,
            spec.frameless ? 100 : CW_USEDEFAULT, 0, 0});
        window->hwnd = CreateWindowExW(exStyle, kWindowClass, spec.title.c_str(), style | WS_CLIPCHILDREN,
            bounds.left, bounds.top, spec.bounds ? bounds.right - bounds.left : 960,
            spec.bounds ? bounds.bottom - bounds.top : 640, nullptr, nullptr, module, window.get());
        if (!window->hwnd) return HRESULT_FROM_WIN32(GetLastError());
        const fs::path iconFile = !spec.iconPath.empty() ? spec.iconPath : (options.appRoot / L"assets/icon.ico");
        std::error_code iconErr;
        if (fs::is_regular_file(iconFile, iconErr)) {
            window->iconBig = static_cast<HICON>(LoadImageW(nullptr, iconFile.c_str(), IMAGE_ICON,
                dpiMetric(window->hwnd, SM_CXICON), dpiMetric(window->hwnd, SM_CYICON), LR_LOADFROMFILE));
            window->iconSmall = static_cast<HICON>(LoadImageW(nullptr, iconFile.c_str(), IMAGE_ICON,
                dpiMetric(window->hwnd, SM_CXSMICON), dpiMetric(window->hwnd, SM_CYSMICON), LR_LOADFROMFILE));
            if (window->iconBig) SendMessageW(window->hwnd, WM_SETICON, ICON_BIG, reinterpret_cast<LPARAM>(window->iconBig));
            if (window->iconSmall) SendMessageW(window->hwnd, WM_SETICON, ICON_SMALL, reinterpret_cast<LPARAM>(window->iconSmall));
        }
        applyMaterial(window->hwnd, spec);
        if (spec.customTitlebar) {
            SetWindowPos(window->hwnd, nullptr, 0, 0, 0, 0,
                SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
        }
        return S_OK;
    }

    void releaseIfIdle() {
        if (!options.releaseEnvironmentWhenIdle || !windows.empty() || pendingControllers) return;
        if (environment && runtimeUpdateRegistered) {
            environment->remove_NewBrowserVersionAvailable(runtimeUpdateToken);
            runtimeUpdateRegistered = false;
        }
        environment.Reset();
    }

    void cancelPopupRecycle(const std::shared_ptr<Window>& window) {
        if (!window->recycleTimer) return;
        if (window->hwnd) KillTimer(window->hwnd, window->recycleTimer);
        window->recycleTimer = 0;
    }

    bool schedulePopupRecycle(const std::shared_ptr<Window>& window) {
        if (!window->hwnd || !IsWindow(window->hwnd)) return false;
        if (window->recycleTimer) return true;
        if (++window->recycleTimerSequence == 0) ++window->recycleTimerSequence;
        const auto timer = SetTimer(window->hwnd, window->recycleTimerSequence, kPopupRecycleDelayMs, nullptr);
        if (!timer) return false;
        window->recycleTimer = timer;
        return true;
    }

    HRESULT present(const std::shared_ptr<Window>& window, bool focus) {
        if (!window->hwnd || !IsWindow(window->hwnd) || !window->controller) return E_PENDING;
        HRESULT hr = window->controller->put_IsVisible(TRUE);
        if (FAILED(hr)) return hr;
        ShowWindow(window->hwnd, SW_SHOWNORMAL);
        if (!focus) return S_OK;
        SetForegroundWindow(window->hwnd);
        SetFocus(window->hwnd);
        return window->controller->MoveFocus(kProgrammaticFocus);
    }

    bool hidePopup(const std::shared_ptr<Window>& window) {
        if (!window || !window->spec.popup || window->closing) return false;
        window->showRequested = false;
        window->hidingPopup = true;
        if (window->controller) window->controller->put_IsVisible(FALSE);
        if (window->hwnd) ShowWindow(window->hwnd, SW_HIDE);
        window->hidingPopup = false;
        schedulePopupRecycle(window);
        return true;
    }

    bool hidePopup(std::string_view id) {
        const auto found = windows.find(id);
        return found != windows.end() && hidePopup(found->second);
    }

    bool close(std::string_view id) {
        const auto found = windows.find(id);
        if (found == windows.end()) return false;
        auto window = found->second;
        if (window->closing) return false;
        window->closing = true;
        window->showRequested = false;
        cancelPopupRecycle(window);
        windows.erase(found);
        if (window->web && window->processFailedRegistered) {
            window->web->remove_ProcessFailed(window->processFailedToken);
            window->processFailedRegistered = false;
        }
        if (window->web && window->windowCloseRegistered) {
            window->web->remove_WindowCloseRequested(window->windowCloseToken);
            window->windowCloseRegistered = false;
        }
        if (window->controller) window->controller->Close();
        window->web.Reset();
        window->controller.Reset();
        if (const auto hwnd = std::exchange(window->hwnd, nullptr)) {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            DestroyWindow(hwnd);
        }
        window->releaseIcons();
        releaseIfIdle();
        if (options.onClosed) options.onClosed(window->spec.id);
        return true;
    }

    void fail(const std::shared_ptr<Window>& window, HRESULT error) {
        if (window->hwnd && close(window->spec.id) && options.onError) options.onError(window->spec.id, error);
    }

    void failPending(HRESULT error) {
        creatingEnvironment = false;
        const auto failed = windows;
        for (const auto& [id, window] : failed) fail(window, error);
    }

    void environmentComplete(unsigned int token, HRESULT error, ICoreWebView2Environment* result) {
        if (!creatingEnvironment || token != attempt) return;
        if (FAILED(error) || !result) {
            failPending(FAILED(error) ? error : E_POINTER);
            return;
        }
        method = WebView2Bootstrap::Loader;
        environment = result;
        creatingEnvironment = false;
        if (options.onRuntimeUpdate) {
            const auto update = makeHandler<ICoreWebView2NewBrowserVersionAvailableEventHandler>(
                [weak = weak_from_this()](ICoreWebView2Environment*, IUnknown*) {
                    if (auto state = weak.lock(); state && state->options.onRuntimeUpdate) {
                        state->options.onRuntimeUpdate();
                    }
                    return S_OK;
                }, &ICoreWebView2NewBrowserVersionAvailableEventHandler::Invoke);
            runtimeUpdateRegistered = SUCCEEDED(environment->add_NewBrowserVersionAvailable(
                update.Get(), &runtimeUpdateToken));
        }
        // Reacquire the next window after each attach because a failure callback can mutate the map.
        while (true) {
            auto next = std::find_if(windows.begin(), windows.end(), [](const auto& entry) { return !entry.second->attaching; });
            if (next == windows.end()) break;
            attach(next->second);
        }
        releaseIfIdle();
    }

    void startEnvironment() {
        creatingEnvironment = true;
        const auto dll = adjacentLoader();
        std::error_code fileError;
        if (!dll.is_absolute() || !fs::is_regular_file(dll, fileError)) {
            failPending(HRESULT_FROM_WIN32(ERROR_MOD_NOT_FOUND));
            return;
        }

        const auto token = ++attempt;
        const auto handler = makeHandler<EnvironmentHandler>([weak = weak_from_this(), token]
            (HRESULT status, ICoreWebView2Environment* result) {
            if (auto state = weak.lock()) state->environmentComplete(token, status, result);
            return S_OK;
        }, &EnvironmentHandler::Invoke);
        const auto error = bootstrap(dll, options.userDataDir / L"WebView2", handler.Get());
        if (FAILED(error) && token == attempt && creatingEnvironment) failPending(error);
    }

    void attach(std::shared_ptr<Window> window) {
        const auto handler = makeHandler<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
            [owner = weak_from_this(), target = std::weak_ptr<Window>(window)](HRESULT error, ICoreWebView2Controller* result) {
                if (auto state = owner.lock()) {
                    --state->pendingControllers;
                    if (auto targetWindow = target.lock(); targetWindow && targetWindow->hwnd && !targetWindow->closing) {
                        const auto current = state->windows.find(targetWindow->spec.id);
                        if (current == state->windows.end() || current->second != targetWindow) {
                            if (result) result->Close();
                            state->releaseIfIdle();
                            return S_OK;
                        }
                        if (SUCCEEDED(error)) error = result ? state->configure(targetWindow, result) : E_POINTER;
                        if (FAILED(error)) state->fail(targetWindow, error);
                    } else if (result) {
                        result->Close();
                    }
                    state->releaseIfIdle();
                } else if (result) {
                    result->Close();
                }
                return S_OK;
            }, &ICoreWebView2CreateCoreWebView2ControllerCompletedHandler::Invoke);
        window->attaching = true;
        ++pendingControllers;
        auto activeEnvironment = environment;
        const auto status = activeEnvironment->CreateCoreWebView2Controller(window->hwnd, handler.Get());
        if (FAILED(status)) {
            --pendingControllers;
            fail(window, status);
            releaseIfIdle();
        }
    }

    HRESULT configure(const std::shared_ptr<Window>& window, ICoreWebView2Controller* controller) {
        window->controller = controller;
        HRESULT hr = controller->put_IsVisible(FALSE);
        if (FAILED(hr)) return hr;
        hr = window->resize();
        if (FAILED(hr)) return hr;
        if (window->spec.transparent || window->spec.backdrop != WindowBackdrop::None) {
            ComPtr<ICoreWebView2Controller2> controller2;
            hr = window->controller.As(&controller2);
            if (FAILED(hr)) return hr;
            hr = controller2->put_DefaultBackgroundColor({0, 0, 0, 0});
            if (FAILED(hr)) return hr;
        }
        hr = controller->get_CoreWebView2(&window->web);
        if (FAILED(hr)) return hr;
        auto web = window->web;
        web->get_BrowserProcessId(&window->browserProcessId);
        ComPtr<ICoreWebView2Settings> settings;
        hr = web->get_Settings(&settings);
        if (FAILED(hr)) return hr;
        const auto& spec = window->spec;
        for (const auto& [setter, enabled] : {
                 std::pair{&ICoreWebView2Settings::put_IsWebMessageEnabled, true},
                 std::pair{&ICoreWebView2Settings::put_AreHostObjectsAllowed, false},
                 std::pair{&ICoreWebView2Settings::put_AreDefaultContextMenusEnabled, spec.contextMenu},
                 std::pair{&ICoreWebView2Settings::put_AreDevToolsEnabled, spec.devTools},
                 std::pair{&ICoreWebView2Settings::put_IsStatusBarEnabled, spec.statusBar},
                 std::pair{&ICoreWebView2Settings::put_IsZoomControlEnabled, spec.zoomControl}}) {
            hr = ((*settings.Get()).*setter)(enabled);
            if (FAILED(hr)) return hr;
        }
        ComPtr<ICoreWebView2_3> web3;
        hr = web.As(&web3);
        if (FAILED(hr)) return hr;
        hr = web3->SetVirtualHostNameToFolderMapping(kHost, options.appRoot.c_str(), COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_DENY);
        if (FAILED(hr)) return hr;

        hr = installEvents(window, web.Get());
        if (FAILED(hr)) return hr;
        const auto preload = makeHandler<ICoreWebView2AddScriptToExecuteOnDocumentCreatedCompletedHandler>(
            [target = std::weak_ptr<Window>(window)](HRESULT error, LPCWSTR) {
                const auto active = target.lock();
                if (!active || !active->hwnd) return S_OK;
                if (const auto state = active->owner.lock()) {
                    if (SUCCEEDED(error)) {
                        const auto url = std::wstring(kOrigin) + active->spec.entryPath.substr(1);
                        error = active->web->Navigate(url.c_str());
                    }
                    if (FAILED(error)) state->fail(active, error);
                }
                return S_OK;
            }, &ICoreWebView2AddScriptToExecuteOnDocumentCreatedCompletedHandler::Invoke);
        return web->AddScriptToExecuteOnDocumentCreated(window->bridge.c_str(), preload.Get());
    }

    HRESULT installEvents(const std::shared_ptr<Window>& window, ICoreWebView2* web) {
        EventRegistrationToken token{};
        const auto navigation = makeHandler<ICoreWebView2NavigationStartingEventHandler>(
            [](ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs* args) {
                TaskString uri;
                if (FAILED(args->get_Uri(&uri.value)) || !uri.isLocal()) return args->put_Cancel(TRUE);
                return S_OK;
            }, &ICoreWebView2NavigationStartingEventHandler::Invoke);
        HRESULT hr = web->add_NavigationStarting(navigation.Get(), &token);
        if (FAILED(hr)) return hr;
        hr = web->add_FrameNavigationStarting(navigation.Get(), &token);
        if (FAILED(hr)) return hr;
        const auto popup = makeHandler<ICoreWebView2NewWindowRequestedEventHandler>(
            [](ICoreWebView2*, ICoreWebView2NewWindowRequestedEventArgs* args) { return args->put_Handled(TRUE); },
            &ICoreWebView2NewWindowRequestedEventHandler::Invoke);
        hr = web->add_NewWindowRequested(popup.Get(), &token);
        if (FAILED(hr)) return hr;

        const std::weak_ptr<Window> target(window);
        const auto loaded = makeHandler<ICoreWebView2NavigationCompletedEventHandler>(
            [target](ICoreWebView2*, ICoreWebView2NavigationCompletedEventArgs* args) {
                const auto active = target.lock();
                if (!active || !active->hwnd || active->ready) return S_OK;
                BOOL success = FALSE;
                auto error = args->get_IsSuccess(&success);
                if (SUCCEEDED(error) && !success) error = HRESULT_FROM_WIN32(ERROR_BAD_NET_RESP);
                if (const auto state = active->owner.lock()) {
                    if (SUCCEEDED(error) && active->showRequested) {
                        error = state->present(active, active->spec.popup);
                    }
                    if (SUCCEEDED(error)) {
                        active->ready = true;
                        if (state->options.onReady) state->options.onReady(active->spec.id);
                    } else {
                        state->fail(active, error);
                    }
                }
                return S_OK;
            }, &ICoreWebView2NavigationCompletedEventHandler::Invoke);
        hr = web->add_NavigationCompleted(loaded.Get(), &token);
        if (FAILED(hr)) return hr;
        const auto processFailed = makeHandler<ICoreWebView2ProcessFailedEventHandler>(
            [target](ICoreWebView2*, ICoreWebView2ProcessFailedEventArgs*) {
                const auto active = target.lock();
                if (active && active->hwnd) PostMessageW(active->hwnd, kProcessFailedMessage, 0, 0);
                return S_OK;
            }, &ICoreWebView2ProcessFailedEventHandler::Invoke);
        hr = web->add_ProcessFailed(processFailed.Get(), &window->processFailedToken);
        if (FAILED(hr)) return hr;
        window->processFailedRegistered = true;
        const auto closeRequested = makeHandler<ICoreWebView2WindowCloseRequestedEventHandler>(
            [target](ICoreWebView2*, IUnknown*) {
                const auto active = target.lock();
                if (active && active->hwnd) PostMessageW(active->hwnd, WM_CLOSE, 0, 0);
                return S_OK;
            }, &ICoreWebView2WindowCloseRequestedEventHandler::Invoke);
        hr = web->add_WindowCloseRequested(closeRequested.Get(), &window->windowCloseToken);
        if (FAILED(hr)) return hr;
        window->windowCloseRegistered = true;
        const auto message = makeHandler<ICoreWebView2WebMessageReceivedEventHandler>(
            [target](ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs* args) {
                const auto active = target.lock();
                if (!active || !active->hwnd) return S_OK;
                const auto state = active->owner.lock();
                if (!state || !state->options.onMessage) return S_OK;
                TaskString source;
                if (FAILED(args->get_Source(&source.value)) || !source.isLocal()) return S_OK;
                TaskString json;
                const auto error = args->get_WebMessageAsJson(&json.value);
                if (FAILED(error) || !json.value) return FAILED(error) ? error : E_POINTER;
                state->options.onMessage(active->spec.id, narrow(json.value));
                return S_OK;
            }, &ICoreWebView2WebMessageReceivedEventHandler::Invoke);
        return web->add_WebMessageReceived(message.Get(), &token);
    }
};

WebView2Host::WebView2Host(WebView2Options options) : state_(std::make_shared<State>(std::move(options))) {}
WebView2Host::~WebView2Host() { destroyAll(); }

WebView2Bootstrap WebView2Host::bootstrapMethod() const noexcept { return state_->method; }

HRESULT WebView2Host::openWindow(const WindowSpec& spec) {
    auto state = state_;
    if (spec.id.empty() || !state->options.appRoot.is_absolute() || !state->options.userDataDir.is_absolute() ||
        spec.entryPath.size() < 2 || spec.entryPath.front() != L'/' || spec.entryPath[1] == L'/' ||
        spec.entryPath.find(L'\\') != std::wstring::npos || spec.entryPath.find(L'\0') != std::wstring::npos) return E_INVALIDARG;
    if (spec.bounds && (spec.bounds->left >= spec.bounds->right || spec.bounds->top >= spec.bounds->bottom ||
        static_cast<long long>(spec.bounds->right) - spec.bounds->left > INT_MAX ||
        static_cast<long long>(spec.bounds->bottom) - spec.bounds->top > INT_MAX)) return E_INVALIDARG;
    if (state->windows.contains(spec.id)) return HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS);

    auto window = std::make_shared<State::Window>();
    window->owner = state;
    window->spec = spec;
    window->showRequested = !spec.popup && spec.visible;
    auto hr = readBridge(state->options.appRoot, window->bridge);
    if (FAILED(hr)) return hr;
    state->windows.emplace(spec.id, window);
    hr = state->createWindow(window);
    if (FAILED(hr)) {
        state->windows.erase(spec.id);
        return hr;
    }
    if (state->environment) state->attach(window);
    else if (!state->creatingEnvironment) state->startEnvironment();
    return S_OK;
}

std::optional<WebView2Window> WebView2Host::window(std::string_view id) const {
    const auto found = state_->windows.find(id);
    if (found == state_->windows.end()) return std::nullopt;
    const auto& window = *found->second;
    return WebView2Window{window.hwnd, window.ready, window.browserProcessId};
}

HRESULT WebView2Host::postMessageJson(std::string_view id, std::string_view jsonUtf8) {
    const auto found = state_->windows.find(id);
    if (found == state_->windows.end()) return HRESULT_FROM_WIN32(ERROR_NOT_FOUND);
    const auto web = found->second->web;
    if (!web) return E_PENDING;
    TaskString source;
    const auto hr = web->get_Source(&source.value);
    if (FAILED(hr)) return hr;
    if (!source.isLocal()) return E_ACCESSDENIED;
    const auto json = widen(jsonUtf8);
    if (json.empty()) return E_INVALIDARG;
    return web->PostWebMessageAsJson(json.c_str());
}

bool WebView2Host::closeWindow(std::string_view id) { return state_->close(id); }

void WebView2Host::startWindowDrag(std::string_view id) {
    const auto found = state_->windows.find(id);
    if (found == state_->windows.end() || !found->second->hwnd) return;
    ReleaseCapture();
    SendMessageW(found->second->hwnd, WM_NCLBUTTONDOWN, HTCAPTION, 0);
}

void WebView2Host::startWindowResize(std::string_view id, std::string_view edge) {
    const auto found = state_->windows.find(id);
    if (found == state_->windows.end() || !found->second->hwnd || IsZoomed(found->second->hwnd)) return;
    WPARAM hit = 0;
    if (edge == "n") hit = HTTOP;
    else if (edge == "s") hit = HTBOTTOM;
    else if (edge == "e") hit = HTRIGHT;
    else if (edge == "w") hit = HTLEFT;
    else if (edge == "ne") hit = HTTOPRIGHT;
    else if (edge == "nw") hit = HTTOPLEFT;
    else if (edge == "se") hit = HTBOTTOMRIGHT;
    else if (edge == "sw") hit = HTBOTTOMLEFT;
    if (!hit) return;
    ReleaseCapture();
    SendMessageW(found->second->hwnd, WM_NCLBUTTONDOWN, hit, 0);
}

bool WebView2Host::isWindowMaximized(std::string_view id) const {
    const auto found = state_->windows.find(id);
    if (found == state_->windows.end() || !found->second->hwnd) return false;
    return IsZoomed(found->second->hwnd) != FALSE;
}

bool WebView2Host::resetWindowBounds(std::string_view id, int width, int height) {
    const auto found = state_->windows.find(id);
    if (found == state_->windows.end() || !found->second->hwnd) return false;
    const HWND hwnd = found->second->hwnd;
    if (IsZoomed(hwnd) || IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
    MONITORINFO monitor{};
    monitor.cbSize = sizeof(monitor);
    RECT work{0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)};
    if (const HMONITOR mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST); mon && GetMonitorInfoW(mon, &monitor)) {
        work = monitor.rcWork;
    }
    const int availW = (std::max)(720, static_cast<int>(work.right - work.left));
    const int availH = (std::max)(500, static_cast<int>(work.bottom - work.top));
    const int clampedW = (std::min)(width, availW);
    const int clampedH = (std::min)(height, availH);
    const int left = work.left + (std::max)(0, (availW - clampedW) / 2);
    const int top = work.top + (std::max)(0, (availH - clampedH) / 2);
    return SetWindowPos(hwnd, nullptr, left, top, clampedW, clampedH, SWP_NOZORDER | SWP_NOACTIVATE) != FALSE;
}

bool WebView2Host::showPopup(std::string_view id, const RECT& bounds) {
    const auto found = state_->windows.find(id);
    if (found == state_->windows.end() || !found->second->spec.popup ||
        bounds.left >= bounds.right || bounds.top >= bounds.bottom ||
        static_cast<long long>(bounds.right) - bounds.left > INT_MAX ||
        static_cast<long long>(bounds.bottom) - bounds.top > INT_MAX) return false;
    const auto& window = found->second;
    if (window->closing || !window->hwnd || !IsWindow(window->hwnd)) return false;
    const auto oldBounds = window->spec.bounds;
    const bool wasRequested = window->showRequested;
    const bool hadRecycleTimer = window->recycleTimer != 0;
    window->spec.bounds = bounds;
    state_->cancelPopupRecycle(window);
    window->showRequested = true;
    if (!SetWindowPos(window->hwnd, nullptr, bounds.left, bounds.top,
            bounds.right - bounds.left, bounds.bottom - bounds.top, SWP_NOZORDER | SWP_NOACTIVATE)) {
        window->spec.bounds = oldBounds;
        window->showRequested = wasRequested;
        if (!wasRequested && hadRecycleTimer) state_->schedulePopupRecycle(window);
        return false;
    }
    if (!window->ready || !window->controller) return true;
    const auto error = state_->present(window, true);
    if (FAILED(error)) {
        state_->hidePopup(window);
        return false;
    }
    return true;
}

bool WebView2Host::hidePopup(std::string_view id) { return state_->hidePopup(id); }

void WebView2Host::destroyAll() {
    auto state = state_;
    while (!state->windows.empty()) state->close(state->windows.begin()->first);
    state->releaseIfIdle();
}

} // namespace suira
