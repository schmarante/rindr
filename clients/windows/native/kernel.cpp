// kernel.h – WGSL → HLSL → DXIL (Windows) or SPIR-V (Linux: clients/linux/native) for the path tracer's megakernel.
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <bcrypt.h>
#include <shlobj.h>
#else
#include <fcntl.h>
#include <pthread.h>
#include <spawn.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>
#include <cstring>
#include <filesystem>
#include "hash.h"
extern char** environ;
#endif
#include <algorithm>
#include <chrono>
#include <cstdio>
#include <fstream>
#include <map>
#include <regex>
#include <set>
#include <sstream>
#include "kernel.h"

namespace kernel {

// test switches (environment, for comparisons): RINDR_RT=0 – no hardware ray tracing at all (the kernel's own BVH code,
// compiled here); RINDR_RT_SHADOWS=0 – shadow rays on the kernel's BVH code
#ifdef _WIN32
static bool envOff(const char* name) {
    char v[8] = {};
    DWORD n = GetEnvironmentVariableA(name, v, sizeof v);
    return n == 1 && v[0] == '0';
}
#else
static bool envOff(const char* name) {
    const char* v = getenv(name);
    return v && v[0] == '0' && !v[1];
}
#endif
static bool rtShadows() {
    static const bool on = !envOff("RINDR_RT_SHADOWS");
    return on;
}
static bool rtAllowed() {
    static const bool on = !envOff("RINDR_RT");
    return on;
}

#ifdef _WIN32
static std::string tempDir() {
    char buf[MAX_PATH];
    GetTempPathA(MAX_PATH, buf);
    std::string dir = std::string(buf) + "rindr-render";
    CreateDirectoryA(dir.c_str(), nullptr);
    return dir;
}
#else
// (for this user only: what is compiled there is run)
static std::string tempDir() {
    static const std::string dir = [] {
        const char* base = getenv("XDG_RUNTIME_DIR");
        std::string t = std::string(base && *base ? base : "/tmp") + "/rindr-accel-XXXXXX";
        return std::string(mkdtemp(t.data()) ? t : "");
    }();
    return dir;
}
#endif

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
#ifdef _WIN32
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
#else
static int run(const std::vector<std::string>& args, std::string& output) {
    const std::string log = tempDir() + "/tool-" + std::to_string((unsigned long)pthread_self()) + ".log";
    posix_spawn_file_actions_t fa;
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0);
    posix_spawn_file_actions_addopen(&fa, 1, log.c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0600);
    posix_spawn_file_actions_adddup2(&fa, 1, 2);
    std::vector<char*> argv;
    for (auto& a : args) argv.push_back(const_cast<char*>(a.c_str()));
    argv.push_back(nullptr);
    pid_t pid = 0;
    const int err = posix_spawn(&pid, argv[0], &fa, nullptr, argv.data(), environ);
    posix_spawn_file_actions_destroy(&fa);
    if (err) { output = "cannot start " + args[0] + ": " + strerror(err); return -1; }
    int status = 0;
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
    output = readText(log);
    unlink(log.c_str());
    return WIFEXITED(status) ? WEXITSTATUS(status) : -1;
}
#endif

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

// --- the scene buffers' layout from the kernel's WGSL (RtLayout): WGSL's host-shareable layout rules for the structs
// of the object records and materials, the vertex stride from bvh_getVertexPosition ---
struct TypeInfo { uint32_t align = 0, size = 0; };

static std::string trim(const std::string& t) {
    size_t a = t.find_first_not_of(" \t\r\n"), b = t.find_last_not_of(" \t\r\n");
    return a == std::string::npos ? "" : t.substr(a, b - a + 1);
}
static uint32_t roundUp(uint32_t align, uint32_t v) { return align ? (v + align - 1) / align * align : v; }

