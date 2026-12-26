@echo off
title Taqeeb - Al Taweel
cd /d "%~dp0"
set "NODE=%~dp0node\node.exe"
if exist "%NODE%" goto run
set "NODE=node"
where node >nul 2>nul
if not errorlevel 1 goto run
echo Node.js was not found. Use the complete package, or install the LTS version from https://nodejs.org
pause
exit /b 1
:run
start "" /min cmd /c "ping -n 4 127.0.0.1 >nul & start http://localhost:8090"
"%NODE%" --disable-warning=ExperimentalWarning server.js
pause
