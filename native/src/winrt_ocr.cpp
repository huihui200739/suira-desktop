#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <unknwn.h>
#include <memorybuffer.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Globalization.h>
#include <winrt/Windows.Graphics.Imaging.h>
#include <winrt/Windows.Media.Ocr.h>
#include <winrt/Windows.Storage.Streams.h>

#include <algorithm>
#include <array>
#include <charconv>
#include <cmath>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <functional>
#include <future>
#include <limits>
#include <memory>
#include <mutex>
#include <queue>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <utility>

namespace {
using namespace winrt;
using namespace winrt::Windows::Graphics::Imaging;
using namespace winrt::Windows::Media::Ocr;
using namespace winrt::Windows::Storage::Streams;

constexpr int padding = 24;

class MtaRunner {
    std::mutex mutex;
    std::condition_variable ready;
    std::queue<std::function<void()>> tasks;
    bool started = false;

    void loop() {
        init_apartment(apartment_type::multi_threaded);
        while (true) {
            std::function<void()> job;
            {
                std::unique_lock lock(mutex);
                ready.wait(lock, [&] { return !tasks.empty(); });
                job = std::move(tasks.front());
                tasks.pop();
            }
            job();
        }
    }

public:
    template <typename Work>
    auto run(Work work) {
        using Result = std::invoke_result_t<Work>;
        auto task = std::make_shared<std::packaged_task<Result()>>(std::move(work));
        auto future = task->get_future();
        {
            std::scoped_lock lock(mutex);
            if (!started) {
                started = true;
                // Keep one persistent MTA worker thread so WinRT activation factories
                // are never torn down mid-process by repeated RoUninitialize() calls.
                std::thread(&MtaRunner::loop, this).detach();
            }
            tasks.push([task] { (*task)(); });
        }
        ready.notify_one();
        return future.get();
    }
};

template <typename Work>
auto runInMta(Work work) {
    static auto* runner = new MtaRunner();
    return runner->run(std::move(work));
}

void appendJsonString(std::string& json, std::string_view value) {
    constexpr char hex[] = "0123456789abcdef";
    json += '"';
    for (const unsigned char c : value) {
        if (c == '"' || c == '\\') {
            json += '\\';
            json += static_cast<char>(c);
        } else if (c < 0x20) {
            json += "\\u00";
            json += hex[c >> 4];
            json += hex[c & 0x0f];
        } else {
            json += static_cast<char>(c);
        }
    }
    json += '"';
}

void appendCoordinate(std::string& json, double value) {
    char number[64];
    const auto [end, error] = std::to_chars(number, number + sizeof(number), value);
    if (error != std::errc{} || !std::isfinite(value)) {
        throw std::runtime_error("Invalid OCR coordinate");
    }
    json.append(number, end);
}

double imageScale(uint32_t width, uint32_t height, uint32_t maxImageDimension) {
    const auto longest = std::max(width, height);
    double scale = 1;
    if (std::min(width, height) < 140 && longest <= 1000) {
        scale = 3;
    } else if (longest < 1500) {
        scale = std::min(2.5, std::floor(5200.0 / longest) / 2);
        scale = std::max(2.0, scale);
    }
    return std::min(scale, (maxImageDimension - 2.0 * padding) / longest);
}

struct BitmapPixels {
    BitmapBuffer buffer;
    winrt::Windows::Foundation::IMemoryBufferReference reference{buffer.CreateReference()};
    BitmapPlaneDescription plane{buffer.GetPlaneDescription(0)};
    uint8_t* bytes = nullptr;

    explicit BitmapPixels(BitmapBuffer locked) : buffer(std::move(locked)) {
        uint32_t capacity;
        const auto access = reference.as<::Windows::Foundation::IMemoryBufferByteAccess>();
        check_hresult(access->GetBuffer(&bytes, &capacity));
    }