// "name : type" members of a WGSL struct (types may hold commas inside <>) – found by text (std::regex over the whole
// kernel takes seconds)
static bool structMembers(const std::string& w, const std::string& name, std::vector<std::pair<std::string, std::string>>& out) {
    size_t at = 0;
    for (;;) {
        at = w.find("struct " + name, at);
        if (at == std::string::npos) return false;
        size_t after = at + 7 + name.size();
        if ((at == 0 || w[at - 1] == '\n' || w[at - 1] == ' ' || w[at - 1] == '\t') && after < w.size() && (w[after] == ' ' || w[after] == '{')) break;
        at = after;
    }
    size_t open = w.find('{', at), close = open == std::string::npos ? open : w.find('}', open);
    if (close == std::string::npos) return false;
    std::string body = w.substr(open + 1, close - open - 1), part;
    int depth = 0;
    auto flush = [&]() {
        std::string t = trim(part);
        part.clear();
        size_t c = t.find(':');
        if (c != std::string::npos) out.push_back({ trim(t.substr(0, c)), trim(t.substr(c + 1)) });
    };
    for (char ch : body) {
        if (ch == '<') depth++;
        if (ch == '>') depth--;
        if (ch == ',' && depth == 0) flush(); else part += ch;
    }
    flush();
    return !out.empty();
}

static TypeInfo typeInfo(const std::string& w, std::string t);

static TypeInfo structInfo(const std::string& w, const std::string& name, std::map<std::string, uint32_t>* offsets) {
    std::vector<std::pair<std::string, std::string>> members;
    if (!structMembers(w, name, members)) return {};
    TypeInfo s;
    uint32_t at = 0;
    for (auto& [n, t] : members) {
        TypeInfo m = typeInfo(w, t);
        if (!m.size) return {};
        at = roundUp(m.align, at);
        if (offsets) (*offsets)[n] = at;
        at += m.size;
        s.align = std::max(s.align, m.align);
    }
    s.size = roundUp(s.align, at);
    return s;
}

static TypeInfo typeInfo(const std::string& w, std::string t) {
    t = trim(t);
    std::smatch m;
    if (t == "f32" || t == "i32" || t == "u32") return { 4, 4 };
    if (std::regex_match(t, m, std::regex(R"(vec([234])(?:<\s*(?:f32|i32|u32)\s*>|[fiu]))"))) {
        int n = m[1].str()[0] - '0';
        return n == 2 ? TypeInfo{ 8, 8 } : n == 3 ? TypeInfo{ 16, 12 } : TypeInfo{ 16, 16 };
    }
    if (std::regex_match(t, m, std::regex(R"(mat([234])x([234])(?:<\s*f32\s*>|f))"))) {
        int c = m[1].str()[0] - '0', r = m[2].str()[0] - '0';
        uint32_t align = r == 2 ? 8 : 16;
        return { align, c * align };
    }
    if (std::regex_match(t, m, std::regex(R"(array\s*<\s*(.+?)\s*,\s*(\d+)u?\s*>)"))) {
        TypeInfo e = typeInfo(w, m[1].str());
        return { e.align, roundUp(e.align, e.size) * (uint32_t)std::stoul(m[2].str()) };
    }
    if (std::regex_match(t, std::regex(R"(\w+)"))) return structInfo(w, t, nullptr);
    return {};
}

// the element struct of a storage buffer "var<storage, …> name : nameStruct" with "value : array< Element >"
static std::string elementOf(const std::string& w, const std::string& var) {
    for (size_t at = 0; (at = w.find("> " + var + " : ", at)) != std::string::npos; at++) {
        size_t decl = w.rfind("var<storage", at);
        if (decl == std::string::npos || w.find(';', decl) < at) continue;
        size_t from = at + 5 + var.size(), end = w.find(';', from);
        std::string type = trim(w.substr(from, end - from));
        std::vector<std::pair<std::string, std::string>> members;
        if (!structMembers(w, type, members) || members.empty()) return "";
        std::smatch a;
        std::string t = members[0].second;
        if (!std::regex_match(t, a, std::regex(R"(array\s*<\s*(\w+)\s*>)"))) return "";
        return a[1].str();
    }
    return "";
}

