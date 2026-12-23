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
      embeddedEntries.push({ category: category, name: place.name || null, lat: Number(place.lat), lon: Number(place.lon),
        osm_type: place.osm_type, osm_id: place.osm_id, tags: place.tags || {} });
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
  function pointAreas(points, radius, categories) {
    var areas = [], needAll = !!generationGap(categories);
    // Merging two areas must never make an otherwise allowed category too dense.
    var limit = categories.reduce(function (current, key) {
      var maximum = catalogue[key].max_radius_m;
      return maximum >= radius ? Math.min(current, maximum) : current;
    }, MAX_RADIUS_M);
    for (var i = 0; i < points.length; i++) {
      var p = points[i], joined = false;
      if (!needAll && covered(radius, p)) { continue; }
      for (var j = 0; j < areas.length; j++) {
        var area = areas[j];
        var distance = G.haversineMetres(area.lat, area.lon, p.lat, p.lon);
        if (distance <= radius && distance + radius <= limit) {
          area.radius = Math.max(area.radius, Math.ceil(distance + radius));
          joined = true;
          break;
        }
      }
      if (!joined) {
        if (areas.length >= 10) { return null; }
        areas.push({ kind: "circle", lat: p.lat, lon: p.lon, radius: radius });
      }
    }
    return areas;
  }

  function measure(check, entry) {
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
    var filters = (check.areas || [check]).map(aroundFilter);
    var lines = ["[out:json][timeout:" + timeoutSeconds + "];", "("];
    categories.forEach(function (category) {
      catalogue[category].selectors.forEach(function (selector) {
        filters.forEach(function (filter) { lines.push("  nwr" + selector + filter + ";"); });
      });
    });
    lines.push(");", "out center " + outputLimit + ";");
    return lines.join("\n");
  }
  // Canonical catalogue order restricted to the requested categories: the first matching rule wins.
  function classify(tags, categories) {
    for (var i = 0; i < categories.length; i++) {
      var rules = catalogue[categories[i]].rules;
      for (var j = 0; j < rules.length; j++) {
        if (rules[j][1].indexOf(tags[rules[j][0]]) >= 0) { return categories[i]; }
      }
    }
    return null;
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
      result.elements.slice(0, outputLimit).forEach(function (item) {
        if (!item || !["node", "way", "relation"].includes(item.type) || !Number.isSafeInteger(item.id) || item.id < 1) {
          malformed += 1;
          return;
        }
        var tags = item.tags;
        if (!tags || typeof tags !== "object" || Array.isArray(tags)) { malformed += 1; return; }
        var category = classify(tags, categories);
        if (!category) { return; }
        var position = item.lat !== undefined ? item : item.center;
        if (!position || !Number.isFinite(position.lat) || Math.abs(position.lat) > 90 ||
            !Number.isFinite(position.lon) || Math.abs(position.lon) > 180) {
          malformed += 1;
          return;
        }
        entries.push({ category: category, name: typeof tags.name === "string" ? tags.name : null, lat: position.lat, lon: position.lon,
          osm_type: item.type, osm_id: item.id, tags: tags });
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
  // Embedded places of the categories whose centre lies within the checked area; areas and
  // lines (ways/relations) whose centre lies up to the generation radius outside are kept and
  // marked, because their edge may reach inside (only a live answer tests the geometry).
  function embeddedWithin(check, categories) {
    var found = [], seen = new Set();
    embeddedEntries.forEach(function (entry) {
      if (categories.indexOf(entry.category) < 0) { return; }
      var measured = measure(check, { category: entry.category, name: entry.name, lat: entry.lat, lon: entry.lon, osm_type: entry.osm_type, osm_id: entry.osm_id, tags: entry.tags, origin: "embedded" });
      var extended = !check.record && check.kind !== "points" && measured.osm_type !== "node" && measured.distance <= check.radius + embeddedRadius;
      var key = osmKey(entry);
      if ((measured.distance <= check.radius || extended) && !seen.has(key)) {
        seen.add(key);
        found.push(measured);
      }
    });
    return found;
  }
  function markCentreOutside(check, entries) {
    entries.forEach(function (entry) { entry.centreOutside = entry.distance > check.radius; });
    return entries;
  }
  // Live hits merged with the embedded places over OSM type/id; an embedded place keeps its
  // documented origin. The live answer tested the geometry, so an embedded area or line with its
  // centre outside stays only when Overpass returned it too.
  function mergedEntries(check, categories, liveEntries) {
    var byKey = {};
    var embedded = embeddedWithin(check, categories);
    embedded.forEach(function (entry) { byKey[osmKey(entry)] = entry; });
    var liveOnly = [];
    liveEntries.forEach(function (entry) {
      measure(check, entry);
      if ((check.record || check.kind === "points" || entry.osm_type === "node") && entry.distance > check.radius) { return; }
      var key = osmKey(entry);
      var known = byKey[key];
      if (known && known.origin === "live") { return; }
      if (known) {
        known.origin = "embedded + live";
        return;
      }
      entry.origin = "live";
      byKey[key] = entry;
      liveOnly.push(entry);
    });
    return embedded.filter(function (entry) { return entry.origin === "embedded + live" || entry.distance <= check.radius; }).concat(liveOnly);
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
    if (!reason) { local(""); return; }
    var partial = "Partial coverage (" + reason + ").";
    if (!liveAvailable) { local(partial + " Online checks are off."); return; }

    // Only an explicit second click may send a set of source locations.
    if (check.kind === "points") {
      check.areas = pointAreas(check.points, check.radius, categories);
      if (!check.areas) {
        local(partial + " More than 10 search areas. Narrow the time filter or check an individual point online.");
        return;
      }
      onlineButton.textContent = "Check online (" + check.areas.length + (check.areas.length === 1 ? " area)" : " areas)");
      onlineButton.hidden = !!requestAreas;
      if (!requestAreas) { local(partial); return; }
    }
    var skipped = categories.filter(function (category) {
      var limit = catalogue[category].max_radius_m;
      if (check.kind === "points") { return check.areas.some(function (area) { return area.radius > limit; }); }
      return check.kind === "circle" ? limit < check.radius : check.length * 2 * check.radius > Math.PI * limit * limit;
    });
    var liveCategories = categories.filter(function (category) { return skipped.indexOf(category) < 0; });
    if (!liveCategories.length) {
      local(partial + " Area too large for these categories. Reduce the radius or corridor.");
      return;
    }
    var operation = pending = { cancelled: false };
    runButton.disabled = true;
    status.textContent = "Querying Overpass (" + reason + ")…";
    fetchLive(check, liveCategories, operation, function (kind) {
      status.textContent = kind === "fallback"
        ? "Asking fallback " + hostOf(fallbackEndpoint) + " once…"
        : "Overpass busy, retrying once in " + RETRY_DELAY_SECONDS + " s…";
    }).then(function (live) {
      if (pending !== operation) { return; }
      var notes = [];
      if (live.malformed) { notes.push(live.malformed + " malformed records skipped"); }
      if (live.truncated) { notes.push("output limit reached. Reduce the radius or categories"); }
      if (live.remark) { notes.push("Overpass remark: " + live.remark); }
      if (check.kind === "route" && check.tolerance > check.radius / 2) {
        notes.push("route simplified with ± " + Math.round(check.tolerance) + " m. The corridor may miss places near bends");
      }
      var embeddedOnly = embeddedWithin(check, skipped);
      embeddedOnly.forEach(function (entry) { entry.origin = "embedded only (skipped live at this radius)"; });
      var merged = mergedEntries(check, liveCategories, live.entries).concat(embeddedOnly);
      finish(L.extend({}, base, { from: "live", skipped: skipped, notes: notes,
        endpoint: live.endpoint, usedFallback: live.usedFallback, entries: markCentreOutside(check, merged) }));
    }, function (error) {
      if (pending !== operation) { return; }
      local(partial + " " + (error.name === "AbortError" && !error.fallbackFailed ? "Overpass timed out." : refusalHint(error)), true);
    }).finally(function () {
      if (pending !== operation) { return; }
      pending = null;
      runButton.disabled = false;
      if (check.kind === "points") { onlineButton.hidden = false; }
    });
  }

  function finish(result) {
    answer = result;
    result.entries.sort(function (a, b) { return a.distance - b.distance; });
    var origin = result.from === "embedded" ? "embedded data" : answeredByText(result.endpoint, result.usedFallback);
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
  function directionText(entry) { return G.formatDistance(entry.distance) + " " + G.forecast.compassName(entry.bearing); }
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
    return entry.centreOutside ? text + " (centre outside; edge may be closer)" : text;
  }

  function render() {
    resultLayer.clearLayers();
    nearestBox.textContent = "";
    resultsBox.textContent = "";
    var check = answer.check;
    var byCategory = {};
    answer.entries.forEach(function (entry) { (byCategory[entry.category] = byCategory[entry.category] || []).push(entry); });
    // Nearest hit and count per category, in catalogue order.
    answer.categories.forEach(function (category) {
      var style = styleOf(category);
      var hits = byCategory[category] || [];
      var line = element("div", null, "surroundings-nearest-line");
      line.appendChild(element("span", style.emoji, "place-emoji"));
      line.appendChild(element("span", hits.length
        ? "nearest " + style.label + ": " + whereText(check, hits[0]) + (hits[0].name ? " (" + hits[0].name + ")" : "") + " · " + hits.length + " in total"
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
      var distance = G.formatDistance(entry.distance) + (entry.centreOutside ? " (centre)" : "");
      return { cells: [style.emoji, style.label, entry.name || "(unnamed)", distance,
        check.kind === "circle" ? G.forecast.compassName(entry.bearing) : passedText(entry), entry.origin], entry: entry };
    });
    resultsBox.appendChild(G.table(headers, shown, function (row) { centreOn(row.entry); }));
    if (rows.length > LISTED_ROWS) { resultsBox.appendChild(element("p", "… " + (rows.length - LISTED_ROWS) + " more in the export.", "note")); }
    // The checked area, list, map and exports all use the same set of OSM ids.
    answer.entries.forEach(function (entry) {
      G.placeMarker(L.extend({}, entry, { far_centre: entry.distance > 3 * check.radius }),
        entry.category, entry.origin === "live").addTo(resultLayer);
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
    map.fitBounds([[entry.lat, entry.lon], [entry.lat, entry.lon]], {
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
    if (currentCheck && currentCheck.kind === "points" && !pending) { run(currentCheck, true); }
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
      answered_from: answer.from === "live" ? "live Overpass" : succeeded ? "embedded data (overpass_<stamp>.json)" : "no saved coverage",
      endpoint: answer.from === "live" ? answer.endpoint : answer.failed ? "live check failed" : "none (no request)",
      recorded: "not recorded"
    };
  }
  function referencePoint(entry) {
    var p = entry.passed || answer.check.record;
    return {
      nearest_record: p ? p.n : null,
      nearest_lat: p ? p.lat : null, nearest_lon: p ? p.lon : null,
      passed_local: p && p.local ? G.localIso(p.local, p.off) : null
    };
  }
  byId("surroundings-export-csv").addEventListener("click", function () {
    if (!answer) { return; }
    var metadata = checkMetadata();
    var metadataKeys = Object.keys(metadata);
    var header = metadataKeys.concat(["category", "category_label", "name", "osm_type", "osm_id", "latitude", "longitude", "distance_m", "bearing_deg", "direction",
      "centre_outside", "passed_local", "origin", "nearest_record", "nearest_lat", "nearest_lon"]);
    var entries = answer.entries.length ? answer.entries : [null];
    var rows = entries.map(function (entry) {
      var cells = metadataKeys.map(function (key) { return metadata[key]; });
      var p = referencePoint(entry || {});
      cells = cells.concat([
        entry && entry.category, entry && styleOf(entry.category).label, entry ? entry.name : answer.partial ? "(no confirmed matches)" : "(no results)",
        entry && entry.osm_type, entry && entry.osm_id, entry && entry.lat, entry && entry.lon,
        entry && Math.round(entry.distance), entry && entry.bearing !== undefined ? Math.round(entry.bearing) : "",
        entry && entry.bearing !== undefined ? G.forecast.compassName(entry.bearing) : "",
        entry ? (entry.centreOutside ? "yes" : "no") : "", p.passed_local, entry && entry.origin,
        p.nearest_record, p.nearest_lat, p.nearest_lon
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
      return { type: "Feature", geometry: { type: "Point", coordinates: [entry.lon, entry.lat] },
        properties: L.extend(referencePoint(entry), { category: entry.category, category_label: styleOf(entry.category).label, name: entry.name, osm_type: entry.osm_type, osm_id: entry.osm_id,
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
