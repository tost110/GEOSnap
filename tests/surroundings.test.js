// Run both Places scripts together. Fetch never reaches the network, and a
// response can arrive even after abort, to exercise the stale-result guards.
"use strict";
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function element(tag, text = "") {
  const handlers = {};
  return {
    children: [], style: {}, dataset: {}, classList: { add() {} }, setAttribute() {},
    get value() { return this.selected ?? this.children[0]?.value ?? ""; },
    set value(value) { this.selected = String(value); },
    get textContent() { return (text || "") + this.children.map(node => node.textContent).join(""); },
    set textContent(value) { text = value; this.children = []; this.selected = undefined; },
    appendChild(child) { this.children.push(child); return child; },
    addEventListener(type, fn) { handlers[type] = fn; },
    removeEventListener(type, fn) { if (handlers[type] === fn) { delete handlers[type]; } },
    dispatchEvent(event) { handlers[event.type](event); },
    click() { this.dispatchEvent(new Event("click")); },
    change(value) { this.value = value; this.dispatchEvent(new Event("change")); }
  };
}

function report(s, n, lat, dated = true) {
  const local = "2026-03-01T10:0" + n + ":00";
  return { s, n, lat, lon: 8, acc_known: false, ...(dated ? { local, off: 0, utc: local + "Z" } : {}) };
}
const place = (osm_id, lat) => ({ osm_id, osm_type: "node", name: "ATM " + osm_id, lat, lon: 8 });
const live = (id, lat) => ({ type: "node", id, lat, lon: 8, tags: { amenity: "atm", name: "ATM " + id } });
const flush = () => new Promise(resolve => setImmediate(resolve));

