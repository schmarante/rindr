// service.cpp – the accelerator protocol on the GPU of this computer.
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#endif
#include <chrono>
#include <cstdio>
#include <cstring>
#include <algorithm>
#include <map>
#include <atomic>
#include <mutex>
#include <thread>
#include "service.h"
#include "gpu.h"
#include "json.h"
#include "kernel.h"
#include "ws.h"

namespace service {

static std::vector<uint8_t> frame(const std::string& header, const uint8_t* payload = nullptr, size_t size = 0) {
    std::vector<uint8_t> out(4 + header.size() + size);
    uint32_t len = (uint32_t)header.size();
    memcpy(out.data(), &len, 4);
    memcpy(out.data() + 4, header.data(), header.size());
    if (size) memcpy(out.data() + 4 + header.size(), payload, size);
    return out;
}

// float32 → float16 (round to nearest even; big values to infinity, tiny ones to zero or subnormals)
static uint16_t half(float f) {
    uint32_t x;
    memcpy(&x, &f, 4);
    uint32_t sign = (x >> 16) & 0x8000, e = (x >> 23) & 0xff, m = x & 0x7fffff;
    if (e == 0xff) return (uint16_t)(sign | 0x7c00 | (m ? 0x200 : 0));
    int ex = (int)e - 127 + 15;
    if (ex >= 31) return (uint16_t)(sign | 0x7c00);
    if (ex <= 0) {
        if (ex < -10) return (uint16_t)sign;
        m |= 0x800000;
        uint32_t shift = (uint32_t)(14 - ex), hm = m >> shift, rem = m & ((1u << shift) - 1), halfway = 1u << (shift - 1);
        if (rem > halfway || (rem == halfway && (hm & 1))) hm++;
        return (uint16_t)(sign | hm);
    }
    uint32_t hm = m >> 13, rem = m & 0x1fff;
    uint32_t out = sign | ((uint32_t)ex << 10) | hm;
    if (rem > 0x1000 || (rem == 0x1000 && (hm & 1))) out++;
    return (uint16_t)out;
}

static gpu::Binding bindingOf(const json::Value& v, const std::string& prefix) {
    gpu::Binding b;
    b.group = v["group"].u32();
    b.binding = v["binding"].u32();
    b.type = v["type"].str();
    b.key = v.has("key") ? prefix + v["key"].str() : "";
    b.offset = (uint64_t)v["offset"].num();
    b.size = (uint64_t)v["size"].num();
    const auto& view = v["view"];
    b.baseMip = view["baseMipLevel"].u32();
    b.mipCount = view["mipLevelCount"].u32();
    b.baseLayer = view["baseArrayLayer"].u32();
    b.layerCount = view["arrayLayerCount"].u32();
    const auto& s = v["sampler"];
    if (s.has("minFilter")) b.minFilter = s["minFilter"].str();
    if (s.has("magFilter")) b.magFilter = s["magFilter"].str();
    if (s.has("mipmapFilter")) b.mipFilter = s["mipmapFilter"].str();
    if (s.has("addressModeU")) b.addressU = s["addressModeU"].str();
    if (s.has("addressModeV")) b.addressV = s["addressModeV"].str();
    if (s.has("addressModeW")) b.addressW = s["addressModeW"].str();
    if (s.has("compare")) b.compare = s["compare"].str();
    if (s.has("maxAnisotropy")) b.anisotropy = s["maxAnisotropy"].u32(1);
    if (s.has("lodMinClamp")) b.lodMin = (float)s["lodMinClamp"].num();
    if (s.has("lodMaxClamp")) b.lodMax = (float)s["lodMaxClamp"].num(32);
    return b;
}

// compiled kernels by their WGSL (a page that comes again with the same scene compiles nothing); the GPU is shared by
// the pages (several windows of RINDR-Render.exe, a browser tab): one command at a time (gpuLock), their resources
// apart by a prefix per page; compiling runs outside the lock
static std::map<std::string, int> kernelCache;
static std::mutex gpuLock;

// one page's session (its own thread)
static void serve(Link& conn, gpu::Device& device, const Options& o, const std::string& prefix) {
    std::map<std::string, int> kernels;   // page's kernel id → device kernel
    std::map<uint32_t, std::vector<gpu::Binding>> sets;   // binding lists the page sent once (dispatch {set})
    auto send = [&](const std::string& header, const uint8_t* payload = nullptr, size_t size = 0) {
        auto f = frame(header, payload, size);
        conn.send(f.data(), f.size());
    };
    auto fail = [&](const json::Value& h, const std::string& message) {
        json::Object e;
        e.set("op", "error").set("message", message).set("command", h["op"].str());
        if (h.has("req")) e.set("req", h["req"].num());
        send(e.str());
        if (o.verbose) fprintf(stderr, "error (%s): %s\n", h["op"].str().c_str(), message.c_str());
    };
    struct { std::vector<uint8_t> data; } m;
    while (conn.receive(m.data)) {
        if (m.data.size() < 4) continue;
        uint32_t hl;
        memcpy(&hl, m.data.data(), 4);
        if (4ull + hl > m.data.size()) continue;
        json::Value h;
        try { h = json::parse(std::string((const char*)m.data.data() + 4, hl)); } catch (std::exception& e) { fprintf(stderr, "%s\n", e.what()); continue; }
        const uint8_t* payload = m.data.data() + 4 + hl;
        size_t payloadSize = m.data.size() - 4 - hl;
        std::string op = h["op"].str(), error;
        double req = h["req"].num(-1);
        const std::string key = prefix + h["key"].str();
        std::unique_lock<std::mutex> lock(gpuLock, std::defer_lock);
        if (op != "kernel" && op != "hello") lock.lock();
        if (op == "hello") {
            json::Object r;
            r.set("op", "hello").set("req", req).set("version", 1).set("adapter", device.adapter).set("rayTracing", device.rayTracing);
            send(r.str());
        } else if (op == "buffer") {
            if (!device.createBuffer(key, (uint64_t)h["size"].num(), error)) fail(h, error);
        } else if (op == "texture") {
            gpu::TextureDesc d;
            d.format = h["format"].str();
            d.width = h["size"][0].u32(1); d.height = h["size"][1].u32(1); d.depth = h["size"][2].u32(1);
            d.mips = h["mips"].u32(1);
            d.is3d = h["dimension"].str() == "3d";
            if (!device.createTexture(key, d, error)) fail(h, error);
        } else if (op == "release") {
            device.release(key);
        } else if (op == "writeBuffer") {
            if (!device.writeBuffer(key, (uint64_t)h["offset"].num(), payload, payloadSize, error)) fail(h, error);
        } else if (op == "writeTexture") {
            const auto &og = h["origin"], &sz = h["size"];
            if (!device.writeTexture(key, h["mip"].u32(), og[0].u32(), og[1].u32(), og[2].u32(), sz[0].u32(1), sz[1].u32(1), sz[2].u32(1),
                                     payload, payloadSize, error)) fail(h, error);
        } else if (op == "copyBuffer") {
            if (!device.copyBuffer(prefix + h["src"].str(), (uint64_t)h["srcOffset"].num(), prefix + h["dst"].str(), (uint64_t)h["dstOffset"].num(), (uint64_t)h["size"].num(), error)) fail(h, error);
        } else if (op == "copyTexture") {
            const auto &so = h["srcOrigin"], &dO = h["dstOrigin"], &sz = h["size"];
            if (!device.copyTexture(prefix + h["src"].str(), h["srcMip"].u32(), so[0].u32(), so[1].u32(), so[2].u32(),
                                    prefix + h["dst"].str(), h["dstMip"].u32(), dO[0].u32(), dO[1].u32(), dO[2].u32(),
                                    sz[0].u32(1), sz[1].u32(1), sz[2].u32(1), error)) fail(h, error);
        } else if (op == "kernel") {
            auto t0 = std::chrono::steady_clock::now();
            const std::string& wgsl = h["wgsl"].str();
            kernel::Compiled c;
            int id = -1;
            double pipelineMs = 0;
            lock.lock();
            auto cached = kernelCache.find(wgsl);
            if (cached != kernelCache.end()) { id = cached->second; c.ok = true; c.rt = device.rayTracing; }
            lock.unlock();
            if (id < 0) {
                // (outside the lock: seconds for the megakernel – compiling and the driver's pipeline)
                c = kernel::compile(wgsl, o.toolDir, device.rayTracing);
                auto tp = std::chrono::steady_clock::now();
                std::shared_ptr<gpu::Kernel> made = c.ok ? device.createKernel(c, c.error) : nullptr;
                pipelineMs = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - tp).count();
                lock.lock();
                if (made) {
                    // (another page may have brought the same meanwhile)
                    auto again = kernelCache.find(wgsl);
                    id = again != kernelCache.end() ? again->second : device.addKernel(made);
                    kernelCache[wgsl] = id;
                }
                lock.unlock();
            }
            double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
            json::Object r;
            r.set("op", "kernel").set("req", req).set("ok", id >= 0).set("rt", c.rt).set("tintMs", c.tintMs).set("dxcMs", c.dxcMs).set("pipelineMs", pipelineMs).set("ms", ms).set("cached", c.cached);
            if (id < 0) r.set("error", c.error);
            else kernels[h["id"].str()] = id;
            send(r.str());
            printf("kernel %s: %s (%s%.0f ms in all%s)\n", h["id"].str().c_str(), id >= 0 ? "ready" : "failed",
                   ((c.cached ? std::string("from the cache, ") : std::string("Tint ") + std::to_string((int)c.tintMs) + " ms, DXC " + std::to_string((int)c.dxcMs) + " ms, ") +
                    "pipeline " + std::to_string((int)pipelineMs) + " ms, ").c_str(),
                   ms, c.rt ? ", hardware ray tracing" : "");
            if (id < 0) fprintf(stderr, "%s\n", c.error.c_str());
        } else if (op == "dispatch") {
            auto it = kernels.find(h["kernel"].str());
            if (it == kernels.end()) { fail(h, "unknown kernel " + h["kernel"].str()); continue; }
            // the bindings: with the dispatch (and kept as set {set}), or a set sent before
            uint32_t setId = h["set"].u32();
            if (h.has("bindings")) {
                std::vector<gpu::Binding> list;
                for (size_t i = 0; i < h["bindings"].size(); i++) list.push_back(bindingOf(h["bindings"][i], prefix));
                sets[setId] = std::move(list);
            }
            auto set = sets.find(setId);
            if (set == sets.end()) { fail(h, "unknown binding set"); continue; }
            const auto& d = h["dims"];
            if (!device.dispatch(it->second, set->second, d[0].u32(1), d[1].u32(1), d[2].u32(1), error)) fail(h, error);
        } else if (op == "readBuffer" || op == "readTexture") {
            std::vector<uint8_t> data;
            bool ok = op == "readBuffer"
                ? device.readBuffer(key, (uint64_t)h["offset"].num(), (uint64_t)h["size"].num(), data, error)
                : device.readTexture(key, h["mip"].u32(), h["origin"][0].u32(), h["origin"][1].u32(), h["origin"][2].u32(),
                                     h["size"][0].u32(1), h["size"][1].u32(1), h["size"][2].u32(1), data, error);
            if (!ok) { fail(h, error); continue; }
            // half: float data as float16 (an intermediate picture to look at – half the bytes)
            if (h["half"].boolean()) {
                size_t n = data.size() / 4;
                std::vector<uint8_t> out(n * 2);
                for (size_t i = 0; i < n; i++) {
                    float f;
                    memcpy(&f, data.data() + i * 4, 4);
                    uint16_t v = half(f);
                    memcpy(out.data() + i * 2, &v, 2);
                }
                data.swap(out);
            }
            json::Object r;
            r.set("op", "read").set("req", req);
            send(r.str(), data.data(), data.size());
        } else if (op == "sync") {
            device.sync();
            uint32_t n = 0;
            double ms = device.takeGpuMs(n);
            json::Object r;
            r.set("op", "sync").set("req", req).set("gpuMs", ms).set("dispatches", n);
            send(r.str());
        } else {
            fail(h, "unknown command " + op);
        }
    }
}

