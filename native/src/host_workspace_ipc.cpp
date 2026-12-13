#include "suira_workspace_ipc.h"
#include "suira_services.h"
#include "suira_store.h"

#include <bcrypt.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <shellapi.h>
#include <winsqlite/winsqlite3.h>
#include <wrl/client.h>

#include <algorithm>
#include <bit>
#include <charconv>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <map>
#include <regex>
#include <set>
#include <stdexcept>
#include <variant>
#include <utility>

namespace suira {
namespace {
namespace fs = std::filesystem;
using Microsoft::WRL::ComPtr;
using namespace std::string_view_literals;

constexpr std::size_t requestLimit = 1024 * 1024;
constexpr std::size_t markdownLimit = 800000;
constexpr std::size_t mountedFolderLimit = 12;
constexpr std::size_t islandLimit = 24;

struct IpcError {
    std::string_view code;
    std::string_view message;
};

[[noreturn]] void Invalid(std::string_view message = "请求参数无效") {
    throw IpcError{"IPC_INVALID_REQUEST", message};
}

[[noreturn]] void Forbidden() {
    throw IpcError{"IPC_FORBIDDEN", "此窗口不能执行该操作，或目标超出允许范围"};
}

[[noreturn]] void Fail(std::string_view message) {
    throw IpcError{"IPC_OPERATION_FAILED", message};
}

std::wstring Wide(std::string_view utf8) {
    if (utf8.empty()) return {};
    const auto size = static_cast<int>(utf8.size());
    const int count = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8.data(), size, nullptr, 0);
    if (!count) Invalid("文字编码无效");
    std::wstring result(static_cast<std::size_t>(count), L'\0');
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8.data(), size, result.data(), count)) {
        Invalid("文字编码无效");
    }
    return result;
}

std::string Quote(std::string_view value) {
    constexpr char hex[] = "0123456789abcdef";
    std::string result = "\"";
    for (const auto ch : value) {
        const auto byte = static_cast<unsigned char>(ch);
        if (byte < 32) {
            result += "\\u00";
            result += hex[byte >> 4];
            result += hex[byte & 15];
        } else {
            if (ch == '"' || ch == '\\') result += '\\';
            result += ch;
        }
    }
    return result + '"';
}

struct Json {
    using Array = std::vector<Json>;
    using Object = std::map<std::string, Json, std::less<>>;
    struct Number { std::string digits; };

    std::variant<std::nullptr_t, bool, Number, std::string, Array, Object> value = nullptr;
    Json() = default;
    Json(bool input) : value(input) {}
    Json(Number input) : value(std::move(input)) {}
    Json(std::int64_t input) : value(Number{std::to_string(input)}) {}
    Json(const char* input) : value(std::string(input)) {}
    Json(std::string_view input) : value(std::string(input)) {}
    Json(std::string input) : value(std::move(input)) {}
    Json(Array input) : value(std::move(input)) {}
    Json(Object input) : value(std::move(input)) {}
    Json(std::initializer_list<Object::value_type> fields) : value(Object(fields)) {}

    bool isNull() const { return std::holds_alternative<std::nullptr_t>(value); }
    bool isString() const { return std::holds_alternative<std::string>(value); }
    bool isObject() const { return std::holds_alternative<Object>(value); }
    bool isArray() const { return std::holds_alternative<Array>(value); }
    bool isBool() const { return std::holds_alternative<bool>(value); }
    const std::string& str() const {
        static const std::string empty;
        const auto* string = std::get_if<std::string>(&value);
        return string ? *string : empty;
    }
    const Array& array() const {
        static const Array empty;
        const auto* entries = std::get_if<Array>(&value);
        return entries ? *entries : empty;
    }
    const Object& object() const {
        static const Object empty;
        const auto* fields = std::get_if<Object>(&value);
        return fields ? *fields : empty;
    }
    const Json& at(std::size_t index) const {
        static const Json missing;
        return index < array().size() ? array()[index] : missing;
    }
    const Json& get(std::string_view key) const {
        static const Json missing;
        const auto entry = object().find(key);
        return entry != object().end() ? entry->second : missing;
    }
    Json& operator[](std::string_view key) {
        return std::get<Object>(value)[std::string(key)];
    }
    void erase(std::string_view key) { std::get<Object>(value).erase(std::string(key)); }
    bool flag() const { return isBool() && std::get<bool>(value); }
    std::int64_t integer(std::int64_t fallback = 0) const {
        const auto* number = std::get_if<Number>(&value);
        if (!number) return fallback;
        std::int64_t result = 0;
        const auto end = number->digits.data() + number->digits.size();
        const auto parsed = std::from_chars(number->digits.data(), end, result);
        return parsed.ec == std::errc{} && parsed.ptr == end ? result : fallback;
    }
    std::string dump() const {
        if (isNull()) return "null";
        if (const auto* number = std::get_if<Number>(&value)) return number->digits;
        if (isBool()) return flag() ? "true" : "false";
        if (isString()) return Quote(str());
        std::string out = isArray() ? "[" : "{";
        for (const auto& item : array()) {
            if (out.size() > 1) out += ',';
            out += item.dump();
        }
        for (const auto& [key, field] : object()) {
            if (out.size() > 1) out += ',';
            out += Quote(key) + ':' + field.dump();
        }
        return out + (isArray() ? ']' : '}');
    }
};

// host_ipc.cpp validates the transport envelope. The router also accepts direct calls.
class JsonParser {
public:
    explicit JsonParser(std::string_view input) : remaining_(input) {}

    Json parse() {
        Wide(remaining_);
        auto result = read(0);
        space();
        if (!remaining_.empty()) Invalid();
        return result;
    }

private:
    char peek() const { return remaining_.empty() ? '\0' : remaining_.front(); }
    bool take(char ch) {
        if (remaining_.empty() || peek() != ch) return false;
        remaining_.remove_prefix(1);
        return true;
    }
    void literal(std::string_view text) {
        if (!remaining_.starts_with(text)) Invalid();
        remaining_.remove_prefix(text.size());
    }
    void space() {
        const auto start = remaining_.find_first_not_of(" \t\r\n");
        remaining_.remove_prefix(start == std::string_view::npos ? remaining_.size() : start);
    }
    unsigned hexUnit() {
        if (remaining_.size() < 4) Invalid();
        unsigned code = 0;
        const auto end = remaining_.data() + 4;
        const auto result = std::from_chars(remaining_.data(), end, code, 16);
        if (result.ec != std::errc{} || result.ptr != end) Invalid();
        remaining_.remove_prefix(4);
        return code;
    }
    std::string string() {
        literal("\"");
        std::string result;
        while (!take('"')) {
            const auto ch = static_cast<unsigned char>(peek());
            if (ch < 32) Invalid();
            remaining_.remove_prefix(1);
            if (ch != '\\') {
                result += static_cast<char>(ch);
                continue;
            }
            const auto escaped = peek();
            if (remaining_.empty()) Invalid();
            remaining_.remove_prefix(1);
            switch (escaped) {
            case '/': case '\\': case '"': result += escaped; break;
            case 'b': result += '\b'; break;
            case 'f': result += '\f'; break;
            case 'n': result += '\n'; break;
            case 'r': result += '\r'; break;
            case 't': result += '\t'; break;
            case 'u': {
                const auto high = hexUnit();
                wchar_t units[] = {static_cast<wchar_t>(high), 0};
                std::size_t count = 1;
                if (high >= 0xd800 && high <= 0xdbff) {
                    literal("\\u");
                    const auto low = hexUnit();
                    if (low < 0xdc00 || low > 0xdfff) Invalid();
                    units[count++] = static_cast<wchar_t>(low);
                } else if (high >= 0xdc00 && high <= 0xdfff) {
                    Invalid();
                }
                result += Utf8({units, count});
                break;
            }
            default: Invalid();
            }
        }
        return result;
    }
    void digits() {
        const auto before = remaining_.size();
        while (peek() >= '0' && peek() <= '9') remaining_.remove_prefix(1);
        if (before == remaining_.size()) Invalid();
    }
    Json number() {
        const auto start = remaining_;
        take('-');
        if (!take('0')) digits();
        if (take('.')) digits();
        if (take('e') || take('E')) {
            if (!take('+')) take('-');
            digits();
        }
        return Json::Number{std::string(start.substr(0, start.size() - remaining_.size()))};
    }
    Json read(unsigned depth) {
        if (depth > 32) Invalid();
        space();
        if (take('[')) {
            Json::Array result;
            space();
            if (take(']')) return result;
            do {
                result.push_back(read(depth + 1));
                space();
            } while (take(','));
            literal("]");
            return result;
        }
        if (take('{')) {
            Json::Object result;
            space();
            if (take('}')) return result;
            do {
                space();
                auto key = string();
                space();
                literal(":");
                if (!result.emplace(std::move(key), read(depth + 1)).second) Invalid();
                space();
            } while (take(','));
            literal("}");
            return result;
        }
        switch (peek()) {
        case '"': return string();
        case 'n': literal("null"); return {};
        case 't': literal("true"); return true;
        case 'f': literal("false"); return false;
        default: return number();
        }
    }
    std::string_view remaining_;
};

Json Parse(std::string_view value) { return JsonParser(value).parse(); }
Json Ok() { return {{"ok", true}}; }
Json Failure(std::string_view error) { return {{"ok", false}, {"error", error}}; }

std::wstring Lower(std::wstring value) {
    if (!value.empty()) {
        const auto size = static_cast<int>(value.size());
        std::wstring lower(value.size(), L'\0');
        if (LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, value.data(), size,
            lower.data(), size, nullptr, nullptr, 0)) return lower;
    }
    return value;
}

std::string Trim(std::string_view value) {
    const auto first = value.find_first_not_of(" \t\r\n\f\v");
    if (first == std::string_view::npos) return {};
    return std::string(value.substr(first, value.find_last_not_of(" \t\r\n\f\v") - first + 1));
}

std::string Limit(std::string_view value, std::size_t length) {
    if (value.size() <= length) return std::string(value);
    auto wide = Wide(value);
    if (wide.size() <= length) return std::string(value);
    if (length && wide[length - 1] >= 0xd800 && wide[length - 1] <= 0xdbff) --length;
    wide.resize(length);
    return Utf8(wide);
}

std::string NoteTitle(std::string_view text) {
    const auto body = Trim(text);
    const auto line = Trim(body.substr(0, body.find_first_of("\r\n")));
    std::string title;
    bool space = false;
    for (const auto ch : line) {
        if (ch == ' ' || ch == '\t' || ch == '\f' || ch == '\v') {
            space = true;
        } else {
            if (space) title += ' ';
            title += ch;
            space = false;
        }
    }
    return Limit(title, 120);
}

std::int64_t Now() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
}

