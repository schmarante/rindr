@echo off
rem RINDR render manager: hands the render nodes in the network to RINDR in the browser (README.txt, "M) Render manager").
rem RINDR from another address (e.g. your own server): set BASE below, e.g. set BASE=https://rindr.example.com/
rem Farm password (same on the nodes and viewers): set FARM below.
set BASE=
set FARM=

set ARGS=--manager
if not "%BASE%"=="" set ARGS=%ARGS% --base %BASE%
if not "%FARM%"=="" set ARGS=%ARGS% --farm %FARM%
start "" "%~dp0RINDR-Render.exe" %ARGS% %*
