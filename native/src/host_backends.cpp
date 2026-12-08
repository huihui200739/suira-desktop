#include "suira_host.h"
#include "suira_services.h"
#include "suira_store.h"
#include "suira_webview2.h"

#include <objbase.h>

#include <algorithm>
#include <array>
#include <filesystem>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

namespace suira {
namespace {

std::wstring WidenUtf8(std::string_view value) {
    if (value.empty() || value.size() > INT_MAX) return {};
    const int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
        value.data(), static_cast<int>(value.size()), nullptr, 0);
    if (length <= 0) return {};
    std::wstring wide(static_cast<std::size_t>(length), L'\0');
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
        value.data(), static_cast<int>(value.size()), wide.data(), length);
    return wide;
}

std::wstring LowerInvariant(const std::wstring& value) {
    if (value.empty()) return {};
    const int count = static_cast<int>(value.size());
    const int len = LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE,
        value.data(), count, nullptr, 0, nullptr, nullptr, 0);
    if (len <= 0) return value;
    std::wstring out(static_cast<std::size_t>(len), L'\0');
    if (!LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE,
        value.data(), count, out.data(), len, nullptr, nullptr, 0)) return value;
    return out;
}

std::string QuoteJson(std::string_view value) {
    static constexpr char hex[] = "0123456789abcdef";
    std::string out = "\"";
    for (const char ch : value) {
        const auto byte = static_cast<unsigned char>(ch);
        if (ch == '"' || ch == '\\') out += '\\';
        if (byte < 0x20) {
            out += "\\u00";
            out += hex[byte >> 4];
            out += hex[byte & 15];
        } else {
            out += ch;
        }
    }
    out += '"';
    return out;
}

// Minimal extractor for top-level JSON array elements (already validated by host_ipc.cpp).
std::vector<std::string_view> SplitJsonArray(std::string_view arrayJson) {
    std::vector<std::string_view> items;
    std::size_t i = 0;
    const auto skipWs = [&] {
        while (i < arrayJson.size() && (arrayJson[i] == ' ' || arrayJson[i] == '\t' ||
            arrayJson[i] == '\r' || arrayJson[i] == '\n')) ++i;
    };
    skipWs();
    if (i >= arrayJson.size() || arrayJson[i] != '[') return items;
    ++i;
    skipWs();
    if (i < arrayJson.size() && arrayJson[i] == ']') return items;
    while (i < arrayJson.size()) {
        skipWs();
        const std::size_t start = i;
        int depth = 0;
        bool inString = false;
        while (i < arrayJson.size()) {
            const char c = arrayJson[i];
            if (inString) {
                if (c == '\\' && i + 1 < arrayJson.size()) { i += 2; continue; }
                if (c == '"') inString = false;
            } else {
                if (c == '"') inString = true;
                else if (c == '{' || c == '[') ++depth;
                else if (c == '}' || c == ']') {
                    if (depth == 0) break;
                    --depth;
                } else if (c == ',' && depth == 0) {
                    break;
                }
            }
            ++i;
        }
        std::size_t end = i;
        while (end > start && (arrayJson[end - 1] == ' ' || arrayJson[end - 1] == '\t' ||
            arrayJson[end - 1] == '\r' || arrayJson[end - 1] == '\n')) --end;
        if (end > start) items.push_back(arrayJson.substr(start, end - start));
        if (i < arrayJson.size() && arrayJson[i] == ',') { ++i; continue; }
        break;
    }
    return items;
}

std::optional<std::string> UnquoteJsonString(std::string_view raw) {
    if (raw.size() < 2 || raw.front() != '"' || raw.back() != '"') return std::nullopt;
    std::string out;
    out.reserve(raw.size() - 2);
    for (std::size_t i = 1; i + 1 < raw.size(); ++i) {
        const char c = raw[i];
        if (c != '\\') { out += c; continue; }
        if (++i + 1 >= raw.size()) return std::nullopt;
        switch (raw[i]) {
        case '"': case '\\': case '/': out += raw[i]; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case 'n': out += '\n'; break;
        case 'r': out += '\r'; break;
        case 't': out += '\t'; break;
        default: out += raw[i]; break;
        }
    }
    return out;
}

std::string FindJsonStringProperty(std::string_view objJson, std::string_view key, std::string_view fallback) {
    const std::string needle = QuoteJson(key);
    std::size_t pos = objJson.find(needle);
    while (pos != std::string_view::npos) {
        std::size_t colon = pos + needle.size();
        while (colon < objJson.size() && (objJson[colon] == ' ' || objJson[colon] == '\t')) ++colon;
        if (colon < objJson.size() && objJson[colon] == ':') {
            std::size_t val = colon + 1;
            while (val < objJson.size() && (objJson[val] == ' ' || objJson[val] == '\t')) ++val;
            if (val < objJson.size() && objJson[val] == '"') {
                std::size_t end = val + 1;
                while (end < objJson.size()) {
                    if (objJson[end] == '\\' && end + 1 < objJson.size()) { end += 2; continue; }
                    if (objJson[end] == '"') break;
                    ++end;
                }
                if (end < objJson.size()) {
                    if (auto decoded = UnquoteJsonString(objJson.substr(val, end - val + 1))) {
                        return *decoded;
                    }
                }
            }
        }
        pos = objJson.find(needle, pos + needle.size());
    }
    return std::string(fallback);
}

