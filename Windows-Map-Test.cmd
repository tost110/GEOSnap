@echo off
setlocal
pushd "%~dp0" || (
    echo Cannot open the GEOSnap project directory.
    pause
    exit /b 1
)
set "PYLAUNCHER_ALLOW_INSTALL="
set "PYTHON_MANAGER_AUTOMATIC_INSTALL=0"
set "PYTHONPATH="
set "check=import sys; from geographiclib.geodesic import Geodesic; from zoneinfo import ZoneInfo; ZoneInfo('Europe/Berlin'); sys.exit(0 if sys.version_info[:2] >= (3, 11) else 1)"
set "runner=.venv\Scripts\python.exe"
if not exist "%runner%" goto builder
%runner% -B -c "%check%" >nul 2>nul && goto run
:builder
set "runner=build\venv\Scripts\python.exe"
if not exist "%runner%" goto launcher
%runner% -B -c "%check%" >nul 2>nul && goto run
:launcher
set "runner=py -3"
%runner% -B -c "%check%" >nul 2>nul && goto run
set "runner=python"
%runner% -B -c "%check%" >nul 2>nul && goto run
echo Cannot find Python 3.11 or newer with geographiclib and Berlin time zone data.
echo Use an existing GEOSnap environment with the packages from requirements.txt.
set "status=1"
goto finish
:run
%runner% -B tests\visual_windows.py
set "status=%errorlevel%"
:finish
popd
pause
exit /b %status%
