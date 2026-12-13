#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include "suira_store.h"
#include <windows.h>
#include <bcrypt.h>
#include <wincrypt.h>
#include <winsqlite/winsqlite3.h>

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <limits>
#include <memory>
#include <stdexcept>
#include <system_error>
#include <utility>
#include <vector>

#pragma comment(lib, "winsqlite3.lib")
#pragma comment(lib, "bcrypt.lib")
#pragma comment(lib, "crypt32.lib")

namespace suira {
namespace {

std::filesystem::path pathFromUtf8(std::string_view value) {
    const auto* data = reinterpret_cast<const char8_t*>(value.data());
    return std::filesystem::path(std::u8string(data, value.size()));
}

class Statement {
public:
    Statement(sqlite3* db, const char* sql) : db_(db) {
        check(sqlite3_prepare_v2(db_, sql, -1, &stmt_, nullptr));
    }
    ~Statement() { sqlite3_finalize(stmt_); }
    Statement(const Statement&) = delete;
    Statement& operator=(const Statement&) = delete;

    void bind(int index, std::string_view value) {
        if (value.size() > INT_MAX) throw std::length_error("SQLite text is too long");
        check(sqlite3_bind_text(stmt_, index, value.empty() ? "" : value.data(),
            static_cast<int>(value.size()), SQLITE_TRANSIENT));
    }
    void bind(int index, std::int64_t value) { check(sqlite3_bind_int64(stmt_, index, value)); }

    bool next() {
        const int rc = sqlite3_step(stmt_);
        if (rc == SQLITE_ROW) return true;
        if (rc == SQLITE_DONE) return false;
        check(rc);
        return false;
    }
    void run() {
        if (next()) throw std::logic_error("Unexpected SQLite result row");
    }
    void reset() { check(sqlite3_reset(stmt_)); }

    bool isNull(int index) const { return sqlite3_column_type(stmt_, index) == SQLITE_NULL; }
    std::int64_t integer(int index) const { return sqlite3_column_int64(stmt_, index); }
    std::string string(int index) const {
        const auto* bytes = reinterpret_cast<const char*>(sqlite3_column_text(stmt_, index));
        if (!bytes) {
            if (isNull(index)) return {};
            throw std::runtime_error(sqlite3_errmsg(db_));
        }
        return std::string(bytes, static_cast<std::size_t>(sqlite3_column_bytes(stmt_, index)));
    }

private:
    void check(int result) const {
        if (result != SQLITE_OK) throw std::runtime_error(sqlite3_errmsg(db_));
    }
    sqlite3* db_;
    sqlite3_stmt* stmt_ = nullptr;
};

void execute(sqlite3* db, const char* sql) {
    if (sqlite3_exec(db, sql, nullptr, nullptr, nullptr) != SQLITE_OK) {
        throw std::runtime_error(sqlite3_errmsg(db));
    }
}

class Transaction {
public:
    explicit Transaction(sqlite3* db) : db_(db) { execute(db_, "BEGIN IMMEDIATE"); }
    ~Transaction() {
        if (!committed_) sqlite3_exec(db_, "ROLLBACK", nullptr, nullptr, nullptr);
    }
    void commit() {
        execute(db_, "COMMIT");
        committed_ = true;
    }
    Transaction(const Transaction&) = delete;
    Transaction& operator=(const Transaction&) = delete;

private:
    sqlite3* db_;
    bool committed_ = false;
};

using DbPtr = std::unique_ptr<sqlite3, decltype(&sqlite3_close)>;

DbPtr openDatabase(const char* path) {
    sqlite3* raw = nullptr;
    const int rc = sqlite3_open_v2(path, &raw, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, nullptr);
    DbPtr db(raw, sqlite3_close);
    if (rc != SQLITE_OK) throw std::runtime_error(raw ? sqlite3_errmsg(raw) : "Cannot open SQLite database");
    return db;
}

DWORD winSize(std::size_t size) {
    if (size > MAXDWORD) throw std::length_error("Windows API input is too long");
    return static_cast<DWORD>(size);
}

bool randomBytes(std::uint8_t* output, DWORD length) {
    return BCRYPT_SUCCESS(BCryptGenRandom(nullptr, output, length, BCRYPT_USE_SYSTEM_PREFERRED_RNG));
}

std::string base64(const std::uint8_t* bytes, std::size_t length) {
    if (length == 0) return {};
    constexpr DWORD flags = CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF;
    DWORD size = 0;
    if (!CryptBinaryToStringA(bytes, winSize(length), flags, nullptr, &size)) {
        throw std::runtime_error("Cannot size base64 output");
    }
    std::string encoded(size, '\0');
    if (!CryptBinaryToStringA(bytes, winSize(length), flags, encoded.data(), &size)) {
        throw std::runtime_error("Cannot encode base64");
    }
    encoded.resize(size);
    return encoded;
}

bool unbase64(std::string_view encoded, std::vector<std::uint8_t>& bytes) {
    bytes.clear();
    if (encoded.empty()) return true;
    constexpr DWORD flags = CRYPT_STRING_BASE64 | CRYPT_STRING_STRICT;
    DWORD size = 0;
    if (!CryptStringToBinaryA(encoded.data(), winSize(encoded.size()), flags, nullptr, &size, nullptr, nullptr)) {
        return false;
    }
    bytes.resize(size);
    if (!CryptStringToBinaryA(encoded.data(), winSize(encoded.size()), flags, bytes.data(), &size, nullptr, nullptr)) {
        return false;
    }
    bytes.resize(size);
    return true;
}

using LocalPtr = std::unique_ptr<void, decltype(&LocalFree)>;

class AesGcm {
public:
    explicit AesGcm(const std::uint8_t* key32) {
        if (!key32) return;
        if (!BCRYPT_SUCCESS(BCryptOpenAlgorithmProvider(&algorithm_, BCRYPT_AES_ALGORITHM, nullptr, 0))) return;
        auto* mode = reinterpret_cast<PUCHAR>(const_cast<wchar_t*>(BCRYPT_CHAIN_MODE_GCM));
        if (!BCRYPT_SUCCESS(BCryptSetProperty(algorithm_, BCRYPT_CHAINING_MODE, mode, sizeof(BCRYPT_CHAIN_MODE_GCM), 0))) return;
        ready_ = BCRYPT_SUCCESS(BCryptGenerateSymmetricKey(
            algorithm_, &key_, nullptr, 0, const_cast<PUCHAR>(key32), 32, 0));
    }
    ~AesGcm() {
        if (key_) BCryptDestroyKey(key_);
        if (algorithm_) BCryptCloseAlgorithmProvider(algorithm_, 0);
    }
    AesGcm(const AesGcm&) = delete;
    AesGcm& operator=(const AesGcm&) = delete;

