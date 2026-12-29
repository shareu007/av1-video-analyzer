/**
 * H.264 / AVC Inspector model, 16x16 Macroblock slice grid layout,
 * and strictly factual rate-control detector for OpenVideoAnalyzer.
 */

const H264_PROFILE_NAMES = Object.freeze({
  44: "CAVLC 4:4:4 Intra",
  66: "Baseline",
  77: "Main",
  83: "Scalable Baseline",
  86: "Scalable High",
  88: "Extended",
  100: "High",
  110: "High 10",
  118: "Multiview High",
  122: "High 4:2:2",
  128: "Stereo High",
  134: "MFC High",
  138: "Multiview Depth High",
  144: "High 4:4:4",
  244: "High 4:4:4 Predictive",
});

const H264_CHROMA_LABELS = Object.freeze({
  0: "4:0:0 (Monochrome)",
  1: "4:2:0",
  2: "4:2:2",
  3: "4:4:4",
});

const H264_NALU_LABELS = Object.freeze({
  1: "Coded slice (non-IDR)",
  2: "Coded slice data partition A",
  3: "Coded slice data partition B",
  4: "Coded slice data partition C",
  5: "Coded slice (IDR)",
  6: "SEI",
  7: "SPS",
  8: "PPS",
  9: "Access unit delimiter",
  10: "End of sequence",
  11: "End of stream",
  12: "Filler data",
  13: "SPS extension",
  14: "Prefix NAL unit",
  15: "Subset SPS",
});

const SPS_GROUP_ORDER = Object.freeze([
  "Basic & Profile",
  "Dimensions & Cropping",
  "POC & References",
  "VUI & HRD",
]);

const PPS_GROUP_ORDER = Object.freeze([
  "Entropy & Coding",
  "Quantization",
  "Deblocking & Weights",
]);

const SLICE_GROUP_ORDER = Object.freeze([
  "Slice & Frame",
  "References & Marking",
  "Quantization & Deblocking",
]);

function formatProfileName(profileIdc, constraintSet1 = 0, constraintSet3 = 0) {
  if (profileIdc === 66 && constraintSet1) return "Constrained Baseline";
  if (profileIdc === 100 && constraintSet3) return "Constrained High";
  if (profileIdc === 110 && constraintSet3) return "High 10 Intra";
  if (profileIdc === 122 && constraintSet3) return "High 4:2:2 Intra";
  if (profileIdc === 244 && constraintSet3) return "High 4:4:4 Intra";
  return H264_PROFILE_NAMES[profileIdc] ?? (Number.isInteger(profileIdc) ? `Profile ${profileIdc}` : "Unknown");
}

function formatLevel(levelIdc, profileIdc = null, constraintSet3 = 0) {
  if (!Number.isInteger(levelIdc) || levelIdc <= 0) return null;
  if (levelIdc === 11 && constraintSet3 && (profileIdc === 66 || profileIdc === 77 || profileIdc === 88)) {
    return "1b";
  }
  if (levelIdc === 9) return "1b";
  return `${Math.floor(levelIdc / 10)}.${levelIdc % 10}`;
}

function buildNodesByObu(report) {
  const map = new Map();
  for (const node of report?.syntaxNodes ?? []) {
    if (!map.has(node.obuId)) map.set(node.obuId, []);
    map.get(node.obuId).push(node);
  }
  return map;
}

function nodeValue(nodes, path) {
  return nodes.find((n) => n.path === path)?.value;
}

function stripPrefix(path, prefix) {
  return String(path).startsWith(prefix) ? String(path).slice(prefix.length) : String(path);
}

function formatCodingLabel(node) {
  if (!node) return "";
  if (node.coding === "inferred") return "inferred";
  const bitLen = node.bitRange?.length ?? node.bitRange?.lengthBits ?? 0;
  if (node.coding && bitLen > 0) return `${node.coding} · ${bitLen}b`;
  return node.coding ?? "";
}

