import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { InputFormat, Severity } from "../src/model.js";
import { probeMediaFilePackets } from "../src/media-probe.js";
import {
  analyzeVp9ContainerPackets,
  analyzeVp9Ivf,
  calcMaxLog2TileCols,
  calcMinLog2TileCols,
  computeVp9TileSizesSb,
  parseVp9Superframe,
  parseVp9UncompressedHeader,
} from "../src/codecs/vp9-parser.js";
import {
  buildVp9InspectorModel,
  computeVp9TileGridLayout,
  detectVp9RateControl,
} from "../public/codecs/vp9-view.js";

function hasFfmpegVp9() {
  const encoders = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" });
  const ffprobe = spawnSync("ffprobe", ["-version"], { encoding: "utf8" });
  return (
    encoders.status === 0 &&
    ffprobe.status === 0 &&
    /\blibvpx-vp9\b/.test(encoders.stdout ?? "")
  );
}

const FFMPEG_VP9_AVAILABLE = hasFfmpegVp9();

class BitWriter {
  #bits = [];

  writeBits(value, count) {
    for (let i = count - 1; i >= 0; i -= 1) {
      this.#bits.push((value >> i) & 1);
    }
  }

  writeSignedVp9(value, magBits) {
    const sign = value < 0 ? 1 : 0;
    this.writeBits(Math.abs(value), magBits);
    this.writeBits(sign, 1);
  }