    bool crypt(bool encrypt, std::string_view input, std::string_view aad,
        std::uint8_t* iv, std::uint8_t* tag, std::string& output) const {
        if (!ready_) return false;
        BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO info;
        BCRYPT_INIT_AUTH_MODE_INFO(info);
        info.pbNonce = iv;
        info.cbNonce = 12;
        info.pbTag = tag;
        info.cbTag = 16;
        info.pbAuthData = aad.empty() ? nullptr : reinterpret_cast<PUCHAR>(const_cast<char*>(aad.data()));
        info.cbAuthData = winSize(aad.size());
        output.resize(input.size());
        ULONG written = 0;
        UCHAR empty = 0;
        auto* in = input.empty() ? &empty : reinterpret_cast<PUCHAR>(const_cast<char*>(input.data()));
        auto* out = output.empty() ? &empty : reinterpret_cast<PUCHAR>(output.data());
        const auto cipher = encrypt ? BCryptEncrypt : BCryptDecrypt;
        const auto status = cipher(key_, in, winSize(input.size()), &info, nullptr, 0,
            out, winSize(output.size()), &written, 0);
        if (BCRYPT_SUCCESS(status) && written == output.size()) return true;
        SecureZeroMemory(output.data(), output.size());
        output.clear();
        return false;
    }

private:
    BCRYPT_ALG_HANDLE algorithm_ = nullptr;
    BCRYPT_KEY_HANDLE key_ = nullptr;
    bool ready_ = false;
};

std::string encodeEnvelope(const AesGcm& cipher, std::string_view plain, std::string_view aad) {
    std::array<std::uint8_t, 12> iv{};
    std::array<std::uint8_t, 16> tag{};
    std::string data;
    if (!randomBytes(iv.data(), static_cast<DWORD>(iv.size())) ||
        !cipher.crypt(true, plain, aad, iv.data(), tag.data(), data)) {
        throw std::runtime_error("AES-256-GCM encryption failed");
    }
    return "{\"__enc\":1,\"iv\":\"" + base64(iv.data(), iv.size()) +
        "\",\"data\":\"" + base64(reinterpret_cast<const std::uint8_t*>(data.data()), data.size()) +
        "\",\"tag\":\"" + base64(tag.data(), tag.size()) + "\"}";
}

constexpr char kEnvelopeSql[] = R"sql(
    SELECT json_extract(?1, '$.iv'), json_extract(?1, '$.tag'), json_extract(?1, '$.data')
    WHERE CASE WHEN json_valid(?1) THEN
        json_type(?1, '$.__enc') IN ('integer', 'real') AND json_extract(?1, '$.__enc') = 1
        AND json_type(?1, '$.iv') = 'text' AND json_type(?1, '$.tag') = 'text'
        AND json_type(?1, '$.data') = 'text' ELSE 0 END
)sql";

bool decodeEnvelope(const AesGcm& cipher, Statement& fields, std::string_view envelope,
    std::string_view aad, std::string& plain) {
    fields.reset();
    fields.bind(1, envelope);
    if (!fields.next()) return false;
    const auto iv64 = fields.string(0);
    const auto tag64 = fields.string(1);
    const auto data64 = fields.string(2);
    std::vector<std::uint8_t> iv, tag, data;
    if (!unbase64(iv64, iv) || iv.size() != 12 || !unbase64(tag64, tag) || tag.size() != 16 ||
        !unbase64(data64, data)) return false;
    const std::string_view bytes = data.empty() ? std::string_view{} :
        std::string_view(reinterpret_cast<const char*>(data.data()), data.size());
    return cipher.crypt(false, bytes, aad, iv.data(), tag.data(), plain);
}

class FileHandle {
public:
    explicit FileHandle(HANDLE handle) : handle_(handle) {}
    ~FileHandle() { if (valid()) CloseHandle(handle_); }
    FileHandle(const FileHandle&) = delete;
    FileHandle& operator=(const FileHandle&) = delete;
    bool valid() const { return handle_ != INVALID_HANDLE_VALUE; }
    HANDLE get() const { return handle_; }

private:
    HANDLE handle_;
};

enum class KeyFile { missing, loaded, invalid };

KeyFile readKeyFile(const std::wstring& path, std::uint8_t* key) {
    const FileHandle file(CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr));
    if (!file.valid()) {
        const DWORD error = GetLastError();
        return (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) ? KeyFile::missing : KeyFile::invalid;
    }
    LARGE_INTEGER size{};
    if (!GetFileSizeEx(file.get(), &size) || size.QuadPart <= 0 || size.QuadPart > 65536) return KeyFile::invalid;
    std::string stored(static_cast<std::size_t>(size.QuadPart), '\0');
    DWORD read = 0;
    if (!ReadFile(file.get(), stored.data(), winSize(stored.size()), &read, nullptr) || read != stored.size()) {
        return KeyFile::invalid;
    }
    const auto first = stored.find_first_not_of(" \t\r\n\v\f");
    if (first == std::string::npos) return KeyFile::invalid;
    const auto encoded = std::string_view(stored).substr(first, stored.find_last_not_of(" \t\r\n\v\f") - first + 1);
    std::vector<std::uint8_t> protectedKey;
    if (!unbase64(encoded, protectedKey) || protectedKey.empty()) return KeyFile::invalid;
    DATA_BLOB input{winSize(protectedKey.size()), protectedKey.data()};
    DATA_BLOB plain{};
    if (!CryptUnprotectData(&input, nullptr, nullptr, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN, &plain)) {
        return KeyFile::invalid;
    }
    const LocalPtr memory(plain.pbData, LocalFree);
    if (plain.cbData == 32) std::memcpy(key, plain.pbData, 32);
    SecureZeroMemory(plain.pbData, plain.cbData);
    return plain.cbData == 32 ? KeyFile::loaded : KeyFile::invalid;
}

std::string hexBytes(const std::uint8_t* bytes, std::size_t length) {
    constexpr char digits[] = "0123456789abcdef";
    std::string result;
    result.reserve(length * 2);
    for (std::size_t index = 0; index < length; ++index) {
        result += digits[bytes[index] >> 4];
        result += digits[bytes[index] & 15];
    }
    return result;
}

bool createKeyFile(const std::wstring& path, const std::string& stored) {
    const auto parent = std::filesystem::path(path).parent_path();
    if (!parent.empty()) std::filesystem::create_directories(parent);
    std::array<std::uint8_t, 16> suffix{};
    if (!randomBytes(suffix.data(), static_cast<DWORD>(suffix.size()))) return false;
    const auto id = hexBytes(suffix.data(), suffix.size());
    const auto temp = path + L"." + std::wstring(id.begin(), id.end()) + L".tmp";
    bool written;
    {
        const FileHandle file(CreateFileW(temp.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr));
        if (!file.valid()) return false;
        DWORD count = 0;
        written = WriteFile(file.get(), stored.data(), winSize(stored.size()), &count, nullptr) &&
            count == stored.size() && FlushFileBuffers(file.get());
    }
    if (written && MoveFileExW(temp.c_str(), path.c_str(), MOVEFILE_WRITE_THROUGH)) return true;
    DeleteFileW(temp.c_str());
    return false;
}

}  // namespace

