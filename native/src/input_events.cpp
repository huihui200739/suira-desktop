#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <process.h>

#include <array>
#include <atomic>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>

#include "suira_input.h"

namespace {
constexpr auto keyCount = 256u;
constexpr auto queueSize = 256u;
constexpr auto addMessage = WM_APP + 1;
constexpr auto removeMessage = WM_APP + 2;
constexpr auto moveMessage = WM_APP + 3;
constexpr UINT_PTR moveTimer = 1;
constexpr UINT moveIntervalMs = 16;

struct CloseWinHandle {
    void operator()(void* value) const { CloseHandle(value); }
};
using WinHandle = std::unique_ptr<void, CloseWinHandle>;

class PhysicalCoordinates {
    DPI_AWARENESS_CONTEXT previous_ = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
public:
    ~PhysicalCoordinates() { if (previous_) SetThreadDpiAwarenessContext(previous_); }
};

constexpr bool mouseKey(unsigned vk) {
    return vk == VK_LBUTTON || vk == VK_RBUTTON || vk == VK_MBUTTON || vk == VK_XBUTTON1 || vk == VK_XBUTTON2;
}
bool isDown(int vk) { return (GetAsyncKeyState(vk) & 0x8000) != 0; }
}

struct SuiraInput {
    std::atomic<HANDLE> wake{nullptr};
    WinHandle ready{CreateEventW(nullptr, FALSE, FALSE, nullptr)};
    std::array<SuiraInputEvent, queueSize> queue{};
    std::atomic<unsigned> write{0};
    std::atomic<unsigned> read{0};
    std::atomic<bool> interrupted{false};
    std::atomic<bool> overflow{false};
    std::array<bool, keyCount> target{};
    std::array<bool, keyCount> exclude{};
    unsigned remaining = 0;
    unsigned excluded = 0;
    bool keys = false;
    bool tap = false;
    bool altShortcut = false;
    bool needsKeyboard = false;
    bool needsMouse = false;
    bool pointer = false;
    bool held = false;
    bool tainted = false;
    DWORD error = 0;
    SuiraInput* next = nullptr;

    bool push(SuiraInputEvent event) {
        if (interrupted.load(std::memory_order_relaxed) || overflow.load(std::memory_order_relaxed)) return false;
        const auto index = write.load(std::memory_order_relaxed);
        const auto used = index - read.load(std::memory_order_acquire);
        // Leave space for button and key edges when the consumer falls behind.
        if ((event.flags & SUIRA_POINTER_MOVE) && used >= queueSize / 2) return false;
        if (used == queueSize) {
            overflow.store(true, std::memory_order_release);
        } else {
            if (event.type != SUIRA_POINTER) event.flags = GetTickCount();
            queue[index % queueSize] = event;
            write.store(index + 1, std::memory_order_release);
        }
        if (auto shared = wake.load(std::memory_order_acquire)) SetEvent(shared);
        else SetEvent(ready.get());
        return used < queueSize;
    }

    void keyEdge() {
        if (remaining) {
            tainted = false;
            if (held) { held = false; push({SUIRA_UP, 0, 0, 0}); }
        } else if (excluded) {
            tainted = true;
            if (held) { held = false; push({SUIRA_UP_TAINT, 0, 0, 0}); }
        } else if (!tainted && !held) {
            held = true;
            push({SUIRA_DOWN, 0, 0, 0});
        }
    }
};

