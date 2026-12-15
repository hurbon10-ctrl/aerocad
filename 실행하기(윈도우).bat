@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title AERO CAD - LIVE
rem ---------------------------------------------------------------
rem  AERO CAD launcher. ASCII only on purpose: Korean Windows cmd
rem  mis-parses UTF-8 batch files. Korean messages are printed by
rem  server.py / server.ps1 instead.
rem ---------------------------------------------------------------

set "PY="
where py >nul 2>nul
if not errorlevel 1 set "PY=py -3"
if not defined PY (
  where python >nul 2>nul
  if not errorlevel 1 set "PY=python"
)

if defined PY (
  echo Starting AERO CAD server with Python...
  %PY% "%~dp0server.py"
  goto done
)

echo Python not found. Using Windows PowerShell...
if not exist "%~dp0server.ps1" goto nops
set "PS="
where powershell >nul 2>nul
if not errorlevel 1 set "PS=powershell"
if not defined PS (
  where pwsh >nul 2>nul
  if not errorlevel 1 set "PS=pwsh"
)
if not defined PS goto nops
%PS% -NoProfile -ExecutionPolicy Bypass -File "%~dp0server.ps1"
goto done

:nops
echo.
echo Could not start the server.
echo  - Python 3 is not installed, and PowerShell was not found.
echo  - Install Python 3 from https://www.python.org/downloads/
echo    (check "Add python.exe to PATH" during setup), then run again.
echo.

:done
pause
