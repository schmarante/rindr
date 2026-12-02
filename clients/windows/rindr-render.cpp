// RINDR-Render.exe (clients/windows – build.bat) – a render computer for RINDR, by the pairing link it gets:
//   …?engine#pair=<code>         the engine of a remote 3D window (docs/render-split.md stage 6) – from a UI page (?remote)
//   …?render-client#pair=<code>  a render client of distributed rendering (docs/distributed.md) – from the settings of
//                                 the master ("Distributed Rendering" > "Pair computer …"), renders buckets
// Opens the link in Chrome or Edge as its own app window – own profile per kind, the high-performance GPU, no throttling
// when the window is covered or in the background (else it stops drawing: no video, no buckets). The page shows the
// answer code. The browser runs in a job object: closing this window ends it.
//   RINDR-Render.exe [<pairing link>] [--base <address>] [--gpus] [--print]
// --print: show the browser command only (nothing started)
// --base: load the page from this address instead of the link's (the pages talk over WebRTC only – the render computer
// may not reach the address the other page came from, e.g. a development server)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shlobj.h>
#include <string>
#include <iostream>
#include <dxgi1_6.h>
#include <cstdio>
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

int wmain(int argc, wchar_t** argv) {
    SetConsoleTitleW(L"RINDR render computer");
    // the GPUs Windows offers in this session (a remote desktop session often gets only the integrated one)
    IDXGIFactory6* f = nullptr;
    if (SUCCEEDED(CreateDXGIFactory2(0, __uuidof(IDXGIFactory6), (void**)&f))) {
        IDXGIAdapter1* a = nullptr;
        wprintf(L"GPUs in this session (high performance first):\n");
        for (UINT i = 0; f->EnumAdapterByGpuPreference(i, DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE, __uuidof(IDXGIAdapter1), (void**)&a) == S_OK; i++) {
            DXGI_ADAPTER_DESC1 d; a->GetDesc1(&d);
            if (!(d.Flags & DXGI_ADAPTER_FLAG_SOFTWARE)) wprintf(L"  %u: %s (%llu MB)\n", i, d.Description, (unsigned long long)(d.DedicatedVideoMemory >> 20));
            a->Release();
        }
        f->Release();
        if (GetSystemMetrics(SM_REMOTESESSION)) wprintf(L"  (remote desktop session - see LIESMICH.txt if the dedicated GPU is missing)\n");
        wprintf(L"\n");
    }
    std::wstring link, base;
    bool print = false;
    for (int i = 1; i < argc; i++) {
        std::wstring a = argv[i];
        if (a == L"--gpus") return 0;
        if (a == L"--base" && i + 1 < argc) { base = argv[++i]; continue; }
        if (a == L"--print") { print = true; continue; }
        link = a;
    }
    if (link.empty()) {
        wprintf(L"Paste the pairing link from RINDR and press Enter:\n"
                L"  - remote 3D window: \"Connect to the render computer\" on the interface (?remote)\n"
                L"  - distributed rendering: Settings > Distributed Rendering > \"Pair computer\"\n> ");
        std::getline(std::wcin, link);
    }
    while (!link.empty() && iswspace(link.back())) link.pop_back();
    while (!link.empty() && iswspace(link.front())) link.erase(0, 1);
    // which page: the engine of a remote 3D window or a render client (buckets)
    const bool client = link.find(L"render-client") != std::wstring::npos;
    const bool engine = !client && link.find(L"engine") != std::wstring::npos;
    if ((!client && !engine) || link.find(L"#pair=") == std::wstring::npos) {
        wprintf(L"\nThis is not a pairing link (it contains ?engine or ?render-client and #pair=). Press Enter to close.");
        getchar();
        return 1;
    }
    const wchar_t* page = client ? L"?render-client" : L"?engine";
    if (!base.empty()) {
        // the same pairing code on the page of another address
        const size_t at = link.find(L"#pair=");
        if (base.find(L'?') == std::wstring::npos) base += page;
        link = base + link.substr(at);
    }
    wprintf(L"%s\n", client ? L"Render client for distributed rendering (buckets)." : L"Engine of a remote 3D window.");
    std::wstring browser = findBrowser();
    if (browser.empty()) {
        MessageBoxW(nullptr, L"Neither Chrome nor Edge was found.", L"RINDR", MB_ICONERROR);
        return 1;
    }
    // own profile per kind: an engine and a render client may run on this computer at the same time
    std::wstring profile = folder(CSIDL_LOCAL_APPDATA) + L"\\RINDR-Render\\" + (client ? L"client" : L"engine");
    SHCreateDirectoryExW(nullptr, profile.c_str(), nullptr);
    HANDLE job = CreateJobObjectW(nullptr, nullptr);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION li = {};
    li.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SetInformationJobObject(job, JobObjectExtendedLimitInformation, &li, sizeof(li));
    std::wstring cmd = L"\"" + browser + L"\" --user-data-dir=\"" + profile + L"\" --app=\"" + link + L"\""
        L" --force_high_performance_gpu --use-webgpu-power-preference=default-high-performance"
        L" --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling"
        L" --no-first-run --no-default-browser-check --window-size=1600,900";
    if (print) { wprintf(L"%s\n", cmd.c_str()); return 0; }
    STARTUPINFOW si = { sizeof(si) };
    PROCESS_INFORMATION pi = {};
    if (!CreateProcessW(nullptr, &cmd[0], nullptr, nullptr, FALSE, CREATE_SUSPENDED, nullptr, nullptr, &si, &pi)) {
        MessageBoxW(nullptr, L"Could not start the browser.", L"RINDR", MB_ICONERROR);
        return 1;
    }
    AssignProcessToJobObject(job, pi.hProcess);
    ResumeThread(pi.hThread);
    wprintf(L"Render window opened (%s).\nEnter the answer code it shows %s. Close this window to stop.\n", browser.c_str(),
            client ? L"in the master's settings (\"Connect\")" : L"in the interface");
    WaitForSingleObject(pi.hProcess, INFINITE);
    // the first browser process hands over to its main process and ends: keep running while the job has processes
    for (;;) {
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION ai = {};
        if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &ai, sizeof(ai), nullptr) || ai.ActiveProcesses == 0) break;
        Sleep(1000);
    }
    return 0;
}
