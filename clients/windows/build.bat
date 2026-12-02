@echo off
rem builds RINDR-Render.exe next to this file (Visual Studio with the C++ build tools)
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
cl /nologo /O2 /EHsc rindr-render.cpp /Fe:RINDR-Render.exe user32.lib dxgi.lib shell32.lib
del /q rindr-render.obj 2>nul
