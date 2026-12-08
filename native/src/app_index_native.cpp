#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <shellapi.h>
#include <shlobj.h>
#include <wincodec.h>
#include <wrl/client.h>

#include "suira_services.h"

#include <cstdlib>
#include <cstring>
#include <regex>
#include <type_traits>
#include <unordered_set>
#include <utility>

namespace {

using Microsoft::WRL::ComPtr;
constexpr auto pathCapacity = 32768u;

class ComApartment {
public:
    ~ComApartment() {
        if (SUCCEEDED(result_)) CoUninitialize();
    }
    bool ready() const { return SUCCEEDED(result_) || result_ == RPC_E_CHANGED_MODE; }

private:
    HRESULT result_ = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
};

std::wstring trim(std::wstring_view value) {
    constexpr wchar_t whitespace[] = L" \t\n\r\f\v\u00A0\u1680\u2000\u2001\u2002\u2003\u2004"
        L"\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF";
    const auto first = value.find_first_not_of(whitespace);
    if (first == value.npos) return {};
    return std::wstring(value.substr(first, value.find_last_not_of(whitespace) - first + 1));
}

std::wstring lowercase(const std::wstring& value) {
    const int count = static_cast<int>(value.size());
    const int length = LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE,
        value.data(), count, nullptr, 0, nullptr, nullptr, 0);
    if (!length) return value;
    std::wstring result(static_cast<std::size_t>(length), L'\0');
    return LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE,
        value.data(), count, result.data(), length, nullptr, nullptr, 0) ? result : value;
}

bool isNoiseShortcut(const std::wstring& lowerName) {
    // Keep these name filters aligned with NOISE_PATTERNS in lib/app-index.js.
    static const std::wregex noise{
        LR"(^(uninstall|卸载|readme|帮助|用户手册|使用说明|在线帮助|help|documentation|release notes|changelog|license|许可证|更新日志|修复))"
        LR"(|\b(uninstall|manuals?|module docs|documentation|readme|release notes|help center)\b)"
        LR"(|(卸载程序|帮助文档|用户手册|使用说明|许可证|更新日志)$)"
        LR"(|^(narrator|magnify|on-screen keyboard|character map|steps recorder|recovery drive|windows media player legacy|internet explorer|xps viewer|math input panel|windows speech recognition|live captions|voice access|讲述人|放大镜|屏幕键盘|字符映射表|步骤记录器|恢复驱动器|实时字幕|语音访问|数学输入面板)$)"
        LR"(|^(x64|x86|arm64)[\s\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+native tools|developer command prompt|developer powershell|powershell ise|idle \(python|python [^\r\n\u2028\u2029]*manuals|python [^\r\n\u2028\u2029]*docs)"};
    return lowerName.empty() || std::regex_search(lowerName, noise);
}

class ShortcutReader {
public:
    explicit ShortcutReader(bool comReady) : buffer_(pathCapacity) {
        if (comReady && SUCCEEDED(CoCreateInstance(CLSID_ShellLink, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&link_)))) {
            link_.As(&file_);
        }
    }

    void readLink(suira::AppEntry& app) {
        if (!file_ || FAILED(file_->Load(app.filePath.c_str(), STGM_READ))) return;

        // GetPath reads the saved link without calling Resolve, which can block or show UI.
        if (link_->GetPath(buffer_.data(), static_cast<int>(buffer_.size()), nullptr, SLGP_RAWPATH) == S_OK) {
            app.targetPath = buffer_.data();
        }
        int index = 0;
        if (link_->GetIconLocation(buffer_.data(), static_cast<int>(buffer_.size()), &index) == S_OK && buffer_[0]) {
            app.iconLocation = buffer_.data();
            app.iconIndex = index;
        }
    }

    void readUrl(suira::AppEntry& app) {
        app.targetPath = readUrlValue(app.filePath, L"URL");
        app.iconLocation = readUrlValue(app.filePath, L"IconFile");
        app.iconIndex = static_cast<int>(GetPrivateProfileIntW(L"InternetShortcut", L"IconIndex", 0, app.filePath.c_str()));
    }

private:
    std::wstring readUrlValue(const std::wstring& filePath, const wchar_t* key) {
        const auto length = GetPrivateProfileStringW(L"InternetShortcut", key, L"", buffer_.data(),
            static_cast<DWORD>(buffer_.size()), filePath.c_str());
        return {buffer_.data(), length};
    }

    ComPtr<IShellLinkW> link_;
    ComPtr<IPersistFile> file_;
    std::vector<wchar_t> buffer_;
};

struct FindCloser {
    void operator()(void* handle) const { FindClose(handle); }
};

