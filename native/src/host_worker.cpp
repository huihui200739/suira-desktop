#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include "suira_worker.h"

#include <windows.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <limits>
#include <string_view>
#include <thread>

namespace suira {
namespace {

struct HandleGuard {
    HANDLE value = nullptr;
    ~HandleGuard() { if (value) CloseHandle(value); }
    HandleGuard() = default;
    explicit HandleGuard(HANDLE handle) : value(handle) {}
    HandleGuard(const HandleGuard&) = delete;
    HandleGuard& operator=(const HandleGuard&) = delete;
    HandleGuard(HandleGuard&& other) noexcept : value(other.value) { other.value = nullptr; }
    HandleGuard& operator=(HandleGuard&& other) noexcept {
        if (this == &other) return *this;
        if (value) CloseHandle(value);
        value = other.value;
        other.value = nullptr;
        return *this;
    }
    HANDLE release() { const HANDLE handle = value; value = nullptr; return handle; }
};

std::wstring QuoteArgument(std::wstring_view value) {
    std::wstring result = L"\"";
    std::size_t backslashes = 0;
    for (const wchar_t character : value) {
        if (character == L'\\') {
            ++backslashes;
            continue;
        }
        if (character == L'\"') {
            result.append(backslashes * 2 + 1, L'\\');
            result.push_back(L'\"');
            backslashes = 0;
            continue;
        }
        if (backslashes) result.append(backslashes, L'\\');
        backslashes = 0;
        result.push_back(character);
    }
    if (backslashes) result.append(backslashes * 2, L'\\');
    result.push_back(L'\"');
    return result;
}

std::wstring CommandLine(const std::wstring& exePath, const std::vector<std::wstring>& args) {
    std::wstring command = QuoteArgument(exePath);
    for (const auto& arg : args) {
        command.push_back(L' ');
        command += QuoteArgument(arg);
    }
    return command;
}

void ReadPipe(HANDLE pipe, std::string& output) {
    std::array<char, 16 * 1024> buffer{};
    for (;;) {
        DWORD read = 0;
        if (!ReadFile(pipe, buffer.data(), static_cast<DWORD>(buffer.size()), &read, nullptr) || !read) break;
        output.append(buffer.data(), read);
    }
}

std::string Win32Error(DWORD error) {
    if (!error) return {};
    LPWSTR buffer = nullptr;
    const DWORD length = FormatMessageW(FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM |
        FORMAT_MESSAGE_IGNORE_INSERTS, nullptr, error, 0, reinterpret_cast<LPWSTR>(&buffer), 0, nullptr);
    std::wstring message = length && buffer ? std::wstring(buffer, length) : L"Win32 error";
    if (buffer) LocalFree(buffer);
    while (!message.empty() && (message.back() == L'\r' || message.back() == L'\n' || message.back() == L' ')) message.pop_back();
    std::string result;
    result.reserve(message.size());
    for (const wchar_t character : message) result.push_back(character < 0x80 ? static_cast<char>(character) : '?');
    return result;
}

} // namespace

WorkerResult RunShortLivedWorker(const std::wstring& exePath,
    const std::vector<std::wstring>& args, std::string_view stdinJson, std::uint32_t timeoutMs) {
    WorkerResult result;
    if (exePath.empty() || timeoutMs == 0) {
        result.error = "worker path and timeout are required";
        return result;
    }

    SECURITY_ATTRIBUTES security{};
    security.nLength = sizeof(security);
    security.bInheritHandle = TRUE;
    HandleGuard stdoutRead;
    HandleGuard stdoutWrite;
    HandleGuard stderrRead;
    HandleGuard stderrWrite;
    HandleGuard stdinRead;
    HandleGuard stdinWrite;
    if (!CreatePipe(&stdoutRead.value, &stdoutWrite.value, &security, 0) ||
        !CreatePipe(&stderrRead.value, &stderrWrite.value, &security, 0) ||
        !CreatePipe(&stdinRead.value, &stdinWrite.value, &security, 0)) {
        result.error = "worker pipe creation failed: " + Win32Error(GetLastError());
        return result;
    }
    if (!SetHandleInformation(stdoutRead.value, HANDLE_FLAG_INHERIT, 0) ||
        !SetHandleInformation(stderrRead.value, HANDLE_FLAG_INHERIT, 0) ||
        !SetHandleInformation(stdinWrite.value, HANDLE_FLAG_INHERIT, 0)) {
        result.error = "worker pipe configuration failed: " + Win32Error(GetLastError());
        return result;
    }

    HandleGuard job(CreateJobObjectW(nullptr, nullptr));
    if (!job.value) {
        result.error = "worker job creation failed: " + Win32Error(GetLastError());
        return result;
    }
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) {
        result.error = "worker job configuration failed: " + Win32Error(GetLastError());
        return result;
    }

