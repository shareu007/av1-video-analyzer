import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { InputFormat, Severity } from "../src/model.js";
import { probeMediaPackets } from "../src/media-probe.js";
import {
  analyzeHevcAnnexB,
  analyzeHevcContainerPackets,
  isHevcAnnexB,
  parseHevcDecoderConfig,
} from "../src/codecs/hevc-parser.js";
import {
  buildHevcInspectorModel,
  computeHevcGridLayout,
  detectHevcRateControl,
} from "../public/codecs/hevc-view.js";

function checkFfmpegLibx265() {
  try {
    const out = execFileSync("ffmpeg", ["-hide_banner", "-encoders"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return out.includes("libx265");
  } catch {
    return false;
  }
}

const HAS_LIBX265 = checkFfmpegLibx265();

/**
 * Minimal MSB-first bitstream writer for constructing exact HEVC RBSP test fixtures.
 */
class BitWriter {
  #bits = [];

  writeBit(bit) {
    this.#bits.push(bit ? 1 : 0);
  }

  writeBits(value, count) {
    for (let i = count - 1; i >= 0; i -= 1) {
      this.#bits.push((value >>> i) & 1);
    }
  }

  writeUe(value) {
    const codeNum = value + 1;
    const len = Math.floor(Math.log2(codeNum)) + 1;
    for (let i = 0; i < len - 1; i += 1) this.writeBit(0);
    this.writeBits(codeNum, len);
  }

  writeSe(value) {
    const codeNum = value <= 0 ? (-2 * value) : (2 * value - 1);
    this.writeUe(codeNum);
  }

  writeRbspTrailingBits() {
    this.writeBit(1);
    while (this.#bits.length % 8 !== 0) this.writeBit(0);
  }

  toBuffer() {
    const bytes = [];
    for (let i = 0; i < this.#bits.length; i += 8) {
      let b = 0;
      for (let j = 0; j < 8; j += 1) {
        b = (b << 1) | (this.#bits[i + j] ?? 0);
      }
      bytes.push(b);
    }
    return Buffer.from(bytes);
  }
}

function addEmulationPreventionBytes(rbsp) {
  const out = [];
  let zeros = 0;
  for (const byte of rbsp) {
    if (zeros === 2 && byte <= 0x03) {
      out.push(0x03);
      zeros = 0;
    }
    out.push(byte);
    zeros = byte === 0x00 ? zeros + 1 : 0;
  }
  return Buffer.from(out);
}

function makeAnnexBNalu(nalUnitType, rbsp, { layerId = 0, temporalIdPlus1 = 1 } = {}) {
  const b0 = ((nalUnitType & 0x3f) << 1) | ((layerId >> 5) & 1);
  const b1 = ((layerId & 0x1f) << 3) | (temporalIdPlus1 & 0x07);
  const ebsp = addEmulationPreventionBytes(rbsp);
  return Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x01, b0, b1]), ebsp]);
}

function writeProfileTierLevel(w, { profileIdc = 1, levelIdc = 93 } = {}) {
  w.writeBits(0, 2); // general_profile_space
  w.writeBit(0); // general_tier_flag
  w.writeBits(profileIdc, 5);
  w.writeBits(0x60000000, 32); // general_profile_compatibility_flags
  w.writeBit(1); // progressive
  w.writeBit(0); // interlaced
  w.writeBit(0); // non_packed
  w.writeBit(1); // frame_only
  w.writeBits(0, 12); // constraint high
  w.writeBits(0, 32); // constraint low (44 bits total)
  w.writeBits(levelIdc, 8);
}

