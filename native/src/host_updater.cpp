#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include "suira_updater.h"

#include <bcrypt.h>
#include <shellapi.h>
#include <wincrypt.h>
#include <winhttp.h>

#include <algorithm>
#include <array>
#include <charconv>
#include <cctype>
#include <filesystem>
#include <fstream>
#include <sstream>
#include <utility>

namespace suira {
namespace {

constexpr std::string_view defaultFeed =
    "https://github.com/huihui200739/suira-updates/releases/latest/download/latest.yml";
constexpr std::size_t maxFeedBytes = 2 * 1024 * 1024;
constexpr std::size_t maxInstallerBytes = 512 * 1024 * 1024;

struct HandleGuard {
    HINTERNET value = nullptr;
    ~HandleGuard() { if (value) WinHttpCloseHandle(value); }
    HandleGuard() = default;
    explicit HandleGuard(HINTERNET handle) : value(handle) {}
    HandleGuard(const HandleGuard&) = delete;
    HandleGuard& operator=(const HandleGuard&) = delete;
    HandleGuard(HandleGuard&& other) noexcept : value(other.value) { other.value = nullptr; }
    HandleGuard& operator=(HandleGuard&& other) noexcept {
        if (this == &other) return *this;
        if (value) WinHttpCloseHandle(value);
        value = other.value;
        other.value = nullptr;
        return *this;
    }
};

std::string Trim(std::string_view value) {
    std::size_t first = 0;
    while (first < value.size() && std::isspace(static_cast<unsigned char>(value[first]))) ++first;
    std::size_t last = value.size();
    while (last > first && std::isspace(static_cast<unsigned char>(value[last - 1]))) --last;
    return std::string(value.substr(first, last - first));
}

std::string Unquote(std::string value) {
    value = Trim(value);
    if (value.size() >= 2 && ((value.front() == '\'' && value.back() == '\'') ||
        (value.front() == '"' && value.back() == '"'))) {
        value = value.substr(1, value.size() - 2);
    }
    return value;
}

std::string WideToUtf8(std::wstring_view value) {
    if (value.empty()) return {};
    const int count = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(),
        static_cast<int>(value.size()), nullptr, 0, nullptr, nullptr);
    if (!count) return {};
    std::string result(static_cast<std::size_t>(count), '\0');
    if (!WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()),
        result.data(), count, nullptr, nullptr)) return {};
    return result;
}

std::wstring Utf8ToWide(std::string_view value) {
    if (value.empty()) return {};
    const int count = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
        static_cast<int>(value.size()), nullptr, 0);
    if (!count) return {};
    std::wstring result(static_cast<std::size_t>(count), L'\0');
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()),
        result.data(), count)) return {};
    return result;
}

std::string QuoteJson(std::string_view value) {
    static constexpr char hex[] = "0123456789abcdef";
    std::string result = "\"";
    for (const unsigned char byte : value) {
        if (byte == '"' || byte == '\\') result.push_back('\\');
        if (byte < 0x20) {
            result += "\\u00";
            result.push_back(hex[byte >> 4]);
            result.push_back(hex[byte & 15]);
        } else {
            result.push_back(static_cast<char>(byte));
        }
    }
    result.push_back('"');
    return result;
}

std::string WinHttpError(DWORD code) {
    if (!code) return "网络请求失败";
    return "网络请求失败（WinHTTP " + std::to_string(code) + "）";
}

