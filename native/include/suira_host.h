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
#include <memory>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace suira {

struct HostConfig {
    std::wstring userDataDir;
    std::wstring appRootDir;
    std::wstring executableDir;
    std::wstring singleInstanceName;
    std::string version;
    bool backgroundMode = false;
    bool diagMode = false;
    bool smokeTest = false;
    std::wstring initialMarkdownFile;
    std::uint32_t quitAfterMs = 0;
};

struct HostDiagnostics {
    std::uint32_t pid = 0;
    std::uint64_t privateBytes = 0;
    std::uint64_t workingSetBytes = 0;
    std::uint32_t handleCount = 0;
    std::uint32_t threadCount = 0;
    std::vector<std::string_view> loadedDlls;
    bool clipboardActive = false;
    bool trayActive = false;
    bool shellTrayPresent = false;
    bool globalShortcutsEnabled = false;
    unsigned registeredHotkeys = 0;
    std::array<DWORD, 3> hotkeyErrors{};

    std::string ToJson() const;
};

enum class IpcRole {
    Untrusted, Host, Main, Panel, Calendar, Markdown, Notes, Clipboard,
    ClipboardPreview, Island, Stepshot, Recorder, Voice, Toast, Pin, Overlay,
    Editor, Text, Picker, LongCapture, LanShare, OcrWindow, LongOutline,
    LongPreview, Export
};

enum class HostAction {
    Show, Hide, Close, Minimize, Maximize, Capture, Clipboard, Panel, Quit,
    StartDrag, ResetBounds, IsMaximized, OpenCalendar, OpenMarkdown
};

struct ClipboardEntry {
    DWORD sequence = 0;
    std::wstring text;
    std::vector<std::wstring> paths;
};

struct RpcResult {
    std::string json = "null";
    std::string errorCode;
    std::string errorMessage;

    static RpcResult Success(std::string value);
    static RpcResult Error(std::string_view code, std::string_view message);
};

class HostRuntime;
class NativeUpdater;

class ISuiraStoreBackend {
public:
    virtual ~ISuiraStoreBackend() = default;
    // argsJson is a validated JSON array. Successful results contain a JSON value.
    virtual RpcResult Request(std::string_view channel, std::string_view argsJson) = 0;
    virtual void ClipboardChanged(const ClipboardEntry& entry) = 0;
    // Native surfaces submit image bytes through the SQLite/file-store owner.
    virtual RpcResult SaveImagePng(std::string_view, std::span<const std::uint8_t>, std::string_view) {
        return RpcResult::Error("STORE_UNAVAILABLE", "Native image storage is unavailable");
    }
};

class ISuiraWebViewBackend {
public:
    virtual ~ISuiraWebViewBackend() = default;
    virtual bool Start(HostRuntime& host) = 0;
    virtual void Stop() noexcept = 0;
    virtual RpcResult Perform(HostAction action, IpcRole caller) = 0;
    virtual void StartResize(IpcRole, std::string_view) {}
    virtual void LicenseUpdated(std::string_view) {}
    virtual void RefreshLicense(const std::wstring&, ISuiraStoreBackend&) {}
    virtual RpcResult OpenTool(std::string_view, std::string_view, IpcRole) {
        return RpcResult::Error("BACKEND_UNAVAILABLE", "工具窗口尚未接入");
    }
    virtual RpcResult RequestTool(std::string_view, std::string_view, IpcRole) {
        return RpcResult::Error("BACKEND_UNAVAILABLE", "工具窗口尚未接入");
    }
    virtual RpcResult PopupSearch(std::string_view, IpcRole) {
        return RpcResult::Error("BACKEND_UNAVAILABLE", "Popup search is unavailable");
    }
    virtual RpcResult PopupExecute(std::string_view, std::string_view, IpcRole) {
        return RpcResult::Error("BACKEND_UNAVAILABLE", "Popup execution is unavailable");
    }
    virtual RpcResult HidePopup(IpcRole) {
        return RpcResult::Error("BACKEND_UNAVAILABLE", "Popup is unavailable");
    }
    virtual bool WaitToolReady(std::string_view, std::uint32_t) { return false; }
    virtual void NotifyMarkdownFileOpened(std::string_view, bool) {}
};

