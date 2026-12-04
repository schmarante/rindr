// The path tracer's kernel for D3D12: WGSL (as RINDR's browser built it for the scene) → Tint (tint.exe next to this
// program) → HLSL → locals named like HLSL intrinsics renamed → hardware ray tracing patched in (raycastFirstHit →
// inline RayQuery on a TLAS at t40, first triangle per object at t41) → DXC (dxc.exe next to this program). Tint keeps
// the WGSL names and puts every binding at register = @binding, space = @group – the bindings come from the HLSL.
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

struct Compiled {
    bool ok = false;
    bool rt = false;                 // hardware ray tracing patched in (TLAS t40, first triangles t41)
    std::string error;
    std::vector<uint8_t> dxil;
    std::vector<Register> registers;
    double tintMs = 0, dxcMs = 0;
    bool cached = false;             // from the cache on disk (no Tint, no DXC)
};

// toolDir: where tint.exe and dxc.exe are; rt: patch hardware ray tracing in (when the kernel traces rays). Compiled
// kernels are kept on disk (%LOCALAPPDATA%\RINDR-Render\kernels) – the same WGSL again loads in milliseconds
Compiled compile(const std::string& wgsl, const std::string& toolDir, bool rt);

}  // namespace kernel
