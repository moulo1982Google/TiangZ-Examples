@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
if errorlevel 1 goto failed

where npm.cmd >nul 2>&1
if errorlevel 1 (
  echo npm.cmd was not found. Install Node.js 24 and ensure npm is in PATH.
  goto failed
)

set "TIANGZ_WATCHER_CONTROL=stdin"
echo Starting the MMORPG Seamless World B1 demo server ^(Map 1 + Map 2 stitched at worldX=52^).
echo Enter shutdown and press Enter to stop it.
call npm.cmd run start:mmorpg:seamless
if errorlevel 1 goto failed
exit /b 0

:failed
echo MMORPG Seamless World demo server could not start. Check the error above.
echo If the server has not been built or the host changed, run:
echo npm.cmd run build -- --package mmorpg
pause
exit /b 1
