// gpu.h – D3D12 device, resources by key, kernels and their dispatches, hardware ray tracing structures.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <d3d12.h>
#include <dxgi1_6.h>
#include <wrl/client.h>
#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <map>
#include <set>
#include "gpu.h"

#pragma comment(lib, "d3d12.lib")
#pragma comment(lib, "dxgi.lib")

using Microsoft::WRL::ComPtr;

namespace gpu {

struct Format { DXGI_FORMAT dxgi; uint32_t bpp; bool uav; };
static bool formatOf(const std::string& f, Format& out) {
    static const std::map<std::string, Format> m = {
        { "rgba32float", { DXGI_FORMAT_R32G32B32A32_FLOAT, 16, true } }, { "rgba32uint", { DXGI_FORMAT_R32G32B32A32_UINT, 16, true } },
        { "rgba32sint", { DXGI_FORMAT_R32G32B32A32_SINT, 16, true } }, { "rgba16float", { DXGI_FORMAT_R16G16B16A16_FLOAT, 8, true } },
        { "rgba16uint", { DXGI_FORMAT_R16G16B16A16_UINT, 8, true } }, { "rg32float", { DXGI_FORMAT_R32G32_FLOAT, 8, true } },
        { "rg32uint", { DXGI_FORMAT_R32G32_UINT, 8, true } }, { "rgba8unorm", { DXGI_FORMAT_R8G8B8A8_UNORM, 4, true } },
        { "rgba8unorm-srgb", { DXGI_FORMAT_R8G8B8A8_UNORM_SRGB, 4, false } }, { "bgra8unorm", { DXGI_FORMAT_B8G8R8A8_UNORM, 4, false } },
        { "rgba8uint", { DXGI_FORMAT_R8G8B8A8_UINT, 4, true } }, { "r32uint", { DXGI_FORMAT_R32_UINT, 4, true } },
        { "r32sint", { DXGI_FORMAT_R32_SINT, 4, true } }, { "r32float", { DXGI_FORMAT_R32_FLOAT, 4, true } },
        { "rg16float", { DXGI_FORMAT_R16G16_FLOAT, 4, true } }, { "r16float", { DXGI_FORMAT_R16_FLOAT, 2, true } },
        { "r8unorm", { DXGI_FORMAT_R8_UNORM, 1, true } }, { "rg8unorm", { DXGI_FORMAT_R8G8_UNORM, 2, true } },
        { "rgb10a2unorm", { DXGI_FORMAT_R10G10B10A2_UNORM, 4, true } }, { "rg11b10ufloat", { DXGI_FORMAT_R11G11B10_FLOAT, 4, true } },
    };
    auto it = m.find(f);
    if (it == m.end()) return false;
    out = it->second;
    return true;
}

static D3D12_TEXTURE_ADDRESS_MODE addressOf(const std::string& a) {
    if (a == "repeat") return D3D12_TEXTURE_ADDRESS_MODE_WRAP;
    if (a == "mirror-repeat") return D3D12_TEXTURE_ADDRESS_MODE_MIRROR;
    return D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
}

static D3D12_RESOURCE_DESC bufferDesc(uint64_t size, D3D12_RESOURCE_FLAGS flags = D3D12_RESOURCE_FLAG_NONE) {
    D3D12_RESOURCE_DESC d = {};
    d.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER; d.Width = size; d.Height = 1; d.DepthOrArraySize = 1;
    d.MipLevels = 1; d.SampleDesc.Count = 1; d.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR; d.Flags = flags;
    return d;
}

struct Resource {
    bool texture = false;
    uint64_t size = 0;            // buffer bytes (rounded up to 256)
    TextureDesc tex;
    Format fmt = {};
    ComPtr<ID3D12Resource> res;
    D3D12_RESOURCE_STATES state = D3D12_RESOURCE_STATE_COMMON;
    uint64_t generation = 0;      // bumped by every write / copy into it (ray tracing structures follow the BVH)
};

struct Kernel {
    kernel::Compiled info;
    ComPtr<ID3D12RootSignature> root;
    ComPtr<ID3D12PipelineState> pso;
    std::vector<const kernel::Register*> views, samplers;   // descriptor order
    int idxViews = -1, idxSamplers = -1, idxConstants = -1;
};

struct RtCache {
    std::string signature;        // the BVH buffers' keys and generations
    ComPtr<ID3D12Resource> tlas, objects;
    std::vector<ComPtr<ID3D12Resource>> keep;
};

struct Device::Impl {
    ComPtr<ID3D12Device5> device;
    ComPtr<ID3D12CommandQueue> queue;
    // command lists go out without waiting (the GPU works while the next one is recorded) – an allocator per list in
    // flight, reused once its fence passed; waiting only for reads, sync and the descriptor rings
    // uploads: small ones from the list's arena (persistently mapped – a uniform write per dispatch must not create a
    // resource each time), large ones committed
    struct Frame {
        ComPtr<ID3D12CommandAllocator> alloc;
        uint64_t fence = 0;
        std::vector<ComPtr<ID3D12Resource>> uploads;
        ComPtr<ID3D12Resource> arena;
        uint8_t* arenaCpu = nullptr;
        uint64_t arenaUsed = 0;
    };
    static constexpr uint64_t ARENA = 64ull << 20;
    struct Slice { ID3D12Resource* res = nullptr; uint64_t offset = 0; uint8_t* cpu = nullptr; };
    static constexpr int FRAMES = 3;
    Frame frames[FRAMES];
    int cur = 0;
    ComPtr<ID3D12GraphicsCommandList4> cl;
    ComPtr<ID3D12Fence> fence;
    uint64_t fenceValue = 0;
    HANDLE event = nullptr;
    std::map<std::string, Resource> resources;
    std::vector<std::shared_ptr<Kernel>> kernels;
    std::vector<ComPtr<ID3D12Resource>> uploads;   // staging of the list being recorded (kept until its fence passed)
    uint64_t pendingUploadBytes = 0;
    uint32_t pendingDispatches = 0;
    bool recording = false;
    // descriptor rings (reset at a flush: the GPU is idle then)
    ComPtr<ID3D12DescriptorHeap> viewHeap, samplerHeap;
    UINT viewInc = 0, samplerInc = 0, viewNext = 0, samplerNext = 0;
    static constexpr UINT VIEW_RING = 65536, SAMPLER_RING = 2048;
    // timestamps
    ComPtr<ID3D12QueryHeap> queries;
    ComPtr<ID3D12Resource> queryReadback;
    static constexpr UINT QUERY_COUNT = 4096;
    UINT queryNext = 0;
    UINT64 tsFreq = 1;
    double gpuMs = 0;
    uint32_t gpuDispatches = 0;
    // ray tracing structures per page (key prefix "c<n>:" – several pages may use the accelerator)
    std::map<std::string, RtCache> rts;
    RtCache* rt = nullptr;   // the one of the dispatch being recorded

    D3D12_HEAP_PROPERTIES heapDefault = { D3D12_HEAP_TYPE_DEFAULT }, heapUpload = { D3D12_HEAP_TYPE_UPLOAD }, heapRead = { D3D12_HEAP_TYPE_READBACK };

    void waitFence(uint64_t v) {
        if (fence->GetCompletedValue() >= v) return;
        fence->SetEventOnCompletion(v, event);
        WaitForSingleObject(event, INFINITE);
    }

    void begin() {
        if (recording) return;
        Frame& f = frames[cur];
        waitFence(f.fence);
        f.uploads.clear();
        f.arenaUsed = 0;
        f.alloc->Reset();
        cl->Reset(f.alloc.Get(), nullptr);
        recording = true;
    }

    // what was recorded goes to the GPU (no waiting); buffers decay to COMMON after a submit
    void submit() {
        if (!recording) return;
        cl->Close();
        ID3D12CommandList* lists[] = { cl.Get() };
        queue->ExecuteCommandLists(1, lists);
        queue->Signal(fence.Get(), ++fenceValue);
        Frame& f = frames[cur];
        f.fence = fenceValue;
        f.uploads = std::move(uploads);
        uploads.clear();
        cur = (cur + 1) % FRAMES;
        recording = false;
        pendingUploadBytes = 0;
        pendingDispatches = 0;
        for (auto& [k, r] : resources) if (!r.texture) r.state = D3D12_RESOURCE_STATE_COMMON;
    }

