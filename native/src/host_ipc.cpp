#include "suira_host.h"
#include "suira_license.h"
#include "suira_updater.h"

#define _SILENCE_CXX20_U8PATH_DEPRECATION_WARNING
#include <shellapi.h>
#include <shobjidl.h>
#include <wrl/client.h>

#include <algorithm>
#include <cctype>
#include <filesystem>
#include <fstream>
#include <map>
#include <optional>
#include <set>
#include <stdexcept>
#include <utility>

namespace suira {
namespace {

std::filesystem::path pathFromUtf8(std::string_view value) {
    const auto* data = reinterpret_cast<const char8_t*>(value.data());
    return std::filesystem::path(std::u8string(data, value.size()));
}

constexpr std::size_t maxRequestBytes = 1024 * 1024;

enum class JsonKind { Null, Boolean, Number, String, Array, Object };

struct Json {
    JsonKind kind = JsonKind::Null;
    std::string key;
    std::string text;
    std::string_view raw;
    std::vector<Json> children;

    const Json& Find(std::string_view name) const {
        static const Json missing;
        if (kind == JsonKind::Object) {
            for (const auto& child : children) if (child.key == name) return child;
        }
        return missing;
    }

    bool Is(std::string_view value) const { return kind == JsonKind::String && text == value; }
};

struct InvalidJson {};

class JsonParser {
public:
    explicit JsonParser(std::string_view input) : input_(input) {}

    Json Parse() {
        if (input_.empty() || input_.size() > INT_MAX || !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
            input_.data(), static_cast<int>(input_.size()), nullptr, 0)) throw InvalidJson{};
        auto value = Value(0);
        Space();
        if (pos_ != input_.size()) throw InvalidJson{};
        return value;
    }

private:
    char Peek() const { return pos_ < input_.size() ? input_[pos_] : '\0'; }

    bool Take(char ch) {
        if (Peek() != ch) return false;
        ++pos_;
        return true;
    }

    void Require(char ch) { if (!Take(ch)) throw InvalidJson{}; }

    void Space() {
        while (Peek() == ' ' || Peek() == '\n' || Peek() == '\r' || Peek() == '\t') ++pos_;
    }

    void Literal(std::string_view word) {
        if (input_.substr(pos_, word.size()) != word) throw InvalidJson{};
        pos_ += word.size();
    }

    unsigned HexCodeUnit() {
        unsigned value = 0;
        for (int i = 0; i < 4; ++i) {
            const char digit = Peek();
            ++pos_;
            value *= 16;
            if (digit >= '0' && digit <= '9') value += digit - '0';
            else if (digit >= 'a' && digit <= 'f') value += digit - 'a' + 10;
            else if (digit >= 'A' && digit <= 'F') value += digit - 'A' + 10;
            else throw InvalidJson{};
        }
        return value;
    }

    void Unicode(std::string& result) {
        const unsigned high = HexCodeUnit();
        wchar_t units[] = {static_cast<wchar_t>(high), 0};
        std::size_t length = 1;
        if (high >= 0xD800 && high <= 0xDBFF) {
            Require('\\');
            Require('u');
            const unsigned low = HexCodeUnit();
            if (low < 0xDC00 || low > 0xDFFF) throw InvalidJson{};
            units[length++] = static_cast<wchar_t>(low);
        } else if (high >= 0xDC00 && high <= 0xDFFF) {
            throw InvalidJson{};
        }
        result += Utf8({units, length});
    }

    std::string String() {
        Require('"');
        std::string result;
        while (!Take('"')) {
            const auto ch = static_cast<unsigned char>(Peek());
            if (ch < 0x20) throw InvalidJson{};
            ++pos_;
            if (ch != '\\') {
                result += static_cast<char>(ch);
                continue;
            }
            const char escaped = Peek();
            ++pos_;
            switch (escaped) {
            case '"': case '\\': case '/': result += escaped; break;
            case 'b': result += '\b'; break;
            case 'f': result += '\f'; break;
            case 'n': result += '\n'; break;
            case 'r': result += '\r'; break;
            case 't': result += '\t'; break;
            case 'u': Unicode(result); break;
            default: throw InvalidJson{};
            }
        }
        return result;
    }

    void Digits() {
        const auto start = pos_;
        while (Peek() >= '0' && Peek() <= '9') ++pos_;
        if (pos_ == start) throw InvalidJson{};
    }

    void Number() {
        Take('-');
        if (!Take('0')) Digits();
        if (Take('.')) Digits();
        if (Take('e') || Take('E')) {
            if (!Take('+')) Take('-');
            Digits();
        }
    }

    void Children(Json& value, unsigned depth, bool object) {
        const char end = object ? '}' : ']';
        Space();
        if (Take(end)) return;
        std::set<std::string> keys;
        do {
            Space();
            std::string key;
            if (object) {
                key = String();
                if (!keys.insert(key).second) throw InvalidJson{};
                Space();
                Require(':');
            }
            auto child = Value(depth + 1);
            child.key = std::move(key);
            value.children.push_back(std::move(child));
            Space();
        } while (Take(','));
        Require(end);
    }

    Json Value(unsigned depth) {
        if (depth > 32) throw InvalidJson{};
        Space();
        const auto start = pos_;
        Json value;
        switch (Peek()) {
        case 'n': Literal("null"); break;
        case 't': Literal("true"); value.kind = JsonKind::Boolean; break;
        case 'f': Literal("false"); value.kind = JsonKind::Boolean; break;
        case '"': value.kind = JsonKind::String; value.text = String(); break;
        case '[': ++pos_; value.kind = JsonKind::Array; Children(value, depth, false); break;
        case '{': ++pos_; value.kind = JsonKind::Object; Children(value, depth, true); break;
        default: value.kind = JsonKind::Number; Number(); break;
        }
        value.raw = input_.substr(start, pos_ - start);
        return value;
    }

