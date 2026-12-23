// Run with node --test tests/map.test.js. Use the actual offline map scripts,
// substituting only the browser controls and Leaflet objects needed by a test.
"use strict";
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function section(name, start, end, context) {
  const script = readFileSync(path.join(__dirname, "../geosnap/mapping/template/map_" + name + ".js"), "utf8");
  const from = script.indexOf(start);
  const to = script.indexOf(end, from + start.length);
  assert.ok(from !== -1 && to > from, "missing " + name + " section " + start);
  vm.runInContext(script.slice(from, to), context, { filename: name + ".js" });
}

function setup(payload) {
  const controls = {};
  const byId = id => controls[id] ||= { addEventListener(event, callback) { this[event] = callback; } };
  const ctx = vm.createContext({ map: {}, window: {}, payload, document: { getElementById: byId }, byId, Blob });
  section("core", "var FRACTION_OF_A_SECOND", "// ---- capabilities", ctx);
  ctx.G = ctx.window.GEOSNAP;
  return ctx;
}

const at = micros => "2026-09-10T09:30:00." + micros + "+00:00";

test("points, speed and exported timeline times retain microseconds", () => {
  const points = [{ n: 1, s: 1, utc: at("100001") }, { n: 1, s: 2, utc: at("100000") }];
  const ctx = setup({ points, zone_transitions: [[0, 120, "CEST"]] });
  const [first, last] = ctx.G.allPoints;
  assert.equal(first.s, 2);
  section("speed", "function elapsedBetween", "function stepFigures", ctx);
  const duration = ctx.elapsedBetween(first, last);
  assert.equal(duration, 1e-6);
  assert.equal(ctx.speedBounds(50, duration, 1, 1e-6).high, null);
  section("timeline", "function utcIso", "function movementSpans", ctx);
  assert.equal(ctx.utcIso(last.utcSeconds), last.utc);
  assert.equal(ctx.localIso(last.utcSeconds), "2026-09-10T11:30:00.100001+02:00");
  assert.equal(ctx.utcIso(ctx.G.utcSeconds("2099-12-31T23:59:59.999999Z")), "2099-12-31T23:59:59.999999+00:00");
});

test("timeline and presence matrix distinguish a one-microsecond gap from a shared endpoint", () => {
  const visit = (source_id, start, end) => ({ source_id, arrive_utc: at(start), leave_utc: at(end) });
  for (const [start, count] of [["123457", 0], ["123456", 1]]) {
    const visits = [visit(1, start, "123900"), visit(2, "000000", "123456")];
    const ctx = setup({ points: [] });
    ctx.analysis = { shared_places: [{ visits }] };
    section("timeline", "var utcSeconds = G.utcSeconds", "// ---- case places", ctx);
    section("matrix", "var utcMicroseconds = G.utcMicroseconds", "function groupStaysIntoPlaces", ctx);
    const intervals = visits.map(v => ({
      source: v.source_id, start: ctx.G.utcMicroseconds(v.arrive_utc), end: ctx.G.utcMicroseconds(v.leave_utc)
    }));
    assert.equal(ctx.overlaps.length, count);
    assert.equal(ctx.overlapBetweenSources(intervals), count === 1);
    if (count) {
      assert.equal(ctx.overlaps[0].a.source_id, 1);
      assert.equal(ctx.overlaps[0].b.source_id, 2);
    }
  }
});

test("last-position labels avoid the layer control, adjacent dots and other labels", () => {
  const ctx = vm.createContext({});
  section("analysis", "function lastLabelOffset", "var lastLabelFrame", ctx);
  const size = { x: 800, y: 220 };
  const at = { x: 635, y: 90 };
  const layers = { left: 676, top: 10, right: 790, bottom: 50 };
  const above = ctx.lastLabelOffset(at, 150, 32, size, [], []);
  assert.equal(above[1], -48);
  const below = ctx.lastLabelOffset(at, 150, 32, size, [layers], []);
  assert.equal(below[1], 16);
  const inward = ctx.lastLabelOffset(at, 150, 32, size, [layers], [{ x: 645, y: 115 }]);
  assert.equal(inward[0], -166);
  const previous = { left: 465, top: 70, right: 620, bottom: 110 };
  assert.equal(ctx.lastLabelOffset(at, 150, 32, size, [previous], [])[1], -48);
});

test("one KML placemark can contain multiple different segments", () => {
  const segments = [{ from_line: 7, to_line: 7, distance_m: 5 }, { from_line: 7, to_line: 7, distance_m: 400 }];
  const ctx = setup({ points: [], sources: [{ id: 1 }], analysis: { per_source: { "1": { segments } } } });
  section("analysis", "G.segmentBetween =", "var textTooltip", ctx);
  const point = seq => ({ n: 7, s: 1, seq });
  assert.equal(ctx.G.segmentBetween(point(1), point(2)), segments[0]);
  assert.equal(ctx.G.segmentBetween(point(2), point(3)), segments[1]);
  assert.equal(ctx.G.segmentBetween(point(1), point(3)), null);
  assert.equal(ctx.G.segmentBetween(point(null), point(1)), null);
  assert.equal(ctx.G.segmentBetween(point(1), { ...point(2), s: 2 }), null);
});

