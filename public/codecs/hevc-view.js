/**
 * H.265 / HEVC inspector model, CTU/tile grid layout, and factual rate control
 * detector for OpenVideoAnalyzer.
 */

const SPS_GROUP_ORDER = Object.freeze([
  "Profile & Tier",
  "Dimensions & CTU",
  "Coding Tools & SAO",
  "RPS & VUI/HRD",
]);

const PPS_GROUP_ORDER = Object.freeze([
  "Quantization & Coding",
  "Tiles & WPP",
  "Deblocking",
]);

const SLICE_GROUP_ORDER = Object.freeze([
  "Slice & Addressing",
  "References & SAO",
  "Quantization & Entry Points",
]);

const PROFILE_NAMES = Object.freeze({
  1: "Main",
  2: "Main 10",
  3: "Main Still Picture",
  4: "Format Range Extensions",
  5: "High Throughput",
  9: "Screen Content Coding",
});

function isSliceTypeCode(code) {
  return (code >= 0 && code <= 9) || (code >= 16 && code <= 21);
}

function classifySpsGroup(nodePath) {
  const rel = nodePath.startsWith("sps.") ? nodePath.slice(4) : nodePath;
  if (
    rel.startsWith("profile_tier_level.")
    || rel === "sps_video_parameter_set_id"
    || rel === "sps_max_sub_layers_minus1"
    || rel === "sps_temporal_id_nesting_flag"
    || rel === "sps_seq_parameter_set_id"
  ) {
    return "Profile & Tier";
  }
  if (
    rel === "chroma_format_idc"
    || rel === "separate_colour_plane_flag"
    || rel === "pic_width_in_luma_samples"
    || rel === "pic_height_in_luma_samples"
    || rel === "conformance_window_flag"
    || rel.startsWith("conf_win_")
    || rel === "cropped_width"
    || rel === "cropped_height"
    || rel.startsWith("bit_depth_")
    || rel === "log2_min_luma_coding_block_size_minus3"
    || rel === "log2_diff_max_min_luma_coding_block_size"
    || rel === "ctu_size"
  ) {
    return "Dimensions & CTU";
  }
  if (
    rel.startsWith("log2_min_luma_transform_block")
    || rel.startsWith("log2_diff_max_min_luma_transform")
    || rel.startsWith("max_transform_hierarchy_depth")
    || rel.startsWith("scaling_list_")
    || rel.startsWith("sps_scaling_list_")
    || rel === "amp_enabled_flag"
    || rel === "sample_adaptive_offset_enabled_flag"
    || rel.startsWith("pcm_")
    || rel.startsWith("log2_min_pcm_")
    || rel.startsWith("log2_diff_max_min_pcm_")
    || rel === "sps_temporal_mvp_enabled_flag"
    || rel === "strong_intra_smoothing_enabled_flag"
  ) {
    return "Coding Tools & SAO";
  }
  return "RPS & VUI/HRD";
}

function classifyPpsGroup(nodePath) {
  const rel = nodePath.startsWith("pps.") ? nodePath.slice(4) : nodePath;
  if (
    rel === "tiles_enabled_flag"
    || rel === "entropy_coding_sync_enabled_flag"
    || rel.startsWith("num_tile_")
    || rel === "uniform_spacing_flag"
    || rel.startsWith("column_width_minus1")
    || rel.startsWith("row_height_minus1")
    || rel === "loop_filter_across_tiles_enabled_flag"
    || rel === "tile_widths_ctu"
    || rel === "tile_heights_ctu"
  ) {
    return "Tiles & WPP";
  }
  if (
    rel === "pps_loop_filter_across_slices_enabled_flag"
    || rel.startsWith("deblocking_filter_")
    || rel.startsWith("pps_deblocking_filter_")
    || rel === "pps_beta_offset_div2"
    || rel === "pps_tc_offset_div2"
  ) {
    return "Deblocking";
  }
  return "Quantization & Coding";
}

