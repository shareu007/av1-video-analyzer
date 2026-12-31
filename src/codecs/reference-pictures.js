function emptyDpb(size) {
  return Array(Math.max(1, size)).fill(null);
}

function publicEntry(entry) {
  return entry ? {
    frameId: entry.frameId,
    poc: entry.poc ?? null,
    frameNum: entry.frameNum ?? null,
    referenceType: entry.referenceType ?? "short-term",
  } : null;
}

function setSummaryReferences(summary, { before, after, lists, poc = null, status = "complete" }) {
  const bindings = lists.flatMap(({ name, entries }) => entries.map((entry, index) => ({ name, index, entry })));
  summary.picOrderCnt = poc;
  summary.dpbStatus = status;
  summary.dpbSlotCount = Math.max(before.length, after.length);
  summary.dpbBefore = before.map(publicEntry);
  summary.dpbAfter = after.map(publicEntry);
  summary.referenceListNames = bindings.map(({ name, index }) => `${name}[${index}]`);
  summary.referenceListIndices = bindings.map(({ name, index }) => ({ list: name, index }));
  summary.referenceFrameIds = bindings.map(({ entry }) => entry?.frameId ?? null);
  summary.referenceSlotIndices = bindings.map(({ entry }) => entry?.slot ?? null);
  summary.refFrameSignBias = bindings.map(({ name }) => name === "L1" ? 1 : 0);
  const beforeIds = before.map((entry) => entry?.frameId ?? null);
  const afterIds = after.map((entry) => entry?.frameId ?? null);
  summary.invalidatedReferenceSlots = beforeIds.flatMap((frameId, slot) => frameId != null && afterIds[slot] !== frameId ? [slot] : []);
  summary.refreshFrameFlags = afterIds.reduce((flags, frameId, slot) => (
    frameId != null && beforeIds[slot] !== frameId ? flags | (1 << slot) : flags
  ), 0);
}

function firstFreeSlot(dpb) {
  const slot = dpb.findIndex((entry) => entry === null);
  if (slot >= 0) return slot;
  dpb.push(null);
  return dpb.length - 1;
}

function putEntry(dpb, entry) {
  const slot = firstFreeSlot(dpb);
  dpb[slot] = { ...entry, slot };
  return slot;
}

function applyH264ListModifications(defaultList, modifications, currentPicNum, longTermByPicNum) {
  if (!modifications?.length) return defaultList.slice();
  const result = [];
  let picNumL0Pred = currentPicNum;
  for (const modification of modifications) {
    if (modification.idc === 0 || modification.idc === 1) {
      const difference = modification.value + 1;
      const predicted = modification.idc === 0 ? picNumL0Pred - difference : picNumL0Pred + difference;
      picNumL0Pred = predicted;
      const entry = defaultList.find((candidate) => candidate.referenceType === "short-term" && candidate.picNum === predicted)
        ?? defaultList.find((candidate) => candidate.referenceType === "short-term");
      if (entry && !result.includes(entry)) result.push(entry);
    } else if (modification.idc === 2) {
      const entry = longTermByPicNum.get(modification.value)
        ?? defaultList.find((candidate) => candidate.referenceType === "long-term" && candidate.longTermPicNum === modification.value);
      if (entry && !result.includes(entry)) result.push(entry);
    }
  }
  for (const entry of defaultList) if (!result.includes(entry)) result.push(entry);
  return result;
}

function h264DefaultList(dpb, summary, currentPicNum, listName) {
  const entries = dpb.filter(Boolean);
  const shortTerm = entries.filter((entry) => entry.referenceType === "short-term");
  const longTerm = entries.filter((entry) => entry.referenceType === "long-term")
    .sort((a, b) => a.longTermPicNum - b.longTermPicNum);
  if (summary.sliceTypeMod !== 1) {
    shortTerm.sort((a, b) => b.picNum - a.picNum);
    return [...shortTerm, ...longTerm];
  }
  const before = shortTerm.filter((entry) => entry.poc < summary.picOrderCnt).sort((a, b) => b.poc - a.poc);
  const after = shortTerm.filter((entry) => entry.poc > summary.picOrderCnt).sort((a, b) => a.poc - b.poc);
  return listName === "L0" ? [...before, ...after, ...longTerm] : [...after, ...before, ...longTerm];
}

