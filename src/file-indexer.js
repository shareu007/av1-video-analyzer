import { open } from "node:fs/promises";

import { createIvfFileSnapshotInput } from "./ivf-file-indexer.js";
import { createContainerFileSnapshotInput } from "./container-file-indexer.js";
import { InputFormat } from "./model.js";
import { createRawFileSnapshotInput } from "./raw-file-indexer.js";

const ISOBMFF_BOX_TYPES = new Set(["ftyp", "wide", "free", "moov", "mdat", "skip", "styp", "pnot"]);

function hasMpegTsSync(header) {
  for (const stride of [188, 192]) {
    const maxOffset = Math.min(512, header.length - stride * 2 - 1);
    for (let offset = 0; offset <= maxOffset; offset += 1) {
      if (header[offset] === 0x47 && header[offset + stride] === 0x47 && header[offset + stride * 2] === 0x47) {
        return true;
      }
    }
  }
  return false;
}

function detectAnnexBFormat(header, sourceName = "") {
  let startCodePos = -1;
  let nalOffset = -1;
  const limit = Math.min(header.length - 4, 2048);
  for (let i = 0; i <= limit; i += 1) {
    if (header[i] === 0 && header[i + 1] === 0) {
      if (header[i + 2] === 1) {
        startCodePos = i;
        nalOffset = i + 3;
        break;
      }
      if (header[i + 2] === 0 && header[i + 3] === 1) {
        startCodePos = i;
        nalOffset = i + 4;
        break;
      }
    }
  }
  const lower = String(sourceName || "").toLowerCase();
  if (/\.(?:hevc|h265|265)$/i.test(lower)) return InputFormat.HEVC_ANNEXB;
  if (/\.(?:h264|264|avc)$/i.test(lower)) return InputFormat.H264_ANNEXB;
  if (startCodePos < 0 || nalOffset >= header.length) return null;
  // Heuristic: HEVC VPS/SPS/PPS/AUD/PREFIX_SEI have nal_unit_type in bits [6:1] of first byte:
  // VPS=32, SPS=33, PPS=34, AUD=35, PREFIX_SEI=39, IDR=19/20, CRA=21; forbidden_zero_bit=0, layer_id_hi=0 (byte0 & 1 === 0) and byte1 & 7 > 0.
  const b0 = header[nalOffset];
  const b1 = nalOffset + 1 < header.length ? header[nalOffset + 1] : 0;
  const hevcNalType = (b0 >> 1) & 0x3f;
  if ((b0 & 0x81) === 0 && (b1 & 0x07) >= 1 && (hevcNalType === 32 || hevcNalType === 33 || hevcNalType === 34 || hevcNalType === 35 || hevcNalType === 39)) {
    return InputFormat.HEVC_ANNEXB;
  }
  return InputFormat.H264_ANNEXB;
}

export async function createFileSnapshotInput(inputPath, options = {}) {
  const handle = await open(inputPath, "r");
  const prefix = Buffer.alloc(4096);
  const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
  await handle.close();
  const header = prefix.subarray(0, bytesRead);
  const sourceName = options.sourceName || inputPath;
  if (header.length >= 4 && header.toString("ascii", 0, 4) === "DKIF") {
    return createIvfFileSnapshotInput(inputPath, options);
  }
  if (header.length >= 8 && ISOBMFF_BOX_TYPES.has(header.toString("ascii", 4, 8))) {
    return createContainerFileSnapshotInput(inputPath, InputFormat.ISOBMFF, options);
  }
  if (header.length >= 4 && header.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) {
    return createContainerFileSnapshotInput(inputPath, InputFormat.MATROSKA, options);
  }
  if (header.length >= 4 && header.toString("ascii", 0, 3) === "FLV" && header[3] === 0x01) {
    return createContainerFileSnapshotInput(inputPath, InputFormat.FLV, options);
  }
  if (header.length >= 12 && header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "AVI ") {
    return createContainerFileSnapshotInput(inputPath, InputFormat.AVI, options);
  }
  if (hasMpegTsSync(header)) {
    return createContainerFileSnapshotInput(inputPath, InputFormat.MPEGTS, options);
  }
  const annexBFormat = detectAnnexBFormat(header, sourceName);
  if (annexBFormat) {
    return createContainerFileSnapshotInput(inputPath, annexBFormat, options);
  }
  if (/\.(?:mp4|m4v|mov)$/i.test(sourceName)) {
    return createContainerFileSnapshotInput(inputPath, InputFormat.ISOBMFF, options);
  }
  if (/\.(?:mkv|webm)$/i.test(sourceName)) {
    return createContainerFileSnapshotInput(inputPath, InputFormat.MATROSKA, options);
  }
  if (/\.(?:ts|m2ts)$/i.test(sourceName)) {
    return createContainerFileSnapshotInput(inputPath, InputFormat.MPEGTS, options);
  }
  if (/\.flv$/i.test(sourceName)) {
    return createContainerFileSnapshotInput(inputPath, InputFormat.FLV, options);
  }
  if (/\.avi$/i.test(sourceName)) {
    return createContainerFileSnapshotInput(inputPath, InputFormat.AVI, options);
  }
  return createRawFileSnapshotInput(inputPath, options);
}
