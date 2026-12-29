// rt-scene.h – what the hardware ray tracing structures need, read from the kernel's own scene data (three-mesh-bvh's
// packed buffers: nodes 64 bytes; object records, materials and the vertex stride as the kernel's WGSL lays them out –
// kernel::RtLayout; one geometry buffer with an index block and a vertex block per geometry, triangle and vertex indices
// relative to them). A BLAS per distinct triangle range of a geometry (instances share it), boxes for wool and hair
// objects: the leaves of their own BVH (RINDR grows those bounds around the fibres – the kernel tests the leaf's
// triangles). No graphics API in here: used by the Vulkan side (clients/linux/native/gpu_vk.cpp); gpu.cpp (D3D12) still
// has this code of its own in Impl::buildRt – a change belongs in both.
#pragma once
#include <algorithm>
#include <array>
#include <cstdint>
#include <cstring>
#include <map>
#include <string>
#include <vector>
#include "kernel.h"

namespace rtscene {

struct Blas {
    uint64_t indexByte = 0, vertexByte = 0;   // where the range's indices and its geometry's vertices start in bvh_geometry
    uint32_t triangles = 0, vertices = 0;
    std::vector<float> boxes;                 // 6 floats per box (then no triangles)
};
struct Instance {
    float transform[3][4];
    uint32_t object = 0, blas = 0;
    bool opaque = false, cullDisable = false;
};
struct Scene {
    std::vector<Blas> blas;
    std::vector<Instance> instances;
    std::vector<uint32_t> table;   // t41: per object its first triangle, or where its boxes' leaves (offset, count) start
};

/** cpu: bvh_nodes, bvh_objects, bvh_geometry, bvh_materials */
inline bool read(const std::vector<uint8_t> (&cpu)[4], const kernel::RtLayout& L, Scene& out, std::string& error) {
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
    // (a buffer still empty or cut off must not send the walk in circles)
    const size_t nodeCount = nodes.size() / 64;
    size_t visited = 0;
    std::vector<Item> stack = { { 0, {}, false } };
    while (!stack.empty()) {
        Item it = stack.back(); stack.pop_back();
        if (it.n >= nodeCount || ++visited > nodeCount) { error = "ray tracing: the scene's BVH is not complete"; return false; }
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
        visited = 0;
        while (!st.empty()) {
            Item it = st.back(); st.pop_back();
            if (it.n >= nodeCount || ++visited > nodeCount) { error = "ray tracing: an object's BVH is not complete"; return false; }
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
    struct Part { uint32_t io, ao, first, count; int boxesOf = -1; };
    std::vector<Part> blasList;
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
    out.table.assign(std::max(objectCount, 1u), 0);
    for (auto& b : blasList) {
        Blas o;
        if (b.boxesOf >= 0) {
            out.table[b.boxesOf] = (uint32_t)out.table.size();
            for (auto& leaf : objRange[(uint32_t)b.boxesOf].leaves) {
                o.boxes.insert(o.boxes.end(), leaf.begin(), leaf.begin() + 6);
                uint32_t off, cnt;
                memcpy(&off, &leaf[6], 4); memcpy(&cnt, &leaf[7], 4);
                out.table.push_back(off); out.table.push_back(cnt);
            }
        } else {
            // the vertices this range uses: the block's start up to the highest index
            uint32_t maxIndex = 0;
            for (uint64_t i = ((uint64_t)b.io + (uint64_t)b.first * 3) * 4, e = ((uint64_t)b.io + ((uint64_t)b.first + b.count) * 3) * 4; i < e; i += 4)
                maxIndex = std::max(maxIndex, u32(geo, i));
            o.indexByte = ((uint64_t)b.io + (uint64_t)b.first * 3) * 4;
            o.vertexByte = (uint64_t)b.ao * 4;
            o.triangles = b.count; o.vertices = maxIndex + 1;
            if (o.indexByte + (uint64_t)b.count * 12 > geo.size() || o.vertexByte + ((uint64_t)maxIndex * L.vertexWords + 3) * 4 > geo.size()) {
                error = "ray tracing: triangles outside of the geometry buffer";
                return false;
            }
        }
        out.blas.push_back(std::move(o));
    }
    for (auto& [oi, slot] : blasOfObject) {
        if (rec(oi, L.visible) == 0) continue;   // invisible (also raster-only meshes: RINDR clears the word)
        if (blasList[slot].boxesOf < 0) out.table[oi] = blasList[slot].first;
        size_t mb = matOf(oi);
        // opaque: no per-triangle checks but the side – single-sided ones culled by the hardware for the first hit (the
        // default winding of DXR and Vulkan matches the kernel's side test); not: alpha, transparency, media and RINDR's
        // volume kinds (fogVolume), objects hidden from shadow rays, boxes
        float side = f32(mat, mb + L.side);
        Instance d;
        d.opaque = blasList[slot].boxesOf < 0 && (side == 0.0f || side == 1.0f) && (int)u32(mat, mb + L.transparent) == 0 &&
                   f32(mat, mb + L.alphaTest) <= 0.0f && (int)u32(mat, mb + L.fogVolume) == 0 && rec(oi, L.shadowVisible) != 0;
        d.cullDisable = !d.opaque || side == 0.0f;
        for (int i = 0; i < 3; i++) for (int j = 0; j < 4; j++) d.transform[i][j] = f32(xf, (size_t)oi * L.objectStride + (j * 4 + i) * 4);
        d.object = oi; d.blas = slot;
        out.instances.push_back(d);
    }
    return true;
}

}  // namespace rtscene
