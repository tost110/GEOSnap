"""Exercise the offline pipeline, exports, map service and output failure handling."""

import csv
import json
import unittest
import xml.etree.ElementTree as ET
from datetime import datetime
from http.client import HTTPConnection
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch
from urllib.parse import urlsplit

from geosnap.extraction.gpx_reader import extract_gpx
from geosnap.extraction.models import SourceDescriptor
from geosnap.mapping.map_builder import _payload_parts, serialize_payload
from geosnap.project.map_server import serve_map_file
from geosnap.project.metadata import write_metadata
from geosnap.project.pipeline import ProjectRequest, ProjectStatus, run_project
from geosnap.project.speed_range_record import read_map_payload
from geosnap.project.verify import verify_project
from geosnap.settings import OnlineSettings, Settings, TimezoneSettings


class ProjectTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.settings = Settings(
            online=OnlineSettings(enabled=False), timezone=TimezoneSettings("Europe/Berlin")
        )
        self.source = self.root / "first.gpx"
        self.source.write_text(
            '<gpx><wpt lat="51" lon="8"><name>Park</name></wpt><trk><trkseg>'
            '<trkpt lat="51" lon="-0.0000001"><time>2026-10-25T00:30:00.123456Z</time>'
            '<name>&lt;/script&gt; __TITLE__</name></trkpt>'
            '<trkpt lat="51" lon="-0.0000001"><time>2026-10-25T01:30:00.123457Z</time>'
            '</trkpt></trkseg></trk></gpx>', encoding="utf-8"
        )
        other = self.root / "second.csv"
        other.write_text(
            "latitude,longitude,timestamp\n"
            "51,8,2026-10-25T01:30:00Z\n51,8,2026-10-25T23:59:00Z\n", encoding="utf-8"
        )
        self.request = ProjectRequest((
            SourceDescriptor(1, "First", "smartphone", "#113355", self.source, "gpx"),
            SourceDescriptor(2, "Second", "watch", "#557799", other, "csv"),
        ), "Demo", False)

    def run_offline(self):
        client = Mock()
        result = run_project(
            self.request, self.settings, self.root, Mock(), lambda: False, online_client=client
        )
        self.assertEqual(client.mock_calls, [])
        return result

    def test_offline_exports_at_the_end_of_daylight_saving_time(self):
        result = self.run_offline()
        self.assertEqual(result.status, ProjectStatus.COMPLETED, result.error_message)
        workspace = result.workspace
        self.assertTrue(workspace.report_html_path.is_file())
        report = verify_project(workspace.directory)
        self.assertTrue(report.sources_fully_checked)
        self.assertEqual(report.deviation_count, 0)
        self.assertEqual(report.manifest_sha256, result.manifest_sha256)
        html = workspace.map_html_path.read_text(encoding="utf-8")
        payload = read_map_payload(html)
        self.assertFalse(payload["online"]["enabled"])
        self.assertEqual(payload["tile_source"], "none")
        self.assertEqual(payload["capabilities"]["days_with_data"], 2)
        self.assertEqual(payload["points"][0]["lbl"], "</script> __TITLE__")
        self.assertEqual([s.map_points_rendered for s in result.sources], [2, 2])
        self.assertEqual([s.undated_rendered for s in result.sources], [1, 0])
        with workspace.points_csv_path.open(encoding="utf-8-sig", newline="") as stream:
            rows = [r for r in csv.DictReader(stream) if r["source_id"] == "1"]
        self.assertEqual(rows[0]["timestamp_local"], "2026-10-25T02:30:00.123456+02:00")
        self.assertEqual(rows[1]["timestamp_local"], "2026-10-25T02:30:00.123457+01:00")
        self.assertEqual(rows[2]["timestamp_local"], "")
        with workspace.segments_csv_path.open(encoding="utf-8-sig", newline="") as stream:
            self.assertEqual(next(csv.DictReader(stream))["duration_seconds"], "3600.000001")
        segment = payload["analysis"]["per_source"]["1"]["segments"][0]
        self.assertEqual(segment["duration_seconds"], 3600.000001)
        expected = [datetime.fromisoformat(r["timestamp_utc"]) for r in rows[:2]]
        gpx = ET.parse(workspace.gpx_path)
        kml = ET.parse(workspace.kml_path)
        for times in (gpx.findall(".//{*}trkpt/{*}time"), kml.findall(".//{*}TimeStamp/{*}when")):
            self.assertEqual([datetime.fromisoformat(t.text) for t in times[:2]], expected)
        track = extract_gpx(workspace.gpx_path, self.settings.extraction, self.fail)
        self.assertIn(-0.0000001, [p.longitude for p in track.points])
        workspace.points_csv_path.write_bytes(b"changed")
        self.assertEqual(verify_project(workspace.directory).deviation_count, 1)

    def test_long_payload_is_identical_including_escaped_text_and_batch_boundaries(self):
        text = "</script> __PAYLOAD__ Ä 🗺"
        rows = [{"line": i, "note": text} for i in range(1025)]
        document = {"points": rows, "analysis": {"per_source": {"1": {"segments": rows}}}}
        combined = "".join(_payload_parts(document))
        self.assertEqual(combined, serialize_payload(document))
        self.assertNotIn("<", combined)
        self.assertEqual(json.loads(combined), document)

    def test_failed_json_write_preserves_the_previous_document(self):
        path = self.root / "metadata.json"
        write_metadata(path, {"value": 1})
        previous = set(self.root.iterdir())
        with self.assertRaises(ValueError):
            write_metadata(path, {"value": float("nan")})
        self.assertEqual(set(self.root.iterdir()), previous)
        self.assertEqual(json.loads(path.read_text(encoding="utf-8")), {"value": 1})

    def test_unwritable_project_log_reports_a_failed_run(self):
        with patch("geosnap.project.pipeline.attach_project_log", side_effect=OSError("disk full")):
            with self.assertLogs("geosnap.project.pipeline", level="ERROR"):
                result = self.run_offline()
        self.assertEqual(result.status, ProjectStatus.FAILED)
        self.assertIn("disk full", result.error_message)

    def test_head_and_get_serve_same_length_without_loading_the_map_at_once(self):
        path = self.root / "map file.html"
        content = b"map data\n" * 100000
        path.write_bytes(content)
        server = serve_map_file(path)
        self.addCleanup(server.stop)
        url = urlsplit(server.url)
        with patch.object(Path, "read_bytes", side_effect=AssertionError("whole-file read")):
            for method in ("HEAD", "GET"):
                connection = HTTPConnection(url.hostname, url.port, timeout=5)
                self.addCleanup(connection.close)
                connection.request(method, url.path)
                with connection.getresponse() as response:
                    self.assertEqual(response.status, 200)
                    self.assertEqual(int(response.getheader("Content-Length")), len(content))
                    self.assertEqual(response.read(), content if method == "GET" else b"")
