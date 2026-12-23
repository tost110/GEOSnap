"""Optional Windows screenshots for manual inspection. Never read a case or user config."""

import csv
import logging
import os
import shutil
import struct
import subprocess
import sys
import tempfile
from datetime import datetime
from pathlib import Path
from unittest.mock import Mock

if __name__ == "__main__" and sys.platform != "win32":
    sys.exit("This optional screenshot test runs on Windows only.")

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from geosnap.extraction.csv_reader import CsvMapping
from geosnap.extraction.models import SourceDescriptor
from geosnap.project.map_server import serve_map_file
from geosnap.project.pipeline import ProjectRequest, ProjectStatus, run_project
from geosnap.project.speed_range_record import read_map_payload
from geosnap.project.verify import verify_project
from geosnap.settings import MapSettings, OnlineSettings, Settings, TimezoneSettings

SIZES = ((1366, 768), (1920, 1080))


def build_map(folder: Path) -> Path:
    """Two synthetic walks with isolated long records and a shared stay at the centre."""
    mapping = CsvMapping(
        delimiter=",", latitude="lat", longitude="lon", timestamp="utc",
        time_format="iso", accuracy="radius", label="label", note="note",
    )
    # Minute, latitude and longitude offsets (0.00001 degrees).
    route = [
        (0, 0, 700), (1, 24, 640), (2, 48, 590), (3, 61, 530),
        (4, 65, 470), (5, 65, 395), (7, 42, 230), (9, 24, 84),
        (10, 8, 24), (13, 14, 12), (16, 11, -9), (19, 3, -19),
        (22, -9, -15), (25, -4, 4), (27, -34, 52), (28, -59, 115),
        (29, -70, 165), (30, -85, 235), (31, -88, 315), (32, -81, 380),
    ]
    sources = []
    for source_id, label, colour, side in [(1, "West", "#1266B0", -1), (2, "East", "#D14927", 1)]:
        path = folder / f"{label}.csv"
        with path.open("w", newline="", encoding="utf-8") as stream:
            writer = csv.writer(stream)
            writer.writerow(["lat", "lon", "utc", "radius", "label", "note"])
            for minute, north, east in route:
                name = f"{label} pier" if minute == 7 else ""
                note = ("Synthetic field for testing line wrapping and scrolling. " * 22) if name else ""
                writer.writerow([
                    f"{50.27350 + side * north / 100000:.5f}", f"{8.24650 + side * east / 100000:.5f}",
                    f"2026-09-23T07:{minute:02d}:00Z", 5 + minute % 11, name, note,
                ])
        sources.append(SourceDescriptor(
            source_id, label, "smartphone", colour, path, "csv", csv_mapping=mapping.to_document()
        ))
    request = ProjectRequest(tuple(sources), "Synthetic_walks", False)
    settings = Settings(
        timezone=TimezoneSettings("Europe/Berlin"), map=MapSettings(tile_source="none"),
        online=OnlineSettings(enabled=False),
    )
    client = Mock()
    result = run_project(request, settings, folder, Mock(), lambda: False, online_client=client)
    if result.status != ProjectStatus.COMPLETED or not result.workspace or result.warnings:
        raise RuntimeError(result.error_message or "; ".join(result.warnings) or "Map generation failed.")
    report = verify_project(result.workspace.directory)
    if report.deviation_count or not report.sources_fully_checked:
        raise RuntimeError("Synthetic project or source verification failed.")
    path = result.workspace.map_html_path
    data = read_map_payload(path.read_text(encoding="utf-8"))
    if client.mock_calls or data["online"]["enabled"] or data["tile_source"] != "none":
        raise RuntimeError("The test map is not offline.")
    if (
        len(data["points"]) != 2 * len(route)
        or not data["capabilities"]["shared_places"]
        or sum(len(p["line"]) > 1000 for p in data["points"]) != 2
    ):
        raise RuntimeError("The map is missing expected records, long fields or shared places.")
    return path


def find_browser() -> Path:
    for binary in ("Microsoft/Edge/Application/msedge.exe", "Google/Chrome/Application/chrome.exe"):
        for key in ("ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "LOCALAPPDATA"):
            if root := os.environ.get(key):
                candidate = Path(root) / binary
                if candidate.is_file():
                    return candidate
    raise RuntimeError("No Edge or Chrome installation found in the standard Windows locations.")


class MapRequest(logging.Handler):
    """Only the project's map route can return HTTP 200 on GET."""

    served = False

    def emit(self, record):
        message = record.getMessage()
        if message.startswith("Map server GET ") and message.endswith(" -> 200"):
            self.served = True


def capture(browser: Path, url: str, folder: Path, size: tuple[int, int]) -> Path:
    width, height = size
    name = f"{width}x{height}"
    print(f"Capturing {name} with {browser.name} ...", flush=True)
    image = folder / f"{name}.png"
    command = [
        str(browser), "--headless", "--no-first-run", "--no-default-browser-check",
        "--disable-background-networking", "--disable-sync",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        f"--user-data-dir={folder / name}", "--force-device-scale-factor=1",
        f"--window-size={width},{height}", "--virtual-time-budget=1500", f"--screenshot={image}", url,
    ]
    log = logging.getLogger("geosnap.project.map_server")
    request = MapRequest()
    previous = log.level
    log.setLevel(logging.INFO)
    log.addHandler(request)
    try:
        process = subprocess.Popen(
            command, cwd=folder, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
        )
        try:
            code = process.wait(timeout=90)
        except subprocess.TimeoutExpired:
            raise RuntimeError(
                f"{browser.name} did not exit within 90 seconds. No process was stopped."
            ) from None
    finally:
        log.removeHandler(request)
        log.setLevel(previous)
    if code or not request.served or not image.is_file():
        raise RuntimeError(
            f"Capture failed for {name} (exit {code}, map served: {request.served}, "
            f"PNG created: {image.is_file()})."
        )
    png = image.read_bytes()
    if (
        not png.startswith(bytes.fromhex("89504e470d0a1a0a0000000d49484452"))
        or b"IDAT" not in png[33:]
        or struct.unpack(">II", png[16:24]) != size
        or not png.endswith(bytes.fromhex("0000000049454e44ae426082"))
    ):
        raise RuntimeError(f"Expected a complete {name} PNG from {browser.name}.")
    return image


def main() -> None:
    browser = find_browser()
    # Edge may keep files locked while its child processes exit. Preserve the
    # actual capture error, including on timeout.
    with tempfile.TemporaryDirectory(prefix="geosnap-", ignore_cleanup_errors=True) as work:
        folder = Path(work)
        demo = build_map(folder)
        server = serve_map_file(demo)
        try:
            pictures = [capture(browser, server.url, folder, size) for size in SIZES]
        finally:
            server.stop()
        output = ROOT / "output"
        output.mkdir(exist_ok=True)
        prefix = datetime.now().strftime("Windows-Map-Test-%Y%m%d-%H%M%S-")
        results = Path(tempfile.mkdtemp(prefix=prefix, dir=output))
        try:
            shutil.copyfile(demo, results / "Demo.html")
            for picture in pictures:
                shutil.copyfile(picture, results / picture.name)
        except OSError:
            shutil.rmtree(results)
            raise
    if folder.exists():
        print(f"Some files are still in use. Temporary folder: {folder}")
    print(f"Two screenshots and Demo.html saved for manual inspection in\n{results}")
    print("Open Demo.html to check hover, scrolling, clicks and Escape manually.")


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError, ValueError) as error:
        sys.exit(f"Windows map test failed: {error}")
