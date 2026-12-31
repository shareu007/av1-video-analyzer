import path from "node:path";

import { BitReader } from "../bit-reader.js";
import {
  InputFormat,
  SCHEMA_VERSION,
  Severity,
  byteRange,
  diagnostic,
  finalizeReport,
} from "../model.js";
import { createSyntaxNodeBuilder } from "./bit-utils.js";

const IVF_SIGNATURE = "DKIF";
const IVF_VP9_FOURCC = "VP90";
const IVF_MIN_HEADER_LENGTH = 32;
const IVF_FRAME_HEADER_LENGTH = 12;

export const DEFAULT_MAX_OBUS = 250_000;
export const DEFAULT_MAX_SYNTAX_NODES = 500_000;
export const DEFAULT_MAX_FRAMES = 250_000;

const VP9_SYNC_CODE = Object.freeze([0x49, 0x83, 0x42]);
const VP9_MAX_TILE_WIDTH_B64 = 64;
const VP9_MIN_TILE_WIDTH_B64 = 4;

const VP9_COLOR_SPACE_NAMES = Object.freeze({
  0: "Unknown",
  1: "BT.601",
  2: "BT.709",
  3: "SMPTE170",
  4: "SMPTE240",
  5: "BT.2020",
  6: "Reserved",
  7: "sRGB",
});

const VP9_INTERP_FILTER_NAMES = Object.freeze({
  0: "EIGHTTAP",
  1: "EIGHTTAP_SMOOTH",
  2: "EIGHTTAP_SHARP",
  3: "BILINEAR",
  4: "SWITCHABLE",
});

// VP9 Spec v0.6 Section 6.2.7 literal_to_type table
const VP9_LITERAL_TO_INTERP = Object.freeze([1, 0, 2, 3]);

const VP9_REF_NAMES = Object.freeze(["LAST", "GOLDEN", "ALTREF"]);

// VP9 Spec v0.6 Section 6.2.10 segmentation feature syntax tables
const VP9_SEGMENT_FEATURE_BITS = Object.freeze([8, 6, 2, 0]);
const VP9_SEGMENT_FEATURE_SIGNED = Object.freeze([true, true, false, false]);
const VP9_SEGMENT_FEATURE_NAMES = Object.freeze(["alt_q", "alt_l", "ref_frame", "skip"]);

function validateAnalysisBudgets(maxObus, maxSyntaxNodes, maxFrames) {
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

function formatSubsampling(subsamplingX, subsamplingY) {
  if (subsamplingX === 1 && subsamplingY === 1) return "4:2:0";
  if (subsamplingX === 1 && subsamplingY === 0) return "4:2:2";
  if (subsamplingX === 0 && subsamplingY === 1) return "4:4:0";
  if (subsamplingX === 0 && subsamplingY === 0) return "4:4:4";
  return null;
}

/**
 * VP9 Spec v0.6 Section 6.2.11: calc_min_log2_tile_cols
 */
export function calcMinLog2TileCols(sb64Cols) {
  let minLog2 = 0;
  while ((VP9_MAX_TILE_WIDTH_B64 << minLog2) < sb64Cols) {
    minLog2 += 1;
  }
  return minLog2;
}

/**
 * VP9 Spec v0.6 Section 6.2.11: calc_max_log2_tile_cols
 */
export function calcMaxLog2TileCols(sb64Cols) {
  let maxLog2 = 1;
  while ((sb64Cols >> maxLog2) >= VP9_MIN_TILE_WIDTH_B64) {
    maxLog2 += 1;
  }
  return maxLog2 - 1;
}

/**
 * VP9 Spec v0.6 Section 8.3.1: get_tile_offset in 64x64 SB units.
 * Returns exact width/height in 64x64 SBs for each tile column/row.
 */
export function computeVp9TileSizesSb(sb64Count, log2Count) {
  if (!Number.isSafeInteger(sb64Count) || sb64Count < 1) return [];
  if (!Number.isSafeInteger(log2Count) || log2Count < 0) return [];
  const count = 1 << log2Count;
  const sizes = [];
  for (let i = 0; i < count; i += 1) {
    const startSb = (i * sb64Count) >> log2Count;
    const endSb = i === count - 1
      ? sb64Count
      : (((i + 1) * sb64Count) >> log2Count);
    sizes.push(Math.max(0, endSb - startSb));
  }
  return sizes;
}

/**
 * VP9 Annex B: Superframe detection and unpacking.
 *
 * Inspects `buffer[start .. start + length)` for a trailing superframe index.
 * If valid, returns exact byte ranges for every sub-frame (hidden alt-ref +
 * visible frames) and the trailing superframe index. If no valid superframe
 * marker pair exists, returns the full packet as a single sub-frame.
 */
export function parseVp9Superframe(buffer, start = 0, length = buffer.length - start) {
  if (!Buffer.isBuffer(buffer)) {
    throw new TypeError("parseVp9Superframe expects a Buffer");
  }
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length < 0) {
    throw new RangeError("parseVp9Superframe received invalid start or length");
  }
  const clampedStart = Math.min(start, buffer.length);
  const actualLength = Math.min(length, buffer.length - clampedStart);
  const end = clampedStart + actualLength;
  const diagnostics = [];

  if (actualLength === 0) {
    return {
      isSuperframe: false,
      valid: true,
      corrupt: false,
      marker: null,
      bytesPerFrameSize: null,
      framesInSuperframe: 0,
      indexSize: 0,
      indexRange: null,
      frameSizes: [],
      frames: [],
      paddingBytes: 0,
      diagnostics,
    };
  }

  const marker = buffer[end - 1];
  if ((marker & 0xe0) === 0xc0) {
    const bytesPerFrameSize = ((marker >> 3) & 0x03) + 1;
    const framesInSuperframe = (marker & 0x07) + 1;
    const indexSize = 2 + framesInSuperframe * bytesPerFrameSize;
    const indexStart = end - indexSize;

    if (actualLength >= indexSize && buffer[indexStart] === marker) {
      const frameSizes = [];
      let totalSubframeBytes = 0;
      let cursor = indexStart + 1;
      for (let i = 0; i < framesInSuperframe; i += 1) {
        let size = 0;
        for (let b = 0; b < bytesPerFrameSize; b += 1) {
          size += buffer[cursor + b] * (2 ** (8 * b));
        }
        cursor += bytesPerFrameSize;
        frameSizes.push(size);
        totalSubframeBytes += size;
      }

      const maxPayloadBytes = actualLength - indexSize;
      const indexRange = byteRange(indexStart, indexSize);

      if (totalSubframeBytes > maxPayloadBytes) {
        diagnostics.push(diagnostic(
          "VP9_SUPERFRAME_SIZE_OVERFLOW",
          Severity.ERROR,
          `VP9 superframe index declares ${totalSubframeBytes} payload bytes, exceeding ${maxPayloadBytes} available bytes`,
          { range: indexRange },
        ));
        const clippedFrames = [];
        let frameCursor = clampedStart;
        const payloadEnd = indexStart;
        for (let i = 0; i < framesInSuperframe; i += 1) {
          const declaredSize = frameSizes[i];
          const remaining = Math.max(0, payloadEnd - frameCursor);
          const clippedLength = Math.min(declaredSize, remaining);
          clippedFrames.push({
            index: i,
            start: frameCursor,
            length: clippedLength,
            declaredLength: declaredSize,
            truncated: clippedLength < declaredSize,
            byteRange: byteRange(frameCursor, clippedLength),
          });
          frameCursor += clippedLength;
        }
        return {
          isSuperframe: true,
          valid: false,
          corrupt: true,
          marker,
          bytesPerFrameSize,
          framesInSuperframe,
          indexSize,
          indexRange,
          frameSizes,
          frames: clippedFrames,
          paddingBytes: 0,
          diagnostics,
        };
      }

      const frames = [];
      let frameCursor = clampedStart;
      for (let i = 0; i < framesInSuperframe; i += 1) {
        const size = frameSizes[i];
        frames.push({
          index: i,
          start: frameCursor,
          length: size,
          declaredLength: size,
          truncated: false,
          byteRange: byteRange(frameCursor, size),
        });
        frameCursor += size;
      }

      return {
        isSuperframe: true,
        valid: true,
        corrupt: false,
        marker,
        bytesPerFrameSize,
        framesInSuperframe,
        indexSize,
        indexRange,
        frameSizes,
        frames,
        paddingBytes: maxPayloadBytes - totalSubframeBytes,
        diagnostics,
      };
    }
  }

  return {
    isSuperframe: false,
    valid: true,
    corrupt: false,
    marker: null,
    bytesPerFrameSize: null,
    framesInSuperframe: 1,
    indexSize: 0,
    indexRange: null,
    frameSizes: [actualLength],
    frames: [
      {
        index: 0,
        start: clampedStart,
        length: actualLength,
        declaredLength: actualLength,
        truncated: false,
        byteRange: byteRange(clampedStart, actualLength),
      },
    ],
    paddingBytes: 0,
    diagnostics,
  };
}

