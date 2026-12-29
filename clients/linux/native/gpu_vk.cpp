// gpu_vk.cpp – the accelerator's GPU side (interface: clients/windows/native/gpu.h) on Vulkan 1.3: resources by key,
// kernels (SPIR-V from kernel.cpp) and their dispatches, acceleration structures for ray queries (VK_KHR_ray_query).
// Differences to the D3D12 side (gpu.cpp): images stay in VK_IMAGE_LAYOUT_GENERAL (no states to track), one global memory
// barrier when a command touches what an earlier one in the list wrote; a descriptor set per WGSL group, the binding =
// @binding (unique within a group – no register shifts). The Vulkan loader is opened at run time (no library to link).
#define VK_NO_PROTOTYPES
#include <vulkan/vulkan.h>
#include <dlfcn.h>
#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <mutex>
#include <set>
#include "../../windows/native/gpu.h"
#include "../../windows/native/rt-scene.h"

namespace gpu {

// --- the entry points used ---
#define INSTANCE_FUNCTIONS(X) \
    X(DestroyInstance) X(EnumeratePhysicalDevices) X(GetPhysicalDeviceProperties2) X(GetPhysicalDeviceFeatures2) \
    X(GetPhysicalDeviceMemoryProperties) X(GetPhysicalDeviceQueueFamilyProperties) X(GetPhysicalDeviceFormatProperties) \
    X(EnumerateDeviceExtensionProperties) X(CreateDevice) X(GetDeviceProcAddr)
#define DEVICE_FUNCTIONS(X) \
    X(DestroyDevice) X(DeviceWaitIdle) X(GetDeviceQueue) X(QueueSubmit2) X(CreateSemaphore) X(DestroySemaphore) X(WaitSemaphores) \
    X(CreateCommandPool) X(DestroyCommandPool) X(ResetCommandPool) X(AllocateCommandBuffers) X(BeginCommandBuffer) X(EndCommandBuffer) \
    X(CreateBuffer) X(DestroyBuffer) X(GetBufferMemoryRequirements) X(BindBufferMemory) X(GetBufferDeviceAddress) \
    X(CreateImage) X(DestroyImage) X(GetImageMemoryRequirements) X(BindImageMemory) X(CreateImageView) X(DestroyImageView) \
    X(AllocateMemory) X(FreeMemory) X(MapMemory) X(CreateSampler) X(DestroySampler) X(CreateShaderModule) X(DestroyShaderModule) \
    X(CreateDescriptorSetLayout) X(DestroyDescriptorSetLayout) X(CreatePipelineLayout) X(DestroyPipelineLayout) \
    X(CreateComputePipelines) X(DestroyPipeline) X(CreateDescriptorPool) X(DestroyDescriptorPool) X(ResetDescriptorPool) \
    X(AllocateDescriptorSets) X(UpdateDescriptorSets) X(CreateQueryPool) X(DestroyQueryPool) X(ResetQueryPool) X(GetQueryPoolResults) \
    X(CmdPipelineBarrier2) X(CmdCopyBuffer) X(CmdCopyBufferToImage) X(CmdCopyImageToBuffer) X(CmdCopyImage) X(CmdBindPipeline) \
    X(CmdBindDescriptorSets) X(CmdDispatch) X(CmdWriteTimestamp2)
#define RT_FUNCTIONS(X) \
    X(CreateAccelerationStructureKHR) X(DestroyAccelerationStructureKHR) X(GetAccelerationStructureBuildSizesKHR) \
    X(CmdBuildAccelerationStructuresKHR) X(GetAccelerationStructureDeviceAddressKHR)

static PFN_vkGetInstanceProcAddr vkGetInstanceProcAddr;
#define DECLARE(name) static PFN_vk##name vk##name;
INSTANCE_FUNCTIONS(DECLARE)
DEVICE_FUNCTIONS(DECLARE)
RT_FUNCTIONS(DECLARE)
#undef DECLARE

struct Format { VkFormat vk; uint32_t bpp; bool storage; };
static bool formatOf(const std::string& f, Format& out) {
    static const std::map<std::string, Format> m = {
        { "rgba32float", { VK_FORMAT_R32G32B32A32_SFLOAT, 16, true } }, { "rgba32uint", { VK_FORMAT_R32G32B32A32_UINT, 16, true } },
        { "rgba32sint", { VK_FORMAT_R32G32B32A32_SINT, 16, true } }, { "rgba16float", { VK_FORMAT_R16G16B16A16_SFLOAT, 8, true } },
        { "rgba16uint", { VK_FORMAT_R16G16B16A16_UINT, 8, true } }, { "rg32float", { VK_FORMAT_R32G32_SFLOAT, 8, true } },
        { "rg32uint", { VK_FORMAT_R32G32_UINT, 8, true } }, { "rgba8unorm", { VK_FORMAT_R8G8B8A8_UNORM, 4, true } },
        { "rgba8unorm-srgb", { VK_FORMAT_R8G8B8A8_SRGB, 4, false } }, { "bgra8unorm", { VK_FORMAT_B8G8R8A8_UNORM, 4, false } },
        { "rgba8uint", { VK_FORMAT_R8G8B8A8_UINT, 4, true } }, { "r32uint", { VK_FORMAT_R32_UINT, 4, true } },
        { "r32sint", { VK_FORMAT_R32_SINT, 4, true } }, { "r32float", { VK_FORMAT_R32_SFLOAT, 4, true } },
        { "rg16float", { VK_FORMAT_R16G16_SFLOAT, 4, true } }, { "r16float", { VK_FORMAT_R16_SFLOAT, 2, true } },
        { "r8unorm", { VK_FORMAT_R8_UNORM, 1, true } }, { "rg8unorm", { VK_FORMAT_R8G8_UNORM, 2, true } },
        { "rgb10a2unorm", { VK_FORMAT_A2B10G10R10_UNORM_PACK32, 4, true } }, { "rg11b10ufloat", { VK_FORMAT_B10G11R11_UFLOAT_PACK32, 4, true } },
    };
    auto it = m.find(f);
    if (it == m.end()) return false;
    out = it->second;
    return true;
}

static VkSamplerAddressMode addressOf(const std::string& a) {
    if (a == "repeat") return VK_SAMPLER_ADDRESS_MODE_REPEAT;
    if (a == "mirror-repeat") return VK_SAMPLER_ADDRESS_MODE_MIRRORED_REPEAT;
    return VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE;
}

static uint64_t alignUp(uint64_t v, uint64_t a) { return (v + a - 1) / a * a; }

struct Buffer {
    VkBuffer buffer = VK_NULL_HANDLE;
    VkDeviceMemory memory = VK_NULL_HANDLE;
    uint64_t size = 0;
    uint8_t* cpu = nullptr;
    VkDeviceAddress address = 0;
};

struct Resource {
    bool texture = false;
    TextureDesc tex;
    Format fmt = {};
    Buffer buf;                   // buffers (size rounded up to 256)
    VkImage image = VK_NULL_HANDLE;
    VkDeviceMemory memory = VK_NULL_HANDLE;
    std::map<std::string, VkImageView> views;
    uint64_t generation = 0;      // bumped by every write / copy into it (ray tracing structures follow the BVH)
};

struct Kernel {
    kernel::Compiled info;
    VkDevice device = VK_NULL_HANDLE;
    std::vector<VkDescriptorSetLayout> sets;
    VkPipelineLayout layout = VK_NULL_HANDLE;
    VkPipeline pipeline = VK_NULL_HANDLE;
    int immediateSet = -1;        // Tint's immediate data (b0 space1): the dispatch size, a small uniform buffer
    ~Kernel() {
        if (pipeline) vkDestroyPipeline(device, pipeline, nullptr);
        if (layout) vkDestroyPipelineLayout(device, layout, nullptr);
        for (auto s : sets) vkDestroyDescriptorSetLayout(device, s, nullptr);
    }
};

struct RtCache {
    std::string signature;        // the BVH buffers' keys and generations
    VkAccelerationStructureKHR tlas = VK_NULL_HANDLE;
    std::vector<VkAccelerationStructureKHR> blas;
    Buffer objects;               // t41
    std::vector<Buffer> keep;     // the structures' memory
};

static VkDescriptorType descriptorOf(const kernel::Register& r) {
    if (r.letter == 's') return VK_DESCRIPTOR_TYPE_SAMPLER;
    if (r.letter == 'b') return VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER;
    if (r.type.find("RaytracingAccelerationStructure") != std::string::npos) return VK_DESCRIPTOR_TYPE_ACCELERATION_STRUCTURE_KHR;
    const bool buffer = r.type.find("Buffer") != std::string::npos;
    if (r.letter == 't') return buffer ? VK_DESCRIPTOR_TYPE_STORAGE_BUFFER : VK_DESCRIPTOR_TYPE_SAMPLED_IMAGE;
    return buffer ? VK_DESCRIPTOR_TYPE_STORAGE_BUFFER : VK_DESCRIPTOR_TYPE_STORAGE_IMAGE;
}

struct Device::Impl {
    void* library = nullptr;
    VkInstance instance = VK_NULL_HANDLE;
    VkPhysicalDevice physical = VK_NULL_HANDLE;
    VkDevice device = VK_NULL_HANDLE;
    VkQueue queue = VK_NULL_HANDLE;
    uint32_t family = 0;
    VkPhysicalDeviceMemoryProperties memory = {};
    uint64_t scratchAlign = 256;
    double nsPerTick = 1;
    bool lost = false;            // the GPU gave up (reset, out of memory at a submit): every command fails from then on