    std::string_view input_;
    std::size_t pos_ = 0;
};

std::string Quote(std::string_view value) {
    static constexpr char hex[] = "0123456789abcdef";
    std::string out = "\"";
    for (const auto ch : value) {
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

const char* Bool(bool value) { return value ? "true" : "false"; }

using Microsoft::WRL::ComPtr;

struct ComApartment {
    const HRESULT status = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    ~ComApartment() { if (SUCCEEDED(status)) CoUninitialize(); }
};

bool WritableDirectory(const std::filesystem::path& directory) {
    std::error_code error;
    if (!std::filesystem::is_directory(directory, error)) return false;
    for (unsigned attempt = 0; attempt < 3; ++attempt) {
        const auto probe = directory / (L".suira-write-" + std::to_wstring(GetTickCount64()) + L"-" + std::to_wstring(attempt));
        const auto handle = CreateFileW(probe.c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_DELETE, nullptr,
            CREATE_NEW, FILE_ATTRIBUTE_TEMPORARY | FILE_FLAG_DELETE_ON_CLOSE, nullptr);
        if (handle != INVALID_HANDLE_VALUE) {
            CloseHandle(handle);
            return true;
        }
        if (GetLastError() != ERROR_FILE_EXISTS) return false;
    }
    return false;
}

std::optional<std::filesystem::path> PickImageDirectory(HWND owner) {
    const ComApartment apartment;
    if (FAILED(apartment.status) && apartment.status != RPC_E_CHANGED_MODE) {
        throw std::runtime_error("无法初始化文件选择窗口");
    }
    ComPtr<IFileOpenDialog> dialog;
    if (FAILED(CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&dialog)))) {
        throw std::runtime_error("无法打开文件选择窗口");
    }
    FILEOPENDIALOGOPTIONS flags{};
    if (FAILED(dialog->GetOptions(&flags)) || FAILED(dialog->SetOptions(flags | FOS_FORCEFILESYSTEM |
        FOS_PATHMUSTEXIST | FOS_PICKFOLDERS))) throw std::runtime_error("无法配置文件选择窗口");
    const auto status = dialog->Show(owner);
    if (status == HRESULT_FROM_WIN32(ERROR_CANCELLED)) return std::nullopt;
    ComPtr<IShellItem> item;
    PWSTR raw = nullptr;
    if (FAILED(status) || FAILED(dialog->GetResult(&item)) || FAILED(item->GetDisplayName(SIGDN_FILESYSPATH, &raw))) {
        throw std::runtime_error("无法读取选择的文件夹路径");
    }
    const std::unique_ptr<wchar_t, decltype(&CoTaskMemFree)> path(raw, CoTaskMemFree);
    return std::filesystem::path(path.get()).lexically_normal();
}

std::filesystem::path defaultImageDirectory(const HostConfig& config) {
    return (std::filesystem::path(config.userDataDir) / L"images").lexically_normal();
}

std::filesystem::path configuredImageDirectory(const HostConfig& config, const Json& settings) {
    const auto& configured = settings.Find("imageStorageDir");
    if (configured.kind == JsonKind::String && !configured.text.empty()) {
        const auto candidate = pathFromUtf8(configured.text).lexically_normal();
        if (candidate.is_absolute()) return candidate;
    }
    return defaultImageDirectory(config);
}

RpcResult pickImageDirectory(HostBackends& backends, HWND owner) {
    const auto selected = PickImageDirectory(owner);
    if (!selected) return RpcResult::Success("{\"ok\":true,\"canceled\":true}");
    std::error_code error;
    if (!std::filesystem::is_directory(*selected, error) || !WritableDirectory(*selected)) {
        return RpcResult::Error("IMAGE_DIR_INVALID", "所选文件夹不可写");
    }
    const auto path = Utf8(selected->wstring());
    const auto update = backends.store->Request("settings:update", "[{\"imageStorageDir\":" + Quote(path) + "}]");
    if (!update.errorCode.empty()) return update;
    return RpcResult::Success("{\"ok\":true,\"path\":" + Quote(path) + ",\"settings\":" + update.json + "}");
}

RpcResult openImageDirectory(const HostConfig& config, HostBackends& backends) {
    const auto settingsResult = backends.store->Request("settings:get", "[]");
    if (!settingsResult.errorCode.empty()) return settingsResult;
    const auto settings = JsonParser(settingsResult.json).Parse();
    const auto configured = settings.Find("imageStorageDir");
    std::filesystem::path directory = configuredImageDirectory(config, settings);
    std::error_code error;
    if (configured.kind == JsonKind::String && !configured.text.empty() &&
        !std::filesystem::exists(directory, error)) {
        directory = defaultImageDirectory(config);
        error.clear();
    }
    if (!std::filesystem::exists(directory, error)) {
        std::filesystem::create_directories(directory, error);
    }
    if (error || !WritableDirectory(directory)) return RpcResult::Error("IMAGE_DIR_INVALID", "图片存储文件夹不可用");
    const auto result = ShellExecuteW(nullptr, L"open", directory.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
    if (reinterpret_cast<INT_PTR>(result) <= 32) return RpcResult::Error("IMAGE_DIR_OPEN_FAILED", "无法打开图片存储文件夹");
    return RpcResult::Success("{\"ok\":true,\"path\":" + Quote(Utf8(directory.wstring())) + "}");
}

constexpr std::uint32_t Role(IpcRole role) { return 1u << static_cast<unsigned>(role); }
constexpr auto mainRole = Role(IpcRole::Main);
constexpr auto panelRole = Role(IpcRole::Panel);
constexpr auto clipboardRole = Role(IpcRole::Clipboard);
constexpr auto workspaces = Role(IpcRole::Calendar) | Role(IpcRole::Markdown);
constexpr auto windowControls = mainRole | workspaces | Role(IpcRole::Text) |
    Role(IpcRole::Recorder) | Role(IpcRole::Stepshot) | Role(IpcRole::Voice) |
    Role(IpcRole::LanShare) | Role(IpcRole::Notes) | Role(IpcRole::OcrWindow) |
    Role(IpcRole::Editor) | Role(IpcRole::LongPreview);
constexpr auto pageRoles = (Role(IpcRole::Export) << 1) - mainRole;

enum class Route {
    Info, Action, Store, Services, CaptureWindows, OcrLanguages, WindowState,
    WorkspaceOpen, ToolOpen, ToolRequest, ToolWindow, PopupSearch, PopupExecute, ExecutionsList, ExecutionsRetry, Shortcuts,
    UpdatesState, UpdatesCheck, UpdatesDownload, UpdatesInstall,
    LanStatus, OpenDataDir, OpenFontLicense, PickImageDir, OpenImageDir,
    LicenseStatus, LicenseConsumeTrial, LicenseActivate, LicenseDeactivate, LicenseOpenBuy
};

struct Policy {
    std::string_view channel;
    std::uint32_t roles;
    Route route;
    HostAction action = HostAction::Show;
};

// Implemented subset of lib/window-ipc.js. Routes with no renderer grant are host-only.
constexpr Policy policies[] = {
    {"app:info", mainRole, Route::Info},
    {"app:open-data-dir", mainRole, Route::OpenDataDir},
    {"app:open-font-license", mainRole, Route::OpenFontLicense},
    {"settings:pick-image-dir", mainRole, Route::PickImageDir},
    {"settings:open-image-dir", mainRole, Route::OpenImageDir},
    {"app:quit", panelRole, Route::Action, HostAction::Quit},
    {"window:show", 0, Route::Action, HostAction::Show},
    {"window:hide", panelRole | clipboardRole, Route::Action, HostAction::Hide},
    {"window:close", windowControls | Role(IpcRole::LanShare), Route::Action, HostAction::Close},
    {"window:minimize", windowControls, Route::Action, HostAction::Minimize},
    {"window:maximize", windowControls, Route::Action, HostAction::Maximize},
    {"window:is-maximized", windowControls, Route::Action, HostAction::IsMaximized},
    {"window:reset", windowControls, Route::Action, HostAction::ResetBounds},
    {"window:state", windowControls, Route::WindowState},
    {"notes:hide-window", Role(IpcRole::Notes), Route::Action, HostAction::Close},
    {"notes:minimize-window", Role(IpcRole::Notes), Route::Action, HostAction::Minimize},
    {"voice:close", Role(IpcRole::Voice), Route::Action, HostAction::Close},
    {"image-editor:window", Role(IpcRole::Editor), Route::ToolWindow},
    {"workspace:open", mainRole, Route::WorkspaceOpen},
    {"recorder:open", mainRole | panelRole, Route::ToolOpen},
    {"stepshot:open", mainRole | panelRole, Route::ToolOpen},
    {"voice:open", mainRole, Route::ToolOpen},
    {"lan:open", mainRole | panelRole | clipboardRole | Role(IpcRole::LanShare), Route::ToolOpen},
    {"notes:open", mainRole | Role(IpcRole::Notes), Route::ToolOpen},
    {"notes:open-latest", mainRole, Route::ToolOpen},
    {"text-tools:open", mainRole | panelRole, Route::ToolOpen},
    {"ocr-window:open", mainRole | panelRole | Role(IpcRole::Overlay) | Role(IpcRole::Editor), Route::ToolOpen},
    {"image-editor:open", mainRole | clipboardRole | Role(IpcRole::ClipboardPreview) |
        Role(IpcRole::Editor), Route::ToolOpen},
    {"long-preview:open", mainRole | Role(IpcRole::LongCapture), Route::ToolOpen},
    {"image-editor:data", Role(IpcRole::Editor), Route::ToolRequest},
    {"ocr-window:data", Role(IpcRole::OcrWindow), Route::ToolRequest},
    {"text-tools:initial", Role(IpcRole::Text), Route::ToolRequest},
    {"executions:list", mainRole, Route::ExecutionsList},
    {"executions:retry", mainRole, Route::ExecutionsRetry},
    {"shortcuts:get", mainRole, Route::Shortcuts},
    {"shortcuts:check", mainRole, Route::Shortcuts},
    {"shortcuts:retry", mainRole, Route::Shortcuts},
    {"shortcuts:capture", mainRole, Route::Shortcuts},
    {"shortcuts:set", mainRole, Route::Shortcuts},
    {"shortcuts:clear", mainRole, Route::Shortcuts},
    {"shortcuts:restore-default", mainRole, Route::Shortcuts},
    {"updates:state", mainRole, Route::UpdatesState},
    {"updates:check", mainRole, Route::UpdatesCheck},
    {"updates:download", mainRole, Route::UpdatesDownload},
    {"updates:install", mainRole, Route::UpdatesInstall},
    {"lan:status", mainRole | panelRole, Route::LanStatus},
    {"capture:start", mainRole | panelRole, Route::Action, HostAction::Capture},
    {"theme:initial", pageRoles, Route::Store},
    {"theme:state", pageRoles, Route::Store},
    {"settings:get", mainRole | panelRole | workspaces, Route::Store},
    {"settings:update", mainRole | panelRole | workspaces, Route::Store},
    {"content:list", mainRole | panelRole | clipboardRole | Role(IpcRole::Text), Route::Store},
    {"content:get", mainRole | panelRole | clipboardRole, Route::Store},
    {"content:add-text", mainRole | panelRole | clipboardRole | Role(IpcRole::Text) |
        Role(IpcRole::Overlay) | Role(IpcRole::Editor), Route::Store},
    {"content:remove", mainRole, Route::Store},
    {"content:toggle-pin", mainRole | clipboardRole, Route::Store},
    {"search:query", mainRole | panelRole, Route::Store},
    {"popup:search", panelRole | clipboardRole, Route::PopupSearch},
    {"popup:execute", panelRole | clipboardRole, Route::PopupExecute},
    {"capture:windows", 0, Route::CaptureWindows},
    {"ocr:languages", 0, Route::OcrLanguages},
    {"apps:list", mainRole | panelRole, Route::Services},
    {"apps:search", mainRole | panelRole, Route::Services},
    {"license:status", mainRole | panelRole, Route::LicenseStatus},
    {"license:consume-trial", mainRole | panelRole, Route::LicenseConsumeTrial},
    {"license:activate", mainRole | panelRole, Route::LicenseActivate},
    {"license:deactivate", mainRole | panelRole, Route::LicenseDeactivate},
    {"license:open-buy", mainRole | panelRole, Route::LicenseOpenBuy}
};

bool AllowedSettings(IpcRole caller, const Json& args) {
    if (args.children.empty() || args.children[0].kind != JsonKind::Object) return false;
    if (caller != IpcRole::Host && !args.children[0].Find("license").raw.empty()) return false;
    if (caller == IpcRole::Main || caller == IpcRole::Host) return true;
    for (const auto& setting : args.children[0].children) {
        const auto key = std::string_view(setting.key);
        if (key == "theme" || key == "themeChosen") continue;
        if (caller == IpcRole::Panel && (key == "panelCompact" || key == "panelMaterial" || key == "panelGuideSeen")) continue;
        return false;
    }
    return true;
}

std::string Reply(std::string_view id, const RpcResult& result) {
    std::string out = "{\"type\":\"reply\",\"id\":";
    out += id;
    if (result.errorCode.empty()) return out + ",\"ok\":true,\"result\":" + result.json + '}';
    return out + ",\"ok\":false,\"error\":{\"code\":" + Quote(result.errorCode) +
        ",\"message\":" + Quote(result.errorMessage) + "}}";
}

class StandaloneStore final : public ISuiraStoreBackend {
public:
    RpcResult Request(std::string_view channel, std::string_view argsJson) override {
        if (channel == "theme:initial" || channel == "theme:state") return RpcResult::Success(Theme());
        if (channel == "content:list") return RpcResult::Success("[]");
        if (channel == "content:get") return RpcResult::Success("null");
        if (channel == "settings:update") {
            const auto args = JsonParser(argsJson).Parse();
            for (const auto& setting : args.children.front().children) {
                const auto known = settings_.find(setting.key);
                if (known == settings_.end()) continue;
                if (setting.key == "theme") {
                    if (!setting.Is("light") && !setting.Is("dark") && !setting.Is("system")) continue;
                } else if (setting.key == "panelMaterial") {
                    if (setting.kind != JsonKind::String) continue;
                } else if (setting.kind != JsonKind::Boolean) {
                    continue;
                }
                known->second = setting.raw;
            }
        } else if (channel != "settings:get") {
            return RpcResult::Error("BACKEND_UNAVAILABLE", "剪贴板历史尚未接入");
        }
        std::string result = "{";
        for (const auto& [key, value] : settings_) {
            if (result.size() > 1) result += ',';
            result += Quote(key) + ':' + value;
        }
        return RpcResult::Success(result + '}');
    }

    void ClipboardChanged(const ClipboardEntry&) override {}

private:
    std::string Theme() const {
        DWORD light = 1;
        DWORD bytes = sizeof(light);
        if (RegGetValueW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
            L"AppsUseLightTheme", RRF_RT_REG_DWORD, nullptr, &light, &bytes) != ERROR_SUCCESS) light = 1;
        const auto mode = JsonParser(settings_.at("theme")).Parse();
        const bool dark = mode.Is("dark") || (mode.Is("system") && !light);
        HIGHCONTRASTW contrast{};
        contrast.cbSize = sizeof(contrast);
        const bool forcedSolid = SystemParametersInfoW(SPI_GETHIGHCONTRAST, sizeof(contrast), &contrast, 0) &&
            (contrast.dwFlags & HCF_HIGHCONTRASTON);
        return std::string("{\"dark\":") + Bool(dark) + ",\"forcedSolid\":" + Bool(forcedSolid) +
            ",\"material\":" + settings_.at("panelMaterial") + '}';
    }

    std::map<std::string, std::string> settings_ = {
        {"theme", "\"system\""}, {"themeChosen", "false"}, {"panelCompact", "false"},
        {"panelMaterial", "\"liquid\""}, {"panelGuideSeen", "false"}
    };
};

class StandaloneWebView final : public ISuiraWebViewBackend {
public:
    bool Start(HostRuntime&) override { return true; }
    void Stop() noexcept override {}
    RpcResult Perform(HostAction, IpcRole) override {
        return RpcResult::Error("BACKEND_UNAVAILABLE", "窗口界面尚未接入");
    }
};

class StandaloneServices final : public ISuiraServicesBackend {
public:
    RpcResult Request(std::string_view, std::string_view) override { return RpcResult::Success("[]"); }
};

struct HotkeyChord {
    UINT modifiers = 0;
    UINT key = 0;
};

std::optional<HotkeyChord> ParseHotkey(std::string_view accelerator) {
    std::array<std::string_view, 2> parts{};
    std::size_t count = 0;
    std::size_t start = 0;
    while (start <= accelerator.size()) {
        const auto end = accelerator.find('+', start);
        if (count == parts.size()) return std::nullopt;
        parts[count++] = accelerator.substr(start, end == std::string_view::npos ? end : end - start);
        if (end == std::string_view::npos) break;
        start = end + 1;
    }
    if (count != parts.size()) return std::nullopt;
    auto lower = [](std::string_view value) {
        std::string result(value);
        std::transform(result.begin(), result.end(), result.begin(),
            [](unsigned char ch) { return static_cast<char>(std::tolower(ch)); });
        return result;
    };
    HotkeyChord chord;
    bool hasModifier = false;
    bool hasKey = false;
    for (const auto part : parts) {
        const auto name = lower(part);
        if (name == "alt") { chord.modifiers = MOD_ALT; hasModifier = true; continue; }
        if (name == "ctrl" || name == "control" || name == "commandorcontrol") {
            chord.modifiers = MOD_CONTROL; hasModifier = true; continue;
        }
        if (name == "shift") { chord.modifiers = MOD_SHIFT; hasModifier = true; continue; }
        if (hasKey || name.empty()) return std::nullopt;
        hasKey = true;
        if (name.size() == 1) {
            const auto value = static_cast<unsigned char>(name[0]);
            if ((value >= 'a' && value <= 'z') || (value >= '0' && value <= '9')) chord.key = value;
            else {
                const SHORT mapped = VkKeyScanW(static_cast<wchar_t>(value));
                if (mapped == -1) return std::nullopt;
                chord.key = LOBYTE(mapped);
            }
        } else if (name[0] == 'f' && name.size() <= 3) {
            try {
                const int function = std::stoi(name.substr(1));
                if (function < 1 || function > 24 || std::to_string(function) != name.substr(1)) return std::nullopt;
                chord.key = VK_F1 + function - 1;
            } catch (...) { return std::nullopt; }
        } else if (name == "space") chord.key = VK_SPACE;
        else if (name == "enter" || name == "return") chord.key = VK_RETURN;
        else if (name == "esc" || name == "escape") chord.key = VK_ESCAPE;
        else if (name == "tab") chord.key = VK_TAB;
        else if (name == "backspace") chord.key = VK_BACK;
        else if (name == "delete" || name == "del") chord.key = VK_DELETE;
        else if (name == "insert") chord.key = VK_INSERT;
        else if (name == "home") chord.key = VK_HOME;
        else if (name == "end") chord.key = VK_END;
        else if (name == "pageup") chord.key = VK_PRIOR;
        else if (name == "pagedown") chord.key = VK_NEXT;
        else if (name == "up" || name == "arrowup") chord.key = VK_UP;
        else if (name == "down" || name == "arrowdown") chord.key = VK_DOWN;
        else if (name == "left" || name == "arrowleft") chord.key = VK_LEFT;
        else if (name == "right" || name == "arrowright") chord.key = VK_RIGHT;
        else return std::nullopt;
    }
    if (!hasModifier || !hasKey) return std::nullopt;
    return chord;
}

constexpr std::array<std::string_view, 3> hotkeySettings = {
    "shortcutCapture", "shortcutClipboardBar", "shortcutQuick"
};
constexpr std::array<std::string_view, 3> hotkeyNames = {"capture", "clipboardBar", "quick"};
constexpr std::array<std::string_view, 3> defaultHotkeys = {"Alt+C", "Alt+V", "Alt+F1"};

} // namespace

