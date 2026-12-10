#include "suira_host.h"
#include "suira_license.h"

#include <shellapi.h>
#include <shlobj.h>

#include <fstream>
#include <cstdio>
#include <filesystem>
#include <utility>

namespace suira {
namespace {

struct Options {
    HostConfig config;
    std::wstring instanceId;
    std::wstring diagOut;
    std::wstring protocolUri;
    bool ipcSelfTest = false;
    bool toolSelfTest = false;
    bool registerProtocolOnly = false;
};

std::wstring gCrashLogPath;

LONG WINAPI NativeCrashFilter(EXCEPTION_POINTERS* info) noexcept {
    if (gCrashLogPath.empty()) return EXCEPTION_CONTINUE_SEARCH;
    HANDLE file = CreateFileW(gCrashLogPath.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr, CREATE_ALWAYS,
        FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return EXCEPTION_CONTINUE_SEARCH;
    SYSTEMTIME now{};
    GetSystemTime(&now);
    DWORD code = info && info->ExceptionRecord ? info->ExceptionRecord->ExceptionCode : 0;
    ULONG_PTR address = info && info->ExceptionRecord ? reinterpret_cast<ULONG_PTR>(info->ExceptionRecord->ExceptionAddress) : 0;
    HMODULE module = nullptr;
    ULONG_PTR base = 0;
    if (address && GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
        reinterpret_cast<LPCWSTR>(address), &module)) {
        base = reinterpret_cast<ULONG_PTR>(module);
    }
    wchar_t line[512]{};
    const int length = swprintf_s(line, L"utc=%04u-%02u-%02uT%02u:%02u:%02u.%03uZ code=0x%08lX moduleOffset=0x%llX\r\n",
        now.wYear, now.wMonth, now.wDay, now.wHour, now.wMinute, now.wSecond, now.wMilliseconds,
        static_cast<unsigned long>(code), static_cast<unsigned long long>(base ? address - base : address));
    if (length > 0) {
        DWORD written = 0;
        WriteFile(file, line, static_cast<DWORD>(length * sizeof(wchar_t)), &written, nullptr);
    }
    CloseHandle(file);
    return EXCEPTION_CONTINUE_SEARCH;
}

bool IsMarkdownPath(std::wstring_view path) {
    if (path.empty()) return false;
    const auto dot = path.find_last_of(L'.');
    const auto slash = path.find_last_of(L"\\/");
    if (dot == std::wstring_view::npos || (slash != std::wstring_view::npos && dot < slash)) return false;
    const auto extension = path.substr(dot);
    return CompareStringOrdinal(extension.data(), static_cast<int>(extension.size()), L".md", 3, TRUE) == CSTR_EQUAL ||
        CompareStringOrdinal(extension.data(), static_cast<int>(extension.size()), L".markdown", 9, TRUE) == CSTR_EQUAL;
}

bool ParseOptions(Options& options) {
    int count = 0;
    const auto args = CommandLineToArgvW(GetCommandLineW(), &count);
    if (!args) return false;
    struct FreeArgs { LPWSTR* args; ~FreeArgs() { LocalFree(args); } } freeArgs{args};
    for (int i = 1; i < count; ++i) {
        const std::wstring_view arg(args[i]);
        if (arg.size() >= 8 && CompareStringOrdinal(arg.data(), 8, L"suira://", 8, TRUE) == CSTR_EQUAL) {
            options.protocolUri = std::wstring(arg);
            continue;
        }
        const auto equals = arg.find(L'=');
        const auto key = arg.substr(0, equals);
        if (key == L"--background" && equals == arg.npos) options.config.backgroundMode = true;
        else if (key == L"--diag" && equals == arg.npos) options.config.diagMode = true;
        else if (key == L"--smoke-test" && equals == arg.npos) options.config.smokeTest = true;
        else if (key == L"--ipc-selftest" && equals == arg.npos) options.ipcSelfTest = true;
        else if (key == L"--ipc-tool-selftest" && equals == arg.npos) options.toolSelfTest = true;
        else if (key == L"--register-protocol" && equals == arg.npos) options.registerProtocolOnly = true;
        else if (equals == arg.npos && IsMarkdownPath(arg)) {
            options.config.initialMarkdownFile = std::wstring(arg);
        } else {
            if (equals == arg.npos || equals + 1 == arg.size()) return false;
            const auto value = arg.substr(equals + 1);
            if (key == L"--instance-id") options.instanceId = value;
            else if (key == L"--user-data-dir") options.config.userDataDir = value;
            else if (key == L"--diag-out") options.diagOut = value;
            else if (key == L"--quit-after-ms") {
                std::uint64_t delay = 0;
                for (const auto ch : value) {
                    if (ch < L'0' || ch > L'9') return false;
                    delay = delay * 10 + ch - L'0';
                    if (delay > USER_TIMER_MAXIMUM) return false;
                }
                options.config.quitAfterMs = static_cast<std::uint32_t>(delay);
            } else return false;
        }
    }
    return true;
}

bool SavePendingMarkdownFile(const std::wstring& userDataDir, std::wstring_view file) {
    if (file.empty()) return false;
    CreateDirectoryW(userDataDir.c_str(), nullptr);
    const auto target = std::filesystem::path(userDataDir) / L"pending-open-file.txt";
    const auto temporary = target.wstring() + L"." + std::to_wstring(GetCurrentProcessId()) + L".tmp";
    const auto encoded = Utf8(file);
    std::ofstream output(std::filesystem::path(temporary), std::ios::binary | std::ios::trunc);
    if (!output) return false;
    output.write(encoded.data(), static_cast<std::streamsize>(encoded.size()));
    output.close();
    if (output.fail()) {
        DeleteFileW(temporary.c_str());
        return false;
    }
    if (!MoveFileExW(temporary.c_str(), target.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        DeleteFileW(temporary.c_str());
        return false;
    }
    return true;
}

std::wstring ExecutableDirectory() {
    std::wstring path(32768, L'\0');
    const DWORD length = GetModuleFileNameW(nullptr, path.data(), static_cast<DWORD>(path.size()));
    if (!length || length >= path.size()) return {};
    path.resize(length);
    return path.substr(0, path.find_last_of(L"\\/"));
}

std::wstring DefaultUserData() {
    PWSTR value = nullptr;
    if (FAILED(SHGetKnownFolderPath(FOLDERID_RoamingAppData, KF_FLAG_DONT_VERIFY, nullptr, &value))) return {};
    struct FreePath { PWSTR value; ~FreePath() { CoTaskMemFree(value); } } freePath{value};
    return std::wstring(value) + L"\\suira-desktop";
}

std::wstring FullPath(const std::wstring& input) {
    const DWORD size = GetFullPathNameW(input.c_str(), 0, nullptr, nullptr);
    if (!size) return {};
    std::wstring output(size, L'\0');
    const DWORD count = GetFullPathNameW(input.c_str(), size, output.data(), nullptr);
    if (!count || count >= size) return {};
    output.resize(count);
    if (output.size() > 3 && output.back() == L'\\') output.pop_back();
    return output;
}

std::wstring MutexName(std::wstring profile, const std::wstring& instanceId) {
    if (!instanceId.empty()) profile = instanceId;
    const auto inputLength = static_cast<int>(profile.size());
    const int mappedLength = LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE,
        profile.data(), inputLength, nullptr, 0, nullptr, nullptr, 0);
    if (mappedLength > 0) {
        std::wstring mapped(mappedLength, L'\0');
        if (LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, profile.data(), inputLength,
            mapped.data(), mappedLength, nullptr, nullptr, 0)) profile = std::move(mapped);
    }
    std::uint64_t hash = 0xcbf29ce484222325;
    for (const auto ch : profile) {
        hash ^= static_cast<std::uint16_t>(ch);
        hash *= 0x100000001b3;
    }
    return (instanceId.empty() ? L"Local\\Suira.Host.Profile." : L"Local\\Suira.Host.Instance.") + std::to_wstring(hash);
}

bool CompleteConfig(Options& options) {
    auto& config = options.config;
    config.executableDir = ExecutableDirectory();
    if (config.executableDir.empty()) return false;
    config.appRootDir = config.executableDir;
    constexpr std::wstring_view nativeSuffix = L"\\native\\bin\\win32-x64";
    if (config.executableDir.size() >= nativeSuffix.size() && CompareStringOrdinal(
        config.executableDir.c_str() + config.executableDir.size() - nativeSuffix.size(),
        static_cast<int>(nativeSuffix.size()), nativeSuffix.data(), static_cast<int>(nativeSuffix.size()), TRUE) == CSTR_EQUAL) {
        config.appRootDir.resize(config.executableDir.size() - nativeSuffix.size());
    }
#ifdef SUIRA_HOST_VERSION
    config.version = SUIRA_HOST_VERSION;
#else
    config.version = ReadPackageVersion(config.appRootDir);
    if (config.version.empty()) config.version = "unknown";
#endif
    if (config.userDataDir.empty()) config.userDataDir = DefaultUserData();
    if (!config.userDataDir.empty()) config.userDataDir = FullPath(config.userDataDir);
    if (config.userDataDir.empty()) return false;
    config.singleInstanceName = MutexName(config.userDataDir, options.instanceId);
    return true;
}

bool WriteReport(const std::wstring& path, std::string_view report) {
    if (!path.empty()) {
        std::ofstream output(path.c_str(), std::ios::binary | std::ios::trunc);
        if (!output) return false;
        output.write(report.data(), static_cast<std::streamsize>(report.size()));
        output.put('\n');
        output.close();
        return !output.fail();
    }
    const HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    if (out == INVALID_HANDLE_VALUE || !out) {
        OutputDebugStringA(std::string(report).c_str());
        return true;
    }
    const std::string line = std::string(report) + '\n';
    DWORD written = 0;
    return WriteFile(out, line.data(), static_cast<DWORD>(line.size()), &written, nullptr) && written == line.size();
}

int Main(HINSTANCE instance) {
    Options options;
    if (!ParseOptions(options) || !CompleteConfig(options)) return 2;
    if (options.ipcSelfTest || options.toolSelfTest) options.config.diagMode = true;

    const std::wstring exePath = options.config.executableDir + L"\\suira-host.exe";
    if (options.registerProtocolOnly) {
        return RegisterSuiraUriProtocol(exePath) ? 0 : 1;
    }

    const bool diagnosticRun = options.config.diagMode || options.config.smokeTest || !options.diagOut.empty();
    if (!diagnosticRun) {
        RegisterSuiraUriProtocol(exePath);
    }

    if (!options.protocolUri.empty()) {
        const std::string pending = ExtractKeyFromProtocolUri(options.protocolUri);
        if (!pending.empty()) {
            SavePendingLicenseKey(options.config.userDataDir, pending);
        }
        options.config.backgroundMode = false;
    }

    if (!options.config.initialMarkdownFile.empty()) {
        options.config.initialMarkdownFile = FullPath(options.config.initialMarkdownFile);
        if (options.config.initialMarkdownFile.empty()) return 2;
    }
    const auto initialMarkdownFile = options.config.initialMarkdownFile;
    const auto userDataDir = options.config.userDataDir;
    const auto protocolUri = options.protocolUri;
    gCrashLogPath = options.config.userDataDir + L"\\crash-native.log";
    SetUnhandledExceptionFilter(NativeCrashFilter);

    HostBackends backends;
#ifdef SUIRA_HOST_FULL
    backends = CreateFullHostBackends(options.config);
#endif
    HostRuntime host(std::move(options.config), std::move(backends));
    const auto started = host.Start(instance);
    if (started == HostRuntime::StartResult::AlreadyRunning) {
        if (!initialMarkdownFile.empty()) {
            SavePendingMarkdownFile(userDataDir, initialMarkdownFile);
        }
        if (!protocolUri.empty() || !initialMarkdownFile.empty()) {
            if (HWND existing = FindWindowW(L"SuiraNativeTrayWindow", L"随序")) {
                PostMessageW(existing, WM_APP + 2, 0, 0);
            }
        }
        if (!options.diagOut.empty() && !WriteReport(options.diagOut, "{\"alreadyRunning\":true}")) return 1;
        return 0;
    }
    if (started != HostRuntime::StartResult::Started) return 1;

    const auto& config = host.Config();
    const bool diagnostic = config.diagMode || config.smokeTest || !options.diagOut.empty();
    bool passed = true;
    if (diagnostic) {
        const auto metrics = host.Diagnostics();
        auto report = metrics.ToJson();
        report.pop_back();
        if (config.smokeTest) {
            passed = metrics.clipboardActive && (!metrics.shellTrayPresent || metrics.trayActive);
            report += passed ? ",\"smokeTestPassed\":true" : ",\"smokeTestPassed\":false";
        }
        if (options.ipcSelfTest) {
            bool ipcPassed = false;
            report += ",\"ipcSelfTest\":" + host.RunIpcSelfTest(ipcPassed);
            passed = passed && ipcPassed;
        }
        if (options.toolSelfTest) {
            bool toolPassed = false;
            report += ",\"ipcToolSelfTest\":" + host.RunToolLifecycleSelfTest(toolPassed);
            passed = passed && toolPassed;
        }
        report += '}';
        if (!WriteReport(options.diagOut, report)) return 1;
        if (!config.quitAfterMs && (config.diagMode || config.smokeTest)) return passed ? 0 : 1;
    }
    const int result = host.Run();
    return passed ? result : 1;
}

} // namespace
} // namespace suira

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE, PWSTR, int) {
    try {
        return suira::Main(instance);
    } catch (...) {
        OutputDebugStringW(L"Suira host: startup failed\n");
        return 1;
    }
}
