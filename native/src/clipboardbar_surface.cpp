#include "suira_clipboardbar.h"

#include <d2d1_1.h>
#include <d3d11.h>
#include <dcomp.h>
#include <dwmapi.h>
#include <dwrite.h>
#include <dxgi1_2.h>
#include <wincodec.h>
#include <windowsx.h>
#include <wrl/client.h>

#include <algorithm>
#include <array>
#include <charconv>
#include <cmath>
#include <cstring>
#include <limits>
#include <list>
#include <unordered_map>
#include <utility>

#pragma comment(lib, "dcomp.lib")

namespace suira::clipboardbar {
namespace {

using Microsoft::WRL::ComPtr;

constexpr float kPadding = 12;
constexpr float kGap = 10;
constexpr float kHorizontalCard = 218;
constexpr float kVerticalCard = 142;
constexpr std::size_t kOverscan = 2;
constexpr auto kPixelFormat = DXGI_FORMAT_B8G8R8A8_UNORM;
constexpr D2D1_PIXEL_FORMAT kD2dFormat{kPixelFormat, D2D1_ALPHA_MODE_PREMULTIPLIED};

constexpr std::array kFilters{
    ItemFilter::All, ItemFilter::Text, ItemFilter::Image, ItemFilter::Link, ItemFilter::Pinned};
constexpr std::array<std::wstring_view, kFilters.size()> kFilterLabels{
    L"全部", L"文字", L"图片", L"链接", L"收藏"};

struct Layout {
    D2D1_RECT_F search;
    D2D1_RECT_F filters;
    D2D1_RECT_F content;
    bool horizontal;

    Layout(float width, float height, LayoutOrientation orientation)
        : search{12, 10, 0, 42}, filters{}, content{},
          horizontal(orientation == LayoutOrientation::Horizontal) {
        const bool singleRow = width >= 576;
        const float right = std::max(kPadding, width - kPadding);
        search.right = singleRow ? right - 300 : right;
        filters = singleRow ? D2D1::RectF(right - 288, 10, right, 42)
                            : D2D1::RectF(kPadding, 48, right, 76);
        const float top = filters.bottom + kPadding;
        content = D2D1::RectF(kPadding, top, right, std::max(top, height - kPadding));
    }

    float cardLength() const { return horizontal ? kHorizontalCard : kVerticalCard; }
    float stride() const { return cardLength() + kGap; }
    float extent() const {
        if (content.right <= content.left || content.bottom <= content.top) return 0;
        return horizontal ? content.right - content.left : content.bottom - content.top;
    }
    D2D1_RECT_F card(std::size_t index, float offset) const {
        const float start = static_cast<float>(index) * stride() - offset;
        if (horizontal) {
            return D2D1::RectF(content.left + start, content.top,
                content.left + start + cardLength(), content.bottom);
        }
        return D2D1::RectF(content.left, content.top + start,
            content.right, content.top + start + cardLength());
    }
    D2D1_RECT_F tab(std::size_t index) const {
        const float width = (filters.right - filters.left) / static_cast<float>(kFilters.size());
        const float left = filters.left + width * static_cast<float>(index);
        return D2D1::RectF(left, filters.top, left + std::max(0.0f, width - 3), filters.bottom);
    }
};

bool contains(D2D1_RECT_F rect, float x, float y) {
    return x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
}

D2D1_RECT_F selectionBadge(D2D1_RECT_F card) {
    return D2D1::RectF(card.right - 29, card.top + 10, card.right - 9, card.top + 30);
}

D2D1_RECT_F pinBadge(D2D1_RECT_F card) {
    return D2D1::RectF(card.right - 66, card.top + 10, card.right - 33, card.top + 30);
}

struct InvalidJson {};

int textLength(std::size_t length) {
    return static_cast<int>(std::min(length, static_cast<std::size_t>((std::numeric_limits<int>::max)())));
}

std::wstring fromUtf8(std::string_view value) {
    if (value.empty()) return {};
    const int length = textLength(value.size());
    if (static_cast<std::size_t>(length) != value.size()) throw InvalidJson{};
    const int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), length, nullptr, 0);
    if (!size) throw InvalidJson{};
    std::wstring result(static_cast<std::size_t>(size), L'\0');
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), length, result.data(), size)) {
        throw InvalidJson{};
    }
    return result;
}

std::string toUtf8(std::wstring_view value) {
    if (value.empty()) return {};
    const int length = textLength(value.size());
    const int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS,
        value.data(), length, nullptr, 0, nullptr, nullptr);
    if (!size) throw InvalidJson{};
    std::string result(static_cast<std::size_t>(size), '\0');
    if (!WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS,
        value.data(), length, result.data(), size, nullptr, nullptr)) throw InvalidJson{};
    return result;
}

class ItemJsonReader {
public:
    explicit ItemJsonReader(std::string_view json) : remaining_(json) {}

    std::vector<ClipboardItem> read() {
        expect('[');
        std::vector<ClipboardItem> items;
        if (!take(']')) {
            do { items.push_back(item()); } while (take(','));
            expect(']');
        }
        if (peek() != '\0' || !remaining_.empty()) throw InvalidJson{};
        return items;
    }

private:
    char peek() {
        const auto first = remaining_.find_first_not_of(" \t\r\n");
        remaining_.remove_prefix(first == std::string_view::npos ? remaining_.size() : first);
        return remaining_.empty() ? '\0' : remaining_.front();
    }

    bool take(char token) {
        if (peek() != token || remaining_.empty()) return false;
        remaining_.remove_prefix(1);
        return true;
    }

    void expect(char token) {
        if (!take(token)) throw InvalidJson{};
    }

    void literal(std::string_view token) {
        if (!remaining_.starts_with(token)) throw InvalidJson{};
        remaining_.remove_prefix(token.size());
    }

    wchar_t hexUnit() {
        if (remaining_.size() < 4) throw InvalidJson{};
        unsigned value = 0;
        const auto last = remaining_.data() + 4;
        const auto result = std::from_chars(remaining_.data(), last, value, 16);
        if (result.ec != std::errc{} || result.ptr != last) throw InvalidJson{};
        remaining_.remove_prefix(4);
        return static_cast<wchar_t>(value);
    }

    std::wstring string() {
        expect('"');
        std::wstring value;
        while (!remaining_.empty()) {
            const auto end = remaining_.find_first_of("\"\\");
            if (end == std::string_view::npos) throw InvalidJson{};
            const auto span = remaining_.substr(0, end);
            for (const unsigned char byte : span) {
                if (byte < 0x20) throw InvalidJson{};
            }
            value += fromUtf8(span);
            const char marker = remaining_[end];
            remaining_.remove_prefix(end + 1);
            if (marker == '"') return value;
            if (remaining_.empty()) throw InvalidJson{};
            const char escape = remaining_.front();
            remaining_.remove_prefix(1);
            switch (escape) {
            case '"': case '\\': case '/': value += static_cast<wchar_t>(escape); break;
            case 'b': value += L'\b'; break;
            case 'f': value += L'\f'; break;
            case 'n': value += L'\n'; break;
            case 'r': value += L'\r'; break;
            case 't': value += L'\t'; break;
            case 'u': {
                const auto unit = hexUnit();
                if (unit >= 0xD800 && unit <= 0xDBFF) {
                    literal("\\u");
                    const auto low = hexUnit();
                    if (low < 0xDC00 || low > 0xDFFF) throw InvalidJson{};
                    value += unit;
                    value += low;
                } else {
                    if (unit >= 0xDC00 && unit <= 0xDFFF) throw InvalidJson{};
                    value += unit;
                }
                break;
            }
            default: throw InvalidJson{};
            }
        }
        throw InvalidJson{};
    }