function formatRowValue(node) {
  const { path, value } = node;
  if (path === "sps.profile_idc" && Number.isInteger(value)) {
    return `${value} (${H264_PROFILE_NAMES[value] ?? "Unknown"})`;
  }
  if (path === "sps.level_idc" && Number.isInteger(value)) {
    const lvl = formatLevel(value);
    return lvl ? `${value} (Level ${lvl})` : String(value);
  }
  if (path === "sps.chroma_format_idc" && Number.isInteger(value)) {
    return `${value} (${H264_CHROMA_LABELS[value] ?? "Unknown"})`;
  }
  if (path === "pps.entropy_coding_mode_flag") {
    return value ? "1 (CABAC)" : "0 (CAVLC)";
  }
  if (path === "nal_header.nal_unit_type" && Number.isInteger(value)) {
    return `${value} (${H264_NALU_LABELS[value] ?? "Unknown"})`;
  }
  if (path === "slice_header.disable_deblocking_filter_idc") {
    const names = { 0: "enabled", 1: "disabled", 2: "disabled across slices" };
    return names[value] ? `${value} (${names[value]})` : String(value);
  }
  if (value === null || value === undefined) return "n/a";
  return String(value);
}

function toRow(node, prefix, selectedNodeId) {
  return {
    nodeId: node.nodeId,
    path: node.path,
    label: stripPrefix(node.path, prefix),
    value: node.value,
    formattedValue: formatRowValue(node),
    coding: node.coding ?? "",
    codingLabel: formatCodingLabel(node),
    bitRange: node.bitRange ?? null,
    byteRange: node.byteRange ?? null,
    selected: selectedNodeId !== null && node.nodeId === selectedNodeId,
  };
}

function classifySpsGroup(path) {
  const tail = stripPrefix(path, "sps.");
  if (tail.startsWith("vui_parameters_present_flag") || tail.startsWith("vui.")) {
    return "VUI & HRD";
  }
  if (
    /^(pic_width_in_mbs_minus1|pic_height_in_map_units_minus1|frame_mbs_only_flag|mb_adaptive_frame_field_flag|direct_8x8_inference_flag|frame_cropping_flag|frame_crop_|frame_width|frame_height)/.test(
      tail,
    )
  ) {
    return "Dimensions & Cropping";
  }
  if (
    /^(log2_max_frame_num_minus4|pic_order_cnt_type|log2_max_pic_order_cnt_lsb_minus4|delta_pic_order_always_zero_flag|offset_for_|num_ref_frames_in_pic_order_cnt_cycle|max_num_ref_frames|gaps_in_frame_num_value_allowed_flag)/.test(
      tail,
    )
  ) {
    return "POC & References";
  }
  return "Basic & Profile";
}

function classifyPpsGroup(path) {
  const tail = stripPrefix(path, "pps.");
  if (/^(pic_init_qp|pic_init_qs|chroma_qp_index_offset|second_chroma_qp_index_offset)/.test(tail)) {
    return "Quantization";
  }
  if (/^(weighted_pred_flag|weighted_bipred_idc|deblocking_filter_control_present_flag)/.test(tail)) {
    return "Deblocking & Weights";
  }
  return "Entropy & Coding";
}

function classifySliceGroup(path) {
  const tail = stripPrefix(path, "slice_header.");
  if (
    /^(slice_qp_delta|slice_qp|sp_for_switch_flag|slice_qs_delta|disable_deblocking_filter_idc|slice_alpha_c0_offset_div2|slice_beta_offset_div2)/.test(
      tail,
    )
  ) {
    return "Quantization & Deblocking";
  }
  if (
    /^(num_ref_idx_|ref_pic_list_modification|pred_weight_table\.|dec_ref_pic_marking\.)/.test(tail)
  ) {
    return "References & Marking";
  }
  return "Slice & Frame";
}

function groupRows(nodes, prefix, classifier, groupOrder, selectedNodeId) {
  const buckets = new Map(groupOrder.map((title) => [title, []]));
  for (const node of nodes) {
    if (!String(node.path).startsWith(prefix)) continue;
    const groupTitle = classifier(node.path);
    if (!buckets.has(groupTitle)) buckets.set(groupTitle, []);
    buckets.get(groupTitle).push(toRow(node, prefix, selectedNodeId));
  }
  const groups = [];
  for (const [title, rows] of buckets.entries()) {
    if (rows.length > 0) groups.push({ title, rows });
  }
  return groups;
}

