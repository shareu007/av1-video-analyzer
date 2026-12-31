import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { File } from "node:buffer";
import { webcrypto } from "node:crypto";
import vm from "node:vm";
import test from "node:test";
import { analyzeGuiBuffer } from "../src/gui-server.js";
import { DEMO_SAMPLE_NAME, demoSampleBytes } from "../public/demo-sample.js";
import { makeIvf } from "./fixtures.js";

// Execute the real client with a minimal DOM. These tests cover event wiring and
// async state changes; layout and native file dialogs still need browser QA.
async function client(fetch, crypto = webcrypto) {
  class Element {
    listeners = new Map();
    dataset = {};
    files = [];
    value = "";
    markup = "";
    children = [];
    attributes = new Map();
    style = {};
    set innerHTML(value) {
      this.markup = value;
      this.children = [...value.matchAll(/<(button|details|output)\b([^>]*)>/g)].map(([, tag, attributes]) => {
        const child = new Element();
        for (const [, key, value] of attributes.matchAll(/([\w-]+)="([^"]*)"/g)) {
          child.attributes.set(key, value);
          if (key.startsWith("data-")) child.dataset[key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
        }
        child.open = /\sopen(?:\s|$)/.test(attributes);
        return child;
      });
    }
    get innerHTML() { return this.markup; }
    hidden = true;
    classList = { add() {}, remove() {}, toggle() {} };
    addEventListener(type, listener) {
      const listeners = this.listeners.get(type) ?? [];
      listeners.push(listener);
      this.listeners.set(type, listeners);
    }
    removeEventListener(type, listener) {
      this.listeners.set(type, (this.listeners.get(type) ?? []).filter((entry) => entry !== listener));
    }
    remove() { this.removed = true; }
    async dispatch(type, event = {}) {
      for (const listener of this.listeners.get(type) ?? []) await listener(event);
      if (this.parent && !event.stopped) await this.parent.dispatch(type, event);
    }
    querySelectorAll(selector) {
      const match = selector.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/);
      return match ? this.children.filter((child) => child.attributes.has(match[1])
        && (match[2] === undefined || child.attributes.get(match[1]) === match[2])) : [];
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    setAttribute(name, value) { this.attributes.set(name, value); }
    scrollIntoView() {}
    after(value) { this.nextSibling = value; }
    append(value) { this.children.push(value); }
    focus() {}
  }
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const elements = new Map([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, new Element()]));
  const document = new Element();
  document.createElement = () => new Element();
  document.body = new Element();
  document.documentElement = new Element();
  document.querySelector = (selector) => elements.get(selector.slice(1)) ?? null;
  elements.get("viewport-content").parent = document.body;
  const context = vm.createContext({
    document, window: {}, HTMLElement: Element, HTMLInputElement: Element,
    HTMLTextAreaElement: Element, HTMLSelectElement: Element,
    fetch, crypto, File, Blob, URL, AbortController, TextEncoder, Uint8Array,
    queueMicrotask, setTimeout: () => 0, clearTimeout() {},
  });
  let source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  for (const match of source.matchAll(/import\s*\{([^}]+)\}\s*from\s*"([^"]+)";/g)) {
    const module = await import(new URL(`../public/${match[2]}`, import.meta.url));
    for (const name of match[1].split(",").map((name) => name.trim()).filter(Boolean)) {
      context[name] = module[name];
    }
  }
  source = source.replace(/import\s*\{[^}]+\}\s*from\s*"[^"]+";/g, "");
  vm.runInContext(source, context, { filename: "public/app.js" });
  await new Promise(setImmediate);
  return { context, elements, document, app: context.window.__OVA__ };
}

const health = () => Response.json({ capabilities: {} });
const sample = () => new File([demoSampleBytes()], DEMO_SAMPLE_NAME);

test("choosing the same stream twice updates the workspace and resets the picker", async () => {
  const report = await analyzeGuiBuffer(Buffer.from(demoSampleBytes()), DEMO_SAMPLE_NAME);
  let uploads = 0;
  const { elements, app } = await client(async (url) => {
    if (url === "/api/health") return health();
    uploads += 1;
    return Response.json(report);
  });
  const input = elements.get("file-input");
  for (let i = 0; i < 2; i += 1) {
    input.files = [sample()];
    input.value = DEMO_SAMPLE_NAME;
    await input.dispatch("change");
    while (app.state.controllers.size) await new Promise(setImmediate);
    assert.equal(input.value, "");
    assert.equal(app.state.report.summary.frameCount, 1);
    assert.match(elements.get("file-summary").innerHTML, /1 frames/);
    assert.match(elements.get("viewport-content").innerHTML, /overview/);
    assert.equal(elements.get("busy-overlay").hidden, true);
    assert.equal(elements.get("toast").hidden, true);
  }
  assert.equal(uploads, 2);
});

test("dropping a stream in the viewport starts only one upload", async () => {
  let uploads = 0;
  const { elements, app } = await client(async (url) => {
    if (url === "/api/health") return health();
    uploads += 1;
    return Response.json({ error: "test rejection" }, { status: 400 });
  });
  await elements.get("viewport-content").dispatch("drop", {
    dataTransfer: { files: [sample()] }, preventDefault() {},
    stopPropagation() { this.stopped = true; },
  });
  while (app.state.controllers.size) await new Promise(setImmediate);
  assert.equal(uploads, 1);
  assert.equal(elements.get("busy-overlay").hidden, true);
  assert.match(elements.get("toast").textContent, /test rejection/);
});

test("HTTP without Web Crypto still opens a successfully indexed snapshot", async () => {
  const { context, app, elements } = await client(async (url) => {
    if (url === "/api/health") return health();
    return Response.json({
      snapshotId: "a".repeat(64), source: { fingerprint: { digest: "b".repeat(64) } },
      summary: { frameCount: 1, obuCount: 2 },
    });
  }, {});
  // Isolate the transition to snapshot loading; snapshot routes have server tests.
  vm.runInContext("openSnapshot = (id, options) => { window.opened = { id, options }; };", context);
  await app.indexLargeFile(sample());
  assert.equal(context.window.opened?.id, "a".repeat(64));
  assert.equal(context.window.opened.options.sourceFile, null);
  assert.match(elements.get("toast").textContent, /HTTPS/);
  assert.equal(elements.get("busy-overlay").hidden, true);
});

test("upload failures are visible and leave the picker usable", async () => {
  for (const failure of [
    () => { throw new TypeError("Failed to fetch"); },
    () => new Response("proxy upload limit", { status: 413, statusText: "Payload Too Large" }),
  ]) {
    const { app, elements } = await client(async (url) => url === "/api/health" ? health() : failure());
    await app.analyzeFile(sample());
    assert.match(elements.get("toast").textContent, /Analysis failed/);
    assert.equal(elements.get("toast").hidden, false);
    assert.equal(elements.get("busy-overlay").hidden, true);
    assert.equal(app.state.controllers.size, 0);
  }
});

test("cancelling during source fingerprinting does not open the old snapshot", async () => {
  let finishDigest;
  let markDigestStarted;
  const digestStarted = new Promise((resolve) => { markDigestStarted = resolve; });
  const { app, context, elements } = await client(async (url) => {
    if (url === "/api/health") return health();
    return Response.json({
      snapshotId: "a".repeat(64), source: { fingerprint: { digest: "00".repeat(32) } },
      summary: { frameCount: 1, obuCount: 2 },
    });
  }, { subtle: { digest() {
    markDigestStarted();
    return new Promise((resolve) => { finishDigest = resolve; });
  } } });
  vm.runInContext("openSnapshot = () => { window.opened = true; };", context);
  const operation = app.indexLargeFile(sample());
  await digestStarted;
  await elements.get("cancel-analysis-button").dispatch("click");
  finishDigest(new ArrayBuffer(32));
  await operation;
  assert.equal(context.window.opened, undefined);
  assert.equal(elements.get("busy-overlay").hidden, true);
});

async function multiFrameClient(count = 3) {
  const payload = Buffer.from(demoSampleBytes()).subarray(44);
  const bytes = makeIvf(Array.from({ length: count }, (_, timestamp) => ({ payload, timestamp })), { width: 16, height: 16 });
  const report = await analyzeGuiBuffer(bytes, "sequence.ivf");
  const result = await client(async (url) => url === "/api/health" ? health() : Response.json(report));
  await result.app.analyzeFile(new File([bytes], "sequence.ivf"));
  return result;
}