function applyH264Marking(dpb, summary, current) {
  const marking = summary.decRefPicMarking ?? {};
  if (summary.idrPicFlag) {
    dpb.fill(null);
    return marking.longTermReferenceFlag ? "long-term" : "short-term";
  }
  if (!marking.adaptiveRefPicMarkingModeFlag) {
    if (dpb.every(Boolean)) {
      let oldestSlot = -1;
      let oldestPicNum = Infinity;
      for (const entry of dpb) {
        if (entry?.referenceType === "short-term" && entry.picNum < oldestPicNum) {
          oldestPicNum = entry.picNum;
          oldestSlot = entry.slot;
        }
      }
      if (oldestSlot >= 0) dpb[oldestSlot] = null;
    }
    return "short-term";
  }
  let currentReferenceType = "short-term";
  let currentLongTermFrameIdx = null;
  for (const operation of marking.operations ?? []) {
    if (operation.mmco === 1) {
      const picNum = current.picNum - (operation.differenceOfPicNumsMinus1 + 1);
      const entry = dpb.find((candidate) => candidate?.referenceType === "short-term" && candidate.picNum === picNum);
      if (entry) dpb[entry.slot] = null;
    } else if (operation.mmco === 2) {
      const entry = dpb.find((candidate) => candidate?.referenceType === "long-term" && candidate.longTermPicNum === operation.longTermPicNum);
      if (entry) dpb[entry.slot] = null;
    } else if (operation.mmco === 3) {
      const picNum = current.picNum - (operation.differenceOfPicNumsMinus1 + 1);
      const entry = dpb.find((candidate) => candidate?.referenceType === "short-term" && candidate.picNum === picNum);
      if (entry) {
        entry.referenceType = "long-term";
        entry.longTermFrameIdx = operation.longTermFrameIdx;
        entry.longTermPicNum = operation.longTermFrameIdx;
      }
    } else if (operation.mmco === 4) {
      for (const entry of dpb) {
        if (entry?.referenceType === "long-term" && entry.longTermFrameIdx >= operation.maxLongTermFrameIdxPlus1) dpb[entry.slot] = null;
      }
    } else if (operation.mmco === 5) {
      dpb.fill(null);
      current.picNum = 0;
    } else if (operation.mmco === 6) {
      currentReferenceType = "long-term";
      currentLongTermFrameIdx = operation.longTermFrameIdx;
    }
  }
  if (currentReferenceType === "long-term") {
    current.referenceType = currentReferenceType;
    current.longTermFrameIdx = currentLongTermFrameIdx;
    current.longTermPicNum = currentLongTermFrameIdx;
  }
  return currentReferenceType;
}