/**
 * Parses a VP9 uncompressed header per VP9 Bitstream & Decoding Process Spec v0.6
 * Section 6.2 and emits SyntaxNodes with accurate bit/byte ranges.
 */
export function parseVp9UncompressedHeader(
  buffer,
  unit,
  context = {},
  { nextSyntaxNodeId = 0, maxNodes = 50_000 } = {},
) {
  if (!Buffer.isBuffer(buffer)) {
    throw new TypeError("parseVp9UncompressedHeader expects a Buffer");
  }
  const range = unit?.payloadRange ?? unit?.byteRange ?? byteRange(0, buffer.length);
  const payloadStart = range.start;
  const payloadLength = range.length;
  const obuId = unit?.obuId ?? 0;
  const frameId = unit?.frameId ?? null;
  const referenceSlots = Array.isArray(context?.referenceSlots)
    ? context.referenceSlots
    : Array(8).fill(null);

  const diagnostics = [];
  const builder = createSyntaxNodeBuilder({
    nextSyntaxNodeId,
    obuId,
    frameId,
    payloadStart,
    maxNodes,
  });

  if (payloadLength <= 0 || payloadStart >= buffer.length) {
    diagnostics.push(diagnostic(
      "VP9_FRAME_EMPTY",
      Severity.ERROR,
      "VP9 frame payload is empty",
      { range: byteRange(Math.min(payloadStart, buffer.length), 0), frameId, obuId },
    ));
    return {
      nodes: builder.nodes,
      diagnostics,
      nextSyntaxNodeId: builder.nextSyntaxNodeId,
      parsedBitLength: 0,
      status: "error",
      summary: null,
    };
  }

  const clampedLength = Math.min(payloadLength, buffer.length - payloadStart);
  const reader = new BitReader(buffer, {
    startByte: payloadStart,
    lengthBytes: clampedLength,
  });

  const readU = (fieldPath, bits, description = null) => {
    const bitStart = reader.position;
    const value = reader.readBits(bits);
    builder.add(fieldPath, value, {
      bitStart,
      bitLength: bits,
      coding: `f(${bits})`,
      description,
    });
    return value;
  };

  // VP9 s(n): n-bit unsigned magnitude followed by 1-bit sign (n + 1 bits total)
  const readSigned = (fieldPath, magnitudeBits, description = null) => {
    const bitStart = reader.position;
    const magnitude = reader.readBits(magnitudeBits);
    const sign = reader.readBit();
    const value = sign ? -magnitude : magnitude;
    builder.add(fieldPath, value, {
      bitStart,
      bitLength: magnitudeBits + 1,
      coding: `su(${magnitudeBits + 1})`,
      description,
    });
    return value;
  };

  const addInferred = (fieldPath, value, description = null) => {
    builder.add(fieldPath, value, {
      bitStart: reader.position,
      bitLength: 0,
      coding: "inferred",
      description,
    });
    return value;
  };

  const readDeltaQ = (fieldPath) => {
    const coded = readU(`${fieldPath}_coded`, 1);
    if (coded) {
      return readSigned(fieldPath, 4);
    }
    return addInferred(fieldPath, 0, `${fieldPath}_coded == 0`);
  };

  const readProb = (fieldPath) => {
    const coded = readU(`${fieldPath}_coded`, 1);
    if (coded) {
      return readU(fieldPath, 8);
    }
    return 255;
  };

  const readSyncCode = () => {
    const b0 = readU("vp9_uncompressed_header.frame_sync_byte_0", 8);
    const b1 = readU("vp9_uncompressed_header.frame_sync_byte_1", 8);
    const b2 = readU("vp9_uncompressed_header.frame_sync_byte_2", 8);
    if (b0 !== VP9_SYNC_CODE[0] || b1 !== VP9_SYNC_CODE[1] || b2 !== VP9_SYNC_CODE[2]) {
      diagnostics.push(diagnostic(
        "VP9_INVALID_SYNC_CODE",
        Severity.ERROR,
        `Invalid VP9 frame sync code 0x${b0.toString(16).padStart(2, "0")} 0x${b1.toString(16).padStart(2, "0")} 0x${b2.toString(16).padStart(2, "0")} (expected 0x49 0x83 0x42)`,
        { range: byteRange(payloadStart + Math.max(0, Math.floor((reader.position - 24) / 8)), 3), frameId, obuId },
      ));
      return false;
    }
    return true;
  };

  let profile = null;
  let showExistingFrame = false;
  let frameToShowMapIdx = null;
  let frameType = null;
  let frameTypeName = "INTER_FRAME";
  let showFrame = false;
  let errorResilientMode = false;
  let intraOnly = false;
  let resetFrameContext = 0;

  let bitDepth = context?.lastColorConfig?.bitDepth ?? 8;
  let colorSpaceCode = context?.lastColorConfig?.colorSpaceCode ?? 0;
  let colorSpace = context?.lastColorConfig?.colorSpace ?? VP9_COLOR_SPACE_NAMES[0];
  let colorRangeCode = context?.lastColorConfig?.colorRangeCode ?? 0;
  let colorRange = context?.lastColorConfig?.colorRange ?? "Limited";
  let subsamplingX = context?.lastColorConfig?.subsamplingX ?? 1;
  let subsamplingY = context?.lastColorConfig?.subsamplingY ?? 1;
  let subsampling = formatSubsampling(subsamplingX, subsamplingY);

  let frameWidth = null;
  let frameHeight = null;
  let renderWidth = null;
  let renderHeight = null;

  let refreshFrameFlags = 0;
  const referenceSlotIndices = [];
  const referenceFrameIds = [];
  const refFrameSignBias = [];
  const refFrameBindings = [];

  let allowHighPrecisionMv = null;
  let interpolationFilter = null;
  let refreshFrameContext = null;
  let frameParallelDecodingMode = null;
  let frameContextIdx = null;

  let loopFilterLevel = null;
  let loopFilterSharpness = null;
  let loopFilterDeltaEnabled = false;
  let loopFilterRefDeltas = [...(context?.loopFilterRefDeltas ?? [1, 0, -1, -1])];
  let loopFilterModeDeltas = [...(context?.loopFilterModeDeltas ?? [0, 0])];

  let baseQIdx = null;
  let deltaQYDc = 0;
  let deltaQUvDc = 0;
  let deltaQUvAc = 0;
  let lossless = false;

  let segmentationEnabled = false;
  let segmentationUpdateMap = false;
  let segmentationTemporalUpdate = false;
  let segmentationUpdateData = false;
  let segmentationAbsOrDelta = null;

  let sb64Cols = null;
  let sb64Rows = null;
  let tileColsLog2 = null;
  let tileRowsLog2 = null;
  let tileCols = null;
  let tileRows = null;
  let tileWidthsSb = [];
  let tileHeightsSb = [];

  let compressedHeaderBytes = null;
  let uncompressedHeaderBytes = null;

  const readColorConfig = (prof) => {
    if (prof >= 2) {
      const tenOrTwelveBit = readU("vp9_uncompressed_header.color_config.ten_or_twelve_bit", 1);
      bitDepth = tenOrTwelveBit ? 12 : 10;
    } else {
      bitDepth = 8;
    }
    addInferred("vp9_uncompressed_header.color_config.bit_depth", bitDepth, `profile ${prof}`);

    colorSpaceCode = readU("vp9_uncompressed_header.color_config.color_space", 3);
    colorSpace = VP9_COLOR_SPACE_NAMES[colorSpaceCode] ?? "Unknown";
    addInferred("vp9_uncompressed_header.color_config.color_space_name", colorSpace);

    if (colorSpaceCode !== 7) {
      colorRangeCode = readU("vp9_uncompressed_header.color_config.color_range", 1);
      colorRange = colorRangeCode === 1 ? "Full" : "Limited";
      if (prof === 1 || prof === 3) {
        subsamplingX = readU("vp9_uncompressed_header.color_config.subsampling_x", 1);
        subsamplingY = readU("vp9_uncompressed_header.color_config.subsampling_y", 1);
        const reserved = readU("vp9_uncompressed_header.color_config.reserved_zero", 1);
        if (reserved !== 0) {
          diagnostics.push(diagnostic(
            "VP9_COLOR_CONFIG_RESERVED_NONZERO",
            Severity.WARNING,
            "VP9 color_config reserved_zero bit is non-zero",
            { range: byteRange(payloadStart + Math.floor((reader.position - 1) / 8), 1), frameId, obuId },
          ));
        }
      } else {
        subsamplingX = 1;
        subsamplingY = 1;
        addInferred("vp9_uncompressed_header.color_config.subsampling_x", 1, `profile ${prof}`);
        addInferred("vp9_uncompressed_header.color_config.subsampling_y", 1, `profile ${prof}`);
      }
    } else {
      colorRangeCode = 1;
      colorRange = "Full";
      addInferred("vp9_uncompressed_header.color_config.color_range", 1, "CS_RGB implies full range");
      if (prof === 1 || prof === 3) {
        subsamplingX = 0;
        subsamplingY = 0;
        addInferred("vp9_uncompressed_header.color_config.subsampling_x", 0, "CS_RGB");
        addInferred("vp9_uncompressed_header.color_config.subsampling_y", 0, "CS_RGB");
        const reserved = readU("vp9_uncompressed_header.color_config.reserved_zero", 1);
        if (reserved !== 0) {
          diagnostics.push(diagnostic(
            "VP9_COLOR_CONFIG_RESERVED_NONZERO",
            Severity.WARNING,
            "VP9 color_config reserved_zero bit is non-zero",
            { range: byteRange(payloadStart + Math.floor((reader.position - 1) / 8), 1), frameId, obuId },
          ));
        }
      } else {
        subsamplingX = 0;
        subsamplingY = 0;
        diagnostics.push(diagnostic(
          "VP9_RGB_INVALID_PROFILE",
          Severity.WARNING,
          `VP9 CS_RGB signaled with profile ${prof} (spec requires profile 1 or 3)`,
          { range: byteRange(payloadStart + Math.floor(reader.position / 8), 1), frameId, obuId },
        ));
      }
    }
    subsampling = formatSubsampling(subsamplingX, subsamplingY);
  };

  const readFrameSize = () => {
    const wMinus1 = readU("vp9_uncompressed_header.frame_size.frame_width_minus_1", 16);
    const hMinus1 = readU("vp9_uncompressed_header.frame_size.frame_height_minus_1", 16);
    frameWidth = wMinus1 + 1;
    frameHeight = hMinus1 + 1;
    addInferred("vp9_uncompressed_header.frame_size.frame_width", frameWidth);
    addInferred("vp9_uncompressed_header.frame_size.frame_height", frameHeight);
  };

  const readRenderSize = () => {
    const different = readU("vp9_uncompressed_header.render_size.render_and_frame_size_different", 1);
    if (different === 1) {
      const rwMinus1 = readU("vp9_uncompressed_header.render_size.render_width_minus_1", 16);
      const rhMinus1 = readU("vp9_uncompressed_header.render_size.render_height_minus_1", 16);
      renderWidth = rwMinus1 + 1;
      renderHeight = rhMinus1 + 1;
    } else {
      renderWidth = frameWidth;
      renderHeight = frameHeight;
    }
    addInferred("vp9_uncompressed_header.render_size.render_width", renderWidth);
    addInferred("vp9_uncompressed_header.render_size.render_height", renderHeight);
  };

  const buildSummary = () => ({
    frameType,
    frameTypeName,
    showFrame,
    showExistingFrame,
    frameToShowMapIdx,
    frameWidth,
    frameHeight,
    renderWidth,
    renderHeight,
    baseQIdx,
    codingUnitSize: 64,
    profile,
    bitDepth,
    colorSpace,
    colorSpaceCode,
    colorRange,
    colorRangeCode,
    subsampling,
    subsamplingX,
    subsamplingY,
    errorResilientMode,
    intraOnly,
    resetFrameContext,
    refreshFrameFlags,
    referenceSlotIndices,
    referenceFrameIds,
    refFrameSignBias,
    refFrameBindings,
    allowHighPrecisionMv,
    interpolationFilter,
    refreshFrameContext,
    frameParallelDecodingMode,
    frameContextIdx,
    uniformTiles: true,
    tileCols,
    tileRows,
    tileColsLog2,
    tileRowsLog2,
    tileWidthsSb,
    tileHeightsSb,
    sb64Cols,
    sb64Rows,
    loopFilterLevel,
    loopFilterSharpness,
    loopFilterDeltaEnabled,
    loopFilterRefDeltas,
    loopFilterModeDeltas,
    deltaQYDc,
    deltaQUvDc,
    deltaQUvAc,
    segmentationEnabled,
    segmentationUpdateMap,
    segmentationTemporalUpdate,
    segmentationUpdateData,
    segmentationAbsOrDelta,
    lossless,
    compressedHeaderBytes,
    uncompressedHeaderBytes,
  });

  try {
    const frameMarker = readU("vp9_uncompressed_header.frame_marker", 2);
    if (frameMarker !== 2) {
      diagnostics.push(diagnostic(
        "VP9_INVALID_FRAME_MARKER",
        Severity.ERROR,
        `Invalid VP9 frame_marker ${frameMarker} (expected 2)`,
        { range: byteRange(payloadStart, 1), frameId, obuId },
      ));
      return {
        nodes: builder.nodes,
        diagnostics,
        nextSyntaxNodeId: builder.nextSyntaxNodeId,
        parsedBitLength: reader.position,
        status: "error",
        summary: buildSummary(),
      };
    }

    const profileLowBit = readU("vp9_uncompressed_header.profile_low_bit", 1);
    const profileHighBit = readU("vp9_uncompressed_header.profile_high_bit", 1);
    profile = (profileHighBit << 1) | profileLowBit;
    addInferred("vp9_uncompressed_header.profile", profile);

    if (profile === 3) {
      const reservedZero = readU("vp9_uncompressed_header.reserved_zero", 1);
      if (reservedZero !== 0) {
        diagnostics.push(diagnostic(
          "VP9_PROFILE3_RESERVED_NONZERO",
          Severity.WARNING,
          "VP9 profile 3 reserved_zero bit is non-zero",
          { range: byteRange(payloadStart, 1), frameId, obuId },
        ));
      }
    }

    showExistingFrame = readU("vp9_uncompressed_header.show_existing_frame", 1) === 1;
    if (showExistingFrame) {
      frameToShowMapIdx = readU("vp9_uncompressed_header.frame_to_show_map_idx", 3);
      const referenced = referenceSlots[frameToShowMapIdx] ?? null;
      showFrame = true;
      frameType = referenced?.frameType ?? 1;
      frameTypeName = referenced?.frameTypeName ?? "INTER_FRAME";
      refreshFrameFlags = 0;
      referenceSlotIndices.push(frameToShowMapIdx);
      referenceFrameIds.push(referenced?.frameId ?? null);
      refFrameBindings.push({
        name: "SHOW_EXISTING",
        slot: frameToShowMapIdx,
        frameId: referenced?.frameId ?? null,
        signBias: 0,
      });
      frameWidth = referenced?.frameWidth ?? context?.fallbackWidth ?? null;
      frameHeight = referenced?.frameHeight ?? context?.fallbackHeight ?? null;
      renderWidth = referenced?.renderWidth ?? frameWidth;
      renderHeight = referenced?.renderHeight ?? frameHeight;
      baseQIdx = referenced?.baseQIdx ?? null;
      bitDepth = referenced?.bitDepth ?? bitDepth;
      colorSpace = referenced?.colorSpace ?? colorSpace;
      colorSpaceCode = referenced?.colorSpaceCode ?? colorSpaceCode;
      colorRange = referenced?.colorRange ?? colorRange;
      colorRangeCode = referenced?.colorRangeCode ?? colorRangeCode;
      subsampling = referenced?.subsampling ?? subsampling;
      subsamplingX = referenced?.subsamplingX ?? subsamplingX;
      subsamplingY = referenced?.subsamplingY ?? subsamplingY;
      tileCols = referenced?.tileCols ?? null;
      tileRows = referenced?.tileRows ?? null;
      tileColsLog2 = referenced?.tileColsLog2 ?? null;
      tileRowsLog2 = referenced?.tileRowsLog2 ?? null;
      tileWidthsSb = Array.isArray(referenced?.tileWidthsSb) ? [...referenced.tileWidthsSb] : [];
      tileHeightsSb = Array.isArray(referenced?.tileHeightsSb) ? [...referenced.tileHeightsSb] : [];
      sb64Cols = referenced?.sb64Cols ?? (frameWidth ? Math.ceil(frameWidth / 64) : null);
      sb64Rows = referenced?.sb64Rows ?? (frameHeight ? Math.ceil(frameHeight / 64) : null);
      loopFilterLevel = 0;
      loopFilterSharpness = referenced?.loopFilterSharpness ?? 0;
      lossless = Boolean(referenced?.lossless);
      compressedHeaderBytes = 0;
      uncompressedHeaderBytes = Math.ceil(reader.position / 8);

      return {
        nodes: builder.nodes,
        diagnostics,
        nextSyntaxNodeId: builder.nextSyntaxNodeId,
        parsedBitLength: reader.position,
        status: "complete",
        summary: buildSummary(),
      };
    }

    frameType = readU("vp9_uncompressed_header.frame_type", 1);
    showFrame = readU("vp9_uncompressed_header.show_frame", 1) === 1;
    errorResilientMode = readU("vp9_uncompressed_header.error_resilient_mode", 1) === 1;

    if (frameType === 0) {
      frameTypeName = "KEY_FRAME";
      addInferred("vp9_uncompressed_header.frame_type_name", frameTypeName);
      if (!readSyncCode()) {
        return {
          nodes: builder.nodes,
          diagnostics,
          nextSyntaxNodeId: builder.nextSyntaxNodeId,
          parsedBitLength: reader.position,
          status: "error",
          summary: buildSummary(),
        };
      }
      readColorConfig(profile);
      readFrameSize();
      readRenderSize();
      refreshFrameFlags = 0xff;
      addInferred("vp9_uncompressed_header.refresh_frame_flags", refreshFrameFlags, "KEY_FRAME refreshes all 8 DPB slots");
    } else {
      intraOnly = showFrame
        ? (addInferred("vp9_uncompressed_header.intra_only", 0, "show_frame == 1") === 1)
        : (readU("vp9_uncompressed_header.intra_only", 1) === 1);
      frameTypeName = intraOnly ? "INTRA_ONLY_FRAME" : "INTER_FRAME";
      addInferred("vp9_uncompressed_header.frame_type_name", frameTypeName);

      if (!errorResilientMode) {
        resetFrameContext = readU("vp9_uncompressed_header.reset_frame_context", 2);
      } else {
        resetFrameContext = addInferred("vp9_uncompressed_header.reset_frame_context", 0, "error_resilient_mode == 1");
      }

      if (intraOnly) {
        if (!readSyncCode()) {
          return {
            nodes: builder.nodes,
            diagnostics,
            nextSyntaxNodeId: builder.nextSyntaxNodeId,
            parsedBitLength: reader.position,
            status: "error",
            summary: buildSummary(),
          };
        }
        if (profile > 0) {
          readColorConfig(profile);
        } else {
          bitDepth = 8;
          colorSpaceCode = 1;
          colorSpace = VP9_COLOR_SPACE_NAMES[1];
          colorRangeCode = 0;
          colorRange = "Limited";
          subsamplingX = 1;
          subsamplingY = 1;
          subsampling = "4:2:0";
          addInferred("vp9_uncompressed_header.color_config.bit_depth", 8, "profile 0 intra_only");
          addInferred("vp9_uncompressed_header.color_config.color_space_name", colorSpace, "profile 0 intra_only");
        }
        refreshFrameFlags = readU("vp9_uncompressed_header.refresh_frame_flags", 8);
        readFrameSize();
        readRenderSize();
      } else {
        refreshFrameFlags = readU("vp9_uncompressed_header.refresh_frame_flags", 8);
        for (let i = 0; i < 3; i += 1) {
          const slotIdx = readU(`vp9_uncompressed_header.ref_frame_idx[${i}]`, 3, VP9_REF_NAMES[i]);
          const signBias = readU(`vp9_uncompressed_header.ref_frame_sign_bias[${i}]`, 1, VP9_REF_NAMES[i]);
          const refSlot = referenceSlots[slotIdx] ?? null;
          referenceSlotIndices.push(slotIdx);
          referenceFrameIds.push(refSlot?.frameId ?? null);
          refFrameSignBias.push(signBias);
          refFrameBindings.push({
            name: VP9_REF_NAMES[i],
            slot: slotIdx,
            frameId: refSlot?.frameId ?? null,
            signBias,
          });
        }

        // frame_size_with_refs() - Section 6.2.5
        let foundRef = false;
        for (let i = 0; i < 3; i += 1) {
          const found = readU(`vp9_uncompressed_header.frame_size_with_refs.found_ref[${i}]`, 1, VP9_REF_NAMES[i]);
          if (found === 1) {
            foundRef = true;
            const slotIdx = referenceSlotIndices[i];
            const refSlot = referenceSlots[slotIdx] ?? null;
            if (refSlot && refSlot.frameWidth && refSlot.frameHeight) {
              frameWidth = refSlot.frameWidth;
              frameHeight = refSlot.frameHeight;
            } else {
              frameWidth = context?.fallbackWidth ?? null;
              frameHeight = context?.fallbackHeight ?? null;
              diagnostics.push(diagnostic(
                "VP9_UNRESOLVED_REFERENCE_SLOT",
                Severity.WARNING,
                `Inter frame references empty DPB slot ${slotIdx} (${VP9_REF_NAMES[i]}) for frame_size_with_refs`,
                { range: byteRange(payloadStart + Math.floor(reader.position / 8), 1), frameId, obuId },
              ));
            }
            addInferred("vp9_uncompressed_header.frame_size.frame_width", frameWidth, `found_ref[${i}] == 1`);
            addInferred("vp9_uncompressed_header.frame_size.frame_height", frameHeight, `found_ref[${i}] == 1`);
            break;
          }
        }
        if (!foundRef) {
          readFrameSize();
        }
        // Per VP9 Spec v0.6 Section 6.2.5, render_size() is ALWAYS coded after frame_size_with_refs()
        readRenderSize();

        allowHighPrecisionMv = readU("vp9_uncompressed_header.allow_high_precision_mv", 1) === 1;
        const isFilterSwitchable = readU("vp9_uncompressed_header.interpolation_filter.is_filter_switchable", 1);
        if (isFilterSwitchable === 1) {
          interpolationFilter = VP9_INTERP_FILTER_NAMES[4];
        } else {
          const rawFilter = readU("vp9_uncompressed_header.interpolation_filter.raw_interpolation_filter", 2);
          interpolationFilter = VP9_INTERP_FILTER_NAMES[VP9_LITERAL_TO_INTERP[rawFilter]] ?? "EIGHTTAP";
        }
        addInferred("vp9_uncompressed_header.interpolation_filter.type", interpolationFilter);
      }
    }

    // Common tail
    if (!errorResilientMode) {
      refreshFrameContext = readU("vp9_uncompressed_header.refresh_frame_context", 1) === 1;
      frameParallelDecodingMode = readU("vp9_uncompressed_header.frame_parallel_decoding_mode", 1) === 1;
    } else {
      refreshFrameContext = addInferred("vp9_uncompressed_header.refresh_frame_context", 0, "error_resilient_mode == 1") === 1;
      frameParallelDecodingMode = addInferred("vp9_uncompressed_header.frame_parallel_decoding_mode", 1, "error_resilient_mode == 1") === 1;
    }
    frameContextIdx = readU("vp9_uncompressed_header.frame_context_idx", 2);

    // Loop filter params (Section 6.2.8)
    loopFilterLevel = readU("vp9_loop_filter.loop_filter_level", 6);
    loopFilterSharpness = readU("vp9_loop_filter.loop_filter_sharpness", 3);
    loopFilterDeltaEnabled = readU("vp9_loop_filter.loop_filter_delta_enabled", 1) === 1;
    if (frameTypeName === "KEY_FRAME") {
      loopFilterRefDeltas = [1, 0, -1, -1];
      loopFilterModeDeltas = [0, 0];
    }
    if (loopFilterDeltaEnabled) {
      const deltaUpdate = readU("vp9_loop_filter.loop_filter_delta_update", 1);
      if (deltaUpdate === 1) {
        for (let i = 0; i < 4; i += 1) {
          const updateRef = readU(`vp9_loop_filter.update_ref_delta[${i}]`, 1);
          if (updateRef === 1) {
            loopFilterRefDeltas[i] = readSigned(`vp9_loop_filter.loop_filter_ref_deltas[${i}]`, 6);
          }
        }
        for (let i = 0; i < 2; i += 1) {
          const updateMode = readU(`vp9_loop_filter.update_mode_delta[${i}]`, 1);
          if (updateMode === 1) {
            loopFilterModeDeltas[i] = readSigned(`vp9_loop_filter.loop_filter_mode_deltas[${i}]`, 6);
          }
        }
      }
    }

    // Quantization params (Section 6.2.9)
    baseQIdx = readU("vp9_quantization.base_q_idx", 8);
    deltaQYDc = readDeltaQ("vp9_quantization.delta_q_y_dc");
    deltaQUvDc = readDeltaQ("vp9_quantization.delta_q_uv_dc");
    deltaQUvAc = readDeltaQ("vp9_quantization.delta_q_uv_ac");
    lossless = baseQIdx === 0 && deltaQYDc === 0 && deltaQUvDc === 0 && deltaQUvAc === 0;
    addInferred("vp9_quantization.lossless", lossless ? 1 : 0);

    // Segmentation params (Section 6.2.10)
    segmentationEnabled = readU("vp9_segmentation.segmentation_enabled", 1) === 1;
    if (segmentationEnabled) {
      segmentationUpdateMap = readU("vp9_segmentation.segmentation_update_map", 1) === 1;
      if (segmentationUpdateMap) {
        for (let i = 0; i < 7; i += 1) {
          readProb(`vp9_segmentation.segmentation_tree_probs[${i}]`);
        }
        segmentationTemporalUpdate = readU("vp9_segmentation.segmentation_temporal_update", 1) === 1;
        if (segmentationTemporalUpdate) {
          for (let i = 0; i < 3; i += 1) {
            readProb(`vp9_segmentation.segmentation_pred_prob[${i}]`);
          }
        }
      }
      segmentationUpdateData = readU("vp9_segmentation.segmentation_update_data", 1) === 1;
      if (segmentationUpdateData) {
        const absOrDelta = readU("vp9_segmentation.segmentation_abs_or_delta_update", 1);
        segmentationAbsOrDelta = absOrDelta === 1 ? "Absolute" : "Delta";
        for (let seg = 0; seg < 8; seg += 1) {
          for (let feat = 0; feat < 4; feat += 1) {
            const featureEnabled = readU(
              `vp9_segmentation.segments[${seg}].${VP9_SEGMENT_FEATURE_NAMES[feat]}_enabled`,
              1,
            );
            if (featureEnabled === 1) {
              const bitsToRead = VP9_SEGMENT_FEATURE_BITS[feat];
              if (bitsToRead > 0) {
                if (VP9_SEGMENT_FEATURE_SIGNED[feat]) {
                  readSigned(
                    `vp9_segmentation.segments[${seg}].${VP9_SEGMENT_FEATURE_NAMES[feat]}`,
                    bitsToRead,
                  );
                } else {
                  readU(
                    `vp9_segmentation.segments[${seg}].${VP9_SEGMENT_FEATURE_NAMES[feat]}`,
                    bitsToRead,
                  );
                }
              }
            }
          }
        }
      }
    }

    // Tile info (Section 6.2.11)
    if (!frameWidth || !frameHeight) {
      diagnostics.push(diagnostic(
        "VP9_TILE_INFO_DIMENSIONS_UNKNOWN",
        Severity.ERROR,
        "Cannot parse VP9 tile_info because frame dimensions could not be resolved",
        { range: byteRange(payloadStart + Math.floor(reader.position / 8), 1), frameId, obuId },
      ));
      return {
        nodes: builder.nodes,
        diagnostics,
        nextSyntaxNodeId: builder.nextSyntaxNodeId,
        parsedBitLength: reader.position,
        status: "error",
        summary: buildSummary(),
      };
    }

    sb64Cols = Math.ceil(frameWidth / 64);
    sb64Rows = Math.ceil(frameHeight / 64);
    const minLog2TileCols = calcMinLog2TileCols(sb64Cols);
    const maxLog2TileCols = calcMaxLog2TileCols(sb64Cols);
    addInferred("vp9_tile_info.sb64_cols", sb64Cols);
    addInferred("vp9_tile_info.sb64_rows", sb64Rows);
    addInferred("vp9_tile_info.min_log2_tile_cols", minLog2TileCols);
    addInferred("vp9_tile_info.max_log2_tile_cols", maxLog2TileCols);

    tileColsLog2 = minLog2TileCols;
    while (tileColsLog2 < maxLog2TileCols) {
      const inc = readU(`vp9_tile_info.increment_tile_cols_log2[${tileColsLog2}]`, 1);
      if (inc === 1) {
        tileColsLog2 += 1;
      } else {
        break;
      }
    }
    addInferred("vp9_tile_info.tile_cols_log2", tileColsLog2);

    tileRowsLog2 = readU("vp9_tile_info.tile_rows_log2_bit0", 1);
    if (tileRowsLog2 === 1) {
      const incRow = readU("vp9_tile_info.increment_tile_rows_log2", 1);
      tileRowsLog2 += incRow;
    }
    addInferred("vp9_tile_info.tile_rows_log2", tileRowsLog2);

    tileCols = 1 << tileColsLog2;
    tileRows = 1 << tileRowsLog2;
    tileWidthsSb = computeVp9TileSizesSb(sb64Cols, tileColsLog2);
    tileHeightsSb = computeVp9TileSizesSb(sb64Rows, tileRowsLog2);
    addInferred("vp9_tile_info.tile_cols", tileCols);
    addInferred("vp9_tile_info.tile_rows", tileRows);
    addInferred("vp9_tile_info.tile_widths_sb", tileWidthsSb);
    addInferred("vp9_tile_info.tile_heights_sb", tileHeightsSb);

    // Compressed header size (16 bits)
    compressedHeaderBytes = readU("vp9_uncompressed_header.header_size_in_bytes", 16);

    // Byte alignment trailing bits (Section 6.2)
    const padBits = (8 - (reader.position % 8)) % 8;
    if (padBits > 0 && reader.remaining >= padBits) {
      reader.skipBits(padBits);
    }
    uncompressedHeaderBytes = Math.ceil(reader.position / 8);

    if (uncompressedHeaderBytes + compressedHeaderBytes > clampedLength) {
      diagnostics.push(diagnostic(
        "VP9_COMPRESSED_HEADER_TRUNCATED",
        Severity.ERROR,
        `VP9 compressed header declares ${compressedHeaderBytes} bytes after ${uncompressedHeaderBytes}-byte uncompressed header, exceeding ${clampedLength}-byte frame payload`,
        { range: byteRange(payloadStart, clampedLength), frameId, obuId },
      ));
      return {
        nodes: builder.nodes,
        diagnostics,
        nextSyntaxNodeId: builder.nextSyntaxNodeId,
        parsedBitLength: reader.position,
        status: "error",
        summary: buildSummary(),
      };
    }

    return {
      nodes: builder.nodes,
      diagnostics,
      nextSyntaxNodeId: builder.nextSyntaxNodeId,
      parsedBitLength: reader.position,
      status: "complete",
      summary: buildSummary(),
    };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    diagnostics.push(diagnostic(
      "VP9_HEADER_TRUNCATED",
      Severity.ERROR,
      `VP9 uncompressed header is truncated: ${error.message}`,
      { range: byteRange(payloadStart, clampedLength), frameId, obuId },
    ));
    return {
      nodes: builder.nodes,
      diagnostics,
      nextSyntaxNodeId: builder.nextSyntaxNodeId,
      parsedBitLength: reader.position,
      status: "error",
      summary: buildSummary(),
    };
  }
}

