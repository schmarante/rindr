@echo off
rem builds RINDR-Render.exe next to this file (Visual Studio with the C++ build tools) and puts the accelerator's tools
rem beside it: dxc.exe + dxcompiler.dll + dxil.dll from the Windows SDK, tint.exe from %TINT_EXE% (tint\build-tint.bat)
setlocal enabledelayedexpansion
cd /d "%~dp0"
set VS=
for /d %%d in ("C:\Program Files\Microsoft Visual Studio\*") do for /d %%e in ("%%d\*") do if exist "%%e\VC\Auxiliary\Build\vcvars64.bat" set VS=%%e
if not defined VS (echo Visual Studio with the C++ build tools not found. & exit /b 1)
call "%VS%\VC\Auxiliary\Build\vcvars64.bat" >nul
where cl >nul 2>nul
if errorlevel 1 (
    rem the default toolset is not installed: the newest one there is
    set VER=
    for /d %%v in ("%VS%\VC\Tools\MSVC\*") do set VER=%%~nxv
    call "%VS%\VC\Auxiliary\Build\vcvars64.bat" -vcvars_ver=!VER:~0,5! >nul
)
rem WebView2 SDK (NuGet package Microsoft.Web.WebView2 – headers + static loader): %WEBVIEW2_SDK% = its build\native folder
if not defined WEBVIEW2_SDK set WEBVIEW2_SDK=%LOCALAPPDATA%\rindr-build\webview2\pkg\build\native
if not exist "%WEBVIEW2_SDK%\include\WebView2.h" (echo WebView2 SDK missing: webview2\get-webview2.bat & exit /b 1)
rem the program icon (rindr.ico) as a resource
rc /nologo /fo rindr.res rindr.rc
if errorlevel 1 exit /b 1
cl /nologo /O2 /EHsc /std:c++17 /DUNICODE /D_UNICODE /I"%WEBVIEW2_SDK%\include" rindr-render.cpp native\ws.cpp native\kernel.cpp native\gpu.cpp native\service.cpp native\webview.cpp native\farm.cpp native\tray.cpp native\theme.cpp native\manager.cpp ^
  /Fe:RINDR-Render.exe user32.lib dxgi.lib d3d12.lib shell32.lib ws2_32.lib bcrypt.lib crypt32.lib ole32.lib advapi32.lib "%WEBVIEW2_SDK%\x64\WebView2LoaderStatic.lib" rindr.res /link /SUBSYSTEM:WINDOWS /ENTRY:wmainCRTStartup
if errorlevel 1 exit /b 1
del /q *.obj rindr.res 2>nul
rem DXC from the newest Windows SDK
set SDK=
for /d %%k in ("C:\Program Files (x86)\Windows Kits\10\bin\10.*") do if exist "%%k\x64\dxc.exe" set SDK=%%k\x64
if defined SDK (copy /y "!SDK!\dxc.exe" . >nul & copy /y "!SDK!\dxcompiler.dll" . >nul & copy /y "!SDK!\dxil.dll" . >nul) else echo DXC not found ^(Windows SDK^) - the accelerator needs dxc.exe next to RINDR-Render.exe
if defined TINT_EXE (copy /y "%TINT_EXE%" tint.exe >nul) else if not exist tint.exe echo tint.exe missing - build it with tint\build-tint.bat and set TINT_EXE
echo ok