    // submitted and done on the GPU: descriptor rings free, staging freed, timestamps read
    void flush() {
        if (queryNext) { begin(); cl->ResolveQueryData(queries.Get(), D3D12_QUERY_TYPE_TIMESTAMP, 0, queryNext, queryReadback.Get(), 0); }
        submit();
        waitFence(fenceValue);
        for (auto& f : frames) f.uploads.clear();
        viewNext = samplerNext = 0;
        if (queryNext) {
            uint64_t* t = nullptr;
            D3D12_RANGE range = { 0, queryNext * 8ull };
            queryReadback->Map(0, &range, (void**)&t);
            for (UINT i = 0; i + 1 < queryNext; i += 2) gpuMs += (double)(t[i + 1] - t[i]) * 1000.0 / (double)tsFreq;
            gpuDispatches += queryNext / 2;
            queryReadback->Unmap(0, nullptr);
            queryNext = 0;
        }
    }

    void transition(Resource& r, D3D12_RESOURCE_STATES to) {
        if (r.state == to) return;
        D3D12_RESOURCE_BARRIER b = {};
        b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
        b.Transition.pResource = r.res.Get();
        b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
        b.Transition.StateBefore = r.state;
        b.Transition.StateAfter = to;
        cl->ResourceBarrier(1, &b);
        r.state = to;
    }

    // upload memory for this list (call before recording the op's barriers: a full arena submits and starts a new list)
    Slice staging(const uint8_t* data, uint64_t size) {
        Slice out;
        if (size <= ARENA / 4) {
            if (frames[cur].arenaUsed + size > ARENA) { submit(); begin(); }
            Frame& f = frames[cur];
            if (!f.arena) {
                auto d = bufferDesc(ARENA);
                if (FAILED(device->CreateCommittedResource(&heapUpload, D3D12_HEAP_FLAG_NONE, &d, D3D12_RESOURCE_STATE_GENERIC_READ, nullptr, IID_PPV_ARGS(&f.arena)))) return out;
                f.arena->Map(0, nullptr, (void**)&f.arenaCpu);
            }
            out = { f.arena.Get(), f.arenaUsed, f.arenaCpu + f.arenaUsed };
            f.arenaUsed = (f.arenaUsed + size + 511) & ~511ull;   // texture placement alignment
        } else {
            auto d = bufferDesc(std::max<uint64_t>(size, 4));
            ComPtr<ID3D12Resource> up;
            if (FAILED(device->CreateCommittedResource(&heapUpload, D3D12_HEAP_FLAG_NONE, &d, D3D12_RESOURCE_STATE_GENERIC_READ, nullptr, IID_PPV_ARGS(&up)))) return out;
            up->Map(0, nullptr, (void**)&out.cpu);   // (upload heaps may stay mapped)
            out.res = up.Get();
            uploads.push_back(up);
        }
        if (data) memcpy(out.cpu, data, (size_t)size);
        pendingUploadBytes += size;
        return out;
    }

    Resource* find(const std::string& key, std::string& error) {
        auto it = resources.find(key);
        if (it == resources.end()) { error = "unknown resource " + key; return nullptr; }
        return &it->second;
    }

    // large uploads or many dispatches: let the GPU catch up (memory, descriptor rings)
    void maybeFlush() {
        if (queryNext + 2 > QUERY_COUNT) flush();
        else if (pendingUploadBytes > (256ull << 20) || pendingDispatches >= 8) submit();
    }

