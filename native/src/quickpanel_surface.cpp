#define NOMINMAX
#include "suira_quickpanel.h"

#include <d2d1_1.h>
#include <d3d11.h>
#include <dcomp.h>
#include <dwmapi.h>
#include <dwrite.h>
#include <dxgi1_2.h>
#include <windowsx.h>
#include <wrl/client.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <string_view>
#include <utility>

#pragma comment(lib, "dcomp.lib")

namespace suira::quickpanel {
namespace {

using Microsoft::WRL::ComPtr;
using Rect = D2D1_RECT_F;

constexpr std::array<std::string_view, 4> keyRows{
    "1234567890-=", "QWERTYUIOP", "ASDFGHJKL", "ZXCVBNM"
};
constexpr std::array<float, 4> rowOffsets{0.0f, 1.0f, 1.6f, 2.4f};
constexpr std::size_t pageSize = 12;
constexpr float minWidth = 680.0f;
constexpr float minHeight = 310.0f;

const std::array<KeyBinding, 15>& defaultBindings() {
    static const std::array<KeyBinding, 15> defaults{{
        {"C", "capture", L"截图", L"框选屏幕区域并标注", "capture", true},
        {"B", "capture-translate", L"截图翻译", L"框选后识别并翻译", "capture", true},
        {"O", "ocr", L"提取文字", L"对最近一张图片离线 OCR", "capture", true},
        {"P", "pin", L"钉图文", L"把最近的图片钉在桌面", "capture", true},
        {"V", "clipboard", L"剪贴板", L"打开屏幕底部的剪贴板历史横栏", "text", true},
        {"X", "text-clean", L"文本转换", L"整理最近的文字：合并换行、去多余空格", "text", true},
        {"K", "island", L"浮引岛", L"打开或收起屏幕顶部文件中转与多模态暂存浮层", "organize", true},
        {"G", "long-capture", L"长截图", L"框选后向上或向下滚动，回车完成并复制", "capture", true},
        {"T", "translate", L"翻译", L"打开翻译窗口，输入文字或截图提字", "text", true},
        {"U", "voice", L"语音输入", L"录音转文字并粘贴到原窗口", "text", true},
        {"I", "edit-image", L"改图", L"打开、拖入或粘贴图片，标注后复制或另存为", "capture", true},
        {"F", "calendar", L"日历", L"月视图与本地日程", "organize", true},
        {"N", "note", L"速记", L"随手记一笔，可钉在桌面", "organize", true},
        {"M", "markdown", L"Markdown", L"本地文档、实时预览与导出", "text", true},
        {"J", "shelf", L"任务匣", L"快速打开任务匣，临时收集与整理", "organize", true},
    }};
    return defaults;
}

std::wstring widen(std::string_view text) {
    if (text.empty()) return {};
    const auto bytes = static_cast<int>(text.size());
    const int length = MultiByteToWideChar(CP_UTF8, 0, text.data(), bytes, nullptr, 0);
    std::wstring result(static_cast<std::size_t>(length), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, text.data(), bytes, result.data(), length);
    return result;
}

std::wstring fold(const std::wstring& text) {
    if (text.empty()) return {};
    const auto length = static_cast<int>(text.size());
    std::wstring result(text.size(), L'\0');
    if (!LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, text.data(), length,
                       result.data(), length, nullptr, nullptr, 0)) return text;
    return result;
}

// Prefer literal matches. Ordered characters also match abbreviations such as "md".
int matchScore(std::wstring_view query, const std::wstring& value) {
    const std::wstring candidate = fold(value);
    const auto position = candidate.find(query);
    if (position != std::wstring::npos) {
        if (query.size() == candidate.size()) return 3;
        return position == 0 ? 2 : 1;
    }
    auto next = query.begin();
    for (wchar_t ch : candidate) {
        if (ch == *next && ++next == query.end()) return 0;
    }
    return -1;
}

template<class Items, class Score>
std::vector<std::size_t> filter(const Items& items, Score score) {
    std::vector<std::pair<int, std::size_t>> ranked;
    for (std::size_t index = 0; index < items.size(); ++index) {
        const int rank = score(items[index]);
        if (rank >= 0) ranked.emplace_back(rank, index);
    }
    std::stable_sort(ranked.begin(), ranked.end(), [](const auto& left, const auto& right) {
        return left.first > right.first;
    });
    std::vector<std::size_t> result;
    result.reserve(ranked.size());
    for (const auto& entry : ranked) result.push_back(entry.second);
    return result;
}

wchar_t keyCharacter(wchar_t ch, UINT vk) {
    if ((vk >= 'A' && vk <= 'Z') || (vk >= '0' && vk <= '9')) return static_cast<wchar_t>(vk);
    if (vk == VK_OEM_MINUS) return L'-';
    if (vk == VK_OEM_PLUS) return L'=';
    if (ch >= L'a' && ch <= L'z') return static_cast<wchar_t>(ch - L'a' + L'A');
    return ch;
}

bool contains(Rect rect, float x, float y) {
    return x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
}

Rect bounds(const KeyCapRect& key) {
    return D2D1::RectF(key.x, key.y, key.x + key.w, key.y + key.h);
}

struct PanelLayout {
    float width = 0.0f;
    float height = 0.0f;
    bool compact = false;

    float scale() const { return (std::min)({1.0f, width / minWidth, height / minHeight}); }
    float padding() const { return (compact ? 14.0f : 20.0f) * scale(); }
    float gap() const { return (compact ? 5.0f : 8.0f) * scale(); }
    float contentTop() const { return (compact ? 56.0f : 70.0f) * scale(); }
    float contentBottom() const { return height - 52.0f * scale(); }
    Rect modePill() const {
        return D2D1::RectF(width - padding() - 78.0f * scale(), padding(),
                           width - padding(), padding() + 34.0f * scale());
    }
    Rect searchBar() const {
        const auto pill = modePill();
        return D2D1::RectF(padding(), pill.top, pill.left - 10.0f * scale(), pill.bottom);
    }
    Rect tile(std::size_t slot) const {
        const float w = (width - padding() * 2.0f - gap() * 3.0f) / 4.0f;
        const float h = (contentBottom() - contentTop() - gap() * 2.0f) / 3.0f;
        const float x = padding() + static_cast<float>(slot % 4) * (w + gap());
        const float y = contentTop() + static_cast<float>(slot / 4) * (h + gap());
        return D2D1::RectF(x, y, x + w, y + h);
    }
    Rect pager(bool next) const {
        const float right = width - padding() - (next ? 0.0f : 86.0f * scale());
        return D2D1::RectF(right - 76.0f * scale(), contentBottom() + 8.0f * scale(),
                           right, height - 14.0f * scale());
    }
};

struct Palette {
    UINT32 surface, raised, muted, bound, border, ink, secondary, accent, hover, pressed;
};

constexpr Palette light{0xf9f9fb, 0xfcfcfd, 0xf0f0f3, 0xe6f4fe, 0xd9d9e0,
                        0x1c2024, 0x60646c, 0x0d74ce, 0xd5efff, 0xc2e5ff};
constexpr Palette dark{0x18191b, 0x212225, 0x212225, 0x0d2847, 0x363a3f,
                       0xedeef0, 0xb0b4ba, 0x70b8ff, 0x003362, 0x004074};

bool shouldRecreate(HRESULT hr) {
    return hr == D2DERR_RECREATE_TARGET || hr == DXGI_ERROR_DEVICE_REMOVED ||
           hr == DXGI_ERROR_DEVICE_RESET;
}

enum class TextRole : std::size_t { Body, Label, Badge, Key, Count };

struct Renderer {
    ComPtr<ID3D11Device> d3d;
    ComPtr<ID3D11DeviceContext> immediate;
    ComPtr<IDXGIDevice> dxgi;
    ComPtr<ID2D1DeviceContext> draw;
    ComPtr<ID2D1SolidColorBrush> brush;
    ComPtr<IDWriteFactory> write;
    std::array<ComPtr<IDWriteTextFormat>, static_cast<std::size_t>(TextRole::Count)> formats;
    ComPtr<ID3D11Texture2D> frame;
    ComPtr<ID3D11Texture2D> staging;
    ComPtr<ID2D1Bitmap1> frameTarget;
    UINT frameWidth = 0;
    UINT frameHeight = 0;
    bool warp = false;
    bool forceWarp = false;