bool loadExistingDpapiKey(const std::wstring& keyPath, std::uint8_t outKey[32]) {
    if (!outKey) return false;
    SecureZeroMemory(outKey, 32);
    if (keyPath.empty() || keyPath.find(L'\0') != std::wstring::npos) return false;
    try {
        return readKeyFile(keyPath, outKey) == KeyFile::loaded;
    } catch (const std::exception&) {
        SecureZeroMemory(outKey, 32);
        return false;
    }
}

bool loadOrCreateDpapiKey(const std::wstring& keyPath, std::uint8_t outKey[32]) {
    if (!outKey) return false;
    SecureZeroMemory(outKey, 32);
    if (keyPath.empty() || keyPath.find(L'\0') != std::wstring::npos) return false;
    try {
        switch (readKeyFile(keyPath, outKey)) {
        case KeyFile::loaded: return true;
        case KeyFile::invalid: return false;
        case KeyFile::missing: break;
        }
        std::array<std::uint8_t, 32> key{};
        if (!randomBytes(key.data(), static_cast<DWORD>(key.size()))) return false;
        DATA_BLOB input{static_cast<DWORD>(key.size()), key.data()};
        DATA_BLOB wrapped{};
        const BOOL protectedOk = CryptProtectData(&input, nullptr, nullptr, nullptr, nullptr,
            CRYPTPROTECT_UI_FORBIDDEN, &wrapped);
        SecureZeroMemory(key.data(), key.size());
        if (!protectedOk) return false;
        const LocalPtr memory(wrapped.pbData, LocalFree);
        createKeyFile(keyPath, base64(wrapped.pbData, wrapped.cbData));
        // Another process may have published its key first.
        return readKeyFile(keyPath, outKey) == KeyFile::loaded;
    } catch (const std::exception&) {
        return false;
    }
}

WorkspaceKeyStatus selectWorkspaceKey(const std::filesystem::path& userDataDir,
    std::uint8_t outKey[32], bool allowCreate) {
    if (!outKey || userDataDir.empty()) return WorkspaceKeyStatus::invalid;
    SecureZeroMemory(outKey, 32);
    try {
        const auto nativeKey = userDataDir / L"suira-store.key";
        const auto legacyJson = userDataDir / L"suira-data.json";
        const auto legacyKey = userDataDir / L"suira-data.key";
        std::error_code error;
        const auto exists = [&](const std::filesystem::path& path) {
            error.clear();
            const bool present = std::filesystem::exists(path, error);
            if (error) throw std::system_error(error, "Cannot inspect Suira profile");
            return present;
        };

        if (exists(nativeKey)) {
            return loadExistingDpapiKey(nativeKey.wstring(), outKey)
                ? WorkspaceKeyStatus::loaded : WorkspaceKeyStatus::invalid;
        }
        // A legacy key without the native key belongs to a profile that still needs migration.
        if (exists(legacyJson) || exists(legacyKey)) return WorkspaceKeyStatus::legacyPending;
        if (!allowCreate || exists(userDataDir / L"suira.db")) return WorkspaceKeyStatus::missing;
        return loadOrCreateDpapiKey(nativeKey.wstring(), outKey)
            ? WorkspaceKeyStatus::created : WorkspaceKeyStatus::invalid;
    } catch (const std::exception&) {
        SecureZeroMemory(outKey, 32);
        return WorkspaceKeyStatus::invalid;
    }
}

std::string encryptEnvelope(const std::uint8_t* key32, std::string_view plaintextUtf8, std::string_view aadUtf8) {
    return encodeEnvelope(AesGcm(key32), plaintextUtf8, aadUtf8);
}

bool decryptEnvelope(const std::uint8_t* key32, std::string_view envelopeJson,
    std::string_view aadUtf8, std::string& outPlaintext) {
    auto db = openDatabase(":memory:");
    Statement fields(db.get(), kEnvelopeSql);
    std::string plain;
    const bool success = key32 && decodeEnvelope(AesGcm(key32), fields, envelopeJson, aadUtf8, plain);
    outPlaintext = std::move(plain);
    return success;
}

