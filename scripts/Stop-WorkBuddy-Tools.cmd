@echo off
rem WorkBuddy Tools portable stopper (Windows). ASCII only, pure CRLF.
setlocal EnableExtensions
cd /d "%~dp0.." >nul 2>&1
set "NODE="
if exist "%~dp0runtime\node\node.exe" set "NODE=%~dp0runtime\node\node.exe"
if not defined NODE for /d %%d in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do (
  if not defined NODE if exist "%%d\node.exe" set "NODE=%%d\node.exe"
)
if not defined NODE set "NODE=node"
"%NODE%" -v >nul 2>&1
if errorlevel 1 (
  echo ERROR: Node.js ^>= 22 not found.
  pause
  exit /b 1
)
"%NODE%" "bin\wdctl.js" stop %*
set "EXIT_CODE=%ERRORLEVEL%"
echo WorkBuddy Tools stopped. Account data was not deleted.
pause
exit /b %EXIT_CODE%
