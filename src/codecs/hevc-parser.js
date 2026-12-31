import path from "node:path";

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
import { resolveHevcReferencePictures } from "./reference-pictures.js";

const DEFAULT_MAX_OBUS = 250_000;
const DEFAULT_MAX_SYNTAX_NODES = 500_000;
const DEFAULT_MAX_FRAMES = 250_000;

export const HEVC_NALU_TYPE_NAMES = Object.freeze({
  0: "trail_n",
  1: "trail_r",
  2: "tsa_n",
  3: "tsa_r",
  4: "stsa_n",
  5: "stsa_r",
  6: "radl_n",
  7: "radl_r",
  8: "rasl_n",
  9: "rasl_r",
  10: "rsv_vcl_n10",
  11: "rsv_vcl_r11",
  12: "rsv_vcl_n12",
  13: "rsv_vcl_r13",
  14: "rsv_vcl_n14",
  15: "rsv_vcl_r15",
  16: "bla_w_lp",
  17: "bla_w_radl",
  18: "bla_n_lp",
  19: "idr_w_radl",
  20: "idr_n_lp",
  21: "cra_nut",
  22: "rsv_irap_vcl22",
  23: "rsv_irap_vcl23",
  24: "rsv_vcl24",
  25: "rsv_vcl25",
  26: "rsv_vcl26",
  27: "rsv_vcl27",
  28: "rsv_vcl28",
  29: "rsv_vcl29",
  30: "rsv_vcl30",
  31: "rsv_vcl31",
  32: "vps",
  33: "sps",
  34: "pps",
  35: "aud",
  36: "eos",
  37: "eob",
  38: "fd",
  39: "prefix_sei",
  40: "suffix_sei",
});

const SEI_PAYLOAD_TYPE_NAMES = Object.freeze({
  0: "buffering_period",
  1: "pic_timing",
  2: "pan_scan_rect",
  3: "filler_payload",
  4: "user_data_registered_itu_t_t35",
  5: "user_data_unregistered",
  6: "recovery_point",
  129: "active_parameter_sets",
  130: "decoding_unit_info",
  131: "temporal_sub_layer_zero_index",
  132: "decoded_picture_hash",
  133: "scalable_nesting",
  134: "region_refresh_info",
  137: "mastering_display_colour_volume",
  144: "content_light_level_info",
  147: "alternative_transfer_characteristics",
});

const CHROMA_FORMAT_NAMES = Object.freeze({
  0: "4:0:0",
  1: "4:2:0",
  2: "4:2:2",
  3: "4:4:4",
});

const SLICE_TYPE_NAMES = Object.freeze({
  0: "B",
  1: "P",
  2: "I",
});

const HEVC_KEY_DETECT_TYPES = new Set([16, 17, 18, 19, 20, 21, 32, 33, 34, 35, 39, 40]);

export function hevcNaluType(code) {
  let name = HEVC_NALU_TYPE_NAMES[code];
  if (!name) {
    if (code >= 41 && code <= 47) name = `rsv_nvcl${code}`;
    else if (code >= 48 && code <= 63) name = `unspec${code}`;
    else name = "unknown";
  }
  return { code, name };
}

function isVclNalu(nalUnitType) {
  return nalUnitType >= 0 && nalUnitType <= 31;
}

function isCodedSliceNalu(nalUnitType) {
  return (nalUnitType >= 0 && nalUnitType <= 9) || (nalUnitType >= 16 && nalUnitType <= 21);
}

function isIrapNalu(nalUnitType) {
  return nalUnitType >= 16 && nalUnitType <= 23;
}

function isIdrNalu(nalUnitType) {
  return nalUnitType === 19 || nalUnitType === 20;
}

function isBlaNalu(nalUnitType) {
  return nalUnitType >= 16 && nalUnitType <= 18;
}

function ceilLog2(value) {
  if (!Number.isSafeInteger(value) || value <= 1) return 0;
  let bits = 0;
  while ((1 << bits) < value) bits += 1;
  return bits;
}

function parseNalHeaderBytes(buffer, offset) {
  if (offset + 2 > buffer.length) return null;
  const b0 = buffer[offset];
  const b1 = buffer[offset + 1];
  const forbiddenZeroBit = (b0 >> 7) & 1;
  const nalUnitType = (b0 >> 1) & 0x3f;
  const nuhLayerId = ((b0 & 1) << 5) | ((b1 >> 3) & 0x1f);
  const nuhTemporalIdPlus1 = b1 & 0x07;
  return {
    forbiddenZeroBit,
    nalUnitType,
    nuhLayerId,
    nuhTemporalIdPlus1,
    temporalId: nuhTemporalIdPlus1 > 0 ? nuhTemporalIdPlus1 - 1 : 0,
  };
}

/**
 * Validates whether a raw buffer looks like an H.265 / HEVC Annex-B bitstream.
 * Distinguishes HEVC 2-byte NAL headers from H.264 1-byte headers.
 */
export function isHevcAnnexB(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 6) return false;
  const nalus = scanAnnexBNalus(buffer, { start: 0, end: Math.min(buffer.length, 262_144), maxNalus: 32 });
  if (nalus.length === 0) return false;

  // Reject if non-zero garbage precedes the first start code.
  for (let i = 0; i < nalus[0].startCodeStart; i += 1) {
    if (buffer[i] !== 0x00) return false;
  }

  let hasParamSet = false;
  let hasRecognizedHevc = false;
  let hasUnspecified = false;
  let validCount = 0;

  for (const nalu of nalus) {
    if (nalu.nalLength < 2) return false;
    const hdr = parseNalHeaderBytes(buffer, nalu.nalStart);
    if (!hdr) return false;
    if (hdr.forbiddenZeroBit !== 0 || hdr.nuhTemporalIdPlus1 < 1) return false;
    validCount += 1;

    if (hdr.nalUnitType >= 48) {
      hasUnspecified = true;
    }
    if ((hdr.nalUnitType === 32 || hdr.nalUnitType === 33 || hdr.nalUnitType === 34)
        && hdr.nuhLayerId === 0 && nalu.nalLength >= 3) {
      hasParamSet = true;
      hasRecognizedHevc = true;
    } else if (HEVC_KEY_DETECT_TYPES.has(hdr.nalUnitType) && hdr.nuhLayerId === 0) {
      hasRecognizedHevc = true;
    }
  }

  if (validCount === 0) return false;
  // H.264 SPS (0x67 -> 51), PPS (0x68 -> 52), IDR (0x65 -> 50) map to HEVC unspec >= 48.
  if (hasUnspecified && !hasParamSet) return false;
  return hasRecognizedHevc;
}

/**
 * Parses an ISO/IEC 14496-15 HEVCDecoderConfigurationRecord (`hvcC` box payload
 * or Matroska `CodecPrivate`) preserving exact raw file byte ranges for every NALU.
 */
export function parseHevcDecoderConfig(buffer, offset = 0, length = buffer.length - offset) {
  if (!Buffer.isBuffer(buffer)) {
    throw new TypeError("parseHevcDecoderConfig expects a Buffer");
  }
  const end = Math.min(buffer.length, offset + length);
  if (offset < 0 || length < 23 || offset + 23 > end) {
    return null;
  }

  const configurationVersion = buffer[offset];
  if (configurationVersion !== 1) {
    return null;
  }

  const profileByte = buffer[offset + 1];
  const generalProfileSpace = (profileByte >> 6) & 0x03;
  const generalTierFlag = (profileByte >> 5) & 0x01;
  const generalProfileIdc = profileByte & 0x1f;
  const generalProfileCompatibilityFlags = buffer.readUInt32BE(offset + 2);
  const generalConstraintIndicatorFlags = buffer.subarray(offset + 6, offset + 12).toString("hex");
  const generalLevelIdc = buffer[offset + 12];
  const minSpatialSegmentationIdc = buffer.readUInt16BE(offset + 13) & 0x0fff;
  const parallelismType = buffer[offset + 15] & 0x03;
  const chromaFormatIdc = buffer[offset + 16] & 0x03;
  const bitDepthLumaMinus8 = buffer[offset + 17] & 0x07;
  const bitDepthChromaMinus8 = buffer[offset + 18] & 0x07;
  const avgFrameRate = buffer.readUInt16BE(offset + 19);
  const miscByte = buffer[offset + 21];
  const constantFrameRate = (miscByte >> 6) & 0x03;
  const numTemporalLayers = (miscByte >> 3) & 0x07;
  const temporalIdNested = (miscByte >> 2) & 0x01;
  const lengthSizeMinusOne = miscByte & 0x03;
  const lengthSize = lengthSizeMinusOne + 1;
  const numOfArrays = buffer[offset + 22];

  let cursor = offset + 23;
  const arrays = [];
  const nalus = [];
  let truncated = false;

  for (let a = 0; a < numOfArrays; a += 1) {
    if (cursor + 3 > end) {
      truncated = true;
      break;
    }
    const arrayHeader = buffer[cursor];
    const arrayCompleteness = (arrayHeader >> 7) & 0x01;
    const nalUnitType = arrayHeader & 0x3f;
    const numNalus = buffer.readUInt16BE(cursor + 1);
    cursor += 3;

    const arrayNalus = [];
    for (let n = 0; n < numNalus; n += 1) {
      if (cursor + 2 > end) {
        truncated = true;
        break;
      }
      const lengthFieldOffset = cursor;
      const nalUnitLength = buffer.readUInt16BE(cursor);
      cursor += 2;
      if (cursor + nalUnitLength > end) {
        truncated = true;
        const available = Math.max(0, end - cursor);
        if (available > 0) {
          const entry = {
            nalUnitType,
            arrayCompleteness,
            startCodeStart: lengthFieldOffset,
            startCodeLength: 2,
            nalStart: cursor,
            nalLength: available,
            declaredLength: nalUnitLength,
            truncated: true,
            byteRange: byteRange(cursor, available),
            lengthFieldRange: byteRange(lengthFieldOffset, 2),
          };
          arrayNalus.push(entry);
          nalus.push(entry);
        }
        cursor = end;
        break;
      }
      const entry = {
        nalUnitType,
        arrayCompleteness,
        startCodeStart: lengthFieldOffset,
        startCodeLength: 2,
        nalStart: cursor,
        nalLength: nalUnitLength,
        declaredLength: nalUnitLength,
        truncated: false,
        byteRange: byteRange(cursor, nalUnitLength),
        lengthFieldRange: byteRange(lengthFieldOffset, 2),
      };
      arrayNalus.push(entry);
      nalus.push(entry);
      cursor += nalUnitLength;
    }
    arrays.push({
      arrayCompleteness,
      nalUnitType,
      nalUnitTypeName: hevcNaluType(nalUnitType).name,
      numNalus,
      nalus: arrayNalus,
    });
    if (truncated) break;
  }

  return {
    configurationVersion,
    generalProfileSpace,
    generalTierFlag,
    generalProfileIdc,
    generalProfileCompatibilityFlags,
    generalConstraintIndicatorFlags,
    generalLevelIdc,
    minSpatialSegmentationIdc,
    parallelismType,
    chromaFormatIdc,
    bitDepthLumaMinus8,
    bitDepthChromaMinus8,
    bitDepthLuma: bitDepthLumaMinus8 + 8,
    bitDepthChroma: bitDepthChromaMinus8 + 8,
    avgFrameRate,
    constantFrameRate,
    numTemporalLayers,
    temporalIdNested,
    lengthSizeMinusOne,
    lengthSize,
    numOfArrays,
    arrays,
    nalus,
    truncated,
    byteRange: byteRange(offset, end - offset),
  };
}

function readU(reader, bits, builder, pathName) {
  const bitStart = reader.position;
  const value = bits === 1 ? reader.readBit() : reader.readBits(bits);
  if (builder && pathName) {
    builder.add(pathName, value, { bitStart, bitLength: bits, coding: `u(${bits})` });
  }
  return value;
}

function readUe(reader, builder, pathName) {
  const bitStart = reader.position;
  const value = reader.readUe();
  const bitLength = reader.position - bitStart;
  if (builder && pathName) {
    builder.add(pathName, value, { bitStart, bitLength, coding: "ue(v)" });
  }
  return value;
}

function readSe(reader, builder, pathName) {
  const bitStart = reader.position;
  const value = reader.readSe();
  const bitLength = reader.position - bitStart;
  if (builder && pathName) {
    builder.add(pathName, value, { bitStart, bitLength, coding: "se(v)" });
  }
  return value;
}

/**
 * ITU-T H.265 Section 7.3.3 `profile_tier_level(profilePresentFlag, maxNumSubLayersMinus1)`.
 * Maintains exact bit alignment across general and sub-layer fields.
 */
