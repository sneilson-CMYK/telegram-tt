@echo off
rem Step 1: generates tdlib's TL sources (td\td\generate\auto, with e2e_api.*) with the native MSVC toolchain.
rem Usage: 01-generate.bat <build folder>
setlocal
call "%~dp0env.bat" "%~1" || exit /b 1
call "%VS_BUILD_TOOLS%\VC\Auxiliary\Build\vcvars64.bat" >nul || exit /b 1
if not exist "%TDE2E_BUILD_DIR%\build\generate" mkdir "%TDE2E_BUILD_DIR%\build\generate"
cd /d "%TDE2E_BUILD_DIR%\build\generate" || exit /b 1
cmake -G Ninja -DCMAKE_BUILD_TYPE=Release -DTD_GENERATE_SOURCE_FILES=ON "%TDE2E_BUILD_DIR%\td" || exit /b 1
cmake --build . --target tl_generate_common || exit /b 1
echo GENERATE OK