function resolveActiveUnits(report, obu) {
  const obus = report?.obus ?? [];
  const frames = report?.frames ?? [];
  const targetObu = obu ?? obus.find((item) => [1, 2, 5].includes(item.type?.code)) ?? obus[0] ?? null;

  if (!targetObu) {
    return {
      naluObu: null,
      frame: null,
      spsObu: null,
      ppsObu: null,
      seiObus: [],
      sliceObu: null,
      frameSliceObus: [],
    };
  }

  const frame = targetObu.frameId !== null && targetObu.frameId !== undefined
    ? (frames.find((f) => f.frameId === targetObu.frameId) ?? null)
    : null;
  const frameObuIdSet = new Set(frame?.obuIds ?? []);
  const frameObus = frame ? obus.filter((item) => frameObuIdSet.has(item.obuId)) : [];
  const frameSliceObus = frameObus.filter(
    (item) => item.sliceHeaderSummary || [1, 2, 5].includes(item.type?.code),
  );

  const sliceObu = targetObu.sliceHeaderSummary || [1, 2, 5].includes(targetObu.type?.code)
    ? targetObu
    : (frameSliceObus[0] ?? null);

  // Resolve active PPS
  let ppsObu = targetObu.type?.code === 8 ? targetObu : null;
  const targetPpsId = sliceObu?.sliceHeaderSummary?.ppsId ?? frame?.headerSummary?.ppsId ?? null;
  if (!ppsObu) {
    for (let i = obus.length - 1; i >= 0; i -= 1) {
      const candidate = obus[i];
      if (candidate.type?.code !== 8 || candidate.obuId > targetObu.obuId) continue;
      if (targetPpsId === null || candidate.ppsSummary?.ppsId === targetPpsId) {
        ppsObu = candidate;
        break;
      }
    }
    if (!ppsObu) {
      ppsObu =
        obus.find(
          (item) =>
            item.type?.code === 8
            && (targetPpsId === null || item.ppsSummary?.ppsId === targetPpsId),
        )
        ?? obus.find((item) => item.type?.code === 8)
        ?? null;
    }
  }

  // Resolve active SPS
  let spsObu = targetObu.type?.code === 7 ? targetObu : null;
  const targetSpsId =
    ppsObu?.ppsSummary?.spsId
    ?? sliceObu?.sliceHeaderSummary?.spsId
    ?? frame?.headerSummary?.spsId
    ?? null;
  if (!spsObu) {
    const upperBoundId = ppsObu ? Math.max(ppsObu.obuId, targetObu.obuId) : targetObu.obuId;
    for (let i = obus.length - 1; i >= 0; i -= 1) {
      const candidate = obus[i];
      if (candidate.type?.code !== 7 || candidate.obuId > upperBoundId) continue;
      if (targetSpsId === null || candidate.spsSummary?.spsId === targetSpsId) {
        spsObu = candidate;
        break;
      }
    }
    if (!spsObu) {
      spsObu =
        obus.find(
          (item) =>
            item.type?.code === 7
            && (targetSpsId === null || item.spsSummary?.spsId === targetSpsId),
        )
        ?? obus.find((item) => item.type?.code === 7)
        ?? null;
    }
  }

  // Resolve relevant SEI units (current SEI, same-frame SEIs, or preceding stream SEIs)
  const frameSeis = frameObus.filter((item) => item.type?.code === 6);
  let seiObus;
  if (targetObu.type?.code === 6) {
    seiObus = [targetObu];
  } else if (frameSeis.length > 0) {
    seiObus = frameSeis;
  } else {
    seiObus = obus.filter((item) => item.type?.code === 6 && item.obuId <= targetObu.obuId).slice(-4);
    if (seiObus.length === 0) {
      seiObus = obus.filter((item) => item.type?.code === 6).slice(0, 4);
    }
  }

  return { naluObu: targetObu, frame, spsObu, ppsObu, seiObus, sliceObu, frameSliceObus };
}