function parseProfileTierLevel(reader, profilePresentFlag, maxNumSubLayersMinus1, builder, prefix) {
  const ptl = {
    generalProfileSpace: null,
    generalTierFlag: null,
    generalProfileIdc: null,
    generalProfileCompatibilityFlags: null,
    generalConstraintIndicatorFlags: null,
    generalLevelIdc: null,
    subLayers: [],
  };
  const p = `${prefix}.profile_tier_level`;

  if (profilePresentFlag) {
    ptl.generalProfileSpace = readU(reader, 2, builder, `${p}.general_profile_space`);
    ptl.generalTierFlag = readU(reader, 1, builder, `${p}.general_tier_flag`);
    ptl.generalProfileIdc = readU(reader, 5, builder, `${p}.general_profile_idc`);
    const compatStart = reader.position;
    const compatFlags = reader.readBits(32);
    ptl.generalProfileCompatibilityFlags = compatFlags;
    builder?.add(
      `${p}.general_profile_compatibility_flags`,
      `0x${compatFlags.toString(16).padStart(8, "0")}`,
      { bitStart: compatStart, bitLength: 32, coding: "u(32)" },
    );

    readU(reader, 1, builder, `${p}.general_progressive_source_flag`);
    readU(reader, 1, builder, `${p}.general_interlaced_source_flag`);
    readU(reader, 1, builder, `${p}.general_non_packed_constraint_flag`);
    readU(reader, 1, builder, `${p}.general_frame_only_constraint_flag`);

    // Remaining 44 constraint indicator / reserved bits (43 + 1 = 44)
    const cStart = reader.position;
    const cHi = reader.readBits(12);
    const cLo = reader.readBits(32);
    const constraintHex = `0x${cHi.toString(16).padStart(3, "0")}${cLo.toString(16).padStart(8, "0")}`;
    ptl.generalConstraintIndicatorFlags = constraintHex;
    builder?.add(`${p}.general_constraint_indicator_flags`, constraintHex, {
      bitStart: cStart,
      bitLength: 44,
      coding: "u(44)",
    });
  }

  ptl.generalLevelIdc = readU(reader, 8, builder, `${p}.general_level_idc`);

  const subLayerProfilePresent = [];
  const subLayerLevelPresent = [];
  for (let i = 0; i < maxNumSubLayersMinus1; i += 1) {
    subLayerProfilePresent.push(readU(reader, 1, builder, `${p}.sub_layer_profile_present_flag[${i}]`));
    subLayerLevelPresent.push(readU(reader, 1, builder, `${p}.sub_layer_level_present_flag[${i}]`));
  }

  if (maxNumSubLayersMinus1 > 0) {
    for (let i = maxNumSubLayersMinus1; i < 8; i += 1) {
      reader.skipBits(2); // reserved_zero_2bits[i]
    }
  }

  for (let i = 0; i < maxNumSubLayersMinus1; i += 1) {
    const sub = { index: i };
    if (subLayerProfilePresent[i]) {
      sub.profileSpace = readU(reader, 2, builder, `${p}.sub_layer[${i}].profile_space`);
      sub.tierFlag = readU(reader, 1, builder, `${p}.sub_layer[${i}].tier_flag`);
      sub.profileIdc = readU(reader, 5, builder, `${p}.sub_layer[${i}].profile_idc`);
      reader.skipBits(32); // sub_layer_profile_compatibility_flag[i][0..31]
      reader.skipBits(4); // progressive, interlaced, non_packed, frame_only
      reader.skipBits(44); // sub_layer constraint/reserved 44 bits
    }
    if (subLayerLevelPresent[i]) {
      sub.levelIdc = readU(reader, 8, builder, `${p}.sub_layer[${i}].level_idc`);
    }
    ptl.subLayers.push(sub);
  }

  return ptl;
}

/**
 * ITU-T H.265 Section 7.3.4 `scaling_list_data()`.
 */
function skipScalingListData(reader) {
  for (let sizeId = 0; sizeId < 4; sizeId += 1) {
    const step = sizeId === 3 ? 3 : 1;
    for (let matrixId = 0; matrixId < 6; matrixId += step) {
      const predModeFlag = reader.readBit();
      if (!predModeFlag) {
        reader.readUe(); // scaling_list_pred_matrix_id_delta
      } else {
        const coefNum = Math.min(64, 1 << (4 + (sizeId << 1)));
        if (sizeId > 1) {
          reader.readSe(); // scaling_list_dc_coef_minus8
        }
        for (let i = 0; i < coefNum; i += 1) {
          reader.readSe(); // scaling_list_delta_coef
        }
      }
    }
  }
}

/**
 * ITU-T H.265 Section 7.3.7 `st_ref_pic_set(stRpsIdx)`.
 */
function parseStRefPicSet(reader, stRpsIdx, numShortTermRefPicSets, rpsList) {
  let interRefPicSetPredictionFlag = 0;
  if (stRpsIdx !== 0) {
    interRefPicSetPredictionFlag = reader.readBit();
  }
  if (interRefPicSetPredictionFlag) {
    let deltaIdxMinus1 = 0;
    if (stRpsIdx === numShortTermRefPicSets) {
      deltaIdxMinus1 = reader.readUe();
    }
    const deltaRpsSign = reader.readBit();
    const absDeltaRpsMinus1 = reader.readUe();
    const refRpsIdx = stRpsIdx - (deltaIdxMinus1 + 1);
    const refRps = rpsList[refRpsIdx];
    if (!refRps) {
      throw new RangeError(`short-term RPS ${stRpsIdx} references invalid refRpsIdx ${refRpsIdx}`);
    }
    const deltaRps = (1 - 2 * deltaRpsSign) * (absDeltaRpsMinus1 + 1);
    const refNumDeltaPocs = refRps.numDeltaPocs;
    const usedByCurrPicFlag = new Array(refNumDeltaPocs + 1).fill(0);
    const useDeltaFlag = new Array(refNumDeltaPocs + 1).fill(1);
    for (let j = 0; j <= refNumDeltaPocs; j += 1) {
      usedByCurrPicFlag[j] = reader.readBit();
      if (!usedByCurrPicFlag[j]) {
        useDeltaFlag[j] = reader.readBit();
      }
    }

    const deltaPocS0 = [];
    const usedByCurrPicS0 = [];
    for (let j = refRps.numPositivePics - 1; j >= 0; j -= 1) {
      const dPoc = refRps.deltaPocS1[j] + deltaRps;
      if (dPoc < 0 && useDeltaFlag[refRps.numNegativePics + j]) {
        deltaPocS0.push(dPoc);
        usedByCurrPicS0.push(usedByCurrPicFlag[refRps.numNegativePics + j]);
      }
    }
    if (deltaRps < 0 && useDeltaFlag[refNumDeltaPocs]) {
      deltaPocS0.push(deltaRps);
      usedByCurrPicS0.push(usedByCurrPicFlag[refNumDeltaPocs]);
    }
    for (let j = 0; j < refRps.numNegativePics; j += 1) {
      const dPoc = refRps.deltaPocS0[j] + deltaRps;
      if (dPoc < 0 && useDeltaFlag[j]) {
        deltaPocS0.push(dPoc);
        usedByCurrPicS0.push(usedByCurrPicFlag[j]);
      }
    }

    const deltaPocS1 = [];
    const usedByCurrPicS1 = [];
    for (let j = refRps.numNegativePics - 1; j >= 0; j -= 1) {
      const dPoc = refRps.deltaPocS0[j] + deltaRps;
      if (dPoc > 0 && useDeltaFlag[j]) {
        deltaPocS1.push(dPoc);
        usedByCurrPicS1.push(usedByCurrPicFlag[j]);
      }
    }
    if (deltaRps > 0 && useDeltaFlag[refNumDeltaPocs]) {
      deltaPocS1.push(deltaRps);
      usedByCurrPicS1.push(usedByCurrPicFlag[refNumDeltaPocs]);
    }
    for (let j = 0; j < refRps.numPositivePics; j += 1) {
      const dPoc = refRps.deltaPocS1[j] + deltaRps;
      if (dPoc > 0 && useDeltaFlag[refRps.numNegativePics + j]) {
        deltaPocS1.push(dPoc);
        usedByCurrPicS1.push(usedByCurrPicFlag[refRps.numNegativePics + j]);
      }
    }

    return {
      numNegativePics: deltaPocS0.length,
      numPositivePics: deltaPocS1.length,
      numDeltaPocs: deltaPocS0.length + deltaPocS1.length,
      deltaPocS0,
      deltaPocS1,
      usedByCurrPicS0,
      usedByCurrPicS1,
      numUsedByCurrPic:
        usedByCurrPicS0.filter(Boolean).length + usedByCurrPicS1.filter(Boolean).length,
    };
  }

  const numNegativePics = reader.readUe();
  const numPositivePics = reader.readUe();
  if (numNegativePics > 32 || numPositivePics > 32) {
    throw new RangeError(`short-term RPS pic count out of range (${numNegativePics}, ${numPositivePics})`);
  }
  const deltaPocS0 = [];
  const usedByCurrPicS0 = [];
  let prev = 0;
  for (let i = 0; i < numNegativePics; i += 1) {
    const deltaPocS0Minus1 = reader.readUe();
    const used = reader.readBit();
    prev -= (deltaPocS0Minus1 + 1);
    deltaPocS0.push(prev);
    usedByCurrPicS0.push(used);
  }
  const deltaPocS1 = [];
  const usedByCurrPicS1 = [];
  prev = 0;
  for (let i = 0; i < numPositivePics; i += 1) {
    const deltaPocS1Minus1 = reader.readUe();
    const used = reader.readBit();
    prev += (deltaPocS1Minus1 + 1);
    deltaPocS1.push(prev);
    usedByCurrPicS1.push(used);
  }
  return {
    numNegativePics,
    numPositivePics,
    numDeltaPocs: numNegativePics + numPositivePics,
    deltaPocS0,
    deltaPocS1,
    usedByCurrPicS0,
    usedByCurrPicS1,
    numUsedByCurrPic:
      usedByCurrPicS0.filter(Boolean).length + usedByCurrPicS1.filter(Boolean).length,
  };
}

/**
 * ITU-T H.265 Annex E.2.2 `hrd_parameters()`.
 */
function parseHrdParameters(reader, commonInfPresentFlag, maxNumSubLayersMinus1, builder, prefix) {
  const hrd = {
    nalHrdParametersPresentFlag: 0,
    vclHrdParametersPresentFlag: 0,
    subPicHrdParamsPresentFlag: 0,
    cbrFlags: [],
    anyCbrFlag: false,
    fixedPicRateGeneralFlags: [],
    lowDelayHrdFlags: [],
  };

  if (commonInfPresentFlag) {
    hrd.nalHrdParametersPresentFlag = readU(reader, 1, builder, `${prefix}.nal_hrd_parameters_present_flag`);
    hrd.vclHrdParametersPresentFlag = readU(reader, 1, builder, `${prefix}.vcl_hrd_parameters_present_flag`);
    if (hrd.nalHrdParametersPresentFlag || hrd.vclHrdParametersPresentFlag) {
      hrd.subPicHrdParamsPresentFlag = readU(reader, 1, builder, `${prefix}.sub_pic_hrd_params_present_flag`);
      if (hrd.subPicHrdParamsPresentFlag) {
        readU(reader, 8, builder, `${prefix}.tick_divisor_minus2`);
        readU(reader, 5, builder, `${prefix}.du_cpb_removal_delay_increment_length_minus1`);
        readU(reader, 1, builder, `${prefix}.sub_pic_cpb_params_in_pic_timing_sei_flag`);
        readU(reader, 5, builder, `${prefix}.dpb_output_delay_du_length_minus1`);
      }
      readU(reader, 4, builder, `${prefix}.bit_rate_scale`);
      readU(reader, 4, builder, `${prefix}.cpb_size_scale`);
      if (hrd.subPicHrdParamsPresentFlag) {
        readU(reader, 4, builder, `${prefix}.cpb_size_du_scale`);
      }
      readU(reader, 5, builder, `${prefix}.initial_cpb_removal_delay_length_minus1`);
      readU(reader, 5, builder, `${prefix}.au_cpb_removal_delay_length_minus1`);
      readU(reader, 5, builder, `${prefix}.dpb_output_delay_length_minus1`);
    }
  }

  const parseSubLayerHrd = (subLayerIdx, cpbCntMinus1, kind) => {
    for (let c = 0; c <= cpbCntMinus1; c += 1) {
      reader.readUe(); // bit_rate_value_minus1
      reader.readUe(); // cpb_size_value_minus1
      if (hrd.subPicHrdParamsPresentFlag) {
        reader.readUe(); // cpb_size_du_value_minus1
        reader.readUe(); // bit_rate_du_value_minus1
      }
      const cbrFlag = readU(
        reader,
        1,
        builder,
        `${prefix}.${kind}_sub_layer[${subLayerIdx}].cbr_flag[${c}]`,
      );
      hrd.cbrFlags.push(cbrFlag);
      if (cbrFlag === 1) hrd.anyCbrFlag = true;
    }
  };

  for (let i = 0; i <= maxNumSubLayersMinus1; i += 1) {
    const fixedGeneral = readU(reader, 1, builder, `${prefix}.fixed_pic_rate_general_flag[${i}]`);
    hrd.fixedPicRateGeneralFlags.push(fixedGeneral);
    let fixedWithinCvs = 1;
    if (!fixedGeneral) {
      fixedWithinCvs = readU(reader, 1, builder, `${prefix}.fixed_pic_rate_within_cvs_flag[${i}]`);
    }
    let lowDelayHrd = 0;
    if (fixedWithinCvs) {
      readUe(reader, builder, `${prefix}.elemental_duration_in_tc_minus1[${i}]`);
    } else {
      lowDelayHrd = readU(reader, 1, builder, `${prefix}.low_delay_hrd_flag[${i}]`);
    }
    hrd.lowDelayHrdFlags.push(lowDelayHrd);
    let cpbCntMinus1 = 0;
    if (!lowDelayHrd) {
      cpbCntMinus1 = readUe(reader, builder, `${prefix}.cpb_cnt_minus1[${i}]`);
    }
    if (hrd.nalHrdParametersPresentFlag) {
      parseSubLayerHrd(i, cpbCntMinus1, "nal");
    }
    if (hrd.vclHrdParametersPresentFlag) {
      parseSubLayerHrd(i, cpbCntMinus1, "vcl");
    }
  }

  if (hrd.cbrFlags.length > 0) {
    builder?.add(`${prefix}.cbr_flag`, hrd.anyCbrFlag ? 1 : 0, {
      bitStart: reader.position,
      bitLength: 0,
      coding: "inferred",
    });
  }

  return hrd;
}