    // command lists go out without waiting (the GPU works while the next one is recorded) – waiting only for reads and
    // sync. Small uploads from the list's arena, large ones in memory of their own; what is released meanwhile lives until
    // the list that may still use it is done
    struct Frame {
        VkCommandPool pool = VK_NULL_HANDLE;
        VkCommandBuffer cmd = VK_NULL_HANDLE;
        VkDescriptorPool descriptors = VK_NULL_HANDLE;
        uint64_t value = 0;       // the timeline value it signals
        Buffer arena;
        uint64_t arenaUsed = 0;
        std::vector<Buffer> buffers;
        std::vector<Resource> resources;
        std::vector<RtCache> rts;
    };
    static constexpr uint64_t ARENA = 64ull << 20;
    static constexpr int FRAMES = 3;
    static constexpr uint32_t DISPATCHES = 8;   // per list
    Frame frames[FRAMES];
    int cur = 0;
    VkCommandBuffer cl = VK_NULL_HANDLE;
    VkSemaphore timeline = VK_NULL_HANDLE;
    uint64_t submitted = 0;
    bool recording = false;
    uint64_t pendingUploadBytes = 0;
    uint32_t pendingDispatches = 0;
    std::map<const void*, bool> touched;   // since the last barrier: resource → written
    std::map<std::string, Resource> resources;
    std::vector<std::shared_ptr<Kernel>> kernels;
    std::map<std::string, VkSampler> samplers;
    // timestamps
    VkQueryPool queries = VK_NULL_HANDLE;
    static constexpr uint32_t QUERY_COUNT = 4096;
    uint32_t queryNext = 0;
    double gpuMs = 0;
    uint32_t gpuDispatches = 0;
    // ray tracing structures per page (key prefix "c<n>:" – several pages may use the accelerator)
    std::map<std::string, RtCache> rts;
    RtCache* rt = nullptr;        // the one of the dispatch being recorded

    struct Slice { VkBuffer buffer = VK_NULL_HANDLE; uint64_t offset = 0; uint8_t* cpu = nullptr; };

    bool check(VkResult r, const char* what) {
        if (r == VK_SUCCESS) return true;
        if (!lost) fprintf(stderr, "Vulkan: %s failed (%d)\n", what, (int)r);
        lost = true;
        return false;
    }

    int memoryType(uint32_t bits, VkMemoryPropertyFlags want) const {
        for (uint32_t i = 0; i < memory.memoryTypeCount; i++)
            if ((bits & (1u << i)) && (memory.memoryTypes[i].propertyFlags & want) == want) return (int)i;
        return -1;
    }

    enum class Kind { Gpu, Upload, Read };
    bool makeBuffer(uint64_t size, VkBufferUsageFlags usage, Kind kind, Buffer& out) {
        VkBufferCreateInfo ci = { VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO };
        ci.size = std::max<uint64_t>(size, 4); ci.usage = usage;
        out = {};
        out.size = ci.size;
        if (vkCreateBuffer(device, &ci, nullptr, &out.buffer) != VK_SUCCESS) return false;
        VkMemoryRequirements req;
        vkGetBufferMemoryRequirements(device, out.buffer, &req);
        // read-backs from cached memory (uncached reads are ~20× slower), uploads into plain host memory
        int type = kind == Kind::Gpu ? memoryType(req.memoryTypeBits, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT)
                 : kind == Kind::Read ? memoryType(req.memoryTypeBits, VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT | VK_MEMORY_PROPERTY_HOST_CACHED_BIT) : -1;
        if (type < 0 && kind != Kind::Gpu) type = memoryType(req.memoryTypeBits, VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT);
        VkMemoryAllocateFlagsInfo flags = { VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_FLAGS_INFO };
        flags.flags = VK_MEMORY_ALLOCATE_DEVICE_ADDRESS_BIT;
        VkMemoryAllocateInfo ai = { VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO };
        ai.pNext = usage & VK_BUFFER_USAGE_SHADER_DEVICE_ADDRESS_BIT ? &flags : nullptr;
        ai.allocationSize = req.size; ai.memoryTypeIndex = (uint32_t)std::max(type, 0);
        if (type < 0 || vkAllocateMemory(device, &ai, nullptr, &out.memory) != VK_SUCCESS || vkBindBufferMemory(device, out.buffer, out.memory, 0) != VK_SUCCESS) {
            destroy(out);
            return false;
        }
        if (kind != Kind::Gpu && vkMapMemory(device, out.memory, 0, VK_WHOLE_SIZE, 0, (void**)&out.cpu) != VK_SUCCESS) { destroy(out); return false; }
        if (usage & VK_BUFFER_USAGE_SHADER_DEVICE_ADDRESS_BIT) {
            VkBufferDeviceAddressInfo da = { VK_STRUCTURE_TYPE_BUFFER_DEVICE_ADDRESS_INFO };
            da.buffer = out.buffer;
            out.address = vkGetBufferDeviceAddress(device, &da);
        }
        return true;
    }
    void destroy(Buffer& b) {
        if (b.buffer) vkDestroyBuffer(device, b.buffer, nullptr);
        if (b.memory) vkFreeMemory(device, b.memory, nullptr);   // (unmaps)
        b = {};
    }
    void destroy(Resource& r) {
        for (auto& [k, v] : r.views) vkDestroyImageView(device, v, nullptr);
        if (r.image) vkDestroyImage(device, r.image, nullptr);
        if (r.memory) vkFreeMemory(device, r.memory, nullptr);
        destroy(r.buf);
        r = {};
    }
    void destroy(RtCache& r) {
        if (r.tlas) vkDestroyAccelerationStructureKHR(device, r.tlas, nullptr);
        for (auto b : r.blas) vkDestroyAccelerationStructureKHR(device, b, nullptr);
        for (auto& b : r.keep) destroy(b);
        destroy(r.objects);
        r = {};
    }
    void clean(Frame& f) {
        for (auto& b : f.buffers) destroy(b);
        for (auto& r : f.resources) destroy(r);
        for (auto& r : f.rts) destroy(r);
        f.buffers.clear(); f.resources.clear(); f.rts.clear();
    }

    void wait(uint64_t value) {
        if (!value || lost) return;
        VkSemaphoreWaitInfo wi = { VK_STRUCTURE_TYPE_SEMAPHORE_WAIT_INFO };
        wi.semaphoreCount = 1; wi.pSemaphores = &timeline; wi.pValues = &value;
        check(vkWaitSemaphores(device, &wi, 60ull * 1000000000ull), "waiting for the GPU");
    }

    bool begin() {
        if (lost) return false;
        if (recording) return true;
        Frame& f = frames[cur];
        wait(f.value);
        if (lost) return false;
        clean(f);
        f.arenaUsed = 0;
        vkResetCommandPool(device, f.pool, 0);
        vkResetDescriptorPool(device, f.descriptors, 0);
        VkCommandBufferBeginInfo bi = { VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO };
        bi.flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT;
        if (!check(vkBeginCommandBuffer(f.cmd, &bi), "a command list")) return false;
        cl = f.cmd;
        recording = true;
        touched.clear();
        barrier();   // (what the lists before wrote)
        return true;
    }

    // everything written so far visible to everything after it
    void barrier() {
        VkMemoryBarrier2 b = { VK_STRUCTURE_TYPE_MEMORY_BARRIER_2 };
        b.srcStageMask = b.dstStageMask = VK_PIPELINE_STAGE_2_ALL_COMMANDS_BIT;
        b.srcAccessMask = VK_ACCESS_2_MEMORY_WRITE_BIT;
        b.dstAccessMask = VK_ACCESS_2_MEMORY_READ_BIT | VK_ACCESS_2_MEMORY_WRITE_BIT;
        VkDependencyInfo d = { VK_STRUCTURE_TYPE_DEPENDENCY_INFO };
        d.memoryBarrierCount = 1; d.pMemoryBarriers = &b;
        vkCmdPipelineBarrier2(cl, &d);
        touched.clear();
    }
    // the next command reads / writes these: a barrier first if it must not overlap with what is recorded
    void use(const std::map<const void*, bool>& list) {
        for (auto& [r, write] : list) {
            auto it = touched.find(r);
            if (it != touched.end() && (write || it->second)) { barrier(); break; }
        }
        for (auto& [r, write] : list) touched[r] = touched.count(r) ? touched[r] || write : write;
    }