static bool rtLayout(const std::string& w, RtLayout& l, std::string& error) {
    std::map<std::string, uint32_t> obj, mat;
    std::string objName = elementOf(w, "bvh_objects"), matName = elementOf(w, "bvh_materials");
    TypeInfo oi = objName.empty() ? TypeInfo{} : structInfo(w, objName, &obj);
    TypeInfo mi = matName.empty() ? TypeInfo{} : structInfo(w, matName, &mat);
    if (!oi.size || !mi.size) { error = "ray tracing: object record or material struct not understood"; return false; }
    for (const char* n : { "visible", "indexOffset", "attributesOffset", "materialIndex", "visibleToShadowRays", "_alignment1" })
        if (!obj.count(n)) { error = std::string("ray tracing: object record without ") + n; return false; }
    for (const char* n : { "side", "transparent", "alphaTest", "fogVolume" })
        if (!mat.count(n)) { error = std::string("ray tracing: material without ") + n; return false; }
    // the vertex stride: "index * <n>u" in bvh_getVertexPosition
    size_t fn = w.find("fn bvh_getVertexPosition("), mul = fn == std::string::npos ? fn : w.find("index * ", fn);
    if (mul == std::string::npos || mul - fn > 600 || !isdigit((unsigned char)w[mul + 8])) {
        error = "ray tracing: vertex stride not found";
        return false;
    }
    l.objectStride = oi.size; l.visible = obj["visible"]; l.indexOffset = obj["indexOffset"]; l.attributesOffset = obj["attributesOffset"];
    l.materialIndex = obj["materialIndex"]; l.shadowVisible = obj["visibleToShadowRays"]; l.curve = obj["_alignment1"];
    l.materialStride = mi.size; l.side = mat["side"]; l.transparent = mat["transparent"]; l.alphaTest = mat["alphaTest"]; l.fogVolume = mat["fogVolume"];
    l.vertexWords = (uint32_t)std::stoul(w.substr(mul + 8, 6));
    return true;
}

// the text of an HLSL function from its signature to its closing brace at the line start
static bool replaceFn(std::string& h, const std::string& sig, const std::string& with, std::string& error) {
    size_t start = h.find(sig);
    if (start == std::string::npos) { error = sig.substr(0, sig.find('(')) + " not found"; return false; }
    size_t end = h.find("\n}\n", start);
    if (end == std::string::npos) { error = "end of " + sig.substr(0, sig.find('(')) + " not found"; return false; }
    h = h.substr(0, start) + with + h.substr(end + 3);
    return true;
}

// raycastFirstHit() and raycastShadow() → inline RayQuery (DXR 1.1). Every candidate the hardware cannot decide goes
// through the kernel's own ray test: a non-opaque triangle (side, alpha, transparency, media, objects hidden from shadow
// rays) through intersectRange / intersectShadowRange(…, ti, 1, …); a box (the leaves of a wool or hair object's own BVH –
// RINDR grew their bounds around the fibres) through the same with the leaf's triangles. Opaque instances (the service
// decides) are accepted by the hardware, back faces of single-sided ones culled by ray flag for the first hit (the other
// instances carry TRIANGLE_CULL_DISABLE; shadow rays hit both sides); an opaque first hit is written from the
// hardware's values (distance, barycentrics – as the kernel's triangle test writes it). A shadow ray
// ends at the first hit that blocks; the partial ones add up their occlusion (each candidate once:
// NO_DUPLICATE_ANYHIT_INVOCATION on the geometries).
static const char RT_FIRST_HIT[] = R"(RaytracingAccelerationStructure rindr_tlas : register(t40);
// per object index: its first triangle (ti) in its BLAS – or, for a BLAS of boxes, the word where its leaves start
// (offset, count per box)
ByteAddressBuffer rindr_rtObjects : register(t41);

uint2 rindr_rtRange(uint o, bool box, uint prim) {
  uint first = rindr_rtObjects.Load(o * 4u);
  if (box) {
    return rindr_rtObjects.Load2((first + prim * 2u) * 4u);
  }
  return uint2(first + prim, 1u);
}

uint rindr_rtIndexOffset(uint o) {
  return bvh_objects.Load(o * @S@u + @IO@u);
}

uint rindr_rtAttributesOffset(uint o) {
  return bvh_objects.Load(o * @S@u + @AO@u);
}

