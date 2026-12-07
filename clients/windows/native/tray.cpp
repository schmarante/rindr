// tray.h – the notification area icon.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#include "tray.h"
#include "theme.h"

#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "user32.lib")

namespace tray {

static const UINT WM_TRAY = WM_APP + 10, ID_QUIT = 1;
static std::wstring quitText;

static LRESULT CALLBACK proc(HWND h, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_TRAY && (LOWORD(lp) == WM_RBUTTONUP || LOWORD(lp) == WM_LBUTTONUP)) {
        theme::init();   // (light or dark like Windows now – a message-only window gets no WM_SETTINGCHANGE)
        HMENU m = CreatePopupMenu();
        AppendMenuW(m, MF_STRING, ID_QUIT, quitText.c_str());
        POINT pt;
        GetCursorPos(&pt);
        SetForegroundWindow(h);   // (else the menu does not close when clicked elsewhere)
        int cmd = TrackPopupMenu(m, TPM_RETURNCMD | TPM_RIGHTBUTTON, pt.x, pt.y, 0, h, nullptr);
        DestroyMenu(m);
        if (cmd == ID_QUIT) PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcW(h, msg, wp, lp);
}

int run(const std::wstring& tooltip, const std::wstring& quitLabel) {
    quitText = quitLabel;
    WNDCLASSW wc = {};
    wc.lpfnWndProc = proc;
    wc.hInstance = GetModuleHandleW(nullptr);
    wc.lpszClassName = L"RINDR-Tray";
    RegisterClassW(&wc);
    HWND h = CreateWindowExW(0, L"RINDR-Tray", L"", 0, 0, 0, 0, 0, HWND_MESSAGE, nullptr, wc.hInstance, nullptr);
    NOTIFYICONDATAW n = { sizeof n };
    n.hWnd = h;
    n.uID = 1;
    n.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
    n.uCallbackMessage = WM_TRAY;
    // (the program icon at the notification area's size – LoadIcon gives the large one, scaled down blurry)
    n.hIcon = (HICON)LoadImageW(GetModuleHandleW(nullptr), MAKEINTRESOURCEW(1), IMAGE_ICON, GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON), 0);
    if (!n.hIcon) n.hIcon = LoadIcon(nullptr, IDI_APPLICATION);
    lstrcpynW(n.szTip, tooltip.c_str(), ARRAYSIZE(n.szTip));
    Shell_NotifyIconW(NIM_ADD, &n);
    MSG m;
    while (GetMessage(&m, nullptr, 0, 0)) { TranslateMessage(&m); DispatchMessage(&m); }
    Shell_NotifyIconW(NIM_DELETE, &n);
    return 0;
}

}  // namespace tray