/**
 * ITU-T H.265 Annex E.2.1 `vui_parameters()`.
 */
function parseVuiParameters(reader, spsMaxSubLayersMinus1, builder, prefix) {
  const vui = {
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
    matrixCoeffs: null,
    timingInfoPresentFlag: 0,
    numUnitsInTick: null,
    timeScale: null,
    hrdParametersPresentFlag: 0,
    hrd: null,
  };

  vui.aspectRatioInfoPresentFlag = readU(reader, 1, builder, `${prefix}.aspect_ratio_info_present_flag`);
  if (vui.aspectRatioInfoPresentFlag) {
    vui.aspectRatioIdc = readU(reader, 8, builder, `${prefix}.aspect_ratio_idc`);
    if (vui.aspectRatioIdc === 255) {
      vui.sarWidth = readU(reader, 16, builder, `${prefix}.sar_width`);
      vui.sarHeight = readU(reader, 16, builder, `${prefix}.sar_height`);
    }
  }

  const overscanPresent = readU(reader, 1, builder, `${prefix}.overscan_info_present_flag`);
  if (overscanPresent) {
    readU(reader, 1, builder, `${prefix}.overscan_appropriate_flag`);
  }

  vui.videoSignalTypePresentFlag = readU(reader, 1, builder, `${prefix}.video_signal_type_present_flag`);
  if (vui.videoSignalTypePresentFlag) {
    vui.videoFormat = readU(reader, 3, builder, `${prefix}.video_format`);
    vui.videoFullRangeFlag = readU(reader, 1, builder, `${prefix}.video_full_range_flag`);
    vui.colourDescriptionPresentFlag = readU(reader, 1, builder, `${prefix}.colour_description_present_flag`);
    if (vui.colourDescriptionPresentFlag) {
      vui.colourPrimaries = readU(reader, 8, builder, `${prefix}.colour_primaries`);
      vui.transferCharacteristics = readU(reader, 8, builder, `${prefix}.transfer_characteristics`);
      vui.matrixCoeffs = readU(reader, 8, builder, `${prefix}.matrix_coeffs`);
    }
  }

  const chromaLocPresent = readU(reader, 1, builder, `${prefix}.chroma_loc_info_present_flag`);
  if (chromaLocPresent) {
    readUe(reader, builder, `${prefix}.chroma_sample_loc_type_top_field`);
    readUe(reader, builder, `${prefix}.chroma_sample_loc_type_bottom_field`);
  }

  readU(reader, 1, builder, `${prefix}.neutral_chroma_indication_flag`);
  readU(reader, 1, builder, `${prefix}.field_seq_flag`);
  readU(reader, 1, builder, `${prefix}.frame_field_info_present_flag`);

  const defaultDisplayWindow = readU(reader, 1, builder, `${prefix}.default_display_window_flag`);
  if (defaultDisplayWindow) {
    readUe(reader, builder, `${prefix}.def_disp_win_left_offset`);
    readUe(reader, builder, `${prefix}.def_disp_win_right_offset`);
    readUe(reader, builder, `${prefix}.def_disp_win_top_offset`);
    readUe(reader, builder, `${prefix}.def_disp_win_bottom_offset`);
  }

  vui.timingInfoPresentFlag = readU(reader, 1, builder, `${prefix}.vui_timing_info_present_flag`);
  if (vui.timingInfoPresentFlag) {
    vui.numUnitsInTick = readU(reader, 32, builder, `${prefix}.vui_num_units_in_tick`);
    vui.timeScale = readU(reader, 32, builder, `${prefix}.vui_time_scale`);
    const pocProp = readU(reader, 1, builder, `${prefix}.vui_poc_proportional_to_timing_flag`);
    if (pocProp) {
      readUe(reader, builder, `${prefix}.vui_num_ticks_poc_diff_one_minus1`);
    }
    vui.hrdParametersPresentFlag = readU(reader, 1, builder, `${prefix}.vui_hrd_parameters_present_flag`);
    if (vui.hrdParametersPresentFlag) {
      vui.hrd = parseHrdParameters(reader, true, spsMaxSubLayersMinus1, builder, `${prefix}.hrd`);
    }
  }

  const bitstreamRestriction = readU(reader, 1, builder, `${prefix}.bitstream_restriction_flag`);
  if (bitstreamRestriction && reader.remaining > 0) {
    readU(reader, 1, builder, `${prefix}.tiles_fixed_structure_flag`);
    readU(reader, 1, builder, `${prefix}.motion_vectors_over_pic_boundaries_flag`);
    readU(reader, 1, builder, `${prefix}.restricted_ref_pic_lists_flag`);
    readUe(reader, builder, `${prefix}.min_spatial_segmentation_idc`);
    readUe(reader, builder, `${prefix}.max_bytes_per_pic_denom`);
    readUe(reader, builder, `${prefix}.max_bits_per_min_cu_denom`);
    readUe(reader, builder, `${prefix}.log2_max_mv_length_horizontal`);
    readUe(reader, builder, `${prefix}.log2_max_mv_length_vertical`);
  }

  return vui;
}

/**
 * Parses HEVC VPS RBSP (NALU type 32).
 */
function parseVpsRbsp(rbsp, builder) {
  const reader = new ExpGolombBitReader(rbsp);
  const vpsId = readU(reader, 4, builder, "vps.vps_video_parameter_set_id");
  const baseLayerInternal = readU(reader, 1, builder, "vps.vps_base_layer_internal_flag");
  const baseLayerAvailable = readU(reader, 1, builder, "vps.vps_base_layer_available_flag");
  const maxLayersMinus1 = readU(reader, 6, builder, "vps.vps_max_layers_minus1");
  const maxSubLayersMinus1 = readU(reader, 3, builder, "vps.vps_max_sub_layers_minus1");
  const temporalIdNesting = readU(reader, 1, builder, "vps.vps_temporal_id_nesting_flag");
  readU(reader, 16, builder, "vps.vps_reserved_0xffff_16bits");

  const ptl = parseProfileTierLevel(reader, true, maxSubLayersMinus1, builder, "vps");

  const subLayerOrderingPresent = readU(reader, 1, builder, "vps.vps_sub_layer_ordering_info_present_flag");
  const orderingStart = subLayerOrderingPresent ? 0 : maxSubLayersMinus1;
  const subLayerOrdering = [];
  for (let i = orderingStart; i <= maxSubLayersMinus1; i += 1) {
    const maxDecPicBufferingMinus1 = readUe(reader, builder, `vps.sub_layer_ordering[${i}].vps_max_dec_pic_buffering_minus1`);
    const maxNumReorderPics = readUe(reader, builder, `vps.sub_layer_ordering[${i}].vps_max_num_reorder_pics`);
    const maxLatencyIncreasePlus1 = readUe(reader, builder, `vps.sub_layer_ordering[${i}].vps_max_latency_increase_plus1`);
    subLayerOrdering.push({ subLayer: i, maxDecPicBufferingMinus1, maxNumReorderPics, maxLatencyIncreasePlus1 });
  }

  const maxLayerId = readU(reader, 6, builder, "vps.vps_max_layer_id");
  const numLayerSetsMinus1 = readUe(reader, builder, "vps.vps_num_layer_sets_minus1");
  for (let i = 1; i <= numLayerSetsMinus1; i += 1) {
    for (let j = 0; j <= maxLayerId; j += 1) {
      reader.readBit(); // layer_id_included_flag[i][j]
    }
  }

  let timingInfoPresentFlag = 0;
  let numUnitsInTick = null;
  let timeScale = null;
  if (reader.remaining >= 1) {
    timingInfoPresentFlag = readU(reader, 1, builder, "vps.vps_timing_info_present_flag");
    if (timingInfoPresentFlag) {
      numUnitsInTick = readU(reader, 32, builder, "vps.vps_num_units_in_tick");
      timeScale = readU(reader, 32, builder, "vps.vps_time_scale");
      const pocProp = readU(reader, 1, builder, "vps.vps_poc_proportional_to_timing_flag");
      if (pocProp) {
        readUe(reader, builder, "vps.vps_num_ticks_poc_diff_one_minus1");
      }
      readUe(reader, builder, "vps.vps_num_hrd_parameters");
    }
  }

  return {
    vpsId,
    baseLayerInternal,
    baseLayerAvailable,
    maxLayersMinus1,
    maxSubLayersMinus1,
    temporalIdNesting,
    profileTierLevel: ptl,
    subLayerOrdering,
    timingInfoPresentFlag,
    numUnitsInTick,
    timeScale,
    parsedBitLength: reader.position,
  };
}

/**
 * Parses HEVC SPS RBSP (NALU type 33).
 */
