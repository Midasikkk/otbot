@echo off
rem Starts the WhatsApp bot without tray (used by the boot task, before login).
rem The tray attaches to this process after login.
rem If the bot crashes (exit code not 0), restart it in 15 s: before login nobody else does it.
rem Exit code 0 = normal stop or another copy already running (the tray) - then stop the loop.
rem 15 s > tray check (5 s): after login the tray restarts first, our copy exits 0 and the loop ends.
cd /d "%~dp0"
if not defined NODE set "NODE=node"
:loop
"%NODE%" index.js >console.log 2>console.err.log
if %ERRORLEVEL%==0 exit /b 0
ping -n 16 127.0.0.1 >nul
goto loop
