import assert from "node:assert/strict";
import test from "node:test";

import { resolveH264ReferencePictures, resolveHevcReferencePictures } from "../src/codecs/reference-pictures.js";

function h264Frame(frameId, extra = {}) {
  return { frameId, headerSummary: {
    frameTypeName: "P", showFrame: true, frameNum: frameId, pocLsb: frameId * 2,
    idrPicFlag: 0, nalRefIdc: 3, sliceTypeMod: 0, fieldPicFlag: 0,
    numRefIdxL0Active: 1, numRefIdxL1Active: 0,
    refPicListModificationL0: [], refPicListModificationL1: [],
    decRefPicMarking: { adaptiveRefPicMarkingModeFlag: 0, operations: [] },
    picOrderCntType: 0, log2MaxFrameNumMinus4: 4, log2MaxPicOrderCntLsbMinus4: 8,
    maxNumRefFrames: 2, ...extra,
  } };
}

test("H.264 resolves B-frame L0/L1 dependencies and carries DPB state in decode order", () => {
  const frames = [
    h264Frame(0, { frameTypeName: "IDR", idrPicFlag: 1, sliceTypeMod: 2, pocLsb: 0, decRefPicMarking: { operations: [] } }),
    h264Frame(1, { pocLsb: 4 }),
    h264Frame(2, { frameTypeName: "B", sliceTypeMod: 1, nalRefIdc: 0, pocLsb: 2, numRefIdxL1Active: 1 }),
  ];
  resolveH264ReferencePictures(frames);
  assert.deepEqual(frames[1].headerSummary.referenceFrameIds, [0]);
  assert.deepEqual(frames[2].headerSummary.referenceListNames, ["L0[0]", "L1[0]"]);
  assert.deepEqual(frames[2].headerSummary.referenceFrameIds, [0, 1]);
  assert.deepEqual(frames[2].headerSummary.dpbBefore.filter(Boolean).map((entry) => entry.frameId), [0, 1]);
  assert.deepEqual(frames[2].headerSummary.dpbAfter.filter(Boolean).map((entry) => entry.frameId), [0, 1]);
  assert.equal(frames[2].headerSummary.picOrderCnt, 2);
});

test("H.264 sliding-window marking evicts the oldest short-term reference", () => {
  const frames = [
    h264Frame(0, { frameTypeName: "IDR", idrPicFlag: 1, sliceTypeMod: 2, pocLsb: 0, decRefPicMarking: { operations: [] } }),
    h264Frame(1), h264Frame(2), h264Frame(3),
  ];
  resolveH264ReferencePictures(frames);
  assert.deepEqual(frames[2].headerSummary.dpbAfter.filter(Boolean).map((entry) => entry.frameId), [2, 1]);
  assert.deepEqual(frames[3].headerSummary.dpbAfter.filter(Boolean).map((entry) => entry.frameId), [2, 3]);
  assert.equal(frames[3].headerSummary.referenceFrameIds[0], 2);
});

function hevcFrame(frameId, extra = {}) {
  return { frameId, headerSummary: {
    frameTypeName: "P", sliceType: 1, pocLsb: frameId, temporalId: 0,
    log2MaxPicOrderCntLsbMinus4: 8, numRefIdxL0Active: 1, numRefIdxL1Active: 0,
    shortTermRefPicSet: null, longTermReferences: [],
    refPicListModificationL0: [], refPicListModificationL1: [], ...extra,
  } };
}

function rps(negative, positive) {
  return {
    deltaPocS0: negative, usedByCurrPicS0: negative.map(() => 1),
    deltaPocS1: positive, usedByCurrPicS1: positive.map(() => 1),
  };
}