function classifySliceGroup(nodePath) {
  const rel = nodePath.startsWith("slice_header.") ? nodePath.slice(13) : nodePath;
  if (
    rel === "first_slice_segment_in_pic_flag"
    || rel === "no_output_of_prior_pics_flag"
    || rel === "slice_pic_parameter_set_id"
    || rel === "dependent_slice_segment_flag"
    || rel === "slice_segment_address"
    || rel.startsWith("slice_reserved_flag")
    || rel === "slice_type"
    || rel === "slice_type_name"
    || rel === "pic_output_flag"
    || rel === "colour_plane_id"
    || rel === "slice_pic_order_cnt_lsb"
  ) {
    return "Slice & Addressing";
  }
  if (
    rel.startsWith("short_term_ref_pic_set")
    || rel.startsWith("num_long_term_")
    || rel === "slice_temporal_mvp_enabled_flag"
    || rel.startsWith("slice_sao_")
    || rel.startsWith("num_ref_idx_")
    || rel === "mvd_l1_zero_flag"
    || rel === "cabac_init_flag"
    || rel.startsWith("collocated_")
    || rel === "five_minus_max_num_merge_cand"
  ) {
    return "References & SAO";
  }
  return "Quantization & Entry Points";
}

function groupSyntaxNodes(nodes, groupOrder, classifyFn) {
  const buckets = new Map();
  for (const node of nodes) {
    const groupName = classifyFn(node.path);
    if (!buckets.has(groupName)) buckets.set(groupName, []);
    buckets.get(groupName).push(node);
  }
  const ordered = [
    ...groupOrder.filter((name) => buckets.has(name)),
    ...[...buckets.keys()].filter((name) => !groupOrder.includes(name)),
  ];
  return ordered.map((name) => ({
    name,
    nodes: buckets.get(name),
  }));
}

function findNodeValue(nodes, pathName) {
  const match = nodes.find((node) => node.path === pathName);
  return match ? match.value : undefined;
}

function formatLevel(levelIdc) {
  if (!Number.isFinite(levelIdc) || levelIdc <= 0) return null;
  const major = Math.floor(levelIdc / 30);
  const minor = Math.floor((levelIdc % 30) / 3);
  return `L${major}.${minor}`;
}

function resolveContextObus(report, obu) {
  const obus = Array.isArray(report?.obus) ? report.obus : [];
  const frames = Array.isArray(report?.frames) ? report.frames : [];
  const allNodes = Array.isArray(report?.syntaxNodes) ? report.syntaxNodes : [];

  const frame = obu?.frameId !== null && obu?.frameId !== undefined
    ? frames.find((f) => f.frameId === obu.frameId) ?? null
    : null;
  const summary = frame?.headerSummary ?? obu?.frameHeaderSummary ?? null;

  const nodesByObu = new Map();
  for (const node of allNodes) {
    if (!nodesByObu.has(node.obuId)) nodesByObu.set(node.obuId, []);
    nodesByObu.get(node.obuId).push(node);
  }

  const targetObuId = obu?.obuId ?? Number.MAX_SAFE_INTEGER;
  const pickLatestMatching = (typeCode, idPath, expectedId) => {
    let fallback = null;
    let matched = null;
    for (const candidate of obus) {
      if (candidate.type?.code !== typeCode) continue;
      if (candidate.obuId > targetObuId && fallback !== null) break;
      fallback = candidate;
      if (expectedId !== null && expectedId !== undefined) {
        const candidateNodes = nodesByObu.get(candidate.obuId) ?? [];
        if (findNodeValue(candidateNodes, idPath) === expectedId) {
          matched = candidate;
        }
      }
    }
    return matched ?? fallback;
  };

  let vpsObu = obu?.type?.code === 32 ? obu : null;
  let spsObu = obu?.type?.code === 33 ? obu : null;
  let ppsObu = obu?.type?.code === 34 ? obu : null;
  let sliceObu = isSliceTypeCode(obu?.type?.code) ? obu : null;

  if (!sliceObu && frame) {
    const frameIdSet = new Set(frame.obuIds ?? []);
    sliceObu = obus.find((item) => frameIdSet.has(item.obuId) && isSliceTypeCode(item.type?.code)) ?? null;
  }

  const ppsId = summary?.ppsId ?? (
    sliceObu ? findNodeValue(nodesByObu.get(sliceObu.obuId) ?? [], "slice_header.slice_pic_parameter_set_id") : null
  );
  if (!ppsObu) ppsObu = pickLatestMatching(34, "pps.pps_pic_parameter_set_id", ppsId);

  const spsId = summary?.spsId ?? (
    ppsObu ? findNodeValue(nodesByObu.get(ppsObu.obuId) ?? [], "pps.pps_seq_parameter_set_id") : null
  );
  if (!spsObu) spsObu = pickLatestMatching(33, "sps.sps_seq_parameter_set_id", spsId);

  const vpsId = summary?.vpsId ?? (
    spsObu ? findNodeValue(nodesByObu.get(spsObu.obuId) ?? [], "sps.sps_video_parameter_set_id") : null
  );
  if (!vpsObu) vpsObu = pickLatestMatching(32, "vps.vps_video_parameter_set_id", vpsId);

  let seiObus = [];
  if (obu?.type?.code === 39 || obu?.type?.code === 40) {
    seiObus = [obu];
  } else if (frame) {
    const frameIdSet = new Set(frame.obuIds ?? []);
    seiObus = obus.filter((item) => frameIdSet.has(item.obuId) && (item.type?.code === 39 || item.type?.code === 40));
  }
  if (seiObus.length === 0) {
    seiObus = obus.filter((item) => item.type?.code === 39 || item.type?.code === 40);
  }

  return { frame, nodesByObu, vpsObu, spsObu, ppsObu, seiObus, sliceObu };
}

