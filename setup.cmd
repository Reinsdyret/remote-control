@echo off
rem Dobbeltklikk eller kjor fra cmd. Kjorer setup.ps1 med prosess-begrenset ExecutionPolicy (endrer ikke PC-ens innstilling).
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1" %*
set RC=%ERRORLEVEL%
echo.
pause
exit /b %RC%