test("reference tables and timeline arcs use real frame targets and slot mappings", async () => {
  const { app, elements, context } = await multiFrameClient();
  app.state.selectedFrameId = 2;
  const picture0 = { frameId: 0, obuId: 2, previewFrameId: 0 }, picture1 = { frameId: 1, obuId: 4, previewFrameId: 1 };
  const slots = [picture0, picture1, ...Array(6).fill(null)];
  context.referenceStateFor = () => ({ frameId: 2, picture: { frameId: 2, obuId: 9, hidden: false }, summary: { refreshFrameFlags: 0, referenceFrameIds: [0, 1, 0], referenceSlotIndices: [0, 1, 0] }, bindings: [
    { reference: 1, slot: 0, frameId: 0, picture: picture0 },
    { reference: 2, slot: 1, frameId: 1, picture: picture1 },
    { reference: 3, slot: 0, frameId: 0, picture: picture0 },
  ], before: slots, after: slots.slice() });
  app.state.overlay = { frames: [{ frameId: 2, blocks: [{ mode: "inter", refs: [1] }, { mode: "intra" }] }] };
  const timeline = elements.get("timeline");
  const track = new timeline.constructor(), svg = new timeline.constructor();
  track.getBoundingClientRect = () => ({ left: 20, width: 270 });
  const originalQuery = timeline.querySelector.bind(timeline);
  timeline.querySelector = (selector) => {
    if (selector === ".timeline-track") return track;
    if (selector === ".timeline-reference-arcs") return svg;
    const result = originalQuery(selector);
    if (result) result.getBoundingClientRect = () => ({ left: 20 + Number(result.dataset.frameId) * 90, width: 86 });
    return result;
  };
  context.requestAnimationFrame = (callback) => { callback(); return 1; };
  context.cancelAnimationFrame = () => {};
  vm.runInContext("renderTimeline()", context);
  const map = elements.get("timeline").nextSibling;
  assert.equal(map.querySelectorAll("[data-reference-frame]").length, 2);
  assert.match(map.innerHTML, /Named references · 7 fixed entries/);
  assert.match(map.innerHTML, /DPB · 8 storage slots/);
  assert.equal((map.innerHTML.match(/data-named-reference=/g) ?? []).length, 7);
  assert.equal(map.querySelectorAll("[data-dpb-slot]").length, 8);
  assert.match(map.innerHTML, /GOLDEN_FRAME/);
  assert.match(map.innerHTML, /Before decode<\/th><th>After decode/);
  assert.match(map.innerHTML, /Viewing Frame 2 · shown picture/);
  assert.match(map.innerHTML, /Usage: 1 inter \/ 2 luma blocks/);
  assert.match(map.innerHTML, /0 · unused/);
  assert.match(map.innerHTML, /Header OBU 2/);
  assert.match(svg.innerHTML, /M 223 2 L 223 18 L 43 18 L 43 2/);
  assert.equal((svg.innerHTML.match(/marker-end=/g) ?? []).length, 2);
  assert.match(svg.innerHTML, /Frame 0 · shown picture: used by blocks/);
  assert.match(svg.innerHTML, /Frame 1 · shown picture: unused candidate/);
  assert.equal((svg.innerHTML.match(/stroke-dasharray=/g) ?? []).length, 1);
  assert.match(map.querySelector("[data-dpb-focus]").textContent, /LAST_FRAME \/ LAST3_FRAME → DPB\[0\] → Frame 0 · shown picture/);
  await map.querySelector('[data-reference-binding="2"]').dispatch("click");
  assert.equal(map.querySelector('[data-dpb-slot="1"]').attributes.get("aria-pressed"), "true");
  assert.equal(map.querySelector('[data-reference-binding="1"]').attributes.get("aria-pressed"), "false");
  assert.match(map.querySelector("[data-dpb-focus]").textContent, /LAST2_FRAME → DPB\[1\]/);
  await map.querySelector('[data-dpb-slot="0"]').dispatch("click");
  assert.equal(map.querySelector('[data-reference-binding="1"]').attributes.get("aria-pressed"), "true");
  assert.equal(map.querySelector('[data-reference-binding="3"]').attributes.get("aria-pressed"), "true");
  vm.runInContext("selectFrame = (id) => { window.referenceClicked = id; }", context);
  await map.querySelector('[data-reference-frame="1"]').dispatch("click");
  assert.equal(context.window.referenceClicked, 1);
});

test("F3 highlights LAST and BWDREF usage simultaneously and splits their shared packet arrows", async () => {
  const { app, elements, context } = await multiFrameClient(4);
  app.state.selectedFrameId = 3;
  const key = { frameId: 0, obuId: 2, previewFrameId: 0 };
  const hidden = (hiddenIndex, obuId) => ({ frameId: 1, obuId, hidden: true, hiddenIndex, previewFrameId: null });
  const h1 = hidden(1, 4), h2 = hidden(2, 5), h3 = hidden(3, 6);
  const before = [h1, key, key, h2, key, h3, key, key];
  const slots = [5, 2, 5, 5, 3, 0, 3];
  const refs = slots.map((slot, index) => ({ reference: index + 1, slot, frameId: before[slot].frameId, picture: before[slot] }));
  context.referenceStateFor = () => ({ frameId: 3, picture: { frameId: 3, obuId: 11 },
    summary: { frameTypeName: "INTER_FRAME", refreshFrameFlags: 0, referenceFrameIds: refs.map((ref) => ref.frameId), referenceSlotIndices: slots },
    bindings: refs, before, after: before.slice() });
  const blocks = [...Array.from({ length: 4 }, () => ({ mode: "inter", refs: [1, 5] })),
    ...Array.from({ length: 6 }, () => ({ mode: "inter", refs: [1] })),
    ...Array.from({ length: 21 }, () => ({ mode: "inter", refs: [5] }))];
  app.state.overlay = { frames: [{ frameId: 3, blocks }] };
  const timeline = elements.get("timeline"), track = new timeline.constructor(), svg = new timeline.constructor();
  track.getBoundingClientRect = () => ({ left: 0, width: 360 });
  const originalQuery = timeline.querySelector.bind(timeline);
  timeline.querySelector = (selector) => {
    if (selector === ".timeline-track") return track;
    if (selector === ".timeline-reference-arcs") return svg;
    const result = originalQuery(selector);
    if (result) result.getBoundingClientRect = () => ({ left: Number(result.dataset.frameId) * 90, width: 86 });
    return result;
  };
  context.requestAnimationFrame = (callback) => { callback(); return 1; };
  context.cancelAnimationFrame = () => {};
  vm.runInContext("renderTimeline()", context);
  const map = elements.get("timeline").nextSibling;
  const row = (attribute, id) => map.innerHTML.match(new RegExp(`<tr ${attribute}="${id}"[\\s\\S]*?<\\/tr>`))[0];
  assert.match(row("data-named-reference", 1), /reference-used reference-forward/);
  assert.match(row("data-named-reference", 1), /10<small[^>]*>FWD · used/);
  assert.match(row("data-named-reference", 5), /reference-used reference-backward/);
  assert.match(row("data-named-reference", 5), /25<small[^>]*>BWD · used/);
  assert.match(row("data-dpb-row", 5), /reference-used reference-forward/);
  assert.match(row("data-dpb-row", 3), /reference-used reference-backward/);
  for (const ref of [2, 3, 4, 6, 7]) assert.doesNotMatch(row("data-named-reference", ref), /reference-used/);
  assert.doesNotMatch(row("data-dpb-row", 2), /reference-used/);
  assert.match(map.innerHTML, /Dashed outline = selected mapping, not block usage/);
  const forward = svg.innerHTML.match(/<g data-reference-direction="forward" data-reference-target="1">[\s\S]*?<\/g>/)[0];
  const backward = svg.innerHTML.match(/<g data-reference-direction="backward" data-reference-target="1">[\s\S]*?<\/g>/)[0];
  assert.match(forward, /used by blocks[\s\S]*var\(--reference-forward\)[\s\S]*F1 · FWD/);
  assert.match(backward, /used by blocks[\s\S]*var\(--reference-backward\)[\s\S]*F1 · BWD/);
  assert.doesNotMatch(forward + backward, /stroke-dasharray/);
  // Separate arrowheads keep the orange head from covering the blue one.
  assert.notEqual(forward.match(/<text x="([^"]+)"/)[1], backward.match(/<text x="([^"]+)"/)[1]);
  assert.equal((svg.innerHTML.match(/marker-end=/g) ?? []).length, 3);
  assert.match(timeline.querySelector('[data-frame-id="1"]').attributes.get("class"), /reference-mixed/);
  await map.querySelector('[data-reference-binding="5"]').dispatch("click");
  assert.equal(map.querySelector('[data-dpb-slot="3"]').attributes.get("aria-pressed"), "true");
  assert.match(map.querySelector("[data-dpb-focus]").textContent, /^Selected mapping: BWDREF_FRAME \/ ALTREF_FRAME/);
  assert.match(row("data-named-reference", 1), /reference-used reference-forward/);
  assert.match(row("data-named-reference", 5), /reference-used reference-backward/);
  await map.querySelector('[data-reference-binding="3"]').dispatch("click");
  assert.equal(map.querySelector('[data-reference-binding="3"]').attributes.get("aria-pressed"), "true");
  assert.doesNotMatch(row("data-named-reference", 3), /reference-used/);
});

test("reference usage styling keeps direction colours independent of selection", async () => {
  const css = await readFile(new URL("../public/styles.css", import.meta.url), "utf8");
  const forward = css.match(/--reference-forward:\s*([^;]+);/)[1];
  const backward = css.match(/--reference-backward:\s*([^;]+);/)[1];
  assert.notEqual(forward, backward);
  const selection = css.match(/\.reference-tables \.dpb-linked\s*\{([^}]+)\}/)[1];
  assert.match(selection, /outline: 1px dashed/);
  assert.doesNotMatch(selection, /background|box-shadow|--reference-color/);
  assert.match(css, /\[data-named-reference\]\.reference-used > td/);
  assert.match(css, /\[data-dpb-row\]\.reference-used > td:nth-child\(-n\+2\)/);
});