static std::mutex originsLock;
static std::vector<std::string> laterOrigins;

void allowOrigin(const std::string& origin) {
    std::lock_guard<std::mutex> lock(originsLock);
    std::string o = origin;
    std::transform(o.begin(), o.end(), o.begin(), [](unsigned char c) { return (char)tolower(c); });
    laterOrigins.push_back(o);
}

static gpu::Device* device = nullptr;
static Options options;
static std::atomic<int> pages{ 0 };

bool start(const Options& o) {
    if (device) return true;
    options = o;
    auto* d = new gpu::Device();
    std::string error;
    if (!d->init(error)) {
        fprintf(stderr, "No GPU for the accelerator: %s\n", error.c_str());
        delete d;
        return false;
    }
    device = d;
    printf("Accelerator: %s, hardware ray tracing %s\n", device->adapter.c_str(), device->rayTracing ? "yes" : "no (pages render themselves)");
    fflush(stdout);
    return true;
}

bool info(std::string& adapter, bool& rayTracing) {
    if (!device) return false;
    adapter = device->adapter;
    rayTracing = device->rayTracing;
    return true;
}

void serveLink(Link& link, const std::string& name) {
    if (!device) return;
    const std::string prefix = "c" + std::to_string(++pages) + ":";
    printf("Page connected (%s)\n", name.c_str());
    serve(link, *device, options, prefix);
    {
        std::lock_guard<std::mutex> lock(gpuLock);
        device->reset(prefix);
    }
    printf("Page disconnected (%s)\n", name.c_str());
}

