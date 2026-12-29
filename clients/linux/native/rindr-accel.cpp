// rindr-accel – the HQ accelerator on Linux: RINDR's page hands the path tracer's kernel runs to this program, which
// computes them with the graphics card's ray tracing cores (Vulkan ray queries – the browser has no access to them). The
// same service as in RINDR-Render.exe (clients/windows/native: service.h, protocol; kernel.cpp, WGSL → SPIR-V), its GPU side
// gpu_vk.cpp. No window: rindr-render.py starts and ends it; by hand it serves browser tabs with the setting "HQ accelerator".
// Next to it: tint, dxc/ (build.sh).
//   rindr-accel [--allow-origin <address>]… [--port <n>] [--tools <folder>] [--parent] [--verbose]
#include <signal.h>
#include <sys/prctl.h>
#include <unistd.h>
#include <climits>
#include <cstdio>
#include <cstdlib>
#include <string>
#include "../../windows/native/service.h"

int main(int argc, char** argv) {
    service::Options o;
    o.origins = { "https://schmarante.github.io", "http://localhost:*", "https://localhost:*", "http://127.0.0.1:*" };
    char self[PATH_MAX];
    const ssize_t n = readlink("/proc/self/exe", self, sizeof self);
    const std::string path(self, n > 0 ? (size_t)n : 0);
    o.toolDir = path.substr(0, path.rfind('/'));
    bool parent = false;
    for (int i = 1; i < argc; i++) {
        const std::string a = argv[i], next = i + 1 < argc ? argv[i + 1] : "";
        if (a == "--allow-origin" && !next.empty()) { o.origins.push_back(next); i++; }
        else if (a == "--port" && !next.empty()) { o.port = (uint16_t)atoi(next.c_str()); i++; }
        else if (a == "--tools" && !next.empty()) { o.toolDir = next; i++; }
        else if (a == "--parent") parent = true;
        else if (a == "--verbose") o.verbose = true;
        else {
            printf("rindr-accel [--allow-origin <address>]... [--port <n>] [--tools <folder>] [--parent] [--verbose]\n"
                   "HQ accelerator for RINDR (hardware ray tracing over Vulkan) - see README.txt\n");
            return a == "--help" || a == "-h" ? 0 : 2;
        }
    }
    // --parent: ends with the program that started it, however that one ends
    if (parent) { prctl(PR_SET_PDEATHSIG, SIGTERM); if (getppid() == 1) return 0; }
    signal(SIGPIPE, SIG_IGN);
    setvbuf(stdout, nullptr, _IOLBF, 0);   // (into the starter's log line by line)
    for (const char* t : { "/tint", "/dxc/bin/dxc" }) if (access((o.toolDir + t).c_str(), X_OK) != 0) {
        fprintf(stderr, "missing: %s%s (build.sh)\n", o.toolDir.c_str(), t);
        return 1;
    }
    if (!service::start(o)) return 1;
    std::string adapter;
    bool rt = false;
    if (!service::info(adapter, rt) || !rt) return 3;   // (without ray tracing cores the browser is as fast)
    if (!service::run(o)) { fprintf(stderr, "no free port - another accelerator runs already\n"); return 4; }
    return 0;
}
