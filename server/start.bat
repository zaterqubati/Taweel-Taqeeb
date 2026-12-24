@echo off
title Taqeeb - Al Taweel
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org then run this file again.
  pause
  exit /b 1
)
start "" /min cmd /c "timeout /t 3 >nul & start http://localhost:8090"
node --disable-warning=ExperimentalWarning server.js
pause