function buildSyntheticVps() {
  const w = new BitWriter();
  w.writeBits(0, 4); // vps_id
  w.writeBit(1); // base_layer_internal
  w.writeBit(1); // base_layer_available
  w.writeBits(0, 6); // max_layers_minus1
  w.writeBits(0, 3); // max_sub_layers_minus1
  w.writeBit(1); // temporal_id_nesting
  w.writeBits(0xffff, 16);
  writeProfileTierLevel(w);
  w.writeBit(0); // vps_sub_layer_ordering_info_present_flag
  w.writeUe(1); // max_dec_pic_buffering_minus1
  w.writeUe(0); // max_num_reorder_pics
  w.writeUe(0); // max_latency_increase_plus1
  w.writeBits(0, 6); // max_layer_id
  w.writeUe(0); // num_layer_sets_minus1
  w.writeBit(0); // vps_timing_info_present_flag
  w.writeBit(0); // vps_extension_flag
  w.writeRbspTrailingBits();
  return makeAnnexBNalu(32, w.toBuffer());
}

function buildSyntheticSps({
  width = 256,
  height = 128,
  ctuLog2 = 5, // 32
  sao = 1,
  vuiHrdCbr = false,
} = {}) {
  const w = new BitWriter();
  w.writeBits(0, 4); // sps_vps_id
  w.writeBits(0, 3); // sps_max_sub_layers_minus1
  w.writeBit(1); // sps_temporal_id_nesting_flag
  writeProfileTierLevel(w);
  w.writeUe(0); // sps_seq_parameter_set_id
  w.writeUe(1); // chroma_format_idc (4:2:0)
  w.writeUe(width);
  w.writeUe(height);
  w.writeBit(0); // conformance_window_flag
  w.writeUe(0); // bit_depth_luma_minus8
  w.writeUe(0); // bit_depth_chroma_minus8
  w.writeUe(4); // log2_max_pic_order_cnt_lsb_minus4
  w.writeBit(0); // sps_sub_layer_ordering_info_present_flag
  w.writeUe(1); // max_dec_pic_buffering_minus1
  w.writeUe(0); // max_num_reorder_pics
  w.writeUe(0); // max_latency_increase_plus1
  w.writeUe(0); // log2_min_luma_coding_block_size_minus3 (minCbLog2 = 3 => 8)
  w.writeUe(ctuLog2 - 3); // log2_diff_max_min_luma_coding_block_size
  w.writeUe(0); // log2_min_luma_transform_block_size_minus2
  w.writeUe(3); // log2_diff_max_min_luma_transform_block_size
  w.writeUe(0); // max_transform_hierarchy_depth_inter
  w.writeUe(0); // max_transform_hierarchy_depth_intra
  w.writeBit(0); // scaling_list_enabled_flag
  w.writeBit(1); // amp_enabled_flag
  w.writeBit(sao); // sample_adaptive_offset_enabled_flag
  w.writeBit(0); // pcm_enabled_flag
  w.writeUe(0); // num_short_term_ref_pic_sets
  w.writeBit(0); // long_term_ref_pics_present_flag
  w.writeBit(0); // sps_temporal_mvp_enabled_flag
  w.writeBit(1); // strong_intra_smoothing_enabled_flag
  if (vuiHrdCbr) {
    w.writeBit(1); // vui_parameters_present_flag
    w.writeBit(0); // aspect_ratio_info_present_flag
    w.writeBit(0); // overscan_info_present_flag
    w.writeBit(0); // video_signal_type_present_flag
    w.writeBit(0); // chroma_loc_info_present_flag
    w.writeBit(0); // neutral_chroma_indication_flag
    w.writeBit(0); // field_seq_flag
    w.writeBit(0); // frame_field_info_present_flag
    w.writeBit(0); // default_display_window_flag
    w.writeBit(1); // vui_timing_info_present_flag
    w.writeBits(1, 32); // vui_num_units_in_tick
    w.writeBits(30, 32); // vui_time_scale
    w.writeBit(0); // vui_poc_proportional_to_timing_flag
    w.writeBit(1); // vui_hrd_parameters_present_flag
    // hrd_parameters(1, 0)
    w.writeBit(1); // nal_hrd_parameters_present_flag
    w.writeBit(0); // vcl_hrd_parameters_present_flag
    w.writeBit(0); // sub_pic_hrd_params_present_flag
    w.writeBits(0, 4); // bit_rate_scale
    w.writeBits(0, 4); // cpb_size_scale
    w.writeBits(23, 5); // initial_cpb_removal_delay_length_minus1
    w.writeBits(23, 5); // au_cpb_removal_delay_length_minus1
    w.writeBits(23, 5); // dpb_output_delay_length_minus1
    w.writeBit(1); // fixed_pic_rate_general_flag[0]
    w.writeUe(0); // elemental_duration_in_tc_minus1[0]
    w.writeUe(0); // cpb_cnt_minus1[0]
    w.writeUe(1000); // bit_rate_value_minus1[0]
    w.writeUe(1000); // cpb_size_value_minus1[0]
    w.writeBit(1); // cbr_flag[0] = 1
    w.writeBit(0); // bitstream_restriction_flag
  } else {
    w.writeBit(0); // vui_parameters_present_flag
  }
  w.writeBit(0); // sps_extension_present_flag
  w.writeRbspTrailingBits();
  return makeAnnexBNalu(33, w.toBuffer());
}