std::string Utf8(std::wstring_view value) {
    if (value.empty()) return {};
    if (value.size() > INT_MAX) throw std::length_error("UTF-16 string too large");
    const auto length = static_cast<int>(value.size());
    const int bytes = WideCharToMultiByte(CP_UTF8, 0, value.data(), length, nullptr, 0, nullptr, nullptr);
    if (!bytes) throw std::runtime_error("UTF-8 conversion failed");
    std::string result(bytes, '\0');
    WideCharToMultiByte(CP_UTF8, 0, value.data(), length, result.data(), bytes, nullptr, nullptr);
    return result;
}

std::string ReadPackageVersion(const std::wstring& appRoot) {
    std::ifstream input((appRoot + L"\\package.json").c_str(), std::ios::binary | std::ios::ate);
    if (!input) return {};
    const std::streamoff length = input.tellg();
    if (length <= 0 || length > static_cast<std::streamoff>(maxRequestBytes)) return {};
    std::string data(static_cast<std::size_t>(length), '\0');
    input.seekg(0);
    if (!input.read(data.data(), static_cast<std::streamsize>(length))) return {};
    std::string_view json(data);
    if (json.starts_with("\xEF\xBB\xBF")) json.remove_prefix(3);
    try {
        const auto package = JsonParser(json).Parse();
        return package.Find("version").text;
    } catch (const InvalidJson&) {
        return {};
    }
}

