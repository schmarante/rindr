// webview.h – windows with WebView2 and the accelerator's channel per page.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <wrl.h>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <deque>
#include <map>
#include <memory>
#include <mutex>
#include <thread>
#include <vector>
#include "WebView2.h"
#include "WebView2EnvironmentOptions.h"
#include "json.h"
#include "service.h"
#include "webview.h"
#include "theme.h"

#pragma comment(lib, "user32.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "gdi32.lib")

using Microsoft::WRL::Callback;
using Microsoft::WRL::ComPtr;

namespace webview {

static const UINT WM_APP_OPEN = WM_APP + 1, WM_APP_POST = WM_APP + 2;
static const uint64_t RING = 256ull << 20;   // bytes per direction (a read of a 4K float picture: 133 MB)
static const uint64_t RING_OTHER = 64ull << 20;   // other channels (relay: messages in pieces of a few MB)
static const uint64_t CONTROL = 64;          // ring head: the reader's position (double, bytes in all)

static std::string narrow(const std::wstring& w) {
    std::string s(w.size() * 3 + 1, '\0');
    int n = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), -1, s.data(), (int)s.size(), nullptr, nullptr);
    s.resize(n > 0 ? n - 1 : 0);
    return s;
}

bool available(std::wstring* version) {
    LPWSTR v = nullptr;
    if (FAILED(GetAvailableCoreWebView2BrowserVersionString(nullptr, &v)) || !v) return false;
    if (version) *version = v;
    CoTaskMemFree(v);
    return true;
}

// one page's channel (named: "accel" – the accelerator's, or another the program serves – Options::onChannel): messages
// page → here from the up ring (notification {o, n, w}: where, how long, the writer's
// position after it – written back as the reader's position once taken), here → page into the down ring (the same
// notification posted to the page; the page writes its position back)
struct Channel : service::Link {
    HWND hwnd = nullptr;
    std::string name = "accel";
    uint64_t ring = RING;
    ComPtr<ICoreWebView2SharedBuffer> upBuf, downBuf;
    uint8_t *up = nullptr, *down = nullptr;
    std::mutex lock;
    std::condition_variable cv;
    std::deque<std::vector<uint8_t>> in;
    bool closed = false;
    double written = 0;                    // down ring: bytes written in all (incl. skipped ends)
    std::mutex postLock;
    std::deque<std::wstring> posts;        // notifications for the page (posted on the window's thread)

    bool receive(std::vector<uint8_t>& message) override {
        std::unique_lock<std::mutex> l(lock);
        cv.wait(l, [&] { return closed || !in.empty(); });
        if (in.empty()) return false;
        message.swap(in.front());
        in.pop_front();
        return true;
    }

    bool send(const uint8_t* data, size_t size) override {
        const uint64_t cap = ring - CONTROL;
        if (size > cap) { fprintf(stderr, "message of %zu bytes larger than the channel\n", size); return false; }
        uint64_t w = (uint64_t)written, pos = w % cap;
        if (pos + size > cap) { w += cap - pos; pos = 0; }   // (no message across the end: it starts at the beginning)
        // room: the page took what lies there
        for (;;) {
            double consumed;
            memcpy(&consumed, down, 8);
            if (w + size - (uint64_t)consumed <= cap) break;
            if (closed) return false;
            Sleep(1);
        }
        memcpy(down + CONTROL + pos, data, size);
        written = (double)(w + size);
        wchar_t note[192];
        if (name == "accel") swprintf(note, 192, L"{\"o\":%llu,\"n\":%zu,\"w\":%.0f}", (unsigned long long)pos, size, written);
        else swprintf(note, 192, L"{\"o\":%llu,\"n\":%zu,\"w\":%.0f,\"c\":\"%hs\"}", (unsigned long long)pos, size, written, name.c_str());
        {
            std::lock_guard<std::mutex> l(postLock);
            posts.push_back(note);
        }
        PostMessage(hwnd, WM_APP_POST, 0, 0);
        return !closed;
    }