function buildSyntheticPps({
  initQpMinus26 = 2,
  tilesEnabled = false,
  wppEnabled = false,
  tileCols = 1,
  tileRows = 1,
  uniformSpacing = true,
  columnWidths = [],
  rowHeights = [],
} = {}) {
  const w = new BitWriter();
  w.writeUe(0); // pps_id
  w.writeUe(0); // sps_id
  w.writeBit(0); // dependent_slice_segments_enabled_flag
  w.writeBit(0); // output_flag_present_flag
  w.writeBits(0, 3); // num_extra_slice_header_bits
  w.writeBit(1); // sign_data_hiding_enabled_flag
  w.writeBit(0); // cabac_init_present_flag
  w.writeUe(0); // num_ref_idx_l0_default_active_minus1
  w.writeUe(0); // num_ref_idx_l1_default_active_minus1
  w.writeSe(initQpMinus26);
  w.writeBit(0); // constrained_intra_pred_flag
  w.writeBit(0); // transform_skip_enabled_flag
  w.writeBit(0); // cu_qp_delta_enabled_flag
  w.writeSe(0); // pps_cb_qp_offset
  w.writeSe(0); // pps_cr_qp_offset
  w.writeBit(0); // pps_slice_chroma_qp_offsets_present_flag
  w.writeBit(0); // weighted_pred_flag
  w.writeBit(0); // weighted_bipred_flag
  w.writeBit(0); // transquant_bypass_enabled_flag
  w.writeBit(tilesEnabled ? 1 : 0);
  w.writeBit(wppEnabled ? 1 : 0);
  if (tilesEnabled) {
    w.writeUe(tileCols - 1);
    w.writeUe(tileRows - 1);
    w.writeBit(uniformSpacing ? 1 : 0);
    if (!uniformSpacing) {
      for (let i = 0; i < tileCols - 1; i += 1) w.writeUe(columnWidths[i] - 1);
      for (let j = 0; j < tileRows - 1; j += 1) w.writeUe(rowHeights[j] - 1);
    }
    w.writeBit(1); // loop_filter_across_tiles_enabled_flag
  }
  w.writeBit(1); // pps_loop_filter_across_slices_enabled_flag
  w.writeBit(0); // deblocking_filter_control_present_flag
  w.writeBit(0); // pps_scaling_list_data_present_flag
  w.writeBit(0); // lists_modification_present_flag
  w.writeUe(0); // log2_parallel_merge_level_minus2
  w.writeBit(0); // slice_segment_header_extension_present_flag
  w.writeBit(0); // pps_extension_present_flag
  w.writeRbspTrailingBits();
  return makeAnnexBNalu(34, w.toBuffer());
}

