@echo off
rem Tint (WGSL -> HLSL) from Dawn for the accelerator of RINDR-Render.exe – only the WGSL reader and the HLSL/SPIR-V
rem writers, no GPU backends, no tests. Needs Git, Python 3 and Visual Studio with the C++ build tools; CMake and Ninja
rem come into a Python venv in the build folder.
rem   build-tint.bat [build folder]     (default %LOCALAPPDATA%\rindr-build) -> <folder>\build-tint\tint.exe
setlocal
set ROOT=%~1
if "%ROOT%"=="" set ROOT=%LOCALAPPDATA%\rindr-build
set SHIM=%~dp0shim
if not exist "%ROOT%" mkdir "%ROOT%"
cd /d "%ROOT%"
if not exist venv\Scripts\cmake.exe (python -m venv venv && venv\Scripts\python.exe -m pip install --quiet cmake ninja) || exit /b 1
if not exist dawn git clone --depth 1 https://dawn.googlesource.com/dawn dawn || exit /b 1
set VS=
for /d %%d in ("C:\Program Files\Microsoft Visual Studio\*") do for /d %%e in ("%%d\*") do if exist "%%e\VC\Auxiliary\Build\vcvars64.bat" set VS=%%e
call "%VS%\VC\Auxiliary\Build\vcvars64.bat" >nul
where cl >nul 2>nul || for /d %%v in ("%VS%\VC\Tools\MSVC\*") do set VER=%%~nxv
if defined VER call "%VS%\VC\Auxiliary\Build\vcvars64.bat" -vcvars_ver=%VER:~0,5% >nul
set PATH=%ROOT%\venv\Scripts;%PATH%
rem shim\atlbase.h: Tint's HLSL validator includes ATL for CComPtr only – WRL's ComPtr stands in (ATL need not be installed)
cmake -S dawn -B build-tint -G Ninja -DCMAKE_BUILD_TYPE=Release "-DCMAKE_CXX_FLAGS=/I%SHIM%" ^
  -DDAWN_FETCH_DEPENDENCIES=ON -DDAWN_BUILD_SAMPLES=OFF -DDAWN_BUILD_TESTS=OFF -DDAWN_BUILD_BENCHMARKS=OFF ^
  -DDAWN_ENABLE_D3D11=OFF -DDAWN_ENABLE_D3D12=OFF -DDAWN_ENABLE_VULKAN=OFF -DDAWN_ENABLE_NULL=OFF ^
  -DDAWN_ENABLE_DESKTOP_GL=OFF -DDAWN_ENABLE_OPENGLES=OFF -DDAWN_ENABLE_METAL=OFF -DDAWN_USE_GLFW=OFF -DDAWN_USE_WINDOWS_UI=OFF ^
  -DDAWN_BUILD_PROTOBUF=OFF -DTINT_BUILD_IR_BINARY=OFF -DTINT_BUILD_TESTS=OFF -DTINT_BUILD_BENCHMARKS=OFF ^
  -DTINT_BUILD_CMD_TOOLS=ON -DTINT_BUILD_WGSL_READER=ON -DTINT_BUILD_WGSL_WRITER=ON ^
  -DTINT_BUILD_HLSL_WRITER=ON -DTINT_BUILD_SPV_WRITER=ON -DTINT_BUILD_SPV_READER=OFF ^
  -DTINT_BUILD_GLSL_WRITER=OFF -DTINT_BUILD_GLSL_VALIDATOR=OFF -DTINT_BUILD_MSL_WRITER=OFF -DTINT_BUILD_NULL_WRITER=OFF || exit /b 1
cmake --build build-tint --target tint_cmd_tint_cmd || exit /b 1
echo tint.exe: %ROOT%\build-tint\tint.exe
