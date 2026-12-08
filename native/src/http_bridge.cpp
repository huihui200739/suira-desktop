#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>

#include "suira_services.h"

#include <algorithm>
#include <array>
#include <mutex>
#include <thread>
#include <unordered_map>
#include <utility>

namespace {

constexpr std::size_t maxHeaders = 8192;
constexpr std::size_t maxClients = 16;
constexpr std::size_t maxRoutes = 1024;
constexpr std::size_t maxMemoryBody = 32 * 1024 * 1024;
constexpr std::size_t chunkSize = 64 * 1024;
constexpr ULONGLONG headerTimeoutMs = 2000;
constexpr ULONGLONG writeTimeoutMs = 10000;

struct Winsock {
    Winsock() {
        WSADATA data{};
        ready = WSAStartup(MAKEWORD(2, 2), &data) == 0;
    }
    ~Winsock() {
        if (ready) WSACleanup();
    }
    bool ready = false;
};

struct Socket {
    explicit Socket(SOCKET handle = INVALID_SOCKET) : value(handle) {}
    ~Socket() {
        if (value != INVALID_SOCKET) closesocket(value);
    }
    Socket(const Socket&) = delete;
    Socket& operator=(const Socket&) = delete;
    SOCKET value;
};

struct NetworkEvent {
    NetworkEvent() : value(WSACreateEvent()) {}
    ~NetworkEvent() {
        if (value != WSA_INVALID_EVENT) WSACloseEvent(value);
    }
    WSAEVENT value;
};

struct FileCloser {
    void operator()(void* file) const { CloseHandle(file); }
};

using File = std::unique_ptr<void, FileCloser>;

struct Route {
    std::string mime;
    std::string body;
    File file;
    std::uint64_t size;
};

using ResponseBody = std::shared_ptr<const Route>;

int fromHex(unsigned char value) {
    if (value >= '0' && value <= '9') return value - '0';
    if (value >= 'a' && value <= 'f') return value - 'a' + 10;
    if (value >= 'A' && value <= 'F') return value - 'A' + 10;
    return -1;
}

std::string routePath(std::string_view path) {
    if (path.empty() || path.front() != '/' || path.size() > 2048) return {};
    if (path == "/") return "/";
    std::string result;
    result.reserve(path.size());
    std::size_t segment = 1;
    for (std::size_t i = 0; i < path.size(); ++i) {
        auto ch = static_cast<unsigned char>(path[i]);
        if (ch == '%') {
            if (i + 2 >= path.size()) return {};
            const int high = fromHex(path[i + 1]);
            const int low = fromHex(path[i + 2]);
            if (high < 0 || low < 0) return {};
            ch = static_cast<unsigned char>((high << 4) | low);
            if (ch == '/') return {};
            i += 2;
        }
        if (ch <= ' ' || ch == 0x7f || ch == '\\' || ch == ':' || ch == '%' || ch == '?' || ch == '#') return {};
        if (ch == '/' && i > 0) {
            const auto component = std::string_view(result).substr(segment);
            if (component.empty() || component == "." || component == "..") return {};
            segment = result.size() + 1;
        }
        result += static_cast<char>(ch);
    }
    const auto component = std::string_view(result).substr(segment);
    if (component.empty() || component == "." || component == "..") return {};
    return result;
}

std::string_view guessMime(std::wstring_view filePath) {
    const auto dot = filePath.find_last_of(L'.');
    if (dot == filePath.npos || filePath.size() - dot > 6) return "application/octet-stream";
    std::wstring extension(filePath.substr(dot));
    for (auto& ch : extension) {
        if (ch >= L'A' && ch <= L'Z') ch += L'a' - L'A';
    }
    if (extension == L".png") return "image/png";
    if (extension == L".jpg" || extension == L".jpeg") return "image/jpeg";
    if (extension == L".webp") return "image/webp";
    if (extension == L".gif") return "image/gif";
    if (extension == L".bmp") return "image/bmp";
    if (extension == L".ico") return "image/x-icon";
    if (extension == L".svg") return "image/svg+xml";
    if (extension == L".mp4") return "video/mp4";
    if (extension == L".webm") return "video/webm";
    if (extension == L".pdf") return "application/pdf";
    if (extension == L".json") return "application/json; charset=utf-8";
    if (extension == L".txt") return "text/plain; charset=utf-8";
    if (extension == L".html") return "text/html; charset=utf-8";
    return "application/octet-stream";
}

bool validMime(std::string_view mime) {
    return mime.size() <= 128 && std::all_of(mime.begin(), mime.end(),
        [](unsigned char ch) { return ch >= ' ' && ch <= '~'; });
}

std::string_view trimHeader(std::string_view value) {
    constexpr auto whitespace = " \t";
    const auto start = value.find_first_not_of(whitespace);
    if (start == value.npos) return {};
    return value.substr(start, value.find_last_not_of(whitespace) - start + 1);
}

struct Request {
    std::string path;
    bool head = false;
    std::string_view error;
};

Request parseRequest(std::string_view headers) {
    constexpr std::string_view bad = "400 Bad Request";
    Request request;
    const auto badRequest = [&] {
        request.error = bad;
        return request;
    };
    const auto lineEnd = headers.find("\r\n");
    const auto line = headers.substr(0, lineEnd);
    const auto firstSpace = line.find(' ');
    const auto secondSpace = line.find(' ', firstSpace == line.npos ? line.size() : firstSpace + 1);
    if (secondSpace == line.npos) return badRequest();
    const auto method = line.substr(0, firstSpace);
    request.head = method == "HEAD";
    const auto target = line.substr(firstSpace + 1, secondSpace - firstSpace - 1);
    const auto version = line.substr(secondSpace + 1);
    if (version != "HTTP/1.1" && version != "HTTP/1.0") return badRequest();
    if (target.find('#') != target.npos || std::any_of(target.begin(), target.end(),
        [](unsigned char ch) { return ch <= ' ' || ch == 0x7f; })) return badRequest();

    headers.remove_prefix(lineEnd + 2);
    bool host = false;
    bool contentLength = false;
    while (!headers.starts_with("\r\n")) {
        const auto end = headers.find("\r\n");
        const auto field = headers.substr(0, end);
        const auto colon = field.find(':');
        if (end == headers.npos || colon == field.npos || colon == 0) return badRequest();
        std::string name(field.substr(0, colon));
        for (auto& ch : name) {
            if (ch >= 'A' && ch <= 'Z') ch += 'a' - 'A';
            if (!((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') ||
                std::string_view("!#$%&'*+-.^_\x60|~").find(ch) != name.npos)) return badRequest();
        }
        const auto value = trimHeader(field.substr(colon + 1));
        if (std::any_of(value.begin(), value.end(),
            [](unsigned char ch) { return (ch < ' ' && ch != '\t') || ch == 0x7f; })) return badRequest();
        if (name == "host") {
            if (host || value.empty()) return badRequest();
            host = true;
        } else if (name == "content-length") {
            if (contentLength || value.empty() || value.find_first_not_of('0') != value.npos) return badRequest();
            contentLength = true;
        } else if (name == "transfer-encoding") {
            return badRequest();
        }
        headers.remove_prefix(end + 2);
    }
    if (version == "HTTP/1.1" && !host) return badRequest();
    if (method != "GET" && !request.head) {
        request.error = "405 Method Not Allowed";
        return request;
    }
    request.path = routePath(target.substr(0, target.find('?')));
    if (request.path.empty()) request.error = "404 Not Found";
    return request;
}

struct Client {
    explicit Client(SOCKET handle) : socket(handle) {}

    NetworkEvent event;
    Socket socket;
    ULONGLONG deadline = GetTickCount64() + headerTimeoutMs;
    std::string input;
    std::string headers;
    ResponseBody route;
    std::size_t headerOffset = 0;
    std::uint64_t bodyOffset = 0;
    std::vector<char> fileChunk;
    std::size_t chunkOffset = 0;
};

struct Listener {
    Winsock winsock;
    NetworkEvent stop;
    NetworkEvent event;
    Socket socket{winsock.ready ? ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP) : INVALID_SOCKET};
    std::uint16_t port = 0;
    std::thread worker;
};

bool readFileChunk(Client& client, WSAEVENT stop) {
    const auto count = static_cast<DWORD>(std::min<std::uint64_t>(chunkSize, client.route->size - client.bodyOffset));
    client.fileChunk.resize(count);
    client.chunkOffset = 0;
    const HANDLE file = client.route->file.get();
    const File event(CreateEventW(nullptr, TRUE, FALSE, nullptr));
    if (!event) return false;
    OVERLAPPED read{};
    read.hEvent = event.get();
    read.Offset = static_cast<DWORD>(client.bodyOffset);
    read.OffsetHigh = static_cast<DWORD>(client.bodyOffset >> 32);
    DWORD received = 0;
    if (!ReadFile(file, client.fileChunk.data(), count, nullptr, &read)) {
        if (GetLastError() != ERROR_IO_PENDING) return false;
        const HANDLE events[] = {stop, event.get()};
        if (WaitForMultipleObjects(2, events, FALSE, 1000) != WAIT_OBJECT_0 + 1) {
            CancelIoEx(file, &read);
            GetOverlappedResult(file, &read, &received, TRUE);
            return false;
        }
    }
    return GetOverlappedResult(file, &read, &received, FALSE) && received == count;
}

enum class WriteResult { progress, blocked, failed };

WriteResult sendBytes(Client& client, const char* bytes, std::size_t count, std::size_t& sent) {
    const int written = send(client.socket.value, bytes, static_cast<int>(std::min(count, chunkSize)), 0);
    if (written > 0) {
        sent = static_cast<std::size_t>(written);
        client.deadline = GetTickCount64() + writeTimeoutMs;
        return WriteResult::progress;
    }
    if (written == SOCKET_ERROR && WSAGetLastError() == WSAEWOULDBLOCK) return WriteResult::blocked;
    return WriteResult::failed;
}

// Return true while the connection still has work. Yield after a bounded amount of output.
bool writeResponse(Client& client, WSAEVENT stop) {
    for (int writes = 0; writes < 4; ++writes) {
        std::size_t sent = 0;
        WriteResult result;
        if (client.headerOffset < client.headers.size()) {
            result = sendBytes(client, client.headers.data() + client.headerOffset,
                client.headers.size() - client.headerOffset, sent);
            client.headerOffset += sent;
        } else {
            if (!client.route || client.bodyOffset == client.route->size) return false;
            if (client.route->file) {
                if (client.chunkOffset == client.fileChunk.size() && !readFileChunk(client, stop)) return false;
                result = sendBytes(client, client.fileChunk.data() + client.chunkOffset,
                    client.fileChunk.size() - client.chunkOffset, sent);
                client.chunkOffset += sent;
            } else {
                const auto offset = static_cast<std::size_t>(client.bodyOffset);
                result = sendBytes(client, client.route->body.data() + offset, client.route->body.size() - offset, sent);
            }
            client.bodyOffset += sent;
        }
        if (result != WriteResult::progress) return result == WriteResult::blocked;
    }
    WSASetEvent(client.event.value);
    return true;
}

} // namespace

