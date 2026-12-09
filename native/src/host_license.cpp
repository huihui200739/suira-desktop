#include "suira_license.h"

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <bcrypt.h>
#include <shellapi.h>
#include <winhttp.h>

#include <algorithm>
#include <array>
#include <cctype>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <string>
#include <string_view>
#include <vector>

#pragma comment(lib, "winhttp.lib")
#pragma comment(lib, "bcrypt.lib")

namespace suira {
namespace {

constexpr const char* kDefaultPortalBase = "https://suira-pay.3101187471.workers.dev";

std::wstring Widen(std::string_view utf8) {
    if (utf8.empty()) return {};
    const int len = MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), nullptr, 0);
    if (len <= 0) return {};
    std::wstring out(static_cast<std::size_t>(len), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), out.data(), len);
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

std::string Sha256Hex(std::string_view data) {
    BCRYPT_ALG_HANDLE alg = nullptr;
    BCRYPT_HASH_HANDLE hash = nullptr;
    std::array<unsigned char, 32> digest{};
    if (BCRYPT_SUCCESS(BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, nullptr, 0))) {
        if (BCRYPT_SUCCESS(BCryptCreateHash(alg, &hash, nullptr, 0, nullptr, 0, 0))) {
            BCryptHashData(hash, reinterpret_cast<PUCHAR>(const_cast<char*>(data.data())),
                static_cast<ULONG>(data.size()), 0);
            BCryptFinishHash(hash, digest.data(), static_cast<ULONG>(digest.size()), 0);
            BCryptDestroyHash(hash);
        }
        BCryptCloseAlgorithmProvider(alg, 0);
    }
    static constexpr char hex[] = "0123456789abcdef";
    std::string out;
    out.reserve(64);
    for (unsigned char b : digest) {
        out += hex[b >> 4];
        out += hex[b & 15];
    }
    return out;
}

std::string ReadMachineGuid() {
    wchar_t buffer[128]{};
    DWORD bytes = sizeof(buffer);
    if (RegGetValueW(HKEY_LOCAL_MACHINE, L"SOFTWARE\\Microsoft\\Cryptography", L"MachineGuid",
        RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY, nullptr, buffer, &bytes) == ERROR_SUCCESS) {
        return Utf8(buffer);
    }
    return GetLocalDeviceName();
}

std::string NormalizeLicenseKey(std::string_view raw) {
    std::string s(raw);
    while (!s.empty() && std::isspace(static_cast<unsigned char>(s.front()))) s.erase(s.begin());
    while (!s.empty() && std::isspace(static_cast<unsigned char>(s.back()))) s.pop_back();
    if (s.size() >= 6) {
        std::string prefix = s.substr(0, 6);
        std::transform(prefix.begin(), prefix.end(), prefix.begin(),
            [](unsigned char c) { return static_cast<char>(std::toupper(c)); });
        if (prefix == "SUIRA-") {
            std::transform(s.begin(), s.end(), s.begin(),
                [](unsigned char c) { return static_cast<char>(std::toupper(c)); });
        }
    }
    return s;
}

bool IsValidLicenseKey(std::string_view key) {
    if (key.size() < 3 || key.size() > 128) return false;
    for (unsigned char ch : key) {
        const bool ok = std::isalnum(ch) || ch == '.' || ch == '_' || ch == ':' || ch == '@' || ch == '-';
        if (!ok) return false;
    }
    return true;
}

std::string MaskKey(std::string_view key) {
    if (key.size() < 10) return std::string(key);
    return std::string(key.substr(0, 10)) + "••••" + std::string(key.substr(key.size() - 4));
}