std::string Id(std::string_view prefix) {
    std::array<unsigned char, 12> data{};
    if (BCryptGenRandom(nullptr, data.data(), static_cast<ULONG>(data.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) {
        Fail("无法生成记录编号");
    }
    constexpr char hex[] = "0123456789abcdef";
    auto id = std::string(prefix) + '-';
    for (const auto byte : data) {
        id += hex[byte >> 4];
        id += hex[byte & 15];
    }
    return id;
}

using SqlValue = std::variant<std::nullptr_t, std::int64_t, std::string_view>;
using SqlArgs = std::initializer_list<SqlValue>;

void Exec(sqlite3* db, const char* sql) {
    if (sqlite3_exec(db, sql, nullptr, nullptr, nullptr) != SQLITE_OK) {
        throw std::runtime_error(sqlite3_errmsg(db));
    }
}

class Statement {
public:
    Statement(sqlite3* db, const char* sql, SqlArgs args = {}) : db_(db) {
        sqlite3_stmt* raw = nullptr;
        const int result = sqlite3_prepare_v2(db, sql, -1, &raw, nullptr);
        statement_.reset(raw);
        check(result);
        int i = 0;
        for (const auto& arg : args) {
            ++i;
            if (const auto* number = std::get_if<std::int64_t>(&arg)) {
                check(sqlite3_bind_int64(raw, i, *number));
            } else if (const auto* str = std::get_if<std::string_view>(&arg)) {
                check(sqlite3_bind_text(raw, i, str->empty() ? "" : str->data(),
                    static_cast<int>(str->size()), SQLITE_TRANSIENT));
            } else {
                check(sqlite3_bind_null(raw, i));
            }
        }
    }
    bool next() const {
        const int result = sqlite3_step(statement_.get());
        if (result == SQLITE_ROW) return true;
        if (result != SQLITE_DONE) check(result);
        return false;
    }
    bool isNull(int column) const { return sqlite3_column_type(statement_.get(), column) == SQLITE_NULL; }
    std::int64_t integer(int column) const { return sqlite3_column_int64(statement_.get(), column); }
    std::string str(int column) const {
        const auto* bytes = sqlite3_column_text(statement_.get(), column);
        const auto size = sqlite3_column_bytes(statement_.get(), column);
        return bytes ? std::string(reinterpret_cast<const char*>(bytes), static_cast<std::size_t>(size)) : "";
    }

private:
    void check(int result) const {
        if (result != SQLITE_OK) throw std::runtime_error(sqlite3_errmsg(db_));
    }
    sqlite3* db_;
    std::unique_ptr<sqlite3_stmt, decltype(&sqlite3_finalize)> statement_{nullptr, sqlite3_finalize};
};

class Transaction {
public:
    explicit Transaction(sqlite3* db) : db_(db) { Exec(db_, "BEGIN IMMEDIATE"); }
    ~Transaction() { if (db_) sqlite3_exec(db_, "ROLLBACK", nullptr, nullptr, nullptr); }
    void commit() {
        Exec(db_, "INSERT OR REPLACE INTO kv_meta(key,value) VALUES "
            "('revision',coalesce((SELECT value FROM kv_meta WHERE key='revision'),0)+1)");
        Exec(db_, "COMMIT");
        db_ = nullptr;
    }
private:
    sqlite3* db_;
};

constexpr std::uint32_t Role(IpcRole role) { return 1u << static_cast<unsigned>(role); }
constexpr auto mainRole = Role(IpcRole::Main);
constexpr auto panelRole = Role(IpcRole::Panel);
constexpr auto notesRole = Role(IpcRole::Notes);
constexpr auto calendarRole = Role(IpcRole::Calendar);
constexpr auto markdownRole = Role(IpcRole::Markdown);
constexpr auto islandRole = Role(IpcRole::Island);
constexpr auto textRole = Role(IpcRole::Text);
constexpr auto clipboardRole = Role(IpcRole::Clipboard);
constexpr auto workspaceRoles = calendarRole | markdownRole;
constexpr auto pageRoles = (Role(IpcRole::Export) << 1) - mainRole;

struct Policy {
    std::string_view channel;
    std::uint32_t roles;
    std::string_view target = {};
};

// Bridge channels mirror lib/window-ipc.js. New direct channels use the equivalent feature role.
constexpr Policy policies[] = {
    {"shell:open-external", mainRole}, {"shell:open-path", mainRole}, {"shell:show-item", mainRole},
    {"dialog:pick-file", mainRole}, {"dialog:pick-folder", mainRole},
    {"markdown:list-dir", mainRole | markdownRole}, {"markdown:read-file", mainRole | markdownRole},
    {"markdown:open-file", mainRole | markdownRole},
    {"markdown:write-file", mainRole | markdownRole}, {"markdown:create-file", mainRole | markdownRole},
    {"markdown:delete-file", mainRole | markdownRole}, {"markdown:rename-file", mainRole | markdownRole},
    {"workspace:list", mainRole | workspaceRoles}, {"workspace:save", mainRole | workspaceRoles | notesRole},
    {"workspace:remove", mainRole | workspaceRoles}, {"workspace:folders", mainRole | markdownRole},
    {"workspace:open-folder", mainRole | markdownRole}, {"workspace:unmount-folder", mainRole | markdownRole},
    {"workspace:create-in-folder", mainRole | markdownRole}, {"workspace:opened-file", mainRole | markdownRole},
    {"workspace:save-file", mainRole | markdownRole}, {"workspace:recent", mainRole | markdownRole},
    {"workspace:open-link", mainRole | workspaceRoles},
    {"workspace:clipboard", mainRole | markdownRole | textRole, "clipboard:read-text"},
    {"workspace:calendar-draft", mainRole | calendarRole},
    {"calendar:list", mainRole | calendarRole}, {"calendar:save", mainRole | calendarRole},
    {"calendar:remove", mainRole | calendarRole}, {"dates:parse", mainRole | notesRole},
    {"notes:list", mainRole | notesRole}, {"notes:get", mainRole | notesRole},
    {"notes:create", mainRole | notesRole}, {"notes:update", mainRole | notesRole},
    {"notes:remove", mainRole | notesRole}, {"notes:delete", mainRole | notesRole, "notes:remove"},
    {"notes:toggle-pin", mainRole | notesRole}, {"notes:pick-file", mainRole | notesRole},
    {"notes:reveal-file", notesRole, "shell:show-item"},
    {"tasks:list", mainRole}, {"tasks:create", mainRole}, {"tasks:update", mainRole},
    {"tasks:rename", mainRole}, {"tasks:status", mainRole}, {"tasks:remove", mainRole},
    {"tasks:delete", mainRole, "tasks:remove"}, {"tasks:add-item", mainRole},
    {"tasks:remove-item", mainRole}, {"tasks:copy-text", mainRole},
    {"snippets:list", mainRole | panelRole}, {"snippets:save", mainRole},
    {"snippets:remove", mainRole}, {"snippets:expand", mainRole | panelRole},
    {"panel:bindings", mainRole | panelRole}, {"panel:set-binding", mainRole | panelRole},
    {"panel:binding:set", mainRole | panelRole, "panel:set-binding"}, {"panel:binding:move", mainRole | panelRole},
    {"panel:reset-bindings", mainRole | panelRole}, {"panel:actions", mainRole | panelRole},
    {"panel:state", mainRole | panelRole},
    {"apps:list", mainRole | panelRole}, {"apps:search", mainRole | panelRole},
    {"apps:icon", mainRole | panelRole}, {"apps:icons", mainRole | panelRole},
    {"apps:open", mainRole | panelRole}, {"quick:open-app", panelRole},
    {"island:state", islandRole}, {"island:get-state", islandRole, "island:state"},
    {"island:add-paths", islandRole}, {"island:add-text", islandRole},
    {"island:remove", islandRole}, {"island:remove-item", islandRole, "island:remove"},
    {"island:clear", islandRole}, {"island:undo", islandRole}, {"island:set-policy", islandRole},
    {"island:open-item", islandRole}, {"island:reveal-item", islandRole}, {"island:pick-files", islandRole},
    {"clipboard:write-text", mainRole | clipboardRole}, {"clipboard:read-text", mainRole | clipboardRole},
    {"clipboard-bar:copy-text", clipboardRole},
    {"settings:get", mainRole | panelRole | workspaceRoles}, {"settings:update", mainRole | panelRole | workspaceRoles},
    {"theme:initial", pageRoles, "theme:state"}, {"theme:state", pageRoles},
    {"material:preferences", mainRole | panelRole | workspaceRoles | notesRole | clipboardRole |
        Role(IpcRole::ClipboardPreview) | islandRole | Role(IpcRole::Editor) | textRole | Role(IpcRole::OcrWindow)},
    {"updates:state", mainRole | panelRole}, {"updates:check", mainRole | panelRole, "updates:state"},
    {"updates:download", mainRole | panelRole, "updates:state"}, {"updates:install", panelRole, "updates:state"},
    {"ocr:languages", 0}, {"ocr:recognize-item", mainRole | textRole}
};

const Policy* FindPolicy(std::string_view channel) noexcept {
    const auto result = std::ranges::find(policies, channel, &Policy::channel);
    return result == std::end(policies) ? nullptr : result;
}

using Handle = std::unique_ptr<void, decltype(&CloseHandle)>;

Handle OpenHandle(const fs::path& path, DWORD access, DWORD share, DWORD disposition, DWORD flags) {
    const HANDLE handle = CreateFileW(path.c_str(), access, share, nullptr, disposition, flags, nullptr);
    return Handle(handle == INVALID_HANDLE_VALUE ? nullptr : handle, CloseHandle);
}

bool SamePath(const fs::path& a, const fs::path& b) {
    return CompareStringOrdinal(a.c_str(), -1, b.c_str(), -1, TRUE) == CSTR_EQUAL;
}

bool Inside(const fs::path& root, const fs::path& path) {
    auto child = path.begin();
    for (const auto& component : root) {
        if (child == path.end() || !SamePath(component, *child)) return false;
        ++child;
    }
    return true;
}

bool UnsafeCharacters(std::wstring_view value) {
    return std::ranges::any_of(value, [](wchar_t ch) { return ch < 32 || ch == 127; });
}

bool LocalDrivePath(std::wstring_view value) {
    return value.size() >= 3 && ((value[0] >= L'A' && value[0] <= L'Z') ||
        (value[0] >= L'a' && value[0] <= L'z')) && value[1] == L':' &&
        (value[2] == L'\\' || value[2] == L'/');
}

fs::path AbsolutePath(std::string_view value) {
    const auto wide = Wide(value);
    if (wide.size() > 4096 || !LocalDrivePath(wide) || UnsafeCharacters(wide) ||
        wide.find_first_of(L":*?\"<>|", 2) != std::wstring::npos) Forbidden();
    return fs::path(wide).make_preferred();
}

fs::path ExistingPath(std::string_view value) {
    std::error_code error;
    const auto result = fs::canonical(AbsolutePath(value), error);
    if (error) Fail("找不到对应的本地文件或文件夹");
    if (!LocalDrivePath(result.native())) Forbidden();
    return result;
}

fs::path FinalPath(HANDLE handle) {
    std::wstring path(32768, L'\0');
    const auto size = GetFinalPathNameByHandleW(handle, path.data(), static_cast<DWORD>(path.size()), FILE_NAME_NORMALIZED);
    if (!size || size >= path.size()) Fail("无法确定文件的实际位置");
    path.resize(size);
    if (!path.starts_with(L"\\\\?\\") || !LocalDrivePath(std::wstring_view(path).substr(4))) Forbidden();
    return fs::path(path.substr(4));
}

bool MarkdownExtension(const fs::path& path) {
    const auto ext = Lower(path.extension().wstring());
    return ext == L".md" || ext == L".markdown";
}

void ValidateMarkdownComponent(const fs::path& part) {
    const auto& name = part.native();
    if (name.empty() || name == L"." || name == L".." || name.back() == L'.' || name.back() == L' ' ||
        UnsafeCharacters(name) || name.find_first_of(L":*?\"<>|") != std::wstring::npos) Forbidden();
    const auto base = Lower(name.substr(0, name.find(L'.')));
    if (base == L"con" || base == L"nul" || base == L"prn" || base == L"aux" ||
        base == L"conin$" || base == L"conout$" ||
        ((base.starts_with(L"com") || base.starts_with(L"lpt")) && base.size() == 4 &&
            std::wstring_view(L"0123456789¹²³").find(base.back()) != std::wstring_view::npos)) Forbidden();
}

// Lock the directories against replacement and open each descendant without following reparse points.
class MarkdownPath {
public:
    MarkdownPath(const fs::path& root, std::string_view raw, bool directory) {
        auto input = fs::path(Wide(raw)).make_preferred();
        if (input.native().find(L'\0') != std::wstring::npos) Forbidden();
        if (!input.root_path().empty() && !input.is_absolute()) Forbidden();
        if (input.is_absolute() && !Inside(root, input)) Forbidden();
        auto first = input.begin();
        if (input.is_absolute()) {
            for (const auto& part : root) {
                static_cast<void>(part);
                ++first;
            }
        }
        fs::path relative;
        for (; first != input.end(); ++first) {
            ValidateMarkdownComponent(*first);
            relative /= *first;
        }
        if (!directory && !MarkdownExtension(relative)) Forbidden();
        path_ = root / relative;
        current_ = root;
        lockDirectory();
        const auto parents = directory ? relative : relative.parent_path();
        for (const auto& part : parents) {
            current_ /= part;
            lockDirectory();
        }
    }

    const fs::path& path() const { return path_; }

    Handle open(DWORD access, DWORD disposition = OPEN_EXISTING) const {
        auto file = OpenHandle(path_, access | FILE_READ_ATTRIBUTES, FILE_SHARE_READ, disposition,
            FILE_FLAG_OPEN_REPARSE_POINT);
        if (!file) Fail(disposition == CREATE_NEW ? "无法新建文档，文件可能已存在" : "无法打开 Markdown 文档");
        BY_HANDLE_FILE_INFORMATION info{};
        if (!GetFileInformationByHandle(file.get(), &info)) Fail("无法读取文件信息");
        if (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) ||
            info.nNumberOfLinks != 1 || !SamePath(FinalPath(file.get()), path_)) Forbidden();
        return file;
    }

private:
    void lockDirectory() {
        auto directory = OpenHandle(current_, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE,
            OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS);
        if (!directory) Fail("找不到 Markdown 文件夹");
        BY_HANDLE_FILE_INFORMATION info{};
        if (!GetFileInformationByHandle(directory.get(), &info) || !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ||
            (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) || !SamePath(FinalPath(directory.get()), current_)) {
            Forbidden();
        }
        directories_.push_back(std::move(directory));
    }
    fs::path path_;
    fs::path current_;
    std::vector<Handle> directories_;
};

void MarkForDeletion(HANDLE file) {
    FILE_DISPOSITION_INFO remove{TRUE};
    if (!SetFileInformationByHandle(file, FileDispositionInfo, &remove, sizeof(remove))) Fail("无法删除文档");
}

std::string ReadMarkdownBytes(HANDLE file) {
    LARGE_INTEGER size{};
    if (!GetFileSizeEx(file, &size) || size.QuadPart < 0 ||
        size.QuadPart > static_cast<LONGLONG>(markdownLimit)) Fail("请选择 800 KB 以内的文档");
    std::string text(static_cast<std::size_t>(size.QuadPart), '\0');
    DWORD count = 0;
    if (!ReadFile(file, text.data(), static_cast<DWORD>(text.size()), &count, nullptr) ||
        count != text.size()) Fail("无法读取 Markdown 文档");
    return text;
}

std::string DecodeMarkdown(std::string text) {
    if (text.starts_with("\xef\xbb\xbf")) text.erase(0, 3);
    if (text.find('\0') != std::string::npos || Wide(text).size() > 200000) Fail("文档内容不受支持或超过 20 万字符");
    return text;
}

void ValidateMarkdownText(std::string_view text) {
    if (text.size() > markdownLimit || text.find('\0') != std::string_view::npos || Wide(text).size() > 200000) {
        Invalid("文档内容不受支持或超过 20 万字符");
    }
}

void WriteMarkdownBytes(HANDLE file, std::string_view text) {
    DWORD count = 0;
    if (!SetFilePointerEx(file, LARGE_INTEGER{}, nullptr, FILE_BEGIN) ||
        !WriteFile(file, text.data(), static_cast<DWORD>(text.size()), &count, nullptr) ||
        count != text.size() || !SetEndOfFile(file)) Fail("无法写入 Markdown 文档");
}

void WriteMarkdown(const MarkdownPath& path, std::string_view text, bool create) {
    ValidateMarkdownText(text);
    const auto file = path.open(GENERIC_WRITE | (create ? DELETE : GENERIC_READ), create ? CREATE_NEW : OPEN_EXISTING);
    const auto previous = create ? std::string{} : ReadMarkdownBytes(file.get());
    try {
        WriteMarkdownBytes(file.get(), text);
    } catch (...) {
        if (create) MarkForDeletion(file.get());
        else WriteMarkdownBytes(file.get(), previous);
        throw;
    }
}

Json OpenExternal(std::string_view value, bool webOnly) {
    const auto url = Wide(value);
    if (url.size() > 4096 || UnsafeCharacters(url) || url.find_first_of(L" \\\"<>") != std::wstring::npos) Forbidden();
    const auto colon = url.find(L':');
    if (colon == std::wstring::npos) Forbidden();
    const auto scheme = Lower(url.substr(0, colon));
    const auto rest = std::wstring_view(url).substr(colon + 1);
    if (scheme == L"http" || scheme == L"https") {
        if (!rest.starts_with(L"//")) Forbidden();
        const auto address = rest.substr(2);
        const auto authority = address.substr(0, address.find_first_of(L"/?#"));
        if (authority.empty() || authority.find_first_of(L"@%") != std::wstring_view::npos) Forbidden();
    } else if (scheme != L"mailto" || webOnly || rest.empty()) {
        Forbidden();
    }
    const auto result = ShellExecuteW(nullptr, L"open", url.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
    return reinterpret_cast<INT_PTR>(result) > 32 ? Ok() : Failure("无法打开链接");
}

struct ComApartment {
    const HRESULT status = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    ~ComApartment() { if (SUCCEEDED(status)) CoUninitialize(); }
};

Json OpenPath(const fs::path& path, bool reveal) {
    if (!reveal) {
        const auto result = ShellExecuteW(nullptr, L"open", path.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
        return reinterpret_cast<INT_PTR>(result) > 32 ? Ok() : Failure("无法打开本地文件");
    }
    const ComApartment apartment;
    const auto item = ILCreateFromPathW(path.c_str());
    const bool opened = item && SUCCEEDED(SHOpenFolderAndSelectItems(item, 0, nullptr, 0));
    if (item) ILFree(item);
    return opened ?
        Ok() : Failure("无法在资源管理器中定位文件");
}

Json Pick(const Json& options, bool folder) {
    const ComApartment apartment;
    if (FAILED(apartment.status) && apartment.status != RPC_E_CHANGED_MODE) Fail("无法初始化文件选择窗口");
    ComPtr<IFileOpenDialog> dialog;
    if (FAILED(CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&dialog)))) {
        Fail("无法打开文件选择窗口");
    }
    FILEOPENDIALOGOPTIONS flags{};
    if (FAILED(dialog->GetOptions(&flags)) || FAILED(dialog->SetOptions(flags | FOS_FORCEFILESYSTEM |
        FOS_PATHMUSTEXIST | (folder ? FOS_PICKFOLDERS : FOS_FILEMUSTEXIST)))) Fail("无法配置文件选择窗口");
    const auto title = Wide(Limit(options.get("title").str(), 120));
    if (!title.empty()) dialog->SetTitle(title.c_str());
    const auto status = dialog->Show(GetActiveWindow());
    if (status == HRESULT_FROM_WIN32(ERROR_CANCELLED)) return {};
    ComPtr<IShellItem> item;
    PWSTR raw = nullptr;
    if (FAILED(status) || FAILED(dialog->GetResult(&item)) || FAILED(item->GetDisplayName(SIGDN_FILESYSPATH, &raw))) {
        Fail("无法读取选择的文件路径");
    }
    const std::unique_ptr<wchar_t, decltype(&CoTaskMemFree)> path(raw, CoTaskMemFree);
    return Utf8(path.get());
}

struct Clipboard {
    Clipboard() { if (!OpenClipboard(GetActiveWindow())) Fail("剪贴板暂时无法访问"); }
    ~Clipboard() { CloseClipboard(); }
};

std::string ReadClipboard() {
    const Clipboard clipboard;
    const auto data = GetClipboardData(CF_UNICODETEXT);
    if (!data) return {};
    const auto* text = static_cast<const wchar_t*>(GlobalLock(data));
    if (!text) Fail("无法读取剪贴板文字");
    const auto count = std::min<std::size_t>(GlobalSize(data) / sizeof(wchar_t), 200000);
    auto length = static_cast<std::size_t>(std::find(text, text + count, L'\0') - text);
    if (length && text[length - 1] >= 0xd800 && text[length - 1] <= 0xdbff) --length;
    std::wstring copy(text, length);
    GlobalUnlock(data);
    return Utf8(copy);
}

void WriteClipboard(std::string_view text) {
    const auto wide = Wide(text);
    if (wide.find(L'\0') != std::wstring::npos) Invalid();
    const auto size = (wide.size() + 1) * sizeof(wchar_t);
    std::unique_ptr<void, decltype(&GlobalFree)> data(GlobalAlloc(GMEM_MOVEABLE, size), GlobalFree);
    if (!data) Fail("无法分配剪贴板内存");
    auto* output = GlobalLock(data.get());
    if (!output) Fail("无法写入剪贴板");
    std::memcpy(output, wide.c_str(), size);
    GlobalUnlock(data.get());
    // EmptyClipboard needs a real owner for SetClipboardData on windows without an active surface.
    const auto owner = GetActiveWindow();
    const auto window = owner ? nullptr : CreateWindowExW(0, L"STATIC", L"", 0,
        0, 0, 0, 0, HWND_MESSAGE, nullptr, GetModuleHandleW(nullptr), nullptr);
    const std::unique_ptr<std::remove_pointer_t<HWND>, decltype(&DestroyWindow)> temporary(window, DestroyWindow);
    if ((!owner && !window) || !OpenClipboard(owner ? owner : window)) Fail("剪贴板暂时无法访问");
    const bool written = EmptyClipboard() && SetClipboardData(CF_UNICODETEXT, data.get());
    if (written) static_cast<void>(data.release());
    CloseClipboard();
    if (!written) Fail("无法写入剪贴板");
}

using namespace std::chrono;

std::string DateKey(sys_days day) {
    const year_month_day ymd{day};
    char text[16]{};
    std::snprintf(text, sizeof(text), "%04d-%02u-%02u",
        static_cast<int>(ymd.year()), static_cast<unsigned>(ymd.month()), static_cast<unsigned>(ymd.day()));
    return text;
}

sys_days Today() {
    SYSTEMTIME local{};
    GetLocalTime(&local);
    return sys_days{year(local.wYear) / month(local.wMonth) / std::chrono::day(local.wDay)};
}

bool ValidDate(std::string_view value) {
    if (value.size() != 10 || value[4] != '-' || value[7] != '-') return false;
    auto number = [](std::string_view part) {
        int result = -1;
        const auto end = part.data() + part.size();
        const auto parsed = std::from_chars(part.data(), end, result);
        return parsed.ec == std::errc{} && parsed.ptr == end ? result : -1;
    };
    const int y = number(value.substr(0, 4));
    const int m = number(value.substr(5, 2));
    const int d = number(value.substr(8, 2));
    return y > 0 && m > 0 && d > 0 && (year(y) / month(static_cast<unsigned>(m)) /
        std::chrono::day(static_cast<unsigned>(d))).ok();
}

bool ValidTime(std::string_view time) {
    return time.size() == 5 && time[2] == ':' && time[0] >= '0' && time[0] <= '2' &&
        time[1] >= '0' && time[1] <= (time[0] == '2' ? '3' : '9') &&
        time[3] >= '0' && time[3] <= '5' && time[4] >= '0' && time[4] <= '9';
}

int DateNumber(std::wstring_view value) {
    if (value.empty()) return -1;
    int result = 0;
    if (std::ranges::all_of(value, [](wchar_t ch) { return ch >= L'0' && ch <= L'9'; })) {
        for (const auto ch : value) result = result * 10 + (ch - L'0');
        return result;
    }
    constexpr std::wstring_view digits = L"零一二三四五六七八九";
    const auto unit = [&](wchar_t ch) {
        if (ch == L'〇') return 0;
        if (ch == L'两') return 2;
        const auto index = digits.find(ch);
        return index == digits.npos ? -1 : static_cast<int>(index);
    };
    const auto ten = value.find(L'十');
    if (ten == value.npos) return value.size() == 1 ? unit(value.front()) : -1;
    if (ten > 1 || value.size() > ten + 2) return -1;
    const int tens = ten ? unit(value.front()) : 1;
    const int ones = ten + 1 < value.size() ? unit(value.back()) : 0;
    return tens < 0 || ones < 0 ? -1 : tens * 10 + ones;
}

Json ParseDate(std::string text) {
    text = Limit(text, 200000);
    const auto today = Today();
    const auto wide = Wide(text);
    auto title = wide;
    std::string date;
    std::wstring datePhrase;
    std::wstring timePhrase;
    int hour = -1;
    int minute = 0;
    bool ambiguous = false;
    static const std::wregex absolute(LR"((?:([0-9]{4})[年/-])?([0-9]{1,2})[月/-]([0-9]{1,2})(?:日|号)?)");
    static const std::wregex relative(LR"(大后天|后天|明天|今天)");
    static const std::wregex weekdays(LR"((下下|下|本|这)?(?:周|星期|礼拜)([一二三四五六日天]))");
    static const std::wregex iso(LR"(^[Tt]([0-9]{2}):([0-9]{2})(?::[0-5][0-9](?:\.[0-9]{1,9})?)?(?:[Zz]|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])?(?![0-9:.+-]))");
    std::wsmatch match;
    if (std::regex_search(wide, match, absolute)) {
        datePhrase = match.str();
        const auto m = month(static_cast<unsigned>(DateNumber(match[2].str())));
        const auto d = std::chrono::day(static_cast<unsigned>(DateNumber(match[3].str())));
        auto y = match[1].matched ? year(DateNumber(match[1].str())) : year_month_day(today).year();
        if (y < year(1) || !(y / m / d).ok()) return {};
        if (!match[1].matched && sys_days(y / m / d) < today) ++y;
        if (!(y / m / d).ok()) return {};
        date = DateKey(sys_days(y / m / d));
        const auto position = static_cast<std::size_t>(match.position());
        const auto after = position + datePhrase.size();
        if (after < wide.size() && (wide[after] == L'T' || wide[after] == L't')) {
            const auto suffix = wide.substr(after);
            if (!std::regex_search(suffix, match, iso)) return {};
            hour = DateNumber(match[1].str());
            minute = DateNumber(match[2].str());
            timePhrase = match[1].str() + L":" + match[2].str();
            title.erase(after, static_cast<std::size_t>(match.length()));
        }
        title.erase(position, datePhrase.size());
    } else if (std::regex_search(wide, match, relative)) {
        datePhrase = match.str();
        const int delta = datePhrase == L"今天" ? 0 : datePhrase == L"明天" ? 1 : datePhrase == L"后天" ? 2 : 3;
        date = DateKey(today + days(delta));
        title.erase(static_cast<std::size_t>(match.position()), datePhrase.size());
    } else if (std::regex_search(wide, match, weekdays)) {
        datePhrase = match.str();
        const auto prefix = match[1].str();
        const auto target = std::wstring_view(L"一二三四五六日天").find(match[2].str());
        int delta = static_cast<int>(std::min<std::size_t>(target, 6)) -
            ((static_cast<int>(weekday(today).c_encoding()) + 6) % 7);
        if (prefix == L"下下") delta += 14;
        else if (prefix == L"下" || (prefix.empty() && delta < 0)) delta += 7;
        date = DateKey(today + days(delta));
        title.erase(static_cast<std::size_t>(match.position()), datePhrase.size());
    }
    static const std::wregex clock(LR"((?:(上午|早上|凌晨|中午|下午|晚上|晚间)\s{0,16})?([0-9零〇一二两三四五六七八九十]{1,3})(?:[:：]([0-9]{1,2})(?![0-9])|[点时](?:([0-9零〇一二两三四五六七八九十]{1,3})分?|([半整]))?))");
    if (timePhrase.empty() && std::regex_search(title, match, clock)) {
        const auto period = match[1].str();
        hour = DateNumber(match[2].str());
        minute = match[3].matched ? DateNumber(match[3].str()) : match[4].matched ? DateNumber(match[4].str()) :
            match[5].str() == L"半" ? 30 : 0;
        if (hour < 0 || minute < 0 || (!period.empty() && hour > 12)) return {};
        if (period == L"下午" || period == L"晚上" || period == L"晚间") { if (hour < 12) hour += 12; }
        else if (period == L"中午" && hour < 11) hour += 12;
        else if ((period == L"凌晨" || period == L"上午" || period == L"早上") && hour == 12) hour = 0;
        ambiguous = period.empty() && hour > 0 && hour < 12;
        timePhrase = match.str();
        title.erase(static_cast<std::size_t>(match.position()), timePhrase.size());
    }
    if (hour > 23 || minute > 59 || (date.empty() && hour == -1)) return {};
    if (date.empty()) date = DateKey(today);
    std::string time;
    if (hour != -1) {
        char formatted[16]{};
        std::snprintf(formatted, sizeof(formatted), "%02d:%02d", hour, minute);
        time = formatted;
    }
    constexpr std::wstring_view separators = L" \t\r\n\f\v，,。:：;；-";
    const auto first = title.find_first_not_of(separators);
    const auto label = first == title.npos ? std::string("新日程") :
        Limit(Utf8(title.substr(first, title.find_last_not_of(separators) - first + 1)), 120);
    const auto matched = datePhrase.empty() ? timePhrase : timePhrase.empty() ? datePhrase : datePhrase + L' ' + timePhrase;
    return {{"title", label}, {"text", text}, {"date", date},
        {"time", time}, {"category", "work"}, {"priority", "normal"}, {"location", ""},
        {"draft", true}, {"recognized", true}, {"matched", Utf8(matched)},
        {"warning", ambiguous ? "未说明上午或下午，请核对时间。" : ""}};
}

constexpr std::string_view keyRows[] = {"1234567890-=", "QWERTYUIOP", "ASDFGHJKL", "ZXCVBNM"};
struct PanelAction {
    std::string_view id;
    std::string_view key;
    std::string_view label;
    std::string_view hint;
};
constexpr PanelAction panelActions[] = {
    {"capture", "C", "截图", "框选屏幕区域并标注"},
    {"capture-translate", "B", "截图翻译", "框选后识别并翻译"},
    {"annotate", "", "标注", "截图后在覆盖层中标注"},
    {"ocr", "O", "提取文字", "对最近一张图片离线 OCR"},
    {"pin", "P", "钉图文", "把最近的图片钉在桌面"},
    {"clipboard", "V", "剪贴板", "打开屏幕底部的剪贴板历史横栏"},
    {"text-clean", "X", "文本转换", "整理最近的文字：合并换行、去多余空格"},
    {"desktop", "", "回到桌面", "显示桌面（可在键位绑定中手动分配）"},
    {"lock", "", "锁屏", "锁定当前会话（可在键位绑定中手动分配）"},
    {"island", "K", "浮引岛", "打开或收起屏幕顶部文件中转与多模态暂存浮层"},
    {"long-capture", "G", "长截图", "框选后向上或向下滚动，回车完成并复制"},
    {"translate", "T", "翻译", "打开翻译窗口，输入文字或截图提字"},
    {"voice", "U", "语音输入", "录音转文字并粘贴到原窗口"},
    {"edit-image", "I", "改图", "打开、拖入或粘贴图片，标注后复制或另存为"},
    {"calendar", "F", "日历", "月视图与本地日程"},
    {"note", "N", "速记", "随手记一笔，可钉在桌面"},
    {"markdown", "M", "Markdown", "本地文档、实时预览与导出"},
    {"shelf", "J", "任务匣", "快速打开任务匣，临时收集与整理"},
    {"recorder", "", "轻量录屏", "美化录屏、自动缩放与导出 GIF/MP4"},
    {"lan-share", "", "扫码互传", "手机与电脑局域网互传文字、原图与文件"},
    {"stepshot", "", "步骤捕手", "点击自动截帧标注序号，一键生成图文 SOP 与步骤长图"}
};

const PanelAction* FindAction(std::string_view id) {
    const auto found = std::ranges::find(panelActions, id, &PanelAction::id);
    return found != std::end(panelActions) ? found : nullptr;
}

Json PanelActions() {
    Json::Array actions;
    for (const auto& action : panelActions) actions.push_back(
        {{"id", action.id}, {"label", action.label}, {"hint", action.hint}});
    return actions;
}

std::string PanelKey(std::string value) {
    if (value.size() == 1 && value[0] >= 'a' && value[0] <= 'z') value[0] -= 'a' - 'A';
    if (value.size() != 1 || std::ranges::none_of(keyRows, [&](auto row) { return row.find(value) != row.npos; })) {
        Invalid("未知的键位");
    }
    return value;
}

Json EffectiveBinding(const Json& custom, std::string_view key) {
    if (const auto& binding = custom.get(key); binding.isObject()) return binding;
    const auto action = std::ranges::find(panelActions, key, &PanelAction::key);
    if (action != std::end(panelActions)) return {{"type", "action"}, {"id", action->id}};
    return {{"type", "none"}};
}

Json Layout(const Json& custom) {
    Json::Array keys;
    Json::Array rows;
    for (const auto row : keyRows) {
        Json::Array keyRow;
        for (char ch : row) {
            const std::string key(1, ch);
            keyRow.emplace_back(key);
            const auto binding = EffectiveBinding(custom, key);
            const auto& type = binding.get("type").str();
            const auto* action = type == "action" ? FindAction(binding.get("id").str()) : nullptr;
            const bool userBinding = type != "action" && type != "none";
            const auto hint = type == "app" ? "打开应用" : type == "folder" ? "打开文件夹" :
                type == "url" ? "打开网页" : type == "file" ? "打开文件" : "执行组合动作";
            Json entry{{"key", key}, {"row", static_cast<std::int64_t>(rows.size())},
                {"actionId", action ? action->id : ""}, {"label", userBinding ? binding.get("name") : Json(action ? action->label : "")},
                {"hint", action ? action->hint : userBinding ? hint : ""},
                {"state", userBinding ? "custom" : action ? "bound" : "unbound"}};
            if (type == "app") entry["appPath"] = binding.get("target");
            keys.push_back(std::move(entry));
        }
        rows.emplace_back(std::move(keyRow));
    }
    return {{"count", static_cast<std::int64_t>(keys.size())}, {"rows", std::move(rows)}, {"keys", std::move(keys)}};
}

Json CleanBinding(const Json& binding) {
    const auto& type = binding.get("type").str();
    if (binding.isNull() || type == "none") return {{"type", "none"}};
    const auto& id = binding.get("id").str();
    if (type == "action" && FindAction(id)) return {{"type", type}, {"id", id}};
    auto name = Limit(Trim(binding.get("name").str()), 100);
    if (type == "recipe" && !id.empty()) return {{"type", type}, {"id", id}, {"name", name}};
    auto target = Trim(binding.get("target").str());
    if (type == "app" || type == "file" || type == "folder") {
        const auto path = ExistingPath(target);
        if (fs::is_directory(path) != (type == "folder")) Invalid("绑定目标类型不符");
        if (name.empty()) name = Utf8(path.filename().native());
        target = Utf8(path.native());
    } else if (type == "url") {
        const auto url = Lower(Wide(target));
        if ((!url.starts_with(L"http://") && !url.starts_with(L"https://")) ||
            UnsafeCharacters(url) || url.find_first_of(L" \\\"<>") != std::wstring::npos) Forbidden();
        const auto authority = url.substr(url.find(L"://") + 3);
        const auto host = authority.substr(0, authority.find_first_of(L"/?#"));
        if (host.empty() || host.find_first_of(L"@%{}") != std::wstring::npos) Forbidden();
        if (name.empty()) name = Utf8(host);
    } else {
        Invalid("绑定内容无效");
    }
    return {{"type", type}, {"target", target}, {"name", name}};
}

std::string IslandKind(const fs::path& path) {
    if (fs::is_directory(path)) return "folder";
    const auto ext = Utf8(Lower(path.extension().native()));
    if (ext.empty()) return "file";
    const auto contains = [&](std::string_view list) { return list.find(" " + ext + " ") != std::string_view::npos; };
    if (contains(" .png .jpg .jpeg .jpe .jfif .gif .webp .bmp .svg .ico .tif .tiff .avif .heic .heif ")) return "image";
    if (contains(" .zip .rar .7z .tar .gz .tgz .bz2 .tbz2 .xz .zst .lz .lzma .cab .iso .arj .jar .war .apk ")) {
        return "archive";
    }
    if (contains(" .pdf .doc .docx .docm .rtf .odt .ott .pages .xls .xlsx .xlsm .csv .tsv .ods .ots .numbers "
        ".ppt .pptx .pptm .odp .otp .key .txt .md .markdown .mdx .epub .mobi .azw3 .json .xml .yml .yaml .toml "
        ".ini .log .html .htm .mht .url ")) return "document";
    return "file";
}
} // namespace