    // what was recorded goes to the GPU (no waiting)
    void submit() {
        if (!recording) return;
        recording = false;
        Frame& f = frames[cur];
        // (the host reads what the list wrote into mapped memory)
        VkMemoryBarrier2 b = { VK_STRUCTURE_TYPE_MEMORY_BARRIER_2 };
        b.srcStageMask = VK_PIPELINE_STAGE_2_ALL_COMMANDS_BIT; b.srcAccessMask = VK_ACCESS_2_MEMORY_WRITE_BIT;
        b.dstStageMask = VK_PIPELINE_STAGE_2_HOST_BIT; b.dstAccessMask = VK_ACCESS_2_HOST_READ_BIT;
        VkDependencyInfo d = { VK_STRUCTURE_TYPE_DEPENDENCY_INFO };
        d.memoryBarrierCount = 1; d.pMemoryBarriers = &b;
        vkCmdPipelineBarrier2(cl, &d);
        vkEndCommandBuffer(f.cmd);
        VkCommandBufferSubmitInfo ci = { VK_STRUCTURE_TYPE_COMMAND_BUFFER_SUBMIT_INFO };
        ci.commandBuffer = f.cmd;
        VkSemaphoreSubmitInfo si = { VK_STRUCTURE_TYPE_SEMAPHORE_SUBMIT_INFO };
        si.semaphore = timeline; si.value = submitted + 1; si.stageMask = VK_PIPELINE_STAGE_2_ALL_COMMANDS_BIT;
        VkSubmitInfo2 s = { VK_STRUCTURE_TYPE_SUBMIT_INFO_2 };
        s.commandBufferInfoCount = 1; s.pCommandBufferInfos = &ci; s.signalSemaphoreInfoCount = 1; s.pSignalSemaphoreInfos = &si;
        if (check(vkQueueSubmit2(queue, 1, &s, VK_NULL_HANDLE), "a submit")) f.value = ++submitted;
        cur = (cur + 1) % FRAMES;
        pendingUploadBytes = 0;
        pendingDispatches = 0;
    }

    // submitted and done on the GPU: staging freed, timestamps read
    void flush() {
        submit();
        wait(submitted);
        if (lost) return;
        for (auto& f : frames) clean(f);
        if (queryNext) {
            std::vector<uint64_t> t(queryNext);
            if (vkGetQueryPoolResults(device, queries, 0, queryNext, t.size() * 8, t.data(), 8, VK_QUERY_RESULT_64_BIT | VK_QUERY_RESULT_WAIT_BIT) == VK_SUCCESS)
                for (uint32_t i = 0; i + 1 < queryNext; i += 2) gpuMs += (double)(t[i + 1] - t[i]) * nsPerTick / 1e6;
            gpuDispatches += queryNext / 2;
            vkResetQueryPool(device, queries, 0, queryNext);
            queryNext = 0;
        }
    }

    // large uploads or many dispatches: let the GPU catch up (memory, descriptors)
    void maybeFlush() {
        if (queryNext + 2 > QUERY_COUNT) flush();
        else if (pendingUploadBytes > (256ull << 20) || pendingDispatches >= DISPATCHES) submit();
    }

    // upload memory for this list (call before recording the command: a full arena submits and starts a new list)
    Slice staging(const uint8_t* data, uint64_t size) {
        Slice out;
        if (size <= ARENA / 4) {
            if (frames[cur].arenaUsed + size > ARENA) { submit(); if (!begin()) return out; }
            Frame& f = frames[cur];
            if (!f.arena.buffer && !makeBuffer(ARENA, VK_BUFFER_USAGE_TRANSFER_SRC_BIT | VK_BUFFER_USAGE_UNIFORM_BUFFER_BIT, Kind::Upload, f.arena)) return out;
            out = { f.arena.buffer, f.arenaUsed, f.arena.cpu + f.arenaUsed };
            f.arenaUsed = alignUp(f.arenaUsed + size, 512);
        } else {
            Buffer b;
            if (!makeBuffer(size, VK_BUFFER_USAGE_TRANSFER_SRC_BIT, Kind::Upload, b)) return out;
            out = { b.buffer, 0, b.cpu };
            frames[cur].buffers.push_back(b);
        }
        if (data) memcpy(out.cpu, data, (size_t)size);
        pendingUploadBytes += size;
        return out;
    }

    Resource* find(const std::string& key, std::string& error) {
        if (lost) { error = "the GPU stopped answering"; return nullptr; }
        auto it = resources.find(key);
        if (it == resources.end()) { error = "unknown resource " + key; return nullptr; }
        return &it->second;
    }

    void copyBuffers(VkBuffer src, uint64_t so, VkBuffer dst, uint64_t dO, uint64_t size) {
        VkBufferCopy c = { so, dO, size };
        vkCmdCopyBuffer(cl, src, dst, 1, &c);
    }

    VkImageView viewOf(Resource& r, const Binding& b, const std::string& type, bool storage) {
        const uint32_t mips = storage ? 1 : b.mipCount ? b.mipCount : r.tex.mips - b.baseMip;
        const bool is3d = type.find("3D") != std::string::npos, isArray = type.find("2DArray") != std::string::npos;
        const uint32_t layers = is3d || !isArray ? 1 : b.layerCount ? b.layerCount : r.tex.depth - b.baseLayer;
        const uint32_t base = is3d ? 0 : b.baseLayer;
        const std::string key = std::string(is3d ? "3" : isArray ? "a" : "2") + std::to_string(b.baseMip) + "," + std::to_string(mips) + "," + std::to_string(base) + "," + std::to_string(layers);
        auto it = r.views.find(key);
        if (it != r.views.end()) return it->second;
        VkImageViewCreateInfo ci = { VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO };
        ci.image = r.image; ci.format = r.fmt.vk;
        ci.viewType = is3d ? VK_IMAGE_VIEW_TYPE_3D : isArray ? VK_IMAGE_VIEW_TYPE_2D_ARRAY : VK_IMAGE_VIEW_TYPE_2D;
        ci.subresourceRange = { VK_IMAGE_ASPECT_COLOR_BIT, b.baseMip, mips, base, layers };
        VkImageView v = VK_NULL_HANDLE;
        if (vkCreateImageView(device, &ci, nullptr, &v) != VK_SUCCESS) return VK_NULL_HANDLE;
        return r.views[key] = v;
    }

    VkSampler samplerOf(const Binding& b) {
        const bool cmp = !b.compare.empty() && b.compare != "none";
        const std::string key = b.minFilter + "|" + b.magFilter + "|" + b.mipFilter + "|" + b.addressU + "|" + b.addressV + "|" + b.addressW + "|" +
                                (cmp ? "c" : "") + std::to_string(b.anisotropy) + "|" + std::to_string(b.lodMin) + "|" + std::to_string(b.lodMax);
        auto it = samplers.find(key);
        if (it != samplers.end()) return it->second;
        VkSamplerCreateInfo ci = { VK_STRUCTURE_TYPE_SAMPLER_CREATE_INFO };
        ci.minFilter = b.minFilter == "linear" ? VK_FILTER_LINEAR : VK_FILTER_NEAREST;
        ci.magFilter = b.magFilter == "linear" ? VK_FILTER_LINEAR : VK_FILTER_NEAREST;
        ci.mipmapMode = b.mipFilter == "linear" ? VK_SAMPLER_MIPMAP_MODE_LINEAR : VK_SAMPLER_MIPMAP_MODE_NEAREST;
        ci.addressModeU = addressOf(b.addressU); ci.addressModeV = addressOf(b.addressV); ci.addressModeW = addressOf(b.addressW);
        ci.anisotropyEnable = b.anisotropy > 1; ci.maxAnisotropy = (float)std::min(16u, std::max(1u, b.anisotropy));
        ci.compareEnable = cmp; ci.compareOp = VK_COMPARE_OP_LESS_OR_EQUAL;
        ci.minLod = b.lodMin; ci.maxLod = std::max(b.lodMin, b.lodMax);
        VkSampler s = VK_NULL_HANDLE;
        if (vkCreateSampler(device, &ci, nullptr, &s) != VK_SUCCESS) return VK_NULL_HANDLE;
        return samplers[key] = s;
    }