function setup({ enabled = true, anchors = [], places = [], shops = false } = {}) {
  const nodes = {}, layers = new Set(), requests = [], downloads = [];
  const byId = id => nodes[id] ||= element(id);
  const control = id => byId("surroundings-" + id);
  const document = Object.assign(element("document"), { getElementById: byId });
  const map = {
    hasLayer: layer => layers.has(layer), removeLayer: layer => layers.delete(layer), on() {},
    closePopup() {}, dragging: { moved: () => false }, getContainer: () => byId("map"),
    mouseEventToContainerPoint: event => event.y,
    latLngToContainerPoint: ([lat]) => ({ distanceTo: y => Math.abs(lat - y) * 10000 })
  };
  const group = () => ({ markers: [], clearLayers() { this.markers = []; }, addTo() { layers.add(this); return this; } });
  const marker = p => ({ addTo(layer) { layer.markers.push(p); } });
  const L = { extend: Object.assign, layerGroup: group, circle: marker, circleMarker: marker, polyline: marker, polygon: marker };
  const payload = {
    sources: [{ id: 1, icon: "A", label: "West" }, { id: 2, icon: "B", label: "East" }],
    points: [report(1, 1, 51), report(1, 2, 51.01), report(2, 1, 52)],
    undated_points: [report(1, 3, 51.02, false), report(2, 2, 52.01, false)],
    places: { bank_atm: places },
    online: {
      enabled, overpass_endpoint: "https://example.invalid/", overpass_succeeded: true,
      overpass_radius_m: 250, overpass_categories: ["bank_atm"], overpass_anchors: anchors,
      place_catalogue: [{ key: "bank_atm", label: "ATM", group: "Bank", max_radius_m: 2000,
        rules: [["amenity", ["atm"]]], selectors: ['["amenity"="atm"]'] }]
    }
  };
  if (shops) {
    payload.online.place_catalogue.push(
      { key: "supermarket", group: "Shops", label: "Supermarket", max_radius_m: 2000, footprint: true,
        rules: [["shop", ["supermarket", "convenience"]]], selectors: ['["shop"="supermarket"]'],
        hints: [["building", ["supermarket"]]], label_pattern: "^aldi( nord)?$" },
      { key: "fuel_station", group: "Travel", label: "Fuel station", max_radius_m: 5000, footprint: true,
        rules: [["amenity", ["fuel"]]], selectors: ['["amenity"="fuel"]'],
        hints: [["building", ["fuel_station"]]], label_pattern: "^aral$" }
    );
    payload.online.overpass_categories.push("supermarket", "fuel_station");
  }
  const ctx = vm.createContext({
    map, payload, L, window: {}, document, Event, Blob, URL, AbortController, location: { protocol: "http:" },
    setTimeout: () => 1, clearTimeout() {},
    fetch(url, { signal, body }) {
      return new Promise((resolve, reject) => requests.push({
        signal, query: new URLSearchParams(body).get("data"), reject,
        reply(elements) { resolve({ ok: true, headers: { get() {} }, json: () => ({ elements }) }); }
      }));
    }
  });
  function run(name, start, end) {
    const file = "map_" + name + ".js";
    let script = readFileSync(path.join(__dirname, "../geosnap/mapping/template", file), "utf8");
    if (start) {
      const first = script.indexOf(start), last = script.indexOf(end, first);
      assert.ok(first >= 0 && last > first, "missing " + start);
      script = script.slice(first, last);
    }
    vm.runInContext(script, ctx, { filename: file });
  }
  run("core", "var FRACTION_OF_A_SECOND", "// ---- capabilities");
  run("core", "var DEFAULT_CHECK_RADIUS", "var analysisParameters");
  const G = ctx.G = ctx.window.GEOSNAP;
  run("analysis", "var CLASS_COLOURS", "G.segmentBetween =");
  run("analysis", "G.indexPlacePoints =", "window.GEOSNAP.placeMarker =");
  run("tools", "function csvCell", 'byId("export-csv")');
  Object.assign(G, {
    element, placeMarker: marker, formatDistance: String, forecast: { compassName: String },
    capabilities: { refresh() {} }, addLegendEntry() {}, bringWindowToFront() {}, setWindowCollapsed() {},
    table(headers, rows) { return { rows }; }, onRender(fn) { G.render = fn; },
    derivedName: String, filterDescription: () => "", downloadBlob(name, blob) { downloads.push(blob); }
  });
  G.placeCounts.bank_atm = places.length;
  G.placeLayers.bank_atm = group();
  places.forEach(p => marker(p).addTo(G.placeLayers.bank_atm));
  G.lastVisible = G.allPoints;
  G.pointLayerShown = () => true;
  G.lastVisibleBySource = G.groupBySource(G.allPoints);
  G.lastVisibleUndated = payload.undated_points;
  run("places");
  run("place_geometry");
  run("online");
  G.render();
  return {
    G, control, byId, requests, downloads,
    check(point) { G.checkSurroundings(G.recordTarget(point)); },
    rows: () => Array.from(control("results").children[0]?.rows || [], row => row.entry),
    markers: () => [...layers].flatMap(layer => layer.markers).filter(p => p.osm_id).map(p => p.osm_id)
  };
}

test("all shown points stay local, include undated reports and exclude the space between fixes", () => {
  const t = setup({ places: [place(1, 51.0003), place(2, 51.005), place(3, 51.02), place(4, 52), place(5, 52.01)] });
  t.control("points").click();
  assert.deepEqual(t.markers(), [3, 1]);
  assert.deepEqual(t.rows().map(e => e.passed.n), [3, 1]);
  assert.match(t.control("target").textContent, /West/);
  t.control("route-source").change(2);
  assert.deepEqual(t.markers(), [4, 5]);
  assert.deepEqual(t.rows().map(e => e.passed.s), [2, 2]);
  assert.match(t.control("target").textContent, /East/);
  assert.equal(t.requests.length, 0);
});

test("picking through overlapping layers uses the selected source and exact undated record", () => {
  const t = setup({ enabled: false, places: [place(1, 52.01), place(2, 51)] });
  t.G.lastVisible.unshift(report(1, 4, 52.01));
  t.control("route-source").change(2);
  t.control("pick").click();
  t.byId("map").dispatchEvent({ type: "click", y: 52.0101, target: { closest: () => true }, stopPropagation() {} });
  assert.equal(t.control("route-source").value, "2");
  assert.equal(t.control("index").value, "2");
  assert.match(t.control("target").textContent, /without timestamp/);
  assert.deepEqual(t.markers(), [1]);
  t.control("index").value = "1";
  t.control("index").dispatchEvent(new Event("input"));
  assert.deepEqual(t.markers(), []);
  t.control("export-csv").click();
  assert.equal(t.downloads.length, 0);
});