struct WorkspaceIpcRouter::Impl {
    Impl(std::wstring userDataDir, std::wstring appRootDir, NativeStore* supplied)
        : userDir(std::move(userDataDir)), appDir(std::move(appRootDir)), store(supplied ? supplied : &ownedStore),
          ownsStore(!supplied) {}

    ~Impl() { SecureZeroMemory(key.data(), key.size()); }

    sqlite3* database() {
        if (db) return db.get();
        if (!ownsStore) store->getSettingsJson();
        const auto path = userDir / L"suira.db";
        std::error_code pathError;
        const bool databaseExists = fs::exists(path, pathError);
        if (pathError) Fail("无法检查本地数据库");
        const auto keyStatus = selectWorkspaceKey(userDir, key.data(), !databaseExists && ownsStore);
        if (keyStatus == WorkspaceKeyStatus::legacyPending) Fail("旧版数据尚未迁移，已停止创建数据库");
        if (keyStatus == WorkspaceKeyStatus::invalid) Fail("无法解锁原生数据库密钥");
        hasKey = keyStatus == WorkspaceKeyStatus::loaded || keyStatus == WorkspaceKeyStatus::created;

        if (!databaseExists) {
            if (!ownsStore || !hasKey) Fail("原生存储尚未初始化");
            fs::create_directories(userDir);
            ownedStore.open(path.wstring(), key.data(), true);
        }

        const auto utf8Path = path.u8string();
        sqlite3* raw = nullptr;
        const int status = sqlite3_open_v2(reinterpret_cast<const char*>(utf8Path.c_str()), &raw,
            SQLITE_OPEN_READWRITE, nullptr);
        decltype(db) connection(raw, sqlite3_close);
        if (status != SQLITE_OK) Fail("无法打开本地数据库");
        Exec(raw, "PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON;");
        const auto mode = readMode(raw);
        if (!mode.empty() && mode != "0" && mode != "1") Fail("无法确认数据库的加密状态");
        if (mode == "1" && !hasKey) Fail("无法解锁随序数据库");

        if (ownsStore && databaseExists) {
            ownedStore.open(path.wstring(), hasKey ? key.data() : nullptr, mode == "1" || (mode.empty() && hasKey));
        }
        {
            Statement journal(raw, "PRAGMA journal_mode=WAL");
            if (!journal.next() || journal.str(0) != "wal") Fail("无法启用数据库 WAL 模式");
        }
        db = std::move(connection);
        return db.get();
    }

