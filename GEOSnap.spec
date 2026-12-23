# Copyright (c) 2026 ot2i7ba
# https://github.com/ot2i7ba/
# This code is licensed under the MIT License (see LICENSE for details).

# PyInstaller build specification for GEOSnap (console application, one file).
import sys
from pathlib import Path

from PyInstaller.config import CONF
from PyInstaller.utils.hooks import collect_all, collect_data_files, collect_submodules

# The batch build runs Python in isolated mode, without the project on sys.path.
sys.path.insert(0, SPECPATH)
from geosnap import APP_NAME
from geosnap.windows_build import ProjectChangedError, build_windows, map_resources, version_info


def package(folder, version):
    # PyInstaller's one-file EXE writes to CONF["distpath"]. Keep the final
    # directory untouched until the complete executable has been checked.
    CONF["distpath"] = str(folder)
    textual_datas, textual_binaries, textual_hidden_imports = collect_all("textual")

    resources = map_resources(Path(SPECPATH))
    for resource in ("map.html", "leaflet.js"):
        if not any(Path(path).name == resource for path, _ in resources):
            raise SystemExit(f"FEHLER: Kartendatei {resource} fehlt.")
    bundled_resources = resources + [
        ("geosnap/tui/styles.tcss", "geosnap/tui"),
        ("config.toml", "."),
    ]

    if version:
        # Freeze the selected version without editing the source or reading dist at runtime.
        stamp = Path(workpath) / "_build_version.txt"
        stamp.write_text(version, encoding="ascii")
        bundled_resources.append((str(stamp), "geosnap"))

    analysis = Analysis(
        ["GEOSnap.py"],
        pathex=[],
        binaries=textual_binaries,
        datas=bundled_resources + textual_datas + collect_data_files("tzdata"),
        # ZoneInfo loads the regional tzdata packages by name on Windows.
        hiddenimports=textual_hidden_imports + collect_submodules("tzdata"),
        hookspath=[],
        runtime_hooks=[],
        excludes=[],
        noarchive=False,
    )

    archive = PYZ(analysis.pure)

    EXE(
        archive,
        analysis.scripts,
        analysis.binaries,
        analysis.datas,
        [],
        name=f"{APP_NAME}_v{version}.exe" if version else APP_NAME,
        version=version_info(version) if version else None,
        debug=False,
        strip=False,
        upx=False,
        console=True,
        icon="assets/GEOSnap.ico",
    )


if sys.platform == "win32":
    try:
        build_windows(Path(SPECPATH), Path(DISTPATH), package)
    except ProjectChangedError as error:
        # Only this condition is eligible for the batch file's single retry.
        print(error, file=sys.stderr, flush=True)
        raise SystemExit(75) from None
    finally:
        CONF["distpath"] = DISTPATH
else:
    package(DISTPATH, None)