    HRESULT initialize(bool software) {
        forceWarp = software;
        HRESULT hr = E_FAIL;
        if (!software) {
            hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr,
                                   D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION,
                                   &d3d, nullptr, &immediate);
        }
        if (FAILED(hr)) {
            hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr,
                                   D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION,
                                   &d3d, nullptr, &immediate);
            if (FAILED(hr)) return hr;
            warp = true;
        }
        if (FAILED(hr = d3d.As(&dxgi))) return hr;
        ComPtr<ID2D1Factory1> factory;
        hr = D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, factory.GetAddressOf());
        if (FAILED(hr)) return hr;
        ComPtr<ID2D1Device> device;
        if (FAILED(hr = factory->CreateDevice(dxgi.Get(), &device))) return hr;
        if (FAILED(hr = device->CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE, &draw))) return hr;
        if (FAILED(hr = draw->CreateSolidColorBrush(D2D1::ColorF(0u), &brush))) return hr;
        hr = DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory),
                                 reinterpret_cast<IUnknown**>(write.GetAddressOf()));
        if (FAILED(hr)) return hr;
        constexpr std::array sizes{14.0f, 13.0f, 11.0f, 17.0f};
        ComPtr<IDWriteInlineObject> ellipsis;
        for (std::size_t index = 0; index < formats.size(); ++index) {
            const auto weight = index == static_cast<std::size_t>(TextRole::Body)
                ? DWRITE_FONT_WEIGHT_NORMAL : DWRITE_FONT_WEIGHT_SEMI_BOLD;
            hr = write->CreateTextFormat(L"Microsoft YaHei UI", nullptr, weight, DWRITE_FONT_STYLE_NORMAL,
                                         DWRITE_FONT_STRETCH_NORMAL, sizes[index], L"zh-cn", &formats[index]);
            if (FAILED(hr)) return hr;
            formats[index]->SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER);
            formats[index]->SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP);
            if (FAILED(hr = write->CreateEllipsisTrimmingSign(formats[index].Get(),
                                                             ellipsis.ReleaseAndGetAddressOf()))) return hr;
            const DWRITE_TRIMMING trimming{DWRITE_TRIMMING_GRANULARITY_CHARACTER, 0, 0};
            formats[index]->SetTrimming(&trimming, ellipsis.Get());
        }
        draw->SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
        // Load the Chinese font and fallback glyphs before the first draw.
        std::wstring labels = L"搜索动作或应用";
        for (const auto& binding : defaultBindings()) labels += binding.label;
        ComPtr<IDWriteTextLayout> textLayout;
        hr = write->CreateTextLayout(labels.data(), static_cast<UINT32>(labels.size()),
                                     formats[static_cast<std::size_t>(TextRole::Label)].Get(),
                                     1000.0f, 36.0f, &textLayout);
        if (FAILED(hr)) return hr;
        DWRITE_TEXT_METRICS metrics{};
        if (FAILED(hr = textLayout->GetMetrics(&metrics))) return hr;
        // Initialize the GPU text and shape pipeline before drawing a panel.
        if (FAILED(hr = prepareFrame(32, 32))) return hr;
        draw->SetTarget(frameTarget.Get());
        draw->BeginDraw();
        draw->Clear(D2D1::ColorF(0u, 0.0f));
        const auto sample = D2D1::RectF(0.5f, 0.5f, 31.5f, 31.5f);
        fill(sample, 5.0f, light.surface);
        outline(sample, 5.0f, light.border);
        draw->DrawTextLayout(D2D1::Point2F(0.0f, 0.0f), textLayout.Get(), color(light.ink));
        hr = draw->EndDraw();
        draw->SetTarget(nullptr);
        if (FAILED(hr)) return hr;
        std::vector<std::uint8_t> pixels;
        if (FAILED(hr = copyFrame(pixels))) return hr;
        frameTarget.Reset();
        frame.Reset();
        staging.Reset();
        return S_OK;
    }

    HRESULT createBitmap(IDXGISurface* surface, ID2D1Bitmap1** bitmap) const {
        const auto properties = D2D1::BitmapProperties1(
            D2D1_BITMAP_OPTIONS_TARGET | D2D1_BITMAP_OPTIONS_CANNOT_DRAW,
            D2D1::PixelFormat(DXGI_FORMAT_B8G8R8A8_UNORM, D2D1_ALPHA_MODE_PREMULTIPLIED), 96.0f, 96.0f);
        return draw->CreateBitmapFromDxgiSurface(surface, &properties, bitmap);
    }

    HRESULT prepareFrame(UINT width, UINT height) {
        if (frameTarget && width == frameWidth && height == frameHeight) return S_OK;
        frameTarget.Reset();
        frame.Reset();
        staging.Reset();
        D3D11_TEXTURE2D_DESC desc{};
        desc.Width = width;
        desc.Height = height;
        desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
        desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        desc.BindFlags = D3D11_BIND_RENDER_TARGET;
        HRESULT hr = d3d->CreateTexture2D(&desc, nullptr, &frame);
        if (FAILED(hr)) return hr;
        desc.BindFlags = 0;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        desc.Usage = D3D11_USAGE_STAGING;
        if (FAILED(hr = d3d->CreateTexture2D(&desc, nullptr, &staging))) return hr;
        ComPtr<IDXGISurface> surface;
        if (FAILED(hr = frame.As(&surface))) return hr;
        if (FAILED(hr = createBitmap(surface.Get(), &frameTarget))) return hr;
        frameWidth = width;
        frameHeight = height;
        return S_OK;
    }

    HRESULT copyFrame(std::vector<std::uint8_t>& pixels) const {
        const auto stride = static_cast<std::size_t>(frameWidth) * 4;
        pixels.resize(stride * frameHeight);
        immediate->CopyResource(staging.Get(), frame.Get());
        D3D11_MAPPED_SUBRESOURCE mapped{};
        const HRESULT hr = immediate->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped);
        if (FAILED(hr)) {
            pixels.clear();
            return hr;
        }
        const auto* data = static_cast<const std::uint8_t*>(mapped.pData);
        for (UINT y = 0; y < frameHeight; ++y) {
            std::memcpy(pixels.data() + stride * y, data + static_cast<std::size_t>(mapped.RowPitch) * y, stride);
        }
        immediate->Unmap(staging.Get(), 0);
        return S_OK;
    }

    ID2D1SolidColorBrush* color(UINT32 rgb, float alpha = 1.0f) const {
        brush->SetColor(D2D1::ColorF(rgb, alpha));
        return brush.Get();
    }

    void fill(Rect rect, float radius, UINT32 rgb, float alpha = 1.0f) const {
        draw->FillRoundedRectangle(D2D1::RoundedRect(rect, radius, radius), color(rgb, alpha));
    }

    void outline(Rect rect, float radius, UINT32 rgb) const {
        draw->DrawRoundedRectangle(D2D1::RoundedRect(rect, radius, radius), color(rgb), 1.0f);
    }

    void text(std::wstring_view value, Rect rect, UINT32 rgb, TextRole role,
              DWRITE_TEXT_ALIGNMENT align = DWRITE_TEXT_ALIGNMENT_LEADING) const {
        if (value.empty() || rect.right <= rect.left || rect.bottom <= rect.top) return;
        const auto* str = value.data();
        auto* format = formats[static_cast<std::size_t>(role)].Get();
        format->SetTextAlignment(align);
        draw->DrawText(str, static_cast<UINT32>(value.size()), format, rect, color(rgb), D2D1_DRAW_TEXT_OPTIONS_CLIP);
    }

    void keyLabel(const std::wstring& label, Rect rect, UINT32 rgb) const {
        auto* format = formats[static_cast<std::size_t>(TextRole::Label)].Get();
        format->SetTextAlignment(DWRITE_TEXT_ALIGNMENT_LEADING);
        ComPtr<IDWriteTextLayout> layout;
        const float height = rect.bottom - rect.top;
        const float width = rect.right - rect.left;
        DWRITE_TEXT_METRICS metrics{};
        if (height <= 0.0f || width <= 0.0f ||
            FAILED(write->CreateTextLayout(label.data(), static_cast<UINT32>(label.size()), format,
                                           4096.0f, height, &layout)) ||
            FAILED(layout->GetMetrics(&metrics))) return;
        const float scaleX = metrics.width > width ? width / metrics.width : 1.0f;
        if (scaleX < 0.6f) {
            text(label, rect, rgb, TextRole::Label, DWRITE_TEXT_ALIGNMENT_CENTER);
            return;
        }
        const float x = rect.left + (width - metrics.width * scaleX) * 0.5f;
        D2D1::Matrix3x2F transform;
        draw->GetTransform(&transform);
        draw->SetTransform(D2D1::Matrix3x2F::Scale(scaleX, 1.0f, D2D1::Point2F(x, rect.top)) * transform);
        draw->DrawTextLayout(D2D1::Point2F(x, rect.top), layout.Get(), color(rgb), D2D1_DRAW_TEXT_OPTIONS_CLIP);
        draw->SetTransform(transform);
    }
};

}  // namespace

