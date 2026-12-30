import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  buildBlocksFromH264MbDebug,
  parseFfmpegH264MbDebug,
} from "../src/codecs/h264-block-inspector.js";
import { inspectFrameBlocks } from "../src/block-inspector.js";
import { createContainerFileSnapshotInput } from "../src/container-file-indexer.js";
import { createFileSnapshotInput } from "../src/file-indexer.js";
import { InputFormat } from "../src/model.js";
import { resolveGuiNativeWorkers } from "../src/native-worker-discovery.js";
import { startGuiServer } from "../src/gui-server.js";

function hasFfmpeg() {
  return spawnSync("ffmpeg", ["-version"], { encoding: "utf8" }).status === 0;
}

test("parseFfmpegH264MbDebug and buildBlocksFromH264MbDebug extract real H.264 partitions, modes, and QPs", () => {
  const sampleLog = [
    "[h264 @ 0x1] New frame, type: I",
    "[h264 @ 0x1] 22i  24I  ",
    "[h264 @ 0x1] 26I  20P  ",
    "[h264 @ 0x1] New frame, type: P",
    "[h264 @ 0x1] 25>- 27>| ",
    "[h264 @ 0x1] 28>+ 24S  ",
  ].join("\n");

  const parsed = parseFfmpegH264MbDebug(sampleLog);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].frameType, "I");
  assert.equal(parsed[1].frameType, "P");

  const iFrame = buildBlocksFromH264MbDebug(parsed[0], { width: 32, height: 32, frameIndex: 0 });
  assert.equal(iFrame.codec, "h264");
  assert.equal(iFrame.qpMax, 51);
  // 16 (4x4 for 'i') + 1 (I_16x16) + 1 (I_16x16) + 1 (I_PCM) = 19 blocks
  assert.equal(iFrame.blocks.length, 19);
  assert.equal(iFrame.blocks.filter((b) => b.width === 4 && b.height === 4).length, 16);
  assert.ok(iFrame.blocks.some((b) => b.intraMode === "I_PCM"));

  const pFrame = buildBlocksFromH264MbDebug(parsed[1], { width: 32, height: 32, frameIndex: 1 });
  // 2 (16x8 for '>-') + 2 (8x16 for '>|') + 4 (8x8 for '>+') + 1 (16x16 for 'S') = 9 blocks
  assert.equal(pFrame.blocks.length, 9);
  assert.equal(pFrame.blocks.filter((b) => b.width === 16 && b.height === 8).length, 2);
  assert.equal(pFrame.blocks.filter((b) => b.width === 8 && b.height === 16).length, 2);
  assert.equal(pFrame.blocks.filter((b) => b.width === 8 && b.height === 8).length, 4);
  assert.equal(pFrame.blocks.filter((b) => b.mode === "skip").length, 1);
});