function updateVp9ReferenceSlots(referenceSlots, summary, { frameId, obuId }) {
  if (!summary || summary.showExistingFrame) return;
  const flags = summary.refreshFrameFlags;
  if (!Number.isInteger(flags) || flags === 0) return;
  const entry = {
    frameId,
    obuId,
    frameType: summary.frameType,
    frameTypeName: summary.frameTypeName,
    frameWidth: summary.frameWidth,
    frameHeight: summary.frameHeight,
    renderWidth: summary.renderWidth,
    renderHeight: summary.renderHeight,
    baseQIdx: summary.baseQIdx,
    profile: summary.profile,
    bitDepth: summary.bitDepth,
    colorSpace: summary.colorSpace,
    colorSpaceCode: summary.colorSpaceCode,
    colorRange: summary.colorRange,
    colorRangeCode: summary.colorRangeCode,
    subsampling: summary.subsampling,
    subsamplingX: summary.subsamplingX,
    subsamplingY: summary.subsamplingY,
    tileCols: summary.tileCols,
    tileRows: summary.tileRows,
    tileColsLog2: summary.tileColsLog2,
    tileRowsLog2: summary.tileRowsLog2,
    tileWidthsSb: Array.isArray(summary.tileWidthsSb) ? [...summary.tileWidthsSb] : [],
    tileHeightsSb: Array.isArray(summary.tileHeightsSb) ? [...summary.tileHeightsSb] : [],
    sb64Cols: summary.sb64Cols,
    sb64Rows: summary.sb64Rows,
    loopFilterSharpness: summary.loopFilterSharpness,
    lossless: summary.lossless,
  };
  for (let slot = 0; slot < 8; slot += 1) {
    if ((flags & (1 << slot)) !== 0) {
      referenceSlots[slot] = entry;
    }
  }
}

