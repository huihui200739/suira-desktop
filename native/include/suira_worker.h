#pragma once

#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

namespace suira {

struct WorkerResult {
    bool started = false;
    bool timedOut = false;
    bool crashed = false;
    std::uint32_t exitCode = 0;
    std::string stdoutText;
    std::string stderrText;
    std::string error;
};

// Runs one heavy task in a child process owned by a kill-on-close Job Object.
// The child receives UTF-8 JSON on stdin and its stdout/stderr are returned as
// UTF-8 strings. The function never leaves a worker alive after it returns.
WorkerResult RunShortLivedWorker(const std::wstring& exePath,
    const std::vector<std::wstring>& args, std::string_view stdinJson,
    std::uint32_t timeoutMs);

} // namespace suira