struct QuickPanelEngine::Impl {
    enum class ItemType { Action, App };
    struct Item {
        ItemType type;
        std::size_t index;
    };

    std::vector<KeyBinding> bindings;
    std::vector<AppItem> apps;
    std::vector<std::size_t> matchedBindings;
    std::vector<std::size_t> matchedApps;
    std::vector<KeyCapRect> keys;
    std::wstring query;
    PanelLayout layout;
    PanelMode mode = PanelMode::Actions;
    std::size_t page = 0;
    std::size_t selected = 0;
    bool peek = false;
    std::optional<POINT> pointer;
    std::optional<POINT> pressedAt;
    bool searchActive = false;
    std::function<void()> peekChanged;
    std::unique_ptr<Renderer> renderer;

    bool showingKeys() const { return mode == PanelMode::Actions && query.empty(); }

    void filterBindings() {
        const auto needle = fold(query);
        matchedBindings = filter(bindings, [&](const KeyBinding& binding) {
            if (!binding.bound) return -1;
            if (needle.empty()) return 0;
            return (std::max)({matchScore(needle, binding.label), matchScore(needle, widen(binding.key)),
                               matchScore(needle, widen(binding.actionId))});
        });
    }

    void filterApps() {
        const auto needle = fold(query);
        matchedApps = filter(apps, [&](const AppItem& app) {
            if (needle.empty()) return 0;
            return matchScore(needle, app.name);
        });
    }

    std::size_t actionCount() const { return query.empty() ? 0 : matchedBindings.size(); }
    std::size_t resultCount() const { return actionCount() + matchedApps.size(); }

    std::optional<Item> visibleItem(std::size_t slot) const {
        const auto offset = page * pageSize + slot;
        if (offset >= resultCount()) return std::nullopt;
        const auto actions = actionCount();
        if (mode == PanelMode::Apps) {
            if (offset < matchedApps.size()) return Item{ItemType::App, matchedApps[offset]};
            return Item{ItemType::Action, matchedBindings[offset - matchedApps.size()]};
        }
        if (offset < actions) return Item{ItemType::Action, matchedBindings[offset]};
        return Item{ItemType::App, matchedApps[offset - actions]};
    }

    std::optional<Item> hitTestTile(float x, float y) const {
        if (showingKeys() || layout.width <= 0.0f) return std::nullopt;
        for (std::size_t slot = 0; slot < pageSize; ++slot) {
            if (contains(layout.tile(slot), x, y)) return visibleItem(slot);
        }
        return std::nullopt;
    }

    bool dispatch(QuickPanelEngine& engine, Item item) const {
        if (item.type == ItemType::App) {
            auto callback = engine.onLaunchApp;
            if (callback) {
                const AppItem app = apps[item.index];
                callback(app);
            }
            return true;
        }
        const auto& binding = bindings[item.index];
        if (!binding.bound) return false;
        auto callback = engine.onAction;
        if (callback) {
            const auto action = binding.actionId;
            const auto key = binding.key;
            callback(action, key);
        }
        return true;
    }

