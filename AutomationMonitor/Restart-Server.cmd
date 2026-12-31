@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0restart-server.ps1" %*
if errorlevel 1 (
    echo Restart failed or blocked. See "%~dp0restart-server.log"
    pause
    exit /b 1
)
echo AutomationMonitor is ready. Refresh the browser.