function createVp9UnitRecord({
  obuId,
  frameId,
  byteStart,
  byteLength,
  complete,
  superframeInfo,
}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    obuId,
    frameId,
    codec: "vp9",
    type: { code: 6, name: "vp9_frame" },
    header: {
      forbiddenBit: 0,
      extensionFlag: 0,
      hasSizeField: 0,
      reservedBit: 0,
      temporalId: null,
      spatialId: null,
    },
    byteRange: byteRange(byteStart, byteLength),
    headerRange: byteRange(byteStart, Math.min(byteLength, 1)),
    sizeFieldRange: null,
    payloadRange: byteRange(byteStart, byteLength),
    declaredPayloadSize: byteLength,
    complete,
    syntaxNodeIds: [],
    syntaxStatus: complete ? "pending" : "error",
    ...(superframeInfo ? { superframe: superframeInfo } : {}),
  };
}

function processVp9Packet({
  buffer,
  packetStart,
  packetLength,
  packetComplete,
  frame,
  state,
  maxObus,
  maxSyntaxNodes,
  obus,
  syntaxNodes,
  diagnostics,
}) {
  const sf = parseVp9Superframe(buffer, packetStart, packetLength);
  for (const diag of sf.diagnostics) {
    diagnostics.push({
      ...diag,
      frameId: frame.frameId,
    });
  }

  if (sf.isSuperframe) {
    frame.superframe = {
      isSuperframe: true,
      valid: sf.valid,
      corrupt: sf.corrupt,
      marker: sf.marker,
      bytesPerFrameSize: sf.bytesPerFrameSize,
      framesInSuperframe: sf.framesInSuperframe,
      indexSize: sf.indexSize,
      indexRange: sf.indexRange,
      frameSizes: sf.frameSizes,
      paddingBytes: sf.paddingBytes,
    };
    if (!sf.valid) frame.complete = false;
  }

  let displayedSummary = null;
  let lastSummary = null;
  let anyKeyframe = false;

  for (let subIdx = 0; subIdx < sf.frames.length; subIdx += 1) {
    if (obus.length >= maxObus) {
      diagnostics.push(diagnostic(
        "OBU_RECORD_LIMIT_REACHED",
        Severity.ERROR,
        "VP9 unit indexing stopped because the configured OBU/unit budget was reached",
        { range: byteRange(sf.frames[subIdx].start, 0), frameId: frame.frameId },
      ));
      state.obuLimitReached = true;
      break;
    }

    const sub = sf.frames[subIdx];
    const obuId = state.nextObuId;
    state.nextObuId += 1;

    const unitSuperframe = sf.isSuperframe
      ? {
          isSuperframe: true,
          valid: sf.valid,
          subframeIndex: subIdx,
          framesInSuperframe: sf.framesInSuperframe,
          bytesPerFrameSize: sf.bytesPerFrameSize,
          marker: sf.marker,
          indexRange: sf.indexRange,
          frameSizes: sf.frameSizes,
        }
      : null;

    const unit = createVp9UnitRecord({
      obuId,
      frameId: frame.frameId,
      byteStart: sub.start,
      byteLength: sub.length,
      complete: packetComplete && !sub.truncated,
      superframeInfo: unitSuperframe,
    });

    frame.obuIds.push(obuId);
    obus.push(unit);

    if (syntaxNodes.length >= maxSyntaxNodes) {
      diagnostics.push(diagnostic(
        "SYNTAX_NODE_LIMIT_REACHED",
        Severity.ERROR,
        "VP9 syntax parsing stopped because the configured syntax-node budget was reached",
        { range: byteRange(sub.start, 0), frameId: frame.frameId, obuId },
      ));
      unit.syntaxStatus = "truncated";
      continue;
    }

    const remainingNodeBudget = Math.max(1, maxSyntaxNodes - syntaxNodes.length);
    const parsed = parseVp9UncompressedHeader(buffer, unit, state.context, {
      nextSyntaxNodeId: state.nextSyntaxNodeId,
      maxNodes: remainingNodeBudget,
    });

    state.nextSyntaxNodeId = parsed.nextSyntaxNodeId;
    unit.syntaxNodeIds.push(...parsed.nodes.map(({ nodeId }) => nodeId));
    unit.syntaxStatus = parsed.status;
    unit.parsedPayloadBitLength = parsed.parsedBitLength;
    if (parsed.summary) {
      const headerBytes = parsed.summary.uncompressedHeaderBytes ?? Math.ceil(parsed.parsedBitLength / 8);
      unit.headerRange = byteRange(sub.start, Math.min(sub.length, Math.max(1, headerBytes)));
      if (parsed.summary.showExistingFrame) {
        unit.type = { code: 6, name: "vp9_show_existing_frame" };
      } else if (!parsed.summary.showFrame) {
        unit.type = { code: 6, name: "vp9_altref_frame" };
      }
      unit.frameHeaderSummary = parsed.summary;
      lastSummary = parsed.summary;
      if (parsed.summary.showFrame || parsed.summary.showExistingFrame) {
        displayedSummary = parsed.summary;
      }
      if (parsed.summary.frameTypeName === "KEY_FRAME") {
        anyKeyframe = true;
      }
      if (parsed.status === "complete") {
        state.context.loopFilterRefDeltas = [...parsed.summary.loopFilterRefDeltas];
        state.context.loopFilterModeDeltas = [...parsed.summary.loopFilterModeDeltas];
        if (parsed.summary.frameTypeName === "KEY_FRAME" || parsed.summary.frameTypeName === "INTRA_ONLY_FRAME") {
          state.context.lastColorConfig = {
            bitDepth: parsed.summary.bitDepth,
            colorSpace: parsed.summary.colorSpace,
            colorSpaceCode: parsed.summary.colorSpaceCode,
            colorRange: parsed.summary.colorRange,
            colorRangeCode: parsed.summary.colorRangeCode,
            subsamplingX: parsed.summary.subsamplingX,
            subsamplingY: parsed.summary.subsamplingY,
          };
        }
        updateVp9ReferenceSlots(state.context.referenceSlots, parsed.summary, {
          frameId: frame.frameId,
          obuId,
        });
      }
    }

    syntaxNodes.push(...parsed.nodes);
    diagnostics.push(...parsed.diagnostics);
  }

  const chosenSummary = displayedSummary ?? lastSummary;
  if (chosenSummary) {
    frame.headerSummary = chosenSummary;
  }
  frame.keyframe = anyKeyframe;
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
  for (let index = 1; index < length; index += 1) {
    value = value * 256 + buffer[offset + index];
  }
  if (!Number.isSafeInteger(value)) {
    throw new RangeError("Matroska VINT exceeds safe integer precision");
  }
  if (signed) value -= 2 ** (7 * length - 1) - 1;
  return { value, length };
}

