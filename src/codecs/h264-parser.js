import {
  InputFormat,
  SCHEMA_VERSION,
  Severity,
  byteRange,
  diagnostic,
  finalizeReport,
} from "../model.js";
import {
  ExpGolombBitReader,
  createSyntaxNodeBuilder,
  findIsoBmffBoxes,
  findMatroskaCodecPrivate,
  removeEmulationPreventionBytes,
  scanAnnexBNalus,
  scanLengthPrefixedNalus,
} from "./bit-utils.js";
import { resolveH264ReferencePictures } from "./reference-pictures.js";

export const DEFAULT_MAX_OBUS = 250_000;
export const DEFAULT_MAX_SYNTAX_NODES = 500_000;
export const DEFAULT_MAX_FRAMES = 250_000;

export const H264_NALU_TYPE_NAMES = Object.freeze({
  0: "unspecified",
  1: "non_idr_slice",
  2: "slice_dp_a",
  3: "slice_dp_b",
  4: "slice_dp_c",
  5: "idr_slice",
  6: "sei",
  7: "sps",
  8: "pps",
  9: "aud",
  10: "end_of_seq",
  11: "end_of_stream",
  12: "filler",
  13: "sps_ext",
  14: "prefix_nal",
  15: "subset_sps",
  16: "dps",
  17: "reserved",
  18: "reserved",
  19: "aux_slice",
  20: "slice_ext",
  21: "slice_ext_3d",
  22: "reserved",
  23: "reserved",
});

export const H264_SLICE_TYPE_NAMES = Object.freeze({
  0: "P",
  1: "B",
  2: "I",
  3: "SP",
  4: "SI",
});

export const H264_CHROMA_FORMAT_NAMES = Object.freeze({
  0: "4:0:0",
  1: "4:2:0",
  2: "4:2:2",
  3: "4:4:4",
});

export const H264_SEI_PAYLOAD_TYPE_NAMES = Object.freeze({
  0: "buffering_period",
  1: "pic_timing",
  2: "pan_scan_rect",
  3: "filler_payload",
  4: "user_data_registered_itu_t_t35",
  5: "user_data_unregistered",
  6: "recovery_point",
  7: "dec_ref_pic_marking_repetition",
  8: "spare_pic",
  9: "scene_info",
  19: "film_grain_characteristics",
  45: "frame_packing_arrangement",
  137: "mastering_display_colour_volume",
  144: "content_light_level_info",
  147: "alternative_transfer_characteristics",
});

const HIGH_PROFILE_IDCS = new Set([
  44, 83, 86, 100, 110, 118, 122, 128, 134, 135, 138, 139, 244,
]);

const KNOWN_H264_PROFILES = new Set([
  44, 66, 77, 83, 86, 88, 100, 110, 118, 122, 128, 134, 135, 138, 139, 144, 244,
]);

const VCL_NALU_TYPES = new Set([1, 2, 3, 4, 5]);
const PARSED_SLICE_NALU_TYPES = new Set([1, 2, 5]);
const ACCESS_UNIT_START_NON_VCL_TYPES = new Set([6, 7, 8, 9, 14, 15, 16]);

export function h264NaluType(code) {
  return {
    code,
    name: H264_NALU_TYPE_NAMES[code] ?? "unspecified",
  };
}

function validateBudgets(maxObus, maxSyntaxNodes, maxFrames) {
  if (!Number.isSafeInteger(maxObus) || maxObus < 1) {
    throw new RangeError("maxObus must be a positive safe integer");
  }
  if (!Number.isSafeInteger(maxSyntaxNodes) || maxSyntaxNodes < 1) {
    throw new RangeError("maxSyntaxNodes must be a positive safe integer");
  }
  if (!Number.isSafeInteger(maxFrames) || maxFrames < 1) {
    throw new RangeError("maxFrames must be a positive safe integer");
  }
}

function readU(reader, bits) {
  if (bits === 0) return 0;
  if (reader.remaining < bits) {
    throw new RangeError(`unexpected end of RBSP while reading u(${bits})`);
  }
  return reader.readBits(bits);
}

function readUe(reader) {
  if (reader.remaining < 1) {
    throw new RangeError("unexpected end of RBSP while reading ue(v)");
  }
  return reader.readUe();
}

function readSe(reader) {
  if (reader.remaining < 1) {
    throw new RangeError("unexpected end of RBSP while reading se(v)");
  }
  return reader.readSe();
}

function addU(reader, builder, path, bits, description = null) {
  const bitStart = reader.position;
  const value = readU(reader, bits);
  builder.add(path, value, {
    bitStart,
    bitLength: bits,
    coding: `u(${bits})`,
    description,
  });
  return value;
}

function addUe(reader, builder, path, description = null) {
  const bitStart = reader.position;
  const value = readUe(reader);
  builder.add(path, value, {
    bitStart,
    bitLength: reader.position - bitStart,
    coding: "ue(v)",
    description,
  });
  return value;
}

function addSe(reader, builder, path, description = null) {
  const bitStart = reader.position;
  const value = readSe(reader);
  builder.add(path, value, {
    bitStart,
    bitLength: reader.position - bitStart,
    coding: "se(v)",
    description,
  });
  return value;
}

function skipScalingList(reader, sizeOfScalingList) {
  let lastScale = 8;
  let nextScale = 8;
  for (let j = 0; j < sizeOfScalingList; j += 1) {
    if (nextScale !== 0) {
      const deltaScale = readSe(reader);
      nextScale = (lastScale + deltaScale + 256) % 256;
    }
    lastScale = nextScale === 0 ? lastScale : nextScale;
  }
}

/**
 * Checks whether a raw buffer looks like an H.264/AVC Annex-B elementary bitstream,
 * distinguishing 1-byte H.264 NALU headers from 2-byte HEVC NALU headers and containers.
 */
export function isH264AnnexB(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  // Reject known container magic bytes
  if (buffer.toString("ascii", 0, 4) === "DKIF") return false;
  if (buffer.length >= 12 && buffer.toString("ascii", 4, 8) === "ftyp") return false;
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    return false;
  }

  const scanLimit = Math.min(buffer.length, 65_536);
  const nalus = scanAnnexBNalus(buffer, { start: 0, end: scanLimit, maxNalus: 64 });
  if (nalus.length === 0) return false;

  // Leading bytes before the first start code must be zero padding (at most a few bytes)
  const firstOffset = nalus[0].startCodeStart;
  if (firstOffset > 16) return false;
  for (let i = 0; i < firstOffset; i += 1) {
    if (buffer[i] !== 0x00) return false;
  }

  let h264Score = 0;
  let hevcScore = 0;
  let validH264 = 0;
  let invalidH264 = 0;

  for (const nalu of nalus) {
    if (nalu.nalLength < 1) continue;
    const b0 = buffer[nalu.nalStart];
    const b1 = nalu.nalLength >= 2 ? buffer[nalu.nalStart + 1] : 0;
    const b3 = nalu.nalLength >= 4 ? buffer[nalu.nalStart + 3] : 0;

    const forbidden = (b0 >> 7) & 1;
    if (forbidden !== 0) {
      invalidH264 += 1;
      continue;
    }

    const h264Nri = (b0 >> 5) & 0x03;
    const h264Type = b0 & 0x1f;

    const hevcType = (b0 >> 1) & 0x3f;
    const hevcLayerId = ((b0 & 1) << 5) | (b1 >> 3);
    const hevcTid = b1 & 0x07;

    if (hevcLayerId === 0 && hevcTid >= 1) {
      if (hevcType === 32 || hevcType === 33 || hevcType === 34) {
        hevcScore += 6;
      } else if (hevcType === 35 || hevcType === 39 || hevcType === 40) {
        hevcScore += 2;
      } else if (hevcType >= 19 && hevcType <= 21) {
        hevcScore += 3;
      }
    }

    if (h264Type < 1 || h264Type > 15) {
      if (h264Type < 19 || h264Type > 21) {
        invalidH264 += 1;
        continue;
      }
    }

    validH264 += 1;
    if (h264Type === 7 && h264Nri > 0 && nalu.nalLength >= 4 && KNOWN_H264_PROFILES.has(b1) && b3 <= 62) {
      h264Score += 7;
    } else if (h264Type === 8 && h264Nri > 0 && nalu.nalLength >= 2) {
      h264Score += 5;
    } else if (h264Type === 5 && h264Nri > 0) {
      h264Score += 4;
    } else if (h264Type === 9 && nalu.nalLength >= 2) {
      h264Score += 3;
    } else if (h264Type === 6 && nalu.nalLength >= 2) {
      h264Score += 2;
    } else if (h264Type === 1 && nalu.nalLength >= 2) {
      h264Score += 2;
    } else if (h264Type >= 10 && h264Type <= 15) {
      h264Score += 1;
    }
  }

  return validH264 > 0 && invalidH264 === 0 && h264Score > hevcScore && h264Score >= 2;
}

/**
 * Parses an ISO/IEC 14496-15 AVCDecoderConfigurationRecord (`avcC` box payload
 * or Matroska `V_MPEG4/ISO/AVC` `CodecPrivate`) and returns exact raw file byte
 * ranges for embedded SPS/PPS/SPS_EXT NALUs and the NALU length prefix size.
 */
export function parseAvcDecoderConfig(buffer, offset = 0, length = buffer.length - offset) {
  if (!Buffer.isBuffer(buffer)) {
    throw new TypeError("parseAvcDecoderConfig expects a Buffer");
  }
  const safeOffset = Math.max(0, Math.min(offset, buffer.length));
  const end = Math.min(buffer.length, safeOffset + Math.max(0, length));
  const available = end - safeOffset;

  if (available < 7) {
    return {
      valid: false,
      truncated: true,
      configurationVersion: available > 0 ? buffer[safeOffset] : null,
      profileIndication: null,
      profileCompatibility: null,
      levelIndication: null,
      lengthSizeMinusOne: 3,
      nalLengthSize: 4,
      spsNalus: [],
      ppsNalus: [],
      spsExtNalus: [],
      nalus: [],
      chromaFormat: null,
      bitDepthLuma: null,
      bitDepthChroma: null,
      byteRange: byteRange(safeOffset, available),
    };
  }

  const configurationVersion = buffer[safeOffset];
  const profileIndication = buffer[safeOffset + 1];
  const profileCompatibility = buffer[safeOffset + 2];
  const levelIndication = buffer[safeOffset + 3];
  const lengthSizeMinusOne = buffer[safeOffset + 4] & 0x03;
  const nalLengthSize = lengthSizeMinusOne + 1;
  const numSps = buffer[safeOffset + 5] & 0x1f;

  let cursor = safeOffset + 6;
  let truncated = false;
  const spsNalus = [];
  const ppsNalus = [];
  const spsExtNalus = [];

  for (let i = 0; i < numSps; i += 1) {
    if (cursor + 2 > end) {
      truncated = true;
      break;
    }
    const naluLength = buffer.readUInt16BE(cursor);
    const lenStart = cursor;
    cursor += 2;
    if (cursor + naluLength > end) {
      truncated = true;
      const avail = Math.max(0, end - cursor);
      if (avail > 0) {
        spsNalus.push({
          kind: "sps",
          startCodeStart: lenStart,
          startCodeLength: 2,
          nalStart: cursor,
          nalLength: avail,
          declaredLength: naluLength,
          truncated: true,
          byteRange: byteRange(cursor, avail),
        });
      }
      cursor = end;
      break;
    }
    if (naluLength > 0) {
      spsNalus.push({
        kind: "sps",
        startCodeStart: lenStart,
        startCodeLength: 2,
        nalStart: cursor,
        nalLength: naluLength,
        declaredLength: naluLength,
        truncated: false,
        byteRange: byteRange(cursor, naluLength),
      });
    }
    cursor += naluLength;
  }

  if (!truncated && cursor < end) {
    const numPps = buffer[cursor];
    cursor += 1;
    for (let i = 0; i < numPps; i += 1) {
      if (cursor + 2 > end) {
        truncated = true;
        break;
      }
      const naluLength = buffer.readUInt16BE(cursor);
      const lenStart = cursor;
      cursor += 2;
      if (cursor + naluLength > end) {
        truncated = true;
        const avail = Math.max(0, end - cursor);
        if (avail > 0) {
          ppsNalus.push({
            kind: "pps",
            startCodeStart: lenStart,
            startCodeLength: 2,
            nalStart: cursor,
            nalLength: avail,
            declaredLength: naluLength,
            truncated: true,
            byteRange: byteRange(cursor, avail),
          });
        }
        cursor = end;
        break;
      }
      if (naluLength > 0) {
        ppsNalus.push({
          kind: "pps",
          startCodeStart: lenStart,
          startCodeLength: 2,
          nalStart: cursor,
          nalLength: naluLength,
          declaredLength: naluLength,
          truncated: false,
          byteRange: byteRange(cursor, naluLength),
        });
      }
      cursor += naluLength;
    }
  }

  let chromaFormat = null;
  let bitDepthLuma = null;
  let bitDepthChroma = null;
  if (
    !truncated
    && (profileIndication === 100 || profileIndication === 110
      || profileIndication === 122 || profileIndication === 144)
    && cursor + 4 <= end
  ) {
    chromaFormat = buffer[cursor] & 0x03;
    bitDepthLuma = (buffer[cursor + 1] & 0x07) + 8;
    bitDepthChroma = (buffer[cursor + 2] & 0x07) + 8;
    const numSpsExt = buffer[cursor + 3];
    cursor += 4;
    for (let i = 0; i < numSpsExt; i += 1) {
      if (cursor + 2 > end) {
        truncated = true;
        break;
      }
      const naluLength = buffer.readUInt16BE(cursor);
      const lenStart = cursor;
      cursor += 2;
      if (cursor + naluLength > end) {
        truncated = true;
        break;
      }
      if (naluLength > 0) {
        spsExtNalus.push({
          kind: "sps_ext",
          startCodeStart: lenStart,
          startCodeLength: 2,
          nalStart: cursor,
          nalLength: naluLength,
          declaredLength: naluLength,
          truncated: false,
          byteRange: byteRange(cursor, naluLength),
        });
      }
      cursor += naluLength;
    }
  }

  const valid = configurationVersion === 1 && (spsNalus.length > 0 || ppsNalus.length > 0);
  return {
    valid,
    truncated,
    configurationVersion,
    profileIndication,
    profileCompatibility,
    levelIndication,
    lengthSizeMinusOne,
    nalLengthSize,
    spsNalus,
    ppsNalus,
    spsExtNalus,
    nalus: [...spsNalus, ...ppsNalus, ...spsExtNalus],
    chromaFormat,
    bitDepthLuma,
    bitDepthChroma,
    byteRange: byteRange(safeOffset, available),
  };
}

