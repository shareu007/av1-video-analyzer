import { motionVectorToPixels } from "./block-renderer.js";

// Fixed AV1 prediction-reference identifiers. These are not the eight physical
// DPB indices: the selected header maps each identifier to one of those slots.
export const REFERENCE_NAMES = Object.freeze(["LAST", "LAST2", "LAST3", "GOLDEN", "BWDREF", "ALTREF2", "ALTREF"]);

// AV1 named reference groups, not the source packet's position on the timeline.
export function referenceDirection(reference) {
  return !Number.isInteger(reference) || reference < 1 || reference > 7 ? null : reference <= 4 ? "forward" : "backward";
}

function bindingDirection(binding) {
  return binding?.direction ?? referenceDirection(binding?.reference);
}

export function referenceUsageTone(bindings, usage) {
  const directions = new Set((bindings ?? []).filter((entry) => usage?.counts?.[entry.reference] > 0)
    .map(bindingDirection).filter(Boolean));
  return directions.size > 1 ? "mixed" : [...directions][0] ?? null;
}

// A packet may hold both forward- and backward-group source pictures. Keep
// their arrows separate even when they terminate at the same timeline card.
export function referenceTimelineTargets(targets, referenceState, usage) {
  const display = Boolean(referenceState?.summary?.showExistingFrame);
  return targets.flatMap((target) => {
    const bindings = (referenceState?.bindings ?? []).filter((entry) => entry.frameId === target.frameId);
    const groups = display ? ["display"] : [...new Set(bindings.map((entry) => bindingDirection(entry) ?? "unknown"))];
    if (!groups.length) groups.push("unknown");
    return groups.map((direction) => {
      const entries = display ? bindings : bindings.filter((entry) => (bindingDirection(entry) ?? "unknown") === direction);
      const listOnly = entries.some((entry) => entry.reference == null) && Boolean(usage?.listCounts);
      const listUsed = listOnly && Boolean(usage.listCounts[direction === "backward" ? 1 : 0]);
      return { ...target, direction, bindings: entries,
        used: display || (!listOnly && entries.some((entry) => usage?.counts?.[entry.reference] > 0)),
        listUsed,
        verified: Boolean(usage && !usage.unknownBlocks && entries.length && !listOnly && entries.every(bindingDirection)),
      };
    });
  });
}

function detectReportCodec(report) {
  const raw = String(report?.source?.codec ?? report?.container?.codec ?? "av1").trim().toLowerCase();
  if (raw === "h264" || raw === "avc" || raw === "avc1" || raw === "avc3" || raw === "v_mpeg4/iso/avc") return "h264";
  if (raw === "hevc" || raw === "h265" || raw === "hvc1" || raw === "hev1" || raw === "v_mpegh/iso/hevc") return "hevc";
  if (raw === "vp9" || raw === "vp90" || raw === "vp09" || raw === "v_vp9") return "vp9";
  return "av1";
}

export function namedReferenceBindings(referenceState) {
  const summary = referenceState?.summary;
  const inactive = summary?.showExistingFrame
    || ["KEY_FRAME", "INTRA_ONLY_FRAME", "IDR", "I", "CRA", "BLA", "IRAP"].includes(summary?.frameTypeName);
  return REFERENCE_NAMES.map((name, index) => {
    const reference = index + 1;
    const binding = !inactive && referenceState?.bindings?.find((entry) => entry.reference === reference);
    const mapped = Number.isInteger(binding?.slot) && binding.slot >= 0 && binding.slot < 8;
    return { reference, name: `${name}_FRAME`, direction: referenceDirection(reference), slot: mapped ? binding.slot : null,
      picture: mapped ? binding.picture ?? null : null, frameId: mapped ? binding.frameId ?? null : null,
      status: inactive ? "not-applicable" : mapped ? "mapped" : "unavailable" };
  });
}

