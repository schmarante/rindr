// kernel.h – WGSL → HLSL → DXIL for the path tracer's megakernel.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <bcrypt.h>
#include <shlobj.h>
#include <algorithm>
#include <chrono>
#include <cstdio>
#include <fstream>
#include <regex>
#include <set>
#include <sstream>
#include "kernel.h"

namespace kernel {

static std::string tempDir() {
    char buf[MAX_PATH];
    GetTempPathA(MAX_PATH, buf);
    std::string dir = std::string(buf) + "rindr-render";
    CreateDirectoryA(dir.c_str(), nullptr);
    return dir;
}

static bool writeFile(const std::string& path, const std::string& text) {
    std::ofstream f(path, std::ios::binary);
    f.write(text.data(), (std::streamsize)text.size());
    return (bool)f;
}

static std::string readText(const std::string& path) {
    std::ifstream f(path, std::ios::binary);
    std::stringstream s;
    s << f.rdbuf();
    return s.str();
}

// runs a program, its output (stdout + stderr) into `output`; exit code
static int run(const std::string& cmd, std::string& output) {
    std::string log = tempDir() + "\\tool-" + std::to_string(GetCurrentThreadId()) + ".log";
    SECURITY_ATTRIBUTES sa = { sizeof sa, nullptr, TRUE };
    HANDLE out = CreateFileA(log.c_str(), GENERIC_WRITE, FILE_SHARE_READ, &sa, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    STARTUPINFOA si = { sizeof si };
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdOutput = si.hStdError = out;
    si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    PROCESS_INFORMATION pi = {};
    std::string line = cmd;
    BOOL ok = CreateProcessA(nullptr, line.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi);
    if (!ok) { CloseHandle(out); output = "cannot start: " + cmd; return -1; }
    WaitForSingleObject(pi.hProcess, INFINITE);
    DWORD code = 1;
    GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(pi.hProcess);
    CloseHandle(pi.hThread);
    CloseHandle(out);
    output = readText(log);
    DeleteFileA(log.c_str());
    return (int)code;
}

// locals that carry the name of an HLSL intrinsic shadow it – DXC then rejects the call (`float sign = … sign(x)`):
// every use of such a name that is not a call and not a member is renamed
static std::string renameShadowing(const std::string& h) {
    static const char* names[] = { "sign", "abs", "min", "max", "clamp", "lerp", "step", "length", "distance", "dot", "cross",
        "normalize", "reflect", "refract", "frac", "floor", "ceil", "round", "exp", "exp2", "log", "log2", "pow", "sqrt", "rsqrt",
        "saturate", "sin", "cos", "tan", "asin", "acos", "atan", "atan2", "any", "all", "select", "mad", "fmod", "trunc", "smoothstep",
        "degrees", "radians", "determinant", "transpose", "mul", "ddx", "ddy", "fwidth", "isnan", "isinf", "countbits", "firstbithigh",
        "firstbitlow", "reversebits", "asfloat", "asuint", "asint", "f16tof32", "f32tof16", "noise", "rcp", "modf", "frexp", "ldexp" };
    std::set<std::string> intrinsic(std::begin(names), std::end(names));
    auto isId = [](char c) { return isalnum((unsigned char)c) || c == '_'; };
    // which of them are declared as values somewhere ("<type> name =")
    std::set<std::string> shadowed;
    {
        std::regex decl(R"(\b(?:float|int|uint|bool|half|min16float|float[234]|int[234]|uint[234]|bool[234]|float[234]x[234])\s+([A-Za-z_]\w*)\s*=)");
        for (auto it = std::sregex_iterator(h.begin(), h.end(), decl); it != std::sregex_iterator(); ++it)
            if (intrinsic.count((*it)[1].str())) shadowed.insert((*it)[1].str());
    }
    if (shadowed.empty()) return h;
    std::string out;
    out.reserve(h.size() + 256);
    size_t i = 0;
    while (i < h.size()) {
        if (!isId(h[i]) || (i > 0 && isId(h[i - 1]))) { out += h[i++]; continue; }
        size_t j = i;
        while (j < h.size() && isId(h[j])) j++;
        std::string id = h.substr(i, j - i);
        if (shadowed.count(id)) {
            size_t k = j;
            while (k < h.size() && (h[k] == ' ' || h[k] == '\t')) k++;
            size_t b = i;
            while (b > 0 && (h[b - 1] == ' ' || h[b - 1] == '\t')) b--;
            bool call = k < h.size() && h[k] == '(';
            bool member = b > 0 && h[b - 1] == '.';
            out += call || member ? id : id + "_rindr";
        } else out += id;
        i = j;
    }
    return out;
}

// raycastFirstHit() → inline RayQuery (DXR 1.1). Every candidate the hardware cannot decide (non-opaque triangles: side,
// alpha, transparency; procedural boxes of wool and hair) goes through the kernel's own triangle routine
// intersectRange(…, ti, 1, …); opaque instances (the service decides) are accepted by the hardware, back faces culled by
// ray flag (single-sided opaque instances; the others carry TRIANGLE_CULL_DISABLE); the final hit is evaluated once.
// Measured: identical images to the software path, sample scene 3.5×, a large CAD model ~12× faster.
static bool patchRt(std::string& h, std::string& error) {
    const std::string sig = "bool raycastFirstHit(Ray shape, inout PathTracerIntersectionResult result) {";
    size_t start = h.find(sig);
    if (start == std::string::npos) { error = "raycastFirstHit not found"; return false; }
    size_t end = h.find("\n}\n", start);
    if (end == std::string::npos) { error = "end of raycastFirstHit not found"; return false; }
    end += 3;
    const char* rt = R"(RaytracingAccelerationStructure rindr_tlas : register(t40);
ByteAddressBuffer rindr_rtObjects : register(t41);   // per object index: first triangle (ti) of its BLAS

bool raycastFirstHit(Ray shape, inout PathTracerIntersectionResult result) {
  initFirstHitCull();
  RayDesc rd;
  rd.Origin = shape.origin;
  rd.Direction = shape.direction;
  rd.TMin = 0.0f;
  rd.TMax = shape.maxDist > 0.0f ? shape.maxDist : 1e30f;
  RayQuery<RAY_FLAG_NONE> q;
  q.TraceRayInline(rindr_tlas, RAY_FLAG_CULL_BACK_FACING_TRIANGLES, 0xFF, rd);
  PathTracerIntersectionResult best = result;
  bool bestSet = false;
  uint bestObj = 0u, bestPrim = 0u;
  while (q.Proceed()) {
    uint ct = q.CandidateType();
    uint o = q.CandidateInstanceID();
    uint prim = q.CandidatePrimitiveIndex();
    Ray local = shape;
    transformRay(local, o);
    uint ti = rindr_rtObjects.Load(o * 4u) + prim;
    PathTracerIntersectionResult r = best;
    if (q.CommittedStatus() != COMMITTED_NOTHING && (!r.didHit || q.CommittedRayT() < r.dist)) {
      r.didHit = true;
      r.dist = q.CommittedRayT();
    }
    if (intersectRange(local, ti, 1u, r)) {
      best = r;
      bestSet = true;
      bestObj = o;
      bestPrim = prim;
      if (ct == CANDIDATE_PROCEDURAL_PRIMITIVE) {
        q.CommitProceduralPrimitiveHit(r.dist);
      } else {
        q.CommitNonOpaqueTriangleHit();
      }
    }
  }
  uint cs = q.CommittedStatus();
  if (cs == COMMITTED_NOTHING) {
    return false;
  }
  uint o = 0u;
  PathTracerIntersectionResult r = (PathTracerIntersectionResult)0;
  if (cs == COMMITTED_PROCEDURAL_PRIMITIVE_HIT || (bestSet && q.CommittedInstanceID() == bestObj && q.CommittedPrimitiveIndex() == bestPrim)) {
    o = bestObj;
    r = best;
  } else {
    o = q.CommittedInstanceID();
    uint ti = rindr_rtObjects.Load(o * 4u) + q.CommittedPrimitiveIndex();
    Ray local = shape;
    transformRay(local, o);
    r.occlusion = result.occlusion;
    r.skippedOcclusion = result.skippedOcclusion;
    if (!intersectRange(local, ti, 1u, r)) {
      // (edge of a triangle: hardware hit, software test just outside) – the hardware's values
      uint i0 = bvh_index.Load(ti * 12u), i1 = bvh_index.Load(ti * 12u + 4u), i2 = bvh_index.Load(ti * 12u + 8u);
      float3 a = asfloat(bvh_attributes.Load3(i0 * 80u)), b = asfloat(bvh_attributes.Load3(i1 * 80u)), c = asfloat(bvh_attributes.Load3(i2 * 80u));
      float3 n = cross(b - a, c - a);
      float det = -dot(local.direction, n);
      float2 bc = q.CommittedTriangleBarycentrics();
      r.didHit = true;
      r.dist = q.CommittedRayT();
      r.side = det < 0.0f ? -1.0f : 1.0f;
      r.normal = r.side * normalize(n);
      r.barycoord = float3(1.0f - bc.x - bc.y, bc.x, bc.y);
      r.indices = uint4(i0, i1, i2, ti);
    }
  }
  result = r;
  transformResult(result, o);
  resetRayScalar(o);
  return true;
}
)";
    h = h.substr(0, start) + rt + h.substr(end);
    return true;
}

static std::vector<Register> reflect(const std::string& h) {
    std::vector<Register> regs;
    std::regex re(R"(^\s*(.+?)\s+(\w+)\s*:\s*register\(\s*([tubs])(\d+)\s*(?:,\s*space(\d+))?\s*\))");
    std::istringstream lines(h);
    for (std::string line; std::getline(lines, line);) {
        std::smatch m;
        if (!std::regex_search(line, m, re)) continue;
        Register r;
        r.type = m[1].str();
        r.name = m[2].str();
        if (r.name.rfind("cbuffer_", 0) == 0) r.name = r.name.substr(8);
        r.letter = m[3].str()[0];
        r.index = (uint32_t)std::stoul(m[4].str());
        r.space = m[5].matched ? (uint32_t)std::stoul(m[5].str()) : 0;
        regs.push_back(r);
    }
    return regs;
}

// --- compiled kernels on disk (%LOCALAPPDATA%\RINDR-Render\kernels): the megakernel of a scene compiles once (Tint +
// DXC: seconds), later starts load it. Key: SHA-256 of the WGSL, the ray tracing patch, this cache format and the tools
// (size + date of tint.exe / dxc.exe – an update compiles anew). At most CACHE_FILES kernels, the oldest go. ---
static const int CACHE_FILES = 64;
static const char CACHE_VERSION[] = "rindr-kernel-cache-2";   // 2: shader model 6.5

static std::string cacheDir() {
    wchar_t p[MAX_PATH];
    if (FAILED(SHGetFolderPathW(nullptr, CSIDL_LOCAL_APPDATA, nullptr, 0, p))) return "";
    std::wstring dir = std::wstring(p) + L"\\RINDR-Render\\kernels";
    SHCreateDirectoryExW(nullptr, dir.c_str(), nullptr);
    char out[MAX_PATH * 3];
    WideCharToMultiByte(CP_UTF8, 0, dir.c_str(), -1, out, sizeof out, nullptr, nullptr);
    return out;
}

static std::string fileStamp(const std::string& path) {
    WIN32_FILE_ATTRIBUTE_DATA a;
    if (!GetFileAttributesExA(path.c_str(), GetFileExInfoStandard, &a)) return "-";
    return std::to_string(a.nFileSizeLow) + ":" + std::to_string(a.ftLastWriteTime.dwLowDateTime) + ":" + std::to_string(a.ftLastWriteTime.dwHighDateTime);
}

static std::string cacheKey(const std::string& wgsl, const std::string& toolDir, bool rt) {
    std::string in = std::string(CACHE_VERSION) + (rt ? "|rt|" : "|sw|") + fileStamp(toolDir + "\\tint.exe") + "|" +
                     fileStamp(toolDir + "\\dxc.exe") + "|" + wgsl;
    unsigned char hash[32] = {};
    BCryptHash(BCRYPT_SHA256_ALG_HANDLE, nullptr, 0, (PUCHAR)in.data(), (ULONG)in.size(), hash, sizeof hash);
    static const char* hex = "0123456789abcdef";
    std::string out;
    for (unsigned char b : hash) { out += hex[b >> 4]; out += hex[b & 15]; }
    return out;
}

// format: "RKC1", rt (1 byte), register count, per register: letter, index, space, type, name; DXIL size + bytes
static void put32(std::string& o, uint32_t v) { o.append((const char*)&v, 4); }
static void putStr(std::string& o, const std::string& s) { put32(o, (uint32_t)s.size()); o += s; }

static bool loadCached(const std::string& path, Compiled& c) {
    std::string d = readText(path);
    size_t at = 0;
    auto get32 = [&](uint32_t& v) { if (at + 4 > d.size()) return false; memcpy(&v, d.data() + at, 4); at += 4; return true; };
    auto getStr = [&](std::string& s) { uint32_t n; if (!get32(n) || at + n > d.size()) return false; s.assign(d, at, n); at += n; return true; };
    if (d.size() < 9 || d.compare(0, 4, "RKC1") != 0) return false;
    at = 4;
    c.rt = d[at++] != 0;
    uint32_t n;
    if (!get32(n) || n > 4096) return false;
    c.registers.resize(n);
    for (auto& r : c.registers) {
        if (at >= d.size()) return false;
        r.letter = d[at++];
        if (!get32(r.index) || !get32(r.space) || !getStr(r.type) || !getStr(r.name)) return false;
    }
    std::string dxil;
    if (!getStr(dxil) || dxil.empty()) return false;
    c.dxil.assign(dxil.begin(), dxil.end());
    c.ok = true;
    c.cached = true;
    return true;
}

static void saveCached(const std::string& dir, const std::string& path, const Compiled& c) {
    std::string o = "RKC1";
    o += (char)(c.rt ? 1 : 0);
    put32(o, (uint32_t)c.registers.size());
    for (auto& r : c.registers) { o += r.letter; put32(o, r.index); put32(o, r.space); putStr(o, r.type); putStr(o, r.name); }
    putStr(o, std::string(c.dxil.begin(), c.dxil.end()));
    std::string tmp = path + ".tmp" + std::to_string(GetCurrentThreadId());
    if (!writeFile(tmp, o) || !MoveFileExA(tmp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING)) { DeleteFileA(tmp.c_str()); return; }
    // the oldest beyond CACHE_FILES go
    std::vector<std::pair<uint64_t, std::string>> files;
    WIN32_FIND_DATAA f;
    HANDLE h = FindFirstFileA((dir + "\\*.kernel").c_str(), &f);
    if (h == INVALID_HANDLE_VALUE) return;
    do files.push_back({ ((uint64_t)f.ftLastWriteTime.dwHighDateTime << 32) | f.ftLastWriteTime.dwLowDateTime, f.cFileName });
    while (FindNextFileA(h, &f));
    FindClose(h);
    if ((int)files.size() <= CACHE_FILES) return;
    std::sort(files.begin(), files.end());
    for (size_t i = 0; i + CACHE_FILES < files.size(); i++) DeleteFileA((dir + "\\" + files[i].second).c_str());
}

static Compiled compileFresh(const std::string& wgsl, const std::string& toolDir, bool rt);

Compiled compile(const std::string& wgsl, const std::string& toolDir, bool rt) {
    const std::string dir = cacheDir();
    const std::string path = dir.empty() ? "" : dir + "\\" + cacheKey(wgsl, toolDir, rt) + ".kernel";
    Compiled c;
    if (!path.empty() && loadCached(path, c)) {
        // (used: its date marks it as recent for the clean-up)
        HANDLE h = CreateFileA(path.c_str(), FILE_WRITE_ATTRIBUTES, FILE_SHARE_READ, nullptr, OPEN_EXISTING, 0, nullptr);
        if (h != INVALID_HANDLE_VALUE) { FILETIME now; GetSystemTimeAsFileTime(&now); SetFileTime(h, nullptr, nullptr, &now); CloseHandle(h); }
        return c;
    }
    c = compileFresh(wgsl, toolDir, rt);
    if (c.ok && !path.empty()) saveCached(dir, path, c);
    return c;
}

static Compiled compileFresh(const std::string& wgsl, const std::string& toolDir, bool rt) {
    Compiled c;
    using clock = std::chrono::steady_clock;
    std::string dir = tempDir();
    std::string base = dir + "\\kernel-" + std::to_string(GetCurrentProcessId()) + "-" + std::to_string(GetCurrentThreadId());
    if (!writeFile(base + ".wgsl", wgsl)) { c.error = "cannot write " + base + ".wgsl"; return c; }
    std::string out;
    auto t0 = clock::now();
    // shader model 6.5 (ray query – DXR 1.1): Windows 10's D3D12 knows it, 6.6 only Windows 11's. Tint offers 6.4 or 6.6
    // – the pathtracer's HLSL is the same for both (checked: all kernels), 6.4 keeps it from using anything newer
    int code = run("\"" + toolDir + "\\tint.exe\" --format hlsl --hlsl-shader-model 6.4 --disable-robustness true -o \"" + base + ".hlsl\" \"" + base + ".wgsl\"", out);
    c.tintMs = std::chrono::duration<double, std::milli>(clock::now() - t0).count();
    if (code != 0) { c.error = "tint: " + out; return c; }
    std::string h = readText(base + ".hlsl");
    h.erase(std::remove(h.begin(), h.end(), '\r'), h.end());
    h = renameShadowing(h);
    c.rt = rt && h.find("bool raycastFirstHit(") != std::string::npos;
    if (c.rt && !patchRt(h, c.error)) return c;
    c.registers = reflect(h);
    // the entry point: the function after [numthreads(…)]
    std::string entry = "main";
    {
        std::smatch m;
        std::regex e(R"(\[numthreads\([^\)]*\)\]\s*void\s+(\w+)\s*\()");
        if (std::regex_search(h, m, e)) entry = m[1].str();
    }
    writeFile(base + "-final.hlsl", h);
    t0 = clock::now();
    code = run("\"" + toolDir + "\\dxc.exe\" -T cs_6_5 -E " + entry + " -HV 2018 -O3 -Fo \"" + base + ".dxil\" \"" + base + "-final.hlsl\"", out);
    c.dxcMs = std::chrono::duration<double, std::milli>(clock::now() - t0).count();
    if (code != 0) { c.error = "dxc: " + out.substr(0, 4000); return c; }
    std::string bin = readText(base + ".dxil");
    c.dxil.assign(bin.begin(), bin.end());
    c.ok = !c.dxil.empty();
    if (!c.ok) c.error = "dxc wrote nothing";
    return c;
}

}  // namespace kernel
