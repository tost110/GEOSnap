// Run with node --test tests/hover.test.js. Keep Leaflet's real Canvas hit tests,
// event order and throttling. Stub only the DOM, drawing surface and clock.
"use strict";
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

class Element {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.className = this._text = "";
    this.style = {};
    this.attrs = {};
    this.listeners = {};
    this.children = [];
    this.clientTop = this.clientLeft = 0;
    this.clientWidth = this.offsetWidth = 800;
    this.clientHeight = this.offsetHeight = 600;
  }
  appendChild(node) {
    node.parentNode = this;
    this.children.push(node);
    return node;
  }
  get textContent() { return this._text + this.children.map(node => node.textContent).join(""); }
  set textContent(text) { this._text = text; this.children = []; }
  get firstChild() { return this.children[0] || null; }
  hasChildNodes() { return this.children.length > 0; }
  get isConnected() { return !!this.parentNode; }
  getClientRects() { return [this.getBoundingClientRect()]; }
  hasAttribute(key) { return Object.hasOwn(this.attrs, key); }
  closest(selector) {
    if (selector === "[data-tip], [title]" && (this.hasAttribute("data-tip") || this.hasAttribute("title"))) { return this; }
    return this.parentNode?.closest(selector) || null;
  }
  removeChild(node) { this.children.splice(this.children.indexOf(node), 1); }
  contains(node) { return !!node && (node === this || this.contains(node.parentNode)); }
  getAttribute(key) { return this.attrs[key] || null; }
  setAttribute(key, value) { this.attrs[key] = value; }
  removeAttribute(key) { delete this.attrs[key]; }
  getBoundingClientRect() { return { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }; }
  getContext() { return new Proxy({}, { get: () => () => {} }); }
  addEventListener(type, fn, options) {
    (this.listeners[type] ||= []).push({ fn, capture: options === true || !!options?.capture });
  }
  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] || []).filter(entry => entry.fn !== fn);
  }
  emit(type, props = {}) {
    const event = {
      type, target: this, clientX: 0, clientY: 0, buttons: 0,
      stopPropagation() { this.stopped = true; }, ...props
    };
    const path = [];
    for (let node = this; node; node = node.parentNode) { path.push(node); }
    for (const capture of [true, false]) {
      for (const node of capture ? path.slice().reverse() : path) {
        for (const listener of node.listeners[type] || []) {
          if (listener.capture === capture) { listener.fn.call(node, event); }
        }
        if (event.stopped || (!capture && /^(mouseenter|mouseleave|blur|focus)$/.test(type))) { return; }
      }
    }
  }
}

