#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include "suira_image_clipboard.h"

#include <objbase.h>
#include <wincodec.h>
#include <wrl/client.h>

#include <algorithm>
#include <array>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <limits>
#include <memory>
#include <new>
#include <type_traits>

namespace suira::clipboard {
namespace {

using Microsoft::WRL::ComPtr;
constexpr std::size_t maxEncodedBytes = 128 * 1024 * 1024;
constexpr std::uint64_t maxDecodedPixels = 64'000'000;
constexpr std::array<std::uint8_t, 8> pngSignature{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a};

class ComApartment {
public:
    ComApartment() : result_(CoInitializeEx(nullptr, COINIT_MULTITHREADED)) {}
    ~ComApartment() { if (SUCCEEDED(result_)) CoUninitialize(); }
    HRESULT status() const noexcept { return result_ == RPC_E_CHANGED_MODE ? S_OK : result_; }
private:
    HRESULT result_;
};

HGLOBAL copyToGlobal(std::span<const std::uint8_t> bytes) noexcept {
    if (bytes.empty()) return nullptr;
    const HGLOBAL memory = GlobalAlloc(GMEM_MOVEABLE, bytes.size());
    if (!memory) return nullptr;
    void* destination = GlobalLock(memory);
    if (!destination) {
        GlobalFree(memory);
        return nullptr;
    }
    std::memcpy(destination, bytes.data(), bytes.size());
    GlobalUnlock(memory);
    return memory;
}

} // namespace

HRESULT PrepareImagePayload(std::span<const std::uint8_t> encodedImage, ImagePayload& payload) noexcept {
    payload = {};
    if (encodedImage.empty() || encodedImage.size() > maxEncodedBytes || encodedImage.size() > MAXDWORD) {
        return E_INVALIDARG;
    }
    try {
        ComApartment apartment;
        if (FAILED(apartment.status())) return apartment.status();

        ComPtr<IStream> stream;
        HRESULT hr = CreateStreamOnHGlobal(nullptr, TRUE, stream.GetAddressOf());
        if (FAILED(hr)) return hr;
        ULONG written = 0;
        hr = stream->Write(encodedImage.data(), static_cast<ULONG>(encodedImage.size()), &written);
        if (FAILED(hr)) return hr;
        if (static_cast<std::size_t>(written) != encodedImage.size()) return STG_E_MEDIUMFULL;
        LARGE_INTEGER rewind{};
        hr = stream->Seek(rewind, STREAM_SEEK_SET, nullptr);
        if (FAILED(hr)) return hr;

        ComPtr<IWICImagingFactory> factory;
        hr = CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
            IID_PPV_ARGS(factory.GetAddressOf()));
        if (FAILED(hr)) return hr;
        ComPtr<IWICBitmapDecoder> decoder;
        hr = factory->CreateDecoderFromStream(stream.Get(), nullptr, WICDecodeMetadataCacheOnLoad,
            decoder.GetAddressOf());
        if (FAILED(hr)) return hr;
        ComPtr<IWICBitmapFrameDecode> frame;
        hr = decoder->GetFrame(0, frame.GetAddressOf());
        if (FAILED(hr)) return hr;
        UINT width = 0;
        UINT height = 0;
        hr = frame->GetSize(&width, &height);
        if (FAILED(hr)) return hr;
        if (!width || !height || width > static_cast<UINT>((std::numeric_limits<LONG>::max)()) ||
            height > static_cast<UINT>((std::numeric_limits<LONG>::max)()) ||
            static_cast<std::uint64_t>(width) * height > maxDecodedPixels) return E_INVALIDARG;

        const std::uint64_t stride64 = static_cast<std::uint64_t>(width) * 4;
        const std::uint64_t pixels64 = stride64 * height;
        if (stride64 > MAXDWORD || pixels64 > MAXDWORD ||
            pixels64 + sizeof(BITMAPV5HEADER) > (std::numeric_limits<std::size_t>::max)()) return E_OUTOFMEMORY;
        std::vector<std::uint8_t> pixels(static_cast<std::size_t>(pixels64));
        ComPtr<IWICFormatConverter> converter;
        hr = factory->CreateFormatConverter(converter.GetAddressOf());
        if (FAILED(hr)) return hr;
        hr = converter->Initialize(frame.Get(), GUID_WICPixelFormat32bppBGRA,
            WICBitmapDitherTypeNone, nullptr, 0.0, WICBitmapPaletteTypeCustom);
        if (FAILED(hr)) return hr;
        hr = converter->CopyPixels(nullptr, static_cast<UINT>(stride64),
            static_cast<UINT>(pixels.size()), pixels.data());
        if (FAILED(hr)) return hr;

        BITMAPV5HEADER header{};
        header.bV5Size = sizeof(header);
        header.bV5Width = static_cast<LONG>(width);
        header.bV5Height = -static_cast<LONG>(height);
        header.bV5Planes = 1;
        header.bV5BitCount = 32;
        header.bV5Compression = BI_BITFIELDS;
        header.bV5SizeImage = static_cast<DWORD>(pixels.size());
        header.bV5RedMask = 0x00FF0000;
        header.bV5GreenMask = 0x0000FF00;
        header.bV5BlueMask = 0x000000FF;
        header.bV5AlphaMask = 0xFF000000;
        header.bV5CSType = LCS_sRGB;
        header.bV5Intent = LCS_GM_IMAGES;

        payload.width = width;
        payload.height = height;
        payload.dibV5.resize(sizeof(header) + pixels.size());
        std::memcpy(payload.dibV5.data(), &header, sizeof(header));
        std::memcpy(payload.dibV5.data() + sizeof(header), pixels.data(), pixels.size());
        if (encodedImage.size() >= pngSignature.size() &&
            std::equal(pngSignature.begin(), pngSignature.end(), encodedImage.begin())) {
            payload.pngBytes.assign(encodedImage.begin(), encodedImage.end());
        }
        return S_OK;
    } catch (const std::bad_alloc&) {
        payload = {};
        return E_OUTOFMEMORY;
    } catch (...) {
        payload = {};
        return E_FAIL;
    }
}

