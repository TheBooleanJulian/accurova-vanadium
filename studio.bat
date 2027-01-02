@echo off
REM Accurova Vanadium: double-click to open the local studio in your browser (this device only).
REM The tools that still run here (polaroid recaps, reel presets, transcription, renders) need this window; close it to stop.
REM The website (rhenium.accurova.com) runs in the browser on its own and does not need this window.
REM First time on a laptop: double-click polaroid-reel\setup.bat (installs Python + packages).
title Accurova Vanadium
set "PY=python"
if exist "%USERPROFILE%\.polaroid-reel\venv\Scripts\python.exe" set "PY=%USERPROFILE%\.polaroid-reel\venv\Scripts\python.exe"
"%PY%" "%~dp0studio.py" %*
if errorlevel 1 (
  echo.
  echo The studio stopped with an error. If Python or a package is missing, run polaroid-reel\setup.bat first.
  pause
)
