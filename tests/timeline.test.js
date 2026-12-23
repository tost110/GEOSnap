// Run the full timeline script with a small DOM and deterministic frame/timer queues.
"use strict";
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const script = readFileSync(path.join(__dirname, "../geosnap/mapping/template/map_timeline.js"), "utf8");

function timeline({ label = "A", casePlaces = [] } = {}) {
  const handlers = new Map(), frames = new Set(), timers = new Map();
  const nodes = [];
  function node(tag, text = "") {
    const attrs = {};
    const result = {
      tag, textContent: text, style: {}, children: [], clientWidth: 800, scrollTop: 0,
      getComputedTextLength() { this.reads = (this.reads || 0) + 1; return Array.from(this.textContent).length * 8; },
      setAttribute(key, value) { attrs[key] = value; }, getAttribute(key) { return attrs[key]; },
      appendChild(child) { this.children.push(child); return child; },
      replaceChildren(child) { this.children = [child]; },
      querySelector() { return this.children.at(-1); },
      getBoundingClientRect() { return { left: 0, top: 480, width: 800, right: 800 }; },
      closest(selector) { return selector === "." + attrs.class ? this : null; },
      matches() { return true; },
      addEventListener(event, fn) { handlers.set(tag + event, fn); },
      emit(event, data = {}) { handlers.get(tag + event)({ target: this, preventDefault() {}, ...data }); }
    };
    nodes.push(result);
    return result;
  }
  const sources = [{ id: 1, label }, { id: 2, label: "B" }];
  const filters = { fromSeconds: 0, toSeconds: 600, cursorSeconds: null };
  let enabled = true, onChange;
  const G = {
    sources, filters, casePlaces, utcSeconds: Number, element: node,
    controlTip: (target, value) => target.setAttribute("data-tip", value),
    casePlaceVerdictText: () => "", casePlaceCoverageText: () => "", formatDistance: String,
    payload: {}, allPoints: [], map: { invalidateSize() {} },
    visibleSources: () => sources, sourceColour: () => "#2288cc", sourceName: String, sourceLabel: String,
    sourceAnalysis: () => null, thinnedMapNote: () => "", localTextAt: String,
    localToUtcSeconds: wall => Date.parse(wall + "Z") / 1000, utcToLocal: () => ({ offset: 0, abbreviation: "UTC" }),
    hoverEnabled: () => enabled, onHoverChange(fn) { onChange = fn; },
    setCursorSeconds(t) { filters.cursorSeconds = t; }, switchCursorOff() { filters.cursorSeconds = null; },
    onSourcesChange() {}, onRender() {}
  };
  const ids = {};
  const document = Object.assign(node("document"), {
    getElementById: id => ids[id] ||= node(id),
    createElementNS: (_, tag) => node(tag), createTextNode: text => node("text", text)
  });
  const window = Object.assign(node("window"), { GEOSNAP: G, innerHeight: 600, innerWidth: 800 });
  vm.runInNewContext(script, {
    document, window,
    requestAnimationFrame(fn) { frames.add(fn); return fn; }, cancelAnimationFrame(fn) { frames.delete(fn); },
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; }, clearTimeout(fn) { timers.delete(fn); }
  });
  const plot = ids["timeline-plot"], tip = ids["timeline-tooltip"];
  return {
    plot, tip, window, document, G, timers, frames, nodes,
    guide: plot.querySelector("svg").children.find(item => item.getAttribute("class") === "tl-hover"),
    move(clientX, buttons = 0) { plot.emit("mousemove", { clientX, buttons }); },
    enable(value) { enabled = value; onChange(value); },
    frame() { const queued = [...frames]; frames.clear(); queued.forEach(fn => fn()); },
    expire() { const queued = [...timers.keys()]; timers.clear(); queued.forEach(fn => fn()); }
  };
}

test("the guide follows the last move per frame, the readout waits once and stays anchored", () => {
  const t = timeline();
  for (let x = 200; x < 500; x++) { t.move(x); }
  assert.equal(t.frames.size, 1);
  t.frame();
  assert.equal(t.guide.getAttribute("x1"), 499);
  assert.equal(t.guide.getAttribute("visibility"), "visible");
  assert.equal(t.tip.hidden, true);
  const [timer, delay] = [...t.timers][0];
  assert.ok(delay >= 180 && delay <= 250);
  t.move(740);
  t.frame();
  assert.equal(t.timers.get(timer), delay);
  t.expire();
  assert.equal(t.tip.hidden, false);
  assert.ok(parseInt(t.tip.style.left) + 420 <= t.window.innerWidth - 8);
  assert.ok(parseInt(t.tip.style.bottom) + parseInt(t.tip.style.maxHeight) <= t.window.innerHeight - 8);
  const box = t.tip.children[0], title = box.children[0].textContent, left = t.tip.style.left;
  t.move(230);
  t.frame();
  assert.equal(t.tip.children[0], box);
  assert.notEqual(box.children[0].textContent, title);
  assert.equal(t.tip.style.left, left);
  assert.equal(t.timers.size, 0);
});