    // a notification from the page (window's thread): the message into the queue, the place given back
    void fromPage(const json::Value& h) {
        uint64_t o = (uint64_t)h["o"].num(), n = (uint64_t)h["n"].num();
        double w = h["w"].num();
        if (o + n > ring - CONTROL) return;
        std::vector<uint8_t> m(up + CONTROL + o, up + CONTROL + o + n);
        memcpy(up, &w, 8);   // taken: the page may write there again
        {
            std::lock_guard<std::mutex> l(lock);
            in.push_back(std::move(m));
        }
        cv.notify_one();
    }

    void close() {
        {
            std::lock_guard<std::mutex> l(lock);
            closed = true;
        }
        cv.notify_all();
    }
};

struct Window {
    int id = 0;
    HWND hwnd = nullptr;
    std::mutex postLock;
    std::deque<std::wstring> posts;   // messages for the page besides the channel's (post)
    ComPtr<ICoreWebView2Controller> controller;
    ComPtr<ICoreWebView2> view;
    std::map<std::string, std::shared_ptr<Channel>> channels;   // by name
    std::wstring url;
};

static Options opts;
static ComPtr<ICoreWebView2Environment> environment;
static HWND messageWindow = nullptr;
static std::vector<std::unique_ptr<Window>> windows;
static std::deque<std::wstring> waiting;   // windows asked for before the environment was there
static int nextWindowId = 1;
static std::mutex windowsLock;   // (post from other threads finds the windows)

static Window* windowOf(HWND h) {
    for (auto& w : windows) if (w->hwnd == h) return w.get();
    return nullptr;
}

// the page asked for a channel (again after a reload): new rings, the old channel of that name ends
static void connect(Window* w, const std::string& name) {
    auto old = w->channels.find(name);
    if (old != w->channels.end()) { old->second->close(); w->channels.erase(old); }
    ComPtr<ICoreWebView2Environment12> env12;
    ComPtr<ICoreWebView2_17> view17;
    if (FAILED(environment.As(&env12)) || FAILED(w->view.As(&view17))) { fprintf(stderr, "WebView2 too old for shared memory\n"); return; }
    auto ch = std::make_shared<Channel>();
    ch->hwnd = w->hwnd;
    ch->name = name;
    ch->ring = name == "accel" ? RING : RING_OTHER;
    if (FAILED(env12->CreateSharedBuffer(ch->ring, &ch->upBuf)) || FAILED(env12->CreateSharedBuffer(ch->ring, &ch->downBuf))) {
        fprintf(stderr, "no shared memory for the channel\n");
        return;
    }
    BYTE* p;
    ch->upBuf->get_Buffer(&p); ch->up = p;
    ch->downBuf->get_Buffer(&p); ch->down = p;
    memset(ch->up, 0, CONTROL);
    memset(ch->down, 0, CONTROL);
    const std::wstring wname(name.begin(), name.end());
    view17->PostSharedBufferToScript(ch->upBuf.Get(), COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_WRITE, (L"{\"ring\":\"up\",\"name\":\"" + wname + L"\"}").c_str());
    view17->PostSharedBufferToScript(ch->downBuf.Get(), COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_WRITE, (L"{\"ring\":\"down\",\"name\":\"" + wname + L"\"}").c_str());
    w->channels[name] = ch;
    if (name == "accel") {
        std::string page = narrow(w->url);
        std::thread([ch, page]() { service::serveLink(*ch, page); }).detach();
    } else if (opts.onChannel) {
        opts.onChannel(w->id, name, ch);
    }
}

