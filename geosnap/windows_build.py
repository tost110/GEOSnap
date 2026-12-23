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
BUILD_FILES = {
    "GEOSnap.py", "GEOSnap.spec", "build_exe.bat", "config.toml", "requirements.txt",
}
PROJECT_EXTENSIONS = {".py", ".spec", ".bat", ".cmd", ".toml", ".md"}
SKIP_DIRS = {"build", "dist", INPUT_DIR_NAME, OUTPUT_DIR_NAME, "__pycache__"}
IMAGES = {".ico", ".png", ".jpg", ".jpeg", ".webp", ".svg"}
MAP_DIRS = {"geosnap/mapping/template", "geosnap/mapping/vendor"}


class ProjectChangedError(RuntimeError):
    """A file used to create the executable changed while packaging."""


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


def map_resources(root: Path) -> list[tuple[str, str]]:
    """Bundle the same map resources that the version check tracks."""
    resources = []
    for folder in sorted(MAP_DIRS):
        if not (root / folder).is_dir():
            continue
        for path in sorted((root / folder).iterdir()):
            if path.name.startswith((".", "~", "#")) or path.is_symlink():
                continue
            if path.suffix.lower() in {".js", ".css", ".html"} or path.match("LICENSE*.txt"):
                if path.is_file():
                    resources.append((str(path), folder))
    return resources


def _checksums(root: Path, paths: list[Path], trees: dict[str, set[str]]) -> dict[str, str]:
    """Track only source and resource types. Ignore OS metadata and temporary files."""

    def fail(error: OSError) -> None:
        raise error

    for tree, extensions in trees.items():
        if not (root / tree).is_dir():
            continue
        for folder, dirs, names in os.walk(root / tree, onerror=fail):
            dirs[:] = [d for d in dirs if not d.startswith((".", "~", "#")) and d.casefold() not in SKIP_DIRS]
            paths.extend(
                Path(folder) / name for name in names
                if not name.startswith((".", "~", "#")) and Path(name).suffix.lower() in extensions
            )
    return {
        path.relative_to(root).as_posix(): file_hash(path)
        for path in paths if path.is_file() and not path.is_symlink()
    }


def _build_inputs(root: Path) -> dict[str, str]:
    paths = [root / name for name in BUILD_FILES]
    paths.extend(Path(source) for source, _ in map_resources(root))
    return _checksums(root, paths, {"geosnap": {".py", ".tcss"}, "assets": IMAGES})


def project_hash(root: Path, inputs: dict[str, str] | None = None) -> str:
    # Documentation and tests count for numbering but are not part of the executable.
    if inputs is None:
        inputs = _build_inputs(root)
    paths = [
        path for path in root.iterdir()
        if path.name in {".gitignore", "LICENSE"} or (
            path.name not in BUILD_FILES
            and not path.name.startswith((".", "~", "#"))
            and path.suffix.lower() in PROJECT_EXTENSIONS
        )
    ]
    extra = _checksums(root, paths, {"tests": {".py", ".js"}, "screenshots": IMAGES})
    data = json.dumps(inputs | extra, sort_keys=True).encode("utf-8")
    return hashlib.sha256(data).hexdigest()


def _check_inputs(root: Path, before: dict[str, str]) -> None:
    after = _build_inputs(root)
    changed = sorted(name for name in before.keys() | after.keys() if before.get(name) != after.get(name))
    if changed:
        details = "\n".join(f"  {name}" for name in changed[:10])
        if len(changed) > 10:
            details += f"\n  ... und {len(changed) - 10} weitere"
        raise ProjectChangedError(
            "Diese Projektdateien haben sich beim Erstellen geaendert:\n"
            f"{details}\nDie unvollstaendige Fassung wurde verworfen."
        )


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
    root = root.resolve()
    before = _build_inputs(root)
    fingerprint = project_hash(root, before)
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
        _check_inputs(root, before)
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
