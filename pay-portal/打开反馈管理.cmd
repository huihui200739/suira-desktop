@echo off
cd /d "%~dp0"
call npm run inbox
if errorlevel 1 pause
