@echo off
setlocal
cd /d "%~dp0"
if errorlevel 1 goto failed

where node >nul 2>&1
if errorlevel 1 (
  echo node was not found in PATH. Please install Node.js 20+ first.
  goto failed
)

set "ADVISOR_SCRIPT=%~dp0tools\topology_advisor.mjs"
if not exist "%ADVISOR_SCRIPT%" set "ADVISOR_SCRIPT=%~dp0topology_advisor.mjs"
if not exist "%ADVISOR_SCRIPT%" (
  echo Cannot find tools\topology_advisor.mjs
  goto failed
)

if "%~1"=="" (
  node "%ADVISOR_SCRIPT%" --interactive
  if errorlevel 1 goto failed
  echo.
  pause
  exit /b 0
)

node "%ADVISOR_SCRIPT%" %*
if errorlevel 1 goto failed
exit /b 0

:failed
echo.
echo Topology advisor exited with an error.
pause
exit /b 1