test("filtering even a same-length window clears obsolete nearest records, markers and exports", () => {
  const t = setup({ places: [place(1, 51), place(2, 52)] });
  t.control("points").click();
  assert.deepEqual(t.markers(), [1]);
  t.G.lastVisibleBySource[1][0] = report(1, 1, 51.03);
  t.G.render();
  assert.deepEqual(t.rows(), []);
  assert.deepEqual(t.markers(), []);
  t.control("export-geojson").click();
  assert.equal(t.downloads.length, 0);
});

test("a single record and all shown points use the same distance rule for OSM ways", () => {
  const t = setup({ enabled: false, places: [{ ...place(1, 51.003), osm_type: "way" }] });
  t.control("points").click();
  assert.deepEqual(t.rows(), []);
  t.control("single").click();
  assert.deepEqual(t.rows(), []);
});

test("only explicit online search sends the selected source's points and filters merged circles", async () => {
  const t = setup();
  // Two overlapping circles can share a request. Its wider radius must not
  // include a place south of both original circles (50.9975).
  t.G.lastVisibleBySource[1].push(report(1, 4, 51.001));
  t.control("points").click();
  assert.equal(t.requests.length, 0);
  assert.equal(t.control("live").hidden, false);
  t.control("live").click();
  const [request] = t.requests;
  assert.match(request.query, /51\.0200000/);
  assert.doesNotMatch(request.query, /52\.0/);
  assert.equal(request.query.match(/around:/g).length, 3);
  request.reply([live(1, 51.0003), live(2, 51.005), live(3, 51.02), live(4, 52), live(5, 50.9975)]);
  await flush();
  assert.deepEqual(t.markers(), [3, 1]);
});

test("GeoJSON and CSV identify the selected source and nearest undated record", async () => {
  const t = setup({ places: [place(1, 51), place(2, 52.01)] });
  t.control("route-source").change(2);
  t.control("points").click();
  t.control("export-geojson").click();
  t.control("export-csv").click();
  const { features, properties } = JSON.parse(await t.downloads[0].text());
  const metadata = properties.surroundings;
  assert.equal(metadata.source_id, 2);
  assert.equal(metadata.source_name, "East");
  assert.equal(metadata.point_count, 2);
  assert.ok(metadata.partial);
  assert.deepEqual(features[1].geometry, { type: "MultiPoint", coordinates: [[8, 52], [8, 52.01]] });
  assert.equal(features[0].properties.nearest_record, 2);
  assert.equal(features[0].properties.passed_local, null);
  const [header, row] = (await t.downloads[1].text()).trim().split("\r\n").map(line => line.split(","));
  assert.equal(row.length, header.length);
  assert.equal(row[header.indexOf("source_name")], "East");
  assert.equal(row[header.indexOf("nearest_lat")], "52.01");
  assert.equal(row[header.indexOf("passed_local")], "");
});

test("online checks omit covered positions and keep their embedded results", async () => {
  const t = setup({ anchors: [{ lat: 51, lon: 8 }], places: [place(1, 51)] });
  t.control("points").click();
  assert.match(t.control("live").textContent, /2 areas/);
  t.control("live").click();
  assert.doesNotMatch(t.requests[0].query, /51\.0000000/);
  t.requests[0].reply([live(2, 51.01)]);
  await flush();
  assert.deepEqual(t.markers(), [1, 2]);
});