    bool buildRt(const Kernel& k, const std::vector<Binding>& bindings, std::string& error);
};

Device::Device() : p(new Impl) {}
Device::~Device() { if (p->event) CloseHandle(p->event); }

bool Device::init(std::string& error) {
    ComPtr<IDXGIFactory6> factory;
    if (FAILED(CreateDXGIFactory2(0, IID_PPV_ARGS(&factory)))) { error = "no DXGI factory"; return false; }
    ComPtr<IDXGIAdapter1> a;
    if (FAILED(factory->EnumAdapterByGpuPreference(0, DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE, IID_PPV_ARGS(&a)))) { error = "no GPU"; return false; }
    DXGI_ADAPTER_DESC1 ad;
    a->GetDesc1(&ad);
    char name[256];
    WideCharToMultiByte(CP_UTF8, 0, ad.Description, -1, name, sizeof name, nullptr, nullptr);
    adapter = name;
    if (FAILED(D3D12CreateDevice(a.Get(), D3D_FEATURE_LEVEL_12_0, IID_PPV_ARGS(&p->device)))) { error = "no D3D12 device on " + adapter; return false; }
    D3D12_FEATURE_DATA_D3D12_OPTIONS5 o5 = {};
    if (SUCCEEDED(p->device->CheckFeatureSupport(D3D12_FEATURE_D3D12_OPTIONS5, &o5, sizeof o5)))
        rayTracing = o5.RaytracingTier >= D3D12_RAYTRACING_TIER_1_1;
    // shader model 6.5 (the kernels' target – kernel.cpp): the driver must offer it and Windows' own D3D12 runtime must
    // know it (Windows 10 from 2004 on; a runtime that does not know the model asked for answers E_INVALIDARG)
    D3D12_FEATURE_DATA_SHADER_MODEL sm = { D3D_SHADER_MODEL_6_5 };
    const HRESULT smr = p->device->CheckFeatureSupport(D3D12_FEATURE_SHADER_MODEL, &sm, sizeof sm);
    if (smr == E_INVALIDARG) {
        error = "shader model 6.5 unknown to this Windows' D3D12 (Windows 10 2004 or newer needed); " + adapter + " itself could";
        return false;
    }
    if (FAILED(smr) || sm.HighestShaderModel < D3D_SHADER_MODEL_6_5) {
        char have[16];
        snprintf(have, sizeof have, "%d.%d", (sm.HighestShaderModel >> 4) & 15, sm.HighestShaderModel & 15);
        error = "shader model 6.5 not supported on " + adapter + " (the driver offers " + have + " - update the graphics driver)";
        return false;
    }
    D3D12_COMMAND_QUEUE_DESC qd = {};
    qd.Type = D3D12_COMMAND_LIST_TYPE_DIRECT;
    p->device->CreateCommandQueue(&qd, IID_PPV_ARGS(&p->queue));
    for (auto& f : p->frames) p->device->CreateCommandAllocator(D3D12_COMMAND_LIST_TYPE_DIRECT, IID_PPV_ARGS(&f.alloc));
    p->device->CreateCommandList(0, D3D12_COMMAND_LIST_TYPE_DIRECT, p->frames[0].alloc.Get(), nullptr, IID_PPV_ARGS(&p->cl));
    p->cl->Close();
    p->device->CreateFence(0, D3D12_FENCE_FLAG_NONE, IID_PPV_ARGS(&p->fence));
    p->event = CreateEvent(nullptr, FALSE, FALSE, nullptr);
    D3D12_DESCRIPTOR_HEAP_DESC hd = {};
    hd.Type = D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV; hd.NumDescriptors = Impl::VIEW_RING; hd.Flags = D3D12_DESCRIPTOR_HEAP_FLAG_SHADER_VISIBLE;
    if (FAILED(p->device->CreateDescriptorHeap(&hd, IID_PPV_ARGS(&p->viewHeap)))) { error = "descriptor heap"; return false; }
    hd.Type = D3D12_DESCRIPTOR_HEAP_TYPE_SAMPLER; hd.NumDescriptors = Impl::SAMPLER_RING;
    if (FAILED(p->device->CreateDescriptorHeap(&hd, IID_PPV_ARGS(&p->samplerHeap)))) { error = "sampler heap"; return false; }
    p->viewInc = p->device->GetDescriptorHandleIncrementSize(D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV);
    p->samplerInc = p->device->GetDescriptorHandleIncrementSize(D3D12_DESCRIPTOR_HEAP_TYPE_SAMPLER);
    D3D12_QUERY_HEAP_DESC qh = {};
    qh.Type = D3D12_QUERY_HEAP_TYPE_TIMESTAMP; qh.Count = Impl::QUERY_COUNT;
    p->device->CreateQueryHeap(&qh, IID_PPV_ARGS(&p->queries));
    auto rd = bufferDesc(8ull * Impl::QUERY_COUNT);
    p->device->CreateCommittedResource(&p->heapRead, D3D12_HEAP_FLAG_NONE, &rd, D3D12_RESOURCE_STATE_COPY_DEST, nullptr, IID_PPV_ARGS(&p->queryReadback));
    p->queue->GetTimestampFrequency(&p->tsFreq);
    return true;
}

bool Device::has(const std::string& key) const { return p->resources.count(key) > 0; }

bool Device::createBuffer(const std::string& key, uint64_t size, std::string& error) {
    Resource r;
    r.size = (std::max<uint64_t>(size, 4) + 255) & ~255ull;
    auto d = bufferDesc(r.size, D3D12_RESOURCE_FLAG_ALLOW_UNORDERED_ACCESS);
    if (FAILED(p->device->CreateCommittedResource(&p->heapDefault, D3D12_HEAP_FLAG_NONE, &d, D3D12_RESOURCE_STATE_COMMON, nullptr, IID_PPV_ARGS(&r.res)))) {
        error = "cannot create a buffer of " + std::to_string(size) + " bytes (GPU memory?)";
        return false;
    }
    p->resources[key] = std::move(r);
    return true;
}

bool Device::createTexture(const std::string& key, const TextureDesc& desc, std::string& error) {
    Resource r;
    r.texture = true;
    r.tex = desc;
    if (!formatOf(desc.format, r.fmt)) { error = "texture format not handled: " + desc.format; return false; }
    D3D12_RESOURCE_DESC d = {};
    d.Dimension = desc.is3d ? D3D12_RESOURCE_DIMENSION_TEXTURE3D : D3D12_RESOURCE_DIMENSION_TEXTURE2D;
    d.Width = desc.width; d.Height = desc.height; d.DepthOrArraySize = (UINT16)desc.depth; d.MipLevels = (UINT16)desc.mips;
    d.Format = r.fmt.dxgi; d.SampleDesc.Count = 1;
    d.Flags = r.fmt.uav ? D3D12_RESOURCE_FLAG_ALLOW_UNORDERED_ACCESS : D3D12_RESOURCE_FLAG_NONE;
    if (FAILED(p->device->CreateCommittedResource(&p->heapDefault, D3D12_HEAP_FLAG_NONE, &d, D3D12_RESOURCE_STATE_COPY_DEST, nullptr, IID_PPV_ARGS(&r.res)))) {
        error = "cannot create a texture " + std::to_string(desc.width) + "x" + std::to_string(desc.height) + " " + desc.format;
        return false;
    }
    r.state = D3D12_RESOURCE_STATE_COPY_DEST;
    p->resources[key] = std::move(r);
    return true;
}

void Device::release(const std::string& key) {
    p->flush();   // (not in use on the GPU any more)
    p->resources.erase(key);
}

bool Device::writeBuffer(const std::string& key, uint64_t offset, const uint8_t* data, size_t size, std::string& error) {
    Resource* r = p->find(key, error);
    if (!r) return false;
    if (r->texture || offset + size > r->size) { error = "write outside of " + key; return false; }
    p->begin();
    auto up = p->staging(data, size);
    if (!up.res) { error = "staging memory"; return false; }
    p->transition(*r, D3D12_RESOURCE_STATE_COPY_DEST);
    p->cl->CopyBufferRegion(r->res.Get(), offset, up.res, up.offset, size);
    r->generation++;
    p->maybeFlush();
    return true;
}

bool Device::writeTexture(const std::string& key, uint32_t mip, uint32_t x, uint32_t y, uint32_t z, uint32_t w, uint32_t h, uint32_t d,
                          const uint8_t* data, size_t size, std::string& error) {
    Resource* r = p->find(key, error);
    if (!r) return false;
    if (!r->texture) { error = key + " is no texture"; return false; }
    uint64_t row = (uint64_t)w * r->fmt.bpp, pitch = (row + 255) & ~255ull;
    if (size < row * h * d) { error = "texture data short for " + key; return false; }
    p->begin();
    // 3d: one copy with the box's depth; 2d array: one copy per layer (subresource)
    uint32_t copies = r->tex.is3d ? 1 : d, depth = r->tex.is3d ? d : 1;
    for (uint32_t c = 0; c < copies; c++) {
        auto up = p->staging(nullptr, pitch * h * depth);
        if (!up.res) { error = "staging memory"; return false; }
        for (uint32_t zz = 0; zz < depth; zz++) for (uint32_t yy = 0; yy < h; yy++)
            memcpy(up.cpu + (zz * h + yy) * pitch, data + ((uint64_t)(c + zz) * h + yy) * row, (size_t)row);
        p->transition(*r, D3D12_RESOURCE_STATE_COPY_DEST);
        D3D12_TEXTURE_COPY_LOCATION dl = { r->res.Get(), D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX };
        dl.SubresourceIndex = mip + (r->tex.is3d ? 0 : (z + c) * r->tex.mips);
        D3D12_TEXTURE_COPY_LOCATION sl = { up.res, D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT };
        sl.PlacedFootprint.Offset = up.offset;
        sl.PlacedFootprint.Footprint = { r->fmt.dxgi, w, h, depth, (UINT)pitch };
        p->cl->CopyTextureRegion(&dl, x, y, r->tex.is3d ? z : 0, &sl, nullptr);
    }
    r->generation++;
    p->maybeFlush();
    return true;
}

bool Device::copyBuffer(const std::string& src, uint64_t srcOffset, const std::string& dst, uint64_t dstOffset, uint64_t size, std::string& error) {
    Resource* s = p->find(src, error);
    Resource* t = s ? p->find(dst, error) : nullptr;
    if (!t) return false;
    p->begin();
    p->transition(*s, D3D12_RESOURCE_STATE_COPY_SOURCE);
    p->transition(*t, D3D12_RESOURCE_STATE_COPY_DEST);
    p->cl->CopyBufferRegion(t->res.Get(), dstOffset, s->res.Get(), srcOffset, size);
    t->generation++;
    return true;
}

bool Device::copyTexture(const std::string& src, uint32_t srcMip, uint32_t sx, uint32_t sy, uint32_t sz,
                         const std::string& dst, uint32_t dstMip, uint32_t dx, uint32_t dy, uint32_t dz,
                         uint32_t w, uint32_t h, uint32_t d, std::string& error) {
    Resource* s = p->find(src, error);
    Resource* t = s ? p->find(dst, error) : nullptr;
    if (!t) return false;
    p->begin();
    p->transition(*s, D3D12_RESOURCE_STATE_COPY_SOURCE);
    p->transition(*t, D3D12_RESOURCE_STATE_COPY_DEST);
    uint32_t copies = s->tex.is3d ? 1 : d, depth = s->tex.is3d ? d : 1;
    for (uint32_t c = 0; c < copies; c++) {
        D3D12_TEXTURE_COPY_LOCATION sl = { s->res.Get(), D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX };
        sl.SubresourceIndex = srcMip + (s->tex.is3d ? 0 : (sz + c) * s->tex.mips);
        D3D12_TEXTURE_COPY_LOCATION dl = { t->res.Get(), D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX };
        dl.SubresourceIndex = dstMip + (t->tex.is3d ? 0 : (dz + c) * t->tex.mips);
        D3D12_BOX box = { sx, sy, s->tex.is3d ? sz : 0, sx + w, sy + h, (s->tex.is3d ? sz : 0) + depth };
        p->cl->CopyTextureRegion(&dl, dx, dy, t->tex.is3d ? dz : 0, &sl, &box);
    }
    t->generation++;
    return true;
}

std::shared_ptr<Kernel> Device::createKernel(const kernel::Compiled& info, std::string& error) {
    auto kp = std::make_shared<Kernel>();
    Kernel& k = *kp;
    k.info = info;
    // root signature: one table of views (a range per register, in the HLSL's order), one of samplers, Tint's immediate
    // data (b0 space1) as root constants
    std::vector<D3D12_DESCRIPTOR_RANGE1> views, samplers;
    bool immediate = false;
    for (auto& r : k.info.registers) {
        if (r.letter == 'b' && r.space == 1) { immediate = true; continue; }
        D3D12_DESCRIPTOR_RANGE1 range = {};
        range.NumDescriptors = 1; range.BaseShaderRegister = r.index; range.RegisterSpace = r.space;
        range.OffsetInDescriptorsFromTableStart = D3D12_DESCRIPTOR_RANGE_OFFSET_APPEND;
        if (r.letter == 's') { range.RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SAMPLER; samplers.push_back(range); k.samplers.push_back(&r); continue; }
        range.RangeType = r.letter == 'b' ? D3D12_DESCRIPTOR_RANGE_TYPE_CBV : r.letter == 'u' ? D3D12_DESCRIPTOR_RANGE_TYPE_UAV : D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
        range.Flags = r.letter == 'u' ? D3D12_DESCRIPTOR_RANGE_FLAG_DATA_VOLATILE : D3D12_DESCRIPTOR_RANGE_FLAG_DATA_STATIC_WHILE_SET_AT_EXECUTE;
        views.push_back(range);
        k.views.push_back(&r);
    }
    std::vector<D3D12_ROOT_PARAMETER1> params;
    D3D12_ROOT_PARAMETER1 pv = {};
    pv.ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    pv.DescriptorTable = { (UINT)views.size(), views.data() };
    k.idxViews = (int)params.size(); params.push_back(pv);
    if (!samplers.empty()) {
        D3D12_ROOT_PARAMETER1 ps = {};
        ps.ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
        ps.DescriptorTable = { (UINT)samplers.size(), samplers.data() };
        k.idxSamplers = (int)params.size(); params.push_back(ps);
    }
    if (immediate) {
        D3D12_ROOT_PARAMETER1 pc = {};
        pc.ParameterType = D3D12_ROOT_PARAMETER_TYPE_32BIT_CONSTANTS;
        pc.Constants = { 0, 1, 4 };
        k.idxConstants = (int)params.size(); params.push_back(pc);
    }
    D3D12_VERSIONED_ROOT_SIGNATURE_DESC rsd = {};
    rsd.Version = D3D_ROOT_SIGNATURE_VERSION_1_1;
    rsd.Desc_1_1 = { (UINT)params.size(), params.data(), 0, nullptr, D3D12_ROOT_SIGNATURE_FLAG_NONE };
    ComPtr<ID3DBlob> blob, err;
    if (FAILED(D3D12SerializeVersionedRootSignature(&rsd, &blob, &err))) { error = std::string("root signature: ") + (err ? (const char*)err->GetBufferPointer() : "?"); return nullptr; }
    if (FAILED(p->device->CreateRootSignature(0, blob->GetBufferPointer(), blob->GetBufferSize(), IID_PPV_ARGS(&k.root)))) { error = "CreateRootSignature"; return nullptr; }
    D3D12_COMPUTE_PIPELINE_STATE_DESC pd = {};
    pd.pRootSignature = k.root.Get();
    pd.CS = { k.info.dxil.data(), k.info.dxil.size() };
    if (FAILED(p->device->CreateComputePipelineState(&pd, IID_PPV_ARGS(&k.pso)))) { error = "CreateComputePipelineState"; return nullptr; }
    return kp;
}

int Device::addKernel(std::shared_ptr<Kernel> k) {
    p->kernels.push_back(std::move(k));
    return (int)p->kernels.size() - 1;
}

// --- hardware ray tracing: acceleration structures from the kernel's own scene data (three-mesh-bvh's packed buffers:
// nodes 64 bytes; object records, materials and the vertex stride as the kernel's WGSL lays them out – kernel::RtLayout;
// one geometry buffer with an index block and a vertex block per geometry, triangle and vertex indices relative to
// them). A BLAS per distinct triangle range of a geometry (instances share it), boxes for wool and hair objects: the
// leaves of their own BVH (RINDR grows those bounds around the fibres – the kernel tests the leaf's triangles) ---
bool Device::Impl::buildRt(const Kernel& k, const std::vector<Binding>& bindings, std::string& error) {
    const kernel::RtLayout& L = k.info.layout;
    auto keyOf = [&](const char* name) -> std::string {
        for (auto& r : k.info.registers) if (r.name == name)
            for (auto& b : bindings) if (b.group == r.space && b.binding == r.index) return b.key;
        return "";
    };
    const char* names[] = { "bvh_nodes", "bvh_objects", "bvh_geometry", "bvh_materials" };
    std::string keys[4], signature;
    for (int i = 0; i < 4; i++) {
        keys[i] = keyOf(names[i]);
        if (keys[i].empty() || !resources.count(keys[i])) { error = std::string("ray tracing: ") + names[i] + " not bound"; return false; }
        signature += keys[i] + "@" + std::to_string(resources[keys[i]].generation) + ";";
    }
    if (!L.objectStride || !L.materialStride || !L.vertexWords) { error = "ray tracing: no layout"; return false; }
    std::string prefix = keys[0].substr(0, keys[0].find(':') + 1);
    rt = &rts[prefix];
    if (signature == rt->signature) return true;
    // the BVH data on the CPU
    std::vector<uint8_t> cpu[4];
    for (int i = 0; i < 4; i++) {
        Resource& r = resources[keys[i]];
        begin();
        auto d = bufferDesc(r.size);
        ComPtr<ID3D12Resource> rb;
        if (FAILED(device->CreateCommittedResource(&heapRead, D3D12_HEAP_FLAG_NONE, &d, D3D12_RESOURCE_STATE_COPY_DEST, nullptr, IID_PPV_ARGS(&rb)))) { error = "readback"; return false; }
        transition(r, D3D12_RESOURCE_STATE_COPY_SOURCE);
        cl->CopyBufferRegion(rb.Get(), 0, r.res.Get(), 0, r.size);
        flush();
        uint8_t* m;
        rb->Map(0, nullptr, (void**)&m);
        cpu[i].assign(m, m + r.size);
        rb->Unmap(0, nullptr);
    }
    auto& nodes = cpu[0]; auto& xf = cpu[1]; auto& geo = cpu[2]; auto& mat = cpu[3];
    auto u32 = [](const std::vector<uint8_t>& v, size_t off) { uint32_t x = 0; if (off + 4 <= v.size()) memcpy(&x, v.data() + off, 4); return x; };
    auto f32 = [](const std::vector<uint8_t>& v, size_t off) { float x = 0; if (off + 4 <= v.size()) memcpy(&x, v.data() + off, 4); return x; };
    auto rec = [&](uint32_t obj, uint32_t off) { return u32(xf, (size_t)obj * L.objectStride + off); };
    auto matOf = [&](uint32_t obj) { return (size_t)rec(obj, L.materialIndex) * L.materialStride; };
    // TLAS leaves of the scene BVH: object index (low 24 bits) + root of its BVH; an object may have several leaves
    // (clusters – subtrees of its BVH): all its triangles form one range = one BLAS
    // (with its world bounds from the TLAS – a BVH of a single leaf has no bounds of its own: the TLAS's is what the
    // kernel's traversal tests before the leaf's triangles)
    struct Obj { uint32_t index, root; std::array<float, 6> world; bool hasWorld; };
    std::vector<Obj> objs;
    struct Item { uint32_t n; std::array<float, 6> b; bool hasBounds; };
    auto boundsOf = [&](uint32_t n, bool right) {
        std::array<float, 6> b;
        for (int a = 0; a < 6; a++) b[a] = f32(nodes, n * 64ull + (right ? 24 : 0) + a * 4);
        return b;
    };
    std::vector<Item> stack = { { 0, {}, false } };
    while (!stack.empty()) {
        Item it = stack.back(); stack.pop_back();
        uint32_t n = it.n, infoY = u32(nodes, n * 64ull + 48), infoX = u32(nodes, n * 64ull + 52);
        if (infoX & 0xffff0000u) objs.push_back({ infoX & 0xffffffu, infoY, it.b, it.hasBounds });
        else { stack.push_back({ n + 1, boundsOf(n, false), true }); stack.push_back({ n + infoY, boundsOf(n, true), true }); }
    }
    uint32_t objectCount = (uint32_t)(xf.size() / L.objectStride);
    // wool (the material's fogVolume 4) and hair (the record's curve word): boxes
    auto isBoxes = [&](uint32_t obj) { return rec(obj, L.curve) != 0 || (int)u32(mat, matOf(obj) + L.fogVolume) == 4; };
    struct Range { uint32_t first = 0xffffffffu, end = 0, count = 0; std::vector<std::array<float, 8>> leaves; };   // leaf: bounds, offset, count
    std::map<uint32_t, Range> objRange;
    for (auto& o : objs) {
        Range& r = objRange[o.index];
        bool boxes = isBoxes(o.index);
        // (node, its bounds from the parent – the root's: the TLAS's in the object's space, below)
        std::vector<Item> st = { { o.root, {}, false } };
        while (!st.empty()) {
            Item it = st.back(); st.pop_back();
            size_t nb = it.n * 64ull;
            uint32_t infoY = u32(nodes, nb + 48), infoX = u32(nodes, nb + 52);
            if (infoX & 0xffff0000u) {
                uint32_t c = infoX & 0xffffu;
                r.first = std::min(r.first, infoY); r.end = std::max(r.end, infoY + c); r.count += c;
                if (boxes) {
                    std::array<float, 8> leaf;
                    for (int a = 0; a < 6; a++) leaf[a] = it.b[a];
                    if (!it.hasBounds && o.hasWorld) {
                        // a BVH of one leaf: the TLAS's world box in the object's space (its corners through the inverse)
                        float lo[3] = { 1e30f, 1e30f, 1e30f }, hi[3] = { -1e30f, -1e30f, -1e30f };
                        size_t inv = (size_t)o.index * L.objectStride + 64;
                        for (int k = 0; k < 8; k++) {
                            float p[3] = { o.world[(k & 1) ? 3 : 0], o.world[(k & 2) ? 4 : 1], o.world[(k & 4) ? 5 : 2] };
                            for (int a = 0; a < 3; a++) {
                                float v = f32(xf, inv + (12 + a) * 4);
                                for (int j = 0; j < 3; j++) v += f32(xf, inv + (j * 4 + a) * 4) * p[j];
                                lo[a] = std::min(lo[a], v); hi[a] = std::max(hi[a], v);
                            }
                        }
                        for (int a = 0; a < 3; a++) { leaf[a] = lo[a]; leaf[3 + a] = hi[a]; }
                    } else if (!it.hasBounds) {   // (the whole scene one object) its triangles' box, grown by its size
                        uint32_t io = rec(o.index, L.indexOffset), ao = rec(o.index, L.attributesOffset);
                        float lo[3] = { 1e30f, 1e30f, 1e30f }, hi[3] = { -1e30f, -1e30f, -1e30f };
                        for (uint32_t t = infoY; t < infoY + c; t++) for (int j = 0; j < 3; j++) {
                            size_t vb = ((size_t)ao + (size_t)u32(geo, ((size_t)io + t * 3ull + j) * 4) * L.vertexWords) * 4;
                            for (int a = 0; a < 3; a++) { float v = f32(geo, vb + a * 4); lo[a] = std::min(lo[a], v); hi[a] = std::max(hi[a], v); }
                        }
                        float pad = 0;
                        for (int a = 0; a < 3; a++) pad = std::max(pad, hi[a] - lo[a]);
                        for (int a = 0; a < 3; a++) { leaf[a] = lo[a] - pad; leaf[3 + a] = hi[a] + pad; }
                    }
                    memcpy(&leaf[6], &infoY, 4); memcpy(&leaf[7], &c, 4);
                    r.leaves.push_back(leaf);
                }
            } else {
                Item left = { it.n + 1, {}, true }, right = { it.n + infoY, {}, true };
                for (int a = 0; a < 6; a++) { left.b[a] = f32(nodes, nb + a * 4); right.b[a] = f32(nodes, nb + 24 + a * 4); }
                st.push_back(left); st.push_back(right);
            }
        }
    }
    // distinct BLAS: a triangle range of a geometry block (objects sharing a geometry share it); boxes per object
    std::map<std::array<uint32_t, 4>, uint32_t> rangeKey;
    struct Blas { uint32_t io, ao, first, count; int boxesOf = -1; };
    std::vector<Blas> blasList;
    std::map<uint32_t, uint32_t> blasOfObject;
    for (auto& [obj, r] : objRange) {
        if (r.count != r.end - r.first) { error = "ray tracing: triangles of object " + std::to_string(obj) + " not contiguous"; return false; }
        uint32_t io = rec(obj, L.indexOffset), ao = rec(obj, L.attributesOffset);
        if (!r.leaves.empty()) { blasOfObject[obj] = (uint32_t)blasList.size(); blasList.push_back({ io, ao, r.first, r.count, (int)obj }); continue; }
        std::array<uint32_t, 4> key = { io, ao, r.first, r.count };
        auto it = rangeKey.find(key);
        if (it == rangeKey.end()) { it = rangeKey.emplace(key, (uint32_t)blasList.size()).first; blasList.push_back({ io, ao, r.first, r.count }); }
        blasOfObject[obj] = it->second;
    }
    RtCache next;
    next.signature = signature;
    Resource& geoRes = resources[keys[2]];
    begin();
    transition(geoRes, D3D12_RESOURCE_STATE_NON_PIXEL_SHADER_RESOURCE);
    // t41: per object its first triangle, or where its boxes' leaves (offset, count) start – after the objects
    std::vector<uint32_t> table(std::max(objectCount, 1u), 0);
    std::vector<D3D12_RAYTRACING_GEOMETRY_DESC> geos;
    for (auto& b : blasList) {
        D3D12_RAYTRACING_GEOMETRY_DESC g = {};
        // (shadow rays add up partial occlusion per candidate: each exactly once)
        g.Flags = D3D12_RAYTRACING_GEOMETRY_FLAG_NO_DUPLICATE_ANYHIT_INVOCATION;
        if (b.boxesOf >= 0) {
            auto& leaves = objRange[(uint32_t)b.boxesOf].leaves;
            table[b.boxesOf] = (uint32_t)table.size();
            std::vector<float> boxes(leaves.size() * 6);
            for (size_t q = 0; q < leaves.size(); q++) {
                for (int a = 0; a < 6; a++) boxes[q * 6 + a] = leaves[q][a];
                uint32_t off, cnt;
                memcpy(&off, &leaves[q][6], 4); memcpy(&cnt, &leaves[q][7], 4);
                table.push_back(off); table.push_back(cnt);
            }
            auto d = bufferDesc(((uint64_t)boxes.size() * 4 + 255) & ~255ull);
            ComPtr<ID3D12Resource> ab;
            device->CreateCommittedResource(&heapDefault, D3D12_HEAP_FLAG_NONE, &d, D3D12_RESOURCE_STATE_COMMON, nullptr, IID_PPV_ARGS(&ab));
            auto up = staging((const uint8_t*)boxes.data(), boxes.size() * 4);
            cl->CopyBufferRegion(ab.Get(), 0, up.res, up.offset, boxes.size() * 4);
            D3D12_RESOURCE_BARRIER br = {};
            br.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION; br.Transition.pResource = ab.Get();
            br.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES; br.Transition.StateBefore = D3D12_RESOURCE_STATE_COPY_DEST;
            br.Transition.StateAfter = D3D12_RESOURCE_STATE_NON_PIXEL_SHADER_RESOURCE;
            cl->ResourceBarrier(1, &br);
            next.keep.push_back(ab);
            g.Type = D3D12_RAYTRACING_GEOMETRY_TYPE_PROCEDURAL_PRIMITIVE_AABBS;
            g.AABBs.AABBCount = leaves.size(); g.AABBs.AABBs = { ab->GetGPUVirtualAddress(), 24 };
            geos.push_back(g);
            continue;
        }
        // the vertices this range uses: the block's start up to the highest index
        uint32_t maxIndex = 0;
        for (uint64_t i = ((uint64_t)b.io + (uint64_t)b.first * 3) * 4, e = ((uint64_t)b.io + ((uint64_t)b.first + b.count) * 3) * 4; i < e; i += 4)
            maxIndex = std::max(maxIndex, u32(geo, i));
        g.Type = D3D12_RAYTRACING_GEOMETRY_TYPE_TRIANGLES;
        g.Triangles.IndexFormat = DXGI_FORMAT_R32_UINT; g.Triangles.IndexCount = b.count * 3;
        g.Triangles.IndexBuffer = geoRes.res->GetGPUVirtualAddress() + ((uint64_t)b.io + (uint64_t)b.first * 3) * 4;
        g.Triangles.VertexFormat = DXGI_FORMAT_R32G32B32_FLOAT; g.Triangles.VertexCount = maxIndex + 1;
        g.Triangles.VertexBuffer = { geoRes.res->GetGPUVirtualAddress() + (uint64_t)b.ao * 4, (UINT64)L.vertexWords * 4 };
        geos.push_back(g);
    }
    auto uavBuffer = [&](uint64_t size, D3D12_RESOURCE_STATES state) {
        auto d = bufferDesc((size + 255) & ~255ull, D3D12_RESOURCE_FLAG_ALLOW_UNORDERED_ACCESS);
        ComPtr<ID3D12Resource> b;
        device->CreateCommittedResource(&heapDefault, D3D12_HEAP_FLAG_NONE, &d, state, nullptr, IID_PPV_ARGS(&b));
        return b;
    };
    std::vector<D3D12_RAYTRACING_ACCELERATION_STRUCTURE_PREBUILD_INFO> pre(geos.size());
    uint64_t scratchMax = 0;
    for (size_t i = 0; i < geos.size(); i++) {
        D3D12_BUILD_RAYTRACING_ACCELERATION_STRUCTURE_INPUTS in = {};
        in.Type = D3D12_RAYTRACING_ACCELERATION_STRUCTURE_TYPE_BOTTOM_LEVEL; in.Flags = D3D12_RAYTRACING_ACCELERATION_STRUCTURE_BUILD_FLAG_PREFER_FAST_TRACE;
        in.NumDescs = 1; in.DescsLayout = D3D12_ELEMENTS_LAYOUT_ARRAY; in.pGeometryDescs = &geos[i];
        device->GetRaytracingAccelerationStructurePrebuildInfo(&in, &pre[i]);
        scratchMax = std::max(scratchMax, pre[i].ScratchDataSizeInBytes);
    }
    std::vector<D3D12_RAYTRACING_INSTANCE_DESC> inst;
    for (auto& [oi, slot] : blasOfObject) {
        if (rec(oi, L.visible) == 0) continue;   // invisible (also raster-only meshes: RINDR clears the word)
        if (blasList[slot].boxesOf < 0) table[oi] = blasList[slot].first;
        size_t mb = matOf(oi);
        // opaque: no per-triangle checks but the side – single-sided ones culled by the hardware for the first hit (DXR's
        // default winding matches the kernel's side test); not: alpha, transparency, media and RINDR's volume kinds
        // (fogVolume), objects hidden from shadow rays, boxes
        float side = f32(mat, mb + L.side);
        bool opaque = blasList[slot].boxesOf < 0 && (side == 0.0f || side == 1.0f) && (int)u32(mat, mb + L.transparent) == 0 &&
                      f32(mat, mb + L.alphaTest) <= 0.0f && (int)u32(mat, mb + L.fogVolume) == 0 && rec(oi, L.shadowVisible) != 0;
        D3D12_RAYTRACING_INSTANCE_DESC d = {};
        for (int i = 0; i < 3; i++) for (int j = 0; j < 4; j++) d.Transform[i][j] = f32(xf, (size_t)oi * L.objectStride + (j * 4 + i) * 4);
        d.InstanceID = oi; d.InstanceMask = 0xff;
        d.Flags = opaque ? D3D12_RAYTRACING_INSTANCE_FLAG_FORCE_OPAQUE | (side == 0.0f ? D3D12_RAYTRACING_INSTANCE_FLAG_TRIANGLE_CULL_DISABLE : D3D12_RAYTRACING_INSTANCE_FLAG_NONE)
                         : D3D12_RAYTRACING_INSTANCE_FLAG_FORCE_NON_OPAQUE | D3D12_RAYTRACING_INSTANCE_FLAG_TRIANGLE_CULL_DISABLE;
        d.AccelerationStructure = slot;
        inst.push_back(d);
    }
    D3D12_BUILD_RAYTRACING_ACCELERATION_STRUCTURE_INPUTS tin = {};
    tin.Type = D3D12_RAYTRACING_ACCELERATION_STRUCTURE_TYPE_TOP_LEVEL; tin.Flags = D3D12_RAYTRACING_ACCELERATION_STRUCTURE_BUILD_FLAG_PREFER_FAST_TRACE;
    tin.NumDescs = (UINT)inst.size(); tin.DescsLayout = D3D12_ELEMENTS_LAYOUT_ARRAY;
    D3D12_RAYTRACING_ACCELERATION_STRUCTURE_PREBUILD_INFO tpre;
    device->GetRaytracingAccelerationStructurePrebuildInfo(&tin, &tpre);
    scratchMax = std::max(scratchMax, tpre.ScratchDataSizeInBytes);
    auto scratch = uavBuffer(scratchMax, D3D12_RESOURCE_STATE_UNORDERED_ACCESS);
    next.keep.push_back(scratch);
    D3D12_RESOURCE_BARRIER uavB = {};
    uavB.Type = D3D12_RESOURCE_BARRIER_TYPE_UAV;
    std::vector<ComPtr<ID3D12Resource>> blas(geos.size());
    for (size_t i = 0; i < geos.size(); i++) {
        blas[i] = uavBuffer(pre[i].ResultDataMaxSizeInBytes, D3D12_RESOURCE_STATE_RAYTRACING_ACCELERATION_STRUCTURE);
        D3D12_BUILD_RAYTRACING_ACCELERATION_STRUCTURE_DESC bd = {};
        bd.Inputs.Type = D3D12_RAYTRACING_ACCELERATION_STRUCTURE_TYPE_BOTTOM_LEVEL; bd.Inputs.Flags = D3D12_RAYTRACING_ACCELERATION_STRUCTURE_BUILD_FLAG_PREFER_FAST_TRACE;
        bd.Inputs.NumDescs = 1; bd.Inputs.DescsLayout = D3D12_ELEMENTS_LAYOUT_ARRAY; bd.Inputs.pGeometryDescs = &geos[i];
        bd.DestAccelerationStructureData = blas[i]->GetGPUVirtualAddress(); bd.ScratchAccelerationStructureData = scratch->GetGPUVirtualAddress();
        cl->BuildRaytracingAccelerationStructure(&bd, 0, nullptr);
        uavB.UAV.pResource = scratch.Get();
        cl->ResourceBarrier(1, &uavB);
        next.keep.push_back(blas[i]);
        if (i % 256 == 255) { flush(); begin(); }
    }
    for (auto& d : inst) d.AccelerationStructure = blas[(uint32_t)d.AccelerationStructure]->GetGPUVirtualAddress();
    auto idesc = bufferDesc(std::max<size_t>(inst.size(), 1) * sizeof(D3D12_RAYTRACING_INSTANCE_DESC));
    ComPtr<ID3D12Resource> instBuf;
    device->CreateCommittedResource(&heapUpload, D3D12_HEAP_FLAG_NONE, &idesc, D3D12_RESOURCE_STATE_GENERIC_READ, nullptr, IID_PPV_ARGS(&instBuf));
    void* ip;
    instBuf->Map(0, nullptr, &ip);
    memcpy(ip, inst.data(), inst.size() * sizeof(D3D12_RAYTRACING_INSTANCE_DESC));
    instBuf->Unmap(0, nullptr);
    next.keep.push_back(instBuf);
    next.tlas = uavBuffer(tpre.ResultDataMaxSizeInBytes, D3D12_RESOURCE_STATE_RAYTRACING_ACCELERATION_STRUCTURE);
    D3D12_BUILD_RAYTRACING_ACCELERATION_STRUCTURE_DESC td = {};
    td.Inputs = tin; td.Inputs.InstanceDescs = instBuf->GetGPUVirtualAddress();
    td.DestAccelerationStructureData = next.tlas->GetGPUVirtualAddress(); td.ScratchAccelerationStructureData = scratch->GetGPUVirtualAddress();
    uavB.UAV.pResource = nullptr;
    cl->ResourceBarrier(1, &uavB);
    cl->BuildRaytracingAccelerationStructure(&td, 0, nullptr);
    cl->ResourceBarrier(1, &uavB);
    // the table (t41)
    std::vector<uint8_t> ft(((table.size() * 4) + 255) & ~255ull, 0);
    memcpy(ft.data(), table.data(), table.size() * 4);
    auto od = bufferDesc(ft.size());
    device->CreateCommittedResource(&heapDefault, D3D12_HEAP_FLAG_NONE, &od, D3D12_RESOURCE_STATE_COMMON, nullptr, IID_PPV_ARGS(&next.objects));
    auto up = staging(ft.data(), ft.size());
    cl->CopyBufferRegion(next.objects.Get(), 0, up.res, up.offset, ft.size());
    flush();
    *rt = std::move(next);
    return true;
}

bool Device::dispatch(int kernelId, const std::vector<Binding>& bindings, uint32_t x, uint32_t y, uint32_t z, std::string& error) {
    if (kernelId < 0 || kernelId >= (int)p->kernels.size()) { error = "unknown kernel"; return false; }
    Kernel& k = *p->kernels[kernelId];
    if (k.info.rt && !p->buildRt(k, bindings, error)) return false;
    if (p->viewNext + k.views.size() > Impl::VIEW_RING || p->samplerNext + k.samplers.size() > Impl::SAMPLER_RING) p->flush();
    p->begin();
    auto bindingOf = [&](const kernel::Register& r) -> const Binding* {
        for (auto& b : bindings) if (b.group == r.space && b.binding == r.index) return &b;
        return nullptr;
    };
    // states first (one barrier batch), then the descriptors
    std::map<Resource*, D3D12_RESOURCE_STATES> want;
    for (auto* r : k.views) {
        if (r->name == "rindr_tlas" || r->name == "rindr_rtObjects") continue;
        const Binding* b = bindingOf(*r);
        if (!b) { error = "binding missing for " + r->name + " (group " + std::to_string(r->space) + ", binding " + std::to_string(r->index) + ")"; return false; }
        Resource* res = p->find(b->key, error);
        if (!res) return false;
        D3D12_RESOURCE_STATES s = r->letter == 'u' ? D3D12_RESOURCE_STATE_UNORDERED_ACCESS
                                : r->letter == 'b' ? D3D12_RESOURCE_STATE_VERTEX_AND_CONSTANT_BUFFER : D3D12_RESOURCE_STATE_NON_PIXEL_SHADER_RESOURCE;
        auto it = want.find(res);
        if (it == want.end()) want[res] = s;
        else if (it->second != D3D12_RESOURCE_STATE_UNORDERED_ACCESS && s != D3D12_RESOURCE_STATE_UNORDERED_ACCESS) it->second |= s;
        else it->second = D3D12_RESOURCE_STATE_UNORDERED_ACCESS;
    }
    for (auto& [res, s] : want) p->transition(*res, s);
    D3D12_CPU_DESCRIPTOR_HANDLE viewBase = p->viewHeap->GetCPUDescriptorHandleForHeapStart();
    viewBase.ptr += (SIZE_T)p->viewNext * p->viewInc;
    D3D12_GPU_DESCRIPTOR_HANDLE viewGpu = p->viewHeap->GetGPUDescriptorHandleForHeapStart();
    viewGpu.ptr += (UINT64)p->viewNext * p->viewInc;
    for (size_t i = 0; i < k.views.size(); i++) {
        const kernel::Register& r = *k.views[i];
        D3D12_CPU_DESCRIPTOR_HANDLE h = viewBase;
        h.ptr += i * p->viewInc;
        if (r.name == "rindr_tlas") {
            D3D12_SHADER_RESOURCE_VIEW_DESC s = {};
            s.ViewDimension = D3D12_SRV_DIMENSION_RAYTRACING_ACCELERATION_STRUCTURE;
            s.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
            s.RaytracingAccelerationStructure.Location = p->rt->tlas->GetGPUVirtualAddress();
            p->device->CreateShaderResourceView(nullptr, &s, h);
            continue;
        }
        if (r.name == "rindr_rtObjects") {
            D3D12_SHADER_RESOURCE_VIEW_DESC s = {};
            s.Format = DXGI_FORMAT_R32_TYPELESS; s.ViewDimension = D3D12_SRV_DIMENSION_BUFFER;
            s.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
            s.Buffer.NumElements = (UINT)(p->rt->objects->GetDesc().Width / 4); s.Buffer.Flags = D3D12_BUFFER_SRV_FLAG_RAW;
            p->device->CreateShaderResourceView(p->rt->objects.Get(), &s, h);
            continue;
        }
        const Binding& b = *bindingOf(r);
        Resource& res = p->resources[b.key];
        if (!res.texture) {
            uint64_t size = b.size ? b.size : res.size - b.offset;
            if (r.letter == 'b') {
                D3D12_CONSTANT_BUFFER_VIEW_DESC c = { res.res->GetGPUVirtualAddress() + b.offset, (UINT)std::min<uint64_t>((size + 255) & ~255ull, 65536) };
                p->device->CreateConstantBufferView(&c, h);
            } else if (r.letter == 't') {
                D3D12_SHADER_RESOURCE_VIEW_DESC s = {};
                s.Format = DXGI_FORMAT_R32_TYPELESS; s.ViewDimension = D3D12_SRV_DIMENSION_BUFFER;
                s.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
                s.Buffer.FirstElement = b.offset / 4; s.Buffer.NumElements = (UINT)(size / 4); s.Buffer.Flags = D3D12_BUFFER_SRV_FLAG_RAW;
                p->device->CreateShaderResourceView(res.res.Get(), &s, h);
            } else {
                D3D12_UNORDERED_ACCESS_VIEW_DESC u = {};
                u.Format = DXGI_FORMAT_R32_TYPELESS; u.ViewDimension = D3D12_UAV_DIMENSION_BUFFER;
                u.Buffer.FirstElement = b.offset / 4; u.Buffer.NumElements = (UINT)(size / 4); u.Buffer.Flags = D3D12_BUFFER_UAV_FLAG_RAW;
                p->device->CreateUnorderedAccessView(res.res.Get(), nullptr, &u, h);
            }
            continue;
        }
        uint32_t mipCount = b.mipCount ? b.mipCount : res.tex.mips - b.baseMip;
        uint32_t layers = b.layerCount ? b.layerCount : (res.tex.is3d ? 1 : res.tex.depth - b.baseLayer);
        bool is3d = r.type.find("3D") != std::string::npos, isArray = r.type.find("2DArray") != std::string::npos;
        if (r.letter == 't') {
            D3D12_SHADER_RESOURCE_VIEW_DESC s = {};
            s.Format = res.fmt.dxgi; s.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
            if (is3d) { s.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE3D; s.Texture3D.MostDetailedMip = b.baseMip; s.Texture3D.MipLevels = mipCount; }
            else if (isArray) {
                s.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2DARRAY; s.Texture2DArray.MostDetailedMip = b.baseMip; s.Texture2DArray.MipLevels = mipCount;
                s.Texture2DArray.FirstArraySlice = b.baseLayer; s.Texture2DArray.ArraySize = layers;
            } else if (res.tex.depth > 1) {   // one layer of an array as a 2D view
                s.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2DARRAY; s.Texture2DArray.MostDetailedMip = b.baseMip; s.Texture2DArray.MipLevels = mipCount;
                s.Texture2DArray.FirstArraySlice = b.baseLayer; s.Texture2DArray.ArraySize = 1;
            } else { s.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D; s.Texture2D.MostDetailedMip = b.baseMip; s.Texture2D.MipLevels = mipCount; }
            p->device->CreateShaderResourceView(res.res.Get(), &s, h);
        } else {
            D3D12_UNORDERED_ACCESS_VIEW_DESC u = {};
            u.Format = res.fmt.dxgi;
            if (is3d) { u.ViewDimension = D3D12_UAV_DIMENSION_TEXTURE3D; u.Texture3D.MipSlice = b.baseMip; u.Texture3D.WSize = (UINT)-1; }
            else if (isArray || res.tex.depth > 1) {
                u.ViewDimension = D3D12_UAV_DIMENSION_TEXTURE2DARRAY; u.Texture2DArray.MipSlice = b.baseMip;
                u.Texture2DArray.FirstArraySlice = b.baseLayer; u.Texture2DArray.ArraySize = isArray ? layers : 1;
            } else { u.ViewDimension = D3D12_UAV_DIMENSION_TEXTURE2D; u.Texture2D.MipSlice = b.baseMip; }
            p->device->CreateUnorderedAccessView(res.res.Get(), nullptr, &u, h);
        }
    }
    D3D12_GPU_DESCRIPTOR_HANDLE samplerGpu = {};
    if (!k.samplers.empty()) {
        D3D12_CPU_DESCRIPTOR_HANDLE base = p->samplerHeap->GetCPUDescriptorHandleForHeapStart();
        base.ptr += (SIZE_T)p->samplerNext * p->samplerInc;
        samplerGpu = p->samplerHeap->GetGPUDescriptorHandleForHeapStart();
        samplerGpu.ptr += (UINT64)p->samplerNext * p->samplerInc;
        for (size_t i = 0; i < k.samplers.size(); i++) {
            const kernel::Register& r = *k.samplers[i];
            const Binding* b = bindingOf(r);
            if (!b) { error = "sampler binding missing for " + r.name; return false; }
            D3D12_SAMPLER_DESC s = {};
            int fl = (b->minFilter == "linear" ? 0x10 : 0) | (b->magFilter == "linear" ? 0x4 : 0) | (b->mipFilter == "linear" ? 0x1 : 0);
            bool cmp = !b->compare.empty() && b->compare != "none";
            if (b->anisotropy > 1) s.Filter = cmp ? D3D12_FILTER_COMPARISON_ANISOTROPIC : D3D12_FILTER_ANISOTROPIC;
            else s.Filter = (D3D12_FILTER)(fl | (cmp ? 0x80 : 0));
            s.AddressU = addressOf(b->addressU); s.AddressV = addressOf(b->addressV); s.AddressW = addressOf(b->addressW);
            s.MaxAnisotropy = std::max(1u, b->anisotropy); s.MinLOD = b->lodMin; s.MaxLOD = b->lodMax;
            s.ComparisonFunc = D3D12_COMPARISON_FUNC_LESS_EQUAL;
            D3D12_CPU_DESCRIPTOR_HANDLE h = base;
            h.ptr += i * p->samplerInc;
            p->device->CreateSampler(&s, h);
        }
    }
    p->viewNext += (UINT)k.views.size();
    p->samplerNext += (UINT)k.samplers.size();
    ID3D12DescriptorHeap* heaps[2] = { p->viewHeap.Get(), p->samplerHeap.Get() };
    p->cl->SetDescriptorHeaps(2, heaps);
    p->cl->SetComputeRootSignature(k.root.Get());
    p->cl->SetPipelineState(k.pso.Get());
    p->cl->SetComputeRootDescriptorTable(k.idxViews, viewGpu);
    if (k.idxSamplers >= 0) p->cl->SetComputeRootDescriptorTable(k.idxSamplers, samplerGpu);
    if (k.idxConstants >= 0) { uint32_t c[4] = { x, y, z, 0 }; p->cl->SetComputeRoot32BitConstants(k.idxConstants, 4, c, 0); }
    p->cl->EndQuery(p->queries.Get(), D3D12_QUERY_TYPE_TIMESTAMP, p->queryNext++);
    p->cl->Dispatch(x, y, z);
    p->cl->EndQuery(p->queries.Get(), D3D12_QUERY_TYPE_TIMESTAMP, p->queryNext++);
    D3D12_RESOURCE_BARRIER uav = {};
    uav.Type = D3D12_RESOURCE_BARRIER_TYPE_UAV;
    p->cl->ResourceBarrier(1, &uav);
    for (auto& [res, s] : want) if (s == D3D12_RESOURCE_STATE_UNORDERED_ACCESS) res->generation++;
    p->pendingDispatches++;
    p->maybeFlush();
    return true;
}

bool Device::readBuffer(const std::string& key, uint64_t offset, uint64_t size, std::vector<uint8_t>& out, std::string& error) {
    Resource* r = p->find(key, error);
    if (!r) return false;
    if (r->texture || offset + size > r->size) { error = "read outside of " + key; return false; }
    p->begin();
    auto d = bufferDesc(std::max<uint64_t>(size, 4));
    ComPtr<ID3D12Resource> rb;
    if (FAILED(p->device->CreateCommittedResource(&p->heapRead, D3D12_HEAP_FLAG_NONE, &d, D3D12_RESOURCE_STATE_COPY_DEST, nullptr, IID_PPV_ARGS(&rb)))) { error = "readback"; return false; }
    p->transition(*r, D3D12_RESOURCE_STATE_COPY_SOURCE);
    p->cl->CopyBufferRegion(rb.Get(), 0, r->res.Get(), offset, size);
    p->flush();
    uint8_t* m;
    rb->Map(0, nullptr, (void**)&m);
    out.assign(m, m + size);
    rb->Unmap(0, nullptr);
    return true;
}

bool Device::readTexture(const std::string& key, uint32_t mip, uint32_t x, uint32_t y, uint32_t z, uint32_t w, uint32_t h, uint32_t d,
                         std::vector<uint8_t>& out, std::string& error) {
    Resource* r = p->find(key, error);
    if (!r) return false;
    if (!r->texture) { error = key + " is no texture"; return false; }
    uint64_t row = (uint64_t)w * r->fmt.bpp, pitch = (row + 255) & ~255ull;
    uint32_t copies = r->tex.is3d ? 1 : d, depth = r->tex.is3d ? d : 1;
    auto desc = bufferDesc(pitch * h * depth * copies);
    ComPtr<ID3D12Resource> rb;
    if (FAILED(p->device->CreateCommittedResource(&p->heapRead, D3D12_HEAP_FLAG_NONE, &desc, D3D12_RESOURCE_STATE_COPY_DEST, nullptr, IID_PPV_ARGS(&rb)))) { error = "readback"; return false; }
    p->begin();
    p->transition(*r, D3D12_RESOURCE_STATE_COPY_SOURCE);
    for (uint32_t c = 0; c < copies; c++) {
        D3D12_TEXTURE_COPY_LOCATION sl = { r->res.Get(), D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX };
        sl.SubresourceIndex = mip + (r->tex.is3d ? 0 : (z + c) * r->tex.mips);
        D3D12_TEXTURE_COPY_LOCATION dl = { rb.Get(), D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT };
        dl.PlacedFootprint.Offset = pitch * h * depth * c;
        dl.PlacedFootprint.Footprint = { r->fmt.dxgi, w, h, depth, (UINT)pitch };
        D3D12_BOX box = { x, y, r->tex.is3d ? z : 0, x + w, y + h, (r->tex.is3d ? z : 0) + depth };
        p->cl->CopyTextureRegion(&dl, 0, 0, 0, &sl, &box);
    }
    p->flush();
    uint8_t* m;
    rb->Map(0, nullptr, (void**)&m);
    out.resize(row * h * d);
    for (uint64_t s = 0; s < (uint64_t)h * d; s++) memcpy(out.data() + s * row, m + s * pitch, (size_t)row);
    rb->Unmap(0, nullptr);
    return true;
}

void Device::sync() { p->flush(); }

void Device::reset(const std::string& prefix) {
    p->flush();
    for (auto it = p->resources.begin(); it != p->resources.end();)
        it = it->first.compare(0, prefix.size(), prefix) == 0 ? p->resources.erase(it) : std::next(it);
    p->rts.erase(prefix);
    p->rt = nullptr;
}

double Device::takeGpuMs(uint32_t& dispatches) {
    double ms = p->gpuMs;
    dispatches = p->gpuDispatches;
    p->gpuMs = 0;
    p->gpuDispatches = 0;
    return ms;
}

}  // namespace gpu