    bool hovered(Rect rect) const {
        return pointer && contains(rect, static_cast<float>(pointer->x), static_cast<float>(pointer->y));
    }

    UINT32 fillFor(const Palette& palette, Rect rect, UINT32 idle) const {
        if (!hovered(rect)) return idle;
        return pressedAt && contains(rect, static_cast<float>(pressedAt->x), static_cast<float>(pressedAt->y))
            ? palette.pressed : palette.hover;
    }

    HRESULT paint(ID2D1Bitmap1* target, PanelTheme theme, float dpiScale, bool backdrop) {
        const auto& p = theme == PanelTheme::Dark ? dark : light;
        const auto& graphics = *renderer;
        auto* draw = graphics.draw.Get();
        const float scale = layout.scale();
        draw->SetTarget(target);
        draw->BeginDraw();
        draw->SetTransform(D2D1::Matrix3x2F::Scale(dpiScale, dpiScale));
        draw->Clear(D2D1::ColorF(0u, 0.0f));
        const Rect outer = D2D1::RectF(0.5f, 0.5f, layout.width - 0.5f, layout.height - 0.5f);
        graphics.fill(outer, 9.0f, p.surface, backdrop ? 0.88f : 1.0f);
        graphics.outline(outer, 9.0f, p.border);

        auto search = layout.searchBar();
        graphics.fill(search, 8.0f, p.raised);
        graphics.outline(search, 8.0f, searchActive ? p.accent : p.border);
        const float lensX = search.left + 16.0f * scale;
        const float lensY = (search.top + search.bottom) * 0.5f - scale;
        draw->DrawEllipse(D2D1::Ellipse(D2D1::Point2F(lensX, lensY), 4.3f * scale, 4.3f * scale),
                          graphics.color(p.secondary), 1.25f);
        draw->DrawLine(D2D1::Point2F(lensX + 3.2f * scale, lensY + 3.2f * scale),
                       D2D1::Point2F(lensX + 6.5f * scale, lensY + 6.5f * scale),
                       graphics.color(p.secondary), 1.25f);
        search.left += 32.0f * scale;
        search.right -= 12.0f * scale;
        graphics.text(query.empty() ? L"搜索动作或应用" : std::wstring_view(query), search,
                      query.empty() ? p.secondary : p.ink, TextRole::Body);

        const auto pill = layout.modePill();
        graphics.fill(pill, 9.0f, fillFor(p, pill, p.bound));
        graphics.text(mode == PanelMode::Actions ? L"动作" : L"应用", pill, p.accent, TextRole::Label,
                      DWRITE_TEXT_ALIGNMENT_CENTER);

        if (showingKeys()) {
            for (std::size_t index = 0; index < keys.size(); ++index) {
                const auto& binding = bindings[index];
                const auto rect = bounds(keys[index]);
                graphics.fill(rect, 7.0f, fillFor(p, rect, binding.bound ? p.bound : p.muted));
                graphics.outline(rect, 7.0f, hovered(rect) && binding.bound ? p.accent : p.border);
                const wchar_t ch = static_cast<wchar_t>(binding.key.front());
                const std::wstring_view glyph(&ch, 1);
                if (binding.bound) {
                    const Rect badge = D2D1::RectF(rect.right - 22.0f * scale, rect.top + 5.0f * scale,
                                                  rect.right - 5.0f * scale, rect.top + 21.0f * scale);
                    graphics.fill(badge, 4.0f, p.raised);
                    graphics.text(glyph, badge, p.accent, TextRole::Badge, DWRITE_TEXT_ALIGNMENT_CENTER);
                    const Rect label = D2D1::RectF(rect.left + 3.0f * scale, rect.top + 18.0f * scale,
                                                  rect.right - 3.0f * scale, rect.bottom);
                    graphics.keyLabel(binding.label, label, p.ink);
                } else {
                    graphics.text(glyph, rect, p.secondary, TextRole::Key, DWRITE_TEXT_ALIGNMENT_CENTER);
                }
            }
        } else {
            if (resultCount() == 0) {
                graphics.text(query.empty() ? L"没有可用的应用" : L"没有匹配的动作或应用",
                              D2D1::RectF(layout.padding(), layout.contentTop(),
                                          layout.width - layout.padding(), layout.contentBottom()),
                              p.secondary, TextRole::Body, DWRITE_TEXT_ALIGNMENT_CENTER);
            }
            for (std::size_t slot = 0; slot < pageSize; ++slot) {
                const auto item = visibleItem(slot);
                if (!item) break;
                const auto rect = layout.tile(slot);
                const bool active = slot == selected;
                graphics.fill(rect, 8.0f, fillFor(p, rect, active ? p.bound : p.raised));
                graphics.outline(rect, 8.0f, active ? p.accent : p.border);
                const bool isApp = item->type == ItemType::App;
                const auto& label = isApp ? apps[item->index].name : bindings[item->index].label;
                const float inset = 12.0f * scale;
                const Rect title = D2D1::RectF(rect.left + inset, rect.top + 5.0f * scale,
                                              rect.right - inset, (rect.top + rect.bottom) * 0.5f + 3.0f * scale);
                graphics.text(label, title, p.ink, TextRole::Label);
                const Rect detail = D2D1::RectF(title.left, title.bottom, title.right, rect.bottom - 6.0f * scale);
                graphics.text(isApp ? L"应用" : widen(bindings[item->index].key), detail, p.secondary, TextRole::Badge);
            }
        }

        const auto footer = D2D1::RectF(layout.padding(), layout.contentBottom(),
                                       layout.width - layout.padding(), layout.height - 4.0f * scale);
        const auto pages = (resultCount() + pageSize - 1) / pageSize;
        if (!showingKeys() && pages > 1) {
            graphics.text(std::to_wstring(page + 1) + L" / " + std::to_wstring(pages), footer,
                          p.secondary, TextRole::Badge);
            for (const bool next : {false, true}) {
                const bool enabled = next ? page + 1 < pages : page != 0;
                const auto rect = layout.pager(next);
                graphics.fill(rect, 7.0f, enabled ? fillFor(p, rect, p.raised) : p.muted);
                graphics.text(next ? L"下一页" : L"上一页", rect, enabled ? p.ink : p.secondary,
                              TextRole::Badge, DWRITE_TEXT_ALIGNMENT_CENTER);
            }
        } else {
            graphics.text(peek ? L"Alt  松开收起" : L"Space  切换面板    Esc  关闭",
                          footer, p.secondary, TextRole::Badge);
        }

        const HRESULT hr = draw->EndDraw();
        draw->SetTarget(nullptr);
        return hr;
    }
};

QuickPanelEngine::QuickPanelEngine() : impl_(std::make_unique<Impl>()) { resetDefaultBindings(); }
QuickPanelEngine::~QuickPanelEngine() = default;

