@echo off
rem Step 4: compiles wrapper\tde2e_wasm.cpp and links it with libtde2e.a, libtdutils.a and libcrypto.a into
rem tde2e.mjs + tde2e.wasm in the output folder (default: prebuilt), then writes <output folder>.sha256.
rem Needs step 3. Usage: 04-link.bat <build folder> [output folder]
setlocal
call "%~dp0env.bat" "%~1" || exit /b 1
set "OUT=%~2"
if "%OUT%"=="" set "OUT=%TDE2E_DIR%\prebuilt"
for %%I in ("%OUT%") do set "OUT=%%~fI"
set "B=%TDE2E_BUILD_DIR%"
set "OSSL=%B%\vcpkg\installed\wasm32-emscripten"
if not exist "%OUT%" mkdir "%OUT%"
rem The internal headers (Blockchain.h, the generated e2e_api.h) are for tde2e_block_height
call em++ -O2 -std=c++17 -fno-exceptions ^
  -I"%B%\td\tde2e" -I"%B%\td" -I"%B%\td\tdutils" -I"%B%\build\wasm\tdutils" -I"%B%\td\td\generate\auto" ^
  "%TDE2E_DIR%\wrapper\tde2e_wasm.cpp" ^
  "%B%\build\wasm\tde2e\libtde2e.a" ^
  "%B%\build\wasm\tdutils\libtdutils.a" ^
  "%OSSL%\lib\libcrypto.a" ^
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker ^
  -sALLOW_MEMORY_GROWTH=1 -sFILESYSTEM=0 ^
  -sEXPORTED_FUNCTIONS=_malloc,_free ^
  -sEXPORTED_RUNTIME_METHODS=HEAPU8,UTF8ToString ^
  -o "%OUT%\tde2e.mjs" || exit /b 1
rem The format of `sha256sum` (`sha256sum -c` reads it); .NET only, since a PowerShell 7 session's module path can
rem hide Get-FileHash from Windows PowerShell
powershell -NoProfile -Command ^
  "$ErrorActionPreference = 'Stop'; $sha = [Security.Cryptography.SHA256]::Create();" ^
  "$lines = foreach ($name in 'tde2e.mjs', 'tde2e.wasm') {" ^
  "  $hash = $sha.ComputeHash([IO.File]::ReadAllBytes([IO.Path]::Combine($env:OUT, $name)));" ^
  "  ([BitConverter]::ToString($hash) -replace '-', '').ToLower() + '  ' + $name };" ^
  "[IO.File]::WriteAllText($env:OUT + '.sha256', ($lines -join \"`n\") + \"`n\")" || exit /b 1
echo LINK OK