// Lightweight JSON property extractors for flat objects returned by pay-portal or NativeStore.
std::string ExtractJsonObject(std::string_view json, std::string_view key) {
    const std::string needle = QuoteJson(key);
    std::size_t pos = json.find(needle);
    while (pos != std::string_view::npos) {
        std::size_t i = pos + needle.size();
        while (i < json.size() && std::isspace(static_cast<unsigned char>(json[i]))) ++i;
        if (i < json.size() && json[i] == ':') {
            ++i;
            while (i < json.size() && std::isspace(static_cast<unsigned char>(json[i]))) ++i;
            if (i < json.size() && json[i] == '{') {
                const std::size_t start = i;
                int depth = 0;
                bool inStr = false;
                for (; i < json.size(); ++i) {
                    if (inStr) {
                        if (json[i] == '\\' && i + 1 < json.size()) { ++i; continue; }
                        if (json[i] == '"') inStr = false;
                    } else {
                        if (json[i] == '"') inStr = true;
                        else if (json[i] == '{') ++depth;
                        else if (json[i] == '}') {
                            if (--depth == 0) return std::string(json.substr(start, i - start + 1));
                        }
                    }
                }
            }
        }
        pos = json.find(needle, pos + needle.size());
    }
    return {};
}

std::string ExtractJsonString(std::string_view json, std::string_view key) {
    const std::string needle = QuoteJson(key);
    std::size_t pos = json.find(needle);
    while (pos != std::string_view::npos) {
        std::size_t i = pos + needle.size();
        while (i < json.size() && std::isspace(static_cast<unsigned char>(json[i]))) ++i;
        if (i < json.size() && json[i] == ':') {
            ++i;
            while (i < json.size() && std::isspace(static_cast<unsigned char>(json[i]))) ++i;
            if (i < json.size() && json[i] == '"') {
                ++i;
                std::string out;
                for (; i < json.size(); ++i) {
                    const char c = json[i];
                    if (c == '"') return out;
                    if (c == '\\' && i + 1 < json.size()) {
                        const char n = json[++i];
                        if (n == 'n') out += '\n';
                        else if (n == 'r') out += '\r';
                        else if (n == 't') out += '\t';
                        else out += n;
                    } else {
                        out += c;
                    }
                }
            }
        }
        pos = json.find(needle, pos + needle.size());
    }
    return {};
}

bool ExtractJsonBool(std::string_view json, std::string_view key, bool fallback = false) {
    const std::string needle = QuoteJson(key);
    std::size_t pos = json.find(needle);
    while (pos != std::string_view::npos) {
        std::size_t i = pos + needle.size();
        while (i < json.size() && std::isspace(static_cast<unsigned char>(json[i]))) ++i;
        if (i < json.size() && json[i] == ':') {
            ++i;
            while (i < json.size() && std::isspace(static_cast<unsigned char>(json[i]))) ++i;
            if (json.substr(i, 4) == "true") return true;
            if (json.substr(i, 5) == "false") return false;
        }
        pos = json.find(needle, pos + needle.size());
    }
    return fallback;
}

int ExtractJsonInt(std::string_view json, std::string_view key, int fallback) {
    const std::string needle = QuoteJson(key);
    std::size_t pos = json.find(needle);
    while (pos != std::string_view::npos) {
        std::size_t i = pos + needle.size();
        while (i < json.size() && std::isspace(static_cast<unsigned char>(json[i]))) ++i;
        if (i < json.size() && json[i] == ':') {
            ++i;
            while (i < json.size() && std::isspace(static_cast<unsigned char>(json[i]))) ++i;
            std::size_t start = i;
            if (i < json.size() && json[i] == '-') ++i;
            while (i < json.size() && std::isdigit(static_cast<unsigned char>(json[i]))) ++i;
            if (i > start) {
                try { return std::stoi(std::string(json.substr(start, i - start))); } catch (...) {}
            }
        }
        pos = json.find(needle, pos + needle.size());
    }
    return fallback;
}

struct HttpReply {
    bool ok = false;
    DWORD status = 0;
    std::string body;
    std::string error;
};