const std::vector<KeyCapRect>& QuickPanelEngine::layoutKeyCaps(float width, float height, bool compact) {
    auto& state = *impl_;
    if (!std::isfinite(width) || !std::isfinite(height) || width <= 0.0f || height <= 0.0f) {
        state.layout = {};
        state.keys.clear();
        return state.keys;
    }
    if (!state.keys.empty() && state.layout.width == width && state.layout.height == height &&
        state.layout.compact == compact) return state.keys;
    state.layout = {width, height, compact};
    state.keys.clear();
    state.keys.reserve(38);
    const auto& layout = state.layout;
    const float pitchX = (width - 2.0f * layout.padding() + layout.gap()) / 12.0f;
    const float pitchY = (layout.contentBottom() - layout.contentTop() + layout.gap()) / 4.0f;
    for (std::size_t row = 0; row < keyRows.size(); ++row) {
        const float y = layout.contentTop() + static_cast<float>(row) * pitchY;
        for (std::size_t col = 0; col < keyRows[row].size(); ++col) {
            const float x = layout.padding() + (rowOffsets[row] + static_cast<float>(col)) * pitchX;
            state.keys.push_back({std::string(1, keyRows[row][col]), x, y,
                                  pitchX - layout.gap(), pitchY - layout.gap(),
                                  static_cast<int>(row), static_cast<int>(col)});
        }
    }
    return state.keys;
}

std::optional<std::string> QuickPanelEngine::hitTestKey(float x, float y) const {
    if (impl_->showingKeys()) {
        for (const auto& key : impl_->keys) {
            if (contains(bounds(key), x, y)) return key.key;
        }
    } else if (const auto item = impl_->hitTestTile(x, y); item && item->type == Impl::ItemType::Action) {
        return impl_->bindings[item->index].key;
    }
    return std::nullopt;
}

std::optional<std::size_t> QuickPanelEngine::hitTestApp(float x, float y) const {
    const auto item = impl_->hitTestTile(x, y);
    if (item && item->type == Impl::ItemType::App) return item->index;
    return std::nullopt;
}

const std::vector<KeyBinding>& QuickPanelEngine::bindings() const noexcept { return impl_->bindings; }

void QuickPanelEngine::setBindings(const std::vector<KeyBinding>& overrides) {
    std::vector<KeyBinding> bindings;
    bindings.reserve(38);
    for (const auto row : keyRows) {
        for (const char ch : row) {
            KeyBinding binding;
            binding.key = std::string(1, ch);
            const auto& defaults = defaultBindings();
            const auto match = std::find_if(defaults.begin(), defaults.end(), [&](const KeyBinding& item) {
                return item.key == binding.key;
            });
            if (match != defaults.end()) binding = *match;
            bindings.push_back(std::move(binding));
        }
    }
    for (const auto& override : overrides) {
        if (override.key.size() != 1) continue;
        const char ch = override.key.front();
        const char key = ch >= 'a' && ch <= 'z' ? static_cast<char>(ch - 'a' + 'A') : ch;
        const auto position = std::find_if(bindings.begin(), bindings.end(), [&](const KeyBinding& item) {
            return item.key.front() == key;
        });
        if (position == bindings.end()) continue;
        KeyBinding binding = override;
        binding.key = key;
        binding.bound = !binding.actionId.empty();
        if (binding.bound && binding.label.empty()) {
            const auto& defaults = defaultBindings();
            const auto action = std::find_if(defaults.begin(), defaults.end(), [&](const KeyBinding& item) {
                return item.actionId == binding.actionId;
            });
            binding.label = action == defaults.end() ? widen(binding.actionId) : action->label;
        }
        *position = std::move(binding);
    }
    impl_->bindings = std::move(bindings);
    impl_->filterBindings();
    impl_->page = impl_->selected = 0;
}

void QuickPanelEngine::resetDefaultBindings() { setBindings({}); }

void QuickPanelEngine::setApps(std::vector<AppItem> apps) {
    impl_->apps = std::move(apps);
    impl_->filterApps();
    impl_->page = impl_->selected = 0;
}

const std::vector<AppItem>& QuickPanelEngine::apps() const noexcept { return impl_->apps; }
const std::vector<std::size_t>& QuickPanelEngine::matchingBindings() const noexcept { return impl_->matchedBindings; }
const std::vector<std::size_t>& QuickPanelEngine::matchingApps() const noexcept { return impl_->matchedApps; }

void QuickPanelEngine::setQuery(const std::wstring& query) {
    if (query == impl_->query) return;
    impl_->query = query;
    impl_->filterBindings();
    impl_->filterApps();
    impl_->page = impl_->selected = 0;
}

const std::wstring& QuickPanelEngine::query() const noexcept { return impl_->query; }

void QuickPanelEngine::setMode(PanelMode mode) {
    impl_->mode = mode;
    impl_->page = impl_->selected = 0;
}

PanelMode QuickPanelEngine::mode() const noexcept { return impl_->mode; }
std::size_t QuickPanelEngine::page() const noexcept { return impl_->page; }

std::size_t QuickPanelEngine::pageCount() const noexcept {
    if (impl_->showingKeys()) return 1;
    return (std::max)(std::size_t{1}, (impl_->resultCount() + pageSize - 1) / pageSize);
}

bool QuickPanelEngine::nextPage() {
    if (impl_->page + 1 >= pageCount()) return false;
    ++impl_->page;
    impl_->selected = 0;
    return true;
}

bool QuickPanelEngine::prevPage() {
    if (!impl_->page) return false;
    --impl_->page;
    impl_->selected = 0;
    return true;
}

void QuickPanelEngine::setPeekMode(bool peek) {
    if (peek == impl_->peek) return;
    impl_->peek = peek;
    if (peek) {
        setQuery(L"");
        setMode(PanelMode::Actions);
        impl_->searchActive = false;
    }
    if (impl_->peekChanged) impl_->peekChanged();
}

bool QuickPanelEngine::peekMode() const noexcept { return impl_->peek; }