namespace {
// Only start/stop callers take the lifecycle lock. Hook callbacks own the list and state.
struct LifecycleLock {
    SRWLOCK handle = SRWLOCK_INIT;
    void lock() { AcquireSRWLockExclusive(&handle); }
    void unlock() { ReleaseSRWLockExclusive(&handle); }
} lifecycle;
WinHandle hookThread;
WinHandle commandComplete;
DWORD hookThreadId = 0;
unsigned subscriptions = 0;

SuiraInput* watchers = nullptr;
HHOOK keyboardHook = nullptr;
HHOOK mouseHook = nullptr;
std::array<bool, keyCount> pressed{}, consumed{};
POINT pendingPoint{};
UINT_PTR pendingTimer = 0;
bool moveScheduled = false;
bool movePending = false;

void updateKey(SuiraInput& watch, unsigned vk, bool down, bool& changed) {
    if (watch.target[vk]) { down ? --watch.remaining : ++watch.remaining; changed = true; }
    if (watch.exclude[vk]) { down ? ++watch.excluded : --watch.excluded; changed = true; }
}

unsigned genericModifier(unsigned vk) {
    if (vk == VK_LSHIFT || vk == VK_RSHIFT) return VK_SHIFT;
    if (vk == VK_LCONTROL || vk == VK_RCONTROL) return VK_CONTROL;
    if (vk == VK_LMENU || vk == VK_RMENU) return VK_MENU;
    return 0;
}

void keyState(unsigned vk, bool down) {
    if (vk >= keyCount || pressed[vk] == down) return;
    pressed[vk] = down;
    const unsigned generic = genericModifier(vk);
    const bool anySide = generic && (pressed[vk & ~1u] || pressed[vk | 1u]);
    const bool genericChanged = generic && pressed[generic] != anySide;
    if (genericChanged) pressed[generic] = anySide;
    for (auto watch = watchers; watch; watch = watch->next) {
        if (watch->altShortcut) continue;
        bool changed = false;
        updateKey(*watch, vk, down, changed);
        if (genericChanged) updateKey(*watch, generic, anySide, changed);
        if (changed) watch->keyEdge();
    }
}

LRESULT CALLBACK keyboardProc(int code, WPARAM message, LPARAM data) {
    if (code == HC_ACTION) {
        const auto& key = *reinterpret_cast<const KBDLLHOOKSTRUCT*>(data);
        unsigned vk = key.vkCode;
        if (vk == VK_SHIFT) vk = key.scanCode == 0x36 ? VK_RSHIFT : VK_LSHIFT;
        if (vk == VK_CONTROL) vk = key.flags & LLKHF_EXTENDED ? VK_RCONTROL : VK_LCONTROL;
        if (vk == VK_MENU) vk = key.flags & LLKHF_EXTENDED ? VK_RMENU : VK_LMENU;
        const bool down = !(key.flags & LLKHF_UP);
        const bool fresh = vk < keyCount && !pressed[vk];
        keyState(vk, down); // Cancel standalone Alt before dispatching a chord.
        if (vk < keyCount && !(key.flags & LLKHF_INJECTED)) {
            if (consumed[vk]) {
                if (!down) consumed[vk] = false;
                return 1;
            }
            if (down && fresh && pressed[VK_MENU] && (key.flags & LLKHF_ALTDOWN) &&
                !pressed[VK_CONTROL] && !pressed[VK_SHIFT] && !pressed[VK_LWIN] && !pressed[VK_RWIN]) {
                for (auto watch = watchers; watch; watch = watch->next) {
                    if (!watch->altShortcut || !watch->target[vk]) continue;
                    if (!watch->push({SUIRA_DOWN, 0, 0, 0})) break;
                    consumed[vk] = true;
                    return 1;
                }
            }
        }
    }
    return CallNextHookEx(nullptr, code, message, data);
}

bool pointerDown() { return pressed[VK_LBUTTON] || pressed[VK_RBUTTON]; }

void emitPointer(POINT point, unsigned flags) {
    if (pointerDown()) flags |= SUIRA_POINTER_DOWN;
    for (auto watch = watchers; watch; watch = watch->next) {
        if (watch->pointer) watch->push({SUIRA_POINTER, point.x, point.y, flags});
    }
}

LRESULT CALLBACK mouseProc(int code, WPARAM message, LPARAM data) {
    if (code == HC_ACTION) {
        const auto& mouse = *reinterpret_cast<const MSLLHOOKSTRUCT*>(data);
        switch (message) {
        case WM_MOUSEWHEEL: case WM_MOUSEHWHEEL:
            // Ctrl+wheel is a zoom gesture, not a standalone tap.
            for (auto watch = watchers; watch; watch = watch->next) {
                if (watch->held && watch->tap) {
                    watch->tainted = true;
                    watch->held = false;
                    watch->push({SUIRA_UP_TAINT, 0, 0, 0});
                }
            }
            break;
        case WM_MOUSEMOVE:
            if (pointerDown()) {
                pendingPoint = mouse.pt;
                movePending = true;
                if (!moveScheduled) moveScheduled = PostThreadMessageW(hookThreadId, moveMessage, 0, 0) != FALSE;
            }
            break;
        case WM_LBUTTONDOWN: case WM_LBUTTONUP: case WM_RBUTTONDOWN: case WM_RBUTTONUP: {
            const unsigned vk = message == WM_LBUTTONDOWN || message == WM_LBUTTONUP ? VK_LBUTTON : VK_RBUTTON;
            const bool down = message == WM_LBUTTONDOWN || message == WM_RBUTTONDOWN;
            if (pressed[vk] != down) {
                movePending = false;
                keyState(vk, down);
                emitPointer(mouse.pt, 0);
            }
            break;
        }
        case WM_MBUTTONDOWN: case WM_MBUTTONUP:
            keyState(VK_MBUTTON, message == WM_MBUTTONDOWN);
            break;
        case WM_XBUTTONDOWN: case WM_XBUTTONUP:
            keyState(HIWORD(mouse.mouseData) == XBUTTON1 ? VK_XBUTTON1 : VK_XBUTTON2, message == WM_XBUTTONDOWN);
            break;
        }
    }
    return CallNextHookEx(nullptr, code, message, data);
}

void updateHooks() {
    bool keyboard = false, mouse = false;
    for (auto watch = watchers; watch; watch = watch->next) {
        keyboard |= watch->needsKeyboard;
        mouse |= watch->needsMouse;
    }
    if (keyboardHook && !keyboard) { UnhookWindowsHookEx(keyboardHook); keyboardHook = nullptr; consumed.fill(false); }
    if (mouseHook && !mouse) {
        UnhookWindowsHookEx(mouseHook);
        mouseHook = nullptr;
        movePending = false;
    }
}

void addWatch(SuiraInput& watch) {
    HMODULE module = nullptr;
    GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
        reinterpret_cast<LPCWSTR>(&keyboardProc), &module);
    if (watch.needsKeyboard && !keyboardHook) {
        keyboardHook = SetWindowsHookExW(WH_KEYBOARD_LL, keyboardProc, module, 0);
        if (!keyboardHook) { watch.error = GetLastError(); return; }
        for (unsigned vk = 1; vk < keyCount; ++vk) if (!mouseKey(vk)) pressed[vk] = isDown(vk);
    }
    if (watch.needsMouse && !mouseHook) {
        mouseHook = SetWindowsHookExW(WH_MOUSE_LL, mouseProc, module, 0);
        if (!mouseHook) { watch.error = GetLastError(); updateHooks(); return; }
        for (unsigned vk : {VK_LBUTTON, VK_RBUTTON, VK_MBUTTON, VK_XBUTTON1, VK_XBUTTON2}) pressed[vk] = isDown(vk);
    }
    for (unsigned vk = 1; vk < keyCount; ++vk) {
        if (watch.target[vk] && !pressed[vk]) ++watch.remaining;
        if (watch.exclude[vk] && pressed[vk]) ++watch.excluded;
    }
    watch.next = watchers;
    watchers = &watch;
    // A Ctrl key already down when settings were applied is not a fresh tap.
    if (watch.tap && !watch.remaining) watch.tainted = true;
    if (watch.keys && !watch.altShortcut) watch.keyEdge();
}

