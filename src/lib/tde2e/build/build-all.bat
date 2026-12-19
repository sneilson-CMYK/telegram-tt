@echo off
rem The whole build, in order: build-all.bat <build folder>
setlocal
set "S=%~dp0"
call "%S%00-fetch.bat" "%~1"      || exit /b 1
call "%S%01-generate.bat" "%~1"   || exit /b 1
call "%S%02-openssl.bat" "%~1"    || exit /b 1
call "%S%03-build-wasm.bat" "%~1" || exit /b 1
call "%S%04-link.bat" "%~1"       || exit /b 1
echo ALL OK