namespace {

constexpr char kSchema[] = R"sql(
    CREATE TABLE IF NOT EXISTS kv_config(key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS items(
        id TEXT PRIMARY KEY NOT NULL, kind TEXT, title TEXT, text TEXT, file_path TEXT, thumbnail TEXT,
        source_json TEXT, managed_file_method TEXT, created_at INTEGER, updated_at INTEGER,
        parent_ids_json TEXT, meta_json TEXT, pinned INTEGER, decrypt_failed INTEGER,
        position REAL NOT NULL, encrypted INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS tasks(
        id TEXT PRIMARY KEY NOT NULL, title TEXT, item_ids_json TEXT, recipe_id TEXT, progress TEXT,
        retention_policy TEXT, created_at INTEGER, updated_at INTEGER, archived INTEGER, snapshot_json TEXT,
        position REAL NOT NULL, encrypted INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS notes(
        id TEXT PRIMARY KEY NOT NULL, title TEXT, custom_title TEXT, text TEXT, file_path TEXT, kind TEXT,
        pinned INTEGER, created_at INTEGER, updated_at INTEGER, meta_json TEXT, rich_text TEXT,
        decrypt_failed INTEGER, position REAL NOT NULL, encrypted INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS executions(
        id TEXT PRIMARY KEY NOT NULL, job_id TEXT, action_id TEXT, input_ids_json TEXT, output_ids_json TEXT,
        status TEXT, error TEXT, started_at INTEGER, finished_at INTEGER, meta_json TEXT, position REAL NOT NULL);
    CREATE INDEX IF NOT EXISTS items_pinned_updated ON items(pinned DESC, updated_at DESC);
    CREATE INDEX IF NOT EXISTS items_kind_updated ON items(kind, updated_at DESC);
    CREATE INDEX IF NOT EXISTS items_created ON items(created_at);
    CREATE VIRTUAL TABLE IF NOT EXISTS main.items_fts
        USING fts5(id UNINDEXED, title, text, tags, source_app, tokenize='unicode61');
)sql";

std::string readMeta(sqlite3* db, std::string_view name) {
    Statement query(db, "SELECT value FROM kv_meta WHERE key = ?");
    query.bind(1, name);
    return query.next() ? query.string(0) : std::string{};
}

bool tableExists(sqlite3* db, std::string_view table) {
    Statement query(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
    query.bind(1, table);
    return query.next();
}

enum class KeyVerification { valid, invalid, unavailable };

constexpr std::string_view kKeyVerifierAad = "suira:store-key-verifier";
constexpr std::string_view kKeyVerifierPlaintext = "suira-store-key-v1";

KeyVerification verifyEncryptedField(sqlite3* db, const std::uint8_t* key,
    const char* sql, std::string_view field) {
    Statement row(db, sql);
    if (!row.next()) return KeyVerification::unavailable;
    Statement fields(db, kEnvelopeSql);
    std::string plaintext;
    return decodeEnvelope(AesGcm(key), fields, row.string(1), row.string(0) + ':' + std::string(field), plaintext)
        ? KeyVerification::valid : KeyVerification::invalid;
}

KeyVerification verifyEncryptedSetting(sqlite3* db, const std::uint8_t* key, const char* sql) {
    Statement row(db, sql);
    if (!row.next()) return KeyVerification::unavailable;
    Statement fields(db, kEnvelopeSql);
    std::string plaintext;
    return decodeEnvelope(AesGcm(key), fields, row.string(1), row.string(0), plaintext)
        ? KeyVerification::valid : KeyVerification::invalid;
}

KeyVerification verifyExistingKey(sqlite3* db, const std::uint8_t* key) {
    const auto verifier = readMeta(db, "encryption_key_check");
    if (!verifier.empty()) {
        Statement fields(db, kEnvelopeSql);
        std::string plaintext;
        if (!decodeEnvelope(AesGcm(key), fields, verifier, kKeyVerifierAad, plaintext)) {
            return KeyVerification::invalid;
        }
        return plaintext == kKeyVerifierPlaintext ? KeyVerification::valid : KeyVerification::invalid;
    }

    for (const auto& [sql, field] : {
        std::pair{"SELECT id,title FROM items WHERE encrypted=1 AND title IS NOT NULL AND title <> '' LIMIT 1", "title"},
        std::pair{"SELECT id,text FROM items WHERE encrypted=1 AND text IS NOT NULL AND text <> '' LIMIT 1", "text"},
        std::pair{"SELECT id,file_path FROM items WHERE encrypted=1 AND file_path IS NOT NULL AND file_path <> '' LIMIT 1", "filePath"},
        std::pair{"SELECT id,source_json FROM items WHERE encrypted=1 AND source_json IS NOT NULL AND source_json <> '' LIMIT 1", "source"},
        std::pair{"SELECT id,meta_json FROM items WHERE encrypted=1 AND meta_json IS NOT NULL AND meta_json <> '' LIMIT 1", "meta"},
        std::pair{"SELECT id,title FROM tasks WHERE encrypted=1 AND title IS NOT NULL AND title <> '' LIMIT 1", "title"},
        std::pair{"SELECT id,snapshot_json FROM tasks WHERE encrypted=1 AND snapshot_json IS NOT NULL AND snapshot_json <> '' LIMIT 1", "snapshot"},
        std::pair{"SELECT id,title FROM notes WHERE encrypted=1 AND title IS NOT NULL AND title <> '' LIMIT 1", "title"},
        std::pair{"SELECT id,custom_title FROM notes WHERE encrypted=1 AND custom_title IS NOT NULL AND custom_title <> '' LIMIT 1", "customTitle"},
        std::pair{"SELECT id,text FROM notes WHERE encrypted=1 AND text IS NOT NULL AND text <> '' LIMIT 1", "text"},
        std::pair{"SELECT id,file_path FROM notes WHERE encrypted=1 AND file_path IS NOT NULL AND file_path <> '' LIMIT 1", "filePath"},
        std::pair{"SELECT id,meta_json FROM notes WHERE encrypted=1 AND meta_json IS NOT NULL AND meta_json <> '' LIMIT 1", "details"},
        std::pair{"SELECT id,rich_text FROM notes WHERE encrypted=1 AND rich_text IS NOT NULL AND rich_text <> '' LIMIT 1", "richText"}
    }) {
        const auto result = verifyEncryptedField(db, key, sql, field);
        if (result != KeyVerification::unavailable) return result;
    }
    for (const auto* sql : {
        "SELECT 'settings:translateApiKey', json_extract(value_json,'$.translateApiKeyEnc') "
            "FROM kv_config WHERE key='settings' AND json_type(value_json,'$.translateApiKeyEnc')='object' LIMIT 1",
        "SELECT 'settings:voiceApiKey', json_extract(value_json,'$.voiceApiKeyEnc') "
            "FROM kv_config WHERE key='settings' AND json_type(value_json,'$.voiceApiKeyEnc')='object' LIMIT 1"
    }) {
        const auto result = verifyEncryptedSetting(db, key, sql);
        if (result != KeyVerification::unavailable) return result;
    }
    return KeyVerification::unavailable;
}

std::string makeKeyVerifier(const std::uint8_t* key) {
    return encodeEnvelope(AesGcm(key), kKeyVerifierPlaintext, kKeyVerifierAad);
}

void bumpRevision(sqlite3* db) {
    // Node snapshots use this counter to reject saves based on stale database state.
    execute(db, R"sql(
        INSERT OR REPLACE INTO kv_meta(key, value)
        SELECT 'revision', coalesce((SELECT value FROM kv_meta WHERE key = 'revision'), '0') + 1
    )sql");
}

std::wstring utf16(std::string_view value) {
    if (value.empty()) return {};
    if (value.size() > INT_MAX) throw std::length_error("UTF-8 text is too long");
    const int bytes = static_cast<int>(value.size());
    const int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), bytes, nullptr, 0);
    if (!size) throw std::runtime_error("Invalid UTF-8");
    std::wstring result(static_cast<std::size_t>(size), L'\0');
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), bytes, result.data(), size)) {
        throw std::runtime_error("Cannot convert UTF-8");
    }
    return result;
}

std::wstring lower(std::string_view value) {
    const auto wide = utf16(value);
    if (wide.empty()) return {};
    const int length = static_cast<int>(wide.size());
    const int size = LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE,
        wide.data(), length, nullptr, 0, nullptr, nullptr, 0);
    if (!size) throw std::runtime_error("Cannot lowercase text");
    std::wstring result(static_cast<std::size_t>(size), L'\0');
    if (!LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE,
        wide.data(), length, result.data(), size, nullptr, nullptr, 0)) {
        throw std::runtime_error("Cannot lowercase text");
    }
    return result;
}

void appendQuoted(std::string& json, std::string_view value) {
    constexpr char digits[] = "0123456789abcdef";
    json += '"';
    for (const unsigned char byte : value) {
        if (byte == '"' || byte == '\\') json += '\\';
        if (byte >= 0x20) json += static_cast<char>(byte);
        else {
            json += "\\u00";
            json += digits[byte >> 4];
            json += digits[byte & 15];
        }
    }
    json += '"';
}

std::int64_t nowMillis() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
}

std::string makeItemId(std::int64_t timestamp) {
    std::array<std::uint8_t, 16> random{};
    if (!randomBytes(random.data(), static_cast<DWORD>(random.size()))) {
        throw std::runtime_error("Cannot generate item ID");
    }
    return "item-" + std::to_string(timestamp) + "-" + hexBytes(random.data(), random.size());
}

constexpr char kDefaultSource[] = "{\"type\":\"unknown\",\"confidence\":\"unknown\"}";

// Column order matches both the SQL projection and the corresponding JSON fields.
#define SUIRA_ITEM_COLUMNS \
    "id, kind, title, text, file_path, thumbnail, source_json, managed_file_method, " \
    "created_at, updated_at, parent_ids_json, meta_json, pinned, decrypt_failed, encrypted"
