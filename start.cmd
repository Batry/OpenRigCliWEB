@echo off
setlocal
cd /d "%~dp0"
echo OpenRig Web   http://localhost:4173
wsl.exe -d Ubuntu --exec bash scripts/start.sh
if errorlevel 1 pause
