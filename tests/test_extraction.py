"""Regression tests for reading coordinates, timestamps and wide records."""

import unittest
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory

from geosnap.extraction.coordinate_text import parse_latitude, parse_position
from geosnap.extraction.csv_reader import (
    CsvMapping,
    column_labels,
    date_marks_in_use,
    extract_csv,
    mapping_problems,
    read_csv_preview,
    suggest_mapping,
)
from geosnap.extraction.gpx_reader import extract_gpx
from geosnap.extraction.line_parser import parse_line
from geosnap.extraction.models import RejectedLine
from geosnap.extraction.reader_support import bounded_field_parts
from geosnap.extraction.timestamp_text import (
    DAY_FIRST,
    MONTH_FIRST,
    date_order_evidence,
    needs_date_order,
)
from geosnap.settings import ExtractionSettings


class CsvImportTests(unittest.TestCase):
    def test_bad_date_does_not_abort_automatic_mapping_or_later_rows(self):
        rejected = []
        with TemporaryDirectory() as folder:
            path = Path(folder) / "locations.csv"
            path.write_text(
                "latitude,longitude,timestamp\n"
                "51.1,7.2,13/13/2026 10:00Z\n"
                "51.2,7.3,2026-03-04T10:00:00Z\n",
                encoding="utf-8",
            )
            with self.assertLogs("geosnap.extraction.csv_reader", level="WARNING"):
                result = extract_csv(path, ExtractionSettings(), rejected.append)
        self.assertEqual([row.line_number for row in rejected], [2])
        self.assertEqual(
            [p.timestamp_utc for p in result.points], [datetime(2026, 3, 4, 10, tzinfo=UTC)]
        )

    def test_invalid_calendar_dates_cannot_decide_the_order_of_ambiguous_dates(self):
        samples = [
            "03/04/2026 10:00",
            "31/04/2026 10:00",
            "29/02/2025 10:00",
            "15/03/26",
            "23/03/2026 99:00",
        ]
        evidence = date_order_evidence(samples)["/"]
        self.assertEqual(evidence.order, "")
        self.assertEqual(evidence.rows_needing_order, 1)
        self.assertIsNone(needs_date_order("9/09/2026 10:00"))
        self.assertEqual(needs_date_order(samples[0]), "/")
        self.assertEqual(needs_date_order("03/07/2026 10:00 CEST"), "/")
        orders = date_order_evidence([*samples, "02/29/2024 10:00", "29.02.2024 10:00"])
        self.assertEqual(orders["/"].order, MONTH_FIRST)
        self.assertEqual(orders["."].order, DAY_FIRST)

    def test_repeated_headers_keep_the_scale_of_the_selected_columns(self):
        mapping = CsvMapping(
            delimiter=";", latitude="latitudeE7 (column 3)", longitude="longitudeE6 (column 4)"
        )
        with TemporaryDirectory() as folder:
            path = Path(folder) / "locations.csv"
            path.write_text(
                "latitudeE7;longitudeE6;latitudeE7;longitudeE6\n"
                "490000000;9000000;514361000;-6908700\n",
                encoding="utf-8",
            )
            result = extract_csv(
                path, ExtractionSettings(), self.fail, mapping_document=mapping.to_document()
            )
        (place,) = result.reference_places
        self.assertEqual((place.latitude, place.longitude), (51.4361, -6.9087))
        self.assertIn("E7 integer", place.note)
        self.assertIn("E6 integer", place.note)

    def test_only_complete_timestamps_decide_date_order(self):
        with TemporaryDirectory() as folder:
            path = Path(folder) / "locations.csv"
            path.write_text(
                "latitude,longitude,timestamp\n"
                "51.1,7.2,03/04/2026 10:00Z\n"
                "51.2,7.3,23/03/2026\n",
                encoding="utf-8",
            )
            mapping = suggest_mapping(read_csv_preview(path, "cp1252"), "UTC")
            self.assertEqual(mapping.date_order_slash, "")
            path.write_text(
                "latitude,longitude,date,time\n"
                "51.1,7.2,03/04/2026,10:00Z\n"
                "51.2,7.3,23/03/2026,10:00Z\n",
                encoding="utf-8",
            )
            preview = read_csv_preview(path, "cp1252")
            mapping = suggest_mapping(preview, "UTC")
            self.assertEqual(date_marks_in_use(preview, mapping), {"/"})
            self.assertEqual(mapping.time_of_day, "time")
            self.assertEqual(mapping.date_order_slash, DAY_FIRST)

    def test_generated_labels_do_not_shadow_literal_headers(self):
        header = ["latitudeE7", "latitudeE7", "latitudeE7 (column 1)", "longitude"]
        labels = column_labels(header)
        self.assertEqual(len(set(labels)), len(header))
        self.assertEqual(labels[2], header[2])
        self.assertEqual(labels[1], "latitudeE7 (column 2)")
        self.assertEqual(len(set(column_labels(["", "(column 1)"]))), 2)

    def test_same_column_cannot_supply_both_axes(self):
        mapping = CsvMapping(delimiter=",", latitude="lat", longitude="lat")
        self.assertTrue(mapping_problems(["lat", "lon"], mapping))


class CoordinateTests(unittest.TestCase):
    def test_text_reader_preserves_minus_signs_and_original_text(self):
        line = "GPS: −51.2 ± 5 meters | −6.9 ± 5 meters | 2026-01-02 03:04:05 +0000 UTC"
        point = parse_line(line, 1)
        self.assertEqual((point.latitude, point.longitude), (-51.2, -6.9))
        self.assertEqual(point.original_line, line)
        for invalid in ("--51.2", "x-51.2", "− 51.2", "- 51.2"):
            self.assertIsInstance(parse_line(line.replace("−51.2", invalid), 1), RejectedLine)

    def test_plain_decimals_and_invalid_numeric_text(self):
        self.assertEqual(parse_latitude("51.").degrees, 51)
        self.assertEqual(parse_position("-.5, 6.7").latitude, -0.5)
        self.assertIsInstance(parse_position("9" * 5000 + "m"), str)
        rejected = []
        with TemporaryDirectory() as folder:
            path = Path(folder) / "track.gpx"
            path.write_text(
                '<gpx><wpt lat="-.5" lon="+7."/><wpt lat="1e2" lon="7"/></gpx>',
                encoding="utf-8",
            )
            with self.assertLogs("geosnap.extraction.gpx_reader", level="WARNING"):
                result = extract_gpx(path, ExtractionSettings(), rejected.append)
        self.assertEqual(len(rejected), 1)
        self.assertEqual(result.reference_places[0].latitude, -0.5)

    def test_explicit_latitude_sign_after_log_separator(self):
        for latitude in ("-51.2", "+51.2"):
            line = f"GPS - {latitude} ± 5 meters | -7.3 ± 5 meters | 2026-02-01 10:00:00 +0000 UTC"
            point = parse_line(line, 1)
            self.assertEqual((point.latitude, point.longitude), (float(latitude), -7.3))


class FieldNoteTests(unittest.TestCase):
    def test_keeps_whole_fields_and_counts_omissions(self):
        self.assertIsNone(bounded_field_parts([], "columns", "row 2"))
        self.assertEqual(bounded_field_parts(["a" * 500], "columns", "row 2"), "a" * 500)
        fields = ["a" * 100] * 5000
        self.assertEqual(
            bounded_field_parts(fields, "columns", "row 2"),
            " · ".join(fields[:4]) + " … (+4996 more columns; full row 2)",
        )