HttpReply PostJson(const std::string& fullUrl, const std::string& payload) {
    HttpReply reply;
    const std::wstring wUrl = Widen(fullUrl);
    URL_COMPONENTSW comps{};
    comps.dwStructSize = sizeof(comps);
    wchar_t host[256]{};
    wchar_t path[1024]{};
    comps.lpszHostName = host;
    comps.dwHostNameLength = static_cast<DWORD>(std::size(host));
    comps.lpszUrlPath = path;
    comps.dwUrlPathLength = static_cast<DWORD>(std::size(path));
    if (!WinHttpCrackUrl(wUrl.c_str(), static_cast<DWORD>(wUrl.size()), 0, &comps)) {
        reply.error = "无效的授权服务地址";
        return reply;
    }

    HINTERNET session = WinHttpOpen(L"SuiraHost/1.0", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
        WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!session) {
        reply.error = "无法初始化网络连接";
        return reply;
    }
    WinHttpSetTimeouts(session, 8000, 8000, 10000, 10000);

    HINTERNET connect = WinHttpConnect(session, host, comps.nPort, 0);
    HINTERNET request = nullptr;
    if (connect) {
        const DWORD flags = (comps.nScheme == INTERNET_SCHEME_HTTPS) ? WINHTTP_FLAG_SECURE : 0;
        request = WinHttpOpenRequest(connect, L"POST", path[0] ? path : L"/", nullptr,
            WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, flags);
    }
    if (request) {
        const wchar_t* headers = L"Content-Type: application/json; charset=utf-8\r\nAccept: application/json\r\n";
        const BOOL sent = WinHttpSendRequest(request, headers, static_cast<DWORD>(-1),
            const_cast<char*>(payload.data()), static_cast<DWORD>(payload.size()),
            static_cast<DWORD>(payload.size()), 0);
        if (sent && WinHttpReceiveResponse(request, nullptr)) {
            DWORD statusCode = 0;
            DWORD statusSize = sizeof(statusCode);
            WinHttpQueryHeaders(request, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                WINHTTP_HEADER_NAME_BY_INDEX, &statusCode, &statusSize, WINHTTP_NO_HEADER_INDEX);
            reply.status = statusCode;
            DWORD avail = 0;
            while (WinHttpQueryDataAvailable(request, &avail) && avail > 0) {
                const std::size_t cur = reply.body.size();
                if (cur + avail > 256 * 1024) break;
                reply.body.resize(cur + avail);
                DWORD readBytes = 0;
                if (!WinHttpReadData(request, reply.body.data() + cur, avail, &readBytes)) break;
                reply.body.resize(cur + readBytes);
            }
            reply.ok = (statusCode >= 200 && statusCode < 300);
            if (!reply.ok && reply.error.empty()) {
                reply.error = "授权服务返回异常状态 (" + std::to_string(statusCode) + ")";
            }
        } else {
            reply.error = "无法连接授权服务器，请检查网络连接";
        }
    } else {
        reply.error = "无法建立授权请求";
    }

    if (request) WinHttpCloseHandle(request);
    if (connect) WinHttpCloseHandle(connect);
    WinHttpCloseHandle(session);
    return reply;
}

}  // namespace

std::string ComputeAnonymousDeviceHash() {
    const std::string raw = "suira-device-v1:" + ReadMachineGuid();
    return Sha256Hex(raw).substr(0, 32);
}

std::string GetLocalDeviceName() {
    wchar_t name[MAX_COMPUTERNAME_LENGTH + 2]{};
    DWORD len = MAX_COMPUTERNAME_LENGTH + 1;
    if (GetComputerNameW(name, &len) && len > 0) {
        return Utf8({name, len});
    }
    return "Windows PC";
}

std::string GetLicensePortalBaseUrl() {
    wchar_t buf[512]{};
    const DWORD len = GetEnvironmentVariableW(L"SUIRA_LICENSE_API_BASE", buf, static_cast<DWORD>(std::size(buf)));
    if (len > 0 && len < std::size(buf)) {
        std::string custom = Utf8({buf, len});
        while (!custom.empty() && custom.back() == '/') custom.pop_back();
        if (!custom.empty()) return custom;
    }
    return kDefaultPortalBase;
}