test("eleven areas are split after an explicit click, with at most ten sent together", async () => {
  const t = setup({ places: [place(1, 51.10)] });
  t.G.lastVisibleBySource[1] = Array.from({ length: 10 }, (_, i) => report(1, i, 51.01 + i * 0.01));
  t.G.lastVisibleUndated = [];
  t.G.render();
  t.control("points").click();
  assert.match(t.control("live").textContent, /10 areas/);
  t.G.lastVisibleBySource[1].push(report(1, 11, 51.11));
  t.G.render();
  t.control("points").click();
  assert.equal(t.control("live").hidden, false);
  assert.match(t.control("live").textContent, /11 areas, 2 requests/);
  assert.deepEqual(t.markers(), [1]);
  assert.equal(t.requests.length, 0);
  t.control("live").click();
  assert.equal(t.requests.length, 1);
  assert.equal(t.requests[0].query.match(/around:/g).length, 10);
  t.requests[0].reply([live(2, 51.01)]);
  await flush();
  assert.equal(t.requests[1].query.match(/around:/g).length, 1);
  t.requests[1].reply([live(3, 51.11)]);
  await flush();
  assert.deepEqual(t.markers().sort(), [1, 2, 3]);
});

test("merging online areas does not disable a category at its exact radius limit", async () => {
  const t = setup();
  t.control("radius").value = "2000";
  t.control("points").click();
  t.control("live").click();
  assert.equal(t.requests[0].query.match(/around:2000,/g).length, 3);
  t.requests[0].reply([]);
  await flush();
  assert.match(t.control("status").textContent, /0 places/);
});

test("a retained record follows its new index when earlier records are filtered out", () => {
  const t = setup({ enabled: false, places: [place(1, 51.01)] });
  t.check(t.G.lastVisibleBySource[1][1]);
  assert.equal(t.control("index").value, "2");
  t.G.lastVisibleBySource[1].shift();
  t.G.render();
  assert.equal(t.control("index").value, "1");
  assert.deepEqual(t.markers(), [1]);
});

test("the separate route option includes the corridor but excludes undated points", () => {
  const t = setup({ enabled: false, places: [place(1, 51.005), place(2, 51.02)] });
  t.G.routeLayerShown = () => true;
  t.control("route").click();
  assert.deepEqual(t.markers(), [1]);
  assert.match(t.control("target").textContent, /West/);
});

test("successful empty coverage and an explicit empty category selection stay offline", () => {
  const t = setup({ anchors: [{ lat: 51, lon: 8 }] });
  t.control("single").click();
  assert.match(t.control("status").textContent, /0 places/);
  assert.doesNotMatch(t.control("status").textContent, /partial/i);
  t.byId("places-none").click();
  t.check(t.G.lastVisibleUndated[1]);
  assert.match(t.control("status").textContent, /categories/);
  assert.equal(t.requests.length, 0);
});

test("a later click wins even if the earlier response arrives last", async () => {
  const t = setup();
  t.check(t.G.lastVisibleBySource[1][0]);
  t.check(t.G.lastVisibleUndated[1]);
  assert.equal(t.requests[0].signal.aborted, true);
  assert.equal(t.control("route-source").value, "2");
  assert.equal(t.control("index").value, "2");
  t.requests[1].reply([live(2, 52.01)]);
  await flush();
  t.requests[0].reply([live(1, 51)]);
  await flush();
  assert.deepEqual(t.markers(), [2]);
  assert.match(t.control("target").textContent, /East/);
});

test("hiding the checked source or clearing cancels pending results and exports", async () => {
  for (const cancel of [t => t.G.setSourcesVisible([1], false), t => t.control("clear").click()]) {
    const t = setup();
    t.control("single").click();
    cancel(t);
    assert.equal(t.requests[0].signal.aborted, true);
    t.requests[0].reply([live(1, 51)]);
    await flush();
    assert.deepEqual(t.markers(), []);
    assert.deepEqual(t.rows(), []);
    t.control("export-geojson").click();
    assert.equal(t.downloads.length, 0);
  }
});

test("an uncovered or failed check keeps nearby embedded places and flags partial coverage", async () => {
  for (const enabled of [false, true]) {
    const t = setup({ enabled, anchors: [{ lat: 51.0001, lon: 8 }], places: [place(1, 51.0002), place(2, 52)] });
    t.control("single").click();
    assert.equal(t.requests.length, Number(enabled));
    if (enabled) { t.requests[0].reject(new Error("offline")); await flush(); }
    assert.deepEqual(t.markers(), [1]);
    assert.match(t.control("status").textContent, /partial/i);
  }
});