function matroskaLaceLayout(buffer, packets) {
  const blockStart = Number(packets[0]?.pos);
  if (!Number.isSafeInteger(blockStart) || blockStart < 0 || blockStart >= buffer.length) {
    throw new RangeError("Matroska Block position is invalid");
  }
  const track = readMatroskaVint(buffer, blockStart);
  const flagsOffset = blockStart + track.length + 2;
  if (flagsOffset >= buffer.length) throw new RangeError("Matroska Block header is truncated");
  const mode = (buffer[flagsOffset] & 0x06) >> 1;
  if (mode === 0) {
    if (packets.length !== 1) {
      throw new RangeError("non-laced Matroska Block maps to multiple packets");
    }
    return [{ start: flagsOffset + 1, length: Number(packets[0].size), lacing: "none" }];
  }
  let cursor = flagsOffset + 1;
  if (cursor >= buffer.length) throw new RangeError("Matroska lace count is truncated");
  const laceCount = buffer[cursor] + 1;
  cursor += 1;
  if (packets.length !== laceCount) {
    throw new RangeError(
      `Matroska Block declares ${laceCount} laces but ffprobe exposed ${packets.length} packets`,
    );
  }
  const packetSizes = packets.map(({ size }, index) => {
    const value = Number(size);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`Matroska lace packet ${index} has invalid size`);
    }
    return value;
  });
  const encodedSizes = [];
  let lacing;
  if (mode === 1) {
    lacing = "xiph";
    for (let lace = 0; lace < laceCount - 1; lace += 1) {
      let size = 0;
      let part;
      do {
        if (cursor >= buffer.length) throw new RangeError("Xiph lace size is truncated");
        part = buffer[cursor];
        cursor += 1;
        size += part;
      } while (part === 255);
      encodedSizes.push(size);
    }
  } else if (mode === 2) {
    lacing = "fixed";
    if (packetSizes.some((size) => size !== packetSizes[0])) {
      throw new RangeError("fixed-size Matroska laces have unequal ffprobe packet sizes");
    }
  } else {
    lacing = "ebml";
    const firstSize = readMatroskaVint(buffer, cursor);
    cursor += firstSize.length;
    encodedSizes.push(firstSize.value);
    for (let lace = 1; lace < laceCount - 1; lace += 1) {
      const difference = readMatroskaVint(buffer, cursor, { signed: true });
      cursor += difference.length;
      encodedSizes.push(encodedSizes.at(-1) + difference.value);
    }
  }
  if (encodedSizes.some((size, index) => size !== packetSizes[index])) {
    throw new RangeError(`${lacing} Matroska lace sizes disagree with ffprobe packet sizes`);
  }
  const ranges = [];
  for (const length of packetSizes) {
    if (cursor + length > buffer.length) throw new RangeError("Matroska lace payload is truncated");
    ranges.push({ start: cursor, length, laced: true, lacing });
    cursor += length;
  }
  return ranges;
}

