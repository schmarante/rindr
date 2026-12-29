#!/usr/bin/env bash
# build-linux.sh – builds RINDR-Render.exe on Linux into this folder (clients/windows), with the accelerator's tools beside it:
# tint.exe, dxc.exe, dxcompiler.dll, dxil.dll, WebView2Loader.dll. A portable cross compiler (LLVM with the free Windows
# headers) instead of Visual Studio; what those headers lack is in mingw/. Nothing gets installed on the system; everything
# downloaded stays in the build folder. Needs git, Python 3 with venv, curl, tar, bsdtar.
#   build-linux.sh [build folder]        (default ~/.cache/rindr-build, shared with clients/linux/native/build.sh)
# Unlike build.bat: the WebView2 loader is a DLL (its static one needs Microsoft's C++ runtime), DXC is the shader
# compiler's own release instead of the Windows SDK's.
set -euo pipefail
here="$(dirname "$(readlink -f "$0")")"
root="${1:-${XDG_CACHE_HOME:-$HOME/.cache}/rindr-build}"
MINGW=https://github.com/mstorsjo/llvm-mingw/releases/download/20261215/llvm-mingw-20261215-ucrt-ubuntu-22.04-x86_64.tar.xz
MINGW_SHA=7f4e94c4c3a22644d55d161c15c3c0cb4aae2373a83af87e460bb8c0af7058be
WEBVIEW2=https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/1.0.4443.33
WEBVIEW2_SHA=a570cb0767db31c525040c4f889aa32cedbd71ff92d5fc2e0e98b85f9530d44b
DXC=https://github.com/microsoft/DirectXShaderCompiler/releases/download/v1.10.2611/dxc_2026_11_26.zip
DXC_SHA=c3a3a2ae487b80907671eb2b141749a875fe316f50de228d1bf20eb96374f113
DAWN=1c7391e21307ebc4c5404448b28b7fbe143e2548   # (as clients/linux/native/build.sh)
mkdir -p "$root/windows"
root="$(readlink -f "$root")"
cd "$root/windows"

# <file> <address> <sha256>
get() {
    [ -f "$1" ] && echo "$3  $1" | sha256sum --check --status && return
    curl -fL --progress-bar -o "$1" "$2"
    echo "$3  $1" | sha256sum --check --quiet
}
if [ ! -x mingw/bin/x86_64-w64-mingw32-clang++ ]; then
    get mingw.tar.xz "$MINGW" "$MINGW_SHA"
    mkdir -p mingw && tar -xJf mingw.tar.xz -C mingw --strip-components=1
fi
[ -f webview2/build/native/include/WebView2.h ] || { get webview2.zip "$WEBVIEW2" "$WEBVIEW2_SHA"; mkdir -p webview2 && bsdtar -xf webview2.zip -C webview2; }
[ -f dxc/bin/x64/dxc.exe ] || { get dxc.zip "$DXC" "$DXC_SHA"; mkdir -p dxc && bsdtar -xf dxc.zip -C dxc; }
export PATH="$root/windows/mingw/bin:$PATH"
cores=$(( $(nproc) > 1 ? $(nproc) - 1 : 1 ))

