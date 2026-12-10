#include "suira_host.h"
#include "suira_updater.h"

#include <psapi.h>
#include <shellapi.h>
#include <tlhelp32.h>
#include <wtsapi32.h>

#include <algorithm>
#include <bit>
#include <cwchar>
#include <filesystem>
#include <fstream>
#include <utility>

namespace suira {
namespace {

constexpr wchar_t windowClass[] = L"SuiraNativeTrayWindow";
constexpr UINT trayMessage = WM_APP + 1;
constexpr UINT wakeMessage = WM_APP + 2;
constexpr UINT_PTR quitTimer = 1;
constexpr std::array dllNames = {"suira_input.dll", "suira_capture.dll", "suira_stitch.dll", "suira_winocr.dll"};
constexpr std::array wideDllNames = {L"suira_input.dll", L"suira_capture.dll", L"suira_stitch.dll", L"suira_winocr.dll"};

struct Hotkey { UINT key; HostAction action; };
constexpr std::array hotkeys = {
    Hotkey{'C', HostAction::Capture}, Hotkey{'V', HostAction::Clipboard}, Hotkey{VK_F1, HostAction::Panel}
};

NOTIFYICONDATAW TrayData(HWND window) {
    NOTIFYICONDATAW data{};
    data.cbSize = sizeof(data);
    data.hWnd = window;
    data.uID = 1;
    return data;
}

std::wstring ClipboardText() {
    const auto handle = GetClipboardData(CF_UNICODETEXT);
    if (!handle) return {};
    const auto* text = static_cast<const wchar_t*>(GlobalLock(handle));
    if (!text) return {};
    struct Unlock { HANDLE handle; ~Unlock() { GlobalUnlock(handle); } } unlock{handle};
    const auto capacity = GlobalSize(handle) / sizeof(wchar_t);
    const auto* end = std::wmemchr(text, L'\0', capacity);
    return {text, end ? static_cast<std::size_t>(end - text) : capacity};
}

std::vector<std::wstring> ClipboardPaths() {
    const auto drop = static_cast<HDROP>(GetClipboardData(CF_HDROP));
    if (!drop) return {};
    std::vector<std::wstring> paths;
    const UINT count = DragQueryFileW(drop, 0xFFFFFFFF, nullptr, 0);
    for (UINT i = 0; i < count; ++i) {
        const UINT length = DragQueryFileW(drop, i, nullptr, 0);
        if (!length) continue;
        std::wstring path(static_cast<std::size_t>(length) + 1, L'\0');
        if (!DragQueryFileW(drop, i, path.data(), length + 1)) continue;
        path.resize(length);
        paths.push_back(std::move(path));
    }
    return paths;
}

std::string QuoteJson(std::string_view value) {
    static constexpr char hex[] = "0123456789abcdef";
    std::string result = "\"";
    for (const char ch : value) {
        const auto byte = static_cast<unsigned char>(ch);
        if (ch == '"' || ch == '\\') result += '\\';
        if (byte < 0x20) {
            result += "\\u00";
            result += hex[byte >> 4];
            result += hex[byte & 15];
        } else {
            result += ch;
        }
    }
    return result + '"';
}

bool SettingBoolean(std::string_view settings, std::string_view name, bool& value) {
    const std::string needle = QuoteJson(name);
    const auto position = settings.find(needle);
    if (position == std::string_view::npos) return false;
    auto cursor = position + needle.size();
    while (cursor < settings.size() && (settings[cursor] == ' ' || settings[cursor] == '\t')) ++cursor;
    if (cursor == settings.size() || settings[cursor++] != ':') return false;
    while (cursor < settings.size() && (settings[cursor] == ' ' || settings[cursor] == '\t')) ++cursor;
    if (settings.substr(cursor).starts_with("true")) value = true;
    else if (settings.substr(cursor).starts_with("false")) value = false;
    else return false;
    return true;
}

std::wstring ReadUtf8File(const std::wstring& path) {
    std::ifstream input(std::filesystem::path(path), std::ios::binary);
    if (!input) return {};
    input.seekg(0, std::ios::end);
    const auto size = input.tellg();
    if (size <= 0 || size > 128 * 1024) return {};
    input.seekg(0, std::ios::beg);
    std::string bytes(static_cast<std::size_t>(size), '\0');
    input.read(bytes.data(), static_cast<std::streamsize>(bytes.size()));
    if (!input) return {};
    if (bytes.size() >= 3 && static_cast<unsigned char>(bytes[0]) == 0xEF &&
        static_cast<unsigned char>(bytes[1]) == 0xBB && static_cast<unsigned char>(bytes[2]) == 0xBF) {
        bytes.erase(0, 3);
    }
    if (bytes.empty() || bytes.size() > INT_MAX) return {};
    const int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
        bytes.data(), static_cast<int>(bytes.size()), nullptr, 0);
    if (length <= 0) return {};
    std::wstring result(static_cast<std::size_t>(length), L'\0');
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, bytes.data(),
        static_cast<int>(bytes.size()), result.data(), length)) return {};
    return result;
}

