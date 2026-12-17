@echo off
setlocal
if /I "%~1"=="prod" goto prod
if /I "%~1"=="staging" goto staging
echo Choose a stand: 1 - staging, 2 - production
choice /C 12 /N
if errorlevel 2 goto prod
:staging
set "stand=staging"
goto start
:prod
set "stand=prod"
:start
set "mode="
if /I "%~2"=="retire" set "mode=-Retire"
if /I "%~2"=="check" set "mode=-CheckOnly"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -File "%~dp0admin-passkey.ps1" -Stand %stand% %mode%
set "result=%errorlevel%"
if "%~1"=="" pause
exit /b %result%
