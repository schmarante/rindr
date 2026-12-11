#!/usr/bin/env bash
# Builds RINDR-Render.exe from WSL into this folder (clients/windows): cmd.exe cannot build inside a WSL path, so the
# sources go to a Windows build folder, build.bat runs there, and the exe with the accelerator's tools (tint.exe,
# dxc.exe, dxcompiler.dll, dxil.dll) comes back here.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
temp_win="$(cmd.exe /c 'echo %TEMP%' 2>/dev/null | tr -d '\r')"
build_win="$temp_win\\rindr-render-build"
build="$(wslpath "$temp_win")/rindr-render-build"
mkdir -p "$build"
cp -r "$here/build.bat" "$here/rindr-render.cpp" "$here/rindr.rc" "$here/rindr.ico" "$here/LIESMICH.txt" "$here/README.txt" "$here/native" "$here/tint" "$build/"
# tint.exe: kept in the build folder; if missing there, take the one here
[ -f "$build/tint.exe" ] || [ ! -f "$here/tint.exe" ] || cp "$here/tint.exe" "$build/"
(cd "$build" && cmd.exe /c "cd /d $build_win && build.bat") | tr -d '\r'
for f in RINDR-Render.exe tint.exe dxc.exe dxcompiler.dll dxil.dll; do
    [ -f "$build/$f" ] && cp "$build/$f" "$here/"
done
echo "built into $here"