function buildSyntheticIdrSlice({ sliceQpDelta = -4, saoLuma = 1, saoChroma = 1, hasEntryPoints = false } = {}) {
  const w = new BitWriter();
  w.writeBit(1); // first_slice_segment_in_pic_flag
  w.writeBit(0); // no_output_of_prior_pics_flag (IDR_W_RADL = 19)
  w.writeUe(0); // slice_pic_parameter_set_id
  w.writeUe(2); // slice_type = I
  w.writeBit(saoLuma);
  w.writeBit(saoChroma);
  w.writeSe(sliceQpDelta);
  w.writeBit(1); // slice_loop_filter_across_slices_enabled_flag
  if (hasEntryPoints) {
    w.writeUe(0); // num_entry_point_offsets
  }
  w.writeRbspTrailingBits();
  return makeAnnexBNalu(19, w.toBuffer());
}

function buildSyntheticUserDataSei(text) {
  const uuid = Buffer.from("2c4c71439224497a98d8a2232c195321", "hex");
  const payload = Buffer.concat([uuid, Buffer.from(text, "utf8"), Buffer.from([0x00])]);
  const sizeBytes = [];
  let rem = payload.length;
  while (rem >= 255) {
    sizeBytes.push(0xff);
    rem -= 255;
  }
  sizeBytes.push(rem);
  const rbsp = Buffer.concat([
    Buffer.from([0x05]), // payloadType = 5 (user_data_unregistered)
    Buffer.from(sizeBytes),
    payload,
    Buffer.from([0x80]), // rbsp_trailing_bits
  ]);
  return makeAnnexBNalu(39, rbsp);
}