test("hidden reference links open the exact picture and unavailable usage never becomes unused", async () => {
  const { app, elements, context } = await multiFrameClient(9);
  app.state.selectedFrameId = 5;
  const hidden = { frameId: 5, obuId: 15, hidden: true, hiddenIndex: 1, previewFrameId: 6 };
  const unshown = { frameId: 1, obuId: 4, hidden: true, hiddenIndex: 1, previewFrameId: null };
  const slots = [unshown, null, null, null, null, hidden, null, null];
  const referenceState = { frameId: 5, picture: { frameId: 5, obuId: 16, hidden: false }, packetPictures: [hidden],
    summary: { refreshFrameFlags: 0, referenceFrameIds: [5, 1], referenceSlotIndices: [5, 0] }, bindings: [
      { reference: 5, slot: 5, frameId: 5, picture: hidden }, { reference: 6, slot: 0, frameId: 1, picture: unshown },
    ], before: slots, after: slots.slice() };
  context.referenceStateFor = () => referenceState;
  vm.runInContext("renderTimeline()", context);
  let map = elements.get("timeline").nextSibling;
  assert.match(map.innerHTML, /Frame 5 · hidden picture 1/);
  assert.match(map.innerHTML, /Header OBU 15 · same packet, different picture/);
  assert.match(map.innerHTML, /View in F6/);
  assert.match(map.innerHTML, /Preview unavailable/);
  assert.equal(map.querySelectorAll("[data-reference-frame]").length, 1);
  assert.equal(map.querySelector('[data-reference-frame="5"]'), null);
  assert.match(map.innerHTML, /Block usage unavailable/);
  assert.doesNotMatch(map.innerHTML, /0 · unused/);
  assert.match(map.querySelector("[data-dpb-focus]").textContent, /BWDREF_FRAME → DPB\[5\] → Frame 5 · hidden picture 1/);
  vm.runInContext("selectFrame = (id) => { window.referenceClicked = id; }", context);
  await map.querySelector('[data-reference-frame="6"]').dispatch("click");
  assert.equal(context.window.referenceClicked, 6);

  app.state.overlay = { frames: [{ frameId: 5, blocks: [{ mode: "inter", refs: [5] }, { mode: "inter", refs: [] }] }] };
  vm.runInContext("renderTimeline()", context);
  map = elements.get("timeline").nextSibling;
  assert.match(map.innerHTML, /≥1/);
  assert.match(map.innerHTML, /1 blocks have unknown reference usage/);
  assert.doesNotMatch(map.innerHTML, /0 · unused/);

  referenceState.summary.showExistingFrame = 1;
  referenceState.summary.frameToShowMapIdx = 5;
  referenceState.picture = hidden;
  vm.runInContext("renderTimeline()", context);
  map = elements.get("timeline").nextSibling;
  assert.match(map.innerHTML, /Display source · no new prediction/);
  assert.match(map.innerHTML, /no new picture is coded/);
  assert.doesNotMatch(map.innerHTML, /0 · unused|Usage:/);
  assert.equal((map.innerHTML.match(/data-named-reference=/g) ?? []).length, 7);
  assert.equal(map.querySelectorAll("[data-reference-binding]").length, 0);
  assert.match(map.querySelector("[data-dpb-focus]").textContent, /Display source \(show_existing_frame\) → DPB\[5\]/);
});

test("DPB table keeps before-decode pointers separate from refreshed storage", async () => {
  const { app, elements, context } = await multiFrameClient(6);
  app.state.selectedFrameId = 5;
  const old = { frameId: 1, obuId: 5, hidden: true, hiddenIndex: 2, previewFrameId: 4 };
  const current = { frameId: 5, obuId: 16, hidden: false, previewFrameId: 5 };
  const before = Array(8).fill(old), after = before.slice();
  after[3] = current;
  context.referenceStateFor = () => ({ frameId: 5, picture: current, summary: { refreshFrameFlags: 8 },
    bindings: [{ reference: 4, slot: 3, frameId: 1, picture: old }], before, after });
  vm.runInContext("renderTimeline()", context);
  let map = elements.get("timeline").nextSibling;
  const updatedRow = map.innerHTML.match(/<tr data-dpb-row="3"[\s\S]*?<\/tr>/)[0];
  assert.match(updatedRow, /dpb-refreshed/);
  assert.match(updatedRow, /F1·H2[\s\S]*Updated[\s\S]*F5·shown/);
  assert.match(map.querySelector("[data-dpb-focus]").textContent, /GOLDEN_FRAME → DPB\[3\] → Frame 1 · hidden picture 2 \(before decode\)/);
  assert.doesNotMatch(map.querySelector("[data-dpb-focus]").textContent, /Frame 5/);
  assert.equal((map.innerHTML.match(/dpb-unchanged/g) ?? []).length, 7);

  context.referenceStateFor = () => ({ frameId: 5, picture: current, summary: { frameTypeName: "KEY_FRAME", refreshFrameFlags: 255 }, bindings: [], before: Array(8).fill(null), after: Array(8).fill(current) });
  vm.runInContext("renderTimeline()", context);
  map = elements.get("timeline").nextSibling;
  assert.equal((map.innerHTML.match(/data-named-reference=/g) ?? []).length, 7);
  assert.equal(map.querySelectorAll("[data-reference-binding]").length, 0);
  assert.equal((map.innerHTML.match(/dpb-refreshed/g) ?? []).length, 8);
});

test("frame navigation keeps the selected OBU and structure scope synchronized", async () => {
  const { app, elements } = await multiFrameClient();
  const tree = elements.get("structure-tree");
  assert.match(tree.innerHTML, /Frame 0/);
  assert.doesNotMatch(tree.innerHTML, /Frame 1/);
  assert.equal(elements.get("previous-frame").disabled, true);
  await elements.get("next-frame").dispatch("click");
  assert.equal(app.state.selectedFrameId, 1);
  assert.equal(app.state.selection.id, app.state.report.obus.find((obu) => obu.frameId === 1 && obu.frameHeaderSummary?.showFrame)?.obuId);
  assert.match(tree.innerHTML, /Frame 1/);
  assert.doesNotMatch(tree.innerHTML, /Frame 0/);
  const all = elements.get("structure-all-frames");
  all.checked = true;
  await all.dispatch("change");
  assert.match(tree.innerHTML, /Frame 0/);
  const lastObu = app.state.report.frames[2].obuIds[0];
  await tree.querySelector(`[data-obu-id="${lastObu}"]`).dispatch("click");
  assert.equal(app.state.selectedFrameId, 2);
  assert.equal(elements.get("next-frame").disabled, true);
  assert.equal(elements.get("frame-position").textContent, "Frame 2 / 2");
});

test("jumping validates bounds and renders a bounded timeline containing the target", async () => {
  const { app, elements } = await multiFrameClient(100);
  elements.get("frame-jump-input").value = "99";
  await elements.get("frame-jump-form").dispatch("submit", { preventDefault() {} });
  assert.equal(app.state.selectedFrameId, 99);
  const timeline = elements.get("timeline");
  assert.equal(timeline.querySelectorAll("[data-frame-id]").length, 80);
  assert.ok(timeline.querySelector('[data-frame-id="99"]'));
  elements.get("frame-jump-input").value = "100";
  await elements.get("frame-jump-form").dispatch("submit", { preventDefault() {} });
  assert.equal(app.state.selectedFrameId, 99);
  assert.match(elements.get("toast").textContent, /valid frame number/);
});

test("inspector details stay collapsed until requested and remember expanded sections", async () => {
  const { app, elements } = await multiFrameClient();
  const inspector = elements.get("inspector");
  const section = inspector.querySelector('[data-inspector-section="obu:OBU Header"]');
  assert.equal(section.open, false);
  section.open = true;
  await section.dispatch("toggle");
  await elements.get("next-frame").dispatch("click");
  assert.equal(inspector.querySelector('[data-inspector-section="obu:OBU Header"]').open, true);
  assert.equal(app.state.selectedFrameId, 1);
});

test("clean diagnostics collapse, can be expanded, and byte view remains accessible", async () => {
  const { app, elements } = await multiFrameClient();
  assert.equal(elements.get("diagnostic-list").hidden, true);
  await elements.get("diagnostic-toggle").dispatch("click");
  assert.equal(elements.get("diagnostic-list").hidden, false);
  assert.equal(elements.get("diagnostic-toggle").attributes.get("aria-expanded"), "true");
  await elements.get("hex-tab").dispatch("click");
  assert.equal(app.state.view, "hex");
  assert.match(elements.get("viewport-content").innerHTML, /hex-view/);
  await elements.get("frame-table-tab").dispatch("click");
  assert.match(elements.get("viewport-content").innerHTML, /<details class="analysis-disclosure"><summary>Filters/);
  app.state.frameTableFilters.frameIdMin = "1";
  await elements.get("frame-table-tab").dispatch("click");
  assert.match(elements.get("viewport-content").innerHTML, /Filters · 1 active/);
});

test("frame-level diagnostics select that frame's OBU and clear a hiding filter", async () => {
  const { app, elements, context } = await multiFrameClient();
  app.state.report.diagnostics = [{ frameId: 2, obuId: null, severity: "warning", code: "FRAME_WARNING", message: "frame warning", byteRange: null }];
  app.state.report.summary.warningCount = 1;
  app.state.filter = "no matching field";
  vm.runInContext("renderDiagnostics();", context);
  await elements.get("diagnostic-list").querySelector('[data-diagnostic-index="0"]').dispatch("click");
  assert.equal(app.state.selectedFrameId, 2);
  assert.equal(app.state.selection.id, app.state.report.frames[2].obuIds[0]);
  assert.equal(app.state.filter, "");
  assert.match(elements.get("structure-tree").innerHTML, /Frame 2/);
});

test("selecting a block shows only the block's details", async () => {
  const { app, elements, context } = await multiFrameClient();
  app.state.selectedBlock = { blockId: 3, width: 8, height: 8, x: 0, y: 0, plane: 0, mv: [], refs: [], mode: "INTRA", qindex: 80 };
  vm.runInContext("renderSelection();", context);
  assert.match(elements.get("inspector").innerHTML, /Block 3/);
  assert.doesNotMatch(elements.get("inspector").innerHTML, /Source range|OBU Header|Syntax fields/);
});

