// An icon in the notification area for a RINDR-Render.exe without a window of its own (--service): its tooltip says what
// runs, its menu ends it. Runs the message loop on the calling thread – returns when "Quit" was chosen.
#pragma once
#include <string>

namespace tray {
int run(const std::wstring& tooltip, const std::wstring& quitLabel);
}