test("undated accuracies determine the slider range and unreported values remain visible", () => {
  const undated_points = [{ s: 1, acc: 45.2 }, { s: 1, acc: 10 }, { s: 1, acc: 0, acc_known: false }];
  const ctx = setup({ points: [], sources: [{ id: 1 }], undated_points });
  ctx.G.render = () => {};
  section("tools", "var maxRadius =", "function recordName", ctx);
  section("core", "GEOSNAP.filteredUndatedPoints =", "function convexHull", ctx);
  const slider = ctx.byId("accuracy-filter");
  assert.equal(slider.max, "46");
  slider.value = "10";
  slider.input();
  assert.deepEqual(Array.from(ctx.G.filteredUndatedPoints()), undated_points.slice(1));
  slider.value = slider.max;
  slider.input();
  assert.equal(ctx.G.filteredUndatedPoints().length, 3);
});

test("mixed GPX 1.1 export places waypoints before tracks", async () => {
  const ctx = setup({ points: [], sources: [{ id: 1, label: "A & B" }], project: "Test", provenance: { application: "GEOSnap" } });
  ctx.G.lastVisibleBySource[1] = [{ s: 1, n: 2, lat: 51, lon: -1.25e-7, utc: at("000123"), acc_known: false }];
  ctx.G.lastVisibleUndated = [{ s: 1, n: 1, lat: 52, lon: 9, lbl: "A < B", acc_known: false }];
  ctx.G.filterDescription = () => "shown";
  ctx.G.downloadBlob = (name, blob) => { ctx.result = blob; };
  ctx.derivedName = () => "test.gpx";
  section("tools", "function recordName", "// ---- neighbours", ctx);
  section("tools", "function xmlEscape", 'byId("export-png")', ctx);
  ctx.byId("export-gpx").click();
  const gpx = await ctx.result.text();
  assert.match(gpx, /<wpt .*A &lt; B.*<\/wpt>\s*<trk>/);
  assert.match(gpx, /lon="-0\.000000125"/);
  assert.match(gpx, /<time>2026-09-10T09:30:00\.000123Z<\/time>/);
});

test("a hidden Points layer catches up once with the latest filtered positions", () => {
  const utc = at("100000");
  const ctx = setup({
    points: [{ s: 1, n: 1, lat: 51, lon: 8, radius: 5, utc }, { s: 1, n: 2, lat: 52, lon: 9, radius: 90, utc }],
    sources: [{ id: 1 }], undated_points: [{ s: 1, n: 3, lat: 53, lon: 7, acc: 3 }]
  });
  const markers = [];
  const layer = { clearLayers() { markers.length = 0; } };
  ctx.pointLayer = ctx.circleLayer = ctx.routeLayer = ctx.hullLayer = layer;
  ctx.map.on = (event, fn) => { ctx.map[event] = fn; };
  ctx.map.hasLayer = () => false;
  ctx.L = { circleMarker(position) {
    markers.push(Array.from(position));
    return { bindRowsTooltip() { return this; }, addTo() { return this; }, on() {} };
  } };
  section("core", "GEOSNAP.onRender =", "GEOSNAP.dateTimeControl =", ctx);
  section("core", "GEOSNAP.pointColour =", "GEOSNAP.rowsElement =", ctx);
  section("core", "GEOSNAP.filteredUndatedPoints =", "// One shared popup", ctx);
  ctx.G.filters.toSeconds = Infinity;
  ctx.G.render();
  assert.equal(ctx.G.lastVisiblePositions.length, 3);
  ctx.G.filters.maxAccuracy = 10;
  ctx.G.render();
  assert.equal(ctx.G.lastVisiblePositions.length, 2);
  assert.equal(markers.length, 0);
  ctx.map.overlayadd({ layer });
  ctx.map.overlayadd({ layer });
  assert.deepEqual(markers, [[51, 8], [53, 7]]);
});

test("map result tables use a single Tab stop and only activate rows on request", () => {
  let focused;
  function element(tag, text, className) {
    return {
      className, rows: [],
      appendChild(child) { child.rowIndex = this.rows.push(child) - 1; },
      addEventListener(event, fn) { this[event] = fn; },
      focus() { focused = this; }
    };
  }
  const ctx = vm.createContext({ G: {}, element });
  section("tools", "function table(headers", "function addressText", ctx);
  const selected = [];
  const rows = ["a", "b", "c"].map(name => ({ cells: [name] }));
  const table = ctx.G.table(["Name"], rows, row => selected.push(row.cells[0]));
  const [, first, second, last] = table.rows;
  const tabs = () => table.rows.slice(1).map(row => row.tabIndex);
  focused = first;
  const key = (key, repeat = false) => table.keydown({ key, repeat, target: focused, preventDefault() {} });
  assert.deepEqual(tabs(), [0, -1, -1]);
  key("ArrowDown");
  assert.equal(focused, second);
  assert.deepEqual(tabs(), [-1, 0, -1]);
  key("End");
  assert.equal(focused, last);
  assert.deepEqual(selected, []);
  key("Enter");
  key("Enter", true);
  key("Home");
  key("ArrowUp");
  key(" ");
  table.click({ target: { closest: () => second } });
  assert.deepEqual(selected, ["c", "a", "b"]);
  assert.deepEqual(tabs(), [-1, 0, -1]);
  assert.equal(ctx.G.table(["Name"], rows).rows[1].tabIndex, undefined);
});