template <typename Fn>
Fn GetExport(HMODULE module, const char* name) {
    return module ? std::bit_cast<Fn>(GetProcAddress(module, name)) : nullptr;
}

} // namespace

HostRuntime::~HostRuntime() {
    if (webViewStarted_) backends_.webView->Stop();
    if (window_) {
        KillTimer(window_, quitTimer);
        if (trayActive_) {
            auto data = TrayData(window_);
            Shell_NotifyIconW(NIM_DELETE, &data);
        }
        if (clipboardActive_) RemoveClipboardFormatListener(window_);
        if (sessionNotificationsActive_ && wtsapiModule_) {
            using Unregister = BOOL(WINAPI*)(HWND);
            const auto unregisterSession = std::bit_cast<Unregister>(GetProcAddress(wtsapiModule_, "WTSUnRegisterSessionNotification"));
            if (unregisterSession) unregisterSession(window_);
        }
        for (std::size_t i = 0; i < hotkeys_.size(); ++i) {
            if (hotkeys_[i]) UnregisterHotKey(window_, static_cast<int>(i + 1));
        }
        DestroyWindow(window_);
    }
    if (classRegistered_) UnregisterClassW(windowClass, instance_);
    if (ownsTrayIcon_) DestroyIcon(trayIcon_);
    if (wtsapiModule_) FreeLibrary(wtsapiModule_);
    backends_ = {};
    for (auto it = modules_.rbegin(); it != modules_.rend(); ++it) {
        if (*it) FreeLibrary(*it);
    }
    if (mutex_) CloseHandle(mutex_);
}