    static std::string readMode(sqlite3* database) {
        const Statement query(database, "SELECT value FROM kv_meta WHERE key='encrypt_content'");
        return query.next() ? query.str(0) : "";
    }
    bool writingEncrypted() {
        const auto mode = readMode(database());
        if (mode == "1" && hasKey) return true;
        if (mode == "0") return false;
        Fail("无法确认数据库的加密状态");
    }
    std::string encode(bool encrypted, std::string_view id, std::string_view field, std::string text) const {
        if (!encrypted || text.empty()) return text;
        auto result = encryptEnvelope(key.data(), text, std::string(id) + ':' + std::string(field));
        if (result.empty()) Fail("无法加密本地记录");
        return result;
    }
    std::string decode(const Statement& row, int column, bool encrypted, std::string_view id, std::string_view field) const {
        auto data = row.str(column);
        if (!encrypted || data.empty()) return data;
        std::string plaintext;
        if (!hasKey || !decryptEnvelope(key.data(), data, std::string(id) + ':' + std::string(field), plaintext)) {
            Fail("无法解密本地记录");
        }
        return plaintext;
    }
    Json config(std::string_view name, Json fallback) {
        const Statement query(database(), "SELECT value_json FROM kv_config WHERE key=?1", {name});
        return query.next() ? Parse(query.str(0)) : std::move(fallback);
    }
    void writeConfig(std::string_view name, const Json& data) {
        Statement(database(), "INSERT INTO kv_config(key,value_json) VALUES(?1,?2) "
            "ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json", {name, data.dump()}).next();
    }

    Json notes(std::string_view channel, const Json& input);
    Json tasks(std::string_view channel, const Json& input);
    Json workspace(std::string_view operation, std::string_view type, const Json& input);
    Json snippets(std::string_view channel, const Json& input);
    Json panel(std::string_view channel, const Json& input, const Json& second);
    Json island(std::string_view channel, const Json& input);
    Json apps(std::string_view channel, const Json& input, const Json& second, IpcRole caller);
    Json settings(std::string_view channel, const Json& input, IpcRole caller);
    Json markdown(std::string_view channel, const Json& args);
    Json markdownBridge(std::string_view channel, const Json& input, const Json& second);
    Json ocr(std::string_view channel, const Json& input);
    Json route(std::string_view channel, std::string_view original, const Json& args, IpcRole caller);

    Json noteList(const std::string* id);
    Json taskList(const std::string* id, const Json& options, bool withItems);
    Json documents(std::string_view type, std::string_view findId = {});
    Json saveDocument(std::string_view type, const Json& input, const Json& externalMeta = {});
    Json diskDocuments(const fs::path& folder);
    Json configuredFolders();
    fs::path markdownRoot(std::string_view path);

    fs::path userDir;
    fs::path appDir;
    NativeStore ownedStore;
    NativeStore* store;
    bool ownsStore;
    std::unique_ptr<sqlite3, decltype(&sqlite3_close)> db{nullptr, sqlite3_close};
    std::array<std::uint8_t, 32> key{};
    bool hasKey = false;
    std::vector<AppEntry> appEntries;
    bool appIndexLoaded = false;
    bool ocrPinned = false;
    std::vector<Json> islandUndo;
    std::string lastTheme;
    std::int64_t themeRevision = 0;
    std::string openedFileId;
};

Json WorkspaceIpcRouter::Impl::noteList(const std::string* id) {
    const Statement rows(database(), R"sql(
        SELECT id,title,custom_title,text,file_path,kind,pinned,created_at,updated_at,meta_json,rich_text,encrypted
        FROM notes WHERE (?1 IS NULL OR id=?1) ORDER BY updated_at DESC,position,id
    )sql", {id ? SqlValue(std::string_view(*id)) : SqlValue(nullptr)});
    Json::Array notes;
    while (rows.next()) {
        const auto noteId = rows.str(0);
        const bool encrypted = rows.integer(11) != 0;
        const auto plain = [&](int col, std::string_view field) { return decode(rows, col, encrypted, noteId, field); };
        Json note{{"id", noteId}, {"title", plain(1, "title")}, {"text", plain(3, "text")},
            {"pinned", rows.integer(6) != 0}, {"createdAt", rows.integer(7)}, {"updatedAt", rows.integer(8)},
            {"bounds", Json{}}};
        const auto customTitle = plain(2, "customTitle");
        if (!customTitle.empty()) note["customTitle"] = customTitle;
        if (!rows.isNull(4)) note["filePath"] = plain(4, "filePath");
        if (!rows.isNull(5)) note["kind"] = rows.str(5);
        if (!rows.isNull(10)) note["richText"] = plain(10, "richText");
        const auto details = plain(9, "details");
        if (!details.empty()) {
            const auto value = Parse(details);
            note["bounds"] = value.get("bounds");
            if (!value.get("meta").isNull()) note["meta"] = value.get("meta");
        }
        if (id) return note;
        notes.push_back(std::move(note));
    }
    return id ? Json{} : Json(std::move(notes));
}

Json WorkspaceIpcRouter::Impl::notes(std::string_view channel, const Json& input) {
    const auto id = input.isString() ? input.str() : input.get("id").str();
    if (channel == "notes:list") return noteList(nullptr);
    if (channel == "notes:get") return noteList(&id);
    if (channel == "notes:pick-file") return Pick({{"title", "引用本地文件"}}, false);
    Transaction transaction(database());
    const bool create = channel == "notes:create";
    auto note = create ? Json{{"id", Id("note")}, {"createdAt", Now()}, {"pinned", false}} : noteList(&id);
    if (note.isNull()) return Failure("这条速记已不存在");
    if (channel == "notes:remove") {
        Statement(database(), "DELETE FROM notes WHERE id=?1", {id}).next();
        const auto next = noteList(nullptr).at(0);
        transaction.commit();
        return {{"ok", true}, {"nextId", next.get("id")}, {"nextNote", next}};
    }
    if (channel == "notes:toggle-pin") {
        note["pinned"] = !note.get("pinned").flag();
    } else {
        const auto previousText = note.get("text").str();
        if (input.get("text").isString() || create) {
            auto text = Limit(input.get("text").str(), 20000);
            std::erase(text, '\0');
            note["text"] = std::move(text);
        }
        if (input.get("title").isString()) {
            auto title = Limit(Trim(input.get("title").str()), 120);
            std::erase(title, '\0');
            if (title.empty()) note.erase("customTitle");
            else note["customTitle"] = std::move(title);
        }
        const auto manual = note.get("customTitle").str();
        if (create || input.get("text").isString() || input.get("title").isString()) {
            const auto firstLine = NoteTitle(note.get("text").str());
            if (!manual.empty()) note["title"] = manual;
            else if (!firstLine.empty()) note["title"] = firstLine;
            else if (create || input.get("title").isString()) note["title"] = "未命名速记";
        }
        if (input.get("richText").isString()) {
            const auto& rich = input.get("richText").str();
            if (Wide(rich).size() > 512000) return Failure("格式内容超过速记容量，请删减后保存。");
            note["richText"] = rich;
        } else if (previousText != note.get("text").str()) {
            note.erase("richText");
        }
    }
    note["updatedAt"] = Now();
    if (!note.get("bounds").isObject()) note["bounds"] = Json{};
    const auto& noteId = note.get("id").str();
    const bool encrypted = writingEncrypted();
    const auto field = [&](std::string_view name) { return encode(encrypted, noteId, name, note.get(name).str()); };
    const auto optional = [&](std::string_view name, const std::string& value) {
        return note.get(name).isNull() ? SqlValue(nullptr) : SqlValue(std::string_view(value));
    };
    const auto customTitle = field("customTitle");
    const auto richText = field("richText");
    const auto filePath = field("filePath");
    Json details{{"bounds", note.get("bounds")}};
    if (!note.get("meta").isNull()) details["meta"] = note.get("meta");
    Statement(database(), R"sql(
        INSERT INTO notes(id,title,custom_title,text,pinned,created_at,updated_at,meta_json,rich_text,
            position,encrypted,decrypt_failed,file_path,kind)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,(SELECT coalesce(min(position)-1,0) FROM notes),?10,0,?11,?12)
        ON CONFLICT(id) DO UPDATE SET title=excluded.title,custom_title=excluded.custom_title,text=excluded.text,
            pinned=excluded.pinned,updated_at=excluded.updated_at,meta_json=excluded.meta_json,
            rich_text=excluded.rich_text,encrypted=excluded.encrypted,file_path=excluded.file_path
    )sql", {noteId, field("title"), optional("customTitle", customTitle), field("text"), std::int64_t(note.get("pinned").flag()),
        note.get("createdAt").integer(), note.get("updatedAt").integer(), encode(encrypted, noteId, "details", details.dump()),
        optional("richText", richText), std::int64_t(encrypted), optional("filePath", filePath),
        optional("kind", note.get("kind").str())}).next();
    if (create) {
        Statement(database(), "DELETE FROM notes WHERE id IN (SELECT id FROM notes WHERE coalesce(pinned,0)=0 "
            "ORDER BY updated_at DESC,position,id LIMIT -1 OFFSET max(0,200-(SELECT count(*) FROM notes WHERE pinned<>0)))").next();
        const Statement retained(database(), "SELECT 1 FROM notes WHERE id=?1", {noteId});
        if (!retained.next()) return Failure("速记数量已达上限，请先整理旧速记");
    }
    transaction.commit();
    if (channel == "notes:toggle-pin") return {{"ok", true}, {"note", note}, {"windowPinned", note.get("pinned")}};
    return {{"ok", true}, {"id", noteId}, {"note", note}};
}