export function codecReferenceBindings(referenceState, codec = referenceState?.codec ?? "av1") {
  if (codec === "av1") return namedReferenceBindings(referenceState);
  const summary = referenceState?.summary;
  const inactive = summary?.showExistingFrame
    || ["KEY_FRAME", "INTRA_ONLY_FRAME", "IDR", "I", "CRA", "BLA", "IRAP"].includes(summary?.frameTypeName);
  if (codec === "vp9") {
    return [
      { reference: 1, name: "LAST_FRAME" },
      { reference: 4, name: "GOLDEN_FRAME" },
      { reference: 7, name: "ALTREF_FRAME" },
    ].map((entry) => {
      const binding = !inactive && referenceState?.bindings?.find((candidate) => candidate.reference === entry.reference);
      const mapped = Number.isInteger(binding?.slot) && binding.slot >= 0 && binding.slot < 8;
      return { ...entry, direction: binding?.direction ?? (entry.reference === 7 ? "backward" : "forward"),
        slot: mapped ? binding.slot : null, picture: mapped ? binding.picture ?? null : null,
        frameId: mapped ? binding.frameId ?? null : null,
        status: inactive ? "not-applicable" : mapped ? "mapped" : "unavailable" };
    });
  }
  if (inactive) return [];
  return (referenceState?.bindings ?? []).map((binding, index) => ({
    reference: null,
    name: binding.listName ?? summary?.referenceListNames?.[index] ?? `Reference ${index}`,
    direction: binding.direction ?? "unknown",
    slot: Number.isInteger(binding.slot) ? binding.slot : null,
    picture: binding.picture ?? null,
    frameId: binding.frameId ?? null,
    status: Number.isInteger(binding.slot) && binding.picture ? "mapped" : "unavailable",
  }));
}

// Replay coded headers, including hidden pictures in a container packet. A
// picture is identified by its OBU, not just its container frame ID.
export function buildReferenceStateIndex(report) {
  return buildPictureStateIndex(report).frames;
}

export function presentationOrderedFrames(frames, codec) {
  if (!["h264", "hevc"].includes(codec)) return null;
  const displayed = (frames ?? []).filter((frame) => frame?.headerSummary?.showFrame !== false);
  const hasTimestamps = displayed.every((frame) => frame.pts !== null && frame.pts !== undefined && frame.pts !== ""
    && Number.isFinite(Number(frame.pts)));
  const hasPictureOrder = displayed.every((frame) => Number.isFinite(frame.headerSummary?.picOrderCnt));
  if (!hasTimestamps && !hasPictureOrder) return null;
  return displayed.slice().sort((left, right) => (
    (hasTimestamps
      ? Number(left.pts) - Number(right.pts)
      : left.headerSummary.picOrderCnt - right.headerSummary.picOrderCnt)
    || (left.decodeIndex ?? left.frameId) - (right.decodeIndex ?? right.frameId)
  ));
}

