import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { InputFormat, Severity } from "../src/model.js";
import { scanAnnexBNalus } from "../src/codecs/bit-utils.js";
import { probeMediaPackets } from "../src/media-probe.js";
import { validateReportSemantics } from "../src/validator.js";
import {
  analyzeH264AnnexB,
  analyzeH264ContainerPackets,
  isH264AnnexB,
  parseAvcDecoderConfig,
} from "../src/codecs/h264-parser.js";
import {
  buildH264InspectorModel,
  computeH264SliceGridLayout,
  detectH264RateControl,
} from "../public/codecs/h264-view.js";

function checkFfmpegWithLibx264() {
  const probe = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) return false;
  const ffprobeCheck = spawnSync("ffprobe", ["-version"], { encoding: "utf8" });
  if (ffprobeCheck.error || ffprobeCheck.status !== 0) return false;
  return /\blibx264\b/.test(probe.stdout);
}

const HAS_LIBX264 = checkFfmpegWithLibx264();

async function encodeSample(args, outputName) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ova-h264-test-"));
  const outPath = path.join(dir, outputName);
  try {
    const res = spawnSync("ffmpeg", ["-y", "-v", "error", ...args, outPath], {
      encoding: "utf8",
    });
    if (res.error || res.status !== 0) {
      throw new Error(`ffmpeg failed (${res.status}): ${res.stderr || res.error?.message}`);
    }
    return await readFile(outPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("isH264AnnexB distinguishes H.264 Annex-B from HEVC, containers, and random data", () => {
  // Minimal valid H.264 Annex-B: SPS (0x67, High profile 0x64, constraints 0x00, level 0x1f) + PPS (0x68)
  const h264Buf = Buffer.from([
    0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x1f, 0xac, 0xd9, 0x40,
    0x00, 0x00, 0x00, 0x01, 0x68, 0xeb, 0xef, 0x20,
    0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x00,
  ]);
  assert.equal(isH264AnnexB(h264Buf), true);

  // HEVC Annex-B: VPS (0x40 0x01) + SPS (0x42 0x01) + PPS (0x44 0x01) + IDR (0x26 0x01)
  const hevcBuf = Buffer.from([
    0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0x0c, 0x01, 0xff, 0xff,
    0x00, 0x00, 0x00, 0x01, 0x42, 0x01, 0x01, 0x01, 0x60, 0x00,
    0x00, 0x00, 0x00, 0x01, 0x44, 0x01, 0xc0, 0xf7, 0xc0,
    0x00, 0x00, 0x00, 0x01, 0x26, 0x01, 0xaf, 0x08,
  ]);
  assert.equal(isH264AnnexB(hevcBuf), false);

  // HEVC without VPS (SPS + PPS + IDR only)
  const hevcNoVps = Buffer.from([
    0x00, 0x00, 0x00, 0x01, 0x42, 0x01, 0x01, 0x01, 0x60, 0x00,
    0x00, 0x00, 0x00, 0x01, 0x44, 0x01, 0xc0, 0xf7, 0xc0,
    0x00, 0x00, 0x00, 0x01, 0x26, 0x01, 0xaf, 0x08,
  ]);
  assert.equal(isH264AnnexB(hevcNoVps), false);

  // Containers & non-Annex-B buffers
  assert.equal(isH264AnnexB(Buffer.from("DKIF\x00\x00\x20\x00AV01")), false);
  assert.equal(isH264AnnexB(Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])), false);
  assert.equal(isH264AnnexB(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81])), false);
  assert.equal(isH264AnnexB(Buffer.from([0x12, 0x34, 0x56, 0x78])), false);
});

test("Annex-B record budgets bound the final retained NALU at the next start code", () => {
  const input = Buffer.from([
    0, 0, 1, 0x65, 0x88, 0x80,
    0, 0, 1, 0x41, 0x9a, 0x20,
    0, 0, 1, 0x41, 0x9a, 0x40,
  ]);
  const nalus = scanAnnexBNalus(input, { maxNalus: 2 });
  assert.equal(nalus.length, 2);
  assert.equal(nalus[0].byteRange.start + nalus[0].byteRange.length, 6);
  assert.equal(nalus[1].byteRange.start + nalus[1].byteRange.length, 12);
  assert.equal(nalus[1].nalLength, 3);
});

