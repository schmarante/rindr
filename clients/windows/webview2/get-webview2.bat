@echo off
rem the WebView2 SDK for build.bat (NuGet package Microsoft.Web.WebView2, BSD license: headers + static loader) into
rem %LOCALAPPDATA%\rindr-build\webview2\pkg – then build.bat finds it (or set WEBVIEW2_SDK to its build\native folder)
setlocal
set DIR=%LOCALAPPDATA%\rindr-build\webview2
if not exist "%DIR%" mkdir "%DIR%"
curl -sL -o "%DIR%\webview2.nupkg" https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2 || exit /b 1
powershell -NoProfile -Command "Expand-Archive -Force -Path '%DIR%\webview2.nupkg' -DestinationPath '%DIR%\pkg'" 2>nul || (cd /d "%DIR%" && tar -xf webview2.nupkg -C pkg)
echo %DIR%\pkg\build\native
