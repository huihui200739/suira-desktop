#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <immintrin.h>
#include <intrin.h>
#include <limits>
#include <vector>

struct SuiraMatchResult {
    int status;
    int shift;
    int top;
    int bottom;
    double score;
    double rivalScore;
};

namespace {
using Byte = std::uint8_t;
constexpr int FeatureCols = 96;
constexpr int FeatureStride = FeatureCols * 3;
constexpr int MaxDimension = 16384;
constexpr int MaxPixels = 40'000'000;
constexpr double Infinity = std::numeric_limits<double>::infinity();

enum Status { Duplicate = 1, Unmatched, Ambiguous, Matched };

bool validSize(int width, int height) {
    return width > 0 && width <= MaxDimension && height > 0 && height <= MaxDimension &&
        width * height <= MaxPixels;
}

int rgbDifference(const Byte* a, const Byte* b) {
    return std::abs(a[0] - b[0]) + std::abs(a[1] - b[1]) + std::abs(a[2] - b[2]);
}

double frameDifference(const Byte* a, const Byte* b, int pixels) {
    const int step = std::max(1, pixels / 5000) * 4;
    int changed = 0;
    int count = 0;
    for (int i = 0; i < pixels * 4; i += step) {
        changed += rgbDifference(a + i, b + i) > 24;
        ++count;
    }
    return double(changed) / count;
}

bool frameSettled(const Byte* a, const Byte* b, int width, int height) {
    if (frameDifference(a, b, width * height) < .0015) return true;
    const int step = std::max(1, int(std::sqrt(width * height / 12000.0)));
    std::uint64_t cells = 0;
    int changed = 0;
    int count = 0;
    int cellCount = 0;
    for (int y = 0; y < height; y += step) {
        for (int x = 0; x < width; x += step) {
            ++count;
            const int index = (y * width + x) * 4;
            if (rgbDifference(a + index, b + index) > 24) {
                ++changed;
                const auto cell = std::uint64_t{1} << (y * 8 / height * 8 + x * 8 / width);
                if (!(cells & cell) && ++cellCount > 4) return false;
                cells |= cell;
            }
        }
    }
    return double(changed) / count <= .02;
}

std::vector<Byte> extractFeatures(const Byte* rgba, int width, int height) {
    std::array<int, FeatureCols> offsets;
    for (int col = 0; col < FeatureCols; ++col) {
        offsets[col] = (8 + (col * (width - 25) + (FeatureCols - 1) / 2) / (FeatureCols - 1)) * 4;
    }
    // The next RGB write overwrites the copied alpha. The last write needs one spare byte.
    std::vector<Byte> features(height * FeatureStride + 1);
    for (int y = 0; y < height; ++y) {
        const Byte* source = rgba + y * width * 4;
        Byte* dest = features.data() + y * FeatureStride;
        for (int col = 0; col < FeatureCols; ++col) {
            std::memcpy(dest + col * 3, source + offsets[col], 4);
        }
    }
    return features;
}

std::vector<int> movingColumns(const Byte* a, const Byte* b, int height) {
    std::array<int, FeatureCols> changes{};
    int samples = 0;
    for (int y = 0; y < height; y += 3) {
        ++samples;
        for (int col = 0; col < FeatureCols; ++col) {
            const int index = y * FeatureStride + col * 3;
            changes[col] += rgbDifference(a + index, b + index) > 24;
        }
    }
    const double threshold = std::max({2.0, samples * .03, *std::max_element(changes.begin(), changes.end()) * .15});
    std::vector<int> columns;
    for (int col = 0; col < FeatureCols; ++col) {
        if (changes[col] >= threshold) columns.push_back(col * 3);
    }
    if (columns.size() < 2 || columns.size() == FeatureCols) columns.clear();
    return columns;
}

std::vector<Byte> packColumns(const Byte* input, int height, const std::vector<int>& columns, int stride) {
    std::vector<Byte> output(height * stride);
    for (int y = 0; y < height; ++y) {
        const Byte* source = input + y * FeatureStride;
        Byte* target = output.data() + y * stride;
        for (int offset : columns) {
            std::memcpy(target, source + offset, 3);
            target += 3;
        }
    }
    return output;
}

std::vector<Byte> registrationFeatures(const Byte* input, int height, int stride) {
    std::vector<Byte> output(height * stride);
    const auto zero = _mm_setzero_si128();
    // For RGB sums up to 765, the high half of sum * 21846 is floor(sum / 3).
    const auto third = _mm_set1_epi16(21846);
    for (int y = 0; y < height; ++y) {
        const Byte* above = input + std::max(0, y - 1) * stride;
        const Byte* center = input + y * stride;
        const Byte* below = input + std::min(height - 1, y + 1) * stride;
        Byte* target = output.data() + y * stride;
        for (int x = 0; x < stride; x += 16) {
            const auto a = _mm_loadu_si128(reinterpret_cast<const __m128i*>(above + x));
            const auto b = _mm_loadu_si128(reinterpret_cast<const __m128i*>(center + x));
            const auto c = _mm_loadu_si128(reinterpret_cast<const __m128i*>(below + x));
            const auto low = _mm_add_epi16(_mm_add_epi16(_mm_unpacklo_epi8(a, zero), _mm_unpacklo_epi8(b, zero)),
                                           _mm_unpacklo_epi8(c, zero));
            const auto high = _mm_add_epi16(_mm_add_epi16(_mm_unpackhi_epi8(a, zero), _mm_unpackhi_epi8(b, zero)),
                                            _mm_unpackhi_epi8(c, zero));
            const auto mean = _mm_packus_epi16(_mm_mulhi_epu16(low, third), _mm_mulhi_epu16(high, third));
            _mm_storeu_si128(reinterpret_cast<__m128i*>(target + x), mean);
        }
    }
    return output;
}

int rowSumSse2(const Byte* a, const Byte* b, int stride) {
    const auto zero = _mm_setzero_si128();
    const auto limit = _mm_set1_epi8(80);
    auto sum = zero;
    for (int x = 0; x < stride; x += 16) {
        const auto left = _mm_loadu_si128(reinterpret_cast<const __m128i*>(a + x));
        const auto right = _mm_loadu_si128(reinterpret_cast<const __m128i*>(b + x));
        const auto delta = _mm_or_si128(_mm_subs_epu8(left, right), _mm_subs_epu8(right, left));
        sum = _mm_add_epi64(sum, _mm_sad_epu8(_mm_min_epu8(delta, limit), zero));
    }
    return _mm_cvtsi128_si32(sum) + _mm_cvtsi128_si32(_mm_srli_si128(sum, 8));
}

__forceinline __m256i clampedSadAvx2(const Byte* a, const Byte* b, __m256i limit) {
    const auto left = _mm256_loadu_si256(reinterpret_cast<const __m256i*>(a));
    const auto right = _mm256_loadu_si256(reinterpret_cast<const __m256i*>(b));
    const auto delta = _mm256_sub_epi8(_mm256_max_epu8(left, right), _mm256_min_epu8(left, right));
    return _mm256_sad_epu8(_mm256_min_epu8(delta, limit), _mm256_setzero_si256());
}

// Keep the AVX2 instructions inside this function while the TU targets baseline x64.
__declspec(noinline) int rowSumAvx2(const Byte* a, const Byte* b, int stride) {
    const auto zero = _mm256_setzero_si256();
    const auto limit = _mm256_set1_epi8(80);
    auto sum0 = zero;
    auto sum1 = zero;
    auto sum2 = zero;
    int x = 0;
    for (; x + 96 <= stride; x += 96) {
        sum0 = _mm256_add_epi64(sum0, clampedSadAvx2(a + x, b + x, limit));
        sum1 = _mm256_add_epi64(sum1, clampedSadAvx2(a + x + 32, b + x + 32, limit));
        sum2 = _mm256_add_epi64(sum2, clampedSadAvx2(a + x + 64, b + x + 64, limit));
    }
    for (; x < stride; x += 32) sum0 = _mm256_add_epi64(sum0, clampedSadAvx2(a + x, b + x, limit));
    const auto sum = _mm256_add_epi64(sum0, _mm256_add_epi64(sum1, sum2));
    const auto halves = _mm_add_epi64(_mm256_castsi256_si128(sum), _mm256_extracti128_si256(sum, 1));
    const int total = _mm_cvtsi128_si32(halves) + _mm_cvtsi128_si32(_mm_srli_si128(halves, 8));
    _mm256_zeroupper();
    return total;
}

bool supportsAvx2() {
    int cpu[4];
    __cpuid(cpu, 0);
    if (cpu[0] < 7) return false;
    __cpuid(cpu, 1);
    constexpr int AvxAndOsxsave = (1 << 28) | (1 << 27);
    if ((cpu[2] & AvxAndOsxsave) != AvxAndOsxsave || (_xgetbv(0) & 6) != 6) return false;
    __cpuidex(cpu, 7, 0);
    return (cpu[1] & (1 << 5)) != 0;
}

struct RowError {
    int (*sum)(const Byte*, const Byte*, int);
    int stride;
    const double* values;

