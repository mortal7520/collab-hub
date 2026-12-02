@echo off
rem Portable StatusLine HUD shim reading daemon-materialized statusline.txt (<35s freshness)
setlocal
set "F="
if not "%COLLAB_HUB_DATA_DIR%"=="" set "F=%COLLAB_HUB_DATA_DIR%\statusline.txt"
if "%F%"=="" if not "%COLLAB_HUB_APP_ROOT%"=="" set "F=%COLLAB_HUB_APP_ROOT%\data\statusline.txt"
if "%F%"=="" if not "%COLLAB_HUB_HOME%"=="" set "F=%COLLAB_HUB_HOME%\data\statusline.txt"
if "%F%"=="" set "F=%USERPROFILE%\.collab-hub\data\statusline.txt"
if not exist "%F%" set "F=%USERPROFILE%\.collab-hub\data\statusline.txt"
if exist "%F%" (
  for /f "usebackq delims=" %%A in (`powershell -NoProfile -NonInteractive -Command "$i=Get-Item -LiteralPath $env:F -ErrorAction SilentlyContinue; if($i -and $i.Length -gt 0 -and ((Get-Date) - $i.LastWriteTime).TotalSeconds -lt 35){'fresh'}" 2^>nul`) do (
    if "%%A"=="fresh" (
      type "%F%"
      exit /b 0
    )
  )
)
node "%~dp0collab-hub.mjs" hud --format statusline
