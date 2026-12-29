// The path tracer's kernel for D3D12: WGSL (as RINDR's browser built it for the scene) → Tint (tint.exe next to this
// program) → HLSL → locals named like HLSL intrinsics renamed → hardware ray tracing patched in (raycastFirstHit and
// raycastShadow → inline RayQuery on a TLAS at t40, per object its first triangle or box at t41) → DXC (dxc.exe next to
// this program). Tint keeps the WGSL names and puts every binding at register = @binding, space = @group – the bindings
// come from the HLSL.
#pragma once
#include <cstdint>
#include <string>
#include <vector>

namespace kernel {

struct Register {
    char letter = 0;          // b (constant buffer), t (read only), u (read/write), s (sampler)
    uint32_t index = 0;       // = WGSL @binding
    uint32_t space = 0;       // = WGSL @group
    std::string type, name;   // HLSL type ("Texture2DArray<float4>", "ByteAddressBuffer", "cbuffer" …) and WGSL name
};

// where the acceleration structures find their data in the kernel's scene buffers (three-mesh-bvh's packed layout,
// from the kernel's WGSL – it changes with the library and with RINDR's material fields): byte offsets in an object
// record / a material, strides; the vertex stride in 32-bit words (attributeLayout – the position is its first 3)
struct RtLayout {
    uint32_t objectStride = 0, visible = 0, indexOffset = 0, attributesOffset = 0, materialIndex = 0, shadowVisible = 0;
    uint32_t curve = 0;              // RINDR: the record's word 38 (_alignment1) – hair
    uint32_t materialStride = 0, side = 0, transparent = 0, alphaTest = 0, fogVolume = 0;
    uint32_t vertexWords = 0;
};

struct Compiled {
    bool ok = false;
    bool rt = false;                 // hardware ray tracing patched in (TLAS t40, first triangles / boxes t41)
    RtLayout layout;
    std::string error;
    std::vector<uint8_t> dxil;       // Windows: DXIL; Linux: SPIR-V
#ifndef _WIN32
    std::string entry = "main";      // the entry point's name in it
#endif
    std::vector<Register> registers;
    double tintMs = 0, dxcMs = 0;
    bool cached = false;             // from the cache on disk (no Tint, no DXC)
};

// toolDir: where tint.exe and dxc.exe are; rt: patch hardware ray tracing in (when the kernel traces rays). Compiled
// kernels are kept on disk (%LOCALAPPDATA%\RINDR-Render\kernels) – the same WGSL again loads in milliseconds
Compiled compile(const std::string& wgsl, const std::string& toolDir, bool rt);

}  // namespace kernel
