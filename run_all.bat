@echo off
REM =====================================
REM  run_all.bat — Kill & Relaunch Services
REM  and configure Expo with the current API ngrok URL
REM =====================================

setlocal enabledelayedexpansion

REM --- Find the API root and app root ---
set "API_ROOT=%~dp0"
set "API_ROOT=%API_ROOT:~0,-1%"

if defined APP_ROOT (
  set "APP_ROOT=%APP_ROOT%"
) else (
  set "APP_ROOT=%API_ROOT%\..\driving-mvp-app"
)

for %%I in ("%APP_ROOT%") do set "APP_ROOT=%%~fI"

if not exist "%APP_ROOT%\app.json" (
  echo Could not locate the driving-mvp-app repository.
  echo Please set APP_ROOT to the app root, or ensure the app repo lives next to the API repo.
  echo Example: set APP_ROOT=C:\Users\jaket\driving-mvp-app
  exit /b 1
)

REM --- 0) Tear down any old windows/processes ---
taskkill /F /FI "WINDOWTITLE eq Driving-MVP API*"   >nul 2>&1
taskkill /F /IM ngrok.exe                           >nul 2>&1
taskkill /F /FI "WINDOWTITLE eq Driving-MVP App*"   >nul 2>&1

REM --- 1) Start the API server ---
start "Driving-MVP API" /D "%API_ROOT%" cmd /k ^
  "echo Starting API on port 3000... && node server.js"

REM --- 2) Start ngrok tunnel ---
start "ngrok Tunnel" cmd /k ^
  "echo Tunneling port 3000 via ngrok... && ngrok http 3000"

REM --- 3) Wait for ngrok’s local API to become ready ---
echo Waiting for ngrok API on 127.0.0.1:4040…
:WAIT_NGROK
  timeout /t 2 >nul
  curl.exe -s -o NUL http://127.0.0.1:4040/api/tunnels
  if errorlevel 1 goto WAIT_NGROK

REM --- 4) Extract the HTTPS tunnel URL & write ignored Expo config ---
echo Configuring %APP_ROOT%\.env.local with live API ngrok URL…

powershell -NoProfile -Command ^
  "$t = Invoke-RestMethod 'http://127.0.0.1:4040/api/tunnels';" ^
  "$url = ($t.tunnels | Where-Object { $_.proto -eq 'https' } | Select-Object -First 1).public_url;" ^
  "if (-not $url) { throw 'No https tunnel found' }" ^
  "$file = Join-Path $env:APP_ROOT '.env.local';" ^
  "$lines = @(if (Test-Path -LiteralPath $file) { Get-Content -LiteralPath $file | Where-Object { $_ -notmatch '^\s*EXPO_PUBLIC_API_BASE\s*=' } });" ^
  "$lines += 'EXPO_PUBLIC_API_BASE=' + $url;" ^
  "Set-Content -Encoding UTF8 -LiteralPath $file -Value $lines"

if errorlevel 1 (
  echo Failed to configure the app API URL. Please check your ngrok installation.
  exit /b 1
)

REM --- 5) Launch Expo using the legacy ngrok tunnel provider ---
start "Driving-MVP App" /D "%APP_ROOT%" cmd /k ^
  "echo Launching Expo (ngrok tunnel mode)... && npx expo start --tunnel ngrok --clear"

exit /b
