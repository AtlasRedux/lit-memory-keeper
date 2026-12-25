@echo off
rem Copyright (c) 2026 Lunder IT (LIT). All rights reserved.
setlocal
pushd "%~dp0" || exit /b 1
call npm.cmd ci
if errorlevel 1 goto fail
call npm.cmd run verify
if errorlevel 1 goto fail
lms dev --install
if errorlevel 1 goto fail
popd
exit /b 0
:fail
echo Installation stopped. Review the error above.
popd
exit /b 1
