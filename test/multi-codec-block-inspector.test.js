import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  buildBlocksFromH264MbDebug,
  parseFfmpegH264MbDebug,
} from "../src/codecs/h264-block-inspector.js";
import { inspectFrameBlocks } from "../src/block-inspector.js";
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