static LRESULT CALLBACK windowProc(HWND h, UINT msg, WPARAM wp, LPARAM lp) {
    Window* w = windowOf(h);
    if (theme::changed(msg, lp)) theme::apply(h);   // Windows switched between light and dark
    switch (msg) {
    case WM_SIZE:
        if (w && w->controller) { RECT r; GetClientRect(h, &r); w->controller->put_Bounds(r); }
        return 0;
    case WM_APP_POST:
        if (w && w->view) {
            std::deque<std::wstring> batch;
            for (auto& [name, ch] : w->channels) {
                std::lock_guard<std::mutex> l(ch->postLock);
                for (auto& note : ch->posts) batch.push_back(std::move(note));
                ch->posts.clear();
            }
            for (auto& note : batch) w->view->PostWebMessageAsJson(note.c_str());
            std::deque<std::wstring> other;
            { std::lock_guard<std::mutex> l(w->postLock); other.swap(w->posts); }
            for (auto& m : other) w->view->PostWebMessageAsJson(m.c_str());
        }
        return 0;
    case WM_CLOSE:
        DestroyWindow(h);
        return 0;
    case WM_DESTROY:
        for (size_t i = 0; i < windows.size(); i++) if (windows[i]->hwnd == h) {
            for (auto& [name, ch] : windows[i]->channels) ch->close();
            if (windows[i]->controller) windows[i]->controller->Close();
            std::lock_guard<std::mutex> l(windowsLock);
            windows.erase(windows.begin() + i);
            break;
        }
        if (windows.empty()) PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcW(h, msg, wp, lp);
}

static void createWindow(const std::wstring& url) {
    auto w = std::make_unique<Window>();
    w->url = url;
    w->id = nextWindowId++;
    w->hwnd = CreateWindowExW(0, L"RINDR-Window", L"RINDR", WS_OVERLAPPEDWINDOW, CW_USEDEFAULT, CW_USEDEFAULT, 1600, 900,
                              nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
    theme::apply(w->hwnd);   // (before it shows: no light title bar for a moment)
    ShowWindow(w->hwnd, SW_SHOW);
    Window* raw = w.get();
    {
        std::lock_guard<std::mutex> l(windowsLock);
        windows.push_back(std::move(w));
    }
    HWND hwnd = raw->hwnd;
    environment->CreateCoreWebView2Controller(hwnd, Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
        [hwnd](HRESULT result, ICoreWebView2Controller* controller) -> HRESULT {
            Window* w = windowOf(hwnd);
            if (!w || FAILED(result) || !controller) { fprintf(stderr, "WebView2 window failed (0x%08lx)\n", (unsigned long)result); return S_OK; }
            w->controller = controller;
            controller->get_CoreWebView2(&w->view);
            RECT r;
            GetClientRect(hwnd, &r);
            controller->put_Bounds(r);
            ComPtr<ICoreWebView2Settings> settings;
            w->view->get_Settings(&settings);
            settings->put_AreDevToolsEnabled(opts.devTools);
            settings->put_IsStatusBarEnabled(FALSE);
            // the page's title as the window's
            w->view->add_DocumentTitleChanged(Callback<ICoreWebView2DocumentTitleChangedEventHandler>(
                [hwnd](ICoreWebView2* view, IUnknown*) -> HRESULT {
                    LPWSTR title = nullptr;
                    if (SUCCEEDED(view->get_DocumentTitle(&title)) && title) { SetWindowTextW(hwnd, title); CoTaskMemFree(title); }
                    return S_OK;
                }).Get(), nullptr);
            // channels: {op: 'connect', name} asks for one (no name: the accelerator's), {o, n, w, c} announce a message in
            // the up ring of channel c (none: the accelerator's)
            w->view->add_WebMessageReceived(Callback<ICoreWebView2WebMessageReceivedEventHandler>(
                [hwnd](ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs* args) -> HRESULT {
                    Window* w = windowOf(hwnd);
                    LPWSTR text = nullptr;
                    if (!w || FAILED(args->get_WebMessageAsJson(&text)) || !text) return S_OK;
                    std::string s = narrow(text);
                    CoTaskMemFree(text);
                    try {
                        json::Value h = json::parse(s);
                        if (h["op"].str() == "connect") {
                            const std::string name = h.has("name") ? h["name"].str() : "accel";
                            if (name == "accel" ? opts.accelerator : (bool)opts.onChannel) connect(w, name);
                        } else if (h.has("o")) {
                            auto it = w->channels.find(h.has("c") ? h["c"].str() : "accel");
                            if (it != w->channels.end()) it->second->fromPage(h);
                        }
                        else if (opts.onMessage) opts.onMessage(w->id, s);
                    } catch (std::exception& e) { fprintf(stderr, "channel: %s\n", e.what()); }
                    return S_OK;
                }).Get(), nullptr);
            // windows the page opens (window.open): in a window of this program too
            w->view->add_NewWindowRequested(Callback<ICoreWebView2NewWindowRequestedEventHandler>(
                [](ICoreWebView2*, ICoreWebView2NewWindowRequestedEventArgs* args) -> HRESULT {
                    LPWSTR uri = nullptr;
                    if (SUCCEEDED(args->get_Uri(&uri)) && uri) { args->put_Handled(TRUE); createWindow(uri); CoTaskMemFree(uri); }
                    return S_OK;
                }).Get(), nullptr);
            w->view->Navigate(w->url.c_str());
            return S_OK;
        }).Get());
}

static LRESULT CALLBACK messageProc(HWND h, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_APP_OPEN) {
        std::unique_ptr<std::wstring> url((std::wstring*)lp);
        if (environment) createWindow(*url);
        else waiting.push_back(*url);
        return 0;
    }
    return DefWindowProcW(h, msg, wp, lp);
}