void flushMove() {
    moveScheduled = false;
    if (!movePending) return;
    movePending = false;
    emitPointer(pendingPoint, SUIRA_POINTER_MOVE);
}

unsigned __stdcall runHooks(void*) {
    const PhysicalCoordinates dpi;
    MSG msg;
    PeekMessageW(&msg, nullptr, 0, 0, PM_NOREMOVE);
    SetEvent(commandComplete.get());
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
        switch (msg.message) {
        case addMessage:
            addWatch(*reinterpret_cast<SuiraInput*>(msg.lParam));
            SetEvent(commandComplete.get());
            break;
        case removeMessage: {
            const auto watch = reinterpret_cast<SuiraInput*>(msg.lParam);
            auto link = &watchers;
            while (*link != watch) link = &(*link)->next;
            *link = watch->next;
            updateHooks();
            SetEvent(commandComplete.get());
            break;
        }
        case moveMessage:
            if (movePending) pendingTimer = SetTimer(nullptr, moveTimer, moveIntervalMs, nullptr);
            if (!pendingTimer) flushMove();
            break;
        case WM_TIMER:
            if (pendingTimer && msg.wParam == pendingTimer) {
                KillTimer(nullptr, pendingTimer);
                pendingTimer = 0;
                flushMove();
            }
            break;
        }
    }
    if (pendingTimer) KillTimer(nullptr, pendingTimer);
    pendingTimer = 0;
    moveScheduled = false;
    movePending = false;
    watchers = nullptr;
    updateHooks();
    return 0;
}