test("a wrapped timeline header and source picker remain below the readout", () => {
  const t = timeline();
  t.plot.getBoundingClientRect = () => ({ left: 0, top: 540, width: 800, right: 800 });
  t.move(500);
  t.frame();
  t.expire();
  assert.equal(t.tip.style.bottom, "126px");
});

test("cancelled frames and timers cannot reopen a readout", () => {
  for (const cancel of [
    t => t.plot.emit("mouseleave"), t => t.plot.emit("pointerdown"), t => t.move(300, 1),
    t => t.plot.emit("scroll"), t => t.document.emit("keydown", { key: "Escape" }),
    t => t.window.emit("blur"), t => t.G.renderTimeline(true), t => t.enable(false)
  ]) {
    const t = timeline();
    t.move(250);
    t.frame();
    t.move(300);
    cancel(t);
    assert.equal(t.frames.size + t.timers.size, 0);
    assert.equal(t.tip.hidden, true);
    assert.equal(t.guide.getAttribute("visibility"), "hidden");
  }
});

test("switching hover off keeps immediate keyboard readouts, cursor controls and clicks", () => {
  const t = timeline();
  t.move(300);
  t.frame();
  t.expire();
  t.enable(false);
  t.move(400);
  assert.equal(t.frames.size, 0);
  assert.equal(t.tip.hidden, true);
  t.plot.emit("click", { clientX: 400 });
  assert.ok(t.G.filters.cursorSeconds > 0);
  t.plot.emit("keydown", { key: "End" });
  assert.equal(t.G.filters.cursorSeconds, 600);
  assert.equal(t.tip.hidden, false);
  assert.equal(t.tip.getAttribute("aria-live"), "polite");
  t.plot.emit("keydown", { key: "Escape" });
  assert.equal(t.G.filters.cursorSeconds, null);
  assert.equal(t.tip.hidden, true);
});

test("a tall readout allows the pointer to cross the gap and scroll its content", () => {
  const t = timeline();
  t.move(260);
  t.frame();
  t.expire();
  t.tip.scrollHeight = 900;
  t.tip.clientHeight = 460;
  t.plot.emit("mouseleave");
  assert.equal(t.tip.style.pointerEvents, "auto");
  t.tip.emit("mouseenter");
  t.expire();
  assert.equal(t.tip.hidden, false);
  t.tip.emit("mouseleave");
  assert.equal(t.tip.hidden, true);
});

test("long source names use a single delayed hint and logarithmic text measurements", () => {
  const label = "📱".repeat(512);
  const t = timeline({ label });
  const name = t.nodes.find(n => n.getAttribute("aria-label") === label);
  assert.equal(name.textContent, "📱".repeat(15) + "…");
  assert.equal(name.getAttribute("data-tip"), label);
  assert.ok(name.reads <= 11);
  assert.equal(t.nodes.some(n => n.tag === "title"), false);
});

test("case-place rows update visit details without rebuilding the box or competing hints", () => {
  const label = "Case place ".repeat(5);
  const visit = { first_utc: 50, last_utc: 300, report_count: 7, closest_distance_m: 5 };
  const t = timeline({ casePlaces: [{ id: 1, label, lat: 51, lon: 8,
    checks: [{ source_id: 1, visit_count: 1, visits: [visit] }] }] });
  const target = t.nodes.find(n => n.getAttribute("class") === "tl-case-place");
  const name = t.nodes.find(n => n.getAttribute("aria-label") === label);
  assert.equal(name.getAttribute("data-tip"), undefined);
  t.plot.emit("mousemove", { target, clientX: 350 });
  t.frame();
  t.expire();
  const box = t.tip.children[0], row = box.children[2].children[1];
  assert.match(row.textContent, /7 reports/);
  t.plot.emit("mousemove", { target, clientX: 760 });
  t.frame();
  assert.equal(t.tip.children[0], box);
  assert.equal(row.textContent, "1 visit");
  t.move(740);
  t.frame();
  assert.notEqual(t.tip.children[0], box);
});