    bool buildRt(const Kernel& k, const std::vector<Binding>& bindings, std::string& error);
};

Device::Device() : p(new Impl) {}
Device::~Device() {
    if (p->device) {
        vkDeviceWaitIdle(p->device);
        for (auto& f : p->frames) {
            p->clean(f);
            p->destroy(f.arena);
            if (f.pool) vkDestroyCommandPool(p->device, f.pool, nullptr);
            if (f.descriptors) vkDestroyDescriptorPool(p->device, f.descriptors, nullptr);
        }
        for (auto& [k, r] : p->resources) p->destroy(r);
        for (auto& [k, r] : p->rts) p->destroy(r);
        for (auto& [k, s] : p->samplers) vkDestroySampler(p->device, s, nullptr);
        p->kernels.clear();
        if (p->queries) vkDestroyQueryPool(p->device, p->queries, nullptr);
        if (p->timeline) vkDestroySemaphore(p->device, p->timeline, nullptr);
        vkDestroyDevice(p->device, nullptr);
    }
    if (p->instance) vkDestroyInstance(p->instance, nullptr);
}

bool Device::init(std::string& error) {
    p->library = dlopen("libvulkan.so.1", RTLD_NOW | RTLD_LOCAL);
    if (!p->library) { error = "no Vulkan on this computer (libvulkan.so.1)"; return false; }
    vkGetInstanceProcAddr = (PFN_vkGetInstanceProcAddr)dlsym(p->library, "vkGetInstanceProcAddr");
    auto vkCreateInstance = (PFN_vkCreateInstance)vkGetInstanceProcAddr(nullptr, "vkCreateInstance");
    VkApplicationInfo app = { VK_STRUCTURE_TYPE_APPLICATION_INFO };
    app.pApplicationName = "rindr-accel"; app.apiVersion = VK_API_VERSION_1_3;
    VkInstanceCreateInfo ici = { VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO };
    ici.pApplicationInfo = &app;
    if (vkCreateInstance(&ici, nullptr, &p->instance) != VK_SUCCESS) { error = "no Vulkan 1.3 driver"; return false; }
#define LOAD(name) vk##name = (PFN_vk##name)vkGetInstanceProcAddr(p->instance, "vk" #name); if (!vk##name) { error = "Vulkan without vk" #name; return false; }
    INSTANCE_FUNCTIONS(LOAD)
#undef LOAD
    // the graphics card: with ray queries first, then a dedicated one – as the browser's high-performance choice
    uint32_t n = 0;
    vkEnumeratePhysicalDevices(p->instance, &n, nullptr);
    std::vector<VkPhysicalDevice> cards(n);
    vkEnumeratePhysicalDevices(p->instance, &n, cards.data());
    int best = -1;
    for (auto c : cards) {
        VkPhysicalDeviceProperties2 pr = { VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2 };
        vkGetPhysicalDeviceProperties2(c, &pr);
        if (pr.properties.apiVersion < VK_API_VERSION_1_3 || pr.properties.deviceType == VK_PHYSICAL_DEVICE_TYPE_CPU) continue;
        uint32_t en = 0;
        vkEnumerateDeviceExtensionProperties(c, nullptr, &en, nullptr);
        std::vector<VkExtensionProperties> ext(en);
        vkEnumerateDeviceExtensionProperties(c, nullptr, &en, ext.data());
        std::set<std::string> have;
        for (auto& e : ext) have.insert(e.extensionName);
        const bool rt = have.count(VK_KHR_RAY_QUERY_EXTENSION_NAME) && have.count(VK_KHR_ACCELERATION_STRUCTURE_EXTENSION_NAME) && have.count(VK_KHR_DEFERRED_HOST_OPERATIONS_EXTENSION_NAME);
        const int score = (pr.properties.deviceType == VK_PHYSICAL_DEVICE_TYPE_DISCRETE_GPU ? 2 : 0) + (rt ? 1 : 0);
        if (score > best) { best = score; p->physical = c; adapter = pr.properties.deviceName; rayTracing = rt; }
    }
    if (best < 0) { error = "no graphics card with Vulkan 1.3"; return false; }
    // the features the kernels need
    VkPhysicalDeviceRayQueryFeaturesKHR rq = { VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_RAY_QUERY_FEATURES_KHR };
    VkPhysicalDeviceAccelerationStructureFeaturesKHR as = { VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_ACCELERATION_STRUCTURE_FEATURES_KHR, &rq };
    VkPhysicalDeviceVulkan13Features v13 = { VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_3_FEATURES, rayTracing ? &as : nullptr };
    VkPhysicalDeviceVulkan12Features v12 = { VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_2_FEATURES, &v13 };
    VkPhysicalDeviceFeatures2 has = { VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2, &v12 };
    vkGetPhysicalDeviceFeatures2(p->physical, &has);
    if (!v12.timelineSemaphore || !v12.bufferDeviceAddress || !v12.hostQueryReset || !v13.synchronization2 ||
        !has.features.shaderStorageImageReadWithoutFormat || !has.features.shaderStorageImageWriteWithoutFormat) {
        error = adapter + " lacks a Vulkan feature the kernels need (update the graphics driver)";
        return false;
    }
    if (rayTracing && (!rq.rayQuery || !as.accelerationStructure)) rayTracing = false;
    // (only what is used; robust access: reads outside of a buffer or image are bounded, as D3D12 and the browser do it)
    VkPhysicalDeviceRayQueryFeaturesKHR erq = { VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_RAY_QUERY_FEATURES_KHR };
    erq.rayQuery = VK_TRUE;
    VkPhysicalDeviceAccelerationStructureFeaturesKHR eas = { VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_ACCELERATION_STRUCTURE_FEATURES_KHR, &erq };
    eas.accelerationStructure = VK_TRUE;
    VkPhysicalDeviceVulkan13Features e13 = { VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_3_FEATURES, rayTracing ? &eas : nullptr };
    e13.synchronization2 = VK_TRUE; e13.robustImageAccess = v13.robustImageAccess;
    VkPhysicalDeviceVulkan12Features e12 = { VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_2_FEATURES, &e13 };
    e12.timelineSemaphore = e12.bufferDeviceAddress = e12.hostQueryReset = VK_TRUE;
    VkPhysicalDeviceFeatures2 use = { VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2, &e12 };
    use.features.shaderStorageImageReadWithoutFormat = use.features.shaderStorageImageWriteWithoutFormat = VK_TRUE;
    use.features.robustBufferAccess = has.features.robustBufferAccess;
    use.features.samplerAnisotropy = has.features.samplerAnisotropy;
    // a queue that computes and copies – the general one (acceleration structures of the driver's best path)
    uint32_t qn = 0;
    vkGetPhysicalDeviceQueueFamilyProperties(p->physical, &qn, nullptr);
    std::vector<VkQueueFamilyProperties> qf(qn);
    vkGetPhysicalDeviceQueueFamilyProperties(p->physical, &qn, qf.data());
    int fam = -1;
    for (uint32_t i = 0; i < qn && fam < 0; i++) if ((qf[i].queueFlags & VK_QUEUE_COMPUTE_BIT) && qf[i].timestampValidBits) fam = (int)i;
    if (fam < 0) { error = adapter + " has no queue for computing"; return false; }
    p->family = (uint32_t)fam;
    const float priority = 1;
    VkDeviceQueueCreateInfo qi = { VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO };
    qi.queueFamilyIndex = p->family; qi.queueCount = 1; qi.pQueuePriorities = &priority;
    std::vector<const char*> ext;
    if (rayTracing) ext = { VK_KHR_ACCELERATION_STRUCTURE_EXTENSION_NAME, VK_KHR_RAY_QUERY_EXTENSION_NAME, VK_KHR_DEFERRED_HOST_OPERATIONS_EXTENSION_NAME };
    VkDeviceCreateInfo di = { VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO, &use };
    di.queueCreateInfoCount = 1; di.pQueueCreateInfos = &qi;
    di.enabledExtensionCount = (uint32_t)ext.size(); di.ppEnabledExtensionNames = ext.data();
    if (vkCreateDevice(p->physical, &di, nullptr, &p->device) != VK_SUCCESS) { error = "no Vulkan device on " + adapter; return false; }
#define LOAD(name) vk##name = (PFN_vk##name)vkGetDeviceProcAddr(p->device, "vk" #name); if (!vk##name) { error = "Vulkan without vk" #name; return false; }
    DEVICE_FUNCTIONS(LOAD)
    if (rayTracing) { RT_FUNCTIONS(LOAD) }
#undef LOAD
    VkPhysicalDeviceAccelerationStructurePropertiesKHR asp = { VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_ACCELERATION_STRUCTURE_PROPERTIES_KHR };
    VkPhysicalDeviceProperties2 pr = { VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2, rayTracing ? &asp : nullptr };
    vkGetPhysicalDeviceProperties2(p->physical, &pr);
    if (rayTracing) p->scratchAlign = std::max<uint64_t>(asp.minAccelerationStructureScratchOffsetAlignment, 256);
    p->nsPerTick = pr.properties.limits.timestampPeriod;
    vkGetPhysicalDeviceMemoryProperties(p->physical, &p->memory);
    vkGetDeviceQueue(p->device, p->family, 0, &p->queue);
    VkSemaphoreTypeCreateInfo st = { VK_STRUCTURE_TYPE_SEMAPHORE_TYPE_CREATE_INFO };
    st.semaphoreType = VK_SEMAPHORE_TYPE_TIMELINE;
    VkSemaphoreCreateInfo si = { VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO, &st };
    bool ok = vkCreateSemaphore(p->device, &si, nullptr, &p->timeline) == VK_SUCCESS;
    const uint32_t D = Impl::DISPATCHES + 1;
    const VkDescriptorPoolSize sizes[] = {
        { VK_DESCRIPTOR_TYPE_SAMPLER, 32 * D }, { VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, 16 * D }, { VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 32 * D },
        { VK_DESCRIPTOR_TYPE_SAMPLED_IMAGE, 64 * D }, { VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, 32 * D }, { VK_DESCRIPTOR_TYPE_ACCELERATION_STRUCTURE_KHR, D } };
    for (auto& f : p->frames) {
        VkCommandPoolCreateInfo pi = { VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO };
        pi.queueFamilyIndex = p->family; pi.flags = VK_COMMAND_POOL_CREATE_TRANSIENT_BIT;
        ok = ok && vkCreateCommandPool(p->device, &pi, nullptr, &f.pool) == VK_SUCCESS;
        VkCommandBufferAllocateInfo ai = { VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO };
        ai.commandPool = f.pool; ai.level = VK_COMMAND_BUFFER_LEVEL_PRIMARY; ai.commandBufferCount = 1;
        ok = ok && vkAllocateCommandBuffers(p->device, &ai, &f.cmd) == VK_SUCCESS;
        VkDescriptorPoolCreateInfo dp = { VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO };
        dp.maxSets = 4 * D; dp.poolSizeCount = rayTracing ? 6 : 5; dp.pPoolSizes = sizes;
        ok = ok && vkCreateDescriptorPool(p->device, &dp, nullptr, &f.descriptors) == VK_SUCCESS;
    }
    VkQueryPoolCreateInfo qp = { VK_STRUCTURE_TYPE_QUERY_POOL_CREATE_INFO };
    qp.queryType = VK_QUERY_TYPE_TIMESTAMP; qp.queryCount = Impl::QUERY_COUNT;
    ok = ok && vkCreateQueryPool(p->device, &qp, nullptr, &p->queries) == VK_SUCCESS;
    if (!ok) { error = "cannot set up " + adapter; return false; }
    vkResetQueryPool(p->device, p->queries, 0, Impl::QUERY_COUNT);
    return true;
}

bool Device::has(const std::string& key) const { return p->resources.count(key) > 0; }

bool Device::createBuffer(const std::string& key, uint64_t size, std::string& error) {
    if (p->lost) { error = "the GPU stopped answering"; return false; }
    release(key);
    Resource r;
    VkBufferUsageFlags usage = VK_BUFFER_USAGE_STORAGE_BUFFER_BIT | VK_BUFFER_USAGE_UNIFORM_BUFFER_BIT | VK_BUFFER_USAGE_TRANSFER_SRC_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT;
    if (rayTracing) usage |= VK_BUFFER_USAGE_SHADER_DEVICE_ADDRESS_BIT | VK_BUFFER_USAGE_ACCELERATION_STRUCTURE_BUILD_INPUT_READ_ONLY_BIT_KHR;
    if (!p->makeBuffer(alignUp(std::max<uint64_t>(size, 4), 256), usage, Impl::Kind::Gpu, r.buf)) {
        error = "cannot create a buffer of " + std::to_string(size) + " bytes (GPU memory?)";
        return false;
    }
    p->resources[key] = std::move(r);
    return true;
}

bool Device::createTexture(const std::string& key, const TextureDesc& desc, std::string& error) {
    if (!p->begin()) { error = "the GPU stopped answering"; return false; }
    release(key);
    Resource r;
    r.texture = true;
    r.tex = desc;
    if (!formatOf(desc.format, r.fmt)) { error = "texture format not handled: " + desc.format; return false; }
    VkFormatProperties fp;
    vkGetPhysicalDeviceFormatProperties(p->physical, r.fmt.vk, &fp);
    VkImageCreateInfo ci = { VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO };
    ci.imageType = desc.is3d ? VK_IMAGE_TYPE_3D : VK_IMAGE_TYPE_2D;
    ci.format = r.fmt.vk;
    ci.extent = { desc.width, desc.height, desc.is3d ? desc.depth : 1 };
    ci.arrayLayers = desc.is3d ? 1 : desc.depth; ci.mipLevels = desc.mips;
    ci.samples = VK_SAMPLE_COUNT_1_BIT; ci.tiling = VK_IMAGE_TILING_OPTIMAL;
    ci.usage = VK_IMAGE_USAGE_SAMPLED_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT;
    if (r.fmt.storage && (fp.optimalTilingFeatures & VK_FORMAT_FEATURE_STORAGE_IMAGE_BIT)) ci.usage |= VK_IMAGE_USAGE_STORAGE_BIT;
    bool ok = vkCreateImage(p->device, &ci, nullptr, &r.image) == VK_SUCCESS;
    if (ok) {
        VkMemoryRequirements req;
        vkGetImageMemoryRequirements(p->device, r.image, &req);
        const int type = p->memoryType(req.memoryTypeBits, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT);
        VkMemoryAllocateInfo ai = { VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO };
        ai.allocationSize = req.size; ai.memoryTypeIndex = (uint32_t)std::max(type, 0);
        ok = type >= 0 && vkAllocateMemory(p->device, &ai, nullptr, &r.memory) == VK_SUCCESS && vkBindImageMemory(p->device, r.image, r.memory, 0) == VK_SUCCESS;
    }
    if (!ok) {
        p->destroy(r);
        error = "cannot create a texture " + std::to_string(desc.width) + "x" + std::to_string(desc.height) + " " + desc.format + " (GPU memory?)";
        return false;
    }
    VkImageMemoryBarrier2 b = { VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER_2 };
    b.srcStageMask = b.dstStageMask = VK_PIPELINE_STAGE_2_ALL_COMMANDS_BIT;
    b.dstAccessMask = VK_ACCESS_2_MEMORY_READ_BIT | VK_ACCESS_2_MEMORY_WRITE_BIT;
    b.oldLayout = VK_IMAGE_LAYOUT_UNDEFINED; b.newLayout = VK_IMAGE_LAYOUT_GENERAL;
    b.srcQueueFamilyIndex = b.dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
    b.image = r.image; b.subresourceRange = { VK_IMAGE_ASPECT_COLOR_BIT, 0, VK_REMAINING_MIP_LEVELS, 0, VK_REMAINING_ARRAY_LAYERS };
    VkDependencyInfo d = { VK_STRUCTURE_TYPE_DEPENDENCY_INFO };
    d.imageMemoryBarrierCount = 1; d.pImageMemoryBarriers = &b;
    vkCmdPipelineBarrier2(p->cl, &d);
    p->resources[key] = std::move(r);
    return true;
}

void Device::release(const std::string& key) {
    auto it = p->resources.find(key);
    if (it == p->resources.end()) return;
    // (lists on the GPU or being recorded may still use it: freed with the list after them)
    p->touched.erase(&it->second);
    if (p->begin()) p->frames[p->cur].resources.push_back(std::move(it->second));
    else p->destroy(it->second);
    p->resources.erase(it);
}

bool Device::writeBuffer(const std::string& key, uint64_t offset, const uint8_t* data, size_t size, std::string& error) {
    Resource* r = p->find(key, error);
    if (!r) return false;
    if (r->texture || offset > r->buf.size || size > r->buf.size - offset) { error = "write outside of " + key; return false; }
    if (!size) return true;
    if (!p->begin()) { error = "the GPU stopped answering"; return false; }
    auto up = p->staging(data, size);
    if (!up.buffer) { error = "staging memory"; return false; }
    p->use({ { r, true } });
    p->copyBuffers(up.buffer, up.offset, r->buf.buffer, offset, size);
    r->generation++;
    p->maybeFlush();
    return true;
}

static bool inside(const TextureDesc& t, uint32_t mip, uint32_t x, uint32_t y, uint32_t z, uint32_t w, uint32_t h, uint32_t d) {
    if (mip >= t.mips) return false;
    const uint64_t mw = std::max(1u, t.width >> mip), mh = std::max(1u, t.height >> mip), md = t.is3d ? std::max(1u, t.depth >> mip) : t.depth;
    return w && h && d && (uint64_t)x + w <= mw && (uint64_t)y + h <= mh && (uint64_t)z + d <= md;
}

static VkBufferImageCopy region(const Resource& r, uint64_t offset, uint32_t mip, uint32_t x, uint32_t y, uint32_t z, uint32_t w, uint32_t h, uint32_t d) {
    VkBufferImageCopy c = {};
    c.bufferOffset = offset;   // (rows tight)
    c.imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, mip, r.tex.is3d ? 0 : z, r.tex.is3d ? 1 : d };
    c.imageOffset = { (int32_t)x, (int32_t)y, r.tex.is3d ? (int32_t)z : 0 };
    c.imageExtent = { w, h, r.tex.is3d ? d : 1 };
    return c;
}