    static bool digit(char value) { return value >= '0' && value <= '9'; }

    std::string_view number() {
        const auto has = [this](std::size_t at, char token) {
            return at < remaining_.size() && remaining_[at] == token;
        };
        const auto digits = [this](std::size_t& at) {
            const auto start = at;
            while (at < remaining_.size() && digit(remaining_[at])) ++at;
            if (at == start) throw InvalidJson{};
        };
        std::size_t at = has(0, '-') ? 1 : 0;
        if (has(at, '0')) ++at;
        else digits(at);
        if (has(at, '.')) digits(++at);
        if (has(at, 'e') || has(at, 'E')) {
            ++at;
            if (has(at, '+') || has(at, '-')) ++at;
            digits(at);
        }
        const auto result = remaining_.substr(0, at);
        remaining_.remove_prefix(at);
        return result;
    }

    template<typename Field>
    void object(Field field) {
        expect('{');
        if (take('}')) return;
        do {
            const auto key = string();
            expect(':');
            field(key);
        } while (take(','));
        expect('}');
    }

    void skip(unsigned depth = 0) {
        if (depth == 64) throw InvalidJson{};
        const char token = peek();
        switch (token) {
        case '{': object([&](const std::wstring&) { skip(depth + 1); }); break;
        case '[':
            expect('[');
            if (take(']')) break;
            do { skip(depth + 1); } while (take(','));
            expect(']');
            break;
        case '"': string(); break;
        case 't': literal("true"); break;
        case 'f': literal("false"); break;
        case 'n': literal("null"); break;
        default: number(); break;
        }
    }

    ClipboardItem item() {
        ClipboardItem result;
        std::wstring sourceApp;
        object([&](const std::wstring& key) {
            const auto token = peek();
            if (key == L"source" && token == '{') {
                object([&](const std::wstring& sourceKey) {
                    if (sourceKey == L"appName" && peek() == '"') sourceApp = string();
                    else skip();
                });
                return;
            }
            if (token == '"') {
                auto value = string();
                if (key == L"id") result.id = toUtf8(value);
                else if (key == L"kind") result.kind = toUtf8(value);
                else if (key == L"title") result.title = std::move(value);
                else if (key == L"text") result.text = std::move(value);
                else if (key == L"filePath") result.filePath = std::move(value);
                else if (key == L"sourceApp") result.sourceApp = std::move(value);
            } else if (key == L"updatedAt" && (token == '-' || digit(token))) {
                const auto value = number();
                const auto last = value.data() + value.size();
                std::int64_t timestamp = 0;
                const auto parsed = std::from_chars(value.data(), last, timestamp);
                if (parsed.ec == std::errc{} && parsed.ptr == last) result.updatedAt = timestamp;
            } else if (key == L"pinned" && (token == 't' || token == 'f')) {
                result.pinned = token == 't';
                literal(result.pinned ? "true" : "false");
            } else {
                skip();
            }
        });
        if (result.sourceApp.empty()) result.sourceApp = std::move(sourceApp);
        if (result.kind.empty()) result.kind = "text";
        return result;
    }

    std::string_view remaining_;
};

bool matchesFilter(const ClipboardItem& item, ItemFilter filter) {
    switch (filter) {
    case ItemFilter::All: return true;
    case ItemFilter::Text: return item.kind == "text";
    case ItemFilter::Image: return item.kind == "image";
    case ItemFilter::Link: return item.kind == "link";
    case ItemFilter::Pinned: return item.pinned;
    }
    return false;
}

bool includesIgnoreCase(std::wstring_view value, std::wstring_view query) {
    return !value.empty() && FindStringOrdinal(FIND_FROMSTART, value.data(), textLength(value.size()),
        query.data(), textLength(query.size()), TRUE) >= 0;
}

class ComApartment {
public:
    ComApartment() : result_(CoInitializeEx(nullptr, COINIT_MULTITHREADED)) {}
    ~ComApartment() { if (SUCCEEDED(result_)) CoUninitialize(); }
    bool ready() const { return SUCCEEDED(result_) || result_ == RPC_E_CHANGED_MODE; }

private:
    HRESULT result_;
};

Thumbnail decodeThumbnail(const std::wstring& path, std::size_t budget) {
    if (path.empty() || path.find(L'\0') != std::wstring::npos || budget < 4) return {};
    const ComApartment apartment;
    if (!apartment.ready()) return {};
    ComPtr<IWICImagingFactory> factory;
    ComPtr<IWICBitmapDecoder> decoder;
    ComPtr<IWICBitmapFrameDecode> frame;
    if (FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
            IID_PPV_ARGS(&factory))) ||
        FAILED(factory->CreateDecoderFromFilename(path.c_str(), nullptr, GENERIC_READ,
            WICDecodeMetadataCacheOnDemand, &decoder)) ||
        FAILED(decoder->GetFrame(0, &frame))) return {};

    UINT width = 0;
    UINT height = 0;
    if (FAILED(frame->GetSize(&width, &height)) || !width || !height) return {};
    const double ratio = std::min({1.0, 220.0 / width, 140.0 / height});
    const UINT scaledWidth = std::max(1u, static_cast<UINT>(std::round(width * ratio)));
    const UINT scaledHeight = std::max(1u, static_cast<UINT>(std::round(height * ratio)));
    const UINT stride = scaledWidth * 4;
    const UINT size = stride * scaledHeight;
    if (size > budget) return {};

    IWICBitmapSource* source = frame.Get();
    ComPtr<IWICBitmapScaler> scaler;
    if (scaledWidth != width || scaledHeight != height) {
        if (FAILED(factory->CreateBitmapScaler(&scaler)) ||
            FAILED(scaler->Initialize(source, scaledWidth, scaledHeight, WICBitmapInterpolationModeFant))) return {};
        source = scaler.Get();
    }

    ComPtr<IWICFormatConverter> converter;
    if (FAILED(factory->CreateFormatConverter(&converter)) ||
        FAILED(converter->Initialize(source, GUID_WICPixelFormat32bppPBGRA, WICBitmapDitherTypeNone,
            nullptr, 0, WICBitmapPaletteTypeCustom))) return {};

    Thumbnail thumbnail{scaledWidth, scaledHeight, std::vector<std::uint8_t>(size)};
    if (FAILED(converter->CopyPixels(nullptr, stride, size, thumbnail.pixels.data()))) return {};
    return thumbnail;
}

void dispatchItem(const std::function<void(const ClipboardItem&)>& callback, const ClipboardItem* item) {
    if (!callback || !item) return;
    const ClipboardItem snapshot = *item;
    const auto dispatch = callback;
    dispatch(snapshot);
}

} // namespace