enum ItemColumn {
    id, kind, title, body, filePath, thumbnail, source, managedFileMethod, createdAt,
    updatedAt, parentIds, meta, pinned, decryptFailed, encrypted
};
enum class FieldType { text, secret, json, secretJson, number, boolean };
struct ItemField {
    const char* name;
    FieldType type;
    const char* fallback = nullptr;
};
constexpr ItemField kItemFields[] = {
    {"id", FieldType::text}, {"kind", FieldType::text}, {"title", FieldType::secret},
    {"text", FieldType::secret}, {"filePath", FieldType::secret}, {"thumbnail", FieldType::secret, ""},
    {"source", FieldType::secretJson, kDefaultSource}, {"managedFileMethod", FieldType::text},
    {"createdAt", FieldType::number}, {"updatedAt", FieldType::number}, {"parentIds", FieldType::json},
    {"meta", FieldType::secretJson, "{}"}, {"pinned", FieldType::boolean}
};
static_assert(std::size(kItemFields) == decryptFailed);

class ItemReader {
public:
    ItemReader(sqlite3* db, const std::uint8_t* key) : fields_(db, kEnvelopeSql), cipher_(key),
        app_(db, "SELECT json_extract(?1, '$.appName')") {}

    std::string read(Statement& row, std::wstring_view needle = {}) {
        const std::string itemId = row.string(id);
        const bool encryptedRow = row.integer(encrypted) != 0;
        bool failed = row.integer(decryptFailed) != 0;
        std::string result = "{";
        std::string searchable;
        for (int index = 0; index < decryptFailed; ++index) {
            const auto& field = kItemFields[index];
            const bool isJson = field.type == FieldType::json || field.type == FieldType::secretJson;
            const bool isSecret = field.type == FieldType::secret || field.type == FieldType::secretJson;
            bool missing = row.isNull(index);
            auto value = row.string(index);
            if (encryptedRow && isSecret && !value.empty()) {
                std::string plain;
                if (!decodeEnvelope(cipher_, fields_, value, itemId + ":" + field.name, plain)) {
                    failed = true;
                    missing = isJson;
                }
                value = std::move(plain);
            }
            if ((missing || (isJson && value == "null")) && field.fallback) {
                value = field.fallback;
                missing = false;
            }
            if (!needle.empty()) {
                if (index == title || index == body || index == filePath) searchable += value + ' ';
                if (index == source && !value.empty()) {
                    app_.reset();
                    app_.bind(1, value);
                    if (app_.next()) searchable += app_.string(0);
                }
            }
            if (missing) continue;
            if (result.size() > 1) result += ',';
            appendQuoted(result, field.name);
            result += ':';
            if (field.type == FieldType::boolean) result += row.integer(index) ? "true" : "false";
            else if (isJson || field.type == FieldType::number) result += value;
            else appendQuoted(result, value);
        }
        if (!needle.empty() && lower(searchable).find(needle) == std::wstring::npos) return {};
        if (failed) result += ",\"decryptFailed\":true";
        result += '}';
        return result;
    }

private:
    Statement fields_;
    AesGcm cipher_;
    Statement app_;
};

void requireObject(sqlite3* db, std::string_view json) {
    Statement validate(db, "SELECT CASE WHEN json_valid(?1) THEN json_type(?1) = 'object' ELSE 0 END");
    validate.bind(1, json);
    if (!validate.next() || !validate.integer(0)) throw std::invalid_argument("Expected a JSON object");
}

}  // namespace

NativeStore::~NativeStore() { close(); }