bool Device::writeTexture(const std::string& key, uint32_t mip, uint32_t x, uint32_t y, uint32_t z, uint32_t w, uint32_t h, uint32_t d,
                          const uint8_t* data, size_t size, std::string& error) {
    Resource* r = p->find(key, error);
    if (!r) return false;
    if (!r->texture || !inside(r->tex, mip, x, y, z, w, h, d)) { error = "write outside of " + key; return false; }
    const uint64_t bytes = (uint64_t)w * r->fmt.bpp * h * d;
    if (size < bytes) { error = "texture data short for " + key; return false; }
    if (!p->begin()) { error = "the GPU stopped answering"; return false; }
    auto up = p->staging(data, bytes);
    if (!up.buffer) { error = "staging memory"; return false; }
    p->use({ { r, true } });
    const auto c = region(*r, up.offset, mip, x, y, z, w, h, d);
    vkCmdCopyBufferToImage(p->cl, up.buffer, r->image, VK_IMAGE_LAYOUT_GENERAL, 1, &c);
    r->generation++;
    p->maybeFlush();
    return true;
}

bool Device::copyBuffer(const std::string& src, uint64_t srcOffset, const std::string& dst, uint64_t dstOffset, uint64_t size, std::string& error) {
    Resource* s = p->find(src, error);
    Resource* t = s ? p->find(dst, error) : nullptr;
    if (!t) return false;
    if (s->texture || t->texture || srcOffset > s->buf.size || size > s->buf.size - srcOffset || dstOffset > t->buf.size || size > t->buf.size - dstOffset) { error = "copy outside of a buffer"; return false; }
    if (!size) return true;
    if (!p->begin()) { error = "the GPU stopped answering"; return false; }
    p->use(s == t ? std::map<const void*, bool>{ { t, true } } : std::map<const void*, bool>{ { s, false }, { t, true } });
    p->copyBuffers(s->buf.buffer, srcOffset, t->buf.buffer, dstOffset, size);
    t->generation++;
    return true;
}