class ISuiraServicesBackend {
public:
    virtual ~ISuiraServicesBackend() = default;
    virtual RpcResult Request(std::string_view channel, std::string_view argsJson) = 0;
    virtual bool HandlesWorkspaceChannel(std::string_view) const noexcept { return false; }
    virtual RpcResult DispatchWorkspace(std::string_view, std::string_view, IpcRole) {
        return RpcResult::Error("IPC_FORBIDDEN", "此窗口不能执行该操作");
    }
};

struct HostBackends {
    std::unique_ptr<ISuiraStoreBackend> store;
    std::unique_ptr<ISuiraWebViewBackend> webView;
    std::unique_ptr<ISuiraServicesBackend> services;
};

#ifdef SUIRA_HOST_FULL
// The integration target supplies adapters through this factory.
HostBackends CreateFullHostBackends(const HostConfig& config);
#endif

class HostRuntime {
public:
    enum class StartResult { Started, AlreadyRunning, Failed };

    explicit HostRuntime(HostConfig config, HostBackends backends = {});
    ~HostRuntime();
    HostRuntime(const HostRuntime&) = delete;
    HostRuntime& operator=(const HostRuntime&) = delete;

    StartResult Start(HINSTANCE instance);
    int Run();
    void RequestQuit();
    const HostConfig& Config() const { return config_; }
    HostDiagnostics Diagnostics() const;

    // Call on the host thread. The transport must bind the role to a verified top-level
    // window and navigation. Only native host code may supply IpcRole::Host.
    std::string Dispatch(std::string_view requestJson, IpcRole caller);
    std::string RunIpcSelfTest(bool& passed);
    std::string RunToolLifecycleSelfTest(bool& passed);

private:
    static LRESULT CALLBACK WindowProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam);
    LRESULT HandleMessage(HWND window, UINT message, WPARAM wParam, LPARAM lParam);
    void InstallTrayIcon();
    void ShowTrayMenu(POINT location);
    void ReadClipboard();
    void RecoverSystemIntegrations();
    void RefreshHotkeys(std::string_view settingsJson = {});
    void SyncAutoLaunch(bool enabled);
    RpcResult OpenMarkdownFile(std::wstring_view path);
    void LoadNativeDlls();
    RpcResult Perform(HostAction action, IpcRole caller);
    RpcResult CaptureWindows() const;
    RpcResult OcrLanguages();

    HostConfig config_;
    HostBackends backends_;
    HINSTANCE instance_ = nullptr;
    HANDLE mutex_ = nullptr;
    HWND window_ = nullptr;
    HICON trayIcon_ = nullptr;
    UINT taskbarCreated_ = 0;
    DWORD clipboardSequence_ = 0;
    bool classRegistered_ = false;
    bool ownsTrayIcon_ = false;
    bool trayActive_ = false;
    bool trayVersion4_ = false;
    bool clipboardActive_ = false;
    bool webViewStarted_ = false;
    std::array<bool, 3> hotkeys_{};
    std::array<DWORD, 3> hotkeyErrors_{};
    std::array<std::string, 3> hotkeyBindings_{"Alt+C", "Alt+V", "Alt+F1"};
    bool globalShortcutsEnabled_ = false;
    bool shortcutCaptureActive_ = false;
    std::array<HMODULE, 4> modules_{};
    std::unique_ptr<NativeUpdater> updater_;
    bool ocrPinned_ = false;
    HMODULE wtsapiModule_ = nullptr;
    bool sessionNotificationsActive_ = false;
};

std::string Utf8(std::wstring_view value);
std::string ReadPackageVersion(const std::wstring& appRoot);

} // namespace suira