test("H.264 MP4 (avcC + IDR/P/B, 192x128) extracts SPS/PPS ranges, slice headers, QP, and Inspector model", { skip: !HAS_LIBX264 }, async () => {
  const mp4 = await encodeSample(
    [
      "-f", "lavfi", "-i", "testsrc2=size=192x128:rate=25:duration=0.48",
      "-pix_fmt", "yuv420p",
      "-c:v", "libx264",
      "-profile:v", "high",
      "-bf", "2",
      "-g", "6",
      "-crf", "24",
      "-movflags", "+faststart",
    ],
    "sample.mp4",
  );

  const probe = await probeMediaPackets(mp4);
  const report = analyzeH264ContainerPackets(mp4, probe, InputFormat.ISOBMFF, {
    sourceName: "sample.mp4",
  });

  assert.equal(report.source.codec, "h264");
  assert.equal(report.source.format, InputFormat.ISOBMFF);
  assert.equal(report.container.codec, "h264");
  assert.equal(report.container.width, 192);
  assert.equal(report.container.height, 128);
  assert.equal(report.summary.errorCount, 0);
  assert.equal(report.summary.complete, true);

  // Verify out-of-band SPS & PPS extracted from avcC with exact raw buffer offsets
  const spsObu = report.obus.find((o) => o.type.code === 7);
  const ppsObu = report.obus.find((o) => o.type.code === 8);
  assert.ok(spsObu, "SPS NALU should be extracted from avcC");
  assert.ok(ppsObu, "PPS NALU should be extracted from avcC");
  assert.equal(spsObu.inBand, false);
  assert.equal(ppsObu.inBand, false);
  assert.equal(mp4[spsObu.headerRange.start] & 0x1f, 7);
  assert.equal(mp4[ppsObu.headerRange.start] & 0x1f, 8);
  assert.equal(spsObu.spsSummary.frameWidth, 192);
  assert.equal(spsObu.spsSummary.frameHeight, 128);
  assert.equal(ppsObu.ppsSummary.entropyCoding, "CABAC");

  // Verify IDR, P, and B frames are decoded with valid slice QP and dimensions
  assert.equal(report.frames.length, 12);
  const frameTypes = new Set(report.frames.map((f) => f.headerSummary?.frameTypeName));
  assert.ok(frameTypes.has("IDR"), "should decode IDR frames");
  assert.ok(frameTypes.has("P"), "should decode P frames");
  assert.ok(frameTypes.has("B"), "should decode B frames");

  for (const frame of report.frames) {
    const hs = frame.headerSummary;
    assert.ok(hs, `frame ${frame.frameId} should have headerSummary`);
    assert.equal(hs.frameWidth, 192);
    assert.equal(hs.frameHeight, 128);
    assert.equal(hs.codingUnitSize, 16);
    assert.equal(hs.mbCols, 12);
    assert.equal(hs.mbRows, 8);
    assert.equal(hs.entropyCoding, "CABAC");
    assert.equal(hs.bitDepth, 8);
    assert.equal(hs.chromaFormat, "4:2:0");
    assert.ok(
      Number.isInteger(hs.baseQp) && hs.baseQp >= 0 && hs.baseQp <= 51,
      `frame ${frame.frameId} baseQp=${hs.baseQp} should be in 0..51`,
    );
    assert.equal(hs.baseQIdx, hs.baseQp);
    assert.ok(hs.slices.length >= 1);
  }

  // Validate against shared report semantic validator
  const semanticDiags = validateReportSemantics(report);
  const semanticErrors = semanticDiags.filter(
    (d) => d.severity === Severity.ERROR || d.severity === Severity.FATAL,
  );
  assert.equal(semanticErrors.length, 0);

  // Verify buildH264InspectorModel on a P-slice OBU
  const pFrame = report.frames.find((f) => f.headerSummary?.frameTypeName === "P");
  const pSliceObu = report.obus.find(
    (o) => o.frameId === pFrame.frameId && o.sliceHeaderSummary,
  );
  const targetNode = report.syntaxNodes.find(
    (n) => n.obuId === pSliceObu.obuId && n.path === "slice_header.slice_qp",
  );
  assert.ok(targetNode, "slice_header.slice_qp node should exist");

  const inspector = buildH264InspectorModel(report, pSliceObu, targetNode);
  assert.equal(inspector.codec, "h264");
  const sectionIds = inspector.sections.map((s) => s.id);
  assert.ok(sectionIds.includes("sps"));
  assert.ok(sectionIds.includes("pps"));
  assert.ok(sectionIds.includes("sei"));
  assert.ok(sectionIds.includes("slice_header"));
  assert.ok(sectionIds.includes("nalu_header"));
  assert.ok(!sectionIds.includes("vps"), "H.264 inspector must omit VPS");

  assert.match(inspector.headerBadge, /High/);
  assert.match(inspector.headerBadge, /192×128/);
  assert.match(inspector.headerBadge, /8-bit/);
  assert.match(inspector.headerBadge, /4:2:0/);
  assert.match(inspector.headerBadge, /CABAC/);
  assert.match(inspector.sliceBadge, /QP \d+/);
  assert.match(inspector.sliceBadge, /P-slice/);

  const spsSection = inspector.sections.find((s) => s.id === "sps");
  const spsGroupTitles = spsSection.groups.map((g) => g.title);
  assert.ok(spsGroupTitles.includes("Basic & Profile"));
  assert.ok(spsGroupTitles.includes("Dimensions & Cropping"));
  assert.ok(spsGroupTitles.includes("POC & References"));
  assert.ok(spsGroupTitles.includes("VUI & HRD"));

  const ppsSection = inspector.sections.find((s) => s.id === "pps");
  const ppsGroupTitles = ppsSection.groups.map((g) => g.title);
  assert.ok(ppsGroupTitles.includes("Entropy & Coding"));
  assert.ok(ppsGroupTitles.includes("Quantization"));
  assert.ok(ppsGroupTitles.includes("Deblocking & Weights"));

  const sliceSection = inspector.sections.find((s) => s.id === "slice_header");
  const sliceGroupTitles = sliceSection.groups.map((g) => g.title);
  assert.ok(sliceGroupTitles.includes("Slice & Frame"));
  assert.ok(sliceGroupTitles.includes("References & Marking"));
  assert.ok(sliceGroupTitles.includes("Quantization & Deblocking"));

  const selectedRow = sliceSection.groups
    .flatMap((g) => g.rows)
    .find((r) => r.nodeId === targetNode.nodeId);
  assert.equal(selectedRow?.selected, true);

  // Verify x264 CRF rate control detection from SEI
  const rc = detectH264RateControl(report);
  assert.equal(rc.rateControlMode, "CRF");
  assert.equal(rc.source, "sei_x264");
  assert.equal(rc.parameters?.crf, 24);
});

