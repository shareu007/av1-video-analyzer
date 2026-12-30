import { open } from "node:fs/promises";

import { createIvfFileSnapshotInput } from "./ivf-file-indexer.js";
import { createContainerFileSnapshotInput } from "./container-file-indexer.js";
import { InputFormat } from "./model.js";
import { createRawFileSnapshotInput } from "./raw-file-indexer.js";

const ISOBMFF_BOX_TYPES = new Set(["ftyp", "wide", "free", "moov", "mdat", "skip", "styp", "pnot"]);

export async function createFileSnapshotInput(inputPath, options = {}) {
  const handle = await open(inputPath, "r");
  const prefix = Buffer.alloc(600);
  const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
  await handle.close();
  const header = prefix.subarray(0, bytesRead);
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
  if ((header.length >= 377 && header[0] === 0x47 && header[188] === 0x47 && header[376] === 0x47)
      || (header.length >= 389 && header[4] === 0x47 && header[196] === 0x47 && header[388] === 0x47)) {
    return createContainerFileSnapshotInput(inputPath, InputFormat.MPEGTS, options);
  }
  return createRawFileSnapshotInput(inputPath, options);
}
