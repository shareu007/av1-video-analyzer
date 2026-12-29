/**
 * Multi-codec descriptor registry for OpenVideoAnalyzer.
 *
 * Isolates codec-specific terminology, container identifiers, and analysis
 * capabilities behind a single boundary so additional decoders (H.264/AVC,
 * H.265/HEVC, VP9) can be plugged in without rewriting shared infrastructure.
 */

export const CODEC_REGISTRY = Object.freeze({
  av1: Object.freeze({
    id: "av1",
    displayName: "AV1",
    status: "supported",
    unitLabel: "OBU",
    unitPlural: "OBUs",
    codingUnitLabel: "Superblock",
    qpLabel: "QIndex",
    qpRange: Object.freeze([0, 255]),
    maxDpbSlots: 8,
    ivfFourCc: Object.freeze(["AV01"]),
    ffprobeNames: Object.freeze(["av1"]),
    extensions: Object.freeze([".ivf", ".obu", ".av1", ".mp4", ".webm"]),
    capabilities: Object.freeze({
      structuralParse: true,
      headerTrace: true,
      blockInspection: true,
      saoFilter: false,
      cdefFilter: true,
      loopRestoration: true,
    }),
  }),
  h264: Object.freeze({
    id: "h264",
    displayName: "H.264 / AVC",
    status: "planned",
    unitLabel: "NALU",
    unitPlural: "NALUs",
    codingUnitLabel: "Macroblock",
    qpLabel: "QP",
    qpRange: Object.freeze([0, 51]),
    maxDpbSlots: 16,
    ivfFourCc: Object.freeze([]),
    ffprobeNames: Object.freeze(["h264"]),
    extensions: Object.freeze([".h264", ".264", ".mp4", ".mkv", ".ts", ".mov"]),
    capabilities: Object.freeze({
      structuralParse: false,
      headerTrace: true,
      blockInspection: false,
      saoFilter: false,
      cdefFilter: false,
      loopRestoration: false,
    }),
  }),
  hevc: Object.freeze({
    id: "hevc",
    displayName: "H.265 / HEVC",
    status: "planned",
    unitLabel: "NALU",
    unitPlural: "NALUs",
    codingUnitLabel: "CTU",
    qpLabel: "QP",
    qpRange: Object.freeze([0, 51]),
    maxDpbSlots: 16,
    ivfFourCc: Object.freeze([]),
    ffprobeNames: Object.freeze(["hevc", "h265"]),
    extensions: Object.freeze([".h265", ".265", ".hevc", ".mp4", ".mkv", ".ts", ".mov"]),
    capabilities: Object.freeze({
      structuralParse: false,
      headerTrace: true,
      blockInspection: false,
      saoFilter: true,
      cdefFilter: false,
      loopRestoration: false,
    }),
  }),
  vp9: Object.freeze({
    id: "vp9",
    displayName: "VP9",
    status: "planned",
    unitLabel: "Frame",
    unitPlural: "Frames",
    codingUnitLabel: "Superblock",
    qpLabel: "QIndex",
    qpRange: Object.freeze([0, 255]),
    maxDpbSlots: 8,
    ivfFourCc: Object.freeze(["VP90"]),
    ffprobeNames: Object.freeze(["vp9"]),
    extensions: Object.freeze([".ivf", ".vp9", ".webm", ".mkv", ".mp4"]),
    capabilities: Object.freeze({
      structuralParse: false,
      headerTrace: true,
      blockInspection: false,
      saoFilter: false,
      cdefFilter: false,
      loopRestoration: false,
    }),
  }),
});

export function getCodecDescriptor(codecId) {
  if (typeof codecId !== "string") return null;
  const normalized = codecId.trim().toLowerCase();
  if (CODEC_REGISTRY[normalized]) return CODEC_REGISTRY[normalized];
  for (const descriptor of Object.values(CODEC_REGISTRY)) {
    if (descriptor.ffprobeNames.includes(normalized)) return descriptor;
    if (descriptor.ivfFourCc.some((cc) => cc.toLowerCase() === normalized)) return descriptor;
  }
  return null;
}

export function listCodecs() {
  return Object.values(CODEC_REGISTRY);
}
