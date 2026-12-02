@echo off
rem Zero-Node <3ms StatusLine HUD fast shim reading daemon-materialized statusline.txt
setlocal
set "F=%COLLAB_HUB_APP_ROOT%\data\statusline.txt"
if "%COLLAB_HUB_APP_ROOT%"=="" set "F=D:\Apps\CollabHub\data\statusline.txt"
if not exist "%F%" set "F=%USERPROFILE%\.collab-hub\data\statusline.txt"
if exist "%F%" (
  type "%F%"
  exit /b 0
)
node "%~dp0collab-hub.mjs" hud --format statusline