    double operator()(const Byte* a, int ay, const Byte* b, int by) const {
        return values[sum(a + ay * stride, b + by * stride, stride)];
    }
};

struct Candidate {
    int shift;
    int order;
    double score;
};

double similarityLimit(double best) {
    return best + std::max(.06, best * .4);
}

SuiraMatchResult matchFrames(const Byte* previous, const Byte* current, int width, int height,
                            bool hasBands, int top, int bottom) {
    if (frameSettled(previous, current, width, height)) return {Duplicate};
    auto rawA = extractFeatures(previous, width, height);
    auto rawB = extractFeatures(current, width, height);
    const auto columns = movingColumns(rawA.data(), rawB.data(), height);
    const bool masked = !columns.empty();
    const int channels = masked ? int(columns.size()) * 3 : FeatureStride;
    const int stride = (channels + 31) / 32 * 32;
    static const auto rowSum = supportsAvx2() ? rowSumAvx2 : rowSumSse2;
    // Normalize each row before summing, with the same double rounding as JavaScript.
    std::array<double, 80 * FeatureStride + 1> values;
    for (int sum = 0; sum <= 80 * channels; ++sum) values[sum] = double(sum) / channels;
    const RowError rowError{rowSum, stride, values.data()};
    if (masked) {
        rawA = packColumns(rawA.data(), height, columns, stride);
        rawB = packColumns(rawB.data(), height, columns, stride);
    }

    if (!hasBands) {
        constexpr int MinimumBody = 96;
        while (top < height - MinimumBody && rowError(rawA.data(), top, rawB.data(), top) < .7) ++top;
        while (bottom < height - top - MinimumBody) {
            const int y = height - bottom - 1;
            if (rowError(rawA.data(), y, rawB.data(), y) >= .7) break;
            ++bottom;
        }
    }

    const int body = height - top - bottom;
    const int distances = body - std::max(48, int(std::floor(body * .18)));
    const double undefinedScore = std::numeric_limits<double>::quiet_NaN();
    if (distances < 1) return {Unmatched, 0, 0, 0, undefinedScore};

    std::vector<Byte> movingRows;
    std::vector<Byte> alignedA, alignedB;
    const Byte* a = rawA.data();
    const Byte* b = rawB.data();
    if (masked) {
        movingRows.resize(height);
        for (int y = 0; y < height; ++y) movingRows[y] = rowError(a, y, b, y) > .7;
        alignedA = registrationFeatures(a, height, stride);
        alignedB = registrationFeatures(b, height, stride);
        a = alignedA.data();
        b = alignedB.data();
    }

    const int samples = masked ? 64 : 32;
    const int denominator = samples - 1;
    std::vector<Candidate> candidates;
    candidates.reserve(2 * distances);
    double lowestSparse = Infinity;
    constexpr std::size_t DenseLimit = 24;
    std::vector<double> sparseLeaders;
    sparseLeaders.reserve(DenseLimit);
    double cutoff = Infinity;
    for (int direction : {1, -1}) {
        for (int distance = 1; distance <= distances; ++distance) {
            const int overlap = body - distance;
            const int offsetA = direction > 0 ? distance : 0;
            const int offsetB = direction < 0 ? distance : 0;
            double error = 0;
            int count = 0;
            for (int n = 0, row = denominator / 2; n < samples; ++n, row += overlap - 1) {
                const int y = top + row / denominator;
                const int ay = y + offsetA;
                const int by = y + offsetB;
                if (masked && (!movingRows[ay] || !movingRows[by])) continue;
                error += rowError(a, ay, b, by);
                ++count;
                // Even if all remaining rows have zero error, this score
                // cannot reach the dense shortlist or the ambiguity window.
                if (error > cutoff) {
                    count = 0;
                    break;
                }
            }
            const double score = count >= (masked ? 6 : 1) ? error / count : Infinity;
            candidates.push_back({distance * direction, int(candidates.size()), score});
            if (masked && score < Infinity) {
                if (sparseLeaders.size() < DenseLimit) {
                    sparseLeaders.push_back(score);
                    std::push_heap(sparseLeaders.begin(), sparseLeaders.end());
                } else if (score < sparseLeaders.front()) {
                    std::pop_heap(sparseLeaders.begin(), sparseLeaders.end());
                    sparseLeaders.back() = score;
                    std::push_heap(sparseLeaders.begin(), sparseLeaders.end());
                }
                if (sparseLeaders.size() == DenseLimit) cutoff = sparseLeaders.front() * samples;
            } else if (!masked && score < lowestSparse) {
                lowestSparse = score;
                cutoff = similarityLimit(lowestSparse) * samples;
            }
        }
    }

    const auto byScore = [](const Candidate& lhs, const Candidate& rhs) { return lhs.score < rhs.score; };
    if (masked) {
        const auto denseCount = std::min(DenseLimit, candidates.size());
        std::partial_sort(candidates.begin(), candidates.begin() + denseCount, candidates.end(),
                          [](const Candidate& lhs, const Candidate& rhs) {
                              if (lhs.score == rhs.score) return lhs.order < rhs.order;
                              return lhs.score < rhs.score;
                          });
        candidates.resize(denseCount);
        std::vector<double> weights(height);
        for (int y = top; y < height - bottom; ++y) {
            if (!movingRows[y]) continue;
            const double contrast = rowError(a, y, a, std::min(height - 1, y + 1));
            weights[y] = 1 + std::min(4.0, contrast / 3);
        }
        for (auto& candidate : candidates) {
            const int distance = std::abs(candidate.shift);
            const int offsetA = std::max(0, candidate.shift);
            const int offsetB = std::max(0, -candidate.shift);
            double error = 0;
            double weightSum = 0;
            for (int y = top; y < top + body - distance; y += 2) {
                const int ay = y + offsetA;
                const int by = y + offsetB;
                if (!movingRows[ay] || !movingRows[by]) continue;
                const double weight = weights[ay];
                error += rowError(a, ay, b, by) * weight;
                weightSum += weight;
            }
            candidate.score = weightSum >= 12 ? error / weightSum : Infinity;
        }
    }

    const auto& best = *std::min_element(candidates.begin(), candidates.end(), byScore);
    if (best.score > 3.6) return {Unmatched, 0, 0, 0, best.score};
    double rival = Infinity;
    for (const auto& candidate : candidates) {
        if ((candidate.shift > 0) != (best.shift > 0) || std::abs(candidate.shift - best.shift) > 3) {
            rival = std::min(rival, candidate.score);
        }
    }
    if (rival <= similarityLimit(best.score)) return {Ambiguous, 0, 0, 0, best.score, rival};
    return {Matched, best.shift, top, bottom, best.score};
}
} // namespace

#ifndef SUIRA_STITCH_EXPORT
#define SUIRA_STITCH_EXPORT __declspec(dllexport)
#endif

extern "C" SUIRA_STITCH_EXPORT int suira_frame_difference(const std::uint8_t* a, const std::uint8_t* b,
                                                         int width, int height, double* outDiff) {
    if (!a || !b || !outDiff || !validSize(width, height)) return 0;
    *outDiff = frameDifference(a, b, width * height);
    return 1;
}

extern "C" SUIRA_STITCH_EXPORT int suira_match_frames(const std::uint8_t* previous, const std::uint8_t* current,
                                                     int width, int height, int hasBands, int top, int bottom,
                                                     SuiraMatchResult* outResult) {
    if (!previous || !current || !outResult || !validSize(width, height) || width < 25) return 0;
    if (!hasBands) top = bottom = 0;
    if (top < 0 || top > height || bottom < 0 || bottom > height - top) return 0;
    try {
        *outResult = matchFrames(previous, current, width, height, hasBands != 0, top, bottom);
        return 1;
    } catch (...) {
        return 0;
    }
}