function buildSpsBadge(spsObu, spsNodes, ppsObu) {
  const sps = spsObu?.spsSummary ?? null;
  const profileIdc = sps?.profileIdc ?? nodeValue(spsNodes, "sps.profile_idc");
  const cSet1 = sps?.constraintSetFlags?.[1] ?? nodeValue(spsNodes, "sps.constraint_set1_flag") ?? 0;
  const cSet3 = sps?.constraintSetFlags?.[3] ?? nodeValue(spsNodes, "sps.constraint_set3_flag") ?? 0;
  const levelIdc = sps?.levelIdc ?? nodeValue(spsNodes, "sps.level_idc");
  const width = sps?.frameWidth ?? nodeValue(spsNodes, "sps.frame_width");
  const height = sps?.frameHeight ?? nodeValue(spsNodes, "sps.frame_height");
  const bitDepth = sps?.bitDepth ?? ((nodeValue(spsNodes, "sps.bit_depth_luma_minus8") ?? 0) + 8);
  const chromaFormat =
    sps?.chromaFormat ?? H264_CHROMA_LABELS[nodeValue(spsNodes, "sps.chroma_format_idc") ?? 1] ?? "4:2:0";
  const entropy = ppsObu?.ppsSummary?.entropyCoding ?? null;

  const parts = [];
  if (Number.isInteger(profileIdc)) {
    const pName = formatProfileName(profileIdc, cSet1, cSet3);
    const lvl = formatLevel(levelIdc, profileIdc, cSet3);
    parts.push(lvl ? `${pName} L${lvl}` : pName);
  }
  if (Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0) {
    parts.push(`${width}×${height}`);
  }
  if (Number.isInteger(bitDepth)) parts.push(`${bitDepth}-bit`);
  if (chromaFormat) parts.push(chromaFormat.replace(/\s*\(.*\)$/u, ""));
  if (entropy) parts.push(entropy);

  return parts.join(" · ");
}

function buildPpsBadge(ppsObu, ppsNodes) {
  const pps = ppsObu?.ppsSummary ?? null;
  const entropy = pps?.entropyCoding
    ?? (nodeValue(ppsNodes, "pps.entropy_coding_mode_flag") ? "CABAC" : "CAVLC");
  const initQp = pps?.initQp ?? nodeValue(ppsNodes, "pps.pic_init_qp");
  const weightedPred = pps?.weightedPredFlag ?? nodeValue(ppsNodes, "pps.weighted_pred_flag");
  const transform8x8 = pps?.transform8x8ModeFlag ?? nodeValue(ppsNodes, "pps.transform_8x8_mode_flag");

  const parts = [];
  if (pps?.ppsId !== undefined) parts.push(`PPS #${pps.ppsId}`);
  if (entropy) parts.push(entropy);
  if (Number.isInteger(initQp)) parts.push(`Init QP ${initQp}`);
  if (weightedPred) parts.push("Weighted Pred");
  if (transform8x8) parts.push("8×8 Transform");
  return parts.join(" · ");
}

function buildSliceBadge(sliceObu, sliceNodes, frame, frameSliceObus) {
  const slice = sliceObu?.sliceHeaderSummary ?? null;
  const qp = slice?.sliceQp ?? nodeValue(sliceNodes, "slice_header.slice_qp");
  const isIdr = sliceObu?.header?.nalUnitType === 5;
  const typeName = isIdr
    ? "IDR"
    : (slice?.sliceTypeName ?? nodeValue(sliceNodes, "slice_header.slice_type_name") ?? null);
  const sliceCount = frame?.headerSummary?.slices?.length ?? frameSliceObus.length;

  const parts = [];
  if (Number.isInteger(qp)) parts.push(`QP ${qp}`);
  if (typeName) parts.push(`${typeName}-slice`);
  if (sliceCount > 1) parts.push(`${sliceCount} slices`);
  else if (sliceCount === 1) parts.push("1 slice");
  if (Number.isInteger(slice?.frameNum)) parts.push(`frame_num ${slice.frameNum}`);
  return parts.join(" · ");
}