HRESULT PrepareImagePayloadFromFile(const std::wstring& imagePath, ImagePayload& payload) noexcept {
    payload = {};
    if (imagePath.empty()) return E_INVALIDARG;
    try {
        const std::filesystem::path path(imagePath);
        std::error_code error;
        const auto size = std::filesystem::file_size(path, error);
        if (error || size == 0 || size > maxEncodedBytes || size > MAXDWORD) return E_INVALIDARG;
        std::vector<std::uint8_t> bytes(static_cast<std::size_t>(size));
        std::ifstream stream(path, std::ios::binary);
        if (!stream || !stream.read(reinterpret_cast<char*>(bytes.data()),
            static_cast<std::streamsize>(bytes.size()))) return E_FAIL;
        return PrepareImagePayload(bytes, payload);
    } catch (const std::bad_alloc&) {
        payload = {};
        return E_OUTOFMEMORY;
    } catch (...) {
        payload = {};
        return E_FAIL;
    }
}

bool SetImageClipboard(const ImagePayload& payload, HWND owner) noexcept {
    if (payload.dibV5.size() <= sizeof(BITMAPV5HEADER)) return false;
    std::unique_ptr<void, decltype(&GlobalFree)> dib(copyToGlobal(payload.dibV5), GlobalFree);
    if (!dib) return false;
    std::unique_ptr<void, decltype(&GlobalFree)> png(nullptr, GlobalFree);
    if (!payload.pngBytes.empty()) {
        png.reset(copyToGlobal(payload.pngBytes));
        if (!png) return false;
    }

    const UINT pngFormat = png ? RegisterClipboardFormatW(L"PNG") : 0;
    const HWND active = owner ? owner : GetActiveWindow();
    const HWND temporaryOwner = active ? nullptr : CreateWindowExW(0, L"STATIC", L"", 0,
        0, 0, 0, 0, HWND_MESSAGE, nullptr, GetModuleHandleW(nullptr), nullptr);
    const HWND clipboardOwner = active ? active : temporaryOwner;
    const std::unique_ptr<std::remove_pointer_t<HWND>, decltype(&DestroyWindow)> temporary(
        temporaryOwner, DestroyWindow);
    if (!clipboardOwner || !OpenClipboard(clipboardOwner)) return false;
    bool dibTransferred = false;
    if (EmptyClipboard()) {
        if (SetClipboardData(CF_DIBV5, dib.get())) {
            dib.release();
            dibTransferred = true;
        }
        if (dibTransferred && png && pngFormat && SetClipboardData(pngFormat, png.get())) png.release();
    }
    CloseClipboard();
    return dibTransferred;
}

} // namespace suira::clipboard