void collectShortcuts(const std::wstring& directory, int depth, const char* source,
    ShortcutReader& reader, std::unordered_set<std::wstring>& seen, std::vector<suira::AppEntry>& apps) {
    constexpr std::size_t limit = 2000;
    if (apps.size() >= limit) return;
    const auto prefix = directory + L'\\';
    WIN32_FIND_DATAW data{};
    const HANDLE found = FindFirstFileExW((prefix + L'*').c_str(), FindExInfoBasic, &data,
        FindExSearchNameMatch, nullptr, 0);
    if (found == INVALID_HANDLE_VALUE) return;
    const std::unique_ptr<void, FindCloser> search(found);
    do {
        const std::wstring_view filename = data.cFileName;
        if (filename == L"." || filename == L".." || (data.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) continue;
        if (data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
            if (depth > 0) collectShortcuts(prefix + data.cFileName, depth - 1, source, reader, seen, apps);
            continue;
        }
        if (filename.size() < 5) continue;
        const auto extension = lowercase(std::wstring(filename.substr(filename.size() - 4)));
        if (extension != L".lnk" && extension != L".url") continue;
        auto name = trim(filename.substr(0, filename.size() - 4));
        auto key = lowercase(name);
        if (isNoiseShortcut(key) || !seen.insert(std::move(key)).second) continue;

        suira::AppEntry app{std::move(name), prefix + data.cFileName, {}, {}, 0, source};
        if (extension == L".lnk") reader.readLink(app);
        else reader.readUrl(app);
        apps.push_back(std::move(app));
    } while (apps.size() < limit && FindNextFileW(search.get(), &data));
}

void appendJsonString(std::string& json, std::string_view utf8) {
    constexpr char hex[] = "0123456789abcdef";
    json += '"';
    for (const unsigned char ch : utf8) {
        if (ch == '"' || ch == '\\') {
            json += '\\';
            json += static_cast<char>(ch);
        } else if (ch < 0x20) {
            json += "\\u00";
            json += hex[ch >> 4];
            json += hex[ch & 0x0f];
        } else {
            json += static_cast<char>(ch);
        }
    }
    json += '"';
}

void appendJsonString(std::string& json, std::wstring_view value) {
    if (value.empty()) {
        json += "\"\"";
        return;
    }
    const int count = static_cast<int>(value.size());
    const int length = WideCharToMultiByte(CP_UTF8, 0, value.data(), count, nullptr, 0, nullptr, nullptr);
    std::string utf8(static_cast<std::size_t>(length), '\0');
    if (length) WideCharToMultiByte(CP_UTF8, 0, value.data(), count, utf8.data(), length, nullptr, nullptr);
    appendJsonString(json, utf8);
}

struct IconCloser {
    void operator()(HICON icon) const { DestroyIcon(icon); }
};

std::string encodePng(IWICImagingFactory* factory, IWICBitmapSource* bitmap) {
    ComPtr<IStream> stream;
    ComPtr<IWICBitmapEncoder> encoder;
    ComPtr<IWICBitmapFrameEncode> frame;
    UINT width = 0;
    UINT height = 0;
    auto format = GUID_WICPixelFormat32bppBGRA;
    if (FAILED(CreateStreamOnHGlobal(nullptr, TRUE, &stream)) ||
        FAILED(factory->CreateEncoder(GUID_ContainerFormatPng, nullptr, &encoder)) ||
        FAILED(encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache)) ||
        FAILED(encoder->CreateNewFrame(&frame, nullptr)) ||
        FAILED(frame->Initialize(nullptr)) ||
        FAILED(bitmap->GetSize(&width, &height)) ||
        FAILED(frame->SetSize(width, height)) ||
        FAILED(frame->SetPixelFormat(&format)) ||
        FAILED(frame->WriteSource(bitmap, nullptr)) ||
        FAILED(frame->Commit()) ||
        FAILED(encoder->Commit())) return {};

    STATSTG info{};
    LARGE_INTEGER start{};
    if (FAILED(stream->Stat(&info, STATFLAG_NONAME)) || info.cbSize.HighPart ||
        FAILED(stream->Seek(start, STREAM_SEEK_SET, nullptr))) return {};
    std::string png(info.cbSize.LowPart, '\0');
    ULONG read = 0;
    if (FAILED(stream->Read(png.data(), info.cbSize.LowPart, &read)) || read != png.size()) return {};
    return png;
}

std::string pngDataUrl(std::string_view png) {
    if (png.empty()) return {};
    constexpr char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string encoded = "data:image/png;base64,";
    encoded.reserve(encoded.size() + ((png.size() + 2) / 3) * 4);
    for (std::size_t i = 0; i < png.size(); i += 3) {
        const bool second = i + 1 < png.size();
        const bool third = i + 2 < png.size();
        const unsigned int a = static_cast<unsigned char>(png[i]);
        const unsigned int b = second ? static_cast<unsigned char>(png[i + 1]) : 0u;
        const unsigned int c = third ? static_cast<unsigned char>(png[i + 2]) : 0u;
        encoded += alphabet[a >> 2];
        encoded += alphabet[((a & 3) << 4) | (b >> 4)];
        encoded += second ? alphabet[((b & 15) << 2) | (c >> 6)] : '=';
        encoded += third ? alphabet[c & 63] : '=';
    }
    return encoded;
}

} // namespace