test("POST /api/block-inspect returns real decoded blocks for H.264, H.265/HEVC, and VP9", async (t) => {
  if (!hasFfmpeg()) {
    t.skip("ffmpeg unavailable");
    return;
  }
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ova-multicodec-blk-"));
  const resolved = await resolveGuiNativeWorkers({});
  const gui = await startGuiServer({ host: "127.0.0.1", port: 0 });
  const baseUrl = gui.url;

  try {
    // 1. H.264 MP4 (always works via native inspector OR FFmpeg CLI fallback)
    const h264Path = path.join(tmp, "sample_h264.mp4");
    const h264Enc = spawnSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=15:duration=0.6",
      "-pix_fmt", "yuv420p",
      "-c:v", "libx264", "-profile:v", "high", "-g", "10", "-bf", "2",
      h264Path,
    ], { encoding: "utf8" });
    if (h264Enc.status === 0) {
      const buf = await readFile(h264Path);
      const res = await fetch(`${baseUrl}/api/block-inspect?frame=2&codec=h264&width=160&height=120`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: buf,
      });
      const rawText = await res.text();
      assert.equal(res.status, 200, `Expected 200 from /api/block-inspect, got ${res.status}: ${rawText}`);
      const data = JSON.parse(rawText);
      assert.equal(data.codec, "h264");
      assert.equal(data.qpMax, 51);
      assert.ok(data.blocks.length > 0);
      for (const blk of data.blocks) {
        assert.ok(blk.x >= 0 && blk.y >= 0 && blk.x + blk.width <= 160 && blk.y + blk.height <= 120);
      }
      // Verify real sub-MB partitioning exists (not just a fake uniform 16x16 grid)
      const uniqueSizes = new Set(data.blocks.map((b) => `${b.width}x${b.height}`));
      assert.ok(uniqueSizes.size >= 2, `expected real H.264 sub-MB partition diversity, got ${[...uniqueSizes]}`);
    }

    // 2. HEVC MP4 (when ova_hevc_inspector is built)
    if (resolved.hevcInspectorExecutable) {
      const hevcPath = path.join(tmp, "sample_hevc.mp4");
      const hevcEnc = spawnSync("ffmpeg", [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=15:duration=0.4",
        "-c:v", "libx265", "-g", "10", "-x265-params", "log-level=error",
        hevcPath,
      ], { encoding: "utf8" });
      if (hevcEnc.status === 0) {
        const buf = await readFile(hevcPath);
        const data = await inspectFrameBlocks(buf, 2, {
          codec: "hevc",
          hevcInspectorPath: resolved.hevcInspectorExecutable,
        });
        assert.equal(data.codec, "hevc");
        assert.equal(data.qpMax, 51);
        assert.ok(data.blocks.length > 0);
        const uniqueSizes = new Set(data.blocks.map((b) => `${b.width}x${b.height}`));
        assert.ok(uniqueSizes.size >= 2, `expected real HEVC CU/PU partition diversity, got ${[...uniqueSizes]}`);
      }
    }

    // 3. VP9 WebM (when ova_vp9_inspector is built)
    if (resolved.vp9InspectorExecutable) {
      const vp9Path = path.join(tmp, "sample_vp9.webm");
      const vp9Enc = spawnSync("ffmpeg", [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=15:duration=0.4",
        "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8",
        vp9Path,
      ], { encoding: "utf8" });
      if (vp9Enc.status === 0) {
        const buf = await readFile(vp9Path);
        const data = await inspectFrameBlocks(buf, 2, {
          codec: "vp9",
          vp9InspectorPath: resolved.vp9InspectorExecutable,
        });
        assert.equal(data.codec, "vp9");
        assert.equal(data.qpMax, 255);
        assert.ok(data.blocks.length > 0);
        const uniqueSizes = new Set(data.blocks.map((b) => `${b.width}x${b.height}`));
        assert.ok(uniqueSizes.size >= 2, `expected real VP9 partition diversity, got ${[...uniqueSizes]}`);
      }
    }
  } finally {
    await new Promise((resolve) => gui.server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});