bool RegisterSuiraUriProtocol(const std::wstring& exePath) {
    if (exePath.empty()) return false;
    auto writeStr = [](const wchar_t* subKey, const wchar_t* valueName, const std::wstring& data) {
        HKEY key = nullptr;
        if (RegCreateKeyExW(HKEY_CURRENT_USER, subKey, 0, nullptr, 0, KEY_WRITE, nullptr, &key, nullptr) != ERROR_SUCCESS) {
            return false;
        }
        const DWORD bytes = static_cast<DWORD>((data.size() + 1) * sizeof(wchar_t));
        const LONG rc = RegSetValueExW(key, valueName, 0, REG_SZ, reinterpret_cast<const BYTE*>(data.c_str()), bytes);
        RegCloseKey(key);
        return rc == ERROR_SUCCESS;
    };
    const std::wstring cmd = L"\"" + exePath + L"\" \"%1\"";
    const std::wstring icon = L"\"" + exePath + L"\",0";
    bool ok = writeStr(L"Software\\Classes\\suira", nullptr, L"URL:Suira Protocol");
    ok = writeStr(L"Software\\Classes\\suira", L"URL Protocol", L"") && ok;
    ok = writeStr(L"Software\\Classes\\suira\\DefaultIcon", nullptr, icon) && ok;
    ok = writeStr(L"Software\\Classes\\suira\\shell\\open\\command", nullptr, cmd) && ok;
    return ok;
}

std::string ExtractKeyFromProtocolUri(std::wstring_view uri) {
    const std::string raw = Utf8(uri);
    const auto qPos = raw.find('?');
    if (qPos == std::string::npos) return {};
    const std::string_view query = std::string_view(raw).substr(qPos + 1);
    std::size_t pos = 0;
    while (pos < query.size()) {
        const auto amp = query.find('&', pos);
        const auto pair = query.substr(pos, amp == std::string_view::npos ? query.size() - pos : amp - pos);
        const auto eq = pair.find('=');
        if (eq != std::string_view::npos) {
            const auto name = pair.substr(0, eq);
            if (name == "key" || name == "licenseKey" || name == "buyerId") {
                std::string decoded;
                const auto val = pair.substr(eq + 1);
                for (std::size_t i = 0; i < val.size(); ++i) {
                    if (val[i] == '%' && i + 2 < val.size()) {
                        const auto hexVal = [](char c) -> int {
                            if (c >= '0' && c <= '9') return c - '0';
                            if (c >= 'a' && c <= 'f') return c - 'a' + 10;
                            if (c >= 'A' && c <= 'F') return c - 'A' + 10;
                            return -1;
                        };
                        const int hi = hexVal(val[i + 1]);
                        const int lo = hexVal(val[i + 2]);
                        if (hi >= 0 && lo >= 0) {
                            decoded.push_back(static_cast<char>((hi << 4) | lo));
                            i += 2;
                            continue;
                        }
                    } else if (val[i] == '+') {
                        decoded.push_back(' ');
                        continue;
                    }
                    decoded.push_back(val[i]);
                }
                const std::string normalized = NormalizeLicenseKey(decoded);
                return IsValidLicenseKey(normalized) ? normalized : std::string{};
            }
        }
        if (amp == std::string_view::npos) break;
        pos = amp + 1;
    }
    return {};
}

bool SavePendingLicenseKey(const std::wstring& userDataDir, std::string_view licenseKey) {
    const std::string normalized = NormalizeLicenseKey(licenseKey);
    if (userDataDir.empty() || !IsValidLicenseKey(normalized)) return false;
    std::error_code ec;
    std::filesystem::create_directories(userDataDir, ec);
    const std::filesystem::path file = std::filesystem::path(userDataDir) / L"pending-license-key.txt";
    std::ofstream out(file, std::ios::binary | std::ios::trunc);
    if (!out) return false;
    out.write(normalized.data(), static_cast<std::streamsize>(normalized.size()));
    return !out.fail();
}

