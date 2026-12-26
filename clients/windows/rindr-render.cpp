// RINDR-Render.exe (clients/windows – build.bat) – RINDR on a render computer, with the HQ accelerator of this computer
// (native/: service.h, gpu.h, kernel.h – the path tracer's kernel with hardware ray tracing on D3D12; notes/render-split.md
// stage 7). Pages it opens use it (&native).
//   RINDR-Render.exe                     asks: RINDR in a window (Enter – --base, default the public address) with the
//                                         accelerator, or a pairing link pasted (its window only); more links pasted
//                                         into the console later open their windows as well
//   …?engine#pair=<code>                 the engine of a remote 3D window (notes/render-split.md stage 6) – from a UI
//                                         page (?remote)
//   …?render-client#pair=<code>          a render client of distributed rendering (notes/distributed.md) – from the
//                                         master's settings ("Distributed Rendering" > "Pair computer …"), renders buckets
// Windows of this program (WebView2, native/webview.h – the accelerator over shared memory); without WebView2 or with
// --browser, Chrome or Edge as app windows (own profile per kind: app, engine, client – the accelerator over a WebSocket on
// 127.0.0.1:39821 or the next free of service::PORTS, which also serves browser tabs). Both with the high-performance GPU
// and no throttling when covered or in the background (else it stops drawing: no video, no buckets); closing the last
// window ends everything.
//   RINDR-Render.exe [<pairing link>] [--viewer] [--node] [--manager] [--farm <password>] [--base <address>] [--service] [--browser]
//                    [--devtools] [--gpus] [--print] [--port <n>] [--allow-origin <origin>] [--no-accelerator] [--verbose]
//                    [--debug-port <n>]
// --viewer: RINDR (the default); --node: a render node (found by the viewers in the network – native/farm.h);
// --manager: the render manager (viewers in the network send it render jobs – native/manager.h; it renders them with the
// render nodes it finds);
// --farm: the farm's password (a node takes only viewers that know it, a viewer proves it)
// --service: the accelerator only, no window (RINDR in an ordinary browser uses it with the setting "HQ accelerator")
// --base: RINDR from this address (with a link: the same pairing code on the page of this address – the render computer
// may not reach the address the other page came from, e.g. a development server)
// --browser: Chrome/Edge app windows instead of own ones; --devtools: F12 in own windows
// --print: show the browser command only (nothing started)
// --debug-port <n>: development – the windows' browser with remote debugging on this port (tests)
// --allow-origin: one more address whose pages may use the accelerator (the addresses of opened windows are allowed)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shlobj.h>
#include <string>
#include <iostream>
#include <dxgi1_6.h>
#include <cstdio>
#include <thread>
#include <vector>
#include "native/service.h"
#include "native/webview.h"
#include "native/farm.h"
#include "native/tray.h"
#include "native/manager.h"
#include "native/json.h"
#include <atomic>
#include <cctype>
#include <map>
#include <mutex>
#pragma comment(lib, "dxgi.lib")
#pragma comment(lib, "shell32.lib")

static bool exists(const std::wstring& p) { return GetFileAttributesW(p.c_str()) != INVALID_FILE_ATTRIBUTES; }

static std::wstring folder(int id) {
    wchar_t p[MAX_PATH];
    return SUCCEEDED(SHGetFolderPathW(nullptr, id, nullptr, 0, p)) ? std::wstring(p) : L"";
}

// Chrome first (WebGPU + WebCodecs), then Edge
static std::wstring findBrowser() {
    const std::wstring tails[] = { L"\\Google\\Chrome\\Application\\chrome.exe", L"\\Microsoft\\Edge\\Application\\msedge.exe" };
    for (const auto& tail : tails)
        for (int id : { CSIDL_PROGRAM_FILES, CSIDL_PROGRAM_FILESX86, CSIDL_LOCAL_APPDATA })
            if (!folder(id).empty() && exists(folder(id) + tail)) return folder(id) + tail;
    return L"";
}

