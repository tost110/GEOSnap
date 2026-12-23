"""Exercise release publication on a temporary filesystem without Windows or PyInstaller."""

import runpy
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from geosnap import APP_NAME
from geosnap.windows_build import STATE, ProjectChangedError, build_windows, map_resources, project_hash


class WindowsBuildTests(unittest.TestCase):
    def setUp(self):
        work = TemporaryDirectory(prefix="#github GEOSnap build ! ")
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        self.dist = self.root / "dist"
        self.source = self.root / "geosnap" / "entry.py"
        self.source.parent.mkdir()
        self.source.write_bytes(b"first")
        self.built = []
        self.run = self.enterContext(patch("geosnap.windows_build.subprocess.run"))
        self.enterContext(patch("geosnap.windows_build.__version__", "0.15.1"))
        self.enterContext(patch("builtins.print"))

    def package(self, folder, version):
        self.built.append(version)
        (folder / f"{APP_NAME}_v{version}.exe").write_bytes(self.source.read_bytes())
        self.run.return_value.stdout = f"{APP_NAME} {version}\r\n"

    def build(self):
        return build_windows(self.root, self.dist, self.package)

    def test_change_creates_an_independent_complete_folder(self):
        first = self.build()
        self.assertEqual(first, self.dist / "GEOSnap_v0.15.1" / "GEOSnap_v0.15.1.exe")
        self.assertEqual(self.run.call_args.args[0][1], "--version")
        self.assertTrue(self.run.call_args.kwargs["check"])
        for path in ("input/test", "output/test", "config.toml"):
            (first.parent / path).write_bytes(b"keep")
        self.source.write_bytes(b"other")
        second = self.build()
        self.assertEqual(second, self.dist / "GEOSnap_v0.15.2" / "GEOSnap_v0.15.2.exe")
        self.assertEqual(first.read_bytes(), b"first")
        self.assertEqual(second.read_bytes(), b"other")
        self.assertEqual({p.name for p in second.parent.iterdir()}, {second.name, "input", "output"})
        for name in ("input", "output"):
            self.assertEqual(list((second.parent / name).iterdir()), [])
        for path in ("input/test", "output/test", "config.toml"):
            self.assertEqual((first.parent / path).read_bytes(), b"keep")

    def test_unchanged_sources_do_not_rebuild_or_consume_a_version(self):
        first = self.build()
        self.source.touch()
        for name in ("build/temp.py", ".git/HEAD", ".venv/site.py", "geosnap/__pycache__/x.pyc",
                     "input/record.txt", "output/map.html", "dist/GEOSnap_v0.15.1/input/case.py"):
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"ignore")
        (first.parent / "output").rmdir()
        self.assertEqual(self.build(), first)
        self.assertTrue((first.parent / "output").is_dir())
        self.assertEqual(self.built, ["0.15.1"])
        self.assertEqual(self.run.call_count, 1)

    def test_resources_config_docs_renames_and_deletions_count(self):
        self.build()
        asset = self.root / "assets" / "icon.ico"
        asset.parent.mkdir()
        asset.write_bytes(b"image")
        self.build()
        asset = asset.rename(asset.with_name("new.ico"))
        self.build()
        asset.unlink()
        self.build()
        for name in ("config.toml", "README.md", "requirements.txt", "build_exe.bat", "GEOSnap.spec",
                     "NEW.md", "Windows-Map-Test.cmd"):
            (self.root / name).write_bytes(b"changed")
            self.build()
        self.assertEqual(self.built, [f"0.15.{n}" for n in range(1, 12)])

    def test_legacy_exes_and_version_folders_are_reserved_numerically(self):
        (self.dist / "GEOSnap_v0.15.9").mkdir(parents=True)
        for name in ("GEOSnap.exe", "GEOSnap_v0.15.10.exe"):
            (self.dist / name).write_bytes(b"keep")
        self.assertEqual(self.build().stem, "GEOSnap_v0.15.11")
        self.assertEqual((self.dist / "GEOSnap_v0.15.10.exe").read_bytes(), b"keep")
        self.assertEqual((self.dist / "GEOSnap.exe").read_bytes(), b"keep")
        with patch("geosnap.windows_build.__version__", "0.16.0"):
            self.assertEqual(self.build().stem, "GEOSnap_v0.16.0")

    def test_modified_binary_or_lost_metadata_never_causes_an_overwrite(self):
        first = self.build()
        first.write_bytes(b"keep")
        second = self.build()
        self.assertEqual(first.read_bytes(), b"keep")
        self.assertEqual(second.stem, "GEOSnap_v0.15.2")
        (self.dist / STATE).write_bytes(b"corrupt")
        self.assertEqual(self.build().stem, "GEOSnap_v0.15.3")
        self.assertTrue(second.is_file())

    def test_failed_or_mismatched_build_preserves_data_and_retries_same_number(self):
        first = self.build()
        previous = (self.dist / STATE).read_bytes()
        self.source.write_bytes(b"changed")

        def mismatch(folder, version):
            self.package(folder, version)
            self.run.return_value.stdout = "GEOSnap 0.1.1"

        with self.assertRaises(ValueError):
            build_windows(self.root, self.dist, mismatch)
        self.run.side_effect = subprocess.CalledProcessError(1, "start")
        with self.assertRaises(subprocess.CalledProcessError):
            self.build()
        self.run.side_effect = None
        self.assertEqual((self.dist / STATE).read_bytes(), previous)
        self.assertEqual(first.read_bytes(), b"first")
        self.assertEqual(set(self.dist.iterdir()), {first.parent, self.dist / STATE})
        self.assertEqual(self.build().stem, "GEOSnap_v0.15.2")

    def test_change_during_packaging_cannot_publish_stale_sources(self):
        def changed(folder, version):
            self.package(folder, version)
            self.source.write_bytes(b"changed during build")

        with self.assertRaisesRegex(ProjectChangedError, "geosnap/entry.py"):
            build_windows(self.root, self.dist, changed)
        self.assertEqual(list(self.dist.iterdir()), [])
        self.assertEqual(self.build().stem, "GEOSnap_v0.15.1")

    def test_windows_metadata_and_temporary_files_cannot_break_or_renumber_a_build(self):
        template = self.root / "geosnap/mapping/template"
        template.mkdir(parents=True)
        (template / "map.html").write_bytes(b"map")
        before = project_hash(self.root)

        def noisy_build(folder, version):
            self.package(folder, version)
            for name in (
                "assets/desktop.ini", "screenshots/Thumbs.db", "geosnap/analysis/tmp.cache",
                "geosnap/mapping/template/map_core.js.tmp", "geosnap/mapping/template/.temp.js",
                "geosnap/mapping/vendor/Thumbs.db", "geosnap/tui/__pycache__/style.pyc",
                "build/GEOSnap/_build_version.txt", "build/GEOSnap/xref-GEOSnap.html",
                "geosnap/.cache/transient.py", "geosnap/~editor.py", "tests/output/generated.py",
                "~README.md", ".edit.py", "geosnap/~editing/draft.py",
            ):
                path = self.root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"noise")

        first = build_windows(self.root, self.dist, noisy_build)
        self.assertEqual(project_hash(self.root), before)
        self.assertEqual(map_resources(self.root), [(str(template / "map.html"), "geosnap/mapping/template")])
        self.assertEqual(self.build(), first)
        self.assertEqual(self.built, ["0.15.1"])

    def test_map_changes_report_the_added_and_deleted_file_and_protect_last_release(self):
        folder = self.root / "geosnap/mapping/template"
        folder.mkdir(parents=True)
        old = folder / "map_old.js"
        old.write_bytes(b"map")
        first = self.build()
        state = (self.dist / STATE).read_bytes()
        self.source.write_bytes(b"new")

        def changed(folder, version):
            self.package(folder, version)
            old.rename(old.with_name("map_new.js"))

        with self.assertRaises(ProjectChangedError) as caught:
            build_windows(self.root, self.dist, changed)
        self.assertIn("geosnap/mapping/template/map_old.js", str(caught.exception))
        self.assertIn("geosnap/mapping/template/map_new.js", str(caught.exception))
        self.assertNotIn(str(self.root), str(caught.exception))
        self.assertEqual(first.read_bytes(), b"first")
        self.assertEqual((self.dist / STATE).read_bytes(), state)
        self.assertEqual(self.build().stem, "GEOSnap_v0.15.2")

    def test_documentation_change_is_counted_next_time_without_invalidating_the_exe(self):
        def editing(folder, version):
            self.package(folder, version)
            (self.root / "README.md").write_bytes(b"documentation updated")

        first = build_windows(self.root, self.dist, editing)
        self.assertEqual(first.stem, "GEOSnap_v0.15.1")
        self.assertEqual(self.build().stem, "GEOSnap_v0.15.2")
        self.assertEqual(self.build().stem, "GEOSnap_v0.15.2")

    def test_another_build_finishing_first_cannot_be_overwritten(self):
        target = self.dist / "GEOSnap_v0.15.1"

        def concurrent(folder, version):
            self.package(folder, version)
            target.mkdir()
            (target / "GEOSnap_v0.15.1.exe").write_bytes(b"already published")

        with self.assertRaises(FileExistsError):
            build_windows(self.root, self.dist, concurrent)
        self.assertEqual((target / "GEOSnap_v0.15.1.exe").read_bytes(), b"already published")
        self.assertEqual(self.build().stem, "GEOSnap_v0.15.2")

    def test_frozen_version_is_independent_of_the_filename_and_dist(self):
        init = self.root / "geosnap" / "__init__.py"
        init.write_bytes((Path(__file__).parents[1] / "geosnap" / "__init__.py").read_bytes())
        (init.parent / "_build_version.txt").write_text("0.15.32", encoding="ascii")
        with patch.object(sys, "frozen", True, create=True), patch.object(sys, "platform", "win32"):
            self.assertEqual(runpy.run_path(str(init))["__version__"], "0.15.32")