DWORD startHooks() {
    commandComplete.reset(CreateEventW(nullptr, FALSE, FALSE, nullptr));
    if (!commandComplete) return GetLastError();
    unsigned threadId = 0;
    hookThread.reset(reinterpret_cast<HANDLE>(_beginthreadex(nullptr, 0, runHooks, nullptr, 0, &threadId)));
    if (!hookThread) { commandComplete.reset(); return ERROR_NOT_ENOUGH_MEMORY; }
    hookThreadId = threadId;
    WaitForSingleObject(commandComplete.get(), INFINITE);
    return 0;
}

void stopHooks() {
    PostThreadMessageW(hookThreadId, WM_QUIT, 0, 0);
    WaitForSingleObject(hookThread.get(), INFINITE);
    hookThread.reset();
    commandComplete.reset();
}

DWORD sendCommand(UINT message, SuiraInput* watch) {
    if (!PostThreadMessageW(hookThreadId, message, 0, reinterpret_cast<LPARAM>(watch))) return GetLastError();
    WaitForSingleObject(commandComplete.get(), INFINITE);
    return watch->error;
}
}

SuiraInput* suira_input_start(uint32_t watches, const uint32_t* codes, uint32_t count,
    const uint32_t* excluded, uint32_t excludeCount, uint32_t* win32Error) {
    const auto fail = [win32Error](DWORD error) -> SuiraInput* {
        if (win32Error) *win32Error = error;
        return nullptr;
    };
    const bool keys = (watches & SUIRA_WATCH_KEYS) != 0;
    if (!watches || (watches & ~(SUIRA_WATCH_KEYS | SUIRA_WATCH_POINTER | SUIRA_WATCH_TAP | SUIRA_WATCH_ALT_SHORTCUT)) ||
        ((watches & SUIRA_WATCH_TAP) && !keys) ||
        (keys && (!count || !codes || (excludeCount && !excluded)))) return fail(ERROR_INVALID_PARAMETER);
    auto watch = std::unique_ptr<SuiraInput>(new (std::nothrow) SuiraInput);
    if (!watch) return fail(ERROR_NOT_ENOUGH_MEMORY);
    if (!watch->ready) return fail(GetLastError());
    watch->altShortcut = (watches & SUIRA_WATCH_ALT_SHORTCUT) != 0;
    if (watch->altShortcut) {
        if (watches != (SUIRA_WATCH_KEYS | SUIRA_WATCH_ALT_SHORTCUT) || count != 1 || excludeCount)
            return fail(ERROR_INVALID_PARAMETER);
        const unsigned vk = codes[0];
        if (!(('A' <= vk && vk <= 'Z') || ('0' <= vk && vk <= '9') || vk == VK_OEM_PLUS || vk == VK_OEM_MINUS))
            return fail(ERROR_INVALID_PARAMETER);
    }
    watch->keys = keys;
    watch->tap = (watches & SUIRA_WATCH_TAP) != 0;
    watch->pointer = (watches & SUIRA_WATCH_POINTER) != 0;
    watch->needsMouse = watch->pointer;
    const auto addKeys = [&](auto& mask, const uint32_t* values, uint32_t length) {
        for (unsigned i = 0; i < length; ++i) {
            const auto vk = values[i];
            if (!vk || vk >= 255) return false;
            mask[vk] = true;
            if (mouseKey(vk)) watch->needsMouse = true;
            else watch->needsKeyboard = true;
        }
        return true;
    };
    if (keys && (!addKeys(watch->target, codes, count) || !addKeys(watch->exclude, excluded, excludeCount))) {
        return fail(ERROR_INVALID_PARAMETER);
    }
    const std::lock_guard lock(lifecycle);
    if (!subscriptions) if (const DWORD error = startHooks()) return fail(error);
    if (const DWORD error = sendCommand(addMessage, watch.get())) {
        if (!subscriptions) stopHooks();
        return fail(error);
    }
    ++subscriptions;
    if (win32Error) *win32Error = 0;
    return watch.release();
}