// started from a command prompt: its console gets the output (--print, --gpus, the log); else (double click – no console
// window, everything in the windows) into %LOCALAPPDATA%\RINDR-Render\log.txt
static bool console = false;
static void setUpOutput() {
    // output redirected by the caller (pipe, file – scripts, tests): stays there (the C runtime took these handles)
    const DWORD type = GetFileType(GetStdHandle(STD_OUTPUT_HANDLE));
    if (type == FILE_TYPE_PIPE || type == FILE_TYPE_DISK) {
        console = true;
    } else if (AttachConsole(ATTACH_PARENT_PROCESS)) {
        console = true;
        FILE* f;
        freopen_s(&f, "CONOUT$", "w", stdout);
        freopen_s(&f, "CONOUT$", "w", stderr);
        freopen_s(&f, "CONIN$", "r", stdin);
        wprintf(L"\n");
    } else {
        std::wstring dir = folder(CSIDL_LOCAL_APPDATA) + L"\\RINDR-Render";
        SHCreateDirectoryExW(nullptr, dir.c_str(), nullptr);
        FILE* f;
        _wfreopen_s(&f, (dir + L"\\log.txt").c_str(), L"w", stdout);
        _wfreopen_s(&f, (dir + L"\\log.txt").c_str(), L"a", stderr);
    }
    setvbuf(stdout, nullptr, _IONBF, 0);   // (the accelerator's thread prints too – at once)
    setvbuf(stderr, nullptr, _IONBF, 0);
}
// something the user must see: a message box (and the log)
static int fail(const std::wstring& text) {
    fwprintf(stderr, L"%s\n", text.c_str());
    MessageBoxW(nullptr, text.c_str(), L"RINDR", MB_ICONERROR);
    return 1;
}

