@echo off
rem Step 2: builds OpenSSL 3.5.10 (libcrypto.a, libssl.a) for wasm32-emscripten with vcpkg at the pinned commit.
rem Result: <build folder>\vcpkg\installed\wasm32-emscripten\{include,lib}. Takes about 15 minutes.
rem Usage: 02-openssl.bat <build folder>
setlocal
call "%~dp0env.bat" "%~1" || exit /b 1
set "VCPKG=%TDE2E_BUILD_DIR%\vcpkg"
if not exist "%VCPKG%\.git" (
  git clone https://github.com/microsoft/vcpkg "%VCPKG%" || exit /b 1
  git -C "%VCPKG%" checkout 27c5bb0a5135fc82649f2634cf0488342fd3b058 || exit /b 1
)
if not exist "%VCPKG%\vcpkg.exe" (
  call "%VCPKG%\bootstrap-vcpkg.bat" -disableMetrics || exit /b 1
)
"%VCPKG%\vcpkg.exe" install openssl:wasm32-emscripten --disable-metrics || exit /b 1
echo OPENSSL OK
