@echo off
chcp 65001 >nul
cd /d "%~dp0"
rem Stop old guard window + bridge processes, verify they exited, then relaunch start.bat.
rem Real logic lives in scripts\restart-bridge.ps1 (nested quotes inside a .bat break cmd parsing).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\restart-bridge.ps1"
if errorlevel 1 (
    echo.
    echo Restart aborted. See messages above.
    pause
    exit /b 1
)