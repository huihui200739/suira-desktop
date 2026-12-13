#include "suira_host.h"
#include "suira_image_clipboard.h"
#include "suira_d2d.h"
#include "suira_desktop_capture.h"
#include "suira_input.h"
#include "suira_license.h"
#include "suira_mini_surfaces.h"
#include "suira_overlay.h"
#include "suira_services.h"
#include "suira_store.h"
#include "suira_webview2.h"
#include "suira_workspace_ipc.h"

#include <objbase.h>
#include <shellapi.h>
#include <shlobj.h>

#include <algorithm>
#include <array>
#include <bit>
#include <charconv>
#include <cctype>
#include <cstddef>
#include <cstring>
#include <filesystem>
#include <limits>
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

std::optional<std::string_view> FindJsonValueProperty(std::string_view objJson, std::string_view key) {
    std::size_t position = 0;
    const auto skipWhitespace = [&] {
        while (position < objJson.size() && std::isspace(static_cast<unsigned char>(objJson[position]))) ++position;
    };
    skipWhitespace();
    if (position == objJson.size() || objJson[position++] != '{') return std::nullopt;

    for (;;) {
        skipWhitespace();
        if (position == objJson.size() || objJson[position] == '}') return std::nullopt;
        if (objJson[position] != '"') return std::nullopt;
        const std::size_t keyStart = position++;
        while (position < objJson.size()) {
            if (objJson[position] == '\\' && position + 1 < objJson.size()) position += 2;
            else if (objJson[position++] == '"') break;
        }
        const auto parsedKey = UnquoteJsonString(objJson.substr(keyStart, position - keyStart));
        skipWhitespace();
        if (position == objJson.size() || objJson[position++] != ':') return std::nullopt;
        skipWhitespace();

        const std::size_t valueStart = position;
        if (position < objJson.size() && (objJson[position] == '{' || objJson[position] == '[')) {
            int depth = 0;
            bool inString = false;
            do {
                const char ch = objJson[position++];
                if (inString) {
                    if (ch == '\\' && position < objJson.size()) ++position;
                    else if (ch == '"') inString = false;
                } else if (ch == '"') {
                    inString = true;
                } else if (ch == '{' || ch == '[') {
                    ++depth;
                } else if (ch == '}' || ch == ']') {
                    --depth;
                }
            } while (position < objJson.size() && depth > 0);
        } else if (position < objJson.size() && objJson[position] == '"') {
            ++position;
            while (position < objJson.size()) {
                if (objJson[position] == '\\' && position + 1 < objJson.size()) position += 2;
                else if (objJson[position++] == '"') break;
            }
        } else {
            while (position < objJson.size() && objJson[position] != ',' && objJson[position] != '}') ++position;
        }

        if (parsedKey && *parsedKey == key && valueStart < position) {
            return objJson.substr(valueStart, position - valueStart);
        }
        skipWhitespace();
        if (position == objJson.size() || objJson[position] == '}') return std::nullopt;
        if (objJson[position++] != ',') return std::nullopt;
    }
    return std::nullopt;
}

std::optional<std::string_view> FindJsonObjectProperty(std::string_view objJson, std::string_view key) {
    const auto value = FindJsonValueProperty(objJson, key);
    return value && value->starts_with("{") ? value : std::nullopt;
}