test("a late preview from the previous stream cannot populate the new stream's cache", async () => {
  const report = await analyzeGuiBuffer(Buffer.from(demoSampleBytes()), DEMO_SAMPLE_NAME);
  let finishPreview;
  const { app, context } = await client(async (url) => {
    if (url === "/api/health") return health();
    if (url.startsWith("/api/preview")) return new Promise((resolve) => { finishPreview = resolve; });
    return Response.json(report);
  });
  await app.analyzeFile(sample());
  const preview = vm.runInContext('state.view = "frame"; renderFramePreview();', context);
  assert.equal(typeof finishPreview, "function");
  await app.analyzeFile(sample());
  finishPreview(new Response(new Blob(["obsolete preview"])));
  await preview;
  assert.equal(app.state.previews.size, 0);
});

test("leaving the preview clears pending statistics so returning can retry", async () => {
  const { app, elements } = await multiFrameClient();
  app.state.view = "frame";
  app.state.frameStats.set(0, { status: "loading" });
  app.state.controllers.set("luma", new AbortController());
  app.state.frameStats.set(1, { status: "ready", value: {} });
  await elements.get("hex-tab").dispatch("click");
  assert.equal(app.state.frameStats.has(0), false);
  assert.equal(app.state.frameStats.get(1).status, "ready");
});

test("block layer controls redraw, preserve explicit boundaries and clean up resize observers", async () => {
  let finishReferencePreview;
  const { context, elements, app, document } = await client(async (url) => url.startsWith("/api/preview")
    ? new Promise((resolve) => { finishReferencePreview = resolve; }) : health());
  const viewport = elements.get("viewport-content");
  const nodes = new Map();
  const node = (selector) => {
    if (!nodes.has(selector)) nodes.set(selector, new viewport.constructor());
    return nodes.get(selector);
  };
  viewport.querySelector = node;
  const canvas = node(".block-overlay");
  canvas.parentElement = new viewport.constructor();
  canvas.closest = () => viewport;
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 512, height: 512 });
  let legend;
  document.createElement = () => new viewport.constructor();
  node(".block-controls").after = (value) => { legend = value; };
  node(".block-selection").remove = () => {};
  const draws = [];
  let disconnected = false;
  let destroyed = false;
  context.BlockOverlayRenderer = class {
    render(blocks, options) { draws.push({ blocks, options }); }
    destroy() { destroyed = true; }
  };
  context.requestAnimationFrame = (callback) => { callback(); return 1; };
  context.cancelAnimationFrame = () => {};
  context.ResizeObserver = class {
    constructor(callback) { this.callback = callback; }
    observe() { this.callback(); }
    disconnect() { disconnected = true; }
  };
  vm.runInContext('setupBlockOverlay([{blockId: 1, x: 0, y: 0, width: 16, height: 16, plane: 0, mode: "intra", intraMode: "INTRA_0", coeffNonZero: 0}, {blockId: 2, x: 32, y: 0, width: 64, height: 64, plane: 0, mode: "inter", coeffNonZero: 24, refs: [2], mv: [{x: -8, y: 4, precision: "1/2 pel"}]}], 256, 256, true)', context);
  assert.equal(draws.at(-1).options.layer, "partition");
  assert.equal(node("#block-borders").disabled, true);
  const legendText = () => legend.children.map((child) => child.textContent).join(" ");
  assert.match(legendText(), /Coding block boundaries/);
  const annotations = canvas.parentElement.children.find((child) => child.className === "block-annotations");
  const readout = viewport.children.find((child) => child.className === "block-image-readout");
  await node("#block-layer").dispatch("change", { target: { value: "mode" } });
  const labelText = () => annotations.children.map((child) => child.textContent).join(" ");
  assert.match(labelText(), /DC/);
  assert.ok(new Set(annotations.children.map((child) => child.style.left)).size > 1);
  assert.match(readout.innerHTML, /Predictions/);
  await canvas.dispatch("click", { clientX: 4, clientY: 4 });
  assert.match(readout.innerHTML, /Base mode: DC/);
  context.referenceStateFor = () => ({ summary: { frameWidth: 256, frameHeight: 256 }, bindings: [{ reference: 2, slot: 0, frameId: 0, picture: { frameId: 0, obuId: 2, previewFrameId: 0, summary: { frameWidth: 256, frameHeight: 256 } } }] });
  app.state.previews.set(0, { status: "ready", url: "blob:reference-test" });
  app.state.overlay = { frames: [{ frameId: 0, blocks: [{ blockId: 100, x: 0, y: 0, width: 128, height: 128, plane: 0 }] }] };
  await canvas.dispatch("click", { clientX: 80, clientY: 20 });
  const sources = node(".preview-caption").nextSibling;
  assert.match(sources.innerHTML, /Predictor 1 ← Frame 0 · shown picture/);
  assert.match(sources.innerHTML, /R1 → cache slot 0 · header OBU 2/);
  assert.match(sources.innerHTML, /Source \(28, 2\)/);
  assert.match(sources.innerHTML, /Overlaps B100/);
  assert.doesNotMatch(sources.innerHTML, /style=/);
  app.state.previews.delete(0);
  await canvas.dispatch("click", { clientX: 4, clientY: 4 });
  await canvas.dispatch("click", { clientX: 80, clientY: 20 });
  assert.equal(typeof finishReferencePreview, "function");
  await canvas.dispatch("click", { clientX: 4, clientY: 4 });
  finishReferencePreview(new Response(new Blob(["stale reference picture"])));
  await new Promise(setImmediate);
  assert.match(sources.innerHTML, /Intra prediction uses neighbours/);
  assert.doesNotMatch(sources.innerHTML, /source-picture|reference-picture/);
  await node("#block-labels").dispatch("change", { target: { value: "selected" } });
  assert.equal(annotations.innerHTML, "");
  assert.match(readout.innerHTML, /B1 · 16×16/);
  await node("#block-labels").dispatch("change", { target: { value: "off" } });
  assert.equal(readout.hidden, true);
  await node("#block-labels").dispatch("change", { target: { value: "auto" } });
  await node("#block-layer").dispatch("change", { target: { value: "coefficients" } });
  assert.equal(sources.innerHTML, "");
  assert.match(labelText(), /NZ 24/);
  assert.match(labelText(), /Sparse · 0.6%/);
  assert.match(legendText(), /S = Sparse · >0–5%/);
  assert.match(legendText(), /D = Dense · >20%/);
  assert.match(readout.innerHTML, /Residuals · coefficient density/);
  assert.match(readout.innerHTML, /Non-zero coefficients: 0/);
  await canvas.dispatch("click", { clientX: 80, clientY: 20 });
  assert.match(readout.innerHTML, /Coefficient density: Sparse · 0.6%/);
  assert.match(readout.innerHTML, /24 \/ 4096 = 0.6%/);
  await node("#mv-toggle").dispatch("change", { target: { checked: true } });
  await node("#block-layer").dispatch("change", { target: { value: "motion" } });
  await canvas.dispatch("click", { clientX: 80, clientY: 20 });
  assert.match(labelText(), /R1/);
  assert.match(readout.innerHTML, /MV1 R1: Δx -4, Δy \+2 px/);
  await node("#block-filter").dispatch("change", { target: { value: "intra" } });
  assert.equal(app.state.selectedBlock, null);
  assert.doesNotMatch(readout.innerHTML, /MV1 R1/);
  await node("#block-layer").dispatch("change", { target: { value: "qindex" } });
  assert.equal(draws.at(-1).options.layer, "qindex");
  assert.equal(node("#block-borders").disabled, false);
  assert.match(legendText(), /QIndex 255/);
  await node("#block-borders").dispatch("change", { target: { checked: false } });
  assert.equal(draws.at(-1).options.showBorders, false);
  await node("#block-layer").dispatch("change", { target: { value: "none" } });
  assert.equal(node("#sb-grid-toggle").disabled, true);
  assert.equal(app.state.selectedBlock, null);
  const before = draws.length;
  await canvas.dispatch("click", { clientX: 4, clientY: 4 });
  assert.equal(draws.length, before);
  vm.runInContext("releaseBlockRenderer()", context);
  assert.equal(disconnected, true);
  assert.equal(destroyed, true);
  assert.equal(annotations.removed, true);
  assert.equal(readout.removed, true);
  assert.equal(viewport.listeners.get("pointermove").length, 0);
});

test("property rows omit empty placeholders but retain zero and false", async () => {
  const { context } = await client(async () => health());
  const markup = vm.runInContext('propertyRows([["Zero", 0], ["Flag", false], ["Empty", null], ["Missing", undefined], ["Dash", "—"]])', context);
  assert.match(markup, />0</);
  assert.match(markup, />false</);
  assert.doesNotMatch(markup, /Empty|Missing|Dash/);
});

test("preview defers luma computation until statistics are expanded", async () => {
  let statsRequests = 0;
  const { context, app, elements } = await client(async (url) => {
    if (url === "/api/health") return health();
    assert.match(url, /frame-stats/);
    statsRequests++;
    return Response.json({ histogram: [3, 1], minimum: 0, maximum: 1, mean: 0.25, standardDeviation: 0.4 });
  });
  const viewport = elements.get("viewport-content");
  const nodes = new Map();
  viewport.querySelector = (selector) => {
    if (!nodes.has(selector)) {
      const value = new viewport.constructor();
      value.style = {};
      value.insertAdjacentHTML = (_position, markup) => { value.markup += markup; };
      value.parentElement = { insertAdjacentHTML() {} };
      nodes.set(selector, value);
    }
    return nodes.get(selector);
  };
  app.state.view = "frame";
  app.state.selectedFrameId = 0;
  app.state.report = { frames: [{ frameId: 0, timestamp: 0, declaredSize: 100, obuIds: [] }], obus: [], syntaxNodes: [], container: { width: 256, height: 256 } };
  app.state.previews.set(0, { status: "ready", url: "blob:test" });
  app.state.analysisMode = "simple-motion";
  app.state.showMotionVectors = false;
  await vm.runInContext("renderFramePreview()", context);
  assert.equal(app.state.analysisMode, "simple-motion", "a frame without block data must not overwrite the requested mode");
  assert.equal(app.state.overlayLayer, "none", "a frame without blocks displays the decoded picture");
  assert.equal(app.state.showMotionVectors, false, "rendering must not overwrite the user's vector toggle");
  assert.equal(statsRequests, 0);
  const details = nodes.get("#luma-details");
  assert.match(nodes.get(".frame-preview").markup, /<details[^>]+id="luma-details"><summary>Luma statistics/);
  details.open = true;
  await details.dispatch("toggle");
  while (app.state.controllers.size) await new Promise(setImmediate);
  assert.equal(statsRequests, 1);
  assert.match(details.markup, /Luma histogram/);
  await details.dispatch("toggle");
  assert.equal(statsRequests, 1);
});

