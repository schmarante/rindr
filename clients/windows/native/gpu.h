// The D3D12 side of the accelerator: resources by the keys RINDR's page gives them (buffers, textures), writes, copies,
// read-backs, kernels (kernel.h) and their dispatches with the bindings of a WebGPU bind group; hardware ray tracing
// structures from the scene's BVH buffers (rebuilt when one of them was written).
#pragma once
#include <cstdint>
#include <map>
#include <memory>
#include <string>
#include <vector>
#include "kernel.h"

namespace gpu {

struct Kernel;   // a kernel's pipeline (gpu.cpp)

struct TextureDesc {
    std::string format;           // WebGPU format name
    uint32_t width = 1, height = 1, depth = 1;   // depth: layers (2d) or depth (3d)
    uint32_t mips = 1;
    bool is3d = false;
};

// one entry of a WebGPU bind group as the page sends it
struct Binding {
    uint32_t group = 0, binding = 0;
    std::string type;             // buffer | texture | sampler
    std::string key;              // buffer / texture
    uint64_t offset = 0, size = 0;   // buffer range (size 0: to the end)
    // texture view
    uint32_t baseMip = 0, mipCount = 0, baseLayer = 0, layerCount = 0;   // 0 counts: all
    // sampler
    std::string minFilter = "nearest", magFilter = "nearest", mipFilter = "nearest";
    std::string addressU = "clamp-to-edge", addressV = "clamp-to-edge", addressW = "clamp-to-edge", compare;
    uint32_t anisotropy = 1;
    float lodMin = 0, lodMax = 32;
};

class Device {
public:
    Device();
    ~Device();
    bool init(std::string& error);
    std::string adapter;          // its name
    bool rayTracing = false;      // DXR 1.1 (inline ray queries)

    bool createBuffer(const std::string& key, uint64_t size, std::string& error);
    bool createTexture(const std::string& key, const TextureDesc& desc, std::string& error);
    void release(const std::string& key);
    bool has(const std::string& key) const;

    bool writeBuffer(const std::string& key, uint64_t offset, const uint8_t* data, size_t size, std::string& error);
    // a box of one mip: x y z (z = first layer or depth slice), w h d; rows tight (w × bytes per pixel)
    bool writeTexture(const std::string& key, uint32_t mip, uint32_t x, uint32_t y, uint32_t z, uint32_t w, uint32_t h, uint32_t d,
                      const uint8_t* data, size_t size, std::string& error);
    bool copyBuffer(const std::string& src, uint64_t srcOffset, const std::string& dst, uint64_t dstOffset, uint64_t size, std::string& error);
    bool copyTexture(const std::string& src, uint32_t srcMip, uint32_t sx, uint32_t sy, uint32_t sz,
                     const std::string& dst, uint32_t dstMip, uint32_t dx, uint32_t dy, uint32_t dz,
                     uint32_t w, uint32_t h, uint32_t d, std::string& error);

    // a compiled kernel → its pipeline (null: failed, error set). Any thread, without the GPU lock: the driver takes
    // seconds for the megakernel – tens of seconds the first time with ray queries
    std::shared_ptr<Kernel> createKernel(const kernel::Compiled& k, std::string& error);
    // … → its id (under the GPU lock)
    int addKernel(std::shared_ptr<Kernel> k);
    bool dispatch(int kernelId, const std::vector<Binding>& bindings, uint32_t x, uint32_t y, uint32_t z, std::string& error);

    bool readBuffer(const std::string& key, uint64_t offset, uint64_t size, std::vector<uint8_t>& out, std::string& error);
    // a box of one mip, rows tight
    bool readTexture(const std::string& key, uint32_t mip, uint32_t x, uint32_t y, uint32_t z, uint32_t w, uint32_t h, uint32_t d,
                     std::vector<uint8_t>& out, std::string& error);
    // everything recorded so far done on the GPU
    void sync();
    // a page left: its resources (keys starting with prefix) and ray tracing structures freed (kernels stay – the next
    // page may bring the same)
    void reset(const std::string& prefix);
    // GPU time of the dispatches since the last call (ms) and their count
    double takeGpuMs(uint32_t& dispatches);

    struct Impl;
private:
    std::unique_ptr<Impl> p;
};

}  // namespace gpu