export function buildPictureStateIndex(report) {
  const codec = detectReportCodec(report);
  const isAv1 = codec === "av1";
  const presentationIndices = new Map(
    (presentationOrderedFrames(report.frames, codec) ?? [])
      .map((frame, index) => [frame.frameId, index]),
  );
  let slots = Array(8).fill(null);
  const states = new Map(), obus = new Map(), picturesByFrame = new Map();
  const framesById = new Map((report.frames ?? []).map((frame) => [frame.frameId, frame]));
  let previewIndex = 0;
  const packetPictures = new Map();
  const headers = isAv1
    ? (report.obus ?? []).filter((obu) => (obu.frameHeaderSummary || [3, 6].includes(obu.type?.code)) && obu.type?.code !== 7)
    : (report.obus ?? []).filter((obu) => Boolean(obu.frameHeaderSummary));
  const events = headers.length ? headers : (report.frames ?? []).map((frame) => ({ frameId: frame.frameId, obuId: null, frameHeaderSummary: frame.headerSummary }));
  for (const obu of events) {
    const summary = obu.frameHeaderSummary;
    if (!summary) {
      slots.fill(null);
      if (obu.obuId != null) previewIndex = null;
      const unknown = { frameId: obu.frameId, obuId: obu.obuId, codec, summary: {}, before: slots.slice(), after: slots.slice(), bindings: [], picture: null };
      states.set(obu.frameId, unknown);
      if (obu.obuId != null) obus.set(obu.obuId, unknown);
      continue;
    }
    const explicitDpb = Array.isArray(summary.dpbBefore) && Array.isArray(summary.dpbAfter);
    const slotCount = explicitDpb ? Math.max(summary.dpbSlotCount ?? 0, summary.dpbBefore.length, summary.dpbAfter.length, 1) : 8;
    if (slots.length !== slotCount) slots = Array(slotCount).fill(null);
    const resolveDpbEntry = (entry) => {
      if (!entry || !Number.isInteger(entry.frameId)) return null;
      const picture = picturesByFrame.get(entry.frameId);
      if (picture) return { ...picture, dpb: entry };
      const frame = framesById.get(entry.frameId);
      return { frameId: entry.frameId, obuId: null, summary: frame?.headerSummary ?? {}, hidden: false,
        previewFrameId: frame ? entry.frameId : null, previewIndex: null, dpb: entry };
    };
    let before;
    if (explicitDpb) before = summary.dpbBefore.map(resolveDpbEntry);
    else {
      for (const slot of summary.invalidatedReferenceSlots ?? []) if (slot >= 0 && slot < 8) slots[slot] = null;
      before = slots.slice();
    }
    const ids = summary.referenceFrameIds ?? [], indices = summary.referenceSlotIndices ?? [];
    const vp9RefMap = [1, 4, 7];
    const bindings = indices.map((slot, index) => {
      const reference = summary.showExistingFrame
        ? null
        : isAv1 && indices.length === 7
          ? index + 1
          : codec === "vp9" && indices.length === 3
            ? vp9RefMap[index]
            : null;
      const listName = summary.referenceListNames?.[index] ?? null;
      return {
        reference,
        slot, frameId: ids[index] ?? null,
        picture: before[slot]?.frameId === ids[index] ? before[slot] : null,
        listName,
        direction: listName?.startsWith("L1") || (codec === "vp9" && summary.refFrameSignBias?.[index] === 1) ? "backward"
          : listName?.startsWith("L0") || codec === "vp9" ? "forward" : referenceDirection(reference),
      };
    });
    if (!packetPictures.has(obu.frameId)) packetPictures.set(obu.frameId, []);
    const pictures = packetPictures.get(obu.frameId);
    const displayPreviewIndex = (summary.showFrame || summary.showExistingFrame)
      ? presentationIndices.get(obu.frameId) ?? previewIndex
      : null;
    const picture = summary.showExistingFrame ? before[summary.frameToShowMapIdx] ?? null
      : { frameId: obu.frameId, obuId: obu.obuId, summary, hidden: !summary.showFrame, previewFrameId: summary.showFrame ? obu.frameId : null, previewIndex: summary.showFrame ? displayPreviewIndex : null };
    if (picture && !summary.showExistingFrame) {
      if (picture.hidden) picture.hiddenIndex = pictures.filter((entry) => entry.hidden).length + 1;
      pictures.push(picture);
      if (!picturesByFrame.has(obu.frameId) || summary.showFrame) picturesByFrame.set(obu.frameId, picture);
    }
    if (picture && summary.showExistingFrame && picture.previewFrameId == null) {
      picture.previewFrameId = obu.frameId;
      picture.previewIndex = displayPreviewIndex;
    }
    if (previewIndex !== null && (summary.showFrame || summary.showExistingFrame)) previewIndex++;
    if (explicitDpb) slots = summary.dpbAfter.map(resolveDpbEntry);
    else if (Number.isInteger(summary.refreshFrameFlags)) {
      for (let slot = 0; slot < 8; slot++) if (summary.refreshFrameFlags & (1 << slot)) slots[slot] = picture;
    } else slots.fill(null);
    const state = { frameId: obu.frameId, obuId: obu.obuId, codec, summary, before, after: slots.slice(), bindings, picture, displayPreviewIndex, packetPictures: pictures };
    if (obu.obuId != null) obus.set(obu.obuId, state);
    if (!states.has(obu.frameId) || summary.showFrame || summary.showExistingFrame) states.set(obu.frameId, state);
  }
  if (isAv1) {
    // Tile groups and redundant headers inspect the same picture, but never
    // inherit a header from a different packet or across a temporal delimiter.
    let current = null;
    for (const obu of report.obus ?? []) {
      if (current?.frameId !== obu.frameId || obu.type?.code === 2) current = null;
      if (obus.has(obu.obuId)) current = obus.get(obu.obuId);
      else if (current && [4, 7].includes(obu.type?.code)) obus.set(obu.obuId, current);
    }
  } else {
    // Non-AV1 units (SPS/PPS/VPS/SEI/subsequent slices) in the same frame map
    // to that frame's picture so selecting any unit preserves the preview.
    for (const obu of report.obus ?? []) {
      if (obu.frameId != null && !obus.has(obu.obuId) && states.has(obu.frameId)) {
        obus.set(obu.obuId, states.get(obu.frameId));
      }
    }
  }
  return { frames: states, obus };
}

export function pictureLabel(picture, { compact = false, frameId = null } = {}) {
  if (!picture) return frameId == null ? "Unresolved picture" : compact ? `F${frameId}·?` : `Frame ${frameId} · picture unresolved`;
  const hiddenName = picture.hiddenIndex != null ? `hidden picture ${picture.hiddenIndex}` : `hidden picture (header OBU ${picture.obuId ?? "?"})`;
  if (!compact) return `Frame ${picture.frameId} · ${picture.hidden ? hiddenName : "shown picture"}`;
  return `F${picture.frameId}·${picture.hidden ? picture.hiddenIndex != null ? `H${picture.hiddenIndex}` : `OBU${picture.obuId ?? "?"}` : "shown"}`;
}