std::int64_t FindJsonIntegerProperty(std::string_view objJson, std::string_view key,
                                     std::int64_t fallback) {
    const auto raw = FindJsonValueProperty(objJson, key);
    if (!raw) return fallback;
    auto* endValue = raw->data() + raw->size();
    while (endValue > raw->data() && std::isspace(static_cast<unsigned char>(endValue[-1]))) --endValue;
    std::int64_t parsed = 0;
    const auto [end, error] = std::from_chars(raw->data(), endValue, parsed);
    return error == std::errc{} && end == endValue ? parsed : fallback;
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
        if (entry.text.empty() && entry.paths.empty()) return;
        try {
            EnsureOpen();
            if (!entry.paths.empty()) {
                std::string paths;
                for (const auto& path : entry.paths) {
                    if (path.empty()) continue;
                    if (!paths.empty()) paths += '\n';
                    paths += Utf8(path);
                }
                if (!paths.empty()) {
                    store_.addTextItem("文件", paths, "files",
                        R"({"type":"capture","acquisitionMethod":"clipboard","confidence":"certain"})");
                    return;
                }
            }
            const std::string text = Utf8(entry.text);
            if (text.empty()) return;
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
        const auto profilePath = std::filesystem::path(userDataDir_);
        std::error_code pathError;
        const bool databaseExists = std::filesystem::exists(dbPath, pathError);
        if (pathError) throw std::runtime_error("Cannot inspect the Suira database path");
        std::array<std::uint8_t, 32> key{};
        const auto keyStatus = selectWorkspaceKey(profilePath, key.data(), !databaseExists);
        if (keyStatus == WorkspaceKeyStatus::legacyPending) {
            throw std::runtime_error("Legacy Suira data has not been migrated");
        }
        if (keyStatus == WorkspaceKeyStatus::invalid) {
            throw std::runtime_error("The Suira workspace key is invalid or cannot be unlocked");
        }
        const bool haveKey = keyStatus == WorkspaceKeyStatus::loaded || keyStatus == WorkspaceKeyStatus::created;
        try {
            try {
                store_.open(dbPath, haveKey ? key.data() : nullptr, haveKey);
            } catch (const std::invalid_argument& error) {
                // Existing library may have been initialized in plaintext mode.
                if (std::string_view(error.what()) != "Encryption mode differs from the existing Suira library") {
                    throw;
                }
                store_.open(dbPath, haveKey ? key.data() : nullptr, false);
            }
        } catch (...) {
            SecureZeroMemory(key.data(), key.size());
            throw;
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
        toast_.reset();
        island_.reset();
        pin_.reset();
        miniGraphics_.reset();
        if (webView_) {
            webView_->destroyAll();
            webView_.reset();
        }
        if (inputModule_) {
            FreeLibrary(inputModule_);
            inputModule_ = nullptr;
            pasteToForeground_ = nullptr;
        }
        invocationTarget_.reset();
        popupVisible_.clear();
        popupShownPending_.clear();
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
            return TogglePopup("panel");
        case HostAction::Clipboard:
            return TogglePopup("clipboard");
        case HostAction::Capture:
            return OpenNativeCaptureOverlay();
        case HostAction::Hide:
            if (caller == IpcRole::Panel || caller == IpcRole::Clipboard) return HidePopup(caller);
            return ControlWindow(WindowIdForRole(caller), HostAction::Hide);
        case HostAction::Close:
            if (caller == IpcRole::Panel || caller == IpcRole::Clipboard) return HidePopup(caller);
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

    RpcResult PopupSearch(std::string_view query, IpcRole caller) override {
        return BuildPopupSearch(query, caller);
    }

    RpcResult PopupExecute(std::string_view kind, std::string_view id, IpcRole caller) override {
        return ExecutePopupItem(kind, id, caller);
    }

    RpcResult HidePopup(IpcRole caller) override {
        const auto id = WindowIdForRole(caller);
        if (id != "panel" && id != "clipboard") {
            return RpcResult::Error("IPC_FORBIDDEN", "This window cannot hide a popup");
        }
        if (!webView_ || !webView_->window(id)) return RpcResult::Success("{\"ok\":true}");
        if (!webView_->hidePopup(id)) return RpcResult::Error("POPUP_HIDE_FAILED", "Unable to hide popup");
        popupVisible_[std::string(id)] = false;
        popupShownPending_[std::string(id)] = false;
        return RpcResult::Success("{\"ok\":true}");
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

    static bool CopyFileListToClipboard(const std::vector<std::wstring>& paths, HWND owner) {
        if (paths.empty() || paths.size() > 128) return false;
        constexpr std::size_t maxPathChars = 32767;
        constexpr std::size_t maxListChars = 1'000'000;
        std::size_t characterCount = 1;
        for (const auto& path : paths) {
            if (path.empty() || path.size() > maxPathChars || path.find_first_of(L"\r\n") != std::wstring::npos ||
                path.find(L'\0') != std::wstring::npos ||
                path.size() + 1 > maxListChars - characterCount) return false;
            characterCount += path.size() + 1;
        }
        const std::size_t bytes = sizeof(DROPFILES) + characterCount * sizeof(wchar_t);
        std::unique_ptr<void, decltype(&GlobalFree)> memory(GlobalAlloc(GMEM_MOVEABLE, bytes), GlobalFree);
        if (!memory) return false;
        auto* drop = static_cast<DROPFILES*>(GlobalLock(memory.get()));
        if (!drop) return false;
        drop->pFiles = sizeof(DROPFILES);
        drop->pt = POINT{};
        drop->fNC = FALSE;
        drop->fWide = TRUE;
        auto* output = reinterpret_cast<wchar_t*>(reinterpret_cast<std::byte*>(drop) + sizeof(DROPFILES));
        for (const auto& path : paths) {
            output = std::copy(path.begin(), path.end(), output);
            *output++ = L'\0';
        }
        *output = L'\0';
        GlobalUnlock(memory.get());

        const HWND active = owner ? owner : GetActiveWindow();
        const HWND temporaryOwner = active ? nullptr : CreateWindowExW(0, L"Static", L"", 0,
            0, 0, 0, 0, HWND_MESSAGE, nullptr, GetModuleHandleW(nullptr), nullptr);
        const HWND clipboardOwner = active ? active : temporaryOwner;
        const std::unique_ptr<std::remove_pointer_t<HWND>, decltype(&DestroyWindow)> temporary(
            temporaryOwner, DestroyWindow);
        if (!clipboardOwner || !OpenClipboard(clipboardOwner)) return false;
        const bool copied = EmptyClipboard() && SetClipboardData(CF_HDROP, memory.get()) != nullptr;
        if (copied) memory.release();
        CloseClipboard();
        return copied;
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

    RpcResult ToggleNativeIsland() {
        try {
            EnsureMiniGraphics();
            if (!island_) island_ = std::make_unique<suira::surfaces::NativeIslandSurface>(*miniGraphics_);
            if (island_->hwnd() && IsWindowVisible(island_->hwnd())) island_->hide();
            else island_->show();
            return RpcResult::Success(IsWindowVisible(island_->hwnd())
                ? "{\"ok\":true,\"visible\":true}" : "{\"ok\":true,\"visible\":false}");
        } catch (const std::exception& error) {
            return RpcResult::Error("NATIVE_ISLAND_FAILED", error.what());
        } catch (...) {
            return RpcResult::Error("NATIVE_ISLAND_FAILED", "Unable to toggle the island");
        }
    }

    RpcResult TogglePopup(std::string_view id) {
        if (id != "panel" && id != "clipboard") {
            return RpcResult::Error("IPC_INVALID_REQUEST", "Unknown popup id");
        }
        EnsureHost();
        const auto existing = webView_->window(id);
        const std::string key(id);
        if (existing) {
            const bool requested = popupVisible_[key];
            const bool visible = requested && (!existing->ready || IsWindowVisible(existing->hwnd));
            if (visible) {
                if (!webView_->hidePopup(id)) return RpcResult::Error("POPUP_HIDE_FAILED", "Unable to hide popup");
                popupVisible_[key] = false;
                popupShownPending_[key] = false;
                return RpcResult::Success("{\"ok\":true,\"visible\":false}");
            }
        }

        CaptureInvocationTarget();
        const RECT bounds = PopupBounds(id);
        if (!existing) {
            WindowSpec spec;
            spec.id = key;
            spec.title = id == "panel" ? L"随序 · 动作面板" : L"随序 · 剪贴板";
            spec.entryPath = id == "panel" ? L"/src/popup-panel.html" : L"/src/popup-clipboard.html";
            spec.bounds = bounds;
            spec.frameless = true;
            spec.transparent = true;
            spec.skipTaskbar = true;
            spec.alwaysOnTop = true;
            spec.visible = true;
            spec.popup = true;
            spec.iconPath = std::filesystem::path(config_.appRootDir) / L"assets/icon.ico";
            const HRESULT opened = webView_->openWindow(spec);
            if (FAILED(opened)) return RpcResult::Error("WEBVIEW2_OPEN_FAILED", "Unable to create popup");
        }
        popupVisible_[key] = true;
        popupShownPending_[key] = true;
        if (!webView_->showPopup(id, bounds)) {
            popupVisible_[key] = false;
            popupShownPending_[key] = false;
            return RpcResult::Error("POPUP_SHOW_FAILED", "Unable to show popup");
        }
        AnnouncePopupShown(id);
        return RpcResult::Success("{\"ok\":true,\"visible\":true}");
    }

    static RECT PopupBounds(std::string_view id) {
        POINT cursor{};
        GetCursorPos(&cursor);
        const HMONITOR monitor = MonitorFromPoint(cursor, MONITOR_DEFAULTTONEAREST);
        MONITORINFO info{};
        info.cbSize = sizeof(info);
        RECT work{0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)};
        if (monitor && GetMonitorInfoW(monitor, &info)) work = info.rcWork;

        UINT dpi = 96;
        const HMODULE shcore = LoadLibraryExW(L"shcore.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (shcore) {
            using GetDpiForMonitorFn = HRESULT(WINAPI*)(HMONITOR, int, UINT*, UINT*);
            const auto symbol = GetProcAddress(shcore, "GetDpiForMonitor");
            const auto getDpi = symbol ? std::bit_cast<GetDpiForMonitorFn>(symbol) : nullptr;
            UINT xDpi = 96, yDpi = 96;
            if (getDpi && monitor && SUCCEEDED(getDpi(monitor, 0, &xDpi, &yDpi)) && xDpi) dpi = xDpi;
            FreeLibrary(shcore);
        }

        const int workLeft = static_cast<int>(work.left);
        const int workTop = static_cast<int>(work.top);
        const int workRight = static_cast<int>(work.right);
        const int workBottom = static_cast<int>(work.bottom);
        const int workWidth = (std::max)(1, workRight - workLeft);
        const int workHeight = (std::max)(1, workBottom - workTop);
        const int wantedWidth = MulDiv(940, static_cast<int>(dpi), 96);
        const int wantedHeight = MulDiv(id == "panel" ? 380 : 340, static_cast<int>(dpi), 96);
        const int width = (std::min)(wantedWidth, workWidth);
        const int height = (std::min)(wantedHeight, workHeight);
        const int left = workLeft + (workWidth - width) / 2;
        const int top = id == "panel"
            ? workTop + (workHeight - height) / 2
            : workBottom - height - MulDiv(24, static_cast<int>(dpi), 96);
        const int clampedTop = (std::clamp)(top, workTop, workBottom - height);
        return RECT{left, clampedTop, left + width, clampedTop + height};
    }

    void AnnouncePopupShown(std::string_view id) {
        if (!webView_) return;
        const auto popup = webView_->window(id);
        if (!popup || !popup->ready) {
            popupShownPending_[std::string(id)] = true;
            return;
        }
        const auto event = ReadyEvent("popup:shown", "null");
        if (SUCCEEDED(webView_->postMessageJson(id, event))) popupShownPending_[std::string(id)] = false;
        else popupShownPending_[std::string(id)] = true;
    }

    static std::string BoundedUtf8(std::string_view value, std::size_t maxBytes) {
        if (value.size() <= maxBytes) return std::string(value);
        std::size_t end = maxBytes;
        while (end && (static_cast<unsigned char>(value[end]) & 0xc0) == 0x80) --end;
        return std::string(value.substr(0, end));
    }

    RpcResult BuildPopupSearch(std::string_view query, IpcRole caller) {
        if (caller != IpcRole::Panel && caller != IpcRole::Clipboard) {
            return RpcResult::Error("IPC_FORBIDDEN", "This window cannot search popups");
        }
        if (query.size() > 256 || (!query.empty() && WidenUtf8(query).empty())) {
            return RpcResult::Error("IPC_INVALID_REQUEST", "Invalid popup query");
        }
        if (!store_ || !services_) return RpcResult::Error("BACKEND_UNAVAILABLE", "Popup search is unavailable");
        const std::wstring needle = LowerInvariant(WidenUtf8(query));
        std::string result = "[";
        std::size_t count = 0;
        auto append = [&](std::string_view id, std::string_view kind, std::string_view title,
                          std::string_view detail, std::string_view thumbnail = {}) {
            if (count >= 100 || id.empty() || title.empty()) return;
            if (!needle.empty()) {
                const auto combined = LowerInvariant(WidenUtf8(std::string(title) + " " + std::string(detail)));
                if (combined.find(needle) == std::wstring::npos) return;
            }
            if (count++) result += ',';
            result += "{\"id\":" + QuoteJson(id) + ",\"kind\":" + QuoteJson(kind) +
                ",\"title\":" + QuoteJson(BoundedUtf8(title, 240)) +
                ",\"detail\":" + QuoteJson(BoundedUtf8(detail, 360));
            if (!thumbnail.empty() && thumbnail.size() <= 160000 &&
                thumbnail.starts_with("data:image/")) {
                result += ",\"thumbnail\":" + QuoteJson(thumbnail);
            }
            result += '}';
        };

        if (caller == IpcRole::Panel) {
            const auto actions = services_->DispatchWorkspace("panel:actions", "[]", caller);
            if (!actions.errorCode.empty()) return actions;
            for (const auto raw : SplitJsonArray(actions.json)) {
                append(FindJsonStringProperty(raw, "id", ""), "action",
                    FindJsonStringProperty(raw, "label", ""), FindJsonStringProperty(raw, "hint", ""));
            }

            const auto apps = services_->Request(query.empty() ? "apps:list" : "apps:search",
                query.empty() ? "[]" : "[" + QuoteJson(query) + "]");
            if (!apps.errorCode.empty()) return apps;
            for (const auto raw : SplitJsonArray(apps.json)) {
                append(FindJsonStringProperty(raw, "filePath", ""), "app",
                    FindJsonStringProperty(raw, "name", ""), FindJsonStringProperty(raw, "targetPath", ""));
            }

            const auto snippets = services_->DispatchWorkspace("snippets:list", "[]", caller);
            if (!snippets.errorCode.empty()) return snippets;
            for (const auto raw : SplitJsonArray(snippets.json)) {
                const auto trigger = FindJsonStringProperty(raw, "trigger", "");
                append(FindJsonStringProperty(raw, "id", ""), "snippet",
                    FindJsonStringProperty(raw, "title", trigger), trigger);
            }
        }

        const std::string itemsArgs = "[\"\"," + QuoteJson(query) + "," +
            (query.empty() ? "40" : "80") + "]";
        const auto items = store_->Request("content:list", itemsArgs);
        if (!items.errorCode.empty()) return items;
        for (const auto raw : SplitJsonArray(items.json)) {
            const auto itemKind = FindJsonStringProperty(raw, "kind", "");
            const std::string_view kind = itemKind == "image" ? "image" :
                itemKind == "files" ? "file" :
                itemKind == "text" || itemKind == "link" ? "text" : "";
            if (kind.empty()) continue;
            append(FindJsonStringProperty(raw, "id", ""), kind,
                FindJsonStringProperty(raw, "title", ""),
                FindJsonStringProperty(raw, "text", ""),
                FindJsonStringProperty(raw, "thumbnail", ""));
        }
        result += ']';
        return RpcResult::Success(std::move(result));
    }

    static bool PropertyTrue(std::string_view object, std::string_view name) {
        const auto key = QuoteJson(name);
        auto position = object.find(key);
        if (position == std::string_view::npos) return false;
        position += key.size();
        while (position < object.size() && std::isspace(static_cast<unsigned char>(object[position]))) ++position;
        if (position == object.size() || object[position++] != ':') return false;
        while (position < object.size() && std::isspace(static_cast<unsigned char>(object[position]))) ++position;
        return object.substr(position).starts_with("true");
    }

    RpcResult StructuredFailure(const RpcResult& value, std::string_view fallbackCode,
                                std::string_view fallbackMessage) const {
        if (!value.errorCode.empty()) return value;
        if (PropertyTrue(value.json, "ok")) return value;
        auto message = FindJsonStringProperty(value.json, "error", fallbackMessage);
        if (message.empty()) message = std::string(fallbackMessage);
        return RpcResult::Error(fallbackCode, message);
    }

    bool ActionExists(std::string_view id, IpcRole caller) const {
        if (!services_) return false;
        const auto listed = services_->DispatchWorkspace("panel:actions", "[]", caller);
        if (!listed.errorCode.empty()) return false;
        for (const auto raw : SplitJsonArray(listed.json)) {
            if (FindJsonStringProperty(raw, "id", "") == id) return true;
        }
        return false;
    }

    bool AppIsAllowlisted(std::string_view path, IpcRole caller) const {
        if (!services_ || path.empty()) return false;
        const auto listed = services_->DispatchWorkspace("apps:list", "[]", caller);
        if (!listed.errorCode.empty()) return false;
        for (const auto raw : SplitJsonArray(listed.json)) {
            if (FindJsonStringProperty(raw, "filePath", "") == path) return true;
        }
        return false;
    }

    RpcResult ConsumePopupTrial(std::string_view feature) {
        if (!store_) return RpcResult::Error("STORE_UNAVAILABLE", "License storage is unavailable");
        const auto gate = HandleLicenseConsumeTrial(*store_, feature);
        if (!gate.errorCode.empty()) return gate;
        if (!PropertyTrue(gate.json, "allowed")) {
            return RpcResult::Error("PRO_TRIAL_EXHAUSTED",
                FindJsonStringProperty(gate.json, "message", "Pro trial uses are exhausted"));
        }
        if (PropertyTrue(gate.json, "trial")) {
            LicenseUpdated(HandleLicenseStatus(*store_).json);
        }
        return RpcResult::Success("{\"ok\":true}");
    }

    RpcResult OpenPopupTool(std::string_view channel, std::string_view args,
                            std::string_view trialFeature = {}) {
        if (!trialFeature.empty()) {
            const auto gate = ConsumePopupTrial(trialFeature);
            if (!gate.errorCode.empty()) return gate;
        }
        return OpenTool(channel, args, IpcRole::Panel);
    }

    static RpcResult ShowDesktop() {
        constexpr SHORT down = static_cast<SHORT>(0x8000);
        if ((GetAsyncKeyState(VK_LWIN) & down) || (GetAsyncKeyState(VK_RWIN) & down) ||
            (GetAsyncKeyState('D') & down)) {
            return RpcResult::Error("DESKTOP_ACTION_FAILED", "Release the Windows and D keys before showing the desktop");
        }
        INPUT inputs[4]{};
        inputs[0].type = INPUT_KEYBOARD;
        inputs[0].ki.wVk = VK_LWIN;
        inputs[1].type = INPUT_KEYBOARD;
        inputs[1].ki.wVk = 'D';
        inputs[2].type = INPUT_KEYBOARD;
        inputs[2].ki.wVk = 'D';
        inputs[2].ki.dwFlags = KEYEVENTF_KEYUP;
        inputs[3].type = INPUT_KEYBOARD;
        inputs[3].ki.wVk = VK_LWIN;
        inputs[3].ki.dwFlags = KEYEVENTF_KEYUP;
        if (SendInput(static_cast<UINT>(std::size(inputs)), inputs, sizeof(INPUT)) != std::size(inputs)) {
            INPUT releases[2]{};
            releases[0].type = INPUT_KEYBOARD;
            releases[0].ki.wVk = 'D';
            releases[0].ki.dwFlags = KEYEVENTF_KEYUP;
            releases[1].type = INPUT_KEYBOARD;
            releases[1].ki.wVk = VK_LWIN;
            releases[1].ki.dwFlags = KEYEVENTF_KEYUP;
            SendInput(static_cast<UINT>(std::size(releases)), releases, sizeof(INPUT));
            return RpcResult::Error("DESKTOP_ACTION_FAILED", "Windows could not show the desktop");
        }
        return RpcResult::Success("{\"ok\":true}");
    }

    RpcResult OpenMainPage(std::string_view page) {
        const auto event = ReadyEvent("app:navigate", QuoteJson(page));
        readyEvents_["main"] = event;
        const auto opened = Perform(HostAction::Show, IpcRole::Host);
        if (!opened.errorCode.empty()) {
            readyEvents_.erase("main");
            return opened;
        }
        const auto main = webView_ ? webView_->window("main") : std::nullopt;
        if (main && main->ready) {
            readyEvents_.erase("main");
            if (FAILED(webView_->postMessageJson("main", event))) {
                return RpcResult::Error("WEBVIEW2_POST_FAILED", "Unable to navigate the main window");
            }
        }
        return RpcResult::Success("{\"ok\":true}");
    }

    RpcResult PinLatestImage() {
        if (!store_) return RpcResult::Error("STORE_UNAVAILABLE", "Image storage is unavailable");
        const auto listed = store_->Request("content:list", "[\"image\",\"\",500]");
        if (!listed.errorCode.empty()) return listed;

        const auto entries = SplitJsonArray(listed.json);
        std::string_view latest;
        std::int64_t latestUpdatedAt = (std::numeric_limits<std::int64_t>::min)();
        for (const auto entry : entries) {
            if (FindJsonStringProperty(entry, "kind", "") != "image") continue;
            const auto updatedAt = FindJsonIntegerProperty(entry, "updatedAt", 0);
            if (latest.empty() || updatedAt > latestUpdatedAt) {
                latest = entry;
                latestUpdatedAt = updatedAt;
            }
        }
        if (latest.empty()) return RpcResult::Error("PIN_NO_IMAGE", "No saved image is available to pin");

        const auto itemId = FindJsonStringProperty(latest, "id", "");
        const auto imagePath = WidenUtf8(FindJsonStringProperty(latest, "filePath", ""));
        if (itemId.empty() || imagePath.empty() || !IsManagedImagePath(imagePath)) {
            return RpcResult::Error("PIN_IMAGE_UNAVAILABLE", "The latest saved image is unavailable");
        }

        try {
            suira::clipboard::ImagePayload payload;
            if (FAILED(suira::clipboard::PrepareImagePayloadFromFile(imagePath, payload)) ||
                !payload.width || !payload.height || payload.dibV5.size() <= sizeof(BITMAPV5HEADER)) {
                return RpcResult::Error("PIN_IMAGE_DECODE_FAILED", "Unable to decode the latest saved image");
            }
            const auto pixelBytes = static_cast<std::uint64_t>(payload.width) * payload.height * 4;
            if (pixelBytes > (std::numeric_limits<std::size_t>::max)() - sizeof(BITMAPV5HEADER) ||
                payload.dibV5.size() != sizeof(BITMAPV5HEADER) + static_cast<std::size_t>(pixelBytes)) {
                return RpcResult::Error("PIN_IMAGE_DECODE_FAILED", "The latest saved image has invalid pixel data");
            }

            suira::surfaces::BgraImage image;
            image.width = static_cast<int>(payload.width);
            image.height = static_cast<int>(payload.height);
            image.pixels.resize(static_cast<std::size_t>(pixelBytes));
            std::memcpy(image.pixels.data(), payload.dibV5.data() + sizeof(BITMAPV5HEADER), image.pixels.size());

            EnsureMiniGraphics();
            if (!pin_) pin_ = std::make_unique<suira::surfaces::NativePinWindow>(*miniGraphics_);
            pin_->setPassthrough(false);
            pin_->setCollapsed(false);
            pin_->setImage(std::move(image));

            POINT cursor{};
            GetCursorPos(&cursor);
            const HMONITOR monitor = MonitorFromPoint(cursor, MONITOR_DEFAULTTONEAREST);
            MONITORINFO info{};
            info.cbSize = sizeof(info);
            RECT work{0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)};
            if (monitor && GetMonitorInfoW(monitor, &info)) work = info.rcWork;
            const int width = static_cast<int>((std::clamp)(
                static_cast<double>(payload.width) * pin_->zoom(), 1.0, 16384.0));
            const int height = static_cast<int>((std::clamp)(
                static_cast<double>(payload.height) * pin_->zoom(), 1.0, 16384.0));
            const int left = (std::clamp<int>)(static_cast<int>(cursor.x) + 16, static_cast<int>(work.left),
                (std::max)(static_cast<int>(work.left), static_cast<int>(work.right) - width));
            const int top = (std::clamp<int>)(static_cast<int>(cursor.y) + 16, static_cast<int>(work.top),
                (std::max)(static_cast<int>(work.top), static_cast<int>(work.bottom) - height));
            pin_->show(left, top);
        } catch (const std::exception& error) {
            return RpcResult::Error("PIN_FAILED", error.what());
        } catch (...) {
            return RpcResult::Error("PIN_FAILED", "Unable to pin the latest saved image");
        }
        return RpcResult::Success("{\"ok\":true,\"pinned\":true,\"itemId\":" + QuoteJson(itemId) + "}");
    }

    RpcResult ExecutePopupAction(std::string_view id, IpcRole caller) {
        if (!ActionExists(id, caller)) return RpcResult::Error("IPC_FORBIDDEN", "Unknown panel action");
        if (id == "capture" || id == "annotate") return OpenNativeCaptureOverlay();
        if (id == "capture-translate") {
            const auto gate = ConsumePopupTrial("translate-voice");
            if (!gate.errorCode.empty()) return gate;
            return OpenNativeCaptureOverlay(true);
        }
        if (id == "pin") return PinLatestImage();
        if (id == "long-capture") {
            return RpcResult::Error("POPUP_ACTION_UNAVAILABLE",
                "Native long capture is unavailable because no capture-session backend is connected");
        }
        if (id == "shelf") return OpenMainPage("shelf");
        if (id == "clipboard") return TogglePopup("clipboard");
        if (id == "island") return ToggleNativeIsland();
        if (id == "calendar") return Perform(HostAction::OpenCalendar, IpcRole::Host);
        if (id == "markdown") return Perform(HostAction::OpenMarkdown, IpcRole::Host);
        if (id == "note") return OpenPopupTool("notes:open-latest", "[]");
        if (id == "voice") return OpenPopupTool("voice:open", "[]");
        if (id == "translate") {
            return OpenPopupTool("text-tools:open", "[{\"mode\":\"translate\",\"text\":\"\"}]", "translate-voice");
        }
        if (id == "edit-image") return OpenPopupTool("image-editor:open", "[{}]");
        if (id == "recorder") return OpenPopupTool("recorder:open", "[]");
        if (id == "stepshot") return OpenPopupTool("stepshot:open", "[]");
        if (id == "lan-share") return OpenPopupTool("lan:open", "[]");
        if (id == "desktop") return ShowDesktop();
        if (id == "ocr") {
            const auto images = store_->Request("content:list", "[\"image\",\"\",1]");
            if (!images.errorCode.empty()) return images;
            const auto entries = SplitJsonArray(images.json);
            if (entries.empty()) return RpcResult::Error("OCR_NO_IMAGE", "No saved image is available for OCR");
            const auto itemId = FindJsonStringProperty(entries.front(), "id", "");
            if (itemId.empty()) return RpcResult::Error("OCR_NO_IMAGE", "No saved image is available for OCR");
            return StructuredFailure(services_->DispatchWorkspace(
                "ocr:recognize-item", QuoteJson(itemId), IpcRole::Host),
                "OCR_FAILED", "Unable to recognize the saved image");
        }
        if (id == "text-clean") {
            const auto recent = store_->Request("content:list", "[\"text\",\"\",1]");
            if (!recent.errorCode.empty()) return recent;
            const auto entries = SplitJsonArray(recent.json);
            if (entries.empty()) return RpcResult::Error("TEXT_CLEAN_NO_TEXT", "No saved text is available to clean");
            const auto text = FindJsonStringProperty(entries.front(), "text", "");
            if (text.empty()) return RpcResult::Error("TEXT_CLEAN_NO_TEXT", "No saved text is available to clean");
            const auto args = "[{\"mode\":\"convert\",\"operation\":\"compact\",\"text\":" + QuoteJson(text) + "}]";
            return OpenPopupTool("text-tools:open", args);
        }
        if (id == "lock") {
            return LockWorkStation() ? RpcResult::Success("{\"ok\":true}") :
                RpcResult::Error("LOCK_FAILED", "Windows could not lock the session");
        }
        return RpcResult::Error("POPUP_ACTION_UNAVAILABLE", "This panel action is not connected to a native operation");
    }

    RpcResult PopupTargetReady() {
        if (!invocationTarget_) return RpcResult::Error("PASTE_TARGET_UNAVAILABLE", "No previous foreground window is available");
        if (!IsInvocationTargetCurrent(*invocationTarget_)) {
            invocationTarget_.reset();
            return RpcResult::Error("PASTE_TARGET_CHANGED", "The previous foreground window is no longer available");
        }
        if (!EnsurePasteBridge()) return RpcResult::Error("BACKEND_UNAVAILABLE", "Native paste support is unavailable");
        return RpcResult::Success("{\"ok\":true}");
    }

    struct PopupTarget {
        std::uint64_t hwnd = 0;
        std::uint32_t pid = 0;
        std::int64_t processStartedAt = 0;
    };

    using PasteFunction = int (*)(std::uint64_t, std::uint32_t, std::int64_t, std::uint32_t, std::uint64_t);

    static std::int64_t ProcessStartedAt(HANDLE process) {
        FILETIME created{}, exited{}, kernel{}, user{};
        if (!GetProcessTimes(process, &created, &exited, &kernel, &user)) return 0;
        ULARGE_INTEGER ticks{};
        ticks.LowPart = created.dwLowDateTime;
        ticks.HighPart = created.dwHighDateTime;
        constexpr std::int64_t epochOffsetMs = 11644473600000LL;
        return static_cast<std::int64_t>(ticks.QuadPart / 10000ULL) - epochOffsetMs;
    }

    void CaptureInvocationTarget() {
        const HWND foreground = GetForegroundWindow();
        DWORD pid = 0;
        if (!foreground || !GetWindowThreadProcessId(foreground, &pid) || pid == GetCurrentProcessId()) return;
        HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if (!process) {
            invocationTarget_.reset();
            return;
        }
        const auto started = ProcessStartedAt(process);
        CloseHandle(process);
        if (started <= 0) {
            invocationTarget_.reset();
            return;
        }
        invocationTarget_ = PopupTarget{reinterpret_cast<std::uint64_t>(foreground), pid, started};
    }

    static bool IsInvocationTargetCurrent(const PopupTarget& target) {
        const HWND hwnd = reinterpret_cast<HWND>(static_cast<std::uintptr_t>(target.hwnd));
        DWORD pid = 0;
        if (!IsWindow(hwnd) || !GetWindowThreadProcessId(hwnd, &pid) || pid != target.pid) return false;
        HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if (!process) return false;
        const auto started = ProcessStartedAt(process);
        CloseHandle(process);
        return started > 0 && started == target.processStartedAt;
    }

    bool EnsurePasteBridge() {
        if (pasteToForeground_) return true;
        if (!inputModule_) {
            const auto adjacent = std::filesystem::path(config_.executableDir) / L"suira_input.dll";
            inputModule_ = LoadLibraryExW(adjacent.c_str(), nullptr,
                LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
            if (!inputModule_) {
                const auto packaged = std::filesystem::path(config_.appRootDir) /
                    L"native/bin/win32-x64/suira_input.dll";
                inputModule_ = LoadLibraryExW(packaged.c_str(), nullptr,
                    LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
            }
        }
        if (!inputModule_) return false;
        const auto symbol = GetProcAddress(inputModule_, "suira_fg_paste");
        if (!symbol) return false;
        pasteToForeground_ = std::bit_cast<PasteFunction>(symbol);
        return pasteToForeground_ != nullptr;
    }

    RpcResult PasteToInvocationTarget() {
        const auto ready = PopupTargetReady();
        if (!ready.errorCode.empty()) return ready;
        const auto& target = *invocationTarget_;
        const int status = pasteToForeground_(target.hwnd, target.pid, target.processStartedAt,
            GetCurrentProcessId(), 0);
        if (status != SUIRA_FG_OK) {
            return RpcResult::Error("PASTE_FAILED", "Paste to the previous window failed (" +
                std::to_string(status) + ")");
        }
        return RpcResult::Success("{\"ok\":true}");
    }

    bool IsManagedImagePath(const std::wstring& candidate) const {
        std::error_code error;
        const auto resolved = std::filesystem::canonical(candidate, error);
        if (error || !std::filesystem::is_regular_file(resolved, error) || error) return false;
        std::vector<std::filesystem::path> roots = {
            std::filesystem::path(config_.userDataDir) / L"images"
        };
        if (store_) {
            const auto settings = store_->Request("settings:get", "[]");
            if (settings.errorCode.empty()) {
                const auto custom = WidenUtf8(FindJsonStringProperty(settings.json, "imageStorageDir", ""));
                if (!custom.empty()) roots.emplace_back(custom);
            }
        }
        for (auto root : roots) {
            error.clear();
            root = std::filesystem::canonical(root, error);
            if (error) continue;
            auto rootPart = root.begin();
            auto filePart = resolved.begin();
            for (; rootPart != root.end() && filePart != resolved.end(); ++rootPart, ++filePart) {
                if (CompareStringOrdinal(rootPart->c_str(), -1, filePart->c_str(), -1, TRUE) != CSTR_EQUAL) break;
            }
            if (rootPart == root.end()) return true;
        }
        return false;
    }

    static bool IsLocalDrivePath(std::wstring_view path) {
        const bool driveLetter = path.size() >= 3 &&
            ((path[0] >= L'A' && path[0] <= L'Z') || (path[0] >= L'a' && path[0] <= L'z'));
        return driveLetter && path[1] == L':' && (path[2] == L'\\' || path[2] == L'/');
    }

    static std::optional<std::vector<std::wstring>> ResolveStoredFilePaths(std::string_view serializedPaths) {
        const auto source = WidenUtf8(serializedPaths);
        if (source.empty()) return std::nullopt;
        std::vector<std::wstring> paths;
        std::size_t start = 0;
        while (start < source.size()) {
            auto end = source.find(L'\n', start);
            if (end == std::wstring::npos) end = source.size();
            auto path = source.substr(start, end - start);
            if (!path.empty() && path.back() == L'\r') path.pop_back();
            if (!path.empty()) {
                if (path.size() > 32767 || path.find(L'\0') != std::wstring::npos || !IsLocalDrivePath(path)) {
                    return std::nullopt;
                }
                std::error_code error;
                const auto resolved = std::filesystem::canonical(path, error);
                if (error) return std::nullopt;
                auto resolvedPath = resolved.native();
                if (resolvedPath.starts_with(L"\\\\?\\")) resolvedPath.erase(0, 4);
                if (!IsLocalDrivePath(resolvedPath)) return std::nullopt;
                const auto attributes = GetFileAttributesW(resolvedPath.c_str());
                if (attributes == INVALID_FILE_ATTRIBUTES || (attributes & FILE_ATTRIBUTE_DEVICE)) return std::nullopt;
                const bool isFile = std::filesystem::is_regular_file(resolvedPath, error);
                if (error) return std::nullopt;
                const bool isDirectory = std::filesystem::is_directory(resolvedPath, error);
                if (error || (!isFile && !isDirectory)) return std::nullopt;
                paths.push_back(std::move(resolvedPath));
                if (paths.size() > 128) return std::nullopt;
            }
            start = end + 1;
        }
        return paths.empty() ? std::nullopt : std::optional<std::vector<std::wstring>>(std::move(paths));
    }

    RpcResult ExecutePopupRecord(std::string_view kind, std::string_view id, IpcRole caller) {
        if (kind == "snippet") {
            if (caller != IpcRole::Panel) return RpcResult::Error("IPC_FORBIDDEN", "Clipboard popup cannot execute snippets");
            const auto snippets = services_->DispatchWorkspace("snippets:list", "[]", caller);
            if (!snippets.errorCode.empty()) return snippets;
            bool exists = false;
            for (const auto raw : SplitJsonArray(snippets.json)) {
                if (FindJsonStringProperty(raw, "id", "") == id) { exists = true; break; }
            }
            if (!exists) return RpcResult::Error("IPC_FORBIDDEN", "Unknown snippet id");
            const auto ready = PopupTargetReady();
            if (!ready.errorCode.empty()) return ready;
            const auto expanded = services_->DispatchWorkspace("snippets:expand", QuoteJson(id), caller);
            if (!expanded.errorCode.empty()) return expanded;
            if (!PropertyTrue(expanded.json, "ok")) return StructuredFailure(expanded, "SNIPPET_EXPAND_FAILED", "Unable to expand snippet");
            return PasteToInvocationTarget();
        }

        if (kind != "text" && kind != "image" && kind != "file") {
            return RpcResult::Error("IPC_INVALID_REQUEST", "Unsupported popup item kind");
        }
        const auto item = store_->Request("content:get", "[" + QuoteJson(id) + "]");
        if (!item.errorCode.empty()) return item;
        if (item.json == "null") return RpcResult::Error("CONTENT_NOT_FOUND", "Saved clipboard item was not found");
        const auto storedKind = FindJsonStringProperty(item.json, "kind", "");
        if (kind == "file") {
            if (storedKind != "files") return RpcResult::Error("IPC_FORBIDDEN", "Saved item is not a file list");
            auto serializedPaths = FindJsonStringProperty(item.json, "text", "");
            if (serializedPaths.empty()) serializedPaths = FindJsonStringProperty(item.json, "filePath", "");
            const auto paths = ResolveStoredFilePaths(serializedPaths);
            if (!paths) return RpcResult::Error("FILE_PATH_INVALID", "Saved file paths are missing, unavailable, or unsupported");
            const auto target = PopupTargetReady();
            if (!target.errorCode.empty()) return target;
            const auto popup = webView_->window(WindowIdForRole(caller));
            if (!popup || !CopyFileListToClipboard(*paths, popup->hwnd)) {
                return RpcResult::Error("CLIPBOARD_WRITE_FAILED", "Unable to copy the saved file list");
            }
            return PasteToInvocationTarget();
        }
        const auto target = PopupTargetReady();
        if (!target.errorCode.empty()) return target;
        if (kind == "text") {
            if (storedKind != "text" && storedKind != "link") {
                return RpcResult::Error("IPC_FORBIDDEN", "Saved item is not text");
            }
            const auto text = WidenUtf8(FindJsonStringProperty(item.json, "text", ""));
            if (text.empty() || !CopyTextToClipboard(text, webView_->window(WindowIdForRole(caller))->hwnd)) {
                return RpcResult::Error("CLIPBOARD_WRITE_FAILED", "Unable to copy saved text");
            }
            return PasteToInvocationTarget();
        }
        if (storedKind != "image") return RpcResult::Error("IPC_FORBIDDEN", "Saved item is not an image");
        const auto imagePath = WidenUtf8(FindJsonStringProperty(item.json, "filePath", ""));
        if (imagePath.empty() || !IsManagedImagePath(imagePath)) {
            return RpcResult::Error("IMAGE_PATH_FORBIDDEN", "Saved image is outside the managed image folders");
        }
        try {
            suira::clipboard::ImagePayload payload;
            if (FAILED(suira::clipboard::PrepareImagePayloadFromFile(imagePath, payload)) ||
                !suira::clipboard::SetImageClipboard(payload, webView_->window(WindowIdForRole(caller))->hwnd)) {
                return RpcResult::Error("CLIPBOARD_WRITE_FAILED", "Unable to copy saved image");
            }
        } catch (const std::exception& error) {
            return RpcResult::Error("CLIPBOARD_WRITE_FAILED", error.what());
        }
        return PasteToInvocationTarget();
    }

    RpcResult ExecutePopupItem(std::string_view kind, std::string_view id, IpcRole caller) {
        if ((caller != IpcRole::Panel && caller != IpcRole::Clipboard) || id.empty() || id.size() > 256) {
            return RpcResult::Error("IPC_INVALID_REQUEST", "Invalid popup item");
        }
        if (kind == "action") return caller == IpcRole::Panel
            ? ExecutePopupAction(id, caller)
            : RpcResult::Error("IPC_FORBIDDEN", "Clipboard popup cannot execute actions");
        if (kind == "app") {
            if (caller != IpcRole::Panel || !AppIsAllowlisted(id, caller)) {
                return RpcResult::Error("IPC_FORBIDDEN", "Application is not in the installed-app allowlist");
            }
            const auto opened = services_->DispatchWorkspace("quick:open-app", QuoteJson(id), caller);
            return StructuredFailure(opened, "APP_OPEN_FAILED", "Unable to open application");
        }
        return ExecutePopupRecord(kind, id, caller);
    }
    RpcResult OpenNativeCaptureOverlay(bool captureTranslate = false) {
        auto capture = suira::CaptureVirtualDesktop();
        if (!capture || !capture->valid()) {
            return RpcResult::Error("CAPTURE_FAILED", "Unable to capture the virtual desktop");
        }
        const int screenX = capture->left;
        const int screenY = capture->top;
        const int screenW = capture->width;
        const int screenH = capture->height;
        overlayWindow_.reset();
        overlayEngine_ = std::make_unique<suira::overlay::OverlayEngine>(
            screenW, screenH, std::move(capture->bgra));
        overlayWindow_ = std::make_unique<suira::overlay::NativeOverlayWindow>(
            *overlayEngine_,
            [this, captureTranslate](std::vector<std::uint8_t> pngBytes, suira::overlay::RectF rect) {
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
                if (!captureTranslate) return;

                const auto itemId = FindJsonStringProperty(saved.json, "id", "");
                if (itemId.empty() || !services_) {
                    ShowNativeToast(L"Capture translation failed", L"The screenshot was saved, but image recognition is unavailable",
                        suira::surfaces::ToastType::error);
                    return;
                }
                const auto recognized = StructuredFailure(services_->DispatchWorkspace(
                    "ocr:recognize-item", QuoteJson(itemId), IpcRole::Host),
                    "CAPTURE_TRANSLATE_OCR_FAILED", "Unable to recognize the selected capture");
                if (!recognized.errorCode.empty()) {
                    ShowNativeToast(L"Capture translation failed", WidenUtf8(recognized.errorMessage),
                        suira::surfaces::ToastType::error);
                    return;
                }
                const auto output = FindJsonObjectProperty(recognized.json, "output");
                const auto text = output ? FindJsonStringProperty(*output, "text", "") : std::string{};
                if (text.empty()) {
                    ShowNativeToast(L"Capture translation failed", L"No text was recognized in the screenshot",
                        suira::surfaces::ToastType::error);
                    return;
                }
                const auto args = "[{\"mode\":\"translate\",\"text\":" + QuoteJson(text) + "}]";
                const auto opened = OpenTool("text-tools:open", args, IpcRole::Panel);
                if (!opened.errorCode.empty()) {
                    ShowNativeToast(L"Translation tool could not be opened", WidenUtf8(opened.errorMessage),
                        suira::surfaces::ToastType::error);
                }
            },
            [this] {
                if (overlayWindow_) overlayWindow_->close();
            });
        overlayWindow_->create(screenX, screenY, true);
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
            if (!webView_) return;
            if (windowId == "panel" || windowId == "clipboard") {
                const auto key = std::string(windowId);
                const auto visible = popupVisible_.find(key);
                const auto pending = popupShownPending_.find(key);
                if (visible != popupVisible_.end() && visible->second &&
                    pending != popupShownPending_.end() && pending->second) {
                    AnnouncePopupShown(windowId);
                }
            }
            const auto found = readyEvents_.find(windowId);
            if (found != readyEvents_.end()) {
                webView_->postMessageJson(windowId, found->second);
                readyEvents_.erase(found);
            }
        };
        options.onClosed = [this](std::string_view windowId) {
            const auto key = std::string(windowId);
            readyEvents_.erase(key);
            toolData_.erase(key);
            popupVisible_.erase(key);
            popupShownPending_.erase(key);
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
    std::unique_ptr<suira::overlay::OverlayEngine> overlayEngine_;
    std::unique_ptr<suira::overlay::NativeOverlayWindow> overlayWindow_;
    std::map<std::string, std::string, std::less<>> readyEvents_;
    std::map<std::string, std::string, std::less<>> toolData_;
    std::map<std::string, bool, std::less<>> popupVisible_;
    std::map<std::string, bool, std::less<>> popupShownPending_;
    std::optional<PopupTarget> invocationTarget_;
    HMODULE inputModule_ = nullptr;
    PasteFunction pasteToForeground_ = nullptr;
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
