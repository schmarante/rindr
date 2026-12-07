// The accelerator service: RINDR's page (normal app, an engine page, a render client) hands the path tracer's kernel
// runs to this program – a small remote GPU over a WebSocket on 127.0.0.1 (ws.h). Messages both ways: a binary frame
// = 4 bytes header length (little endian), the header (JSON), the payload.
//   page → here:  hello {req} · buffer {key, size} · texture {key, format, size:[w,h,d], mips, dimension} · release {key}
//                 writeBuffer {key, offset} + bytes · writeTexture {key, mip, origin:[x,y,z], size:[w,h,d]} + bytes (rows tight)
//                 copyBuffer {src, srcOffset, dst, dstOffset, size} · copyTexture {src, srcMip, srcOrigin, dst, dstMip, dstOrigin, size}
//                 kernel {req, id, wgsl} (compiled: Tint → HLSL with ray tracing → DXC) · dispatch {kernel, dims:[x,y,z], set, bindings?:[…]}
//                 (bindings: the first time for this set – later dispatches name the set only)
//                 readBuffer {req, key, offset, size} · readTexture {req, key, mip, origin, size, half?} (half: float data as float16) · sync {req}
//   here → page:  hello {req, version, adapter, rayTracing} · kernel {req, ok, error, rt, tintMs, dxcMs} · read {req} + bytes
//                 sync {req, gpuMs, dispatches} · error {req?, message} (a command without an answer that failed)
#pragma once
#include <cstdint>
#include <string>
#include <vector>

namespace service {

// the ports tried in this order (one may be taken or reserved on a computer); the page probes the same list
constexpr uint16_t PORTS[] = { 39821, 39822, 39823, 39824 };

struct Options {
    uint16_t port = 0;                      // 0: the first free of PORTS
    std::string toolDir;                    // tint.exe, dxc.exe
    std::vector<std::string> origins;       // pages allowed to connect
    bool verbose = false;
};

// a page's connection: whole messages ([u32 header length][header][payload]) in both directions – a WebSocket of a
// browser tab (ws.h) or the channel of a window of this program (webview.h)
struct Link {
    virtual ~Link() {}
    virtual bool receive(std::vector<uint8_t>& message) = 0;   // false: closed
    virtual bool send(const uint8_t* data, size_t size) = 0;
};

// a page address allowed from now on (a pairing link pasted while the service runs)
void allowOrigin(const std::string& origin);

// the GPU set up (once; false: none usable – pages render themselves)
bool start(const Options& options);
// the GPU it uses (false: none)
bool info(std::string& adapter, bool& rayTracing);
// browser tabs over the WebSocket, in the background (false: no port free – another instance serves already)
bool listen();
// serves one page's connection until it closes (blocks; its own thread)
void serveLink(Link& link, const std::string& name);

// start + listen, then serves (blocks; false: no port free)
bool run(const Options& options);

}  // namespace service
