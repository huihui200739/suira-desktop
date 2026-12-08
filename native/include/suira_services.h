#ifndef SUIRA_SERVICES_H
#define SUIRA_SERVICES_H

#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

namespace suira {

struct AppEntry {
    std::wstring name;
    std::wstring filePath;
    std::wstring targetPath;
    std::wstring iconLocation;
    int iconIndex = 0;
    // user-start-menu, common-start-menu, or desktop
    std::string source;
};

std::vector<AppEntry> scanInstalledApps();
std::string appsToJson(const std::vector<AppEntry>& apps);
std::string extractIconPngBase64(const std::wstring& filePath, int iconIndex);

class LocalHttpServer {
public:
    LocalHttpServer();
    ~LocalHttpServer();
    LocalHttpServer(const LocalHttpServer&) = delete;
    LocalHttpServer& operator=(const LocalHttpServer&) = delete;

    // Pass a local IPv4 address explicitly to listen on a LAN interface.
    bool start(std::string_view bindAddress = "127.0.0.1", std::uint16_t port = 0);
    void stop();
    std::uint16_t port() const;

    // Routes match exact URL paths. The server takes ownership of the body data.
    bool setRoute(std::string path, std::string body, std::string mimeType = {});
    // The open file is shared for reading and deletion until this route is removed.
    bool setFileRoute(std::string path, const std::wstring& filePath, std::string mimeType = {});
    bool removeRoute(std::string_view path);

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

} // namespace suira

#ifdef SUIRA_SERVICES_DLL
extern "C" {

// The caller releases returned UTF-8 strings using suira_services_free.
__declspec(dllexport) char* suira_apps_scan_json() noexcept;
__declspec(dllexport) char* suira_icon_extract_dataurl(const wchar_t* filePath, int iconIndex) noexcept;
__declspec(dllexport) void suira_services_free(void* value) noexcept;

// Stop releases the handle. Complete calls using the handle before stopping it.
__declspec(dllexport) suira::LocalHttpServer* suira_http_start() noexcept;
__declspec(dllexport) std::uint16_t suira_http_port(const suira::LocalHttpServer* server) noexcept;
__declspec(dllexport) int suira_http_set_route(suira::LocalHttpServer* server, const char* path,
    const char* mimeType, const void* body, std::size_t bodySize) noexcept;
__declspec(dllexport) int suira_http_set_file_route(suira::LocalHttpServer* server, const char* path,
    const char* mimeType, const wchar_t* filePath) noexcept;
__declspec(dllexport) void suira_http_stop(suira::LocalHttpServer* server) noexcept;

}
#endif

#endif