/**
 * Analyzes a VP9 IVF (`VP90`) buffer into a standardized OpenVideoAnalyzer report.
 */
export function analyzeVp9Ivf(
  buffer,
  {
    sourceName = "<memory>",
    maxObus = DEFAULT_MAX_OBUS,
    maxSyntaxNodes = DEFAULT_MAX_SYNTAX_NODES,
    maxFrames = DEFAULT_MAX_FRAMES,
  } = {},
) {
  if (!Buffer.isBuffer(buffer)) {
    throw new TypeError("analyzeVp9Ivf expects a Buffer");
  }
  validateAnalysisBudgets(maxObus, maxSyntaxNodes, maxFrames);
  const normalizedSourceName = sourceName === "<memory>" ? sourceName : path.basename(sourceName);
  const source = {
    name: normalizedSourceName,
    size: buffer.length,
    format: InputFormat.IVF,
    codec: "vp9",
  };

  if (buffer.length < IVF_MIN_HEADER_LENGTH) {
    return finalizeReport({
      source,
      container: null,
      frames: [],
      obus: [],
      syntaxNodes: [],
      diagnostics: [
        diagnostic(
          "IVF_HEADER_TRUNCATED",
          Severity.FATAL,
          `IVF header requires ${IVF_MIN_HEADER_LENGTH} bytes`,
          { range: byteRange(0, buffer.length) },
        ),
      ],
    });
  }

  const diagnostics = [];
  const frames = [];
  const obus = [];
  const syntaxNodes = [];

  const signature = buffer.toString("ascii", 0, 4);
  if (signature !== IVF_SIGNATURE) {
    diagnostics.push(diagnostic(
      "IVF_SIGNATURE_INVALID",
      Severity.FATAL,
      `IVF signature is ${JSON.stringify(signature)}, expected ${IVF_SIGNATURE}`,
      { range: byteRange(0, 4) },
    ));
    return finalizeReport({ source, container: null, frames, obus, syntaxNodes, diagnostics });
  }

  const version = buffer.readUInt16LE(4);
  const headerLength = buffer.readUInt16LE(6);
  const fourcc = buffer.toString("ascii", 8, 12);
  const width = buffer.readUInt16LE(12);
  const height = buffer.readUInt16LE(14);
  const timebaseRate = buffer.readUInt32LE(16);
  const timebaseScale = buffer.readUInt32LE(20);
  const declaredFrameCount = buffer.readUInt32LE(24);

  if (version !== 0) {
    diagnostics.push(diagnostic(
      "IVF_VERSION_UNSUPPORTED",
      Severity.WARNING,
      `IVF version ${version} is not the expected version 0`,
      { range: byteRange(4, 2) },
    ));
  }
  if (headerLength < IVF_MIN_HEADER_LENGTH) {
    diagnostics.push(diagnostic(
      "IVF_HEADER_LENGTH_INVALID",
      Severity.FATAL,
      `IVF header length ${headerLength} is smaller than 32`,
      { range: byteRange(6, 2) },
    ));
    return finalizeReport({ source, container: null, frames, obus, syntaxNodes, diagnostics });
  }
  if (headerLength > buffer.length) {
    diagnostics.push(diagnostic(
      "IVF_HEADER_TRUNCATED",
      Severity.FATAL,
      `IVF declares a ${headerLength}-byte header but the file has ${buffer.length} bytes`,
      { range: byteRange(0, buffer.length) },
    ));
    return finalizeReport({ source, container: null, frames, obus, syntaxNodes, diagnostics });
  }
  if (fourcc !== IVF_VP9_FOURCC) {
    diagnostics.push(diagnostic(
      "IVF_CODEC_NOT_VP9",
      Severity.ERROR,
      `IVF codec is ${JSON.stringify(fourcc)}, expected ${IVF_VP9_FOURCC}`,
      { range: byteRange(8, 4) },
    ));
  }
  if (width === 0 || height === 0) {
    diagnostics.push(diagnostic(
      "IVF_DIMENSIONS_ZERO",
      Severity.WARNING,
      `IVF dimensions are ${width}x${height}`,
      { range: byteRange(12, 4) },
    ));
  }
  if (timebaseRate === 0 || timebaseScale === 0) {
    diagnostics.push(diagnostic(
      "IVF_TIMEBASE_INVALID",
      Severity.WARNING,
      `IVF timebase rate/scale is ${timebaseRate}/${timebaseScale}`,
      { range: byteRange(16, 8) },
    ));
  }

  const container = {
    type: InputFormat.IVF,
    version,
    headerLength,
    codec: "vp9",
    fourcc,
    width,
    height,
    timebase: {
      rate: timebaseRate,
      scale: timebaseScale,
    },
    declaredFrameCount,
  };

  const state = {
    nextObuId: 0,
    nextSyntaxNodeId: 0,
    obuLimitReached: false,
    context: {
      referenceSlots: Array(8).fill(null),
      lastColorConfig: null,
      fallbackWidth: width > 0 ? width : null,
      fallbackHeight: height > 0 ? height : null,
    },
  };

  let cursor = headerLength;
  while (cursor < buffer.length) {
    if (frames.length >= maxFrames) {
      diagnostics.push(diagnostic(
        "FRAME_RECORD_LIMIT_REACHED",
        Severity.ERROR,
        "Frame indexing stopped because the configured frame-record budget was reached",
        { range: byteRange(cursor, 0), frameId: frames.length },
      ));
      break;
    }

    const frameId = frames.length;
    const remaining = buffer.length - cursor;
    if (remaining < IVF_FRAME_HEADER_LENGTH) {
      diagnostics.push(diagnostic(
        "IVF_FRAME_HEADER_TRUNCATED",
        Severity.ERROR,
        `Only ${remaining} bytes remain for an IVF frame header`,
        { range: byteRange(cursor, remaining), frameId },
      ));
      break;
    }

    const frameStart = cursor;
    const declaredSize = buffer.readUInt32LE(cursor);
    const timestamp = buffer.readBigUInt64LE(cursor + 4).toString(10);
    const payloadStart = cursor + IVF_FRAME_HEADER_LENGTH;
    const available = buffer.length - payloadStart;
    const actualSize = Math.min(declaredSize, available);
    const complete = declaredSize <= available;

    const frame = {
      schemaVersion: SCHEMA_VERSION,
      frameId,
      decodeIndex: frameId,
      timestamp,
      pts: timestamp,
      dts: timestamp,
      duration: null,
      sampleRange: byteRange(frameStart, IVF_FRAME_HEADER_LENGTH + actualSize),
      payloadRange: byteRange(payloadStart, actualSize),
      declaredSize,
      complete,
      obuIds: [],
    };
    frames.push(frame);

    processVp9Packet({
      buffer,
      packetStart: payloadStart,
      packetLength: actualSize,
      packetComplete: complete,
      frame,
      state,
      maxObus,
      maxSyntaxNodes,
      obus,
      syntaxNodes,
      diagnostics,
    });

    if (state.obuLimitReached) break;

    cursor = payloadStart + actualSize;
    if (!complete) {
      diagnostics.push(diagnostic(
        "IVF_FRAME_PAYLOAD_TRUNCATED",
        Severity.ERROR,
        `Frame declares ${declaredSize} bytes but only ${available} remain`,
        { range: byteRange(payloadStart, available), frameId },
      ));
      break;
    }
  }

  if (declaredFrameCount !== 0 && declaredFrameCount !== frames.length) {
    diagnostics.push(diagnostic(
      "IVF_FRAME_COUNT_MISMATCH",
      Severity.WARNING,
      `IVF declares ${declaredFrameCount} frames but ${frames.length} were indexed`,
      { range: byteRange(24, 4) },
    ));
  }

  return finalizeReport({
    source,
    container,
    frames,
    obus,
    syntaxNodes,
    diagnostics,
  });
}