/**
 * Builds the top-down H.264 / AVC Inspector model for the selected NALU / frame.
 * Omits VPS (not present in H.264) and structures SPS, PPS, SEI, Slice Header,
 * and NALU Header sections with summary badges and grouped syntax rows.
 */
export function buildH264InspectorModel(report, obu = null, selectedNode = null) {
  const selectedNodeId = selectedNode?.nodeId ?? null;
  const nodesByObu = buildNodesByObu(report);
  const { naluObu, frame, spsObu, ppsObu, seiObus, sliceObu, frameSliceObus } = resolveActiveUnits(
    report,
    obu,
  );

  const sections = [];
  const spsNodes = spsObu ? (nodesByObu.get(spsObu.obuId) ?? []) : [];
  const ppsNodes = ppsObu ? (nodesByObu.get(ppsObu.obuId) ?? []) : [];
  const sliceNodes = sliceObu ? (nodesByObu.get(sliceObu.obuId) ?? []) : [];
  const naluNodes = naluObu ? (nodesByObu.get(naluObu.obuId) ?? []) : [];

  const headerBadge = spsObu ? buildSpsBadge(spsObu, spsNodes, ppsObu) : "";
  const sliceBadge = sliceObu ? buildSliceBadge(sliceObu, sliceNodes, frame, frameSliceObus) : "";

  if (spsObu) {
    sections.push({
      id: "sps",
      title: "SPS (Sequence Parameter Set)",
      obuId: spsObu.obuId,
      byteRange: spsObu.byteRange ?? null,
      badge: headerBadge,
      groups: groupRows(spsNodes, "sps.", classifySpsGroup, SPS_GROUP_ORDER, selectedNodeId),
    });
  }

  if (ppsObu) {
    sections.push({
      id: "pps",
      title: "PPS (Picture Parameter Set)",
      obuId: ppsObu.obuId,
      byteRange: ppsObu.byteRange ?? null,
      badge: buildPpsBadge(ppsObu, ppsNodes),
      groups: groupRows(ppsNodes, "pps.", classifyPpsGroup, PPS_GROUP_ORDER, selectedNodeId),
    });
  }

  if (seiObus.length > 0) {
    const seiMessages = [];
    const seiGroups = [];
    const payloadNames = [];
    for (const seiObu of seiObus) {
      const seiNodes = (nodesByObu.get(seiObu.obuId) ?? []).filter((n) =>
        String(n.path).startsWith("sei."),
      );
      const summary = seiObu.metadataSummary ?? null;
      if (summary?.metadataTypeName) payloadNames.push(summary.metadataTypeName);
      if (Array.isArray(summary?.messages)) {
        seiMessages.push(...summary.messages);
      }
      if (seiNodes.length > 0) {
        seiGroups.push({
          title: summary?.metadataTypeName
            ? `SEI #${seiObu.obuId} (${summary.metadataTypeName})`
            : `SEI #${seiObu.obuId}`,
          rows: seiNodes.map((n) => toRow(n, "sei.", selectedNodeId)),
        });
      }
    }
    const uniqueNames = [...new Set(payloadNames)];
    sections.push({
      id: "sei",
      title: "SEI (Supplemental Enhancement Information)",
      obuId: seiObus[0].obuId,
      obuIds: seiObus.map((item) => item.obuId),
      badge: uniqueNames.length > 0 ? uniqueNames.join(", ") : `${seiObus.length} SEI unit(s)`,
      messages: seiMessages,
      groups: seiGroups,
    });
  }

  if (sliceObu) {
    sections.push({
      id: "slice_header",
      title: "Slice Header",
      obuId: sliceObu.obuId,
      byteRange: sliceObu.byteRange ?? null,
      badge: sliceBadge,
      groups: groupRows(
        sliceNodes,
        "slice_header.",
        classifySliceGroup,
        SLICE_GROUP_ORDER,
        selectedNodeId,
      ),
    });
  }

  if (naluObu) {
    const headerRows = naluNodes
      .filter((n) => String(n.path).startsWith("nal_header."))
      .map((n) => toRow(n, "nal_header.", selectedNodeId));
    const typeCode = naluObu.header?.nalUnitType ?? naluObu.type?.code;
    const typeLabel = H264_NALU_LABELS[typeCode] ?? naluObu.type?.name ?? "Unknown";
    const nri = naluObu.header?.nalRefIdc;
    const naluBadge = [
      `Type ${typeCode ?? "?"} (${typeLabel})`,
      Number.isInteger(nri) ? `NRI ${nri}` : null,
      naluObu.byteRange?.length !== undefined ? `${naluObu.byteRange.length} B` : null,
    ]
      .filter(Boolean)
      .join(" · ");

    sections.push({
      id: "nalu_header",
      title: "NALU Header",
      obuId: naluObu.obuId,
      byteRange: naluObu.headerRange ?? naluObu.byteRange ?? null,
      badge: naluBadge,
      groups: headerRows.length > 0 ? [{ title: "NALU Header", rows: headerRows }] : [],
    });
  }

  return {
    codec: "h264",
    activeUnits: {
      spsObu,
      ppsObu,
      seiObus,
      sliceObu,
      naluObu,
    },
    headerBadge,
    sliceBadge,
    sections,
  };
}