bool HttpGet(std::string_view url, std::vector<std::uint8_t>& body, std::size_t limit, std::string& error) {
    const std::wstring wideUrl = Utf8ToWide(url);
    if (wideUrl.empty()) {
        error = "更新地址不是有效的 UTF-8 URL";
        return false;
    }
    URL_COMPONENTSW components{};
    components.dwStructSize = sizeof(components);
    wchar_t host[512]{};
    wchar_t path[32768]{};
    components.lpszHostName = host;
    components.dwHostNameLength = static_cast<DWORD>(std::size(host));
    components.lpszUrlPath = path;
    components.dwUrlPathLength = static_cast<DWORD>(std::size(path));
    if (!WinHttpCrackUrl(wideUrl.c_str(), static_cast<DWORD>(wideUrl.size()), 0, &components)) {
        error = WinHttpError(GetLastError());
        return false;
    }
    const bool secure = components.nScheme == INTERNET_SCHEME_HTTPS;
    const std::wstring_view hostName(host, components.dwHostNameLength);
    const bool loopback = hostName == L"localhost" || hostName == L"::1" || hostName.starts_with(L"127.");
    const DWORD proxyMode = WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY;
    HandleGuard session(WinHttpOpen(L"SuiraNativeUpdater/1.0", proxyMode,
        WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0));
    if (!session.value) {
        error = WinHttpError(GetLastError());
        return false;
    }
    WinHttpSetTimeouts(session.value, loopback ? 1000 : 10'000, loopback ? 1000 : 10'000,
        loopback ? 1000 : 30'000, loopback ? 1000 : 30'000);
    HandleGuard connection(WinHttpConnect(session.value, host, components.nPort, 0));
    if (!connection.value) {
        error = WinHttpError(GetLastError());
        return false;
    }
    const DWORD flags = secure ? WINHTTP_FLAG_SECURE : 0;
    HandleGuard request(WinHttpOpenRequest(connection.value, L"GET", path, nullptr, WINHTTP_NO_REFERER,
        WINHTTP_DEFAULT_ACCEPT_TYPES, flags));
    if (!request.value) {
        error = WinHttpError(GetLastError());
        return false;
    }
    if (!WinHttpSendRequest(request.value, WINHTTP_NO_ADDITIONAL_HEADERS, 0, WINHTTP_NO_REQUEST_DATA, 0, 0, 0)) {
        error = "发送更新请求失败：" + WinHttpError(GetLastError());
        return false;
    }
    if (!WinHttpReceiveResponse(request.value, nullptr)) {
        error = "读取更新响应失败（" + WideToUtf8(hostName) + ":" + std::to_string(components.nPort) + "）：" + WinHttpError(GetLastError());
        return false;
    }
    DWORD status = 0;
    DWORD statusBytes = sizeof(status);
    if (!WinHttpQueryHeaders(request.value, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
        WINHTTP_HEADER_NAME_BY_INDEX, &status, &statusBytes, WINHTTP_NO_HEADER_INDEX) || status < 200 || status >= 300) {
        error = "更新服务器返回 HTTP " + std::to_string(status);
        return false;
    }
    body.clear();
    for (;;) {
        DWORD available = 0;
        if (!WinHttpQueryDataAvailable(request.value, &available)) {
            error = WinHttpError(GetLastError());
            return false;
        }
        if (!available) break;
        if (body.size() + available > limit) {
            error = "更新文件超过允许大小";
            return false;
        }
        const auto start = body.size();
        body.resize(start + available);
        DWORD read = 0;
        if (!WinHttpReadData(request.value, body.data() + start, available, &read)) {
            error = WinHttpError(GetLastError());
            return false;
        }
        body.resize(start + read);
        if (!read) break;
    }
    return true;
}

struct SemVer {
    std::array<std::uint64_t, 3> numbers{};
    std::vector<std::string> pre;
    bool valid = false;
};

