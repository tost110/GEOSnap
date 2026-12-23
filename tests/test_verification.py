"""Integrity checks on self-contained, temporary GEOSnap projects."""

import hashlib
import io
import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from geosnap.project.manifest import MANIFEST_FILE_NAME, parse_manifest_line, write_manifest
from geosnap.project.metadata import write_metadata
from geosnap.project.verify import (
    EXIT_DEVIATION,
    EXIT_OK,
    EXIT_USAGE,
    GENESIS_PREVIOUS_LINE_SHA256,
    run_verify,
    verify_project,
)


class VerificationTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.project = self.root / "project"
        self.project.mkdir()
        self.manifest = self.project / MANIFEST_FILE_NAME

    def verify(self, expected):
        stream = io.StringIO()
        self.assertEqual(run_verify(str(self.project), stream), expected, stream.getvalue())
        return stream.getvalue()

    def link(self, path, target):
        try:
            path.symlink_to(target, target_is_directory=target.is_dir())
        except OSError as error:
            self.skipTest(f"Symlinks unavailable: {error}")

    def test_empty_and_duplicate_manifests(self):
        self.manifest.write_bytes(b" \n")
        self.assertIn("lists no files", self.verify(EXIT_DEVIATION))
        (self.project / "results").write_bytes(b"data")
        write_manifest(self.project)
        self.manifest.write_bytes(self.manifest.read_bytes() * 2)
        self.assertIn("duplicate", self.verify(EXIT_DEVIATION))

    def test_noncanonical_names(self):
        for name in ("./map", "../map", "a//b", "a/./b", "file\x00name", "a/", "C:/file"):
            with self.subTest(name=name):
                self.assertIsNone(parse_manifest_line("f" * 64 + "  " + name))

    def test_manifest_link_is_never_read(self):
        target = self.root / "other"
        target.write_bytes(b"")
        self.link(self.manifest, target)
        self.assertIn("link", self.verify(EXIT_USAGE))

    def test_manifest_cannot_follow_a_parent_directory_link(self):
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "data").write_bytes(b"data")
        self.link(self.project / "sub", outside)
        self.manifest.write_text(hashlib.sha256(b"data").hexdigest() + "  sub/data\n")
        with patch("geosnap.project.verify.sha256_of_file") as digest:
            self.assertIn("link", self.verify(EXIT_DEVIATION))
            digest.assert_not_called()

    def test_source_absent_different_and_matching(self):
        path = self.root / "source.gpx"
        source = {
            "id": 1, "label": "A", "path": str(path),
            "sha256_scope": "whole file", "sha256": hashlib.sha256(b"original").hexdigest(),
        }
        write_metadata(self.project / "metadata.json", {"sources": [source]})
        write_manifest(self.project)
        self.assertIn("source verification incomplete", self.verify(EXIT_OK))
        path.write_bytes(b"changed")
        self.assertIn("MISMATCH", self.verify(EXIT_DEVIATION))
        path.write_bytes(b"original")
        self.assertIn("everything matches", self.verify(EXIT_OK))

    def test_records_stream_and_preserve_the_anchor_for_both_chains(self):
        (self.project / "results").write_bytes(b"data")
        write_manifest(self.project)
        for folder in ("search_areas", "speed_ranges"):
            directory = self.project / folder
            directory.mkdir()
            previous = GENESIS_PREVIOUS_LINE_SHA256
            records = directory / "records.jsonl"
            with records.open("wb") as stream:
                for index in range(3):
                    name = f"result_{index}.json"
                    content = str(index).encode()
                    (directory / name).write_bytes(content)
                    line = json.dumps({
                        "previous_line_sha256": previous,
                        "files": {name: hashlib.sha256(content).hexdigest()},
                    }).encode()
                    stream.write(line + b"\n")
                    previous = hashlib.sha256(line).hexdigest()
        report = verify_project(self.project)
        self.assertEqual(report.deviation_count, 0)
        self.assertEqual(len(report.record_chains), 2)
        for chain in report.record_chains:
            self.assertEqual(chain.record_count, 3)
            self.assertEqual(chain.last_line_sha256, previous)
        original = records.read_bytes()
        records.write_bytes(original[:-1])
        self.assertIn("missing final line feed", self.verify(EXIT_DEVIATION))
        records.write_bytes(original.replace(b'"previous_line_sha256": "0', b'"previous_line_sha256": "1'))
        self.assertIn("CHAIN BROKEN", self.verify(EXIT_DEVIATION))
        records.write_bytes(original)
        (directory / name).unlink()
        self.assertIn("MISSING", self.verify(EXIT_DEVIATION))

    def test_malformed_record_does_not_interrupt_verification(self):
        (self.project / "results").write_bytes(b"data")
        write_manifest(self.project)
        directory = self.project / "speed_ranges"
        directory.mkdir()
        (directory / "records.jsonl").write_bytes(b'{"invalid":' + b"9" * 5000 + b'}\n{}\n')
        self.assertIn("line 2:", self.verify(EXIT_DEVIATION))