namespace suira {

struct LocalHttpServer::Impl {
    std::mutex lifecycle;
    std::unique_ptr<Listener> listener;
    std::mutex routeMutex;
    std::unordered_map<std::string, ResponseBody> routes;

    bool add(std::string path, Route route) {
        if (path.empty()) return false;
        std::lock_guard lock(routeMutex);
        if (routes.size() >= maxRoutes && !routes.contains(path)) return false;
        routes.insert_or_assign(std::move(path), std::make_shared<Route>(std::move(route)));
        return true;
    }

    void prepareResponse(Client& client, Request request) {
        ResponseBody body;
        if (request.error.empty()) {
            std::lock_guard lock(routeMutex);
            if (const auto found = routes.find(request.path); found != routes.end()) body = found->second;
        }
        const auto status = body ? "200 OK" : request.error.empty() ? "404 Not Found" : request.error;
        client.headers = "HTTP/1.1 ";
        client.headers += status;
        client.headers += "\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Length: ";
        client.headers += std::to_string(body ? body->size : 0);
        client.headers += "\r\nContent-Type: ";
        client.headers += body ? body->mime : "text/plain; charset=utf-8";
        if (status == "405 Method Not Allowed") client.headers += "\r\nAllow: GET, HEAD";
        client.headers += "\r\n\r\n";
        if (!request.head) client.route = std::move(body);
        client.deadline = GetTickCount64() + writeTimeoutMs;
    }