SemVer ParseVersion(std::string_view value) {
    SemVer version;
    const auto plus = value.find('+');
    if (plus != std::string_view::npos && plus + 1 == value.size()) return version;
    if (plus != std::string_view::npos) {
        const auto metadata = value.substr(plus + 1);
        if (std::any_of(metadata.begin(), metadata.end(), [](unsigned char ch) {
            return !std::isalnum(ch) && ch != '-' && ch != '.';
        })) return version;
    }
    if (plus != std::string_view::npos) value = value.substr(0, plus);
    const auto dash = value.find('-');
    const auto main = value.substr(0, dash);
    constexpr std::size_t componentCount = 3;
    std::size_t start = 0;
    for (std::size_t index = 0; index < componentCount; ++index) {
        const auto end = main.find('.', start);
        if ((index < 2 && end == std::string_view::npos) || (index == 2 && end != std::string_view::npos)) return version;
        const auto part = main.substr(start, end == std::string_view::npos ? main.size() - start : end - start);
        if (part.empty() || (part.size() > 1 && part.front() == '0') ||
            !std::all_of(part.begin(), part.end(), [](unsigned char ch) { return std::isdigit(ch); })) return version;
        std::uint64_t number = 0;
        const auto parsed = std::from_chars(part.data(), part.data() + part.size(), number);
        if (parsed.ec != std::errc{} || parsed.ptr != part.data() + part.size()) return version;
        version.numbers[index] = number;
        start = end + 1;
    }
    if (dash != std::string_view::npos) {
        const auto suffix = value.substr(dash + 1);
        start = 0;
        while (start <= suffix.size()) {
            const auto end = suffix.find('.', start);
            const auto identifier = suffix.substr(start, end == std::string_view::npos ? suffix.size() - start : end - start);
            if (identifier.empty() || std::any_of(identifier.begin(), identifier.end(), [](unsigned char ch) {
                return !std::isalnum(ch) && ch != '-';
            })) return SemVer{};
            const bool numeric = std::all_of(identifier.begin(), identifier.end(), [](unsigned char ch) { return std::isdigit(ch); });
            if (numeric && identifier.size() > 1 && identifier.front() == '0') return SemVer{};
            version.pre.emplace_back(identifier);
            if (end == std::string_view::npos) break;
            start = end + 1;
        }
    }
    version.valid = true;
    return version;
}

bool VersionGreater(const SemVer& left, const SemVer& right) {
    if (!left.valid || !right.valid) return false;
    if (left.numbers != right.numbers) return left.numbers > right.numbers;
    if (left.pre.empty() != right.pre.empty()) return left.pre.empty();
    for (std::size_t index = 0; index < std::min(left.pre.size(), right.pre.size()); ++index) {
        const auto& a = left.pre[index];
        const auto& b = right.pre[index];
        const bool aNumber = !a.empty() && std::all_of(a.begin(), a.end(), [](unsigned char ch) { return std::isdigit(ch); });
        const bool bNumber = !b.empty() && std::all_of(b.begin(), b.end(), [](unsigned char ch) { return std::isdigit(ch); });
        if (aNumber && bNumber) {
            const auto aFirst = a.find_first_not_of('0');
            const auto bFirst = b.find_first_not_of('0');
            const std::string_view aDigits = aFirst == std::string::npos ? std::string_view("0") : std::string_view(a).substr(aFirst);
            const std::string_view bDigits = bFirst == std::string::npos ? std::string_view("0") : std::string_view(b).substr(bFirst);
            if (aDigits.size() != bDigits.size()) return aDigits.size() > bDigits.size();
            if (aDigits != bDigits) return aDigits > bDigits;
        } else if (aNumber != bNumber) {
            return !aNumber;
        } else if (a != b) {
            return a > b;
        }
    }
    return left.pre.size() > right.pre.size();
}

} // namespace

NativeUpdater::NativeUpdater(std::string currentVersion, std::wstring userDataDir)
    : currentVersion_(std::move(currentVersion)), userDataDir_(std::move(userDataDir)) {
    std::wstring configured(512, L'\0');
    const DWORD length = GetEnvironmentVariableW(L"SUIRA_UPDATE_FEED_URL", configured.data(),
        static_cast<DWORD>(configured.size()));
    if (length && length < configured.size()) {
        configured.resize(length);
        feedUrl_ = WideToUtf8(configured);
    }
    if (feedUrl_.empty()) feedUrl_ = std::string(defaultFeed);
}

RpcResult NativeUpdater::Error(std::string_view message) {
    phase_ = "error";
    percent_ = 0;
    message_ = std::string(message);
    return StateResult();
}

RpcResult NativeUpdater::StateResult() const {
    return RpcResult::Success(StateJson());
}

std::string NativeUpdater::StateJson() const {
    std::string result = "{\"phase\":" + QuoteJson(phase_) +
        ",\"supported\":true" +
        ",\"current\":" + QuoteJson(currentVersion_) +
        ",\"version\":" + QuoteJson(availableVersion_) +
        ",\"percent\":" + std::to_string(percent_) +
        ",\"message\":" + QuoteJson(message_);
    if (phase_ == "ready") result += ",\"path\":" + QuoteJson(WideToUtf8(downloadedPath_));
    return result + '}';
}

