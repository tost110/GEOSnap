"""Read an optional regional OSM extract offline with GDAL's OSM driver."""

import json
import math
import os
import shutil
import subprocess
from collections.abc import Callable, Iterable
from pathlib import Path
from tempfile import TemporaryFile

from geosnap.online.overpass import Place, parse_elements

MAX_PLACES = 20_000
MAX_LAYER_BYTES = 500_000_000


def _element(feature: dict) -> dict:
    """Adapt OGR points and multipolygons to the same reader as Overpass."""
    props = feature["properties"]
    extra = props.get("other_tags") or {}
    if isinstance(extra, str):
        extra = json.loads(extra)
    tags = dict(extra)
    tags.update({k: str(v) for k, v in props.items()
                 if k not in ("osm_way_id", "osm_id", "other_tags") and v is not None})
    geometry = feature["geometry"]
    coords = geometry["coordinates"]
    item = {"id": int(props.get("osm_way_id") or props["osm_id"]), "tags": tags}
    if geometry["type"] == "Point":
        return dict(item, type="node", lon=coords[0], lat=coords[1])
    if geometry["type"] not in ("Polygon", "MultiPolygon"):
        raise ValueError("unexpected OSM geometry")
    polygons = [coords] if geometry["type"] == "Polygon" else coords
    members = [
        {"type": "way", "role": "inner" if index else "outer",
         "geometry": [{"lat": lat, "lon": lon} for lon, lat in ring]}
        for polygon in polygons for index, ring in enumerate(polygon)
    ]
    if props.get("osm_way_id") and len(members) == 1:
        return dict(item, type="way", geometry=members[0]["geometry"])
    return dict(item, type="relation", members=members)


def local_places(
    path: Path, positions: Iterable[tuple[float, float]], radius: int,
    categories: list[str], cancelled: Callable[[], bool],
) -> dict[str, list[Place]]:
    """Import points and areas in the displayed region. No online fallback."""
    if not path.is_file() or path.suffix.lower() not in (".pbf", ".osm"):
        raise ValueError("local_places_path must point to a local .osm.pbf or .osm file")
    tool = shutil.which("ogr2ogr")
    if not tool:
        raise ValueError("Local OSM requires ogr2ogr (GDAL 3.7 or newer) on PATH")
    positions = list(positions)
    if not positions or not categories:
        return {}
    lats, lons = zip(*positions)
    lat_pad = radius / 110_000
    max_lat = min(90, max(map(abs, lats)) + lat_pad)
    lon_pad = lat_pad / max(0.00001, math.cos(math.radians(max_lat)))
    bounds = (max(-180, min(lons) - lon_pad), max(-90, min(lats) - lat_pad),
              min(180, max(lons) + lon_pad), min(90, max(lats) + lat_pad))
    places: dict[str, list[Place]] = {}
    count = 0
    # GeoJSONSeq accepts a single layer. Avoid a combined translation, which
    # can also drop relation members when input layers are interleaved.
    for layer in ("points", "multipolygons"):
        if cancelled():
            return {}
        args = [tool, "-if", "OSM", "-oo", "TAGS_FORMAT=JSON", "-spat", *map(str, bounds),
                "-f", "GeoJSONSeq", "/vsistdout/", str(path.resolve()), layer]
        with TemporaryFile() as output, TemporaryFile() as errors:
            with subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=output, stderr=errors,
                                  creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)) as proc:
                while proc.poll() is None:
                    stop = cancelled()
                    if stop or os.fstat(output.fileno()).st_size > MAX_LAYER_BYTES:
                        proc.kill()
                        if stop:
                            return {}
                        raise ValueError("OSM region too large. Select a smaller extract")
                    try:
                        proc.wait(timeout=0.25)
                    except subprocess.TimeoutExpired:
                        pass
                if proc.returncode:
                    errors.seek(0)
                    raise ValueError("ogr2ogr failed: " + errors.read(300).decode("utf-8", "replace"))
            if os.fstat(output.fileno()).st_size > MAX_LAYER_BYTES:
                raise ValueError("OSM region too large. Select a smaller extract")
            output.seek(0)
            for line in output:
                if cancelled():
                    return {}
                try:
                    element = _element(json.loads(line))
                except (KeyError, ValueError, TypeError, IndexError) as error:
                    raise ValueError("Unreadable OSM data. Check extract and GDAL version") from error
                for key, hits in parse_elements([element], categories).places.items():
                    count += len(hits)
                    if count > MAX_PLACES:
                        raise ValueError("Over 20,000 local places. Narrow the area or categories")
                    places.setdefault(key, []).extend(hits)
    return places