Json WorkspaceIpcRouter::Impl::taskList(const std::string* id, const Json& options, bool withItems) {
    const Statement rows(database(), R"sql(
        SELECT id,title,item_ids_json,recipe_id,progress,retention_policy,created_at,updated_at,archived,snapshot_json,encrypted
        FROM tasks WHERE (?1 IS NULL OR id=?1) AND (?2=1 OR coalesce(archived,0)=0)
        ORDER BY updated_at DESC,position,id
    )sql", {id ? SqlValue(std::string_view(*id)) : SqlValue(nullptr),
        std::int64_t(id || options.get("includeArchived").flag())});
    const auto query = Lower(Wide(Trim(options.get("query").str())));
    Json::Array tasks;
    while (rows.next()) {
        const auto taskId = rows.str(0);
        const bool encrypted = rows.integer(10) != 0;
        const auto title = decode(rows, 1, encrypted, taskId, "title");
        if (!query.empty() && Lower(Wide(title)).find(query) == std::wstring::npos) continue;
        Json itemIds = rows.isNull(2) ? Json(Json::Array{}) : Parse(rows.str(2));
        Json task{{"id", taskId}, {"title", title}, {"itemIds", itemIds}, {"recipeId", rows.str(3)},
            {"progress", rows.str(4)}, {"retentionPolicy", rows.str(5)}, {"createdAt", rows.integer(6)},
            {"updatedAt", rows.integer(7)}, {"archived", rows.integer(8) != 0}};
        const auto snapshot = decode(rows, 9, encrypted, taskId, "snapshot");
        if (!snapshot.empty()) task["snapshot"] = Parse(snapshot);
        if (withItems) {
            Json::Array items;
            for (const auto& itemId : itemIds.array()) {
                const auto record = store->getItemJson(itemId.str());
                if (record.empty()) continue;
                auto item = Parse(record);
                item["shelfView"] = Json{{"displayItemId", itemId}, {"title", item.get("title")},
                    {"text", item.get("text")}, {"bodyText", item.get("text")}, {"ocrChildren", Json::Array{}}};
                items.push_back(std::move(item));
            }
            task["items"] = std::move(items);
        }
        if (id) return task;
        tasks.push_back(std::move(task));
    }
    return id ? Json{} : Json(std::move(tasks));
}

Json WorkspaceIpcRouter::Impl::tasks(std::string_view channel, const Json& input) {
    if (channel == "tasks:list") return taskList(nullptr, input, true);
    const bool create = channel == "tasks:create";
    const bool itemOperation = channel == "tasks:add-item" || channel == "tasks:remove-item";
    const auto id = input.isString() ? input.str() : input.get(itemOperation ? "taskId" : "id").str();
    if (channel == "tasks:copy-text") {
        const auto task = taskList(&id, {}, true);
        std::string text;
        for (const auto& item : task.get("items").array()) {
            const auto& body = item.get("text").str();
            if (body.empty()) continue;
            if (!text.empty()) text += "\n\n";
            text += body;
        }
        if (text.empty()) return Failure("任务里没有可复制的文字");
        WriteClipboard(text);
        return {{"ok", true}, {"text", text}};
    }
    Transaction transaction(database());
    auto task = create ? Json{{"id", Id("task")}, {"title", "临时收集"}, {"itemIds", Json::Array{}},
        {"recipeId", ""}, {"progress", "idle"}, {"retentionPolicy", "keep"}, {"createdAt", Now()},
        {"archived", false}} : taskList(&id, {}, false);
    if (task.isNull()) return {{"ok", false}, {"task", Json{}}};
    if (channel == "tasks:remove") {
        Statement(database(), "DELETE FROM tasks WHERE id=?1", {id}).next();
        transaction.commit();
        return Ok();
    }
    const auto title = Limit(Trim(create && input.isString() ? input.str() : input.get("title").str()), 120);
    if (!title.empty()) task["title"] = title;
    if (channel == "tasks:status") task["progress"] = input.get("done").flag() ? "done" : "idle";
    if (channel == "tasks:update") {
        if (input.get("progress").isString()) task["progress"] = Limit(input.get("progress").str(), 40);
        if (input.get("recipeId").isString()) task["recipeId"] = Limit(input.get("recipeId").str(), 80);
        if (input.get("archived").isBool()) task["archived"] = input.get("archived");
    }
    if (itemOperation) {
        const auto& itemId = input.get("itemId").str();
        auto ids = task.get("itemIds").array();
        std::erase_if(ids, [&](const Json& item) { return item.str() == itemId; });
        if (channel == "tasks:add-item") {
            if (itemId.empty() || store->getItemJson(itemId).empty()) return {{"ok", false}, {"task", Json{}}};
            ids.emplace_back(itemId);
        }
        task["itemIds"] = std::move(ids);
    }
    task["updatedAt"] = Now();
    const auto& taskId = task.get("id").str();
    const bool encrypted = writingEncrypted();
    const auto titleField = encode(encrypted, taskId, "title", task.get("title").str());
    const auto& snapshot = task.get("snapshot");
    const auto snapshotField = encode(encrypted, taskId, "snapshot", snapshot.isNull() ? "" : snapshot.dump());
    Statement(database(), R"sql(
        INSERT INTO tasks(id,title,item_ids_json,recipe_id,progress,retention_policy,created_at,updated_at,
            archived,snapshot_json,position,encrypted)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,(SELECT coalesce(min(position)-1,0) FROM tasks),?11)
        ON CONFLICT(id) DO UPDATE SET title=excluded.title,item_ids_json=excluded.item_ids_json,recipe_id=excluded.recipe_id,
            progress=excluded.progress,archived=excluded.archived,updated_at=excluded.updated_at,
            snapshot_json=excluded.snapshot_json,encrypted=excluded.encrypted
    )sql", {taskId, titleField, task.get("itemIds").dump(), task.get("recipeId").str(), task.get("progress").str(),
        task.get("retentionPolicy").str(), task.get("createdAt").integer(), task.get("updatedAt").integer(),
        std::int64_t(task.get("archived").flag()), snapshot.isNull() ? SqlValue(nullptr) : SqlValue(snapshotField),
        std::int64_t(encrypted)}).next();
    transaction.commit();
    return {{"ok", true}, {"task", task}};
}

Json WorkspaceIpcRouter::Impl::documents(std::string_view type, std::string_view findId) {
    const Statement rows(database(), R"sql(
        SELECT id FROM items WHERE kind='text' AND (?1='' OR id=?1) AND
            (encrypted<>0 OR json_extract(CASE WHEN encrypted=0 AND json_valid(meta_json)
                THEN meta_json ELSE '{}' END,'$.workspace')=?2)
        ORDER BY updated_at DESC,position,id
    )sql", {findId, type});
    Json::Array list;
    while (rows.next()) {
        const auto serialized = store->getItemJson(rows.str(0));
        if (serialized.empty()) continue;
        auto item = Parse(serialized);
        if (item.get("meta").get("workspace").str() != type) continue;
        if (!findId.empty()) return item;
        list.push_back(std::move(item));
    }
    return findId.empty() ? Json(std::move(list)) : Json{};
}

Json WorkspaceIpcRouter::Impl::saveDocument(std::string_view type, const Json& input, const Json& externalMeta) {
    if (!input.isObject()) return Failure("缺少文档内容");
    const auto title = Limit(Trim(input.get("title").str()), 120);
    const auto& text = input.get("text").str();
    if (title.empty()) return Failure("请填写标题");
    if (Wide(text).size() > 200000) return Failure("正文不能超过 20 万字符");
    Transaction transaction(database());
    auto id = input.get("id").str();
    const bool create = id.empty();
    Json previous;
    if (create) {
        if (documents(type).array().size() >= 1000) return Failure("已达到 1000 条上限，请先整理旧内容");
        id = Id("item");
    } else {
        previous = documents(type, id);
        if (previous.isNull()) return Failure("内容不存在或类型不符");
    }
    auto meta = previous.get("meta").isObject() ? previous.get("meta") : Json{{"workspace", type}};
    if (type == "markdown" && !meta.get("externalPath").str().empty()) {
        const auto& base = input.get("baseExternalHash").str();
        if (!base.empty()) meta["externalHash"] = base;
    }
    for (const auto& [field, value] : externalMeta.object()) meta[field] = value;
    if (type == "calendar") {
        const auto& date = input.get("date").str();
        const auto& time = input.get("time").str();
        if (!ValidDate(date)) return Failure("请选择有效日期");
        if (!time.empty() && !ValidTime(time)) return Failure("时间格式应为 HH:mm");
        const auto category = input.get("category").isNull() ? meta.get("category").str() : input.get("category").str();
        const auto priority = input.get("priority").isNull() ? meta.get("priority").str() : input.get("priority").str();
        meta["date"] = date;
        meta["time"] = time;
        meta["done"] = input.get("done").flag();
        meta["category"] = category == "personal" || category == "study" ? category : "work";
        meta["priority"] = priority == "high" ? "high" : "normal";
        meta["location"] = Limit(Trim(input.get("location").str()), 200);
        for (const auto field : {"sourceSubId", "icsUid"}) {
            if (!input.get(field).str().empty()) meta[field] = Limit(Trim(input.get(field).str()), 200);
        }
    }
    const bool encrypted = writingEncrypted();
    const auto source = Json{{"type", "user"}, {"acquisitionMethod", type}, {"confidence", "certain"}};
    const auto now = Now();
    Statement(database(), R"sql(
        INSERT INTO items(id,kind,title,text,file_path,thumbnail,source_json,created_at,updated_at,parent_ids_json,
            meta_json,pinned,decrypt_failed,position,encrypted)
        VALUES(?1,'text',?2,?3,'','',?4,?5,?5,'[]',?6,1,0,(SELECT coalesce(min(position)-1,0) FROM items),?7)
        ON CONFLICT(id) DO UPDATE SET title=excluded.title,text=excluded.text,source_json=excluded.source_json,
            updated_at=excluded.updated_at,meta_json=excluded.meta_json,pinned=1,encrypted=excluded.encrypted
    )sql", {id, encode(encrypted, id, "title", title), encode(encrypted, id, "text", text),
        encode(encrypted, id, "source", source.dump()), now, encode(encrypted, id, "meta", meta.dump()),
        std::int64_t(encrypted)}).next();
    if (!encrypted) {
        Statement(database(), "DELETE FROM main.items_fts WHERE rowid=(SELECT rowid FROM items WHERE id=?1)", {id}).next();
        Statement(database(), "INSERT INTO main.items_fts(rowid,id,title,text,tags,source_app) "
            "SELECT rowid,id,title,text,coalesce((SELECT group_concat(value,' ') FROM json_each(meta_json,'$.tags') "
            "WHERE type='text'),'') ,'' FROM items WHERE id=?1", {id}).next();
    }
    auto item = previous.isObject() ? std::move(previous) : Json{
        {"id", id}, {"kind", "text"}, {"filePath", ""}, {"thumbnail", ""}, {"parentIds", Json::Array{}},
        {"createdAt", now}};
    item["title"] = title;
    item["text"] = text;
    item["source"] = source;
    item["updatedAt"] = now;
    item["meta"] = std::move(meta);
    item["pinned"] = true;
    transaction.commit();
    return {{"ok", true}, {"item", std::move(item)}};
}

Json WorkspaceIpcRouter::Impl::workspace(std::string_view operation, std::string_view type, const Json& input) {
    if (type != "markdown" && type != "calendar") Invalid("未知的工作台类型");
    if (operation == "list") return documents(type);
    if (operation == "save") return saveDocument(type, input);
    const auto id = input.isString() ? input.str() : input.get("id").str();
    Transaction transaction(database());
    if (id.empty() || documents(type, id).isNull()) return Failure("内容不存在");
    Statement(database(), "DELETE FROM main.items_fts WHERE rowid=(SELECT rowid FROM items WHERE id=?1 AND encrypted=0)", {id}).next();
    Statement(database(), "DELETE FROM items WHERE id=?1", {id}).next();
    transaction.commit();
    return Ok();
}

Json WorkspaceIpcRouter::Impl::snippets(std::string_view channel, const Json& input) {
    if (channel == "snippets:list") return config("snippets", Json::Array{});
    if (channel == "snippets:expand") {
        const auto entries = config("snippets", Json::Array{});
        const auto match = std::ranges::find_if(entries.array(), [&](const Json& item) {
            return item.get("id").str() == input.str();
        });
        if (match == entries.array().end()) return Failure("短语不存在");
        static const std::regex token(R"(\{(date|time|datetime|clipboard|uuid|cursor)\})", std::regex::icase);
        const auto& body = match->get("body").str();
        SYSTEMTIME local{};
        GetLocalTime(&local);
        char time[16]{};
        std::snprintf(time, sizeof(time), "%02u:%02u",
            static_cast<unsigned>(local.wHour), static_cast<unsigned>(local.wMinute));
        const auto date = DateKey(Today());
        std::string output;
        std::size_t start = 0;
        for (std::sregex_iterator it(body.begin(), body.end(), token), end; it != end; ++it) {
            const auto position = static_cast<std::size_t>(it->position());
            output += body.substr(start, position - start);
            const auto name = Lower(Wide((*it)[1].str()));
            if (name == L"date") output += date;
            else if (name == L"time") output += time;
            else if (name == L"datetime") output += date + ' ' + time;
            else if (name == L"clipboard") output += ReadClipboard();
            else if (name == L"uuid") {
                GUID guid{};
                wchar_t uuid[39]{};
                if (FAILED(CoCreateGuid(&guid)) || !StringFromGUID2(guid, uuid, static_cast<int>(std::size(uuid)))) {
                    Fail("无法生成 UUID");
                }
                output += Utf8(Lower(std::wstring(uuid + 1, 36)));
            }
            start = position + static_cast<std::size_t>(it->length());
        }
        output += body.substr(start);
        WriteClipboard(output);
        return {{"ok", true}, {"text", output}};
    }
    Transaction transaction(database());
    auto entries = config("snippets", Json::Array{}).array();
    Json snippet;
    auto id = input.str();
    if (channel == "snippets:save") {
        const auto trigger = Limit(Trim(input.get("trigger").str()), 40);
        const auto body = Limit(input.get("body").str(), 20000);
        if (trigger.empty() || Trim(body).empty()) return Failure("请填写触发词与正文内容");
        auto title = Limit(Trim(input.get("title").str()), 60);
        if (title.empty()) title = trigger;
        id = input.get("id").str();
        static const std::regex validId(R"(^snip-[a-zA-Z0-9_-]{1,60}$)");
        if (!std::regex_match(id, validId)) id = Id("snip");
        snippet = Json{{"id", id}, {"trigger", trigger}, {"title", title}, {"body", body}};
    }
    std::erase_if(entries, [&](const Json& item) { return item.get("id").str() == id; });
    if (!snippet.isNull()) entries.insert(entries.begin(), snippet);
    if (entries.size() > 100) entries.resize(100);
    writeConfig("snippets", entries);
    transaction.commit();
    Json result{{"ok", true}, {"snippets", std::move(entries)}};
    if (!snippet.isNull()) result["snippet"] = std::move(snippet);
    return result;
}