// a browser tab's WebSocket as a page's connection
struct WsLink : Link {
    ws::Connection* c;
    explicit WsLink(ws::Connection* conn) : c(conn) {}
    ~WsLink() override { delete c; }
    bool receive(std::vector<uint8_t>& message) override {
        ws::Message m;
        for (;;) {
            if (!c->receive(m)) return false;
            if (m.binary) { message.swap(m.data); return true; }
        }
    }
    bool send(const uint8_t* data, size_t size) override { return c->sendBinary(data, size); }
};

bool listen() {
    auto* server = new ws::Server();
    server->allowedOrigins = options.origins;
    server->alsoAllowed = [](const std::string& origin) {
        std::string l = origin;
        std::transform(l.begin(), l.end(), l.begin(), [](unsigned char c) { return (char)tolower(c); });
        std::lock_guard<std::mutex> lock(originsLock);
        return std::find(laterOrigins.begin(), laterOrigins.end(), l) != laterOrigins.end();
    };
    uint16_t port = 0;
    for (uint16_t p : PORTS) if ((!options.port || p == options.port) && server->listen(p)) { port = p; break; }
    if (!port && options.port && server->listen(options.port)) port = options.port;
    if (!port) { delete server; return false; }
    printf("Browser tabs: 127.0.0.1:%u\n", port);
    fflush(stdout);
    std::thread([server]() {
        for (;;) {
            ws::Connection* c = server->accept();
            if (!c) break;
            std::thread([c]() { WsLink link(c); serveLink(link, c->origin); }).detach();
        }
    }).detach();
    return true;
}

bool run(const Options& o) {
    if (!start(o)) return true;
    if (!listen()) return false;
    for (;;) std::this_thread::sleep_for(std::chrono::hours(24));
}

}  // namespace service