function parseHrdParameters(reader, builder, prefix) {
  const cpbCntMinus1 = addUe(reader, builder, `${prefix}.cpb_cnt_minus1`);
  if (cpbCntMinus1 > 31) {
    throw new RangeError(`invalid HRD cpb_cnt_minus1: ${cpbCntMinus1}`);
  }
  const bitRateScale = addU(reader, builder, `${prefix}.bit_rate_scale`, 4);
  const cpbSizeScale = addU(reader, builder, `${prefix}.cpb_size_scale`, 4);

  const schedules = [];
  for (let i = 0; i <= cpbCntMinus1; i += 1) {
    const bitRateValueMinus1 = addUe(reader, builder, `${prefix}.bit_rate_value_minus1[${i}]`);
    const cpbSizeValueMinus1 = addUe(reader, builder, `${prefix}.cpb_size_value_minus1[${i}]`);
    const cbrFlag = addU(reader, builder, `${prefix}.cbr_flag[${i}]`, 1);
    const bitRateBps = (bitRateValueMinus1 + 1) * (2 ** (6 + bitRateScale));
    const cpbSizeBits = (cpbSizeValueMinus1 + 1) * (2 ** (4 + cpbSizeScale));
    schedules.push({
      schedSelIdx: i,
      bitRateValueMinus1,
      cpbSizeValueMinus1,
      cbrFlag,
      bitRateBps,
      cpbSizeBits,
    });
  }

  const initialCpbRemovalDelayLengthMinus1 = addU(
    reader,
    builder,
    `${prefix}.initial_cpb_removal_delay_length_minus1`,
    5,
  );
  const cpbRemovalDelayLengthMinus1 = addU(
    reader,
    builder,
    `${prefix}.cpb_removal_delay_length_minus1`,
    5,
  );
  const dpbOutputDelayLengthMinus1 = addU(
    reader,
    builder,
    `${prefix}.dpb_output_delay_length_minus1`,
    5,
  );
  const timeOffsetLength = addU(reader, builder, `${prefix}.time_offset_length`, 5);

  return {
    cpbCntMinus1,
    bitRateScale,
    cpbSizeScale,
    schedules,
    cbrFlag: schedules[0]?.cbrFlag ?? 0,
    bitRateBps: schedules[0]?.bitRateBps ?? null,
    cpbSizeBits: schedules[0]?.cpbSizeBits ?? null,
    initialCpbRemovalDelayLengthMinus1,
    cpbRemovalDelayLengthMinus1,
    dpbOutputDelayLengthMinus1,
    timeOffsetLength,
  };
}

function parseSpsPayload(rbsp, rbspToRawOffset, obu, { nextSyntaxNodeId, maxNodes }) {
  const builder = createSyntaxNodeBuilder({
    nextSyntaxNodeId,
    obuId: obu.obuId,
    frameId: obu.frameId,
    payloadStart: obu.payloadRange.start,
    rbspToRawOffset,
    maxNodes,
  });
  const diagnostics = [];
  const reader = new ExpGolombBitReader(rbsp);
  let summary = null;
  let status = "complete";

  try {
    const profileIdc = addU(reader, builder, "sps.profile_idc", 8);
    const constraintSet0Flag = addU(reader, builder, "sps.constraint_set0_flag", 1);
    const constraintSet1Flag = addU(reader, builder, "sps.constraint_set1_flag", 1);
    const constraintSet2Flag = addU(reader, builder, "sps.constraint_set2_flag", 1);
    const constraintSet3Flag = addU(reader, builder, "sps.constraint_set3_flag", 1);
    const constraintSet4Flag = addU(reader, builder, "sps.constraint_set4_flag", 1);
    const constraintSet5Flag = addU(reader, builder, "sps.constraint_set5_flag", 1);
    addU(reader, builder, "sps.reserved_zero_2bits", 2);
    const levelIdc = addU(reader, builder, "sps.level_idc", 8);
    const seqParameterSetId = addUe(reader, builder, "sps.seq_parameter_set_id");
    if (seqParameterSetId > 31) {
      throw new RangeError(`seq_parameter_set_id ${seqParameterSetId} exceeds 31`);
    }

    let chromaFormatIdc = 1;
    let separateColourPlaneFlag = 0;
    let bitDepthLumaMinus8 = 0;
    let bitDepthChromaMinus8 = 0;
    let qpprimeYZeroTransformBypassFlag = 0;
    let seqScalingMatrixPresentFlag = 0;

    if (HIGH_PROFILE_IDCS.has(profileIdc)) {
      chromaFormatIdc = addUe(reader, builder, "sps.chroma_format_idc");
      if (chromaFormatIdc > 3) {
        throw new RangeError(`invalid chroma_format_idc: ${chromaFormatIdc}`);
      }
      if (chromaFormatIdc === 3) {
        separateColourPlaneFlag = addU(reader, builder, "sps.separate_colour_plane_flag", 1);
      }
      bitDepthLumaMinus8 = addUe(reader, builder, "sps.bit_depth_luma_minus8");
      bitDepthChromaMinus8 = addUe(reader, builder, "sps.bit_depth_chroma_minus8");
      qpprimeYZeroTransformBypassFlag = addU(
        reader,
        builder,
        "sps.qpprime_y_zero_transform_bypass_flag",
        1,
      );
      seqScalingMatrixPresentFlag = addU(
        reader,
        builder,
        "sps.seq_scaling_matrix_present_flag",
        1,
      );
      if (seqScalingMatrixPresentFlag) {
        const listCount = chromaFormatIdc !== 3 ? 8 : 12;
        for (let i = 0; i < listCount; i += 1) {
          const present = addU(reader, builder, `sps.seq_scaling_list_present_flag[${i}]`, 1);
          if (present) {
            skipScalingList(reader, i < 6 ? 16 : 64);
          }
        }
      }
    }

    const log2MaxFrameNumMinus4 = addUe(reader, builder, "sps.log2_max_frame_num_minus4");
    if (log2MaxFrameNumMinus4 > 12) {
      throw new RangeError(`log2_max_frame_num_minus4 ${log2MaxFrameNumMinus4} exceeds 12`);
    }
    const picOrderCntType = addUe(reader, builder, "sps.pic_order_cnt_type");
    let log2MaxPicOrderCntLsbMinus4 = 0;
    let deltaPicOrderAlwaysZeroFlag = 0;
    let offsetForNonRefPic = 0;
    let offsetForTopToBottomField = 0;
    let numRefFramesInPicOrderCntCycle = 0;
    const offsetForRefFrame = [];

    if (picOrderCntType === 0) {
      log2MaxPicOrderCntLsbMinus4 = addUe(reader, builder, "sps.log2_max_pic_order_cnt_lsb_minus4");
      if (log2MaxPicOrderCntLsbMinus4 > 12) {
        throw new RangeError(
          `log2_max_pic_order_cnt_lsb_minus4 ${log2MaxPicOrderCntLsbMinus4} exceeds 12`,
        );
      }
    } else if (picOrderCntType === 1) {
      deltaPicOrderAlwaysZeroFlag = addU(reader, builder, "sps.delta_pic_order_always_zero_flag", 1);
      offsetForNonRefPic = addSe(reader, builder, "sps.offset_for_non_ref_pic");
      offsetForTopToBottomField = addSe(reader, builder, "sps.offset_for_top_to_bottom_field");
      numRefFramesInPicOrderCntCycle = addUe(
        reader,
        builder,
        "sps.num_ref_frames_in_pic_order_cnt_cycle",
      );
      if (numRefFramesInPicOrderCntCycle > 255) {
        throw new RangeError(
          `num_ref_frames_in_pic_order_cnt_cycle ${numRefFramesInPicOrderCntCycle} exceeds 255`,
        );
      }
      for (let i = 0; i < numRefFramesInPicOrderCntCycle; i += 1) {
        offsetForRefFrame.push(addSe(reader, builder, `sps.offset_for_ref_frame[${i}]`));
      }
    } else if (picOrderCntType > 2) {
      throw new RangeError(`invalid pic_order_cnt_type: ${picOrderCntType}`);
    }

    const maxNumRefFrames = addUe(reader, builder, "sps.max_num_ref_frames");
    const gapsInFrameNumValueAllowedFlag = addU(
      reader,
      builder,
      "sps.gaps_in_frame_num_value_allowed_flag",
      1,
    );
    const picWidthInMbsMinus1 = addUe(reader, builder, "sps.pic_width_in_mbs_minus1");
    const picHeightInMapUnitsMinus1 = addUe(reader, builder, "sps.pic_height_in_map_units_minus1");
    const frameMbsOnlyFlag = addU(reader, builder, "sps.frame_mbs_only_flag", 1);
    let mbAdaptiveFrameFieldFlag = 0;
    if (!frameMbsOnlyFlag) {
      mbAdaptiveFrameFieldFlag = addU(reader, builder, "sps.mb_adaptive_frame_field_flag", 1);
    }
    const direct8x8InferenceFlag = addU(reader, builder, "sps.direct_8x8_inference_flag", 1);
    const frameCroppingFlag = addU(reader, builder, "sps.frame_cropping_flag", 1);

    let cropLeft = 0;
    let cropRight = 0;
    let cropTop = 0;
    let cropBottom = 0;
    if (frameCroppingFlag) {
      cropLeft = addUe(reader, builder, "sps.frame_crop_left_offset");
      cropRight = addUe(reader, builder, "sps.frame_crop_right_offset");
      cropTop = addUe(reader, builder, "sps.frame_crop_top_offset");
      cropBottom = addUe(reader, builder, "sps.frame_crop_bottom_offset");
    }

    const chromaArrayType = separateColourPlaneFlag === 0 ? chromaFormatIdc : 0;
    const subWidthC = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
    const subHeightC = chromaFormatIdc === 1 ? 2 : 1;
    const cropUnitX = chromaArrayType === 0 ? 1 : subWidthC;
    const cropUnitY = (chromaArrayType === 0 ? 1 : subHeightC) * (2 - frameMbsOnlyFlag);

    const mbCols = picWidthInMbsMinus1 + 1;
    const mbRows = (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1);
    const codedWidth = mbCols * 16;
    const codedHeight = mbRows * 16;
    const frameWidth = Math.max(0, codedWidth - (cropLeft + cropRight) * cropUnitX);
    const frameHeight = Math.max(0, codedHeight - (cropTop + cropBottom) * cropUnitY);

    builder.add("sps.frame_width", frameWidth, {
      bitStart: reader.position,
      bitLength: 0,
      coding: "inferred",
    });
    builder.add("sps.frame_height", frameHeight, {
      bitStart: reader.position,
      bitLength: 0,
      coding: "inferred",
    });

    const vuiParametersPresentFlag = addU(reader, builder, "sps.vui_parameters_present_flag", 1);
    let vui = null;
    if (vuiParametersPresentFlag) {
      vui = {
        aspectRatioInfoPresentFlag: 0,
        aspectRatioIdc: null,
        sarWidth: null,
        sarHeight: null,
        videoSignalTypePresentFlag: 0,
        videoFormat: null,
        videoFullRangeFlag: null,
        colourDescriptionPresentFlag: 0,
        colourPrimaries: null,
        transferCharacteristics: null,
        matrixCoefficients: null,
        timingInfoPresentFlag: 0,
        numUnitsInTick: null,
        timeScale: null,
        fixedFrameRateFlag: null,
        nalHrdParametersPresentFlag: 0,
        nalHrd: null,
        vclHrdParametersPresentFlag: 0,
        vclHrd: null,
        lowDelayHrdFlag: null,
        picStructPresentFlag: 0,
        bitstreamRestrictionFlag: 0,
        maxNumReorderFrames: null,
        maxDecFrameBuffering: null,
      };

      vui.aspectRatioInfoPresentFlag = addU(
        reader,
        builder,
        "sps.vui.aspect_ratio_info_present_flag",
        1,
      );
      if (vui.aspectRatioInfoPresentFlag) {
        vui.aspectRatioIdc = addU(reader, builder, "sps.vui.aspect_ratio_idc", 8);
        if (vui.aspectRatioIdc === 255) {
          vui.sarWidth = addU(reader, builder, "sps.vui.sar_width", 16);
          vui.sarHeight = addU(reader, builder, "sps.vui.sar_height", 16);
        }
      }

      const overscanInfoPresentFlag = addU(
        reader,
        builder,
        "sps.vui.overscan_info_present_flag",
        1,
      );
      if (overscanInfoPresentFlag) {
        addU(reader, builder, "sps.vui.overscan_appropriate_flag", 1);
      }

      vui.videoSignalTypePresentFlag = addU(
        reader,
        builder,
        "sps.vui.video_signal_type_present_flag",
        1,
      );
      if (vui.videoSignalTypePresentFlag) {
        vui.videoFormat = addU(reader, builder, "sps.vui.video_format", 3);
        vui.videoFullRangeFlag = addU(reader, builder, "sps.vui.video_full_range_flag", 1);
        vui.colourDescriptionPresentFlag = addU(
          reader,
          builder,
          "sps.vui.colour_description_present_flag",
          1,
        );
        if (vui.colourDescriptionPresentFlag) {
          vui.colourPrimaries = addU(reader, builder, "sps.vui.colour_primaries", 8);
          vui.transferCharacteristics = addU(
            reader,
            builder,
            "sps.vui.transfer_characteristics",
            8,
          );
          vui.matrixCoefficients = addU(reader, builder, "sps.vui.matrix_coefficients", 8);
        }
      }

      const chromaLocInfoPresentFlag = addU(
        reader,
        builder,
        "sps.vui.chroma_loc_info_present_flag",
        1,
      );
      if (chromaLocInfoPresentFlag) {
        addUe(reader, builder, "sps.vui.chroma_sample_loc_type_top_field");
        addUe(reader, builder, "sps.vui.chroma_sample_loc_type_bottom_field");
      }

      vui.timingInfoPresentFlag = addU(reader, builder, "sps.vui.timing_info_present_flag", 1);
      if (vui.timingInfoPresentFlag) {
        vui.numUnitsInTick = addU(reader, builder, "sps.vui.num_units_in_tick", 32);
        vui.timeScale = addU(reader, builder, "sps.vui.time_scale", 32);
        vui.fixedFrameRateFlag = addU(reader, builder, "sps.vui.fixed_frame_rate_flag", 1);
      }

      vui.nalHrdParametersPresentFlag = addU(
        reader,
        builder,
        "sps.vui.nal_hrd_parameters_present_flag",
        1,
      );
      if (vui.nalHrdParametersPresentFlag) {
        vui.nalHrd = parseHrdParameters(reader, builder, "sps.vui.nal_hrd");
      }

      vui.vclHrdParametersPresentFlag = addU(
        reader,
        builder,
        "sps.vui.vcl_hrd_parameters_present_flag",
        1,
      );
      if (vui.vclHrdParametersPresentFlag) {
        vui.vclHrd = parseHrdParameters(reader, builder, "sps.vui.vcl_hrd");
      }

      if (vui.nalHrdParametersPresentFlag || vui.vclHrdParametersPresentFlag) {
        vui.lowDelayHrdFlag = addU(reader, builder, "sps.vui.low_delay_hrd_flag", 1);
      }

      vui.picStructPresentFlag = addU(reader, builder, "sps.vui.pic_struct_present_flag", 1);

      vui.bitstreamRestrictionFlag = addU(
        reader,
        builder,
        "sps.vui.bitstream_restriction_flag",
        1,
      );
      if (vui.bitstreamRestrictionFlag) {
        addU(reader, builder, "sps.vui.motion_vectors_over_pic_boundaries_flag", 1);
        addUe(reader, builder, "sps.vui.max_bytes_per_pic_denom");
        addUe(reader, builder, "sps.vui.max_bits_per_mb_denom");
        addUe(reader, builder, "sps.vui.log2_max_mv_length_horizontal");
        addUe(reader, builder, "sps.vui.log2_max_mv_length_vertical");
        vui.maxNumReorderFrames = addUe(reader, builder, "sps.vui.max_num_reorder_frames");
        vui.maxDecFrameBuffering = addUe(reader, builder, "sps.vui.max_dec_frame_buffering");
      }
    }

    summary = {
      spsId: seqParameterSetId,
      seqParameterSetId,
      profileIdc,
      constraintSetFlags: [
        constraintSet0Flag,
        constraintSet1Flag,
        constraintSet2Flag,
        constraintSet3Flag,
        constraintSet4Flag,
        constraintSet5Flag,
      ],
      levelIdc,
      chromaFormatIdc,
      chromaFormat: H264_CHROMA_FORMAT_NAMES[chromaFormatIdc] ?? "4:2:0",
      separateColourPlaneFlag,
      chromaArrayType,
      bitDepthLumaMinus8,
      bitDepthChromaMinus8,
      bitDepth: 8 + bitDepthLumaMinus8,
      qpprimeYZeroTransformBypassFlag,
      seqScalingMatrixPresentFlag,
      log2MaxFrameNumMinus4,
      picOrderCntType,
      log2MaxPicOrderCntLsbMinus4,
      deltaPicOrderAlwaysZeroFlag,
      offsetForNonRefPic,
      offsetForTopToBottomField,
      numRefFramesInPicOrderCntCycle,
      offsetForRefFrame,
      maxNumRefFrames,
      gapsInFrameNumValueAllowedFlag,
      picWidthInMbsMinus1,
      picHeightInMapUnitsMinus1,
      frameMbsOnlyFlag,
      mbAdaptiveFrameFieldFlag,
      direct8x8InferenceFlag,
      frameCroppingFlag,
      crop: { left: cropLeft, right: cropRight, top: cropTop, bottom: cropBottom },
      mbCols,
      mbRows,
      codedWidth,
      codedHeight,
      frameWidth,
      frameHeight,
      vuiParametersPresentFlag,
      vui,
    };
  } catch (error) {
    status = "error";
    diagnostics.push(
      diagnostic(
        "H264_SPS_PARSE_ERROR",
        Severity.ERROR,
        `Failed to parse H.264 SPS NALU: ${error.message}`,
        { range: obu.payloadRange, frameId: obu.frameId, obuId: obu.obuId },
      ),
    );
  }

  return {
    status,
    summary,
    nodes: builder.nodes,
    nextSyntaxNodeId: builder.nextSyntaxNodeId,
    parsedBitLength: reader.position,
    diagnostics,
  };
}