RpcResult RpcResult::Success(std::string value) { return {std::move(value), {}, {}}; }

RpcResult RpcResult::Error(std::string_view code, std::string_view message) {
    return {"null", std::string(code), std::string(message)};
}

std::string HostDiagnostics::ToJson() const {
    std::string json = "{\"pid\":" + std::to_string(pid) + ",\"privateBytes\":" + std::to_string(privateBytes) +
        ",\"workingSetBytes\":" + std::to_string(workingSetBytes) + ",\"handleCount\":" + std::to_string(handleCount) +
        ",\"threadCount\":" + std::to_string(threadCount) + ",\"clipboardActive\":" + Bool(clipboardActive) +
        ",\"trayActive\":" + Bool(trayActive) + ",\"shellTrayPresent\":" + Bool(shellTrayPresent) +
        ",\"globalShortcutsEnabled\":" + Bool(globalShortcutsEnabled) +
        ",\"registeredHotkeys\":" + std::to_string(registeredHotkeys) +
        ",\"hotkeyErrors\":[";
    for (std::size_t i = 0; i < hotkeyErrors.size(); ++i) {
        if (i) json += ',';
        json += std::to_string(hotkeyErrors[i]);
    }
    json += "],\"loadedDlls\":[";
    for (std::size_t i = 0; i < loadedDlls.size(); ++i) {
        if (i) json += ',';
        json += Quote(loadedDlls[i]);
    }
    return json + "]}";
}

HostRuntime::HostRuntime(HostConfig config, HostBackends backends)
    : config_(std::move(config)), backends_(std::move(backends)),
      updater_(std::make_unique<NativeUpdater>(config_.version, config_.userDataDir)) {
    if (!backends_.store) backends_.store = std::make_unique<StandaloneStore>();
    if (!backends_.webView) backends_.webView = std::make_unique<StandaloneWebView>();
    if (!backends_.services) backends_.services = std::make_unique<StandaloneServices>();
}

