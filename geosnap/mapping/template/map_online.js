// Copyright (c) 2026 ot2i7ba
// https://github.com/ot2i7ba/
// This code is licensed under the MIT License (see LICENSE for details).

(function () {
  "use strict";

  // Source-wide checks start locally. A single record, map point or route
  // outside saved coverage can query Overpass directly on online maps.
  var G = window.GEOSNAP;
  var map = G.map;
  var payload = G.payload;
  var online = payload.online || {};
  var catalogue = G.PLACE_STYLES;
  var element = G.element;
  var embeddedRadius = online.overpass_radius_m || 250;
  var queriedAtGeneration = online.overpass_categories || [];
  var liveAvailable = !!(online.enabled && online.overpass_endpoint);
  var outputLimit = online.overpass_output_limit || 2000;
  var timeoutSeconds = online.overpass_timeout_seconds || 60;
  var MAX_ROUTE_VERTICES = 100;   // the route is simplified to at most this many vertices
  var MAX_CORRIDOR_M = 500;
  var MIN_RADIUS_M = 50;
  var MAX_RADIUS_M = 20000;
  var LISTED_ROWS = 200;          // table rows; the export holds all results
  var LIVE_COLOUR = "#555555";

  function byId(id) { return document.getElementById(id); }
  var status = byId("surroundings-status");
  var targetLine = byId("surroundings-target");
  var radiusInput = byId("surroundings-radius");
  var corridorInput = byId("surroundings-corridor");
  var runButton = byId("surroundings-run");
  var pickButton = byId("surroundings-pick");
  var routeButton = byId("surroundings-route");
  var routeSourceSelect = byId("surroundings-route-source");
  var pointsButton = byId("surroundings-points");
  var singleButton = byId("surroundings-single");
  var pointIndex = byId("surroundings-index");
  var onlineButton = byId("surroundings-live");
  var refreshButton = byId("surroundings-refresh");
  var placesWindow = byId("places-window");
  var nearestBox = byId("surroundings-nearest");
  var resultsBox = byId("surroundings-results");
  var sortRow = byId("surroundings-sort-row");
  var sortSelect = byId("surroundings-sort");
  var actionsRow = byId("surroundings-actions");
  radiusInput.value = String(embeddedRadius);

  var resultLayer = L.layerGroup().addTo(map);
  var outlineLayer = L.layerGroup().addTo(map);
  G.addLegendEntry("Check surroundings: live place (dashed badge) and checked area", { colour: LIVE_COLOUR, shape: "dashed", note: "live, not recorded" });

  // ---- embedded places and the circles they were queried in --------------------------------
  var embeddedEntries = [];
  Object.keys(payload.places || {}).forEach(function (category) {
    payload.places[category].forEach(function (place) {
      var entry = Object.assign({}, place, {
        category: category, categories: place.categories || [category], tags: place.tags || {},
        hints: place.hints || [], lat: Number(place.lat), lon: Number(place.lon)
      });
      G.placeGeometry.prepare(entry);
      embeddedEntries.push(entry);
    });
  });

  // The centres of the circles queried at generation, as the payload records them
  // (rebuilding them from the rounded stay durations could pick other circles).
  function generationAnchors() {
    return (online.overpass_anchors || []).map(function (anchor) { return { lat: anchor.lat, lon: anchor.lon }; });
  }
  // A successful empty answer covers the same area as one with hits.
  var succeeded = online.overpass_succeeded === true ||
    (online.overpass_succeeded == null && embeddedEntries.length > 0);
  var anchors = succeeded && queriedAtGeneration.length ? generationAnchors() : [];
  G.surroundingsAnchors = anchors;
  var generationIncomplete = online.overpass_truncated === true || online.overpass_malformed > 0 || !!online.overpass_remark;
  function generationGap(categories) {
    if (!anchors.length) { return "no saved search coverage"; }
    if (generationIncomplete) { return "incomplete generation query"; }
    if (categories.some(function (category) { return queriedAtGeneration.indexOf(category) < 0; })) {
      return "some categories were not queried at generation";
    }
    return "";
  }
  // For a route segment, require a common circle covering both endpoints
  // plus the corridor. This is conservative and needs no unbounded sampling.
  function covered(radius, a, b) {
    if (radius > embeddedRadius) { return false; }
    return anchors.some(function (anchor) {
      function inside(p) {
        return G.haversineMetres(p.lat, p.lon, anchor.lat, anchor.lon) + radius <= embeddedRadius;
      }
      return inside(a) && (!b || inside(b));
    });
  }
  function coverageGap(check, categories) {
    var gap = generationGap(categories);
    if (gap) { return gap; }
    var full = check.kind === "circle" ? covered(check.radius, check) : check.points.every(function (point, i) {
      return covered(check.radius, point, check.kind === "route" && i ? check.points[i - 1] : null);
    });
    return full ? "" : "outside saved search coverage";
  }

  // ---- geometry: local metric projection, route simplification and distances --------------
  var METRES_PER_DEGREE = 111320;
  function projector(referenceLat) {
    var scale = Math.cos(referenceLat * Math.PI / 180);
    return function (lat, lon) { return [lon * METRES_PER_DEGREE * scale, lat * METRES_PER_DEGREE]; };
  }
  function segmentDistance(p, a, b) {
    var dx = b[0] - a[0], dy = b[1] - a[1];
    var lengthSquared = dx * dx + dy * dy;
    var t = lengthSquared > 0 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lengthSquared)) : 0;
    var x = a[0] + t * dx - p[0], y = a[1] + t * dy - p[1];
    return Math.sqrt(x * x + y * y);
  }
  // Douglas-Peucker on projected coordinates; returns the kept indices.
  function simplifiedIndices(xy, tolerance) {
    var keep = xy.map(function () { return false; });
    keep[0] = keep[xy.length - 1] = true;
    var stack = [[0, xy.length - 1]];
    while (stack.length) {
      var span = stack.pop();
      var farthest = -1, farthestDistance = tolerance;
      for (var i = span[0] + 1; i < span[1]; i++) {
        var distance = segmentDistance(xy[i], xy[span[0]], xy[span[1]]);
        if (distance > farthestDistance) { farthest = i; farthestDistance = distance; }
      }
      if (farthest >= 0) {
        keep[farthest] = true;
        stack.push([span[0], farthest], [farthest, span[1]]);
      }
    }
    return xy.map(function (point, index) { return index; }).filter(function (index) { return keep[index]; });
  }
  // Combine nearby circles only for the optional online request. Use the
  // original points and radius for all matches. Never silently drop a group.
  function pointAreas(points, radius, categories, force) {
    var areas = [], needAll = force || !!generationGap(categories);
    // Merging two areas must never make an otherwise allowed category too dense.
    var limit = categories.reduce(function (current, key) {
      var maximum = catalogue[key].max_radius_m;
      return maximum >= radius || catalogue[key].footprint ? Math.min(current, maximum) : current;
    }, MAX_RADIUS_M);
    for (var i = 0; i < points.length; i++) {
      var p = points[i], joined = false;
      if (!needAll && covered(radius, p)) { continue; }
      for (var j = 0; j < areas.length; j++) {
        var area = areas[j];
        var distance = G.haversineMetres(area.lat, area.lon, p.lat, p.lon);
        if (distance === 0 || (distance <= radius && distance + radius <= limit)) {
          area.radius = Math.max(area.radius, Math.ceil(distance + radius));
          joined = true;
          break;
        }
      }
      if (!joined) {
        if (areas.length >= 100) { return null; }
        areas.push({ kind: "circle", lat: p.lat, lon: p.lon, radius: radius });
      }
    }
    return areas;
  }

  function measure(check, entry) {
    if (entry.shape) { return G.placeGeometry.measure(check, entry); }
    entry.match = entry.osm_type === "node" ? "point" : "centre only";
    if (check.kind === "circle") {
      entry.distance = G.haversineMetres(check.lat, check.lon, entry.lat, entry.lon);
      entry.bearing = G.bearingDegrees(check.lat, check.lon, entry.lat, entry.lon);
      return entry;
    }
    if (check.kind === "points") {
      var nearest = check.nearest(entry.lat, entry.lon);
      entry.distance = nearest.distance;
      entry.passed = nearest.point;
      return entry;
    }
    var place = check.project(entry.lat, entry.lon);
    var best = Infinity, nearestIndex = 0, nearestPointDistance = Infinity;
    for (var i = 0; i < check.xy.length; i++) {
      var here = check.xy[i];
      var pointDistance = Math.sqrt(Math.pow(here[0] - place[0], 2) + Math.pow(here[1] - place[1], 2));
      if (pointDistance < nearestPointDistance) { nearestPointDistance = pointDistance; nearestIndex = i; }
      if (i > 0) { best = Math.min(best, segmentDistance(place, check.xy[i - 1], here)); }
    }
    entry.distance = best;
    entry.passed = check.points[nearestIndex];
    return entry;
  }

  // ---- Overpass (live) ------------------------------------------------------------------
  function aroundFilter(check) {
    var radius = Math.round(check.radius);
    if (check.kind === "circle") { return "(around:" + radius + "," + check.lat.toFixed(7) + "," + check.lon.toFixed(7) + ")"; }
    // Linestring form of `around` (Overpass API 0.7.55+): distance to the polyline.
    return "(around:" + radius + "," + check.vertices.map(function (vertex) { return vertex[0].toFixed(6) + "," + vertex[1].toFixed(6); }).join(",") + ")";
  }
  function buildQuery(categories, check) {
    var areas = check.areas || [check];
    var lines = ["[out:json][timeout:" + timeoutSeconds + "];"];
    var withBusiness = false;
    [true, false].forEach(function (detailed) {
      var keys = categories.filter(function (key) { return !!catalogue[key].footprint === detailed; });
      if (!keys.length) { return; }
      // An enclosing polygon may have no edge in the search circle.
      var enclosing = detailed && check.kind !== "route";
      if (enclosing) {
        lines.push("(");
        areas.forEach(function (area) {
          lines.push("  is_in(" + area.lat.toFixed(7) + "," + area.lon.toFixed(7) + ");");
        });
        lines.push(")->.cover;", "(way.cover;rel(pivot.cover);)->.sites;");
      }
      lines.push("(");
      keys.forEach(function (key) {
        var filters = areas.map(function (area) {
          if (!detailed || area.kind !== "circle") { return aroundFilter(area); }
          return aroundFilter(Object.assign({}, area, { radius: Math.min(area.radius, catalogue[key].max_radius_m) }));
        });
        catalogue[key].selectors.forEach(function (selector) {
          if (enclosing) { lines.push("  nwr.sites" + selector + ";"); }
          filters.forEach(function (filter) { lines.push("  nwr" + selector + filter + ";"); });
        });
      });
      if (detailed) {
        withBusiness = true;
        lines.push(")->.business;", ".business out geom " + outputLimit + ";");
      } else {
        lines.push(");");
        if (withBusiness) { lines.push("(._; - .business;);"); }
        lines.push("out center " + outputLimit + ";");
      }
    });
    return lines.join("\n");
  }

  function classify(tags, categories) {
    function matches(rules) {
      return rules.some(function (rule) {
        return typeof tags[rule[0]] === "string" && tags[rule[0]].split(";").some(function (value) {
          return rule[1].includes(value.trim().toLowerCase());
        });
      });
    }
    var inactive = ["disused", "abandoned", "demolished", "vacant"].some(function (k) { return tags[k] === "yes"; });
    var unrelated = Object.keys(tags).some(function (key) { return /^(disused|abandoned|demolished|was):/.test(key); }) ||
      (tags.amenity && tags.amenity !== "fuel") || ["vacant", "no"].includes(tags.shop) ||
      ["advertising", "man_made", "highway", "entrance", "public_transport"].some(function (k) { return k in tags; });
    var direct = [], hints = [];
    var labels = (catalogue[categories[0]].label_keys || ["name", "brand", "operator", "official_name"])
      .map(function (k) { return typeof tags[k] === "string" ? tags[k].trim() : ""; }).filter(Boolean);
    categories.forEach(function (key) {
      var spec = catalogue[key];
      if (spec.footprint && inactive) { return; }
      if (matches(spec.rules)) { direct.push(key); }
      else if (spec.label_pattern && !unrelated) {
        var pattern = new RegExp(spec.label_pattern, "i");
        if (matches(spec.hints) || labels.some(function (label) { return pattern.test(label); })) { hints.push(key); }
      }
    });
    return { categories: direct.concat(hints), hints: hints, name: labels[0] || null };
  }
  function labelsOf(categories) {
    return categories.map(function (category) { return catalogue[category].label; }).join(", ");
  }
  // overpass-api.de answers browser requests without a Referer with HTTP 406 and no CORS headers
  // (the browser then reports a TypeError, "Failed to fetch"); a map opened from disk (file://)
  // never sends one, a map served by GEOSnap on http://127.0.0.1 does. Such a refusal is asked
  // once more at the fallback endpoint (online.overpass_fallback_endpoint), which accepts it.
  var openedFromDisk = location.protocol === "file:";
  var fallbackEndpoint = online.overpass_fallback_endpoint || null;
  // The public fallback is often busy: measured 36-47 s answers and one 504 only after 173 s
  // (2026-09-18), so it gets more time than the primary request.
  var FALLBACK_TIMEOUT_SECONDS = 180;
  var BUSY_STATUSES = { 429: true, 504: true };
  var RETRY_DELAY_SECONDS = 8;
  function hostOf(endpoint) {
    try { return new URL(endpoint).host; } catch (error) { return String(endpoint); }
  }
  function refusedWithoutReferer(error) {
    return error.status === 406 || error.name === "TypeError";
  }
  function fallbackAllowed(error) {
    return openedFromDisk && fallbackEndpoint && fallbackEndpoint !== online.overpass_endpoint && refusedWithoutReferer(error);
  }
  function refusalHint(error) {
    if (error.fallbackFailed) {
      return "Live check failed: " + hostOf(online.overpass_endpoint) + " refuses maps opened from disk and the fallback " + hostOf(fallbackEndpoint) +
        (error.name === "AbortError" ? " gave no answer within " + FALLBACK_TIMEOUT_SECONDS + " s" : " failed too (" + error.message + ")") +
        ". Open the map from GEOSnap (summary screen, key O). Checks from embedded data still work.";
    }
    if (openedFromDisk && refusedWithoutReferer(error)) {
      return "Live check failed: the Overpass server refused the request. Maps opened from disk send no Referer, which overpass-api.de requires. " +
        "Open the map from GEOSnap (summary screen, key O) or set online.overpass_browser_endpoint. Checks from embedded data still work.";
    }
    return "Live check failed: " + error.message + ". The Overpass server may be busy: try again in a minute.";
  }
  // One request with its own time limit; an HTTP error carries its status.
  function requestOnce(query, endpoint, operation, limitSeconds) {
    if (operation.cancelled) { return Promise.reject(new Error("cancelled")); }
    var abort = new AbortController();
    operation.abort = function () { abort.abort(); };
    var fetchTimeout = setTimeout(function () { abort.abort(); }, (limitSeconds || timeoutSeconds + 10) * 1000);
    return fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "data=" + encodeURIComponent(query),
      signal: abort.signal
    }).then(function (response) {
      if (!response.ok) {
        var httpError = new Error("HTTP " + response.status);
        httpError.status = response.status;
        throw httpError;
      }
      var contentLength = Number(response.headers.get("content-length"));
      if (contentLength > 50000000) { throw new Error("response too large"); }
      return response.json();
    }).then(function (result) {
      clearTimeout(fetchTimeout);
      return result;
    }, function (error) {
      clearTimeout(fetchTimeout);
      throw error;
    });
  }
  // Exactly one further request: at the fallback when a map opened from disk is refused
  // (HTTP 406 or a CORS/network error), otherwise at the same server after RETRY_DELAY_SECONDS
  // when it is busy (HTTP 504/429). The fallback's own failure ends the check.
  // notify(kind): "fallback" or "retry", for the status line.
  function fetchLive(check, categories, operation, notify) {
    var query = buildQuery(categories, check);
    var usedFallback = false;
    return requestOnce(query, online.overpass_endpoint, operation).catch(function (error) {
      if (operation.cancelled) { throw error; }
      if (fallbackAllowed(error)) {
        usedFallback = true;
        notify("fallback");
        return requestOnce(query, fallbackEndpoint, operation, FALLBACK_TIMEOUT_SECONDS).catch(function (fallbackError) {
          fallbackError.fallbackFailed = true;
          throw fallbackError;
        });
      }
      if (!BUSY_STATUSES[error.status]) { throw error; }
      notify("retry");
      return new Promise(function (resolve, reject) {
        var retry = setTimeout(resolve, RETRY_DELAY_SECONDS * 1000);
        operation.abort = function () { clearTimeout(retry); reject(error); };
      }).then(function () { return requestOnce(query, online.overpass_endpoint, operation); });
    }).then(function (result) {
      if (!result || !Array.isArray(result.elements)) { throw new Error("unexpected response shape"); }
      var entries = [], malformed = 0;
      result.elements.slice(0, 2 * outputLimit).forEach(function (item) {
        if (!item || !["node", "way", "relation"].includes(item.type) || !Number.isSafeInteger(item.id) || item.id < 1) {
          malformed += 1;
          return;
        }
        var tags = item.tags;
        if (!tags || typeof tags !== "object" || Array.isArray(tags)) { malformed += 1; return; }
        var match = classify(tags, categories);
        if (!match.categories.length) { return; }
        var position = G.placeGeometry.read(item);
        if (!position) { malformed += 1; return; }
        var entry = Object.assign(position, match, { category: match.categories[0],
          osm_type: item.type, osm_id: item.id, tags: tags });
        G.placeGeometry.prepare(entry);
        entries.push(entry);
      });
      return { entries: entries, malformed: malformed, truncated: result.elements.length >= outputLimit,
        remark: typeof result.remark === "string" && result.remark ? result.remark : null,
        endpoint: usedFallback ? fallbackEndpoint : online.overpass_endpoint, usedFallback: usedFallback };
    });
  }
  // "answered by overpass.private.coffee (fallback: overpass-api.de refuses maps opened from disk)"
  function answeredByText(endpoint, usedFallback) {
    return "answered by " + hostOf(endpoint) + (usedFallback ? " (fallback: " + hostOf(online.overpass_endpoint) + " refuses maps opened from disk)" : "");
  }

  // ---- answering ------------------------------------------------------------------------
  function osmKey(entry) { return entry.osm_type + "/" + entry.osm_id; }
  function select(entry, categories) {
    var active = entry.categories.filter(function (key) { return categories.includes(key); });
    return active.length ? Object.assign({}, entry, { category: active[0], categories: active }) : null;
  }

  function embeddedWithin(check, categories) {
    var found = [], seen = new Set();
    embeddedEntries.forEach(function (stored) {
      var entry = select(stored, categories);
      if (!entry || seen.has(osmKey(entry))) { return; }
      measure(check, entry);
      var centreOnly = !entry.shape && entry.osm_type !== "node" && !catalogue[entry.category].footprint;
      var extended = centreOnly && !check.record && check.kind !== "points" && entry.distance <= check.radius + embeddedRadius;
      if (entry.distance > check.radius && !extended) { return; }
      entry.origin = online.local_osm ? "local OSM" : "embedded";
      seen.add(osmKey(entry));
      found.push(entry);
    });
    return found;
  }

  function markCentreOutside(check, entries) {
    entries.forEach(function (entry) {
      var p = entry.passed || check.record;
      var accuracy = p && p.acc_known !== false && (p.local ? p.radius * (p.asc || 1) : p.acc);
      entry.accuracy = Number.isFinite(accuracy) && accuracy > 0 ? accuracy : null;
      entry.withinAccuracy = !!entry.accuracy && check.kind !== "route" && entry.distance <= entry.accuracy;
      entry.centreOutside = entry.shape ? measure(check, { lat: entry.lat, lon: entry.lon }).distance > check.radius :
        entry.distance > check.radius;
    });
    return entries;
  }
  function mergedEntries(check, categories, liveEntries) {
    var byKey = new Map();
    embeddedWithin(check, categories).forEach(function (entry) {
      if (entry.distance <= check.radius) { byKey.set(osmKey(entry), entry); }
    });
    liveEntries.forEach(function (entry) {
      measure(check, entry);
      if (entry.distance > check.radius && (entry.shape || check.record || check.kind === "points" ||
          entry.osm_type === "node" || catalogue[entry.category].footprint)) { return; }
      var key = osmKey(entry), known = byKey.get(key);
      if (known && known.origin !== "embedded" && known.origin !== "local OSM") { return; }
      entry.origin = known ? "embedded + live" : "live";
      byKey.set(key, entry);
    });
    return Array.from(byKey.values());
  }

  // Keep the original records intact. Only link one unambiguous point to a
  // same-category footprint containing it. Never merge by proximity alone.
  function linkBusinesses(entries) {
    var candidates = entries.filter(function (e) { return e.categories.some(function (k) { return catalogue[k].footprint; }); });
    var nodes = candidates.filter(function (e) { return e.osm_type === "node"; });
    var links = new Map(), remove = new Set();
    function identities(entry) {
      return [entry.name, entry.tags.brand, entry.tags.operator].filter(function (value) {
        return typeof value === "string" && value.trim();
      }).map(function (value) { return value.trim().toLowerCase(); });
    }
    candidates.forEach(function (area) {
      if (!area.shape || !area.shape.polygons.length) { return; }
      var names = identities(area);
      var matches = nodes.filter(function (node) {
        if (!node.categories.some(function (k) { return catalogue[k].footprint && area.categories.includes(k); })) { return false; }
        var other = identities(node);
        return (!names.length || !other.length || other.some(function (name) { return names.includes(name); })) &&
          G.placeGeometry.contains(area.shape, [node.lat, node.lon]);
      });
      if (matches.length === 1) {
        var node = matches[0];
        links.set(node, links.has(node) ? null : area);
      }
    });
    links.forEach(function (area, node) {
      if (!area) { return; }
      area.name = area.name || node.name;
      area.linked = osmKey(node);
      area.categories = Array.from(new Set(area.categories.concat(node.categories)));
      area.hints = area.hints.filter(function (key) { return !node.categories.includes(key) || node.hints.includes(key); });
      if (area.origin !== node.origin) { area.origin += " + " + node.origin; }
      remove.add(node);
    });
    return entries.filter(function (entry) { return !remove.has(entry); });
  }

  var currentCheck = null;
  var answer = null;
  var pending = null;

  function cancelRequest() {
    if (pending) {
      pending.cancelled = true;
      if (pending.abort) { pending.abort(); }
      pending = null;
    }
    runButton.disabled = false;
  }

  function checkedCategories() {
    return G.activePlaceCategories().filter(function (category) { return catalogue[category]; });
  }
  function describeCheck(check) {
    if (check.kind === "points") {
      return check.label + " · " + G.formatDistance(check.radius) + " around each of " + check.points.length + " shown points";
    }
    return check.kind === "circle"
      ? check.label + " · " + G.formatDistance(check.radius) + " around " + check.lat.toFixed(5) + ", " + check.lon.toFixed(5)
      : check.label + " · corridor ± " + G.formatDistance(check.radius) + " along " + check.points.length + " shown reports (" + check.vertices.length + " vertices)";
  }

  // Keep the ten-circle limit per request. Source batches start only after
  // a click showing the number of areas, and never run in parallel.
  async function fetchBatches(check, categories, operation, notify) {
    var areas = check.areas || [], count = Math.max(1, Math.ceil(areas.length / 10));
    var total = { entries: [], malformed: 0, truncated: false, remark: "", usedFallback: false };
    for (var i = 0; i < count; i++) {
      if (operation.cancelled) { throw new Error("cancelled"); }
      if (count > 1) { status.textContent = "Querying Overpass " + (i + 1) + " / " + count + "…"; }
      var batch = count === 1 ? check : Object.assign({}, check, { areas: areas.slice(i * 10, i * 10 + 10) });
      try {
        var live = await fetchLive(batch, categories, operation, notify);
        total.entries = total.entries.concat(live.entries);
        total.malformed += live.malformed;
        total.truncated = total.truncated || live.truncated;
        if (live.remark) { total.remark = live.remark; }
        total.usedFallback = total.usedFallback || live.usedFallback;
        total.endpoint = total.usedFallback ? fallbackEndpoint : live.endpoint;
      } catch (error) {
        if (!i || operation.cancelled) { throw error; }
        total.remark = "Only " + i + " of " + count + " requests succeeded. " + refusalHint(error);
        break;
      }
    }
    return total;
  }

  function areaCount(n) {
    return " (" + n + (n === 1 ? " area" : " areas") + (n > 10 ? ", " + Math.ceil(n / 10) + " requests" : "") + ")";
  }
  function run(check, requestAreas) {
    cancelRequest();
    stopPicking();
    clearResults();
    currentCheck = check;
    G.preparePlaceCategories();
    G.setEmbeddedPlacesVisible([]);
    targetLine.textContent = describeCheck(check);
    byId("surroundings-controls").hidden = false;
    onlineButton.hidden = true;
    refreshButton.hidden = true;
    drawOutline(check);
    if (!requestAreas) { focusCheck(check); }
    var categories = checkedCategories();
    if (!categories.length) {
      status.textContent = "Choose a profile or tick categories, then check again.";
      return;
    }
    var reason = coverageGap(check, categories);
    var base = { check: check, categories: categories, profile: G.placeProfileLabel(), queryTime: new Date().toISOString() };
    function local(note, failed) {
      finish(L.extend({}, base, { from: "embedded", failed: !!failed, skipped: [], notes: note ? [note] : [],
        entries: markCentreOutside(check, embeddedWithin(check, categories)) }));
    }
    if (online.local_osm) {
      local("Regional extract, points and polygons only. Coverage depends on the file and import area.");
      return;
    }
    var partial = reason ? "Partial coverage (" + reason + ")." : "";
    if (!liveAvailable) { local(partial ? partial + " Online checks are off." : ""); return; }
    onlineButton.textContent = "Refresh online";
    if (check.kind === "points") {
      var refreshAll = !reason || requestAreas === "all";
      check.areas = pointAreas(check.points, check.radius, categories, refreshAll);
      if (!check.areas) {
        local((partial || "") + " More than 100 search areas. Narrow the time filter or check individual points.");
        return;
      }
      onlineButton.textContent = (refreshAll ? "Refresh online" : "Check online") + areaCount(check.areas.length);
      if (!refreshAll && !generationGap(categories) && check.points.some(function (p) { return covered(check.radius, p); })) {
        var all = pointAreas(check.points, check.radius, categories, true);
        if (all) {
          refreshButton.textContent = "Refresh all online" + areaCount(all.length);
          refreshButton.hidden = false;
        }
      }
      onlineButton.hidden = !!requestAreas;
      if (!requestAreas) { local(partial); return; }
    } else if (!reason && !requestAreas) {
      onlineButton.hidden = false;
      local("");
      return;
    }
    var capped = [];
    var skipped = categories.filter(function (category) {
      var limit = catalogue[category].max_radius_m;
      if (check.kind !== "route" && catalogue[category].footprint && check.radius > limit) {
        capped.push(catalogue[category].label + " limited to " + limit + " m");
        return false;
      }
      if (check.kind === "points") { return check.areas.some(function (area) { return area.radius > limit; }); }
      return check.kind === "circle" ? limit < check.radius : check.length * 2 * check.radius > Math.PI * limit * limit;
    });
    var liveCategories = categories.filter(function (category) { return skipped.indexOf(category) < 0; });
    if (!liveCategories.length) {
      local(partial + " Area too large for " + labelsOf(skipped) + ". Reduce the radius or corridor.");
      return;
    }
    var operation = pending = { cancelled: false };
    runButton.disabled = true;
    status.textContent = "Querying Overpass (" + (reason || "manual refresh") + ")…";
    fetchBatches(check, liveCategories, operation, function (kind) {
      status.textContent = kind === "fallback"
        ? "Asking fallback " + hostOf(fallbackEndpoint) + " once…"
        : "Overpass busy, retrying once in " + RETRY_DELAY_SECONDS + " s…";
    }).then(function (live) {
      if (pending !== operation) { return; }
      var notes = capped.slice();
      if (live.malformed) { notes.push(live.malformed + " malformed records skipped"); }
      if (live.truncated) { notes.push("output limit reached. Reduce the radius or categories"); }
      if (live.remark) { notes.push("Overpass remark: " + live.remark); }
      if (check.kind === "route" && check.tolerance > check.radius / 2) {
        notes.push("route simplified with ± " + Math.round(check.tolerance) + " m. The corridor may miss places near bends");
      }
      var embeddedOnly = embeddedWithin(check, skipped);
      embeddedOnly.forEach(function (entry) { entry.origin = "embedded only (skipped live at this radius)"; });
      var merged = mergedEntries(check, liveCategories, live.entries);
      var unique = new Map(merged.map(function (entry) { return [osmKey(entry), entry]; }));
      embeddedOnly.forEach(function (e) { if (!unique.has(osmKey(e))) { unique.set(osmKey(e), e); } });
      merged = Array.from(unique.values());
      finish(L.extend({}, base, { from: "live", skipped: skipped, notes: notes,
        endpoint: live.endpoint, usedFallback: live.usedFallback, entries: markCentreOutside(check, merged) }));
    }, function (error) {
      if (pending !== operation) { return; }
      local(partial + " " + (error.name === "AbortError" && !error.fallbackFailed ? "Overpass timed out." : refusalHint(error)), true);
    }).finally(function () {
      if (pending !== operation) { return; }
      pending = null;
      runButton.disabled = false;
      onlineButton.hidden = requestAreas === "all";
      if (requestAreas === "all") {
        refreshButton.hidden = false;
        refreshButton.textContent = "Refresh all online" + areaCount(check.areas.length);
      }
    });
  }

  function finish(result) {
    result.entries = linkBusinesses(result.entries);
    answer = result;
    result.entries.sort(function (a, b) { return a.distance - b.distance; });
    var origin = online.local_osm || (result.from === "embedded" ? "embedded data" : answeredByText(result.endpoint, result.usedFallback));
    result.partial = result.skipped.length > 0 || result.notes.length > 0;
    var count = !result.entries.length && result.partial ? "No confirmed matches"
      : result.entries.length + (result.entries.length === 1 ? " place" : " places");
    status.textContent = count + " · " + origin +
      (result.skipped.length ? " · skipped live: " + labelsOf(result.skipped) : "") +
      (result.partial && result.from === "live" ? " · partial results" : "") +
      result.notes.map(function (note) { return " · " + note; }).join("");
    render();
  }

  // ---- presentation ---------------------------------------------------------------------
  function drawOutline(check) {
    outlineLayer.clearLayers();
    var style = { color: LIVE_COLOUR, dashArray: "4 6", weight: 2, fillOpacity: 0.04, interactive: false };
    if (check.kind === "circle") {
      L.circle([check.lat, check.lon], L.extend({ radius: check.radius }, style)).addTo(outlineLayer);
      L.circleMarker([check.lat, check.lon], { radius: 6, color: LIVE_COLOUR, fillColor: "#ffffff", fillOpacity: 1, interactive: false }).addTo(outlineLayer);
    } else if (check.kind === "points") {
      // A dense trail must not turn into thousands of overlapping circles.
      if (check.points.length <= 100) {
        check.points.forEach(function (point) {
          L.circle([point.lat, point.lon], L.extend({ radius: check.radius, fill: false, weight: 1 }, style)).addTo(outlineLayer);
        });
      }
    } else {
      L.polyline(check.vertices, { color: LIVE_COLOUR, dashArray: "4 6", weight: 2, interactive: false }).addTo(outlineLayer);
    }
  }
  function clearResults() {
    answer = null;
    resultLayer.clearLayers();
    nearestBox.textContent = "";
    resultsBox.textContent = "";
    actionsRow.hidden = true;
    byId("surroundings-summary").hidden = true;
    sortRow.hidden = true;
  }
  function styleOf(category) { return catalogue[category] || { emoji: "?", label: category }; }
  function directionText(entry) { return G.formatDistance(entry.distance) + (entry.bearing == null ? "" : " " + G.forecast.compassName(entry.bearing)); }
  function matchText(entry) {
    var text = entry.match;
    if (entry.centreOutside && !entry.shape) { text += " · outside radius"; }
    if (entry.withinAccuracy && entry.distance > 0) { text += " · within accuracy"; }
    return text;
  }
  function labelOf(entry) {
    return entry.categories.map(function (key) {
      return (entry.hints.includes(key) ? "Possible " : "") + styleOf(key).label;
    }).join(" / ");
  }
  function passedText(entry) {
    if (!entry.passed) { return "-"; }
    var p = entry.passed;
    if (answer.check.kind === "points") {
      return G.recordNoun(p.s) + " " + p.n + " · " + (p.local ? G.localText(p.local, p.off) : "undated");
    }
    return G.localText(p.local.slice(0, 16), p.off).slice(11);
  }
  function passedSeconds(entry) { return entry.passed ? entry.passed.utcSeconds : -Infinity; }
  function whereText(check, entry) {
    var text = check.kind === "circle" ? directionText(entry) : G.formatDistance(entry.distance) + " from the route, passed " + passedText(entry);
    if (check.kind === "points") { text = G.formatDistance(entry.distance) + " from " + passedText(entry); }
    return text + " · " + matchText(entry);
  }

  function render() {
    resultLayer.clearLayers();
    nearestBox.textContent = "";
    resultsBox.textContent = "";
    var check = answer.check;
    var byCategory = {};
    answer.entries.forEach(function (entry) {
      entry.categories.forEach(function (key) { (byCategory[key] = byCategory[key] || []).push(entry); });
    });
    // Nearest hit and count per category, in catalogue order.
    answer.categories.forEach(function (category) {
      var style = styleOf(category);
      var hits = byCategory[category] || [];
      var line = element("div", null, "surroundings-nearest-line");
      line.appendChild(element("span", style.emoji, "place-emoji"));
      line.appendChild(element("span", hits.length
        ? "nearest " + (hits[0].hints.includes(category) ? "possible " : "") + style.label + ": " + whereText(check, hits[0]) + (hits[0].name ? " (" + hits[0].name + ")" : "") + " · " + hits.length + " in total"
        : style.label + (answer.partial ? ": no known match (partial coverage)" : ": none within " + G.formatDistance(check.radius))));
      if (hits.length) {
        line.classList.add("clickable");
        line.addEventListener("click", function () { centreOn(hits[0]); });
      }
      nearestBox.appendChild(line);
    });
    var rows = answer.entries.slice();
    if (check.kind === "route" && sortSelect.value === "passed") {
      rows.sort(function (a, b) { return passedSeconds(a) < passedSeconds(b) ? -1 : passedSeconds(a) > passedSeconds(b) ? 1 : 0; });
    }
    var headers = check.kind === "circle" ? ["", "Category", "Name", "Distance", "Direction", "Origin"] : ["", "Category", "Name", "Distance", check.kind === "points" ? "Nearest point" : "Passed", "Origin"];
    var shown = rows.slice(0, LISTED_ROWS).map(function (entry) {
      var style = styleOf(entry.category);
      var distance = G.formatDistance(entry.distance) + " · " + matchText(entry);
      return { cells: [style.emoji, labelOf(entry), entry.name || "(unnamed)", distance,
        check.kind === "circle" ? (entry.bearing == null ? "–" : G.forecast.compassName(entry.bearing)) : passedText(entry), entry.origin], entry: entry };
    });
    resultsBox.appendChild(G.table(headers, shown, function (row) { centreOn(row.entry); }));
    if (rows.length > LISTED_ROWS) { resultsBox.appendChild(element("p", "… " + (rows.length - LISTED_ROWS) + " more in the export.", "note")); }
    // The checked area, list, map and exports all use the same set of OSM ids.
    answer.entries.forEach(function (entry) {
      if (entry.shape) {
        var polygons = entry.shape.polygons;
        var options = { color: styleOf(entry.category).colour, weight: 2, fillOpacity: 0.12, interactive: false };
        if (entry.hints.includes(entry.category)) { options.dashArray = "4 4"; }
        (polygons.length ? L.polygon(polygons, options) : L.polyline(entry.shape.lines, options)).addTo(resultLayer);
      }
      G.placeMarker(L.extend({}, entry, { far_centre: entry.distance > 3 * check.radius, label: labelOf(entry),
        matchText: matchText(entry) }), entry.category, entry.origin === "live").addTo(resultLayer);
    });
    byId("surroundings-summary").hidden = false;
    actionsRow.hidden = false;
    sortRow.hidden = check.kind !== "route";
    resultsBox.scrollTop = 0;
  }
  // Reserve space for the result panel. Leave a suitable view alone and never
  // move the map in response to a late network answer, sorting or scrolling.
  function focusCheck(check) {
    if (!placesWindow.offsetWidth || placesWindow.classList.contains("moved") ||
        placesWindow.classList.contains("collapsed")) { return; }
    var size = map.getSize(), right = placesWindow.offsetWidth + 40;
    if (size.x - right < 200 || size.y < 140) { return; }
    var bounds = L.latLngBounds([]);
    (check.points || [check]).forEach(function (p) { bounds.extend([p.lat, p.lon]); });
    // The radius also needs to fit, especially when zoomed into one record.
    var sw = bounds.getSouthWest(), ne = bounds.getNorthEast();
    bounds.extend(sw.toBounds(2 * check.radius));
    bounds.extend(ne.toBounds(2 * check.radius));
    var nw = map.latLngToContainerPoint(bounds.getNorthWest());
    var se = map.latLngToContainerPoint(bounds.getSouthEast());
    if (nw.x >= 40 && nw.y >= 40 && se.x <= size.x - right && se.y <= size.y - 40 &&
        Math.max(se.x - nw.x, se.y - nw.y) >= 100) { return; }
    map.fitBounds(bounds, { paddingTopLeft: [40, 40], paddingBottomRight: [right, 40],
      maxZoom: Math.max(map.getZoom(), 17), animate: false });
  }
  function centreOn(entry) {
    var width = map.getSize().x;
    if (width < placesWindow.offsetWidth + 200 || placesWindow.classList.contains("moved")) {
      G.setWindowCollapsed(placesWindow, true);
    }
    var padding = placesWindow.classList.contains("collapsed") ? 0 : placesWindow.offsetWidth + 12;
    map.fitBounds(entry.shape ? entry.shape.lines.flat() : [[entry.lat, entry.lon], [entry.lat, entry.lon]], {
      maxZoom: Math.max(map.getZoom(), 17), paddingBottomRight: [padding, 0]
    });
  }

  // ---- source, point and route selection -----------------------------------------------
  var armed = false;
  var undated = {};
  function sourceId() { return Number(routeSourceSelect.value); }
  function datedPoints() { return G.lastVisibleBySource[sourceId()] || []; }
  function undatedPoints() { return undated[sourceId()] || []; }
  function pointAtIndex() {
    var index = Number(pointIndex.value) - 1;
    var dated = datedPoints();
    return index < dated.length ? dated[index] : undatedPoints()[index - dated.length];
  }
  function displayPoint() {
    var p = pointAtIndex();
    var count = datedPoints().length + undatedPoints().length;
    singleButton.disabled = !p || !G.surroundingsAvailable;
    pointsButton.disabled = !count || !G.surroundingsAvailable;
    pointsButton.textContent = "All shown points (" + count + ")";
    pointIndex.max = String(count || 1);
    pointIndex.disabled = !count;
    byId("surroundings-record").textContent = p
      ? G.recordNounTitle(p.s) + " " + p.n + " · " + (p.local ? G.localText(p.local, p.off) : "undated") +
        " · " + p.lat.toFixed(5) + ", " + p.lon.toFixed(5)
      : count ? "Enter a point number from 1 to " + count + "." : "No points shown for this source.";
  }
  function selectRecord(record) {
    var dated = datedPoints();
    var index = dated.indexOf(record);
    if (index < 0) {
      index = undatedPoints().indexOf(record);
      if (index >= 0) { index += dated.length; }
    }
    pointIndex.value = String(index < 0 ? 1 : index + 1);
    displayPoint();
  }
  function fillSources() {
    var chosen = routeSourceSelect.value;
    var sources = G.visibleSources();
    routeSourceSelect.textContent = "";
    sources.forEach(function (source) {
      var option = element("option", G.sourceLabel(source.id));
      option.value = String(source.id);
      routeSourceSelect.appendChild(option);
    });
    if (chosen && sources.some(function (s) { return s.id === Number(chosen); })) { routeSourceSelect.value = chosen; }
    routeSourceSelect.disabled = !sources.length;
    if (chosen !== routeSourceSelect.value) { pointIndex.value = "1"; }
  }
  function resetCheck(message) {
    stopPicking();
    cancelRequest();
    clearResults();
    outlineLayer.clearLayers();
    currentCheck = null;
    status.textContent = message || "";
    targetLine.textContent = "Choose a source or click a point on the map.";
    byId("surroundings-controls").hidden = true;
    G.setEmbeddedPlacesVisible(message ? [] : G.activePlaceCategories());
  }
  function sameRecords(a, b) {
    return a.length === b.length && a.every(function (point, i) { return point === b[i]; });
  }
  fillSources();
  G.onSourcesChange(function () {
    fillSources();
    if (currentCheck && currentCheck.sourceId != null && !G.isSourceVisible(currentCheck.sourceId)) {
      resetCheck("The checked source is hidden. Choose a visible source.");
    }
  });
  G.onRender(function () {
    undated = G.groupBySource(G.lastVisibleUndated);
    var count = datedPoints().length + undatedPoints().length;
    if (Number(pointIndex.value) > count) { pointIndex.value = "1"; }
    displayPoint();
    if (!currentCheck) { return; }
    // Compare the actual records, not just row numbers. A KML placemark can
    // hold several positions and the cursor can move a fixed-size time window.
    var stale = currentCheck.kind === "route" ? !sameRecords(currentCheck.points, datedPoints())
      : currentCheck.kind === "points" ? !sameRecords(currentCheck.points, datedPoints().concat(undatedPoints()))
      : currentCheck.record && !datedPoints().includes(currentCheck.record) && !undatedPoints().includes(currentCheck.record);
    if (stale) { resetCheck("Shown points changed. Check the new selection."); }
    else if (currentCheck.record && currentCheck.record !== pointAtIndex()) { selectRecord(currentCheck.record); }
  });
  routeSourceSelect.addEventListener("change", function () {
    var showPoints = currentCheck && currentCheck.kind === "points";
    pointIndex.value = "1";
    displayPoint();
    if (showPoints && !pointsButton.disabled) { checkPoints(); }
    else { resetCheck("Choose a point or check all shown points of this source."); }
  });
  pointIndex.addEventListener("input", function () {
    displayPoint();
    if (currentCheck && currentCheck.record && currentCheck.record !== pointAtIndex()) {
      resetCheck("Point selection changed. Press Check point.");
    }
  });
  function openPlacesWindow() {
    var viewBox = byId("view-places");
    if (!viewBox.checked) {
      viewBox.checked = true;
      viewBox.dispatchEvent(new Event("change"));
    }
    G.setWindowCollapsed(placesWindow, false);
    G.bringWindowToFront(placesWindow);
    placesWindow.scrollTop = 0;
  }
  function clampedRadius(value) { return Math.min(MAX_RADIUS_M, Math.max(MIN_RADIUS_M, Math.round(Number(value) || embeddedRadius))); }
  function inputRadius() {
    var radius = clampedRadius(radiusInput.value);
    radiusInput.value = String(radius);
    return radius;
  }

  G.checkSurroundings = function (target) {
    if (target.sourceId != null && !G.isSourceVisible(target.sourceId)) { return; }
    openPlacesWindow();
    var crystalWindow = byId("crystal-window");
    if (target.fromCrystalBall && !crystalWindow.hidden) { G.setWindowCollapsed(crystalWindow, true); }
    if (target.profile) { G.applyPlaceProfile(target.profile); }
    if (target.sourceId != null) {
      routeSourceSelect.value = String(target.sourceId);
      selectRecord(target.record);
    }
    var radius = clampedRadius(target.radius);
    radiusInput.value = String(radius);
    run({ kind: "circle", label: target.label + (radius < target.radius ? " (radius capped)" : ""),
      lat: target.lat, lon: target.lon, radius: radius, record: target.record, sourceId: target.sourceId });
  };
  function checkPoints() {
    var points = datedPoints().concat(undatedPoints());
    if (!points.length) { resetCheck("No points shown for this source."); return; }
    var radius = inputRadius();
    run({ kind: "points", label: G.sourceLabel(sourceId()), sourceId: sourceId(), points: points,
      radius: radius, nearest: G.indexPlacePoints(points) });
  }
  pointsButton.addEventListener("click", checkPoints);
  singleButton.addEventListener("click", function () {
    var record = pointAtIndex();
    if (record) { G.checkSurroundings(L.extend(G.recordTarget(record), { radius: inputRadius() })); }
  });
  onlineButton.addEventListener("click", function () {
    if (currentCheck && !pending && liveAvailable) { run(currentCheck, true); }
  });
  refreshButton.addEventListener("click", function () {
    if (currentCheck && currentCheck.kind === "points" && !pending && liveAvailable) { run(currentCheck, "all"); }
  });
  runButton.addEventListener("click", function () {
    if (!currentCheck) { return; }
    if (currentCheck.kind === "circle") { run(L.extend({}, currentCheck, { radius: inputRadius() })); }
    else if (currentCheck.kind === "points") { checkPoints(); }
    else { checkRoute(); }
  });

  // Editing controls never submits coordinates. Invalidate all old results,
  // including pending requests and exports, before changing the outline.
  function changed() {
    onlineButton.hidden = true;
    refreshButton.hidden = true;
    if (!currentCheck) { G.setEmbeddedPlacesVisible(G.activePlaceCategories()); return; }
    if (currentCheck.kind === "points") { checkPoints(); return; }
    cancelRequest();
    clearResults();
    G.setEmbeddedPlacesVisible([]);
    outlineLayer.clearLayers();
    if (currentCheck.kind === "circle") {
      currentCheck.radius = inputRadius();
      drawOutline(currentCheck);
    } else { currentCheck.radius = corridorWidth(); }
    targetLine.textContent = describeCheck(currentCheck);
    status.textContent = "Selection changed. Press Check again.";
  }
  G.placeSelectionChanged = changed;
  radiusInput.addEventListener("change", function () { if (currentCheck && currentCheck.kind !== "route") { changed(); } });
  corridorInput.addEventListener("change", function () { if (currentCheck && currentCheck.kind === "route") { changed(); } });
  byId("surroundings-clear").addEventListener("click", function () { resetCheck(); });

  function stopPicking() {
    if (armed) { map.getContainer().removeEventListener("click", pickThroughOverlay, true); }
    armed = false;
    pickButton.setAttribute("aria-pressed", "false");
    pickButton.textContent = "Pick on map…";
  }
  G.cancelPlacePick = function () { if (armed) { resetCheck("Point selection cancelled."); } };
  pickButton.disabled = !G.surroundingsAvailable;
  pickButton.addEventListener("click", function () {
    if (armed) { G.cancelPlacePick(); return; }
    if (G.speedToolActive) { status.textContent = "Close Speed before picking a point."; return; }
    resetCheck("Click a point or the map. Escape cancels.");
    armed = true;
    map.closePopup();
    map.getContainer().addEventListener("click", pickThroughOverlay, true);
    pickButton.setAttribute("aria-pressed", "true");
    pickButton.textContent = "Cancel pick";
  });
  document.addEventListener("keydown", function (event) { if (event.key === "Escape") { G.cancelPlacePick(); } });
  byId("speed-button").addEventListener("click", G.cancelPlacePick);
  G.pickRecord = function (target) {
    if (!armed) { return false; }
    G.checkSurroundings(L.extend({}, target, { radius: inputRadius() }));
    return true;
  };
  function pickPosition(latlng) {
    G.checkSurroundings({ label: "Map point", lat: latlng.lat, lon: latlng.wrap().lng, radius: inputRadius() });
  }
  // Leaflet's canvas dispatches a click only to its topmost shape. During
  // an explicit pick, resolve covered points before a stay, label or other
  // overlay consumes that click. Controls and ordinary map clicks stay native.
  function pickThroughOverlay(event) {
    if (!armed || !event.target.closest(".leaflet-overlay-pane, .leaflet-marker-pane") ||
        map.dragging.moved()) { return; }
    event.stopPropagation();
    var cursor = map.mouseEventToContainerPoint(event);
    var selected = sourceId(), best = null, distance = 8;
    function consider(p) {
      var d = map.latLngToContainerPoint([p.lat, p.lon]).distanceTo(cursor);
      if (d < distance || (d === distance && best && best.s !== selected && p.s === selected)) {
        best = p;
        distance = d;
      }
    }
    if (G.pointLayerShown()) {
      G.lastVisible.forEach(consider);
      G.lastVisibleUndated.forEach(consider);
    }
    if (best) { G.pickRecord(G.recordTarget(best)); }
    else { pickPosition(map.containerPointToLatLng(cursor)); }
  }
  map.on("click", function (event) { if (armed) { pickPosition(event.latlng); } });

  // ---- along the shown route of one source --------------------------------------------
  function corridorWidth() {
    var width = Math.min(MAX_CORRIDOR_M, Math.max(10, Math.round(Number(corridorInput.value) || 100)));
    corridorInput.value = String(width);
    return width;
  }
  function checkRoute() {
    var id = sourceId();
    var points = datedPoints();
    if (points.length < 2 || !G.routeLayerShown()) {
      resetCheck("Show the Route layer and choose a source with at least two dated points.");
      return;
    }
    var width = corridorWidth();
    var project = projector(points[0].lat);
    var xy = points.map(function (point) { return project(point.lat, point.lon); });
    // Tolerance doubles from a quarter of the width until at most MAX_ROUTE_VERTICES remain.
    var tolerance = width / 4;
    var kept = simplifiedIndices(xy, tolerance);
    while (kept.length > MAX_ROUTE_VERTICES) {
      tolerance *= 2;
      kept = simplifiedIndices(xy, tolerance);
    }
    var length = 0;
    for (var i = 1; i < points.length; i++) { length += G.haversineMetres(points[i - 1].lat, points[i - 1].lon, points[i].lat, points[i].lon); }
    run({ kind: "route", label: "Route · " + G.sourceName(id), sourceId: id, points: points, xy: xy, project: project, radius: width, tolerance: tolerance, length: length,
      vertices: kept.map(function (index) { return [points[index].lat, points[index].lon]; }) });
  }
  routeButton.addEventListener("click", checkRoute);
  sortSelect.addEventListener("change", function () { if (answer) { render(); } });

  // ---- derived exports ------------------------------------------------------------------
  function checkMetadata() {
    var check = answer.check;
    return {
      check: check.kind === "route" ? "route corridor" : check.kind,
      source_id: check.sourceId == null ? null : check.sourceId,
      source_name: check.sourceId == null ? null : G.sourceName(check.sourceId),
      point_count: check.points ? check.points.length : 1,
      checked_record: check.record ? check.record.n : null,
      partial: answer.partial,
      notes: answer.notes.join(" · "),
      skipped_live: answer.skipped.join(" "),
      centre_lat: check.kind === "circle" ? check.lat : null,
      centre_lon: check.kind === "circle" ? check.lon : null,
      radius_m: check.radius,
      route_source: check.kind === "route" ? G.sourceName(check.sourceId) : null,
      label: check.label,
      profile: answer.profile,
      categories: answer.categories.join(" "),
      query_time_utc: answer.queryTime,
      answered_from: online.local_osm || (answer.from === "live" ? "live Overpass" : succeeded ? "embedded data (overpass_<stamp>.json)" : "no saved coverage"),
      endpoint: answer.from === "live" ? answer.endpoint : answer.failed ? "live check failed" : "none (no request)",
      recorded: "not recorded"
    };
  }
  function referencePoint(entry) {
    var p = entry.passed || answer.check.record;
    return {
      nearest_record: p ? p.n : null,
      nearest_lat: p ? p.lat : null, nearest_lon: p ? p.lon : null,
      passed_local: p && p.local ? G.localIso(p.local, p.off) : null,
      match: entry.match, accuracy_m: entry.accuracy, within_accuracy: entry.withinAccuracy,
      linked_osm: entry.linked || null, matched_categories: (entry.categories || []).join(" "),
      possible_categories: (entry.hints || []).join(" "),
      nearest_edge_lat: entry.nearest && entry.match === "edge" ? entry.nearest[0] : null,
      nearest_edge_lon: entry.nearest && entry.match === "edge" ? entry.nearest[1] : null
    };
  }
  byId("surroundings-export-csv").addEventListener("click", function () {
    if (!answer) { return; }
    var metadata = checkMetadata();
    var metadataKeys = Object.keys(metadata);
    var header = metadataKeys.concat(["category", "category_label", "name", "osm_type", "osm_id", "latitude", "longitude", "distance_m", "bearing_deg", "direction",
      "centre_outside", "passed_local", "origin", "nearest_record", "nearest_lat", "nearest_lon",
      "match", "accuracy_m", "within_accuracy", "linked_osm", "matched_categories", "possible_categories", "nearest_edge_lat", "nearest_edge_lon"]);
    var entries = answer.entries.length ? answer.entries : [null];
    var rows = entries.map(function (entry) {
      var cells = metadataKeys.map(function (key) { return metadata[key]; });
      var p = referencePoint(entry || {});
      cells = cells.concat([
        entry && entry.category, entry && labelOf(entry), entry ? entry.name : answer.partial ? "(no confirmed matches)" : "(no results)",
        entry && entry.osm_type, entry && entry.osm_id, entry && entry.lat, entry && entry.lon,
        entry && Math.round(entry.distance), entry && entry.bearing !== undefined ? Math.round(entry.bearing) : "",
        entry && entry.bearing !== undefined ? G.forecast.compassName(entry.bearing) : "",
        entry ? (entry.centreOutside ? "yes" : "no") : "", p.passed_local, entry && entry.origin,
        p.nearest_record, p.nearest_lat, p.nearest_lon, p.match, p.accuracy_m, p.within_accuracy,
        p.linked_osm, p.matched_categories, p.possible_categories, p.nearest_edge_lat, p.nearest_edge_lon
      ]);
      return cells.map(G.csvCell).join(",");
    });
    G.downloadBlob(G.derivedName("csv", "surroundings"), new Blob(["﻿" + [header.join(",")].concat(rows).join("\r\n") + "\r\n"], { type: "text/csv;charset=utf-8" }));
    status.textContent = "Surroundings CSV exported (derived, not recorded): import it as text, do not open it by double-click";
  });
  byId("surroundings-export-geojson").addEventListener("click", function () {
    if (!answer) { return; }
    var check = answer.check;
    var features = answer.entries.map(function (entry) {
      return { type: "Feature", geometry: G.placeGeometry.geoJSON(entry),
        properties: L.extend(referencePoint(entry), { category: entry.category, category_label: labelOf(entry), name: entry.name, osm_type: entry.osm_type, osm_id: entry.osm_id,
          distance_m: Math.round(entry.distance), bearing_deg: entry.bearing === undefined ? null : Math.round(entry.bearing),
          centre_outside: !!entry.centreOutside, origin: entry.origin }) };
    });
    if (check.kind === "points") {
      features.push({ type: "Feature", geometry: { type: "MultiPoint",
        coordinates: check.points.map(function (p) { return [p.lon, p.lat]; }) },
        properties: { role: "checked points", source_id: check.sourceId, radius_m: check.radius } });
    } else {
      features.push(check.kind === "circle"
      ? { type: "Feature", geometry: { type: "Point", coordinates: [check.lon, check.lat] }, properties: { role: "checked centre", radius_m: check.radius } }
      : { type: "Feature", geometry: { type: "LineString", coordinates: check.vertices.map(function (vertex) { return [vertex[1], vertex[0]]; }) },
          properties: { role: "checked corridor (simplified route)", corridor_m: check.radius, simplification_m: Math.round(check.tolerance) } });
    }
    var collection = { type: "FeatureCollection", features: features,
      properties: { derived: true, project: payload.project, surroundings: checkMetadata(), view: G.filterDescription() } };
    G.downloadBlob(G.derivedName("geojson", "surroundings"), new Blob([JSON.stringify(collection)], { type: "application/geo+json" }));
  });

  status.textContent = !G.surroundingsAvailable
    ? "No places embedded. Live checks are disabled in this map."
    : liveAvailable ? "All shown points starts locally. Single-point and route checks may query Overpass."
    : "Offline. Only embedded places are available.";
})();