struct ThumbnailCache::State {
    using Entry = std::pair<std::wstring, Thumbnail>;
    using Order = std::list<Entry>;

    std::size_t maxEntries;
    std::size_t maxBytes;
    std::size_t bytes = 0;
    Order order;
    std::unordered_map<std::wstring, Order::iterator> byPath;

    State(std::size_t entryLimit, std::size_t byteLimit) : maxEntries(entryLimit), maxBytes(byteLimit) {}
};

ThumbnailCache::ThumbnailCache(std::size_t maxEntries, std::size_t maxBytes)
    : state_(std::make_unique<State>(maxEntries, maxBytes)) {}

ThumbnailCache::~ThumbnailCache() = default;

const Thumbnail* ThumbnailCache::get(const std::wstring& path) {
    auto& cache = *state_;
    const auto found = cache.byPath.find(path);
    if (found != cache.byPath.end()) {
        cache.order.splice(cache.order.begin(), cache.order, found->second);
        return &found->second->second;
    }
    if (!cache.maxEntries) return nullptr;
    auto thumbnail = decodeThumbnail(path, cache.maxBytes);
    if (thumbnail.pixels.empty()) return nullptr;
    const auto size = thumbnail.pixels.size();
    while (cache.order.size() >= cache.maxEntries || cache.bytes > cache.maxBytes - size) {
        const auto& oldest = cache.order.back();
        cache.bytes -= oldest.second.pixels.size();
        cache.byPath.erase(oldest.first);
        cache.order.pop_back();
    }
    cache.order.emplace_front(path, std::move(thumbnail));
    try {
        cache.byPath.emplace(cache.order.front().first, cache.order.begin());
    } catch (...) {
        cache.order.pop_front();
        throw;
    }
    cache.bytes += size;
    return &cache.order.front().second;
}

bool ThumbnailCache::contains(const std::wstring& path) const { return state_->byPath.contains(path); }
std::size_t ThumbnailCache::entries() const noexcept { return state_->order.size(); }
std::size_t ThumbnailCache::decodedBytes() const noexcept { return state_->bytes; }

void ThumbnailCache::clear() noexcept {
    state_->byPath.clear();
    state_->order.clear();
    state_->bytes = 0;
}

void ClipboardBarEngine::setItems(std::vector<ClipboardItem> items) {
    const auto current = selectedId();
    std::unordered_set<std::string> ids;
    ids.reserve(items.size());
    for (const auto& item : items) {
        if (!item.id.empty()) ids.insert(item.id);
    }
    items_ = std::move(items);
    ids_ = std::move(ids);
    std::erase_if(multiSelected_, [&](const std::string& id) { return !ids_.contains(id); });
    rebuildFilter(current);
}

bool ClipboardBarEngine::setItemsFromJson(std::string_view json) {
    try {
        setItems(ItemJsonReader(json).read());
        return true;
    } catch (const InvalidJson&) {
        return false;
    }
}

std::string ClipboardBarEngine::selectedId() const {
    return selected_ ? itemAt(*selected_)->id : std::string{};
}

void ClipboardBarEngine::rebuildFilter(const std::string& preserveId) {
    filtered_.clear();
    filtered_.reserve(items_.size());
    selected_.reset();
    const auto first = query_.find_first_not_of(L" \t\r\n");
    const auto query = first == std::wstring::npos ? std::wstring_view{} :
        std::wstring_view(query_).substr(first, query_.find_last_not_of(L" \t\r\n") - first + 1);
    for (std::size_t index = 0; index < items_.size(); ++index) {
        const auto& item = items_[index];
        if (!matchesFilter(item, filter_)) continue;
        if (!query.empty() && !includesIgnoreCase(item.title, query) &&
            !includesIgnoreCase(item.text, query) && !includesIgnoreCase(item.sourceApp, query) &&
            !includesIgnoreCase(item.filePath, query)) continue;
        if (!selected_ && !preserveId.empty() && item.id == preserveId) selected_ = filtered_.size();
        filtered_.push_back(index);
    }
    if (!selected_) {
        scrollOffset_ = 0;
        if (!filtered_.empty()) selected_ = 0;
    }
    setScrollOffset(scrollOffset_);
    ensureSelectedVisible();
}

void ClipboardBarEngine::setFilter(ItemFilter filter) {
    if (filter == filter_) return;
    filter_ = filter;
    rebuildFilter(selectedId());
}

void ClipboardBarEngine::setQuery(std::wstring query) {
    if (query == query_) return;
    query_ = std::move(query);
    rebuildFilter(selectedId());
}

void ClipboardBarEngine::setViewport(float width, float height) {
    width = std::isfinite(width) ? std::max(0.0f, width) : 0;
    height = std::isfinite(height) ? std::max(0.0f, height) : 0;
    if (width == width_ && height == height_) return;
    width_ = width;
    height_ = height;
    setScrollOffset(scrollOffset_);
}

void ClipboardBarEngine::setOrientation(LayoutOrientation orientation) {
    if (orientation == orientation_) return;
    orientation_ = orientation;
    scrollOffset_ = 0;
    ensureSelectedVisible();
}

float ClipboardBarEngine::maxScroll() const noexcept {
    const Layout layout(width_, height_, orientation_);
    if (filtered_.empty() || layout.extent() <= 0) return 0;
    const float total = static_cast<float>(filtered_.size() - 1) * layout.stride() + layout.cardLength();
    return std::max(0.0f, total - layout.extent());
}

void ClipboardBarEngine::setScrollOffset(float offset) {
    scrollOffset_ = std::isnan(offset) ? scrollOffset_ : std::clamp(offset, 0.0f, maxScroll());
}

void ClipboardBarEngine::scrollBy(float delta) { setScrollOffset(scrollOffset_ + delta); }

const ClipboardItem* ClipboardBarEngine::itemAt(std::size_t index) const noexcept {
    return index < filtered_.size() ? &items_[filtered_[index]] : nullptr;
}

VisibleRange ClipboardBarEngine::computeVisibleRange() const noexcept {
    const Layout layout(width_, height_, orientation_);
    if (filtered_.empty() || layout.extent() <= 0) return {};
    const auto first = static_cast<std::size_t>(
        std::max(0.0f, std::floor((scrollOffset_ - layout.cardLength()) / layout.stride()) + 1));
    const auto last = static_cast<std::size_t>(std::min(static_cast<double>(filtered_.size()),
        std::ceil((static_cast<double>(scrollOffset_) + layout.extent()) / layout.stride())));
    const auto paddedFirst = first - std::min(first, kOverscan);
    const auto paddedLast = last + std::min(filtered_.size() - last, kOverscan);
    return {paddedFirst, paddedLast, paddedLast - paddedFirst};
}

std::optional<std::size_t> ClipboardBarEngine::hitTestCard(float x, float y) const noexcept {
    const Layout layout(width_, height_, orientation_);
    if (!contains(layout.content, x, y)) return std::nullopt;
    const float cursor = layout.horizontal ? x - layout.content.left : y - layout.content.top;
    const auto index = static_cast<std::size_t>((cursor + scrollOffset_) / layout.stride());
    if (index >= filtered_.size() || !contains(layout.card(index, scrollOffset_), x, y)) return std::nullopt;
    return index;
}

