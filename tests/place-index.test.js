// Compare the map's point lookup with an exhaustive great-circle search.
"use strict";
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const script = readFileSync(path.join(__dirname, "../geosnap/mapping/template/map_analysis.js"), "utf8");
const G = {};
for (const [start, end] of [["G.haversineMetres =", "G.bearingDegrees ="], ["G.indexPlacePoints =", "// A place badge:"]]) {
  vm.runInNewContext(script.slice(script.indexOf(start), script.indexOf(end)), { G });
}

test("the nearest report is an original object, never a point interpolated along a route", () => {
  assert.equal(G.indexPlacePoints([])(51, 8), null);
  const first = { lat: 0, lon: 1, n: 1 }, second = { lat: 0, lon: -1, n: 1 };
  const lookup = G.indexPlacePoints(Object.freeze([first, second]));
  assert.equal(lookup(0, 0).point, first);
  assert.equal(lookup(0, -0.5).point, second);
  assert.ok(Math.abs(lookup(0, 0).distance - G.haversineMetres(0, 0, 0, 1)) < 1e-6);
});

test("date line, poles, duplicate reports and ties across branches", () => {
  const points = Array.from({ length: 60 }, (_, i) => ({ lat: 0, lon: i % 2 ? 179 - i : -179 + i }));
  points[1].lon = 179;
  const lookup = G.indexPlacePoints(points);
  assert.equal(lookup(0, 180).point, points[0]);
  assert.equal(lookup(0, -180).point, points[0]);
  assert.equal(lookup(0, 179.1).point, points[1]);
  assert.equal(lookup(90, 77).point, points[0]);
  assert.equal(lookup(-90, -90).point, points[0]);
  const repeated = Array.from({ length: 50000 }, (_, i) => ({ lat: 90, lon: i % 360 - 180 }));
  const nearest = G.indexPlacePoints(repeated)(90, 150);
  assert.equal(nearest.point, repeated[0]);
  assert.equal(nearest.distance, 0);
  assert.equal(G.indexPlacePoints([{ lat: -12, lon: 180 }])(-12, -180).distance, 0);
  const opposite = [{ lat: 0, lon: 180 }, { lat: 0, lon: 179.999999 }];
  assert.equal(G.indexPlacePoints(opposite)(0, 0).point, opposite[1]);
});

test("local and global searches agree with a linear scan", () => {
  let seed = 78;
  const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  for (const sample of [
    () => ({ lat: random() * 180 - 90, lon: random() * 360 - 180 }),
    () => ({ lat: 51.5 + random() / 100, lon: 8 + random() / 100 })
  ]) {
    const points = Array.from({ length: 500 }, sample);
    const lookup = G.indexPlacePoints(points);
    for (let i = 0; i < 80; i++) {
      const { lat, lon } = sample();
      const actual = lookup(lat, lon);
      let expected, distance = Infinity;
      for (const point of points) {
        const d = G.haversineMetres(lat, lon, point.lat, point.lon);
        if (d < distance) { expected = point; distance = d; }
      }
      assert.equal(actual.point, expected);
      assert.ok(Math.abs(actual.distance - distance) < 1e-6);
    }
  }
});
