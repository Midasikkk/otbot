@echo off
rem Build otbot-tray.exe (light tray, replaces tray.ps1) from Tray.cs + TrayUi.cs with the .NET Framework compiler.
cd /d "%~dp0"
set "CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%CSC%" set "CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe"
if not exist "%CSC%" exit /b 1
set "ICO="
if exist icon.ico set "ICO=/win32icon:icon.ico"
"%CSC%" /nologo /target:winexe /optimize+ /codepage:65001 %ICO% /out:otbot-tray.exe /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll Tray.cs TrayUi.cs