HostRuntime::StartResult HostRuntime::Start(HINSTANCE instance) {
    mutex_ = CreateMutexW(nullptr, FALSE, config_.singleInstanceName.c_str());
    const DWORD mutexError = GetLastError();
    if (!mutex_) return StartResult::Failed;
    if (mutexError == ERROR_ALREADY_EXISTS) return StartResult::AlreadyRunning;

    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    instance_ = instance;
    taskbarCreated_ = RegisterWindowMessageW(L"TaskbarCreated");
    WNDCLASSW cls{};
    cls.hInstance = instance_;
    cls.lpfnWndProc = WindowProc;
    cls.lpszClassName = windowClass;
    if (!RegisterClassW(&cls)) return StartResult::Failed;
    classRegistered_ = true;

    // Explorer broadcasts TaskbarCreated to top-level windows.
    window_ = CreateWindowExW(WS_EX_TOOLWINDOW, windowClass, L"随序", WS_POPUP,
        0, 0, 0, 0, nullptr, nullptr, instance_, this);
    if (!window_) return StartResult::Failed;

    LoadNativeDlls();
    const auto iconPath = config_.appRootDir + L"\\assets\\icon.ico";
    trayIcon_ = static_cast<HICON>(LoadImageW(nullptr, iconPath.c_str(), IMAGE_ICON,
        GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON), LR_LOADFROMFILE));
    ownsTrayIcon_ = trayIcon_ != nullptr;
    if (!trayIcon_) trayIcon_ = LoadIconW(nullptr, IDI_APPLICATION);
    InstallTrayIcon();

    clipboardSequence_ = GetClipboardSequenceNumber();
    clipboardActive_ = AddClipboardFormatListener(window_) != FALSE;
    if (!clipboardActive_) return StartResult::Failed;
    wtsapiModule_ = LoadLibraryExW(L"wtsapi32.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (wtsapiModule_) {
        using Register = BOOL(WINAPI*)(HWND, DWORD);
        const auto registerSession = std::bit_cast<Register>(GetProcAddress(wtsapiModule_, "WTSRegisterSessionNotification"));
        sessionNotificationsActive_ = registerSession && registerSession(window_, NOTIFY_FOR_THIS_SESSION) != FALSE;
    }
    for (std::size_t i = 0; i < hotkeys.size(); ++i) {
        hotkeys_[i] = RegisterHotKey(window_, static_cast<int>(i + 1), MOD_ALT | MOD_NOREPEAT, hotkeys[i].key) != FALSE;
        if (!hotkeys_[i]) hotkeyErrors_[i] = GetLastError();
    }

    webViewStarted_ = true;
    if (!backends_.webView->Start(*this)) return StartResult::Failed;
    if (!config_.diagMode && !config_.smokeTest) {
        const auto settings = backends_.store->Request("settings:get", "[]");
        bool autoLaunch = false;
        if (settings.errorCode.empty() && (SettingBoolean(settings.json, "autoLaunch", autoLaunch) ||
            SettingBoolean(settings.json, "launchAtLogin", autoLaunch))) {
            SyncAutoLaunch(autoLaunch);
        }
    }
    if (!config_.initialMarkdownFile.empty() && !config_.diagMode && !config_.smokeTest) {
        const auto opened = OpenMarkdownFile(config_.initialMarkdownFile);
        if (opened.errorCode.empty()) Perform(HostAction::OpenMarkdown, IpcRole::Host);
        else Perform(HostAction::Show, IpcRole::Host);
    } else if (!config_.backgroundMode && !config_.diagMode && !config_.smokeTest) {
        Perform(HostAction::Show, IpcRole::Host);
    }
    return StartResult::Started;
}

int HostRuntime::Run() {
    if (config_.quitAfterMs && !SetTimer(window_, quitTimer, config_.quitAfterMs, nullptr)) return 1;
    MSG message{};
    BOOL status;
    while ((status = GetMessageW(&message, nullptr, 0, 0)) > 0) {
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
    return status < 0 ? 1 : static_cast<int>(message.wParam);
}

void HostRuntime::RequestQuit() { PostQuitMessage(0); }

LRESULT CALLBACK HostRuntime::WindowProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
    if (message == WM_NCCREATE) {
        const auto* creation = reinterpret_cast<const CREATESTRUCTW*>(lParam);
        SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(creation->lpCreateParams));
    }
    auto* host = reinterpret_cast<HostRuntime*>(GetWindowLongPtrW(window, GWLP_USERDATA));
    if (!host) return DefWindowProcW(window, message, wParam, lParam);
    try {
        return host->HandleMessage(window, message, wParam, lParam);
    } catch (...) {
        OutputDebugStringW(L"Suira host: tray message handler failed\n");
        return DefWindowProcW(window, message, wParam, lParam);
    }
}