  toBuffer() {
    while (this.#bits.length % 8 !== 0) this.#bits.push(0);
    const bytes = new Uint8Array(this.#bits.length / 8);
    for (let i = 0; i < this.#bits.length; i += 8) {
      let byte = 0;
      for (let b = 0; b < 8; b += 1) {
        byte = (byte << 1) | this.#bits[i + b];
      }
      bytes[i / 8] = byte;
    }
    return Buffer.from(bytes);
  }
}

function makeVp9IvfBuffer(framePayloads, { width = 576, height = 320, fourcc = "VP90", rate = 30, scale = 1 } = {}) {
  const header = Buffer.alloc(32);
  header.write("DKIF", 0, 4, "ascii");
  header.writeUInt16LE(0, 4);
  header.writeUInt16LE(32, 6);
  header.write(fourcc, 8, 4, "ascii");
  header.writeUInt16LE(width, 12);
  header.writeUInt16LE(height, 14);
  header.writeUInt32LE(rate, 16);
  header.writeUInt32LE(scale, 20);
  header.writeUInt32LE(framePayloads.length, 24);

  const chunks = [header];
  for (let i = 0; i < framePayloads.length; i += 1) {
    const fh = Buffer.alloc(12);
    fh.writeUInt32LE(framePayloads[i].length, 0);
    fh.writeBigUInt64LE(BigInt(i), 4);
    chunks.push(fh, framePayloads[i]);
  }
  return Buffer.concat(chunks);
}

function buildSyntheticVp9KeyFrame({
  profile = 0,
  tenOrTwelveBit = 0,
  colorSpace = 2,
  colorRange = 0,
  width = 576,
  height = 320,
  renderWidth = null,
  renderHeight = null,
  loopFilterLevel = 18,
  loopFilterSharpness = 2,
  baseQIdx = 96,
  deltaQYDc = -4,
  segmentationEnabled = false,
  tileColsLog2 = 1,
  tileRowsLog2 = 1,
  compressedHeaderBytes = 8,
} = {}) {
  const w = new BitWriter();
  w.writeBits(2, 2); // frame_marker
  w.writeBits(profile & 1, 1); // profile_low_bit
  w.writeBits((profile >> 1) & 1, 1); // profile_high_bit
  if (profile === 3) w.writeBits(0, 1); // reserved_zero
  w.writeBits(0, 1); // show_existing_frame
  w.writeBits(0, 1); // frame_type = KEY_FRAME
  w.writeBits(1, 1); // show_frame
  w.writeBits(0, 1); // error_resilient_mode

  // sync code
  w.writeBits(0x49, 8);
  w.writeBits(0x83, 8);
  w.writeBits(0x42, 8);

  // color_config
  if (profile >= 2) w.writeBits(tenOrTwelveBit, 1);
  w.writeBits(colorSpace, 3);
  if (colorSpace !== 7) {
    w.writeBits(colorRange, 1);
    if (profile === 1 || profile === 3) {
      w.writeBits(0, 1); // subsampling_x
      w.writeBits(0, 1); // subsampling_y
      w.writeBits(0, 1); // reserved_zero
    }
  } else if (profile === 1 || profile === 3) {
    w.writeBits(0, 1);
  }

  // frame_size & render_size
  w.writeBits(width - 1, 16);
  w.writeBits(height - 1, 16);
  if (renderWidth && renderHeight && (renderWidth !== width || renderHeight !== height)) {
    w.writeBits(1, 1);
    w.writeBits(renderWidth - 1, 16);
    w.writeBits(renderHeight - 1, 16);
  } else {
    w.writeBits(0, 1);
  }

  // common tail
  w.writeBits(1, 1); // refresh_frame_context
  w.writeBits(1, 1); // frame_parallel_decoding_mode
  w.writeBits(0, 2); // frame_context_idx

  // loop_filter_params
  w.writeBits(loopFilterLevel, 6);
  w.writeBits(loopFilterSharpness, 3);
  w.writeBits(1, 1); // loop_filter_delta_enabled
  w.writeBits(1, 1); // loop_filter_delta_update
  // 4 ref deltas: update [0]=+1, [1]=0, [2]=-1, [3]=skip
  w.writeBits(1, 1); w.writeSignedVp9(1, 6);
  w.writeBits(0, 1);
  w.writeBits(1, 1); w.writeSignedVp9(-1, 6);
  w.writeBits(0, 1);
  // 2 mode deltas: update [0]=-2, [1]=skip
  w.writeBits(1, 1); w.writeSignedVp9(-2, 6);
  w.writeBits(0, 1);

  // quantization_params
  w.writeBits(baseQIdx, 8);
  if (deltaQYDc !== 0) {
    w.writeBits(1, 1);
    w.writeSignedVp9(deltaQYDc, 4);
  } else {
    w.writeBits(0, 1);
  }
  w.writeBits(0, 1); // uv_dc
  w.writeBits(0, 1); // uv_ac

  // segmentation_params
  if (segmentationEnabled) {
    w.writeBits(1, 1); // segmentation_enabled
    w.writeBits(1, 1); // segmentation_update_map
    for (let i = 0; i < 7; i += 1) {
      w.writeBits(i === 0 ? 1 : 0, 1);
      if (i === 0) w.writeBits(128, 8);
    }
    w.writeBits(1, 1); // temporal_update
    for (let i = 0; i < 3; i += 1) w.writeBits(0, 1);
    w.writeBits(1, 1); // segmentation_update_data
    w.writeBits(1, 1); // abs_or_delta_update (Absolute)
    for (let seg = 0; seg < 8; seg += 1) {
      for (let feat = 0; feat < 4; feat += 1) {
        if (seg === 0 && feat === 0) {
          w.writeBits(1, 1);
          w.writeSignedVp9(12, 8);
        } else if (seg === 1 && feat === 2) {
          w.writeBits(1, 1);
          w.writeBits(2, 2);
        } else if (seg === 2 && feat === 3) {
          w.writeBits(1, 1); // skip has 0 extra bits
        } else {
          w.writeBits(0, 1);
        }
      }
    }
  } else {
    w.writeBits(0, 1);
  }

  // tile_info
  const sb64Cols = Math.ceil(width / 64);
  const minLog2 = calcMinLog2TileCols(sb64Cols);
  const maxLog2 = calcMaxLog2TileCols(sb64Cols);
  let cur = minLog2;
  while (cur < maxLog2) {
    if (cur < tileColsLog2) {
      w.writeBits(1, 1);
      cur += 1;
    } else {
      w.writeBits(0, 1);
      break;
    }
  }
  if (tileRowsLog2 === 0) {
    w.writeBits(0, 1);
  } else if (tileRowsLog2 === 1) {
    w.writeBits(1, 1);
    w.writeBits(0, 1);
  } else {
    w.writeBits(1, 1);
    w.writeBits(1, 1);
  }

  // header_size_in_bytes
  w.writeBits(compressedHeaderBytes, 16);

  const headerBuf = w.toBuffer();
  const payload = Buffer.alloc(compressedHeaderBytes + 4, 0x22);
  return Buffer.concat([headerBuf, payload]);
}

function encodeFfmpegToBuffer(args) {
  const res = spawnSync("ffmpeg", args, { maxBuffer: 32 * 1024 * 1024 });
  if (res.status !== 0) {
    throw new Error(`ffmpeg failed (${res.status}): ${res.stderr?.toString("utf8")}`);
  }
  return res.stdout;
}

test("VP9 IVF (VP90) multi-tile real libvpx-vp9 streams parse cleanly with exact tiles & 8-slot DPB", (t) => {
  if (!FFMPEG_VP9_AVAILABLE) {
    t.skip("ffmpeg/ffprobe with libvpx-vp9 is not available");
    return;
  }

  // 1) Multi-column non-square 576x256 (9x4 SBs) -> tileCols=2, tileWidthsSb=[4, 5]
  const ivfMultiCol = encodeFfmpegToBuffer([
    "-f", "lavfi", "-i", "testsrc2=size=576x256:rate=30:duration=0.4",
    "-c:v", "libvpx-vp9", "-pix_fmt", "yuv420p",
    "-tile-columns", "1", "-tile-rows", "1",
    "-b:v", "250k", "-cpu-used", "4",
    "-f", "ivf", "pipe:1",
  ]);
  const report = analyzeVp9Ivf(ivfMultiCol, { sourceName: "multitile-cols.ivf" });

  assert.equal(report.source.format, InputFormat.IVF);
  assert.equal(report.source.codec, "vp9");
  assert.equal(report.container.codec, "vp9");
  assert.equal(report.container.width, 576);
  assert.equal(report.container.height, 256);
  assert.equal(report.summary.errorCount, 0, JSON.stringify(report.diagnostics));
  assert.equal(report.summary.complete, true);
  assert.ok(report.frames.length >= 6);

  const keyFrame = report.frames[0];
  assert.equal(keyFrame.headerSummary.frameTypeName, "KEY_FRAME");
  assert.equal(keyFrame.headerSummary.showFrame, true);
  assert.equal(keyFrame.headerSummary.showExistingFrame, false);
  assert.equal(keyFrame.headerSummary.frameWidth, 576);
  assert.equal(keyFrame.headerSummary.frameHeight, 256);
  assert.equal(keyFrame.headerSummary.codingUnitSize, 64);
  assert.equal(keyFrame.headerSummary.profile, 0);
  assert.equal(keyFrame.headerSummary.bitDepth, 8);
  assert.equal(keyFrame.headerSummary.subsampling, "4:2:0");
  assert.equal(keyFrame.headerSummary.refreshFrameFlags, 0xff);
  assert.equal(keyFrame.headerSummary.tileCols, 2);
  assert.equal(keyFrame.headerSummary.tileColsLog2, 1);
  assert.deepEqual(keyFrame.headerSummary.tileWidthsSb, [4, 5]);
  assert.equal(keyFrame.headerSummary.tileHeightsSb.reduce((a, b) => a + b, 0), 4);
  assert.ok(keyFrame.headerSummary.baseQIdx >= 0 && keyFrame.headerSummary.baseQIdx <= 255);
  assert.ok(keyFrame.headerSummary.loopFilterLevel >= 0 && keyFrame.headerSummary.loopFilterLevel <= 63);
  assert.ok(keyFrame.headerSummary.compressedHeaderBytes > 0);

  // Verify subsequent INTER frames resolve 8-slot DPB references (LAST/GOLDEN/ALTREF)
  const interFrames = report.frames.filter((f) => f.headerSummary?.frameTypeName === "INTER_FRAME");
  assert.ok(interFrames.length >= 4);
  for (const inter of interFrames) {
    assert.equal(inter.headerSummary.frameWidth, 576);
    assert.equal(inter.headerSummary.frameHeight, 256);
    assert.equal(inter.headerSummary.referenceSlotIndices.length, 3);
    assert.equal(inter.headerSummary.referenceFrameIds.length, 3);
    for (const refId of inter.headerSummary.referenceFrameIds) {
      assert.ok(Number.isInteger(refId) && refId >= 0 && refId < inter.frameId);
    }
  }

  // 2) Multi-row non-square 384x256 (6x4 SBs) -> tileRows=2, tileHeightsSb=[2, 2]
  const ivfMultiRow = encodeFfmpegToBuffer([
    "-f", "lavfi", "-i", "testsrc2=size=384x256:rate=30:duration=0.25",
    "-c:v", "libvpx-vp9", "-pix_fmt", "yuv420p",
    "-tile-columns", "0", "-tile-rows", "1",
    "-b:v", "200k", "-cpu-used", "4",
    "-f", "ivf", "pipe:1",
  ]);
  const rowReport = analyzeVp9Ivf(ivfMultiRow, { sourceName: "multitile-rows.ivf" });
  assert.equal(rowReport.summary.errorCount, 0, JSON.stringify(rowReport.diagnostics));
  assert.equal(rowReport.frames[0].headerSummary.frameWidth, 384);
  assert.equal(rowReport.frames[0].headerSummary.frameHeight, 256);
  assert.equal(rowReport.frames[0].headerSummary.tileCols, 1);
  assert.equal(rowReport.frames[0].headerSummary.tileRows, 2);
  assert.deepEqual(rowReport.frames[0].headerSummary.tileWidthsSb, [6]);
  assert.deepEqual(rowReport.frames[0].headerSummary.tileHeightsSb, [2, 2]);

  // 3) Lossless VP9 encoding -> baseQIdx=0 and lossless=true
  const ivfLossless = encodeFfmpegToBuffer([
    "-f", "lavfi", "-i", "testsrc=size=128x64:rate=30:duration=0.1",
    "-c:v", "libvpx-vp9", "-pix_fmt", "yuv420p",
    "-lossless", "1", "-f", "ivf", "pipe:1",
  ]);
  const losslessReport = analyzeVp9Ivf(ivfLossless, { sourceName: "lossless.ivf" });
  assert.equal(losslessReport.summary.errorCount, 0);
  assert.equal(losslessReport.frames[0].headerSummary.baseQIdx, 0);
  assert.equal(losslessReport.frames[0].headerSummary.lossless, true);
});

test("VP9 WebM container with superframes, hidden alt-ref, and show_existing_frame", async (t) => {
  if (!FFMPEG_VP9_AVAILABLE) {
    t.skip("ffmpeg/ffprobe with libvpx-vp9 is not available");
    return;
  }

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ova-vp9-test-"));
  try {
    const webmPath = path.join(tmpDir, "altref.webm");
    const passlog = path.join(tmpDir, "vp9pass");
    const common = [
      "-y", "-f", "lavfi", "-i", "testsrc2=size=384x256:rate=30:duration=0.6",
      "-c:v", "libvpx-vp9", "-pix_fmt", "yuv420p", "-b:v", "200k",
      "-auto-alt-ref", "6", "-lag-in-frames", "16", "-cpu-used", "4",
      "-passlogfile", passlog,
    ];
    encodeFfmpegToBuffer([...common, "-pass", "1", "-f", "null", "/dev/null"]);
    encodeFfmpegToBuffer([...common, "-pass", "2", webmPath]);

    const buffer = await readFile(webmPath);
    const probe = await probeMediaFilePackets(webmPath);
    const report = analyzeVp9ContainerPackets(buffer, probe, InputFormat.MATROSKA, {
      sourceName: "altref.webm",
    });

    assert.equal(report.source.format, InputFormat.MATROSKA);
    assert.equal(report.source.codec, "vp9");
    assert.equal(report.container.type, InputFormat.MATROSKA);
    assert.equal(report.container.codec, "vp9");
    assert.equal(report.summary.errorCount, 0, JSON.stringify(report.diagnostics));
    assert.equal(report.summary.complete, true);
    assert.ok(report.frames.length >= 12);

    // Superframes must be unpacked into multiple OBU/unit entries with hidden alt-ref + shown frame
    const superframes = report.frames.filter((f) => f.superframe?.isSuperframe);
    assert.ok(superframes.length >= 1, "expected at least one VP9 superframe in 2-pass WebM");
    for (const sfFrame of superframes) {
      assert.equal(sfFrame.superframe.valid, true);
      assert.ok(sfFrame.obuIds.length >= 2);
      assert.ok(sfFrame.superframe.indexRange.length >= 4);
      const sfUnits = sfFrame.obuIds.map((id) => report.obus.find((u) => u.obuId === id));
      assert.ok(sfUnits.some((u) => u.frameHeaderSummary?.showFrame === false), "expected hidden alt-ref sub-frame");
      assert.ok(sfUnits.some((u) => u.frameHeaderSummary?.showFrame === true), "expected visible sub-frame");
      // frame.headerSummary must represent the displayed sub-frame
      assert.equal(sfFrame.headerSummary.showFrame, true);
      assert.equal(sfFrame.headerSummary.frameWidth, 384);
      assert.equal(sfFrame.headerSummary.frameHeight, 256);
    }

    // show_existing_frame packets must resolve their referenced DPB slot to an earlier frameId
    const showExistingFrames = report.frames.filter((f) => f.headerSummary?.showExistingFrame === true);
    assert.ok(showExistingFrames.length >= 1, "expected at least one show_existing_frame packet");
    for (const se of showExistingFrames) {
      assert.ok(se.headerSummary.frameToShowMapIdx >= 0 && se.headerSummary.frameToShowMapIdx <= 7);
      assert.equal(se.headerSummary.referenceSlotIndices.length, 1);
      assert.equal(se.headerSummary.referenceSlotIndices[0], se.headerSummary.frameToShowMapIdx);
      const refId = se.headerSummary.referenceFrameIds[0];
      assert.ok(Number.isInteger(refId) && refId >= 0 && refId < se.frameId);
      assert.equal(se.headerSummary.frameWidth, 384);
      assert.equal(se.headerSummary.frameHeight, 256);
    }

    // Also verify MP4/ISOBMFF container packet analysis
    const mp4Path = path.join(tmpDir, "sample.mp4");
    encodeFfmpegToBuffer([
      "-y", "-f", "lavfi", "-i", "testsrc=size=320x192:rate=25:duration=0.2",
      "-c:v", "libvpx-vp9", "-pix_fmt", "yuv420p", "-b:v", "150k", "-cpu-used", "4",
      mp4Path,
    ]);
    const mp4Buf = await readFile(mp4Path);
    const mp4Probe = await probeMediaFilePackets(mp4Path);
    const mp4Report = analyzeVp9ContainerPackets(mp4Buf, mp4Probe, InputFormat.ISOBMFF, {
      sourceName: "sample.mp4",
    });
    assert.equal(mp4Report.source.format, InputFormat.ISOBMFF);
    assert.equal(mp4Report.source.codec, "vp9");
    assert.equal(mp4Report.summary.errorCount, 0, JSON.stringify(mp4Report.diagnostics));
    assert.equal(mp4Report.frames[0].headerSummary.frameWidth, 320);
    assert.equal(mp4Report.frames[0].headerSummary.frameHeight, 192);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("VP9 2x2 multi-tile, Profile 2 10-bit, render size scaling, and segmentation syntax parsing", () => {
  const kf = buildSyntheticVp9KeyFrame({
    profile: 2,
    tenOrTwelveBit: 0, // 10-bit
    colorSpace: 5, // BT.2020
    colorRange: 1, // Full
    width: 576,
    height: 320,
    renderWidth: 640,
    renderHeight: 360,
    loopFilterLevel: 24,
    loopFilterSharpness: 3,
    baseQIdx: 112,
    deltaQYDc: -5,
    segmentationEnabled: true,
    tileColsLog2: 1,
    tileRowsLog2: 1,
    compressedHeaderBytes: 12,
  });

  const ivf = makeVp9IvfBuffer([kf], { width: 576, height: 320 });
  const report = analyzeVp9Ivf(ivf, { sourceName: "synthetic-2x2.ivf" });

  assert.equal(report.summary.errorCount, 0, JSON.stringify(report.diagnostics));
  const summary = report.frames[0].headerSummary;
  assert.equal(summary.profile, 2);
  assert.equal(summary.bitDepth, 10);
  assert.equal(summary.colorSpace, "BT.2020");
  assert.equal(summary.colorRange, "Full");
  assert.equal(summary.subsampling, "4:2:0");
  assert.equal(summary.frameWidth, 576);
  assert.equal(summary.frameHeight, 320);
  assert.equal(summary.renderWidth, 640);
  assert.equal(summary.renderHeight, 360);
  assert.equal(summary.tileCols, 2);
  assert.equal(summary.tileRows, 2);
  assert.equal(summary.tileColsLog2, 1);
  assert.equal(summary.tileRowsLog2, 1);
  assert.deepEqual(summary.tileWidthsSb, [4, 5]);
  assert.deepEqual(summary.tileHeightsSb, [2, 3]);
  assert.equal(summary.baseQIdx, 112);
  assert.equal(summary.deltaQYDc, -5);
  assert.equal(summary.loopFilterLevel, 24);
  assert.equal(summary.loopFilterSharpness, 3);
  assert.equal(summary.segmentationEnabled, true);
  assert.equal(summary.segmentationAbsOrDelta, "Absolute");
  assert.equal(summary.compressedHeaderBytes, 12);

  // Verify syntax nodes exist with accurate bit/byte ranges and expected paths
  const paths = new Set(report.syntaxNodes.map((n) => n.path));
  assert.ok(paths.has("vp9_uncompressed_header.frame_marker"));
  assert.ok(paths.has("vp9_quantization.base_q_idx"));
  assert.ok(paths.has("vp9_loop_filter.loop_filter_level"));
  assert.ok(paths.has("vp9_segmentation.segmentation_enabled"));
  assert.ok(paths.has("vp9_tile_info.tile_cols_log2"));
  assert.ok(paths.has("vp9_uncompressed_header.header_size_in_bytes"));
});

test("VP9 truncated/corrupt frames and superframes are handled defensively without crashing", () => {
  // 1) Truncated IVF header
  const shortIvf = analyzeVp9Ivf(Buffer.from("DKIF\x00\x00"), { sourceName: "short.ivf" });
  assert.equal(shortIvf.summary.complete, false);
  assert.ok(shortIvf.diagnostics.some((d) => d.code === "IVF_HEADER_TRUNCATED" && d.severity === Severity.FATAL));

  // 2) Wrong FourCC in IVF
  const wrongCc = analyzeVp9Ivf(makeVp9IvfBuffer([], { fourcc: "AV01" }), { sourceName: "wrong.ivf" });
  assert.ok(wrongCc.diagnostics.some((d) => d.code === "IVF_CODEC_NOT_VP9"));

  // 3) Invalid frame_marker (0b01 instead of 0b10)
  const badMarker = parseVp9UncompressedHeader(Buffer.from([0x40, 0x49, 0x83, 0x42]), { obuId: 0, frameId: 0 });
  assert.equal(badMarker.status, "error");
  assert.ok(badMarker.diagnostics.some((d) => d.code === "VP9_INVALID_FRAME_MARKER"));

  // 4) Invalid sync code on KEY_FRAME
  const badSync = parseVp9UncompressedHeader(Buffer.from([0x82, 0x00, 0x00, 0x00, 0x00]), { obuId: 0, frameId: 0 });
  assert.equal(badSync.status, "error");
  assert.ok(badSync.diagnostics.some((d) => d.code === "VP9_INVALID_SYNC_CODE"));

  // 5) Truncated uncompressed header mid-way through frame_size
  const truncatedKf = buildSyntheticVp9KeyFrame().subarray(0, 7);
  const truncResult = parseVp9UncompressedHeader(truncatedKf, { obuId: 0, frameId: 0 });
  assert.equal(truncResult.status, "error");
  assert.ok(truncResult.diagnostics.some((d) => d.code === "VP9_HEADER_TRUNCATED"));

  // 6) Corrupt superframe where sub-frame sizes exceed available payload bytes
  // marker 0xc1: bytesPerFrameSize=1, framesInSuperframe=2, indexSize=4
  const corruptSfBuf = Buffer.from([0x82, 0x49, 0xc1, 0xff, 0xff, 0xc1]);
  const corruptSf = parseVp9Superframe(corruptSfBuf, 0, corruptSfBuf.length);
  assert.equal(corruptSf.isSuperframe, true);
  assert.equal(corruptSf.valid, false);
  assert.equal(corruptSf.corrupt, true);
  assert.ok(corruptSf.diagnostics.some((d) => d.code === "VP9_SUPERFRAME_SIZE_OVERFLOW"));

  const corruptIvfReport = analyzeVp9Ivf(makeVp9IvfBuffer([corruptSfBuf]));
  assert.equal(corruptIvfReport.summary.complete, false);
  assert.ok(corruptIvfReport.diagnostics.some((d) => d.code === "VP9_SUPERFRAME_SIZE_OVERFLOW"));

  // 7) Trailing byte with top bits 110 (0xc1) but NO matching leading marker -> NOT a superframe
  const nonSfBuf = Buffer.from([0x82, 0x01, 0x02, 0x03, 0x04, 0xc1]);
  const nonSf = parseVp9Superframe(nonSfBuf, 0, nonSfBuf.length);
  assert.equal(nonSf.isSuperframe, false);
  assert.equal(nonSf.valid, true);
  assert.equal(nonSf.frames.length, 1);
  assert.equal(nonSf.frames[0].length, nonSfBuf.length);

  // 8) VP9 tile offset math sanity check
  assert.deepEqual(computeVp9TileSizesSb(9, 1), [4, 5]);
  assert.deepEqual(computeVp9TileSizesSb(5, 1), [2, 3]);
  assert.deepEqual(computeVp9TileSizesSb(10, 2), [2, 3, 2, 3]);
});

test("vp9-view exports buildVp9InspectorModel, computeVp9TileGridLayout, and factual detectVp9RateControl", async () => {
  const kf = buildSyntheticVp9KeyFrame({
    width: 576,
    height: 320,
    tileColsLog2: 1,
    tileRowsLog2: 1,
    baseQIdx: 88,
    compressedHeaderBytes: 14,
  });
  // Wrap a synthetic 2-frame superframe (frame0 + 1-byte show_existing_frame)
  const showExisting = Buffer.from([0x88]); // marker=2, prof=0, show_existing=1, idx=0
  const marker = 0xc1; // bytesPerFrameSize=1, frames=2
  const sfPayload = Buffer.concat([kf, showExisting, Buffer.from([marker, kf.length, showExisting.length, marker])]);
  const report = analyzeVp9Ivf(makeVp9IvfBuffer([sfPayload], { width: 576, height: 320 }), {
    sourceName: "view-test.ivf",
  });

  const firstUnit = report.obus[0];
  const selectedNode = report.syntaxNodes[0];
  const model = buildVp9InspectorModel(report, firstUnit, selectedNode);

  assert.equal(model.codec, "vp9");
  const titles = model.sections.map((s) => s.title);
  assert.deepEqual(titles, [
    "Frame & Display",
    "References & 8-Slot DPB",
    "Quantization",
    "Loop Filter & Segmentation",
    "Tile Layout",
    "Superframe",
  ]);
  assert.equal(model.selectedField.path, selectedNode.path);

  // Tile grid layout for 576x320 with 2x2 tiles ([4, 5] x [2, 3] SBs)
  const layout = computeVp9TileGridLayout(firstUnit.frameHeaderSummary, 576, 320);
  assert.equal(layout.codec, "vp9");
  assert.equal(layout.codingUnitSize, 64);
  assert.equal(layout.sb64Cols, 9);
  assert.equal(layout.sb64Rows, 5);
  assert.equal(layout.superblockGrid.verticalLines.length, 8);
  assert.equal(layout.superblockGrid.horizontalLines.length, 4);
  assert.equal(layout.tileCols, 2);
  assert.equal(layout.tileRows, 2);
  assert.equal(layout.tileCount, 4);
  assert.deepEqual(layout.verticalLines, [256]);
  assert.deepEqual(layout.horizontalLines, [128]);
  assert.deepEqual(layout.tiles.map((cell) => cell.label), ["T0", "T1", "T2", "T3"]);
  assert.deepEqual(
    layout.tiles.map(({ x, y, width, height }) => ({ x, y, width, height })),
    [
      { x: 0, y: 0, width: 256, height: 128 },
      { x: 256, y: 0, width: 320, height: 128 },
      { x: 0, y: 128, width: 256, height: 192 },
      { x: 256, y: 128, width: 320, height: 192 },
    ],
  );

  // Strictly factual rate control detection
  const rc = detectVp9RateControl(report);
  assert.equal(rc.rateControlMode, "Unknown");
  assert.equal(rc.explicitlyDeclared, false);
  assert.equal(rc.hrdPresent, false);
  assert.equal(rc.timingInfoPresent, true);

  // Explicit metadata declaration is honored without guessing
  const rcExplicit = detectVp9RateControl({
    ...report,
    container: { ...report.container, rateControlMode: "VBR" },
  });
  assert.equal(rcExplicit.rateControlMode, "VBR");
  assert.equal(rcExplicit.explicitlyDeclared, true);

  // Enforce English-only & CSP (no inline style="..." attributes) on public/codecs/vp9-view.js
  const viewSource = await readFile(new URL("../public/codecs/vp9-view.js", import.meta.url), "utf8");
  assert.doesNotMatch(viewSource, /\p{Script=Han}/u);
  assert.doesNotMatch(viewSource, /\bstyle\s*=/i);
});