test("H.264 Matroska (MKV CodecPrivate) extracts SPS/PPS and decodes frames", { skip: !HAS_LIBX264 }, async () => {
  const mkv = await encodeSample(
    [
      "-f", "lavfi", "-i", "testsrc2=size=192x128:rate=25:duration=0.24",
      "-pix_fmt", "yuv420p",
      "-c:v", "libx264",
      "-bf", "0",
      "-crf", "26",
      "-f", "matroska",
    ],
    "sample.mkv",
  );

  const probe = await probeMediaPackets(mkv);
  const report = analyzeH264ContainerPackets(mkv, probe, InputFormat.MATROSKA, {
    sourceName: "sample.mkv",
  });

  assert.equal(report.source.format, InputFormat.MATROSKA);
  assert.equal(report.source.codec, "h264");
  assert.equal(report.container.width, 192);
  assert.equal(report.container.height, 128);
  assert.equal(report.frames.length, 6);
  assert.equal(report.summary.errorCount, 0);
  const sps = report.obus.find((o) => o.type.code === 7);
  assert.ok(sps, "SPS extracted from Matroska CodecPrivate");
  assert.equal(sps.inBand, false);
});

test("H.264 raw Annex-B with multi-slice (-x264-params slices=2) and computeH264SliceGridLayout", { skip: !HAS_LIBX264 }, async () => {
  const raw = await encodeSample(
    [
      "-f", "lavfi", "-i", "testsrc2=size=192x128:rate=25:duration=0.24",
      "-pix_fmt", "yuv420p",
      "-c:v", "libx264",
      "-x264-params", "slices=2:bframes=0",
      "-f", "h264",
    ],
    "multi-slice.h264",
  );

  assert.equal(isH264AnnexB(raw), true);

  const report = analyzeH264AnnexB(raw, { sourceName: "multi-slice.h264" });
  assert.equal(report.source.format, InputFormat.H264_ANNEXB);
  assert.equal(report.source.codec, "h264");
  assert.equal(report.frames.length, 6);
  assert.equal(report.summary.errorCount, 0);

  for (const frame of report.frames) {
    const hs = frame.headerSummary;
    assert.equal(hs.frameWidth, 192);
    assert.equal(hs.frameHeight, 128);
    assert.equal(hs.slices.length, 2, `frame ${frame.frameId} should have 2 slices`);
    assert.equal(hs.slices[0].firstMbInSlice, 0);
    assert.ok(hs.slices[1].firstMbInSlice > 0 && hs.slices[1].firstMbInSlice < 12 * 8);

    const layout = computeH264SliceGridLayout(hs, 192, 128);
    assert.equal(layout.mbSize, 16);
    assert.equal(layout.mbCols, 12);
    assert.equal(layout.mbRows, 8);
    assert.equal(layout.slices.length, 2);
    assert.equal(layout.slices[0].firstMb, 0);
    assert.equal(layout.slices[0].endMb, layout.slices[1].firstMb - 1);
    assert.equal(layout.slices[1].endMb, 95);
    assert.equal(layout.slices[1].x, (layout.slices[1].firstMb % 12) * 16);
    assert.equal(layout.slices[1].y, Math.floor(layout.slices[1].firstMb / 12) * 16);
    assert.equal(layout.boundaryPaths.length, 1);
    assert.ok(layout.boundaryPaths[0].segments.length >= 1);
  }
});