LRESULT HostRuntime::HandleMessage(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
    if (taskbarCreated_ && message == taskbarCreated_) {
        InstallTrayIcon();
        return 0;
    }
    switch (message) {
    case WM_POWERBROADCAST:
        if (wParam == PBT_APMRESUMEAUTOMATIC || wParam == PBT_APMRESUMESUSPEND) {
            RecoverSystemIntegrations();
            return TRUE;
        }
        break;
    case WM_WTSSESSION_CHANGE:
        if (wParam == WTS_SESSION_UNLOCK) RecoverSystemIntegrations();
        return 0;
    case WM_CLIPBOARDUPDATE:
        ReadClipboard();
        return 0;
    case WM_HOTKEY:
        if (wParam && wParam <= hotkeys.size() && hotkeys_[wParam - 1]) {
            Perform(hotkeys[wParam - 1].action, IpcRole::Host);
        }
        return 0;
    case WM_TIMER:
        if (wParam == quitTimer) RequestQuit();
        return 0;
    case WM_CLOSE:
        RequestQuit();
        return 0;
    case wakeMessage:
        if (const auto pendingPath = config_.userDataDir + L"\\pending-open-file.txt";
            GetFileAttributesW(pendingPath.c_str()) != INVALID_FILE_ATTRIBUTES) {
            const auto filePath = ReadUtf8File(pendingPath);
            DeleteFileW(pendingPath.c_str());
            if (!filePath.empty()) {
                const auto opened = OpenMarkdownFile(filePath);
                if (opened.errorCode.empty()) {
                    Perform(HostAction::OpenMarkdown, IpcRole::Host);
                    const auto result = backends_.services->DispatchWorkspace("workspace:opened-file", "[]", IpcRole::Markdown);
                    const auto id = result.errorCode.empty() ? result.json : std::string{};
                    if (!id.empty() && id != "\"\"") backends_.webView->NotifyMarkdownFileOpened(id, false);
                }
            }
        }
        Perform(HostAction::Show, IpcRole::Host);
        backends_.webView->RefreshLicense(config_.userDataDir, *backends_.store);
        return 0;
    case trayMessage: {
        const auto event = LOWORD(lParam);
        if (event == WM_CONTEXTMENU || event == WM_RBUTTONUP) {
            POINT point{static_cast<short>(LOWORD(wParam)), static_cast<short>(HIWORD(wParam))};
            if (!trayVersion4_ || (point.x == -1 && point.y == -1)) GetCursorPos(&point);
            ShowTrayMenu(point);
        } else if (event == NIN_SELECT || event == NIN_KEYSELECT || event == WM_LBUTTONUP) {
            Perform(HostAction::Show, IpcRole::Host);
        }
        return 0;
    }
    default:
        return DefWindowProcW(window, message, wParam, lParam);
    }
    return DefWindowProcW(window, message, wParam, lParam);
}

void HostRuntime::InstallTrayIcon() {
    if (!trayIcon_) return;
    auto data = TrayData(window_);
    data.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP | NIF_SHOWTIP;
    data.uCallbackMessage = trayMessage;
    data.hIcon = trayIcon_;
    wcscpy_s(data.szTip, L"随序 SUIRA");
    trayActive_ = Shell_NotifyIconW(NIM_MODIFY, &data) != FALSE;
    if (!trayActive_) trayActive_ = Shell_NotifyIconW(NIM_ADD, &data) != FALSE;
    data.uVersion = NOTIFYICON_VERSION_4;
    trayVersion4_ = trayActive_ && Shell_NotifyIconW(NIM_SETVERSION, &data) != FALSE;
}

void HostRuntime::RecoverSystemIntegrations() {
    if (!window_) return;
    InstallTrayIcon();
    if (clipboardActive_) RemoveClipboardFormatListener(window_);
    clipboardSequence_ = GetClipboardSequenceNumber();
    clipboardActive_ = AddClipboardFormatListener(window_) != FALSE;
    for (std::size_t i = 0; i < hotkeys.size(); ++i) {
        if (hotkeys_[i]) UnregisterHotKey(window_, static_cast<int>(i + 1));
        hotkeys_[i] = RegisterHotKey(window_, static_cast<int>(i + 1), MOD_ALT | MOD_NOREPEAT, hotkeys[i].key) != FALSE;
        hotkeyErrors_[i] = hotkeys_[i] ? ERROR_SUCCESS : GetLastError();
    }
}