RpcResult NativeUpdater::HandleUpdatesState() { return StateResult(); }

RpcResult NativeUpdater::HandleUpdatesCheck() {
    phase_ = "checking";
    percent_ = 0;
    message_ = "正在检查正式版本…";
    availableVersion_.clear();
    manifest_ = {};
    downloadedPath_.clear();
    std::string body;
    std::string error;
    if (!FetchFeed(body, error)) return Error(error);
    Manifest manifest;
    if (!ParseManifest(body, manifest, error)) return Error(error);
    if (!IsNewerVersion(manifest.version)) {
        phase_ = "current";
        message_ = "当前已是最新正式版本。";
        return StateResult();
    }
    manifest_ = std::move(manifest);
    availableVersion_ = manifest_.version;
    phase_ = "available";
    message_ = "发现新版本，可下载后重启安装。";
    return StateResult();
}

RpcResult NativeUpdater::HandleUpdatesDownload() {
    if (manifest_.version.empty() || !IsNewerVersion(manifest_.version)) return Error("没有可下载的更新版本");
    phase_ = "downloading";
    percent_ = 0;
    message_ = "正在下载并校验更新…";
    std::vector<std::uint8_t> payload;
    std::string error;
    const auto destination = DownloadPath(manifest_);
    if (destination.empty()) return Error("无法创建更新目录");
    if (!Download(manifest_.url, payload, error)) return Error(error);
    if (manifest_.hasSize && payload.size() != manifest_.size) {
        DeleteFileW(destination.c_str());
        return Error("更新文件大小校验失败，已拒绝安装");
    }
    if (!VerifySha512(payload, manifest_.sha512)) {
        DeleteFileW(destination.c_str());
        return Error("更新文件 SHA-512 校验失败，已拒绝安装");
    }
    std::error_code filesystemError;
    std::filesystem::create_directories(std::filesystem::path(destination).parent_path(), filesystemError);
    if (filesystemError) return Error("无法创建更新目录");
    const auto temporary = destination + L".part";
    {
        std::ofstream output(temporary, std::ios::binary | std::ios::trunc);
        if (!output) return Error("无法保存更新文件");
        output.write(reinterpret_cast<const char*>(payload.data()), static_cast<std::streamsize>(payload.size()));
        output.close();
        if (!output) {
            DeleteFileW(temporary.c_str());
            return Error("无法保存更新文件");
        }
    }
    DeleteFileW(destination.c_str());
    if (!MoveFileExW(temporary.c_str(), destination.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        DeleteFileW(temporary.c_str());
        return Error("无法保存更新文件");
    }
    downloadedPath_ = destination;
    percent_ = 100;
    phase_ = "ready";
    message_ = "下载与校验完成，保存草稿后即可重启更新。";
    return StateResult();
}

RpcResult NativeUpdater::HandleUpdatesInstall() {
    if (phase_ != "ready" || downloadedPath_.empty()) return Error("更新文件尚未下载完成");
    if (GetFileAttributesW(downloadedPath_.c_str()) == INVALID_FILE_ATTRIBUTES) return Error("更新文件不存在，请重新下载");
    std::ifstream input(downloadedPath_, std::ios::binary);
    if (!input) return Error("无法读取更新文件");
    input.seekg(0, std::ios::end);
    const auto length = input.tellg();
    if (length < 0 || static_cast<std::uint64_t>(length) > maxInstallerBytes ||
        (manifest_.hasSize && static_cast<std::uint64_t>(length) != manifest_.size)) {
        DeleteFileW(downloadedPath_.c_str());
        return Error("更新文件大小校验失败，已拒绝安装");
    }
    input.seekg(0, std::ios::beg);
    std::vector<std::uint8_t> payload(static_cast<std::size_t>(length));
    if (!payload.empty()) input.read(reinterpret_cast<char*>(payload.data()), static_cast<std::streamsize>(payload.size()));
    if (!input || !VerifySha512(payload, manifest_.sha512)) {
        DeleteFileW(downloadedPath_.c_str());
        return Error("更新文件 SHA-512 校验失败，已拒绝安装");
    }
    SHELLEXECUTEINFOW execute{};
    execute.cbSize = sizeof(execute);
    execute.fMask = SEE_MASK_NOCLOSEPROCESS;
    execute.lpVerb = L"open";
    execute.lpFile = downloadedPath_.c_str();
    const std::wstring waitForHost = L"/wait-host=" + std::to_wstring(GetCurrentProcessId());
    execute.lpParameters = waitForHost.c_str();
    execute.nShow = SW_SHOWNORMAL;
    if (!ShellExecuteExW(&execute)) return Error("无法启动安装程序");
    if (execute.hProcess) CloseHandle(execute.hProcess);
    phase_ = "installing";
    message_ = "正在退出并安装更新…";
    return StateResult();
}

bool NativeUpdater::FetchFeed(std::string& body, std::string& error) const {
    std::vector<std::uint8_t> bytes;
    if (!HttpGet(feedUrl_, bytes, maxFeedBytes, error)) return false;
    body.assign(reinterpret_cast<const char*>(bytes.data()), bytes.size());
    return true;
}

bool NativeUpdater::Download(const std::string& url, std::vector<std::uint8_t>& body, std::string& error) const {
    return HttpGet(url, body, maxInstallerBytes, error);
}

bool NativeUpdater::ParseManifest(std::string_view body, Manifest& manifest, std::string& error) const {
    std::istringstream input{std::string(body)};
    std::string line;
    while (std::getline(input, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        const auto comment = line.find('#');
        if (comment != std::string::npos) line.resize(comment);
        const auto colon = line.find(':');
        if (colon == std::string::npos) continue;
        std::string key = Trim(line.substr(0, colon));
        while (!key.empty() && key.front() == '-') key = Trim(key.substr(1));
        const std::string value = Unquote(line.substr(colon + 1));
        if (key == "version" && manifest.version.empty()) manifest.version = value;
        else if ((key == "url" || key == "path") && manifest.url.empty()) manifest.url = ResolveUrl(feedUrl_, value);
        else if (key == "sha512" && manifest.sha512.empty()) manifest.sha512 = value;
        else if (key == "size" && !manifest.hasSize) {
            std::uint64_t size = 0;
            const auto parsed = std::from_chars(value.data(), value.data() + value.size(), size);
            if (parsed.ec == std::errc{} && parsed.ptr == value.data() + value.size()) {
                manifest.size = size;
                manifest.hasSize = true;
            }
        }
    }
    if (manifest.version.empty() || !ParseVersion(manifest.version).valid) {
        error = "更新清单缺少有效版本号";
        return false;
    }
    if (manifest.url.empty() || (manifest.url.rfind("https://", 0) != 0 && manifest.url.rfind("http://", 0) != 0)) {
        error = "更新清单缺少有效安装包地址";
        return false;
    }
    if (manifest.sha512.empty()) {
        error = "更新清单缺少 SHA-512 摘要";
        return false;
    }
    if (!manifest.hasSize || manifest.size == 0) {
        error = "更新清单缺少有效文件大小";
        return false;
    }
    auto filename = manifest.url.substr(manifest.url.find_last_of('/') + 1);
    const auto suffix = filename.find_first_of("?#");
    if (suffix != std::string::npos) filename.resize(suffix);
    if (filename.size() < 4) {
        error = "更新清单目标不是 Windows 安装程序";
        return false;
    }
    std::string extension = filename.substr(filename.size() - 4);
    std::transform(extension.begin(), extension.end(), extension.begin(), [](unsigned char ch) {
        return static_cast<char>(std::tolower(ch));
    });
    if (extension != ".exe") {
        error = "更新清单目标不是 Windows 安装程序";
        return false;
    }
    return true;
}

bool NativeUpdater::IsNewerVersion(std::string_view candidate) const {
    return VersionGreater(ParseVersion(candidate), ParseVersion(currentVersion_));
}

bool NativeUpdater::VerifySha512(const std::vector<std::uint8_t>& data, std::string_view expected) const {
    BCRYPT_ALG_HANDLE algorithm = nullptr;
    BCRYPT_HASH_HANDLE hash = nullptr;
    DWORD objectLength = 0;
    DWORD resultLength = 0;
    if (BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA512_ALGORITHM, nullptr, 0) != 0 ||
        BCryptGetProperty(algorithm, BCRYPT_OBJECT_LENGTH, reinterpret_cast<PUCHAR>(&objectLength), sizeof(objectLength), &resultLength, 0) != 0) {
        if (hash) BCryptDestroyHash(hash);
        if (algorithm) BCryptCloseAlgorithmProvider(algorithm, 0);
        return false;
    }
    std::vector<UCHAR> hashObject(objectLength);
    if (BCryptCreateHash(algorithm, &hash, hashObject.data(), objectLength, nullptr, 0, 0) != 0) {
        BCryptCloseAlgorithmProvider(algorithm, 0);
        return false;
    }
    const NTSTATUS hashStatus = BCryptHashData(hash, const_cast<PUCHAR>(data.data()), static_cast<ULONG>(data.size()), 0);
    std::array<std::uint8_t, 64> digest{};
    const NTSTATUS finishStatus = hashStatus == 0 ? BCryptFinishHash(hash, digest.data(), static_cast<ULONG>(digest.size()), 0) : -1;
    BCryptDestroyHash(hash);
    BCryptCloseAlgorithmProvider(algorithm, 0);
    if (finishStatus != 0) return false;
    constexpr std::string_view alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    if (expected.size() != 88 || expected.substr(86) != "==") return false;
    std::array<std::uint8_t, 64> expectedDigest{};
    std::size_t written = 0;
    for (std::size_t index = 0; index < expected.size(); index += 4) {
        const auto first = alphabet.find(expected[index]);
        const auto second = alphabet.find(expected[index + 1]);
        if (first == std::string_view::npos || second == std::string_view::npos) return false;
        expectedDigest[written++] = static_cast<std::uint8_t>((first << 2) | (second >> 4));
        if (index + 4 == expected.size()) {
            if (expected[index + 2] != '=' || expected[index + 3] != '=' || (second & 0x0f) != 0) return false;
            break;
        }
        const auto third = alphabet.find(expected[index + 2]);
        const auto fourth = alphabet.find(expected[index + 3]);
        if (third == std::string_view::npos || fourth == std::string_view::npos) return false;
        expectedDigest[written++] = static_cast<std::uint8_t>((second << 4) | (third >> 2));
        expectedDigest[written++] = static_cast<std::uint8_t>((third << 6) | fourth);
    }
    if (written != expectedDigest.size()) return false;
    return std::equal(digest.begin(), digest.end(), expectedDigest.begin());
}

std::wstring NativeUpdater::DownloadPath(const Manifest& manifest) const {
    std::string filename = manifest.url.substr(manifest.url.find_last_of('/') + 1);
    const auto query = filename.find_first_of("?#");
    if (query != std::string::npos) filename.resize(query);
    if (filename.empty()) filename = "Suira-" + manifest.version + "-Setup.exe";
    for (auto& character : filename) {
        if (character == '<' || character == '>' || character == ':' || character == '"' || character == '/' ||
            character == '\\' || character == '|' || character == '?' || character == '*') character = '_';
    }
    if (filename.size() > 160) filename.resize(160);
    std::error_code error;
    const auto updates = std::filesystem::path(userDataDir_) / L"updates";
    std::filesystem::create_directories(updates, error);
    if (error) return {};
    return (updates / Utf8ToWide(filename)).wstring();
}

std::string NativeUpdater::ResolveUrl(std::string_view feedUrl, std::string_view value) {
    if (value.rfind("https://", 0) == 0 || value.rfind("http://", 0) == 0) return std::string(value);
    const auto authorityEnd = feedUrl.find('/', feedUrl.find("://") + 3);
    const auto origin = feedUrl.substr(0, authorityEnd == std::string_view::npos ? feedUrl.size() : authorityEnd);
    if (!value.empty() && value.front() == '/') return std::string(origin) + std::string(value);
    const auto slash = feedUrl.find_last_of('/');
    const auto base = slash == std::string_view::npos ? std::string(feedUrl) : std::string(feedUrl.substr(0, slash + 1));
    return base + std::string(value);
}

} // namespace suira