Json WorkspaceIpcRouter::Impl::panel(std::string_view channel, const Json& input, const Json& second) {
    if (channel == "panel:actions") return PanelActions();
    if (channel == "panel:bindings" || channel == "panel:state") {
        const auto bindings = config("panelBindings", Json::Object{});
        auto layout = Layout(bindings);
        if (channel == "panel:bindings") {
            layout["bindings"] = bindings;
        } else {
            const auto settings = Parse(store->getSettingsJson());
            layout["actions"] = PanelActions();
            layout["tools"] = Json::Array{};
            layout["globalEnabled"] = settings.get("globalShortcutsEnabled").flag();
            layout["altHoldPeek"] = !settings.get("altHoldPeek").isBool() || settings.get("altHoldPeek").flag();
            layout["conflictCount"] = std::int64_t(0);
            SYSTEMTIME local{};
            GetLocalTime(&local);
            const auto date = DateKey(Today());
            const int now = local.wHour * 60 + local.wMinute;
            std::int64_t closest = 10000;
            Json nextEvent;
            const auto events = documents("calendar");
            for (const auto& event : events.array()) {
                const auto& meta = event.get("meta");
                const auto& time = meta.get("time").str();
                if (meta.get("done").flag() || meta.get("date").str() != date) continue;
                if (!time.empty() && !ValidTime(time)) continue;
                const int remaining = time.empty() ? 9999 :
                    (time[0] - '0') * 600 + (time[1] - '0') * 60 +
                    (time[3] - '0') * 10 + (time[4] - '0') - now;
                if (remaining < -15 || remaining >= closest) continue;
                closest = remaining;
                nextEvent = Json{{"id", event.get("id")}, {"title", event.get("title")}, {"date", date}, {"time", time},
                    {"minutesUntil", closest}};
            }
            layout["nextEvent"] = std::move(nextEvent);
            layout["contextScene"] = Json{};
            layout["recentScenes"] = Json::Array{};
        }
        return layout;
    }
    Transaction transaction(database());
    auto custom = config("panelBindings", Json::Object{});
    if (channel == "panel:reset-bindings") {
        custom = Json::Object{};
    } else if (channel == "panel:binding:move") {
        const auto from = PanelKey(input.get("fromKey").str());
        const auto to = PanelKey(input.get("toKey").str());
        const auto binding = EffectiveBinding(custom, from);
        custom[from] = EffectiveBinding(custom, to);
        custom[to] = binding;
    } else {
        const auto keyName = PanelKey(input.isString() ? input.str() : input.get("key").str());
        const auto binding = CleanBinding(input.isString() ? second : input.get("binding"));
        const auto previous = EffectiveBinding(custom, keyName);
        if (binding.get("type").str() == "action" && binding.get("id").str() != previous.get("id").str()) {
            for (const auto row : keyRows) {
                for (const auto ch : row) {
                    const std::string source(1, ch);
                    const auto existing = EffectiveBinding(custom, source);
                    if (existing.get("type").str() == "action" && existing.get("id").str() == binding.get("id").str()) {
                        custom[source] = previous;
                    }
                }
            }
        }
        custom[keyName] = binding;
    }
    writeConfig("panelBindings", custom);
    transaction.commit();
    auto result = Layout(custom);
    result["ok"] = true;
    result["bindings"] = custom;
    result["message"] = "";
    return result;
}

Json WorkspaceIpcRouter::Impl::island(std::string_view channel, const Json& input) {
    const auto state = [&](const Json& shelf) {
        return Json{{"ok", true}, {"items", shelf.get("items")}, {"policy", shelf.get("policy")},
            {"expanded", false}, {"mode", "sleep"}, {"pinned", false}, {"windowVisible", false},
            {"visible", false}, {"uiRevision", "edge-shelf-20261203.1"}, {"canUndo", !islandUndo.empty()},
            {"wake", Json{{"ready", false}, {"error", ""}}}, {"maxItems", static_cast<std::int64_t>(islandLimit)}};
    };
    const auto current = [&] {
        return config("island", Json{{"items", Json::Array{}}, {"policy", "copy"}});
    };
    if (channel == "island:state") return state(current());
    if (channel == "island:open-item" || channel == "island:reveal-item") {
        const auto shelf = current();
        for (const auto& item : shelf.get("items").array()) {
            if (item.get("id").str() != input.str()) continue;
            if (item.get("kind").str() == "text") {
                if (channel == "island:reveal-item") return Failure("此条目是暂存文字");
                WriteClipboard(item.get("text").str());
                return Ok();
            }
            return OpenPath(ExistingPath(item.get("path").str()), channel == "island:reveal-item");
        }
        return Failure("暂存条目不存在");
    }
    Json picked;
    if (channel == "island:pick-files") {
        picked = Pick({{"title", "选择暂存文件"}}, false);
        if (picked.isNull()) return {{"ok", false}, {"canceled", true}};
        channel = "island:add-paths";
    }
    Transaction transaction(database());
    auto shelf = current();
    const auto previous = shelf.get("items").array();
    auto items = previous;
    std::int64_t added = 0;
    std::int64_t skipped = 0;
    bool changed = false;
    if (channel == "island:clear") {
        changed = !items.empty();
        items.clear();
    } else if (channel == "island:undo") {
        if (islandUndo.empty()) return Failure("没有可找回的暂存记录");
        items = islandUndo.back().array();
        changed = true;
    } else if (channel == "island:set-policy") {
        const auto& policy = input.str();
        if (policy != "copy" && policy != "move") Invalid("未知的暂存策略");
        changed = policy != shelf.get("policy").str();
        shelf["policy"] = policy;
    } else if (channel == "island:remove") {
        const auto& id = input.isString() ? input.str() : input.get("id").str();
        changed = std::erase_if(items, [&](const Json& item) { return item.get("id").str() == id; }) != 0;
        if (!changed) {
            auto result = state(shelf);
            result["ok"] = false;
            result["error"] = "暂存条目不存在";
            return result;
        }
    } else if (channel == "island:add-text") {
        const auto& raw = input.isString() ? input.str() : input.get("text").str();
        const auto text = Limit(raw, 200000);
        if (Trim(text).empty()) return Failure("没有可暂存的文字");
        if (std::ranges::none_of(items, [&](const Json& item) { return item.get("text").str() == text; })) {
            items.insert(items.begin(), Json{{"id", Id("island")}, {"kind", "text"}, {"text", text},
                {"name", Limit(Trim(text.substr(0, text.find_first_of("\r\n"))), 160)}, {"path", ""}, {"addedAt", Now()}});
            added = 1;
        }
        changed = added != 0;
    } else {
        const auto& source = picked.isNull() ? input : picked;
        const auto paths = source.isArray() ? source.array() : Json::Array{source};
        std::set<std::wstring> known;
        for (const auto& item : items) known.insert(Lower(Wide(item.get("path").str())));
        Json::Array incoming;
        for (std::size_t i = 0; i < std::min<std::size_t>(96, paths.size()); ++i) {
            if (!paths[i].isString()) { ++skipped; continue; }
            try {
                const auto path = ExistingPath(paths[i].str());
                if (!known.insert(Lower(path.native())).second) continue;
                incoming.push_back({{"id", Id("island")}, {"name", Limit(Utf8(path.filename().native()), 160)},
                    {"path", Utf8(path.native())}, {"kind", IslandKind(path)}, {"addedAt", Now()}});
            } catch (const IpcError&) {
                ++skipped;
            }
        }
        added = static_cast<std::int64_t>(std::min(incoming.size(), islandLimit));
        if (added) {
            items.insert(items.begin(), incoming.begin(), incoming.end());
            changed = true;
        } else if (static_cast<std::size_t>(skipped) == std::min<std::size_t>(96, paths.size())) {
            auto result = state(shelf);
            result["ok"] = false;
            result["error"] = "拖入的文件已不存在或无法读取";
            result["skipped"] = skipped;
            return result;
        }
    }
    const auto dropped = static_cast<std::int64_t>(items.size() > islandLimit ? items.size() - islandLimit : 0);
    if (items.size() > islandLimit) items.resize(islandLimit);
    if (changed) {
        shelf["items"] = std::move(items);
        writeConfig("island", shelf);
        transaction.commit();
        if (channel == "island:undo") {
            islandUndo.pop_back();
        } else if (channel != "island:set-policy") {
            if (islandUndo.size() == 10) islandUndo.erase(islandUndo.begin());
            islandUndo.emplace_back(previous);
        }
    }
    auto result = state(shelf);
    if (channel == "island:add-paths" || channel == "island:add-text") {
        result["added"] = added;
        result["dropped"] = dropped;
        result["skipped"] = skipped;
    }
    return result;
}

Json WorkspaceIpcRouter::Impl::apps(std::string_view channel, const Json& input, const Json& second, IpcRole caller) {
    if (channel == "apps:open" || channel == "quick:open-app") {
        const auto path = ExistingPath(input.isString() ? input.str() : input.get("filePath").str());
        const auto ext = Lower(path.extension().native());
        if ((ext != L".lnk" && ext != L".exe") || !fs::is_regular_file(path)) Forbidden();
        if (channel == "quick:open-app" || caller == IpcRole::Panel) {
            if (!appIndexLoaded) {
                appEntries = scanInstalledApps();
                appIndexLoaded = true;
            }
            if (std::ranges::none_of(appEntries, [&](const AppEntry& entry) { return SamePath(entry.filePath, path); })) {
                Forbidden();
            }
        }
        auto result = OpenPath(path, false);
        if (result.get("ok").flag()) {
            result["activated"] = false;
            Transaction transaction(database());
            auto usage = config("appUsage", Json::Object{});
            const auto keyName = Utf8(Lower(path.native()));
            const auto count = std::clamp<std::int64_t>(usage.get(keyName).get("count").integer(), 0, 99998);
            usage[keyName] = Json{{"count", count + 1}, {"lastUsed", Now()}};
            if (usage.object().size() > 200) {
                const auto oldest = std::ranges::min_element(usage.object(), {}, [](const auto& entry) {
                    return entry.second.get("lastUsed").integer();
                });
                usage.erase(oldest->first);
            }
            writeConfig("appUsage", usage);
            transaction.commit();
        }
        return result;
    }
    if (!appIndexLoaded || (channel == "apps:search" && second.flag())) {
        appEntries = scanInstalledApps();
        appIndexLoaded = true;
    }
    const auto icon = [&](const std::string& inputPath, int index, bool indexedOnly) {
        const auto path = ExistingPath(inputPath);
        const auto candidate = std::ranges::find_if(appEntries, [&](const AppEntry& entry) {
            return SamePath(entry.filePath, path);
        });
        if (candidate != appEntries.end()) {
            if (!candidate->iconLocation.empty()) {
                const auto result = extractIconPngBase64(candidate->iconLocation, candidate->iconIndex);
                if (!result.empty()) return result;
            }
            if (!candidate->targetPath.empty()) {
                const auto result = extractIconPngBase64(candidate->targetPath, 0);
                if (!result.empty()) return result;
            }
        }
        const auto ext = Lower(path.extension().native());
        if (indexedOnly && candidate == appEntries.end()) Forbidden();
        if ((ext != L".exe" && ext != L".lnk" && ext != L".ico" && ext != L".dll") || !fs::is_regular_file(path)) Forbidden();
        return extractIconPngBase64(path.wstring(), index);
    };
    if (channel == "apps:icon") {
        const auto& path = input.isString() ? input.str() : input.get("filePath").str();
        const auto index = input.isString() ? second.integer() : input.get("iconIndex").integer();
        if (index < INT_MIN || index > INT_MAX) Invalid();
        return icon(path, static_cast<int>(index), false);
    }
    if (channel == "apps:icons") {
        Json results = Json::Object{};
        for (std::size_t i = 0; i < std::min<std::size_t>(64, input.array().size()); ++i) {
            const auto& path = input.at(i).str();
            if (path.empty()) continue;
            try {
                const auto data = icon(path, 0, true);
                if (!data.empty()) results[path] = data;
            } catch (const IpcError&) {
                continue;
            }
        }
        return results;
    }
    const bool search = channel == "apps:search";
    const auto query = Lower(Wide(Limit(Trim(input.str()), 200)));
    const auto usage = search ? Json{} : config("appUsage", Json::Object{});
    Json::Array results;
    for (const auto& entry : appEntries) {
        if (Lower(entry.name).find(query) == std::wstring::npos &&
            Lower(entry.targetPath).find(query) == std::wstring::npos) continue;
        const auto filePath = Utf8(entry.filePath);
        Json result{{"name", Utf8(entry.name)}, {"filePath", filePath}};
        if (!search) {
            const auto& use = usage.get(Utf8(Lower(entry.filePath)));
            const auto launches = use.get("count").integer();
            result["frequent"] = launches > 0;
            result["launchCount"] = launches;
            result["lastUsed"] = use.get("lastUsed").integer();
        }
        results.push_back(std::move(result));
        if (search && results.size() >= 200) break;
    }
    if (!search) {
        std::stable_sort(results.begin(), results.end(), [](const Json& a, const Json& b) {
            const auto count = a.get("launchCount").integer();
            const auto otherCount = b.get("launchCount").integer();
            if (count != otherCount) return count > otherCount;
            return count > 0 && a.get("lastUsed").integer() > b.get("lastUsed").integer();
        });
    }
    return results;
}

namespace {
std::string Digest(std::string_view text) {
    BCRYPT_ALG_HANDLE raw = nullptr;
    if (BCryptOpenAlgorithmProvider(&raw, BCRYPT_SHA256_ALGORITHM, nullptr, 0) != 0) Fail("无法计算文件校验值");
    struct AlgorithmCloser {
        void operator()(void* handle) const { BCryptCloseAlgorithmProvider(handle, 0); }
    };
    const std::unique_ptr<void, AlgorithmCloser> algorithm(raw);
    std::array<unsigned char, 32> bytes{};
    if (BCryptHash(algorithm.get(), nullptr, 0, reinterpret_cast<PUCHAR>(const_cast<char*>(text.data())),
        static_cast<ULONG>(text.size()), bytes.data(), static_cast<ULONG>(bytes.size())) != 0) {
        Fail("无法计算文件校验值");
    }
    constexpr char hex[] = "0123456789abcdef";
    std::string digest;
    for (const auto byte : bytes) {
        digest += hex[byte >> 4];
        digest += hex[byte & 15];
    }
    return digest;
}

Json ExternalMeta(const fs::path& path, std::string_view bytes, std::string_view text) {
    return {{"externalPath", Utf8(path.native())}, {"externalHash", Digest(bytes)}, {"externalTextHash", Digest(text)}};
}

HIGHCONTRASTW Contrast() {
    HIGHCONTRASTW contrast{};
    contrast.cbSize = sizeof(contrast);
    SystemParametersInfoW(SPI_GETHIGHCONTRAST, sizeof(contrast), &contrast, 0);
    return contrast;
}

bool ReducedTransparency() {
    DWORD enabled = 1;
    DWORD bytes = sizeof(enabled);
    return RegGetValueW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
        L"EnableTransparency", RRF_RT_REG_DWORD, nullptr, &enabled, &bytes) == ERROR_SUCCESS && !enabled;
}
} // namespace

