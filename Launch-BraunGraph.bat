@echo off
setlocal
cd /d "%~dp0"
echo Building Filegraph...
call npm run build
if errorlevel 1 (
  echo Build failed. See the error above.
  pause
  exit /b 1
)
start "BRAUN-GRAPH-ENGINE" /MIN cmd /c "npx --no-install vite preview --host 127.0.0.1 --port 4173 --strictPort"
timeout /t 3 /nobreak >nul
start "" msedge --app=http://127.0.0.1:4173 --window-size=1440,900
endlocal