int ParseIntArg(std::string_view raw, int fallback) {
    if (raw.empty()) return fallback;
    try {
        return std::stoi(std::string(raw));
    } catch (...) {
        return fallback;
    }
}

class FullStoreBackend final : public ISuiraStoreBackend {
public:
    explicit FullStoreBackend(std::wstring userDataDir)
        : userDataDir_(std::move(userDataDir)) {}

    RpcResult Request(std::string_view channel, std::string_view argsJson) override {
        if (channel == "theme:initial" || channel == "theme:state") {
            return RpcResult::Success(BuildThemeJson());
        }
        EnsureOpen();
        const auto args = SplitJsonArray(argsJson);
        if (channel == "settings:get") {
            return RpcResult::Success(store_.getSettingsJson());
        }
        if (channel == "settings:update") {
            if (args.empty()) return RpcResult::Error("IPC_INVALID_REQUEST", "缺少设置更新内容");
            return RpcResult::Success(store_.updateSettingsJson(args[0]));
        }
        if (channel == "content:list") {
            std::string kind;
            std::string query;
            int limit = 80;
            if (!args.empty()) {
                if (auto s = UnquoteJsonString(args[0])) kind = std::move(*s);
                else if (args[0].starts_with('{')) {
                    kind = FindJsonStringProperty(args[0], "kind", "");
                    query = FindJsonStringProperty(args[0], "query", "");
                }
            }
            if (args.size() >= 2) {
                if (auto q = UnquoteJsonString(args[1])) query = std::move(*q);
            }
            if (args.size() >= 3) limit = std::clamp(ParseIntArg(args[2], 80), 1, 500);
            return RpcResult::Success(store_.listItemsJson(kind, query, limit));
        }
        if (channel == "content:get") {
            if (args.empty()) return RpcResult::Success("null");
            const auto id = UnquoteJsonString(args[0]);
            if (!id || id->empty()) return RpcResult::Success("null");
            const auto item = store_.getItemJson(*id);
            return RpcResult::Success(item.empty() ? "null" : item);
        }
        if (channel == "content:add-text") {
            if (args.empty()) return RpcResult::Error("IPC_INVALID_REQUEST", "缺少文本内容");
            std::string title;
            std::string text;
            std::string kind = "text";
            if (auto direct = UnquoteJsonString(args[0])) {
                text = std::move(*direct);
                if (args.size() >= 2) {
                    if (auto t = UnquoteJsonString(args[1])) title = std::move(*t);
                }
            } else if (args[0].starts_with('{')) {
                title = FindJsonStringProperty(args[0], "title", "");
                text = FindJsonStringProperty(args[0], "text", "");
                kind = FindJsonStringProperty(args[0], "kind", "text");
            }
            if (title.empty()) title = text.substr(0, std::min<std::size_t>(text.size(), 48));
            return RpcResult::Success(store_.addTextItem(title, text, kind));
        }
        if (channel == "content:remove") {
            if (args.empty()) return RpcResult::Success("{\"removed\":false}");
            const auto id = UnquoteJsonString(args[0]);
            const bool removed = id && !id->empty() && store_.removeItem(*id);
            return RpcResult::Success(removed ? "{\"removed\":true}" : "{\"removed\":false}");
        }
        if (channel == "content:toggle-pin") {
            if (args.empty()) return RpcResult::Success("null");
            const auto id = UnquoteJsonString(args[0]);
            if (!id || id->empty()) return RpcResult::Success("null");
            const auto pinned = store_.togglePin(*id);
            if (!pinned) return RpcResult::Success("null");
            return RpcResult::Success(*pinned ? "{\"pinned\":true}" : "{\"pinned\":false}");
        }
        return RpcResult::Error("IPC_FORBIDDEN", "不支持的存储操作");
    }