namespace suira {

std::vector<AppEntry> scanInstalledApps() {
    const ComApartment apartment;
    ShortcutReader reader(apartment.ready());
    std::unordered_set<std::wstring> seen;
    std::vector<AppEntry> apps;
    const struct {
        const KNOWNFOLDERID& id;
        const char* source;
        int depth;
    } folders[] = {
        {FOLDERID_Programs, "user-start-menu", 4},
        {FOLDERID_CommonPrograms, "common-start-menu", 4},
        {FOLDERID_Desktop, "desktop", 0}
    };
    for (const auto& folder : folders) {
        PWSTR path = nullptr;
        const HRESULT result = SHGetKnownFolderPath(folder.id, KF_FLAG_DONT_VERIFY, nullptr, &path);
        const std::unique_ptr<wchar_t, decltype(&CoTaskMemFree)> directory(path, CoTaskMemFree);
        if (SUCCEEDED(result) && directory) {
            collectShortcuts(directory.get(), folder.depth, folder.source, reader, seen, apps);
        }
    }
    return apps;
}

std::string appsToJson(const std::vector<AppEntry>& apps) {
    std::string json = "[";
    for (const auto& app : apps) {
        if (json.size() > 1) json += ',';
        json += "{\"name\":";
        appendJsonString(json, app.name);
        json += ",\"filePath\":";
        appendJsonString(json, app.filePath);
        json += ",\"targetPath\":";
        appendJsonString(json, app.targetPath);
        json += ",\"iconLocation\":";
        appendJsonString(json, app.iconLocation);
        json += ",\"iconIndex\":" + std::to_string(app.iconIndex) + ",\"source\":";
        appendJsonString(json, app.source);
        json += '}';
    }
    json += ']';
    return json;
}

std::string extractIconPngBase64(const std::wstring& filePath, int iconIndex) {
    if (filePath.empty()) return {};
    const DWORD length = ExpandEnvironmentStringsW(filePath.c_str(), nullptr, 0);
    if (!length || length > pathCapacity) return {};
    std::wstring expanded(length, L'\0');
    const DWORD written = ExpandEnvironmentStringsW(filePath.c_str(), expanded.data(), length);
    if (!written || written > length) return {};
    expanded.resize(written - 1);

    const ComApartment apartment;
    if (!apartment.ready()) return {};
    constexpr UINT size = 64;
    HICON handle = nullptr;
    if (SHDefExtractIconW(expanded.c_str(), iconIndex, 0, &handle, nullptr, size) != S_OK || !handle) {
        if (handle) DestroyIcon(handle);
        handle = nullptr;
        ExtractIconExW(expanded.c_str(), iconIndex, &handle, nullptr, 1);
    }
    const std::unique_ptr<std::remove_pointer_t<HICON>, IconCloser> icon(handle);
    if (!icon) return {};

    ComPtr<IWICImagingFactory> factory;
    ComPtr<IWICBitmap> bitmap;
    UINT width = 0;
    UINT height = 0;
    if (FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory))) ||
        FAILED(factory->CreateBitmapFromHICON(icon.get(), &bitmap)) ||
        FAILED(bitmap->GetSize(&width, &height))) return {};
    if (width == size && height == size) return pngDataUrl(encodePng(factory.Get(), bitmap.Get()));
    ComPtr<IWICBitmapScaler> scaler;
    if (FAILED(factory->CreateBitmapScaler(&scaler)) ||
        FAILED(scaler->Initialize(bitmap.Get(), size, size, WICBitmapInterpolationModeFant))) return {};
    return pngDataUrl(encodePng(factory.Get(), scaler.Get()));
}

} // namespace suira

#ifdef SUIRA_SERVICES_DLL
namespace {
char* copyResult(const std::string& value) {
    if (value.empty()) return nullptr;
    auto* output = static_cast<char*>(std::malloc(value.size() + 1));
    if (output) std::memcpy(output, value.c_str(), value.size() + 1);
    return output;
}
}

char* suira_apps_scan_json() noexcept {
    try {
        return copyResult(suira::appsToJson(suira::scanInstalledApps()));
    } catch (...) {
        return nullptr;
    }
}

char* suira_icon_extract_dataurl(const wchar_t* filePath, int iconIndex) noexcept {
    try {
        return filePath ? copyResult(suira::extractIconPngBase64(filePath, iconIndex)) : nullptr;
    } catch (...) {
        return nullptr;
    }
}

void suira_services_free(void* value) noexcept {
    std::free(value);
}
#endif
