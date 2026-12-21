@echo off
cd /d "%~dp0" || exit /b 1
node.exe "%~dp0configure-smtp.mjs"
set "result=%errorlevel%"
pause
exit /b %result%