export function currentPictureDescription(referenceState) {
  if (!referenceState?.picture) return "Current coded picture is unresolved.";
  const current = pictureLabel(referenceState.picture);
  if (referenceState.summary?.showExistingFrame) return `Frame ${referenceState.frameId} displays ${current} from the reference cache; no new picture is coded.`;
  const hiddenCount = referenceState.packetPictures?.filter((picture) => picture.hidden).length ?? 0;
  return `Viewing ${current}.${hiddenCount ? ` This packet ${referenceState.picture.hidden ? "contains" : "also contains"} ${hiddenCount} hidden reference picture${hiddenCount === 1 ? "" : "s"}.` : ""}`;
}

export function samePacketReference(picture, referenceState) {
  return Boolean(picture && referenceState?.picture && picture.frameId === referenceState.frameId
    && picture.obuId != null && referenceState.picture.obuId != null && picture.obuId !== referenceState.picture.obuId);
}

// Header reference choices need not all be used by blocks. Count each luma
// block once per reference, including both predictors for compound blocks.
export function referenceBlockUsage(blocks, codec = "av1") {
  const luma = blocks?.filter((block) => (block.plane ?? 0) === 0) ?? [];
  if (!luma.length) return null;
  const counts = Array(8).fill(0);
  const listCounts = ["h264", "hevc"].includes(codec) ? [0, 0] : null;
  let unknownBlocks = 0, interBlocks = 0;
  for (const block of luma) {
    if (block.intraMode != null || block.mode === "intra") continue;
    if (block.interMode == null && block.mode !== "inter" && block.mode !== "skip") { unknownBlocks++; continue; }
    interBlocks++;
    const signalled = [...new Set(block.refs ?? [])];
    if (listCounts) {
      const lists = signalled.filter((ref) => ref === 0 || ref === 1);
      if (!lists.length || lists.length !== signalled.length) unknownBlocks++;
      for (const list of lists) listCounts[list]++;
      continue;
    }
    const refs = signalled.filter((ref) => Number.isInteger(ref) && ref >= 1 && ref <= 7);
    if (!refs.length || refs.length !== signalled.length) unknownBlocks++;
    for (const ref of refs) counts[ref]++;
  }
  return { counts, ...(listCounts ? { listCounts } : {}), totalBlocks: luma.length, interBlocks, unknownBlocks };
}

export function blockPredictionSources(block, referenceState, overlay) {
  if (!block || block.intraMode != null || block.mode === "intra") return [];
  return (block.mv ?? []).map((raw, index) => {
    const reference = block.refs?.[index], mv = motionVectorToPixels(raw);
    const binding = referenceState?.bindings.find((entry) => entry.reference === reference);
    const picture = binding?.picture;
    const current = referenceState?.summary;
    const width = picture?.summary.frameWidth, height = picture?.summary.frameHeight;
    const sameSize = width > 0 && height > 0 && width === current?.frameWidth && height === current?.frameHeight;
    const region = mv && sameSize ? { x: block.x + mv.x, y: block.y + mv.y, width: block.width, height: block.height } : null;
    const blocks = picture && !picture.hidden ? overlay?.frames?.find((frame) => frame.frameId === picture.frameId)?.blocks ?? [] : [];
    const overlaps = region ? blocks.filter((candidate) => (candidate.plane ?? 0) === (block.plane ?? 0)
      && candidate.x < region.x + region.width && candidate.x + candidate.width > region.x
      && candidate.y < region.y + region.height && candidate.y + candidate.height > region.y) : [];
    return { index, reference, slot: binding?.slot ?? null, frameId: binding?.frameId ?? null, picture, mv, region, overlaps,
      reason: !binding ? "Reference mapping unavailable" : !picture ? "Referenced picture not resolved" : !mv ? "MV pixel precision unavailable" : !sameSize ? "Reference rescaling is not represented" : null };
  });
}

// Arcs share the same measured x coordinates as the frame cards. Targets outside
// the viewport remain clickable at the edge rather than silently disappearing.
export function timelineReferenceArcs(sourceX, targets, width) {
  if (!Number.isFinite(sourceX) || !(width > 0)) return [];
  const clamp = (x) => Math.max(10, Math.min(width - 10, x));
  return targets.map((target, index) => {
    const start = clamp(sourceX), end = clamp(target.x), lane = 18 + index * 8;
    const self = Math.abs(start - end) < 2;
    return { ...target, end, outside: target.x < 0 || target.x > width,
      path: self ? `M ${start} 2 C ${start - 24} ${lane + 15}, ${start + 24} ${lane + 15}, ${end} 2`
        : `M ${start} 2 L ${start} ${lane} L ${end} ${lane} L ${end} 2` };
  });
}