void HostRuntime::SyncAutoLaunch(bool enabled) {
    if (config_.diagMode || config_.smokeTest || config_.quitAfterMs > 0) return;
    constexpr wchar_t runKey[] = L"Software\\Microsoft\\Windows\\CurrentVersion\\Run";
    HKEY key = nullptr;
    if (enabled) {
        if (RegCreateKeyExW(HKEY_CURRENT_USER, runKey, 0, nullptr, 0, KEY_SET_VALUE, nullptr, &key, nullptr) != ERROR_SUCCESS) return;
        const std::wstring command = L"\"" + config_.executableDir + L"\\suira-host.exe\" --background";
        RegSetValueExW(key, L"Suira", 0, REG_SZ, reinterpret_cast<const BYTE*>(command.c_str()),
            static_cast<DWORD>((command.size() + 1) * sizeof(wchar_t)));
        RegCloseKey(key);
        return;
    }
    if (RegOpenKeyExW(HKEY_CURRENT_USER, runKey, 0, KEY_SET_VALUE, &key) != ERROR_SUCCESS) return;
    RegDeleteValueW(key, L"Suira");
    RegCloseKey(key);
}

RpcResult HostRuntime::OpenMarkdownFile(std::wstring_view path) {
    if (path.empty() || path.size() > 32767) return RpcResult::Error("IPC_INVALID_REQUEST", "Markdown 路径无效");
    const auto args = "[" + QuoteJson(Utf8(path)) + "]";
    return backends_.services->DispatchWorkspace("markdown:open-file", args, IpcRole::Host);
}

void HostRuntime::ShowTrayMenu(POINT location) {
    const auto menu = CreatePopupMenu();
    if (!menu) return;
    constexpr std::array actions = {HostAction::Show, HostAction::Capture, HostAction::Clipboard,
        HostAction::Panel, HostAction::Quit};
    constexpr std::array labels = {L"打开主界面", L"截图", L"剪贴板", L"动作面板", L"退出"};
    for (std::size_t i = 0; i < labels.size(); ++i) {
        if (actions[i] == HostAction::Quit) AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
        AppendMenuW(menu, MF_STRING, i + 1, labels[i]);
    }
    SetForegroundWindow(window_);
    const BOOL command = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_NONOTIFY,
        location.x, location.y, 0, window_, nullptr);
    DestroyMenu(menu);
    PostMessageW(window_, WM_NULL, 0, 0);
    if (command > 0 && static_cast<std::size_t>(command) <= actions.size()) {
        Perform(actions[static_cast<std::size_t>(command) - 1], IpcRole::Host);
    }
}

void HostRuntime::ReadClipboard() {
    const DWORD sequence = GetClipboardSequenceNumber();
    if (sequence && sequence == clipboardSequence_) return;
    ClipboardEntry entry;
    {
        if (!OpenClipboard(window_)) return;
        struct Close { ~Close() { CloseClipboard(); } } close;
        entry.text = ClipboardText();
        entry.paths = ClipboardPaths();
        // Rendering a delayed clipboard format can advance its sequence number.
        entry.sequence = GetClipboardSequenceNumber();
        clipboardSequence_ = entry.sequence;
    }
    if (!entry.text.empty() || !entry.paths.empty()) backends_.store->ClipboardChanged(entry);
}

void HostRuntime::LoadNativeDlls() {
    const auto nativeDir = config_.appRootDir + L"\\native\\bin\\win32-x64";
    for (std::size_t i = 0; i < modules_.size(); ++i) {
        constexpr DWORD search = LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32;
        modules_[i] = LoadLibraryExW((config_.executableDir + L"\\" + wideDllNames[i]).c_str(), nullptr, search);
        if (!modules_[i] && nativeDir != config_.executableDir) {
            modules_[i] = LoadLibraryExW((nativeDir + L"\\" + wideDllNames[i]).c_str(), nullptr, search);
        }
    }
}