Json WorkspaceIpcRouter::Impl::configuredFolders() {
    const auto settings = Parse(store->getSettingsJson());
    Json::Array folders;
    std::set<std::wstring> known;
    for (const auto& entry : settings.get("markdownFolders").array()) {
        const auto path = Wide(entry.str());
        if (!LocalDrivePath(path) || !known.insert(Lower(path)).second) continue;
        folders.push_back(entry);
        if (folders.size() == mountedFolderLimit) break;
    }
    return folders;
}

fs::path WorkspaceIpcRouter::Impl::markdownRoot(std::string_view raw) {
    database();
    const auto settings = Parse(store->getSettingsJson());
    Json::Array roots;
    const auto& explicitRoot = settings.get("markdownRoot").str();
    if (!explicitRoot.empty()) roots.emplace_back(explicitRoot);
    const auto& folders = settings.get("markdownFolders").array();
    roots.insert(roots.end(), folders.begin(), folders.end());
    if (roots.empty()) {
        const auto local = userDir / L"markdown";
        fs::create_directories(local);
        roots.emplace_back(Utf8(fs::absolute(local).native()));
    }
    const auto path = fs::path(Wide(raw)).make_preferred();
    for (const auto& folder : roots) {
        try {
            const auto configured = AbsolutePath(folder.str()).lexically_normal();
            if (path.is_absolute() && !Inside(configured, path)) continue;
            const auto root = ExistingPath(folder.str());
            if (!SamePath(root, configured) || !fs::is_directory(root)) Forbidden();
            return root;
        } catch (const IpcError& error) {
            if (!path.is_absolute() || error.code == "IPC_FORBIDDEN") throw;
        }
    }
    Forbidden();
}

Json WorkspaceIpcRouter::Impl::markdown(std::string_view channel, const Json& args) {
    const auto& input = args.at(0);
    auto raw = input.isString() ? input.str() : input.get("path").str();
    if (channel == "markdown:list-dir" && raw.empty()) raw = input.get("dir").str();
    const auto root = markdownRoot(raw);
    const bool directory = channel == "markdown:list-dir";
    const MarkdownPath path(root, raw, directory);
    if (directory) {
        Json::Array list;
        for (const auto& entry : fs::directory_iterator(path.path())) {
            const auto flags = GetFileAttributesW(entry.path().c_str());
            if (flags == INVALID_FILE_ATTRIBUTES || flags & FILE_ATTRIBUTE_REPARSE_POINT) continue;
            const bool folder = (flags & FILE_ATTRIBUTE_DIRECTORY) != 0;
            if (!folder && !MarkdownExtension(entry.path())) continue;
            list.push_back({{"name", Utf8(entry.path().filename().native())}, {"path", Utf8(entry.path().native())},
                {"kind", folder ? "directory" : "file"}, {"isDirectory", folder}});
        }
        std::ranges::sort(list, [](const Json& a, const Json& b) {
            return a.get("name").str() < b.get("name").str();
        });
        return {{"ok", true}, {"path", Utf8(path.path().native())}, {"entries", std::move(list)}};
    }
    if (channel == "markdown:read-file") {
        const auto file = path.open(GENERIC_READ);
        const auto text = DecodeMarkdown(ReadMarkdownBytes(file.get()));
        return {{"ok", true}, {"path", Utf8(path.path().native())}, {"text", text}};
    }
    if (channel == "markdown:delete-file") {
        const auto file = path.open(DELETE);
        MarkForDeletion(file.get());
        return Ok();
    }
    if (channel == "markdown:rename-file") {
        auto target = input.isString() ? args.at(1).str() : input.get("newPath").str();
        if (target.empty()) target = input.get("newName").str();
        if (target.empty()) Invalid("请输入新文件名");
        auto destination = fs::path(Wide(target)).make_preferred();
        if (destination.parent_path().empty()) destination = path.path().parent_path() / destination;
        const MarkdownPath renamed(root, Utf8(destination.native()), false);
        auto file = path.open(DELETE);
        const auto& full = renamed.path().native();
        const auto bytes = full.size() * sizeof(wchar_t);
        const auto size = offsetof(FILE_RENAME_INFO, FileName) + bytes + sizeof(wchar_t);
        std::vector<std::uint64_t> buffer((size + sizeof(std::uint64_t) - 1) / sizeof(std::uint64_t));
        auto* info = reinterpret_cast<FILE_RENAME_INFO*>(buffer.data());
        info->FileNameLength = static_cast<DWORD>(bytes);
        std::memcpy(info->FileName, full.data(), bytes);
        if (!SetFileInformationByHandle(file.get(), FileRenameInfo, info, static_cast<DWORD>(size))) {
            Fail("无法重命名文档，新名称可能已被使用");
        }
        return {{"ok", true}, {"path", Utf8(renamed.path().native())}};
    }
    const auto& content = input.isString() ? args.at(1) : input.get("text");
    if (!content.isString() && (channel == "markdown:write-file" || !content.isNull())) Invalid("缺少文档正文");
    WriteMarkdown(path, content.str(), channel == "markdown:create-file");
    return {{"ok", true}, {"path", Utf8(path.path().native())}};
}

Json WorkspaceIpcRouter::Impl::diskDocuments(const fs::path& folder) {
    const MarkdownPath base(folder, "", true);
    Json::Array items;
    Json hashes = Json::Object{};
    std::int64_t skipped = 0;
    const auto saved = documents("markdown");
    auto walk = fs::recursive_directory_iterator(base.path(), fs::directory_options::skip_permission_denied);
    for (const fs::recursive_directory_iterator end; walk != end && items.size() < 200; ++walk) {
        const auto& path = walk->path();
        const auto flags = GetFileAttributesW(path.c_str());
        if (flags == INVALID_FILE_ATTRIBUTES || flags & FILE_ATTRIBUTE_REPARSE_POINT) {
            walk.disable_recursion_pending();
            continue;
        }
        if (flags & FILE_ATTRIBUTE_DIRECTORY) {
            const auto name = Lower(path.filename().native());
            if (walk.depth() >= 3 || name.starts_with(L".") || name == L"assets" || name == L"node_modules") {
                walk.disable_recursion_pending();
            }
            continue;
        }
        if (!MarkdownExtension(path)) continue;
        try {
            const MarkdownPath file(folder, Utf8(path.native()), false);
            const auto handle = file.open(GENERIC_READ);
            const auto bytes = ReadMarkdownBytes(handle.get());
            const auto current = DecodeMarkdown(bytes);
            const auto meta = ExternalMeta(file.path(), bytes, current);
            const auto known = std::ranges::find_if(saved.array(), [&](const Json& doc) {
                return SamePath(fs::path(Wide(doc.get("meta").get("externalPath").str())), file.path());
            });
            if (known != saved.array().end()) {
                const auto& id = known->get("id").str();
                hashes[id] = meta.get("externalHash");
                const auto& prior = known->get("meta");
                if (Digest(known->get("text").str()) != prior.get("externalTextHash").str() ||
                    meta.get("externalHash").str() == prior.get("externalHash").str()) {
                    items.push_back(*known);
                    continue;
                }
            }
            const Json input{{"id", known == saved.array().end() ? Json("") : known->get("id")},
                {"title", Utf8(file.path().stem().native())}, {"text", current}};
            const auto result = saveDocument("markdown", input, meta);
            if (!result.get("ok").flag()) { ++skipped; continue; }
            const auto& item = result.get("item");
            hashes[item.get("id").str()] = meta.get("externalHash");
            items.push_back(item);
        } catch (const IpcError&) {
            ++skipped;
        }
    }
    return {{"ok", true}, {"folder", Utf8(folder.native())}, {"opened", static_cast<std::int64_t>(items.size())},
        {"skipped", skipped}, {"items", std::move(items)}, {"diskHashes", std::move(hashes)},
        {"folders", configuredFolders()}};
}

Json WorkspaceIpcRouter::Impl::markdownBridge(std::string_view channel, const Json& input, const Json& second) {
    database();
    if (channel == "workspace:folders") return configuredFolders();
    if (channel == "workspace:opened-file") {
        const auto id = std::exchange(openedFileId, std::string{});
        return id;
    }
    if (channel == "markdown:open-file") {
        const auto raw = input.isString() ? input.str() : input.get("path").str();
        if (raw.empty()) Invalid("请选择 Markdown 文件");
        const auto absolute = AbsolutePath(raw);
        if (!MarkdownExtension(absolute)) Invalid("请选择 .md 或 .markdown 文件");
        std::error_code error;
        const auto canonical = fs::weakly_canonical(absolute, error);
        if (error || !fs::is_regular_file(canonical, error)) Fail("无法打开 Markdown 文件");
        const auto root = canonical.parent_path();
        const MarkdownPath file(root, Utf8(canonical.native()), false);
        const auto opened = file.open(GENERIC_READ);
        const auto bytes = ReadMarkdownBytes(opened.get());
        const auto text = DecodeMarkdown(bytes);
        const auto result = saveDocument("markdown",
            {{"title", Utf8(canonical.stem().native())}, {"text", text}},
            ExternalMeta(canonical, bytes, text));
        openedFileId = result.get("item").get("id").str();
        return result;
    }
    if (channel == "workspace:open-folder" || channel == "workspace:unmount-folder") {
        auto folders = configuredFolders().array();
        if (channel == "workspace:unmount-folder") {
            const auto path = fs::path(Wide(input.str())).make_preferred();
            std::erase_if(folders, [&](const Json& entry) { return SamePath(path, fs::path(Wide(entry.str()))); });
            store->updateSettingsJson(Json{{"markdownFolders", folders}}.dump());
            return {{"ok", true}, {"folders", std::move(folders)}};
        }
        if (input.get("refresh").flag()) {
            const auto& path = input.get("folder").str();
            const auto folder = fs::path(Wide(path)).make_preferred();
            if (std::ranges::none_of(folders, [&](const Json& entry) {
                return SamePath(folder, fs::path(Wide(entry.str())));
            })) Forbidden();
            return diskDocuments(markdownRoot(path));
        }
        const auto picked = Pick({{"title", "打开本地 Markdown 文件夹"}}, true);
        if (picked.isNull()) return {{"ok", false}, {"canceled", true}};
        const auto folder = ExistingPath(picked.str());
        std::erase_if(folders, [&](const Json& entry) { return SamePath(folder, fs::path(Wide(entry.str()))); });
        folders.insert(folders.begin(), Json(Utf8(folder.native())));
        if (folders.size() > mountedFolderLimit) folders.resize(mountedFolderLimit);
        store->updateSettingsJson(Json{{"markdownFolders", folders}}.dump());
        return diskDocuments(folder);
    }
    if (channel == "workspace:create-in-folder") {
        const auto& raw = input.get("folder").str();
        if (raw.empty() || !fs::path(Wide(raw)).is_absolute()) Forbidden();
        const auto root = markdownRoot(raw);
        const MarkdownPath folder(root, raw, true);
        auto title = Limit(Trim(input.get("title").str()), 120);
        if (title.empty()) title = "未命名文档";
        auto name = Wide(title);
        for (auto& ch : name) if (ch < 32 || std::wstring_view(L"\\/:*?\"<>|").find(ch) != std::wstring_view::npos) ch = L'_';
        while (!name.empty() && (name.back() == L'.' || name.back() == L' ')) name.pop_back();
        if (name.empty()) name = L"未命名文档";
        const auto text = "# " + title + "\n\n";
        for (int suffix = 1; suffix <= 100; ++suffix) {
            const auto stem = suffix == 1 ? name : name + L" " + std::to_wstring(suffix);
            const auto target = folder.path() / (stem + L".md");
            if (GetFileAttributesW(target.c_str()) != INVALID_FILE_ATTRIBUTES) continue;
            const MarkdownPath file(root, Utf8(target.native()), false);
            const auto opened = file.open(GENERIC_WRITE | DELETE, CREATE_NEW);
            Json result;
            try {
                WriteMarkdownBytes(opened.get(), text);
                result = saveDocument("markdown", {{"title", title}, {"text", text}}, ExternalMeta(file.path(), text, text));
            } catch (...) {
                MarkForDeletion(opened.get());
                throw;
            }
            if (result.get("ok").flag()) result["filePath"] = Utf8(file.path().native());
            else MarkForDeletion(opened.get());
            return result;
        }
        return Failure("该目录下同名文件过多，请更换标题");
    }
    if (channel == "workspace:recent") {
        const auto& action = input.str();
        if (action != "clear" && action != "open") return Failure("无效操作");
        Transaction transaction(database());
        const auto records = documents("markdown", action == "open" ? second.str() : "");
        const auto now = Now();
        const bool encrypted = writingEncrypted();
        const auto update = [&](const Json& item) {
            auto meta = item.get("meta");
            meta["recentHidden"] = action == "clear";
            if (action == "open") meta["openedAt"] = now;
            const auto& id = item.get("id").str();
            Statement(database(), "UPDATE items SET meta_json=?1 WHERE id=?2",
                {encode(encrypted, id, "meta", meta.dump()), id}).next();
        };
        if (action == "open") {
            if (records.isObject()) update(records);
        } else {
            for (const auto& item : records.array()) update(item);
        }
        transaction.commit();
        return {{"ok", true}, {"openedAt", now}};
    }
    if (input.str().empty()) return Failure("文档不存在");
    const auto item = documents("markdown", input.str());
    const auto& external = item.get("meta");
    const auto& raw = external.get("externalPath").str();
    if (raw.empty()) return Failure("文档没有关联本地文件");
    const MarkdownPath file(markdownRoot(raw), raw, false);
    const auto opened = file.open(GENERIC_READ | GENERIC_WRITE);
    const auto bytes = ReadMarkdownBytes(opened.get());
    if (Digest(bytes) != external.get("externalHash").str()) return Failure("磁盘文件已被外部修改，请先刷新并核对");
    const auto& text = item.get("text").str();
    ValidateMarkdownText(text);
    Json result;
    try {
        WriteMarkdownBytes(opened.get(), text);
        result = saveDocument("markdown", item, ExternalMeta(file.path(), text, text));
    } catch (...) {
        WriteMarkdownBytes(opened.get(), bytes);
        throw;
    }
    if (!result.get("ok").flag()) WriteMarkdownBytes(opened.get(), bytes);
    return result;
}

