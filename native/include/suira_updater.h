#pragma once

#include "suira_host.h"

#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

namespace suira {

// The updater owns the complete update state for one host process. Calls are
// synchronous because they run behind the host IPC request timeout and keep
// installer validation in the native process that owns the installation.
class NativeUpdater {
public:
    NativeUpdater(std::string currentVersion, std::wstring userDataDir);

    RpcResult HandleUpdatesState();
    RpcResult HandleUpdatesCheck();
    RpcResult HandleUpdatesDownload();
    RpcResult HandleUpdatesInstall();

private:
    struct Manifest {
        std::string version;
        std::string url;
        std::string sha512;
        std::uint64_t size = 0;
        bool hasSize = false;
    };

    RpcResult Error(std::string_view message);
    RpcResult StateResult() const;
    std::string StateJson() const;
    bool FetchFeed(std::string& body, std::string& error) const;
    bool Download(const std::string& url, std::vector<std::uint8_t>& body, std::string& error) const;
    bool ParseManifest(std::string_view body, Manifest& manifest, std::string& error) const;
    bool IsNewerVersion(std::string_view candidate) const;
    bool VerifySha512(const std::vector<std::uint8_t>& data, std::string_view expected) const;
    std::wstring DownloadPath(const Manifest& manifest) const;
    static std::string ResolveUrl(std::string_view feedUrl, std::string_view value);

    std::string currentVersion_;
    std::wstring userDataDir_;
    std::string feedUrl_;
    Manifest manifest_;
    std::wstring downloadedPath_;
    std::string phase_ = "idle";
    std::string message_;
    std::string availableVersion_;
    int percent_ = 0;
};

} // namespace suira
