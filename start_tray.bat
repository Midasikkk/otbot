@echo off
rem Start the WhatsApp bot tray app hidden. Light exe (otbot-tray.exe, built from Tray.cs);
rem if it cannot be built, fall back to the old PowerShell tray (tray.ps1).
cd /d "%~dp0"
if not exist otbot-tray.exe call build_tray.bat >nul 2>&1
if exist otbot-tray.exe (
  start "" otbot-tray.exe
) else (
  start "" /min powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0tray.ps1"
)
