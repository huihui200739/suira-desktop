#include "suira_host.h"
#include "suira_image_clipboard.h"
#include "suira_clipboardbar.h"
#include "suira_d2d.h"
#include "suira_license.h"
#include "suira_mini_surfaces.h"
#include "suira_overlay.h"
#include "suira_quickpanel.h"
#include "suira_services.h"
#include "suira_store.h"
#include "suira_webview2.h"
#include "suira_workspace_ipc.h"

#include <objbase.h>
#include <shellapi.h>

#include <algorithm>
#include <array>
#include <filesystem>
#include <fstream>
#include <memory>
#include <map>
#include <optional>
#include <stdexcept>
#include <type_traits>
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
        if (channel == "search:query") {
            std::string query;
            if (!args.empty()) {
                if (auto q = UnquoteJsonString(args[0])) query = std::move(*q);
            }
            return RpcResult::Success(store_.listItemsJson("", query, 120));
        }
        return RpcResult::Error("IPC_FORBIDDEN", "不支持的存储操作");
    }

    RpcResult SaveImagePng(std::string_view title, std::span<const std::uint8_t> pngBytes,
        std::string_view sourceJson) override {
        try {
            EnsureOpen();
            return RpcResult::Success(store_.addImagePngItem(title, pngBytes, sourceJson));
        } catch (const std::exception& error) {
            return RpcResult::Error("STORE_WRITE_FAILED", error.what());
        }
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
    FullWebViewBackend(HostConfig config, ISuiraStoreBackend* store, ISuiraServicesBackend* services)
        : config_(std::move(config)), store_(store), services_(services) {}

    ~FullWebViewBackend() override { Stop(); }

    bool Start(HostRuntime& host) override {
        host_ = &host;
        const HRESULT hr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
        comOwned_ = SUCCEEDED(hr);
        if (FAILED(hr) && hr != RPC_E_CHANGED_MODE) return false;
        return true;
    }

    void Stop() noexcept override {
        overlayWindow_.reset();
        overlayEngine_.reset();
        if (clipboardWindow_) {
            clipboardWindow_->destroy();
            clipboardWindow_.reset();
        }
        clipboardEngine_.reset();
        if (quickPanel_) {
            quickPanel_->destroy();
            quickPanel_.reset();
        }
        toast_.reset();
        island_.reset();
        pin_.reset();
        miniGraphics_.reset();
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
            return OpenOrFocusWindow("main", L"随序 SUIRA", L"/src/index.html", false, true, false, WindowBackdrop::Mica, 1180, 760);
        case HostAction::OpenCalendar:
            return OpenOrFocusWindow("calendar", L"随序 日历", L"/src/index.html?tool=calendar", false, true, false, WindowBackdrop::Mica, 1120, 740);
        case HostAction::OpenMarkdown:
            return OpenOrFocusWindow("markdown", L"随序 Markdown", L"/src/index.html?tool=markdown", false, true, false, WindowBackdrop::Mica, 1180, 760);
        case HostAction::Panel:
            return ToggleNativeQuickPanel();
        case HostAction::Clipboard:
            return ToggleNativeClipboardBar();
        case HostAction::Capture:
            return OpenNativeCaptureOverlay();
        case HostAction::Hide:
            if (caller == IpcRole::Panel && quickPanel_) { quickPanel_->hide(); return RpcResult::Success("{\"ok\":true,\"native\":true}"); }
            if (caller == IpcRole::Clipboard && clipboardWindow_ && clipboardWindow_->hwnd()) {
                ShowWindow(clipboardWindow_->hwnd(), SW_HIDE);
                return RpcResult::Success("{\"ok\":true,\"native\":true}");
            }
            return ControlWindow(WindowIdForRole(caller), HostAction::Hide);
        case HostAction::Close:
            if (caller == IpcRole::Panel && quickPanel_) { quickPanel_->hide(); return RpcResult::Success("{\"ok\":true,\"native\":true}"); }
            if (caller == IpcRole::Clipboard && clipboardWindow_) { clipboardWindow_->destroy(); return RpcResult::Success("{\"ok\":true,\"native\":true}"); }
            return ControlWindow(WindowIdForRole(caller), HostAction::Close);
        case HostAction::Minimize:
            return ControlWindow(WindowIdForRole(caller), HostAction::Minimize);
        case HostAction::Maximize:
            return ControlWindow(WindowIdForRole(caller), HostAction::Maximize);
        case HostAction::StartDrag:
            if (webView_) webView_->startWindowDrag(WindowIdForRole(caller));
            return RpcResult::Success("{\"ok\":true}");
        case HostAction::ResetBounds: {
            const bool ok = webView_ && webView_->resetWindowBounds(WindowIdForRole(caller), 1180, 760);
            return RpcResult::Success(ok ? "{\"ok\":true}" : "{\"ok\":false}");
        }
        case HostAction::IsMaximized: {
            const bool maxed = webView_ && webView_->isWindowMaximized(WindowIdForRole(caller));
            return RpcResult::Success(maxed ? "true" : "false");
        }
        default:
            return RpcResult::Success("{\"ok\":true}");
        }
    }

    RpcResult OpenTool(std::string_view channel, std::string_view argsJson, IpcRole) override {
        const auto arguments = SplitJsonArray(argsJson);
        struct ToolWindow {
            std::string_view channel;
            std::string_view id;
            std::wstring_view title;
            std::wstring_view entry;
            IpcRole role;
            std::string_view proFeature;
            int width;
            int height;
            bool frameless = false;
            bool alwaysOnTop = false;
        };
        static constexpr ToolWindow tools[] = {
            {"recorder:open", "recorder", L"随序 · 轻量录屏", L"/src/recorder.html", IpcRole::Recorder, "stepshot-recorder", 1120, 780},
            {"stepshot:open", "stepshot", L"随序 · StepShot 步骤捕手", L"/src/stepshot.html", IpcRole::Stepshot, "stepshot-recorder", 1040, 760},
            {"voice:open", "voice", L"随序 · 语音输入", L"/src/voice-input.html", IpcRole::Voice, "translate-voice", 460, 250, true, true},
            {"lan:open", "lan-share", L"随序 · 局域网扫码互传", L"/src/lan-share.html", IpcRole::LanShare, "lan-transfer", 820, 680},
            {"notes:open", "notes", L"随序 速记", L"/src/notes.html", IpcRole::Notes, {}, 760, 680},
            {"notes:open-latest", "notes", L"随序 速记", L"/src/notes.html", IpcRole::Notes, {}, 760, 680},
            {"text-tools:open", "text-tools", L"随序 · 文字工具", L"/src/text-tools.html", IpcRole::Text, {}, 920, 680},
            {"ocr-window:open", "ocr-window", L"随序 · 提取文字结果", L"/src/ocr-window.html", IpcRole::OcrWindow, {}, 980, 720},
            {"image-editor:open", "image-editor", L"随序 · 图片编辑", L"/src/overlay.html?mode=image-editor", IpcRole::Editor, {}, 1180, 820, true},
            {"long-preview:open", "long-preview", L"随序 · 长图预览", L"/src/long-preview.html", IpcRole::LongPreview, "long-capture", 430, 580, true, true}
        };
        const auto tool = std::find_if(std::begin(tools), std::end(tools), [channel](const auto& entry) {
            return entry.channel == channel;
        });
        if (tool == std::end(tools)) return RpcResult::Error("IPC_UNKNOWN_CHANNEL", "无法识别该工具窗口");

        EnsureHost();
        const auto existing = webView_->window(tool->id);
        if (!existing && !tool->proFeature.empty()) {
            const auto gate = HandleLicenseConsumeTrial(*store_, tool->proFeature);
            if (!gate.errorCode.empty()) return gate;
            if (gate.json.find("\"allowed\":true") == std::string::npos) {
                return RpcResult::Error("PRO_TRIAL_EXHAUSTED",
                    FindJsonStringProperty(gate.json, "message", "此 Pro 功能的免费试用次数已用完"));
            }
            if (gate.json.find("\"trial\":true") != std::string::npos) {
                LicenseUpdated(HandleLicenseStatus(*store_).json);
            }
        }

        std::string readyEvent;
        if (!arguments.empty() && (channel == "text-tools:open" || channel == "ocr-window:open" ||
            channel == "image-editor:open" || channel == "long-preview:open")) {
            toolData_[std::string(tool->id)] = std::string(arguments[0]);
        }
        if (channel == "notes:open" || channel == "notes:open-latest") {
            std::string noteId;
            if (channel == "notes:open" && !arguments.empty()) {
                noteId = UnquoteJsonString(arguments[0]).value_or("");
            } else if (host_) {
                const auto reply = host_->Dispatch(
                    R"({"type":"invoke","id":1,"channel":"notes:list","args":[]})", IpcRole::Host);
                noteId = FindJsonStringProperty(reply, "id", "");
            }
            if (!noteId.empty()) readyEvent = ReadyEvent("notes:opened", "{\"id\":" + QuoteJson(noteId) + "}");
        } else if ((channel == "text-tools:open" || channel == "ocr-window:open" ||
            channel == "image-editor:open" || channel == "long-preview:open") && !arguments.empty()) {
            const auto eventChannel = channel == "text-tools:open" ? "text-tools:input" :
                channel == "ocr-window:open" ? "ocr-window:data" :
                channel == "image-editor:open" ? "image-editor:changed" : "long-capture:preview";
            readyEvent = channel == "image-editor:open"
                ? ReadyEvent(eventChannel, "null") : ReadyEvent(eventChannel, arguments[0]);
        }

        const auto result = OpenOrFocusWindow(std::string(tool->id), std::wstring(tool->title),
            std::wstring(tool->entry), tool->frameless, false, tool->alwaysOnTop,
            tool->frameless ? WindowBackdrop::None : WindowBackdrop::Mica, tool->width, tool->height,
            std::move(readyEvent));
        if (result.errorCode.empty() && tool->role == IpcRole::Voice && existing) {
            // A completed dictation window is destroyed when it closes, so this is only a focus path.
        }
        return result;
    }

    RpcResult RequestTool(std::string_view channel, std::string_view, IpcRole) override {
        const std::string_view windowId = channel == "image-editor:data" ? "image-editor" :
            channel == "ocr-window:data" ? "ocr-window" :
            channel == "text-tools:initial" ? "text-tools" : std::string_view{};
        if (windowId.empty()) return RpcResult::Error("IPC_UNKNOWN_CHANNEL", "无法识别该工具窗口操作");
        if (const auto found = toolData_.find(windowId); found != toolData_.end()) {
            return RpcResult::Success(found->second);
        }
        if (channel == "text-tools:initial") return RpcResult::Success(R"({"mode":"convert","text":""})");
        return RpcResult::Success("null");
    }

    bool WaitToolReady(std::string_view windowId, std::uint32_t timeoutMs) override {
        if (!webView_) return false;
        const auto deadline = GetTickCount64() + timeoutMs;
        do {
            const auto current = webView_->window(windowId);
            if (!current) return false;
            if (current->ready) return true;
            MSG message{};
            while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
                TranslateMessage(&message);
                DispatchMessageW(&message);
            }
            MsgWaitForMultipleObjectsEx(0, nullptr, 10, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
        } while (GetTickCount64() < deadline);
        const auto current = webView_->window(windowId);
        return current && current->ready;
    }

    void NotifyMarkdownFileOpened(std::string_view idJson, bool recovered) override {
        const auto event = ReadyEvent("workspace:file-opened",
            "{\"id\":" + std::string(idJson) + ",\"recovered\":" + (recovered ? "true" : "false") + "}");
        if (!webView_) {
            readyEvents_["markdown"] = event;
            return;
        }
        const auto markdown = webView_->window("markdown");
        if (!markdown || !markdown->ready || FAILED(webView_->postMessageJson("markdown", event))) {
            readyEvents_["markdown"] = event;
        }
    }

    void StartResize(IpcRole caller, std::string_view edge) override {
        if (webView_) webView_->startWindowResize(WindowIdForRole(caller), edge);
    }

    void LicenseUpdated(std::string_view status) override {
        if (!webView_) return;
        for (const auto id : {"main", "panel"}) {
            if (webView_->window(id)) PostLicenseUpdate(id, status);
        }
    }

    void RefreshLicense(const std::wstring& userDataDir, ISuiraStoreBackend& store) override {
        const auto main = webView_ ? webView_->window("main") : std::nullopt;
        if (main && main->ready) PostLicenseUpdate("main", HandleLicenseStatus(store, userDataDir).json);
    }