    void ClipboardChanged(const ClipboardEntry& entry) override {
        if (entry.text.empty()) return;
        try {
            EnsureOpen();
            const std::string text = Utf8(entry.text);
            const std::string title = text.substr(0, std::min<std::size_t>(text.size(), 48));
            store_.addTextItem(title, text, "text");
        } catch (...) {
            OutputDebugStringW(L"Suira host: failed to persist clipboard entry\n");
        }
    }

private:
    void EnsureOpen() {
        if (opened_) return;
        const auto dbPath = (std::filesystem::path(userDataDir_) / L"suira.db").wstring();
        const auto keyPath = (std::filesystem::path(userDataDir_) / L"suira-store.key").wstring();
        std::array<std::uint8_t, 32> key{};
        const bool haveKey = loadOrCreateDpapiKey(keyPath, key.data());
        try {
            store_.open(dbPath, haveKey ? key.data() : nullptr, haveKey);
        } catch (const std::invalid_argument&) {
            // Existing library may have been initialized in plaintext mode.
            store_.open(dbPath, haveKey ? key.data() : nullptr, false);
        }
        SecureZeroMemory(key.data(), key.size());
        opened_ = true;
    }

    std::string BuildThemeJson() const {
        DWORD light = 1;
        DWORD bytes = sizeof(light);
        if (RegGetValueW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
            L"AppsUseLightTheme", RRF_RT_REG_DWORD, nullptr, &light, &bytes) != ERROR_SUCCESS) {
            light = 1;
        }
        std::string mode = "system";
        std::string material = "liquid";
        if (opened_) {
            try {
                const auto settings = store_.getSettingsJson();
                mode = FindJsonStringProperty(settings, "theme", "system");
                material = FindJsonStringProperty(settings, "panelMaterial", "liquid");
            } catch (...) {
            }
        }
        const bool dark = mode == "dark" || (mode == "system" && !light);
        HIGHCONTRASTW contrast{};
        contrast.cbSize = sizeof(contrast);
        const bool forcedSolid = SystemParametersInfoW(SPI_GETHIGHCONTRAST, sizeof(contrast), &contrast, 0) &&
            (contrast.dwFlags & HCF_HIGHCONTRASTON);
        return std::string("{\"dark\":") + (dark ? "true" : "false") +
            ",\"forcedSolid\":" + (forcedSolid ? "true" : "false") +
            ",\"material\":" + QuoteJson(material) + '}';
    }

    std::wstring userDataDir_;
    NativeStore store_;
    bool opened_ = false;
};

class FullWebViewBackend final : public ISuiraWebViewBackend {
public:
    explicit FullWebViewBackend(HostConfig config) : config_(std::move(config)) {}

    ~FullWebViewBackend() override { Stop(); }

    bool Start(HostRuntime& host) override {
        host_ = &host;
        const HRESULT hr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
        comOwned_ = SUCCEEDED(hr);
        if (FAILED(hr) && hr != RPC_E_CHANGED_MODE) return false;
        return true;
    }

    void Stop() noexcept override {
        if (webView_) {
            webView_->destroyAll();
            webView_.reset();
        }
        if (comOwned_) {
            CoUninitialize();
            comOwned_ = false;
        }
        host_ = nullptr;
    }

    RpcResult Perform(HostAction action, IpcRole caller) override {
        switch (action) {
        case HostAction::Show:
            return OpenOrFocusWindow("main", L"随序 SUIRA", L"/src/index.html", false, false, WindowBackdrop::Mica, 1180, 760);
        case HostAction::Clipboard:
            return OpenOrFocusWindow("clipboard", L"随序 剪贴板", L"/src/clipboardbar.html", true, true, WindowBackdrop::Acrylic, 820, 260);
        case HostAction::Panel:
            return OpenOrFocusWindow("panel", L"随序 动作面板", L"/src/quickpanel.html", true, true, WindowBackdrop::Acrylic, 760, 420);
        case HostAction::Hide:
            return ControlWindow(WindowIdForRole(caller), HostAction::Hide);
        case HostAction::Close:
            return ControlWindow(WindowIdForRole(caller), HostAction::Close);
        case HostAction::Minimize:
            return ControlWindow(WindowIdForRole(caller), HostAction::Minimize);
        case HostAction::Maximize:
            return ControlWindow(WindowIdForRole(caller), HostAction::Maximize);
        default:
            return RpcResult::Success("{\"ok\":true}");
        }
    }

private:
    static IpcRole RoleForWindow(std::string_view windowId) {
        if (windowId == "main") return IpcRole::Main;
        if (windowId == "panel") return IpcRole::Panel;
        if (windowId == "clipboard") return IpcRole::Clipboard;
        if (windowId == "calendar") return IpcRole::Calendar;
        if (windowId == "markdown") return IpcRole::Markdown;
        return IpcRole::Untrusted;
    }

    static std::string_view WindowIdForRole(IpcRole role) {
        switch (role) {
        case IpcRole::Panel: return "panel";
        case IpcRole::Clipboard: return "clipboard";
        case IpcRole::Calendar: return "calendar";
        case IpcRole::Markdown: return "markdown";
        default: return "main";
        }
    }