/**
 * Computes the 16x16 Macroblock grid and multi-slice boundary paths for H.264
 * Frame Preview Partition mode.
 */
export function computeH264SliceGridLayout(summary, width, height) {
  const frameWidth = Number.isFinite(width) && width > 0 ? width : summary?.frameWidth;
  const frameHeight = Number.isFinite(height) && height > 0 ? height : summary?.frameHeight;
  if (!(frameWidth > 0) || !(frameHeight > 0)) return null;

  const mbSize = 16;
  const mbCols = Number.isSafeInteger(summary?.mbCols) && summary.mbCols > 0
    ? summary.mbCols
    : Math.max(1, Math.ceil(frameWidth / mbSize));
  const mbRows = Number.isSafeInteger(summary?.mbRows) && summary.mbRows > 0
    ? summary.mbRows
    : Math.max(1, Math.ceil(frameHeight / mbSize));
  const totalMbs = mbCols * mbRows;

  const rawSlices = Array.isArray(summary?.slices) && summary.slices.length > 0
    ? [...summary.slices].sort((a, b) => (a.firstMbInSlice ?? 0) - (b.firstMbInSlice ?? 0))
    : [
        {
          sliceIndex: 0,
          sliceType: summary?.frameTypeName ?? "I",
          firstMbInSlice: 0,
          sliceQp: summary?.baseQp ?? null,
          obuId: null,
          byteSize: null,
        },
      ];

  const slices = [];
  for (let i = 0; i < rawSlices.length; i += 1) {
    const item = rawSlices[i];
    const firstMb = Math.max(0, Math.min(totalMbs - 1, Math.trunc(item.firstMbInSlice ?? 0)));
    const nextFirstMb = i + 1 < rawSlices.length
      ? Math.max(firstMb + 1, Math.min(totalMbs, Math.trunc(rawSlices[i + 1].firstMbInSlice ?? totalMbs)))
      : totalMbs;
    const endMb = Math.max(firstMb, nextFirstMb - 1);
    const startRow = Math.floor(firstMb / mbCols);
    const startCol = firstMb % mbCols;
    const endRow = Math.floor(endMb / mbCols);
    const endCol = endMb % mbCols;

    slices.push({
      sliceIndex: item.sliceIndex ?? i,
      label: `S${item.sliceIndex ?? i}`,
      sliceType: item.sliceType ?? summary?.frameTypeName ?? "P",
      sliceQp: item.sliceQp ?? summary?.baseQp ?? null,
      obuId: item.obuId ?? null,
      firstMb,
      endMb,
      mbCount: endMb - firstMb + 1,
      startRow,
      startCol,
      endRow,
      endCol,
      x: startCol * mbSize,
      y: startRow * mbSize,
      byteSize: item.byteSize ?? null,
    });
  }

  const boundaryPaths = [];
  for (let i = 1; i < slices.length; i += 1) {
    const slice = slices[i];
    const yTop = Math.min(frameHeight, slice.startRow * mbSize);
    const yBottom = Math.min(frameHeight, (slice.startRow + 1) * mbSize);
    const xStep = Math.min(frameWidth, slice.startCol * mbSize);

    if (slice.startCol === 0) {
      boundaryPaths.push({
        sliceIndex: slice.sliceIndex,
        firstMb: slice.firstMb,
        points: [
          { x: 0, y: yTop },
          { x: frameWidth, y: yTop },
        ],
        segments: [{ x1: 0, y1: yTop, x2: frameWidth, y2: yTop }],
      });
    } else {
      boundaryPaths.push({
        sliceIndex: slice.sliceIndex,
        firstMb: slice.firstMb,
        points: [
          { x: 0, y: yBottom },
          { x: xStep, y: yBottom },
          { x: xStep, y: yTop },
          { x: frameWidth, y: yTop },
        ],
        segments: [
          { x1: 0, y1: yBottom, x2: xStep, y2: yBottom },
          { x1: xStep, y1: yBottom, x2: xStep, y2: yTop },
          { x1: xStep, y1: yTop, x2: frameWidth, y2: yTop },
        ],
      });
    }
  }

  return {
    mbSize,
    mbCols,
    mbRows,
    totalMbs,
    frameWidth,
    frameHeight,
    slices,
    boundaryPaths,
  };
}