// Exercise the real rendering/selection code; only geometry and WebGL are stubbed.
function picturePreviewDom({ elements, context }) {
  const viewport = elements.get("viewport-content"), nodes = new Map();
  const markup = Object.getOwnPropertyDescriptor(viewport.constructor.prototype, "innerHTML");
  Object.defineProperty(viewport, "innerHTML", {
    get() { return markup.get.call(this); },
    set(value) { markup.set.call(this, value); nodes.clear(); },
  });
  viewport.querySelector = (selector) => {
    if (!nodes.has(selector)) {
      const node = new viewport.constructor();
      node.insertAdjacentHTML = (_position, text) => { node.markup += text; };
      node.parentElement = { insertAdjacentHTML() {} };
      nodes.set(selector, node);
    }
    return nodes.get(selector);
  };
  context.setupBlockOverlay = (blocks) => { context.window.drawnPictureBlocks = blocks; };
  return { viewport, nodes };
}

async function hiddenPictureSample(t) {
  try { return await readFile(new URL("../media/test_256x256_av1.ivf", import.meta.url)); }
  catch (error) { if (error.code !== "ENOENT") throw error; t.skip("local test media is not installed"); return null; }
}

test("Ctrl+wheel and dropdown zoom update the existing preview, keep inspection state, and reset to Fit", async () => {
  let previewRequests = 0;
  const harness = await client(async (url) => {
    if (url === "/api/health") return health();
    previewRequests++;
    throw new Error("zoom must not decode the picture again");
  });
  const { app, context } = harness;
  const { viewport, nodes } = picturePreviewDom(harness);
  const query = viewport.querySelector;
  viewport.querySelector = (selector) => {
    const node = query(selector);
    if (selector === ".preview-scroll") {
      node.clientWidth = 400; node.clientHeight = 300;
      node.getBoundingClientRect = () => ({ left: 100, top: 50, width: 400, height: 300 });
      node.querySelector = (name) => name === ".preview-stage" ? query(name) : null;
    }
    if (selector === ".preview-stage") node.getBoundingClientRect = () => {
      const width = node.style.width.startsWith("min(") ? 256 : Number.parseFloat(node.style.width);
      const [x, y] = (node.style.translate || "0 0").split(" ").map(Number.parseFloat);
      return { left: 100 + Math.max(0, (400 - width) / 2) + x, top: 50 + y, width, height: width };
    };
    return node;
  };
  Object.assign(app.state, { view: "frame", selectedFrameId: 0,
    report: { frames: [{ frameId: 0, obuIds: [] }], obus: [], syntaxNodes: [], container: { width: 256, height: 256 } } });
  app.state.previews.set(0, { status: "ready", url: "blob:zoom-test" });
  await vm.runInContext("renderFramePreview()", context);
  const stage = nodes.get(".preview-stage"), scroll = nodes.get(".preview-scroll");
  const control = nodes.get("#preview-zoom"), details = nodes.get("#luma-details");
  details.open = true;
  const selectedBlock = { blockId: 42 };
  app.state.selectedBlock = selectedBlock;
  const markup = viewport.innerHTML;
  const before = stage.getBoundingClientRect(), point = { x: 230, y: 160 };
  const source = { x: (point.x - before.left) / before.width, y: (point.y - before.top) / before.height };
  let prevented = false;
  await scroll.dispatch("wheel", { target: scroll, ctrlKey: true, deltaY: -100, deltaMode: 0, clientX: point.x, clientY: point.y, preventDefault() { prevented = true; } });
  const after = stage.getBoundingClientRect();
  assert.equal(prevented, true);
  assert.ok(after.width > before.width);
  assert.ok(Math.abs(after.left + source.x * after.width - point.x) < 1e-8);
  assert.ok(Math.abs(after.top + source.y * after.height - point.y) < 1e-8);
  assert.equal(control.value, String(app.state.previewZoom));
  assert.match(control.innerHTML, /122.1%/);
  assert.equal(viewport.innerHTML, markup);
  assert.equal(nodes.get("#preview-zoom"), control, "zoom keeps the focused control mounted");
  assert.equal(details.open, true);
  assert.equal(app.state.selectedBlock, selectedBlock);
  await control.dispatch("change", { target: { value: "2" } });
  assert.equal(stage.style.width, "512px");
  assert.equal(app.state.previewZoom, 2);
  await nodes.get("#preview-reset").dispatch("click");
  assert.equal(app.state.previewZoom, "fit");
  assert.equal(control.value, "fit");
  const reset = stage.getBoundingClientRect();
  assert.equal(reset.width, 256);
  assert.equal(reset.left + reset.width / 2, 300);
  assert.equal(reset.top + reset.height / 2, 200);
  assert.equal(previewRequests, 0);
  const cleanup = app.state.previewPanCleanup;
  vm.runInContext("releaseBlockRenderer()", context);
  assert.equal(scroll.listeners.get("wheel").length, 0);
  assert.notEqual(cleanup, null);
});

test("real hidden-picture OBU and dropdown selection change preview without leaving the packet", async (t) => {
  const bytes = await hiddenPictureSample(t);
  if (!bytes) return;
  const report = await analyzeGuiBuffer(bytes, "test_256x256_av1.ivf");
  const requests = [];
  const harness = await client(async (url) => {
    if (url === "/api/health") return health();
    requests.push(url);
    if (url.startsWith("/api/frame-stats")) return Response.json({ histogram: [1], minimum: 0, maximum: 0, mean: 0, standardDeviation: 0 });
    return new Response(new Blob([url]));
  });
  const { app, elements, context } = harness;
  const { viewport, nodes } = picturePreviewDom(harness);
  app.state.report = report;
  app.state.bytes = bytes;
  app.state.file = { name: "test_256x256_av1.ivf" };
  app.state.view = "frame";
  app.state.analysisMode = "predictions";
  app.state.overlay = { frames: [{ frameId: 1, blocks: [{ blockId: 1, x: 0, y: 0, width: 64, height: 64, plane: 0, mode: "inter", refs: [1], mv: [] }] }] };
  const settle = async () => { while (app.state.controllers.size) await new Promise(setImmediate); };
  vm.runInContext("selectFrame(1)", context);
  await settle();
  assert.equal(app.state.selection.id, 7);
  assert.match(viewport.innerHTML, /shown picture · Header OBU 7/);
  assert.match(viewport.innerHTML, /class="block-overlay"/);
  const shownUrl = app.state.previews.get("picture:7").url;
  for (const [obuId, displayIndex, name] of [[4, 8, "1"], [5, 4, "2"], [6, 2, "3"]]) {
    if (obuId === 4) await elements.get("structure-tree").querySelector(`[data-obu-id="${obuId}"]`).dispatch("click");
    else await nodes.get("#preview-picture").dispatch("change", { target: { value: String(obuId) } });
    await settle();
    assert.equal(app.state.selectedFrameId, 1);
    assert.equal(app.state.selection.id, obuId);
    assert.equal(requests.at(-1), `/api/preview?frame=${displayIndex}`);
    assert.match(viewport.innerHTML, new RegExp(`hidden picture ${name} · Header OBU ${obuId}`));
    assert.match(viewport.innerHTML, new RegExp(`<option value="${obuId}" selected>`));
    assert.match(viewport.innerHTML, /Block data unavailable for this picture/);
    assert.doesNotMatch(viewport.innerHTML, /class="block-overlay"/);
    assert.notEqual(app.state.previews.get(`picture:${obuId}`).url, shownUrl);
    assert.equal(vm.runInContext("referenceStateFor(1).obuId", context), obuId);
    assert.match(elements.get("timeline").nextSibling.innerHTML, new RegExp(`Viewing Frame 1 · hidden picture ${name}`));
    assert.doesNotMatch(elements.get("timeline").nextSibling.innerHTML, /Usage: \d+ inter/);
  }
  const details = nodes.get("#luma-details");
  details.open = true;
  await details.dispatch("toggle");
  await settle();
  assert.equal(requests.at(-1), "/api/frame-stats?frame=2");
  assert.match(details.markup, /Luma histogram/);
  let exported;
  context.downloadBlob = (_blob, filename) => { exported = filename; };
  await elements.get("png-button").dispatch("click");
  assert.equal(requests.at(-1), "/api/preview?frame=2");
  assert.match(exported, /frame-1.obu-6.png$/);
  const beforeReturn = requests.length;
  await nodes.get("#preview-picture").dispatch("change", { target: { value: "7" } });
  await settle();
  assert.equal(requests.length, beforeReturn, "shown picture reuses its own cache");
  assert.match(viewport.innerHTML, /class="block-overlay"/);
  assert.match(viewport.innerHTML, /shown picture · Header OBU 7/);
  assert.equal(app.state.analysisMode, "predictions");
  for (const preview of app.state.previews.values()) URL.revokeObjectURL(preview.url);
});

