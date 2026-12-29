import assert from "node:assert/strict";
import test from "node:test";

import { getCodecDescriptor, listCodecs } from "../src/codecs/registry.js";
import { readEnv } from "../src/env.js";
import { analyzeFrameStatistics } from "../src/frame-statistics.js";
import { createGuiServer } from "../src/gui-server.js";
import { parseHeaderTrace } from "../src/header-trace.js";
import { computeTileGridLayout, resolveTileSummary } from "../public/preview-model.js";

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

test("computeTileGridLayout computes exact pixel boundaries for uniform and non-uniform AV1 tiles", () => {
  const uniform = computeTileGridLayout(
    { uniformTiles: true, tileWidthsSb: [3, 3], tileHeightsSb: [2, 2] },
    384,
    256,
    64,
    { tileByteSizes: new Map([[0, 120], [1, 140], [2, 95], [3, 110]]) },
  );
  assert.equal(uniform.tileCols, 2);
  assert.equal(uniform.tileRows, 2);
  assert.equal(uniform.tileCount, 4);
  assert.deepEqual(uniform.verticalLines, [192]);
  assert.deepEqual(uniform.horizontalLines, [128]);
  assert.equal(uniform.tiles[0].x, 0);
  assert.equal(uniform.tiles[0].byteSize, 120);
  assert.equal(uniform.tiles[3].x, 192);
  assert.equal(uniform.tiles[3].y, 128);
  assert.equal(uniform.tiles[3].byteSize, 110);

  const nonUniform = computeTileGridLayout(
    { uniformTiles: false, tileWidthsSb: [2, 1, 3], tileHeightsSb: [1, 2] },
    384,
    192,
    64,
  );
  assert.deepEqual(nonUniform.verticalLines, [128, 192]);
  assert.deepEqual(nonUniform.horizontalLines, [64]);
  assert.equal(nonUniform.tiles.length, 6);

  const fallback = computeTileGridLayout({ tileCols: 2, tileRows: 2 }, 320, 240, 64);
  assert.equal(fallback.tileCols, 2);
  assert.equal(fallback.tileRows, 2);
  assert.deepEqual(fallback.verticalLines, [192]);
  assert.deepEqual(fallback.horizontalLines, [128]);
});

test("resolveTileSummary resolves tile layout and byte sizes across show_existing_frame references", () => {
  const report = {
    frames: [
      { frameId: 0, obuIds: [1], headerSummary: { showFrame: false, tileCols: 2, tileRows: 1, tileWidthsSb: [2, 2], tileHeightsSb: [2] } },
      { frameId: 1, obuIds: [2], headerSummary: { showExistingFrame: true, referenceFrameIds: [0] } },
    ],
    obus: [
      {
        obuId: 1,
        frameHeaderSummary: { showFrame: false, tileCols: 2, tileRows: 1, tileWidthsSb: [2, 2], tileHeightsSb: [2] },
        tileGroupSummary: { tiles: [{ tileNum: 0, codedDataRange: { length: 300 } }, { tileNum: 1, codedDataRange: { length: 420 } }] },
      },
      {
        obuId: 2,
        frameHeaderSummary: { showExistingFrame: true, referenceFrameIds: [0] },
      },
    ],
  };
  const resolved = resolveTileSummary(report, report.frames[1], report.frames[1].headerSummary);
  assert.deepEqual(resolved.summary.tileWidthsSb, [2, 2]);
  assert.equal(resolved.tileByteSizes.get(0), 300);
  assert.equal(resolved.tileByteSizes.get(1), 420);
});