export function resolveH264ReferencePictures(frames) {
  let dpb = emptyDpb(16);
  let previousFrameNum = 0;
  let previousFrameNumOffset = 0;
  let previousPocMsb = 0;
  let previousPocLsb = 0;
  for (const frame of frames ?? []) {
    const summary = frame?.headerSummary;
    if (!summary) continue;
    const maxNumRefFrames = Math.max(1, summary.maxNumRefFrames ?? 16);
    if (dpb.length !== maxNumRefFrames) {
      const retained = dpb.filter(Boolean).slice(-maxNumRefFrames);
      dpb = emptyDpb(maxNumRefFrames);
      retained.forEach((entry) => putEntry(dpb, entry));
    }
    if (summary.idrPicFlag) {
      dpb.fill(null);
      previousFrameNum = 0;
      previousFrameNumOffset = 0;
      previousPocMsb = 0;
      previousPocLsb = 0;
    }
    const maxFrameNum = 1 << ((summary.log2MaxFrameNumMinus4 ?? 4) + 4);
    let frameNumOffset = previousFrameNumOffset;
    if (!summary.idrPicFlag && (summary.frameNum ?? 0) < previousFrameNum) frameNumOffset += maxFrameNum;
    const frameNumWrap = frameNumOffset + (summary.frameNum ?? 0);
    let topPoc = 0;
    let bottomPoc = 0;
    if (summary.picOrderCntType === 0) {
      const maxPocLsb = 1 << ((summary.log2MaxPicOrderCntLsbMinus4 ?? 4) + 4);
      const pocLsb = summary.pocLsb ?? 0;
      let pocMsb;
      if (pocLsb < previousPocLsb && previousPocLsb - pocLsb >= maxPocLsb / 2) pocMsb = previousPocMsb + maxPocLsb;
      else if (pocLsb > previousPocLsb && pocLsb - previousPocLsb > maxPocLsb / 2) pocMsb = previousPocMsb - maxPocLsb;
      else pocMsb = previousPocMsb;
      topPoc = pocMsb + pocLsb;
      bottomPoc = topPoc + (summary.deltaPicOrderCntBottom ?? 0);
      if (summary.nalRefIdc !== 0) {
        previousPocMsb = pocMsb;
        previousPocLsb = pocLsb;
      }
    } else if (summary.picOrderCntType === 1) {
      const offsets = summary.offsetForRefFrame ?? [];
      const cycle = offsets.reduce((sum, value) => sum + value, 0);
      let absFrameNum = frameNumWrap;
      if (summary.nalRefIdc === 0 && absFrameNum > 0) absFrameNum -= 1;
      let expectedPoc = 0;
      if (absFrameNum > 0 && offsets.length) {
        const cycleCount = Math.floor((absFrameNum - 1) / offsets.length);
        const cycleIndex = (absFrameNum - 1) % offsets.length;
        expectedPoc = cycleCount * cycle + offsets.slice(0, cycleIndex + 1).reduce((sum, value) => sum + value, 0);
      }
      if (summary.nalRefIdc === 0) expectedPoc += summary.offsetForNonRefPic ?? 0;
      topPoc = expectedPoc + (summary.deltaPicOrderCnt?.[0] ?? 0);
      bottomPoc = topPoc + (summary.offsetForTopToBottomField ?? 0) + (summary.deltaPicOrderCnt?.[1] ?? 0);
    } else {
      topPoc = 2 * frameNumWrap - (summary.nalRefIdc === 0 ? 1 : 0);
      bottomPoc = topPoc;
    }
    let poc = summary.fieldPicFlag
      ? (summary.bottomFieldFlag ? bottomPoc : topPoc)
      : Math.min(topPoc, bottomPoc);
    summary.picOrderCnt = poc;
    const current = {
      frameId: frame.frameId,
      poc,
      frameNum: summary.frameNum,
      frameNumWrap: summary.nalRefIdc === 0 ? null : frameNumWrap,
      picNum: frameNumWrap,
      referenceType: "short-term",
      longTermFrameIdx: null,
      longTermPicNum: null,
    };
    const before = dpb.map(publicEntry);
    const resolvedBefore = dpb.map((entry, slot) => entry ? { ...entry, slot, poc: entry.poc } : null);
    const longTermByPicNum = new Map(resolvedBefore.filter((entry) => entry?.referenceType === "long-term")
      .map((entry) => [entry.longTermPicNum, entry]));
    const lists = [];
    if (!summary.idrPicFlag && ![2, 4].includes(summary.sliceTypeMod)) {
      for (const listName of ["L0", ...(summary.sliceTypeMod === 1 ? ["L1"] : [])]) {
        const defaults = h264DefaultList(resolvedBefore, summary, current.picNum, listName);
        const modifications = listName === "L0" ? summary.refPicListModificationL0 : summary.refPicListModificationL1;
        const modified = applyH264ListModifications(defaults, modifications, current.picNum, longTermByPicNum);
        const count = listName === "L0" ? summary.numRefIdxL0Active : summary.numRefIdxL1Active;
        lists.push({ name: listName, entries: modified.slice(0, Math.max(0, count ?? modified.length)) });
      }
    }
    const after = resolvedBefore.map((entry) => entry ? { ...entry } : null);
    const mmco5 = summary.nalRefIdc !== 0 && (summary.decRefPicMarking?.operations ?? []).some((operation) => operation.mmco === 5);
    if (summary.nalRefIdc !== 0) {
      const referenceType = applyH264Marking(after, summary, current);
      current.referenceType = referenceType;
      if (mmco5) {
        current.poc = 0;
        current.frameNum = 0;
        current.frameNumWrap = 0;
        poc = 0;
      }
      putEntry(after, current);
    }
    setSummaryReferences(summary, {
      before,
      after,
      lists,
      poc,
      status: summary.fieldPicFlag ? "field-pictures-approximate" : "complete",
    });
    dpb = after;
    if (mmco5) {
      previousFrameNum = 0;
      previousFrameNumOffset = 0;
      previousPocMsb = 0;
      previousPocLsb = 0;
    } else if (summary.nalRefIdc !== 0) {
      previousFrameNum = summary.frameNum ?? previousFrameNum;
      previousFrameNumOffset = frameNumOffset;
    }
  }
}

function hevcLongTermPoc(reference, currentPoc, maxPocLsb, dpb) {
  const base = currentPoc - (currentPoc % maxPocLsb) + reference.pocLsb + (reference.deltaPocMsbCycleLt ?? 0) * maxPocLsb;
  const candidates = [base - maxPocLsb, base, base + maxPocLsb];
  const existing = dpb.filter((entry) => entry && entry.poc % maxPocLsb === reference.pocLsb);
  if (existing.length) {
    return candidates.sort((a, b) => {
      const da = Math.min(...existing.map((entry) => Math.abs(entry.poc - a)));
      const db = Math.min(...existing.map((entry) => Math.abs(entry.poc - b)));
      return da - db;
    })[0];
  }
  return candidates.sort((a, b) => Math.abs(currentPoc - a) - Math.abs(currentPoc - b))[0];
}