test("late hidden-picture previews cannot overwrite a newer selection and unmapped pictures stay unavailable", async (t) => {
  const bytes = await hiddenPictureSample(t);
  if (!bytes) return;
  const report = await analyzeGuiBuffer(bytes, "test_256x256_av1.ivf");
  const pending = [];
  const harness = await client(async (url, options) => url === "/api/health" ? health() : new Promise((resolve) => pending.push({ url, resolve, signal: options.signal })));
  const { app, context } = harness;
  const { viewport } = picturePreviewDom(harness);
  Object.assign(app.state, { report, bytes, view: "frame", selectedFrameId: 1, selection: { kind: "obu", id: 4 } });
  const old = vm.runInContext("renderFramePreview()", context);
  vm.runInContext("selectPicture(5)", context);
  assert.equal(pending[0].signal.aborted, true);
  assert.deepEqual(pending.map(({ url }) => url), ["/api/preview?frame=8", "/api/preview?frame=4"]);
  pending[1].resolve(new Response(new Blob(["H2"])));
  while (app.state.controllers.size) await new Promise(setImmediate);
  pending[0].resolve(new Response(new Blob(["late H1"])));
  await old;
  assert.equal(app.state.previews.has("picture:4"), false);
  assert.equal(app.state.previews.get("picture:5").status, "ready");
  assert.match(viewport.innerHTML, /hidden picture 2 · Header OBU 5/);
  const hidden = vm.runInContext("pictureStateIndex().obus.get(4).picture", context);
  hidden.previewIndex = null;
  hidden.previewFrameId = null;
  vm.runInContext("selectPicture(4)", context);
  assert.equal(pending.length, 2, "an unmapped hidden picture must not request the shown preview");
  assert.match(viewport.innerHTML, /Preview unavailable for this picture/);
  assert.doesNotMatch(viewport.innerHTML, /<img|class="block-overlay"/);
  assert.match(viewport.innerHTML, /id="preview-picture"/);
  for (const preview of app.state.previews.values()) URL.revokeObjectURL(preview.url);
});

test("public UI templates avoid inline style attributes blocked by CSP style-src 'self'", async () => {
  const roots = [
    new URL("../public/", import.meta.url),
    new URL("../public/codecs/", import.meta.url),
  ];
  for (const directory of roots) {
    for (const file of await readdir(directory)) {
      if (!/\.(html|js)$/.test(file)) continue;
      const source = await readFile(new URL(file, directory), "utf8");
      const nonCommentLines = source.split("\n").filter((line) => !line.trimStart().startsWith("//"));
      assert.doesNotMatch(
        nonCommentLines.join("\n"),
        /\bstyle\s*=\s*["']/,
        `${file} contains an inline HTML style attribute that CSP style-src 'self' will block; use CSSOM via applyDataStyles instead`,
      );
    }
  }
});

test("Frame preview Partition mode renders AV1 tile boundaries, tile badges, and toggle", async () => {
  const harness = await client(async () => health());
  const { app, context } = harness;
  const { viewport } = picturePreviewDom(harness);
  app.state.report = {
    source: { name: "tiles_2x2.ivf", format: "ivf", byteLength: 4096 },
    container: { width: 384, height: 256 },
    frames: [{
      frameId: 0,
      obuIds: [1],
      headerSummary: {
        frameWidth: 384,
        frameHeight: 256,
        frameTypeName: "KEY_FRAME",
        showFrame: true,
        uniformTiles: true,
        tileCols: 2,
        tileRows: 2,
        tileWidthsSb: [3, 3],
        tileHeightsSb: [2, 2],
      },
    }],
    obus: [{
      obuId: 1,
      frameId: 0,
      type: { code: 6, name: "OBU_FRAME" },
      byteRange: { start: 0, length: 100 },
      header: { size: 2 },
      syntaxNodeIds: [],
      frameHeaderSummary: {
        frameWidth: 384,
        frameHeight: 256,
        frameTypeName: "KEY_FRAME",
        showFrame: true,
        uniformTiles: true,
        tileCols: 2,
        tileRows: 2,
        tileWidthsSb: [3, 3],
        tileHeightsSb: [2, 2],
      },
      tileGroupSummary: {
        tileCols: 2,
        tileRows: 2,
        tiles: [
          { tileNum: 0, tileRow: 0, tileCol: 0, tileSize: 1299 },
          { tileNum: 1, tileRow: 0, tileCol: 1, tileSize: 840 },
          { tileNum: 2, tileRow: 1, tileCol: 0, tileSize: 342 },
          { tileNum: 3, tileRow: 1, tileCol: 1, tileSize: 1089 },
        ],
      },
    }],
    syntaxNodes: [{ nodeId: 0, path: "sequence_header.use_128x128_superblock", value: 0 }],
    diagnostics: [],
    summary: { frameCount: 1, obuCount: 1, errorCount: 0, warningCount: 0 },
  };
  app.state.selectedFrameId = 0;
  app.state.view = "frame";
  app.state.analysisMode = "coding-flow";
  app.state.overlayLayer = "partition";
  app.state.overlay = {
    schemaVersion: 1,
    producer: "test",
    features: ["partition"],
    frames: [{ frameId: 0, width: 384, height: 256, blocks: [{ blockId: 0, x: 0, y: 0, width: 64, height: 64, plane: 0, partition: "PARTITION_NONE" }] }],
  };
  app.state.previews.set("picture:1", { status: "ready", url: "blob:tiles-test" });
  context.BlockOverlayRenderer = class {
    render() {}
    destroy() {}
  };
  context.requestAnimationFrame = (cb) => { cb(); return 1; };
  context.cancelAnimationFrame = () => {};
  context.attachPreviewPan = () => ({ zoomTo() {}, reset() {} });
  await vm.runInContext("renderFramePreview()", context);
  assert.match(viewport.innerHTML, /class="tile-grid "/);
  assert.match(viewport.innerHTML, /<line x1="192" y1="0" x2="192" y2="256"><\/line>/);
  assert.match(viewport.innerHTML, /<line x1="0" y1="128" x2="384" y2="128"><\/line>/);
  assert.match(viewport.innerHTML, /class="tile-badges "/);
  assert.match(viewport.innerHTML, /T0 · 1\.3 KiB/);
  assert.match(viewport.innerHTML, /T1 · 840 B/);
  assert.match(viewport.innerHTML, /T2 · 342 B/);
  assert.match(viewport.innerHTML, /T3 · 1\.1 KiB/);
  assert.match(viewport.innerHTML, /id="tile-grid-toggle"[^>]*checked/);
  assert.match(viewport.innerHTML, /Tile grid \(2×2\)/);
  assert.doesNotMatch(viewport.innerHTML, /\bstyle=/);
});

test("H.264 B-frame previews and block requests use presentation order in lazy windows", async () => {
  const { app, context } = await client(async () => health());
  Object.assign(app.state, {
    mediaSessionId: "session-test",
    selectedFrameId: 1,
    report: {
      source: { codec: "h264" },
      frames: [
        { frameId: 0, decodeIndex: 0, pts: "300", windowId: "w1", windowLoaded: true, localFrameIndex: 0, headerSummary: { showFrame: true } },
        { frameId: 1, decodeIndex: 1, pts: "100", windowId: "w1", windowLoaded: true, localFrameIndex: 1, headerSummary: { showFrame: true } },
        { frameId: 2, decodeIndex: 2, pts: "200", windowId: "w1", windowLoaded: true, localFrameIndex: 2, headerSummary: { showFrame: true } },
      ],
      obus: [], syntaxNodes: [],
    },
  });
  assert.equal(vm.runInContext("picturePreviewTarget().requestFrameIndex", context), 0);
  app.state.selectedFrameId = 0;
  assert.equal(vm.runInContext("picturePreviewTarget().requestFrameIndex", context), 2);
  app.state.selectedFrameId = 2;
  assert.equal(vm.runInContext("picturePreviewTarget().requestFrameIndex", context), 1);
  app.state.mediaSessionId = null;
  app.state.selectedFrameId = 1;
  assert.equal(vm.runInContext("picturePreviewTarget().requestFrameIndex", context), 0);
});

test("H.264 GUI renders multi-slice 16x16 MB partition, MV fetch, Top-Down SPS/PPS/Slice Inspector, and factual RC", async () => {
  const fetchedUrls = [];
  const harness = await client(async (url) => {
    fetchedUrls.push(url);
    if (url === "/api/health") return Response.json({ capabilities: { framePreview: true, containerAnalysis: true } });
    return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } });
  });
  const { app, context, elements } = harness;
  const { viewport } = picturePreviewDom(harness);
  app.state.file = { name: "wide_h264.mp4" };
  app.state.bytes = new Uint8Array([0, 0, 0, 1, 0x67]);
  app.state.report = {
    source: { name: "wide_h264.mp4", format: "mp4", codec: "h264", size: 8192 },
    container: { codec: "h264", width: 384, height: 128 },
    frames: [{
      frameId: 0,
      decodeIndex: 0,
      timestamp: 0,
      declaredSize: 4096,
      obuIds: [0, 1, 2, 3],
      headerSummary: {
        frameWidth: 384,
        frameHeight: 128,
        frameTypeName: "IDR",
        showFrame: true,
        codingUnitSize: 16,
        mbCols: 24,
        mbRows: 8,
        baseQp: 24,
        slices: [
          { sliceIndex: 0, sliceType: "I", firstMbInSlice: 0, sliceQp: 24, obuId: 2, byteSize: 2048 },
          { sliceIndex: 1, sliceType: "I", firstMbInSlice: 96, sliceQp: 25, obuId: 3, byteSize: 2048 },
        ],
      },
    }],
    obus: [
      { obuId: 0, frameId: 0, type: { code: 7, name: "SPS" }, byteRange: { start: 0, length: 24 }, header: {}, syntaxStatus: "parsed" },
      { obuId: 1, frameId: 0, type: { code: 8, name: "PPS" }, byteRange: { start: 24, length: 8 }, header: {}, syntaxStatus: "parsed" },
      {
        obuId: 2, frameId: 0, type: { code: 5, name: "IDR_SLICE" }, byteRange: { start: 32, length: 2048 }, header: {}, syntaxStatus: "parsed",
        frameHeaderSummary: {
          frameWidth: 384, frameHeight: 128, frameTypeName: "IDR", showFrame: true,
          codingUnitSize: 16, mbCols: 24, mbRows: 8, baseQp: 24,
          slices: [
            { sliceIndex: 0, sliceType: "I", firstMbInSlice: 0, sliceQp: 24, obuId: 2, byteSize: 2048 },
            { sliceIndex: 1, sliceType: "I", firstMbInSlice: 96, sliceQp: 25, obuId: 3, byteSize: 2048 },
          ],
        },
      },
      { obuId: 3, frameId: 0, type: { code: 5, name: "IDR_SLICE" }, byteRange: { start: 2080, length: 2048 }, header: {}, syntaxStatus: "parsed" },
    ],
    syntaxNodes: [
      { nodeId: 0, obuId: 0, path: "sps.profile_idc", value: 100, coding: "u(8)" },
      { nodeId: 1, obuId: 1, path: "pps.pic_init_qp_minus26", value: -2, coding: "se(v)" },
      { nodeId: 2, obuId: 2, path: "slice_header.slice_qp", value: 24, coding: "inferred" },
    ],
    diagnostics: [],
    summary: { frameCount: 1, obuCount: 4, errorCount: 0, warningCount: 0 },
  };
  app.state.selectedFrameId = 0;
  app.state.selection = { kind: "obu", id: 2 };
  app.state.view = "frame";
  app.state.analysisMode = "coding-flow";
  app.state.previews.set("picture:2", { status: "ready", url: "blob:h264-frame" });
  context.requestAnimationFrame = (cb) => { cb(); return 1; };
  context.cancelAnimationFrame = () => {};
  context.attachPreviewPan = () => Object.assign(() => {}, { zoomTo() {}, reset() {} });

  await vm.runInContext("renderFramePreview()", context);
  assert.match(viewport.innerHTML, /16×16 MB grid/);
  assert.match(viewport.innerHTML, /class="slice-grid "/);
  assert.match(viewport.innerHTML, /S0 · I · QP 24/);
  assert.match(viewport.innerHTML, /S1 · I · QP 25/);
  assert.doesNotMatch(viewport.innerHTML, /\bstyle=/);

  // Top-Down Inspector renders SPS -> PPS -> Slice Header
  vm.runInContext("renderInspector(state.report.obus[2], null, null)", context);
  const inspectorHtml = elements.get("inspector").innerHTML;
  assert.match(inspectorHtml, /SPS/);
  assert.match(inspectorHtml, /PPS/);
  assert.match(inspectorHtml, /Slice Header/);
  assert.match(inspectorHtml, /NALU 2/);

  // Overview Rate Control card stays strictly factual (Unknown + Base QP 24)
  app.state.view = "overview";
  vm.runInContext("renderViewport(state.report.obus[2], null)", context);
  assert.match(viewport.innerHTML, /Rate control mode<\/span><b>Unknown<\/b>/);
  assert.match(viewport.innerHTML, /Base QP<\/span><b>24<\/b>/);

  // Switching to Motion vectors requests FFmpeg codecview overlay
  app.state.view = "frame";
  app.state.analysisMode = "simple-motion";
  await vm.runInContext("renderFramePreview()", context);
  assert.ok(fetchedUrls.includes("/api/preview?frame=0&overlay=mv"));
});

