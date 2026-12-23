@echo off
cd /d "%~dp0"
:loop
node index.js
echo.
echo Bot stopped. Restarting in 5 seconds (Ctrl+C to exit)...
timeout /t 5 >nul
goto loop
