@echo off
cd /d "%~dp0"
if not exist "node_modules" (
  echo Installing dependencies...
  call npm install
)
start "World Driver" cmd /k "npm run dev -- --open"