void suira_input_set_wake(SuiraInput* handle, void* event) {
    if (!handle || !event) return;
    handle->wake.store(event, std::memory_order_release);
    SetEvent(event); // Includes events queued before attachment.
}

void suira_input_interrupt(SuiraInput* handle) {
    if (!handle) return;
    handle->interrupted.store(true, std::memory_order_release);
    SetEvent(handle->ready.get());
}

void suira_input_stop(SuiraInput* handle) {
    if (!handle) return;
    const std::lock_guard lock(lifecycle);
    if (subscriptions == 1) stopHooks();
    else sendCommand(removeMessage, handle);
    --subscriptions;
    delete handle;
}

int suira_input_poll_event(SuiraInput* handle, SuiraInputEvent* event, uint32_t timeoutMs) {
    if (!handle || !event) return SUIRA_EVENT_ERROR;
    const auto start = timeoutMs != INFINITE && timeoutMs ? GetTickCount64() : 0;
    auto wait = timeoutMs;
    for (;;) {
        if (handle->interrupted.load(std::memory_order_acquire)) return SUIRA_STOPPED;
        if (handle->overflow.load(std::memory_order_acquire)) return SUIRA_EVENT_ERROR;
        const auto index = handle->read.load(std::memory_order_relaxed);
        if (index != handle->write.load(std::memory_order_acquire)) {
            *event = handle->queue[index % queueSize];
            handle->read.store(index + 1, std::memory_order_release);
            return SUIRA_EVENT;
        }
        if (!wait) return SUIRA_TIMEOUT;
        const auto result = WaitForSingleObject(handle->ready.get(), wait);
        if (result == WAIT_TIMEOUT) return SUIRA_TIMEOUT;
        if (result != WAIT_OBJECT_0) return SUIRA_EVENT_ERROR;
        if (timeoutMs != INFINITE) {
            const auto elapsed = GetTickCount64() - start;
            wait = elapsed < timeoutMs ? timeoutMs - static_cast<uint32_t>(elapsed) : 0;
        }
    }
}

namespace {
HWND windowHandle(uint64_t native) { return reinterpret_cast<HWND>(static_cast<uintptr_t>(native)); }

int64_t processStartedAt(HANDLE process) {
    FILETIME created, exited, kernel, user;
    if (!GetProcessTimes(process, &created, &exited, &kernel, &user)) return 0;
    const uint64_t ticks = (static_cast<uint64_t>(created.dwHighDateTime) << 32) | created.dwLowDateTime;
    return static_cast<int64_t>(ticks / 10000) - 11644473600000LL;
}

bool matches(HWND target, DWORD pid, int64_t started) {
    if (started <= 0 || !IsWindow(target)) return false;
    DWORD actual = 0;
    GetWindowThreadProcessId(target, &actual);
    if (!pid || actual != pid) return false;
    const WinHandle process(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid));
    return process && processStartedAt(process.get()) == started;
}

std::string rectSize(const RECT& rect) {
    return "\"width\":" + std::to_string(rect.right - rect.left) + ",\"height\":" + std::to_string(rect.bottom - rect.top);
}

std::string jsonString(std::wstring_view text) {
    std::string result = "\"";
    if (!text.empty()) {
        const int length = static_cast<int>(text.size());
        const int bytes = WideCharToMultiByte(CP_UTF8, 0, text.data(), length, nullptr, 0, nullptr, nullptr);
        std::string utf8(bytes, '\0');
        if (bytes) WideCharToMultiByte(CP_UTF8, 0, text.data(), length, utf8.data(), bytes, nullptr, nullptr);
        constexpr char hex[] = "0123456789abcdef";
        for (unsigned char ch : utf8) {
            if (ch == '"' || ch == '\\') { result += '\\'; result += static_cast<char>(ch); }
            else if (ch < 0x20) { result += "\\u00"; result += hex[ch >> 4]; result += hex[ch & 15]; }
            else result += static_cast<char>(ch);
        }
    }
    return result + '"';
}