RpcResult HostRuntime::CaptureWindows() const {
    const auto scan = GetExport<int (*)(std::uint32_t, char*, int)>(modules_[1], "suira_enum_windows_json");
    if (!scan) return RpcResult::Error("BACKEND_UNAVAILABLE", "无法加载窗口枚举模块");
    std::string json(64 * 1024, '\0');
    for (;;) {
        const int count = scan(GetCurrentProcessId(), json.data(), static_cast<int>(json.size()));
        if (count >= 0 && static_cast<std::size_t>(count) < json.size()) {
            json.resize(count);
            return RpcResult::Success(std::move(json));
        }
        if (count != -2 || json.size() >= 8 * 1024 * 1024) break;
        json.resize(json.size() * 2);
    }
    return RpcResult::Error("CAPTURE_FAILED", "无法枚举窗口");
}

RpcResult HostRuntime::OcrLanguages() {
    const auto list = GetExport<int (*)(char*, int)>(modules_[3], "suira_winocr_list_languages");
    if (!list) return RpcResult::Error("BACKEND_UNAVAILABLE", "无法加载 Windows OCR 模块");
    if (!ocrPinned_) {
        // The Phase 1 OCR DLL keeps its MTA worker for the process lifetime.
        HMODULE pinned = nullptr;
        if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_PIN,
            std::bit_cast<LPCWSTR>(list), &pinned)) {
            return RpcResult::Error("OCR_FAILED", "无法初始化 Windows OCR 模块");
        }
        ocrPinned_ = true;
    }
    std::string json(1024, '\0');
    for (;;) {
        const int count = list(json.data(), static_cast<int>(json.size()));
        if (count < 0 || count >= 1024 * 1024) break;
        if (static_cast<std::size_t>(count) < json.size()) {
            json.resize(count);
            return RpcResult::Success(std::move(json));
        }
        json.resize(static_cast<std::size_t>(count) + 1);
    }
    return RpcResult::Error("OCR_FAILED", "无法读取 Windows OCR 语言");
}

HostDiagnostics HostRuntime::Diagnostics() const {
    HostDiagnostics report;
    report.pid = GetCurrentProcessId();
    PROCESS_MEMORY_COUNTERS_EX memory{};
    if (K32GetProcessMemoryInfo(GetCurrentProcess(), reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&memory), sizeof(memory))) {
        report.privateBytes = memory.PrivateUsage;
        report.workingSetBytes = memory.WorkingSetSize;
    }
    DWORD handles = 0;
    if (GetProcessHandleCount(GetCurrentProcess(), &handles)) report.handleCount = handles;
    const HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
    if (snapshot != INVALID_HANDLE_VALUE) {
        THREADENTRY32 entry{};
        entry.dwSize = sizeof(entry);
        if (Thread32First(snapshot, &entry)) {
            do {
                if (entry.th32OwnerProcessID == report.pid) ++report.threadCount;
                entry.dwSize = sizeof(entry);
            } while (Thread32Next(snapshot, &entry));
        }
        CloseHandle(snapshot);
    }
    for (std::size_t i = 0; i < modules_.size(); ++i) {
        if (modules_[i]) report.loadedDlls.emplace_back(dllNames[i]);
    }
    report.clipboardActive = clipboardActive_;
    report.trayActive = trayActive_;
    report.shellTrayPresent = FindWindowW(L"Shell_TrayWnd", nullptr) != nullptr;
    report.registeredHotkeys = static_cast<unsigned>(std::count(hotkeys_.begin(), hotkeys_.end(), true));
    report.hotkeyErrors = hotkeyErrors_;
    return report;
}

} // namespace suira
