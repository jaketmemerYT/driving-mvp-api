@echo off
REM =====================================
REM run_all.bat - robust local launcher
REM Starts API + ngrok + Expo with preflight checks
REM =====================================

setlocal enabledelayedexpansion

set "API_PORT=3000"
set "NGROK_API=http://127.0.0.1:4040/api/tunnels"
set "NGROK_MIN_VERSION=3.30.0"
set "WAIT_SECONDS=90"

REM --- Resolve API and app roots ---
set "API_ROOT=%~dp0"
set "API_ROOT=%API_ROOT:~0,-1%"

if defined APP_ROOT (
  set "APP_ROOT=%APP_ROOT%"
) else (
  set "APP_ROOT=%API_ROOT%\..\driving-mvp-app"
)

for %%I in ("%APP_ROOT%") do set "APP_ROOT=%%~fI"
set "APP_ENV_FILE=%APP_ROOT%\.env.local"

if not exist "%API_ROOT%\server.js" (
  echo ERROR: Could not locate API root at "%API_ROOT%".
  exit /b 1
)

if not exist "%APP_ROOT%\app.json" (
  echo ERROR: Could not locate the driving-mvp-app repository at "%APP_ROOT%".
  echo Set APP_ROOT to the app repo path and re-run.
  exit /b 1
)

echo.
echo === Preflight checks ===
call :RequireCommand node "Node.js"
if errorlevel 1 exit /b 1
call :RequireCommand npm "npm"
if errorlevel 1 exit /b 1
call :RequireCommand npx "npx"
if errorlevel 1 exit /b 1
call :RequireCommand curl.exe "curl"
if errorlevel 1 exit /b 1
call :RequireCommand ngrok "ngrok"
if errorlevel 1 exit /b 1

call :ValidateNgrokVersion
if errorlevel 1 exit /b 1

if defined PRECHECK_ONLY (
  if /I "%PRECHECK_ONLY%"=="1" (
    echo Preflight checks passed ^(PRECHECK_ONLY=1^). Exiting without launching services.
    exit /b 0
  )
)

echo.
echo === Cleaning up previous processes ===
taskkill /F /FI "WINDOWTITLE eq Driving-MVP API*" >nul 2>&1
taskkill /F /FI "WINDOWTITLE eq Driving-MVP App*" >nul 2>&1
taskkill /F /FI "WINDOWTITLE eq Driving-MVP ngrok*" >nul 2>&1
taskkill /F /IM ngrok.exe >nul 2>&1

REM --- Start API ---
echo Starting API server window...
start "Driving-MVP API" /D "%API_ROOT%" cmd /k ^
  "echo Starting API on port %API_PORT%... && node server.js"

call :WaitForHttp "http://127.0.0.1:%API_PORT%/api/health" "API health endpoint"
if errorlevel 1 (
  echo ERROR: API did not become healthy in time. Check the "Driving-MVP API" window.
  exit /b 1
)

REM --- Start ngrok ---
echo Starting ngrok tunnel window...
start "Driving-MVP ngrok" cmd /k ^
  "echo Tunneling port %API_PORT% via ngrok... && ngrok http %API_PORT%"

call :WaitForTunnelUrl
if errorlevel 1 (
  echo ERROR: ngrok did not expose an HTTPS tunnel in time.
  echo Check the "Driving-MVP ngrok" window and retry.
  exit /b 1
)

echo Using API tunnel URL: %API_TUNNEL_URL%
echo Writing EXPO_PUBLIC_API_BASE to "%APP_ENV_FILE%"...

powershell -NoProfile -Command ^
  "$file = $env:APP_ENV_FILE;" ^
  "$url = $env:API_TUNNEL_URL;" ^
  "$lines = @();" ^
  "if (Test-Path -LiteralPath $file) { $lines = Get-Content -LiteralPath $file | Where-Object { $_ -notmatch '^\s*EXPO_PUBLIC_API_BASE\s*=' } }" ^
  "$lines += ('EXPO_PUBLIC_API_BASE=' + $url);" ^
  "Set-Content -LiteralPath $file -Encoding UTF8 -Value $lines"

if errorlevel 1 (
  echo ERROR: Failed writing "%APP_ENV_FILE%".
  exit /b 1
)

REM --- Start Expo ---
echo Starting Expo in tunnel mode...
start "Driving-MVP App" /D "%APP_ROOT%" cmd /k ^
  "echo Launching Expo ^(tunnel mode, ngrok provider^)... && npx expo start --host tunnel --tunnel ngrok --clear"

echo.
echo Launcher complete.
echo IMPORTANT: On each phone, fully close Expo Go and scan the NEW QR.
echo Do not open an old Recent project entry, or it may reconnect to stale LAN URLs.
exit /b 0

:RequireCommand
where %~1 >nul 2>&1
if errorlevel 1 (
  echo ERROR: %~2 not found on PATH. Install/fix it and re-run.
  exit /b 1
)
exit /b 0

:ValidateNgrokVersion
set "NGROK_VERSION="
for /f "tokens=3 delims= " %%V in ('ngrok version 2^>nul') do set "NGROK_VERSION=%%V"
if not defined NGROK_VERSION (
  echo ERROR: Unable to determine ngrok version.
  exit /b 1
)

powershell -NoProfile -Command ^
  "$v = [version]$env:NGROK_VERSION;" ^
  "$min = [version]'%NGROK_MIN_VERSION%';" ^
  "if($v -lt $min){ exit 1 }"
if errorlevel 1 (
  echo ERROR: ngrok version check failed.
  echo Found ngrok version %NGROK_VERSION%, but minimum required is %NGROK_MIN_VERSION%.
  echo Update ngrok and retry.
  exit /b 1
)
echo ngrok version OK: %NGROK_VERSION%
exit /b 0

:WaitForHttp
set "WAIT_URL=%~1"
set "WAIT_LABEL=%~2"
set /a WAIT_TRIES=%WAIT_SECONDS%/2
set /a TRY=0
:WAIT_HTTP_LOOP
set /a TRY+=1
curl.exe -fsS -o NUL "%WAIT_URL%" >nul 2>&1
if not errorlevel 1 (
  echo %WAIT_LABEL% is ready.
  exit /b 0
)
if %TRY% GEQ %WAIT_TRIES% exit /b 1
timeout /t 2 >nul
goto WAIT_HTTP_LOOP

:WaitForTunnelUrl
set /a WAIT_TRIES=%WAIT_SECONDS%/2
set /a TRY=0
set "API_TUNNEL_URL="
set "TUNNEL_TMP=%TEMP%\driving_mvp_api_tunnel_url.txt"
if exist "%TUNNEL_TMP%" del /q "%TUNNEL_TMP%" >nul 2>&1
:WAIT_TUNNEL_LOOP
set /a TRY+=1
set "API_TUNNEL_URL="
powershell -NoProfile -Command ^
  "$t = Invoke-RestMethod '%NGROK_API%' -ErrorAction Stop;" ^
  "$u = ($t.tunnels | Where-Object { $_.proto -eq 'https' } | Select-Object -First 1).public_url;" ^
  "if($u){ Set-Content -LiteralPath '%TUNNEL_TMP%' -Value $u -Encoding ascii }" >nul 2>&1
if exist "%TUNNEL_TMP%" (
  set /p API_TUNNEL_URL=<"%TUNNEL_TMP%"
  del /q "%TUNNEL_TMP%" >nul 2>&1
)
if defined API_TUNNEL_URL exit /b 0
if %TRY% GEQ %WAIT_TRIES% exit /b 1
timeout /t 2 >nul
goto WAIT_TUNNEL_LOOP