/**
 * Builds the top-down H.265 / HEVC Inspector model for a selected NALU and optional syntax node.
 */
export function buildHevcInspectorModel(report, obu, selectedNode = null) {
  if (!report || !obu) {
    return {
      codec: "hevc",
      title: "HEVC NALU",
      subtitle: "",
      selectedNode: selectedNode ?? null,
      sections: [],
    };
  }

  const { frame, nodesByObu, vpsObu, spsObu, ppsObu, seiObus, sliceObu } = resolveContextObus(report, obu);
  const selectedNodeId = selectedNode?.nodeId ?? null;
  const sections = [];

  // 1. VPS
  if (vpsObu) {
    const vpsNodes = (nodesByObu.get(vpsObu.obuId) ?? []).filter((n) => n.path.startsWith("vps."));
    const vpsId = findNodeValue(vpsNodes, "vps.vps_video_parameter_set_id");
    const maxSubLayers = findNodeValue(vpsNodes, "vps.vps_max_sub_layers_minus1");
    const metaParts = [];
    if (vpsId !== undefined) metaParts.push(`VPS ${vpsId}`);
    if (maxSubLayers !== undefined) metaParts.push(`${maxSubLayers + 1} sub-layer${maxSubLayers === 0 ? "" : "s"}`);
    sections.push({
      id: "vps",
      title: "VPS",
      obuId: vpsObu.obuId,
      meta: metaParts.join(" · ") || `NALU ${vpsObu.obuId}`,
      defaultOpen: obu.obuId === vpsObu.obuId || selectedNode?.obuId === vpsObu.obuId,
      groups: [{ name: "Video Parameter Set", nodes: vpsNodes }],
    });
  }

  // 2. SPS
  if (spsObu) {
    const spsNodes = (nodesByObu.get(spsObu.obuId) ?? []).filter((n) => n.path.startsWith("sps."));
    const profileIdc = findNodeValue(spsNodes, "sps.profile_tier_level.general_profile_idc");
    const levelIdc = findNodeValue(spsNodes, "sps.profile_tier_level.general_level_idc");
    const width = findNodeValue(spsNodes, "sps.cropped_width") ?? findNodeValue(spsNodes, "sps.pic_width_in_luma_samples");
    const height = findNodeValue(spsNodes, "sps.cropped_height") ?? findNodeValue(spsNodes, "sps.pic_height_in_luma_samples");
    const ctuSize = findNodeValue(spsNodes, "sps.ctu_size");
    const metaParts = [];
    if (PROFILE_NAMES[profileIdc]) metaParts.push(PROFILE_NAMES[profileIdc]);
    const levelText = formatLevel(levelIdc);
    if (levelText) metaParts.push(levelText);
    if (width && height) metaParts.push(`${width}x${height}`);
    if (ctuSize) metaParts.push(`CTU ${ctuSize}`);
    sections.push({
      id: "sps",
      title: "SPS",
      obuId: spsObu.obuId,
      meta: metaParts.join(" · ") || `NALU ${spsObu.obuId}`,
      defaultOpen: obu.obuId === spsObu.obuId || selectedNode?.obuId === spsObu.obuId,
      groups: groupSyntaxNodes(spsNodes, SPS_GROUP_ORDER, classifySpsGroup),
    });
  }

  // 3. PPS
  if (ppsObu) {
    const ppsNodes = (nodesByObu.get(ppsObu.obuId) ?? []).filter((n) => n.path.startsWith("pps."));
    const initQp = findNodeValue(ppsNodes, "pps.init_qp");
    const tilesEnabled = findNodeValue(ppsNodes, "pps.tiles_enabled_flag") === 1;
    const wppEnabled = findNodeValue(ppsNodes, "pps.entropy_coding_sync_enabled_flag") === 1;
    const metaParts = [];
    if (initQp !== undefined) metaParts.push(`Init QP ${initQp}`);
    if (tilesEnabled) {
      const cols = (findNodeValue(ppsNodes, "pps.num_tile_columns_minus1") ?? 0) + 1;
      const rows = (findNodeValue(ppsNodes, "pps.num_tile_rows_minus1") ?? 0) + 1;
      metaParts.push(`${cols}x${rows} tiles`);
    }
    if (wppEnabled) metaParts.push("WPP");
    sections.push({
      id: "pps",
      title: "PPS",
      obuId: ppsObu.obuId,
      meta: metaParts.join(" · ") || `NALU ${ppsObu.obuId}`,
      defaultOpen: obu.obuId === ppsObu.obuId || selectedNode?.obuId === ppsObu.obuId,
      groups: groupSyntaxNodes(ppsNodes, PPS_GROUP_ORDER, classifyPpsGroup),
    });
  }

  // 4. SEI
  if (seiObus.length > 0) {
    const seiNodes = seiObus.flatMap((item) =>
      (nodesByObu.get(item.obuId) ?? []).filter((n) => n.path.startsWith("sei.")),
    );
    const seiNames = [...new Set(
      seiObus.flatMap((item) => (item.metadataSummary?.messages ?? []).map((m) => m.payloadTypeName)),
    )].filter(Boolean);
    const seiIds = new Set(seiObus.map((item) => item.obuId));
    sections.push({
      id: "sei",
      title: "SEI",
      obuIds: seiObus.map((item) => item.obuId),
      meta: seiNames.join(", ") || `${seiObus.length} SEI NALU${seiObus.length === 1 ? "" : "s"}`,
      defaultOpen: seiIds.has(obu.obuId) || (selectedNode !== null && seiIds.has(selectedNode.obuId)),
      groups: [{ name: "SEI Messages", nodes: seiNodes }],
      messages: seiObus.flatMap((item) => item.metadataSummary?.messages ?? []),
    });
  }

  // 5. Slice Segment Header
  if (sliceObu) {
    const sliceNodes = (nodesByObu.get(sliceObu.obuId) ?? []).filter((n) => n.path.startsWith("slice_header."));
    const sliceType = findNodeValue(sliceNodes, "slice_header.slice_type_name");
    const sliceQp = findNodeValue(sliceNodes, "slice_header.slice_qp");
    const pocLsb = findNodeValue(sliceNodes, "slice_header.slice_pic_order_cnt_lsb");
    const metaParts = [];
    if (sliceType) metaParts.push(`${sliceType} slice`);
    if (sliceQp !== undefined) metaParts.push(`QP ${sliceQp}`);
    if (pocLsb !== undefined) metaParts.push(`POC ${pocLsb}`);
    sections.push({
      id: "slice_header",
      title: "Slice Segment Header",
      obuId: sliceObu.obuId,
      meta: metaParts.join(" · ") || `NALU ${sliceObu.obuId}`,
      defaultOpen: obu.obuId === sliceObu.obuId || selectedNode?.obuId === sliceObu.obuId || selectedNodeId === null,
      groups: groupSyntaxNodes(sliceNodes, SLICE_GROUP_ORDER, classifySliceGroup),
    });
  }

  // 6. NALU Header (collapsed by default)
  const nalHeaderNodes = (nodesByObu.get(obu.obuId) ?? []).filter((n) => n.path.startsWith("nal_header."));
  const headerMeta = `type ${obu.type?.code ?? "?"} (${obu.type?.name ?? "unknown"}) · L${obu.header?.nuhLayerId ?? 0}/T${obu.header?.temporalId ?? 0}`;
  sections.push({
    id: "nal_header",
    title: "NALU Header",
    obuId: obu.obuId,
    meta: headerMeta,
    defaultOpen: Boolean(selectedNode?.path?.startsWith("nal_header.")),
    groups: [{ name: "NAL Unit Header", nodes: nalHeaderNodes }],
  });

  const title = selectedNode
    ? selectedNode.path
    : `${obu.type?.name ?? "nalu"} (NALU ${obu.obuId})`;
  const subtitle = frame
    ? `Frame ${frame.decodeIndex} · NALU ${obu.obuId}`
    : `NALU ${obu.obuId}`;

  return {
    codec: "hevc",
    title,
    subtitle,
    selectedNode: selectedNode ?? null,
    sections,
  };
}

