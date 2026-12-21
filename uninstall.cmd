@echo off
rem Dobbeltklikk eller kjor fra cmd. Kjorer uninstall.ps1 med prosess-begrenset ExecutionPolicy (endrer ikke PC-ens innstilling).
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall.ps1" %*
set RC=%ERRORLEVEL%
echo.
pause
exit /b %RC%