    uint8_t* row(int y) const {
        return bytes + plane.StartIndex + static_cast<ptrdiff_t>(y) * plane.Stride;
    }
};

SoftwareBitmap padBitmap(const SoftwareBitmap& scaled) {
    const int width = scaled.PixelWidth();
    const int height = scaled.PixelHeight();
    const SoftwareBitmap padded{BitmapPixelFormat::Bgra8, width + 2 * padding,
        height + 2 * padding, BitmapAlphaMode::Ignore};
    const BitmapPixels src{scaled.LockBuffer(BitmapBufferAccessMode::Read)};
    const BitmapPixels dst{padded.LockBuffer(BitmapBufferAccessMode::Write)};
    const uint8_t* const first = src.row(0);
    const uint8_t* const last = src.row(height - 1);
    const int right = (width - 1) * 4;
    std::array<uint8_t, 4> background{0, 0, 0, 255};
    for (int channel = 0; channel < 3; ++channel) {
        const int sum = first[channel] + first[right + channel] + last[channel] + last[right + channel];
        background[channel] = static_cast<uint8_t>(std::nearbyint(sum / 4.0));
    }

    std::array<uint8_t, padding * 4> margin;
    for (int x = 0; x < padding; ++x) {
        std::memcpy(margin.data() + x * 4, background.data(), 4);
    }
    for (int y = 0; y < height + 2 * padding; ++y) {
        auto* dest = dst.row(y);
        if (y < padding || y >= height + padding) {
            for (int x = 0; x < width + 2 * padding; ++x) {
                std::memcpy(dest + x * 4, background.data(), 4);
            }
            continue;
        }
        std::memcpy(dest, margin.data(), margin.size());
        dest += margin.size();
        const auto* source = src.row(y - padding);
        for (int x = 0; x < width; ++x, source += 4, dest += 4) {
            const unsigned alpha = source[3];
            for (int channel = 0; channel < 3; ++channel) {
                dest[channel] = static_cast<uint8_t>((source[channel] * alpha
                    + background[channel] * (255 - alpha) + 127) / 255);
            }
            dest[3] = 255;
        }
        std::memcpy(dest, margin.data(), margin.size());
    }
    return padded;
}

OcrEngine selectEngine(std::string_view tag) {
    using winrt::Windows::Globalization::Language;
    if (!tag.empty()) {
        return OcrEngine::TryCreateFromLanguage(Language{to_hstring(tag)});
    }
    if (auto engine = OcrEngine::TryCreateFromUserProfileLanguages()) return engine;
    const auto languages = OcrEngine::AvailableRecognizerLanguages();
    return languages.Size() ? OcrEngine::TryCreateFromLanguage(languages.GetAt(0)) : nullptr;
}

std::string recognizePng(const uint8_t* png, uint32_t length, std::string_view langTag) {
    const auto engine = selectEngine(langTag);
    if (!engine) throw std::runtime_error("language-unavailable:" + std::string(langTag));

    const InMemoryRandomAccessStream stream;
    const DataWriter writer{stream};
    writer.WriteBytes(array_view<const uint8_t>{png, png + length});
    writer.StoreAsync().get();
    writer.DetachStream();
    stream.Seek(0);
    const auto decoder = BitmapDecoder::CreateAsync(BitmapDecoder::PngDecoderId(), stream).get();
    const auto width = decoder.PixelWidth();
    const auto height = decoder.PixelHeight();
    if (!width || !height) throw std::runtime_error("Empty PNG image");

    const auto scale = imageScale(width, height, OcrEngine::MaxImageDimension());
    const auto scaledWidth = std::max(1u, static_cast<uint32_t>(std::nearbyint(width * scale)));
    const auto scaledHeight = std::max(1u, static_cast<uint32_t>(std::nearbyint(height * scale)));
    const BitmapTransform transform;
    transform.ScaledWidth(scaledWidth);
    transform.ScaledHeight(scaledHeight);
    transform.InterpolationMode(BitmapInterpolationMode::Cubic);
    const auto scaled = decoder.GetSoftwareBitmapAsync(BitmapPixelFormat::Bgra8, BitmapAlphaMode::Straight,
        transform, ExifOrientationMode::IgnoreExifOrientation, ColorManagementMode::DoNotColorManage).get();
    const auto padded = padBitmap(scaled);
    const auto result = engine.RecognizeAsync(padded).get();
    const double restoreX = static_cast<double>(width) / scaledWidth;
    const double restoreY = static_cast<double>(height) / scaledHeight;

    std::string json = "{\"ok\":true,\"width\":" + std::to_string(width) + ",\"height\":" + std::to_string(height);
    json += ",\"language\":";
    appendJsonString(json, to_string(engine.RecognizerLanguage().LanguageTag()));
    json += ",\"text\":";
    appendJsonString(json, to_string(result.Text()));
    json += ",\"lines\":[";
    bool firstLine = true;
    for (const auto& line : result.Lines()) {
        if (!std::exchange(firstLine, false)) json += ',';
        json += "{\"text\":";
        appendJsonString(json, to_string(line.Text()));
        json += ",\"words\":[";
        bool firstWord = true;
        for (const auto& word : line.Words()) {
            if (!std::exchange(firstWord, false)) json += ',';
            const auto rect = word.BoundingRect();
            json += "{\"text\":";
            appendJsonString(json, to_string(word.Text()));
            json += ",\"x\":";
            appendCoordinate(json, (rect.X - padding) * restoreX);
            json += ",\"y\":";
            appendCoordinate(json, (rect.Y - padding) * restoreY);
            json += ",\"w\":";
            appendCoordinate(json, rect.Width * restoreX);
            json += ",\"h\":";
            appendCoordinate(json, rect.Height * restoreY);
            json += '}';
        }
        json += "]}";
    }
    json += "]}";
    return json;
}

int copyResult(std::string_view json, char** out, uint32_t* length, int status) noexcept {
    if (json.size() >= std::numeric_limits<uint32_t>::max()) return -1;
    auto* buffer = static_cast<char*>(std::malloc(json.size() + 1));
    if (!buffer) return -1;
    std::memcpy(buffer, json.data(), json.size());
    buffer[json.size()] = '\0';
    *out = buffer;
    *length = static_cast<uint32_t>(json.size());
    return status;
}

int copyError(std::string_view message, char** out, uint32_t* length) noexcept {
    try {
        std::string json = "{\"ok\":false,\"error\":";
        appendJsonString(json, message);
        json += '}';
        return copyResult(json, out, length, 1);
    } catch (...) {
        return -1;
    }
}
}