function uniformHevcTileDimensions(totalCtu, count) {
  if (!Number.isSafeInteger(totalCtu) || totalCtu < 1) return [];
  if (!Number.isSafeInteger(count) || count < 1) return [];
  const sizes = [];
  for (let i = 0; i < count; i += 1) {
    const span = Math.floor(((i + 1) * totalCtu) / count) - Math.floor((i * totalCtu) / count);
    sizes.push(Math.max(1, span));
  }
  return sizes;
}

/**
 * Computes CTU grid, HEVC Tile boundaries, and slice start CTU coordinates for Frame Preview.
 */
export function computeHevcGridLayout(summary, width, height) {
  if (!(width > 0) || !(height > 0)) return null;
  const ctuSize = Number.isSafeInteger(summary?.codingUnitSize) && summary.codingUnitSize > 0
    ? summary.codingUnitSize
    : 64;
  const ctuCols = Number.isSafeInteger(summary?.ctuCols) && summary.ctuCols > 0
    ? summary.ctuCols
    : Math.max(1, Math.ceil(width / ctuSize));
  const ctuRows = Number.isSafeInteger(summary?.ctuRows) && summary.ctuRows > 0
    ? summary.ctuRows
    : Math.max(1, Math.ceil(height / ctuSize));

  const widthsCtu = Array.isArray(summary?.tileWidthsSb) && summary.tileWidthsSb.length > 0
    ? summary.tileWidthsSb.filter((v) => Number.isSafeInteger(v) && v > 0)
    : Number.isSafeInteger(summary?.tileCols) && summary.tileCols > 0
      ? uniformHevcTileDimensions(ctuCols, summary.tileCols)
      : [ctuCols];

  const heightsCtu = Array.isArray(summary?.tileHeightsSb) && summary.tileHeightsSb.length > 0
    ? summary.tileHeightsSb.filter((v) => Number.isSafeInteger(v) && v > 0)
    : Number.isSafeInteger(summary?.tileRows) && summary.tileRows > 0
      ? uniformHevcTileDimensions(ctuRows, summary.tileRows)
      : [ctuRows];

  const colEdges = [0];
  let cursorX = 0;
  for (let i = 0; i < widthsCtu.length; i += 1) {
    cursorX = i === widthsCtu.length - 1 ? width : Math.min(width, cursorX + widthsCtu[i] * ctuSize);
    colEdges.push(cursorX);
  }

  const rowEdges = [0];
  let cursorY = 0;
  for (let i = 0; i < heightsCtu.length; i += 1) {
    cursorY = i === heightsCtu.length - 1 ? height : Math.min(height, cursorY + heightsCtu[i] * ctuSize);
    rowEdges.push(cursorY);
  }

  const verticalLines = [];
  for (let i = 1; i < colEdges.length - 1; i += 1) {
    if (colEdges[i] > 0 && colEdges[i] < width && verticalLines.at(-1) !== colEdges[i]) {
      verticalLines.push(colEdges[i]);
    }
  }

  const horizontalLines = [];
  for (let i = 1; i < rowEdges.length - 1; i += 1) {
    if (rowEdges[i] > 0 && rowEdges[i] < height && horizontalLines.at(-1) !== rowEdges[i]) {
      horizontalLines.push(rowEdges[i]);
    }
  }

  const tiles = [];
  for (let row = 0; row < heightsCtu.length; row += 1) {
    for (let col = 0; col < widthsCtu.length; col += 1) {
      const tileIndex = row * widthsCtu.length + col;
      const x = colEdges[col];
      const y = rowEdges[row];
      tiles.push({
        tileIndex,
        row,
        col,
        x,
        y,
        width: Math.max(0, colEdges[col + 1] - x),
        height: Math.max(0, rowEdges[row + 1] - y),
        widthCtu: widthsCtu[col],
        heightCtu: heightsCtu[row],
        widthSb: widthsCtu[col],
        heightSb: heightsCtu[row],
      });
    }
  }

  const slices = Array.isArray(summary?.slices)
    ? summary.slices.map((slice, idx) => {
      const addr = Number.isSafeInteger(slice.sliceSegmentAddress) && slice.sliceSegmentAddress >= 0
        ? slice.sliceSegmentAddress
        : 0;
      const ctuCol = addr % ctuCols;
      const ctuRow = Math.floor(addr / ctuCols);
      return {
        sliceIndex: slice.sliceIndex ?? idx,
        sliceType: slice.sliceType ?? "UNKNOWN",
        sliceSegmentAddress: addr,
        ctuCol,
        ctuRow,
        x: Math.min(width, ctuCol * ctuSize),
        y: Math.min(height, ctuRow * ctuSize),
        sliceQp: slice.sliceQp ?? null,
        obuId: slice.obuId ?? null,
        byteSize: slice.byteSize ?? null,
      };
    })
    : [];

  const tileLayout = {
    tileCols: widthsCtu.length,
    tileRows: heightsCtu.length,
    tileCount: tiles.length,
    uniformTiles: summary?.uniformTiles !== false,
    verticalLines,
    horizontalLines,
    tiles,
    slices,
  };

  return {
    ctuSize,
    ctuCols,
    ctuRows,
    tileLayout,
  };
}