    std::wstring command = CommandLine(exePath, args);
    std::vector<wchar_t> mutableCommand(command.begin(), command.end());
    mutableCommand.push_back(L'\0');
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = stdinRead.value;
    startup.hStdOutput = stdoutWrite.value;
    startup.hStdError = stderrWrite.value;
    PROCESS_INFORMATION processInfo{};
    if (!CreateProcessW(exePath.c_str(), mutableCommand.data(), nullptr, nullptr, TRUE,
        CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED, nullptr, nullptr, &startup, &processInfo)) {
        result.error = "worker start failed: " + Win32Error(GetLastError());
        return result;
    }
    HandleGuard process(processInfo.hProcess);
    HandleGuard thread(processInfo.hThread);
    stdinRead = {};
    stdoutWrite = {};
    stderrWrite = {};
    if (!AssignProcessToJobObject(job.value, process.value)) {
        result.error = "worker job assignment failed: " + Win32Error(GetLastError());
        TerminateProcess(process.value, 1);
        WaitForSingleObject(process.value, 2000);
        return result;
    }
    if (ResumeThread(thread.value) == static_cast<DWORD>(-1)) {
        result.error = "worker resume failed: " + Win32Error(GetLastError());
        TerminateJobObject(job.value, 1);
        WaitForSingleObject(process.value, 2000);
        return result;
    }

    result.started = true;
    std::atomic_bool inputWritten{stdinJson.empty()};
    HandleGuard inputPipe(stdinWrite.release());
    std::thread stdoutThread;
    std::thread stderrThread;
    std::thread stdinThread;
    try {
        stdoutThread = std::thread(ReadPipe, stdoutRead.value, std::ref(result.stdoutText));
        stderrThread = std::thread(ReadPipe, stderrRead.value, std::ref(result.stderrText));
        const HANDLE writerPipe = inputPipe.release();
        try {
            stdinThread = std::thread([pipe = writerPipe, input = stdinJson, &inputWritten]() {
                HandleGuard writer(pipe);
                std::size_t writtenTotal = 0;
                while (writtenTotal < input.size()) {
                    const auto remaining = input.size() - writtenTotal;
                    const auto chunk = static_cast<DWORD>(std::min<std::size_t>(remaining, std::numeric_limits<DWORD>::max()));
                    DWORD written = 0;
                    if (!WriteFile(writer.value, input.data() + writtenTotal, chunk, &written, nullptr) || !written) return;
                    writtenTotal += written;
                }
                inputWritten = true;
            });
        } catch (...) {
            CloseHandle(writerPipe);
            throw;
        }
    } catch (...) {
        TerminateJobObject(job.value, 1);
        WaitForSingleObject(process.value, 2000);
        if (stdinThread.joinable()) stdinThread.join();
        if (stdoutThread.joinable()) stdoutThread.join();
        if (stderrThread.joinable()) stderrThread.join();
        result.error = "worker I/O setup failed";
        return result;
    }

    const DWORD wait = WaitForSingleObject(process.value, timeoutMs);
    if (wait == WAIT_TIMEOUT) {
        result.timedOut = true;
        TerminateJobObject(job.value, 0xDEAD);
        WaitForSingleObject(process.value, 2000);
    } else if (wait == WAIT_FAILED) {
        result.error = "worker wait failed: " + Win32Error(GetLastError());
        TerminateJobObject(job.value, 1);
        WaitForSingleObject(process.value, 2000);
    }
    // A worker may have created descendants that inherited stdout/stderr. Kill
    // every remaining job member before joining readers or returning control.
    TerminateJobObject(job.value, result.timedOut ? 0xDEAD : 0);
    if (stdinThread.joinable()) stdinThread.join();
    DWORD exitCode = 1;
    if (GetExitCodeProcess(process.value, &exitCode)) result.exitCode = exitCode;
    else result.exitCode = 1;
    result.crashed = !result.timedOut && result.exitCode != 0;
    if (stdoutThread.joinable()) stdoutThread.join();
    if (stderrThread.joinable()) stderrThread.join();
    stdoutRead = {};
    stderrRead = {};
    if (result.timedOut) result.error = "worker timed out";
    else if (result.crashed && result.error.empty()) result.error = "worker exited with code " + std::to_string(result.exitCode);
    else if (!inputWritten && result.error.empty()) result.error = "worker did not accept the complete stdin payload";
    return result;
}

} // namespace suira