void HostRuntime::RefreshHotkeys(std::string_view settingsJson) {
    if (!window_) return;
    for (std::size_t i = 0; i < hotkeys_.size(); ++i) {
        if (hotkeys_[i]) UnregisterHotKey(window_, static_cast<int>(i + 1));
        hotkeys_[i] = false;
        hotkeyErrors_[i] = ERROR_SUCCESS;
    }
    try {
        std::string loadedSettings;
        if (settingsJson.empty()) {
            const auto settings = backends_.store->Request("settings:get", "[]");
            if (!settings.errorCode.empty()) throw InvalidJson{};
            loadedSettings = settings.json;
            settingsJson = loadedSettings;
        }
        const auto settings = JsonParser(settingsJson).Parse();
        if (settings.kind != JsonKind::Object) throw InvalidJson{};
        globalShortcutsEnabled_ = settings.Find("globalShortcutsEnabled").raw == "true";
        for (std::size_t i = 0; i < hotkeySettings.size(); ++i) {
            const auto& saved = settings.Find(hotkeySettings[i]);
            hotkeyBindings_[i] = saved.kind == JsonKind::String
                ? saved.text : std::string(defaultHotkeys[i]);
        }
        if (!globalShortcutsEnabled_ || shortcutCaptureActive_) return;

        std::set<std::pair<UINT, UINT>> registered;
        for (std::size_t i = 0; i < hotkeys_.size(); ++i) {
            if (hotkeyBindings_[i].empty()) {
                hotkeyErrors_[i] = ERROR_NOT_FOUND;
                continue;
            }
            const auto chord = ParseHotkey(hotkeyBindings_[i]);
            if (!chord) {
                hotkeyErrors_[i] = ERROR_INVALID_PARAMETER;
                continue;
            }
            if (!registered.emplace(chord->modifiers, chord->key).second) {
                hotkeyErrors_[i] = ERROR_HOTKEY_ALREADY_REGISTERED;
                continue;
            }
            hotkeys_[i] = RegisterHotKey(window_, static_cast<int>(i + 1),
                chord->modifiers | MOD_NOREPEAT, chord->key) != FALSE;
            hotkeyErrors_[i] = hotkeys_[i] ? ERROR_SUCCESS : GetLastError();
        }
    } catch (...) {
        globalShortcutsEnabled_ = false;
        for (std::size_t i = 0; i < hotkeys_.size(); ++i) {
            if (hotkeys_[i]) UnregisterHotKey(window_, static_cast<int>(i + 1));
            hotkeys_[i] = false;
            hotkeyErrors_[i] = ERROR_INVALID_DATA;
        }
    }
}

RpcResult HostRuntime::Perform(HostAction action, IpcRole caller) {
    if (action != HostAction::Quit) return backends_.webView->Perform(action, caller);
    RequestQuit();
    return RpcResult::Success("{\"ok\":true}");
}

