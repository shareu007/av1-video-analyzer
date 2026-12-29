const VP9_SB_SIZE = 64;
const VP9_REF_NAMES = Object.freeze(["LAST", "GOLDEN", "ALTREF"]);
const EXPLICIT_RC_REGEX = /\b(cbr|vbr|crf|cqp|cq|abr)\b/i;

function formatRefreshFlags(flags) {
  if (!Number.isInteger(flags) || flags < 0) return "Unavailable";
  const hex = `0x${(flags & 0xff).toString(16).toUpperCase().padStart(2, "0")}`;
  if ((flags & 0xff) === 0) return `${hex} (None)`;
  const slots = [];
  for (let slot = 0; slot < 8; slot += 1) {
    if ((flags & (1 << slot)) !== 0) slots.push(slot);
  }
  return `${hex} (Slots ${slots.join(", ")})`;
}

function formatByteRange(range) {
  if (!range || !Number.isFinite(range.start) || !Number.isFinite(range.length)) {
    return "Unavailable";
  }
  return `${range.start} + ${range.length} bytes`;
}

function formatSignedDelta(value) {
  if (!Number.isFinite(value)) return "0";
  return value > 0 ? `+${value}` : String(value);
}

function formatNullableArray(values) {
  if (!Array.isArray(values) || values.length === 0) return "None";
  return values.map((v) => (v === null || v === undefined ? "—" : formatSignedDelta(v))).join(", ");
}

function formatTimebase(timebase) {
  if (!timebase) return null;
  if (typeof timebase === "string" && timebase.trim().length > 0) {
    return timebase.trim();
  }
  if (typeof timebase === "object") {
    if (Number.isFinite(timebase.scale) && Number.isFinite(timebase.rate) && timebase.rate > 0) {
      return `${timebase.scale}/${timebase.rate}`;
    }
    if (timebase.numerator !== undefined && timebase.denominator !== undefined) {
      return `${timebase.numerator}/${timebase.denominator}`;
    }
  }
  return null;
}

