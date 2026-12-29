#!/usr/bin/env bash
# build.sh – builds the HQ accelerator for Linux into clients/linux/accel/ (not in git): rindr-accel, tint, dxc/, the licenses
# of the two tools. rindr-render.py finds it there. Nothing gets installed on the system; everything downloaded stays in the
# build folder. Needs g++ (or CXX=clang++), git, Python 3 with venv, curl, tar; the first run takes a while (Tint).
#   native/build.sh [build folder]        (default ~/.cache/rindr-build)
set -euo pipefail
here="$(dirname "$(readlink -f "$0")")"
shared="$here/../../windows/native"
out="$here/../accel"
root="${1:-${XDG_CACHE_HOME:-$HOME/.cache}/rindr-build}"
# Tint (WGSL → HLSL) from Dawn at a fixed state – a new one only after comparing pictures; its Vulkan headers serve here too
DAWN=1c7391e21307ebc4c5404448b28b7fbe143e2548
# the shader compiler's own Linux release (HLSL → SPIR-V)
DXC=https://github.com/microsoft/DirectXShaderCompiler/releases/download/v1.10.2611/linux_dxc_2026_11_25.x86_x64.tar.gz
DXC_SHA=71ee050836a94a9086dd8dfae37c7aa82e7bec55743f4601c3c38d6fb648f005
mkdir -p "$root" "$out"
root="$(readlink -f "$root")"
cd "$root"

if [ ! -x venv/bin/cmake ] || [ ! -x venv/bin/ninja ]; then
    python3 -m venv venv
    venv/bin/python -m pip install --quiet cmake ninja
fi
export PATH="$root/venv/bin:$PATH"

if [ "$(git -C dawn rev-parse HEAD 2>/dev/null || true)" != "$DAWN" ]; then
    [ -d dawn/.git ] || git init --quiet dawn
    git -C dawn fetch --quiet --depth 1 https://dawn.googlesource.com/dawn "$DAWN"
    git -C dawn checkout --quiet --force FETCH_HEAD
fi
# only the WGSL reader and the HLSL/SPIR-V writers, no GPU backends, no tests (as windows/tint/build-tint.bat)
cmake -S dawn -B build-tint -G Ninja -DCMAKE_BUILD_TYPE=Release \
    -DDAWN_FETCH_DEPENDENCIES=ON -DDAWN_BUILD_SAMPLES=OFF -DDAWN_BUILD_TESTS=OFF -DDAWN_BUILD_BENCHMARKS=OFF \
    -DDAWN_ENABLE_VULKAN=OFF -DDAWN_ENABLE_NULL=OFF -DDAWN_ENABLE_DESKTOP_GL=OFF -DDAWN_ENABLE_OPENGLES=OFF \
    -DDAWN_USE_GLFW=OFF -DDAWN_USE_X11=OFF -DDAWN_USE_WAYLAND=OFF -DDAWN_BUILD_PROTOBUF=OFF \
    -DTINT_BUILD_IR_BINARY=OFF -DTINT_BUILD_TESTS=OFF -DTINT_BUILD_BENCHMARKS=OFF \
    -DTINT_BUILD_CMD_TOOLS=ON -DTINT_BUILD_WGSL_READER=ON -DTINT_BUILD_WGSL_WRITER=ON \
    -DTINT_BUILD_HLSL_WRITER=ON -DTINT_BUILD_SPV_WRITER=ON -DTINT_BUILD_SPV_READER=OFF \
    -DTINT_BUILD_GLSL_WRITER=OFF -DTINT_BUILD_GLSL_VALIDATOR=OFF -DTINT_BUILD_MSL_WRITER=OFF -DTINT_BUILD_NULL_WRITER=OFF > cmake.log
# (one core stays free: the computer remains usable meanwhile)
cores=$(nproc)
cmake --build build-tint --target tint_cmd_tint_cmd -j "$(( cores > 1 ? cores - 1 : 1 ))"

if [ ! -x dxc/bin/dxc ]; then
    curl -fL --progress-bar -o dxc.tar.gz "$DXC"
    echo "$DXC_SHA  dxc.tar.gz" | sha256sum --check --quiet
    mkdir -p dxc
    tar -xzf dxc.tar.gz -C dxc
fi

"${CXX:-g++}" -std=c++17 -O2 -Wall -Wextra -Wno-missing-field-initializers -Wno-array-bounds -Wno-restrict \
    -I dawn/third_party/vulkan-headers/src/include -o "$out/rindr-accel.new" \
    "$here/rindr-accel.cpp" "$here/gpu_vk.cpp" "$shared/kernel.cpp" "$shared/service.cpp" "$shared/ws.cpp" -ldl -lpthread
strip "$out/rindr-accel.new"
mv -f "$out/rindr-accel.new" "$out/rindr-accel"   # (a running one keeps its file)
install -m 755 build-tint/tint "$out/tint"
install -m 644 dawn/LICENSE "$out/LICENSE-tint.txt"
mkdir -p "$out/dxc/bin" "$out/dxc/lib"
install -m 755 dxc/bin/dxc "$out/dxc/bin/dxc"
install -m 755 dxc/lib/libdxcompiler.so "$out/dxc/lib/libdxcompiler.so"
install -m 644 dxc/LICENSE-*.txt "$out/dxc/"
echo "built: $(readlink -f "$out")/rindr-accel"