test("H.264 cropping computes exact non-16-multiple dimensions (190x126)", { skip: !HAS_LIBX264 }, async () => {
  const raw = await encodeSample(
    [
      "-f", "lavfi", "-i", "testsrc2=size=190x126:rate=25:duration=0.08",
      "-pix_fmt", "yuv420p",
      "-c:v", "libx264",
      "-f", "h264",
    ],
    "cropped.h264",
  );

  const report = analyzeH264AnnexB(raw, { sourceName: "cropped.h264" });
  const sps = report.obus.find((o) => o.type.code === 7);
  assert.ok(sps);
  assert.equal(sps.spsSummary.frameCroppingFlag, 1);
  assert.equal(sps.spsSummary.frameWidth, 190);
  assert.equal(sps.spsSummary.frameHeight, 126);
  assert.equal(report.frames[0].headerSummary.frameWidth, 190);
  assert.equal(report.frames[0].headerSummary.frameHeight, 126);
});

test("detectH264RateControl is strictly factual across CRF, CBR HRD, and stripped/unknown streams", { skip: !HAS_LIBX264 }, async () => {
  // 1. Stripped SEI (remove_types=6, no HRD): MUST report "Unknown"
  const noInfoRaw = await encodeSample(
    [
      "-f", "lavfi", "-i", "testsrc2=size=128x96:rate=25:duration=0.16",
      "-pix_fmt", "yuv420p",
      "-c:v", "libx264",
      "-crf", "23",
      "-bsf:v", "filter_units=remove_types=6",
      "-f", "h264",
    ],
    "no-info.h264",
  );
  const noInfoReport = analyzeH264AnnexB(noInfoRaw, { sourceName: "no-info.h264" });
  const noInfoRc = detectH264RateControl(noInfoReport);
  assert.equal(noInfoRc.rateControlMode, "Unknown");
  assert.equal(noInfoRc.source, null);

  // 2. CBR HRD (nal-hrd=cbr + stripped SEI): MUST report "CBR" from VUI HRD cbr_flag === 1
  const cbrRaw = await encodeSample(
    [
      "-f", "lavfi", "-i", "testsrc2=size=128x96:rate=25:duration=0.16",
      "-pix_fmt", "yuv420p",
      "-c:v", "libx264",
      "-b:v", "200k",
      "-minrate", "200k",
      "-maxrate", "200k",
      "-bufsize", "200k",
      "-x264-params", "nal-hrd=cbr",
      "-bsf:v", "filter_units=remove_types=6",
      "-f", "h264",
    ],
    "cbr-hrd.h264",
  );
  const cbrReport = analyzeH264AnnexB(cbrRaw, { sourceName: "cbr-hrd.h264" });
  const cbrRc = detectH264RateControl(cbrReport);
  assert.equal(cbrRc.hrdPresent, true);
  assert.equal(cbrRc.cbrFlag, 1);
  assert.equal(cbrRc.rateControlMode, "CBR");
  assert.equal(cbrRc.source, "vui_hrd");

  // 3. Synthetic VUI HRD with cbr_flag === 0 and no SEI MUST remain "Unknown" (never guess VBR!)
  const vbrSyntheticReport = {
    obus: [
      {
        obuId: 0,
        type: { code: 7, name: "sps" },
        spsSummary: {
          vui: {
            timingInfoPresentFlag: 1,
            numUnitsInTick: 1,
            timeScale: 50,
            fixedFrameRateFlag: 1,
            nalHrdParametersPresentFlag: 1,
            nalHrd: { cbrFlag: 0, bitRateBps: 500_000, cpbSizeBits: 1_000_000 },
          },
        },
      },
    ],
    syntaxNodes: [],
  };
  const vbrSyntheticRc = detectH264RateControl(vbrSyntheticReport);
  assert.equal(vbrSyntheticRc.hrdPresent, true);
  assert.equal(vbrSyntheticRc.cbrFlag, 0);
  assert.equal(vbrSyntheticRc.rateControlMode, "Unknown");
  assert.equal(vbrSyntheticRc.timingInfo?.fps, 25);
});

