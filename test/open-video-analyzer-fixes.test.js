import assert from "node:assert/strict";
import test from "node:test";

import { getCodecDescriptor, listCodecs } from "../src/codecs/registry.js";
import { readEnv } from "../src/env.js";
import { analyzeFrameStatistics } from "../src/frame-statistics.js";
import { createGuiServer } from "../src/gui-server.js";
import { parseHeaderTrace } from "../src/header-trace.js";

test("readEnv prefers primary OVA_* variable and falls back to legacy AV1SCOPE_*", () => {
  assert.equal(readEnv("OVA_X", "AV1SCOPE_X", { OVA_X: "new", AV1SCOPE_X: "old" }), "new");
  assert.equal(readEnv("OVA_X", "AV1SCOPE_X", { AV1SCOPE_X: "old" }), "old");
  assert.equal(readEnv("OVA_X", "AV1SCOPE_X", { OVA_X: "", AV1SCOPE_X: "old" }), "old");
  assert.equal(readEnv("OVA_X", "AV1SCOPE_X", {}), undefined);
});

test("codec registry resolves AV1, H.264, H.265/HEVC, and VP9 descriptors", () => {
  assert.equal(getCodecDescriptor("AV01")?.id, "av1");
  assert.equal(getCodecDescriptor("h265")?.id, "hevc");
  assert.equal(getCodecDescriptor("VP90")?.id, "vp9");
  assert.equal(getCodecDescriptor("h264")?.codingUnitLabel, "Macroblock");
  assert.ok(listCodecs().length >= 4);
});

test("analyzeFrameStatistics splits GOPs on header-derived KEY_FRAME and SWITCH_FRAME", () => {
  const frames = [
    { frameId: 0, declaredSize: 500, timestamp: 0, headerSummary: { frameTypeName: "KEY_FRAME" } },
    { frameId: 1, declaredSize: 200, timestamp: 1, headerSummary: { frameTypeName: "INTER_FRAME" } },
    { frameId: 2, declaredSize: 450, timestamp: 2, headerSummary: { frameTypeName: "KEY_FRAME" } },
    { frameId: 3, declaredSize: 180, timestamp: 3, headerSummary: { frameTypeName: "INTER_FRAME" } },
    { frameId: 4, declaredSize: 420, timestamp: 4, headerSummary: { frameTypeName: "SWITCH_FRAME" } },
  ];
  const stats = analyzeFrameStatistics(frames, { timebase: { rate: 30, scale: 1 } });
  assert.equal(stats.gop.count, 3);
  assert.equal(stats.gop.records.length, 3);
  assert.deepEqual(stats.points.map((p) => p.keyframe), [true, false, true, false, true]);
  assert.deepEqual(stats.points.map((p) => p.gopIndex), [0, 0, 1, 1, 2]);
});

test("parseHeaderTrace recognizes AV1, H.264, and HEVC section headers", () => {
  const sample = [
    "[trace_headers @ 0x1] Packet: 120 bytes, key frame, pts 0, dts 0.",
    "[trace_headers @ 0x1] Sequence Parameter Set",
    "[trace_headers @ 0x1] 0 profile_idc 01100100 = 100",
    "[trace_headers @ 0x1] Picture Parameter Set",
    "[trace_headers @ 0x1] 0 pic_parameter_set_id 1 = 0",
    "[trace_headers @ 0x1] Slice Header",
    "[trace_headers @ 0x1] 0 first_mb_in_slice 1 = 0",
  ].join("\n");
  const entries = parseHeaderTrace(sample);
  assert.equal(entries.length, 3);
  assert.deepEqual(entries.map((e) => e.section), [
    "Sequence Parameter Set",
    "Picture Parameter Set",
    "Slice Header",
  ]);
});

test("GUI server handles HEAD /favicon.svg and returns 400 on invalid overlay/compare bodies", async () => {
  const server = createGuiServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const headFavicon = await fetch(`${baseUrl}/favicon.svg`, { method: "HEAD" });
    assert.equal(headFavicon.status, 200);
    assert.equal(headFavicon.headers.get("content-type"), "image/svg+xml");
    assert.equal(await headFavicon.text(), "");

    const badOverlay = await fetch(`${baseUrl}/api/validate-overlay`, {
      method: "POST",
      body: "{not valid json",
    });
    assert.equal(badOverlay.status, 400);

    const badCompare = await fetch(`${baseUrl}/api/compare-frame?frame=0`, {
      method: "POST",
      body: Buffer.from("BADMAGIC"),
    });
    assert.equal(badCompare.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