test("container file indexer preserves H.264/HEVC frames when packet.pos is missing or -1 and skips AV1-only MKV block parsing", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ova-nonav1-idx-"));
  const mkvPath = path.join(tmp, "compressed_h265.mkv");
  await writeFile(mkvPath, Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(128)]));
  try {
    const snap = await createContainerFileSnapshotInput(mkvPath, InputFormat.MATROSKA, {
      probe: async () => ({
        streams: [{ index: 0, codec_name: "hevc", width: 1920, height: 1080, time_base: "1/1000" }],
        packets: [
          { stream_index: 0, pts: 0, dts: 0, duration: 40, pos: "-1", size: "4096", flags: "K__" },
          { stream_index: 0, pts: 40, dts: 40, duration: 40, size: "1024", flags: "___" },
          { stream_index: 0, pts: 80, dts: 80, duration: 40, pos: "64", size: "64", flags: "___" },
        ],
      }),
    });
    const frames = [];
    const obus = [];
    for await (const frame of snap.collections.frames) frames.push(frame);
    for await (const obu of snap.collections.obus) obus.push(obu);
    const header = snap.header();
    assert.equal(frames.length, 3);
    assert.equal(obus.length, 3);
    assert.equal(header.summary.frameCount, 3);
    assert.equal(header.summary.obuCount, 3);
    assert.equal(header.summary.errorCount, 0);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("createFileSnapshotInput indexes raw Annex-B H.264 and HEVC bitstreams without falling back to AV1 OBU scanning", async (t) => {
  if (!hasFfmpeg()) {
    t.skip("ffmpeg unavailable");
    return;
  }
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ova-annexb-idx-"));
  const h264Path = path.join(tmp, "sample.h264");
  const hevcPath = path.join(tmp, "sample.hevc");
  try {
    const r1 = spawnSync("ffmpeg", [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", "testsrc2=size=128x96:rate=25:duration=0.4",
      "-c:v", "libx264", "-f", "h264", h264Path,
    ]);
    assert.equal(r1.status, 0);
    const s1 = await createFileSnapshotInput(h264Path, { sourceName: "sample.h264" });
    let f1 = 0;
    let u1 = 0;
    for await (const _ of s1.collections.frames) f1 += 1;
    for await (const _ of s1.collections.obus) u1 += 1;
    assert.ok(f1 >= 8, `expected >= 8 H.264 Annex-B frames, got ${f1}`);
    assert.equal(u1, f1);

    const r2 = spawnSync("ffmpeg", [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", "testsrc2=size=128x96:rate=25:duration=0.4",
      "-c:v", "libx265", "-x265-params", "log-level=error", "-f", "hevc", hevcPath,
    ]);
    if (r2.status === 0) {
      const s2 = await createFileSnapshotInput(hevcPath, { sourceName: "sample.hevc" });
      let f2 = 0;
      let u2 = 0;
      for await (const _ of s2.collections.frames) f2 += 1;
      for await (const _ of s2.collections.obus) u2 += 1;
      assert.ok(f2 >= 8, `expected >= 8 HEVC Annex-B frames, got ${f2}`);
      assert.equal(u2, f2);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("POST /api/analyze-stream creates a disk-backed media session for preview, thumbnails, luma stats, and block inspection", async (t) => {
  if (!hasFfmpeg()) {
    t.skip("ffmpeg unavailable");
    return;
  }
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ova-stream-session-"));
  const gui = await startGuiServer({ host: "127.0.0.1", port: 0 });
  try {
    const mp4Path = path.join(tmp, "stream_h264.mp4");
    const enc = spawnSync("ffmpeg", [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", "testsrc2=size=192x128:rate=25:duration=0.4",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", mp4Path,
    ]);
    assert.equal(enc.status, 0);
    const bytes = await readFile(mp4Path);

    const res = await fetch(`${gui.url}/api/analyze-stream?name=stream_h264.mp4`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: bytes,
    });
    assert.equal(res.status, 200);
    const sessionId = res.headers.get("x-ova-media-session-id");
    assert.ok(sessionId && sessionId.length === 32, "expected media session ID header");
    const report = await res.json();
    assert.equal(report.source.name, "stream_h264.mp4");
    assert.equal(report.source.size, bytes.length);
    assert.ok(report.summary.frameCount >= 8);

    const prevRes = await fetch(`${gui.url}/api/preview?frame=0&session=${sessionId}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: "",
    });
    assert.equal(prevRes.status, 200);
    const png = Buffer.from(await prevRes.arrayBuffer());
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");

    const blkRes = await fetch(`${gui.url}/api/block-inspect?frame=0&codec=h264&width=192&height=128&session=${sessionId}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: "",
    });
    assert.equal(blkRes.status, 200);
    const blk = await blkRes.json();
    assert.equal(blk.codec, "h264");
    assert.ok(Array.isArray(blk.blocks) && blk.blocks.length > 0);

    const thumbRes = await fetch(`${gui.url}/api/thumbnails?count=4&width=96&session=${sessionId}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: "",
    });
    assert.equal(thumbRes.status, 200);
    const thumbs = await thumbRes.json();
    assert.ok(Array.isArray(thumbs.thumbnails) && thumbs.thumbnails.length > 0);

    const statsRes = await fetch(`${gui.url}/api/frame-stats?frame=0&session=${sessionId}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: "",
    });
    assert.equal(statsRes.status, 200);
    const stats = await statsRes.json();
    assert.ok(stats.sampleCount > 0);
  } finally {
    await new Promise((resolve) => gui.server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});

