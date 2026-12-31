import { motionVectorToPixels } from "./block-renderer.js";

export function analysisModes(blocks, supports = () => true, options = {}) {
  const codec = options.codec ?? "av1";
  const hasPartitionOverlay = Boolean(options.hasPartitionOverlay);
  const hasFfmpegMotion = Boolean(options.hasFfmpegMotion);
  const hasMode = blocks.some((block) => ["intra", "inter", "skip"].includes(block.mode));
  const hasCoefficients = blocks.some((block) => Number.isFinite(block.coeffNonZero) && block.coeffNonZero >= 0);
  const hasQindex = blocks.some((block) => Number.isFinite(block.qindex) && block.qindex >= 0 && block.qindex <= 255);
  const hasMotion = blocks.some((block) => block.mv?.some((vector) => motionVectorToPixels(vector) !== null));
  const structureName = { h264: "16×16 macroblock", hevc: "CTU", vp9: "64×64 superblock", av1: "superblock" }[codec];
  const partitionNote = blocks.length > 0
    ? "Decoded coding-block layout. Rectangle size and color describe each partition; position is spatial, not decoding order. Use Block borders and Labels to adjust the overlay."
    : `Header-derived ${structureName} grid and slice/tile boundaries. This is a structural guide; decoded sub-block partitions appear when block inspection is available.`;
  const motionNote = supports("motion-vector") && hasMotion
    ? "Arrows show prediction displacement in pixels, starting at each block center. Reference labels identify L0/L1 or the codec reference. Use MV scale to change arrow drawing only; reported values stay unchanged."
    : hasFfmpegMotion
      ? "FFmpeg codecview motion vectors. Arrow direction and length show forward/backward macroblock prediction displacement."
      : "No motion-vector records are available for this picture.";
  const saoNote = codec === "hevc"
    ? "SAO flags are available in the SPS and Slice Segment Header inspector. Pixel samples before and after SAO are not exported."
    : `SAO is not a ${codec.toUpperCase()} coding tool.`;
  const quantizerName = ["h264", "hevc"].includes(codec) ? "QP" : "QIndex";
  return [
    { id: "coding-flow", label: "Partitions", layer: "partition", available: blocks.length > 0 || hasPartitionOverlay, note: partitionNote },
    { id: "predictions", label: "Prediction modes", layer: "mode", available: supports("mode") && hasMode, note: "Colors distinguish Intra, Inter and Skip blocks. Click an Inter block to inspect its reference picture, motion-vector source area and overlapping coding blocks. Intra direction symbols are schematic." },
    { id: "residuals", label: "Coefficients", layer: "coefficients", available: supports("coefficient") && hasCoefficients, note: "Non-zero coefficient density per block. NZ is the coefficient count; % and the bar compare that count with block area. Color and labels show density, not signed residual amplitude. Zoom in or click a block for exact values." },
    { id: "reconstruction", label: "Reconstruction", available: false, note: "Pre-filter reconstruction samples are not available." },
    { id: "deblocking", label: "Deblocking", available: false, note: "Before/after deblocking samples and filtered-edge data are not available." },
    { id: "sao", label: "SAO", available: false, note: saoNote },
    { id: "yuv", label: "Decoded picture", layer: "none", available: true, note: "Final decoded YUV picture converted to RGB for display. Analysis overlays are hidden in this mode; optional MB/CTU/SB, tile and slice guides can still be toggled below." },
    { id: "info-overlays", label: quantizerName, layer: "qindex", available: supports("qindex") && hasQindex, note: `Per-block ${quantizerName} and quantizer delta. Higher values generally indicate coarser quantization; colors compare blocks within this picture.` },
    { id: "simple-motion", label: "Motion vectors", layer: "motion", available: (supports("motion-vector") && hasMotion) || hasFfmpegMotion, note: motionNote },
  ];
}