void ClipboardBarEngine::selectIndex(std::size_t index) {
    if (index >= filtered_.size()) return;
    selected_ = index;
    ensureSelectedVisible();
}

void ClipboardBarEngine::moveSelection(std::ptrdiff_t delta) {
    if (filtered_.empty()) return;
    if (!selected_) {
        selectIndex(delta < 0 ? filtered_.size() - 1 : 0);
        return;
    }
    const auto current = *selected_;
    if (delta < 0) {
        const auto distance = static_cast<std::size_t>(-(delta + 1)) + 1;
        selectIndex(current - std::min(current, distance));
    } else {
        const auto distance = static_cast<std::size_t>(delta);
        selectIndex(current + std::min(filtered_.size() - 1 - current, distance));
    }
}

void ClipboardBarEngine::home() { selectIndex(0); }
void ClipboardBarEngine::end() { if (!filtered_.empty()) selectIndex(filtered_.size() - 1); }

void ClipboardBarEngine::ensureSelectedVisible() {
    if (!selected_) return;
    const Layout layout(width_, height_, orientation_);
    const float extent = layout.extent();
    if (extent <= 0) return;
    const float start = static_cast<float>(*selected_) * layout.stride();
    const float endOffset = start + layout.cardLength() - extent;
    if (start < scrollOffset_ || layout.cardLength() > extent) setScrollOffset(start);
    else if (endOffset > scrollOffset_) setScrollOffset(endOffset);
}

bool ClipboardBarEngine::toggleMultiSelect(const std::string& id) {
    if (!ids_.contains(id) || multiSelected_.erase(id)) return false;
    multiSelected_.insert(id);
    return true;
}

bool ClipboardBarEngine::isMultiSelected(const std::string& id) const { return multiSelected_.contains(id); }

void ClipboardBarEngine::toggleSelectedPin() {
    if (selected_) dispatchItem(onPinToggle, itemAt(*selected_));
}

bool ClipboardBarEngine::handleKey(unsigned virtualKey) {
    const auto* item = selected_ ? itemAt(*selected_) : nullptr;
    switch (virtualKey) {
    case VK_LEFT: case VK_UP: moveSelection(-1); return true;
    case VK_RIGHT: case VK_DOWN: moveSelection(1); return true;
    case VK_HOME: home(); return true;
    case VK_END: end(); return true;
    case VK_RETURN: dispatchItem(onPaste, item); return true;
    case VK_SPACE: if (item) toggleMultiSelect(item->id); return true;
    case VK_DELETE: dispatchItem(onDelete, item); return true;
    case VK_ESCAPE: {
        const auto dismiss = onDismiss;
        if (dismiss) dismiss();
        return true;
    }
    default: return false;
    }
}

namespace {

struct Palette {
    unsigned surface;
    unsigned field;
    unsigned card;
    unsigned border;
    unsigned text;
    unsigned muted;
    unsigned accent;
    unsigned accentFill;
};

constexpr Palette colors(Theme theme) {
    if (theme == Theme::Dark) {
        return {0x111113, 0x18191B, 0x212225, 0x363A3F, 0xEDEEF0, 0xB0B4BA, 0x70B8FF, 0x0D2847};
    }
    return {0xFCFCFD, 0xF9F9FB, 0xFFFFFF, 0xD9D9E0, 0x1C2024, 0x60646C, 0x0D74CE, 0xE6F4FE};
}

D2D1_COLOR_F color(unsigned value, float alpha = 1.0f) { return D2D1::ColorF(value, alpha); }

D2D1_RECT_F inset(D2D1_RECT_F bounds, float x, float y) {
    return D2D1::RectF(bounds.left + x, bounds.top + y, bounds.right - x, bounds.bottom - y);
}

D2D1_RECT_F line(D2D1_RECT_F bounds, float y, float height) {
    return D2D1::RectF(bounds.left, bounds.top + y, bounds.right, bounds.top + y + height);
}

std::wstring_view kindLabel(const ClipboardItem& item) {
    if (item.kind == "image") return L"图片";
    if (item.kind == "link") return L"链接";
    if (item.kind == "files") return L"文件";
    return L"文字";
}

class CardPainter {
public:
    HRESULT initialize() {
        HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &d3d, nullptr, &immediate);
        if (FAILED(hr)) {
            hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr,
                D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION,
                d3d.ReleaseAndGetAddressOf(), nullptr, immediate.ReleaseAndGetAddressOf());
        }
        if (FAILED(hr)) return hr;
        hr = d3d.As(&dxgi);
        if (FAILED(hr)) return hr;
        ComPtr<ID2D1Factory1> factory;
        hr = D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, factory.GetAddressOf());
        if (FAILED(hr)) return hr;
        ComPtr<ID2D1Device> device;
        hr = factory->CreateDevice(dxgi.Get(), &device);
        if (FAILED(hr)) return hr;
        hr = device->CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE, &context);
        if (FAILED(hr)) return hr;
        context->SetDpi(96, 96);
        hr = context->CreateSolidColorBrush(color(0), &brush_);
        if (FAILED(hr)) return hr;
        ComPtr<IDWriteFactory> write;
        hr = DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory),
            reinterpret_cast<IUnknown**>(write.GetAddressOf()));
        if (FAILED(hr)) return hr;
        hr = createFormat(write.Get(), 12, DWRITE_FONT_WEIGHT_NORMAL, false, false, small_);
        if (FAILED(hr)) return hr;
        hr = createFormat(write.Get(), 12, DWRITE_FONT_WEIGHT_SEMI_BOLD, false, true, badge_);
        if (FAILED(hr)) return hr;
        hr = createFormat(write.Get(), 14, DWRITE_FONT_WEIGHT_SEMI_BOLD, false, false, title_);
        if (FAILED(hr)) return hr;
        return createFormat(write.Get(), 13, DWRITE_FONT_WEIGHT_NORMAL, true, false, preview_);
    }

    HRESULT setTarget(IUnknown* buffer) {
        ComPtr<IDXGISurface> surface;
        auto hr = buffer->QueryInterface(IID_PPV_ARGS(&surface));
        if (FAILED(hr)) return hr;
        const auto properties = D2D1::BitmapProperties1(
            D2D1_BITMAP_OPTIONS_TARGET | D2D1_BITMAP_OPTIONS_CANNOT_DRAW, kD2dFormat, 96, 96);
        ComPtr<ID2D1Bitmap1> bitmap;
        hr = context->CreateBitmapFromDxgiSurface(surface.Get(), &properties, &bitmap);
        if (SUCCEEDED(hr)) context->SetTarget(bitmap.Get());
        return hr;
    }

    HRESULT paint(const ClipboardBarEngine& engine, Theme theme, VisibleRange range, bool live) {
        const auto palette = colors(theme);
        const float width = engine.viewportWidth();
        const float height = engine.viewportHeight();
        const Layout layout(width, height, engine.orientation());
        const auto viewport = D2D1::RectF(0, 0, width, height);
        context->BeginDraw();
        context->SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
        context->PushAxisAlignedClip(viewport, D2D1_ANTIALIAS_MODE_ALIASED);
        context->Clear(live ? color(0, 0) : color(palette.surface));
        fill(viewport, 12, palette.surface, live ? 0.78f : 1.0f);
        fill(layout.search, 7, palette.field);
        outline(layout.search, 7, palette.border);
        if (!live) {
            const bool empty = engine.query().empty();
            drawText(empty ? std::wstring_view(L"搜索剪贴板") : std::wstring_view(engine.query()),
                inset(layout.search, 10, 7), small_.Get(), empty ? palette.muted : palette.text);
        }
        for (std::size_t index = 0; index < kFilters.size(); ++index) {
            const auto tab = layout.tab(index);
            const bool active = kFilters[index] == engine.filter();
            fill(tab, 7, active ? palette.accentFill : palette.field);
            if (active) outline(tab, 7, palette.accent);
            drawText(kFilterLabels[index], tab, badge_.Get(), active ? palette.accent : palette.muted);
        }
        if (layout.extent() > 0) {
            context->PushAxisAlignedClip(layout.content, D2D1_ANTIALIAS_MODE_ALIASED);
            if (!engine.itemCount()) {
                drawText(engine.query().empty() && engine.filter() == ItemFilter::All
                        ? L"还没有剪贴板记录" : L"没有符合条件的记录",
                    line(inset(layout.content, 8, 0), 12, 24), preview_.Get(), palette.muted);
            }
            for (auto index = range.first; index < range.last; ++index) {
                const auto& item = *engine.itemAt(index);
                drawCard(item, layout.card(index, engine.scrollOffset()), palette,
                    engine.selectedIndex() == index, engine.isMultiSelected(item.id));
            }
            context->PopAxisAlignedClip();
        }
        context->PopAxisAlignedClip();
        return context->EndDraw();
    }

    ComPtr<ID3D11Device> d3d;
    ComPtr<ID3D11DeviceContext> immediate;
    ComPtr<IDXGIDevice> dxgi;
    ComPtr<ID2D1DeviceContext> context;

