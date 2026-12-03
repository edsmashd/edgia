@echo off
setlocal
set "ROOT=%~dp0"
echo.
echo ==================================================
echo   Edgia 1-Click Local Setup (Windows 11)
echo ==================================================
echo.
where pwsh >nul 2>&1
if %ERRORLEVEL%==0 (
  pwsh -NoProfile -ExecutionPolicy Bypass -File "%ROOT%edgier-setup.ps1" -IncludeAgentShortcut
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%ROOT%edgier-setup.ps1" -IncludeAgentShortcut
)
if errorlevel 1 (
  echo.
  echo Setup encountered an error. Press any key to close.
  pause >nul
  exit /b 1
)
echo.
echo Launching Edgia...
if exist "%ROOT%shield\target\release\edgier-launcher.exe" (
  start "" "%ROOT%shield\target\release\edgier-launcher.exe"
) else (
  call "%ROOT%launcher\edgier.cmd"
)
endlocal