function parsePpsPayload(rbsp, rbspToRawOffset, obu, spsMap, { nextSyntaxNodeId, maxNodes }) {
  const builder = createSyntaxNodeBuilder({
    nextSyntaxNodeId,
    obuId: obu.obuId,
    frameId: obu.frameId,
    payloadStart: obu.payloadRange.start,
    rbspToRawOffset,
    maxNodes,
  });
  const diagnostics = [];
  const reader = new ExpGolombBitReader(rbsp);
  let summary = null;
  let status = "complete";

  try {
    const picParameterSetId = addUe(reader, builder, "pps.pic_parameter_set_id");
    if (picParameterSetId > 255) {
      throw new RangeError(`pic_parameter_set_id ${picParameterSetId} exceeds 255`);
    }
    const seqParameterSetId = addUe(reader, builder, "pps.seq_parameter_set_id");
    const entropyCodingModeFlag = addU(reader, builder, "pps.entropy_coding_mode_flag", 1);
    const bottomFieldPicOrderInFramePresentFlag = addU(
      reader,
      builder,
      "pps.bottom_field_pic_order_in_frame_present_flag",
      1,
    );
    const numSliceGroupsMinus1 = addUe(reader, builder, "pps.num_slice_groups_minus1");
    let sliceGroupMapType = null;
    let sliceGroupChangeRateMinus1 = 0;

    if (numSliceGroupsMinus1 > 0) {
      if (numSliceGroupsMinus1 > 7) {
        throw new RangeError(`num_slice_groups_minus1 ${numSliceGroupsMinus1} exceeds 7`);
      }
      sliceGroupMapType = addUe(reader, builder, "pps.slice_group_map_type");
      if (sliceGroupMapType === 0) {
        for (let i = 0; i <= numSliceGroupsMinus1; i += 1) {
          addUe(reader, builder, `pps.run_length_minus1[${i}]`);
        }
      } else if (sliceGroupMapType === 2) {
        for (let i = 0; i < numSliceGroupsMinus1; i += 1) {
          addUe(reader, builder, `pps.top_left[${i}]`);
          addUe(reader, builder, `pps.bottom_right[${i}]`);
        }
      } else if (sliceGroupMapType === 3 || sliceGroupMapType === 4 || sliceGroupMapType === 5) {
        addU(reader, builder, "pps.slice_group_change_direction_flag", 1);
        sliceGroupChangeRateMinus1 = addUe(reader, builder, "pps.slice_group_change_rate_minus1");
      } else if (sliceGroupMapType === 6) {
        const picSizeInMapUnitsMinus1 = addUe(reader, builder, "pps.pic_size_in_map_units_minus1");
        const bits = Math.max(1, Math.ceil(Math.log2(numSliceGroupsMinus1 + 1)));
        const count = Math.min(picSizeInMapUnitsMinus1 + 1, 65_536);
        for (let i = 0; i < count; i += 1) {
          readU(reader, bits);
        }
      }
    }

    const numRefIdxL0DefaultActiveMinus1 = addUe(
      reader,
      builder,
      "pps.num_ref_idx_l0_default_active_minus1",
    );
    const numRefIdxL1DefaultActiveMinus1 = addUe(
      reader,
      builder,
      "pps.num_ref_idx_l1_default_active_minus1",
    );
    const weightedPredFlag = addU(reader, builder, "pps.weighted_pred_flag", 1);
    const weightedBipredIdc = addU(reader, builder, "pps.weighted_bipred_idc", 2);
    const picInitQpMinus26 = addSe(reader, builder, "pps.pic_init_qp_minus26");
    const initQp = 26 + picInitQpMinus26;
    builder.add("pps.pic_init_qp", initQp, {
      bitStart: reader.position,
      bitLength: 0,
      coding: "inferred",
    });
    const picInitQsMinus26 = addSe(reader, builder, "pps.pic_init_qs_minus26");
    const chromaQpIndexOffset = addSe(reader, builder, "pps.chroma_qp_index_offset");
    const deblockingFilterControlPresentFlag = addU(
      reader,
      builder,
      "pps.deblocking_filter_control_present_flag",
      1,
    );
    const constrainedIntraPredFlag = addU(reader, builder, "pps.constrained_intra_pred_flag", 1);
    const redundantPicCntPresentFlag = addU(
      reader,
      builder,
      "pps.redundant_pic_cnt_present_flag",
      1,
    );

    let transform8x8ModeFlag = 0;
    let picScalingMatrixPresentFlag = 0;
    let secondChromaQpIndexOffset = chromaQpIndexOffset;

    if (reader.moreRbspData()) {
      transform8x8ModeFlag = addU(reader, builder, "pps.transform_8x8_mode_flag", 1);
      picScalingMatrixPresentFlag = addU(reader, builder, "pps.pic_scaling_matrix_present_flag", 1);
      if (picScalingMatrixPresentFlag) {
        const sps = spsMap.get(seqParameterSetId) ?? null;
        const chromaFormatIdc = sps?.chromaFormatIdc ?? 1;
        const listCount = 6 + (chromaFormatIdc !== 3 ? 2 : 6) * transform8x8ModeFlag;
        for (let i = 0; i < listCount; i += 1) {
          const present = addU(reader, builder, `pps.pic_scaling_list_present_flag[${i}]`, 1);
          if (present) {
            skipScalingList(reader, i < 6 ? 16 : 64);
          }
        }
      }
      secondChromaQpIndexOffset = addSe(reader, builder, "pps.second_chroma_qp_index_offset");
    }

    summary = {
      ppsId: picParameterSetId,
      picParameterSetId,
      spsId: seqParameterSetId,
      seqParameterSetId,
      entropyCodingModeFlag,
      entropyCoding: entropyCodingModeFlag ? "CABAC" : "CAVLC",
      bottomFieldPicOrderInFramePresentFlag,
      numSliceGroupsMinus1,
      sliceGroupMapType,
      sliceGroupChangeRateMinus1,
      numRefIdxL0DefaultActiveMinus1,
      numRefIdxL1DefaultActiveMinus1,
      weightedPredFlag,
      weightedBipredIdc,
      picInitQpMinus26,
      initQp,
      picInitQsMinus26,
      chromaQpIndexOffset,
      deblockingFilterControlPresentFlag,
      constrainedIntraPredFlag,
      redundantPicCntPresentFlag,
      transform8x8ModeFlag,
      picScalingMatrixPresentFlag,
      secondChromaQpIndexOffset,
    };
  } catch (error) {
    status = "error";
    diagnostics.push(
      diagnostic(
        "H264_PPS_PARSE_ERROR",
        Severity.ERROR,
        `Failed to parse H.264 PPS NALU: ${error.message}`,
        { range: obu.payloadRange, frameId: obu.frameId, obuId: obu.obuId },
      ),
    );
  }

  return {
    status,
    summary,
    nodes: builder.nodes,
    nextSyntaxNodeId: builder.nextSyntaxNodeId,
    parsedBitLength: reader.position,
    diagnostics,
  };
}