    void EnsureHost() {
        if (webView_) return;
        WebView2Options options;
        options.appRoot = std::filesystem::path(config_.appRootDir);
        options.userDataDir = std::filesystem::path(config_.userDataDir);
        options.releaseEnvironmentWhenIdle = true;
        options.onMessage = [this](std::string_view windowId, std::string_view jsonUtf8) {
            if (!host_ || !webView_) return;
            const auto reply = host_->Dispatch(jsonUtf8, RoleForWindow(windowId));
            if (!reply.empty()) webView_->postMessageJson(windowId, reply);
        };
        options.onError = [](std::string_view, HRESULT) {
            OutputDebugStringW(L"Suira host: WebView2 window error\n");
        };
        webView_ = std::make_unique<WebView2Host>(std::move(options));
    }

    RpcResult OpenOrFocusWindow(std::string id, std::wstring title, std::wstring entryPath,
        bool frameless, bool alwaysOnTop, WindowBackdrop backdrop, int width, int height) {
        EnsureHost();
        if (const auto existing = webView_->window(id)) {
            ShowWindow(existing->hwnd, IsIconic(existing->hwnd) ? SW_RESTORE : SW_SHOW);
            SetForegroundWindow(existing->hwnd);
            return RpcResult::Success("{\"ok\":true,\"reused\":true}");
        }
        WindowSpec spec;
        spec.id = std::move(id);
        spec.title = std::move(title);
        spec.entryPath = std::move(entryPath);
        spec.frameless = frameless;
        spec.skipTaskbar = frameless;
        spec.alwaysOnTop = alwaysOnTop;
        spec.backdrop = backdrop;
        spec.transparent = frameless;
        const int screenW = GetSystemMetrics(SM_CXSCREEN);
        const int screenH = GetSystemMetrics(SM_CYSCREEN);
        const int left = std::max(0, (screenW - width) / 2);
        const int top = std::max(0, (screenH - height) / 2);
        spec.bounds = RECT{left, top, left + width, top + height};
        const HRESULT hr = webView_->openWindow(spec);
        if (FAILED(hr)) return RpcResult::Error("WEBVIEW2_OPEN_FAILED", "无法打开窗口");
        return RpcResult::Success("{\"ok\":true,\"reused\":false}");
    }

    RpcResult ControlWindow(std::string_view id, HostAction action) {
        if (!webView_) return RpcResult::Success("{\"ok\":false}");
        const auto target = webView_->window(id);
        if (!target) return RpcResult::Success("{\"ok\":false}");
        if (action == HostAction::Hide) {
            ShowWindow(target->hwnd, SW_HIDE);
        } else if (action == HostAction::Close) {
            webView_->closeWindow(id);
        } else if (action == HostAction::Minimize) {
            ShowWindow(target->hwnd, SW_MINIMIZE);
        } else if (action == HostAction::Maximize) {
            ShowWindow(target->hwnd, IsZoomed(target->hwnd) ? SW_RESTORE : SW_MAXIMIZE);
        }
        return RpcResult::Success("{\"ok\":true}");
    }

    HostConfig config_;
    HostRuntime* host_ = nullptr;
    std::unique_ptr<WebView2Host> webView_;
    bool comOwned_ = false;
};

class FullServicesBackend final : public ISuiraServicesBackend {
public:
    RpcResult Request(std::string_view channel, std::string_view argsJson) override {
        if (channel == "apps:list") {
            EnsureApps();
            return RpcResult::Success(appsToJson(apps_));
        }
        if (channel == "apps:search") {
            EnsureApps();
            const auto args = SplitJsonArray(argsJson);
            std::string query;
            if (!args.empty()) {
                if (auto q = UnquoteJsonString(args[0])) query = std::move(*q);
            }
            if (query.empty()) return RpcResult::Success(appsToJson(apps_));
            const auto needle = LowerInvariant(WidenUtf8(query));
            std::vector<AppEntry> filtered;
            for (const auto& app : apps_) {
                if (LowerInvariant(app.name).find(needle) != std::wstring::npos ||
                    LowerInvariant(app.targetPath).find(needle) != std::wstring::npos) {
                    filtered.push_back(app);
                }
            }
            return RpcResult::Success(appsToJson(filtered));
        }
        return RpcResult::Error("IPC_FORBIDDEN", "不支持的服务操作");
    }

private:
    void EnsureApps() {
        if (appsLoaded_) return;
        apps_ = scanInstalledApps();
        appsLoaded_ = true;
    }

    std::vector<AppEntry> apps_;
    bool appsLoaded_ = false;
    LocalHttpServer http_;
};

} // namespace

HostBackends CreateFullHostBackends(const HostConfig& config) {
    HostBackends backends;
    backends.store = std::make_unique<FullStoreBackend>(config.userDataDir);
    backends.webView = std::make_unique<FullWebViewBackend>(config);
    backends.services = std::make_unique<FullServicesBackend>();
    return backends;
}

} // namespace suira