bool QuickPanelEngine::handleKeyPress(wchar_t ch, UINT vk) {
    auto& state = *impl_;
    if (vk == VK_ESCAPE || ch == L'\x1b') {
        auto callback = onDismiss;
        if (callback) callback();
        return true;
    }
    if (!state.searchActive && state.query.empty() && !state.peek && (vk == VK_SPACE || ch == L' ')) {
        setMode(state.mode == PanelMode::Actions ? PanelMode::Apps : PanelMode::Actions);
        return true;
    }
    if (!state.showingKeys()) {
        if (vk == VK_PRIOR) return prevPage();
        if (vk == VK_NEXT) return nextPage();
        if (vk == VK_RETURN || ch == L'\r') {
            if (const auto item = state.visibleItem(state.selected)) return state.dispatch(*this, *item);
        }
        constexpr std::array<UINT, 4> directions{VK_LEFT, VK_UP, VK_RIGHT, VK_DOWN};
        constexpr std::array offsets{-1, -4, 1, 4};
        const auto direction = std::find(directions.begin(), directions.end(), vk);
        if (direction != directions.end()) {
            const int slot = static_cast<int>(state.selected) + offsets[direction - directions.begin()];
            if (slot >= 0 && slot < static_cast<int>(pageSize) && state.visibleItem(static_cast<std::size_t>(slot))) {
                state.selected = static_cast<std::size_t>(slot);
            }
            return true;
        }
        return false;
    }
    const auto key = keyCharacter(ch, vk);
    if (key <= 0 || key > 127) return false;
    for (std::size_t index = 0; index < state.bindings.size(); ++index) {
        if (state.bindings[index].key.front() == static_cast<char>(key)) {
            return state.dispatch(*this, {Impl::ItemType::Action, index});
        }
    }
    return false;
}

HRESULT QuickPanelEngine::prepareRenderer(bool forceWarp) {
    if (impl_->renderer) return impl_->renderer->forceWarp == forceWarp ? S_OK : E_UNEXPECTED;
    auto renderer = std::make_unique<Renderer>();
    const HRESULT hr = renderer->initialize(forceWarp);
    if (SUCCEEDED(hr)) impl_->renderer = std::move(renderer);
    return hr;
}

bool QuickPanelEngine::usingWarp() const noexcept { return impl_->renderer && impl_->renderer->warp; }

HRESULT QuickPanelEngine::renderToBgra(UINT width, UINT height, PanelTheme theme,
                                      std::vector<std::uint8_t>& pixels, bool compact) {
    pixels.clear();
    if (!width || !height || width > D3D11_REQ_TEXTURE2D_U_OR_V_DIMENSION ||
        height > D3D11_REQ_TEXTURE2D_U_OR_V_DIMENSION) return E_INVALIDARG;
    const bool forceWarp = impl_->renderer && impl_->renderer->forceWarp;
    HRESULT hr = prepareRenderer(forceWarp);
    if (FAILED(hr)) return hr;
    layoutKeyCaps(static_cast<float>(width), static_cast<float>(height), compact);
    const auto render = [&] {
        auto& renderer = *impl_->renderer;
        HRESULT result = renderer.prepareFrame(width, height);
        if (SUCCEEDED(result)) result = impl_->paint(renderer.frameTarget.Get(), theme, 1.0f, false);
        if (SUCCEEDED(result)) result = renderer.copyFrame(pixels);
        return result;
    };
    hr = render();
    if (shouldRecreate(hr)) {
        impl_->renderer.reset();
        hr = prepareRenderer(forceWarp);
        if (SUCCEEDED(hr)) hr = render();
    }
    return hr;
}

struct NativeQuickPanelWindow::Impl {
    static constexpr wchar_t className[] = L"Suira.NativeQuickPanel";
    QuickPanelEngine panel;
    HWND window = nullptr;
    PanelTheme theme = PanelTheme::Light;
    bool compact = false;
    bool backdrop = false;
    bool trackingMouse = false;
    float dpi = 1.0f;
    ComPtr<IDXGISwapChain1> swapChain;
    ComPtr<IDCompositionDevice> composition;
    ComPtr<IDCompositionTarget> compositionTarget;
    ComPtr<IDCompositionVisual> visual;
    ComPtr<ID2D1Bitmap1> target;
    UINT bufferWidth = 0;
    UINT bufferHeight = 0;

    Impl() {
        panel.impl_->peekChanged = [this] { applyPeekStyle(); };
        panel.onDismiss = [this] { hide(); };
    }

    void applyPeekStyle() {
        if (!window) return;
        const auto old = GetWindowLongPtrW(window, GWL_EXSTYLE);
        const auto style = panel.peekMode() ? old | WS_EX_NOACTIVATE : old & ~static_cast<LONG_PTR>(WS_EX_NOACTIVATE);
        if (old != style) {
            SetWindowLongPtrW(window, GWL_EXSTYLE, style);
            SetWindowPos(window, nullptr, 0, 0, 0, 0,
                         SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOSIZE | SWP_NOMOVE | SWP_FRAMECHANGED);
        }
        refresh();
    }

    void applyTheme() {
        const auto darkMode = theme == PanelTheme::Dark ? TRUE : FALSE;
        constexpr DWM_WINDOW_CORNER_PREFERENCE corners = DWMWCP_ROUND;
        constexpr DWM_SYSTEMBACKDROP_TYPE material = DWMSBT_TRANSIENTWINDOW;
        constexpr MARGINS margins{-1, -1, -1, -1};
        DwmSetWindowAttribute(window, DWMWA_USE_IMMERSIVE_DARK_MODE, &darkMode, sizeof(darkMode));
        DwmSetWindowAttribute(window, DWMWA_WINDOW_CORNER_PREFERENCE, &corners, sizeof(corners));
        backdrop = SUCCEEDED(DwmExtendFrameIntoClientArea(window, &margins)) &&
                   SUCCEEDED(DwmSetWindowAttribute(window, DWMWA_SYSTEMBACKDROP_TYPE, &material, sizeof(material)));
    }

    void releaseSurface() {
        if (compositionTarget && visual) {
            visual->SetContent(nullptr);
            compositionTarget->SetRoot(nullptr);
            composition->Commit();
            composition->WaitForCommitCompletion();
        }
        target.Reset();
        visual.Reset();
        compositionTarget.Reset();
        swapChain.Reset();
        if (panel.impl_->renderer) panel.impl_->renderer->immediate->Flush();
        bufferWidth = bufferHeight = 0;
    }

    HRESULT createSurface(UINT width, UINT height) {
        const auto& renderer = *panel.impl_->renderer;
        ComPtr<IDXGIAdapter> adapter;
        HRESULT hr = renderer.dxgi->GetAdapter(&adapter);
        if (FAILED(hr)) return hr;
        ComPtr<IDXGIFactory2> factory;
        if (FAILED(hr = adapter->GetParent(IID_PPV_ARGS(&factory)))) return hr;

        DXGI_SWAP_CHAIN_DESC1 desc{};
        desc.Width = width;
        desc.Height = height;
        desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        desc.SampleDesc.Count = 1;
        desc.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
        desc.BufferCount = 2;
        desc.Scaling = DXGI_SCALING_STRETCH;
        desc.SwapEffect = DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL;
        desc.AlphaMode = DXGI_ALPHA_MODE_PREMULTIPLIED;
        if (FAILED(hr = factory->CreateSwapChainForComposition(renderer.d3d.Get(), &desc, nullptr, &swapChain))) return hr;
        if (!composition && FAILED(hr = DCompositionCreateDevice(renderer.dxgi.Get(), IID_PPV_ARGS(&composition)))) return hr;
        if (FAILED(hr = composition->CreateTargetForHwnd(window, TRUE, &compositionTarget))) return hr;
        if (FAILED(hr = composition->CreateVisual(&visual))) return hr;
        if (FAILED(hr = visual->SetContent(swapChain.Get()))) return hr;
        if (FAILED(hr = compositionTarget->SetRoot(visual.Get()))) return hr;
        if (FAILED(hr = composition->Commit())) return hr;
        bufferWidth = width;
        bufferHeight = height;
        return S_OK;
    }