int wmain(int argc, wchar_t** argv) {
    setUpOutput();
    // the GPUs Windows offers in this session (a remote desktop session often gets only the integrated one)
    std::wstring gpuName;   // the first (a render node names it in the network)
    IDXGIFactory6* f = nullptr;
    if (SUCCEEDED(CreateDXGIFactory2(0, __uuidof(IDXGIFactory6), (void**)&f))) {
        IDXGIAdapter1* a = nullptr;
        wprintf(L"GPUs in this session (high performance first):\n");
        for (UINT i = 0; f->EnumAdapterByGpuPreference(i, DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE, __uuidof(IDXGIAdapter1), (void**)&a) == S_OK; i++) {
            DXGI_ADAPTER_DESC1 d; a->GetDesc1(&d);
            if (!(d.Flags & DXGI_ADAPTER_FLAG_SOFTWARE)) {
                wprintf(L"  %u: %s (%llu MB)\n", i, d.Description, (unsigned long long)(d.DedicatedVideoMemory >> 20));
                if (gpuName.empty()) gpuName = d.Description;
            }
            a->Release();
        }
        f->Release();
        if (GetSystemMetrics(SM_REMOTESESSION)) wprintf(L"  (remote desktop session - see README.txt if the dedicated GPU is missing)\n");
        wprintf(L"\n");
    }
    std::wstring link, base;
    bool print = false, accelerator = true, serviceOnly = false;
    std::wstring debugPort;   // development: the windows' Chrome with remote debugging on this port (tests)
    bool useBrowser = false, devTools = false;   // Chrome/Edge app windows instead of own ones; F12 in own windows
    bool node = false;              // a render node: found by the viewers in the network (farm.h)
    bool managerRole = false;       // the render manager: jobs from viewers in the network (manager.h)
    bool viewer = false;            // RINDR at once (no question at the start)
    std::string farmPassword;       // the farm's password (nodes take only pairings that know it)
    service::Options so;
    so.origins = { "https://schmarante.github.io", "https://rindr.dev.dasachtegebot.local", "http://localhost:*", "https://localhost:*",
                   "http://127.0.0.1:*", "https://127.0.0.1:*" };
    auto narrow = [](const std::wstring& w) { std::string s(w.size() * 3 + 1, '\0'); int n = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), -1, s.data(), (int)s.size(), nullptr, nullptr); s.resize(n > 0 ? n - 1 : 0); return s; };
    for (int i = 1; i < argc; i++) {
        std::wstring a = argv[i];
        if (a == L"--gpus") return 0;
        if (a == L"--base" && i + 1 < argc) { base = argv[++i]; continue; }
        if (a == L"--print") { print = true; continue; }
        if (a == L"--service") { serviceOnly = true; continue; }
        if (a == L"--browser") { useBrowser = true; continue; }
        if (a == L"--devtools") { devTools = true; continue; }
        if (a == L"--node") { node = true; continue; }
        if (a == L"--manager") { managerRole = true; continue; }
        if (a == L"--viewer") { viewer = true; continue; }
        if (a == L"--farm" && i + 1 < argc) { farmPassword = narrow(argv[++i]); continue; }
        if (a == L"--debug-port" && i + 1 < argc) { debugPort = argv[++i]; continue; }
        if (a == L"--port" && i + 1 < argc) { so.port = (uint16_t)_wtoi(argv[++i]); continue; }
        if (a == L"--allow-origin" && i + 1 < argc) { so.origins.push_back(narrow(argv[++i])); continue; }
        if (a == L"--no-accelerator") { accelerator = false; continue; }
        if (a == L"--verbose") { so.verbose = true; continue; }
        link = a;
    }
    // the accelerator: tint.exe and dxc.exe next to this program
    {
        wchar_t self[MAX_PATH];
        GetModuleFileNameW(nullptr, self, MAX_PATH);
        std::wstring dir = self;
        dir = dir.substr(0, dir.find_last_of(L"\\/"));
        so.toolDir = narrow(dir);
        if (accelerator && (!exists(dir + L"\\tint.exe") || !exists(dir + L"\\dxc.exe"))) {
            fwprintf(stderr, L"Accelerator off: tint.exe and dxc.exe (with dxcompiler.dll, dxil.dll) belong next to this program.\n");
            accelerator = false;
        }
    }
    const std::wstring appBase = base.empty() ? L"https://schmarante.github.io/rindr/" : base;
    auto trim = [](std::wstring t) {
        while (!t.empty() && iswspace(t.back())) t.pop_back();
        while (!t.empty() && iswspace(t.front())) t.erase(0, 1);
        return t;
    };
    auto originOf = [](const std::wstring& url) {
        size_t scheme = url.find(L"://");
        size_t end = scheme == std::wstring::npos ? std::wstring::npos : url.find_first_of(L"/?#", scheme + 3);
        return end == std::wstring::npos ? url : url.substr(0, end);
    };
    auto withNative = [&](std::wstring url) {
        if (!accelerator) return url;
        size_t at = url.find(L'#');
        std::wstring tail = at == std::wstring::npos ? L"" : url.substr(at);
        if (at != std::wstring::npos) url.erase(at);
        return url + (url.find(L'?') == std::wstring::npos ? L"?native" : L"&native") + tail;
    };
    // a RINDR address whose pages open as they are: the accelerator's origins (so.origins, ":*" any port – also
    // --allow-origin) and the address of --base / the public one
    auto trustedOrigin = [&](const std::wstring& origin) {
        std::string o = narrow(origin);
        for (auto& ch : o) ch = (char)tolower((unsigned char)ch);
        std::string own = narrow(originOf(appBase));
        for (auto& ch : own) ch = (char)tolower((unsigned char)ch);
        if (o.empty() || o.find("://") == std::string::npos) return false;
        if (o == own) return true;
        for (std::string a : so.origins) {
            for (auto& ch : a) ch = (char)tolower((unsigned char)ch);
            if (a.size() > 2 && a.compare(a.size() - 2, 2, ":*") == 0) {
                const std::string host = a.substr(0, a.size() - 2);
                if (o == host) return true;
                if (o.size() > host.size() + 1 && o.compare(0, host.size(), host) == 0 && o[host.size()] == ':'
                    && o.find_first_not_of("0123456789", host.size() + 1) == std::string::npos) return true;
            } else if (o == a) return true;
        }
        return false;
    };
    // a pasted line: the URL of its window and its kind (app, engine, client), or empty when it is no pairing link.
    // --base: the same pairing code on the page of that address; a link of an unknown address: only its code, on the own
    // RINDR address (a link must not open any site in a window of this program – it would reach the accelerator)
    auto pairingPage = [&](std::wstring line, const wchar_t*& kind) -> std::wstring {
        line = trim(line);
        const bool client = line.find(L"render-client") != std::wstring::npos;
        const bool engine = !client && line.find(L"engine") != std::wstring::npos;
        if ((!client && !engine) || line.find(L"#pair=") == std::wstring::npos) return L"";
        kind = client ? L"client" : L"engine";
        if (!base.empty() || !trustedOrigin(originOf(line))) {
            std::wstring b = appBase;
            if (b.find(L'?') == std::wstring::npos) b += client ? L"?render-client" : L"?engine";
            else if (base.empty()) b += client ? L"&render-client" : L"&engine";
            line = b + line.substr(line.find(L"#pair="));
        }
        return withNative(line);
    };
    // windows of this program (WebView2: the system's Chromium – no browser to start, the accelerator over shared memory);
    // Chrome/Edge as app windows only without WebView2 or with --browser
    std::wstring webviewVersion;
    const bool ownWindows = !useBrowser && !serviceOnly && webview::available(&webviewVersion);
    std::wstring browser = findBrowser();
    if (browser.empty() && !ownWindows) {
        if (print) { wprintf(L"Neither Chrome nor Edge was found.\n"); return 1; }
        if (!serviceOnly) return fail(L"RINDR needs WebView2 (Windows 10/11), Chrome or Edge - none was found.");
    }
    HANDLE job = CreateJobObjectW(nullptr, nullptr);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION li = {};
    li.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SetInformationJobObject(job, JobObjectExtendedLimitInformation, &li, sizeof(li));
    // a window in its own profile per kind (an engine and a render client may run on this computer at the same time)
    auto open = [&](const std::wstring& url, const wchar_t* kind) {
        std::wstring profile = folder(CSIDL_LOCAL_APPDATA) + L"\\RINDR-Render\\" + kind;
        SHCreateDirectoryExW(nullptr, profile.c_str(), nullptr);
        std::wstring cmd = L"\"" + browser + L"\" --user-data-dir=\"" + profile + L"\" --app=\"" + url + L"\""
            L" --force_high_performance_gpu --use-webgpu-power-preference=default-high-performance"
            L" --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling"
            L" --no-first-run --no-default-browser-check --window-size=1600,900";
        if (!debugPort.empty()) cmd += L" --remote-debugging-port=" + debugPort;
        if (print) { wprintf(L"%s\n", cmd.c_str()); return true; }
        service::allowOrigin(narrow(originOf(url)));
        STARTUPINFOW si = { sizeof(si) };
        PROCESS_INFORMATION pi = {};
        if (!CreateProcessW(nullptr, &cmd[0], nullptr, nullptr, FALSE, CREATE_SUSPENDED, nullptr, nullptr, &si, &pi)) {
            MessageBoxW(nullptr, L"Could not start the browser.", L"RINDR", MB_ICONERROR);
            return false;
        }
        AssignProcessToJobObject(job, pi.hProcess);
        ResumeThread(pi.hThread);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        return true;
    };
    if ((node || managerRole) && !ownWindows) return fail(L"A render node or manager needs WebView2 (Windows 10/11).");
    // the first window: the pairing link given, a render node's page, else RINDR itself (more links: pasted in RINDR –
    // Settings > Distributed Rendering, the page hands them to this program: op 'open')
    std::wstring firstUrl, nodeName;
    const wchar_t* firstKind = L"app";
    if (!link.empty()) {
        firstUrl = pairingPage(link, firstKind);
        if (firstUrl.empty()) return fail(L"This is not a pairing link (it contains ?engine or ?render-client and #pair=).");
    } else if (node) {
        // the render client page of distributed rendering as a node: named like this computer, paired by the viewers in
        // the network (its exe carries the codes – &node)
        wchar_t computer[MAX_COMPUTERNAME_LENGTH + 1] = {};
        DWORD cn = MAX_COMPUTERNAME_LENGTH + 1;
        GetComputerNameW(computer, &cn);
        nodeName = computer;
        firstUrl = withNative(appBase + (appBase.find(L'?') == std::wstring::npos ? L"?" : L"&") + L"render-client=" + nodeName + L"&node");
        firstKind = L"node";
    } else if (managerRole) {
        firstUrl = withNative(appBase + (appBase.find(L'?') == std::wstring::npos ? L"?" : L"&") + L"manager");
        firstKind = L"manager";
    } else if (!serviceOnly) firstUrl = withNative(appBase);
    if (print) { if (!firstUrl.empty()) open(firstUrl, firstKind); return 0; }
    if (serviceOnly) {
        // no window: an icon in the notification area ends it
        if (!accelerator) return fail(L"Nothing to do: the HQ accelerator needs tint.exe and dxc.exe next to RINDR-Render.exe.");
        if (!service::start(so)) return fail(L"No GPU for the HQ accelerator.");
        if (!service::listen()) return fail(L"Another RINDR-Render runs already (no port free).");
        wprintf(L"HQ accelerator only. RINDR in a browser on this computer uses it (Settings > Path tracing > \"HQ accelerator\").\n");
        tray::run(L"RINDR HQ accelerator", L"Quit");
        ExitProcess(0);
    }
    if (ownWindows) {
        bool accel = accelerator && service::start(so);
        if (accel && !service::listen()) wprintf(L"(browser tabs: no port free - another RINDR-Render serves them)\n");
        webview::Options wo;
        // (a node in its own profile: two programs with different options cannot share one)
        wo.userDataDir = folder(CSIDL_LOCAL_APPDATA) + (node ? L"\\RINDR-Render\\node" : managerRole ? L"\\RINDR-Render\\manager" : L"\\RINDR-Render\\window");
        wo.browserArguments = L"--force_high_performance_gpu --use-webgpu-power-preference=default-high-performance"
            L" --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling"
            // WebGPU's shader cache: the GPU process holds it in memory (6 MB, doubled by AggressiveShaderCacheLimits –
            // its size switch never reaches the GPU process) and fills it at start from the disk cache newest first, so a
            // disk cache larger than that memory lost exactly the newest kernels (the path tracer's megakernel compiled
            // anew at every start, ~20 s). The disk cache kept well below the memory (2 × 3 MB, which also counts the
            // large keys): the oldest kernels go from the disk, all on it are there after a start.
            L" --enable-features=AggressiveShaderCacheLimits --gpu-disk-cache-size-kb=3072";
        if (!debugPort.empty()) wo.browserArguments += L" --remote-debugging-port=" + debugPort;
        wo.accelerator = accel;
        wo.devTools = devTools;
        // render computers in the network (farm.h): a viewer's page asks for the nodes found and pairs with them; a
        // node's page answers the offers its program receives. A pairing link pasted in RINDR: its window (op 'open')
        static std::mutex farmLock;
        static std::map<int, std::function<void(const std::string&, const std::string&)>> offers;   // node: id → done
        static std::atomic<bool> nodeBusy{ false };
        static std::once_flag watching;
        wo.onMessage = [&, farmPassword](int window, const std::string& text) {
            json::Value h;
            try { h = json::parse(text); } catch (...) { return; }
            const std::string op = h["op"].str();
            if (op == "open") {
                const wchar_t* kind = L"engine";
                std::wstring wide(h["url"].str().size() + 1, L'\0');
                int n = MultiByteToWideChar(CP_UTF8, 0, h["url"].str().c_str(), -1, wide.data(), (int)wide.size());
                wide.resize(n > 0 ? n - 1 : 0);
                const std::wstring url = pairingPage(wide, kind);
                json::Object r;
                r.set("op", "opened").set("req", h["req"].num());
                if (url.empty()) r.set("error", "invalid");
                else {
                    webview::open(url);
                    r.set("kind", narrow(kind));
                    wprintf(L"%s window opened\n", !wcscmp(kind, L"client") ? L"Render client" : L"Engine");
                }
                webview::post(window, r.str());
            } else if (op == "farm.watch") {
                std::call_once(watching, [] { farm::watch([](const std::string& list) { webview::post(0, "{\"op\":\"farm.nodes\",\"nodes\":" + list + "}"); }); });
            } else if (op == "farm.pair") {
                const double req = h["req"].num();
                const std::string address = h["address"].str(), offer = h["offer"].str();
                std::thread([=]() {
                    std::string answer, error;
                    farm::pair(address, offer, farmPassword, answer, error);
                    json::Object r;
                    r.set("op", "farm.paired").set("req", req);
                    if (!error.empty()) r.set("error", error); else r.set("answer", answer);
                    webview::post(window, r.str());
                }).detach();
            } else if (op == "farm.answer") {
                std::function<void(const std::string&, const std::string&)> done;
                {
                    std::lock_guard<std::mutex> l(farmLock);
                    auto it = offers.find((int)h["id"].num());
                    if (it == offers.end()) return;
                    done = it->second;
                    offers.erase(it);
                }
                done(h["answer"].str(), h["error"].str());
            } else if (op == "farm.busy") {
                nodeBusy = h["busy"].boolean();
            }
        };
        if (node) {
            farm::NodeOptions no;
            no.name = narrow(nodeName);
            std::string adapter = narrow(gpuName);
            bool rt = false;
            service::info(adapter, rt);
            no.gpu = adapter;
            no.rayTracing = rt;
            no.password = farmPassword;
            no.busy = [] { return nodeBusy.load(); };
            no.pair = [](const std::string& offer, std::function<void(const std::string&, const std::string&)> done) {
                static std::atomic<int> next{ 1 };
                const int id = next++;
                { std::lock_guard<std::mutex> l(farmLock); offers[id] = done; }
                json::Object m;
                m.set("op", "farm.pair").set("id", id).set("offer", offer);
                webview::post(0, m.str());
            };
            if (!farm::serve(no)) return fail(L"Another render node runs on this computer already (port 39840 taken).");
            wprintf(L"Render node \"%s\" (%s%s) - viewers in this network find it (Settings > Distributed Rendering). %s\n",
                    nodeName.c_str(), gpuName.c_str(), rt ? L", hardware ray tracing" : L"",
                    farmPassword.empty() ? L"No farm password: every RINDR in this network may use it." : L"Farm password set.");
        } else if (managerRole) {
            // viewers in the network: their jobs relayed to the manager page (its channel "relay")
            if (!manager::listen()) return fail(L"Another render manager runs on this computer already (port 39841 taken).");
            wo.onChannel = [](int, const std::string& name, std::shared_ptr<service::Link> link) { if (name == "relay") manager::attach(link); };
            wprintf(L"Render manager (WebView2 %s) - viewers in this network send their jobs to this computer, port %u.\n", webviewVersion.c_str(), manager::MANAGER_PORT);
        } else {
            wprintf(L"RINDR (WebView2 %s)%s.\n", webviewVersion.c_str(), accel ? L" with the HQ accelerator" : L"");
        }
        ExitProcess(webview::run(wo, firstUrl));
    }
    // without WebView2: Chrome/Edge app windows; the accelerator in the background (another instance may serve already)
    if (accelerator) std::thread([so]() { if (!service::run(so)) wprintf(L"(accelerator: no port free - another instance serves)\n"); }).detach();
    if (!open(firstUrl, firstKind)) return 1;
    wprintf(L"%s window opened in %s.\n", !wcscmp(firstKind, L"app") ? L"RINDR" : !wcscmp(firstKind, L"client") ? L"Render client" : L"Engine", browser.c_str());
    // closing the last window ends the program (the first browser process hands over to its main process and ends:
    // the job's processes count)
    std::thread([job]() {
        Sleep(5000);
        for (;;) {
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION ai = {};
            if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &ai, sizeof(ai), nullptr) || ai.ActiveProcesses == 0) ExitProcess(0);
            Sleep(1000);
        }
    }).detach();
    // started from a command prompt: more pairing links typed there open their windows
    if (console) {
        std::wstring line;
        while (std::getline(std::wcin, line)) {
            if (trim(line).empty()) continue;
            const wchar_t* kind = L"engine";
            std::wstring url = pairingPage(line, kind);
            if (url.empty()) wprintf(L"Not a pairing link (it contains ?engine or ?render-client and #pair=).\n");
            else open(url, kind);
        }
    }
    for (;;) Sleep(60000);
}
