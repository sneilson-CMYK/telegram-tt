@echo off
rem Sets up the environment of the tde2e wasm build for the script that calls it:
rem   call "%~dp0env.bat" "<build folder>" || exit /b 1
rem The build folder holds everything the build fetches and makes: td\, emsdk\, vcpkg\ and build\. It is the
rem argument, else %TDE2E_BUILD_DIR%. Sets TDE2E_DIR (this module's folder, src\lib\tde2e) and TDE2E_BUILD_DIR, and
rem puts the build folder's emsdk (with its node and python) and the CMake and Ninja of Visual Studio 2022 Build Tools
rem on PATH for the calling cmd session only.
set "TDE2E_DIR=%~dp0.."
for %%I in ("%TDE2E_DIR%") do set "TDE2E_DIR=%%~fI"
if not "%~1"=="" set "TDE2E_BUILD_DIR=%~1"
if "%TDE2E_BUILD_DIR%"=="" (
  echo Give the build folder as the first argument or in TDE2E_BUILD_DIR 1>&2
  exit /b 1
)
for %%I in ("%TDE2E_BUILD_DIR%") do set "TDE2E_BUILD_DIR=%%~fI"
if "%VS_BUILD_TOOLS%"=="" set "VS_BUILD_TOOLS=C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools"
set "EMSDK=%TDE2E_BUILD_DIR%\emsdk"
set "EM_CONFIG=%EMSDK%\.emscripten"
set "EMSDK_NODE=%EMSDK%\node\24.19.0_64bit\node.exe"
set "EMSDK_PYTHON=%EMSDK%\python\3.13.3_64bit\python.exe"
set "VSCMAKE=%VS_BUILD_TOOLS%\Common7\IDE\CommonExtensions\Microsoft\CMake"
set "PATH=%EMSDK%;%EMSDK%\upstream\emscripten;%EMSDK%\node\24.19.0_64bit;%EMSDK%\python\3.13.3_64bit;%VSCMAKE%\CMake\bin;%VSCMAKE%\Ninja;%PATH%"
exit /b 0