/**
 * Strictly factual H.265 / HEVC rate control detector.
 * Only reports CBR / VBR / CRF / CQP / ABR when explicitly signaled in SPS VUI HRD
 * (`cbr_flag === 1`) or encoder SEI (`rc=crf/abr/cqp/cbr/vbr`). Otherwise returns `"Unknown"`.
 */
export function detectHevcRateControl(report) {
  const nodes = Array.isArray(report?.syntaxNodes) ? report.syntaxNodes : [];
  const obus = Array.isArray(report?.obus) ? report.obus : [];

  const findVal = (pathName) => nodes.find((n) => n.path === pathName)?.value;

  const vuiTimingPresent = findVal("sps.vui.vui_timing_info_present_flag") === 1;
  const vpsTimingPresent = findVal("vps.vps_timing_info_present_flag") === 1;
  const timingPresent = vuiTimingPresent || vpsTimingPresent;
  const numUnitsInTick = findVal("sps.vui.vui_num_units_in_tick") ?? findVal("vps.vps_num_units_in_tick") ?? null;
  const timeScale = findVal("sps.vui.vui_time_scale") ?? findVal("vps.vps_time_scale") ?? null;
  const hrdPresent = findVal("sps.vui.vui_hrd_parameters_present_flag") === 1;

  const cbrNodes = nodes.filter(
    (n) => typeof n.path === "string" && (n.path === "sps.vui.hrd.cbr_flag" || /^sps\.vui\.hrd\.(nal|vcl)_sub_layer\[\d+\]\.cbr_flag\[\d+\]$/.test(n.path)),
  );
  const hrdCbrFlag = cbrNodes.some((n) => n.value === 1);

  const seiTexts = [];
  for (const node of nodes) {
    if (typeof node.path === "string" && node.path.endsWith(".user_data_text") && typeof node.value === "string") {
      seiTexts.push(node.value);
    }
  }
  for (const obu of obus) {
    const text = obu.metadataSummary?.userDataText;
    if (typeof text === "string" && text && !seiTexts.includes(text)) {
      seiTexts.push(text);
    }
  }

  let mode = "Unknown";
  let source = null;
  let encoder = null;
  const details = {};

  for (const text of seiTexts) {
    if (/x265/i.test(text) && !encoder) {
      encoder = "x265";
    }
    const rcMatch = text.match(/\brc=(crf|abr|cqp|cbr|vbr)\b/i);
    if (rcMatch) {
      const token = rcMatch[1].toUpperCase();
      mode = token;
      source = `SEI user_data_unregistered (rc=${rcMatch[1].toLowerCase()})`;
      const crfMatch = text.match(/\bcrf=([0-9]+(?:\.[0-9]+)?)/i);
      const qpMatch = text.match(/\bqp=([0-9]+(?:\.[0-9]+)?)/i);
      const bitrateMatch = text.match(/\bbitrate=([0-9]+)/i);
      const vbvMaxMatch = text.match(/\bvbv-maxrate=([0-9]+)/i);
      const vbvBufMatch = text.match(/\bvbv-bufsize=([0-9]+)/i);
      if (crfMatch) details.crf = Number(crfMatch[1]);
      if (qpMatch) details.qp = Number(qpMatch[1]);
      if (bitrateMatch) details.bitrateKbps = Number(bitrateMatch[1]);
      if (vbvMaxMatch) details.vbvMaxrateKbps = Number(vbvMaxMatch[1]);
      if (vbvBufMatch) details.vbvBufsizeKbits = Number(vbvBufMatch[1]);
      break;
    }
  }

  if (hrdCbrFlag) {
    mode = "CBR";
    source = source ? `${source} + SPS VUI HRD (cbr_flag=1)` : "SPS VUI HRD (cbr_flag=1)";
  }

  const timingTags = [];
  if (timingPresent) {
    if (numUnitsInTick && timeScale) {
      const fps = timeScale / numUnitsInTick;
      timingTags.push(Number.isFinite(fps) ? `${fps.toFixed(2).replace(/\.00$/, "")} fps VUI` : "VUI timing");
    } else {
      timingTags.push("VUI timing");
    }
  }
  if (hrdPresent) {
    timingTags.push(hrdCbrFlag ? "HRD (CBR)" : "HRD");
  }
  const hasBufferingPeriod = obus.some((o) => o.metadataSummary?.hasBufferingPeriod);
  const hasPicTiming = obus.some((o) => o.metadataSummary?.hasPicTiming);
  if (hasBufferingPeriod) timingTags.push("SEI buffering_period");
  if (hasPicTiming) timingTags.push("SEI pic_timing");

  return {
    mode,
    rateControlMode: mode,
    explicit: mode !== "Unknown",
    source,
    encoder,
    hrdPresent,
    cbrFlag: hrdCbrFlag ? 1 : (cbrNodes.length > 0 ? 0 : null),
    timingPresent,
    timingHrdSummary: timingTags.length > 0 ? timingTags.join(" · ") : "Not present",
    details,
  };
}