    HRESULT render() {
        RECT client{};
        if (!GetClientRect(window, &client)) return HRESULT_FROM_WIN32(GetLastError());
        const auto width = static_cast<UINT>(client.right);
        const auto height = static_cast<UINT>(client.bottom);
        if (!width || !height) return S_FALSE;
        auto& state = *panel.impl_;
        const bool forceWarp = state.renderer && state.renderer->forceWarp;
        HRESULT hr = panel.prepareRenderer(forceWarp);
        if (FAILED(hr)) return hr;
        if (!swapChain) {
            hr = createSurface(width, height);
            if (FAILED(hr)) {
                releaseSurface();
                return hr;
            }
        } else if (width != bufferWidth || height != bufferHeight) {
            target.Reset();
            state.renderer->immediate->Flush();
            hr = swapChain->ResizeBuffers(0, width, height, DXGI_FORMAT_UNKNOWN, 0);
            if (FAILED(hr)) return hr;
            bufferWidth = width;
            bufferHeight = height;
        }
        if (!target) {
            ComPtr<IDXGISurface> surface;
            if (FAILED(hr = swapChain->GetBuffer(0, IID_PPV_ARGS(&surface)))) return hr;
            if (FAILED(hr = state.renderer->createBitmap(surface.Get(), &target))) return hr;
        }
        panel.layoutKeyCaps(static_cast<float>(width) / dpi, static_cast<float>(height) / dpi, compact);
        if (FAILED(hr = state.paint(target.Get(), theme, dpi, backdrop))) return hr;
        return swapChain->Present(0, 0);
    }

    HRESULT renderWindow() {
        HRESULT hr = render();
        if (shouldRecreate(hr)) {
            const bool forceWarp = panel.impl_->renderer && panel.impl_->renderer->forceWarp;
            releaseSurface();
            composition.Reset();
            panel.impl_->renderer.reset();
            hr = panel.prepareRenderer(forceWarp);
            if (SUCCEEDED(hr)) hr = render();
        }
        return hr;
    }

    void refresh() {
        if (window) InvalidateRect(window, nullptr, FALSE);
    }

    void hide() {
        if (!window) return;
        ShowWindow(window, SW_HIDE);
        panel.impl_->pointer.reset();
        panel.impl_->pressedAt.reset();
        panel.impl_->searchActive = false;
        if (GetCapture() == window) ReleaseCapture();
    }

    POINT mousePoint(LPARAM lparam) const {
        return {static_cast<LONG>(static_cast<float>(GET_X_LPARAM(lparam)) / dpi),
                static_cast<LONG>(static_cast<float>(GET_Y_LPARAM(lparam)) / dpi)};
    }

    void click(POINT down, POINT up) {
        auto& state = *panel.impl_;
        const auto clicked = [down, up](Rect rect) {
            return contains(rect, static_cast<float>(down.x), static_cast<float>(down.y)) &&
                   contains(rect, static_cast<float>(up.x), static_cast<float>(up.y));
        };
        const auto x = static_cast<float>(up.x);
        const auto y = static_cast<float>(up.y);
        const auto startX = static_cast<float>(down.x);
        const auto startY = static_cast<float>(down.y);
        if (clicked(state.layout.modePill()) && !panel.peekMode()) {
            state.searchActive = false;
            panel.setQuery(L"");
            panel.handleKeyPress(L' ', VK_SPACE);
        } else if (clicked(state.layout.searchBar()) && !panel.peekMode()) {
            state.searchActive = true;
        } else if (!state.showingKeys() && panel.pageCount() > 1 && clicked(state.layout.pager(false))) {
            panel.prevPage();
        } else if (!state.showingKeys() && panel.pageCount() > 1 && clicked(state.layout.pager(true))) {
            panel.nextPage();
        } else if (const auto key = panel.hitTestKey(x, y);
                   key && state.showingKeys() && key == panel.hitTestKey(startX, startY)) {
            state.searchActive = false;
            panel.handleKeyPress(static_cast<wchar_t>(key->front()), 0);
        } else if (const auto item = state.hitTestTile(x, y)) {
            const auto start = state.hitTestTile(startX, startY);
            if (start && start->type == item->type && start->index == item->index) state.dispatch(panel, *item);
        } else {
            state.searchActive = false;
        }
    }

    bool keyDown(UINT vk, LPARAM flags) {
        auto& state = *panel.impl_;
        const bool control = (GetKeyState(VK_CONTROL) & 0x8000) != 0;
        if (!panel.peekMode() && control && vk == 'F') {
            state.searchActive = true;
            return true;
        }
        if (vk == VK_ESCAPE && (state.searchActive || !panel.query().empty())) {
            state.searchActive = false;
            panel.setQuery(L"");
            return true;
        }
        if (vk == VK_BACK && !panel.query().empty()) {
            auto query = panel.query();
            const auto last = query.back();
            query.pop_back();
            if (last >= 0xdc00 && last <= 0xdfff && !query.empty() &&
                query.back() >= 0xd800 && query.back() <= 0xdbff) query.pop_back();
            panel.setQuery(query);
            return true;
        }
        if (control) return false;
        if (vk == VK_SPACE && (flags & (1LL << 30)) != 0 && !state.searchActive && state.query.empty()) return true;
        if (state.searchActive && !state.showingKeys() && (vk == VK_LEFT || vk == VK_RIGHT)) return false;
        if (state.searchActive && state.showingKeys() && vk != VK_ESCAPE) return false;
        return panel.handleKeyPress(0, vk);
    }