private:
    static HRESULT createFormat(IDWriteFactory* factory, float size, DWRITE_FONT_WEIGHT weight,
        bool wrap, bool centered, ComPtr<IDWriteTextFormat>& format) {
        auto hr = factory->CreateTextFormat(L"Segoe UI", nullptr, weight,
            DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_STRETCH_NORMAL, size, L"zh-CN", &format);
        if (FAILED(hr)) return hr;
        hr = format->SetWordWrapping(wrap ? DWRITE_WORD_WRAPPING_WRAP : DWRITE_WORD_WRAPPING_NO_WRAP);
        if (FAILED(hr) || !centered) return hr;
        hr = format->SetTextAlignment(DWRITE_TEXT_ALIGNMENT_CENTER);
        if (FAILED(hr)) return hr;
        return format->SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER);
    }

    void fill(D2D1_RECT_F bounds, float radius, unsigned value, float alpha = 1.0f) {
        if (bounds.right <= bounds.left || bounds.bottom <= bounds.top) return;
        brush_->SetColor(color(value, alpha));
        context->FillRoundedRectangle(D2D1::RoundedRect(bounds, radius, radius), brush_.Get());
    }

    void outline(D2D1_RECT_F bounds, float radius, unsigned value) {
        if (bounds.right <= bounds.left || bounds.bottom <= bounds.top) return;
        brush_->SetColor(color(value));
        context->DrawRoundedRectangle(D2D1::RoundedRect(bounds, radius, radius), brush_.Get());
    }

    void drawText(std::wstring_view text, D2D1_RECT_F bounds, IDWriteTextFormat* format, unsigned value) {
        if (text.empty() || bounds.right <= bounds.left || bounds.bottom <= bounds.top) return;
        // Bound text shaping even when a card holds an entire document.
        constexpr std::size_t maxPreviewUnits = 512;
        if (text.size() > maxPreviewUnits) {
            const auto last = text[maxPreviewUnits - 1];
            text.remove_suffix(text.size() - maxPreviewUnits + (last >= 0xD800 && last <= 0xDBFF ? 1 : 0));
        }
        brush_->SetColor(color(value));
        context->DrawText(text.data(), static_cast<UINT32>(text.size()), format, bounds,
            brush_.Get(), D2D1_DRAW_TEXT_OPTIONS_CLIP, DWRITE_MEASURING_MODE_NATURAL);
    }

    bool drawThumbnail(const std::wstring& path, D2D1_RECT_F bounds) {
        if (bounds.right <= bounds.left || bounds.bottom <= bounds.top) return false;
        const auto* thumb = thumbnails_.get(path);
        if (!thumb) return false;
        ComPtr<ID2D1Bitmap> image;
        const auto properties = D2D1::BitmapProperties(kD2dFormat, 96, 96);
        if (FAILED(context->CreateBitmap(D2D1::SizeU(thumb->width, thumb->height),
                thumb->pixels.data(), thumb->width * 4, &properties, &image))) return false;
        const auto width = static_cast<float>(thumb->width);
        const auto height = static_cast<float>(thumb->height);
        const auto scale = std::min((bounds.right - bounds.left) / width, (bounds.bottom - bounds.top) / height);
        const auto left = (bounds.left + bounds.right - width * scale) / 2;
        const auto top = (bounds.top + bounds.bottom - height * scale) / 2;
        const auto target = D2D1::RectF(left, top, left + width * scale, top + height * scale);
        context->DrawBitmap(image.Get(), target, 1.0f, D2D1_BITMAP_INTERPOLATION_MODE_LINEAR);
        return true;
    }

    void drawCard(const ClipboardItem& item, D2D1_RECT_F bounds,
        const Palette& palette, bool active, bool selected) {
        fill(bounds, 10, active || selected ? palette.accentFill : palette.card);
        outline(inset(bounds, 0.5f, 0.5f), 10, active || selected ? palette.accent : palette.border);
        context->PushAxisAlignedClip(bounds, D2D1_ANTIALIAS_MODE_ALIASED);
        auto body = inset(bounds, 11, 9);
        const auto kind = D2D1::RectF(body.left, body.top + 1, body.left + 36, body.top + 21);
        fill(kind, 5, palette.field);
        drawText(kindLabel(item), kind, badge_.Get(), palette.muted);

        const auto pin = pinBadge(bounds);
        if (item.pinned) fill(pin, 5, palette.accent);
        else outline(pin, 5, palette.border);
        drawText(L"收藏", pin, badge_.Get(),
            item.pinned ? (palette.surface == 0x111113 ? palette.surface : 0xFFFFFF) : palette.muted);
        const auto check = selectionBadge(bounds);
        if (selected) fill(check, 10, palette.accent);
        else outline(check, 10, palette.border);
        if (selected) drawText(L"✓", check, badge_.Get(),
            palette.surface == 0x111113 ? palette.surface : 0xFFFFFF);

        std::wstring_view title = item.title;
        if (title.empty() && item.kind == "image") title = kindLabel(item);
        const float titleHeight = title.empty() ? 0.0f : 23.0f;
        if (!title.empty()) drawText(title, line(body, 26, 20), title_.Get(), palette.text);

        if (!item.sourceApp.empty() && body.bottom >= body.top + 68) {
            drawText(item.sourceApp, line(body, body.bottom - body.top - 16, 16), small_.Get(), palette.muted);
            body.bottom -= 20;
        }
        body.top += 27 + titleHeight;
        if (item.kind != "image" || !drawThumbnail(item.filePath, body)) {
            drawText(item.text.empty() ? std::wstring_view(item.filePath) : std::wstring_view(item.text),
                body, preview_.Get(), palette.text);
        }
        context->PopAxisAlignedClip();
    }

    ThumbnailCache thumbnails_;
    ComPtr<ID2D1SolidColorBrush> brush_;
    ComPtr<IDWriteTextFormat> small_;
    ComPtr<IDWriteTextFormat> badge_;
    ComPtr<IDWriteTextFormat> title_;
    ComPtr<IDWriteTextFormat> preview_;
};

} // namespace