    bool readRequest(Client& client, WSAEVENT stop) {
        std::array<char, 2048> bytes{};
        while (client.input.size() < maxHeaders) {
            const auto capacity = std::min(bytes.size(), maxHeaders - client.input.size());
            const int count = recv(client.socket.value, bytes.data(), static_cast<int>(capacity), 0);
            if (count <= 0) return count == SOCKET_ERROR && WSAGetLastError() == WSAEWOULDBLOCK;
            client.input.append(bytes.data(), static_cast<std::size_t>(count));
            const auto end = client.input.find("\r\n\r\n");
            if (end != client.input.npos) {
                prepareResponse(client, parseRequest(std::string_view(client.input).substr(0, end + 4)));
                return writeResponse(client, stop);
            }
        }
        prepareResponse(client, {{}, false, "431 Request Header Fields Too Large"});
        return writeResponse(client, stop);
    }

    void serve(Listener& server) {
        std::array<std::unique_ptr<Client>, maxClients> clients;
        const auto listenerSlot = clients.size();
        std::size_t nextSlot = 0;
        while (true) {
            std::array<WSAEVENT, maxClients + 2> events{server.stop.value};
            std::array<std::size_t, maxClients + 2> slots{};
            std::size_t total = 1;
            std::size_t freeSlot = listenerSlot;
            const auto now = GetTickCount64();
            DWORD timeout = WSA_INFINITE;
            for (std::size_t i = 0; i < clients.size(); ++i) {
                if (clients[i] && clients[i]->deadline <= now) clients[i].reset();
                if (clients[i]) {
                    timeout = std::min(timeout, static_cast<DWORD>(clients[i]->deadline - now));
                    slots[total] = i;
                    events[total++] = clients[i]->event.value;
                } else {
                    freeSlot = i;
                }
            }

            // Rotate ready events so a continuously writable download cannot starve other clients.
            const auto start = static_cast<std::size_t>(std::lower_bound(slots.begin() + 1,
                slots.begin() + total, nextSlot) - slots.begin());
            if (freeSlot < listenerSlot) {
                slots[total] = listenerSlot;
                events[total++] = server.event.value;
            }
            std::rotate(slots.begin() + 1, slots.begin() + start, slots.begin() + total);
            std::rotate(events.begin() + 1, events.begin() + start, events.begin() + total);

            const DWORD signal = WSAWaitForMultipleEvents(static_cast<DWORD>(total), events.data(), FALSE, timeout, FALSE);
            if (signal == WSA_WAIT_TIMEOUT) continue;
            if (signal == WSA_WAIT_EVENT_0 || signal == WSA_WAIT_FAILED) break;
            const auto index = static_cast<std::size_t>(signal - WSA_WAIT_EVENT_0);
            const auto slot = slots[index];
            nextSlot = slot == listenerSlot ? 0 : slot + 1;
            WSANETWORKEVENTS ready{};
            if (slot == listenerSlot) {
                if (WSAEnumNetworkEvents(server.socket.value, server.event.value, &ready) == SOCKET_ERROR) break;
                auto client = std::make_unique<Client>(accept(server.socket.value, nullptr, nullptr));
                if (client->socket.value != INVALID_SOCKET && client->event.value != WSA_INVALID_EVENT &&
                    WSAEventSelect(client->socket.value, client->event.value, FD_READ | FD_WRITE | FD_CLOSE) == 0) {
                    clients[freeSlot] = std::move(client);
                }
            } else {
                auto& client = clients[slot];
                if (WSAEnumNetworkEvents(client->socket.value, client->event.value, &ready) == SOCKET_ERROR) {
                    client.reset();
                    continue;
                }
                if (!client->headers.empty()) {
                    if (!writeResponse(*client, server.stop.value)) client.reset();
                } else if ((ready.lNetworkEvents & (FD_READ | FD_CLOSE)) && !readRequest(*client, server.stop.value)) {
                    client.reset();
                }
            }
        }
    }
};

LocalHttpServer::LocalHttpServer() : impl_(std::make_unique<Impl>()) {
    setRoute("/health", "{\"ok\":true}", "application/json; charset=utf-8");
}

LocalHttpServer::~LocalHttpServer() { stop(); }

bool LocalHttpServer::start(std::string_view bindAddress, std::uint16_t port) {
    std::lock_guard lock(impl_->lifecycle);
    if (impl_->listener || bindAddress.empty() || bindAddress.size() > 15 ||
        bindAddress.find('\0') != bindAddress.npos) return false;
    auto listener = std::make_unique<Listener>();
    sockaddr_in address{};
    address.sin_family = AF_INET;
    address.sin_port = htons(port);
    const BOOL exclusive = TRUE;
    const SOCKET socket = listener->socket.value;
    if (socket == INVALID_SOCKET || listener->stop.value == WSA_INVALID_EVENT ||
        listener->event.value == WSA_INVALID_EVENT ||
        InetPtonA(AF_INET, std::string(bindAddress).c_str(), &address.sin_addr) != 1 ||
        setsockopt(socket, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, reinterpret_cast<const char*>(&exclusive), sizeof(exclusive)) != 0 ||
        bind(socket, reinterpret_cast<const sockaddr*>(&address), sizeof(address)) != 0 ||
        WSAEventSelect(socket, listener->event.value, FD_ACCEPT) != 0 ||
        listen(socket, static_cast<int>(maxClients)) != 0) return false;
    int length = sizeof(address);
    if (getsockname(socket, reinterpret_cast<sockaddr*>(&address), &length) != 0) return false;
    listener->port = ntohs(address.sin_port);
    listener->worker = std::thread([state = impl_.get(), server = listener.get()] {
        try {
            state->serve(*server);
        } catch (...) {
            // Unwinding closes active clients before the owner joins the thread.
        }
    });
    impl_->listener = std::move(listener);
    return true;
}

void LocalHttpServer::stop() {
    std::lock_guard lock(impl_->lifecycle);
    if (!impl_->listener) return;
    WSASetEvent(impl_->listener->stop.value);
    impl_->listener->worker.join();
    impl_->listener.reset();
}

std::uint16_t LocalHttpServer::port() const {
    std::lock_guard lock(impl_->lifecycle);
    return impl_->listener ? impl_->listener->port : 0;
}

bool LocalHttpServer::setRoute(std::string path, std::string body, std::string mimeType) {
    if (body.size() > maxMemoryBody || !validMime(mimeType)) return false;
    path = routePath(path);
    if (path.empty()) return false;
    if (mimeType.empty()) mimeType = guessMime(std::wstring(path.begin(), path.end()));
    const auto size = body.size();
    return impl_->add(std::move(path), {std::move(mimeType), std::move(body), {}, size});
}

bool LocalHttpServer::setFileRoute(std::string path, const std::wstring& filePath, std::string mimeType) {
    if (!validMime(mimeType) || filePath.find(L'\0') != filePath.npos) return false;
    path = routePath(path);
    if (path.empty()) return false;
    const HANDLE handle = CreateFileW(filePath.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_DELETE,
        nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OVERLAPPED, nullptr);
    if (handle == INVALID_HANDLE_VALUE) return false;
    File file(handle);
    LARGE_INTEGER size{};
    if (GetFileType(file.get()) != FILE_TYPE_DISK || !GetFileSizeEx(file.get(), &size) || size.QuadPart < 0) return false;
    if (mimeType.empty()) mimeType = guessMime(filePath);
    return impl_->add(std::move(path), {std::move(mimeType), {}, std::move(file), static_cast<std::uint64_t>(size.QuadPart)});
}

bool LocalHttpServer::removeRoute(std::string_view path) {
    std::lock_guard lock(impl_->routeMutex);
    return impl_->routes.erase(routePath(path)) != 0;
}

} // namespace suira