test("HEVC resolves short-term RPS entries in both reference lists and updates DPB membership", () => {
  const frames = [
    hevcFrame(0, { frameTypeName: "IDR", sliceType: 2, pocLsb: 0 }),
    hevcFrame(1, { pocLsb: 4, shortTermRefPicSet: rps([-4], []) }),
    hevcFrame(2, { frameTypeName: "B", sliceType: 0, pocLsb: 2, numRefIdxL1Active: 1, shortTermRefPicSet: rps([-2], [2]) }),
    hevcFrame(3, { pocLsb: 6, shortTermRefPicSet: rps([-2], []) }),
  ];
  resolveHevcReferencePictures(frames);
  assert.deepEqual(frames[1].headerSummary.referenceFrameIds, [0]);
  assert.deepEqual(frames[2].headerSummary.referenceListNames, ["L0[0]", "L1[0]"]);
  assert.deepEqual(frames[2].headerSummary.referenceFrameIds, [0, 1]);
  assert.deepEqual(frames[3].headerSummary.dpbBefore.filter(Boolean).map((entry) => entry.frameId), [0, 1, 2]);
  assert.deepEqual(frames[3].headerSummary.dpbAfter.filter(Boolean).map((entry) => entry.frameId), [3, 1]);
});

test("HEVC list modification selects the signalled RPS candidate", () => {
  const frames = [
    hevcFrame(0, { frameTypeName: "IDR", sliceType: 2, pocLsb: 0 }),
    hevcFrame(1, { shortTermRefPicSet: rps([-1], []) }),
    hevcFrame(2, {
      numRefIdxL0Active: 2,
      shortTermRefPicSet: { ...rps([-1, -2], []), usedByCurrPicS0: [1, 1] },
      refPicListModificationL0: [1, 0],
    }),
  ];
  resolveHevcReferencePictures(frames);
  assert.deepEqual(frames[2].headerSummary.referenceFrameIds, [0, 1]);
});


test("H.264 POC type 1 gives IDR zero and applies reference cycles only to nonzero absFrameNum", () => {
  const frames = [
    h264Frame(0, { idrPicFlag: 1, picOrderCntType: 1, frameNum: 0, offsetForRefFrame: [2] }),
    h264Frame(1, { picOrderCntType: 1, frameNum: 1, offsetForRefFrame: [2] }),
    h264Frame(2, { picOrderCntType: 1, frameNum: 2, offsetForRefFrame: [2] }),
  ];
  resolveH264ReferencePictures(frames);
  assert.deepEqual(frames.map((frame) => frame.headerSummary.picOrderCnt), [0, 2, 4]);
});

test("H.264 POC type 2 subtracts one for non-reference pictures", () => {
  const frames = [
    h264Frame(0, { idrPicFlag: 1, picOrderCntType: 2, frameNum: 0 }),
    h264Frame(1, { picOrderCntType: 2, frameNum: 1 }),
    h264Frame(2, { picOrderCntType: 2, frameNum: 1, nalRefIdc: 0, sliceTypeMod: 1 }),
    h264Frame(3, { picOrderCntType: 2, frameNum: 2 }),
    h264Frame(4, { picOrderCntType: 2, frameNum: 2, nalRefIdc: 0, sliceTypeMod: 1 }),
  ];
  resolveH264ReferencePictures(frames);
  assert.deepEqual(frames.map((frame) => frame.headerSummary.picOrderCnt), [0, 2, 1, 4, 3]);
});

test("H.264 MMCO 5 resets current and subsequent POC and frame_num history", () => {
  const frames = [
    h264Frame(0, { idrPicFlag: 1, frameNum: 0, pocLsb: 0 }),
    h264Frame(1, { frameNum: 1, pocLsb: 2, decRefPicMarking: { adaptiveRefPicMarkingModeFlag: 1, operations: [{ mmco: 5 }] } }),
    h264Frame(2, { frameNum: 1, pocLsb: 2 }),
  ];
  resolveH264ReferencePictures(frames);
  assert.deepEqual(frames.map((frame) => frame.headerSummary.picOrderCnt), [0, 0, 2]);
});

test("H.264 IDR bottom field keeps its signalled POC and type 0 uses the smaller frame POC", () => {
  const frames = [
    h264Frame(0, { idrPicFlag: 1, fieldPicFlag: 1, bottomFieldFlag: 0, pocLsb: 0 }),
    h264Frame(1, { idrPicFlag: 1, fieldPicFlag: 1, bottomFieldFlag: 1, pocLsb: 2 }),
    h264Frame(2, { frameNum: 1, pocLsb: 4, deltaPicOrderCntBottom: 2 }),
  ];
  resolveH264ReferencePictures(frames);
  assert.deepEqual(frames.map((frame) => frame.headerSummary.picOrderCnt), [0, 2, 4]);
});