std::string ConsumePendingLicenseKey(const std::wstring& userDataDir) {
    if (userDataDir.empty()) return {};
    const std::filesystem::path file = std::filesystem::path(userDataDir) / L"pending-license-key.txt";
    std::error_code ec;
    if (!std::filesystem::exists(file, ec)) return {};
    std::string raw;
    {
        std::ifstream in(file, std::ios::binary);
        if (in) raw.assign(std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>());
    }
    std::filesystem::remove(file, ec);
    const std::string normalized = NormalizeLicenseKey(raw);
    return IsValidLicenseKey(normalized) ? normalized : std::string{};
}

RpcResult HandleLicenseStatus(ISuiraStoreBackend& store, const std::wstring& userDataDir) {
    const std::string deviceHash = ComputeAnonymousDeviceHash();
    const std::string deviceName = GetLocalDeviceName();
    const std::string buyUrl = GetLicensePortalBaseUrl() + "/#checkout";
    const std::string pendingKey = ConsumePendingLicenseKey(userDataDir);

    std::string licObj;
    const auto settingsRes = store.Request("settings:get", "[]");
    if (settingsRes.errorCode.empty()) {
        licObj = ExtractJsonObject(settingsRes.json, "license");
    }

    const std::string savedKey = ExtractJsonString(licObj, "licenseKey");
    const std::string savedToken = ExtractJsonString(licObj, "licenseToken");
    const std::string savedDevice = ExtractJsonString(licObj, "deviceHash");
    const std::string issuedAt = ExtractJsonString(licObj, "issuedAt");
    const int maxDevices = ExtractJsonInt(licObj, "maxDevices", 2);
    const int activeDevices = ExtractJsonInt(licObj, "activeDevices", 1);

    const bool activated = !savedKey.empty()
        && savedToken.starts_with("SL1.")
        && (savedDevice.empty() || savedDevice == deviceHash);

    std::string json = "{\"activated\":";
    json += activated ? "true" : "false";
    json += ",\"plan\":";
    json += QuoteJson(activated ? "pro" : "free");
    json += ",\"licenseKey\":";
    json += QuoteJson(activated ? savedKey : "");
    json += ",\"maskedKey\":";
    json += QuoteJson(activated ? MaskKey(savedKey) : "");
    json += ",\"deviceHash\":";
    json += QuoteJson(deviceHash);
    json += ",\"deviceName\":";
    json += QuoteJson(deviceName);
    json += ",\"maxDevices\":";
    json += std::to_string(maxDevices);
    json += ",\"activeDevices\":";
    json += std::to_string(activated ? activeDevices : 0);
    json += ",\"issuedAt\":";
    json += QuoteJson(activated ? issuedAt : "");
    json += ",\"buyUrl\":";
    json += QuoteJson(buyUrl);
    json += ",\"pendingKey\":";
    json += QuoteJson(pendingKey);
    json += '}';
    return RpcResult::Success(std::move(json));
}