int writeJson(std::string_view json, char* out, int capacity) {
    const int required = static_cast<int>(json.size()) + 1;
    if (!out || capacity < required) return -required;
    std::memcpy(out, json.data(), json.size());
    out[json.size()] = '\0';
    return required - 1;
}

int snapshot(HWND target, char* out, int capacity) {
    constexpr std::string_view unavailable = "{\"ok\":false}";
    try {
        DWORD pid = 0;
        if (!IsWindow(target) || !GetWindowThreadProcessId(target, &pid)) return writeJson(unavailable, out, capacity);
        const WinHandle process(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid));
        if (!process) return writeJson(unavailable, out, capacity);
        const auto started = processStartedAt(process.get());
        std::wstring path(32768, L'\0');
        DWORD length = static_cast<DWORD>(path.size());
        if (started <= 0 || !QueryFullProcessImageNameW(process.get(), 0, path.data(), &length)) {
            return writeJson(unavailable, out, capacity);
        }
        path.resize(length);
        auto name = std::wstring_view(path).substr(path.find_last_of(L"\\/") + 1);
        name = name.substr(0, name.find_last_of(L'.'));
        wchar_t title[4096]{};
        const int titleLength = GetWindowTextW(target, title, static_cast<int>(std::size(title)));
        RECT bounds{};
        GetWindowRect(target, &bounds);
        WINDOWPLACEMENT placement{};
        placement.length = sizeof(placement);
        GetWindowPlacement(target, &placement);
        DWORD currentPid = 0;
        if (!GetWindowThreadProcessId(target, &currentPid) || pid != currentPid) return writeJson(unavailable, out, capacity);
        return writeJson("{\"ok\":true,\"hwnd\":\"" + std::to_string(reinterpret_cast<uintptr_t>(target)) +
            "\",\"pid\":" + std::to_string(pid) + ",\"processName\":" + jsonString(name) +
            ",\"processStartedAt\":" + std::to_string(started) + ",\"title\":" + jsonString({title, static_cast<size_t>(titleLength)}) +
            ",\"elevated\":false,\"bounds\":{\"x\":" + std::to_string(bounds.left) + ",\"y\":" + std::to_string(bounds.top) +
            "," + rectSize(bounds) + "},\"normalSize\":{" + rectSize(placement.rcNormalPosition) + "}}", out, capacity);
    } catch (...) {
        return writeJson(unavailable, out, capacity);
    }
}

void activate(HWND target) {
    if (IsIconic(target)) ShowWindow(target, SW_RESTORE);
    if (SetForegroundWindow(target)) return;
    const HWND foreground = GetForegroundWindow();
    const DWORD current = GetCurrentThreadId();
    const DWORD other = foreground ? GetWindowThreadProcessId(foreground, nullptr) : 0;
    MSG msg;
    PeekMessageW(&msg, nullptr, 0, 0, PM_NOREMOVE);
    const bool attached = other && other != current && !IsHungAppWindow(foreground) && !IsHungAppWindow(target) &&
        AttachThreadInput(current, other, TRUE);
    BringWindowToTop(target);
    SetForegroundWindow(target);
    if (attached) AttachThreadInput(current, other, FALSE);
}

bool waitForeground(HWND target, unsigned tries) {
    for (unsigned i = 0; i < tries && GetForegroundWindow() != target; ++i) Sleep(4);
    return GetForegroundWindow() == target;
}

bool hasFocus(HWND target, HWND expected) {
    const DWORD thread = GetWindowThreadProcessId(target, nullptr);
    GUITHREADINFO info{};
    info.cbSize = sizeof(info);
    return thread && GetGUIThreadInfo(thread, &info) && info.hwndFocus == expected;
}