struct ClipboardBarEngine::RenderState {
    CardPainter painter;
    ComPtr<ID3D11Texture2D> target;
    ComPtr<ID3D11Texture2D> staging;
    unsigned width = 0;
    unsigned height = 0;

    HRESULT resize(unsigned newWidth, unsigned newHeight) {
        if (newWidth == width && newHeight == height) return S_OK;
        D3D11_TEXTURE2D_DESC description{};
        description.Width = newWidth;
        description.Height = newHeight;
        description.MipLevels = 1;
        description.ArraySize = 1;
        description.Format = kPixelFormat;
        description.SampleDesc.Count = 1;
        description.Usage = D3D11_USAGE_DEFAULT;
        description.BindFlags = D3D11_BIND_RENDER_TARGET;
        ComPtr<ID3D11Texture2D> newTarget;
        auto hr = painter.d3d->CreateTexture2D(&description, nullptr, &newTarget);
        if (FAILED(hr)) return hr;
        description.Usage = D3D11_USAGE_STAGING;
        description.BindFlags = 0;
        description.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        ComPtr<ID3D11Texture2D> newStaging;
        hr = painter.d3d->CreateTexture2D(&description, nullptr, &newStaging);
        if (FAILED(hr)) return hr;
        hr = painter.setTarget(newTarget.Get());
        if (FAILED(hr)) return hr;
        target = std::move(newTarget);
        staging = std::move(newStaging);
        width = newWidth;
        height = newHeight;
        return S_OK;
    }

    HRESULT read(BgraFrame& frame) {
        painter.immediate->CopyResource(staging.Get(), target.Get());
        D3D11_MAPPED_SUBRESOURCE mapped{};
        const auto hr = painter.immediate->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped);
        if (FAILED(hr)) return hr;
        const auto* source = static_cast<const std::uint8_t*>(mapped.pData);
        for (std::size_t y = 0; y < height; ++y) {
            std::memcpy(frame.pixels.data() + y * frame.stride, source + y * mapped.RowPitch, frame.stride);
        }
        painter.immediate->Unmap(staging.Get(), 0);
        return S_OK;
    }
};

HRESULT ClipboardBarEngine::renderToBgra(unsigned width, unsigned height, Theme theme, BgraFrame& frame) {
    if (!width || !height || width > D3D11_REQ_TEXTURE2D_U_OR_V_DIMENSION ||
        height > D3D11_REQ_TEXTURE2D_U_OR_V_DIMENSION) return E_INVALIDARG;
    if (!render_) {
        auto state = std::make_unique<RenderState>();
        const auto hr = state->painter.initialize();
        if (FAILED(hr)) return hr;
        render_ = std::move(state);
    }
    auto hr = render_->resize(width, height);
    if (FAILED(hr)) return hr;
    setViewport(static_cast<float>(width), static_cast<float>(height));
    const auto range = computeVisibleRange();
    hr = render_->painter.paint(*this, theme, range, false);
    if (SUCCEEDED(hr)) {
        frame.pixels.resize(static_cast<std::size_t>(width) * 4 * height);
        frame.width = width;
        frame.height = height;
        frame.stride = width * 4;
        frame.range = range;
        hr = render_->read(frame);
    }
    if (hr == D2DERR_RECREATE_TARGET || hr == DXGI_ERROR_DEVICE_REMOVED || hr == DXGI_ERROR_DEVICE_RESET) {
        render_.reset();
    }
    return hr;
}

namespace {

class CompositionSurface {
public:
    ~CompositionSurface() { detach(); }

    void detach() {
        if (!device_) return;
        if (visual_) visual_->SetContent(nullptr);
        if (target_) target_->SetRoot(nullptr);
        device_->Commit();
        device_->WaitForCommitCompletion();
        target_.Reset();
        visual_.Reset();
        device_.Reset();
    }

    HRESULT initialize(HWND window, IDCompositionDesktopDevice* device) {
        device_ = device;
        auto hr = device_->CreateTargetForHwnd(window, FALSE, &target_);
        if (FAILED(hr)) return hr;
        return device_->CreateVisual(&visual_);
    }

    HRESULT attach(IDCompositionSurface* surface) {
        auto hr = visual_->SetContent(surface);
        if (FAILED(hr)) return hr;
        hr = target_->SetRoot(visual_.Get());
        if (FAILED(hr)) return hr;
        return device_->Commit();
    }

private:
    ComPtr<IDCompositionDesktopDevice> device_;
    ComPtr<IDCompositionTarget> target_;
    ComPtr<IDCompositionVisual2> visual_;
};

struct WindowGraphics {
    CardPainter& painter;
    CompositionSurface composition;
    ComPtr<IDCompositionSurface> surface;
    IDCompositionDesktopDevice* device = nullptr;
    unsigned width = 0;
    unsigned height = 0;

    explicit WindowGraphics(CardPainter& paint) : painter(paint) {}

    HRESULT initialize(HWND window, IDCompositionDesktopDevice* desktop, unsigned newWidth, unsigned newHeight) {
        device = desktop;
        const auto hr = composition.initialize(window, desktop);
        if (FAILED(hr)) return hr;
        return resize(newWidth, newHeight);
    }

    HRESULT resize(unsigned newWidth, unsigned newHeight) {
        if (newWidth == width && newHeight == height) return S_OK;
        ComPtr<IDCompositionSurface> next;
        auto hr = device->CreateSurface(newWidth, newHeight, kPixelFormat, DXGI_ALPHA_MODE_PREMULTIPLIED, &next);
        if (FAILED(hr)) return hr;
        hr = composition.attach(next.Get());
        if (FAILED(hr)) return hr;
        surface = std::move(next);
        width = newWidth;
        height = newHeight;
        return S_OK;
    }