RpcResult HandleLicenseConsumeTrial(ISuiraStoreBackend& store, std::string_view featureId) {
    struct FeatureDef {
        std::string_view id;
        std::string_view label;
    };
    static constexpr FeatureDef kProFeatures[] = {
        {"long-capture", "长截图"},
        {"stepshot-recorder", "步骤图与轻量录屏"},
        {"lan-transfer", "局域网快传"},
        {"context-capsule", "工作现场胶囊"},
        {"keymap-pro", "键位海报名片与键位包"},
        {"translate-voice", "截图翻译与语音输入"},
        {"snippets-snap", "快捷短语与窗口排布"}
    };
    constexpr int kTrialLimit = 3;

    std::string_view label;
    for (const auto& def : kProFeatures) {
        if (def.id == featureId) { label = def.label; break; }
    }
    if (label.empty()) {
        return RpcResult::Success("{\"allowed\":true,\"pro\":false,\"featureId\":" + QuoteJson(featureId) + '}');
    }

    const std::string deviceHash = ComputeAnonymousDeviceHash();
    std::string settingsJson;
    const auto settingsRes = store.Request("settings:get", "[]");
    if (settingsRes.errorCode.empty()) settingsJson = settingsRes.json;

    const std::string licObj = ExtractJsonObject(settingsJson, "license");
    const std::string savedKey = ExtractJsonString(licObj, "licenseKey");
    const std::string savedToken = ExtractJsonString(licObj, "licenseToken");
    const std::string savedDevice = ExtractJsonString(licObj, "deviceHash");
    const bool pro = !savedKey.empty() && savedToken.starts_with("SL1.") && (savedDevice.empty() || savedDevice == deviceHash);
    if (pro) {
        return RpcResult::Success("{\"allowed\":true,\"pro\":true,\"featureId\":" + QuoteJson(featureId) +
            ",\"label\":" + QuoteJson(label) + ",\"used\":0,\"limit\":3,\"remaining\":null}");
    }

    const std::string trialsObj = ExtractJsonObject(settingsJson, "proTrials");
    const int used = std::clamp(ExtractJsonInt(trialsObj, featureId, 0), 0, kTrialLimit);
    if (used >= kTrialLimit) {
        const std::string msg = "「" + std::string(label) + "」3 次免费试用已用完，¥9.90 一次性买断随序 Pro 即可永久无限使用。";
        return RpcResult::Success("{\"allowed\":false,\"pro\":false,\"exhausted\":true,\"code\":\"PRO_TRIAL_EXHAUSTED\",\"featureId\":" +
            QuoteJson(featureId) + ",\"label\":" + QuoteJson(label) + ",\"used\":" + std::to_string(used) +
            ",\"limit\":3,\"remaining\":0,\"message\":" + QuoteJson(msg) + '}');
    }

    const int nextUsed = used + 1;
    const int remaining = kTrialLimit - nextUsed;
    std::string nextTrials = "{";
    for (const auto& def : kProFeatures) {
        const int val = (def.id == featureId) ? nextUsed : std::clamp(ExtractJsonInt(trialsObj, def.id, 0), 0, kTrialLimit);
        if (val <= 0) continue;
        if (nextTrials.size() > 1) nextTrials += ',';
        nextTrials += QuoteJson(def.id) + ':' + std::to_string(val);
    }
    nextTrials += '}';
    store.Request("settings:update", "[{\"proTrials\":" + nextTrials + "}]");

    const std::string msg = std::string(label) + " · 免费试用剩余 " + std::to_string(remaining) + " 次（激活 Pro 永久无限使用）";
    return RpcResult::Success("{\"allowed\":true,\"pro\":false,\"trial\":true,\"featureId\":" + QuoteJson(featureId) +
        ",\"label\":" + QuoteJson(label) + ",\"used\":" + std::to_string(nextUsed) +
        ",\"limit\":3,\"remaining\":" + std::to_string(remaining) + ",\"message\":" + QuoteJson(msg) + '}');
}