bool raycastFirstHit(Ray shape, inout PathTracerIntersectionResult result) {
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
    bool box = q.CandidateType() == CANDIDATE_PROCEDURAL_PRIMITIVE;
    uint o = q.CandidateInstanceID();
    uint prim = q.CandidatePrimitiveIndex();
    Ray local = shape;
    if (!transformRay(local, o)) {
      continue;
    }
    uint2 range = rindr_rtRange(o, box, prim);
    PathTracerIntersectionResult r = best;
    if (q.CommittedStatus() != COMMITTED_NOTHING && (!r.didHit || q.CommittedRayT() < r.dist)) {
      r.didHit = true;
      r.dist = q.CommittedRayT();
    }
    if (intersectRange(local, range.x, range.y, rindr_rtIndexOffset(o), rindr_rtAttributesOffset(o), r) != 0u) {
      best = r;
      bestSet = true;
      bestObj = o;
      bestPrim = prim;
      if (box) {
        q.CommitProceduralPrimitiveHit(r.dist);
      } else {
        q.CommitNonOpaqueTriangleHit();
      }
    }
  }
  uint cs = q.CommittedStatus();
  if (cs == COMMITTED_NOTHING) {
    resetRayScalar(0u);
    return false;
  }
  uint o = 0u;
  PathTracerIntersectionResult r = result;
  if (cs == COMMITTED_PROCEDURAL_PRIMITIVE_HIT || (bestSet && q.CommittedInstanceID() == bestObj && q.CommittedPrimitiveIndex() == bestPrim)) {
    o = bestObj;
    r = best;
  } else {
    // an opaque triangle the hardware accepted: the result from its values (as the kernel's triangle test writes it –
    // a second test of the triangle here doubled the code the driver compiles at every call site)
    o = q.CommittedInstanceID();
    uint ti = rindr_rtRange(o, false, q.CommittedPrimitiveIndex()).x;
    uint io = rindr_rtIndexOffset(o), ao = rindr_rtAttributesOffset(o);
    uint3 iv = bvh_getTriangleIndices(ti, io);
    float3 a = bvh_getVertexPosition(iv.x, ao), b = bvh_getVertexPosition(iv.y, ao), c = bvh_getVertexPosition(iv.z, ao);
    float3 n = cross(b - a, c - a);
    float det = -dot(q.CommittedObjectRayDirection(), n);
    float2 bc = q.CommittedTriangleBarycentrics();
    r.didHit = true;
    r.dist = q.CommittedRayT();
    r.side = det < 0.0f ? -1.0f : 1.0f;
    r.normal = r.side * normalize(n);
    r.barycoord = float3(1.0f - bc.x - bc.y, bc.x, bc.y);
    r.indices = uint4(iv, ti);
  }
  result = r;
  transformResult(result, o);
  resetRayScalar(o);
  return true;
}
)";
static const char RT_SHADOW[] = R"(bool raycastShadow(Ray shape, inout PathTracerIntersectionResult result) {
  RayDesc rd;
  rd.Origin = shape.origin;
  rd.Direction = shape.direction;
  rd.TMin = 0.0f;
  rd.TMax = shape.maxDist > 0.0f ? shape.maxDist : 1e30f;
  RayQuery<RAY_FLAG_ACCEPT_FIRST_HIT_AND_END_SEARCH> q;
  q.TraceRayInline(rindr_tlas, RAY_FLAG_NONE, 0xFF, rd);
  while (q.Proceed()) {
    bool box = q.CandidateType() == CANDIDATE_PROCEDURAL_PRIMITIVE;
    uint o = q.CandidateInstanceID();
    Ray local = shape;
    if (!transformRay(local, o)) {
      continue;
    }
    uint2 range = rindr_rtRange(o, box, q.CandidatePrimitiveIndex());
    if (intersectShadowRange(local, range.x, range.y, rindr_rtIndexOffset(o), rindr_rtAttributesOffset(o), result) == 3u) {
      q.Abort();
      result.didHit = true;
      result.objectIndex = o;
      resetRayScalar(o);
      return true;
    }
  }
  resetRayScalar(0u);
  if (q.CommittedStatus() == COMMITTED_TRIANGLE_HIT) {
    result.didHit = true;
    result.objectIndex = q.CommittedInstanceID();
    return true;
  }
  return false;
}
)";