    HRESULT draw(const ClipboardBarEngine& engine, Theme theme) {
        ComPtr<IDXGISurface> pixels;
        POINT offset{};
        auto hr = surface->BeginDraw(nullptr, IID_PPV_ARGS(&pixels), &offset);
        if (FAILED(hr)) return hr;
        hr = painter.setTarget(pixels.Get());
        if (SUCCEEDED(hr)) {
            painter.context->SetTransform(D2D1::Matrix3x2F::Translation(
                static_cast<float>(offset.x), static_cast<float>(offset.y)));
            hr = painter.paint(engine, theme, engine.computeVisibleRange(), true);
            painter.context->SetTransform(D2D1::Matrix3x2F::Identity());
            painter.context->SetTarget(nullptr);
        }
        pixels.Reset();
        const auto end = surface->EndDraw();
        if (FAILED(hr)) return hr;
        if (FAILED(end)) return end;
        return device->Commit();
    }
};

COLORREF colorRef(unsigned value) {
    return RGB((value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff);
}

void applyMaterial(HWND window, Theme theme) {
    const BOOL dark = theme == Theme::Dark;
    const auto corners = DWMWCP_ROUND;
    const auto backdrop = DWMSBT_TRANSIENTWINDOW;
    const MARGINS fullGlass{-1, -1, -1, -1};
    DwmExtendFrameIntoClientArea(window, &fullGlass);
    DwmSetWindowAttribute(window, DWMWA_USE_IMMERSIVE_DARK_MODE, &dark, sizeof(dark));
    DwmSetWindowAttribute(window, DWMWA_WINDOW_CORNER_PREFERENCE, &corners, sizeof(corners));
    DwmSetWindowAttribute(window, DWMWA_SYSTEMBACKDROP_TYPE, &backdrop, sizeof(backdrop));
}

HRESULT lastWindowsError() {
    const auto error = GetLastError();
    return error ? HRESULT_FROM_WIN32(error) : E_FAIL;
}

} // namespace

struct ClipboardBarEngine::WindowRenderState {
    CardPainter painter;
    ComPtr<IDCompositionDesktopDevice> device;
};

ClipboardBarEngine::ClipboardBarEngine() = default;
ClipboardBarEngine::~ClipboardBarEngine() = default;

struct NativeClipboardBarWindow::State {
    explicit State(ClipboardBarEngine& model) : engine(model) {}

    ClipboardBarEngine& engine;
    HWND window = nullptr;
    HWND search = nullptr;
    WNDPROC searchProc = nullptr;
    HBRUSH searchBrush = nullptr;
    ATOM windowClass = 0;
    HINSTANCE instance = GetModuleHandleW(nullptr);
    Theme theme = Theme::Light;
    std::unique_ptr<WindowGraphics> graphics;

