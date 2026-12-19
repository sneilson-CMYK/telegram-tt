@echo off
rem Step 3: cross-compiles tdutils and tde2e to WebAssembly static libraries in <build folder>\build\wasm.
rem Needs steps 1 and 2. Pass "configure" as the second argument to only run the CMake configure step.
rem Usage: 03-build-wasm.bat <build folder> [configure]
setlocal
call "%~dp0env.bat" "%~1" || exit /b 1
set "OSSL=%TDE2E_BUILD_DIR%\vcpkg\installed\wasm32-emscripten"
set "OSSL=%OSSL:\=/%"
if not exist "%TDE2E_BUILD_DIR%\build\wasm" mkdir "%TDE2E_BUILD_DIR%\build\wasm"
cd /d "%TDE2E_BUILD_DIR%\build\wasm" || exit /b 1
call emcmake cmake -G Ninja -DCMAKE_BUILD_TYPE=MinSizeRel -DTD_E2E_ONLY=ON -DTDUTILS_MIME_TYPE=OFF -DBUILD_TESTING=OFF ^
  -DOPENSSL_FOUND=1 ^
  "-DOPENSSL_ROOT_DIR=%OSSL%" ^
  "-DOPENSSL_INCLUDE_DIR=%OSSL%/include" ^
  "-DOPENSSL_CRYPTO_LIBRARY=%OSSL%/lib/libcrypto.a" ^
  "-DOPENSSL_SSL_LIBRARY=%OSSL%/lib/libssl.a" ^
  "-DOPENSSL_LIBRARIES=%OSSL%/lib/libssl.a;%OSSL%/lib/libcrypto.a" ^
  "-DOPENSSL_VERSION=3.5.10" ^
  "%TDE2E_BUILD_DIR%\td" || exit /b 1
if "%~2"=="configure" (
  echo CONFIGURE OK
  exit /b 0
)
cmake --build . --target tdutils tde2e || exit /b 1
echo BUILD-WASM OK
