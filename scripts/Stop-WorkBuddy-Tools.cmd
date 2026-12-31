@echo off
rem WorkBuddy Tools silent stopper (Windows). ASCII only, pure CRLF.
setlocal EnableExtensions
cd /d "%~dp0.." >nul 2>&1
set "ROOT=%CD%"
set "NODE="
if exist "%~dp0runtime\node\node.exe" set "NODE=%~dp0runtime\node\node.exe"
if not defined NODE for /d %%d in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do (
  if not defined NODE if exist "%%d\node.exe" set "NODE=%%d\node.exe"
)
if not defined NODE set "NODE=node"
set "VBS=%~dp0scripts\Start-WorkBuddy-Tools-Hidden.vbs"
if not exist "%VBS%" set "VBS=%~dp0Start-WorkBuddy-Tools-Hidden.vbs"
if exist "%VBS%" (
  cscript.exe //B //Nologo "%VBS%" "%ROOT%" "%NODE%" stop %*
  exit /b %ERRORLEVEL%
)
"%NODE%" "bin\wdctl.js" stop %*
exit /b %ERRORLEVEL%