function parseSpsRbsp(rbsp, builder) {
  const reader = new ExpGolombBitReader(rbsp);
  const vpsId = readU(reader, 4, builder, "sps.sps_video_parameter_set_id");
  const maxSubLayersMinus1 = readU(reader, 3, builder, "sps.sps_max_sub_layers_minus1");
  const temporalIdNesting = readU(reader, 1, builder, "sps.sps_temporal_id_nesting_flag");

  const ptl = parseProfileTierLevel(reader, true, maxSubLayersMinus1, builder, "sps");

  const spsId = readUe(reader, builder, "sps.sps_seq_parameter_set_id");
  const chromaFormatIdc = readUe(reader, builder, "sps.chroma_format_idc");
  let separateColourPlaneFlag = 0;
  if (chromaFormatIdc === 3) {
    separateColourPlaneFlag = readU(reader, 1, builder, "sps.separate_colour_plane_flag");
  }
  const chromaArrayType = separateColourPlaneFlag ? 0 : chromaFormatIdc;

  const picWidthInLumaSamples = readUe(reader, builder, "sps.pic_width_in_luma_samples");
  const picHeightInLumaSamples = readUe(reader, builder, "sps.pic_height_in_luma_samples");

  const conformanceWindowFlag = readU(reader, 1, builder, "sps.conformance_window_flag");
  let confWinLeftOffset = 0;
  let confWinRightOffset = 0;
  let confWinTopOffset = 0;
  let confWinBottomOffset = 0;
  if (conformanceWindowFlag) {
    confWinLeftOffset = readUe(reader, builder, "sps.conf_win_left_offset");
    confWinRightOffset = readUe(reader, builder, "sps.conf_win_right_offset");
    confWinTopOffset = readUe(reader, builder, "sps.conf_win_top_offset");
    confWinBottomOffset = readUe(reader, builder, "sps.conf_win_bottom_offset");
  }

  const subWidthC = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
  const subHeightC = chromaFormatIdc === 1 ? 2 : 1;
  const frameWidth = Math.max(
    1,
    picWidthInLumaSamples - subWidthC * (confWinLeftOffset + confWinRightOffset),
  );
  const frameHeight = Math.max(
    1,
    picHeightInLumaSamples - subHeightC * (confWinTopOffset + confWinBottomOffset),
  );
  builder.add("sps.cropped_width", frameWidth, { bitStart: reader.position, bitLength: 0, coding: "inferred" });
  builder.add("sps.cropped_height", frameHeight, { bitStart: reader.position, bitLength: 0, coding: "inferred" });

  const bitDepthLumaMinus8 = readUe(reader, builder, "sps.bit_depth_luma_minus8");
  const bitDepthChromaMinus8 = readUe(reader, builder, "sps.bit_depth_chroma_minus8");
  const log2MaxPicOrderCntLsbMinus4 = readUe(reader, builder, "sps.log2_max_pic_order_cnt_lsb_minus4");

  const subLayerOrderingPresent = readU(reader, 1, builder, "sps.sps_sub_layer_ordering_info_present_flag");
  const orderingStart = subLayerOrderingPresent ? 0 : maxSubLayersMinus1;
  const subLayerOrdering = [];
  for (let i = orderingStart; i <= maxSubLayersMinus1; i += 1) {
    const maxDecPicBufferingMinus1 = readUe(reader, builder, `sps.sub_layer_ordering[${i}].sps_max_dec_pic_buffering_minus1`);
    const maxNumReorderPics = readUe(reader, builder, `sps.sub_layer_ordering[${i}].sps_max_num_reorder_pics`);
    const maxLatencyIncreasePlus1 = readUe(reader, builder, `sps.sub_layer_ordering[${i}].sps_max_latency_increase_plus1`);
    subLayerOrdering.push({ subLayer: i, maxDecPicBufferingMinus1, maxNumReorderPics, maxLatencyIncreasePlus1 });
  }

  const log2MinLumaCodingBlockSizeMinus3 = readUe(reader, builder, "sps.log2_min_luma_coding_block_size_minus3");
  const log2DiffMaxMinLumaCodingBlockSize = readUe(reader, builder, "sps.log2_diff_max_min_luma_coding_block_size");
  const minCbLog2SizeY = log2MinLumaCodingBlockSizeMinus3 + 3;
  const ctbLog2SizeY = minCbLog2SizeY + log2DiffMaxMinLumaCodingBlockSize;
  const ctuSize = ctbLog2SizeY >= 3 && ctbLog2SizeY <= 7 ? (1 << ctbLog2SizeY) : 64;
  const ctuCols = Math.max(1, Math.ceil(picWidthInLumaSamples / ctuSize));
  const ctuRows = Math.max(1, Math.ceil(picHeightInLumaSamples / ctuSize));
  builder.add("sps.ctu_size", ctuSize, { bitStart: reader.position, bitLength: 0, coding: "inferred" });

  const log2MinLumaTransformBlockSizeMinus2 = readUe(reader, builder, "sps.log2_min_luma_transform_block_size_minus2");
  const log2DiffMaxMinLumaTransformBlockSize = readUe(reader, builder, "sps.log2_diff_max_min_luma_transform_block_size");
  const maxTransformHierarchyDepthInter = readUe(reader, builder, "sps.max_transform_hierarchy_depth_inter");
  const maxTransformHierarchyDepthIntra = readUe(reader, builder, "sps.max_transform_hierarchy_depth_intra");

  const scalingListEnabledFlag = readU(reader, 1, builder, "sps.scaling_list_enabled_flag");
  if (scalingListEnabledFlag) {
    const spsScalingListDataPresentFlag = readU(reader, 1, builder, "sps.sps_scaling_list_data_present_flag");
    if (spsScalingListDataPresentFlag) {
      skipScalingListData(reader);
    }
  }

  const ampEnabledFlag = readU(reader, 1, builder, "sps.amp_enabled_flag");
  const sampleAdaptiveOffsetEnabledFlag = readU(reader, 1, builder, "sps.sample_adaptive_offset_enabled_flag");
  const pcmEnabledFlag = readU(reader, 1, builder, "sps.pcm_enabled_flag");
  if (pcmEnabledFlag) {
    readU(reader, 4, builder, "sps.pcm_sample_bit_depth_luma_minus1");
    readU(reader, 4, builder, "sps.pcm_sample_bit_depth_chroma_minus1");
    readUe(reader, builder, "sps.log2_min_pcm_luma_coding_block_size_minus3");
    readUe(reader, builder, "sps.log2_diff_max_min_pcm_luma_coding_block_size");
    readU(reader, 1, builder, "sps.pcm_loop_filter_disabled_flag");
  }

  const numShortTermRefPicSets = readUe(reader, builder, "sps.num_short_term_ref_pic_sets");
  const shortTermRefPicSets = [];
  for (let i = 0; i < numShortTermRefPicSets; i += 1) {
    const rpsStart = reader.position;
    const rps = parseStRefPicSet(reader, i, numShortTermRefPicSets, shortTermRefPicSets);
    shortTermRefPicSets.push(rps);
    builder.add(
      `sps.st_ref_pic_set[${i}]`,
      `neg=${rps.numNegativePics}, pos=${rps.numPositivePics}`,
      { bitStart: rpsStart, bitLength: reader.position - rpsStart, coding: "st_rps" },
    );
  }

  const longTermRefPicsPresentFlag = readU(reader, 1, builder, "sps.long_term_ref_pics_present_flag");
  let numLongTermRefPicsSps = 0;
  const usedByCurrPicLtSpsFlag = [];
  const ltRefPicPocLsbSps = [];
  if (longTermRefPicsPresentFlag) {
    numLongTermRefPicsSps = readUe(reader, builder, "sps.num_long_term_ref_pics_sps");
    const pocBits = log2MaxPicOrderCntLsbMinus4 + 4;
    for (let i = 0; i < numLongTermRefPicsSps; i += 1) {
      ltRefPicPocLsbSps.push(reader.readBits(pocBits));
      usedByCurrPicLtSpsFlag.push(reader.readBit());
    }
  }

  const spsTemporalMvpEnabledFlag = readU(reader, 1, builder, "sps.sps_temporal_mvp_enabled_flag");
  const strongIntraSmoothingEnabledFlag = readU(reader, 1, builder, "sps.strong_intra_smoothing_enabled_flag");

  const vuiParametersPresentFlag = readU(reader, 1, builder, "sps.vui_parameters_present_flag");
  let vui = null;
  if (vuiParametersPresentFlag && reader.remaining > 0) {
    vui = parseVuiParameters(reader, maxSubLayersMinus1, builder, "sps.vui");
  }

  return {
    vpsId,
    spsId,
    maxSubLayersMinus1,
    temporalIdNesting,
    profileTierLevel: ptl,
    chromaFormatIdc,
    chromaFormat: CHROMA_FORMAT_NAMES[chromaFormatIdc] ?? String(chromaFormatIdc),
    separateColourPlaneFlag,
    chromaArrayType,
    picWidthInLumaSamples,
    picHeightInLumaSamples,
    conformanceWindowFlag,
    frameWidth,
    frameHeight,
    bitDepthLumaMinus8,
    bitDepthChromaMinus8,
    bitDepth: bitDepthLumaMinus8 + 8,
    log2MaxPicOrderCntLsbMinus4,
    subLayerOrdering,
    log2MinLumaCodingBlockSizeMinus3,
    log2DiffMaxMinLumaCodingBlockSize,
    ctuSize,
    ctuCols,
    ctuRows,
    log2MinLumaTransformBlockSizeMinus2,
    log2DiffMaxMinLumaTransformBlockSize,
    maxTransformHierarchyDepthInter,
    maxTransformHierarchyDepthIntra,
    scalingListEnabledFlag,
    ampEnabledFlag,
    sampleAdaptiveOffsetEnabledFlag,
    pcmEnabledFlag,
    numShortTermRefPicSets,
    shortTermRefPicSets,
    longTermRefPicsPresentFlag,
    numLongTermRefPicsSps,
    usedByCurrPicLtSpsFlag,
    ltRefPicPocLsbSps,
    spsTemporalMvpEnabledFlag,
    strongIntraSmoothingEnabledFlag,
    vuiParametersPresentFlag,
    vui,
    parsedBitLength: reader.position,
  };
}

/**
 * Computes exact HEVC tile widths & heights in CTU units (ITU-T H.265 Eq. 6-3 & 6-4).
 */
function computeHevcTileDimensionsCtu(pps, sps) {
  const ctuCols = sps?.ctuCols ?? null;
  const ctuRows = sps?.ctuRows ?? null;
  if (!pps || !pps.tilesEnabledFlag) {
    return {
      uniformTiles: true,
      tileCols: 1,
      tileRows: 1,
      tileWidthsCtu: ctuCols ? [ctuCols] : [],
      tileHeightsCtu: ctuRows ? [ctuRows] : [],
    };
  }
  const tileCols = pps.numTileColumnsMinus1 + 1;
  const tileRows = pps.numTileRowsMinus1 + 1;
  const uniformTiles = Boolean(pps.uniformSpacingFlag);
  if (!ctuCols || !ctuRows) {
    return {
      uniformTiles,
      tileCols,
      tileRows,
      tileWidthsCtu: [],
      tileHeightsCtu: [],
    };
  }

  const tileWidthsCtu = [];
  const tileHeightsCtu = [];
  if (uniformTiles) {
    for (let i = 0; i < tileCols; i += 1) {
      const w = Math.floor(((i + 1) * ctuCols) / tileCols) - Math.floor((i * ctuCols) / tileCols);
      tileWidthsCtu.push(Math.max(1, w));
    }
    for (let j = 0; j < tileRows; j += 1) {
      const h = Math.floor(((j + 1) * ctuRows) / tileRows) - Math.floor((j * ctuRows) / tileRows);
      tileHeightsCtu.push(Math.max(1, h));
    }
  } else {
    let sumCols = 0;
    for (let i = 0; i < tileCols - 1; i += 1) {
      const w = (pps.columnWidthMinus1[i] ?? 0) + 1;
      tileWidthsCtu.push(w);
      sumCols += w;
    }
    tileWidthsCtu.push(Math.max(1, ctuCols - sumCols));

    let sumRows = 0;
    for (let j = 0; j < tileRows - 1; j += 1) {
      const h = (pps.rowHeightMinus1[j] ?? 0) + 1;
      tileHeightsCtu.push(h);
      sumRows += h;
    }
    tileHeightsCtu.push(Math.max(1, ctuRows - sumRows));
  }

  return {
    uniformTiles,
    tileCols,
    tileRows,
    tileWidthsCtu,
    tileHeightsCtu,
  };
}

/**
 * Parses HEVC PPS RBSP (NALU type 34).
 */
function parsePpsRbsp(rbsp, builder, spsMap) {
  const reader = new ExpGolombBitReader(rbsp);
  const ppsId = readUe(reader, builder, "pps.pps_pic_parameter_set_id");
  const spsId = readUe(reader, builder, "pps.pps_seq_parameter_set_id");
  const dependentSliceSegmentsEnabledFlag = readU(reader, 1, builder, "pps.dependent_slice_segments_enabled_flag");
  const outputFlagPresentFlag = readU(reader, 1, builder, "pps.output_flag_present_flag");
  const numExtraSliceHeaderBits = readU(reader, 3, builder, "pps.num_extra_slice_header_bits");
  const signDataHidingEnabledFlag = readU(reader, 1, builder, "pps.sign_data_hiding_enabled_flag");
  const cabacInitPresentFlag = readU(reader, 1, builder, "pps.cabac_init_present_flag");
  const numRefIdxL0DefaultActiveMinus1 = readUe(reader, builder, "pps.num_ref_idx_l0_default_active_minus1");
  const numRefIdxL1DefaultActiveMinus1 = readUe(reader, builder, "pps.num_ref_idx_l1_default_active_minus1");
  const initQpMinus26 = readSe(reader, builder, "pps.init_qp_minus26");
  const initQp = 26 + initQpMinus26;
  builder.add("pps.init_qp", initQp, { bitStart: reader.position, bitLength: 0, coding: "inferred" });

  const constrainedIntraPredFlag = readU(reader, 1, builder, "pps.constrained_intra_pred_flag");
  const transformSkipEnabledFlag = readU(reader, 1, builder, "pps.transform_skip_enabled_flag");
  const cuQpDeltaEnabledFlag = readU(reader, 1, builder, "pps.cu_qp_delta_enabled_flag");
  let diffCuQpDeltaDepth = 0;
  if (cuQpDeltaEnabledFlag) {
    diffCuQpDeltaDepth = readUe(reader, builder, "pps.diff_cu_qp_delta_depth");
  }

  const ppsCbQpOffset = readSe(reader, builder, "pps.pps_cb_qp_offset");
  const ppsCrQpOffset = readSe(reader, builder, "pps.pps_cr_qp_offset");
  const ppsSliceChromaQpOffsetsPresentFlag = readU(reader, 1, builder, "pps.pps_slice_chroma_qp_offsets_present_flag");
  const weightedPredFlag = readU(reader, 1, builder, "pps.weighted_pred_flag");
  const weightedBipredFlag = readU(reader, 1, builder, "pps.weighted_bipred_flag");
  const transquantBypassEnabledFlag = readU(reader, 1, builder, "pps.transquant_bypass_enabled_flag");
  const tilesEnabledFlag = readU(reader, 1, builder, "pps.tiles_enabled_flag");
  const entropyCodingSyncEnabledFlag = readU(reader, 1, builder, "pps.entropy_coding_sync_enabled_flag");

  let numTileColumnsMinus1 = 0;
  let numTileRowsMinus1 = 0;
  let uniformSpacingFlag = 1;
  const columnWidthMinus1 = [];
  const rowHeightMinus1 = [];
  let loopFilterAcrossTilesEnabledFlag = 1;

  if (tilesEnabledFlag) {
    numTileColumnsMinus1 = readUe(reader, builder, "pps.num_tile_columns_minus1");
    numTileRowsMinus1 = readUe(reader, builder, "pps.num_tile_rows_minus1");
    uniformSpacingFlag = readU(reader, 1, builder, "pps.uniform_spacing_flag");
    if (!uniformSpacingFlag) {
      for (let i = 0; i < numTileColumnsMinus1; i += 1) {
        columnWidthMinus1.push(readUe(reader, builder, `pps.column_width_minus1[${i}]`));
      }
      for (let i = 0; i < numTileRowsMinus1; i += 1) {
        rowHeightMinus1.push(readUe(reader, builder, `pps.row_height_minus1[${i}]`));
      }
    }
    loopFilterAcrossTilesEnabledFlag = readU(reader, 1, builder, "pps.loop_filter_across_tiles_enabled_flag");
  }

  const ppsLoopFilterAcrossSlicesEnabledFlag = readU(reader, 1, builder, "pps.pps_loop_filter_across_slices_enabled_flag");
  const deblockingFilterControlPresentFlag = readU(reader, 1, builder, "pps.deblocking_filter_control_present_flag");
  let deblockingFilterOverrideEnabledFlag = 0;
  let ppsDeblockingFilterDisabledFlag = 0;
  let ppsBetaOffsetDiv2 = 0;
  let ppsTcOffsetDiv2 = 0;
  if (deblockingFilterControlPresentFlag) {
    deblockingFilterOverrideEnabledFlag = readU(reader, 1, builder, "pps.deblocking_filter_override_enabled_flag");
    ppsDeblockingFilterDisabledFlag = readU(reader, 1, builder, "pps.pps_deblocking_filter_disabled_flag");
    if (!ppsDeblockingFilterDisabledFlag) {
      ppsBetaOffsetDiv2 = readSe(reader, builder, "pps.pps_beta_offset_div2");
      ppsTcOffsetDiv2 = readSe(reader, builder, "pps.pps_tc_offset_div2");
    }
  }

  let ppsScalingListDataPresentFlag = 0;
  let listsModificationPresentFlag = 0;
  let log2ParallelMergeLevelMinus2 = 0;
  let sliceSegmentHeaderExtensionPresentFlag = 0;
  if (reader.remaining >= 1) {
    ppsScalingListDataPresentFlag = readU(reader, 1, builder, "pps.pps_scaling_list_data_present_flag");
    if (ppsScalingListDataPresentFlag) {
      skipScalingListData(reader);
    }
  }
  if (reader.remaining >= 1) {
    listsModificationPresentFlag = readU(reader, 1, builder, "pps.lists_modification_present_flag");
  }
  if (reader.remaining >= 1) {
    log2ParallelMergeLevelMinus2 = readUe(reader, builder, "pps.log2_parallel_merge_level_minus2");
  }
  if (reader.remaining >= 1) {
    sliceSegmentHeaderExtensionPresentFlag = readU(reader, 1, builder, "pps.slice_segment_header_extension_present_flag");
  }

  const ppsState = {
    ppsId,
    spsId,
    dependentSliceSegmentsEnabledFlag,
    outputFlagPresentFlag,
    numExtraSliceHeaderBits,
    signDataHidingEnabledFlag,
    cabacInitPresentFlag,
    numRefIdxL0DefaultActiveMinus1,
    numRefIdxL1DefaultActiveMinus1,
    initQpMinus26,
    initQp,
    constrainedIntraPredFlag,
    transformSkipEnabledFlag,
    cuQpDeltaEnabledFlag,
    diffCuQpDeltaDepth,
    ppsCbQpOffset,
    ppsCrQpOffset,
    ppsSliceChromaQpOffsetsPresentFlag,
    weightedPredFlag,
    weightedBipredFlag,
    transquantBypassEnabledFlag,
    tilesEnabledFlag,
    entropyCodingSyncEnabledFlag,
    numTileColumnsMinus1,
    numTileRowsMinus1,
    uniformSpacingFlag,
    columnWidthMinus1,
    rowHeightMinus1,
    loopFilterAcrossTilesEnabledFlag,
    ppsLoopFilterAcrossSlicesEnabledFlag,
    deblockingFilterControlPresentFlag,
    deblockingFilterOverrideEnabledFlag,
    ppsDeblockingFilterDisabledFlag,
    ppsBetaOffsetDiv2,
    ppsTcOffsetDiv2,
    ppsScalingListDataPresentFlag,
    listsModificationPresentFlag,
    log2ParallelMergeLevelMinus2,
    sliceSegmentHeaderExtensionPresentFlag,
    parsedBitLength: reader.position,
  };

  const sps = spsMap.get(spsId) ?? null;
  const tileDims = computeHevcTileDimensionsCtu(ppsState, sps);
  ppsState.tileCols = tileDims.tileCols;
  ppsState.tileRows = tileDims.tileRows;
  ppsState.tileWidthsCtu = tileDims.tileWidthsCtu;
  ppsState.tileHeightsCtu = tileDims.tileHeightsCtu;

  if (tilesEnabledFlag && tileDims.tileWidthsCtu.length > 0) {
    builder.add("pps.tile_widths_ctu", tileDims.tileWidthsCtu.join(","), {
      bitStart: reader.position,
      bitLength: 0,
      coding: "inferred",
    });
    builder.add("pps.tile_heights_ctu", tileDims.tileHeightsCtu.join(","), {
      bitStart: reader.position,
      bitLength: 0,
      coding: "inferred",
    });
  }

  return ppsState;
}

