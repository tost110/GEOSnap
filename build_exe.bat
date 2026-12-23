@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "status=1"
pushd "%~dp0" || (
    echo FEHLER: Der GEOSnap-Ordner konnte nicht geoeffnet werden.
    goto finish
)
set "PYTHONHOME="
set "PYTHONPATH="
set "PYTHONNOUSERSITE=1"
set "PYLAUNCHER_ALLOW_INSTALL="
set "PYTHON_MANAGER_AUTOMATIC_INSTALL=0"
set "builder=build\venv\Scripts\python.exe"
set "candidate=build\staging\GEOSnap.exe"
set "probe=import sys, venv; sys.exit(sys.version_info < (3, 11))"

echo [1/4] GEOSnap - Python und Projektdateien pruefen
for %%F in (GEOSnap.py GEOSnap.spec requirements.txt config.toml assets\GEOSnap.ico geosnap\tui\styles.tcss geosnap\mapping\template\map.html geosnap\mapping\vendor\leaflet.js) do (
    if not exist "%%F" (
        echo FEHLER: %%F fehlt. Bitte das gesamte Projekt entpacken.
        goto cleanup
    )
)
if exist "%builder%" (
    "%builder%" -I -c "import pip, sys; sys.exit(sys.prefix == sys.base_prefix or sys.version_info < (3, 11))" >nul 2>&1 && goto packages
)
if exist ".venv\Scripts\python.exe" (
    set "runner=.venv\Scripts\python.exe"
    .venv\Scripts\python.exe -I -c "%probe%" >nul 2>&1 && goto create
)
set "runner=py -3"
%runner% -I -c "%probe%" >nul 2>&1 && goto create
set "runner=python"
%runner% -I -c "%probe%" >nul 2>&1 && goto create
echo FEHLER: Python 3.11 oder neuer wird benoetigt.
echo Bitte Python von https://www.python.org/downloads/ installieren und erneut starten.
goto cleanup

:create
echo Lokale Python-Umgebung wird eingerichtet ...
%runner% -I -m venv build\venv
if not "%errorlevel%"=="0" (
    echo FEHLER: Python-Umgebung konnte nicht erstellt werden. Schreibrechte pruefen.
    goto cleanup
)

:packages
echo [2/4] Pakete pruefen und fehlende Pakete installieren
"%builder%" -I -m pip --disable-pip-version-check install --quiet -r requirements.txt "pyinstaller>=6.10"
if not "%errorlevel%"=="0" (
    echo FEHLER: Installation fehlgeschlagen. Paketquelle und Netzwerkzugriff pruefen.
    goto cleanup
)
"%builder%" -B -c "from pathlib import Path; from zoneinfo import ZoneInfo; from geosnap.tui.app import GeoSnapApp; from geosnap.settings import load_settings; ZoneInfo('Europe/Berlin'); load_settings(Path('config.toml'))"
if not "%errorlevel%"=="0" (
    echo FEHLER: Bitte die oben angezeigten Paket- oder Konfigurationsfehler beheben.
    goto cleanup
)

echo [3/4] GEOSnap.exe erstellen
"%builder%" -I -m PyInstaller --clean --noconfirm --log-level WARN --distpath build\staging GEOSnap.spec
if not "%errorlevel%"=="0" goto build_failed
if not exist "%candidate%" goto build_failed

echo [4/4] Neue EXE starten und Version pruefen
"%candidate%" --version
if not "%errorlevel%"=="0" goto build_failed
if not exist "dist\" mkdir "dist"
"%builder%" -I -c "import os; os.replace(r'%candidate%', r'dist\GEOSnap.exe')"
if not "%errorlevel%"=="0" (
    echo FEHLER: EXE konnte nicht gespeichert werden. GEOSnap schliessen und Schreibrechte pruefen.
    goto cleanup
)
set "status=0"
echo.
echo Fertig: "%~dp0dist\GEOSnap.exe"
goto cleanup

:build_failed
echo FEHLER: Erstellung oder Starttest fehlgeschlagen. Siehe Meldung oben.
:cleanup
popd
:finish
if /i not "%~1"=="--no-pause" pause
exit /b %status%