function setup() {
  let now = 0, next = 0;
  const timers = new Map();
  function schedule(fn, delay = 0) {
    timers.set(++next, { fn, at: now + delay });
    return next;
  }
  function tick(ms) {
    const end = now + ms;
    while (timers.size) {
      const [id, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (timer.at > end) { break; }
      now = timer.at;
      timers.delete(id);
      timer.fn();
    }
    now = end;
  }

  const window = new Element("window");
  const document = window.appendChild(new Element("document"));
  document.documentElement = new Element("html");
  document.body = document.appendChild(new Element("body"));
  document.createElement = tag => new Element(tag);
  document.querySelectorAll = () => [];
  const frame = document.body.appendChild(new Element("div"));
  const toggle = document.body.appendChild(new Element("input"));
  const cursor = new Element("span");
  toggle.checked = true;
  document.getElementById = id => ({ "view-hover": toggle, "cursor-position": cursor })[id];
  const G = {};
  const cancel = id => timers.delete(id);
  const ctx = vm.createContext(Object.assign(window, {
    window, document, Element, devicePixelRatio: 1, innerWidth: 800, innerHeight: 600, GEOSNAP: G, navigator: { userAgent: "Node", platform: "Linux" },
    getComputedStyle: () => ({ position: "relative" }), setTimeout: schedule, clearTimeout: cancel,
    requestAnimationFrame: fn => schedule(fn, 16), cancelAnimationFrame: cancel
  }));
  const read = file => readFileSync(path.join(__dirname, "../geosnap/mapping", file), "utf8");
  vm.runInContext(read("vendor/leaflet.js"), ctx, { filename: "leaflet.js", displayErrors: false });
  const map = ctx.L.map(frame, {
    preferCanvas: true, trackResize: false, zoomControl: false, attributionControl: false
  });
  ctx.map = map.setView([51, 8], 14);
  const core = read("template/map_core.js");
  function run(start, end) {
    const from = core.indexOf(start), to = core.indexOf(end, from);
    assert.ok(from !== -1 && to > from, "missing " + start);
    vm.runInContext(core.slice(from, to), ctx, { filename: "map_core.js" });
  }
  run("GEOSNAP.element =", "// ---- base map:");
  run("// ---- control tooltips:", "// ---- gating:");
  run("// ---- row tooltips:", "// ---- context actions:");
  run("var cursorBox =", 'map.on("moveend zoomend overlayadd');
  function point(name, x, radius = 5) {
    const position = map.containerPointToLatLng([x, 300]);
    return ctx.L.circleMarker(position, { radius, bubblingMouseEvents: false })
      .bindRowsTooltip(() => G.element("div", name, "geosnap-tooltip")).addTo(map);
  }
  const first = point("first", 400);
  const second = point("second", 440);
  point("large", 575, 72);
  tick(32);
  const canvas = map._renderer._container;
  assert.equal(canvas.tagName, "CANVAS");
  function move(x, wait = 0) {
    canvas.emit("mousemove", { clientX: x, clientY: 300 });
    tick(wait);
  }
  return {
    map, frame, document, toggle, first, second, canvas, move, tick, cursor, timers, G, L: ctx.L, tip: ctx.mapTip, run, ctx
  };
}

test("hover waits for a pause, keeps a scrollable card reachable and closes on Escape", () => {
  const { move, tick, canvas, tip, document, map } = setup();
  move(540, 300);
  move(570, 359);
  assert.ok(tip.hidden);
  tick(1);
  assert.equal(tip.textContent, "large");
  canvas.emit("mouseout", { relatedTarget: tip });
  tick(180);
  tip.emit("mouseenter");
  tip.emit("wheel", { deltaY: -90 });
  tick(400);
  assert.equal(map.getZoom(), 14);
  assert.equal(tip.hidden, false);
  document.emit("keydown", { key: "Escape" });
  assert.ok(tip.hidden);
});

test("the initial layout folds only a visible panel covering a record", () => {
  const { ctx, run, first, frame, G, document } = setup();
  run("function clearInitialView", "GEOSNAP.start =");
  frame.getBoundingClientRect = () => ({ left: 30, top: 100 });
  const sources = { getBoundingClientRect: () => ({ left: 70, top: 120, right: 434, bottom: 470, width: 364, height: 350 }) };
  const layers = { getBoundingClientRect: () => ({ left: 600, top: 120, right: 820, bottom: 480, width: 220, height: 360 }) };
  const folded = [];
  document.getElementById = id => id === "sources-window" ? sources : null;
  G.layersControl = { getContainer: () => layers };
  G.setWindowCollapsed = (node, state) => folded.push([node, state]);
  ctx.clearInitialView([]);
  ctx.clearInitialView([first.getLatLng()]);
  sources.hidden = true;
  ctx.clearInitialView([first.getLatLng()]);
  assert.deepEqual(folded, [[sources, true]]);
});

test("the card prefers the outside of the track but gives way to an open panel", () => {
  const { tip, document, move } = setup();
  tip.offsetWidth = 300;
  move(440, 400);
  assert.equal(tip.style.left, "452px");
  move(460, 400);
  document.querySelectorAll = () => [{ getBoundingClientRect: () => ({
    left: 570, right: 800, top: 100, bottom: 500, height: 400, width: 230
  }) }];
  move(440, 400);
  assert.equal(tip.style.left, "128px");
});

test("coordinates and time precede a long original record in both types of card", () => {
  const { ctx, run, G } = setup();
  ctx.payload = {};
  ctx.sourceById = { 1: {} };
  run("// The original record is cut", "GEOSNAP.filteredUndatedPoints =");
  Object.assign(G, {
    sourceLabel: () => "West", recordNounTitle: () => "GPX point", localText: String, rowsElement: rows => rows
  });
  const point = { s: 1, n: 1, lat: 51, lon: 8, acc_known: false, line: "A".repeat(1500), dup: 1 };
  for (const [rows, time] of [[G.tooltipElement({ ...point, local: "09:05", zone: "UTC", utc: "09:05" }), "Local"],
    [G.undatedTooltipElement(point), "Timestamp"]]) {
    const keys = rows.map(row => row[0]);
    const index = keys.indexOf("Original");
    for (const key of ["Latitude", "Longitude", time]) {
      assert.ok(keys.indexOf(key) >= 0 && keys.indexOf(key) < index);
    }
    assert.match(rows[index][1], /1500 characters in total/);
  }
});

test("the last move within Leaflet's 32 ms throttle window decides which record appears", () => {
  const { move, tick, tip } = setup();
  move(400, 8);
  move(440, 360);
  assert.ok(tip.hidden);
  tick(40);
  assert.equal(tip.hidden, false);
  assert.equal(tip.textContent, "second");
  move(441, 8);
  move(460, 310);
  assert.ok(tip.hidden);
});

test("a brief crossing, a removed layer and a zoom cannot leave a stale card", () => {
  const { move, tick, tip, first, second, map } = setup();
  move(400, 8);
  move(415, 400);
  assert.ok(tip.hidden);
  move(400);
  first.remove();
  tick(400);
  assert.ok(tip.hidden);
  move(440, 400);
  assert.equal(tip.hidden, false);
  second.remove();
  assert.ok(tip.hidden);
  move(575);
  map.fire("zoomstart");
  tick(400);
  assert.ok(tip.hidden);
});

test("quiet mode cancels pending hover but preserves deliberate clicks and speed selection", () => {
  const { move, tick, tip, first, canvas, toggle, G } = setup();
  let clicks = 0;
  first.on("click", () => { clicks++; });
  move(400);
  toggle.checked = false;
  toggle.emit("change");
  tick(400);
  assert.ok(tip.hidden);
  function click() {
    canvas.emit("pointerdown", { pointerType: "mouse" });
    canvas.emit("click", { clientX: 400, clientY: 300 });
  }
  click();
  assert.equal(tip.textContent, "first");
  G.speedToolActive = true;
  click();
  assert.ok(tip.hidden);
  assert.equal(clicks, 2);
});

test("touch taps and keyboard focus show details without a mouse hover", () => {
  const { map, L, G, canvas, document, move, tip } = setup();
  canvas.emit("pointerover", { pointerType: "touch" });
  move(400, 400);
  assert.ok(tip.hidden);
  canvas.emit("click", { clientX: 400, clientY: 300 });
  assert.equal(tip.textContent, "first");
  document.emit("keydown", { key: "Tab" });
  const icon = L.marker(map.getCenter(), { icon: L.divIcon({}) })
    .bindRowsTooltip(() => G.element("div", "focused")).addTo(map).getElement();
  icon.emit("focus");
  assert.equal(tip.textContent, "focused");
  assert.equal(icon.getAttribute("aria-describedby"), "map-tip");
  icon.emit("blur");
  assert.ok(tip.hidden);
  assert.equal(icon.getAttribute("aria-describedby"), null);
});

test("cursor coordinates update once per frame and never after leaving or moving the map", () => {
  const { cursor, frame, map, tick, timers } = setup();
  const report = lat => map.fire("mousemove", { latlng: { lat, lng: 8 } });
  const before = timers.size;
  report(51);
  report(52.123456);
  assert.equal(timers.size, before + 1);
  tick(15);
  assert.equal(cursor.textContent, "");
  tick(1);
  assert.equal(cursor.textContent, "52.12346, 8.00000");
  report(53);
  frame.emit("mouseleave");
  tick(20);
  assert.equal(cursor.textContent, "");
  report(54);
  map.fire("movestart");
  tick(20);
  assert.equal(cursor.textContent, "");
});

test("the pointer can cross another point on the way to a scrollable card", () => {
  const { move, tick, canvas, tip } = setup();
  move(400, 400);
  move(440, 60);
  canvas.emit("mouseout", { relatedTarget: tip });
  tip.emit("mouseenter");
  tick(500);
  assert.equal(tip.textContent, "first");
  tip.emit("mouseleave");
  tick(280);
  assert.ok(tip.hidden);
});

test("control hints survive child transitions, respect mouse clicks and preserve existing descriptions", () => {
  const { G, toggle, document, ctx, tick } = setup();
  const button = document.body.appendChild(new Element("button"));
  const child = button.appendChild(new Element("span"));
  button.setAttribute("aria-describedby", "existing");
  button.setAttribute("title", "Test");
  button.emit("mouseover");
  tick(450);
  button.emit("mouseout", { relatedTarget: child });
  child.emit("mouseover");
  tick(G.CONTROL_TOOLTIP_DELAY_MS - 450);
  assert.equal(ctx.tipBox.hidden, false);
  assert.equal(button.getAttribute("aria-describedby"), "existing control-tip");
  button.emit("pointerdown", { pointerType: "mouse" });
  button.emit("focusin");
  tick(650);
  assert.equal(button.getAttribute("aria-describedby"), "existing");
  assert.ok(ctx.tipBox.hidden);
  toggle.checked = false;
  toggle.emit("change");
  child.emit("mouseover");
  tick(650);
  assert.ok(ctx.tipBox.hidden);
  document.emit("keydown", { key: "Tab" });
  button.emit("focusin");
  tick(650);
  assert.equal(ctx.tipBox.hidden, false);
  document.emit("keydown", { key: "Escape" });
  assert.ok(ctx.tipBox.hidden);
});

test("clicks keep dated and undated records available alongside optional surroundings checks", () => {
  const { G, toggle, map, run, ctx } = setup();
  ctx.payload = {};
  run("// ---- context actions:", "// The original record is cut");
  let render;
  Object.assign(G, {
    onRender(fn) { render = fn; }, localText: () => "time", sourceName: () => "source",
    formatDistance: String, recordNoun: () => "record",
    tooltipElement: () => G.element("div", "dated data"),
    undatedTooltipElement: () => G.element("div", "no timestamp")
  });
  run("// One shared popup", "GEOSNAP.deferredRender(circleLayer");
  const point = { s: 1, n: 1, lat: 51, lon: 8, acc: 3, radius: 3 };
  map.fire("geosnap:pointclick", { point });
  assert.equal(ctx.recordPopup, null);
  toggle.checked = false;
  map.fire("geosnap:pointclick", { point });
  assert.match(ctx.recordPopup.getContent().textContent, /dated data/);
  assert.doesNotMatch(ctx.recordPopup.getContent().textContent, /Check surroundings/);
  G.surroundingsAvailable = true;
  map.fire("geosnap:undatedclick", { record: point });
  assert.match(ctx.recordPopup.getContent().textContent, /Check surroundings.*no timestamp/);
  const popup = ctx.recordPopup;
  render();
  assert.ok(!map.hasLayer(popup));
  const picked = [];
  G.pickRecord = target => { picked.push(target); return true; };
  const dated = { ...point, s: 2, local: "2026-03-01T10:00", radius: 300, asc: 2 };
  map.fire("geosnap:pointclick", { point: dated });
  map.fire("geosnap:undatedclick", { record: point });
  assert.equal(picked[0].sourceId, 2);
  assert.equal(picked[0].record, dated);
  assert.equal(picked[0].radius, 600);
  assert.equal(picked[1].sourceId, 1);
  assert.equal(picked[1].record, point);
  assert.equal(ctx.recordPopup, null);
  G.speedToolActive = true;
  map.fire("geosnap:pointclick", { point });
  assert.equal(picked.length, 2);
  assert.equal(ctx.recordPopup, null);
});