function parseX264RateControlFromText(text) {
  if (typeof text !== "string" || text.length === 0) return null;
  const rcMatch = /\brc=([a-z0-9_-]+)/iu.exec(text);
  if (!rcMatch) return null;

  const rawRc = rcMatch[1].toLowerCase();
  const crfMatch = /\bcrf=([0-9]+(?:\.[0-9]+)?)/iu.exec(text);
  const qpMatch = /\bqp=([0-9]+)/iu.exec(text);
  const bitrateMatch = /\bbitrate=([0-9]+)/iu.exec(text);
  const vbvMaxMatch = /\bvbv_maxrate=([0-9]+)/iu.exec(text);
  const vbvBufMatch = /\bvbv_bufsize=([0-9]+)/iu.exec(text);

  const parameters = {
    rc: rawRc,
    crf: crfMatch ? Number(crfMatch[1]) : null,
    qp: qpMatch ? Number(qpMatch[1]) : null,
    bitrateKbps: bitrateMatch ? Number(bitrateMatch[1]) : null,
    vbvMaxrateKbps: vbvMaxMatch ? Number(vbvMaxMatch[1]) : null,
    vbvBufsizeKbits: vbvBufMatch ? Number(vbvBufMatch[1]) : null,
  };

  let mode = null;
  if (rawRc === "crf") mode = "CRF";
  else if (rawRc === "cbr") mode = "CBR";
  else if (rawRc === "abr") mode = "ABR";
  else if (rawRc === "cqp") mode = "CQP";
  else if (rawRc === "2pass") mode = "VBR (2-pass)";

  if (!mode) return null;
  return {
    mode,
    rawRc,
    evidence: `SEI user_data_unregistered declares rc=${rawRc}`,
    parameters,
  };
}

/**
 * Strictly factual H.264 rate-control detector.
 * Only reports CRF/CBR/ABR/CQP/VBR (2-pass) when explicitly declared in SPS VUI HRD
 * (`cbr_flag === 1`) or x264 `user_data_unregistered` SEI options (`rc=...`).
 * Never guesses from frame size variance or `cbr_flag === 0`; returns `"Unknown"` otherwise.
 */
