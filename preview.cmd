@echo off
chcp 65001 >nul
cd /d "%~dp0"
if "%~1"=="" (
  node tools\preview-start.js --panel
) else (
  node tools\preview-start.js %*
)