bool Device::copyTexture(const std::string& src, uint32_t srcMip, uint32_t sx, uint32_t sy, uint32_t sz,
                         const std::string& dst, uint32_t dstMip, uint32_t dx, uint32_t dy, uint32_t dz,
                         uint32_t w, uint32_t h, uint32_t d, std::string& error) {
    Resource* s = p->find(src, error);
    Resource* t = s ? p->find(dst, error) : nullptr;
    if (!t) return false;
    if (!s->texture || !t->texture || !inside(s->tex, srcMip, sx, sy, sz, w, h, d) || !inside(t->tex, dstMip, dx, dy, dz, w, h, d)) { error = "copy outside of a texture"; return false; }
    if (!p->begin()) { error = "the GPU stopped answering"; return false; }
    p->use(s == t ? std::map<const void*, bool>{ { t, true } } : std::map<const void*, bool>{ { s, false }, { t, true } });
    VkImageCopy c = {};
    c.srcSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, srcMip, s->tex.is3d ? 0 : sz, s->tex.is3d ? 1 : d };
    c.dstSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, dstMip, t->tex.is3d ? 0 : dz, t->tex.is3d ? 1 : d };
    c.srcOffset = { (int32_t)sx, (int32_t)sy, s->tex.is3d ? (int32_t)sz : 0 };
    c.dstOffset = { (int32_t)dx, (int32_t)dy, t->tex.is3d ? (int32_t)dz : 0 };
    c.extent = { w, h, s->tex.is3d || t->tex.is3d ? d : 1 };
    vkCmdCopyImage(p->cl, s->image, VK_IMAGE_LAYOUT_GENERAL, t->image, VK_IMAGE_LAYOUT_GENERAL, 1, &c);
    t->generation++;
    return true;
}

// (any thread, without the GPU lock: the driver takes seconds for the megakernel)
std::shared_ptr<Kernel> Device::createKernel(const kernel::Compiled& info, std::string& error) {
    auto k = std::make_shared<Kernel>();
    k->info = info;
    k->device = p->device;
    std::map<uint32_t, std::vector<VkDescriptorSetLayoutBinding>> groups;
    for (auto& r : k->info.registers) {
        if (r.letter == 'b' && r.space == 1 && r.name == "tint_immediate_data") k->immediateSet = 1;
        groups[r.space].push_back({ r.index, descriptorOf(r), 1, VK_SHADER_STAGE_COMPUTE_BIT, nullptr });
    }
    const uint32_t count = groups.empty() ? 0 : groups.rbegin()->first + 1;
    if (count > 4) { error = "too many binding groups"; return nullptr; }
    for (uint32_t g = 0; g < count; g++) {
        auto& b = groups[g];
        std::set<uint32_t> once;
        for (auto& e : b) if (!once.insert(e.binding).second) { error = "binding " + std::to_string(e.binding) + " of group " + std::to_string(g) + " used twice"; return nullptr; }
        VkDescriptorSetLayoutCreateInfo ci = { VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO };
        ci.bindingCount = (uint32_t)b.size(); ci.pBindings = b.data();
        VkDescriptorSetLayout l = VK_NULL_HANDLE;
        if (vkCreateDescriptorSetLayout(p->device, &ci, nullptr, &l) != VK_SUCCESS) { error = "vkCreateDescriptorSetLayout"; return nullptr; }
        k->sets.push_back(l);
    }
    VkPipelineLayoutCreateInfo li = { VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO };
    li.setLayoutCount = (uint32_t)k->sets.size(); li.pSetLayouts = k->sets.data();
    if (vkCreatePipelineLayout(p->device, &li, nullptr, &k->layout) != VK_SUCCESS) { error = "vkCreatePipelineLayout"; return nullptr; }
    if (k->info.dxil.size() % 4) { error = "no SPIR-V"; return nullptr; }
    std::vector<uint32_t> code(k->info.dxil.size() / 4);
    memcpy(code.data(), k->info.dxil.data(), k->info.dxil.size());
    VkShaderModuleCreateInfo mi = { VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO };
    mi.codeSize = code.size() * 4; mi.pCode = code.data();
    VkShaderModule module = VK_NULL_HANDLE;
    if (vkCreateShaderModule(p->device, &mi, nullptr, &module) != VK_SUCCESS) { error = "vkCreateShaderModule"; return nullptr; }
    VkComputePipelineCreateInfo pi = { VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO };
    pi.stage = { VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO };
    pi.stage.stage = VK_SHADER_STAGE_COMPUTE_BIT; pi.stage.module = module; pi.stage.pName = k->info.entry.c_str();
    pi.layout = k->layout;
    const VkResult r = vkCreateComputePipelines(p->device, VK_NULL_HANDLE, 1, &pi, nullptr, &k->pipeline);
    vkDestroyShaderModule(p->device, module, nullptr);
    if (r != VK_SUCCESS) { error = "vkCreateComputePipelines (" + std::to_string((int)r) + ")"; return nullptr; }
    k->info.dxil = {};   // (the driver has it)
    return k;
}

int Device::addKernel(std::shared_ptr<Kernel> k) {
    p->kernels.push_back(std::move(k));
    return (int)p->kernels.size() - 1;
}

