// Light or dark like Windows (Settings > Personalisation > Colours > "app mode"): title bars of the program's windows
// and its menus (window menu, notification area icon) follow it, also when it changes while they are open.
#pragma once
#include <windows.h>

namespace theme {
// once at the start: menus as the setting says (before the first menu)
void init();
// a window's title bar (and the menus) as the setting says – at its creation and on WM_SETTINGCHANGE (true: that message was about it)
void apply(HWND window);
bool changed(UINT msg, LPARAM lp);
}