function computeVp9TileSizesSb(sb64Count, log2Count) {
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

function resolveLog2FromCount(count) {
  if (!Number.isSafeInteger(count) || count < 1) return 0;
  let log2 = 0;
  while ((1 << log2) < count) log2 += 1;
  return log2;
}

/**
 * Builds the top-down VP9 inspector model for a selected frame unit and syntax node.
 */
export function buildVp9InspectorModel(report, obu, selectedNode = null) {
  const frame = (report?.frames ?? []).find((candidate) => candidate?.frameId === obu?.frameId) ?? null;
  const summary = obu?.frameHeaderSummary ?? frame?.headerSummary ?? null;
  const superframe = obu?.superframe ?? frame?.superframe ?? null;

  const sections = [];

  if (summary) {
    const displayStatus = summary.showExistingFrame
      ? `Show Existing (DPB Slot ${summary.frameToShowMapIdx ?? "?"})`
      : summary.showFrame
        ? "Shown"
        : "Hidden (Alt-Ref)";
    const codedRes = summary.frameWidth && summary.frameHeight
      ? `${summary.frameWidth} × ${summary.frameHeight}`
      : "Unknown";
    const renderRes = summary.renderWidth && summary.renderHeight
      ? `${summary.renderWidth} × ${summary.renderHeight}${
          summary.renderWidth !== summary.frameWidth || summary.renderHeight !== summary.frameHeight
            ? " (scaled)"
            : ""
        }`
      : codedRes;
    const colorParts = [
      summary.colorSpace ?? "Unknown",
      summary.colorRange ?? null,
      summary.subsampling ?? null,
    ].filter(Boolean);

    // 1. Frame & Display
    sections.push({
      id: "frame-display",
      title: "Frame & Display",
      meta: `${summary.frameTypeName ?? "FRAME"} · ${codedRes}`,
      defaultOpen: true,
      rows: [
        { label: "Profile", value: summary.profile !== null && summary.profile !== undefined ? `Profile ${summary.profile}` : "Unknown" },
        { label: "Bit Depth", value: summary.bitDepth ? `${summary.bitDepth}-bit` : "Unknown" },
        { label: "Color", value: colorParts.join(" · ") || "Unknown" },
        { label: "Coded Resolution", value: codedRes, mono: true },
        { label: "Render Resolution", value: renderRes, mono: true },
        { label: "Frame Type", value: summary.frameTypeName ?? "Unknown", mono: true },
        { label: "Display / Visibility", value: displayStatus },
        { label: "Error Resilient Mode", value: summary.errorResilientMode ? "Enabled" : "Disabled" },
        { label: "Coding Unit", value: `${summary.codingUnitSize ?? VP9_SB_SIZE}×${summary.codingUnitSize ?? VP9_SB_SIZE} Superblock` },
      ],
    });

    // 2. References & 8-Slot DPB
    const refRows = [];
    if (summary.showExistingFrame) {
      const targetFrameId = summary.referenceFrameIds?.[0];
      refRows.push({
        label: "Display Source",
        value: `DPB Slot ${summary.frameToShowMapIdx ?? "?"} → ${
          Number.isInteger(targetFrameId) ? `Frame ${targetFrameId}` : "Unresolved"
        }`,
        mono: true,
      });
    } else if (summary.frameTypeName === "INTER_FRAME") {
      const bindings = Array.isArray(summary.refFrameBindings) && summary.refFrameBindings.length > 0
        ? summary.refFrameBindings
        : (summary.referenceSlotIndices ?? []).map((slot, idx) => ({
            name: VP9_REF_NAMES[idx] ?? `REF_${idx}`,
            slot,
            frameId: summary.referenceFrameIds?.[idx] ?? null,
            signBias: summary.refFrameSignBias?.[idx] ?? 0,
          }));
      for (const binding of bindings) {
        const targetText = Number.isInteger(binding.frameId)
          ? `Frame ${binding.frameId}`
          : "Unresolved";
        const biasText = binding.signBias ? " · sign_bias=1" : "";
        refRows.push({
          label: binding.name,
          value: `DPB Slot ${binding.slot} → ${targetText}${biasText}`,
          mono: true,
        });
      }
      if (summary.interpolationFilter) {
        refRows.push({ label: "Interpolation Filter", value: summary.interpolationFilter, mono: true });
      }
      if (summary.allowHighPrecisionMv !== null && summary.allowHighPrecisionMv !== undefined) {
        refRows.push({ label: "High-Precision MV", value: summary.allowHighPrecisionMv ? "Enabled" : "Disabled" });
      }
    } else {
      refRows.push({ label: "Reference Prediction", value: "None (intra frame)" });
    }
    refRows.push({
      label: "Refresh Flags",
      value: formatRefreshFlags(summary.refreshFrameFlags),
      mono: true,
    });
    if (summary.frameContextIdx !== null && summary.frameContextIdx !== undefined) {
      refRows.push({
        label: "Frame Context",
        value: `Index ${summary.frameContextIdx}${summary.refreshFrameContext ? " · refresh" : ""}${
          summary.frameParallelDecodingMode ? " · parallel" : ""
        }`,
      });
    }
    const refMeta = summary.showExistingFrame
      ? `Slot ${summary.frameToShowMapIdx ?? "?"}`
      : summary.frameTypeName === "INTER_FRAME"
        ? `Slots [${(summary.referenceSlotIndices ?? []).join(", ")}]`
        : "Intra";
    sections.push({
      id: "references-dpb",
      title: "References & 8-Slot DPB",
      meta: refMeta,
      defaultOpen: true,
      rows: refRows,
    });

    // 3. Quantization
    const qMeta = summary.lossless
      ? "Lossless (Q=0)"
      : summary.baseQIdx !== null && summary.baseQIdx !== undefined
        ? `Base Q ${summary.baseQIdx}`
        : "Unavailable";
    sections.push({
      id: "quantization",
      title: "Quantization",
      meta: qMeta,
      defaultOpen: true,
      rows: [
        {
          label: "Base QIndex",
          value: summary.baseQIdx !== null && summary.baseQIdx !== undefined
            ? `${summary.baseQIdx} / 255`
            : "Unavailable",
          mono: true,
        },
        { label: "Y DC Delta", value: formatSignedDelta(summary.deltaQYDc ?? 0), mono: true },
        { label: "UV DC Delta", value: formatSignedDelta(summary.deltaQUvDc ?? 0), mono: true },
        { label: "UV AC Delta", value: formatSignedDelta(summary.deltaQUvAc ?? 0), mono: true },
        { label: "Lossless", value: summary.lossless ? "Yes" : "No" },
      ],
    });

    // 4. Loop Filter & Segmentation
    const lfRows = [
      {
        label: "Loop Filter Level",
        value: summary.loopFilterLevel !== null && summary.loopFilterLevel !== undefined
          ? `${summary.loopFilterLevel} / 63`
          : "Unavailable",
        mono: true,
      },
      {
        label: "Loop Filter Sharpness",
        value: summary.loopFilterSharpness !== null && summary.loopFilterSharpness !== undefined
          ? `${summary.loopFilterSharpness} / 7`
          : "Unavailable",
        mono: true,
      },
      {
        label: "Loop Filter Deltas",
        value: summary.loopFilterDeltaEnabled ? "Enabled" : "Disabled",
      },
    ];
    if (Array.isArray(summary.loopFilterRefDeltas)) {
      lfRows.push({ label: "Ref Deltas", value: formatNullableArray(summary.loopFilterRefDeltas), mono: true });
    }
    if (Array.isArray(summary.loopFilterModeDeltas)) {
      lfRows.push({ label: "Mode Deltas", value: formatNullableArray(summary.loopFilterModeDeltas), mono: true });
    }
    lfRows.push({
      label: "Segmentation",
      value: summary.segmentationEnabled ? "Enabled" : "Disabled",
    });
    if (summary.segmentationEnabled) {
      lfRows.push({
        label: "Segmentation Map",
        value: summary.segmentationUpdateMap
          ? (summary.segmentationTemporalUpdate ? "Updated (temporal)" : "Updated")
          : "Retained",
      });
      lfRows.push({
        label: "Segmentation Data",
        value: summary.segmentationUpdateData
          ? `Updated (${summary.segmentationAbsOrDelta ?? "Delta"})`
          : "Retained",
      });
    }
    sections.push({
      id: "loop-filter-segmentation",
      title: "Loop Filter & Segmentation",
      meta: `LF ${summary.loopFilterLevel ?? "—"} · Seg ${summary.segmentationEnabled ? "On" : "Off"}`,
      defaultOpen: false,
      rows: lfRows,
    });

    // 5. Tile Layout
    const cols = summary.tileCols ?? (Array.isArray(summary.tileWidthsSb) ? summary.tileWidthsSb.length : null);
    const rows = summary.tileRows ?? (Array.isArray(summary.tileHeightsSb) ? summary.tileHeightsSb.length : null);
    const tileCount = cols && rows ? cols * rows : null;
    sections.push({
      id: "tile-layout",
      title: "Tile Layout",
      meta: cols && rows ? `${cols}×${rows} (${tileCount} tile${tileCount === 1 ? "" : "s"})` : "Unavailable",
      defaultOpen: true,
      rows: [
        { label: "Tile Grid", value: cols && rows ? `${cols} × ${rows} (${tileCount} tiles)` : "Unavailable", mono: true },
        {
          label: "Tile Log2",
          value: summary.tileColsLog2 !== null && summary.tileRowsLog2 !== null
            ? `cols_log2=${summary.tileColsLog2}, rows_log2=${summary.tileRowsLog2}`
            : "Unavailable",
          mono: true,
        },
        {
          label: "Column Widths (SB64)",
          value: Array.isArray(summary.tileWidthsSb) && summary.tileWidthsSb.length > 0
            ? summary.tileWidthsSb.join(", ")
            : "Unavailable",
          mono: true,
        },
        {
          label: "Row Heights (SB64)",
          value: Array.isArray(summary.tileHeightsSb) && summary.tileHeightsSb.length > 0
            ? summary.tileHeightsSb.join(", ")
            : "Unavailable",
          mono: true,
        },
        {
          label: "Compressed Header Size",
          value: Number.isFinite(summary.compressedHeaderBytes)
            ? `${summary.compressedHeaderBytes} bytes`
            : "Unavailable",
          mono: true,
        },
        {
          label: "Uncompressed Header Size",
          value: Number.isFinite(summary.uncompressedHeaderBytes)
            ? `${summary.uncompressedHeaderBytes} bytes`
            : "Unavailable",
          mono: true,
        },
      ],
    });
  }

  // 6. Superframe (only present when packet is a superframe)
  if (superframe?.isSuperframe) {
    const subIdxText = Number.isInteger(superframe.subframeIndex)
      ? `${superframe.subframeIndex + 1} / ${superframe.framesInSuperframe}`
      : `${superframe.framesInSuperframe} sub-frames`;
    const sizesText = Array.isArray(superframe.frameSizes)
      ? superframe.frameSizes.map((sz, idx) => `#${idx}: ${sz} B`).join(", ")
      : "Unavailable";
    sections.push({
      id: "superframe",
      title: "Superframe",
      meta: `${superframe.framesInSuperframe} sub-frames`,
      defaultOpen: true,
      rows: [
        { label: "Sub-frame Position", value: subIdxText, mono: true },
        { label: "Sub-frame Sizes", value: sizesText, mono: true },
        {
          label: "Size Field Width",
          value: superframe.bytesPerFrameSize
            ? `${superframe.bytesPerFrameSize} byte${superframe.bytesPerFrameSize === 1 ? "" : "s"}`
            : "Unavailable",
        },
        { label: "Index Byte Range", value: formatByteRange(superframe.indexRange), mono: true },
        {
          label: "Marker Byte",
          value: Number.isInteger(superframe.marker)
            ? `0x${superframe.marker.toString(16).toUpperCase().padStart(2, "0")}`
            : "Unavailable",
          mono: true,
        },
      ],
    });
  }

  const selectedField = selectedNode
    ? {
        nodeId: selectedNode.nodeId,
        path: selectedNode.path,
        value: selectedNode.value,
        coding: selectedNode.coding ?? "inferred",
        bitRange: selectedNode.bitRange ?? null,
        byteRange: selectedNode.byteRange ?? null,
      }
    : null;

  const title = selectedNode
    ? selectedNode.path
    : summary?.frameTypeName ?? obu?.type?.name ?? "VP9 Frame";
  const subtitle = obu && Number.isInteger(obu.frameId)
    ? `Frame ${obu.frameId} · Unit ${obu.obuId}`
    : "VP9 Bitstream";

  return {
    codec: "vp9",
    title,
    subtitle,
    summary,
    selectedField,
    sections,
  };
}

/**
 * Computes exact 64x64 superblock grid lines, VP9 tile vertical/horizontal pixel
 * dividers, and labeled tile cells (`T0`, `T1`, ...) for Frame Preview rendering.
 */
export function computeVp9TileGridLayout(summary, width, height) {
  if (!summary || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }

  const sb64Cols = Math.max(1, Math.ceil(width / VP9_SB_SIZE));
  const sb64Rows = Math.max(1, Math.ceil(height / VP9_SB_SIZE));

  const sbVerticalLines = [];
  for (let x = VP9_SB_SIZE; x < width; x += VP9_SB_SIZE) {
    sbVerticalLines.push(x);
  }
  const sbHorizontalLines = [];
  for (let y = VP9_SB_SIZE; y < height; y += VP9_SB_SIZE) {
    sbHorizontalLines.push(y);
  }

  let tileWidthsSb = Array.isArray(summary.tileWidthsSb) && summary.tileWidthsSb.length > 0
    ? summary.tileWidthsSb.filter((v) => Number.isSafeInteger(v) && v >= 0)
    : [];
  if (tileWidthsSb.length === 0) {
    const colsLog2 = Number.isSafeInteger(summary.tileColsLog2) && summary.tileColsLog2 >= 0
      ? summary.tileColsLog2
      : resolveLog2FromCount(summary.tileCols ?? 1);
    tileWidthsSb = computeVp9TileSizesSb(sb64Cols, colsLog2);
  }

  let tileHeightsSb = Array.isArray(summary.tileHeightsSb) && summary.tileHeightsSb.length > 0
    ? summary.tileHeightsSb.filter((v) => Number.isSafeInteger(v) && v >= 0)
    : [];
  if (tileHeightsSb.length === 0) {
    const rowsLog2 = Number.isSafeInteger(summary.tileRowsLog2) && summary.tileRowsLog2 >= 0
      ? summary.tileRowsLog2
      : resolveLog2FromCount(summary.tileRows ?? 1);
    tileHeightsSb = computeVp9TileSizesSb(sb64Rows, rowsLog2);
  }

  if (tileWidthsSb.length === 0 || tileHeightsSb.length === 0) {
    return null;
  }

  const colEdges = [0];
  let cursorX = 0;
  for (let i = 0; i < tileWidthsSb.length; i += 1) {
    cursorX = i === tileWidthsSb.length - 1
      ? width
      : Math.min(width, cursorX + tileWidthsSb[i] * VP9_SB_SIZE);
    colEdges.push(cursorX);
  }

  const rowEdges = [0];
  let cursorY = 0;
  for (let i = 0; i < tileHeightsSb.length; i += 1) {
    cursorY = i === tileHeightsSb.length - 1
      ? height
      : Math.min(height, cursorY + tileHeightsSb[i] * VP9_SB_SIZE);
    rowEdges.push(cursorY);
  }

  const verticalLines = [];
  for (let i = 1; i < colEdges.length - 1; i += 1) {
    const edge = colEdges[i];
    if (edge > 0 && edge < width && verticalLines[verticalLines.length - 1] !== edge) {
      verticalLines.push(edge);
    }
  }

  const horizontalLines = [];
  for (let i = 1; i < rowEdges.length - 1; i += 1) {
    const edge = rowEdges[i];
    if (edge > 0 && edge < height && horizontalLines[horizontalLines.length - 1] !== edge) {
      horizontalLines.push(edge);
    }
  }

  const tiles = [];
  for (let row = 0; row < tileHeightsSb.length; row += 1) {
    for (let col = 0; col < tileWidthsSb.length; col += 1) {
      const tileIndex = row * tileWidthsSb.length + col;
      const x = colEdges[col];
      const y = rowEdges[row];
      tiles.push({
        tileIndex,
        label: `T${tileIndex}`,
        row,
        col,
        x,
        y,
        width: Math.max(0, colEdges[col + 1] - x),
        height: Math.max(0, rowEdges[row + 1] - y),
        widthSb: tileWidthsSb[col],
        heightSb: tileHeightsSb[row],
      });
    }
  }

  return {
    codec: "vp9",
    width,
    height,
    codingUnitSize: VP9_SB_SIZE,
    sb64Cols,
    sb64Rows,
    superblockGrid: {
      size: VP9_SB_SIZE,
      cols: sb64Cols,
      rows: sb64Rows,
      verticalLines: sbVerticalLines,
      horizontalLines: sbHorizontalLines,
    },
    tileCols: tileWidthsSb.length,
    tileRows: tileHeightsSb.length,
    tileCount: tiles.length,
    uniformTiles: true,
    tileWidthsSb,
    tileHeightsSb,
    verticalLines,
    horizontalLines,
    tiles,
  };
}

/**
 * Strictly factual VP9 rate control inspection.
 *
 * VP9 bitstreams carry no HRD or CBR/VBR/CRF signaling syntax. Unless container
 * or explicit metadata declares a rate control mode, this returns `"Unknown"`
 * with zero heuristic guesses.
 */
export function detectVp9RateControl(report) {
  const explicitCandidates = [
    report?.container?.rateControlMode,
    report?.metadata?.rateControlMode,
    report?.container?.tags?.rate_control_mode,
  ];
  const metadataNodes = (report?.syntaxNodes ?? []).filter(
    (node) => typeof node?.path === "string" && node.path.startsWith("metadata."),
  );
  for (const node of metadataNodes) {
    explicitCandidates.push(node.value);
  }

  let declaredMode = null;
  for (const candidate of explicitCandidates) {
    if (typeof candidate !== "string") continue;
    const match = candidate.match(EXPLICIT_RC_REGEX);
    if (match) {
      declaredMode = match[1].toUpperCase();
      break;
    }
  }

  const timebaseText = formatTimebase(report?.container?.timebase ?? report?.frameStatistics?.timebase);
  const timingInfoPresent = Boolean(timebaseText);
  const timingHrdSummary = timingInfoPresent
    ? `Container timebase (${timebaseText}) · No bitstream HRD`
    : "Not present";

  const frames = Array.isArray(report?.frames) ? report.frames : [];
  const baseQValues = frames
    .map((frame) => frame?.headerSummary?.baseQIdx)
    .filter((value) => Number.isFinite(value));
  const qMin = baseQValues.length ? Math.min(...baseQValues) : null;
  const qMax = baseQValues.length ? Math.max(...baseQValues) : null;

  return {
    rateControlMode: declaredMode ?? "Unknown",
    explicitlyDeclared: declaredMode !== null,
    hrdPresent: false,
    timingInfoPresent,
    timebase: timebaseText,
    timingHrdSummary,
    basis: declaredMode !== null
      ? "Explicit container/metadata declaration"
      : "Not signaled in VP9 bitstream (no HRD/CBR syntax)",
    qMin,
    qMax,
    qSpread: qMin !== null && qMax !== null ? qMax - qMin : null,
  };
}