test("real libx265 MP4 (hvcC + IDR/P/B, 256x128) extracts parameter sets, dimensions, CTU, frame types, and QP", {
  skip: !HAS_LIBX265 && "ffmpeg with libx265 is not available",
}, async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ova-hevc-mp4-"));
  try {
    const mp4Path = path.join(tmpDir, "sample.mp4");
    execFileSync("ffmpeg", [
      "-y",
      "-f", "lavfi",
      "-i", "testsrc2=size=256x128:rate=25:duration=0.4",
      "-c:v", "libx265",
      "-x265-params", "log-level=error:bframes=2:keyint=5:crf=26",
      mp4Path,
    ], { stdio: "ignore" });

    const buffer = readFileSync(mp4Path);
    const probe = await probeMediaPackets(buffer);
    const report = analyzeHevcContainerPackets(buffer, probe, InputFormat.ISOBMFF, {
      sourceName: "sample.mp4",
    });

    assert.equal(report.source.codec, "hevc");
    assert.equal(report.source.format, InputFormat.ISOBMFF);
    assert.equal(report.container.codec, "hevc");
    assert.equal(report.container.width, 256);
    assert.equal(report.container.height, 128);
    assert.equal(report.summary.errorCount, 0, JSON.stringify(report.diagnostics));
    assert.equal(report.summary.complete, true);

    // Out-of-band hvcC VPS/SPS/PPS extracted with exact raw file byte ranges
    const vpsObu = report.obus.find((o) => o.type.code === 32);
    const spsObu = report.obus.find((o) => o.type.code === 33);
    const ppsObu = report.obus.find((o) => o.type.code === 34);
    assert.ok(vpsObu && spsObu && ppsObu, "Expected VPS, SPS, and PPS from hvcC");
    assert.equal(vpsObu.frameId, null);
    assert.equal(spsObu.frameId, null);
    assert.equal(ppsObu.frameId, null);

    // Verify exact raw file byte offsets point to real HEVC 2-byte NAL headers
    for (const [obu, expectedType] of [[vpsObu, 32], [spsObu, 33], [ppsObu, 34]]) {
      const b0 = buffer[obu.headerRange.start];
      assert.equal((b0 >> 1) & 0x3f, expectedType, `Exact file byte offset for ${obu.type.name}`);
      assert.equal(obu.syntaxStatus, "complete");
    }

    assert.equal(report.frames.length, 10);
    const types = new Set(report.frames.map((f) => f.headerSummary.frameTypeName));
    assert.ok(types.has("IDR") || types.has("CRA"), `Expected IRAP frame, got ${[...types]}`);
    assert.ok(types.has("P"), `Expected P frame, got ${[...types]}`);
    assert.ok(types.has("B"), `Expected B frame, got ${[...types]}`);

    for (const frame of report.frames) {
      const s = frame.headerSummary;
      assert.equal(s.frameWidth, 256);
      assert.equal(s.frameHeight, 128);
      assert.equal(s.codingUnitSize, 64);
      assert.equal(s.ctuCols, 4);
      assert.equal(s.ctuRows, 2);
      assert.equal(s.bitDepth, 8);
      assert.equal(s.chromaFormat, "4:2:0");
      assert.ok(Number.isInteger(s.baseQp) && s.baseQp >= 0 && s.baseQp <= 51, `Unexpected QP ${s.baseQp}`);
      assert.equal(s.baseQIdx, s.baseQp);
      assert.ok(s.slices.length >= 1);
    }

    // x265 SEI CRF detection
    const rc = detectHevcRateControl(report);
    assert.equal(rc.mode, "CRF");
    assert.equal(rc.explicit, true);
    assert.equal(rc.encoder, "x265");
    assert.equal(rc.details.crf, 26);

    // Inspector model checks on a slice NALU
    const firstSliceObu = report.obus.find((o) => o.frameId === 0 && (o.type.code === 19 || o.type.code === 20 || o.type.code === 21));
    assert.ok(firstSliceObu);
    const model = buildHevcInspectorModel(report, firstSliceObu, null);
    assert.equal(model.codec, "hevc");
    assert.deepEqual(
      model.sections.map((sec) => sec.title),
      ["VPS", "SPS", "PPS", "SEI", "Slice Segment Header", "NALU Header"],
    );
    const spsSec = model.sections.find((sec) => sec.id === "sps");
    assert.deepEqual(
      spsSec.groups.map((g) => g.name),
      ["Profile & Tier", "Dimensions & CTU", "Coding Tools & SAO", "RPS & VUI/HRD"],
    );
    const ppsSec = model.sections.find((sec) => sec.id === "pps");
    assert.deepEqual(
      ppsSec.groups.map((g) => g.name),
      ["Quantization & Coding", "Tiles & WPP", "Deblocking"],
    );
    const sliceSec = model.sections.find((sec) => sec.id === "slice_header");
    assert.deepEqual(
      sliceSec.groups.map((g) => g.name),
      ["Slice & Addressing", "References & SAO", "Quantization & Entry Points"],
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("real libx265 raw Annex-B with CTU=32, WPP, and multiple slices + Matroska CodecPrivate", {
  skip: !HAS_LIBX265 && "ffmpeg with libx265 is not available",
}, async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ova-hevc-annexb-"));
  try {
    const hevcPath = path.join(tmpDir, "multi-slice.hevc");
    execFileSync("ffmpeg", [
      "-y",
      "-f", "lavfi",
      "-i", "testsrc2=size=256x128:rate=25:duration=0.2",
      "-c:v", "libx265",
      "-x265-params", "log-level=error:ctu=32:slices=2:wpp=1:no-info=1",
      hevcPath,
    ], { stdio: "ignore" });

    const hevcBuf = readFileSync(hevcPath);
    assert.equal(isHevcAnnexB(hevcBuf), true);

    const report = analyzeHevcAnnexB(hevcBuf, { sourceName: "multi-slice.hevc" });
    assert.equal(report.source.format, InputFormat.HEVC_ANNEXB);
    assert.equal(report.source.codec, "hevc");
    assert.equal(report.summary.errorCount, 0, JSON.stringify(report.diagnostics));
    assert.equal(report.frames.length, 5);

    const f0 = report.frames[0].headerSummary;
    assert.equal(f0.frameWidth, 256);
    assert.equal(f0.frameHeight, 128);
    assert.equal(f0.codingUnitSize, 32);
    assert.equal(f0.ctuCols, 8);
    assert.equal(f0.ctuRows, 4);
    assert.equal(f0.wppEnabled, true);
    assert.equal(f0.slices.length, 2, "Expected 2 slices grouped into frame 0");
    assert.equal(f0.slices[0].sliceSegmentAddress, 0);
    assert.ok(f0.slices[1].sliceSegmentAddress > 0, "Second slice should have non-zero CTU address");

    const grid = computeHevcGridLayout(f0, 256, 128);
    assert.equal(grid.ctuSize, 32);
    assert.equal(grid.ctuCols, 8);
    assert.equal(grid.ctuRows, 4);
    assert.equal(grid.tileLayout.slices.length, 2);
    assert.equal(grid.tileLayout.slices[0].ctuRow, 0);
    assert.ok(grid.tileLayout.slices[1].ctuRow > 0);

    // Because no-info=1 suppressed x265 SEI and no HRD cbr_flag=1 is set, RC must be strictly "Unknown"
    const rc = detectHevcRateControl(report);
    assert.equal(rc.mode, "Unknown");
    assert.equal(rc.explicit, false);

    // Also verify Matroska (.mkv) CodecPrivate extraction
    const mkvPath = path.join(tmpDir, "sample.mkv");
    execFileSync("ffmpeg", [
      "-y",
      "-f", "lavfi",
      "-i", "testsrc2=size=256x128:rate=25:duration=0.2",
      "-c:v", "libx265",
      "-x265-params", "log-level=error:ctu=32:slices=2:wpp=1:no-info=1",
      mkvPath,
    ], { stdio: "ignore" });
    const mkvBuf = readFileSync(mkvPath);
    const mkvProbe = await probeMediaPackets(mkvBuf);
    const mkvReport = analyzeHevcContainerPackets(mkvBuf, mkvProbe, InputFormat.MATROSKA, {
      sourceName: "sample.mkv",
    });
    assert.equal(mkvReport.container.type, InputFormat.MATROSKA);
    assert.equal(mkvReport.container.width, 256);
    assert.equal(mkvReport.container.height, 128);
    assert.equal(mkvReport.frames.length, 5);
    assert.equal(mkvReport.frames[0].headerSummary.codingUnitSize, 32);
    assert.equal(mkvReport.summary.errorCount, 0, JSON.stringify(mkvReport.diagnostics));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("HEVC uniform and non-uniform tile grids parse exact CTU widths/heights and compute pixel layout", () => {
  const vps = buildSyntheticVps();
  const sps = buildSyntheticSps({ width: 256, height: 128, ctuLog2: 5, sao: 1 });

  // 1. Uniform 2x2 tiles on 8x4 CTUs -> widths [4, 4], heights [2, 2]
  const ppsUniform = buildSyntheticPps({
    initQpMinus26: 2,
    tilesEnabled: true,
    tileCols: 2,
    tileRows: 2,
    uniformSpacing: true,
  });
  const idr = buildSyntheticIdrSlice({ sliceQpDelta: -4, hasEntryPoints: true });
  const uniformStream = Buffer.concat([vps, sps, ppsUniform, idr]);

  assert.equal(isHevcAnnexB(uniformStream), true);
  const uniformReport = analyzeHevcAnnexB(uniformStream, { sourceName: "uniform-tiles.hevc" });
  assert.equal(uniformReport.summary.errorCount, 0, JSON.stringify(uniformReport.diagnostics));
  assert.equal(uniformReport.frames.length, 1);

  const uSum = uniformReport.frames[0].headerSummary;
  assert.equal(uSum.frameTypeName, "IDR");
  assert.equal(uSum.codingUnitSize, 32);
  assert.equal(uSum.baseQp, 24); // initQp (26+2=28) + delta (-4) = 24
  assert.equal(uSum.uniformTiles, true);
  assert.equal(uSum.tileCols, 2);
  assert.equal(uSum.tileRows, 2);
  assert.deepEqual(uSum.tileWidthsSb, [4, 4]);
  assert.deepEqual(uSum.tileHeightsSb, [2, 2]);
  assert.equal(uSum.saoLuma, true);
  assert.equal(uSum.saoChroma, true);

  const uGrid = computeHevcGridLayout(uSum, 256, 128);
  assert.deepEqual(uGrid.tileLayout.verticalLines, [128]);
  assert.deepEqual(uGrid.tileLayout.horizontalLines, [64]);
  assert.equal(uGrid.tileLayout.tileCount, 4);

  // 2. Non-uniform 3x2 tiles on 8x4 CTUs -> widths [2, 3, 3], heights [1, 3]
  const ppsNonUniform = buildSyntheticPps({
    initQpMinus26: 0,
    tilesEnabled: true,
    tileCols: 3,
    tileRows: 2,
    uniformSpacing: false,
    columnWidths: [2, 3],
    rowHeights: [1],
  });
  const nonUniformStream = Buffer.concat([vps, sps, ppsNonUniform, idr]);
  const nonUniformReport = analyzeHevcAnnexB(nonUniformStream, { sourceName: "nonuniform-tiles.hevc" });
  assert.equal(nonUniformReport.summary.errorCount, 0, JSON.stringify(nonUniformReport.diagnostics));

  const nSum = nonUniformReport.frames[0].headerSummary;
  assert.equal(nSum.uniformTiles, false);
  assert.equal(nSum.tileCols, 3);
  assert.equal(nSum.tileRows, 2);
  assert.deepEqual(nSum.tileWidthsSb, [2, 3, 3]);
  assert.deepEqual(nSum.tileHeightsSb, [1, 3]);

  const nGrid = computeHevcGridLayout(nSum, 256, 128);
  assert.deepEqual(nGrid.tileLayout.verticalLines, [64, 160]);
  assert.deepEqual(nGrid.tileLayout.horizontalLines, [32]);
  assert.equal(nGrid.tileLayout.tileCount, 6);
  assert.equal(nGrid.tileLayout.tiles[0].width, 64);
  assert.equal(nGrid.tileLayout.tiles[0].height, 32);
  assert.equal(nGrid.tileLayout.tiles[1].x, 64);
  assert.equal(nGrid.tileLayout.tiles[1].width, 96);
  assert.equal(nGrid.tileLayout.tiles[5].y, 32);
  assert.equal(nGrid.tileLayout.tiles[5].height, 96);
});

test("rate control detection reports HRD CBR, SEI CQP/CRF, and strictly Unknown when undeclared", () => {
  const vps = buildSyntheticVps();
  const pps = buildSyntheticPps();
  const idr = buildSyntheticIdrSlice();

  // 1. No SEI, no HRD -> Unknown
  const plainSps = buildSyntheticSps({ vuiHrdCbr: false });
  const plainReport = analyzeHevcAnnexB(Buffer.concat([vps, plainSps, pps, idr]));
  const plainRc = detectHevcRateControl(plainReport);
  assert.equal(plainRc.mode, "Unknown");
  assert.equal(plainRc.explicit, false);

  // 2. SPS VUI HRD cbr_flag === 1 -> CBR
  const cbrSps = buildSyntheticSps({ vuiHrdCbr: true });
  const cbrReport = analyzeHevcAnnexB(Buffer.concat([vps, cbrSps, pps, idr]));
  const cbrRc = detectHevcRateControl(cbrReport);
  assert.equal(cbrRc.mode, "CBR");
  assert.equal(cbrRc.explicit, true);
  assert.equal(cbrRc.cbrFlag, 1);
  assert.equal(cbrRc.hrdPresent, true);
  assert.equal(cbrRc.timingPresent, true);

  // 3. x265 SEI rc=cqp -> CQP
  const cqpSei = buildSyntheticUserDataSei("x265 (build 199) - options: cpuid=1 rc=cqp qp=24");
  const cqpReport = analyzeHevcAnnexB(Buffer.concat([vps, plainSps, pps, cqpSei, idr]));
  const cqpRc = detectHevcRateControl(cqpReport);
  assert.equal(cqpRc.mode, "CQP");
  assert.equal(cqpRc.explicit, true);
  assert.equal(cqpRc.encoder, "x265");
  assert.equal(cqpRc.details.qp, 24);
});

test("isHevcAnnexB rejects H.264 Annex-B and non-Annex-B buffers, and parser survives truncated/corrupt NALUs", () => {
  // H.264 Annex-B (SPS=0x67, PPS=0x68, IDR=0x65) must NOT be misidentified as HEVC
  const h264Fake = Buffer.from([
    0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1e,
    0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x38, 0x80,
    0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x00,
  ]);
  assert.equal(isHevcAnnexB(h264Fake), false);
  assert.equal(isHevcAnnexB(Buffer.from("DKIF\x00\x00\x20\x00AV01")), false);
  assert.equal(isHevcAnnexB(Buffer.alloc(0)), false);

  // Truncated SPS + corrupt forbidden_zero_bit + slice without PPS must emit diagnostics without throwing
  const corrupt = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x01, 0x42, 0x01, 0x01]), // truncated SPS (only 1 byte RBSP)
    Buffer.from([0x00, 0x00, 0x00, 0x01, 0xc2, 0x01, 0x01, 0x02]), // forbidden_zero_bit = 1
    Buffer.from([0x00, 0x00, 0x00, 0x01, 0x26, 0x01, 0xaf, 0x00]), // IDR referencing missing PPS
  ]);
  const report = analyzeHevcAnnexB(corrupt, { sourceName: "corrupt.hevc" });
  assert.equal(report.obus.length, 3);
  assert.ok(report.diagnostics.some((d) => d.code === "HEVC_SYNTAX_PARSE_ERROR"));
  assert.ok(report.diagnostics.some((d) => d.code === "HEVC_FORBIDDEN_ZERO_BIT_SET"));
  assert.ok(report.diagnostics.some((d) => d.code === "HEVC_MISSING_PARAMETER_SET"));
  assert.ok(report.diagnostics.every((d) => d.severity !== Severity.FATAL));

  // Truncated hvcC decoder config returns null if < 23 bytes, or truncated flag if arrays cut short
  assert.equal(parseHevcDecoderConfig(Buffer.alloc(10)), null);
  const shortHvcc = Buffer.alloc(26);
  shortHvcc[0] = 1; // configurationVersion
  shortHvcc[21] = 0x03; // lengthSizeMinusOne = 3 -> 4
  shortHvcc[22] = 1; // numOfArrays = 1
  shortHvcc[23] = 32; // VPS
  shortHvcc.writeUInt16BE(1, 24); // numNalus = 1 (but length field missing!)
  const parsedCfg = parseHevcDecoderConfig(shortHvcc);
  assert.ok(parsedCfg);
  assert.equal(parsedCfg.truncated, true);
  assert.equal(parsedCfg.lengthSize, 4);
});

test("public/codecs/hevc-view.js obeys English-only and CSP no-inline-style rules", () => {
  const viewSource = readFileSync(new URL("../public/codecs/hevc-view.js", import.meta.url), "utf8");
  assert.doesNotMatch(viewSource, /\p{Script=Han}/u, "hevc-view.js must be English-only");
  assert.doesNotMatch(viewSource, /\bstyle\s*=/i, "hevc-view.js must not emit inline style attributes");
});