Json WorkspaceIpcRouter::Impl::settings(std::string_view channel, const Json& input, IpcRole caller) {
    if (channel == "material:preferences") return {{"nativeGlass", false}, {"nativeBlur", false}, {"frameReady", false},
        {"reducedTransparency", ReducedTransparency()}, {"highContrast", (Contrast().dwFlags & HCF_HIGHCONTRASTON) != 0}};
    database();
    if (channel == "settings:update") {
        if (!input.isObject()) Invalid("缺少设置更新内容");
        for (const auto& entry : input.object()) {
            const auto& field = entry.first;
            if (caller != IpcRole::Host && (field == "markdownRoot" || field == "markdownFolders")) Forbidden();
            if (field == "translateApiKeyEnc" || field == "voiceApiKeyEnc" || field == "launchAtLoginTx") Forbidden();
            if (caller == IpcRole::Main || caller == IpcRole::Host) continue;
            if (field == "theme" || field == "themeChosen") continue;
            if (caller == IpcRole::Panel && (field == "panelCompact" || field == "panelMaterial" || field == "panelGuideSeen")) continue;
            Forbidden();
        }
        if (input.object().contains("theme")) {
            const auto& theme = input.get("theme").str();
            if (theme != "light" && theme != "dark" && theme != "system") return Failure("请选择有效的外观模式");
        }
        auto patch = input;
        for (const auto field : {"translateApiKey", "voiceApiKey"}) {
            if (!input.object().contains(field)) continue;
            const auto& secret = input.get(field);
            patch.erase(field);
            const auto encryptedField = std::string(field) + "Enc";
            if (secret.isNull()) {
                patch[encryptedField] = Json{};
            } else if (!secret.isString()) {
                return Failure("密钥格式无效");
            } else if (!Trim(secret.str()).empty()) {
                if (!hasKey) return Failure("当前无法安全保存密钥");
                const auto envelope = encryptEnvelope(key.data(), Trim(secret.str()), "settings:" + std::string(field));
                if (envelope.empty()) return Failure("当前无法安全保存密钥");
                patch[encryptedField] = Parse(envelope);
            }
        }
        if (!patch.object().empty()) store->updateSettingsJson(patch.dump());
    }
    auto settings = Parse(R"json({
        "theme":"light","themePreset":"mist","themeChosen":false,"accentSource":"preset",
        "panelMaterial":"liquid","panelCompact":false,"panelGuideSeen":false,"panelRecent":true,
        "panelPresentation":"window","altHoldPeek":true,"globalShortcutsEnabled":false,
        "recordClipboard":true,"pauseSensitive":true,"pasteAfterCopy":false,"retentionDays":30,"maxItems":2000,
        "ocrLangs":"chi_sim+eng","selectionEnabled":false,"selectionExcludedApps":[],"currencyEnabled":false,
        "snippetExpanderEnabled":false,"launchAtLogin":false,"launchAtLoginSilent":true,"markdownFolders":[],
        "translateProvider":"none","translateSource":"auto","translateTarget":"zh","translateBaseUrl":"",
        "translateModel":"","translateRegion":"","voiceProvider":"deepseek","voiceBaseUrl":"","voiceModel":""
    })json");
    const auto stored = Parse(store->getSettingsJson());
    for (const auto& [name, value] : stored.object()) settings[name] = value;
    if (channel == "theme:state") {
        const auto& theme = settings.get("theme").str();
        DWORD light = 1;
        DWORD bytes = sizeof(light);
        RegGetValueW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
            L"AppsUseLightTheme", RRF_RT_REG_DWORD, nullptr, &light, &bytes);
        const bool dark = theme == "dark" || (theme == "system" && light == 0);
        const auto& preset = settings.get("themePreset").str();
        const auto& material = settings.get("panelMaterial").str();
        const bool highContrast = (Contrast().dwFlags & HCF_HIGHCONTRASTON) != 0;
        Json result{{"mode", theme.empty() ? "light" : theme}, {"dark", dark}, {"forcedSolid", highContrast || ReducedTransparency()},
            {"material", material.empty() ? "liquid" : material}, {"preset", preset.empty() ? "mist" : preset},
            {"accentSource", settings.get("accentSource")}, {"wallpaperAvailable", false},
            {"accentAvailable", settings.get("accentSource").str() == "preset"}, {"palette", Json{}},
            {"wallpaperPalette", Json{}}, {"dominant", Json{}}};
        const auto serialized = result.dump();
        if (lastTheme != serialized) {
            lastTheme = serialized;
            ++themeRevision;
        }
        result["revision"] = themeRevision;
        return result;
    }
    const bool translateKey = !settings.get("translateApiKeyEnc").isNull();
    const bool voiceKey = !settings.get("voiceApiKeyEnc").isNull();
    for (const auto field : {"translateApiKey", "voiceApiKey", "translateApiKeyEnc", "voiceApiKeyEnc", "launchAtLoginTx"}) {
        settings.erase(field);
    }
    settings["translateApiKeySet"] = translateKey;
    settings["voiceApiKeySet"] = voiceKey;
    return channel == "settings:update" ? Json{{"ok", true}, {"settings", std::move(settings)}} : settings;
}

Json WorkspaceIpcRouter::Impl::ocr(std::string_view channel, const Json& input) {
    auto module = GetModuleHandleW(L"suira_winocr.dll");
    bool loaded = false;
    if (!module) {
        constexpr DWORD search = LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32;
        const auto path = fs::absolute(appDir / L"suira_winocr.dll");
        module = LoadLibraryExW(path.c_str(), nullptr, search);
        if (!module) module = LoadLibraryExW((appDir / L"native/bin/win32-x64/suira_winocr.dll").c_str(), nullptr, search);
        loaded = module != nullptr;
    }
    const std::unique_ptr<std::remove_pointer_t<HMODULE>, decltype(&FreeLibrary)> owner(loaded ? module : nullptr, FreeLibrary);
    if (!module) return channel == "ocr:languages" ? Json(Json::Array{}) : Failure("本地文字识别尚未就绪");
    const auto list = GetProcAddress(module, "suira_winocr_list_languages");
    HMODULE pinned = nullptr;
    // The DLL's MTA worker remains active until the process exits.
    if (!list || (!ocrPinned && !GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_PIN,
        std::bit_cast<LPCWSTR>(list), &pinned))) Fail("无法初始化 Windows 文字识别");
    ocrPinned = true;
    if (channel == "ocr:languages") {
        using Languages = int (*)(char*, int) noexcept;
        const auto native = std::bit_cast<Languages>(list);
        const int length = native(nullptr, 0);
        if (length <= 0 || length > 16384) return Json::Array{};
        std::string json(static_cast<std::size_t>(length) + 1, '\0');
        if (native(json.data(), length + 1) != length) return Json::Array{};
        json.resize(static_cast<std::size_t>(length));
        return Parse(json);
    }
    database();
    const auto raw = store->getItemJson(input.str());
    if (raw.empty()) return Failure("找不到对应的图片");
    const auto item = Parse(raw);
    if (item.get("kind").str() != "image" || item.get("filePath").str().empty()) return Failure("找不到对应的原图文件");
    const auto path = ExistingPath(item.get("filePath").str());
    std::error_code sizeError;
    const auto size = fs::file_size(path, sizeError);
    if (sizeError || size == 0 || size > 24 * 1024 * 1024) return Failure("图片无法读取或体积超出上限");
    std::ifstream stream(path, std::ios::binary);
    std::vector<std::uint8_t> image(static_cast<std::size_t>(size));
    if (!stream.read(reinterpret_cast<char*>(image.data()), static_cast<std::streamsize>(image.size()))) {
        return Failure("无法读取原图文件");
    }
    using Recognize = int (*)(const std::uint8_t*, std::uint32_t, const char*, char**, std::uint32_t*) noexcept;
    using Free = void (*)(void*) noexcept;
    const auto recognize = std::bit_cast<Recognize>(GetProcAddress(module, "suira_winocr_recognize_png"));
    const auto release = std::bit_cast<Free>(GetProcAddress(module, "suira_winocr_free"));
    if (!recognize || !release) return Failure("本地文字识别尚未就绪");
    char* data = nullptr;
    std::uint32_t length = 0;
    const auto status = recognize(image.data(), static_cast<std::uint32_t>(image.size()), "", &data, &length);
    const std::unique_ptr<char, Free> buffer(data, release);
    if (!data || !length) return Failure("识别失败");
    const auto recognized = Parse(std::string_view(data, length));
    if (status != 0) return recognized;
    const auto& text = recognized.get("text").str();
    if (Trim(text).empty()) return Failure("没有识别到文字");
    const auto source = Json{{"type", "ocr"}, {"acquisitionMethod", "offline-ocr"}, {"confidence", "certain"}};
    const auto output = Parse(store->addTextItem("截图文字", text, "text", source.dump()));
    return {{"ok", true}, {"message", "识别完成"}, {"item", item}, {"output", output}};
}

Json WorkspaceIpcRouter::Impl::route(std::string_view channel, std::string_view original, const Json& args, IpcRole caller) {
    const auto& first = args.at(0);
    const auto& second = args.at(1);
    if (channel.starts_with("notes:")) return notes(channel, first);
    if (channel.starts_with("tasks:")) return tasks(channel, first);
    if (channel.starts_with("snippets:")) return snippets(channel, first);
    if (channel.starts_with("panel:")) return panel(channel, first, second);
    if (channel.starts_with("apps:") || channel == "quick:open-app") return apps(channel, first, second, caller);
    if (channel.starts_with("island:")) return island(channel, first);
    if (channel == "markdown:open-file") return markdownBridge(channel, first, second);
    if (channel.starts_with("markdown:")) return markdown(channel, args);
    if (channel.starts_with("calendar:")) return workspace(channel.substr(9), "calendar", first);
    if (channel.starts_with("ocr:")) return ocr(channel, first);
    if (channel == "dates:parse") return ParseDate(first.str());
    if (channel == "workspace:calendar-draft") return Json::Array{};
    if (channel == "settings:get" || channel == "settings:update" || channel == "theme:state" ||
        channel == "material:preferences") return settings(channel, first, caller);
    if (channel == "updates:state") return {{"phase", "unsupported"}, {"current", ReadPackageVersion(appDir.wstring())},
        {"version", ""}, {"percent", std::int64_t(0)}, {"calendarPending", false},
        {"message", "此版本请使用安装包更新"}};
    if (channel == "clipboard:read-text") {
        auto text = ReadClipboard();
        return original == "workspace:clipboard" ? Json{{"ok", true}, {"text", std::move(text)}} : Json(std::move(text));
    }
    if (channel == "clipboard:write-text" || channel == "clipboard-bar:copy-text") {
        const auto& input = channel == "clipboard-bar:copy-text" ? first.get("text") : first;
        if (!input.isString()) Invalid("缺少要复制的文字");
        const auto text = Limit(input.str(), 200000);
        if (channel == "clipboard-bar:copy-text" && text.empty()) return Failure("没有可复制的文字");
        WriteClipboard(text);
        if (channel == "clipboard-bar:copy-text") return {{"ok", true}, {"copied", true}};
        return Ok();
    }
    if (channel == "dialog:pick-file" || channel == "dialog:pick-folder") {
        const auto path = Pick(first, channel == "dialog:pick-folder");
        if (path.isNull()) return {{"ok", false}, {"canceled", true}, {"path", Json{}}};
        return {{"ok", true}, {"canceled", false}, {"path", path}};
    }
    if (channel == "shell:open-external" || channel == "workspace:open-link") {
        if (channel == "workspace:open-link" && first.str().starts_with("suira-image://")) {
            database();
            const auto id = std::string_view(first.str()).substr("suira-image://"sv.size());
            if (id.empty() || id.find_first_not_of("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_") != id.npos) {
                Forbidden();
            }
            const auto raw = store->getItemJson(id);
            if (raw.empty()) return Failure("截图已被清理");
            const auto item = Parse(raw);
            if (item.get("kind").str() != "image") Forbidden();
            return OpenPath(ExistingPath(item.get("filePath").str()), false);
        }
        return OpenExternal(first.str(), channel == "workspace:open-link");
    }
    if (channel == "shell:open-path" || channel == "shell:show-item") {
        const auto path = ExistingPath(first.isString() ? first.str() : first.get("path").str());
        if (original == "notes:reveal-file" && !fs::is_regular_file(path)) Forbidden();
        return OpenPath(path, channel == "shell:show-item");
    }
    if (channel == "workspace:list" || channel == "workspace:save" || channel == "workspace:remove") {
        const auto& type = first.str();
        if ((caller == IpcRole::Calendar && type != "calendar") ||
            ((caller == IpcRole::Markdown || caller == IpcRole::Notes) && type != "markdown")) Forbidden();
        return workspace(channel.substr(10), type, second);
    }
    return markdownBridge(channel, first, second);
}

WorkspaceIpcRouter::WorkspaceIpcRouter(std::wstring userDataDir, std::wstring appRootDir)
    : impl_(std::make_unique<Impl>(std::move(userDataDir), std::move(appRootDir), nullptr)) {}

WorkspaceIpcRouter::WorkspaceIpcRouter(std::wstring userDataDir, std::wstring appRootDir, NativeStore& store)
    : impl_(std::make_unique<Impl>(std::move(userDataDir), std::move(appRootDir), &store)) {}

WorkspaceIpcRouter::~WorkspaceIpcRouter() = default;

bool WorkspaceIpcRouter::handles(std::string_view channel) const noexcept {
    return FindPolicy(channel) != nullptr;
}

RpcResult WorkspaceIpcRouter::dispatch(std::string_view channel, std::string_view argsJson, IpcRole caller) {
    const auto* policy = FindPolicy(channel);
    if (!policy) return RpcResult::Error("IPC_UNKNOWN_CHANNEL", "无法识别该操作");
    if (caller != IpcRole::Host && (static_cast<unsigned>(caller) > static_cast<unsigned>(IpcRole::Export) ||
        (policy->roles & Role(caller)) == 0)) return RpcResult::Error("IPC_FORBIDDEN", "此窗口不能执行该操作");
    try {
        if (argsJson.size() > requestLimit) Invalid("请求超出大小上限");
        const auto args = Parse(argsJson);
        if (!args.isArray()) Invalid();
        return RpcResult::Success(impl_->route(policy->target.empty() ? channel : policy->target, channel, args, caller).dump());
    } catch (const IpcError& error) {
        return RpcResult::Error(error.code, error.message);
    } catch (const std::invalid_argument& error) {
        OutputDebugStringA(error.what());
        return RpcResult::Error("IPC_INVALID_REQUEST", "无法应用该操作的参数");
    } catch (const std::exception& error) {
        OutputDebugStringA(error.what());
        return RpcResult::Error("IPC_OPERATION_FAILED", "操作失败，请检查本地文件和数据后重试");
    }
}
} // namespace suira