// Returns the UTF-8 length excluding NUL, even when the caller's buffer is too small.
extern "C" __declspec(dllexport) int suira_winocr_list_languages(char* outUtf8, int outCap) noexcept {
    if (outUtf8 && outCap > 0) outUtf8[0] = '\0';
    try {
        const auto json = runInMta([] {
            std::string json = "[";
            for (const auto& language : OcrEngine::AvailableRecognizerLanguages()) {
                if (json.size() > 1) json += ',';
                appendJsonString(json, to_string(language.LanguageTag()));
            }
            json += ']';
            return json;
        });
        if (json.size() >= std::numeric_limits<int>::max()) return -1;
        const int length = static_cast<int>(json.size());
        if (outUtf8 && outCap > length) std::memcpy(outUtf8, json.c_str(), json.size() + 1);
        return length;
    } catch (...) {
        return -1;
    }
}

// Returns 0 for success, 1 for an OCR error with JSON, or -1 if no JSON could be allocated.
extern "C" __declspec(dllexport) int suira_winocr_recognize_png(const uint8_t* pngBytes, uint32_t pngLen,
    const char* langTag, char** outJsonUtf8, uint32_t* outJsonLen) noexcept {
    if (!outJsonUtf8 || !outJsonLen) return -1;
    *outJsonUtf8 = nullptr;
    *outJsonLen = 0;
    try {
        if (!pngBytes || !pngLen) return copyError("Empty PNG image", outJsonUtf8, outJsonLen);
        const auto json = runInMta([=] { return recognizePng(pngBytes, pngLen, langTag ? langTag : ""); });
        return copyResult(json, outJsonUtf8, outJsonLen, 0);
    } catch (const hresult_error& error) {
        try {
            return copyError(to_string(error.message()), outJsonUtf8, outJsonLen);
        } catch (...) {
            return copyError("Windows OCR failed", outJsonUtf8, outJsonLen);
        }
    } catch (const std::exception& error) {
        return copyError(error.what(), outJsonUtf8, outJsonLen);
    } catch (...) {
        return copyError("Windows OCR failed", outJsonUtf8, outJsonLen);
    }
}

extern "C" __declspec(dllexport) void suira_winocr_free(void* ptr) noexcept {
    std::free(ptr);
}