void post(int window, const std::string& json) {
    std::wstring text(json.size() + 1, L'\0');
    int n = MultiByteToWideChar(CP_UTF8, 0, json.c_str(), -1, text.data(), (int)text.size());
    text.resize(n > 0 ? n - 1 : 0);
    std::lock_guard<std::mutex> l(windowsLock);
    for (auto& w : windows) {
        if (window && w->id != window) continue;
        { std::lock_guard<std::mutex> pl(w->postLock); w->posts.push_back(text); }
        PostMessage(w->hwnd, WM_APP_POST, 0, 0);
    }
}

void open(const std::wstring& url) {
    if (messageWindow) PostMessage(messageWindow, WM_APP_OPEN, 0, (LPARAM) new std::wstring(url));
}

int run(const Options& o, const std::wstring& firstUrl) {
    opts = o;
    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    theme::init();
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    WNDCLASSEXW wc = { sizeof wc };
    wc.lpfnWndProc = windowProc;
    wc.hInstance = GetModuleHandleW(nullptr);
    wc.lpszClassName = L"RINDR-Window";
    wc.hCursor = LoadCursor(nullptr, IDC_ARROW);
    wc.hbrBackground = CreateSolidBrush(RGB(23, 23, 23));   // (the app's background until the page draws)
    // the program icon (rindr.rc): taskbar/Alt+Tab large, title bar small – each at its size
    wc.hIcon = (HICON)LoadImageW(wc.hInstance, MAKEINTRESOURCEW(1), IMAGE_ICON, GetSystemMetrics(SM_CXICON), GetSystemMetrics(SM_CYICON), 0);
    wc.hIconSm = (HICON)LoadImageW(wc.hInstance, MAKEINTRESOURCEW(1), IMAGE_ICON, GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON), 0);
    RegisterClassExW(&wc);
    WNDCLASSW mc = {};
    mc.lpfnWndProc = messageProc;
    mc.hInstance = GetModuleHandleW(nullptr);
    mc.lpszClassName = L"RINDR-Messages";
    RegisterClassW(&mc);
    messageWindow = CreateWindowExW(0, L"RINDR-Messages", L"", 0, 0, 0, 0, 0, HWND_MESSAGE, nullptr, GetModuleHandleW(nullptr), nullptr);
    auto envOptions = Microsoft::WRL::Make<CoreWebView2EnvironmentOptions>();
    envOptions->put_AdditionalBrowserArguments(o.browserArguments.c_str());
    HRESULT hr = CreateCoreWebView2EnvironmentWithOptions(nullptr, o.userDataDir.c_str(), envOptions.Get(),
        Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>([firstUrl](HRESULT result, ICoreWebView2Environment* env) -> HRESULT {
            if (FAILED(result) || !env) { fprintf(stderr, "WebView2 failed to start (0x%08lx)\n", (unsigned long)result); PostQuitMessage(1); return S_OK; }
            environment = env;
            createWindow(firstUrl);
            while (!waiting.empty()) { createWindow(waiting.front()); waiting.pop_front(); }
            return S_OK;
        }).Get());
    if (FAILED(hr)) { fprintf(stderr, "WebView2 failed to start (0x%08lx)\n", (unsigned long)hr); return 1; }
    MSG m;
    while (GetMessage(&m, nullptr, 0, 0)) { TranslateMessage(&m); DispatchMessage(&m); }
    return (int)m.wParam;
}

}  // namespace webview
