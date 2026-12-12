#pragma once

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <cstdint>
#include <span>
#include <string>
#include <vector>

namespace suira::clipboard {

struct ImagePayload {
    UINT width = 0;
    UINT height = 0;
    // Present only for PNG inputs; other decodable formats still receive CF_DIBV5.
    std::vector<std::uint8_t> pngBytes;
    // BITMAPV5HEADER followed by tightly packed, top-down BGRA pixels.
    std::vector<std::uint8_t> dibV5;
};

// Decodes in memory and prepares clipboard data without changing the system clipboard.
HRESULT PrepareImagePayload(std::span<const std::uint8_t> encodedImage, ImagePayload& payload) noexcept;
// Reads a bounded image file and prepares the same payload without publishing it.
HRESULT PrepareImagePayloadFromFile(const std::wstring& imagePath, ImagePayload& payload) noexcept;

// Publishes CF_DIBV5 and, for PNG inputs, the registered "PNG" clipboard format.
bool SetImageClipboard(const ImagePayload& payload, HWND owner = nullptr) noexcept;

} // namespace suira::clipboard