#ifdef SUIRA_SERVICES_DLL
suira::LocalHttpServer* suira_http_start() noexcept {
    try {
        auto server = std::make_unique<suira::LocalHttpServer>();
        return server->start() ? server.release() : nullptr;
    } catch (...) {
        return nullptr;
    }
}

std::uint16_t suira_http_port(const suira::LocalHttpServer* server) noexcept {
    return server ? server->port() : 0;
}

int suira_http_set_route(suira::LocalHttpServer* server, const char* path,
    const char* mimeType, const void* body, std::size_t bodySize) noexcept {
    if (!server || !path || (!body && bodySize) || bodySize > maxMemoryBody) return 0;
    try {
        return server->setRoute(path, bodySize ? std::string(static_cast<const char*>(body), bodySize) : std::string{},
            mimeType ? mimeType : "");
    } catch (...) {
        return 0;
    }
}

int suira_http_set_file_route(suira::LocalHttpServer* server, const char* path,
    const char* mimeType, const wchar_t* filePath) noexcept {
    if (!server || !path || !filePath) return 0;
    try {
        return server->setFileRoute(path, filePath, mimeType ? mimeType : "");
    } catch (...) {
        return 0;
    }
}

void suira_http_stop(suira::LocalHttpServer* server) noexcept {
    delete server;
}
#endif