    static LRESULT CALLBACK windowProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
        if (message == WM_NCCREATE) {
            const auto* create = reinterpret_cast<const CREATESTRUCTW*>(lParam);
            auto* state = static_cast<State*>(create->lpCreateParams);
            state->window = window;
            SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(state));
        }
        auto* state = reinterpret_cast<State*>(GetWindowLongPtrW(window, GWLP_USERDATA));
        if (!state) return DefWindowProcW(window, message, wParam, lParam);
        return state->message(window, message, wParam, lParam);
    }

    static LRESULT CALLBACK editProc(HWND edit, UINT message, WPARAM wParam, LPARAM lParam) {
        auto* state = reinterpret_cast<State*>(GetWindowLongPtrW(edit, GWLP_USERDATA));
        if (message == WM_KEYDOWN) {
            if (wParam == VK_ESCAPE) {
                if (GetWindowTextLengthW(edit)) SetWindowTextW(edit, L"");
                else SetFocus(state->window);
                return 0;
            }
            if (wParam == VK_RETURN) {
                state->engine.handleKey(VK_RETURN);
                return 0;
            }
        }
        if (message == WM_CHAR && (wParam == VK_RETURN || wParam == VK_ESCAPE)) return 0;
        return CallWindowProcW(state->searchProc, edit, message, wParam, lParam);
    }

    LRESULT message(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
        switch (msg) {
        case WM_NCDESTROY:
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            window = nullptr;
            search = nullptr;
            graphics.reset();
            return DefWindowProcW(hwnd, msg, wParam, lParam);
        case WM_ERASEBKGND:
            return 1;
        case WM_PAINT: {
            PAINTSTRUCT paint{};
            BeginPaint(hwnd, &paint);
            EndPaint(hwnd, &paint);
            if (graphics) render();
            return 0;
        }
        case WM_SIZE:
            placeSearch();
            InvalidateRect(hwnd, nullptr, FALSE);
            return 0;
        case WM_CTLCOLOREDIT: {
            const auto dc = reinterpret_cast<HDC>(wParam);
            const auto palette = colors(theme);
            SetTextColor(dc, colorRef(palette.text));
            SetBkColor(dc, colorRef(palette.field));
            return reinterpret_cast<LRESULT>(searchBrush);
        }
        case WM_COMMAND:
            if (reinterpret_cast<HWND>(lParam) == search && HIWORD(wParam) == EN_CHANGE) {
                std::wstring query(static_cast<std::size_t>(GetWindowTextLengthW(search)) + 1, L'\0');
                query.resize(static_cast<std::size_t>(GetWindowTextW(search, query.data(), textLength(query.size()))));
                engine.setQuery(std::move(query));
                InvalidateRect(hwnd, nullptr, FALSE);
                return 0;
            }
            break;
        case WM_MOUSEWHEEL:
        case WM_MOUSEHWHEEL: {
            const float direction = msg == WM_MOUSEHWHEEL ? 1.0f : -1.0f;
            engine.scrollBy(direction * static_cast<float>(GET_WHEEL_DELTA_WPARAM(wParam)) / WHEEL_DELTA * 192);
            InvalidateRect(hwnd, nullptr, FALSE);
            return 0;
        }
        case WM_LBUTTONDOWN: {
            SetFocus(hwnd);
            click(static_cast<float>(GET_X_LPARAM(lParam)), static_cast<float>(GET_Y_LPARAM(lParam)),
                (wParam & MK_CONTROL) != 0);
            if (IsWindow(hwnd)) InvalidateRect(hwnd, nullptr, FALSE);
            return 0;
        }
        case WM_KEYDOWN:
            if ((GetKeyState(VK_CONTROL) & 0x8000) && wParam == 'F') {
                SetFocus(search);
                SendMessageW(search, EM_SETSEL, 0, -1);
                return 0;
            }
            if ((lParam & (1LL << 30)) != 0 &&
                (wParam == VK_RETURN || wParam == VK_SPACE || wParam == VK_ESCAPE || wParam == VK_DELETE)) return 0;
            if (wParam == VK_ESCAPE) {
                dismiss();
                return 0;
            }
            if (engine.handleKey(static_cast<unsigned>(wParam))) {
                if (IsWindow(hwnd)) InvalidateRect(hwnd, nullptr, FALSE);
                return 0;
            }
            break;
        case WM_CLOSE:
            dismiss();
            return 0;
        default:
            break;
        }
        return DefWindowProcW(hwnd, msg, wParam, lParam);
    }

    void dismiss() {
        if (engine.onDismiss) engine.handleKey(VK_ESCAPE);
        else destroy();
    }

    void click(float x, float y, bool control) {
        const Layout layout(engine.viewportWidth(), engine.viewportHeight(), engine.orientation());
        for (std::size_t index = 0; index < kFilters.size(); ++index) {
            if (!contains(layout.tab(index), x, y)) continue;
            engine.setFilter(kFilters[index]);
            return;
        }
        const auto index = engine.hitTestCard(x, y);
        if (!index) return;
        const auto card = layout.card(*index, engine.scrollOffset());
        engine.selectIndex(*index);
        if (control || contains(selectionBadge(card), x, y)) engine.handleKey(VK_SPACE);
        else if (contains(pinBadge(card), x, y)) engine.toggleSelectedPin();
        else engine.handleKey(VK_RETURN);
    }

    void placeSearch() const {
        if (!search) return;
        RECT client{};
        GetClientRect(window, &client);
        const Layout layout(static_cast<float>(client.right), static_cast<float>(client.bottom), engine.orientation());
        SetWindowPos(search, nullptr, static_cast<int>(layout.search.left) + 2,
            static_cast<int>(layout.search.top) + 5, searchWidth(layout), 23, SWP_NOACTIVATE | SWP_NOZORDER);
    }

    static int searchWidth(const Layout& layout) {
        return std::max(0, static_cast<int>(layout.search.right - layout.search.left) - 4);
    }

    HRESULT createSearch() {
        searchBrush = CreateSolidBrush(colorRef(colors(theme).field));
        if (!searchBrush) return lastWindowsError();
        search = CreateWindowExW(0, L"EDIT", engine.query().c_str(),
            WS_CHILD | WS_VISIBLE | WS_TABSTOP | ES_AUTOHSCROLL,
            0, 0, 1, 23, window, nullptr, instance, nullptr);
        if (!search) return lastWindowsError();
        SetWindowLongPtrW(search, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(this));
        searchProc = reinterpret_cast<WNDPROC>(
            SetWindowLongPtrW(search, GWLP_WNDPROC, reinterpret_cast<LONG_PTR>(&State::editProc)));
        if (!searchProc) return lastWindowsError();
        SendMessageW(search, WM_SETFONT, reinterpret_cast<WPARAM>(GetStockObject(DEFAULT_GUI_FONT)), TRUE);
        SendMessageW(search, EM_SETLIMITTEXT, 4096, 0);
        SendMessageW(search, EM_SETMARGINS, EC_LEFTMARGIN | EC_RIGHTMARGIN, MAKELPARAM(8, 8));
        SendMessageW(search, EM_SETCUEBANNER, FALSE, reinterpret_cast<LPARAM>(L"搜索剪贴板"));
        placeSearch();
        return S_OK;
    }

    HRESULT create(const RECT& bounds, Theme newTheme, bool activate) {
        if (window) return HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS);
        const auto width = static_cast<std::int64_t>(bounds.right) - bounds.left;
        const auto height = static_cast<std::int64_t>(bounds.bottom) - bounds.top;
        if (width <= 0 || height <= 0 || width > D3D11_REQ_TEXTURE2D_U_OR_V_DIMENSION ||
            height > D3D11_REQ_TEXTURE2D_U_OR_V_DIMENSION) return E_INVALIDARG;
        destroy();
        theme = newTheme;
        const std::wstring name = L"Suira.ClipboardBar." + std::to_wstring(reinterpret_cast<UINT_PTR>(this));
        WNDCLASSW registration{};
        registration.hInstance = instance;
        registration.lpfnWndProc = &State::windowProc;
        registration.hCursor = LoadCursorW(nullptr, MAKEINTRESOURCEW(32512));
        registration.lpszClassName = name.c_str();
        windowClass = RegisterClassW(&registration);
        if (!windowClass) return lastWindowsError();
        const auto extendedStyle = WS_EX_TOPMOST | WS_EX_TOOLWINDOW | (activate ? 0 : WS_EX_NOACTIVATE);
        const auto hwnd = CreateWindowExW(extendedStyle, name.c_str(), L"剪贴板",
            WS_POPUP | WS_CLIPCHILDREN, bounds.left, bounds.top, static_cast<int>(width), static_cast<int>(height),
            nullptr, nullptr, instance, this);
        auto hr = hwnd ? createSearch() : lastWindowsError();
        if (SUCCEEDED(hr)) {
            applyMaterial(hwnd, theme);
            hr = render();
        }
        if (FAILED(hr)) {
            destroy();
            return hr;
        }
        ShowWindow(hwnd, activate ? SW_SHOW : SW_SHOWNOACTIVATE);
        if (activate) SetFocus(hwnd);
        return S_OK;
    }

    HRESULT render() {
        if (!window) return HRESULT_FROM_WIN32(ERROR_INVALID_WINDOW_HANDLE);
        RECT rect{};
        if (!GetClientRect(window, &rect)) return lastWindowsError();
        if (!rect.right || !rect.bottom) return S_FALSE;
        const auto width = static_cast<unsigned>(rect.right);
        const auto height = static_cast<unsigned>(rect.bottom);
        if (width > D3D11_REQ_TEXTURE2D_U_OR_V_DIMENSION ||
            height > D3D11_REQ_TEXTURE2D_U_OR_V_DIMENSION) return E_INVALIDARG;
        const Layout layout(static_cast<float>(width), static_cast<float>(height), engine.orientation());
        const int expectedWidth = searchWidth(layout);
        RECT searchRect{};
        if (GetClientRect(search, &searchRect) && searchRect.right != expectedWidth) placeSearch();
        if (!graphics) {
            if (!engine.windowRender_) {
                // DirectComposition can share one desktop device across docks on this UI thread.
                auto desktop = std::make_unique<ClipboardBarEngine::WindowRenderState>();
                auto hr = desktop->painter.initialize();
                if (FAILED(hr)) return hr;
                hr = DCompositionCreateDevice2(desktop->painter.dxgi.Get(), IID_PPV_ARGS(&desktop->device));
                if (FAILED(hr)) return hr;
                engine.windowRender_ = std::move(desktop);
            }
            auto next = std::make_unique<WindowGraphics>(engine.windowRender_->painter);
            const auto hr = next->initialize(window, engine.windowRender_->device.Get(), width, height);
            if (FAILED(hr)) return hr;
            graphics = std::move(next);
        }
        engine.setViewport(static_cast<float>(width), static_cast<float>(height));
        auto hr = graphics->resize(width, height);
        if (SUCCEEDED(hr)) hr = graphics->draw(engine, theme);
        if (FAILED(hr)) graphics.reset();
        return hr;
    }

    void destroy() noexcept {
        graphics.reset();
        if (window) DestroyWindow(window);
        if (searchBrush) {
            DeleteObject(searchBrush);
            searchBrush = nullptr;
        }
        if (windowClass) {
            UnregisterClassW(reinterpret_cast<LPCWSTR>(static_cast<ULONG_PTR>(windowClass)), instance);
            windowClass = 0;
        }
    }
};

NativeClipboardBarWindow::NativeClipboardBarWindow(ClipboardBarEngine& engine)
    : state_(std::make_unique<State>(engine)) {}
NativeClipboardBarWindow::~NativeClipboardBarWindow() { destroy(); }

HRESULT NativeClipboardBarWindow::create(const RECT& bounds, Theme theme, bool activate) {
    return state_->create(bounds, theme, activate);
}

HRESULT NativeClipboardBarWindow::render() { return state_->render(); }
void NativeClipboardBarWindow::destroy() noexcept { state_->destroy(); }
HWND NativeClipboardBarWindow::hwnd() const noexcept { return state_->window; }

} // namespace suira::clipboardbar
