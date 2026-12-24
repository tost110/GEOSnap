// GEOSnap place geometry. Coordinates are [latitude, longitude] until GeoJSON export.
(function (G) {
  "use strict";

  function valid(p) {
    return p && Number.isFinite(p.lat) && Number.isFinite(p.lon) &&
      Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180;
  }

  // Overpass "out geom" returns ordered ways, but multipolygon members may
  // be reversed, split into several ways and supplied in arbitrary order.
  function read(item) {
    var parts = item.type === "relation" ? item.members || [] : [item];
    if (!Array.isArray(parts)) { return null; }
    var paths = [], centre = item.type === "node" ? item : item.center;
    if (parts.some(function (part) { return part && part.geometry; })) {
      var south = 90, north = -90, west = 180, east = -180;
      for (var part of parts) {
        if (!part) { return null; }
        if (part.type !== "way" || (part.role && !["outer", "inner"].includes(part.role))) { continue; }
        if (!Array.isArray(part.geometry) || part.geometry.length < 2 || !part.geometry.every(valid)) { return null; }
        paths.push([part.role || "outer", part.geometry.map(function (p) {
          south = Math.min(south, p.lat); north = Math.max(north, p.lat);
          west = Math.min(west, p.lon); east = Math.max(east, p.lon);
          return [p.lat, p.lon];
        })]);
      }
      if (paths.length) { centre = { lat: (north + south) / 2, lon: (east + west) / 2 }; }
    }
    return valid(centre) ? { lat: centre.lat, lon: centre.lon, paths: paths } : null;
  }

  function equal(a, b) { return a[0] === b[0] && a[1] === b[1]; }
  function inRing(p, ring) {
    var inside = false;
    for (var i = 1; i < ring.length; i++) {
      var a = ring[i - 1], b = ring[i];
      if ((a[0] > p[0]) !== (b[0] > p[0]) &&
          p[1] < a[1] + (b[1] - a[1]) * (p[0] - a[0]) / (b[0] - a[0])) { inside = !inside; }
    }
    return inside;
  }
  function rings(parts) {
    var result = [];
    while (parts.length) {
      var line = parts.pop().slice();
      while (!equal(line[0], line[line.length - 1])) {
        var tail = line[line.length - 1];
        var match = parts.findIndex(function (p) { return equal(p[0], tail) || equal(p[p.length - 1], tail); });
        if (match < 0) { return null; }
        var next = parts.splice(match, 1)[0];
        if (!equal(next[0], tail)) { next = next.slice().reverse(); }
        for (var i = 1; i < next.length; i++) { line.push(next[i]); }
      }
      if (line.length < 4) { return null; }
      result.push(line);
    }
    return result;
  }

  function prepare(entry) {
    if (!entry.paths || !entry.paths.length || entry.shape) { return; }
    var outer = [], inner = [], extent = 0;
    entry.paths.forEach(function (part) {
      (part[0] === "inner" ? inner : outer).push(part[1]);
      part[1].forEach(function (p) {
        extent = Math.max(extent, G.haversineMetres(entry.lat, entry.lon, p[0], p[1]));
      });
    });
    var lines = outer.concat(inner);
    entry.shape = { lines: lines, extent: extent, polygons: [] };
    if (entry.tags.area === "no" || (entry.osm_type === "relation" && entry.tags.type && entry.tags.type !== "multipolygon")) { return; }
    var shells = rings(outer), holes = rings(inner);
    // Never close gaps by invention or silently fill a missing inner ring.
    if (!shells || !holes) { return; }
    var groups = shells.map(function (shell) { return [shell]; });
    for (var hole of holes) {
      var parent = groups.find(function (group) { return inRing(hole[0], group[0]); });
      if (!parent) { return; }
      parent.push(hole);
    }
    entry.shape.polygons = groups;
  }

  function contains(shape, point) {
    return shape.polygons.some(function (group) {
      return inRing(point, group[0]) && !group.some(function (ring, i) { return i && inRing(point, ring); });
    });
  }

  // Project only one short edge at a time, then measure to the closest
  // position on that edge using the same spherical metric as point POIs.
  function closest(p, a, b) {
    var scale = Math.cos(p[0] * Math.PI / 180);
    var y = b[0] - a[0], x = (b[1] - a[1]) * scale;
    var t = (x * (p[1] - a[1]) * scale + y * (p[0] - a[0])) / (x * x + y * y || 1);
    t = Math.max(0, Math.min(1, t));
    var q = [a[0] + t * y, a[1] + t * (b[1] - a[1])];
    return { point: q, distance: G.haversineMetres(p[0], p[1], q[0], q[1]) };
  }
  function crossing(a, b, p, q) {
    var x = b[0] - a[0], y = b[1] - a[1], u = q[0] - p[0], v = q[1] - p[1];
    var cross = x * v - y * u;
    if (!cross) { return null; }
    var t = ((p[0] - a[0]) * v - (p[1] - a[1]) * u) / cross;
    var s = ((p[0] - a[0]) * y - (p[1] - a[1]) * x) / cross;
    return t >= 0 && t <= 1 && s >= 0 && s <= 1 ? [a[0] + t * x, a[1] + t * y] : null;
  }

  function measure(check, entry) {
    var shape = entry.shape, bestIndex = Infinity;
    entry.distance = Infinity;
    function update(point, index, hit, relation) {
      if (hit.distance > entry.distance || (hit.distance === entry.distance && index >= bestIndex)) { return; }
      entry.distance = hit.distance;
      entry.nearest = hit.point;
      entry.match = relation;
      bestIndex = index;
      if (check.kind !== "circle") { entry.passed = point; }
      else if (hit.distance) { entry.bearing = G.bearingDegrees(point.lat, point.lon, hit.point[0], hit.point[1]); }
    }
    function visit(point, index) {
      if (entry.distance === 0 && index >= bestIndex) { return; }
      var p = [point.lat, point.lon];
      if (contains(shape, p)) { update(point, index, { distance: 0, point: p }, "inside area"); return; }
      var previous = check.kind === "route" && index && check.points[index - 1];
      var prev = previous && [previous.lat, previous.lon];
      for (var line of shape.lines) {
        for (var i = 1; i < line.length; i++) {
          var a = line[i - 1], b = line[i];
          update(point, index, closest(p, a, b), "edge");
          if (!prev) { continue; }
          var intersection = crossing(prev, p, a, b);
          if (intersection) {
            update(point, index, { distance: 0, point: intersection }, "route crosses edge");
            return;
          }
          // A route may pass the corner without either record being near it.
          for (var corner of [a, b]) {
            var hit = closest(corner, prev, p);
            update(point, index, { distance: hit.distance, point: corner }, "edge");
          }
        }
      }
    }
    if (check.kind === "points") {
      check.nearest(entry.lat, entry.lon, shape.extent + check.radius + 1, visit);
    } else if (check.kind === "route") { check.points.forEach(visit); }
    else { visit(check, 0); }
    return entry;
  }

  function geoJSON(entry) {
    function convert(line) { return line.map(function (p) { return [p[1], p[0]]; }); }
    if (!entry.shape) { return { type: "Point", coordinates: [entry.lon, entry.lat] }; }
    var polygons = entry.shape.polygons.map(function (group) { return group.map(convert); });
    if (polygons.length === 1) { return { type: "Polygon", coordinates: polygons[0] }; }
    if (polygons.length) { return { type: "MultiPolygon", coordinates: polygons }; }
    return { type: "MultiLineString", coordinates: entry.shape.lines.map(convert) };
  }

  G.placeGeometry = { read: read, prepare: prepare, measure: measure, contains: contains, geoJSON: geoJSON };
})(window.GEOSNAP);