/**
 * Analyzes VP9 packets extracted from WebM/Matroska or MP4/ISOBMFF containers
 * via ffprobe packet metadata.
 */
export function analyzeVp9ContainerPackets(
  buffer,
  probe,
  format = InputFormat.MATROSKA,
  {
    sourceName = "<memory>",
    maxObus = DEFAULT_MAX_OBUS,
    maxSyntaxNodes = DEFAULT_MAX_SYNTAX_NODES,
    maxFrames = DEFAULT_MAX_FRAMES,
  } = {},
) {
  if (!Buffer.isBuffer(buffer)) {
    throw new TypeError("analyzeVp9ContainerPackets expects a Buffer");
  }
  validateAnalysisBudgets(maxObus, maxSyntaxNodes, maxFrames);
  const normalizedSourceName = sourceName === "<memory>" ? sourceName : path.basename(sourceName);
  const source = {
    name: normalizedSourceName,
    size: buffer.length,
    format,
    codec: "vp9",
  };

  const diagnostics = [];
  const frames = [];
  const obus = [];
  const syntaxNodes = [];

  const stream = probe?.streams?.[0] ?? null;
  if (!stream) {
    diagnostics.push(diagnostic(
      "VP9_VIDEO_STREAM_MISSING",
      Severity.FATAL,
      `No video stream was found in the ${format} input`,
    ));
    return finalizeReport({ source, container: null, frames, obus, syntaxNodes, diagnostics });
  }
  if (stream.codec_name !== "vp9") {
    diagnostics.push(diagnostic(
      "VP9_CODEC_MISMATCH",
      Severity.FATAL,
      `Video codec is ${stream.codec_name ?? "unknown"}, expected vp9`,
    ));
    return finalizeReport({
      source,
      container: {
        type: format,
        codec: stream.codec_name ?? "unknown",
        width: stream.width ?? null,
        height: stream.height ?? null,
        timebase: stream.time_base ?? null,
        streamIndex: stream.index ?? 0,
      },
      frames,
      obus,
      syntaxNodes,
      diagnostics,
    });
  }

  const rawPackets = (probe.packets ?? []).filter(
    ({ stream_index: index }) => index === undefined || index === stream.index,
  );

  // Resolve payload byte offsets for Matroska/WebM Blocks vs direct MP4 offsets
  const resolvedPackets = [];
  if (format === InputFormat.MATROSKA) {
    const groups = new Map();
    for (const packet of rawPackets) {
      const key = String(packet.pos);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(packet);
    }
    let idxCounter = 0;
    groupLoop: for (const group of groups.values()) {
      try {
        const rawStart = Number(group[0]?.pos);
        const rawSize = Number(group[0]?.size);
        let ranges = null;
        try {
          ranges = matroskaLaceLayout(buffer, group);
          if (
            group.length === 1
            && ranges[0].start < buffer.length
            && (buffer[ranges[0].start] & 0xc0) !== 0x80
            && Number.isSafeInteger(rawStart) && rawStart >= 0 && rawStart < buffer.length
            && Number.isSafeInteger(rawSize) && rawSize > 0
            && (buffer[rawStart] & 0xc0) === 0x80
          ) {
            ranges = [{ start: rawStart, length: rawSize, lacing: "direct" }];
          }
        } catch (laceError) {
          if (
            group.length === 1
            && Number.isSafeInteger(rawStart) && rawStart >= 0 && rawStart < buffer.length
            && Number.isSafeInteger(rawSize) && rawSize > 0
            && (buffer[rawStart] & 0xc0) === 0x80
          ) {
            ranges = [{ start: rawStart, length: rawSize, lacing: "direct" }];
          } else {
            throw laceError;
          }
        }
        for (let i = 0; i < group.length; i += 1) {
          if (resolvedPackets.length >= maxFrames) {
            diagnostics.push(diagnostic(
              "FRAME_RECORD_LIMIT_REACHED",
              Severity.ERROR,
              "Frame indexing stopped because the configured frame-record budget was reached",
              { frameId: resolvedPackets.length },
            ));
            break groupLoop;
          }
          resolvedPackets.push({
            packet: group[i],
            start: ranges[i].start,
            declaredSize: ranges[i].length,
          });
          idxCounter += 1;
        }
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        diagnostics.push(diagnostic(
          "MATROSKA_BLOCK_HEADER_INVALID",
          Severity.ERROR,
          `Packet group at ${group[0]?.pos ?? "unknown"} is not indexable: ${error.message}`,
          { frameId: idxCounter },
        ));
        idxCounter += group.length;
      }
    }
  } else {
    for (const packet of rawPackets) {
      if (resolvedPackets.length >= maxFrames) {
        diagnostics.push(diagnostic(
          "FRAME_RECORD_LIMIT_REACHED",
          Severity.ERROR,
          "Frame indexing stopped because the configured frame-record budget was reached",
          { frameId: resolvedPackets.length },
        ));
        break;
      }
      resolvedPackets.push({
        packet,
        start: Number(packet.pos),
        declaredSize: Number(packet.size),
      });
    }
  }

  const container = {
    type: format,
    codec: "vp9",
    width: stream.width ?? null,
    height: stream.height ?? null,
    timebase: stream.time_base ?? null,
    streamIndex: stream.index ?? 0,
  };

  const state = {
    nextObuId: 0,
    nextSyntaxNodeId: 0,
    obuLimitReached: false,
    context: {
      referenceSlots: Array(8).fill(null),
      lastColorConfig: null,
      fallbackWidth: Number.isSafeInteger(stream.width) && stream.width > 0 ? stream.width : null,
      fallbackHeight: Number.isSafeInteger(stream.height) && stream.height > 0 ? stream.height : null,
    },
  };

  for (const item of resolvedPackets) {
    const frameId = frames.length;
    const { packet, start, declaredSize } = item;
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      !Number.isSafeInteger(declaredSize) ||
      declaredSize < 0
    ) {
      diagnostics.push(diagnostic(
        "VP9_PACKET_RANGE_INVALID",
        Severity.ERROR,
        `Packet ${frameId} has invalid pos/size metadata`,
        { frameId },
      ));
      continue;
    }

    const clampedStart = Math.min(start, buffer.length);
    const available = Math.max(0, buffer.length - clampedStart);
    const actualSize = Math.min(declaredSize, available);
    const complete = start <= buffer.length && actualSize === declaredSize;

    const frame = {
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
      keyframe: String(packet.flags ?? "").startsWith("K"),
      obuIds: [],
    };
    frames.push(frame);

    processVp9Packet({
      buffer,
      packetStart: clampedStart,
      packetLength: actualSize,
      packetComplete: complete,
      frame,
      state,
      maxObus,
      maxSyntaxNodes,
      obus,
      syntaxNodes,
      diagnostics,
    });

    if (!complete) {
      diagnostics.push(diagnostic(
        "VP9_PACKET_TRUNCATED",
        Severity.ERROR,
        `Packet declares ${declaredSize} bytes but only ${actualSize} are available`,
        { range: frame.payloadRange, frameId },
      ));
    }

    if (state.obuLimitReached) break;
  }

  return finalizeReport({
    source,
    container,
    frames,
    obus,
    syntaxNodes,
    diagnostics,
  });
}