test("H.265/HEVC and VP9 GUI render CTU/SB tile partitions, Top-Down Inspectors, and factual RC", async () => {
  const harness = await client(async () => health());
  const { app, context, elements } = harness;
  const { viewport } = picturePreviewDom(harness);
  context.requestAnimationFrame = (cb) => { cb(); return 1; };
  context.cancelAnimationFrame = () => {};
  context.attachPreviewPan = () => Object.assign(() => {}, { zoomTo() {}, reset() {} });

  // 1. HEVC (CTU=32, 2x2 tiles)
  app.state.file = { name: "tiles_hevc.mp4" };
  app.state.report = {
    source: { name: "tiles_hevc.mp4", format: "mp4", codec: "hevc", size: 4096 },
    container: { codec: "hevc", width: 256, height: 128 },
    frames: [{
      frameId: 0, decodeIndex: 0, timestamp: 0, declaredSize: 2048, obuIds: [0, 1, 2, 3],
      headerSummary: {
        frameWidth: 256, frameHeight: 128, frameTypeName: "IDR", showFrame: true,
        codingUnitSize: 32, ctuCols: 8, ctuRows: 4, baseQp: 28,
        tileCols: 2, tileRows: 2, tileWidthsSb: [4, 4], tileHeightsSb: [2, 2],
      },
    }],
    obus: [
      { obuId: 0, frameId: 0, type: { code: 32, name: "VPS_NUT" }, byteRange: { start: 0, length: 24 }, header: {}, syntaxStatus: "parsed" },
      { obuId: 1, frameId: 0, type: { code: 33, name: "SPS_NUT" }, byteRange: { start: 24, length: 32 }, header: {}, syntaxStatus: "parsed" },
      { obuId: 2, frameId: 0, type: { code: 34, name: "PPS_NUT" }, byteRange: { start: 56, length: 12 }, header: {}, syntaxStatus: "parsed" },
      {
        obuId: 3, frameId: 0, type: { code: 19, name: "IDR_W_RADL" }, byteRange: { start: 68, length: 2000 }, header: {}, syntaxStatus: "parsed",
        frameHeaderSummary: {
          frameWidth: 256, frameHeight: 128, frameTypeName: "IDR", showFrame: true,
          codingUnitSize: 32, ctuCols: 8, ctuRows: 4, baseQp: 28,
          tileCols: 2, tileRows: 2, tileWidthsSb: [4, 4], tileHeightsSb: [2, 2],
        },
      },
    ],
    syntaxNodes: [
      { nodeId: 0, obuId: 0, path: "vps.vps_max_layers_minus1", value: 0, coding: "u(6)" },
      { nodeId: 1, obuId: 1, path: "sps.ctu_size", value: 32, coding: "inferred" },
      { nodeId: 2, obuId: 2, path: "pps.tiles_enabled_flag", value: 1, coding: "u(1)" },
      { nodeId: 3, obuId: 3, path: "slice_header.slice_qp", value: 28, coding: "inferred" },
    ],
    diagnostics: [],
    summary: { frameCount: 1, obuCount: 4, errorCount: 0, warningCount: 0 },
  };
  app.state.selectedFrameId = 0;
  app.state.selection = { kind: "obu", id: 3 };
  app.state.view = "frame";
  app.state.analysisMode = "coding-flow";
  app.state.previews.set("picture:3", { status: "ready", url: "blob:hevc-frame" });
  await vm.runInContext("renderFramePreview()", context);
  assert.match(viewport.innerHTML, /32×32 CTU grid/);
  assert.match(viewport.innerHTML, /class="tile-grid "/);
  assert.match(viewport.innerHTML, /Tile grid \(2×2\)/);
  assert.doesNotMatch(viewport.innerHTML, /\bstyle=/);
  vm.runInContext("renderInspector(state.report.obus[3], null, null)", context);
  assert.match(elements.get("inspector").innerHTML, /VPS/);
  assert.match(elements.get("inspector").innerHTML, /SPS/);
  assert.match(elements.get("inspector").innerHTML, /PPS/);
  assert.match(elements.get("inspector").innerHTML, /Slice Segment Header/);

  // 2. VP9 (64x64 SB, 2x1 tiles)
  app.state.file = { name: "tiles_vp9.ivf" };
  app.state.report = {
    source: { name: "tiles_vp9.ivf", format: "ivf", codec: "vp9", size: 4096 },
    container: { codec: "VP90", width: 256, height: 128 },
    frames: [{
      frameId: 0, decodeIndex: 0, timestamp: 0, declaredSize: 1800, obuIds: [0],
      headerSummary: {
        frameWidth: 256, frameHeight: 128, frameTypeName: "KEY_FRAME", showFrame: true,
        profile: 0, bitDepth: 8, baseQIdx: 96, codingUnitSize: 64,
        tileCols: 2, tileRows: 1, tileColsLog2: 1, tileRowsLog2: 0,
        tileWidthsSb: [2, 2], tileHeightsSb: [2],
      },
    }],
    obus: [{
      obuId: 0, frameId: 0, type: { code: 0, name: "VP9_FRAME" }, byteRange: { start: 32, length: 1800 }, header: {}, syntaxStatus: "parsed",
      frameHeaderSummary: {
        frameWidth: 256, frameHeight: 128, frameTypeName: "KEY_FRAME", showFrame: true,
        profile: 0, bitDepth: 8, baseQIdx: 96, codingUnitSize: 64,
        tileCols: 2, tileRows: 1, tileColsLog2: 1, tileRowsLog2: 0,
        tileWidthsSb: [2, 2], tileHeightsSb: [2],
      },
    }],
    syntaxNodes: [
      { nodeId: 0, obuId: 0, path: "vp9_uncompressed_header.base_q_idx", value: 96, coding: "f(8)" },
      { nodeId: 1, obuId: 0, path: "vp9_uncompressed_header.tile_cols_log2", value: 1, coding: "u(1)" },
    ],
    diagnostics: [],
    summary: { frameCount: 1, obuCount: 1, errorCount: 0, warningCount: 0 },
  };
  app.state.selectedFrameId = 0;
  app.state.selection = { kind: "obu", id: 0 };
  app.state.view = "frame";
  app.state.analysisMode = "coding-flow";
  app.state.previews.set("picture:0", { status: "ready", url: "blob:vp9-frame" });
  await vm.runInContext("renderFramePreview()", context);
  assert.match(viewport.innerHTML, /64×64 SB grid/);
  assert.match(viewport.innerHTML, /class="tile-grid "/);
  assert.match(viewport.innerHTML, /Tile grid \(2×1\)/);
  assert.doesNotMatch(viewport.innerHTML, /\bstyle=/);
  vm.runInContext("renderInspector(state.report.obus[0], null, null)", context);
  const vp9Insp = elements.get("inspector").innerHTML;
  assert.match(vp9Insp, /Frame &amp; Display/);
  assert.match(vp9Insp, /References &amp; 8-Slot DPB/);
  assert.match(vp9Insp, /Tile Layout/);
  assert.match(vp9Insp, /Uncompressed Header Syntax/);
  app.state.view = "overview";
  vm.runInContext("renderViewport(state.report.obus[0], null)", context);
  assert.match(viewport.innerHTML, /Rate control mode<\/span><b>Unknown<\/b>/);
  assert.match(viewport.innerHTML, /Base Q index<\/span><b>96<\/b>/);
});




