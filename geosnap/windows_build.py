"""Use the application version for the Windows filename, properties and start test."""

import subprocess
from pathlib import Path

from geosnap import APP_NAME, __version__

EXE_NAME = f"{APP_NAME}_v{__version__}.exe"


def version_info():
    """Create the Windows resource only when building with PyInstaller on Windows."""
    from PyInstaller.utils.win32 import versioninfo as vi

    parts = tuple(map(int, __version__.split(".")))
    if not 1 <= len(parts) <= 4 or any(not 0 <= part <= 65535 for part in parts):
        raise ValueError(f"Invalid Windows version: {__version__}")
    numbers = parts + (0,) * (4 - len(parts))
    strings = [
        vi.StringStruct("FileDescription", APP_NAME),
        vi.StringStruct("FileVersion", __version__),
        vi.StringStruct("InternalName", APP_NAME),
        vi.StringStruct("OriginalFilename", EXE_NAME),
        vi.StringStruct("ProductName", APP_NAME),
        vi.StringStruct("ProductVersion", __version__),
    ]
    return vi.VSVersionInfo(
        ffi=vi.FixedFileInfo(filevers=numbers, prodvers=numbers),
        kids=[
            vi.StringFileInfo([vi.StringTable("040904B0", strings)]),
            vi.VarFileInfo([vi.VarStruct("Translation", [0x0409, 1200])]),
        ],
    )


def publish(root: Path) -> Path:
    """Replace only the matching release after the staged EXE identifies itself."""
    candidate = root / "build" / "staging" / EXE_NAME
    result = subprocess.run(
        [candidate, "--version"], check=True, stdout=subprocess.PIPE, text=True, timeout=120
    )
    expected = f"{APP_NAME} {__version__}"
    if result.stdout.strip() != expected:
        raise ValueError(f"Erwartet: {expected!r}, erhalten: {result.stdout.strip()!r}")
    destination = root / "dist" / EXE_NAME
    destination.parent.mkdir(exist_ok=True)
    return candidate.replace(destination)


if __name__ == "__main__":
    try:
        output = publish(Path(__file__).resolve().parents[1])
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        raise SystemExit(f"FEHLER: {error}") from None
    print(f"Fertig: {output}")
