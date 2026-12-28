@echo off
rem WorkBuddy Tools portable launcher (Windows). ASCII only, pure CRLF.
rem Locates Node: bundled runtime -> WorkBuddy managed runtime -> PATH.
setlocal EnableExtensions
cd /d "%~dp0.." >nul 2>&1
rem chcp decoupled from pause: always set UTF-8 output codepage
chcp 65001 >nul 2>&1
echo WorkBuddy Tools starting...
set "NODE="
if exist "%~dp0runtime\node\node.exe" set "NODE=%~dp0runtime\node\node.exe"
if not defined NODE for /d %%d in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do (
  if not defined NODE if exist "%%d\node.exe" set "NODE=%%d\node.exe"
)
if not defined NODE set "NODE=node"
"%NODE%" -v >nul 2>&1
if errorlevel 1 (
  echo ERROR: Node.js ^>= 22 not found. Install Node.js 22+ or run beside WorkBuddy.
  if /i not "%WBSWITCH_NO_PAUSE%"=="1" pause
  exit /b 1
)
if not exist "bin\wdctl.js" (
  echo ERROR: bin\wdctl.js not found. Run this script from the extracted package.
  if /i not "%WBSWITCH_NO_PAUSE%"=="1" pause
  exit /b 1
)
"%NODE%" "bin\wdctl.js" start %*
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
  echo ERROR: launcher exited with code %EXIT_CODE%.
  echo Log: %APPDATA%\WorkDaddy\daemon-lite.log
)
if /i not "%WBSWITCH_NO_PAUSE%"=="1" pause
exit /b %EXIT_CODE%
