#ifndef SUIRA_INPUT_H
#define SUIRA_INPUT_H

#include <stdint.h>

#if defined(_WIN32) && !defined(SUIRA_INPUT_STATIC)
#define SUIRA_INPUT_API __declspec(dllexport)
#else
#define SUIRA_INPUT_API
#endif

#ifdef __cplusplus
extern "C" {
#endif

typedef struct SuiraInput SuiraInput;

enum SuiraInputWatch { SUIRA_WATCH_KEYS = 1, SUIRA_WATCH_POINTER = 2, SUIRA_WATCH_TAP = 4, SUIRA_WATCH_ALT_SHORTCUT = 8 };
enum SuiraInputType { SUIRA_DOWN = 1, SUIRA_UP = 2, SUIRA_UP_TAINT = 3, SUIRA_POINTER = 4 };
enum SuiraPointerFlags { SUIRA_POINTER_DOWN = 1, SUIRA_POINTER_MOVE = 2 };
enum SuiraPollResult { SUIRA_EVENT = 1, SUIRA_TIMEOUT = 0, SUIRA_STOPPED = -1, SUIRA_EVENT_ERROR = -2 };

typedef struct SuiraInputEvent {
    uint32_t type;
    int32_t x;
    int32_t y;
    uint32_t flags;
} SuiraInputEvent;

// Each subscription has a single polling consumer. The subscriptions share one hook thread.
// A null return means startup failed. win32Error may be null.
SUIRA_INPUT_API SuiraInput* suira_input_start(uint32_t watches,
    const uint32_t* vkCodes, uint32_t count, const uint32_t* excludeVkCodes,
    uint32_t excludeCount, uint32_t* win32Error);
// Optional shared auto-reset event. The caller owns it until stop returns.
// Key records carry the monotonic edge time in flags (milliseconds modulo 2^32).
SUIRA_INPUT_API void suira_input_set_wake(SuiraInput* handle, void* event);
// Call interrupt from any thread to wake an infinite poll (timeoutMs == UINT32_MAX).
// After the polling caller has returned, call stop once to remove and free the subscription.
SUIRA_INPUT_API void suira_input_interrupt(SuiraInput* handle);
SUIRA_INPUT_API void suira_input_stop(SuiraInput* handle);
SUIRA_INPUT_API int suira_input_poll_event(SuiraInput* handle, SuiraInputEvent* event, uint32_t timeoutMs);

enum SuiraForegroundResult {
    SUIRA_FG_OK = 1, SUIRA_FG_FAILED = 0, SUIRA_FG_TARGET_CHANGED = -1,
    SUIRA_FG_INPUT_CHANGED = -2, SUIRA_FG_FOREGROUND_CHANGED = -3,
    SUIRA_FG_FOCUS_FAILED = -4, SUIRA_FG_UNRESPONSIVE = -5,
    SUIRA_FG_MODIFIERS_HELD = -6, SUIRA_FG_NOT_OWNED = -7
};

// UTF-8 JSON. Returns bytes written (excluding NUL), or negative required capacity (including NUL).
SUIRA_INPUT_API int suira_fg_snapshot_json(uint64_t hwndOrZero, char* outBuf, int outCap);
SUIRA_INPUT_API int suira_fg_at_point_json(int x, int y, char* outBuf, int outCap);
SUIRA_INPUT_API int suira_fg_focus(uint64_t hwnd, uint32_t pid, int64_t startedAt);
SUIRA_INPUT_API int suira_fg_paste(uint64_t hwnd, uint32_t pid, int64_t startedAt,
    uint32_t ownerPid, uint64_t expectedFocusHwnd);
SUIRA_INPUT_API int suira_fg_place_own(uint64_t hwnd, uint32_t ownerPid, int x, int y, int w, int h);

#ifdef __cplusplus
}
#endif

#endif