    LRESULT handleMessage(HWND handle, UINT message, WPARAM wparam, LPARAM lparam) {
        switch (message) {
        case WM_PAINT: {
            PAINTSTRUCT paint{};
            BeginPaint(handle, &paint);
            if (IsWindowVisible(handle)) renderWindow();
            EndPaint(handle, &paint);
            return 0;
        }
        case WM_ERASEBKGND: return 1;
        case WM_SIZE: refresh(); return 0;
        case WM_CLOSE: hide(); return 0;
        case WM_DPICHANGED: {
            dpi = static_cast<float>(HIWORD(wparam)) / 96.0f;
            const auto* rect = reinterpret_cast<const RECT*>(lparam);
            SetWindowPos(handle, nullptr, rect->left, rect->top, rect->right - rect->left, rect->bottom - rect->top,
                         SWP_NOZORDER | SWP_NOACTIVATE);
            return 0;
        }
        case WM_MOUSEACTIVATE:
            return panel.peekMode() ? MA_NOACTIVATE : MA_ACTIVATE;
        case WM_MOUSEMOVE: {
            panel.impl_->pointer = mousePoint(lparam);
            if (!trackingMouse) {
                TRACKMOUSEEVENT data{sizeof(data), TME_LEAVE, handle, 0};
                trackingMouse = TrackMouseEvent(&data) != FALSE;
            }
            refresh();
            return 0;
        }
        case WM_MOUSELEAVE:
            trackingMouse = false;
            panel.impl_->pointer.reset();
            refresh();
            return 0;
        case WM_LBUTTONDOWN:
            panel.impl_->pointer = panel.impl_->pressedAt = mousePoint(lparam);
            SetCapture(handle);
            refresh();
            return 0;
        case WM_LBUTTONUP: {
            const auto pressedAt = std::exchange(panel.impl_->pressedAt, std::nullopt);
            if (GetCapture() == handle) ReleaseCapture();
            if (pressedAt) click(*pressedAt, mousePoint(lparam));
            refresh();
            return 0;
        }
        case WM_CAPTURECHANGED:
            panel.impl_->pressedAt.reset();
            refresh();
            return 0;
        case WM_KEYDOWN:
            if (keyDown(static_cast<UINT>(wparam), lparam)) {
                refresh();
                return 0;
            }
            break;
        case WM_CHAR: {
            const auto ch = static_cast<wchar_t>(wparam);
            const auto& state = *panel.impl_;
            if (!panel.peekMode() && ch >= L' ' && ch != 0x7f &&
                (state.searchActive || !state.showingKeys()) &&
                !(ch == L' ' && panel.query().empty() && !state.searchActive)) {
                panel.setQuery(panel.query() + ch);
                refresh();
            }
            return 0;
        }
        case WM_NCDESTROY:
            releaseSurface();
            SetWindowLongPtrW(handle, GWLP_USERDATA, 0);
            window = nullptr;
            trackingMouse = false;
            break;
        default: break;
        }
        return DefWindowProcW(handle, message, wparam, lparam);
    }

    static LRESULT CALLBACK windowProc(HWND handle, UINT message, WPARAM wparam, LPARAM lparam) {
        if (message == WM_NCCREATE) {
            const auto* create = reinterpret_cast<const CREATESTRUCTW*>(lparam);
            auto* self = static_cast<Impl*>(create->lpCreateParams);
            self->window = handle;
            SetWindowLongPtrW(handle, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(self));
        }
        auto* self = reinterpret_cast<Impl*>(GetWindowLongPtrW(handle, GWLP_USERDATA));
        if (!self) return DefWindowProcW(handle, message, wparam, lparam);
        try {
            return self->handleMessage(handle, message, wparam, lparam);
        } catch (...) {
            return DefWindowProcW(handle, message, wparam, lparam);
        }
    }
};

NativeQuickPanelWindow::NativeQuickPanelWindow() : impl_(std::make_unique<Impl>()) {}
NativeQuickPanelWindow::~NativeQuickPanelWindow() { destroy(); }

HRESULT NativeQuickPanelWindow::create(int x, int y, UINT width, UINT height) {
    if (impl_->window) return HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS);
    if (!width || !height || width > D3D11_REQ_TEXTURE2D_U_OR_V_DIMENSION ||
        height > D3D11_REQ_TEXTURE2D_U_OR_V_DIMENSION) return E_INVALIDARG;
    const auto module = GetModuleHandleW(nullptr);
    WNDCLASSW windowClass{};
    windowClass.lpfnWndProc = Impl::windowProc;
    windowClass.hInstance = module;
    windowClass.hCursor = LoadCursorW(nullptr, MAKEINTRESOURCEW(32512));
    windowClass.lpszClassName = Impl::className;
    if (!RegisterClassW(&windowClass)) {
        const auto error = GetLastError();
        if (error != ERROR_CLASS_ALREADY_EXISTS) return HRESULT_FROM_WIN32(error);
    }
    const DWORD exStyle = WS_EX_TOOLWINDOW | WS_EX_TOPMOST | (impl_->panel.peekMode() ? WS_EX_NOACTIVATE : 0);
    const auto window = CreateWindowExW(exStyle, Impl::className, L"随序动作面板", WS_POPUP,
                                        x, y, static_cast<int>(width), static_cast<int>(height),
                                        nullptr, nullptr, module, impl_.get());
    if (!window) return HRESULT_FROM_WIN32(GetLastError());
    impl_->dpi = static_cast<float>(GetDpiForWindow(window)) / 96.0f;
    const auto physicalWidth = static_cast<int>(std::lround(static_cast<float>(width) * impl_->dpi));
    const auto physicalHeight = static_cast<int>(std::lround(static_cast<float>(height) * impl_->dpi));
    if (!SetWindowPos(window, nullptr, 0, 0, physicalWidth, physicalHeight,
                      SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOMOVE)) {
        const auto error = HRESULT_FROM_WIN32(GetLastError());
        destroy();
        return error;
    }
    impl_->applyTheme();
    return S_OK;
}

HRESULT NativeQuickPanelWindow::show() {
    if (!impl_->window) return HRESULT_FROM_WIN32(ERROR_INVALID_WINDOW_HANDLE);
    const HRESULT hr = impl_->renderWindow();
    if (FAILED(hr)) return hr;
    if (impl_->panel.peekMode()) {
        if (!SetWindowPos(impl_->window, HWND_TOPMOST, 0, 0, 0, 0,
                          SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW)) {
            return HRESULT_FROM_WIN32(GetLastError());
        }
    } else {
        ShowWindow(impl_->window, SW_SHOW);
        SetForegroundWindow(impl_->window);
    }
    return S_OK;
}

void NativeQuickPanelWindow::hide() { impl_->hide(); }

void NativeQuickPanelWindow::destroy() {
    if (impl_->window) {
        impl_->hide();
        DestroyWindow(impl_->window);
    }
}

HWND NativeQuickPanelWindow::hwnd() const noexcept { return impl_->window; }
QuickPanelEngine& NativeQuickPanelWindow::engine() noexcept { return impl_->panel; }

void NativeQuickPanelWindow::setTheme(PanelTheme theme) {
    impl_->theme = theme;
    if (impl_->window) impl_->applyTheme();
    refresh();
}

void NativeQuickPanelWindow::setCompact(bool compact) {
    impl_->compact = compact;
    refresh();
}

void NativeQuickPanelWindow::setPeekMode(bool peek) { impl_->panel.setPeekMode(peek); }
void NativeQuickPanelWindow::refresh() { impl_->refresh(); }

}  // namespace suira::quickpanel