test("malformed elements and duplicate OSM ids cannot corrupt valid results", async () => {
  const t = setup({ places: [place(1, 51)] });
  t.control("single").click();
  t.requests[0].reply([null, live(1, 51), live(2, 51.0001), live(2, 51.0001), live(3, null),
    live(4, 91), live(5, 52), { ...live(6, 51), lon: 181 }]);
  await flush();
  assert.deepEqual(t.markers(), [1, 2]);
  assert.deepEqual(t.rows().map(e => e.origin), ["embedded + live", "live"]);
  assert.match(t.control("status").textContent, /malformed/i);
});

test("radius edits invalidate exports and Clear restores the full category layer", () => {
  const t = setup({ enabled: false, places: [place(1, 51), place(2, 52)] });
  t.control("single").click();
  t.control("export-csv").click();
  assert.equal(t.downloads.length, 1);
  t.control("radius").change(500);
  assert.deepEqual(t.markers(), []);
  t.control("export-csv").click();
  assert.equal(t.downloads.length, 1);
  t.control("run").click();
  t.control("clear").click();
  assert.deepEqual(t.markers(), [1, 2]);
  t.control("export-geojson").click();
  assert.equal(t.downloads.length, 1);
});

function rectangle(south, west, north, east) {
  return [[south, west], [north, west], [north, east], [south, east], [south, west]]
    .map(([lat, lon]) => ({ lat, lon }));
}
const market = { id: 101, type: "way", tags: { shop: "supermarket", brand: "ALDI Nord" },
  geometry: rectangle(50.9999, 7.9999, 51.0013, 8.0001) };
const fuel = { id: 102, type: "way", tags: { amenity: "fuel", operator: "Aral" },
  geometry: rectangle(51.0002, 7.9999, 51.0012, 8.0001) };

test("market contains record and forecourt edge is 22 m away in all three modes", async () => {
  for (const mode of ["map", "single", "points"]) {
    const t = setup({ shops: true });
    t.G.lastVisibleBySource[1][0].local = "2026-03-01T10:00:00";
    Object.assign(t.G.lastVisibleBySource[1][0], { acc_known: true, radius: 25, asc: 1 });
    t.control("radius").value = "50";
    if (mode === "map") { t.G.checkSurroundings({ label: "Map point", lat: 51, lon: 8, radius: 50 }); }
    else { t.control(mode).click(); }
    if (mode === "points") { t.control("live").click(); }
    assert.match(t.requests[0].query, /is_in\(51\.0000000,8\.0000000\)/);
    assert.match(t.requests[0].query, /out geom/);
    t.requests[0].reply([market, fuel, { ...fuel, id: 103, geometry: rectangle(51.003, 8, 51.004, 8.001) }]);
    await flush();
    assert.deepEqual(t.markers(), [101, 102]);
    const [shop, station] = t.rows();
    assert.equal(shop.name, "ALDI Nord");
    assert.equal(shop.match, "inside area");
    assert.equal(shop.distance, 0);
    assert.ok(shop.centreOutside);
    assert.equal(station.name, "Aral");
    assert.equal(station.match, "edge");
    assert.equal(Math.round(station.distance), 22);
    assert.equal(station.withinAccuracy, mode !== "map");
    t.control("export-geojson").click();
    const exported = JSON.parse(await t.downloads[0].text()).features;
    assert.equal(exported[0].geometry.type, "Polygon");
    assert.deepEqual(exported[0].geometry.coordinates[0][0], [7.9999, 50.9999]);
    assert.equal(exported[1].properties.distance_m, 22);
    assert.equal(exported[0].properties.match, "inside area");
  }
});

test("split multipolygon members join in reverse order and a courtyard stays empty", async () => {
  const t = setup({ shops: true });
  const outer = rectangle(50.997, 7.997, 51.003, 8.003);
  const inner = rectangle(50.999, 7.999, 51.001, 8.001);
  const member = (geometry, role = "outer") => ({ type: "way", role, geometry });
  const site = { type: "relation", id: 1, tags: { type: "multipolygon", amenity: "fuel", name: "Aral" },
    members: [member(outer.slice(0, 3)), member(outer.slice(2).reverse()), member(inner, "inner")] };
  t.control("radius").value = "50";
  t.control("single").click();
  t.requests[0].reply([site]);
  await flush();
  assert.deepEqual(t.markers(), []);
  t.control("radius").change(100);
  t.control("run").click();
  t.requests[1].reply([site]);
  await flush();
  assert.equal(t.rows()[0].match, "edge");
  assert.equal(Math.round(t.rows()[0].distance), 70);
  assert.equal(t.rows()[0].shape.polygons[0].length, 2);
});

