"""Offline checks for the same shop and filling station in all data sources."""
import base64
import json
import shutil
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from geosnap.mapping.map_builder import build_places_payload
from geosnap.online.local_osm import local_places
from geosnap.online.overpass import Anchor, build_overpass_query, parse_places, place_matches
from geosnap.online.place_catalogue import DEFAULT_ON_KEYS, catalogue_document
from geosnap.settings import SettingsError, load_settings


class PlaceTests(unittest.TestCase):
    def test_commercial_query_includes_enclosing_areas_and_preserves_other_categories(self):
        query = build_overpass_query([Anchor(51.0, 8.0, "")], 50, DEFAULT_ON_KEYS, 25)
        self.assertIn("is_in(51.0,8.0)", query)
        self.assertIn("rel(pivot.cover)", query)
        self.assertIn(".business out geom 2000", query)
        self.assertIn("out center 2000", query)
        self.assertIn("(._; - .business;)", query)
        for category in catalogue_document():
            if category["key"] in DEFAULT_ON_KEYS:
                for selector in category["selectors"]:
                    self.assertIn("nwr" + selector + "(around:50,51.0,8.0)", query)
        self.assertIn("brand", query)
        self.assertIn("fuel", query)

    def test_confirmed_tags_hints_and_alternate_names(self):
        cases = [
            (dict(shop="supermarket", brand="ALDI Süd"), "ALDI Süd", "supermarket", False),
            (dict(shop="discount", name="ALDI"), "ALDI", "supermarket", True),
            (dict(building="retail", operator="ALDI Nord"), "ALDI Nord", "supermarket", True),
            (dict(building="fuel_station", name="Aral"), "Aral", "fuel_station", True),
            (dict(amenity="fuel", operator="Shell"), "Shell", "fuel_station", False),
            (dict(amenity="fuel", official_name="Station"), "Station", "fuel_station", False),
        ]
        for tags, label, key, possible in cases:
            with self.subTest(tags=tags):
                item = dict(type="node", id=2, lat=51, lon=8, tags=tags)
                result = parse_places(json.dumps({"elements": [item]}).encode(), DEFAULT_ON_KEYS)
                place, = result.places[key]
                self.assertEqual(place.name, label)
                self.assertEqual(key in place.hints, possible)

    def test_multiple_matches_and_negative_examples(self):
        matches, _ = place_matches({"shop": "kiosk; supermarket", "amenity": "atm"}, DEFAULT_ON_KEYS)
        self.assertEqual(set(matches), {"bank_atm", "supermarket"})
        for tags in (dict(amenity="parking", name="ALDI"), dict(brand="Aral", amenity="car_wash"),
                     dict(shop="vacant", name="ALDI"), dict(amenity="fuel", disused="yes"),
                     {"brand": "ALDI", "disused:shop": "supermarket"}, dict(building="retail"),
                     dict(name="ALDI Parkplatz"), dict(operator="Aral", highway="service")):
            self.assertEqual(place_matches(tags, ["fuel_station", "supermarket"]), ((), ()))

    def test_multipolygon_geometry_is_embedded_and_broken_holes_do_not_become_solid(self):
        ring = [{"lat": a, "lon": b} for a, b in [(51, 8), (51, 8.002), (51.002, 8), (51, 8)]]
        good = dict(type="way", role="outer", geometry=ring)
        site = dict(type="relation", id=1, tags=dict(amenity="fuel", type="multipolygon"), members=[good])
        broken = dict(site, id=2, members=[good, dict(type="way", role="inner", geometry=[None])])
        other = dict(type="relation", id=3, tags=dict(leisure="park"), center=dict(lat=51, lon=8),
                     members=[dict(type="way", role="outer", ref=1)])
        result = parse_places(json.dumps({"elements": [site, broken, other]}).encode(), DEFAULT_ON_KEYS)
        self.assertEqual(result.malformed, 1)
        payload = build_places_payload(result.places)
        self.assertEqual(len(payload["fuel_station"]), 1)
        station = payload["fuel_station"][0]
        self.assertAlmostEqual(station["lat"], 51.001)
        self.assertEqual(station["paths"][0][1][1], (51, 8.002))
        self.assertEqual(payload["park"][0]["paths"], ())

    def test_local_import_never_falls_back_to_online(self):
        with TemporaryDirectory() as folder:
            config = Path(folder) / "config.toml"
            config.write_text('[map]\nlocal_places_path="region.osm.pbf"\n')
            with self.assertRaisesRegex(SettingsError, "online.enabled"):
                load_settings(config)
            config.write_text(config.read_text() + "[online]\nenabled=false\n")
            self.assertFalse(load_settings(config).online.enabled)
            with patch("geosnap.online.local_osm.shutil.which", return_value=None):
                path = Path(folder) / "region.osm.pbf"
                path.touch()
                with self.assertRaisesRegex(ValueError, "ogr2ogr"):
                    local_places(path, [(51, 8)], 250, ["supermarket"], lambda: False)

    @unittest.skipUnless(shutil.which("ogr2ogr"), "optional local OSM reader requires GDAL")
    def test_regional_pbf_point_and_polygon(self):
        # Synthetic PBF with supermarket node 10 and a four-corner fuel area (way 21).
        raw = base64.b64decode(
            "AAAADQoJT1NNSGVhZGVyGBwQEBoYeJxT4vMvzg1OzkjNTdQNM9AzAwApIgTIAAAADAoHT1NNRGF0YRimARCyARqgAXic"
            "43LjYuBiKc7IL+DiLi4tSC3KTSzKTi3hYk0qSsxL4eJ09HHxVPDLL0rhYk/MTc3LLKnkYkkrTc3h4sgHKk4syS/iYnEs"
            "SswRCuYS5RARYmJklmJiYnFoeLf+GbNHw4WlPly8HGIOC3o3ALkPNi8BcSUcDqzciOBKQbkL3iwDcWWgikFcIWEpQQ5R"
            "ISZWdikmNg4nVjEmJiZWABDSNgs="
        )
        with TemporaryDirectory() as folder:
            path = Path(folder) / "Demo area.osm.pbf"
            path.write_bytes(raw)
            places = local_places(path, [(51, 8)], 250, ["supermarket", "fuel_station"], lambda: False)
            self.assertEqual(places["supermarket"][0].name, "ALDI Nord")
            self.assertEqual(places["fuel_station"][0].name, "Aral")
            self.assertEqual(len(places["fuel_station"][0].paths[0][1]), 5)
            self.assertEqual(path.read_bytes(), raw)