# tint.exe
if [ ! -f tint/tint.exe ]; then
    if [ ! -x "$root/venv/bin/cmake" ] || [ ! -x "$root/venv/bin/ninja" ]; then
        python3 -m venv "$root/venv"
        "$root/venv/bin/python" -m pip install --quiet cmake ninja
    fi
    PATH="$root/venv/bin:$PATH"
    if [ "$(git -C "$root/dawn" rev-parse HEAD 2>/dev/null || true)" != "$DAWN" ]; then
        [ -d "$root/dawn/.git" ] || git init --quiet "$root/dawn"
        git -C "$root/dawn" fetch --quiet --depth 1 https://dawn.googlesource.com/dawn "$DAWN"
        git -C "$root/dawn" checkout --quiet --force FETCH_HEAD
    fi
    cmake -S "$root/dawn" -B tint -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_SYSTEM_NAME=Windows -DCMAKE_SYSTEM_PROCESSOR=AMD64 \
        -DCMAKE_C_COMPILER=x86_64-w64-mingw32-clang -DCMAKE_CXX_COMPILER=x86_64-w64-mingw32-clang++ -DCMAKE_RC_COMPILER=x86_64-w64-mingw32-windres \
        "-DCMAKE_FIND_ROOT_PATH=$root/windows/mingw/x86_64-w64-mingw32" -DCMAKE_FIND_ROOT_PATH_MODE_LIBRARY=ONLY -DCMAKE_FIND_ROOT_PATH_MODE_INCLUDE=ONLY \
        "-DCMAKE_CXX_FLAGS=-I$here/mingw -fms-extensions -include cstdlib -include share.h -ffile-prefix-map=$root/=" "-DCMAKE_EXE_LINKER_FLAGS=-static -s -Wl,--no-insert-timestamp" \
        -DDAWN_FETCH_DEPENDENCIES=ON -DDAWN_BUILD_SAMPLES=OFF -DDAWN_BUILD_TESTS=OFF -DDAWN_BUILD_BENCHMARKS=OFF \
        -DDAWN_ENABLE_D3D11=OFF -DDAWN_ENABLE_D3D12=OFF -DDAWN_ENABLE_VULKAN=OFF -DDAWN_ENABLE_NULL=OFF \
        -DDAWN_ENABLE_DESKTOP_GL=OFF -DDAWN_ENABLE_OPENGLES=OFF -DDAWN_USE_GLFW=OFF -DDAWN_USE_WINDOWS_UI=OFF \
        -DDAWN_BUILD_PROTOBUF=OFF -DTINT_BUILD_IR_BINARY=OFF -DTINT_BUILD_TESTS=OFF -DTINT_BUILD_BENCHMARKS=OFF \
        -DTINT_BUILD_CMD_TOOLS=ON -DTINT_BUILD_WGSL_READER=ON -DTINT_BUILD_WGSL_WRITER=ON \
        -DTINT_BUILD_HLSL_WRITER=ON -DTINT_BUILD_SPV_WRITER=ON -DTINT_BUILD_SPV_READER=OFF \
        -DTINT_BUILD_GLSL_WRITER=OFF -DTINT_BUILD_GLSL_VALIDATOR=OFF -DTINT_BUILD_MSL_WRITER=OFF -DTINT_BUILD_NULL_WRITER=OFF > cmake.log
    cmake --build tint --target tint_cmd_tint_cmd -j "$cores"
fi

# the program
mkdir -p obj
pids=()
for f in rindr-render native/ws native/kernel native/gpu native/service native/webview native/farm native/tray native/theme native/manager; do
    x86_64-w64-mingw32-clang++ -std=c++17 -O2 -fms-extensions -DUNICODE -D_UNICODE -D_WIN32_WINNT=0x0A00 -Wall -Wno-unknown-pragmas \
        -I "$here/mingw" -isystem webview2/build/native/include -c "$here/$f.cpp" -o "obj/$(basename "$f").o" &
    pids+=($!)
done
for p in "${pids[@]}"; do wait "$p"; done
(cd "$here" && x86_64-w64-mingw32-windres rindr.rc -O coff -o "$root/windows/obj/rindr.res.o")
# (no time stamp: the same sources give the same file)
x86_64-w64-mingw32-clang++ -static -municode -mwindows -s -Wl,--no-insert-timestamp obj/*.o webview2/build/native/x64/WebView2Loader.dll.lib \
    -luser32 -lgdi32 -ldxgi -ld3d12 -lshell32 -lws2_32 -lbcrypt -lcrypt32 -lole32 -ladvapi32 -ldwmapi -luuid -o RINDR-Render.exe
cp -f RINDR-Render.exe tint/tint.exe dxc/bin/x64/dxc.exe dxc/bin/x64/dxcompiler.dll dxc/bin/x64/dxil.dll webview2/build/native/x64/WebView2Loader.dll "$here/"
# the licences of what is shipped along (the exe and these tools are in git)
mkdir -p "$here/licenses"
cp -f dxc/LICENCE-MIT.txt "$here/licenses/dxc-MIT.txt"
cp -f dxc/LICENSE-LLVM.txt "$here/licenses/dxc-LLVM.txt"
cp -f dxc/LICENSE-MS.txt "$here/licenses/dxil-dll.txt"
cp -f webview2/LICENSE.txt "$here/licenses/webview2-loader.txt"
cp -f "$root/dawn/LICENSE" "$here/licenses/tint.txt"
cp -f "$root/dawn/third_party/abseil-cpp/LICENSE" "$here/licenses/tint-abseil.txt"
cp -f "$root/dawn/third_party/spirv-tools/src/LICENSE" "$here/licenses/tint-spirv-tools.txt"
cp -f mingw/LICENSE.TXT "$here/licenses/cpp-runtime.txt"
echo "built: $here/RINDR-Render.exe"