test("weighted-prediction P slices read pred_weight_table before reference marking and slice_qp_delta", () => {
  const weightedPSlice = Buffer.from(
    "AAAAAWdkACCscoRAoC/5cBEAAAMAAQAAAwA8DxgxhGAAAAABaOhDgZyyLAAAAAFnZAAgrHKEQKAv+XARAAADAAEAAAMAPA8YMYRgAAAAAWjoQ4GcsiwAAAABQZoYtJqBAWiZTAv/ExlpBNEnHDqMLkqxQG3ieIz4SLGxtW65ezvDqpLeVPlD2NEszGilHuDE7o8YTy9MDkDn7Xl12ADqNCvzE9SIo/qqZbb23k96K003Cc3eCTT13SjTd8E+X9/Qk00YtKv1kBXCl5wpWv38VlsQycykZ0Zbig1KLqlfyGnTt1Atuc7Fs6MLyphCXTjCg+lV/sQEVswU6tdQOSp7HvhvlI6C+GnNyce5FzdDFDdFWx0B0ifSSfH2JQvuD9sEJHnp3EKu73TqBhjrQUYIpSZUav8irh/wsFMzHbiIA5TrG+xwz9/6ADTnWt/JTJuKV+U6H5pb",
    "base64",
  );
  const report = analyzeH264AnnexB(weightedPSlice, { sourceName: "weighted-p.h264" });
  assert.equal(report.summary.errorCount, 0);
  assert.equal(report.obus.find((obu) => obu.type.code === 8).ppsSummary.weightedPredFlag, 1);
  assert.equal(report.frames[0].headerSummary.slices[0].sliceType, "P");
  assert.equal(report.obus.find((obu) => obu.sliceHeaderSummary).sliceHeaderSummary.sliceQpDelta, -1);
  assert.equal(report.obus.find((obu) => obu.sliceHeaderSummary).sliceHeaderSummary.cabacInitIdc, 0);
  assert.equal(report.frames[0].headerSummary.slices[0].sliceQp, 0);
  const weightNodes = report.syntaxNodes.filter((node) => node.path.includes("pred_weight_table"));
  assert.ok(weightNodes.some((node) => node.path.endsWith("luma_weight_flag")));
  assert.ok(weightNodes.every((node) => Number.isSafeInteger(node.bitRange.startBit) && Number.isSafeInteger(node.bitRange.lengthBits)));
  assert.ok(weightNodes.every((node) => node.bitRange.startBit >= report.obus.find((obu) => obu.obuId === node.obuId).byteRange.start * 8));
});

