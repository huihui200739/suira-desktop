#ifndef SUIRA_STORE_H
#define SUIRA_STORE_H

#include <array>
#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <optional>
#include <string>
#include <span>
#include <string_view>

struct sqlite3;

namespace suira {

// Uses the same base64-encoded, CurrentUser DPAPI blob as the Node KeyVault.
enum class WorkspaceKeyStatus { loaded, created, missing, invalid, legacyPending };
bool loadExistingDpapiKey(const std::wstring& keyPath, std::uint8_t outKey[32]);
bool loadOrCreateDpapiKey(const std::wstring& keyPath, std::uint8_t outKey[32]);
// Native startup uses this one key path. Missing keys are only created for a new profile.
WorkspaceKeyStatus selectWorkspaceKey(const std::filesystem::path& userDataDir,
    std::uint8_t outKey[32], bool allowCreate);

std::string encryptEnvelope(const std::uint8_t* key32, std::string_view plaintextUtf8,
    std::string_view aadUtf8 = {});
bool decryptEnvelope(const std::uint8_t* key32, std::string_view envelopeJson,
    std::string_view aadUtf8, std::string& outPlaintext);

// Use one instance from one thread at a time. Storage and input errors throw.
class NativeStore {
public:
    NativeStore() = default;
    ~NativeStore();
    NativeStore(const NativeStore&) = delete;
    NativeStore& operator=(const NativeStore&) = delete;

    // The mode must match an existing library. A key is required for encrypted writes.
    void open(const std::wstring& dbPath, const std::uint8_t* key32, bool encryptContent);
    void close() noexcept;

    std::string addTextItem(std::string_view title, std::string_view text,
        std::string_view kind = "text", std::string_view sourceJson = {});
    std::string addImageItem(std::string_view title, std::string_view filePath,
        std::string_view metaJson = {}, std::string_view sourceJson = {});
    // Checks PNG header dimensions, writes into the configured image directory, then indexes in SQLite.
    std::string addImagePngItem(std::string_view title, std::span<const std::uint8_t> pngBytes,
        std::string_view sourceJson = {});
    std::string listItemsJson(std::string_view kindFilter = {}, std::string_view query = {},
        int limit = 80) const;
    std::string getItemJson(std::string_view id) const;
    bool removeItem(std::string_view id);
    std::optional<bool> togglePin(std::string_view id);

    // Reads and shallow-merges the persisted settings object.
    std::string getSettingsJson() const;
    std::string updateSettingsJson(std::string_view patchJson);
    std::int64_t itemCount() const;

private:
    sqlite3* database() const;
    void checkWriteMode() const;
    std::filesystem::path resolveImageStorageDir() const;
    std::string addItem(std::string_view title, std::string_view text, std::string_view kind,
        std::string_view filePath, std::string_view metaJson, std::string_view sourceJson);

    sqlite3* db_ = nullptr;
    std::filesystem::path databasePath_;
    std::array<std::uint8_t, 32> key_{};
    bool hasKey_ = false;
    bool encrypted_ = false;
};

}  // namespace suira

#ifdef SUIRA_STORE_DLL
extern "C" {
// Strings are UTF-8 except paths. Free returned buffers with suira_store_free.
// Pointer returns are null on failure (or a missing item); inspect last_error for details.
__declspec(dllexport) suira::NativeStore* suira_store_open(
    const wchar_t* dbPath, const std::uint8_t* key32, int encryptContent);
__declspec(dllexport) void suira_store_close(suira::NativeStore* store);
__declspec(dllexport) char* suira_store_add_text(suira::NativeStore* store, const char* title,
    const char* text, const char* kind, const char* sourceJson);
__declspec(dllexport) char* suira_store_add_image(suira::NativeStore* store, const char* title,
    const char* filePath, const char* metaJson, const char* sourceJson);
__declspec(dllexport) char* suira_store_add_png(suira::NativeStore* store, const char* title,
    const std::uint8_t* pngBytes, std::size_t pngLength, const char* sourceJson);
__declspec(dllexport) char* suira_store_list_json(suira::NativeStore* store, const char* kind,
    const char* query, int limit);
__declspec(dllexport) char* suira_store_get_json(suira::NativeStore* store, const char* id);
// Returns -1 on failure, otherwise 1 for removed, or 0 for missing.
__declspec(dllexport) int suira_store_remove(suira::NativeStore* store, const char* id);
// Returns -1 on failure or missing, otherwise the new pin state (0 or 1).
__declspec(dllexport) int suira_store_toggle_pin(suira::NativeStore* store, const char* id);
__declspec(dllexport) char* suira_store_get_settings(suira::NativeStore* store);
__declspec(dllexport) char* suira_store_update_settings(suira::NativeStore* store, const char* patch);
__declspec(dllexport) std::int64_t suira_store_count(suira::NativeStore* store);
__declspec(dllexport) int suira_store_load_dpapi_key(const wchar_t* keyPath, std::uint8_t* outKey);
// Returns the numeric WorkspaceKeyStatus value, or -1 when arguments are invalid.
__declspec(dllexport) int suira_store_select_workspace_key(const wchar_t* userDataDir,
    std::uint8_t* outKey, int allowCreate);
__declspec(dllexport) char* suira_store_encrypt_envelope(const std::uint8_t* key32,
    const char* plaintext, std::size_t plaintextSize, const char* aad, std::size_t aadSize);
__declspec(dllexport) char* suira_store_decrypt_envelope(const std::uint8_t* key32,
    const char* envelope, const char* aad, std::size_t aadSize, std::size_t* plaintextSize);
__declspec(dllexport) void suira_store_free(void* buffer);
// The message is valid until the next call on this thread.
__declspec(dllexport) const char* suira_store_last_error();
}
#endif

#endif