test("an explicitly refreshed empty result links one named point to its matching building", async () => {
  const t = setup({ shops: true, anchors: [{ lat: 51, lon: 8 }] });
  t.control("single").click();
  assert.equal(t.requests.length, 0);
  assert.equal(t.control("live").hidden, false);
  assert.match(t.control("live").textContent, /Refresh online/);
  t.control("live").click();
  t.requests[0].reply([{ ...market, tags: { building: "supermarket" } },
    { type: "node", id: 9, lat: 51, lon: 8, tags: { shop: "supermarket", brand: "ALDI Nord" } }]);
  await flush();
  assert.deepEqual(t.markers(), [101]);
  assert.equal(t.rows()[0].name, "ALDI Nord");
  assert.equal(t.rows()[0].linked, "node/9");
  assert.equal(t.rows()[0].hints.length, 0);
});

test("names alone are hints, conflicting tags and inactive sites do not create fuel stations", async () => {
  const t = setup({ shops: true });
  t.control("single").click();
  const near = (id, tags) => ({ id, type: "node", lat: 51, lon: 8, tags });
  t.requests[0].reply([
    near(1, { brand: "Aral" }), near(2, { name: "ALDI", amenity: "parking" }),
    near(3, { brand: "Aral", amenity: "fuel", disused: "yes" }),
    near(4, { name: "ALDI", shop: "convenience; supermarket", amenity: "atm" }),
    { ...fuel, geometry: [null, { lat: 51, lon: 8 }] }
  ]);
  await flush();
  assert.deepEqual(t.markers(), [1, 4]);
  assert.equal(t.rows()[0].hints[0], "fuel_station");
  assert.equal(t.rows()[1].categories.join(","), "bank_atm,supermarket");
  assert.match(t.control("status").textContent, /malformed/);
});

test("large single search still checks the nearest shops and shows each radius limit", async () => {
  const t = setup({ shops: true });
  t.control("radius").value = "6000";
  t.control("single").click();
  assert.match(t.requests[0].query, /shop.*around:2000,/);
  assert.match(t.requests[0].query, /amenity.*fuel.*around:5000,/);
  t.requests[0].reply([market, fuel]);
  await flush();
  assert.deepEqual(t.markers(), [101, 102]);
  assert.match(t.control("status").textContent, /limited to 2000 m/);
  assert.match(t.control("status").textContent, /limited to 5000 m/);
});

test("saved areas are still searchable offline by a secondary category", () => {
  const t = setup({ enabled: false, shops: true, places: [{
    ...place(12, 51.0006), osm_type: "way", name: "ALDI Nord", categories: ["bank_atm", "supermarket"],
    paths: [["outer", market.geometry.map(p => [p.lat, p.lon])]]
  }] });
  t.G.applyPlaceProfile("shops_fuel");
  t.control("radius").value = 50;
  t.control("single").click();
  assert.deepEqual(t.markers(), [12]);
  assert.equal(t.rows()[0].category, "supermarket");
  assert.equal(t.rows()[0].distance, 0);
  assert.equal(t.control("live").hidden, true);
  assert.equal(t.requests.length, 0);
});

test("mixed coverage offers a manual refresh of the whole source", async () => {
  const t = setup({ anchors: [{ lat: 51, lon: 8 }], shops: true });
  t.control("points").click();
  assert.equal(t.requests.length, 0);
  assert.match(t.control("live").textContent, /2 areas/);
  assert.match(t.control("refresh").textContent, /3 areas/);
  t.control("refresh").click();
  assert.match(t.requests[0].query, /is_in\(51\.0000000,8\.0000000\)/);
  t.requests[0].reply([market]);
  await flush();
  assert.deepEqual(t.markers(), [101]);
});