std::string HostRuntime::Dispatch(std::string_view requestJson, IpcRole caller) {
    constexpr auto invalid = "IPC_INVALID_REQUEST";
    Json request;
    try {
        if (requestJson.size() > maxRequestBytes) throw InvalidJson{};
        request = JsonParser(requestJson).Parse();
    } catch (const InvalidJson&) {
        return Reply("null", RpcResult::Error(invalid, "请求必须是有效的 JSON"));
    }

    const auto& id = request.Find("id");
    const auto& channel = request.Find("channel");
    const auto& args = request.Find("args");
    if (request.Find("type").Is("send") && channel.kind == JsonKind::String && args.kind == JsonKind::Array) {
        const bool canControlWindow = caller == IpcRole::Host ||
            (static_cast<unsigned>(caller) <= static_cast<unsigned>(IpcRole::Export) && (windowControls & Role(caller)));
        if (canControlWindow && channel.text == "window:start-drag") {
            Perform(HostAction::StartDrag, caller);
        } else if (canControlWindow && channel.text == "window:resize-start" &&
            !args.children.empty() && args.children[0].kind == JsonKind::String) {
            backends_.webView->StartResize(caller, args.children[0].text);
        }
        return {};
    }
    const bool validId = id.kind == JsonKind::String || id.kind == JsonKind::Number;
    const auto replyId = validId ? id.raw : "null";
    if (!validId || (!request.Find("type").Is("invoke") && !request.Find("type").Is("request")) ||
        channel.kind != JsonKind::String || args.kind != JsonKind::Array) {
        return Reply(replyId, RpcResult::Error(invalid, "请求缺少有效的类型、编号、频道或参数"));
    }
    const auto* policy = std::find_if(std::begin(policies), std::end(policies),
        [&](const Policy& candidate) { return candidate.channel == channel.text; });
    if (policy == std::end(policies)) {
        if (backends_.services && backends_.services->HandlesWorkspaceChannel(channel.text)) {
            try {
                auto result = backends_.services->DispatchWorkspace(channel.text, args.raw, caller);
                if (result.errorCode.empty()) JsonParser(result.json).Parse();
                return Reply(replyId, result);
            } catch (...) {
                return Reply(replyId, RpcResult::Error("IPC_FAILED", "操作未完成"));
            }
        }
        return Reply(replyId, RpcResult::Error("IPC_FORBIDDEN", "此窗口不能执行该操作"));
    }
    if ((caller != IpcRole::Host &&
        (static_cast<unsigned>(caller) > static_cast<unsigned>(IpcRole::Export) || !(policy->roles & Role(caller)))) ||
        (channel.text == "settings:update" && !AllowedSettings(caller, args))) {
        return Reply(replyId, RpcResult::Error("IPC_FORBIDDEN", "此窗口不能执行该操作"));
    }

    try {
        RpcResult result;
        switch (policy->route) {
        case Route::Info: {
            auto json = Diagnostics().ToJson();
            json.pop_back();
            json += ",\"name\":\"随序\",\"runtime\":\"suira-native-host\",\"version\":" + Quote(config_.version) +
                ",\"userData\":" + Quote(Utf8(config_.userDataDir)) + '}';
            result = RpcResult::Success(std::move(json));
            break;
        }
        case Route::Action: result = Perform(policy->action, caller); break;
        case Route::Store:
            result = backends_.store->Request(channel.text, args.raw);
            if (caller != IpcRole::Host && result.errorCode.empty() &&
                (channel.text == "settings:get" || channel.text == "settings:update")) {
                std::string settings = "{";
                for (const auto& field : JsonParser(result.json).Parse().children) {
                    if (field.key == "license") continue;
                    if (settings.size() > 1) settings += ',';
                    settings += Quote(field.key) + ':' + std::string(field.raw);
                }
                result.json = settings + '}';
            }
            if (channel.text == "settings:update" && result.errorCode.empty() && !args.children.empty()) {
                const auto& object = args.children[0];
                const auto& value = object.Find("launchAtLogin").kind == JsonKind::Boolean
                    ? object.Find("launchAtLogin") : object.Find("autoLaunch");
                if (value.kind == JsonKind::Boolean) SyncAutoLaunch(value.raw == "true");
                const bool shortcutSettingsChanged = object.Find("globalShortcutsEnabled").kind != JsonKind::Null ||
                    object.Find("shortcutCapture").kind != JsonKind::Null ||
                    object.Find("shortcutClipboardBar").kind != JsonKind::Null ||
                    object.Find("shortcutQuick").kind != JsonKind::Null;
                if (shortcutSettingsChanged) RefreshHotkeys(result.json);
                result.json = "{\"ok\":true,\"settings\":" + result.json + '}';
            }
            break;
        case Route::Services: result = backends_.services->Request(channel.text, args.raw); break;
        case Route::CaptureWindows: result = CaptureWindows(); break;
        case Route::OcrLanguages: result = OcrLanguages(); break;
        case Route::WindowState: {
            const auto maxed = Perform(HostAction::IsMaximized, caller);
            const bool isMax = maxed.errorCode.empty() && maxed.json == "true";
            result = RpcResult::Success(std::string("{\"focused\":true,\"maximized\":") + Bool(isMax) + '}');
            break;
        }
        case Route::WorkspaceOpen: {
            const std::string target = (!args.children.empty() && args.children[0].kind == JsonKind::String)
                ? args.children[0].text : std::string{};
            if (target == "calendar") result = Perform(HostAction::OpenCalendar, caller);
            else if (target == "markdown") result = Perform(HostAction::OpenMarkdown, caller);
            else result = RpcResult::Success("{\"ok\":false,\"error\":\"不支持的工作区窗口\"}");
            break;
        }
        case Route::ToolOpen:
            result = backends_.webView->OpenTool(channel.text, args.raw, caller);
            break;
        case Route::ToolRequest:
            result = backends_.webView->RequestTool(channel.text, args.raw, caller);
            break;
        case Route::PopupSearch:
            if (args.children.size() != 1 || args.children[0].kind != JsonKind::String) {
                result = RpcResult::Error(invalid, "popup:search requires one query string");
            } else {
                result = backends_.webView->PopupSearch(args.children[0].text, caller);
            }
            break;
        case Route::PopupExecute:
            if (args.children.size() != 2 || args.children[0].kind != JsonKind::String ||
                args.children[1].kind != JsonKind::String) {
                result = RpcResult::Error(invalid, "popup:execute requires a kind and record id");
            } else {
                result = backends_.webView->PopupExecute(args.children[0].text, args.children[1].text, caller);
                if (result.errorCode.empty() && JsonParser(result.json).Parse().Find("ok").raw == "true") {
                    const auto hidden = backends_.webView->HidePopup(caller);
                    if (!hidden.errorCode.empty()) result = hidden;
                }
            }
            break;
        case Route::ToolWindow: {
            const auto command = args.children.empty() ? std::string_view{} : std::string_view(args.children[0].text);
            const auto action = command == "close" ? HostAction::Close :
                command == "minimize" ? HostAction::Minimize :
                command == "maximize" ? HostAction::Maximize : HostAction::Show;
            result = command == "close" || command == "minimize" || command == "maximize"
                ? Perform(action, caller)
                : RpcResult::Error("IPC_INVALID_REQUEST", "窗口操作无效");
            break;
        }
        case Route::ExecutionsList:
            result = RpcResult::Success("[]");
            break;
        case Route::ExecutionsRetry:
            result = RpcResult::Success("{\"ok\":false,\"error\":\"纯原生版暂未启用任务轨迹重试\"}");
            break;
        case Route::Shortcuts: {
            const auto findHotkeyIndex = [](std::string_view name) -> std::optional<std::size_t> {
                for (std::size_t i = 0; i < hotkeyNames.size(); ++i) {
                    if (hotkeyNames[i] == name) return i;
                }
                return std::nullopt;
            };
            const auto updateHotkeySettings = [&](const std::vector<std::pair<std::string_view, std::string_view>>& values) {
                std::string update = "[{";
                for (std::size_t i = 0; i < values.size(); ++i) {
                    if (i) update += ',';
                    update += Quote(values[i].first) + ':' + Quote(values[i].second);
                }
                update += "}]";
                return backends_.store->Request("settings:update", update);
            };
            if (channel.text == "shortcuts:capture") {
                if (args.children.size() != 1 || args.children[0].kind != JsonKind::Boolean) {
                    result = RpcResult::Error(invalid, "快捷键录入状态无效");
                    break;
                }
                shortcutCaptureActive_ = args.children[0].raw == "true";
                RefreshHotkeys();
                result = RpcResult::Success("{\"ok\":true}");
                break;
            }
            if (channel.text == "shortcuts:set") {
                if (args.children.size() != 1 || args.children[0].kind != JsonKind::Object) {
                    result = RpcResult::Error(invalid, "快捷键设置无效");
                    break;
                }
                const auto& payload = args.children[0];
                const auto& name = payload.Find("name");
                const auto& accelerator = payload.Find("accelerator");
                const auto index = name.kind == JsonKind::String ? findHotkeyIndex(name.text) : std::nullopt;
                if (!index || accelerator.kind != JsonKind::String || accelerator.text.empty() ||
                    accelerator.text.size() > 64 || !ParseHotkey(accelerator.text)) {
                    result = RpcResult::Error(invalid, "仅支持单修饰键与主键组合");
                    break;
                }
                const auto chord = ParseHotkey(accelerator.text);
                for (std::size_t i = 0; i < hotkeyBindings_.size(); ++i) {
                    if (i == *index || hotkeyBindings_[i].empty()) continue;
                    const auto other = ParseHotkey(hotkeyBindings_[i]);
                    if (other && other->modifiers == chord->modifiers && other->key == chord->key) {
                        result = RpcResult::Error("SHORTCUT_DUPLICATE", "此快捷键已分配给随序的其他功能");
                        break;
                    }
                }
                if (!result.errorCode.empty()) break;

                const auto previous = hotkeyBindings_[*index];
                const bool wasCapturing = shortcutCaptureActive_;
                shortcutCaptureActive_ = false;
                auto saved = updateHotkeySettings({{hotkeySettings[*index], accelerator.text}});
                if (!saved.errorCode.empty()) {
                    shortcutCaptureActive_ = wasCapturing;
                    RefreshHotkeys();
                    result = std::move(saved);
                    break;
                }
                RefreshHotkeys(saved.json);
                if (globalShortcutsEnabled_ && !hotkeys_[*index]) {
                    auto rollback = updateHotkeySettings({{hotkeySettings[*index], previous}});
                    if (rollback.errorCode.empty()) RefreshHotkeys(rollback.json);
                    shortcutCaptureActive_ = wasCapturing;
                    if (wasCapturing) RefreshHotkeys(rollback.errorCode.empty() ? rollback.json : std::string_view{});
                    result = RpcResult::Error("SHORTCUT_CONFLICT", "该快捷键已被系统或其他程序占用，原绑定已保留");
                    break;
                }
                result = RpcResult::Success("{\"ok\":true,\"message\":\"已更新\"}");
                break;
            }
            if (channel.text == "shortcuts:clear") {
                if (args.children.size() != 1 || args.children[0].kind != JsonKind::Object) {
                    result = RpcResult::Error(invalid, "快捷键清除请求无效");
                    break;
                }
                const auto& name = args.children[0].Find("name");
                const auto index = name.kind == JsonKind::String ? findHotkeyIndex(name.text) : std::nullopt;
                if (!index) {
                    result = RpcResult::Error(invalid, "该快捷键暂未接入原生宿主");
                    break;
                }
                auto saved = updateHotkeySettings({{hotkeySettings[*index], std::string_view{}}});
                if (!saved.errorCode.empty()) { result = std::move(saved); break; }
                RefreshHotkeys(saved.json);
                result = RpcResult::Success("{\"ok\":true}");
                break;
            }
            if (channel.text == "shortcuts:restore-default") {
                auto saved = updateHotkeySettings({
                    {hotkeySettings[0], defaultHotkeys[0]},
                    {hotkeySettings[1], defaultHotkeys[1]},
                    {hotkeySettings[2], defaultHotkeys[2]}
                });
                if (!saved.errorCode.empty()) { result = std::move(saved); break; }
                RefreshHotkeys(saved.json);
                result = RpcResult::Success("{\"ok\":true}");
                break;
            }
            if (channel.text == "shortcuts:retry") {
                if (!globalShortcutsEnabled_) {
                    result = RpcResult::Success("{\"ok\":false,\"error\":\"请先开启全局快捷键\"}");
                    break;
                }
                RefreshHotkeys();
                result = RpcResult::Success("{\"ok\":true}");
                break;
            }
            std::string entries = "[";
            std::string status = "{";
            for (std::size_t i = 0; i < hotkeyNames.size(); ++i) {
                if (i) status += ',';
                const bool bound = !hotkeyBindings_[i].empty();
                const auto name = hotkeyNames[i];
                status += Quote(name) + ':';
                if (!bound) status += "{\"ok\":false,\"cleared\":true}";
                else if (!globalShortcutsEnabled_) status += "{\"ok\":false,\"localOnly\":true}";
                else if (hotkeys_[i]) status += "{\"ok\":true}";
                else status += "{\"ok\":false,\"error\":" +
                    Quote("快捷键注册失败 (" + std::to_string(hotkeyErrors_[i]) + ")") + '}';

                if (i) entries += ',';
                entries += "{\"name\":" + Quote(name) + ",\"accelerator\":" + Quote(hotkeyBindings_[i]);
                if (!bound || !globalShortcutsEnabled_) {
                    entries += ",\"state\":\"paused\",\"reason\":" +
                        Quote(bound ? "未启用全局快捷键" : "快捷键未绑定") + '}';
                } else if (hotkeys_[i]) {
                    entries += ",\"state\":\"registered\",\"reason\":\"\"}";
                } else {
                    entries += ",\"state\":\"conflict\",\"reason\":" +
                        Quote("快捷键注册失败 (" + std::to_string(hotkeyErrors_[i]) + ")") + '}';
                }
            }
            entries += ']';
            status += '}';
            if (channel.text == "shortcuts:check") {
                result = RpcResult::Success("{\"ok\":true,\"entries\":" + entries +
                    ",\"note\":\"仅报告宿主当前注册状态；关闭全局快捷键时不接管系统组合键。\"}");
            } else {
                result = RpcResult::Success(std::string("{\"globalEnabled\":") + Bool(globalShortcutsEnabled_) +
                    ",\"editable\":true,\"editableNames\":[\"quick\",\"capture\",\"clipboardBar\"],\"bindings\":{\"capture\":" + Quote(hotkeyBindings_[0]) +
                    ",\"clipboardBar\":" + Quote(hotkeyBindings_[1]) +
                    ",\"quick\":" + Quote(hotkeyBindings_[2]) +
                    "},\"status\":" + status + ",\"startupCheck\":" + entries + '}');
            }
            break;
        }
        case Route::UpdatesState:
            result = updater_->HandleUpdatesState();
            break;
        case Route::UpdatesCheck:
            result = updater_->HandleUpdatesCheck();
            break;
        case Route::UpdatesDownload:
            result = updater_->HandleUpdatesDownload();
            break;
        case Route::UpdatesInstall:
            result = updater_->HandleUpdatesInstall();
            if (result.errorCode.empty()) RequestQuit();
            break;
        case Route::LanStatus:
            result = RpcResult::Success("{\"running\":false,\"supported\":false}");
            break;
        case Route::OpenDataDir:
            ShellExecuteW(nullptr, L"open", config_.userDataDir.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
            result = RpcResult::Success("{\"ok\":true}");
            break;
        case Route::OpenFontLicense: {
            const auto licensePath = config_.appRootDir + L"\\assets\\fonts\\MiSans-LICENSE.pdf";
            ShellExecuteW(nullptr, L"open", licensePath.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
            result = RpcResult::Success("{\"ok\":true}");
            break;
        }
        case Route::PickImageDir:
            result = pickImageDirectory(backends_, window_);
            break;
        case Route::OpenImageDir:
            result = openImageDirectory(config_, backends_);
            break;
        case Route::LicenseStatus:
            result = HandleLicenseStatus(*backends_.store, caller == IpcRole::Main ? config_.userDataDir : std::wstring{});
            break;
        case Route::LicenseConsumeTrial: {
            std::string featureId;
            if (!args.children.empty() && args.children[0].kind == JsonKind::String) featureId = args.children[0].text;
            result = HandleLicenseConsumeTrial(*backends_.store, featureId);
            if (result.errorCode.empty() && JsonParser(result.json).Parse().Find("trial").raw == "true") {
                backends_.webView->LicenseUpdated(HandleLicenseStatus(*backends_.store).json);
            }
            break;
        }
        case Route::LicenseActivate: {
            std::string key;
            if (!args.children.empty()) {
                if (args.children[0].kind == JsonKind::String) key = args.children[0].text;
                else if (args.children[0].kind == JsonKind::Object) key = args.children[0].Find("licenseKey").text;
            }
            result = HandleLicenseActivate(*backends_.store, key);
            if (result.errorCode.empty() && JsonParser(result.json).Parse().Find("activated").raw == "true") {
                backends_.webView->LicenseUpdated(HandleLicenseStatus(*backends_.store).json);
            }
            break;
        }
        case Route::LicenseDeactivate:
            result = HandleLicenseDeactivate(*backends_.store);
            if (result.errorCode.empty()) backends_.webView->LicenseUpdated(HandleLicenseStatus(*backends_.store).json);
            break;
        case Route::LicenseOpenBuy: {
            std::string hint;
            if (!args.children.empty() && args.children[0].kind == JsonKind::String) hint = args.children[0].text;
            result = HandleLicenseOpenBuy(*backends_.store, hint);
            break;
        }
        }
        if (result.errorCode.empty()) JsonParser(result.json).Parse();
        return Reply(replyId, result);
    } catch (...) {
        return Reply(replyId, RpcResult::Error("IPC_FAILED", "操作未完成"));
    }
}

std::string HostRuntime::RunIpcSelfTest(bool& passed) {
    struct Test {
        const char* name;
        std::string_view request;
        IpcRole role;
        std::string_view error;
        JsonKind expected;
        bool timed = false;
    };
    using enum IpcRole;
    using enum JsonKind;
    constexpr Test tests[] = {
        {"appInfo", R"({"type":"invoke","id":1,"channel":"app:info","args":[]})", Main, {}, Object},
        {"unknown", R"({"type":"invoke","id":2,"channel":"unknown","args":[]})", Host, "IPC_FORBIDDEN", Null},
        {"unauthorized", R"({"type":"invoke","id":3,"channel":"app:quit","args":[]})", Main, "IPC_FORBIDDEN", Null},
        {"roleSpoofing", R"({"type":"invoke","id":4,"channel":"app:quit","args":[],"role":"panel"})", Untrusted, "IPC_FORBIDDEN", Null},
        {"restrictedSettings", R"({"type":"invoke","id":5,"channel":"settings:update","args":[{"panelCompact":true}]})", Calendar, "IPC_FORBIDDEN", Null},
        {"unicodeId", R"({"type":"invoke","id":"随序\uD83D\uDE80","channel":"theme:state","args":[]})", Panel, {}, Object},
        {"malformed", R"({"type":"invoke","id":6,"id":7,"channel":"app:info","args":[]})", Main, "IPC_INVALID_REQUEST", Null},
        {"hostOnly", R"({"type":"invoke","id":8,"channel":"capture:windows","args":[]})", Overlay, "IPC_FORBIDDEN", Null},
        {"captureWindows", R"({"type":"invoke","id":9,"channel":"capture:windows","args":[]})", Host, {}, Array, true},
        {"ocrLanguages", R"({"type":"invoke","id":10,"channel":"ocr:languages","args":[]})", Host, {}, Array, true},
        {"updatesState", R"({"type":"invoke","id":14,"channel":"updates:state","args":[]})", Main, {}, Object},
        {"updatesUnauthorized", R"({"type":"invoke","id":15,"channel":"updates:check","args":[]})", Panel, "IPC_FORBIDDEN", Null},
        {"shortcutsGet", R"({"type":"invoke","id":16,"channel":"shortcuts:get","args":[]})", Main, {}, Object},
        {"shortcutsCheck", R"({"type":"invoke","id":17,"channel":"shortcuts:check","args":[]})", Main, {}, Object},
        {"shortcutsRetry", R"({"type":"invoke","id":18,"channel":"shortcuts:retry","args":[]})", Main, {}, Object},
        {"shortcutsCaptureStart", R"({"type":"invoke","id":19,"channel":"shortcuts:capture","args":[true]})", Main, {}, Object},
        {"shortcutsSet", R"({"type":"invoke","id":20,"channel":"shortcuts:set","args":[{"name":"quick","accelerator":"Ctrl+F10"}]})", Main, {}, Object},
        {"shortcutsDuplicate", R"({"type":"invoke","id":21,"channel":"shortcuts:set","args":[{"name":"quick","accelerator":"Alt+C"}]})", Main, "SHORTCUT_DUPLICATE", Null},
        {"shortcutsClear", R"({"type":"invoke","id":22,"channel":"shortcuts:clear","args":[{"name":"quick"}]})", Main, {}, Object},
        {"shortcutsRestoreDefault", R"({"type":"invoke","id":23,"channel":"shortcuts:restore-default","args":[]})", Main, {}, Object},
        {"shortcutsCaptureStop", R"({"type":"invoke","id":24,"channel":"shortcuts:capture","args":[false]})", Main, {}, Object},
        {"shortcutsGetRestored", R"({"type":"invoke","id":25,"channel":"shortcuts:get","args":[]})", Main, {}, Object}
#ifdef SUIRA_HOST_FULL
        ,{"settingsUpdate", R"({"type":"invoke","id":11,"channel":"settings:update","args":[{"theme":"dark"}]})", Main, {}, Object, true},
        {"contentAddText", R"({"type":"invoke","id":12,"channel":"content:add-text","args":[{"title":"自检","text":"随序原生存储自检"}]})", Main, {}, Object, true},
        {"contentList", R"({"type":"invoke","id":13,"channel":"content:list","args":[]})", Main, {}, Array, true}
#endif
    };
    passed = true;
    std::string details = "{";
    LARGE_INTEGER frequency{};
    QueryPerformanceFrequency(&frequency);
    for (const auto& test : tests) {
        if (details.size() > 1) details += ',';
        details += Quote(test.name) + ':';
        LARGE_INTEGER start{}, end{};
        QueryPerformanceCounter(&start);
        const auto response = Dispatch(test.request, test.role);
        QueryPerformanceCounter(&end);
        const auto reply = JsonParser(response).Parse();
        const auto& result = reply.Find("result");
        bool success = test.error.empty()
            ? reply.Find("ok").raw == "true" && result.kind == test.expected
            : reply.Find("ok").raw == "false" && reply.Find("error").Find("code").Is(test.error);
        if (std::string_view(test.name) == "appInfo") {
            success = success && result.Find("runtime").Is("suira-native-host");
        }
        if (std::string_view(test.name) == "settingsUpdate") {
            success = success && result.Find("ok").raw == "true" &&
                result.Find("settings").Find("theme").Is("dark");
        }
        if (std::string_view(test.name) == "shortcutsGet") {
            success = success && result.Find("globalEnabled").raw == Bool(globalShortcutsEnabled_) &&
                result.Find("bindings").Find("capture").Is(hotkeyBindings_[0]) &&
                result.Find("startupCheck").kind == JsonKind::Array;
        }
        if (std::string_view(test.name) == "shortcutsCheck") {
            success = success && result.Find("entries").kind == JsonKind::Array &&
                result.Find("entries").children.size() == hotkeys_.size();
        }
        if (std::string_view(test.name) == "shortcutsRetry" && !globalShortcutsEnabled_) {
            success = success && result.Find("ok").raw == "false";
        }
        if (std::string_view(test.name) == "shortcutsSet") {
            success = success && result.Find("ok").raw == "true" && hotkeyBindings_[2] == "Ctrl+F10";
        }
        if (std::string_view(test.name) == "shortcutsDuplicate") {
            success = success && hotkeyBindings_[2] == "Ctrl+F10";
        }
        if (std::string_view(test.name) == "shortcutsClear") {
            success = success && result.Find("ok").raw == "true" && hotkeyBindings_[2].empty();
        }
        if (std::string_view(test.name) == "shortcutsRestoreDefault") {
            success = success && result.Find("ok").raw == "true" && hotkeyBindings_[2] == defaultHotkeys[2];
        }
        if (std::string_view(test.name) == "shortcutsGetRestored") {
            success = success && result.Find("bindings").Find("quick").Is(defaultHotkeys[2]);
        }
        if (std::string_view(test.name) == "unicodeId") success = success && reply.Find("id").Is("随序🚀");
        passed = passed && success;
        // The diagnostic exercises native window enumeration without recording desktop titles.
        if (test.expected == Array && result.kind == Array && std::string_view(test.name) == "captureWindows") {
            details += "{\"type\":\"reply\",\"id\":9,\"ok\":true,\"windowCount\":" +
                std::to_string(result.children.size()) + '}';
        } else {
            details += response;
        }
        if (test.timed && frequency.QuadPart > 0) {
            details += ',' + Quote(std::string(test.name) + "Us") + ':' +
                std::to_string((end.QuadPart - start.QuadPart) * 1000000 / frequency.QuadPart);
        }
    }
    return std::string("{\"passed\":") + Bool(passed) + ",\"replies\":" + details + "}}";
}

std::string HostRuntime::RunToolLifecycleSelfTest(bool& passed) {
    struct ToolLifecycle {
        std::string_view channel;
        std::string_view id;
        std::string_view args;
        IpcRole role;
    };
    using enum IpcRole;
    constexpr ToolLifecycle tools[] = {
        {"recorder:open", "recorder", "[]", Recorder},
        {"stepshot:open", "stepshot", "[]", Stepshot},
        {"voice:open", "voice", "[]", Voice},
        {"lan:open", "lan-share", "[]", LanShare},
        {"notes:open-latest", "notes", "[]", Notes},
        {"text-tools:open", "text-tools", R"([{"mode":"convert","text":"自检"}])", Text},
        {"ocr-window:open", "ocr-window", R"([{"dataUrl":""}])", OcrWindow},
        {"image-editor:open", "image-editor", "[{}]", Editor},
        {"long-preview:open", "long-preview", R"([{"width":1,"height":1,"frames":0}])", LongPreview},
        {"workspace:open", "calendar", R"(["calendar"])", Calendar},
        {"workspace:open", "markdown", R"(["markdown"])", Markdown}
    };
    passed = true;
    std::string result = "{";
    int id = 20;
    for (const auto& tool : tools) {
        if (result.size() > 1) result += ',';
        const auto openRequest = std::string("{\"type\":\"invoke\",\"id\":") +
            std::to_string(id++) + ",\"channel\":" + Quote(tool.channel) +
            ",\"args\":" + std::string(tool.args) + '}';
        const auto opened = JsonParser(Dispatch(openRequest, Main)).Parse();
        const bool accepted = opened.Find("ok").raw == "true";
        const bool openOk = accepted && backends_.webView->WaitToolReady(tool.id, 30000);
        const auto closeRequest = std::string("{\"type\":\"invoke\",\"id\":") +
            std::to_string(id++) + ",\"channel\":\"window:close\",\"args\":[]}";
        const auto closed = JsonParser(Dispatch(closeRequest, tool.role)).Parse();
        const bool closeOk = closed.Find("ok").raw == "true" &&
            !backends_.webView->WaitToolReady(tool.id, 0);
        passed = passed && openOk && closeOk;
        result += Quote(tool.id) + ":{\"accepted\":" + Bool(accepted) + ",\"ready\":" + Bool(openOk) +
            ",\"closed\":" + Bool(closeOk) + '}';
    }
    result += '}';
    return std::string("{\"passed\":") + Bool(passed) + ",\"tools\":" + result + '}';
}

} // namespace suira