// --- hardware ray tracing: acceleration structures from the scene data the kernel itself reads (rt-scene.h) ---
bool Device::Impl::buildRt(const Kernel& k, const std::vector<Binding>& bindings, std::string& error) {
    const kernel::RtLayout& L = k.info.layout;
    const char* names[] = { "bvh_nodes", "bvh_objects", "bvh_geometry", "bvh_materials" };
    std::string keys[4], signature;
    for (int i = 0; i < 4; i++) {
        for (auto& r : k.info.registers) if (r.name == names[i])
            for (auto& b : bindings) if (b.group == r.space && b.binding == r.index) keys[i] = b.key;
        if (keys[i].empty() || !resources.count(keys[i])) { error = std::string("ray tracing: ") + names[i] + " not bound"; return false; }
        signature += keys[i] + "@" + std::to_string(resources[keys[i]].generation) + ";";
    }
    if (!L.objectStride || !L.materialStride || !L.vertexWords) { error = "ray tracing: no layout"; return false; }
    rt = &rts[keys[0].substr(0, keys[0].find(':') + 1)];
    if (signature == rt->signature) return true;
    // the BVH data on the CPU
    std::vector<uint8_t> cpu[4];
    Buffer rb[4];
    bool ok = begin();
    for (int i = 0; i < 4 && ok; i++) {
        Resource& r = resources[keys[i]];
        ok = makeBuffer(r.buf.size, VK_BUFFER_USAGE_TRANSFER_DST_BIT, Kind::Read, rb[i]);
        if (!ok) break;
        use({ { &r, false } });
        copyBuffers(r.buf.buffer, 0, rb[i].buffer, 0, r.buf.size);
    }
    flush();
    ok = ok && !lost;
    for (int i = 0; i < 4; i++) { if (ok) cpu[i].assign(rb[i].cpu, rb[i].cpu + rb[i].size); destroy(rb[i]); }
    if (!ok) { error = "ray tracing: the scene could not be read"; return false; }
    rtscene::Scene scene;
    if (!rtscene::read(cpu, L, scene, error)) return false;
    for (auto& c : cpu) c = {};
    // (built from flushed state: nothing on the GPU uses the old ones any more – freed first, their memory is needed)
    destroy(*rt);
    RtCache next;
    auto fail = [&](const char* what) { flush(); destroy(next); error = std::string("ray tracing: ") + what; return false; };
    const VkDeviceAddress geo = resources[keys[2]].buf.address;
    const VkBufferUsageFlags input = VK_BUFFER_USAGE_ACCELERATION_STRUCTURE_BUILD_INPUT_READ_ONLY_BIT_KHR | VK_BUFFER_USAGE_SHADER_DEVICE_ADDRESS_BIT;
    const size_t n = scene.blas.size();
    std::vector<VkAccelerationStructureGeometryKHR> geos(n);
    std::vector<VkAccelerationStructureBuildRangeInfoKHR> ranges(n);
    std::vector<uint64_t> sizes(n), scratches(n);
    uint64_t scratchMax = 0;
    auto buildInfo = [](VkAccelerationStructureTypeKHR type, const VkAccelerationStructureGeometryKHR* g) {
        VkAccelerationStructureBuildGeometryInfoKHR b = { VK_STRUCTURE_TYPE_ACCELERATION_STRUCTURE_BUILD_GEOMETRY_INFO_KHR };
        b.type = type; b.flags = VK_BUILD_ACCELERATION_STRUCTURE_PREFER_FAST_TRACE_BIT_KHR;
        b.mode = VK_BUILD_ACCELERATION_STRUCTURE_MODE_BUILD_KHR; b.geometryCount = 1; b.pGeometries = g;
        return b;
    };
    auto sizesOf = [&](VkAccelerationStructureTypeKHR type, const VkAccelerationStructureGeometryKHR* g, uint32_t count) {
        VkAccelerationStructureBuildSizesInfoKHR s = { VK_STRUCTURE_TYPE_ACCELERATION_STRUCTURE_BUILD_SIZES_INFO_KHR };
        auto b = buildInfo(type, g);
        vkGetAccelerationStructureBuildSizesKHR(device, VK_ACCELERATION_STRUCTURE_BUILD_TYPE_DEVICE_KHR, &b, &count, &s);
        return s;
    };
    if (!begin()) return fail("the GPU stopped answering");
    std::vector<Buffer> inputs;   // boxes, instances: only for the build
    for (size_t i = 0; i < n; i++) {
        auto& b = scene.blas[i];
        auto& g = geos[i];
        g = { VK_STRUCTURE_TYPE_ACCELERATION_STRUCTURE_GEOMETRY_KHR };
        // (shadow rays add up partial occlusion per candidate: each exactly once)
        g.flags = VK_GEOMETRY_NO_DUPLICATE_ANY_HIT_INVOCATION_BIT_KHR;
        ranges[i] = {};
        if (!b.boxes.empty()) {
            Buffer ab;
            if (!makeBuffer(b.boxes.size() * 4, input, Kind::Upload, ab)) { for (auto& x : inputs) destroy(x); return fail("no memory for boxes"); }
            memcpy(ab.cpu, b.boxes.data(), b.boxes.size() * 4);
            inputs.push_back(ab);
            g.geometryType = VK_GEOMETRY_TYPE_AABBS_KHR;
            g.geometry.aabbs = { VK_STRUCTURE_TYPE_ACCELERATION_STRUCTURE_GEOMETRY_AABBS_DATA_KHR };
            g.geometry.aabbs.data.deviceAddress = ab.address; g.geometry.aabbs.stride = 24;
            ranges[i].primitiveCount = (uint32_t)(b.boxes.size() / 6);
        } else {
            g.geometryType = VK_GEOMETRY_TYPE_TRIANGLES_KHR;
            auto& t = g.geometry.triangles;
            t = { VK_STRUCTURE_TYPE_ACCELERATION_STRUCTURE_GEOMETRY_TRIANGLES_DATA_KHR };
            t.vertexFormat = VK_FORMAT_R32G32B32_SFLOAT; t.vertexData.deviceAddress = geo + b.vertexByte;
            t.vertexStride = (uint64_t)L.vertexWords * 4; t.maxVertex = b.vertices - 1;
            t.indexType = VK_INDEX_TYPE_UINT32; t.indexData.deviceAddress = geo + b.indexByte;
            ranges[i].primitiveCount = b.triangles;
        }
        auto s = sizesOf(VK_ACCELERATION_STRUCTURE_TYPE_BOTTOM_LEVEL_KHR, &g, ranges[i].primitiveCount);
        sizes[i] = s.accelerationStructureSize; scratches[i] = alignUp(s.buildScratchSize, scratchAlign);
        scratchMax = std::max(scratchMax, scratches[i]);
    }
    std::vector<Buffer>& frameInputs = inputs;
    auto failBuild = [&](const char* what) { flush(); for (auto& b : frameInputs) destroy(b); return fail(what); };
    // the top level: instances
    Buffer ib;
    const size_t m = scene.instances.size();
    if (!makeBuffer(std::max<size_t>(m, 1) * sizeof(VkAccelerationStructureInstanceKHR), input, Kind::Upload, ib)) return failBuild("no memory for instances");
    inputs.push_back(ib);
    VkAccelerationStructureGeometryKHR tg = { VK_STRUCTURE_TYPE_ACCELERATION_STRUCTURE_GEOMETRY_KHR };
    tg.geometryType = VK_GEOMETRY_TYPE_INSTANCES_KHR;
    tg.geometry.instances = { VK_STRUCTURE_TYPE_ACCELERATION_STRUCTURE_GEOMETRY_INSTANCES_DATA_KHR };
    tg.geometry.instances.data.deviceAddress = ib.address;
    const auto ts = sizesOf(VK_ACCELERATION_STRUCTURE_TYPE_TOP_LEVEL_KHR, &tg, (uint32_t)m);
    // many builds side by side: scratch memory for as many as fit into 128 MB (at least the largest one)
    const uint64_t scratchSize = std::max({ scratchMax, alignUp(ts.buildScratchSize, scratchAlign), std::min<uint64_t>(128ull << 20, [&] { uint64_t s = 0; for (auto x : scratches) s += x; return s; }()) });
    Buffer scratch;
    if (!makeBuffer(scratchSize + scratchAlign, VK_BUFFER_USAGE_STORAGE_BUFFER_BIT | VK_BUFFER_USAGE_SHADER_DEVICE_ADDRESS_BIT, Kind::Gpu, scratch)) return failBuild("no memory for building");
    inputs.push_back(scratch);
    const VkDeviceAddress scratchAt = alignUp(scratch.address, scratchAlign);
    // the structures in few large buffers (one allocation each would run into the driver's limit on large assemblies)
    auto create = [&](VkAccelerationStructureTypeKHR type, uint64_t size, VkBuffer buffer, uint64_t offset) {
        VkAccelerationStructureCreateInfoKHR ci = { VK_STRUCTURE_TYPE_ACCELERATION_STRUCTURE_CREATE_INFO_KHR };
        ci.buffer = buffer; ci.offset = offset; ci.size = size; ci.type = type;
        VkAccelerationStructureKHR a = VK_NULL_HANDLE;
        vkCreateAccelerationStructureKHR(device, &ci, nullptr, &a);
        return a;
    };
    constexpr uint64_t BLOCK = 256ull << 20;
    std::vector<VkDeviceAddress> address(n);
    for (size_t i = 0; i < n;) {
        uint64_t bytes = 0;
        size_t e = i;
        while (e < n && (e == i || bytes + sizes[e] <= BLOCK)) bytes += alignUp(sizes[e++], 256);
        Buffer block;
        if (!makeBuffer(bytes, VK_BUFFER_USAGE_ACCELERATION_STRUCTURE_STORAGE_BIT_KHR | VK_BUFFER_USAGE_SHADER_DEVICE_ADDRESS_BIT, Kind::Gpu, block)) return failBuild("not enough GPU memory");
        next.keep.push_back(block);
        for (uint64_t at = 0; i < e; at += alignUp(sizes[i], 256), i++) {
            auto a = create(VK_ACCELERATION_STRUCTURE_TYPE_BOTTOM_LEVEL_KHR, sizes[i], block.buffer, at);
            if (!a) return failBuild("not enough GPU memory");
            next.blas.push_back(a);
            VkAccelerationStructureDeviceAddressInfoKHR ai = { VK_STRUCTURE_TYPE_ACCELERATION_STRUCTURE_DEVICE_ADDRESS_INFO_KHR };
            ai.accelerationStructure = a;
            address[i] = vkGetAccelerationStructureDeviceAddressKHR(device, &ai);
        }
    }
    barrier();
    for (size_t i = 0; i < n;) {
        std::vector<VkAccelerationStructureBuildGeometryInfoKHR> infos;
        std::vector<const VkAccelerationStructureBuildRangeInfoKHR*> rp;
        for (uint64_t at = 0; i < n && at + scratches[i] <= scratchSize && infos.size() < 1024; at += scratches[i], i++) {
            auto b = buildInfo(VK_ACCELERATION_STRUCTURE_TYPE_BOTTOM_LEVEL_KHR, &geos[i]);
            b.dstAccelerationStructure = next.blas[i]; b.scratchData.deviceAddress = scratchAt + at;
            infos.push_back(b);
            rp.push_back(&ranges[i]);
        }
        vkCmdBuildAccelerationStructuresKHR(cl, (uint32_t)infos.size(), infos.data(), rp.data());
        barrier();
        submit();   // (a list per batch: the GPU's watchdog sees no single long one)
        if (!begin()) return failBuild("the GPU stopped answering");
    }
    auto* inst = (VkAccelerationStructureInstanceKHR*)ib.cpu;
    for (size_t i = 0; i < m; i++) {
        const auto& s = scene.instances[i];
        VkAccelerationStructureInstanceKHR d = {};
        memcpy(&d.transform, s.transform, sizeof d.transform);
        d.instanceCustomIndex = s.object; d.mask = 0xff;
        d.flags = (s.opaque ? VK_GEOMETRY_INSTANCE_FORCE_OPAQUE_BIT_KHR : VK_GEOMETRY_INSTANCE_FORCE_NO_OPAQUE_BIT_KHR) |
                  (s.cullDisable ? VK_GEOMETRY_INSTANCE_TRIANGLE_FACING_CULL_DISABLE_BIT_KHR : 0);
        d.accelerationStructureReference = address[s.blas];
        inst[i] = d;
    }
    Buffer tb;
    if (!makeBuffer(ts.accelerationStructureSize, VK_BUFFER_USAGE_ACCELERATION_STRUCTURE_STORAGE_BIT_KHR | VK_BUFFER_USAGE_SHADER_DEVICE_ADDRESS_BIT, Kind::Gpu, tb)) return failBuild("not enough GPU memory");
    next.keep.push_back(tb);
    next.tlas = create(VK_ACCELERATION_STRUCTURE_TYPE_TOP_LEVEL_KHR, ts.accelerationStructureSize, tb.buffer, 0);
    if (!next.tlas) return failBuild("not enough GPU memory");
    auto b = buildInfo(VK_ACCELERATION_STRUCTURE_TYPE_TOP_LEVEL_KHR, &tg);
    b.dstAccelerationStructure = next.tlas; b.scratchData.deviceAddress = scratchAt;
    VkAccelerationStructureBuildRangeInfoKHR tr = {};
    tr.primitiveCount = (uint32_t)m;
    const VkAccelerationStructureBuildRangeInfoKHR* trp = &tr;
    vkCmdBuildAccelerationStructuresKHR(cl, 1, &b, &trp);
    // the table (t41)
    const uint64_t tableBytes = alignUp(scene.table.size() * 4, 256);
    if (!makeBuffer(tableBytes, VK_BUFFER_USAGE_STORAGE_BUFFER_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT, Kind::Gpu, next.objects)) return failBuild("not enough GPU memory");
    scene.table.resize(tableBytes / 4, 0);
    auto up = staging((const uint8_t*)scene.table.data(), tableBytes);
    if (!up.buffer) return failBuild("staging memory");
    copyBuffers(up.buffer, up.offset, next.objects.buffer, 0, tableBytes);
    flush();
    for (auto& x : inputs) destroy(x);
    if (lost) { destroy(next); error = "the GPU stopped answering"; return false; }
    next.signature = signature;
    *rt = std::move(next);
    return true;
}

