"""Regression tests for stays, encounter matching and repeated reports."""

import unittest
from datetime import UTC, datetime, timedelta

from geosnap.analysis.encounters import MOVEMENT_WITHIN_ACCURACY, find_encounters
from geosnap.analysis.gaps import find_gaps
from geosnap.analysis.segments import build_segments
from geosnap.analysis.stays import find_stays
from geosnap.extraction.models import GeoPoint


def point(second, latitude=0.0, longitude=0.0, *, source=1, accuracy=0.0):
    return GeoPoint(
        line_number=second + 1,
        latitude=latitude,
        longitude=longitude,
        latitude_accuracy_m=accuracy,
        longitude_accuracy_m=accuracy,
        timestamp_utc=datetime(2026, 1, 1, tzinfo=UTC) + timedelta(seconds=second),
        original_line="",
        source_id=source,
    )


class EncounterTests(unittest.TestCase):
    def test_equal_distances_use_the_nearest_time_in_both_directions(self):
        points = {1: [point(0), point(60)], 2: [point(50, source=2), point(60, source=2)]}
        encounter, = find_encounters(points, 10, 100)
        self.assertEqual((encounter.hits_a, encounter.hits_b), (2, 2))
        self.assertEqual(encounter.closest_pair_offset_seconds, 0)
        self.assertEqual(encounter.min_time_offset_seconds, 0)

    def test_distance_and_time_minima_can_come_from_different_pairs(self):
        points = {
            1: [point(0), point(60, 0.0002)],
            2: [point(0, 0.0002, source=2), point(60, source=2)],
        }
        encounter, = find_encounters(points, 1, 100)
        self.assertEqual(encounter.min_distance_m, 0)
        self.assertEqual(encounter.min_time_offset_seconds, 0)
        self.assertEqual(encounter.closest_pair_offset_seconds, 60)

    def test_great_circle_across_the_pole(self):
        points = {1: [point(0, 89.9996)], 2: [point(60, 89.9996, 180, source=2)]}
        encounter, = find_encounters(points, 1, 100)
        self.assertAlmostEqual(encounter.min_distance_m, 88.956, places=3)
        self.assertEqual(find_encounters(points, 1, 88), [])

    def test_north_south_prefilter_keeps_a_point_just_inside_the_radius(self):
        points = {1: [point(0)], 2: [point(0, 0.0008993213, source=2)]}
        encounter, = find_encounters(points, 1, 100)
        self.assertLess(encounter.min_distance_m, 100)

    def test_combined_accuracy_can_extend_only_the_spatial_limit(self):
        points = {
            1: [point(0, accuracy=60)],
            2: [point(60, 0.001, source=2, accuracy=60), point(61, source=2)],
        }
        encounter, = find_encounters(points, 1, 100)
        self.assertEqual(encounter.movement, MOVEMENT_WITHIN_ACCURACY)
        self.assertEqual(encounter.hits_b, 1)
        self.assertEqual(encounter.min_time_offset_seconds, 60)


class StayAndStepTests(unittest.TestCase):
    def test_stay_across_the_antimeridian(self):
        points = [
            point(0, 0, 179.9999),
            point(300, 0, -179.9999),
            point(600, 0, -179.9999),
        ]
        stay, = find_stays(points, 50, 10, gap_min_minutes=30, implausible_speed_kmh=250)
        self.assertEqual(stay.point_count, 3)
        self.assertAlmostEqual(stay.longitude, -179.9999666667)

    def test_an_implausible_wgs84_step_cannot_bound_arrival_or_departure(self):
        # 250.07 km/h on WGS84, but only 249.79 km/h on the proximity sphere.
        points = [point(0, 0, 0.00624), point(10), point(610), point(620, 0, 0.00624)]
        self.assertEqual(build_segments(points, 250)[0].movement_class, "implausible")
        stay, = find_stays(points, 50, 10, gap_min_minutes=30, implausible_speed_kmh=250)
        self.assertIsNone(stay.arrived_after_utc)
        self.assertIsNone(stay.left_before_utc)

    def test_repeated_position_preserves_gap_and_step_information(self):
        points = [point(0, 51, 8), point(1800, 51, 8)]
        segment, = build_segments(points, 250)
        gap, = find_gaps(points, 30)
        self.assertEqual(segment.movement_class, "stationary")
        self.assertEqual((segment.distance_m, segment.bearing_deg, segment.speed_kmh), (0, 0, 0))
        self.assertEqual((gap.duration_minutes, gap.distance_m), (30, 0))