test("H.264 timeline renders L0/L1 dependencies and POC-aware DPB tables", async () => {
  const { app, elements, context } = await multiFrameClient();
  app.state.report.source.codec = "h264";
  app.state.selectedFrameId = 2;
  const picture0 = { frameId: 0, obuId: 2, previewFrameId: 0, dpb: { poc: 0, referenceType: "short-term" } };
  const picture1 = { frameId: 1, obuId: 4, previewFrameId: 1, dpb: { poc: 4, referenceType: "short-term" } };
  const before = [picture0, picture1];
  context.referenceStateFor = () => ({
    codec: "h264", frameId: 2,
    picture: { frameId: 2, obuId: 9, hidden: false },
    summary: {
      frameTypeName: "B", picOrderCnt: 2, dpbSlotCount: 2, refreshFrameFlags: 0,
      referenceListNames: ["L0[0]", "L1[0]"], referenceFrameIds: [0, 1], referenceSlotIndices: [0, 1],
    },
    bindings: [
      { reference: null, listName: "L0[0]", direction: "forward", slot: 0, frameId: 0, picture: picture0 },
      { reference: null, listName: "L1[0]", direction: "backward", slot: 1, frameId: 1, picture: picture1 },
    ],
    before, after: before.slice(),
  });
  app.state.overlay = { frames: [{ frameId: 2, blocks: [{ mode: "inter", refs: [0, 1] }] }] };
  const timeline = elements.get("timeline");
  const track = new timeline.constructor(), svg = new timeline.constructor();
  track.getBoundingClientRect = () => ({ left: 20, width: 270 });
  const originalQuery = timeline.querySelector.bind(timeline);
  timeline.querySelector = (selector) => {
    if (selector === ".timeline-track") return track;
    if (selector === ".timeline-reference-arcs") return svg;
    const result = originalQuery(selector);
    if (result) result.getBoundingClientRect = () => ({ left: 20 + Number(result.dataset.frameId) * 90, width: 86 });
    return result;
  };
  context.requestAnimationFrame = (callback) => { callback(); return 1; };
  context.cancelAnimationFrame = () => {};
  vm.runInContext("renderTimeline()", context);
  const map = elements.get("timeline").nextSibling;
  assert.match(map.innerHTML, /Reference lists · active entries/);
  assert.match(map.innerHTML, /L0\[0\]/);
  assert.match(map.innerHTML, /L1\[0\]/);
  assert.match(map.innerHTML, /DPB · 2 storage slots/);
  assert.match(map.innerHTML, /POC 0 · short-term/);
  assert.match(map.innerHTML, /1 L0 blocks/);
  assert.match(map.innerHTML, /1 L1 blocks/);
  assert.match(svg.innerHTML, /F0 · L0/);
  assert.match(svg.innerHTML, /F1 · L1/);
  assert.equal((svg.innerHTML.match(/marker-end=/g) ?? []).length, 2);
});


test("lazy window preview mapping includes overlapping pre-roll frames", async () => {
  const { context, app } = await client(async (url) => url === "/api/health" ? health() : Response.json({}));
  const frames = Array.from({ length: 65 }, (_, frameId) => ({
    frameId,
    decodeIndex: frameId,
    pts: String(frameId * 256),
    declaredSize: 10,
    sampleRange: { start: frameId * 100, length: 10 },
    payloadRange: { start: frameId * 100, length: 10 },
    windowId: frameId < 30 ? "w0" : null,
    windowLoaded: frameId < 30,
    obuIds: [],
  }));
  app.state.mediaSessionId = "session";
  app.state.report = { source: { codec: "h264" }, frames, obus: [], syntaxNodes: [] };
  context.payload = {
    windowId: "w1",
    startFrame: 0,
    frames: frames.map((frame, localFrameIndex) => ({
      frameId: localFrameIndex,
      pts: frame.pts,
      headerSummary: { showFrame: true, picOrderCnt: localFrameIndex },
      sampleRange: { start: localFrameIndex * 20, length: 10 },
      payloadRange: { start: localFrameIndex * 20, length: 10 },
    })),
    obus: [],
    syntaxNodes: [],
  };
  vm.runInContext("mergeSessionWindowPayload(payload)", context);
  assert.equal(vm.runInContext("frameMediaLocation(31).localPreviewIndex", context), 31);
  assert.equal(vm.runInContext("frameMediaLocation(36).localPreviewIndex", context), 36);
  assert.equal(app.state.mediaWindows.get("w1").length, 65);
  assert.deepEqual(app.state.report.frames[31].sampleRange, { start: 3100, length: 10 });
  assert.deepEqual(app.state.report.frames[31].clipSampleRange, { start: 620, length: 10 });
});


test("selecting a later lazy frame refreshes Structure Overview with that frame's units", async () => {
  const result = await multiFrameClient(60);
  const { app, context, elements } = result;
  app.state.mediaSessionId = "lazy-session";
  app.state.report.source.codec = "h264";
  app.state.report.lazyWindow = { enabled: true, loadedFrames: 30, loadedRanges: [[0, 29]] };
  for (const frame of app.state.report.frames) {
    frame.windowLoaded = frame.frameId < 30;
    if (frame.frameId >= 30) {
      frame.windowId = null;
      frame.obuIds = [];
      frame.headerSummary = { showFrame: true, frameTypeName: "INTER_FRAME" };
    }
  }
  context.fetch = async (url) => {
    if (!String(url).includes("/api/session-window")) return health();
    const localFrames = app.state.report.frames.slice(30).map((frame, index) => ({
      ...frame,
      frameId: index,
      obuIds: [index],
      headerSummary: {
        showFrame: true,
        frameTypeName: index === 0 ? "IDR" : "P",
        referenceListNames: index > 0 ? ["L0[0]"] : [],
        referenceSlotIndices: index > 0 ? [0] : [],
        referenceFrameIds: index > 0 ? [index - 1] : [],
        dpbSlotCount: 1,
        dpbBefore: index > 0 ? [{ frameId: index - 1, poc: index - 1 }] : [null],
        dpbAfter: [{ frameId: index, poc: index }],
      },
      sampleRange: { start: index * 20, length: 10 },
      payloadRange: { start: index * 20, length: 10 },
    }));
    const obus = localFrames.map((frame) => ({
      obuId: frame.frameId,
      frameId: frame.frameId,
      type: { code: 6, name: "frame" },
      byteRange: { start: frame.frameId * 20, length: 10 },
      headerRange: { start: frame.frameId * 20, length: 2 },
      payloadRange: { start: frame.frameId * 20 + 2, length: 8 },
      syntaxNodeIds: [],
      complete: true,
      frameHeaderSummary: frame.headerSummary,
    }));
    return Response.json({ windowId: "w1", startFrame: 30, frames: localFrames, obus, syntaxNodes: [] });
  };
  vm.runInContext("selectFrame(45)", context);
  for (let index = 0; index < 10 && app.state.loadingWindows.size; index += 1) await new Promise(setImmediate);
  assert.equal(app.state.report.frames[45].windowLoaded, true);
  assert.match(elements.get("structure-scope-label").textContent, /Frame 45/);
  assert.match(elements.get("structure-tree").innerHTML, /Frame 45/);
  assert.doesNotMatch(elements.get("structure-tree").innerHTML, /Frame 0 ·/);
  assert.equal(app.state.selection.kind, "obu");
  assert.equal(app.state.report.obus.find((obu) => obu.obuId === app.state.selection.id).frameId, 45);
  const referenceState = vm.runInContext("pictureStateIndex().frames.get(45)", context);
  assert.equal(referenceState.bindings[0].frameId, 44);
  assert.equal(referenceState.bindings[0].picture.frameId, 44);
  assert.equal(referenceState.before[0].frameId, 44);
});


test("Structure overview chart includes frames beyond the initial statistics window", async () => {
  const { app, context, elements } = await multiFrameClient(120);
  app.state.report.frameStatistics.points = app.state.report.frameStatistics.points.filter((point) => point.frameId < 30);
  app.state.selectedFrameId = 45;
  app.state.view = "overview";
  vm.runInContext("renderViewport(null, null)", context);
  const chart = elements.get("viewport-content").innerHTML;
  assert.match(chart, /data-overview-frame="45"/);
  assert.match(chart, /data-overview-frame="59"/);
  assert.match(chart, /data-overview-frame="0"/);
  assert.match(chart, /class="chart-scroll"/);
  assert.match(chart, /<span><\/span><\/button>/);
});