static bool patchRt(std::string& h, const RtLayout& l, std::string& error) {
    const std::string S = std::to_string(l.objectStride);
    std::string rt = RT_FIRST_HIT, shadow = RT_SHADOW;
    auto put = [&](std::string& t, const std::string& key, uint32_t v) { for (size_t at; (at = t.find(key)) != std::string::npos;) t.replace(at, key.size(), std::to_string(v)); };
    put(rt, "@S@", l.objectStride);
    put(rt, "@IO@", l.indexOffset);
    put(rt, "@AO@", l.attributesOffset);
    if (!replaceFn(h, "bool raycastFirstHit(Ray shape, inout PathTracerIntersectionResult result) {", rt, error)) return false;
    // (the library's shadow test – in every kernel with lights; when RINDR_RT_SHADOWS=0 it stays on the BVH code)
    if (h.find("bool raycastShadow(Ray shape, inout PathTracerIntersectionResult result) {") != std::string::npos && rtShadows())
        if (!replaceFn(h, "bool raycastShadow(Ray shape, inout PathTracerIntersectionResult result) {", shadow, error)) return false;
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
#ifdef _WIN32
static const char DXC_ARGS[] = "-HV 2018 -O3 -Gis";   // (in the key too)
#else
// (images without a format in the shader: the HLSL does not name the WebGPU format)
// (no -Gis here: it marks every operation NoContraction, the browser's own SPIR-V does not – the driver then rounds
// differently for the two, wool and hair (many fibres, chaotic paths) drift by several percent)
static const char DXC_ARGS[] = "-HV 2018 -O3 -spirv -fspv-target-env=vulkan1.3 -fspv-use-unknown-image-format";
#endif
static const char CACHE_VERSION[] = "rindr-kernel-cache-3";   // 2: shader model 6.5; 3: three-gpu-pathtracer 0.0.30 (layout, shadow rays)

#ifdef _WIN32
static const char TINT[] = "\\tint.exe", DXC[] = "\\dxc.exe", SEP[] = "\\";
#else
static const char TINT[] = "/tint", DXC[] = "/dxc/bin/dxc", SEP[] = "/";
#endif

#ifdef _WIN32
static std::string cacheDir() {
    wchar_t p[MAX_PATH];
    if (FAILED(SHGetFolderPathW(nullptr, CSIDL_LOCAL_APPDATA, nullptr, 0, p))) return "";
    std::wstring dir = std::wstring(p) + L"\\RINDR-Render\\kernels";
    SHCreateDirectoryExW(nullptr, dir.c_str(), nullptr);
    char out[MAX_PATH * 3];
    WideCharToMultiByte(CP_UTF8, 0, dir.c_str(), -1, out, sizeof out, nullptr, nullptr);
    return out;
}
#else
static std::string cacheDir() {
    const char *cache = getenv("XDG_CACHE_HOME"), *home = getenv("HOME");
    if (!(cache && *cache) && !(home && *home)) return "";
    const std::string dir = (cache && *cache ? std::string(cache) : std::string(home) + "/.cache") + "/rindr-render/kernels";
    std::error_code ec;
    std::filesystem::create_directories(dir, ec);
    return ec ? "" : dir;
}
#endif

#ifdef _WIN32
static std::string fileStamp(const std::string& path) {
    WIN32_FILE_ATTRIBUTE_DATA a;
    if (!GetFileAttributesExA(path.c_str(), GetFileExInfoStandard, &a)) return "-";
    return std::to_string(a.nFileSizeLow) + ":" + std::to_string(a.ftLastWriteTime.dwLowDateTime) + ":" + std::to_string(a.ftLastWriteTime.dwHighDateTime);
}
#else
static std::string fileStamp(const std::string& path) {
    struct stat a;
    if (stat(path.c_str(), &a) != 0) return "-";
    return std::to_string(a.st_size) + ":" + std::to_string(a.st_mtim.tv_sec) + ":" + std::to_string(a.st_mtim.tv_nsec);
}
#endif

static std::string cacheKey(const std::string& wgsl, const std::string& toolDir, bool rt) {
    // (the ray tracing patch's text in the key: a changed patch compiles anew)
    std::string in = std::string(CACHE_VERSION) + DXC_ARGS + (rt ? std::string(rtShadows() ? "|rt|" : "|rt-bvh-shadows|") + RT_FIRST_HIT + RT_SHADOW : "|sw|") + fileStamp(toolDir + TINT) + "|" +
                     fileStamp(toolDir + DXC) + "|" + wgsl;
#ifdef _WIN32
    unsigned char hash[32] = {};
    BCryptHash(BCRYPT_SHA256_ALG_HANDLE, nullptr, 0, (PUCHAR)in.data(), (ULONG)in.size(), hash, sizeof hash);
#else
    const std::string digest = hash::sha256(in);
    unsigned char hash[32];
    memcpy(hash, digest.data(), sizeof hash);
#endif
    static const char* hex = "0123456789abcdef";
    std::string out;
    for (unsigned char b : hash) { out += hex[b >> 4]; out += hex[b & 15]; }
    return out;
}

// format: "RKC2", rt (1 byte), register count, per register: letter, index, space, type, name; DXIL size + bytes; the
// ray tracing layout (RtLayout as 32-bit words)
static void put32(std::string& o, uint32_t v) { o.append((const char*)&v, 4); }
static void putStr(std::string& o, const std::string& s) { put32(o, (uint32_t)s.size()); o += s; }

static bool loadCached(const std::string& path, Compiled& c) {
    std::string d = readText(path);
    size_t at = 0;
    auto get32 = [&](uint32_t& v) { if (at + 4 > d.size()) return false; memcpy(&v, d.data() + at, 4); at += 4; return true; };
    auto getStr = [&](std::string& s) { uint32_t n; if (!get32(n) || at + n > d.size()) return false; s.assign(d, at, n); at += n; return true; };
    if (d.size() < 9 || d.compare(0, 4, "RKC2") != 0) return false;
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
    std::string layout;
    if (!getStr(layout) || layout.size() != sizeof c.layout) return false;
    memcpy(&c.layout, layout.data(), sizeof c.layout);
#ifndef _WIN32
    if (!getStr(c.entry)) return false;
#endif
    c.ok = true;
    c.cached = true;
    return true;
}

static void saveCached(const std::string& dir, const std::string& path, const Compiled& c) {
    std::string o = "RKC2";
    o += (char)(c.rt ? 1 : 0);
    put32(o, (uint32_t)c.registers.size());
    for (auto& r : c.registers) { o += r.letter; put32(o, r.index); put32(o, r.space); putStr(o, r.type); putStr(o, r.name); }
    putStr(o, std::string(c.dxil.begin(), c.dxil.end()));
    putStr(o, std::string((const char*)&c.layout, sizeof c.layout));
#ifndef _WIN32
    putStr(o, c.entry);
#endif
#ifdef _WIN32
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
#else
    const std::string tmp = path + ".tmp" + std::to_string(getpid()) + "-" + std::to_string((unsigned long)pthread_self());
    if (!writeFile(tmp, o) || rename(tmp.c_str(), path.c_str()) != 0) { unlink(tmp.c_str()); return; }
    // the oldest beyond CACHE_FILES go
    std::error_code ec;
    std::vector<std::pair<std::filesystem::file_time_type, std::filesystem::path>> files;
    for (auto& e : std::filesystem::directory_iterator(dir, ec)) if (e.path().extension() == ".kernel") files.push_back({ e.last_write_time(ec), e.path() });
    std::sort(files.begin(), files.end());
    for (size_t i = 0; i + CACHE_FILES < files.size(); i++) std::filesystem::remove(files[i].second, ec);
#endif
}

static Compiled compileFresh(const std::string& wgsl, const std::string& toolDir, bool rt);

Compiled compile(const std::string& wgsl, const std::string& toolDir, bool rt) {
    rt = rt && rtAllowed();
    const std::string dir = cacheDir();
    const std::string path = dir.empty() ? "" : dir + SEP + cacheKey(wgsl, toolDir, rt) + ".kernel";
    Compiled c;
    if (!path.empty() && loadCached(path, c)) {
        // (used: its date marks it as recent for the clean-up)
#ifdef _WIN32
        HANDLE h = CreateFileA(path.c_str(), FILE_WRITE_ATTRIBUTES, FILE_SHARE_READ, nullptr, OPEN_EXISTING, 0, nullptr);
        if (h != INVALID_HANDLE_VALUE) { FILETIME now; GetSystemTimeAsFileTime(&now); SetFileTime(h, nullptr, nullptr, &now); CloseHandle(h); }
#else
        utimensat(AT_FDCWD, path.c_str(), nullptr, 0);
#endif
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
#ifdef _WIN32
    std::string base = dir + "\\kernel-" + std::to_string(GetCurrentProcessId()) + "-" + std::to_string(GetCurrentThreadId());
#else
    if (dir.empty()) { c.error = "no folder for temporary files"; return c; }
    std::string base = dir + "/kernel-" + std::to_string((unsigned long)pthread_self());
#endif
    if (!writeFile(base + ".wgsl", wgsl)) { c.error = "cannot write " + base + ".wgsl"; return c; }
    std::string out;
    auto t0 = clock::now();
    // shader model 6.5 (ray query – DXR 1.1): Windows 10's D3D12 knows it, 6.6 only Windows 11's. Tint offers 6.4 or 6.6
    // – the pathtracer's HLSL is the same for both (checked: all kernels), 6.4 keeps it from using anything newer
#ifdef _WIN32
    int code = run("\"" + toolDir + "\\tint.exe\" --format hlsl --hlsl-shader-model 6.4 --disable-robustness true -o \"" + base + ".hlsl\" \"" + base + ".wgsl\"", out);
#else
    int code = run({ toolDir + TINT, "--format", "hlsl", "--hlsl-shader-model", "6.4", "--disable-robustness", "true", "-o", base + ".hlsl", base + ".wgsl" }, out);
#endif
    c.tintMs = std::chrono::duration<double, std::milli>(clock::now() - t0).count();
    if (code != 0) { c.error = "tint: " + out; return c; }
    std::string h = readText(base + ".hlsl");
    h.erase(std::remove(h.begin(), h.end(), '\r'), h.end());
    h = renameShadowing(h);
    c.rt = rt && h.find("bool raycastFirstHit(") != std::string::npos;
    if (c.rt && (!rtLayout(wgsl, c.layout, c.error) || !patchRt(h, c.layout, c.error))) return c;
    c.registers = reflect(h);
    // the entry point: the function after [numthreads(…)]
    std::string entry = "main";
    {
        std::smatch m;
        std::regex e(R"(\[numthreads\([^\)]*\)\]\s*void\s+(\w+)\s*\()");
        if (std::regex_search(h, m, e)) entry = m[1].str();
    }
#ifndef _WIN32
    c.entry = entry;
#endif
    writeFile(base + "-final.hlsl", h);
    t0 = clock::now();
    // (DXC_ARGS -Gis: IEEE strictness, as the browser compiles it – without, DXC's fast float math let hair (many fibres,
    // chaotic paths) drift: 3.7 % mean difference to the browser's picture, 0.13 % brighter; with it 1.2 % and the same
    // brightness – simple scenes 5–8 % slower)
#ifdef _WIN32
    code = run("\"" + toolDir + "\\dxc.exe\" -T cs_6_5 -E " + entry + " " + DXC_ARGS + " -Fo \"" + base + ".dxil\" \"" + base + "-final.hlsl\"", out);
#else
    std::vector<std::string> dxc = { toolDir + DXC, "-T", "cs_6_5", "-E", entry };
    { std::istringstream args(DXC_ARGS); for (std::string a; args >> a;) dxc.push_back(a); }
    dxc.insert(dxc.end(), { "-Fo", base + ".dxil", base + "-final.hlsl" });
    code = run(dxc, out);
#endif
    c.dxcMs = std::chrono::duration<double, std::milli>(clock::now() - t0).count();
    if (code != 0) { c.error = "dxc: " + out.substr(0, 4000); return c; }
    std::string bin = readText(base + ".dxil");
    c.dxil.assign(bin.begin(), bin.end());
    c.ok = !c.dxil.empty();
    if (!c.ok) c.error = "dxc wrote nothing";
    return c;
}

}  // namespace kernel