function formatUuid(bytes) {
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function decodePrintableText(bytes) {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0x00) end -= 1;
  if (end === 0) return "";
  const slice = bytes.subarray(0, end);
  let printable = 0;
  for (let i = 0; i < slice.length; i += 1) {
    const b = slice[i];
    if ((b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d) {
      printable += 1;
    }
  }
  if (printable / slice.length < 0.7) return null;
  return slice.toString("utf8").replace(/\0+$/u, "");
}

function parseSeiPayload(rbsp, rbspToRawOffset, obu, spsMap, activeSps, { nextSyntaxNodeId, maxNodes }) {
  const builder = createSyntaxNodeBuilder({
    nextSyntaxNodeId,
    obuId: obu.obuId,
    frameId: obu.frameId,
    payloadStart: obu.payloadRange.start,
    rbspToRawOffset,
    maxNodes,
  });
  const diagnostics = [];
  const messages = [];
  let cursor = 0;
  let status = "complete";

  try {
    let msgIdx = 0;
    while (cursor < rbsp.length) {
      // Stop at RBSP trailing bits byte (0x80 followed only by 0x00 padding)
      if (rbsp[cursor] === 0x80) {
        let onlyZeroAfter = true;
        for (let k = cursor + 1; k < rbsp.length; k += 1) {
          if (rbsp[k] !== 0x00) {
            onlyZeroAfter = false;
            break;
          }
        }
        if (onlyZeroAfter) break;
      }

      const typeStartByte = cursor;
      let payloadType = 0;
      while (cursor < rbsp.length && rbsp[cursor] === 0xff) {
        payloadType += 255;
        cursor += 1;
      }
      if (cursor >= rbsp.length) {
        throw new RangeError("truncated SEI payloadType");
      }
      payloadType += rbsp[cursor];
      cursor += 1;
      const typeEndByte = cursor;

      const sizeStartByte = cursor;
      let payloadSize = 0;
      while (cursor < rbsp.length && rbsp[cursor] === 0xff) {
        payloadSize += 255;
        cursor += 1;
      }
      if (cursor >= rbsp.length) {
        throw new RangeError("truncated SEI payloadSize");
      }
      payloadSize += rbsp[cursor];
      cursor += 1;
      const sizeEndByte = cursor;

      const payloadStartByte = cursor;
      const available = Math.max(0, rbsp.length - payloadStartByte);
      const actualSize = Math.min(payloadSize, available);
      const payloadTypeName = H264_SEI_PAYLOAD_TYPE_NAMES[payloadType] ?? `sei_type_${payloadType}`;
      const prefix = `sei.messages[${msgIdx}]`;

      builder.add(`${prefix}.payload_type`, payloadType, {
        bitStart: typeStartByte * 8,
        bitLength: (typeEndByte - typeStartByte) * 8,
        coding: "ff_byte+u(8)",
      });
      builder.add(`${prefix}.payload_type_name`, payloadTypeName, {
        bitStart: typeStartByte * 8,
        bitLength: 0,
        coding: "inferred",
      });
      builder.add(`${prefix}.payload_size`, payloadSize, {
        bitStart: sizeStartByte * 8,
        bitLength: (sizeEndByte - sizeStartByte) * 8,
        coding: "ff_byte+u(8)",
      });

      const msgRecord = {
        index: msgIdx,
        payloadType,
        payloadTypeName,
        payloadSize,
        text: null,
        uuid: null,
      };

      if (actualSize < payloadSize) {
        diagnostics.push(
          diagnostic(
            "H264_SEI_PAYLOAD_TRUNCATED",
            Severity.WARNING,
            `SEI message ${payloadTypeName} declares ${payloadSize} bytes but only ${actualSize} are available`,
            { range: obu.payloadRange, frameId: obu.frameId, obuId: obu.obuId },
          ),
        );
      }

      if (payloadType === 5 && actualSize >= 16) {
        // user_data_unregistered
        const uuidBytes = rbsp.subarray(payloadStartByte, payloadStartByte + 16);
        const uuid = formatUuid(uuidBytes);
        msgRecord.uuid = uuid;
        builder.add(`${prefix}.uuid`, uuid, {
          bitStart: payloadStartByte * 8,
          bitLength: 16 * 8,
          coding: "u(128)",
        });
        const textBytes = rbsp.subarray(payloadStartByte + 16, payloadStartByte + actualSize);
        const text = decodePrintableText(textBytes);
        if (text !== null) {
          msgRecord.text = text;
          builder.add(`${prefix}.user_data_text`, text, {
            bitStart: (payloadStartByte + 16) * 8,
            bitLength: Math.max(0, actualSize - 16) * 8,
            coding: "utf8",
          });
        }
      } else if (payloadType === 0 && actualSize > 0) {
        // buffering_period
        try {
          const seiReader = new ExpGolombBitReader(rbsp, {
            startByte: payloadStartByte,
            lengthBytes: actualSize,
          });
          const spsIdStart = seiReader.position;
          const spsId = readUe(seiReader);
          builder.add(`${prefix}.seq_parameter_set_id`, spsId, {
            bitStart: payloadStartByte * 8 + spsIdStart,
            bitLength: seiReader.position - spsIdStart,
            coding: "ue(v)",
          });
          msgRecord.seqParameterSetId = spsId;
          const sps = spsMap.get(spsId) ?? activeSps ?? null;
          if (sps?.vui?.nalHrd) {
            const delayBits = sps.vui.nalHrd.initialCpbRemovalDelayLengthMinus1 + 1;
            for (let i = 0; i <= sps.vui.nalHrd.cpbCntMinus1; i += 1) {
              if (seiReader.remaining < delayBits * 2) break;
              const p1 = seiReader.position;
              const d1 = readU(seiReader, delayBits);
              builder.add(`${prefix}.nal_initial_cpb_removal_delay[${i}]`, d1, {
                bitStart: payloadStartByte * 8 + p1,
                bitLength: delayBits,
                coding: `u(${delayBits})`,
              });
              const p2 = seiReader.position;
              const d2 = readU(seiReader, delayBits);
              builder.add(`${prefix}.nal_initial_cpb_removal_delay_offset[${i}]`, d2, {
                bitStart: payloadStartByte * 8 + p2,
                bitLength: delayBits,
                coding: `u(${delayBits})`,
              });
            }
          }
          if (sps?.vui?.vclHrd) {
            const delayBits = sps.vui.vclHrd.initialCpbRemovalDelayLengthMinus1 + 1;
            for (let i = 0; i <= sps.vui.vclHrd.cpbCntMinus1; i += 1) {
              if (seiReader.remaining < delayBits * 2) break;
              const p1 = seiReader.position;
              const d1 = readU(seiReader, delayBits);
              builder.add(`${prefix}.vcl_initial_cpb_removal_delay[${i}]`, d1, {
                bitStart: payloadStartByte * 8 + p1,
                bitLength: delayBits,
                coding: `u(${delayBits})`,
              });
              const p2 = seiReader.position;
              const d2 = readU(seiReader, delayBits);
              builder.add(`${prefix}.vcl_initial_cpb_removal_delay_offset[${i}]`, d2, {
                bitStart: payloadStartByte * 8 + p2,
                bitLength: delayBits,
                coding: `u(${delayBits})`,
              });
            }
          }
        } catch {
          // Best-effort for buffering_period without full HRD context
        }
      } else if (payloadType === 1 && actualSize > 0) {
        // pic_timing
        try {
          const sps = activeSps ?? null;
          if (sps?.vui) {
            const seiReader = new ExpGolombBitReader(rbsp, {
              startByte: payloadStartByte,
              lengthBytes: actualSize,
            });
            const hrd = sps.vui.nalHrd ?? sps.vui.vclHrd ?? null;
            if (hrd) {
              const cpbBits = hrd.cpbRemovalDelayLengthMinus1 + 1;
              const dpbBits = hrd.dpbOutputDelayLengthMinus1 + 1;
              if (seiReader.remaining >= cpbBits) {
                const p1 = seiReader.position;
                const cpbRemovalDelay = readU(seiReader, cpbBits);
                builder.add(`${prefix}.cpb_removal_delay`, cpbRemovalDelay, {
                  bitStart: payloadStartByte * 8 + p1,
                  bitLength: cpbBits,
                  coding: `u(${cpbBits})`,
                });
                msgRecord.cpbRemovalDelay = cpbRemovalDelay;
              }
              if (seiReader.remaining >= dpbBits) {
                const p2 = seiReader.position;
                const dpbOutputDelay = readU(seiReader, dpbBits);
                builder.add(`${prefix}.dpb_output_delay`, dpbOutputDelay, {
                  bitStart: payloadStartByte * 8 + p2,
                  bitLength: dpbBits,
                  coding: `u(${dpbBits})`,
                });
                msgRecord.dpbOutputDelay = dpbOutputDelay;
              }
            }
            if (sps.vui.picStructPresentFlag && seiReader.remaining >= 4) {
              const p3 = seiReader.position;
              const picStruct = readU(seiReader, 4);
              builder.add(`${prefix}.pic_struct`, picStruct, {
                bitStart: payloadStartByte * 8 + p3,
                bitLength: 4,
                coding: "u(4)",
              });
              msgRecord.picStruct = picStruct;
            }
          }
        } catch {
          // Best-effort pic_timing parsing
        }
      } else if (payloadType === 137 && actualSize >= 24) {
        // mastering_display_colour_volume
        const seiReader = new ExpGolombBitReader(rbsp, {
          startByte: payloadStartByte,
          lengthBytes: actualSize,
        });
        const primaries = [];
        for (let c = 0; c < 3; c += 1) {
          const pxPos = seiReader.position;
          const px = readU(seiReader, 16);
          builder.add(`${prefix}.display_primaries_x[${c}]`, px, {
            bitStart: payloadStartByte * 8 + pxPos,
            bitLength: 16,
            coding: "u(16)",
          });
          const pyPos = seiReader.position;
          const py = readU(seiReader, 16);
          builder.add(`${prefix}.display_primaries_y[${c}]`, py, {
            bitStart: payloadStartByte * 8 + pyPos,
            bitLength: 16,
            coding: "u(16)",
          });
          primaries.push({ x: px, y: py });
        }
        const wxPos = seiReader.position;
        const wx = readU(seiReader, 16);
        builder.add(`${prefix}.white_point_x`, wx, {
          bitStart: payloadStartByte * 8 + wxPos,
          bitLength: 16,
          coding: "u(16)",
        });
        const wyPos = seiReader.position;
        const wy = readU(seiReader, 16);
        builder.add(`${prefix}.white_point_y`, wy, {
          bitStart: payloadStartByte * 8 + wyPos,
          bitLength: 16,
          coding: "u(16)",
        });
        const maxLumPos = seiReader.position;
        const maxLum = readU(seiReader, 32);
        builder.add(`${prefix}.max_display_mastering_luminance`, maxLum, {
          bitStart: payloadStartByte * 8 + maxLumPos,
          bitLength: 32,
          coding: "u(32)",
        });
        const minLumPos = seiReader.position;
        const minLum = readU(seiReader, 32);
        builder.add(`${prefix}.min_display_mastering_luminance`, minLum, {
          bitStart: payloadStartByte * 8 + minLumPos,
          bitLength: 32,
          coding: "u(32)",
        });
        msgRecord.masteringDisplay = {
          primaries,
          whitePoint: { x: wx, y: wy },
          maxLuminance: maxLum,
          minLuminance: minLum,
        };
      } else if (payloadType === 144 && actualSize >= 4) {
        // content_light_level_info
        const seiReader = new ExpGolombBitReader(rbsp, {
          startByte: payloadStartByte,
          lengthBytes: actualSize,
        });
        const maxCllPos = seiReader.position;
        const maxCll = readU(seiReader, 16);
        builder.add(`${prefix}.max_content_light_level`, maxCll, {
          bitStart: payloadStartByte * 8 + maxCllPos,
          bitLength: 16,
          coding: "u(16)",
        });
        const maxFallPos = seiReader.position;
        const maxFall = readU(seiReader, 16);
        builder.add(`${prefix}.max_pic_average_light_level`, maxFall, {
          bitStart: payloadStartByte * 8 + maxFallPos,
          bitLength: 16,
          coding: "u(16)",
        });
        msgRecord.contentLightLevel = { maxCll, maxFall };
      }

      messages.push(msgRecord);
      cursor = payloadStartByte + actualSize;
      msgIdx += 1;
      if (actualSize < payloadSize || msgIdx >= 64) break;
    }
  } catch (error) {
    status = "error";
    diagnostics.push(
      diagnostic(
        "H264_SEI_PARSE_ERROR",
        Severity.ERROR,
        `Failed to parse H.264 SEI NALU: ${error.message}`,
        { range: obu.payloadRange, frameId: obu.frameId, obuId: obu.obuId },
      ),
    );
  }

  const primary = messages.find((m) => m.payloadType === 5 && m.text) ?? messages[0] ?? null;
  const summary = primary
    ? {
        metadataType: primary.payloadType,
        metadataTypeName: primary.payloadTypeName,
        payloadType: primary.payloadType,
        text: primary.text ?? null,
        uuid: primary.uuid ?? null,
        messages,
      }
    : null;

  return {
    status,
    summary,
    nodes: builder.nodes,
    nextSyntaxNodeId: builder.nextSyntaxNodeId,
    parsedBitLength: cursor * 8,
    diagnostics,
  };
}

function parseSliceHeaderPayload(
  rbsp,
  rbspToRawOffset,
  obu,
  spsMap,
  ppsMap,
  { nextSyntaxNodeId, maxNodes },
) {
  const builder = createSyntaxNodeBuilder({
    nextSyntaxNodeId,
    obuId: obu.obuId,
    frameId: obu.frameId,
    payloadStart: obu.payloadRange.start,
    rbspToRawOffset,
    maxNodes,
  });
  const diagnostics = [];
  const reader = new ExpGolombBitReader(rbsp);
  let summary = null;
  let status = "complete";

  try {
    const firstMbInSlice = addUe(reader, builder, "slice_header.first_mb_in_slice");
    const sliceType = addUe(reader, builder, "slice_header.slice_type");
    if (sliceType > 9) {
      throw new RangeError(`invalid slice_type: ${sliceType}`);
    }
    const sliceTypeMod = sliceType % 5;
    const sliceTypeName = H264_SLICE_TYPE_NAMES[sliceTypeMod] ?? "P";
    builder.add("slice_header.slice_type_name", sliceTypeName, {
      bitStart: reader.position,
      bitLength: 0,
      coding: "inferred",
    });

    const picParameterSetId = addUe(reader, builder, "slice_header.pic_parameter_set_id");
    const pps = ppsMap.get(picParameterSetId) ?? null;
    const sps = pps ? (spsMap.get(pps.seqParameterSetId) ?? null) : null;

    if (!pps || !sps) {
      status = "partial";
      diagnostics.push(
        diagnostic(
          "H264_MISSING_PARAMETER_SET",
          Severity.WARNING,
          `Slice references missing ${!pps ? `PPS ${picParameterSetId}` : `SPS ${pps.seqParameterSetId}`}`,
          { range: obu.payloadRange, frameId: obu.frameId, obuId: obu.obuId },
        ),
      );
      summary = {
        firstMbInSlice,
        sliceType,
        sliceTypeMod,
        sliceTypeName,
        ppsId: picParameterSetId,
        spsId: pps?.seqParameterSetId ?? null,
        idrPicFlag: obu.header.nalUnitType === 5 ? 1 : 0,
        frameNum: null,
        fieldPicFlag: 0,
        bottomFieldFlag: 0,
        idrPicId: null,
        pocLsb: null,
        deltaPicOrderCntBottom: null,
        deltaPicOrderCnt: null,
        sliceQpDelta: null,
        sliceQp: null,
        nalRefIdc: obu.header.nalRefIdc,
        obuId: obu.obuId,
        byteSize: obu.byteRange.length,
      };
      return {
        status,
        summary,
        nodes: builder.nodes,
        nextSyntaxNodeId: builder.nextSyntaxNodeId,
        parsedBitLength: reader.position,
        diagnostics,
      };
    }

    let colourPlaneId = null;
    if (sps.separateColourPlaneFlag === 1) {
      colourPlaneId = addU(reader, builder, "slice_header.colour_plane_id", 2);
    }

    const frameNumBits = sps.log2MaxFrameNumMinus4 + 4;
    const frameNum = addU(reader, builder, "slice_header.frame_num", frameNumBits);

    let fieldPicFlag = 0;
    let bottomFieldFlag = 0;
    if (!sps.frameMbsOnlyFlag) {
      fieldPicFlag = addU(reader, builder, "slice_header.field_pic_flag", 1);
      if (fieldPicFlag) {
        bottomFieldFlag = addU(reader, builder, "slice_header.bottom_field_flag", 1);
      }
    }

    const idrPicFlag = obu.header.nalUnitType === 5 ? 1 : 0;
    let idrPicId = null;
    if (idrPicFlag) {
      idrPicId = addUe(reader, builder, "slice_header.idr_pic_id");
    }

    let pocLsb = null;
    let deltaPicOrderCntBottom = null;
    let deltaPicOrderCnt = null;
    if (sps.picOrderCntType === 0) {
      const pocLsbBits = sps.log2MaxPicOrderCntLsbMinus4 + 4;
      pocLsb = addU(reader, builder, "slice_header.pic_order_cnt_lsb", pocLsbBits);
      if (pps.bottomFieldPicOrderInFramePresentFlag && !fieldPicFlag) {
        deltaPicOrderCntBottom = addSe(reader, builder, "slice_header.delta_pic_order_cnt_bottom");
      }
    } else if (sps.picOrderCntType === 1 && !sps.deltaPicOrderAlwaysZeroFlag) {
      const d0 = addSe(reader, builder, "slice_header.delta_pic_order_cnt[0]");
      let d1 = 0;
      if (pps.bottomFieldPicOrderInFramePresentFlag && !fieldPicFlag) {
        d1 = addSe(reader, builder, "slice_header.delta_pic_order_cnt[1]");
      }
      deltaPicOrderCnt = [d0, d1];
    }

    if (pps.redundantPicCntPresentFlag) {
      addUe(reader, builder, "slice_header.redundant_pic_cnt");
    }

    if (sliceTypeMod === 1) {
      addU(reader, builder, "slice_header.direct_spatial_mv_pred_flag", 1);
    }

    let numRefIdxL0ActiveMinus1 = pps.numRefIdxL0DefaultActiveMinus1;
    let numRefIdxL1ActiveMinus1 = pps.numRefIdxL1DefaultActiveMinus1;
    if (sliceTypeMod === 0 || sliceTypeMod === 3 || sliceTypeMod === 1) {
      const overrideFlag = addU(
        reader,
        builder,
        "slice_header.num_ref_idx_active_override_flag",
        1,
      );
      if (overrideFlag) {
        numRefIdxL0ActiveMinus1 = addUe(reader, builder, "slice_header.num_ref_idx_l0_active_minus1");
        if (sliceTypeMod === 1) {
          numRefIdxL1ActiveMinus1 = addUe(
            reader,
            builder,
            "slice_header.num_ref_idx_l1_active_minus1",
          );
        }
      }
    }

    const refPicListModificationL0 = [];
    const refPicListModificationL1 = [];
    // ref_pic_list_modification() (ITU-T H.264 §7.3.3.1)
    if (sliceTypeMod !== 2 && sliceTypeMod !== 4) {
      const modL0Flag = addU(
        reader,
        builder,
        "slice_header.ref_pic_list_modification_flag_l0",
        1,
      );
      if (modL0Flag) {
        let safety = 0;
        while (safety < 64) {
          const idc = addUe(
            reader,
            builder,
            `slice_header.ref_pic_list_modification_l0[${safety}].modification_of_pic_nums_idc`,
          );
          if (idc === 3) break;
          if (idc === 0 || idc === 1) {
            const value = addUe(
              reader,
              builder,
              `slice_header.ref_pic_list_modification_l0[${safety}].abs_diff_pic_num_minus1`,
            );
            refPicListModificationL0.push({ idc, value });
          } else if (idc === 2) {
            const value = addUe(
              reader,
              builder,
              `slice_header.ref_pic_list_modification_l0[${safety}].long_term_pic_num`,
            );
            refPicListModificationL0.push({ idc, value });
          } else {
            throw new RangeError(`invalid modification_of_pic_nums_idc (L0): ${idc}`);
          }
          safety += 1;
        }
      }
    }
    if (sliceTypeMod === 1) {
      const modL1Flag = addU(
        reader,
        builder,
        "slice_header.ref_pic_list_modification_flag_l1",
        1,
      );
      if (modL1Flag) {
        let safety = 0;
        while (safety < 64) {
          const idc = addUe(
            reader,
            builder,
            `slice_header.ref_pic_list_modification_l1[${safety}].modification_of_pic_nums_idc`,
          );
          if (idc === 3) break;
          if (idc === 0 || idc === 1) {
            const value = addUe(
              reader,
              builder,
              `slice_header.ref_pic_list_modification_l1[${safety}].abs_diff_pic_num_minus1`,
            );
            refPicListModificationL1.push({ idc, value });
          } else if (idc === 2) {
            const value = addUe(
              reader,
              builder,
              `slice_header.ref_pic_list_modification_l1[${safety}].long_term_pic_num`,
            );
            refPicListModificationL1.push({ idc, value });
          } else {
            throw new RangeError(`invalid modification_of_pic_nums_idc (L1): ${idc}`);
          }
          safety += 1;
        }
      }
    }

    // pred_weight_table() (ITU-T H.264 §7.3.3.2)
    if (
      (pps.weightedPredFlag && (sliceTypeMod === 0 || sliceTypeMod === 3))
      || (pps.weightedBipredIdc === 1 && sliceTypeMod === 1)
    ) {
      addUe(reader, builder, "slice_header.pred_weight_table.luma_log2_weight_denom");
      if (sps.chromaArrayType !== 0) {
        addUe(reader, builder, "slice_header.pred_weight_table.chroma_log2_weight_denom");
      }
      const readWeightList = (listName, count) => {
        for (let i = 0; i < count; i += 1) {
          const prefix = `slice_header.pred_weight_table.${listName}[${i}]`;
          const lumaWeightFlag = addU(reader, builder, `${prefix}.luma_weight_flag`, 1);
          if (lumaWeightFlag) {
            addSe(reader, builder, `${prefix}.luma_weight`);
            addSe(reader, builder, `${prefix}.luma_offset`);
          }
          if (sps.chromaArrayType !== 0) {
            const chromaWeightFlag = addU(reader, builder, `${prefix}.chroma_weight_flag`, 1);
            if (chromaWeightFlag) {
              for (let component = 0; component < 2; component += 1) {
                addSe(reader, builder, `${prefix}.chroma_weight[${component}]`);
                addSe(reader, builder, `${prefix}.chroma_offset[${component}]`);
              }
            }
          }
        }
      };
      readWeightList("l0", Math.min(numRefIdxL0ActiveMinus1 + 1, 32));
      if (sliceTypeMod === 1) readWeightList("l1", Math.min(numRefIdxL1ActiveMinus1 + 1, 32));
    }

    const decRefPicMarking = { operations: [] };
    // dec_ref_pic_marking() (ITU-T H.264 §7.3.3.3)
    if (obu.header.nalRefIdc !== 0) {
      if (idrPicFlag) {
        decRefPicMarking.noOutputOfPriorPicsFlag = addU(reader, builder, "slice_header.dec_ref_pic_marking.no_output_of_prior_pics_flag", 1);
        decRefPicMarking.longTermReferenceFlag = addU(reader, builder, "slice_header.dec_ref_pic_marking.long_term_reference_flag", 1);
      } else {
        const adaptive = addU(
          reader,
          builder,
          "slice_header.dec_ref_pic_marking.adaptive_ref_pic_marking_mode_flag",
          1,
        );
        decRefPicMarking.adaptiveRefPicMarkingModeFlag = adaptive;
        if (adaptive) {
          let safety = 0;
          while (safety < 64) {
            const mmco = addUe(
              reader,
              builder,
              `slice_header.dec_ref_pic_marking.mmco[${safety}].memory_management_control_operation`,
            );
            if (mmco === 0) break;
            const operation = { mmco };
            decRefPicMarking.operations.push(operation);
            if (mmco === 1 || mmco === 3) {
              operation.differenceOfPicNumsMinus1 = addUe(
                reader,
                builder,
                `slice_header.dec_ref_pic_marking.mmco[${safety}].difference_of_pic_nums_minus1`,
              );
            }
            if (mmco === 2) {
              operation.longTermPicNum = addUe(
                reader,
                builder,
                `slice_header.dec_ref_pic_marking.mmco[${safety}].long_term_pic_num`,
              );
            }
            if (mmco === 3 || mmco === 6) {
              operation.longTermFrameIdx = addUe(
                reader,
                builder,
                `slice_header.dec_ref_pic_marking.mmco[${safety}].long_term_frame_idx`,
              );
            }
            if (mmco === 4) {
              operation.maxLongTermFrameIdxPlus1 = addUe(
                reader,
                builder,
                `slice_header.dec_ref_pic_marking.mmco[${safety}].max_long_term_frame_idx_plus1`,
              );
            }
            if (mmco > 6) {
              throw new RangeError(`invalid memory_management_control_operation: ${mmco}`);
            }
            safety += 1;
          }
        }
      }
    }

    let cabacInitIdc = null;
    if (pps.entropyCodingModeFlag && sliceTypeMod !== 2 && sliceTypeMod !== 4) {
      cabacInitIdc = addUe(reader, builder, "slice_header.cabac_init_idc");
    }

    const sliceQpDelta = addSe(reader, builder, "slice_header.slice_qp_delta");
    const sliceQp = 26 + pps.picInitQpMinus26 + sliceQpDelta;
    builder.add("slice_header.slice_qp", sliceQp, {
      bitStart: reader.position,
      bitLength: 0,
      coding: "inferred",
    });

    if (sliceTypeMod === 3 || sliceTypeMod === 4) {
      if (sliceTypeMod === 3) {
        addU(reader, builder, "slice_header.sp_for_switch_flag", 1);
      }
      addSe(reader, builder, "slice_header.slice_qs_delta");
    }

    let disableDeblockingFilterIdc = 0;
    let sliceAlphaC0OffsetDiv2 = 0;
    let sliceBetaOffsetDiv2 = 0;
    if (pps.deblockingFilterControlPresentFlag) {
      disableDeblockingFilterIdc = addUe(
        reader,
        builder,
        "slice_header.disable_deblocking_filter_idc",
      );
      if (disableDeblockingFilterIdc !== 1) {
        sliceAlphaC0OffsetDiv2 = addSe(reader, builder, "slice_header.slice_alpha_c0_offset_div2");
        sliceBetaOffsetDiv2 = addSe(reader, builder, "slice_header.slice_beta_offset_div2");
      }
    }

    if (
      pps.numSliceGroupsMinus1 > 0
      && pps.sliceGroupMapType >= 3
      && pps.sliceGroupMapType <= 5
    ) {
      const picSizeInMapUnits = (sps.picWidthInMbsMinus1 + 1) * (sps.picHeightInMapUnitsMinus1 + 1);
      const changeRate = pps.sliceGroupChangeRateMinus1 + 1;
      const bits = Math.max(1, Math.ceil(Math.log2(Math.ceil(picSizeInMapUnits / changeRate) + 1)));
      addU(reader, builder, "slice_header.slice_group_change_cycle", bits);
    }

    summary = {
      firstMbInSlice,
      sliceType,
      sliceTypeMod,
      sliceTypeName,
      ppsId: picParameterSetId,
      spsId: sps.seqParameterSetId,
      colourPlaneId,
      idrPicFlag,
      frameNum,
      fieldPicFlag,
      bottomFieldFlag,
      idrPicId,
      pocLsb,
      deltaPicOrderCntBottom,
      deltaPicOrderCnt,
      numRefIdxL0Active: numRefIdxL0ActiveMinus1 + 1,
      numRefIdxL1Active: sliceTypeMod === 1 ? numRefIdxL1ActiveMinus1 + 1 : 0,
      refPicListModificationL0,
      refPicListModificationL1,
      decRefPicMarking,
      picOrderCntType: sps.picOrderCntType,
      log2MaxFrameNumMinus4: sps.log2MaxFrameNumMinus4,
      log2MaxPicOrderCntLsbMinus4: sps.log2MaxPicOrderCntLsbMinus4,
      offsetForRefFrame: sps.offsetForRefFrame,
      offsetForNonRefPic: sps.offsetForNonRefPic,
      maxNumRefFrames: sps.maxNumRefFrames,
      cabacInitIdc,
      sliceQpDelta,
      sliceQp,
      disableDeblockingFilterIdc,
      sliceAlphaC0OffsetDiv2,
      sliceBetaOffsetDiv2,
      nalRefIdc: obu.header.nalRefIdc,
      obuId: obu.obuId,
      byteSize: obu.byteRange.length,
    };
  } catch (error) {
    status = "error";
    diagnostics.push(
      diagnostic(
        "H264_SLICE_HEADER_PARSE_ERROR",
        Severity.ERROR,
        `Failed to parse H.264 slice header: ${error.message}`,
        { range: obu.payloadRange, frameId: obu.frameId, obuId: obu.obuId },
      ),
    );
  }

  return {
    status,
    summary,
    nodes: builder.nodes,
    nextSyntaxNodeId: builder.nextSyntaxNodeId,
    parsedBitLength: reader.position,
    diagnostics,
  };
}

function parseAudPayload(rbsp, rbspToRawOffset, obu, { nextSyntaxNodeId, maxNodes }) {
  const builder = createSyntaxNodeBuilder({
    nextSyntaxNodeId,
    obuId: obu.obuId,
    frameId: obu.frameId,
    payloadStart: obu.payloadRange.start,
    rbspToRawOffset,
    maxNodes,
  });
  const diagnostics = [];
  const reader = new ExpGolombBitReader(rbsp);
  let status = "complete";
  let primaryPicType = null;
  try {
    primaryPicType = addU(reader, builder, "aud.primary_pic_type", 3);
  } catch (error) {
    status = "error";
    diagnostics.push(
      diagnostic(
        "H264_AUD_PARSE_ERROR",
        Severity.ERROR,
        `Failed to parse H.264 AUD NALU: ${error.message}`,
        { range: obu.payloadRange, frameId: obu.frameId, obuId: obu.obuId },
      ),
    );
  }
  return {
    status,
    summary: primaryPicType === null ? null : { primaryPicType },
    nodes: builder.nodes,
    nextSyntaxNodeId: builder.nextSyntaxNodeId,
    parsedBitLength: reader.position,
    diagnostics,
  };
}

function createNaluObu(buffer, rawNalu, { obuId, frameId, inBand = true }) {
  const nalStart = rawNalu.nalStart;
  const nalLength = rawNalu.nalLength;
  const hasHeader = nalLength >= 1 && nalStart < buffer.length;
  const headerByte = hasHeader ? buffer[nalStart] : 0;
  const forbiddenZeroBit = (headerByte >> 7) & 1;
  const nalRefIdc = (headerByte >> 5) & 0x03;
  const nalUnitType = headerByte & 0x1f;
  const payloadStart = Math.min(buffer.length, nalStart + (hasHeader ? 1 : 0));
  const payloadLength = Math.max(0, nalLength - (hasHeader ? 1 : 0));
  const startCodeStart = rawNalu.startCodeStart ?? nalStart;
  const startCodeLength = rawNalu.startCodeLength ?? 0;

  return {
    schemaVersion: SCHEMA_VERSION,
    obuId,
    frameId,
    codec: "h264",
    inBand,
    type: h264NaluType(nalUnitType),
    header: {
      forbiddenZeroBit,
      nalRefIdc,
      nalUnitType,
    },
    byteRange: rawNalu.byteRange ?? byteRange(nalStart, nalLength),
    headerRange: byteRange(Math.min(nalStart, buffer.length), hasHeader ? 1 : 0),
    sizeFieldRange: startCodeLength > 0 ? byteRange(startCodeStart, startCodeLength) : null,
    payloadRange: byteRange(payloadStart, payloadLength),
    declaredPayloadSize: payloadLength,
    complete: !rawNalu.truncated && hasHeader,
    syntaxNodeIds: [],
    syntaxStatus: "not_applicable",
  };
}

function parseNaluSyntax(buffer, obu, state) {
  const { spsMap, ppsMap, syntaxNodes, diagnostics, maxSyntaxNodes } = state;
  const remainingNodes = Math.max(0, maxSyntaxNodes - syntaxNodes.length);

  if (remainingNodes === 0) {
    diagnostics.push(
      diagnostic(
        "SYNTAX_NODE_LIMIT_REACHED",
        Severity.ERROR,
        "Syntax parsing stopped because the configured syntax-node budget was reached",
        { range: obu.headerRange, frameId: obu.frameId, obuId: obu.obuId },
      ),
    );
    return;
  }

  // Emit NAL header syntax nodes
  if (obu.headerRange.length === 1) {
    const hdrBuilder = createSyntaxNodeBuilder({
      nextSyntaxNodeId: state.nextSyntaxNodeId,
      obuId: obu.obuId,
      frameId: obu.frameId,
      payloadStart: obu.headerRange.start,
      maxNodes: Math.min(3, remainingNodes),
    });
    hdrBuilder.add("nal_header.forbidden_zero_bit", obu.header.forbiddenZeroBit, {
      bitStart: 0,
      bitLength: 1,
      coding: "u(1)",
    });
    hdrBuilder.add("nal_header.nal_ref_idc", obu.header.nalRefIdc, {
      bitStart: 1,
      bitLength: 2,
      coding: "u(2)",
    });
    hdrBuilder.add("nal_header.nal_unit_type", obu.header.nalUnitType, {
      bitStart: 3,
      bitLength: 5,
      coding: "u(5)",
    });
    state.nextSyntaxNodeId = hdrBuilder.nextSyntaxNodeId;
    obu.syntaxNodeIds.push(...hdrBuilder.nodes.map(({ nodeId }) => nodeId));
    syntaxNodes.push(...hdrBuilder.nodes);
  }

  if (obu.header.forbiddenZeroBit !== 0) {
    diagnostics.push(
      diagnostic(
        "H264_FORBIDDEN_ZERO_BIT_SET",
        Severity.ERROR,
        "H.264 NALU forbidden_zero_bit must be 0",
        { range: obu.headerRange, frameId: obu.frameId, obuId: obu.obuId },
      ),
    );
  }

  if (obu.payloadRange.length === 0) {
    obu.parsedPayloadBitLength = 0;
    return;
  }

  const nodeBudget = Math.max(0, maxSyntaxNodes - syntaxNodes.length);
  if (nodeBudget === 0) return;

  const { rbsp, rbspToRawOffset } = removeEmulationPreventionBytes(
    buffer,
    obu.payloadRange.start,
    obu.payloadRange.length,
  );
  if (rbsp.length === 0) {
    obu.parsedPayloadBitLength = 0;
    return;
  }

  const nalType = obu.header.nalUnitType;
  let parsed = null;

  if (nalType === 7) {
    parsed = parseSpsPayload(rbsp, rbspToRawOffset, obu, {
      nextSyntaxNodeId: state.nextSyntaxNodeId,
      maxNodes: nodeBudget,
    });
    if (parsed.summary) {
      obu.spsSummary = parsed.summary;
      spsMap.set(parsed.summary.spsId, parsed.summary);
      state.activeSps = parsed.summary;
      if (!state.firstSps) state.firstSps = parsed.summary;
    }
  } else if (nalType === 8) {
    parsed = parsePpsPayload(rbsp, rbspToRawOffset, obu, spsMap, {
      nextSyntaxNodeId: state.nextSyntaxNodeId,
      maxNodes: nodeBudget,
    });
    if (parsed.summary) {
      obu.ppsSummary = parsed.summary;
      ppsMap.set(parsed.summary.ppsId, parsed.summary);
      state.activePps = parsed.summary;
    }
  } else if (nalType === 6) {
    parsed = parseSeiPayload(rbsp, rbspToRawOffset, obu, spsMap, state.activeSps, {
      nextSyntaxNodeId: state.nextSyntaxNodeId,
      maxNodes: nodeBudget,
    });
    if (parsed.summary) {
      obu.metadataSummary = parsed.summary;
    }
  } else if (PARSED_SLICE_NALU_TYPES.has(nalType)) {
    parsed = parseSliceHeaderPayload(rbsp, rbspToRawOffset, obu, spsMap, ppsMap, {
      nextSyntaxNodeId: state.nextSyntaxNodeId,
      maxNodes: nodeBudget,
    });
    if (parsed.summary) {
      obu.sliceHeaderSummary = parsed.summary;
    }
  } else if (nalType === 9) {
    parsed = parseAudPayload(rbsp, rbspToRawOffset, obu, {
      nextSyntaxNodeId: state.nextSyntaxNodeId,
      maxNodes: nodeBudget,
    });
    if (parsed.summary) {
      obu.audSummary = parsed.summary;
    }
  }

  if (parsed) {
    state.nextSyntaxNodeId = parsed.nextSyntaxNodeId;
    obu.syntaxNodeIds.push(...parsed.nodes.map(({ nodeId }) => nodeId));
    obu.syntaxStatus = parsed.status;
    obu.parsedPayloadBitLength = Math.min(parsed.parsedBitLength, obu.payloadRange.length * 8);
    syntaxNodes.push(...parsed.nodes);
    diagnostics.push(...parsed.diagnostics);
  }
}

function buildFrameHeaderSummary(frameObus, spsMap, ppsMap, fallbackSps) {
  const sliceObus = frameObus.filter((o) => o.sliceHeaderSummary);
  if (sliceObus.length === 0) return null;

  const primaryObu = sliceObus[0];
  const primarySlice = primaryObu.sliceHeaderSummary;
  const pps = primarySlice.ppsId !== null ? (ppsMap.get(primarySlice.ppsId) ?? null) : null;
  const sps =
    (primarySlice.spsId !== null ? spsMap.get(primarySlice.spsId) : null)
    ?? (pps ? spsMap.get(pps.seqParameterSetId) : null)
    ?? fallbackSps
    ?? null;

  const isIdr = sliceObus.some((o) => o.header.nalUnitType === 5);
  const frameTypeName = isIdr ? "IDR" : primarySlice.sliceTypeName;
  const frameWidth = sps?.frameWidth ?? null;
  const fullFrameHeight = sps?.frameHeight ?? null;
  const frameHeight = primarySlice.fieldPicFlag && fullFrameHeight !== null ? Math.ceil(fullFrameHeight / 2) : fullFrameHeight;
  const mbCols = sps?.mbCols ?? (frameWidth ? Math.ceil(frameWidth / 16) : null);
  const fullMbRows = sps?.mbRows ?? (fullFrameHeight ? Math.ceil(fullFrameHeight / 16) : null);
  const mbRows = primarySlice.fieldPicFlag && fullMbRows !== null ? Math.ceil(fullMbRows / 2) : fullMbRows;
  const baseQp = primarySlice.sliceQp ?? (pps ? pps.initQp : null);

  const slices = sliceObus.map((o, idx) => ({
    sliceIndex: idx,
    sliceType: o.sliceHeaderSummary.sliceTypeName,
    firstMbInSlice: o.sliceHeaderSummary.firstMbInSlice,
    sliceQp: o.sliceHeaderSummary.sliceQp,
    obuId: o.obuId,
    byteSize: o.byteRange.length,
  }));

  const summary = {
    frameTypeName,
    showFrame: true,
    showExistingFrame: false,
    frameWidth,
    frameHeight,
    baseQIdx: baseQp,
    baseQp,
    codingUnitSize: 16,
    mbCols,
    mbRows,
    slices,
    spsId: sps?.spsId ?? primarySlice.spsId ?? null,
    ppsId: pps?.ppsId ?? primarySlice.ppsId ?? null,
    frameNum: primarySlice.frameNum,
    pocLsb: primarySlice.pocLsb,
    idrPicFlag: primarySlice.idrPicFlag,
    nalRefIdc: primarySlice.nalRefIdc,
    sliceTypeMod: primarySlice.sliceTypeMod,
    fieldPicFlag: primarySlice.fieldPicFlag,
    bottomFieldFlag: primarySlice.bottomFieldFlag,
    deltaPicOrderCntBottom: primarySlice.deltaPicOrderCntBottom,
    deltaPicOrderCnt: primarySlice.deltaPicOrderCnt,
    numRefIdxL0Active: primarySlice.numRefIdxL0Active ?? 0,
    numRefIdxL1Active: primarySlice.numRefIdxL1Active ?? 0,
    refPicListModificationL0: primarySlice.refPicListModificationL0 ?? [],
    refPicListModificationL1: primarySlice.refPicListModificationL1 ?? [],
    decRefPicMarking: primarySlice.decRefPicMarking ?? { operations: [] },
    picOrderCntType: sps?.picOrderCntType ?? 2,
    log2MaxFrameNumMinus4: sps?.log2MaxFrameNumMinus4 ?? 4,
    log2MaxPicOrderCntLsbMinus4: sps?.log2MaxPicOrderCntLsbMinus4 ?? 4,
    offsetForRefFrame: sps?.offsetForRefFrame ?? [],
    offsetForNonRefPic: sps?.offsetForNonRefPic ?? 0,
    offsetForTopToBottomField: sps?.offsetForTopToBottomField ?? 0,
    maxNumRefFrames: sps?.maxNumRefFrames ?? 16,
    entropyCoding: pps ? pps.entropyCoding : null,
    bitDepth: sps ? sps.bitDepth : 8,
    chromaFormat: sps ? sps.chromaFormat : "4:2:0",
  };

  primaryObu.frameHeaderSummary = summary;
  return summary;
}

function isNewPrimaryCodedPicture(prevSlice, nextSlice, spsMap) {
  if (!prevSlice || !nextSlice) return false;
  if (prevSlice.frameNum !== nextSlice.frameNum) return true;
  if (prevSlice.ppsId !== nextSlice.ppsId) return true;
  if (prevSlice.fieldPicFlag !== nextSlice.fieldPicFlag) return true;
  if (prevSlice.fieldPicFlag && prevSlice.bottomFieldFlag !== nextSlice.bottomFieldFlag) return true;
  if ((prevSlice.nalRefIdc === 0) !== (nextSlice.nalRefIdc === 0)) return true;
  if (prevSlice.idrPicFlag !== nextSlice.idrPicFlag) return true;
  if (prevSlice.idrPicFlag && nextSlice.idrPicFlag && prevSlice.idrPicId !== nextSlice.idrPicId) {
    return true;
  }

  const sps = nextSlice.spsId !== null ? (spsMap.get(nextSlice.spsId) ?? null) : null;
  if (sps) {
    if (sps.picOrderCntType === 0) {
      if (prevSlice.pocLsb !== nextSlice.pocLsb) return true;
      if (prevSlice.deltaPicOrderCntBottom !== nextSlice.deltaPicOrderCntBottom) return true;
    } else if (sps.picOrderCntType === 1) {
      const p0 = prevSlice.deltaPicOrderCnt?.[0] ?? null;
      const n0 = nextSlice.deltaPicOrderCnt?.[0] ?? null;
      const p1 = prevSlice.deltaPicOrderCnt?.[1] ?? null;
      const n1 = nextSlice.deltaPicOrderCnt?.[1] ?? null;
      if (p0 !== n0 || p1 !== n1) return true;
    }
  }

  // Fallback: two consecutive slices starting at MB 0 cannot belong to the same picture
  if (nextSlice.firstMbInSlice === 0 && prevSlice.firstMbInSlice === 0) return true;
  return false;
}

function deriveTimebaseFromSps(sps) {
  const vui = sps?.vui;
  if (vui?.timingInfoPresentFlag && vui.numUnitsInTick > 0 && vui.timeScale > 0) {
    return `${vui.numUnitsInTick * 2}/${vui.timeScale}`;
  }
  return null;
}

function assignFrameIdToObu(obu, frameId, syntaxNodesById) {
  obu.frameId = frameId;
  for (const nodeId of obu.syntaxNodeIds) {
    const node = syntaxNodesById.get(nodeId);
    if (node) node.frameId = frameId;
  }
}

/**
 * Analyzes a raw H.264/AVC Annex-B elementary bitstream (`0x000001` / `0x00000001` start codes).
 */
export function analyzeH264AnnexB(
  buffer,
  {
    sourceName = "<memory>",
    maxObus = DEFAULT_MAX_OBUS,
    maxSyntaxNodes = DEFAULT_MAX_SYNTAX_NODES,
    maxFrames = DEFAULT_MAX_FRAMES,
  } = {},
) {
  if (!Buffer.isBuffer(buffer)) {
    throw new TypeError("analyzeH264AnnexB expects a Buffer");
  }
  validateBudgets(maxObus, maxSyntaxNodes, maxFrames);

  const diagnostics = [];
  const obus = [];
  const frames = [];
  const syntaxNodes = [];

  if (buffer.length === 0) {
    diagnostics.push(
      diagnostic("INPUT_EMPTY", Severity.ERROR, "Input contains no bytes", {
        range: byteRange(0, 0),
      }),
    );
  }

  const rawNalus = scanAnnexBNalus(buffer, { maxNalus: maxObus + 1 });
  if (rawNalus.length > maxObus) {
    rawNalus.length = maxObus;
    diagnostics.push(
      diagnostic(
        "OBU_RECORD_LIMIT_REACHED",
        Severity.ERROR,
        "NALU indexing stopped because the configured record budget was reached",
        { range: byteRange(rawNalus.at(-1)?.byteRange.start ?? 0, 0) },
      ),
    );
  }

  const state = {
    spsMap: new Map(),
    ppsMap: new Map(),
    activeSps: null,
    activePps: null,
    firstSps: null,
    syntaxNodes,
    diagnostics,
    nextSyntaxNodeId: 0,
    maxSyntaxNodes,
  };

  for (let i = 0; i < rawNalus.length; i += 1) {
    const obu = createNaluObu(buffer, rawNalus[i], { obuId: i, frameId: null, inBand: true });
    parseNaluSyntax(buffer, obu, state);
    obus.push(obu);
  }

  // Group parsed NALUs into H.264 Access Units (frames)
  const syntaxNodesById = new Map(syntaxNodes.map((n) => [n.nodeId, n]));
  let pendingPrefix = [];
  let currentAuObus = [];
  let currentAuLastSlice = null;

  function flushCurrentAu() {
    if (currentAuObus.length === 0) return;
    if (frames.length >= maxFrames) {
      diagnostics.push(
        diagnostic(
          "FRAME_RECORD_LIMIT_REACHED",
          Severity.ERROR,
          "Frame indexing stopped because the configured frame-record budget was reached",
          { frameId: frames.length },
        ),
      );
      currentAuObus = [];
      currentAuLastSlice = null;
      return;
    }
    const frameId = frames.length;
    for (const item of currentAuObus) {
      assignFrameIdToObu(item, frameId, syntaxNodesById);
    }
    const firstRange = currentAuObus[0].byteRange;
    const lastRange = currentAuObus[currentAuObus.length - 1].byteRange;
    const auStart = firstRange.start;
    const auLength = Math.max(0, lastRange.start + lastRange.length - auStart);
    const headerSummary = buildFrameHeaderSummary(
      currentAuObus,
      state.spsMap,
      state.ppsMap,
      state.firstSps,
    );
    const complete = currentAuObus.every((o) => o.complete);

    frames.push({
      schemaVersion: SCHEMA_VERSION,
      frameId,
      decodeIndex: frameId,
      timestamp: String(frameId),
      pts: null,
      dts: null,
      duration: null,
      sampleRange: byteRange(auStart, auLength),
      payloadRange: byteRange(auStart, auLength),
      declaredSize: auLength,
      complete,
      keyframe: headerSummary?.frameTypeName === "IDR",
      obuIds: currentAuObus.map((o) => o.obuId),
      ...(headerSummary ? { headerSummary } : {}),
    });

    currentAuObus = [];
    currentAuLastSlice = null;
  }

  for (const obu of obus) {
    const typeCode = obu.header.nalUnitType;
    if (VCL_NALU_TYPES.has(typeCode)) {
      const sliceSummary = obu.sliceHeaderSummary ?? null;
      if (
        currentAuObus.length > 0
        && isNewPrimaryCodedPicture(currentAuLastSlice, sliceSummary, state.spsMap)
      ) {
        flushCurrentAu();
      }
      if (pendingPrefix.length > 0) {
        currentAuObus.push(...pendingPrefix);
        pendingPrefix = [];
      }
      currentAuObus.push(obu);
      if (sliceSummary) currentAuLastSlice = sliceSummary;
    } else if (ACCESS_UNIT_START_NON_VCL_TYPES.has(typeCode)) {
      if (currentAuObus.length > 0) {
        flushCurrentAu();
      }
      pendingPrefix.push(obu);
    } else if (typeCode === 10 || typeCode === 11) {
      // end_of_seq / end_of_stream finishes the current AU if open
      if (currentAuObus.length > 0) {
        currentAuObus.push(obu);
        flushCurrentAu();
      }
    } else if (currentAuObus.length > 0) {
      currentAuObus.push(obu);
    } else {
      pendingPrefix.push(obu);
    }
  }
  flushCurrentAu();
  resolveH264ReferencePictures(frames);
  if (frames.length === 0 && obus.some((obu) => [15, 20].includes(obu.header?.nalUnitType))) {
    diagnostics.push(diagnostic(
      "H264_SVC_STREAM_UNSUPPORTED", Severity.WARNING,
      "SVC subset SPS and coded slices are indexed, but SVC picture decoding is not supported",
    ));
  }

  const width = state.firstSps?.frameWidth ?? null;
  const height = state.firstSps?.frameHeight ?? null;
  const timebase = deriveTimebaseFromSps(state.firstSps);

  return finalizeReport({
    source: {
      name: sourceName,
      size: buffer.length,
      format: InputFormat.H264_ANNEXB,
      codec: "h264",
    },
    container: {
      type: InputFormat.H264_ANNEXB,
      codec: "h264",
      width,
      height,
      timebase,
    },
    frames,
    obus,
    syntaxNodes,
    diagnostics,
  });
}

function readMatroskaVint(buffer, offset, { signed = false } = {}) {
  if (offset >= buffer.length) throw new RangeError("Matroska VINT is truncated");
  const first = buffer[offset];
  let length = 1;
  while (length <= 8 && (first & (0x80 >> (length - 1))) === 0) length += 1;
  if (length > 8 || offset + length > buffer.length) {
    throw new RangeError("Matroska VINT is invalid or truncated");
  }
  let value = first & (0xff >> length);
  for (let idx = 1; idx < length; idx += 1) value = value * 256 + buffer[offset + idx];
  if (!Number.isSafeInteger(value)) throw new RangeError("Matroska VINT exceeds safe integer");
  if (signed) value -= 2 ** (7 * length - 1) - 1;
  return { value, length };
}

function resolveMatroskaBlockPayloadRanges(buffer, group) {
  const blockStart = Number(group[0]?.pos);
  if (!Number.isSafeInteger(blockStart) || blockStart < 0 || blockStart >= buffer.length) {
    throw new RangeError("Matroska block position is invalid");
  }
  const track = readMatroskaVint(buffer, blockStart);
  const flagsOffset = blockStart + track.length + 2;
  if (flagsOffset >= buffer.length) throw new RangeError("Matroska block header is truncated");
  const mode = (buffer[flagsOffset] & 0x06) >> 1;
  if (mode === 0) {
    if (group.length !== 1) throw new RangeError("non-laced Matroska block has multiple packets");
    return [{ start: flagsOffset + 1, length: Number(group[0].size) }];
  }
  let cursor = flagsOffset + 1;
  if (cursor >= buffer.length) throw new RangeError("Matroska lace count is truncated");
  const laceCount = buffer[cursor] + 1;
  cursor += 1;
  if (group.length !== laceCount) {
    throw new RangeError(`Matroska block declares ${laceCount} laces, got ${group.length}`);
  }
  const packetSizes = group.map(({ size }) => Number(size));
  if (mode === 1) {
    for (let lace = 0; lace < laceCount - 1; lace += 1) {
      let part;
      do {
        if (cursor >= buffer.length) throw new RangeError("Xiph lace size is truncated");
        part = buffer[cursor++];
      } while (part === 255);
    }
  } else if (mode === 3) {
    const first = readMatroskaVint(buffer, cursor);
    cursor += first.length;
    for (let lace = 1; lace < laceCount - 1; lace += 1) {
      const diff = readMatroskaVint(buffer, cursor, { signed: true });
      cursor += diff.length;
    }
  }
  const ranges = [];
  for (const length of packetSizes) {
    if (cursor + length > buffer.length) throw new RangeError("Matroska lace payload is truncated");
    ranges.push({ start: cursor, length });
    cursor += length;
  }
  return ranges;
}

function startsWith4ByteAnnexBStartCode(buffer, start, end) {
  return (
    start + 4 <= end
    && buffer[start] === 0x00
    && buffer[start + 1] === 0x00
    && buffer[start + 2] === 0x00
    && buffer[start + 3] === 0x01
  );
}

function startsWithAnnexBStartCode(buffer, start, end) {
  if (start + 3 <= end && buffer[start] === 0x00 && buffer[start + 1] === 0x00) {
    if (buffer[start + 2] === 0x01) return true;
    if (start + 4 <= end && buffer[start + 2] === 0x00 && buffer[start + 3] === 0x01) return true;
  }
  return false;
}

function isValidLengthPrefixedPacket(buffer, start, end, lengthSize) {
  if (end - start < lengthSize + 1) return false;
  let cursor = start;
  let count = 0;
  while (cursor + lengthSize <= end) {
    let nalLen = 0;
    for (let b = 0; b < lengthSize; b += 1) nalLen = nalLen * 256 + buffer[cursor + b];
    const nalStart = cursor + lengthSize;
    if (nalLen === 0) {
      cursor = nalStart;
      continue;
    }
    if (nalStart + nalLen > end) return false;
    const b0 = buffer[nalStart];
    const forbidden = (b0 >> 7) & 1;
    const type = b0 & 0x1f;
    if (forbidden !== 0 || type === 0 || type > 23) return false;
    count += 1;
    cursor = nalStart + nalLen;
  }
  return count > 0 && cursor === end;
}

function extractContainerAvcConfig(buffer, format) {
  if (format === InputFormat.ISOBMFF) {
    const boxes = findIsoBmffBoxes(buffer, "avcC");
    for (const box of boxes) {
      const cfg = parseAvcDecoderConfig(buffer, box.payloadStart, box.payloadLength);
      if (cfg.valid) return cfg;
    }
    if (boxes.length > 0) {
      return parseAvcDecoderConfig(buffer, boxes[0].payloadStart, boxes[0].payloadLength);
    }
    return null;
  }

  if (format === InputFormat.MATROSKA) {
    const candidates = findMatroskaCodecPrivate(buffer);
    for (const item of candidates) {
      const cfg = parseAvcDecoderConfig(buffer, item.start, item.length);
      if (cfg.valid && cfg.spsNalus.some((n) => (buffer[n.nalStart] & 0x1f) === 7)) {
        return cfg;
      }
    }
    return null;
  }

  return null;
}

/**
 * Analyzes H.264/AVC packets inside an ISO BMFF (MP4/MOV) or Matroska (MKV) container,
 * extracting out-of-band SPS/PPS from `avcC` or `CodecPrivate` with exact raw file
 * byte ranges and decoding every packet's NALUs and slice headers.
 */
export function analyzeH264ContainerPackets(
  buffer,
  probe,
  format = InputFormat.ISOBMFF,
  {
    sourceName = "<memory>",
    maxObus = DEFAULT_MAX_OBUS,
    maxSyntaxNodes = DEFAULT_MAX_SYNTAX_NODES,
    maxFrames = DEFAULT_MAX_FRAMES,
  } = {},
) {
  if (!Buffer.isBuffer(buffer)) {
    throw new TypeError("analyzeH264ContainerPackets expects a Buffer");
  }
  validateBudgets(maxObus, maxSyntaxNodes, maxFrames);

  const diagnostics = [];
  const obus = [];
  const frames = [];
  const syntaxNodes = [];

  const stream = probe?.streams?.[0] ?? null;
  if (!stream) {
    diagnostics.push(
      diagnostic(
        "CONTAINER_VIDEO_STREAM_MISSING",
        Severity.FATAL,
        "No video stream was found in the container probe metadata",
      ),
    );
  }

  const state = {
    spsMap: new Map(),
    ppsMap: new Map(),
    activeSps: null,
    activePps: null,
    firstSps: null,
    syntaxNodes,
    diagnostics,
    nextSyntaxNodeId: 0,
    maxSyntaxNodes,
  };

  // 1. Extract out-of-band avcC / CodecPrivate SPS & PPS NALUs with exact file byte ranges
  const avcConfig = extractContainerAvcConfig(buffer, format);
  const nalLengthSize = avcConfig?.nalLengthSize ?? 4;
  if (avcConfig) {
    if (avcConfig.truncated) {
      diagnostics.push(
        diagnostic(
          "H264_AVCC_TRUNCATED",
          Severity.WARNING,
          "AVCDecoderConfigurationRecord is truncated",
          { range: avcConfig.byteRange },
        ),
      );
    }
    for (const cfgNalu of avcConfig.nalus) {
      if (obus.length >= maxObus) break;
      const obu = createNaluObu(buffer, cfgNalu, {
        obuId: obus.length,
        frameId: null,
        inBand: false,
      });
      parseNaluSyntax(buffer, obu, state);
      obus.push(obu);
    }
  }

  // 2. Prepare container packets (unwrap Matroska Block headers when needed)
  const rawPackets = (probe?.packets ?? []).filter(
    ({ stream_index: index }) => index === undefined || !stream || index === stream.index,
  );
  const resolvedPackets = [];

  if (format === InputFormat.MATROSKA) {
    const groups = new Map();
    for (const pkt of rawPackets) {
      const key = String(pkt.pos);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(pkt);
    }
    for (const group of groups.values()) {
      const rawStart = Number(group[0]?.pos);
      const rawSize = Number(group[0]?.size);
      const alreadyPayload =
        group.length === 1
        && Number.isSafeInteger(rawStart)
        && Number.isSafeInteger(rawSize)
        && rawStart >= 0
        && rawStart + rawSize <= buffer.length
        && (isValidLengthPrefixedPacket(buffer, rawStart, rawStart + rawSize, nalLengthSize)
          || startsWith4ByteAnnexBStartCode(buffer, rawStart, rawStart + rawSize));

      if (alreadyPayload) {
        resolvedPackets.push({ packet: group[0], start: rawStart, declaredSize: rawSize });
        continue;
      }

      try {
        const ranges = resolveMatroskaBlockPayloadRanges(buffer, group);
        for (let i = 0; i < group.length; i += 1) {
          resolvedPackets.push({
            packet: group[i],
            start: ranges[i].start,
            declaredSize: ranges[i].length,
          });
        }
      } catch (error) {
        diagnostics.push(
          diagnostic(
            "MATROSKA_BLOCK_HEADER_INVALID",
            Severity.ERROR,
            `Matroska block at ${group[0]?.pos ?? "unknown"} could not be indexed: ${error.message}`,
            { frameId: resolvedPackets.length },
          ),
        );
      }
    }
  } else {
    for (const packet of rawPackets) {
      resolvedPackets.push({
        packet,
        start: Number(packet.pos),
        declaredSize: Number(packet.size),
      });
    }
  }

  // 3. Parse each packet as an Access Unit (frame)
  for (const entry of resolvedPackets) {
    if (frames.length >= maxFrames) {
      diagnostics.push(
        diagnostic(
          "FRAME_RECORD_LIMIT_REACHED",
          Severity.ERROR,
          "Frame indexing stopped because the configured frame-record budget was reached",
          { frameId: frames.length },
        ),
      );
      break;
    }

    const frameId = frames.length;
    const { packet, start, declaredSize } = entry;
    if (
      !Number.isSafeInteger(start)
      || start < 0
      || !Number.isSafeInteger(declaredSize)
      || declaredSize < 0
    ) {
      diagnostics.push(
        diagnostic(
          "CONTAINER_PACKET_RANGE_INVALID",
          Severity.ERROR,
          `Packet ${frameId} has invalid pos/size metadata`,
          { frameId },
        ),
      );
      continue;
    }

    const clampedStart = Math.min(start, buffer.length);
    const available = Math.max(0, buffer.length - clampedStart);
    const actualSize = Math.min(declaredSize, available);
    const packetEnd = clampedStart + actualSize;
    let complete = start <= buffer.length && actualSize === declaredSize;

    const remainingObuBudget = Math.max(0, maxObus - obus.length);
    let scannedNalus = [];
    let lengthTruncated = false;

    if (actualSize > 0 && remainingObuBudget > 0) {
      const validLengthPrefixed = isValidLengthPrefixedPacket(
        buffer,
        clampedStart,
        packetEnd,
        nalLengthSize,
      );
      const useAnnexBFallback =
        !validLengthPrefixed
        && (startsWith4ByteAnnexBStartCode(buffer, clampedStart, packetEnd)
          || (!avcConfig && startsWithAnnexBStartCode(buffer, clampedStart, packetEnd)));

      if (useAnnexBFallback) {
        scannedNalus = scanAnnexBNalus(buffer, {
          start: clampedStart,
          end: packetEnd,
          maxNalus: remainingObuBudget,
        });
      } else {
        const scanned = scanLengthPrefixedNalus(buffer, {
          start: clampedStart,
          end: packetEnd,
          lengthSize: nalLengthSize,
          maxNalus: remainingObuBudget,
        });
        scannedNalus = scanned.nalus;
        lengthTruncated = scanned.truncated;
      }
    }

    if (lengthTruncated) {
      complete = false;
      diagnostics.push(
        diagnostic(
          "H264_PACKET_NALU_TRUNCATED",
          Severity.ERROR,
          `Packet ${frameId} contains a length-prefixed NALU exceeding packet boundaries`,
          { range: byteRange(clampedStart, actualSize), frameId },
        ),
      );
    }

    const frameObus = [];
    for (const rawNalu of scannedNalus) {
      const obu = createNaluObu(buffer, rawNalu, {
        obuId: obus.length,
        frameId,
        inBand: true,
      });
      parseNaluSyntax(buffer, obu, state);
      obus.push(obu);
      frameObus.push(obu);
    }

    if (!complete && !lengthTruncated) {
      diagnostics.push(
        diagnostic(
          "CONTAINER_PACKET_TRUNCATED",
          Severity.ERROR,
          `Packet ${frameId} declares ${declaredSize} bytes but only ${actualSize} are available`,
          { range: byteRange(clampedStart, actualSize), frameId },
        ),
      );
    }

    const headerSummary = buildFrameHeaderSummary(
      frameObus,
      state.spsMap,
      state.ppsMap,
      state.firstSps,
    );
    const keyframe =
      headerSummary?.frameTypeName === "IDR" || String(packet.flags ?? "").startsWith("K");

    frames.push({
      schemaVersion: SCHEMA_VERSION,
      frameId,
      decodeIndex: frameId,
      timestamp: String(packet.pts ?? packet.dts ?? frameId),
      pts: packet.pts === undefined || packet.pts === null ? null : String(packet.pts),
      dts: packet.dts === undefined || packet.dts === null ? null : String(packet.dts),
      duration: packet.duration === undefined || packet.duration === null
        ? null
        : String(packet.duration),
      sampleRange: byteRange(clampedStart, actualSize),
      payloadRange: byteRange(clampedStart, actualSize),
      declaredSize,
      complete,
      keyframe,
      obuIds: frameObus.map((o) => o.obuId),
      ...(headerSummary ? { headerSummary } : {}),
    });

    if (obus.length >= maxObus) {
      diagnostics.push(
        diagnostic(
          "OBU_RECORD_LIMIT_REACHED",
          Severity.ERROR,
          "NALU indexing stopped because the configured record budget was reached",
          { range: byteRange(packetEnd, 0), frameId },
        ),
      );
      break;
    }
  }

  resolveH264ReferencePictures(frames);

  const width = state.firstSps?.frameWidth ?? stream?.width ?? null;
  const height = state.firstSps?.frameHeight ?? stream?.height ?? null;
  const timebase = stream?.time_base ?? deriveTimebaseFromSps(state.firstSps);

  return finalizeReport({
    source: {
      name: sourceName,
      size: buffer.length,
      format,
      codec: "h264",
    },
    container: {
      type: format,
      codec: "h264",
      width,
      height,
      timebase,
      streamIndex: stream?.index ?? 0,
      nalLengthSize,
      avcConfigRange: avcConfig?.byteRange ?? null,
    },
    frames,
    obus,
    syntaxNodes,
    diagnostics,
  });
}