export function detectH264RateControl(report) {
  const obus = report?.obus ?? [];
  const syntaxNodes = report?.syntaxNodes ?? [];

  let hrdPresent = false;
  let cbrFlag = null;
  let hrdBitrateBps = null;
  let hrdCpbSizeBits = null;
  let timingInfo = null;

  // 1. Inspect SPS VUI timing & HRD parameters
  for (const obu of obus) {
    if (obu.type?.code !== 7) continue;
    const vui = obu.spsSummary?.vui ?? null;
    if (!vui) continue;
    if (vui.timingInfoPresentFlag) {
      const fps =
        vui.numUnitsInTick > 0 && vui.timeScale > 0
          ? vui.timeScale / (2 * vui.numUnitsInTick)
          : null;
      timingInfo = {
        present: true,
        numUnitsInTick: vui.numUnitsInTick,
        timeScale: vui.timeScale,
        fixedFrameRateFlag: vui.fixedFrameRateFlag,
        fps,
      };
    }
    const hrd = vui.nalHrd ?? vui.vclHrd ?? null;
    if (vui.nalHrdParametersPresentFlag || vui.vclHrdParametersPresentFlag || hrd) {
      hrdPresent = true;
      if (hrd) {
        if (cbrFlag !== 1) cbrFlag = hrd.cbrFlag ?? null;
        if (hrdBitrateBps === null && Number.isFinite(hrd.bitRateBps)) {
          hrdBitrateBps = hrd.bitRateBps;
        }
        if (hrdCpbSizeBits === null && Number.isFinite(hrd.cpbSizeBits)) {
          hrdCpbSizeBits = hrd.cpbSizeBits;
        }
      }
    }
  }

  // Fallback to syntaxNodes if spsSummary was stripped or reconstructed
  if (!hrdPresent) {
    const cbrNode = syntaxNodes.find(
      (n) => n.path === "sps.vui.nal_hrd.cbr_flag[0]" || n.path === "sps.vui.vcl_hrd.cbr_flag[0]",
    );
    if (cbrNode) {
      hrdPresent = true;
      cbrFlag = cbrNode.value;
    }
  }
  if (!timingInfo) {
    const numUnits = syntaxNodes.find((n) => n.path === "sps.vui.num_units_in_tick")?.value;
    const timeScale = syntaxNodes.find((n) => n.path === "sps.vui.time_scale")?.value;
    const fixedRate = syntaxNodes.find((n) => n.path === "sps.vui.fixed_frame_rate_flag")?.value;
    if (Number.isInteger(numUnits) && Number.isInteger(timeScale)) {
      timingInfo = {
        present: true,
        numUnitsInTick: numUnits,
        timeScale,
        fixedFrameRateFlag: fixedRate ?? null,
        fps: numUnits > 0 && timeScale > 0 ? timeScale / (2 * numUnits) : null,
      };
    }
  }

  // 2. Inspect SEI user_data_unregistered text for explicit x264 rc=... declarations
  let seiDetection = null;
  for (const obu of obus) {
    if (obu.type?.code !== 6) continue;
    const texts = [];
    if (typeof obu.metadataSummary?.text === "string") texts.push(obu.metadataSummary.text);
    for (const msg of obu.metadataSummary?.messages ?? []) {
      if (typeof msg.text === "string") texts.push(msg.text);
    }
    for (const text of texts) {
      const parsed = parseX264RateControlFromText(text);
      if (parsed) {
        seiDetection = parsed;
        break;
      }
    }
    if (seiDetection) break;
  }

  if (!seiDetection) {
    for (const node of syntaxNodes) {
      if (!String(node.path).endsWith(".user_data_text")) continue;
      const parsed = parseX264RateControlFromText(node.value);
      if (parsed) {
        seiDetection = parsed;
        break;
      }
    }
  }

  // 3. Strictly factual mode determination (zero guessing)
  let rateControlMode = "Unknown";
  let source = null;
  let evidence = null;
  let parameters = null;

  if (seiDetection) {
    if (seiDetection.rawRc === "abr" && cbrFlag === 1) {
      rateControlMode = "CBR";
      source = "vui_hrd";
      evidence = "SPS VUI HRD sets cbr_flag=1";
      parameters = seiDetection.parameters;
    } else {
      rateControlMode = seiDetection.mode;
      source = "sei_x264";
      evidence = seiDetection.evidence;
      parameters = seiDetection.parameters;
    }
  } else if (cbrFlag === 1) {
    rateControlMode = "CBR";
    source = "vui_hrd";
    evidence = "SPS VUI HRD sets cbr_flag=1";
  }

  return {
    rateControlMode,
    source,
    evidence,
    parameters,
    hrdPresent,
    cbrFlag,
    hrdBitrateBps,
    hrdCpbSizeBits,
    timingInfo,
  };
}
