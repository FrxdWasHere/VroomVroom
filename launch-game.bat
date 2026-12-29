@echo off
cd /d "%~dp0"
if not exist "node_modules" (
  echo Installing dependencies...
  call npm ci
  if errorlevel 1 (
    echo.
    echo Dependency install failed. Install Node.js 22 LTS from https://nodejs.org and try again.
    pause
    exit /b 1
  )
)
start "World Driver" cmd /k "npm run dev -- --open"