void NativeStore::open(const std::wstring& dbPath, const std::uint8_t* key32, bool encryptContent) {
    if (db_) throw std::logic_error("Store is already open");
    if (dbPath.empty() || dbPath.find(L'\0') != std::wstring::npos) {
        throw std::invalid_argument("Invalid database path");
    }
    const auto databasePath = std::filesystem::path(dbPath);
    const bool memoryDatabase = dbPath == L":memory:";
    std::error_code pathError;
    const bool databaseExisted = memoryDatabase ? false : std::filesystem::exists(databasePath, pathError);
    if (pathError) throw std::system_error(pathError, "Cannot inspect the Suira database path");
    if (!memoryDatabase && !databaseExisted) {
        const auto parent = databasePath.parent_path();
        const auto legacyJson = parent / L"suira-data.json";
        const auto legacyKey = parent / L"suira-data.key";
        const auto nativeKey = parent / L"suira-store.key";
        pathError.clear();
        const bool hasLegacyJson = std::filesystem::exists(legacyJson, pathError);
        if (pathError) throw std::system_error(pathError, "Cannot inspect the legacy Suira data path");
        pathError.clear();
        const bool hasLegacyKey = std::filesystem::exists(legacyKey, pathError);
        if (pathError) throw std::system_error(pathError, "Cannot inspect the legacy Suira key path");
        pathError.clear();
        const bool hasNativeKey = std::filesystem::exists(nativeKey, pathError);
        if (pathError) throw std::system_error(pathError, "Cannot inspect the native Suira key path");
        if (hasLegacyJson || (hasLegacyKey && !hasNativeKey)) {
            throw std::runtime_error("Legacy Suira data has not been migrated");
        }
    }
    const auto parent = databasePath.parent_path();
    if (!parent.empty()) std::filesystem::create_directories(parent);
    const auto path = databasePath.u8string();
    auto db = openDatabase(reinterpret_cast<const char*>(path.c_str()));

    if (databaseExisted && tableExists(db.get(), "kv_meta")) {
        const auto existingVersion = readMeta(db.get(), "schema_version");
        if (!existingVersion.empty() && existingVersion != "1") {
            throw std::runtime_error("Unsupported Suira schema version");
        }
        const auto existingMode = readMeta(db.get(), "encrypt_content");
        if (!existingMode.empty() && existingMode != "0" && existingMode != "1") {
            throw std::runtime_error("Cannot verify Suira encryption mode");
        }
        if (!existingMode.empty() && existingMode != (encryptContent ? "1" : "0")) {
            throw std::invalid_argument("Encryption mode differs from the existing Suira library");
        }
        if (existingMode == "1") {
            if (!key32) throw std::invalid_argument("Suira encryption key is unavailable");
            if (verifyExistingKey(db.get(), key32) == KeyVerification::invalid) {
                throw std::invalid_argument("Suira encryption key does not match the existing library");
            }
        }
    }

    execute(db.get(), "PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY;"
        "PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;");
    {
        Statement journal(db.get(), "PRAGMA journal_mode=WAL");
        if (!journal.next() || journal.string(0) != "wal") throw std::runtime_error("Cannot enable SQLite WAL");
    }
    Transaction transaction(db.get());
    execute(db.get(), "CREATE TABLE IF NOT EXISTS kv_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const auto version = readMeta(db.get(), "schema_version");
    if (!version.empty() && version != "1") throw std::runtime_error("Unsupported Suira schema version");
    execute(db.get(), kSchema);
    if (version.empty()) {
        execute(db.get(), "INSERT INTO main.items_fts(items_fts, rank) VALUES ('secure-delete', 1);"
            "INSERT INTO kv_meta(key, value) VALUES ('schema_version','1');");
    }
    const auto mode = readMeta(db.get(), "encrypt_content");
    if (!mode.empty() && mode != (encryptContent ? "1" : "0")) {
        throw std::invalid_argument("Encryption mode differs from the existing Suira library");
    }
    const bool encrypted = mode.empty() ? encryptContent : mode == "1";
    if (encrypted) {
        if (!key32) throw std::invalid_argument("Suira encryption key is unavailable");
        const auto verification = verifyExistingKey(db.get(), key32);
        if (verification == KeyVerification::invalid) {
            throw std::invalid_argument("Suira encryption key does not match the existing library");
        }
        // Older Node-created encrypted libraries may have no ciphertext to authenticate yet.
        // The selected profile key is safe to pin before its first encrypted write.
        if (readMeta(db.get(), "encryption_key_check").empty()) {
            Statement verifier(db.get(), "INSERT INTO kv_meta(key, value) VALUES ('encryption_key_check', ?)");
            verifier.bind(1, makeKeyVerifier(key32));
            verifier.run();
        }
    }
    if (mode.empty()) {
        Statement writeMode(db.get(), "INSERT INTO kv_meta(key, value) VALUES ('encrypt_content', ?)");
        writeMode.bind(1, encryptContent ? "1" : "0");
        writeMode.run();
        Statement settings(db.get(), R"sql(
            INSERT OR REPLACE INTO kv_config(key, value_json)
            SELECT 'settings', json_set(coalesce(
                (SELECT value_json FROM kv_config WHERE key = 'settings'), '{}'), '$.encryptContent', json(?))
        )sql");
        settings.bind(1, encryptContent ? "true" : "false");
        settings.run();
        bumpRevision(db.get());
    }
    transaction.commit();
    databasePath_ = databasePath;
    if (key32) std::copy_n(key32, key_.size(), key_.begin());
    hasKey_ = key32 != nullptr;
    encrypted_ = encryptContent;
    db_ = db.release();
}

void NativeStore::close() noexcept {
    if (db_) sqlite3_close(db_);
    db_ = nullptr;
    databasePath_.clear();
    SecureZeroMemory(key_.data(), key_.size());
    hasKey_ = false;
    encrypted_ = false;
}

sqlite3* NativeStore::database() const {
    if (!db_) throw std::logic_error("Store is closed");
    return db_;
}

void NativeStore::checkWriteMode() const {
    if (readMeta(database(), "encrypt_content") != (encrypted_ ? "1" : "0")) {
        throw std::runtime_error("Suira encryption mode changed; reopen the store");
    }
}

std::filesystem::path NativeStore::resolveImageStorageDir() const {
    const auto fallback = (databasePath_.parent_path() / L"images").lexically_normal();
    Statement settings(database(), "SELECT json_extract(value_json, '$.imageStorageDir') FROM kv_config WHERE key = 'settings'");
    if (!settings.next() || settings.isNull(0)) return fallback;
    const auto configured = settings.string(0);
    if (configured.empty()) return fallback;
    const auto candidate = pathFromUtf8(configured).lexically_normal();
    std::error_code error;
    if (!candidate.is_absolute() || !std::filesystem::is_directory(candidate, error)) return fallback;
    return candidate;
}

std::string NativeStore::addTextItem(std::string_view title, std::string_view text,
    std::string_view kind, std::string_view sourceJson) {
    if (kind != "text" && kind != "link" && kind != "files" && kind != "collection" && kind != "image") kind = "text";
    return addItem(title, text, kind, {}, {}, sourceJson);
}

std::string NativeStore::addImageItem(std::string_view title, std::string_view filePath,
    std::string_view metaJson, std::string_view sourceJson) {
    std::string resolved(filePath);
    if (!filePath.empty()) {
        const auto input = pathFromUtf8(filePath);
        if (!input.is_absolute()) {
            const auto root = resolveImageStorageDir();
            const auto candidate = (root / input).lexically_normal();
            const auto relative = candidate.lexically_relative(root);
            if (relative.empty() || relative == L"." || relative.begin()->native() == L"..") {
                throw std::invalid_argument("Image path escapes the storage directory");
            }
            std::filesystem::create_directories(root);
            const auto utf8 = candidate.u8string();
            resolved.assign(reinterpret_cast<const char*>(utf8.data()), utf8.size());
        }
    }
    return addItem(title, {}, "image", resolved, metaJson, sourceJson);
}

std::string NativeStore::addImagePngItem(std::string_view title, std::span<const std::uint8_t> pngBytes,
    std::string_view sourceJson) {
    static constexpr std::array<std::uint8_t, 8> signature{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a};
    constexpr std::size_t headerBytes = 33;
    constexpr std::size_t maxPngBytes = 128 * 1024 * 1024;
    if (pngBytes.size() < headerBytes || pngBytes.size() > maxPngBytes ||
        !std::equal(signature.begin(), signature.end(), pngBytes.begin())) {
        throw std::invalid_argument("Captured image is not a supported PNG");
    }
    if (pngBytes[8] != 0 || pngBytes[9] != 0 || pngBytes[10] != 0 || pngBytes[11] != 13 ||
        pngBytes[12] != 'I' || pngBytes[13] != 'H' || pngBytes[14] != 'D' || pngBytes[15] != 'R') {
        throw std::invalid_argument("Captured PNG has an invalid IHDR chunk");
    }
    const auto readBigEndian = [&](std::size_t offset) {
        return (static_cast<std::uint32_t>(pngBytes[offset]) << 24) |
            (static_cast<std::uint32_t>(pngBytes[offset + 1]) << 16) |
            (static_cast<std::uint32_t>(pngBytes[offset + 2]) << 8) | pngBytes[offset + 3];
    };
    const auto width = readBigEndian(16);
    const auto height = readBigEndian(20);
    if (!width || !height || static_cast<std::uint64_t>(width) * height > 100'000'000) {
        throw std::invalid_argument("Captured PNG dimensions are invalid");
    }
    auto directory = resolveImageStorageDir();
    std::filesystem::create_directories(directory);
    std::array<std::uint8_t, 16> nonce{};
    if (!randomBytes(nonce.data(), static_cast<DWORD>(nonce.size()))) {
        throw std::runtime_error("Cannot generate screenshot file name");
    }
    const auto nonceHex = hexBytes(nonce.data(), nonce.size());
    const auto filePath = directory / (L"capture-" + std::wstring(nonceHex.begin(), nonceHex.end()) + L".png");
    const auto file = CreateFileW(filePath.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW,
        FILE_ATTRIBUTE_NORMAL | FILE_FLAG_WRITE_THROUGH, nullptr);
    if (file == INVALID_HANDLE_VALUE) throw std::runtime_error("Cannot create screenshot file");
    bool written = true;
    std::size_t offset = 0;
    while (offset < pngBytes.size()) {
        const DWORD chunk = static_cast<DWORD>((std::min)(pngBytes.size() - offset,
            static_cast<std::size_t>(std::numeric_limits<DWORD>::max())));
        DWORD count = 0;
        if (!WriteFile(file, pngBytes.data() + offset, chunk, &count, nullptr) || !count) {
            written = false;
            break;
        }
        offset += count;
    }
    if (written) written = FlushFileBuffers(file) != FALSE;
    CloseHandle(file);
    if (!written) {
        DeleteFileW(filePath.c_str());
        throw std::runtime_error("Cannot finish writing screenshot file");
    }
    const auto utf8Path = filePath.u8string();
    const std::string filePathUtf8(reinterpret_cast<const char*>(utf8Path.data()), utf8Path.size());
    const auto meta = std::string("{\"width\":") + std::to_string(width) +
        ",\"height\":" + std::to_string(height) + "}";
    try {
        return addImageItem(title.empty() ? std::string_view("截图") : title, filePathUtf8, meta, sourceJson);
    } catch (...) {
        DeleteFileW(filePath.c_str());
        throw;
    }
}

std::string NativeStore::addItem(std::string_view title, std::string_view text, std::string_view kind,
    std::string_view filePath, std::string_view metaJson, std::string_view sourceJson) {
    auto* db = database();
    if (encrypted_ && !hasKey_) throw std::runtime_error("Suira encryption key is unavailable");
    if (title.empty()) title = kind == "image" ? "图片" : kind == "link" ? "链接" : "文字";
    if (sourceJson.empty()) sourceJson = kDefaultSource;
    if (metaJson.empty()) metaJson = "{}";
    requireObject(db, sourceJson);
    requireObject(db, metaJson);
    const auto timestamp = nowMillis();
    const auto id = makeItemId(timestamp);
    const AesGcm cipher(encrypted_ ? key_.data() : nullptr);
    const auto encode = [&](std::string_view field, std::string_view value) {
        if (!encrypted_ || value.empty()) return std::string(value);
        return encodeEnvelope(cipher, value, id + ":" + std::string(field));
    };
    Transaction transaction(db);
    checkWriteMode();
    Statement insert(db, R"sql(
        INSERT INTO items(id, kind, title, text, file_path, thumbnail, source_json, created_at,
            updated_at, parent_ids_json, meta_json, pinned, decrypt_failed, position, encrypted)
        VALUES(?1, ?2, ?3, ?4, ?5, '', ?6, ?7, ?7, '[]', ?8, 0, 0,
            (SELECT coalesce(min(position) - 1, 0) FROM items), ?9)
    )sql");
    insert.bind(1, id);
    insert.bind(2, kind);
    insert.bind(3, encode("title", title));
    insert.bind(4, encode("text", text));
    insert.bind(5, encode("filePath", filePath));
    insert.bind(6, encode("source", sourceJson));
    insert.bind(7, timestamp);
    insert.bind(8, encode("meta", metaJson));
    insert.bind(9, encrypted_ ? 1 : 0);
    insert.run();
    if (!encrypted_) {
        Statement index(db, R"sql(
            INSERT INTO main.items_fts(rowid, id, title, text, tags, source_app)
            SELECT rowid, id, title, text, coalesce((SELECT group_concat(value, ' ')
                FROM json_each(meta_json, '$.tags') WHERE type = 'text'), ''),
                coalesce(json_extract(source_json, '$.appName'), '') FROM items WHERE id = ?
        )sql");
        index.bind(1, id);
        index.run();
    }
    auto item = getItemJson(id);
    bumpRevision(db);
    transaction.commit();
    return item;
}

std::string NativeStore::listItemsJson(std::string_view kindFilter, std::string_view query, int limit) const {
    auto* db = database();
    const auto first = query.find_first_not_of(" \t\r\n\v\f");
    const auto needle = first == std::string_view::npos ? std::wstring{} :
        lower(query.substr(first, query.find_last_not_of(" \t\r\n\v\f") - first + 1));
    limit = limit == 0 ? 80 : std::clamp(limit, 1, 500);
    Statement rows(db, "SELECT " SUIRA_ITEM_COLUMNS " FROM items WHERE (?1 = '' OR kind = ?1) "
        "ORDER BY pinned DESC, updated_at DESC, position, id LIMIT ?2");
    rows.bind(1, kindFilter);
    rows.bind(2, needle.empty() ? limit : -1);
    ItemReader reader(db, hasKey_ ? key_.data() : nullptr);
    std::string result = "[";
    while (limit > 0 && rows.next()) {
        auto item = reader.read(rows, needle);
        if (item.empty()) continue;
        if (result.size() > 1) result += ',';
        result += item;
        --limit;
    }
    result += ']';
    return result;
}

std::string NativeStore::getItemJson(std::string_view id) const {
    auto* db = database();
    Statement row(db, "SELECT " SUIRA_ITEM_COLUMNS " FROM items WHERE id = ?");
    row.bind(1, id);
    if (!row.next()) return {};
    return ItemReader(db, hasKey_ ? key_.data() : nullptr).read(row);
}

#undef SUIRA_ITEM_COLUMNS

bool NativeStore::removeItem(std::string_view id) {
    auto* db = database();
    Transaction transaction(db);
    checkWriteMode();
    if (!encrypted_) {
        Statement index(db, "DELETE FROM main.items_fts WHERE rowid = (SELECT rowid FROM items WHERE id = ?)");
        index.bind(1, id);
        index.run();
    }
    Statement remove(db, "DELETE FROM items WHERE id = ?");
    remove.bind(1, id);
    remove.run();
    const bool removed = sqlite3_changes(db) != 0;
    if (removed) bumpRevision(db);
    transaction.commit();
    return removed;
}

std::optional<bool> NativeStore::togglePin(std::string_view id) {
    auto* db = database();
    Transaction transaction(db);
    checkWriteMode();
    Statement toggle(db, "UPDATE items SET pinned = NOT coalesce(pinned, 0) WHERE id = ? RETURNING pinned");
    toggle.bind(1, id);
    if (!toggle.next()) {
        transaction.commit();
        return std::nullopt;
    }
    const bool newState = toggle.integer(0) != 0;
    toggle.run();
    bumpRevision(db);
    transaction.commit();
    return newState;
}

std::string NativeStore::getSettingsJson() const {
    Statement query(database(), "SELECT value_json FROM kv_config WHERE key = 'settings'");
    return query.next() ? query.string(0) : "{}";
}

std::string NativeStore::updateSettingsJson(std::string_view patchJson) {
    auto* db = database();
    requireObject(db, patchJson);
    Transaction transaction(db);
    checkWriteMode();
    Statement mode(db, "SELECT type FROM json_each(?) WHERE key = 'encryptContent'");
    mode.bind(1, patchJson);
    while (mode.next()) {
        if (mode.string(0) != (encrypted_ ? "true" : "false")) {
            throw std::invalid_argument("Changing the library encryption mode requires a full rewrite");
        }
    }
    const auto settings = getSettingsJson();
    requireObject(db, settings);
    // Copy JSON values as JSON, including null and whole replacement objects.
    Statement merge(db, R"sql(
        SELECT json_group_object(key, json(CASE type WHEN 'text' THEN json_quote(value)
            WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' WHEN 'null' THEN 'null' ELSE value END))
        FROM (
            SELECT key, value, type FROM json_each(?1) WHERE key NOT IN (SELECT key FROM json_each(?2))
            UNION ALL SELECT key, value, type FROM json_each(?2)
        )
    )sql");
    merge.bind(1, settings);
    merge.bind(2, patchJson);
    if (!merge.next()) throw std::runtime_error("Cannot merge Suira settings");
    auto combined = merge.string(0);
    Statement write(db, "INSERT OR REPLACE INTO kv_config(key, value_json) VALUES ('settings', ?)");
    write.bind(1, combined);
    write.run();
    bumpRevision(db);
    transaction.commit();
    return combined;
}

std::int64_t NativeStore::itemCount() const {
    Statement count(database(), "SELECT count(*) FROM items");
    if (!count.next()) throw std::runtime_error("Cannot count Suira items");
    return count.integer(0);
}

}  // namespace suira

#ifdef SUIRA_STORE_DLL
namespace {

thread_local char lastError[512]{};

template<typename Result, typename Function>
Result abiCall(Result onError, Function function) noexcept {
    lastError[0] = '\0';
    try {
        return function();
    } catch (const std::exception& error) {
        std::snprintf(lastError, sizeof(lastError), "%s", error.what());
    } catch (...) {
        std::snprintf(lastError, sizeof(lastError), "Unexpected native store error");
    }
    return onError;
}

char* returnBuffer(std::string_view value) {
    auto* buffer = static_cast<char*>(std::malloc(value.size() + 1));
    if (!buffer) throw std::bad_alloc();
    if (!value.empty()) std::memcpy(buffer, value.data(), value.size());
    buffer[value.size()] = '\0';
    return buffer;
}

suira::NativeStore& storeRef(suira::NativeStore* store) {
    if (!store) throw std::invalid_argument("Missing Suira store handle");
    return *store;
}

std::string_view optionalString(const char* value) {
    return value ? std::string_view(value) : std::string_view{};
}

std::string_view sizedString(const char* value, std::size_t length) {
    if (length == 0) return {};
    if (!value) throw std::invalid_argument("Missing UTF-8 buffer");
    return {value, length};
}

}  // namespace

extern "C" {

suira::NativeStore* suira_store_open(const wchar_t* dbPath, const std::uint8_t* key32, int encryptContent) {
    return abiCall<suira::NativeStore*>(nullptr, [&] {
        if (!dbPath) throw std::invalid_argument("Missing database path");
        auto store = std::make_unique<suira::NativeStore>();
        store->open(dbPath, key32, encryptContent != 0);
        return store.release();
    });
}

void suira_store_close(suira::NativeStore* store) { delete store; }

char* suira_store_add_text(suira::NativeStore* store, const char* title, const char* text,
    const char* kind, const char* sourceJson) {
    return abiCall<char*>(nullptr, [&] {
        return returnBuffer(storeRef(store).addTextItem(
            optionalString(title), optionalString(text), optionalString(kind), optionalString(sourceJson)));
    });
}

char* suira_store_add_image(suira::NativeStore* store, const char* title, const char* filePath,
    const char* metaJson, const char* sourceJson) {
    return abiCall<char*>(nullptr, [&] {
        return returnBuffer(storeRef(store).addImageItem(
            optionalString(title), optionalString(filePath), optionalString(metaJson), optionalString(sourceJson)));
    });
}

char* suira_store_add_png(suira::NativeStore* store, const char* title, const std::uint8_t* pngBytes,
    std::size_t pngLength, const char* sourceJson) {
    return abiCall<char*>(nullptr, [&] {
        if (!pngBytes && pngLength) throw std::invalid_argument("PNG bytes are missing");
        return returnBuffer(storeRef(store).addImagePngItem(optionalString(title),
            std::span<const std::uint8_t>(pngBytes, pngLength), optionalString(sourceJson)));
    });
}

char* suira_store_list_json(suira::NativeStore* store, const char* kind, const char* query, int limit) {
    return abiCall<char*>(nullptr, [&] {
        return returnBuffer(storeRef(store).listItemsJson(optionalString(kind), optionalString(query), limit));
    });
}

char* suira_store_get_json(suira::NativeStore* store, const char* id) {
    return abiCall<char*>(nullptr, [&]() -> char* {
        const auto json = storeRef(store).getItemJson(optionalString(id));
        return json.empty() ? nullptr : returnBuffer(json);
    });
}

int suira_store_remove(suira::NativeStore* store, const char* id) {
    return abiCall(-1, [&] { return storeRef(store).removeItem(optionalString(id)) ? 1 : 0; });
}

int suira_store_toggle_pin(suira::NativeStore* store, const char* id) {
    return abiCall(-1, [&] {
        const auto state = storeRef(store).togglePin(optionalString(id));
        return state ? static_cast<int>(*state) : -1;
    });
}

char* suira_store_get_settings(suira::NativeStore* store) {
    return abiCall<char*>(nullptr, [&] { return returnBuffer(storeRef(store).getSettingsJson()); });
}

char* suira_store_update_settings(suira::NativeStore* store, const char* patch) {
    return abiCall<char*>(nullptr, [&] {
        return returnBuffer(storeRef(store).updateSettingsJson(optionalString(patch)));
    });
}

std::int64_t suira_store_count(suira::NativeStore* store) {
    return abiCall<std::int64_t>(-1, [&] { return storeRef(store).itemCount(); });
}

int suira_store_load_dpapi_key(const wchar_t* keyPath, std::uint8_t* outKey) {
    return abiCall(0, [&] {
        if (!keyPath || !suira::loadOrCreateDpapiKey(keyPath, outKey)) {
            throw std::runtime_error("Cannot load or create the DPAPI data key");
        }
        return 1;
    });
}

int suira_store_select_workspace_key(const wchar_t* userDataDir, std::uint8_t* outKey, int allowCreate) {
    return abiCall(-1, [&] {
        if (!userDataDir || !outKey) throw std::invalid_argument("Missing workspace key arguments");
        return static_cast<int>(suira::selectWorkspaceKey(userDataDir, outKey, allowCreate != 0));
    });
}

char* suira_store_encrypt_envelope(const std::uint8_t* key32, const char* plaintext, std::size_t plaintextSize,
    const char* aad, std::size_t aadSize) {
    return abiCall<char*>(nullptr, [&] {
        return returnBuffer(suira::encryptEnvelope(key32, sizedString(plaintext, plaintextSize), sizedString(aad, aadSize)));
    });
}

char* suira_store_decrypt_envelope(const std::uint8_t* key32, const char* envelope, const char* aad,
    std::size_t aadSize, std::size_t* plaintextSize) {
    return abiCall<char*>(nullptr, [&]() -> char* {
        if (plaintextSize) *plaintextSize = 0;
        std::string plain;
        if (!suira::decryptEnvelope(key32, optionalString(envelope), sizedString(aad, aadSize), plain)) {
            throw std::runtime_error("AES-256-GCM authentication failed or envelope is invalid");
        }
        auto* buffer = returnBuffer(plain);
        if (plaintextSize) *plaintextSize = plain.size();
        return buffer;
    });
}

void suira_store_free(void* buffer) { std::free(buffer); }
const char* suira_store_last_error() { return lastError; }

}  // extern "C"
#endif
