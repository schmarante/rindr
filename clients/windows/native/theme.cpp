// theme.h – the title bar via DWM (DWMWA_USE_IMMERSIVE_DARK_MODE, documented from Windows 11 / 10 20H1 on: 20; before
// that 19), menus via uxtheme's SetPreferredAppMode (ordinal 135 – not documented, but the way the system's own programs
// use; missing or another build: menus stay light, nothing else).
#include <dwmapi.h>
#include "theme.h"

#pragma comment(lib, "dwmapi.lib")
#pragma comment(lib, "advapi32.lib")

namespace theme {

static bool dark() {
    DWORD light = 1, size = sizeof light;
    RegGetValueW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize", L"AppsUseLightTheme",
                 RRF_RT_REG_DWORD, nullptr, &light, &size);
    return light == 0;
}

// menus dark or light (2 = ForceDark, 3 = ForceLight – each window's own menu too, without allowing it per window)
static void menus() {
    static HMODULE ux = LoadLibraryExW(L"uxtheme.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!ux) return;
    using SetPreferredAppMode = int(WINAPI*)(int);
    using FlushMenuThemes = void(WINAPI*)();
    static auto set = (SetPreferredAppMode)GetProcAddress(ux, MAKEINTRESOURCEA(135));
    static auto flush = (FlushMenuThemes)GetProcAddress(ux, MAKEINTRESOURCEA(136));
    if (set) set(dark() ? 2 : 3);
    if (flush) flush();
}

void init() { menus(); }

void apply(HWND window) {
    menus();
    BOOL on = dark();
    if (FAILED(DwmSetWindowAttribute(window, 20, &on, sizeof on))) DwmSetWindowAttribute(window, 19, &on, sizeof on);
    // (an inactive window's frame is redrawn only on the next change otherwise)
    SetWindowPos(window, nullptr, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
}

bool changed(UINT msg, LPARAM lp) {
    return msg == WM_SETTINGCHANGE && lp && !lstrcmpW((LPCWSTR)lp, L"ImmersiveColorSet");
}

}  // namespace theme