bool modifiersDown() {
    return isDown(VK_SHIFT) || isDown(VK_CONTROL) || isDown(VK_MENU) || isDown(VK_LWIN) || isDown(VK_RWIN);
}

INPUT scanKey(unsigned vk, bool up) {
    INPUT key{};
    key.type = INPUT_KEYBOARD;
    key.ki.wScan = static_cast<WORD>(MapVirtualKeyW(vk, MAPVK_VK_TO_VSC));
    key.ki.dwFlags = KEYEVENTF_SCANCODE | (up ? KEYEVENTF_KEYUP : 0);
    return key;
}
}

int suira_fg_snapshot_json(uint64_t hwndOrZero, char* outBuf, int outCap) {
    const PhysicalCoordinates dpi;
    return snapshot(hwndOrZero ? windowHandle(hwndOrZero) : GetForegroundWindow(), outBuf, outCap);
}

int suira_fg_at_point_json(int x, int y, char* outBuf, int outCap) {
    const PhysicalCoordinates dpi;
    return snapshot(GetAncestor(WindowFromPoint({x, y}), GA_ROOT), outBuf, outCap);
}

int suira_fg_focus(uint64_t hwnd, uint32_t pid, int64_t startedAt) {
    const HWND target = windowHandle(hwnd);
    if (!matches(target, pid, startedAt)) return SUIRA_FG_TARGET_CHANGED;
    activate(target);
    return waitForeground(target, 50) ? SUIRA_FG_OK : SUIRA_FG_FAILED;
}

int suira_fg_paste(uint64_t hwnd, uint32_t pid, int64_t startedAt, uint32_t ownerPid, uint64_t expectedFocusHwnd) {
    const HWND target = windowHandle(hwnd);
    const HWND expected = windowHandle(expectedFocusHwnd);
    if (!matches(target, pid, startedAt)) return SUIRA_FG_TARGET_CHANGED;
    const HWND foreground = GetForegroundWindow();
    DWORD foregroundPid = 0;
    GetWindowThreadProcessId(foreground, &foregroundPid);
    const bool switched = foreground != target;
    if (expected && (switched || !hasFocus(target, expected))) return SUIRA_FG_INPUT_CHANGED;
    if (switched && (!ownerPid || foregroundPid != ownerPid)) return SUIRA_FG_FOREGROUND_CHANGED;
    if (switched) activate(target);
    if (!waitForeground(target, 40)) return SUIRA_FG_FOCUS_FAILED;
    DWORD_PTR ignored = 0;
    if (!SendMessageTimeoutW(target, WM_NULL, 0, 0, SMTO_ABORTIFHUNG, 250, &ignored)) return SUIRA_FG_UNRESPONSIVE;
    if (switched) Sleep(35);
    for (unsigned i = 0; modifiersDown(); ++i) {
        if (i == 74) return SUIRA_FG_MODIFIERS_HELD;
        Sleep(4);
    }
    if (GetForegroundWindow() != target || !matches(target, pid, startedAt)) return SUIRA_FG_TARGET_CHANGED;
    if (expected && !hasFocus(target, expected)) return SUIRA_FG_INPUT_CHANGED;
    INPUT keys[] = {scanKey(VK_CONTROL, false), scanKey('V', false), scanKey('V', true), scanKey(VK_CONTROL, true)};
    return SendInput(static_cast<UINT>(std::size(keys)), keys, sizeof(INPUT)) == std::size(keys) ? SUIRA_FG_OK : SUIRA_FG_FAILED;
}

int suira_fg_place_own(uint64_t hwnd, uint32_t ownerPid, int x, int y, int w, int h) {
    const HWND target = windowHandle(hwnd);
    DWORD actual = 0;
    if (!ownerPid || !IsWindow(target) || !GetWindowThreadProcessId(target, &actual) || actual != ownerPid) return SUIRA_FG_NOT_OWNED;
    const PhysicalCoordinates dpi;
    unsigned flags = SWP_NOZORDER | SWP_NOACTIVATE;
    if (w < 0 || h < 0) flags |= SWP_NOSIZE;
    return SetWindowPos(target, nullptr, x, y, w, h, flags) ? SUIRA_FG_OK : SUIRA_FG_FAILED;
}