test("truncated and corrupt H.264 NALUs and avcC records emit diagnostics without crashing", () => {
  // Empty input
  const emptyReport = analyzeH264AnnexB(Buffer.alloc(0));
  assert.ok(emptyReport.diagnostics.some((d) => d.code === "INPUT_EMPTY"));

  // Truncated SPS + truncated PPS + forbidden_zero_bit=1 + slice without valid SPS/PPS + truncated SEI
  const corruptAnnexB = Buffer.from([
    // Truncated SPS (only profile_idc)
    0x00, 0x00, 0x00, 0x01, 0x67, 0x64,
    // Truncated PPS (empty payload)
    0x00, 0x00, 0x00, 0x01, 0x68,
    // NALU with forbidden_zero_bit = 1
    0x00, 0x00, 0x01, 0xe5, 0x88,
    // IDR slice with missing parameter set
    0x00, 0x00, 0x01, 0x65, 0x88, 0x80,
    // Truncated SEI claiming 100 bytes
    0x00, 0x00, 0x01, 0x06, 0x05, 0x64, 0x01, 0x02,
  ]);
  const report = analyzeH264AnnexB(corruptAnnexB, { sourceName: "corrupt.h264" });
  assert.equal(report.source.codec, "h264");
  assert.ok(report.obus.length === 5);
  assert.ok(report.diagnostics.some((d) => d.code === "H264_SPS_PARSE_ERROR"));
  assert.ok(report.diagnostics.some((d) => d.code === "H264_FORBIDDEN_ZERO_BIT_SET"));
  assert.ok(report.diagnostics.some((d) => d.code === "H264_MISSING_PARAMETER_SET"));
  assert.ok(report.diagnostics.some((d) => d.code === "H264_SEI_PAYLOAD_TRUNCATED"));

  // Truncated avcC box payload
  const shortAvcC = parseAvcDecoderConfig(Buffer.from([0x01, 0x64, 0x00]));
  assert.equal(shortAvcC.valid, false);
  assert.equal(shortAvcC.truncated, true);

  const truncatedSpsAvcC = parseAvcDecoderConfig(
    Buffer.from([0x01, 0x64, 0x00, 0x1f, 0xff, 0xe1, 0x00, 0x20, 0x67, 0x64]),
  );
  assert.equal(truncatedSpsAvcC.truncated, true);
  assert.equal(truncatedSpsAvcC.nalLengthSize, 4);
  assert.equal(truncatedSpsAvcC.spsNalus.length, 1);
  assert.equal(truncatedSpsAvcC.spsNalus[0].truncated, true);

  // Stepped multi-slice boundary path check (when slice 1 starts mid-row)
  const steppedLayout = computeH264SliceGridLayout(
    {
      frameWidth: 160,
      frameHeight: 96,
      mbCols: 10,
      mbRows: 6,
      slices: [
        { sliceIndex: 0, sliceType: "P", firstMbInSlice: 0, sliceQp: 26 },
        { sliceIndex: 1, sliceType: "P", firstMbInSlice: 24, sliceQp: 28 },
      ],
    },
    160,
    96,
  );
  assert.equal(steppedLayout.slices[1].startRow, 2);
  assert.equal(steppedLayout.slices[1].startCol, 4);
  assert.equal(steppedLayout.boundaryPaths.length, 1);
  assert.equal(steppedLayout.boundaryPaths[0].segments.length, 3);
});
