"""Check release naming and replacement without running a Windows binary."""

import subprocess
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from geosnap import APP_NAME, __version__
from geosnap.windows_build import EXE_NAME, publish


class WindowsBuildTests(unittest.TestCase):
    def setUp(self):
        work = TemporaryDirectory(prefix="GEOSnap build ")
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        self.name = f"{APP_NAME}_v{__version__}.exe"
        self.target = self.root / "dist" / self.name
        self.candidate = self.root / "build" / "staging" / self.name
        self.candidate.parent.mkdir(parents=True)
        self.candidate.write_bytes(b"new")

    @patch("geosnap.windows_build.subprocess.run")
    def test_first_build_and_rebuild_use_only_the_current_filename(self, run):
        self.assertEqual(EXE_NAME, self.name)
        run.return_value.stdout = f"{APP_NAME} {__version__}\r\n"
        self.assertEqual(publish(self.root), self.target)
        self.assertEqual(run.call_args.args[0], [self.candidate, "--version"])
        self.assertTrue(run.call_args.kwargs["check"])
        self.assertEqual(list(self.target.parent.iterdir()), [self.target])
        self.assertEqual(self.target.read_bytes(), b"new")
        others = [self.target.parent / name for name in ("GEOSnap_v0.1.0.exe", "GEOSnap.exe", "config.toml")]
        for other in others:
            other.write_bytes(b"keep")
        self.candidate.write_bytes(b"rebuilt")
        publish(self.root)
        self.assertEqual(self.target.read_bytes(), b"rebuilt")
        for other in others:
            self.assertEqual(other.read_bytes(), b"keep")

    @patch("geosnap.windows_build.subprocess.run")
    def test_wrong_version_or_failed_start_preserves_existing_build(self, run):
        self.target.parent.mkdir()
        self.target.write_bytes(b"old")
        run.return_value.stdout = f"{APP_NAME} 99.0.0\n"
        with self.assertRaises(ValueError):
            publish(self.root)
        run.side_effect = subprocess.CalledProcessError(1, "start")
        with self.assertRaises(subprocess.CalledProcessError):
            publish(self.root)
        self.assertEqual(self.target.read_bytes(), b"old")
        self.assertEqual(self.candidate.read_bytes(), b"new")

    def test_missing_exe_cannot_replace_the_previous_version(self):
        self.candidate.unlink()
        self.target.parent.mkdir()
        self.target.write_bytes(b"previous")
        with self.assertRaises(FileNotFoundError):
            publish(self.root)
        self.assertEqual(self.target.read_bytes(), b"previous")