bool Device::dispatch(int kernelId, const std::vector<Binding>& bindings, uint32_t x, uint32_t y, uint32_t z, std::string& error) {
    if (kernelId < 0 || kernelId >= (int)p->kernels.size()) { error = "unknown kernel"; return false; }
    Kernel& k = *p->kernels[kernelId];
    if (k.info.rt && !p->buildRt(k, bindings, error)) return false;
    if (!p->begin()) { error = "the GPU stopped answering"; return false; }
    // (before anything of the dispatch is recorded: a full arena starts a new list)
    Impl::Slice immediate;
    if (k.immediateSet >= 0) {
        const uint32_t c[4] = { x, y, z, 0 };
        immediate = p->staging((const uint8_t*)c, sizeof c);
        if (!immediate.buffer) { error = "staging memory"; return false; }
    }
    VkDescriptorSet sets[4] = {};
    VkDescriptorSetAllocateInfo ai = { VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO };
    ai.descriptorPool = p->frames[p->cur].descriptors; ai.descriptorSetCount = (uint32_t)k.sets.size(); ai.pSetLayouts = k.sets.data();
    if (!k.sets.empty() && vkAllocateDescriptorSets(p->device, &ai, sets) != VK_SUCCESS) { error = "descriptor sets"; return false; }
    const size_t count = k.info.registers.size();
    std::vector<VkWriteDescriptorSet> writes;
    std::vector<VkDescriptorBufferInfo> buffers(count);
    std::vector<VkDescriptorImageInfo> images(count);
    VkWriteDescriptorSetAccelerationStructureKHR aw = { VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET_ACCELERATION_STRUCTURE_KHR };
    std::map<const void*, bool> uses;
    std::vector<Resource*> written;
    for (size_t i = 0; i < count; i++) {
        const kernel::Register& r = k.info.registers[i];
        VkWriteDescriptorSet w = { VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET };
        w.dstSet = sets[r.space]; w.dstBinding = r.index; w.descriptorCount = 1; w.descriptorType = descriptorOf(r);
        w.pBufferInfo = &buffers[i]; w.pImageInfo = &images[i];
        if (r.name == "tint_immediate_data" && k.immediateSet >= 0) { buffers[i] = { immediate.buffer, immediate.offset, 16 }; writes.push_back(w); continue; }
        if (r.name == "rindr_tlas") {
            aw.accelerationStructureCount = 1; aw.pAccelerationStructures = &p->rt->tlas;
            w.pNext = &aw;
            writes.push_back(w);
            continue;
        }
        if (r.name == "rindr_rtObjects") { buffers[i] = { p->rt->objects.buffer, 0, VK_WHOLE_SIZE }; writes.push_back(w); continue; }
        const Binding* b = nullptr;
        for (auto& e : bindings) if (e.group == r.space && e.binding == r.index) b = &e;
        if (!b) { error = "binding missing for " + r.name + " (group " + std::to_string(r.space) + ", binding " + std::to_string(r.index) + ")"; return false; }
        if (r.letter == 's') {
            images[i].sampler = p->samplerOf(*b);
            if (!images[i].sampler) { error = "sampler for " + r.name; return false; }
            writes.push_back(w);
            continue;
        }
        Resource* res = p->find(b->key, error);
        if (!res) return false;
        const bool image = w.descriptorType == VK_DESCRIPTOR_TYPE_SAMPLED_IMAGE || w.descriptorType == VK_DESCRIPTOR_TYPE_STORAGE_IMAGE;
        if (image != res->texture) { error = r.name + " is bound to the wrong kind of resource"; return false; }
        if (image) {
            images[i] = { VK_NULL_HANDLE, p->viewOf(*res, *b, r.type, r.letter == 'u'), VK_IMAGE_LAYOUT_GENERAL };
            if (!images[i].imageView) { error = "view for " + r.name; return false; }
        } else {
            if (b->offset >= res->buf.size) { error = "binding outside of " + b->key; return false; }
            uint64_t size = b->size ? std::min(b->size, res->buf.size - b->offset) : res->buf.size - b->offset;
            if (r.letter == 'b') size = std::min<uint64_t>(size, 65536);
            buffers[i] = { res->buf.buffer, b->offset, size };
        }
        const bool write = r.letter == 'u';
        uses[res] = uses[res] || write;
        if (write) written.push_back(res);
        writes.push_back(w);
    }
    vkUpdateDescriptorSets(p->device, (uint32_t)writes.size(), writes.data(), 0, nullptr);
    p->use(uses);
    vkCmdBindPipeline(p->cl, VK_PIPELINE_BIND_POINT_COMPUTE, k.pipeline);
    if (!k.sets.empty()) vkCmdBindDescriptorSets(p->cl, VK_PIPELINE_BIND_POINT_COMPUTE, k.layout, 0, (uint32_t)k.sets.size(), sets, 0, nullptr);
    vkCmdWriteTimestamp2(p->cl, VK_PIPELINE_STAGE_2_ALL_COMMANDS_BIT, p->queries, p->queryNext++);
    vkCmdDispatch(p->cl, x, y, z);
    vkCmdWriteTimestamp2(p->cl, VK_PIPELINE_STAGE_2_ALL_COMMANDS_BIT, p->queries, p->queryNext++);
    for (auto* r : written) r->generation++;
    p->pendingDispatches++;
    p->maybeFlush();
    return true;
}

bool Device::readBuffer(const std::string& key, uint64_t offset, uint64_t size, std::vector<uint8_t>& out, std::string& error) {
    Resource* r = p->find(key, error);
    if (!r) return false;
    if (r->texture || offset > r->buf.size || size > r->buf.size - offset) { error = "read outside of " + key; return false; }
    out.clear();
    if (!size) return true;
    Buffer rb;
    if (!p->begin() || !p->makeBuffer(size, VK_BUFFER_USAGE_TRANSFER_DST_BIT, Impl::Kind::Read, rb)) { error = "readback"; return false; }
    p->use({ { r, false } });
    p->copyBuffers(r->buf.buffer, offset, rb.buffer, 0, size);
    p->flush();
    if (!p->lost) out.assign(rb.cpu, rb.cpu + size);
    p->destroy(rb);
    if (p->lost) { error = "the GPU stopped answering"; return false; }
    return true;
}

bool Device::readTexture(const std::string& key, uint32_t mip, uint32_t x, uint32_t y, uint32_t z, uint32_t w, uint32_t h, uint32_t d,
                         std::vector<uint8_t>& out, std::string& error) {
    Resource* r = p->find(key, error);
    if (!r) return false;
    if (!r->texture || !inside(r->tex, mip, x, y, z, w, h, d)) { error = "read outside of " + key; return false; }
    const uint64_t size = (uint64_t)w * r->fmt.bpp * h * d;
    Buffer rb;
    if (!p->begin() || !p->makeBuffer(size, VK_BUFFER_USAGE_TRANSFER_DST_BIT, Impl::Kind::Read, rb)) { error = "readback"; return false; }
    p->use({ { r, false } });
    const auto c = region(*r, 0, mip, x, y, z, w, h, d);
    vkCmdCopyImageToBuffer(p->cl, r->image, VK_IMAGE_LAYOUT_GENERAL, rb.buffer, 1, &c);
    p->flush();
    if (!p->lost) out.assign(rb.cpu, rb.cpu + size);
    p->destroy(rb);
    if (p->lost) { error = "the GPU stopped answering"; return false; }
    return true;
}

void Device::sync() { p->flush(); }

void Device::reset(const std::string& prefix) {
    p->flush();
    for (auto it = p->resources.begin(); it != p->resources.end();) {
        if (it->first.compare(0, prefix.size(), prefix) != 0) { ++it; continue; }
        p->destroy(it->second);
        it = p->resources.erase(it);
    }
    auto it = p->rts.find(prefix);
    if (it != p->rts.end()) { p->destroy(it->second); p->rts.erase(it); }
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