function hevcRpsEntries(rps, currentPoc, dpb, usedOnly) {
  const resolve = (deltas, used, direction) => deltas.flatMap((delta, index) => {
    if (usedOnly && !used[index]) return [];
    const poc = currentPoc + delta;
    const entry = dpb.find((candidate) => candidate?.poc === poc);
    return entry ? [{ ...entry, rpsDelta: delta, rpsDirection: direction, usedByCurrent: Boolean(used[index]) }] : [];
  });
  return {
    before: resolve(rps?.deltaPocS0 ?? [], rps?.usedByCurrPicS0 ?? [], "before"),
    after: resolve(rps?.deltaPocS1 ?? [], rps?.usedByCurrPicS1 ?? [], "after"),
  };
}

function applyHevcListModifications(defaultLists, modifications, count) {
  if (!modifications?.length) return defaultLists.slice(0, count);
  const result = [];
  for (const index of modifications.slice(0, count)) {
    const entry = defaultLists[index];
    if (entry && !result.includes(entry)) result.push(entry);
  }
  for (const entry of defaultLists) {
    if (result.length >= count) break;
    if (!result.includes(entry)) result.push(entry);
  }
  return result;
}

export function resolveHevcReferencePictures(frames) {
  let dpb = emptyDpb(16);
  let previousTid0Poc = 0;
  for (const frame of frames ?? []) {
    const summary = frame?.headerSummary;
    if (!summary) continue;
    const maxDpbSlots = Math.max(1, summary.maxDpbSlots ?? 16);
    if (dpb.length !== maxDpbSlots) {
      const retained = dpb.filter(Boolean).slice(-maxDpbSlots);
      dpb = emptyDpb(maxDpbSlots);
      retained.forEach((entry) => putEntry(dpb, entry));
    }
    const maxPocLsb = 1 << ((summary.log2MaxPicOrderCntLsbMinus4 ?? 4) + 4);
    const irap = ["IDR", "CRA", "BLA"].includes(summary.frameTypeName);
    if (["IDR", "BLA"].includes(summary.frameTypeName)) {
      dpb.fill(null);
      previousTid0Poc = 0;
    }
    const pocLsb = summary.pocLsb ?? 0;
    let poc = 0;
    if (!irap) {
      let pocMsb;
      if (pocLsb < previousTid0Poc % maxPocLsb && previousTid0Poc % maxPocLsb - pocLsb >= maxPocLsb / 2) {
        pocMsb = previousTid0Poc - previousTid0Poc % maxPocLsb + maxPocLsb;
      } else if (pocLsb > previousTid0Poc % maxPocLsb && pocLsb - previousTid0Poc % maxPocLsb > maxPocLsb / 2) {
        pocMsb = previousTid0Poc - previousTid0Poc % maxPocLsb - maxPocLsb;
      } else pocMsb = previousTid0Poc - previousTid0Poc % maxPocLsb;
      poc = pocMsb + pocLsb;
    }
    if ((summary.temporalId ?? 0) === 0 && !["RADL", "RASL"].includes(summary.nalUnitTypeName)) previousTid0Poc = poc;
    const before = dpb.map(publicEntry);
    const resolvedBefore = dpb.map((entry, slot) => entry ? { ...entry, slot } : null);
    const rps = hevcRpsEntries(summary.shortTermRefPicSet, poc, resolvedBefore, true);
    const allShortTerm = hevcRpsEntries(summary.shortTermRefPicSet, poc, resolvedBefore, false);
    const longTerm = (summary.longTermReferences ?? []).flatMap((reference) => {
      const targetPoc = hevcLongTermPoc(reference, poc, maxPocLsb, resolvedBefore);
      const entry = resolvedBefore.find((candidate) => candidate?.poc === targetPoc);
      return entry ? [{ ...entry, referenceType: "long-term", usedByCurrent: Boolean(reference.usedByCurrent) }] : [];
    });
    const currentLongTerm = longTerm.filter((entry) => entry.usedByCurrent);
    const lists = [];
    if (!irap && [0, 1].includes(summary.sliceType)) {
      const combined = [...rps.before, ...rps.after, ...currentLongTerm];
      for (const listName of ["L0", ...(summary.sliceType === 0 ? ["L1"] : [])]) {
        const defaults = listName === "L0" ? combined : [...rps.after, ...rps.before, ...currentLongTerm];
        const modifications = listName === "L0" ? summary.refPicListModificationL0 : summary.refPicListModificationL1;
        const count = listName === "L0" ? summary.numRefIdxL0Active : summary.numRefIdxL1Active;
        lists.push({ name: listName, entries: applyHevcListModifications(defaults, modifications, Math.max(0, count ?? defaults.length)) });
      }
    }
    const retainedPocs = new Set([...allShortTerm.before, ...allShortTerm.after, ...longTerm].map((entry) => entry.poc));
    const after = resolvedBefore.map((entry) => entry && retainedPocs.has(entry.poc) ? { ...entry } : null);
    putEntry(after, { frameId: frame.frameId, poc, referenceType: "short-term" });
    setSummaryReferences(summary, { before, after, lists, poc });
    dpb = after;
  }
}