private:
    void PostLicenseUpdate(std::string_view id, std::string_view status) {
        webView_->postMessageJson(id, "{\"type\":\"event\",\"channel\":\"license:updated\",\"args\":[" + std::string(status) + "]}");
    }

    static bool IsSystemDarkTheme() {
        DWORD light = 1;
        DWORD bytes = sizeof(light);
        if (RegGetValueW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
            L"AppsUseLightTheme", RRF_RT_REG_DWORD, nullptr, &light, &bytes) != ERROR_SUCCESS) {
            return false;
        }
        return light == 0;
    }

    static bool CopyTextToClipboard(const std::wstring& text, HWND owner = nullptr) {
        if (text.empty()) return false;
        const std::size_t bytes = (text.size() + 1) * sizeof(wchar_t);
        std::unique_ptr<void, decltype(&GlobalFree)> memory(GlobalAlloc(GMEM_MOVEABLE, bytes), GlobalFree);
        if (!memory) return false;
        if (auto* destination = static_cast<wchar_t*>(GlobalLock(memory.get()))) {
            std::copy(text.begin(), text.end(), destination);
            destination[text.size()] = L'\0';
            GlobalUnlock(memory.get());
        } else {
            return false;
        }
        const HWND active = owner ? owner : GetActiveWindow();
        const HWND temporaryOwner = active ? nullptr : CreateWindowExW(0, L"STATIC", L"", 0,
            0, 0, 0, 0, HWND_MESSAGE, nullptr, GetModuleHandleW(nullptr), nullptr);
        const HWND clipboardOwner = active ? active : temporaryOwner;
        const std::unique_ptr<std::remove_pointer_t<HWND>, decltype(&DestroyWindow)> temporary(
            temporaryOwner, DestroyWindow);
        if (!clipboardOwner || !OpenClipboard(clipboardOwner)) return false;
        const bool copied = EmptyClipboard() && SetClipboardData(CF_UNICODETEXT, memory.get());
        if (copied) memory.release();
        CloseClipboard();
        return copied;
    }

    static std::vector<std::uint8_t> ReadImageFile(const std::wstring& path) {
        if (path.empty()) throw std::invalid_argument("Image path is empty");
        std::error_code error;
        const auto size = std::filesystem::file_size(std::filesystem::path(path), error);
        constexpr std::uintmax_t maxBytes = 128 * 1024 * 1024;
        if (error || size == 0 || size > maxBytes) throw std::runtime_error("Image file is unavailable or too large");
        std::vector<std::uint8_t> bytes(static_cast<std::size_t>(size));
        std::ifstream stream(std::filesystem::path(path), std::ios::binary);
        if (!stream || !stream.read(reinterpret_cast<char*>(bytes.data()), static_cast<std::streamsize>(bytes.size()))) {
            throw std::runtime_error("Cannot read image file");
        }
        return bytes;
    }

    void EnsureMiniGraphics() {
        if (!miniGraphics_) miniGraphics_ = std::make_unique<suira::surfaces::MiniSurfaceGraphics>();
    }

    void ShowNativeToast(std::wstring title, std::wstring subtitle, suira::surfaces::ToastType type = suira::surfaces::ToastType::success) {
        try {
            EnsureMiniGraphics();
            if (!toast_) toast_ = std::make_unique<suira::surfaces::NativeToastSurface>(*miniGraphics_);
            suira::surfaces::ToastSpec spec;
            spec.id = L"host-toast";
            spec.title = std::move(title);
            spec.subtitle = std::move(subtitle);
            spec.type = type;
            spec.durationMs = 2600;
            toast_->showToast(std::move(spec));
        } catch (...) {
            OutputDebugStringW(L"Suira host: native toast display skipped\n");
        }
    }

    void ToggleNativeIsland() {
        try {
            EnsureMiniGraphics();
            if (!island_) island_ = std::make_unique<suira::surfaces::NativeIslandSurface>(*miniGraphics_);
            if (island_->hwnd() && IsWindowVisible(island_->hwnd())) island_->hide();
            else island_->show();
        } catch (...) {
            OutputDebugStringW(L"Suira host: native island toggle failed\n");
        }
    }

    RpcResult ToggleNativeQuickPanel() {
        const bool dark = IsSystemDarkTheme();
        if (!quickPanel_) {
            quickPanel_ = std::make_unique<suira::quickpanel::NativeQuickPanelWindow>();
            auto& engine = quickPanel_->engine();
            engine.onDismiss = [this] {
                if (quickPanel_) quickPanel_->hide();
            };
            engine.onAction = [this](const std::string& actionId, const std::string&) {
                if (quickPanel_) quickPanel_->hide();
                if (actionId == "capture") Perform(HostAction::Capture, IpcRole::Host);
                else if (actionId == "clipboard") Perform(HostAction::Clipboard, IpcRole::Host);
                else if (actionId == "island") ToggleNativeIsland();
                else if (actionId == "calendar") Perform(HostAction::OpenCalendar, IpcRole::Host);
                else if (actionId == "markdown") Perform(HostAction::OpenMarkdown, IpcRole::Host);
                else if (actionId == "note") LaunchTool("notes:open-latest");
                else if (actionId == "voice") LaunchTool("voice:open");
                else if (actionId == "translate") LaunchTool("text-tools:open", R"([{"mode":"translate","text":""}])");
                else if (actionId == "edit-image") LaunchTool("image-editor:open", "[{}]");
                else if (actionId == "recorder") LaunchTool("recorder:open");
                else if (actionId == "stepshot") LaunchTool("stepshot:open");
                else if (actionId == "lan") LaunchTool("lan:open");
                else if (actionId == "shelf") LaunchTool("workspace:open");
                else {
                    ShowNativeToast(L"动作已触发", WidenUtf8(actionId), suira::surfaces::ToastType::info);
                }
            };
            engine.onLaunchApp = [this](const suira::quickpanel::AppItem& app) {
                if (quickPanel_) quickPanel_->hide();
                const auto& target = app.path.empty() ? app.targetPath : app.path;
                if (!target.empty()) ShellExecuteW(nullptr, L"open", target.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
            };
        }
        quickPanel_->setTheme(dark ? suira::quickpanel::PanelTheme::Dark : suira::quickpanel::PanelTheme::Light);
        if (quickPanel_->hwnd() && IsWindowVisible(quickPanel_->hwnd())) {
            quickPanel_->hide();
            return RpcResult::Success("{\"ok\":true,\"native\":true,\"visible\":false}");
        }
        quickPanel_->engine().setApps(LoadQuickPanelApps());
        if (!quickPanel_->hwnd()) {
            constexpr UINT width = 940;
            constexpr UINT height = 380;
            const int screenW = GetSystemMetrics(SM_CXSCREEN);
            const int screenH = GetSystemMetrics(SM_CYSCREEN);
            const int x = std::max(0, (screenW - static_cast<int>(width)) / 2);
            const int y = std::max(0, (screenH - static_cast<int>(height)) / 2);
            if (FAILED(quickPanel_->create(x, y, width, height))) {
                return RpcResult::Error("NATIVE_PANEL_FAILED", "无法创建原生动作面板");
            }
        }
        if (FAILED(quickPanel_->show())) {
            return RpcResult::Error("NATIVE_PANEL_FAILED", "无法显示原生动作面板");
        }
        return RpcResult::Success("{\"ok\":true,\"native\":true,\"visible\":true}");
    }

    std::vector<suira::quickpanel::AppItem> LoadQuickPanelApps() const {
        std::vector<suira::quickpanel::AppItem> result;
        if (!services_) return result;
        const auto listed = services_->Request("apps:list", "[]");
        if (!listed.errorCode.empty()) return result;
        for (const auto item : SplitJsonArray(listed.json)) {
            const auto name = WidenUtf8(FindJsonStringProperty(item, "name", ""));
            const auto path = WidenUtf8(FindJsonStringProperty(item, "filePath", ""));
            const auto target = WidenUtf8(FindJsonStringProperty(item, "targetPath", ""));
            if (name.empty() || (path.empty() && target.empty())) continue;
            result.push_back({name, path, target});
        }
        return result;
    }

    RpcResult ToggleNativeClipboardBar() {
        const bool dark = IsSystemDarkTheme();
        if (!clipboardEngine_) {
            clipboardEngine_ = std::make_unique<suira::clipboardbar::ClipboardBarEngine>();
            clipboardEngine_->onDismiss = [this] {
                if (clipboardWindow_ && clipboardWindow_->hwnd()) ShowWindow(clipboardWindow_->hwnd(), SW_HIDE);
            };
            clipboardEngine_->onPaste = [this](const suira::clipboardbar::ClipboardItem& item) {
                bool copied = false;
                if (item.kind == "image" && !item.filePath.empty()) {
                    try {
                        const auto bytes = ReadImageFile(item.filePath);
                        suira::clipboard::ImagePayload payload;
                        copied = SUCCEEDED(suira::clipboard::PrepareImagePayload(bytes, payload)) &&
                            suira::clipboard::SetImageClipboard(payload,
                                clipboardWindow_ ? clipboardWindow_->hwnd() : nullptr);
                    } catch (...) {
                        copied = false;
                    }
                } else if (!item.text.empty()) {
                    copied = CopyTextToClipboard(item.text,
                        clipboardWindow_ ? clipboardWindow_->hwnd() : nullptr);
                }
                if (clipboardWindow_ && clipboardWindow_->hwnd()) ShowWindow(clipboardWindow_->hwnd(), SW_HIDE);
                if (copied) {
                    ShowNativeToast(L"已复制到剪贴板", item.title.empty() ?
                        (item.kind == "image" ? L"图片内容" : L"文本内容") : item.title);
                } else {
                    ShowNativeToast(L"复制失败", L"该内容无法读取或剪贴板暂时不可用",
                        suira::surfaces::ToastType::error);
                }
            };
            clipboardEngine_->onPinToggle = [this](const suira::clipboardbar::ClipboardItem& item) {
                if (!store_) return;
                store_->Request("content:toggle-pin", "[" + QuoteJson(item.id) + "]");
                const auto refreshed = store_->Request("content:list", "[]");
                if (refreshed.errorCode.empty() && clipboardEngine_) {
                    clipboardEngine_->setItemsFromJson(refreshed.json);
                    if (clipboardWindow_) clipboardWindow_->render();
                }
            };
            clipboardEngine_->onDelete = [this](const suira::clipboardbar::ClipboardItem& item) {
                if (!store_) return;
                store_->Request("content:remove", "[" + QuoteJson(item.id) + "]");
                const auto refreshed = store_->Request("content:list", "[]");
                if (refreshed.errorCode.empty() && clipboardEngine_) {
                    clipboardEngine_->setItemsFromJson(refreshed.json);
                    if (clipboardWindow_) clipboardWindow_->render();
                }
            };
            clipboardWindow_ = std::make_unique<suira::clipboardbar::NativeClipboardBarWindow>(*clipboardEngine_);
        }
        if (clipboardWindow_->hwnd() && IsWindowVisible(clipboardWindow_->hwnd())) {
            ShowWindow(clipboardWindow_->hwnd(), SW_HIDE);
            return RpcResult::Success("{\"ok\":true,\"native\":true,\"visible\":false}");
        }
        if (store_) {
            const auto listed = store_->Request("content:list", "[]");
            if (listed.errorCode.empty()) clipboardEngine_->setItemsFromJson(listed.json);
        }
        if (!clipboardWindow_->hwnd()) {
            const int screenW = GetSystemMetrics(SM_CXSCREEN);
            const int screenH = GetSystemMetrics(SM_CYSCREEN);
            const int width = std::min(1120, std::max(640, screenW - 80));
            const int height = 280;
            const int left = std::max(0, (screenW - width) / 2);
            const int top = std::max(0, screenH - height - 56);
            const RECT bounds{left, top, left + width, top + height};
            const auto theme = dark ? suira::clipboardbar::Theme::Dark : suira::clipboardbar::Theme::Light;
            if (FAILED(clipboardWindow_->create(bounds, theme, true))) {
                return RpcResult::Error("NATIVE_CLIPBOARD_FAILED", "无法创建原生剪贴板栏");
            }
        } else {
            ShowWindow(clipboardWindow_->hwnd(), SW_SHOW);
            SetForegroundWindow(clipboardWindow_->hwnd());
            clipboardWindow_->render();
        }
        return RpcResult::Success("{\"ok\":true,\"native\":true,\"visible\":true}");
    }

    RpcResult OpenNativeCaptureOverlay() {
        const int screenW = GetSystemMetrics(SM_CXSCREEN);
        const int screenH = GetSystemMetrics(SM_CYSCREEN);
        if (screenW <= 0 || screenH <= 0) return RpcResult::Error("CAPTURE_FAILED", "无法获取屏幕尺寸");
        std::vector<std::uint8_t> bgra(static_cast<std::size_t>(screenW) * static_cast<std::size_t>(screenH) * 4, 0xFF);
        if (const HDC screenDc = GetDC(nullptr)) {
            if (const HDC memDc = CreateCompatibleDC(screenDc)) {
                BITMAPINFO bmi{};
                bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
                bmi.bmiHeader.biWidth = screenW;
                bmi.bmiHeader.biHeight = -screenH;
                bmi.bmiHeader.biPlanes = 1;
                bmi.bmiHeader.biBitCount = 32;
                bmi.bmiHeader.biCompression = BI_RGB;
                void* bits = nullptr;
                if (const HBITMAP dib = CreateDIBSection(screenDc, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0)) {
                    const HGDIOBJ prev = SelectObject(memDc, dib);
                    BitBlt(memDc, 0, 0, screenW, screenH, screenDc, 0, 0, SRCCOPY | CAPTUREBLT);
                    std::copy_n(static_cast<const std::uint8_t*>(bits), bgra.size(), bgra.data());
                    SelectObject(memDc, prev);
                    DeleteObject(dib);
                }
                DeleteDC(memDc);
            }
            ReleaseDC(nullptr, screenDc);
        }
        overlayWindow_.reset();
        overlayEngine_ = std::make_unique<suira::overlay::OverlayEngine>(screenW, screenH, std::move(bgra));
        overlayWindow_ = std::make_unique<suira::overlay::NativeOverlayWindow>(
            *overlayEngine_,
            [this](std::vector<std::uint8_t> pngBytes, suira::overlay::RectF rect) {
                if (overlayWindow_) overlayWindow_->close();
                suira::clipboard::ImagePayload payload;
                const auto decoded = suira::clipboard::PrepareImagePayload(pngBytes, payload);
                if (FAILED(decoded)) {
                    ShowNativeToast(L"截图处理失败", L"无法解码所选区域", suira::surfaces::ToastType::error);
                    return;
                }
                if (!store_) {
                    ShowNativeToast(L"截图保存失败", L"原生存储尚未就绪", suira::surfaces::ToastType::error);
                    return;
                }
                constexpr std::string_view source =
                    R"({"type":"capture","acquisitionMethod":"native-overlay","confidence":"certain"})";
                const auto saved = store_->SaveImagePng("截图", pngBytes, source);
                if (!saved.errorCode.empty()) {
                    ShowNativeToast(L"截图保存失败", WidenUtf8(saved.errorMessage), suira::surfaces::ToastType::error);
                    return;
                }
                const std::wstring dims = std::to_wstring(static_cast<int>(rect.w)) + L"×" +
                    std::to_wstring(static_cast<int>(rect.h)) + L" (" + std::to_wstring(pngBytes.size() / 1024) + L" KB)";
                if (suira::clipboard::SetImageClipboard(payload)) {
                    ShowNativeToast(L"截图已保存并复制", dims);
                } else {
                    ShowNativeToast(L"截图已保存", L"但暂时无法写入系统剪贴板", suira::surfaces::ToastType::error);
                }
            },
            [this] {
                if (overlayWindow_) overlayWindow_->close();
            });
        overlayWindow_->create(0, 0, true);
        return RpcResult::Success("{\"ok\":true,\"native\":true}");
    }

    static IpcRole RoleForWindow(std::string_view windowId) {
        if (windowId == "main") return IpcRole::Main;
        if (windowId == "panel") return IpcRole::Panel;
        if (windowId == "clipboard") return IpcRole::Clipboard;
        if (windowId == "calendar") return IpcRole::Calendar;
        if (windowId == "markdown") return IpcRole::Markdown;
        if (windowId == "recorder") return IpcRole::Recorder;
        if (windowId == "stepshot") return IpcRole::Stepshot;
        if (windowId == "voice") return IpcRole::Voice;
        if (windowId == "lan-share") return IpcRole::LanShare;
        if (windowId == "notes") return IpcRole::Notes;
        if (windowId == "text-tools") return IpcRole::Text;
        if (windowId == "ocr-window") return IpcRole::OcrWindow;
        if (windowId == "image-editor") return IpcRole::Editor;
        if (windowId == "long-preview") return IpcRole::LongPreview;
        return IpcRole::Untrusted;
    }

    static std::string_view WindowIdForRole(IpcRole role) {
        switch (role) {
        case IpcRole::Panel: return "panel";
        case IpcRole::Clipboard: return "clipboard";
        case IpcRole::Calendar: return "calendar";
        case IpcRole::Markdown: return "markdown";
        case IpcRole::Recorder: return "recorder";
        case IpcRole::Stepshot: return "stepshot";
        case IpcRole::Voice: return "voice";
        case IpcRole::LanShare: return "lan-share";
        case IpcRole::Notes: return "notes";
        case IpcRole::Text: return "text-tools";
        case IpcRole::OcrWindow: return "ocr-window";
        case IpcRole::Editor: return "image-editor";
        case IpcRole::LongPreview: return "long-preview";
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
        options.onReady = [this](std::string_view windowId) {
            const auto found = readyEvents_.find(windowId);
            if (found == readyEvents_.end() || !webView_) return;
            webView_->postMessageJson(windowId, found->second);
            readyEvents_.erase(found);
        };
        options.onClosed = [this](std::string_view windowId) {
            readyEvents_.erase(std::string(windowId));
            toolData_.erase(std::string(windowId));
        };
        options.onError = [this](std::string_view, HRESULT error) {
            OutputDebugStringW(L"Suira host: WebView2 window error\n");
            if (error == HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND)) {
                if (runtimeRecoveryPrompted_) return;
                runtimeRecoveryPrompted_ = true;
                const int choice = MessageBoxW(nullptr,
                    L"随序的界面需要 Microsoft Edge WebView2 Runtime，但系统未能找到它。\n\n是否打开 Microsoft 官方下载页面？安装后请重新启动随序。",
                    L"需要 WebView2 Runtime", MB_YESNO | MB_ICONWARNING | MB_SETFOREGROUND);
                if (choice == IDYES) {
                    const auto opened = ShellExecuteW(nullptr, L"open",
                        L"https://developer.microsoft.com/microsoft-edge/webview2/", nullptr, nullptr, SW_SHOWNORMAL);
                    if (reinterpret_cast<INT_PTR>(opened) <= 32) {
                        ShowNativeToast(L"无法打开下载页面", L"请在浏览器中访问 Microsoft WebView2 Runtime 下载页",
                            suira::surfaces::ToastType::error);
                    }
                }
                return;
            }
            ShowNativeToast(L"WebView2 窗口启动失败", L"请重新打开窗口；如果问题持续，请检查安装文件。",
                suira::surfaces::ToastType::error);
        };
        options.onRuntimeUpdate = [this] {
            if (runtimeUpdateNotified_) return;
            runtimeUpdateNotified_ = true;
            ShowNativeToast(L"WebView2 Runtime 已更新", L"请在方便时重启随序，以应用最新运行时。",
                suira::surfaces::ToastType::info);
        };
        webView_ = std::make_unique<WebView2Host>(std::move(options));
    }

    RpcResult OpenOrFocusWindow(std::string id, std::wstring title, std::wstring entryPath,
        bool frameless, bool customTitlebar, bool alwaysOnTop, WindowBackdrop backdrop, int width, int height,
        std::string readyEvent = {}) {
        EnsureHost();
        if (const auto existing = webView_->window(id)) {
            ShowWindow(existing->hwnd, IsIconic(existing->hwnd) ? SW_RESTORE : SW_SHOW);
            SetForegroundWindow(existing->hwnd);
            if (!readyEvent.empty()) {
                if (existing->ready) webView_->postMessageJson(id, readyEvent);
                else readyEvents_[id] = std::move(readyEvent);
            }
            return RpcResult::Success("{\"ok\":true,\"reused\":true}");
        }
        WindowSpec spec;
        spec.id = std::move(id);
        spec.title = std::move(title);
        spec.entryPath = std::move(entryPath);
        spec.frameless = frameless;
        spec.customTitlebar = customTitlebar;
        spec.skipTaskbar = frameless && !customTitlebar;
        spec.alwaysOnTop = alwaysOnTop;
        spec.backdrop = backdrop;
        spec.transparent = frameless;
        spec.iconPath = std::filesystem::path(config_.appRootDir) / L"assets/icon.ico";
        const int screenW = GetSystemMetrics(SM_CXSCREEN);
        const int screenH = GetSystemMetrics(SM_CYSCREEN);
        const int left = std::max(0, (screenW - width) / 2);
        const int top = std::max(0, (screenH - height) / 2);
        spec.bounds = RECT{left, top, left + width, top + height};
        if (!readyEvent.empty()) readyEvents_[spec.id] = std::move(readyEvent);
        const HRESULT hr = webView_->openWindow(spec);
        if (FAILED(hr)) {
            readyEvents_.erase(spec.id);
            return RpcResult::Error("WEBVIEW2_OPEN_FAILED", "无法打开窗口");
        }
        return RpcResult::Success("{\"ok\":true,\"reused\":false}");
    }

    static std::string ReadyEvent(std::string_view channel, std::string_view payload) {
        return "{\"type\":\"event\",\"channel\":" + QuoteJson(channel) + ",\"args\":[" +
            std::string(payload) + "]}";
    }

    void LaunchTool(std::string_view channel, std::string_view args = "[]") {
        const auto result = OpenTool(channel, args, IpcRole::Host);
        if (!result.errorCode.empty()) {
            ShowNativeToast(L"工具暂时无法打开", WidenUtf8(result.errorMessage),
                suira::surfaces::ToastType::error);
        }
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
    ISuiraStoreBackend* store_ = nullptr;
    ISuiraServicesBackend* services_ = nullptr;
    HostRuntime* host_ = nullptr;
    std::unique_ptr<WebView2Host> webView_;
    std::unique_ptr<suira::surfaces::MiniSurfaceGraphics> miniGraphics_;
    std::unique_ptr<suira::surfaces::NativePinWindow> pin_;
    std::unique_ptr<suira::surfaces::NativeIslandSurface> island_;
    std::unique_ptr<suira::surfaces::NativeToastSurface> toast_;
    std::unique_ptr<suira::quickpanel::NativeQuickPanelWindow> quickPanel_;
    std::unique_ptr<suira::clipboardbar::ClipboardBarEngine> clipboardEngine_;
    std::unique_ptr<suira::clipboardbar::NativeClipboardBarWindow> clipboardWindow_;
    std::unique_ptr<suira::overlay::OverlayEngine> overlayEngine_;
    std::unique_ptr<suira::overlay::NativeOverlayWindow> overlayWindow_;
    std::map<std::string, std::string, std::less<>> readyEvents_;
    std::map<std::string, std::string, std::less<>> toolData_;
    bool comOwned_ = false;
    bool runtimeRecoveryPrompted_ = false;
    bool runtimeUpdateNotified_ = false;
};

class FullServicesBackend final : public ISuiraServicesBackend {
public:
    FullServicesBackend(std::wstring userDataDir, std::wstring appRootDir)
        : userDataDir_(std::move(userDataDir)), appRootDir_(std::move(appRootDir)) {}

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

    bool HandlesWorkspaceChannel(std::string_view channel) const noexcept override {
        try {
            EnsureWorkspace();
            return workspace_ && workspace_->handles(channel);
        } catch (...) {
            return false;
        }
    }

    RpcResult DispatchWorkspace(std::string_view channel, std::string_view argsJson, IpcRole caller) override {
        EnsureWorkspace();
        if (!workspace_) return RpcResult::Error("IPC_FAILED", "工作区服务不可用");
        return workspace_->dispatch(channel, argsJson, caller);
    }

private:
    void EnsureApps() {
        if (appsLoaded_) return;
        apps_ = scanInstalledApps();
        appsLoaded_ = true;
    }

    void EnsureWorkspace() const {
        if (!workspace_) {
            workspace_ = std::make_unique<WorkspaceIpcRouter>(userDataDir_, appRootDir_);
        }
    }

    std::wstring userDataDir_;
    std::wstring appRootDir_;
    std::vector<AppEntry> apps_;
    bool appsLoaded_ = false;
    mutable std::unique_ptr<WorkspaceIpcRouter> workspace_;
    LocalHttpServer http_;
};

} // namespace

HostBackends CreateFullHostBackends(const HostConfig& config) {
    HostBackends backends;
    auto store = std::make_unique<FullStoreBackend>(config.userDataDir);
    auto* storePtr = store.get();
    backends.store = std::move(store);
    auto services = std::make_unique<FullServicesBackend>(config.userDataDir, config.appRootDir);
    auto* servicesPtr = services.get();
    backends.services = std::move(services);
    backends.webView = std::make_unique<FullWebViewBackend>(config, storePtr, servicesPtr);
    return backends;
}

} // namespace suira
