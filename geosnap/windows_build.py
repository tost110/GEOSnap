"""Number local Windows releases without modifying the checkout or earlier builds."""

import hashlib
import json
import os
import re
import subprocess
from collections.abc import Callable
from pathlib import Path
from tempfile import TemporaryDirectory

from geosnap import APP_NAME, INPUT_DIR_NAME, OUTPUT_DIR_NAME, __version__

RELEASE = re.compile(rf"{re.escape(APP_NAME)}_v(\d+\.\d+\.\d+)(?:\.exe)?", re.IGNORECASE)
STATE = ".geosnap-build.json"
PROJECT_DIRS = {"geosnap", "assets", "tests", "screenshots"}
IGNORED = {
    "build", "dist", INPUT_DIR_NAME, OUTPUT_DIR_NAME, ".git", ".venv",
    "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache",
}


def version_info(version: str):
    """Create the Windows resource only when building with PyInstaller on Windows."""
    from PyInstaller.utils.win32 import versioninfo as vi

    parts = tuple(map(int, version.split(".")))
    if not 1 <= len(parts) <= 4 or any(not 0 <= part <= 65535 for part in parts):
        raise ValueError(f"Invalid Windows version: {version}")
    numbers = parts + (0,) * (4 - len(parts))
    strings = [
        vi.StringStruct("FileDescription", APP_NAME),
        vi.StringStruct("FileVersion", version),
        vi.StringStruct("InternalName", APP_NAME),
        vi.StringStruct("OriginalFilename", f"{APP_NAME}_v{version}.exe"),
        vi.StringStruct("ProductName", APP_NAME),
        vi.StringStruct("ProductVersion", version),
    ]
    return vi.VSVersionInfo(
        ffi=vi.FixedFileInfo(filevers=numbers, prodvers=numbers),
        kids=[
            vi.StringFileInfo([vi.StringTable("040904B0", strings)]),
            vi.VarFileInfo([vi.VarStruct("Translation", [0x0409, 1200])]),
        ],
    )


def file_hash(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def project_hash(root: Path) -> str:
    """Track names and contents, including additions and deletions, without Git."""
    digest = hashlib.sha256()

    def fail(error: OSError) -> None:
        raise error

    for folder, dirs, files in os.walk(root, onerror=fail):
        here = Path(folder)
        dirs[:] = sorted(
            name for name in dirs
            if name.casefold() not in IGNORED and (here != root or name in PROJECT_DIRS)
        )
        for name in sorted(files):
            path = here / name
            if name.endswith((".pyc", ".pyo", ".log", "~")) or path.is_symlink():
                continue
            if here == root and name not in {".gitignore", "LICENSE", "requirements.txt"}:
                if path.suffix.lower() not in {".py", ".spec", ".bat", ".cmd", ".toml", ".md"}:
                    continue
            digest.update(path.relative_to(root).as_posix().encode("utf-8") + b"\0")
            digest.update(file_hash(path).encode("ascii"))
    return digest.hexdigest()


def _read_state(dist: Path) -> dict:
    try:
        data = json.loads((dist / STATE).read_text(encoding="ascii"))
    except (FileNotFoundError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _directories(folder: Path) -> None:
    for name in (INPUT_DIR_NAME, OUTPUT_DIR_NAME):
        (folder / name).mkdir(exist_ok=True)


def build_windows(root: Path, dist: Path, package: Callable[[Path, str], None]) -> Path:
    """Build in isolation and publish the complete directory only after a start test."""
    dist.mkdir(parents=True, exist_ok=True)
    fingerprint = project_hash(root)
    state = _read_state(dist)
    # Include flat executables from older releases and folders without metadata.
    names = [entry.name for entry in dist.iterdir()] + [str(state.get("folder", ""))]
    latest = max(
        (tuple(map(int, match[1].split("."))) for name in names if (match := RELEASE.fullmatch(name))),
        default=(0, 0, 0),
    )
    base = tuple(map(int, __version__.split(".")))
    if latest >= base:
        stem = f"{APP_NAME}_v{'.'.join(map(str, latest))}"
        old = dist / stem / f"{stem}.exe"
        if (
            state.get("folder") == stem
            and state.get("project") == fingerprint
            and old.is_file()
            and state.get("exe") == file_hash(old)
        ):
            _directories(old.parent)
            print(f"[4/4] Projekt unveraendert. Vorhandene EXE: {old}")
            return old
        version = f"{latest[0]}.{latest[1]}.{latest[2] + 1}"
    else:
        version = __version__

    stem = f"{APP_NAME}_v{version}"
    target = dist / stem
    print(f"[4/4] {stem}.exe erstellen und testen ...", flush=True)
    with TemporaryDirectory(prefix=".geosnap-", dir=dist) as temp:
        staged = Path(temp) / stem
        staged.mkdir()
        package(staged, version)
        candidate = staged / f"{stem}.exe"
        result = subprocess.run(
            [candidate, "--version"], check=True, stdout=subprocess.PIPE, text=True, timeout=120
        )
        expected = f"{APP_NAME} {version}"
        if result.stdout.strip() != expected:
            raise ValueError(f"Erwartet: {expected!r}, erhalten: {result.stdout.strip()!r}")
        if project_hash(root) != fingerprint:
            raise RuntimeError("Projekt waehrend des Builds geaendert. Bitte erneut starten.")
        _directories(staged)
        record = {"folder": stem, "project": fingerprint, "exe": file_hash(candidate)}
        metadata = Path(temp) / STATE
        metadata.write_text(json.dumps(record), encoding="ascii")
        # A concurrent build may have published this version in the meantime.
        if target.exists():
            raise FileExistsError(target)
        staged.rename(target)
        metadata.replace(dist / STATE)
    output = target / candidate.name
    print(f"Fertig: {output}")
    return output