function formatUuid(bytes) {
  if (bytes.length < 16) return bytes.toString("hex");
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Parses HEVC SEI RBSP (NALU type 39 prefix_sei / 40 suffix_sei).
 */
function parseSeiRbsp(rbsp, builder) {
  const messages = [];
  let offset = 0;
  let msgIdx = 0;

  // Exclude trailing rbsp_trailing_bits (0x80 followed by optional 0x00)
  let limit = rbsp.length;
  while (limit > 0 && rbsp[limit - 1] === 0x00) limit -= 1;
  if (limit > 0 && rbsp[limit - 1] === 0x80) limit -= 1;

  let userDataText = null;
  let masteringDisplay = null;
  let contentLightLevel = null;
  let hasBufferingPeriod = false;
  let hasPicTiming = false;

  while (offset < limit) {
    const typeStart = offset;
    let payloadType = 0;
    while (offset < limit && rbsp[offset] === 0xff) {
      payloadType += 255;
      offset += 1;
    }
    if (offset >= limit) break;
    payloadType += rbsp[offset];
    offset += 1;

    const sizeStart = offset;
    let payloadSize = 0;
    while (offset < limit && rbsp[offset] === 0xff) {
      payloadSize += 255;
      offset += 1;
    }
    if (offset >= limit) break;
    payloadSize += rbsp[offset];
    offset += 1;

    const payloadStart = offset;
    const actualSize = Math.min(payloadSize, Math.max(0, rbsp.length - payloadStart));
    const payload = rbsp.subarray(payloadStart, payloadStart + actualSize);
    const typeName = SEI_PAYLOAD_TYPE_NAMES[payloadType] ?? `sei_type_${payloadType}`;
    const mp = `sei.messages[${msgIdx}]`;

    builder.add(`${mp}.payload_type`, payloadType, {
      bitStart: typeStart * 8,
      bitLength: (sizeStart - typeStart) * 8,
      coding: "sei_type",
    });
    builder.add(`${mp}.payload_type_name`, typeName, {
      bitStart: typeStart * 8,
      bitLength: 0,
      coding: "inferred",
    });
    builder.add(`${mp}.payload_size`, payloadSize, {
      bitStart: sizeStart * 8,
      bitLength: (payloadStart - sizeStart) * 8,
      coding: "sei_size",
    });

    const msg = {
      payloadType,
      payloadTypeName: typeName,
      payloadSize,
    };

    if (payloadType === 0) {
      hasBufferingPeriod = true;
    } else if (payloadType === 1) {
      hasPicTiming = true;
    } else if (payloadType === 5 && actualSize >= 16) {
      const uuid = formatUuid(payload.subarray(0, 16));
      const textBytes = payload.subarray(16);
      let textEnd = textBytes.length;
      while (textEnd > 0 && textBytes[textEnd - 1] === 0x00) textEnd -= 1;
      const text = textBytes.subarray(0, textEnd).toString("utf8").replace(/[^\x20-\x7e\t\r\n]/g, "").trim();
      msg.uuid = uuid;
      msg.text = text;
      if (text && !userDataText) userDataText = text;
      builder.add(`${mp}.uuid`, uuid, {
        bitStart: payloadStart * 8,
        bitLength: 16 * 8,
        coding: "u(128)",
      });
      if (text) {
        builder.add(`${mp}.user_data_text`, text, {
          bitStart: (payloadStart + 16) * 8,
          bitLength: Math.max(0, actualSize - 16) * 8,
          coding: "utf8",
        });
      }
    } else if (payloadType === 137 && actualSize >= 24) {
      const primaries = [];
      for (let c = 0; c < 3; c += 1) {
        const px = payload.readUInt16BE(c * 4);
        const py = payload.readUInt16BE(c * 4 + 2);
        primaries.push([px, py]);
      }
      const whitePointX = payload.readUInt16BE(12);
      const whitePointY = payload.readUInt16BE(14);
      const maxLuminance = payload.readUInt32BE(16);
      const minLuminance = payload.readUInt32BE(20);
      masteringDisplay = {
        displayPrimaries: primaries,
        whitePoint: [whitePointX, whitePointY],
        maxDisplayMasteringLuminance: maxLuminance,
        minDisplayMasteringLuminance: minLuminance,
      };
      msg.masteringDisplay = masteringDisplay;
      builder.add(`${mp}.max_display_mastering_luminance`, maxLuminance, {
        bitStart: (payloadStart + 16) * 8,
        bitLength: 32,
        coding: "u(32)",
      });
      builder.add(`${mp}.min_display_mastering_luminance`, minLuminance, {
        bitStart: (payloadStart + 20) * 8,
        bitLength: 32,
        coding: "u(32)",
      });
    } else if (payloadType === 144 && actualSize >= 4) {
      const maxCll = payload.readUInt16BE(0);
      const maxFall = payload.readUInt16BE(2);
      contentLightLevel = {
        maxContentLightLevel: maxCll,
        maxPicAverageLightLevel: maxFall,
      };
      msg.contentLightLevel = contentLightLevel;
      builder.add(`${mp}.max_content_light_level`, maxCll, {
        bitStart: payloadStart * 8,
        bitLength: 16,
        coding: "u(16)",
      });
      builder.add(`${mp}.max_pic_average_light_level`, maxFall, {
        bitStart: (payloadStart + 2) * 8,
        bitLength: 16,
        coding: "u(16)",
      });
    }

    messages.push(msg);
    offset = payloadStart + actualSize;
    msgIdx += 1;
    if (actualSize < payloadSize) break;
  }

  const primary = messages[0] ?? null;
  return {
    metadataType: primary?.payloadType ?? null,
    metadataTypeName: primary?.payloadTypeName ?? "sei",
    messages,
    userDataText,
    masteringDisplay,
    contentLightLevel,
    hasBufferingPeriod,
    hasPicTiming,
    parsedBitLength: offset * 8,
  };
}

/**
 * ITU-T H.265 Section 7.3.6.3 `pred_weight_table()`.
 */
function skipPredWeightTable(reader, chromaArrayType, sliceType, numRefIdxL0ActiveMinus1, numRefIdxL1ActiveMinus1) {
  reader.readUe(); // luma_log2_weight_denom
  if (chromaArrayType !== 0) {
    reader.readSe(); // delta_chroma_log2_weight_denom
  }
  const lumaWeightL0Flag = [];
  for (let i = 0; i <= numRefIdxL0ActiveMinus1; i += 1) {
    lumaWeightL0Flag.push(reader.readBit());
  }
  const chromaWeightL0Flag = [];
  if (chromaArrayType !== 0) {
    for (let i = 0; i <= numRefIdxL0ActiveMinus1; i += 1) {
      chromaWeightL0Flag.push(reader.readBit());
    }
  }
  for (let i = 0; i <= numRefIdxL0ActiveMinus1; i += 1) {
    if (lumaWeightL0Flag[i]) {
      reader.readSe();
      reader.readSe();
    }
    if (chromaWeightL0Flag[i]) {
      for (let j = 0; j < 2; j += 1) {
        reader.readSe();
        reader.readSe();
      }
    }
  }
  if (sliceType === 0) {
    const lumaWeightL1Flag = [];
    for (let i = 0; i <= numRefIdxL1ActiveMinus1; i += 1) {
      lumaWeightL1Flag.push(reader.readBit());
    }
    const chromaWeightL1Flag = [];
    if (chromaArrayType !== 0) {
      for (let i = 0; i <= numRefIdxL1ActiveMinus1; i += 1) {
        chromaWeightL1Flag.push(reader.readBit());
      }
    }
    for (let i = 0; i <= numRefIdxL1ActiveMinus1; i += 1) {
      if (lumaWeightL1Flag[i]) {
        reader.readSe();
        reader.readSe();
      }
      if (chromaWeightL1Flag[i]) {
        for (let j = 0; j < 2; j += 1) {
          reader.readSe();
          reader.readSe();
        }
      }
    }
  }
}

/**
 * Parses HEVC Slice Segment Header RBSP (ITU-T H.265 Section 7.3.6.1).
 */
function parseSliceSegmentHeader(rbsp, nalUnitType, builder, ppsMap, spsMap, temporalId = 0) {
  const reader = new ExpGolombBitReader(rbsp);
  const firstSliceSegmentInPicFlag = readU(reader, 1, builder, "slice_header.first_slice_segment_in_pic_flag");
  let noOutputOfPriorPicsFlag = null;
  if (isIrapNalu(nalUnitType)) {
    noOutputOfPriorPicsFlag = readU(reader, 1, builder, "slice_header.no_output_of_prior_pics_flag");
  }
  const ppsId = readUe(reader, builder, "slice_header.slice_pic_parameter_set_id");
  const pps = ppsMap.get(ppsId) ?? null;
  const sps = pps ? (spsMap.get(pps.spsId) ?? null) : null;
  if (!pps || !sps) {
    return {
      firstSliceSegmentInPicFlag,
      noOutputOfPriorPicsFlag,
      ppsId,
      spsId: pps?.spsId ?? null,
      missingParamSet: !pps ? `PPS ${ppsId}` : `SPS ${pps.spsId}`,
      parsedBitLength: reader.position,
    };
  }

  let dependentSliceSegmentFlag = 0;
  let sliceSegmentAddress = 0;
  if (!firstSliceSegmentInPicFlag) {
    if (pps.dependentSliceSegmentsEnabledFlag) {
      dependentSliceSegmentFlag = readU(reader, 1, builder, "slice_header.dependent_slice_segment_flag");
    }
    const addrBits = ceilLog2(sps.ctuCols * sps.ctuRows);
    if (addrBits > 0) {
      sliceSegmentAddress = readU(reader, addrBits, builder, "slice_header.slice_segment_address");
    }
  }

  let sliceType = null;
  let sliceTypeName = null;
  let picOutputFlag = 1;
  let pocLsb = 0;
  let sliceTemporalMvpEnabledFlag = 0;
  let sliceSaoLumaFlag = 0;
  let sliceSaoChromaFlag = 0;
  let numRefIdxL0ActiveMinus1 = pps.numRefIdxL0DefaultActiveMinus1;
  let numRefIdxL1ActiveMinus1 = pps.numRefIdxL1DefaultActiveMinus1;
  let sliceQpDelta = 0;
  let sliceQp = pps.initQp;
  let sliceDeblockingFilterDisabledFlag = pps.ppsDeblockingFilterDisabledFlag;
  let numEntryPointOffsets = 0;
  let activeRps = null;
  const longTermReferences = [];
  const refPicListModificationL0 = [];
  const refPicListModificationL1 = [];

  if (!dependentSliceSegmentFlag) {
    for (let i = 0; i < pps.numExtraSliceHeaderBits; i += 1) {
      readU(reader, 1, builder, `slice_header.slice_reserved_flag[${i}]`);
    }
    sliceType = readUe(reader, builder, "slice_header.slice_type");
    sliceTypeName = SLICE_TYPE_NAMES[sliceType] ?? `type_${sliceType}`;
    builder.add("slice_header.slice_type_name", sliceTypeName, {
      bitStart: reader.position,
      bitLength: 0,
      coding: "inferred",
    });

    if (pps.outputFlagPresentFlag) {
      picOutputFlag = readU(reader, 1, builder, "slice_header.pic_output_flag");
    }
    if (sps.separateColourPlaneFlag === 1) {
      readU(reader, 2, builder, "slice_header.colour_plane_id");
    }

    let numLongTermUsed = 0;
    if (!isIdrNalu(nalUnitType)) {
      const pocBits = sps.log2MaxPicOrderCntLsbMinus4 + 4;
      pocLsb = readU(reader, pocBits, builder, "slice_header.slice_pic_order_cnt_lsb");
      const shortTermRefPicSetSpsFlag = readU(reader, 1, builder, "slice_header.short_term_ref_pic_set_sps_flag");
      if (!shortTermRefPicSetSpsFlag) {
        activeRps = parseStRefPicSet(reader, sps.numShortTermRefPicSets, sps.numShortTermRefPicSets, sps.shortTermRefPicSets);
      } else if (sps.numShortTermRefPicSets > 1) {
        const idxBits = ceilLog2(sps.numShortTermRefPicSets);
        const rpsIdx = readU(reader, idxBits, builder, "slice_header.short_term_ref_pic_set_idx");
        activeRps = sps.shortTermRefPicSets[rpsIdx] ?? null;
      } else {
        activeRps = sps.shortTermRefPicSets[0] ?? null;
      }

      if (sps.longTermRefPicsPresentFlag) {
        let numLongTermSps = 0;
        if (sps.numLongTermRefPicsSps > 0) {
          numLongTermSps = readUe(reader, builder, "slice_header.num_long_term_sps");
        }
        const numLongTermPics = readUe(reader, builder, "slice_header.num_long_term_pics");
        for (let i = 0; i < numLongTermSps + numLongTermPics; i += 1) {
          let pocLsbLt;
          let usedByCurrent;
          if (i < numLongTermSps) {
            let ltIdx = 0;
            if (sps.numLongTermRefPicsSps > 1) {
              ltIdx = reader.readBits(ceilLog2(sps.numLongTermRefPicsSps));
            }
            pocLsbLt = sps.ltRefPicPocLsbSps[ltIdx] ?? 0;
            usedByCurrent = Boolean(sps.usedByCurrPicLtSpsFlag[ltIdx]);
          } else {
            pocLsbLt = reader.readBits(pocBits);
            usedByCurrent = Boolean(reader.readBit());
          }
          if (usedByCurrent) numLongTermUsed += 1;
          const deltaPocMsbPresent = reader.readBit();
          const deltaPocMsbCycleLt = deltaPocMsbPresent ? reader.readUe() : 0;
          longTermReferences.push({ pocLsb: pocLsbLt, usedByCurrent, deltaPocMsbCycleLt });
        }
      }

      if (sps.spsTemporalMvpEnabledFlag) {
        sliceTemporalMvpEnabledFlag = readU(reader, 1, builder, "slice_header.slice_temporal_mvp_enabled_flag");
      }
    }

    if (sps.sampleAdaptiveOffsetEnabledFlag) {
      sliceSaoLumaFlag = readU(reader, 1, builder, "slice_header.slice_sao_luma_flag");
      if (sps.chromaArrayType !== 0) {
        sliceSaoChromaFlag = readU(reader, 1, builder, "slice_header.slice_sao_chroma_flag");
      }
    }

    if (sliceType === 1 || sliceType === 0) {
      const numRefIdxActiveOverrideFlag = readU(reader, 1, builder, "slice_header.num_ref_idx_active_override_flag");
      if (numRefIdxActiveOverrideFlag) {
        numRefIdxL0ActiveMinus1 = readUe(reader, builder, "slice_header.num_ref_idx_l0_active_minus1");
        if (sliceType === 0) {
          numRefIdxL1ActiveMinus1 = readUe(reader, builder, "slice_header.num_ref_idx_l1_active_minus1");
        }
      }

      const numPicTotalCurr = (activeRps?.numUsedByCurrPic ?? 0) + numLongTermUsed;
      if (pps.listsModificationPresentFlag && numPicTotalCurr > 1) {
        const listBits = ceilLog2(numPicTotalCurr);
        const modL0 = reader.readBit();
        if (modL0) {
          for (let i = 0; i <= numRefIdxL0ActiveMinus1; i += 1) {
            refPicListModificationL0.push(reader.readBits(listBits));
          }
        }
        if (sliceType === 0) {
          const modL1 = reader.readBit();
          if (modL1) {
            for (let i = 0; i <= numRefIdxL1ActiveMinus1; i += 1) {
              refPicListModificationL1.push(reader.readBits(listBits));
            }
          }
        }
      }

      if (sliceType === 0) {
        readU(reader, 1, builder, "slice_header.mvd_l1_zero_flag");
      }
      if (pps.cabacInitPresentFlag) {
        readU(reader, 1, builder, "slice_header.cabac_init_flag");
      }
      if (sliceTemporalMvpEnabledFlag) {
        let collocatedFromL0Flag = 1;
        if (sliceType === 0) {
          collocatedFromL0Flag = readU(reader, 1, builder, "slice_header.collocated_from_l0_flag");
        }
        if ((collocatedFromL0Flag && numRefIdxL0ActiveMinus1 > 0)
            || (!collocatedFromL0Flag && numRefIdxL1ActiveMinus1 > 0)) {
          readUe(reader, builder, "slice_header.collocated_ref_idx");
        }
      }

      if ((pps.weightedPredFlag && sliceType === 1)
          || (pps.weightedBipredFlag && sliceType === 0)) {
        skipPredWeightTable(reader, sps.chromaArrayType, sliceType, numRefIdxL0ActiveMinus1, numRefIdxL1ActiveMinus1);
      }

      readUe(reader, builder, "slice_header.five_minus_max_num_merge_cand");
    }

    sliceQpDelta = readSe(reader, builder, "slice_header.slice_qp_delta");
    sliceQp = pps.initQp + sliceQpDelta;
    builder.add("slice_header.slice_qp", sliceQp, {
      bitStart: reader.position,
      bitLength: 0,
      coding: "inferred",
    });

    if (pps.ppsSliceChromaQpOffsetsPresentFlag) {
      readSe(reader, builder, "slice_header.slice_cb_qp_offset");
      readSe(reader, builder, "slice_header.slice_cr_qp_offset");
    }

    let deblockingFilterOverrideFlag = 0;
    if (pps.deblockingFilterOverrideEnabledFlag) {
      deblockingFilterOverrideFlag = readU(reader, 1, builder, "slice_header.deblocking_filter_override_flag");
    }
    if (deblockingFilterOverrideFlag) {
      sliceDeblockingFilterDisabledFlag = readU(reader, 1, builder, "slice_header.slice_deblocking_filter_disabled_flag");
      if (!sliceDeblockingFilterDisabledFlag) {
        readSe(reader, builder, "slice_header.slice_beta_offset_div2");
        readSe(reader, builder, "slice_header.slice_tc_offset_div2");
      }
    } else {
      builder.add("slice_header.slice_deblocking_filter_disabled_flag", sliceDeblockingFilterDisabledFlag, {
        bitStart: reader.position,
        bitLength: 0,
        coding: "inferred",
      });
    }

    if (pps.ppsLoopFilterAcrossSlicesEnabledFlag
        && (sliceSaoLumaFlag || sliceSaoChromaFlag || !sliceDeblockingFilterDisabledFlag)) {
      readU(reader, 1, builder, "slice_header.slice_loop_filter_across_slices_enabled_flag");
    }
  }

  if ((pps.tilesEnabledFlag || pps.entropyCodingSyncEnabledFlag) && reader.remaining > 0) {
    numEntryPointOffsets = readUe(reader, builder, "slice_header.num_entry_point_offsets");
    if (numEntryPointOffsets > 0) {
      const offsetLenMinus1 = readUe(reader, builder, "slice_header.offset_len_minus1");
      const entryBits = offsetLenMinus1 + 1;
      for (let i = 0; i < numEntryPointOffsets; i += 1) {
        if (reader.remaining < entryBits) break;
        reader.readBits(entryBits); // entry_point_offset_minus1[i]
      }
    }
  }

  let frameTypeName = sliceTypeName ?? "UNKNOWN";
  if (isIdrNalu(nalUnitType)) frameTypeName = "IDR";
  else if (nalUnitType === 21) frameTypeName = "CRA";
  else if (isBlaNalu(nalUnitType)) frameTypeName = "BLA";

  return {
    firstSliceSegmentInPicFlag,
    noOutputOfPriorPicsFlag,
    ppsId,
    spsId: pps.spsId,
    vpsId: sps.vpsId,
    dependentSliceSegmentFlag,
    sliceSegmentAddress,
    sliceType,
    sliceTypeName,
    frameTypeName,
    picOutputFlag,
    pocLsb,
    sliceTemporalMvpEnabledFlag,
    sliceSaoLumaFlag,
    sliceSaoChromaFlag,
    numRefIdxL0ActiveMinus1,
    numRefIdxL1ActiveMinus1,
    numRefIdxL0Active: numRefIdxL0ActiveMinus1 + 1,
    numRefIdxL1Active: sliceType === 0 ? numRefIdxL1ActiveMinus1 + 1 : 0,
    shortTermRefPicSet: activeRps,
    longTermReferences,
    refPicListModificationL0,
    refPicListModificationL1,
    temporalId,
    nalUnitType,
    sliceQpDelta,
    sliceQp,
    sliceDeblockingFilterDisabledFlag,
    numEntryPointOffsets,
    pps,
    sps,
    parsedBitLength: reader.position,
  };
}

function buildFrameHeaderSummary(primarySlice, slices, sps, pps) {
  const tileDims = computeHevcTileDimensionsCtu(pps, sps);
  return {
    frameTypeName: primarySlice?.frameTypeName ?? "UNKNOWN",
    showFrame: true,
    showExistingFrame: false,
    frameWidth: sps?.frameWidth ?? null,
    frameHeight: sps?.frameHeight ?? null,
    baseQIdx: primarySlice?.sliceQp ?? null,
    baseQp: primarySlice?.sliceQp ?? null,
    codingUnitSize: sps?.ctuSize ?? null,
    ctuCols: sps?.ctuCols ?? null,
    ctuRows: sps?.ctuRows ?? null,
    uniformTiles: tileDims.uniformTiles,
    tileCols: tileDims.tileCols,
    tileRows: tileDims.tileRows,
    tileWidthsSb: tileDims.tileWidthsCtu,
    tileHeightsSb: tileDims.tileHeightsCtu,
    saoLuma: Boolean(primarySlice?.sliceSaoLumaFlag),
    saoChroma: Boolean(primarySlice?.sliceSaoChromaFlag),
    wppEnabled: Boolean(pps?.entropyCodingSyncEnabledFlag),
    slices,
    vpsId: primarySlice?.vpsId ?? sps?.vpsId ?? null,
    spsId: primarySlice?.spsId ?? sps?.spsId ?? null,
    ppsId: primarySlice?.ppsId ?? pps?.ppsId ?? null,
    pocLsb: primarySlice?.pocLsb ?? null,
    sliceType: primarySlice?.sliceType ?? null,
    numRefIdxL0Active: primarySlice?.numRefIdxL0Active ?? 0,
    numRefIdxL1Active: primarySlice?.numRefIdxL1Active ?? 0,
    shortTermRefPicSet: primarySlice?.shortTermRefPicSet ?? null,
    longTermReferences: primarySlice?.longTermReferences ?? [],
    refPicListModificationL0: primarySlice?.refPicListModificationL0 ?? [],
    refPicListModificationL1: primarySlice?.refPicListModificationL1 ?? [],
    temporalId: primarySlice?.temporalId ?? 0,
    nalUnitType: primarySlice?.nalUnitType ?? null,
    log2MaxPicOrderCntLsbMinus4: sps?.log2MaxPicOrderCntLsbMinus4 ?? 4,
    maxDpbSlots: sps?.subLayerOrdering?.length
      ? Math.max(...sps.subLayerOrdering.map((entry) => (entry.maxDecPicBufferingMinus1 ?? 0) + 1))
      : 16,
    bitDepth: sps?.bitDepth ?? null,
    chromaFormat: sps?.chromaFormat ?? null,
  };
}

function createHevcParserContext({ maxObus, maxSyntaxNodes, maxFrames }) {
  return {
    maxObus,
    maxSyntaxNodes,
    maxFrames,
    obus: [],
    syntaxNodes: [],
    diagnostics: [],
    nextObuId: 0,
    nextSyntaxNodeId: 0,
    vpsMap: new Map(),
    spsMap: new Map(),
    ppsMap: new Map(),
    lastSps: null,
    lastVps: null,
    obuLimitReached: false,
    syntaxLimitReached: false,
  };
}

/**
 * Parses a single HEVC NALU into an OBU record, syntax nodes, and parsed state.
 */
function parseHevcNalu(buffer, naluSpec, frameId, ctx) {
  if (ctx.obus.length >= ctx.maxObus) {
    if (!ctx.obuLimitReached) {
      ctx.obuLimitReached = true;
      ctx.diagnostics.push(diagnostic(
        "OBU_RECORD_LIMIT_REACHED",
        Severity.ERROR,
        "NALU indexing stopped because the configured record budget was reached",
        { range: byteRange(naluSpec.nalStart, 0), frameId },
      ));
    }
    return null;
  }

  const obuId = ctx.nextObuId;
  ctx.nextObuId += 1;

  const nalStart = naluSpec.nalStart;
  const nalLength = naluSpec.nalLength;
  const startCodeStart = naluSpec.startCodeStart ?? nalStart;
  const startCodeLength = naluSpec.startCodeLength ?? 0;
  const truncated = Boolean(naluSpec.truncated);

  const headerLength = Math.min(2, nalLength);
  const payloadStart = nalStart + headerLength;
  const payloadLength = Math.max(0, nalLength - headerLength);
  const hdr = headerLength === 2 ? parseNalHeaderBytes(buffer, nalStart) : null;
  const typeCode = hdr?.nalUnitType ?? 63;

  const obu = {
    schemaVersion: SCHEMA_VERSION,
    obuId,
    frameId,
    type: hevcNaluType(typeCode),
    header: {
      forbiddenBit: hdr?.forbiddenZeroBit ?? 0,
      extensionFlag: 0,
      hasSizeField: startCodeLength > 0 ? 1 : 0,
      reservedBit: 0,
      temporalId: hdr?.temporalId ?? 0,
      spatialId: hdr?.nuhLayerId ?? 0,
      nuhLayerId: hdr?.nuhLayerId ?? 0,
      nuhTemporalIdPlus1: hdr?.nuhTemporalIdPlus1 ?? 0,
    },
    byteRange: naluSpec.byteRange ?? byteRange(startCodeStart, startCodeLength + nalLength),
    headerRange: byteRange(nalStart, headerLength),
    sizeFieldRange: startCodeLength > 0 ? byteRange(startCodeStart, startCodeLength) : null,
    payloadRange: byteRange(payloadStart, payloadLength),
    declaredPayloadSize: naluSpec.declaredLength !== undefined
      ? Math.max(0, naluSpec.declaredLength - headerLength)
      : payloadLength,
    complete: !truncated && headerLength === 2,
    syntaxNodeIds: [],
    syntaxStatus: "not_applicable",
  };

  ctx.obus.push(obu);

  if (truncated) {
    ctx.diagnostics.push(diagnostic(
      "HEVC_NALU_TRUNCATED",
      Severity.ERROR,
      `HEVC NALU ${obuId} (${obu.type.name}) is truncated`,
      { range: obu.byteRange, frameId, obuId },
    ));
  }

  if (!hdr) {
    obu.syntaxStatus = "error";
    ctx.diagnostics.push(diagnostic(
      "HEVC_NAL_HEADER_TRUNCATED",
      Severity.ERROR,
      `HEVC NALU ${obuId} has fewer than 2 header bytes`,
      { range: obu.headerRange, frameId, obuId },
    ));
    return { obu, parsed: null };
  }

  if (hdr.forbiddenZeroBit !== 0) {
    ctx.diagnostics.push(diagnostic(
      "HEVC_FORBIDDEN_ZERO_BIT_SET",
      Severity.WARNING,
      `HEVC NALU ${obuId} has forbidden_zero_bit = 1`,
      { range: obu.headerRange, frameId, obuId },
    ));
  }
  if (hdr.nuhTemporalIdPlus1 === 0) {
    ctx.diagnostics.push(diagnostic(
      "HEVC_INVALID_TEMPORAL_ID",
      Severity.WARNING,
      `HEVC NALU ${obuId} has invalid nuh_temporal_id_plus1 = 0`,
      { range: obu.headerRange, frameId, obuId },
    ));
  }

  const remainingBudget = Math.max(0, ctx.maxSyntaxNodes - ctx.syntaxNodes.length);
  if (remainingBudget === 0) {
    if (!ctx.syntaxLimitReached) {
      ctx.syntaxLimitReached = true;
      ctx.diagnostics.push(diagnostic(
        "SYNTAX_NODE_LIMIT_REACHED",
        Severity.ERROR,
        "Syntax parsing stopped because the configured syntax-node budget was reached",
        { range: byteRange(nalStart, 0), frameId, obuId },
      ));
    }
    return { obu, parsed: null };
  }

  // Emit 2-byte NAL header syntax nodes
  const hdrBuilder = createSyntaxNodeBuilder({
    nextSyntaxNodeId: ctx.nextSyntaxNodeId,
    obuId,
    frameId,
    payloadStart: nalStart,
    maxNodes: remainingBudget,
  });
  hdrBuilder.add("nal_header.forbidden_zero_bit", hdr.forbiddenZeroBit, { bitStart: 0, bitLength: 1, coding: "f(1)" });
  hdrBuilder.add("nal_header.nal_unit_type", hdr.nalUnitType, { bitStart: 1, bitLength: 6, coding: "u(6)" });
  hdrBuilder.add("nal_header.nuh_layer_id", hdr.nuhLayerId, { bitStart: 7, bitLength: 6, coding: "u(6)" });
  hdrBuilder.add("nal_header.nuh_temporal_id_plus1", hdr.nuhTemporalIdPlus1, { bitStart: 13, bitLength: 3, coding: "u(3)" });
  ctx.nextSyntaxNodeId = hdrBuilder.nextSyntaxNodeId;
  ctx.syntaxNodes.push(...hdrBuilder.nodes);
  obu.syntaxNodeIds.push(...hdrBuilder.nodes.map((n) => n.nodeId));

  const payloadBudget = Math.max(0, ctx.maxSyntaxNodes - ctx.syntaxNodes.length);
  const { rbsp, rbspToRawOffset } = removeEmulationPreventionBytes(buffer, payloadStart, payloadLength);
  const rbspBuilder = createSyntaxNodeBuilder({
    nextSyntaxNodeId: ctx.nextSyntaxNodeId,
    obuId,
    frameId,
    payloadStart,
    rbspToRawOffset,
    maxNodes: payloadBudget,
  });

  let parsed = null;
  try {
    if (typeCode === 32) {
      parsed = parseVpsRbsp(rbsp, rbspBuilder);
      ctx.vpsMap.set(parsed.vpsId, parsed);
      ctx.lastVps = parsed;
      obu.syntaxStatus = "complete";
      obu.parsedPayloadBitLength = parsed.parsedBitLength;
    } else if (typeCode === 33) {
      parsed = parseSpsRbsp(rbsp, rbspBuilder);
      ctx.spsMap.set(parsed.spsId, parsed);
      ctx.lastSps = parsed;
      obu.syntaxStatus = "complete";
      obu.parsedPayloadBitLength = parsed.parsedBitLength;
    } else if (typeCode === 34) {
      parsed = parsePpsRbsp(rbsp, rbspBuilder, ctx.spsMap);
      ctx.ppsMap.set(parsed.ppsId, parsed);
      obu.syntaxStatus = "complete";
      obu.parsedPayloadBitLength = parsed.parsedBitLength;
    } else if (typeCode === 39 || typeCode === 40) {
      parsed = parseSeiRbsp(rbsp, rbspBuilder);
      obu.metadataSummary = parsed;
      obu.syntaxStatus = "complete";
      obu.parsedPayloadBitLength = parsed.parsedBitLength;
    } else if (isCodedSliceNalu(typeCode)) {
      parsed = parseSliceSegmentHeader(rbsp, typeCode, rbspBuilder, ctx.ppsMap, ctx.spsMap, hdr.temporalId);
      if (parsed.missingParamSet) {
        obu.syntaxStatus = "partial";
        ctx.diagnostics.push(diagnostic(
          "HEVC_MISSING_PARAMETER_SET",
          Severity.WARNING,
          `Slice NALU ${obuId} references missing ${parsed.missingParamSet}`,
          { range: obu.payloadRange, frameId, obuId },
        ));
      } else {
        obu.syntaxStatus = "complete";
      }
      obu.parsedPayloadBitLength = parsed.parsedBitLength;
    } else if (typeCode === 35) {
      // AUD: pic_type u(3)
      if (rbsp.length > 0) {
        const audReader = new ExpGolombBitReader(rbsp);
        readU(audReader, 3, rbspBuilder, "aud.pic_type");
        obu.syntaxStatus = "complete";
        obu.parsedPayloadBitLength = 3;
      }
    }
  } catch (error) {
    obu.syntaxStatus = "error";
    ctx.diagnostics.push(diagnostic(
      "HEVC_SYNTAX_PARSE_ERROR",
      Severity.WARNING,
      `Failed to parse HEVC ${obu.type.name} NALU ${obuId}: ${error.message}`,
      { range: obu.payloadRange, frameId, obuId },
    ));
  }

  ctx.nextSyntaxNodeId = rbspBuilder.nextSyntaxNodeId;
  ctx.syntaxNodes.push(...rbspBuilder.nodes);
  obu.syntaxNodeIds.push(...rbspBuilder.nodes.map((n) => n.nodeId));

  return { obu, parsed };
}

function deriveTimebaseFromSpsOrVps(sps, vps) {
  if (sps?.vui?.timingInfoPresentFlag && sps.vui.numUnitsInTick > 0 && sps.vui.timeScale > 0) {
    return `${sps.vui.numUnitsInTick}/${sps.vui.timeScale}`;
  }
  if (vps?.timingInfoPresentFlag && vps.numUnitsInTick > 0 && vps.timeScale > 0) {
    return `${vps.numUnitsInTick}/${vps.timeScale}`;
  }
  return null;
}

/**
 * Peek `first_slice_segment_in_pic_flag` (bit 0 of RBSP) to group Annex-B NALUs into Access Units.
 */
function peekFirstSliceFlag(buffer, naluSpec) {
  if (naluSpec.nalLength < 3) return true;
  return ((buffer[naluSpec.nalStart + 2] >> 7) & 1) === 1;
}

/**
 * Analyzes a raw H.265 / HEVC Annex-B bitstream buffer.
 */
export function analyzeHevcAnnexB(
  buffer,
  {
    sourceName = "<memory>",
    maxObus = DEFAULT_MAX_OBUS,
    maxSyntaxNodes = DEFAULT_MAX_SYNTAX_NODES,
    maxFrames = DEFAULT_MAX_FRAMES,
  } = {},
) {
  if (!Buffer.isBuffer(buffer)) {
    throw new TypeError("analyzeHevcAnnexB expects a Buffer");
  }
  const normalizedSourceName = sourceName === "<memory>" ? sourceName : path.basename(sourceName);
  const ctx = createHevcParserContext({ maxObus, maxSyntaxNodes, maxFrames });
  const frames = [];

  if (buffer.length === 0) {
    ctx.diagnostics.push(diagnostic(
      "INPUT_EMPTY",
      Severity.ERROR,
      "Input contains no bytes",
      { range: byteRange(0, 0) },
    ));
  }

  const rawNalus = scanAnnexBNalus(buffer, { start: 0, end: buffer.length, maxNalus: maxObus });
  if (buffer.length > 0 && rawNalus.length === 0) {
    ctx.diagnostics.push(diagnostic(
      "HEVC_START_CODE_NOT_FOUND",
      Severity.ERROR,
      "No Annex-B start codes were found in HEVC input",
      { range: byteRange(0, buffer.length) },
    ));
  }

  // Group Annex-B NALUs into Access Units (frames).
  const accessUnits = [];
  let currentAu = null;
  for (const nalu of rawNalus) {
    const hdr = nalu.nalLength >= 2 ? parseNalHeaderBytes(buffer, nalu.nalStart) : null;
    const typeCode = hdr?.nalUnitType ?? 63;
    const isVcl = isVclNalu(typeCode);
    const startsNewAu =
      !currentAu
      || (currentAu.hasVcl && (
        typeCode === 35 || typeCode === 32 || typeCode === 33 || typeCode === 34 || typeCode === 39
        || (isVcl && peekFirstSliceFlag(buffer, nalu))
      ));

    if (startsNewAu) {
      if (accessUnits.length >= maxFrames) {
        ctx.diagnostics.push(diagnostic(
          "FRAME_RECORD_LIMIT_REACHED",
          Severity.ERROR,
          "Frame indexing stopped because the configured frame-record budget was reached",
          { frameId: accessUnits.length },
        ));
        break;
      }
      currentAu = { nalus: [], hasVcl: false };
      accessUnits.push(currentAu);
    }
    currentAu.nalus.push(nalu);
    if (isVcl) currentAu.hasVcl = true;
  }

  for (let frameId = 0; frameId < accessUnits.length; frameId += 1) {
    const au = accessUnits[frameId];
    const firstNalu = au.nalus[0];
    const lastNalu = au.nalus[au.nalus.length - 1];
    const auStart = firstNalu.byteRange.start;
    const auEnd = lastNalu.byteRange.start + lastNalu.byteRange.length;
    const auLength = Math.max(0, auEnd - auStart);

    const obuIds = [];
    const slices = [];
    let primarySlice = null;
    let primarySliceObu = null;
    let primarySps = null;
    let primaryPps = null;
    let complete = true;

    for (const nalu of au.nalus) {
      const result = parseHevcNalu(buffer, nalu, frameId, ctx);
      if (!result) break;
      const { obu, parsed } = result;
      obuIds.push(obu.obuId);
      if (!obu.complete) complete = false;

      if (isCodedSliceNalu(obu.type.code) && parsed) {
        const sliceEntry = {
          sliceIndex: slices.length,
          sliceType: parsed.sliceTypeName ?? "UNKNOWN",
          sliceSegmentAddress: parsed.sliceSegmentAddress ?? 0,
          sliceQp: parsed.sliceQp ?? null,
          obuId: obu.obuId,
          byteSize: obu.byteRange.length,
        };
        slices.push(sliceEntry);
        if (!primarySlice) {
          primarySlice = parsed;
          primarySliceObu = obu;
          primarySps = parsed.sps ?? ctx.lastSps;
          primaryPps = parsed.pps ?? null;
        }
      }
    }

    const sps = primarySps ?? ctx.lastSps;
    const pps = primaryPps ?? (ctx.ppsMap.size > 0 ? [...ctx.ppsMap.values()].at(-1) : null);
    const headerSummary = buildFrameHeaderSummary(primarySlice, slices, sps, pps);
    if (primarySliceObu) {
      primarySliceObu.frameHeaderSummary = headerSummary;
    }

    const isKeyframe = primarySlice
      ? (["IDR", "CRA", "BLA"].includes(primarySlice.frameTypeName) || (frameId === 0 && primarySlice.frameTypeName === "I"))
      : false;

    frames.push({
      schemaVersion: SCHEMA_VERSION,
      frameId,
      decodeIndex: frameId,
      timestamp: String(frameId),
      pts: null,
      dts: String(frameId),
      duration: "1",
      sampleRange: byteRange(auStart, auLength),
      payloadRange: byteRange(auStart, auLength),
      declaredSize: auLength,
      complete,
      keyframe: isKeyframe,
      obuIds,
      headerSummary,
    });

    if (ctx.obuLimitReached) break;
  }

  resolveHevcReferencePictures(frames);

  const activeSps = ctx.lastSps;
  const activeVps = ctx.lastVps;
  const timebase = deriveTimebaseFromSpsOrVps(activeSps, activeVps);

  return finalizeReport({
    source: {
      name: normalizedSourceName,
      size: buffer.length,
      format: InputFormat.HEVC_ANNEXB,
      codec: "hevc",
    },
    container: {
      type: InputFormat.HEVC_ANNEXB,
      codec: "hevc",
      width: activeSps?.frameWidth ?? null,
      height: activeSps?.frameHeight ?? null,
      timebase,
    },
    frames,
    obus: ctx.obus,
    syntaxNodes: ctx.syntaxNodes,
    diagnostics: ctx.diagnostics,
  });
}

function readMatroskaVint(buffer, offset, { signed = false } = {}) {
  if (offset >= buffer.length) throw new RangeError("Matroska VINT is truncated");
  const first = buffer[offset];
  let length = 1;
  while (length <= 8 && (first & (0x80 >> (length - 1))) === 0) length += 1;
  if (length > 8 || offset + length > buffer.length) throw new RangeError("Matroska VINT is invalid or truncated");
  let value = first & (0xff >> length);
  for (let i = 1; i < length; i += 1) value = value * 256 + buffer[offset + i];
  if (!Number.isSafeInteger(value)) throw new RangeError("Matroska VINT exceeds safe integer precision");
  if (signed) value -= 2 ** (7 * length - 1) - 1;
  return { value, length };
}

function resolveMatroskaPackets(buffer, packets) {
  const groups = new Map();
  for (const packet of packets) {
    const key = String(packet.pos);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(packet);
  }
  const resolved = [];
  for (const group of groups.values()) {
    const blockStart = Number(group[0]?.pos);
    const firstSize = Number(group[0]?.size);
    if (!Number.isSafeInteger(blockStart) || blockStart < 0 || blockStart >= buffer.length
        || !Number.isSafeInteger(firstSize) || firstSize < 0) {
      resolved.push(...group);
      continue;
    }
    try {
      const track = readMatroskaVint(buffer, blockStart);
      const flagsOffset = blockStart + track.length + 2;
      if (flagsOffset >= buffer.length) {
        resolved.push(...group);
        continue;
      }
      const mode = (buffer[flagsOffset] & 0x06) >> 1;
      if (mode === 0 && group.length === 1) {
        const payloadStart = flagsOffset + 1;
        if (payloadStart + firstSize <= buffer.length) {
          resolved.push({ ...group[0], pos: String(payloadStart), size: String(firstSize) });
          continue;
        }
      }
      if (mode !== 0 && flagsOffset + 1 < buffer.length) {
        let cursor = flagsOffset + 1;
        const laceCount = buffer[cursor] + 1;
        cursor += 1;
        if (laceCount === group.length) {
          if (mode === 1) {
            for (let l = 0; l < laceCount - 1; l += 1) {
              let part;
              do {
                part = buffer[cursor++];
              } while (part === 255 && cursor < buffer.length);
            }
          } else if (mode === 3) {
            const firstLace = readMatroskaVint(buffer, cursor);
            cursor += firstLace.length;
            for (let l = 1; l < laceCount - 1; l += 1) {
              const diff = readMatroskaVint(buffer, cursor, { signed: true });
              cursor += diff.length;
            }
          }
          for (const pkt of group) {
            const sz = Number(pkt.size);
            resolved.push({ ...pkt, pos: String(cursor), size: String(sz) });
            cursor += sz;
          }
          continue;
        }
      }
    } catch {
      // Fall through to raw packet coordinates if already payload-aligned
    }
    resolved.push(...group);
  }
  return resolved;
}

function startsWithAnnexBStartCode(buffer, start, end) {
  if (start + 3 <= end && buffer[start] === 0x00 && buffer[start + 1] === 0x00 && buffer[start + 2] === 0x01) {
    return true;
  }
  if (start + 4 <= end && buffer[start] === 0x00 && buffer[start + 1] === 0x00 && buffer[start + 2] === 0x00 && buffer[start + 3] === 0x01) {
    return true;
  }
  return false;
}

/**
 * Analyzes container-framed H.265 / HEVC packets from MP4/MOV (`hvcC`),
 * Matroska/WebM (`CodecPrivate`), or Annex-B framed container packets.
 */
export function analyzeHevcContainerPackets(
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
    throw new TypeError("analyzeHevcContainerPackets expects a Buffer");
  }
  const normalizedSourceName = sourceName === "<memory>" ? sourceName : path.basename(sourceName);
  const ctx = createHevcParserContext({ maxObus, maxSyntaxNodes, maxFrames });
  const frames = [];

  const stream = probe?.streams?.[0] ?? null;
  if (!stream) {
    ctx.diagnostics.push(diagnostic(
      "HEVC_VIDEO_STREAM_MISSING",
      Severity.FATAL,
      "No video stream was found in container probe metadata",
    ));
  }

  // Extract out-of-band hvcC / CodecPrivate parameter sets with exact raw file byte ranges.
  let decoderConfig = null;
  const decoderConfigs = [];
  if (format === InputFormat.ISOBMFF) {
    const hvccBoxes = findIsoBmffBoxes(buffer, "hvcC");
    for (const box of hvccBoxes) {
      const parsedCfg = parseHevcDecoderConfig(buffer, box.payloadStart, box.payloadLength);
      if (parsedCfg) decoderConfigs.push(parsedCfg);
    }
    decoderConfig = decoderConfigs[0] ?? null;
  } else if (format === InputFormat.MATROSKA) {
    const candidates = findMatroskaCodecPrivate(buffer);
    for (const candidate of candidates) {
      const parsedCfg = parseHevcDecoderConfig(buffer, candidate.start, candidate.length);
      if (parsedCfg && parsedCfg.nalus.length > 0) {
        decoderConfig = parsedCfg;
        break;
      }
    }
  }

  if (decoderConfig) {
    if (decoderConfig.truncated) {
      ctx.diagnostics.push(diagnostic(
        "HEVC_DECODER_CONFIG_TRUNCATED",
        Severity.WARNING,
        "HEVC decoder configuration record (hvcC) is truncated",
        { range: decoderConfig.byteRange },
      ));
    }
    for (const cfgNalu of decoderConfig.nalus) {
      parseHevcNalu(buffer, cfgNalu, null, ctx);
      if (ctx.obuLimitReached) break;
    }
  }

  const lengthSize = decoderConfig?.lengthSize ?? 4;
  let nextDecoderConfigIndex = 1;
  let packets = (probe?.packets ?? []).filter(
    ({ stream_index: idx }) => idx === undefined || stream === null || idx === stream.index,
  );
  if (format === InputFormat.MATROSKA) {
    packets = resolveMatroskaPackets(buffer, packets);
  }

  for (const packet of packets) {
    if (frames.length >= maxFrames) {
      ctx.diagnostics.push(diagnostic(
        "FRAME_RECORD_LIMIT_REACHED",
        Severity.ERROR,
        "Frame indexing stopped because the configured frame-record budget was reached",
        { frameId: frames.length },
      ));
      break;
    }
    const frameId = frames.length;
    const hasNewExtradata = (packet.side_data_list ?? []).some((item) => item.side_data_type === "New Extradata");
    if (hasNewExtradata && nextDecoderConfigIndex < decoderConfigs.length) {
      const updatedConfig = decoderConfigs[nextDecoderConfigIndex++];
      for (const cfgNalu of updatedConfig.nalus) {
        parseHevcNalu(buffer, cfgNalu, frameId, ctx);
        if (ctx.obuLimitReached) break;
      }
    }
    const start = Number(packet.pos);
    const declaredSize = Number(packet.size);
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(declaredSize) || declaredSize < 0) {
      ctx.diagnostics.push(diagnostic(
        "HEVC_PACKET_RANGE_INVALID",
        Severity.ERROR,
        `Packet ${frameId} has invalid pos/size metadata`,
        { frameId },
      ));
      continue;
    }

    const clampedStart = Math.min(start, buffer.length);
    const available = Math.max(0, buffer.length - clampedStart);
    const actualSize = Math.min(declaredSize, available);
    const packetEnd = clampedStart + actualSize;
    const packetComplete = start <= buffer.length && actualSize === declaredSize;

    let sampleNalus = [];
    let scanTruncated = false;
    if (actualSize > 0) {
      if (!decoderConfig && startsWithAnnexBStartCode(buffer, clampedStart, packetEnd)) {
        sampleNalus = scanAnnexBNalus(buffer, { start: clampedStart, end: packetEnd, maxNalus: maxObus });
      } else {
        const scanned = scanLengthPrefixedNalus(buffer, {
          start: clampedStart,
          end: packetEnd,
          lengthSize,
          maxNalus: maxObus,
        });
        sampleNalus = scanned.nalus;
        scanTruncated = scanned.truncated;
        // Fallback to Annex-B if length-prefixed framing did not match and Annex-B start codes are present
        if (sampleNalus.length === 0 && startsWithAnnexBStartCode(buffer, clampedStart, packetEnd)) {
          sampleNalus = scanAnnexBNalus(buffer, { start: clampedStart, end: packetEnd, maxNalus: maxObus });
          scanTruncated = false;
        }
      }
    }

    const obuIds = [];
    const slices = [];
    let primarySlice = null;
    let primarySliceObu = null;
    let primarySps = null;
    let primaryPps = null;
    let complete = packetComplete && !scanTruncated;

    for (const nalu of sampleNalus) {
      const result = parseHevcNalu(buffer, nalu, frameId, ctx);
      if (!result) break;
      const { obu, parsed } = result;
      obuIds.push(obu.obuId);
      if (!obu.complete) complete = false;

      if (isCodedSliceNalu(obu.type.code) && parsed && (obu.header?.nuhLayerId ?? 0) === 0) {
        slices.push({
          sliceIndex: slices.length,
          sliceType: parsed.sliceTypeName ?? "UNKNOWN",
          sliceSegmentAddress: parsed.sliceSegmentAddress ?? 0,
          sliceQp: parsed.sliceQp ?? null,
          obuId: obu.obuId,
          byteSize: obu.byteRange.length,
        });
        if (!primarySlice) {
          primarySlice = parsed;
          primarySliceObu = obu;
          primarySps = parsed.sps ?? ctx.lastSps;
          primaryPps = parsed.pps ?? null;
        }
      }
    }

    const sps = primarySps ?? ctx.lastSps;
    const pps = primaryPps ?? (ctx.ppsMap.size > 0 ? [...ctx.ppsMap.values()].at(-1) : null);
    const headerSummary = buildFrameHeaderSummary(primarySlice, slices, sps, pps);
    if (primarySliceObu) {
      primarySliceObu.frameHeaderSummary = headerSummary;
    }

    const containerKeyframe = String(packet.flags ?? "").startsWith("K");
    const sliceKeyframe = primarySlice ? ["IDR", "CRA", "BLA"].includes(primarySlice.frameTypeName) : false;

    frames.push({
      schemaVersion: SCHEMA_VERSION,
      frameId,
      decodeIndex: frameId,
      timestamp: String(packet.pts ?? packet.dts ?? frameId),
      pts: packet.pts === undefined || packet.pts === null ? null : String(packet.pts),
      dts: packet.dts === undefined || packet.dts === null ? null : String(packet.dts),
      duration: packet.duration === undefined || packet.duration === null ? null : String(packet.duration),
      sampleRange: byteRange(clampedStart, actualSize),
      payloadRange: byteRange(clampedStart, actualSize),
      declaredSize,
      complete,
      keyframe: containerKeyframe || sliceKeyframe,
      obuIds,
      headerSummary,
    });

    if (!packetComplete) {
      ctx.diagnostics.push(diagnostic(
        "HEVC_PACKET_TRUNCATED",
        Severity.ERROR,
        `Packet ${frameId} declares ${declaredSize} bytes but only ${actualSize} are available`,
        { range: byteRange(clampedStart, actualSize), frameId },
      ));
    }

    if (ctx.obuLimitReached) break;
  }

  resolveHevcReferencePictures(frames);

  const activeSps = ctx.lastSps;
  const activeVps = ctx.lastVps;
  const width = activeSps?.frameWidth ?? stream?.width ?? null;
  const height = activeSps?.frameHeight ?? stream?.height ?? null;
  const timebase = stream?.time_base ?? deriveTimebaseFromSpsOrVps(activeSps, activeVps);

  return finalizeReport({
    source: {
      name: normalizedSourceName,
      size: buffer.length,
      format,
      codec: "hevc",
    },
    container: {
      type: format,
      codec: "hevc",
      width,
      height,
      timebase,
      streamIndex: stream?.index ?? 0,
      lengthSize,
      hasDecoderConfig: Boolean(decoderConfig),
    },
    frames,
    obus: ctx.obus,
    syntaxNodes: ctx.syntaxNodes,
    diagnostics: ctx.diagnostics,
  });
}