RpcResult HandleLicenseActivate(ISuiraStoreBackend& store, std::string_view rawKey) {
    const std::string licenseKey = NormalizeLicenseKey(rawKey);
    if (!IsValidLicenseKey(licenseKey)) {
        return RpcResult::Success(
            "{\"ok\":true,\"activated\":false,\"code\":\"INVALID_KEY\",\"message\":\"请输入正确的许可证密钥（例如 SUIRA-XXXX-XXXX-XXXX）。\"}");
    }

    const std::string deviceHash = ComputeAnonymousDeviceHash();
    const std::string deviceName = GetLocalDeviceName();
    const std::string payload = "{\"licenseKey\":" + QuoteJson(licenseKey) +
        ",\"deviceHash\":" + QuoteJson(deviceHash) +
        ",\"deviceName\":" + QuoteJson(deviceName) + '}';

    const HttpReply reply = PostJson(GetLicensePortalBaseUrl() + "/api/activate", payload);
    if (!reply.ok && reply.body.empty()) {
        return RpcResult::Success("{\"ok\":false,\"activated\":false,\"code\":\"NETWORK_ERROR\",\"message\":" +
            QuoteJson(reply.error.empty() ? "无法连接授权服务器" : reply.error) + '}');
    }

    const bool activated = ExtractJsonBool(reply.body, "activated", false);
    const std::string token = ExtractJsonString(reply.body, "licenseToken");
    const std::string normalizedKey = ExtractJsonString(reply.body, "licenseKey");
    const std::string finalKey = normalizedKey.empty() ? licenseKey : normalizedKey;
    const std::string issuedAt = ExtractJsonString(reply.body, "issuedAt");
    const std::string message = ExtractJsonString(reply.body, "message");
    const std::string code = ExtractJsonString(reply.body, "code");
    const int maxDevices = ExtractJsonInt(reply.body, "maxDevices", 2);
    const int activeDevices = ExtractJsonInt(reply.body, "activeDevices", 1);

    if (!activated || !token.starts_with("SL1.")) {
        std::string fail = "{\"ok\":true,\"activated\":false,\"code\":";
        fail += QuoteJson(code.empty() ? "NOT_ACTIVATED" : code);
        fail += ",\"maxDevices\":" + std::to_string(maxDevices);
        fail += ",\"activeDevices\":" + std::to_string(activeDevices);
        fail += ",\"message\":";
        fail += QuoteJson(message.empty() ? "该许可证密钥尚未完成买断，请先完成支付后再激活。" : message);
        fail += '}';
        return RpcResult::Success(std::move(fail));
    }

    // Persist signed offline license record into SQLite single source of truth.
    const std::string patch = "[{\"license\":{\"plan\":\"pro\",\"licenseKey\":" + QuoteJson(finalKey) +
        ",\"maskedKey\":" + QuoteJson(MaskKey(finalKey)) +
        ",\"licenseToken\":" + QuoteJson(token) +
        ",\"deviceHash\":" + QuoteJson(deviceHash) +
        ",\"maxDevices\":" + std::to_string(maxDevices) +
        ",\"activeDevices\":" + std::to_string(activeDevices) +
        ",\"issuedAt\":" + QuoteJson(issuedAt) + "}}]";
    store.Request("settings:update", patch);

    std::string okJson = "{\"ok\":true,\"activated\":true,\"plan\":\"pro\",\"licenseKey\":";
    okJson += QuoteJson(finalKey);
    okJson += ",\"maskedKey\":";
    okJson += QuoteJson(MaskKey(finalKey));
    okJson += ",\"maxDevices\":" + std::to_string(maxDevices);
    okJson += ",\"activeDevices\":" + std::to_string(activeDevices);
    okJson += ",\"issuedAt\":" + QuoteJson(issuedAt);
    okJson += ",\"message\":\"随序 Pro 许可证已激活\"}";
    return RpcResult::Success(std::move(okJson));
}

RpcResult HandleLicenseDeactivate(ISuiraStoreBackend& store) {
    const std::string deviceHash = ComputeAnonymousDeviceHash();
    std::string savedKey;
    const auto settingsRes = store.Request("settings:get", "[]");
    if (settingsRes.errorCode.empty()) {
        const auto licObj = ExtractJsonObject(settingsRes.json, "license");
        savedKey = ExtractJsonString(licObj, "licenseKey");
    }

    if (!savedKey.empty()) {
        const std::string payload = "{\"licenseKey\":" + QuoteJson(savedKey) +
            ",\"deviceHash\":" + QuoteJson(deviceHash) + '}';
        PostJson(GetLicensePortalBaseUrl() + "/api/deactivate", payload);
    }

    store.Request("settings:update", "[{\"license\":null}]");
    return RpcResult::Success("{\"ok\":true,\"deactivated\":true,\"activated\":false,\"plan\":\"free\"}");
}

RpcResult HandleLicenseOpenBuy(ISuiraStoreBackend&, std::string_view hintKey) {
    std::string url = GetLicensePortalBaseUrl() + "/";
    const std::string cleaned = NormalizeLicenseKey(hintKey);
    if (IsValidLicenseKey(cleaned)) {
        url += "?key=" + cleaned;
    }
    url += "#checkout";
    const std::wstring wUrl = Widen(url);
    ShellExecuteW(nullptr, L"open", wUrl.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
    return RpcResult::Success("{\"ok\":true,\"url\":" + QuoteJson(url) + '}');
}

}  // namespace suira
