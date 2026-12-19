@echo off
rem Step 0: fetches emsdk with Emscripten 7.0.5 and tdlib at the pinned commit into the build folder, and patches td.
rem Usage: 00-fetch.bat <build folder>
setlocal
call "%~dp0env.bat" "%~1" || exit /b 1
if not exist "%TDE2E_BUILD_DIR%" mkdir "%TDE2E_BUILD_DIR%"
cd /d "%TDE2E_BUILD_DIR%" || exit /b 1
if not exist emsdk (
  git clone https://github.com/emscripten-core/emsdk.git emsdk || exit /b 1
  git -C emsdk checkout 7f4280111b8477703938110161e480c85229f710 || exit /b 1
)
call emsdk\emsdk.bat install 7.0.5 || exit /b 1
call emsdk\emsdk.bat activate 7.0.5 || exit /b 1
if not exist td (
  git init td || exit /b 1
  git -C td fetch --depth 1 https://github.com/tdlib/td ba53e6aefe05047ca11c476bfad519c5d580e7d5 || exit /b 1
  git -C td checkout FETCH_HEAD || exit /b 1
  git -C td apply "%TDE2E_DIR%\build\td-tdutils-gperf-optional.patch" || exit /b 1
)
echo FETCH OK
