@echo off
setlocal
REM WorldFert Sale-App v3.5.0 one-command fresh server installer wrapper (ASCII only).
REM Usage: Install-SaleApp.bat [single|split-backend|split-frontend] [prod|uat] [extra flags...]
set MODE=%~1
if "%MODE%"=="" set MODE=single
set ENVNAME=%~2
if "%ENVNAME%"=="" set ENVNAME=prod
shift
shift
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-SaleApp-v3.5.ps1" -Mode %MODE% -Environment %ENVNAME% %1 %2 %3 %4 %5 %6 %7 %8 %9
exit /b %ERRORLEVEL%
