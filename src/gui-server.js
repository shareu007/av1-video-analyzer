import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Worker } from "node:worker_threads";

import { analyzeMediaBuffer } from "./analyzer.js";
import { inspectFrameBlocks } from "./block-inspector.js";
import { validateBlockOverlayDocument } from "./block-overlay.js";
import { SCHEMA_VERSION, Severity, diagnostic } from "./model.js";
import { probeMediaFilePackets } from "./media-probe.js";
import {
  cleanupBlockOverlayStaging,
  listBlockOverlaySnapshots,
  readBlockOverlayManifest,
  readBlockOverlayPage,
} from "./block-overlay-store.js";
import { traceAv1Headers } from "./header-trace.js";
import { compareVideoFrames } from "./frame-compare.js";
import { inspectSnapshotObuPayload } from "./snapshot-inspector.js";
import {
  cleanupDerivedSyntaxStaging,
  listDerivedSyntaxSnapshots,
  readDerivedSyntaxSnapshot,
  writeDerivedSyntaxSnapshot,
} from "./derived-syntax-store.js";
import {
  cleanupSyntaxOverlayStaging,
  readSyntaxOverlayManifest,
  readSyntaxOverlayPage,
  readSyntaxOverlaySnapshot,
  writeSyntaxOverlaySnapshot,
} from "./syntax-overlay-store.js";
import {
  cleanupSnapshotStaging,
  readSnapshotManifest,
  readSnapshotPage,
  writeReportSnapshotStream,
} from "./snapshot-store.js";
import {
  DEFAULT_CACHE_GC_MINIMUM_AGE_MS,
  garbageCollectSnapshotCache,
} from "./snapshot-cache-gc.js";
import { querySnapshot } from "./snapshot-query.js";
import {
  inspectSnapshotFrameWindow,
  planSnapshotFrameInspection,
} from "./snapshot-frame-inspection.js";
import { createFileSnapshotInput } from "./file-indexer.js";
import {
  DEFAULT_GUI_PUBLIC_DIRECTORY,
  inspectGuiPreflight,
  preflightFailureMessage,
} from "./gui-preflight.js";
import { resolveGuiNativeWorkers } from "./native-worker-discovery.js";

const DEFAULT_PUBLIC_DIRECTORY = DEFAULT_GUI_PUBLIC_DIRECTORY;
const MAX_UPLOAD_BYTES = 128 * 1024 * 1024;
const MAX_GUI_OBUS = 250_000;
const MAX_GUI_SYNTAX_NODES = 1_000_000;
const MAX_GUI_FRAMES = 250_000;
const GUI_ANALYSIS_TIMEOUT_MS = 60_000;
const MAX_GUI_ANALYSIS_WORKERS = 2;
const MAX_GUI_INDEX_WORKERS = 1;
export const GUI_STREAM_UPLOAD_LIMIT_BYTES = 4 * 1024 * 1024 * 1024;
const GUI_WORKER_RESOURCE_LIMITS = Object.freeze({
  maxOldGenerationSizeMb: 1024,
  maxYoungGenerationSizeMb: 64,
  stackSizeMb: 8,
});
const MAX_PREVIEW_BYTES = 32 * 1024 * 1024;
const MAX_LUMA_BYTES = 64 * 1024 * 1024;
const MAX_PROCESS_ERROR_BYTES = 64 * 1024;
const MAX_OVERLAY_JSON_BYTES = 16 * 1024 * 1024;
const MAX_SNAPSHOT_INSPECTION_JSON_BYTES = 2 * 1024 * 1024;
const MAX_SNAPSHOT_QUERY_JSON_BYTES = 64 * 1024;
const SNAPSHOT_QUERY_TIMEOUT_MS = 10_000;
const MAX_SNAPSHOT_INSPECTION_PAYLOAD_BYTES = 256 * 1024;
const COMPARE_MAGIC = Buffer.from("AV1SCOPECMP1", "ascii");
const MIME_TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".ico", "image/x-icon"],
]);

function sendJson(response, status, body) {
  const encoded = `${JSON.stringify(body)}\n`;
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(encoded),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(encoded);
}

function syntaxOverlayHeader(manifest, { created } = {}) {
  const syntaxNodeCount = manifest.collections?.syntaxNodes?.count ?? manifest.syntaxNodes?.length;
  const diagnosticCount = manifest.collections?.diagnostics?.count ?? manifest.diagnostics?.length;
  const header = {
    overlaySnapshotId: manifest.overlaySnapshotId,
    schemaVersion: manifest.schemaVersion,
    kind: manifest.kind,
    parentSnapshotId: manifest.parentSnapshotId,
    derivedSnapshotIds: manifest.derivedSnapshotIds,
    summary: manifest.summary,
    provenance: manifest.provenance,
    collections: {
      syntaxNodes: { count: syntaxNodeCount },
      diagnostics: { count: diagnosticCount },
    },
  };
  if (typeof created === "boolean") header.created = created;
  return header;
}

function snapshotInspectionError(message, code, statusCode = 400) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

function decodeInspectionPayload(value, field) {
  if (typeof value !== "string" || value.length === 0 || value.length % 4 !== 0 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw snapshotInspectionError(
      `${field} must be canonical padded base64`, "SNAPSHOT_INSPECTION_INVALID",
    );
  }
  const payload = Buffer.from(value, "base64");
  if (payload.toString("base64") !== value) {
    throw snapshotInspectionError(
      `${field} must use canonical base64 padding`, "SNAPSHOT_INSPECTION_INVALID",
    );
  }
  if (payload.length > MAX_SNAPSHOT_INSPECTION_PAYLOAD_BYTES) {
    throw snapshotInspectionError(
      `${field} exceeds the ${MAX_SNAPSHOT_INSPECTION_PAYLOAD_BYTES}-byte inspection limit`,
      "SNAPSHOT_INSPECTION_PAYLOAD_TOO_LARGE", 413,
    );
  }
  return payload;
}

async function readSnapshotObu(rootDirectory, snapshotId, obuId) {
  const page = await readSnapshotPage(rootDirectory, snapshotId, "obus", {
    offset: obuId,
    limit: 1,
  });
  const record = page.records[0];
  if (!record || record.obuId !== obuId) {
    throw snapshotInspectionError("snapshot OBU not found", "SNAPSHOT_OBU_NOT_FOUND", 404);
  }
  return record;
}

export async function inspectSnapshotRequest(
  rootDirectory,
  snapshotId,
  obuId,
  input,
  { returnDetails = false } = {},
) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw snapshotInspectionError(
      "snapshot inspection body must be an object", "SNAPSHOT_INSPECTION_INVALID",
    );
  }
  const record = await readSnapshotObu(rootDirectory, snapshotId, obuId);
  const payload = decodeInspectionPayload(input.payload, "payload");
  if (payload.length > record.payloadRange?.length) {
    throw snapshotInspectionError(
      "payload exceeds the indexed OBU range", "SNAPSHOT_INSPECTION_RANGE_MISMATCH",
    );
  }
  if ([1, 4, 5].includes(record.type?.code) &&
      payload.length !== record.payloadRange.length) {
    throw snapshotInspectionError(
      "sequence, Tile Group, and metadata inspection require the complete indexed payload",
      "SNAPSHOT_INSPECTION_PAYLOAD_INCOMPLETE",
    );
  }

  let sequenceRecord = null;
  let sequencePayload = null;
  const hasSequenceId = input.sequenceObuId !== undefined && input.sequenceObuId !== null;
  const hasSequencePayload = input.sequencePayload !== undefined && input.sequencePayload !== null;
  if (hasSequenceId !== hasSequencePayload) {
    throw snapshotInspectionError(
      "sequenceObuId and sequencePayload must be supplied together",
      "SNAPSHOT_INSPECTION_CONTEXT_INVALID",
    );
  }
  if (hasSequenceId) {
    if (!Number.isSafeInteger(input.sequenceObuId) || input.sequenceObuId < 0 ||
        input.sequenceObuId >= obuId) {
      throw snapshotInspectionError(
        "sequenceObuId must identify an earlier OBU", "SNAPSHOT_INSPECTION_CONTEXT_INVALID",
      );
    }
    sequenceRecord = await readSnapshotObu(rootDirectory, snapshotId, input.sequenceObuId);
    if (sequenceRecord.type?.code !== 1) {
      throw snapshotInspectionError(
        "sequenceObuId does not identify a sequence header",
        "SNAPSHOT_INSPECTION_CONTEXT_INVALID",
      );
    }
    sequencePayload = decodeInspectionPayload(input.sequencePayload, "sequencePayload");
    if (sequencePayload.length !== sequenceRecord.payloadRange?.length) {
      throw snapshotInspectionError(
        "sequencePayload does not match the indexed sequence header range",
        "SNAPSHOT_INSPECTION_RANGE_MISMATCH",
      );
    }
  }

  let frameHeaderRecord = null;
  let frameHeaderPayload = null;
  const hasFrameHeaderId = input.frameHeaderObuId !== undefined &&
    input.frameHeaderObuId !== null;
  const hasFrameHeaderPayload = input.frameHeaderPayload !== undefined &&
    input.frameHeaderPayload !== null;
  if (hasFrameHeaderId !== hasFrameHeaderPayload) {
    throw snapshotInspectionError(
      "frameHeaderObuId and frameHeaderPayload must be supplied together",
      "SNAPSHOT_INSPECTION_CONTEXT_INVALID",
    );
  }
  if (hasFrameHeaderId) {
    if (record.type?.code !== 4 || !Number.isSafeInteger(input.frameHeaderObuId) ||
        input.frameHeaderObuId < 0 || input.frameHeaderObuId >= obuId) {
      throw snapshotInspectionError(
        "frameHeaderObuId must identify an earlier Frame Header for a Tile Group",
        "SNAPSHOT_INSPECTION_CONTEXT_INVALID",
      );
    }
    frameHeaderRecord = await readSnapshotObu(
      rootDirectory, snapshotId, input.frameHeaderObuId,
    );
    if (![3, 7].includes(frameHeaderRecord.type?.code)) {
      throw snapshotInspectionError(
        "frameHeaderObuId does not identify a Frame Header",
        "SNAPSHOT_INSPECTION_CONTEXT_INVALID",
      );
    }
    frameHeaderPayload = decodeInspectionPayload(
      input.frameHeaderPayload, "frameHeaderPayload",
    );
    if (frameHeaderPayload.length !== frameHeaderRecord.payloadRange?.length) {
      throw snapshotInspectionError(
        "frameHeaderPayload does not match the indexed Frame Header range",
        "SNAPSHOT_INSPECTION_RANGE_MISMATCH",
      );
    }
    if (frameHeaderRecord.header?.extensionFlag !== record.header?.extensionFlag ||
        frameHeaderRecord.header?.temporalId !== record.header?.temporalId ||
        frameHeaderRecord.header?.spatialId !== record.header?.spatialId ||
        (frameHeaderRecord.frameId !== null && record.frameId !== null &&
          frameHeaderRecord.frameId !== record.frameId)) {
      throw snapshotInspectionError(
        "Frame Header context does not match the Tile Group layer",
        "SNAPSHOT_INSPECTION_CONTEXT_INVALID",
      );
    }
  }
  if (record.type?.code === 4 &&
      (!sequenceRecord || !frameHeaderRecord || sequenceRecord.obuId >= frameHeaderRecord.obuId)) {
    throw snapshotInspectionError(
      "Tile Group inspection requires ordered Sequence Header and Frame Header contexts",
      "SNAPSHOT_INSPECTION_CONTEXT_INVALID",
    );
  }

  try {
    const inspection = inspectSnapshotObuPayload(
      record,
      payload,
      { sequenceRecord, sequencePayload, frameHeaderRecord, frameHeaderPayload },
    );
    return returnDetails ? {
      inspection,
      payload,
      sequenceObuId: sequenceRecord?.obuId ?? null,
      sequencePayload,
      frameHeaderObuId: frameHeaderRecord?.obuId ?? null,
      frameHeaderPayload,
    } : inspection;
  } catch (error) {
    if (error.statusCode) throw error;
    throw snapshotInspectionError(error.message, "SNAPSHOT_INSPECTION_FAILED");
  }
}

async function readRequestBody(request, limit = MAX_UPLOAD_BYTES) {
  const declaredLength = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > limit) {
    const error = new Error(`input exceeds the ${limit}-byte GUI limit`);
    error.statusCode = 413;
    throw error;
  }
  const chunks = [];
  let received = 0;
  for await (const chunk of request) {
    received += chunk.length;
    if (received > limit) {
      const error = new Error(`input exceeds the ${limit}-byte GUI limit`);
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, received);
}

function splitComparisonBody(input) {
  if (input.length < COMPARE_MAGIC.length + 4 || !input.subarray(0, COMPARE_MAGIC.length).equals(COMPARE_MAGIC)) {
    throw new Error("invalid comparison request envelope");
  }
  const firstLength = input.readUInt32BE(COMPARE_MAGIC.length);
  const firstStart = COMPARE_MAGIC.length + 4;
  const secondStart = firstStart + firstLength;
  if (firstLength <= 0 || secondStart >= input.length) throw new Error("invalid comparison stream lengths");
  return [input.subarray(firstStart, secondStart), input.subarray(secondStart)];
}

export function safeSourceName(rawName) {
  let decoded = rawName || "upload.obu";
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    decoded = "upload.obu";
  }
  return path.basename(decoded).replaceAll(/[\u0000-\u001f\u007f]/g, "") || "upload.obu";
}

export async function analyzeGuiBuffer(input, rawName = "upload.obu") {
  if (!Buffer.isBuffer(input)) {
    throw new TypeError("analyzeGuiBuffer expects a Buffer");
  }
  if (input.length > MAX_UPLOAD_BYTES) {
    const error = new Error(`input exceeds the ${MAX_UPLOAD_BYTES}-byte GUI limit`);
    error.statusCode = 413;
    throw error;
  }
  return analyzeMediaBuffer(input, {
    sourceName: safeSourceName(rawName),
    maxObus: MAX_GUI_OBUS,
    maxSyntaxNodes: MAX_GUI_SYNTAX_NODES,
    maxFrames: MAX_GUI_FRAMES,
  });
}

export function createAnalysisGate(limit = MAX_GUI_ANALYSIS_WORKERS) {
  return createConcurrencyGate(limit, {
    code: "ANALYSIS_CAPACITY_EXHAUSTED",
    message: "analysis worker capacity is exhausted",
  });
}

function createConcurrencyGate(limit, { code, message }) {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError("concurrency limit must be a positive safe integer");
  }
  let active = 0;
  return {
    limit,
    get active() {
      return active;
    },
    async run(task) {
      if (typeof task !== "function") throw new TypeError("analysis task must be a function");
      if (active >= limit) {
        const error = new Error(message);
        error.statusCode = 429;
        error.code = code;
        throw error;
      }
      active += 1;
      try {
        return await task();
      } finally {
        active -= 1;
      }
    },
  };
}

export async function indexGuiFileToSnapshot(
  inputPath,
  rawName,
  {
    snapshotDirectory,
    signal = null,
    maxFrames = MAX_GUI_FRAMES,
    maxObus = MAX_GUI_OBUS,
    ffprobePath = "ffprobe",
    createSnapshotInput = createFileSnapshotInput,
    writeSnapshot = writeReportSnapshotStream,
  } = {},
) {
  if (typeof snapshotDirectory !== "string" || snapshotDirectory.length === 0) {
    throw new TypeError("streaming GUI index requires a snapshot directory");
  }
  const snapshot = await writeSnapshot(
    await createSnapshotInput(inputPath, {
      maxFrames,
      maxObus,
      signal,
      ffprobePath,
      sourceName: safeSourceName(rawName),
    }),
    snapshotDirectory,
  );
  return {
    schemaVersion: 1,
    kind: "ova-streaming-index",
    snapshotId: snapshot.snapshotId,
    created: snapshot.created,
    source: snapshot.manifest.header.source,
    summary: snapshot.manifest.header.summary,
    collections: Object.fromEntries(Object.entries(snapshot.manifest.collections)
      .map(([name, descriptor]) => [name, descriptor.count])),
  };
}

const ALLOWED_STAGE_EXTENSIONS = new Set([
  ".mp4", ".m4v", ".mov", ".mkv", ".webm", ".ts", ".m2ts", ".flv", ".avi",
  ".ivf", ".obu", ".av1", ".h264", ".264", ".avc", ".h265", ".265", ".hevc", ".vp9",
]);

function safeMediaExtension(fileName) {
  if (typeof fileName !== "string" || fileName.length === 0) return ".media";
  const ext = path.extname(fileName).toLowerCase();
  return ALLOWED_STAGE_EXTENSIONS.has(ext) ? ext : ".media";
}

async function stageGuiUpload(request, {
  signal,
  limit = GUI_STREAM_UPLOAD_LIMIT_BYTES,
  temporaryDirectory = os.tmpdir(),
  fileName = null,
} = {}) {
  const declaredLength = Number(request.headers["content-length"] ?? 0);
  if (!Number.isSafeInteger(declaredLength) || declaredLength < 0 || declaredLength > limit) {
    const error = new Error(`input exceeds the ${limit}-byte GUI streaming index limit`);
    error.statusCode = 413;
    error.code = "INDEX_UPLOAD_TOO_LARGE";
    throw error;
  }
  const directory = await mkdtemp(path.join(temporaryDirectory, "open-video-analyzer-gui-upload-"));
  const inputPath = path.join(directory, `input${safeMediaExtension(fileName)}`);
  let received = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > limit) {
        const error = new Error(`input exceeds the ${limit}-byte GUI streaming index limit`);
        error.statusCode = 413;
        error.code = "INDEX_UPLOAD_TOO_LARGE";
        callback(error);
      } else {
        callback(null, chunk);
      }
    },
  });
  try {
    await pipeline(request, limiter, createWriteStream(inputPath, { flags: "wx" }), { signal });
    return { directory, inputPath, received };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    if (signal?.aborted) {
      throw analysisControlError("streaming index cancelled", "INDEX_CANCELLED", 499);
    }
    throw error;
  }
}

function runFfmpegCopyClip(ffmpegPath, args, { timeoutMs = 45_000, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    const errors = [];
    let errorSize = 0;
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error); else resolve();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`FFmpeg clip extraction timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    const abort = () => {
      child.kill("SIGKILL");
      finish(analysisControlError("analysis cancelled", "ANALYSIS_CANCELLED", 499));
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    child.stderr.on("data", (chunk) => {
      if (errorSize >= MAX_PROCESS_ERROR_BYTES) return;
      const bounded = chunk.subarray(0, MAX_PROCESS_ERROR_BYTES - errorSize);
      errors.push(bounded);
      errorSize += bounded.length;
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (code === 0) finish(null);
      else finish(new Error(Buffer.concat(errors).toString("utf8").trim() || `FFmpeg exited with code ${code}`));
    });
  });
}

async function readFileBounded(filePath, maxBytes) {
  const handle = await open(filePath, "r");
  try {
    const info = await handle.stat();
    const length = Math.min(info.size, maxBytes);
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

const LAZY_WINDOW_FRAMES = 30;
const MAX_SESSION_BYTES_LENGTH = 64 * 1024;
const MAX_WINDOW_GOP_LOOKBACK = 300;

function parseTimeBaseSeconds(rawTimeBase) {
  if (typeof rawTimeBase !== "string") return null;
  const parts = rawTimeBase.split("/");
  if (parts.length !== 2) return null;
  const num = Number(parts[0]);
  const den = Number(parts[1]);
  if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) return null;
  return num / den;
}

function normalizeProbePackets(probe) {
  const stream = probe?.streams?.[0] ?? null;
  const rawPackets = Array.isArray(probe?.packets) ? probe.packets : [];
  const filtered = rawPackets.filter(
    (pkt) => pkt.stream_index === undefined || !stream || pkt.stream_index === stream.index,
  );
  return {
    stream,
    timeBaseSeconds: parseTimeBaseSeconds(stream?.time_base),
    packets: filtered.map((pkt, idx) => {
      const pts = pkt.pts !== undefined && pkt.pts !== null ? Number(pkt.pts) : null;
      const dts = pkt.dts !== undefined && pkt.dts !== null ? Number(pkt.dts) : null;
      const duration = pkt.duration !== undefined && pkt.duration !== null ? Number(pkt.duration) : null;
      const pos = pkt.pos !== undefined && pkt.pos !== null ? Number(pkt.pos) : -1;
      const size = pkt.size !== undefined && pkt.size !== null ? Number(pkt.size) : 0;
      return {
        index: idx,
        pts: Number.isFinite(pts) ? pts : null,
        dts: Number.isFinite(dts) ? dts : null,
        duration: Number.isFinite(duration) ? duration : null,
        pos: Number.isSafeInteger(pos) && pos >= 0 ? pos : 0,
        size: Number.isSafeInteger(size) && size >= 0 ? size : 0,
        keyframe: String(pkt.flags ?? "").startsWith("K"),
      };
    }),
  };
}

function appendLazyTimelinePlaceholders(report, probed) {
  if (!report || !Array.isArray(report.frames) || !probed?.packets?.length) return report;
  const loadedCount = report.frames.length;
  for (let i = 0; i < loadedCount; i += 1) {
    report.frames[i].windowLoaded = true;
    report.frames[i].windowId = "w0";
    report.frames[i].localFrameIndex = i;
  }
  for (const obu of report.obus ?? []) {
    obu.windowId = "w0";
  }
  const totalPackets = probed.packets.length;
  const width = report.container?.width ?? probed.stream?.width ?? report.frames[0]?.headerSummary?.frameWidth ?? null;
  const height = report.container?.height ?? probed.stream?.height ?? report.frames[0]?.headerSummary?.frameHeight ?? null;
  const codec = String(report.source?.codec ?? report.container?.codec ?? probed.stream?.codec_name ?? "").toLowerCase();
  const keyTypeName = (codec === "h264" || codec === "hevc" || codec === "h265") ? "IDR" : "KEY_FRAME";
  const interTypeName = (codec === "h264" || codec === "hevc" || codec === "h265") ? "P/B" : "INTER_FRAME";

  if (totalPackets > loadedCount) {
    for (let i = loadedCount; i < totalPackets; i += 1) {
      const pkt = probed.packets[i];
      const ts = pkt.pts ?? pkt.dts ?? i;
      report.frames.push({
        schemaVersion: SCHEMA_VERSION,
        frameId: i,
        decodeIndex: i,
        timestamp: String(ts),
        pts: pkt.pts === null ? null : String(pkt.pts),
        dts: pkt.dts === null ? null : String(pkt.dts),
        duration: pkt.duration === null ? null : String(pkt.duration),
        sampleRange: { start: pkt.pos, length: pkt.size },
        payloadRange: { start: pkt.pos, length: pkt.size },
        declaredSize: pkt.size,
        complete: true,
        keyframe: pkt.keyframe,
        obuIds: [],
        windowLoaded: false,
        windowId: null,
        localFrameIndex: null,
        headerSummary: {
          frameTypeName: pkt.keyframe ? keyTypeName : interTypeName,
          frameWidth: width,
          frameHeight: height,
          showFrame: true,
          showExistingFrame: false,
        },
      });
    }
    if (report.summary && typeof report.summary === "object") {
      report.summary.frameCount = report.frames.length;
    }
  }
  report.lazyWindow = {
    enabled: totalPackets > loadedCount,
    windowSize: LAZY_WINDOW_FRAMES,
    totalFrames: report.frames.length,
    loadedFrames: loadedCount,
    loadedRanges: loadedCount > 0 ? [[0, loadedCount - 1]] : [],
  };
  return report;
}

async function readSessionByteSlice(filePath, start, length) {
  const safeStart = Math.max(0, Math.floor(Number(start) || 0));
  const safeLength = Math.max(1, Math.min(MAX_SESSION_BYTES_LENGTH, Math.floor(Number(length) || 4096)));
  const handle = await open(filePath, "r");
  try {
    const info = await handle.stat();
    const totalSize = info.size;
    if (safeStart >= totalSize) {
      return { start: safeStart, length: 0, totalSize, bytesBase64: "" };
    }
    const readLen = Math.min(safeLength, totalSize - safeStart);
    const buffer = Buffer.allocUnsafe(readLen);
    let offset = 0;
    while (offset < readLen) {
      const { bytesRead } = await handle.read(buffer, offset, readLen - offset, safeStart + offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return {
      start: safeStart,
      length: offset,
      totalSize,
      bytesBase64: buffer.subarray(0, offset).toString("base64"),
    };
  } finally {
    await handle.close();
  }
}

function findMatchingGlobalStartFrame(packets, analyzedFrames, expectedKfIdx, targetFrame) {
  if (!Array.isArray(packets) || packets.length === 0 || !Array.isArray(analyzedFrames) || analyzedFrames.length === 0) {
    return expectedKfIdx;
  }
  const firstFrame = analyzedFrames[0];
  const firstPts = firstFrame?.pts != null ? Number(firstFrame.pts) : null;
  const firstDts = firstFrame?.dts != null ? Number(firstFrame.dts) : null;
  const firstSize = Number(firstFrame?.declaredSize ?? 0);
  const searchMin = Math.max(0, expectedKfIdx - 150);
  const searchMax = Math.min(packets.length - 1, Math.max(targetFrame + 10, expectedKfIdx + 60));

  // Prefer exact PTS match nearest to expectedKfIdx
  if (Number.isFinite(firstPts)) {
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = searchMin; i <= searchMax; i += 1) {
      if (packets[i].pts === firstPts) {
        const dist = Math.abs(i - expectedKfIdx);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
    }
    if (bestIdx >= 0) return bestIdx;
  }
  if (Number.isFinite(firstDts)) {
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = searchMin; i <= searchMax; i += 1) {
      if (packets[i].dts === firstDts) {
        const dist = Math.abs(i - expectedKfIdx);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
    }
    if (bestIdx >= 0) return bestIdx;
  }
  // Fallback: match keyframe + size near expectedKfIdx
  if (firstSize > 0) {
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = searchMin; i <= searchMax; i += 1) {
      if (packets[i].keyframe && Math.abs(packets[i].size - firstSize) <= 16) {
        const dist = Math.abs(i - expectedKfIdx);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
    }
    if (bestIdx >= 0) return bestIdx;
  }
  return expectedKfIdx;
}

async function extractSessionWindowClip(
  session,
  targetFrame,
  count,
  { ffmpegPath = "ffmpeg", signal = null } = {},
) {
  const packets = session.packets ?? [];
  const totalFrames = packets.length;
  const safeTarget = Math.max(0, Math.min(Math.max(0, totalFrames - 1), targetFrame));
  const safeCount = Math.max(1, Math.min(60, count));

  // Find nearest keyframe <= safeTarget (within MAX_WINDOW_GOP_LOOKBACK)
  let kfIdx = safeTarget;
  const minLookback = Math.max(0, safeTarget - MAX_WINDOW_GOP_LOOKBACK);
  let foundKf = false;
  for (let i = safeTarget; i >= minLookback; i -= 1) {
    if (packets[i]?.keyframe) {
      kfIdx = i;
      foundKf = true;
      break;
    }
  }
  if (!foundKf) kfIdx = minLookback;

  const firstTs = packets[0]?.dts ?? packets[0]?.pts ?? 0;
  const kfTs = packets[kfIdx]?.dts ?? packets[kfIdx]?.pts ?? null;
  const tb = session.timeBaseSeconds;
  let seekSeconds = null;
  if (kfIdx > 0 && tb && Number.isFinite(kfTs) && Number.isFinite(firstTs)) {
    const rawSec = (kfTs - firstTs) * tb;
    if (rawSec > 0.001) seekSeconds = rawSec;
  }

  const ext = safeMediaExtension(session.fileName);
  const preferMp4 = ext === ".mp4" || ext === ".m4v" || ext === ".mov";
  const targets = preferMp4
    ? [
      { ext: ".mkv", extra: [] },
      { ext: ".mp4", extra: ["-movflags", "+faststart"] },
    ]
    : [{ ext: ".mkv", extra: [] }];

  const countCandidates = [...new Set([safeCount, Math.min(safeCount, 15), Math.min(safeCount, 5), 1])];
  const windowTag = `${safeTarget}-${Date.now().toString(36)}`;
  for (const tryCount of countCandidates) {
    const windowEnd = Math.min(Math.max(0, totalFrames - 1), safeTarget + tryCount - 1);
    const frameCount = Math.max(tryCount, windowEnd - kfIdx + 1) + 4;
    for (const target of targets) {
      const clipPath = path.join(session.directory, `win-${windowTag}-${tryCount}${target.ext}`);
      try {
        const args = [
          "-hide_banner", "-loglevel", "error", "-y",
          ...(seekSeconds !== null ? ["-ss", seekSeconds.toFixed(4)] : []),
          "-i", session.inputPath,
          "-map", "0:V:0",
          "-c:v", "copy",
          "-copyts",
          "-frames:v", String(frameCount),
          ...target.extra,
          clipPath,
        ];
        await runFfmpegCopyClip(ffmpegPath, args, { signal });
        const info = await stat(clipPath);
        if (info.size > 0 && info.size <= MAX_UPLOAD_BYTES) {
          const clipBuffer = await readFile(clipPath);
          return {
            clipPath,
            clipBuffer,
            clipName: `window-${safeTarget}${target.ext}`,
            expectedKfIdx: kfIdx,
          };
        }
        await rm(clipPath, { force: true }).catch(() => {});
        // Exceeded MAX_UPLOAD_BYTES; try smaller window count
        break;
      } catch (error) {
        await rm(clipPath, { force: true }).catch(() => {});
        if (signal?.aborted || error?.code === "ANALYSIS_CANCELLED") throw error;
      }
    }
  }
  throw new Error(`Failed to extract frame window starting at frame ${safeTarget}`);
}

async function extractLargeFileAnalysisClip(
  inputPath,
  directory,
  { fileName = "upload.media", fileSize = 0, ffmpegPath = "ffmpeg", signal = null, frameLimitOverride = null } = {},
) {
  const ext = safeMediaExtension(fileName);
  const clipMaxBytes = Math.min(MAX_UPLOAD_BYTES, 96 * 1024 * 1024);
  if (fileSize > 0 && fileSize <= clipMaxBytes && !frameLimitOverride) {
    return {
      clipBuffer: await readFile(inputPath),
      clipPath: inputPath,
      clipName: safeSourceName(fileName),
      windowed: false,
      windowFrames: null,
    };
  }
  const preferMp4 = ext === ".mp4" || ext === ".m4v" || ext === ".mov";
  const targets = preferMp4
    ? [
      { ext: ".mp4", extra: ["-movflags", "+faststart"] },
      { ext: ".mkv", extra: [] },
    ]
    : [{ ext: ".mkv", extra: [] }];

  const limits = frameLimitOverride ? [frameLimitOverride] : [LAZY_WINDOW_FRAMES, 15];
  for (const frameLimit of limits) {
    for (const target of targets) {
      const clipPath = path.join(directory, `clip-${frameLimit}${target.ext}`);
      try {
        await runFfmpegCopyClip(
          ffmpegPath,
          [
            "-hide_banner", "-loglevel", "error", "-y",
            "-i", inputPath,
            "-map", "0:V:0",
            "-c:v", "copy",
            "-frames:v", String(frameLimit),
            ...target.extra,
            clipPath,
          ],
          { signal },
        );
        const info = await stat(clipPath);
        if (info.size > 0 && info.size <= MAX_UPLOAD_BYTES) {
          return {
            clipBuffer: await readFile(clipPath),
            clipPath,
            clipName: `${path.basename(safeSourceName(fileName), path.extname(safeSourceName(fileName)))}${target.ext}`,
            windowed: true,
            windowFrames: frameLimit,
          };
        }
        await rm(clipPath, { force: true }).catch(() => {});
        // Clip exceeded MAX_UPLOAD_BYTES; try a smaller frame window.
        break;
      } catch (error) {
        await rm(clipPath, { force: true }).catch(() => {});
        if (signal?.aborted || error?.code === "ANALYSIS_CANCELLED") throw error;
      }
    }
  }
  // Fallback for raw elementary streams or unusual containers that cannot be remuxed cleanly.
  const prefixBytes = Math.min(fileSize || 32 * 1024 * 1024, 32 * 1024 * 1024);
  return {
    clipBuffer: await readFileBounded(inputPath, prefixBytes),
    clipPath: inputPath,
    clipName: safeSourceName(fileName),
    windowed: true,
    windowFrames: null,
  };
}

function deserializeWorkerError(data = {}) {
  const error = new Error(data.message || "analysis worker failed");
  error.name = data.name || "Error";
  if (Number.isInteger(data.statusCode)) error.statusCode = data.statusCode;
  if (typeof data.code === "string") error.code = data.code;
  return error;
}

function analysisControlError(message, code, statusCode) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

export function analyzeGuiJsonInWorker(
  input,
  rawName = "upload.obu",
  {
    signal = null,
    timeoutMs = GUI_ANALYSIS_TIMEOUT_MS,
    WorkerClass = Worker,
    snapshotDirectory = null,
    returnDetails = false,
    nativeDemuxWorkerExecutable = null,
    nativeInspectionWorkerExecutable = null,
    ffprobePath = "ffprobe",
  } = {},
) {
  if (!Buffer.isBuffer(input)) {
    return Promise.reject(new TypeError("analyzeGuiJsonInWorker expects a Buffer"));
  }
  if (input.length > MAX_UPLOAD_BYTES) {
    const error = new Error(`input exceeds the ${MAX_UPLOAD_BYTES}-byte GUI limit`);
    error.statusCode = 413;
    return Promise.reject(error);
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    return Promise.reject(new RangeError("timeoutMs must be a positive safe integer"));
  }
  if (snapshotDirectory !== null && typeof snapshotDirectory !== "string") {
    return Promise.reject(new TypeError("snapshotDirectory must be a path string or null"));
  }
  if (nativeDemuxWorkerExecutable !== null
      && (typeof nativeDemuxWorkerExecutable !== "string"
          || nativeDemuxWorkerExecutable.length === 0)) {
    return Promise.reject(new TypeError(
      "nativeDemuxWorkerExecutable must be a non-empty path string or null",
    ));
  }
  if (nativeInspectionWorkerExecutable !== null
      && (typeof nativeInspectionWorkerExecutable !== "string"
          || nativeInspectionWorkerExecutable.length === 0)) {
    return Promise.reject(new TypeError(
      "nativeInspectionWorkerExecutable must be a non-empty path string or null",
    ));
  }
  if (typeof ffprobePath !== "string" || ffprobePath.length === 0) {
    return Promise.reject(new TypeError("ffprobePath must be a non-empty string"));
  }
  if (signal?.aborted) {
    return Promise.reject(analysisControlError(
      "analysis cancelled", "ANALYSIS_CANCELLED", 499,
    ));
  }

  return new Promise((resolve, reject) => {
    const transferred = Uint8Array.from(input);
    const worker = new WorkerClass(new URL("./analyze-worker.js", import.meta.url), {
      workerData: {
        input: transferred,
        sourceName: safeSourceName(rawName),
        maxObus: MAX_GUI_OBUS,
        maxSyntaxNodes: MAX_GUI_SYNTAX_NODES,
        maxFrames: MAX_GUI_FRAMES,
        snapshotDirectory: snapshotDirectory === null ? null : path.resolve(snapshotDirectory),
        nativeDemuxWorkerExecutable: nativeDemuxWorkerExecutable === null
          ? null
          : path.resolve(nativeDemuxWorkerExecutable),
        nativeInspectionWorkerExecutable: nativeInspectionWorkerExecutable === null
          ? null
          : path.resolve(nativeInspectionWorkerExecutable),
        ffprobePath,
      },
      transferList: [transferred.buffer],
      resourceLimits: GUI_WORKER_RESOURCE_LIMITS,
    });
    let settled = false;
    const cleanup = () => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      worker.removeAllListeners();
    };
    const finish = (error, json) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error); else resolve(json);
    };
    const stop = (error) => {
      try {
        worker.postMessage({ type: "abort" });
      } catch {
        // The worker may already be exiting.
      }
      const forcedTermination = setTimeout(() => {
        Promise.resolve(worker.terminate()).catch(() => {});
      }, 100);
      forcedTermination.unref?.();
      finish(error);
    };
    const abort = () => stop(analysisControlError(
      "analysis cancelled", "ANALYSIS_CANCELLED", 499,
    ));
    const timeout = setTimeout(
      () => stop(analysisControlError(
        `analysis timed out after ${timeoutMs} ms`, "ANALYSIS_TIMEOUT", 504,
      )),
      timeoutMs,
    );
    signal?.addEventListener("abort", abort, { once: true });
    worker.once("message", (message) => {
      if (message?.ok && typeof message.json === "string") {
        finish(null, returnDetails ? { json: message.json, snapshot: message.snapshot ?? null } : message.json);
      }
      else finish(deserializeWorkerError(message?.error));
    });
    worker.once("error", (error) => finish(error));
    worker.once("exit", (code) => {
      if (code !== 0) finish(new Error(`analysis worker exited with code ${code}`));
      else finish(new Error("analysis worker exited before returning a report"));
    });
  });
}

const PIPE_CLOSE_ERROR_CODES = new Set([
  "EPIPE", "EOF", "ECONNRESET", "ERR_STREAM_DESTROYED", "ERR_STREAM_WRITE_AFTER_END",
]);

function isIsoBmffBuffer(input) {
  if (input.length < 12) return false;
  const boxType = input.toString("ascii", 4, 8);
  return ["ftyp", "moov", "mdat", "free", "wide", "skip", "styp"].includes(boxType);
}

function isMediaSource(input) {
  return Buffer.isBuffer(input) || (typeof input === "string" && input.length > 0);
}

async function withMediaInput(input, temporaryDirectory, runner) {
  if (typeof input === "string" && input.length > 0) {
    return runner(input, false);
  }
  const tempDir = await mkdtemp(path.join(temporaryDirectory, "ova-media-"));
  const tempPath = path.join(tempDir, "input.media");
  try {
    await writeFile(tempPath, input);
    return await runner(tempPath, false);
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function wrapMediaToolError(error, fallbackMessage) {
  if (error?.statusCode) return error;
  const wrapped = new Error(
    error?.code === "ENOENT"
      ? "FFmpeg executable was not found"
      : (typeof error?.message === "string" && error.message.trim().length > 0
        ? error.message.trim().replace(/\s+/g, " ").slice(0, 400)
        : fallbackMessage),
  );
  if (error?.code === "ENOENT") {
    wrapped.statusCode = 503;
    wrapped.code = "FFMPEG_NOT_FOUND";
  } else if (/timed out/i.test(wrapped.message)) {
    wrapped.statusCode = 504;
    wrapped.code = "FFMPEG_TIMEOUT";
  } else {
    wrapped.statusCode = 422;
    wrapped.code = "FFMPEG_DECODE_FAILED";
  }
  return wrapped;
}

export async function decodeFramePreview(
  input,
  frameIndex,
  { ffmpegPath = "ffmpeg", timeoutMs = 30000, signal = null, temporaryDirectory = os.tmpdir(), overlay = null } = {},
) {
  if (!isMediaSource(input)) throw new TypeError("decodeFramePreview expects a Buffer or file path");
  if (!Number.isInteger(frameIndex) || frameIndex < 0) throw new RangeError("frame index must be non-negative");
  if (signal?.aborted) throw new Error("FFmpeg preview cancelled");
  const showMv = overlay === "mv";
  return withMediaInput(input, temporaryDirectory, (inputSpec, usePipe) => new Promise((resolve, reject) => {
    const vf = showMv
      ? `select=eq(n\\,${frameIndex}),codecview=mv=pf+bf+bb`
      : `select=eq(n\\,${frameIndex})`;
    const args = [
      "-hide_banner", "-loglevel", "error",
      "-noautorotate",
      ...(showMv ? ["-flags2", "+export_mvs"] : []),
      "-i", inputSpec,
      "-map", "0:V:0",
      "-vf", vf, "-fps_mode", "passthrough", "-frames:v", "1",
      "-pix_fmt", "rgb24",
      "-f", "image2pipe", "-vcodec", "png", "pipe:1",
    ];
    const child = spawn(ffmpegPath, args, {
      stdio: [usePipe ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const output = [];
    const errors = [];
    let errorSize = 0;
    let outputSize = 0;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`FFmpeg preview timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    const abort = () => {
      child.kill("SIGKILL");
      finish(new Error("FFmpeg preview cancelled"));
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk) => {
      outputSize += chunk.length;
      if (outputSize > MAX_PREVIEW_BYTES) {
        child.kill("SIGKILL");
        finish(new Error("decoded preview exceeds the output limit"));
        return;
      }
      output.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      if (errorSize >= MAX_PROCESS_ERROR_BYTES) return;
      const bounded = chunk.subarray(0, MAX_PROCESS_ERROR_BYTES - errorSize);
      errors.push(bounded);
      errorSize += bounded.length;
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (code !== 0) {
        finish(new Error(Buffer.concat(errors).toString("utf8").trim() || `FFmpeg exited with code ${code}`));
      } else if (outputSize === 0) {
        finish(new Error(`frame ${frameIndex} produced no preview`));
      } else {
        finish(null, Buffer.concat(output, outputSize));
      }
    });
    if (usePipe) {
      child.stdin.on("error", (error) => {
        if (!PIPE_CLOSE_ERROR_CODES.has(error.code)) finish(error);
      });
      child.stdin.end(input);
    }
  }));
}

export async function analyzeFrameLuma(
  input,
  frameIndex,
  { ffmpegPath = "ffmpeg", timeoutMs = 15000, signal = null, temporaryDirectory = os.tmpdir() } = {},
) {
  if (!isMediaSource(input)) throw new TypeError("analyzeFrameLuma expects a Buffer or file path");
  if (!Number.isInteger(frameIndex) || frameIndex < 0) throw new RangeError("frame index must be non-negative");
  if (signal?.aborted) throw new Error("FFmpeg luma analysis cancelled");
  return withMediaInput(input, temporaryDirectory, (inputSpec, usePipe) => new Promise((resolve, reject) => {
    const args = [
      "-hide_banner", "-loglevel", "error", "-i", inputSpec,
      "-map", "0:V:0",
      "-vf", `select=eq(n\\,${frameIndex}),format=gray`, "-fps_mode", "passthrough", "-frames:v", "1",
      "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1",
    ];
    const child = spawn(ffmpegPath, args, {
      stdio: [usePipe ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const histogram = Array(256).fill(0);
    let sampleCount = 0;
    let sum = 0;
    let sumSquares = 0;
    const errors = [];
    let errorSize = 0;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`FFmpeg luma analysis timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    const abort = () => {
      child.kill("SIGKILL");
      finish(new Error("FFmpeg luma analysis cancelled"));
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk) => {
      sampleCount += chunk.length;
      if (sampleCount > MAX_LUMA_BYTES) {
        child.kill("SIGKILL");
        finish(new Error("decoded luma plane exceeds the analysis limit"));
        return;
      }
      for (const value of chunk) {
        histogram[value] += 1;
        sum += value;
        sumSquares += value * value;
      }
    });
    child.stderr.on("data", (chunk) => {
      if (errorSize >= MAX_PROCESS_ERROR_BYTES) return;
      const bounded = chunk.subarray(0, MAX_PROCESS_ERROR_BYTES - errorSize);
      errors.push(bounded);
      errorSize += bounded.length;
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (code !== 0) {
        finish(new Error(Buffer.concat(errors).toString("utf8").trim() || `FFmpeg exited with code ${code}`));
      } else if (sampleCount === 0) {
        finish(new Error(`frame ${frameIndex} produced no luma samples`));
      } else {
        const mean = sum / sampleCount;
        finish(null, {
          frameIndex,
          sampleCount,
          minimum: histogram.findIndex((count) => count > 0),
          maximum: histogram.findLastIndex((count) => count > 0),
          mean,
          standardDeviation: Math.sqrt(Math.max(0, sumSquares / sampleCount - mean * mean)),
          histogram,
        });
      }
    });
    if (usePipe) {
      child.stdin.on("error", (error) => {
        if (!PIPE_CLOSE_ERROR_CODES.has(error.code)) finish(error);
      });
      child.stdin.end(input);
    }
  }));
}

const MAX_THUMBNAIL_COUNT = 80;
const MAX_THUMBNAIL_STREAM_BYTES = 8 * 1024 * 1024;

function splitMjpegFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length - 1) {
    if (buffer[offset] === 0xff && buffer[offset + 1] === 0xd8) {
      let end = offset + 2;
      while (end < buffer.length - 1) {
        if (buffer[end] === 0xff && buffer[end + 1] === 0xd9) {
          frames.push(buffer.subarray(offset, end + 2));
          offset = end + 2;
          break;
        }
        end += 1;
      }
      if (end >= buffer.length - 1) break;
    } else {
      offset += 1;
    }
  }
  return frames;
}

export async function decodeFrameThumbnails(
  input,
  {
    count = 60,
    width = 144,
    totalFrames = null,
    ffmpegPath = "ffmpeg",
    timeoutMs = 15000,
    signal = null,
    temporaryDirectory = os.tmpdir(),
  } = {},
) {
  if (!isMediaSource(input)) throw new TypeError("decodeFrameThumbnails expects a Buffer or file path");
  const boundedCount = Math.max(1, Math.min(MAX_THUMBNAIL_COUNT, Math.trunc(Number(count) || 1)));
  const boundedWidth = Math.max(48, Math.min(240, Math.trunc(Number(width) || 144)));
  const sourceFrameCount = Number.isSafeInteger(totalFrames) && totalFrames > 0 ? totalFrames : null;
  const outputCount = sourceFrameCount ? Math.min(boundedCount, sourceFrameCount) : boundedCount;
  const sourceIndices = sourceFrameCount
    ? Array.from({ length: outputCount }, (_, index) => outputCount === 1 ? 0 : Math.round(index * (sourceFrameCount - 1) / (outputCount - 1)))
    : null;
  if (signal?.aborted) throw new Error("FFmpeg thumbnails cancelled");
  return withMediaInput(input, temporaryDirectory, (inputSpec, usePipe) => new Promise((resolve, reject) => {
    const args = [
      "-hide_banner", "-loglevel", "error", "-i", inputSpec,
      "-map", "0:V:0",
      "-vf", `${sourceIndices ? `select=${sourceIndices.map((index) => `eq(n\\,${index})`).join("+")},` : ""}scale=${boundedWidth}:-2:flags=fast_bilinear`,
      "-fps_mode", "passthrough",
      "-frames:v", String(outputCount),
      "-q:v", "6",
      "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
    ];
    const child = spawn(ffmpegPath, args, {
      stdio: [usePipe ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const chunks = [];
    const errors = [];
    let totalBytes = 0;
    let errorSize = 0;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`FFmpeg thumbnails timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    const abort = () => {
      child.kill("SIGKILL");
      finish(new Error("FFmpeg thumbnails cancelled"));
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_THUMBNAIL_STREAM_BYTES) {
        child.kill("SIGKILL");
        finish(new Error("decoded thumbnails exceed the output limit"));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      if (errorSize >= MAX_PROCESS_ERROR_BYTES) return;
      const bounded = chunk.subarray(0, MAX_PROCESS_ERROR_BYTES - errorSize);
      errors.push(bounded);
      errorSize += bounded.length;
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (code !== 0 && totalBytes === 0) {
        finish(new Error(Buffer.concat(errors).toString("utf8").trim() || `FFmpeg exited with code ${code}`));
        return;
      }
      const frames = splitMjpegFrames(Buffer.concat(chunks, totalBytes));
      finish(null, {
        thumbnails: frames.map((jpeg, index) => ({
          index: sourceIndices?.[index] ?? index,
          sourceOutputIndex: sourceIndices?.[index] ?? index,
          dataUrl: `data:image/jpeg;base64,${jpeg.toString("base64")}`,
        })),
      });
    });
    if (usePipe) {
      child.stdin.on("error", (error) => {
        if (!PIPE_CLOSE_ERROR_CODES.has(error.code)) finish(error);
      });
      child.stdin.end(input);
    }
  }));
}

async function serveStatic(requestPath, response, publicDirectory, method = "GET") {
  const routePath = requestPath === "/" ? "/index.html" : requestPath;
  let decoded;
  try {
    decoded = decodeURIComponent(routePath);
  } catch {
    sendJson(response, 400, { error: "invalid URL encoding" });
    return;
  }
  const relative = decoded.replace(/^\/+/, "");
  const target = path.resolve(publicDirectory, relative);
  const rootPrefix = `${path.resolve(publicDirectory)}${path.sep}`;
  if (!target.startsWith(rootPrefix)) {
    sendJson(response, 403, { error: "path is outside the public directory" });
    return;
  }
  let metadata;
  try {
    metadata = await stat(target);
  } catch (error) {
    if (error.code === "ENOENT") {
      sendJson(response, 404, { error: "not found" });
      return;
    }
    throw error;
  }
  if (!metadata.isFile()) {
    sendJson(response, 404, { error: "not found" });
    return;
  }
  response.writeHead(200, {
    "content-type": MIME_TYPES.get(path.extname(target)) ?? "application/octet-stream",
    "content-length": metadata.size,
    "cache-control": "no-cache",
    "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
  });
  if (method === "HEAD") {
    response.end();
    return;
  }
  const stream = createReadStream(target);
  stream.on("error", () => {
    if (!response.destroyed) response.destroy();
  });
  stream.pipe(response);
}

async function withClientAbort(request, response, work) {
  const controller = new AbortController();
  const abort = () => controller.abort("client-disconnected");
  const close = () => {
    if (!response.writableEnded) abort();
  };
  request.once("aborted", abort);
  response.once?.("close", close);
  try {
    return await work(controller);
  } finally {
    request.removeListener("aborted", abort);
    response.removeListener?.("close", close);
  }
}

export function createGuiServer({
  publicDirectory = DEFAULT_PUBLIC_DIRECTORY,
  maxConcurrentAnalyses = MAX_GUI_ANALYSIS_WORKERS,
  maxConcurrentIndexes = MAX_GUI_INDEX_WORKERS,
  snapshotDirectory = null,
  nativeDemuxWorkerExecutable = null,
  nativeInspectionWorkerExecutable = null,
  h264InspectorExecutable = null,
  ffBlockInspectorExecutable = null,
  hevcInspectorExecutable = null,
  vp9InspectorExecutable = null,
  ffmpegPath = "ffmpeg",
  ffprobePath = "ffprobe",
  analyzeInWorker = analyzeGuiJsonInWorker,
  indexFileToSnapshot = indexGuiFileToSnapshot,
  inspectSnapshotFrame = inspectSnapshotFrameWindow,
  streamUploadLimitBytes = GUI_STREAM_UPLOAD_LIMIT_BYTES,
  temporaryDirectory = os.tmpdir(),
  preflight = null,
} = {}) {
  if (!Number.isSafeInteger(streamUploadLimitBytes) || streamUploadLimitBytes < 1) {
    throw new RangeError("streamUploadLimitBytes must be a positive safe integer");
  }
  if (typeof temporaryDirectory !== "string" || temporaryDirectory.length === 0) {
    throw new TypeError("temporaryDirectory must be a non-empty path string");
  }
  if (typeof ffmpegPath !== "string" || ffmpegPath.length === 0
      || typeof ffprobePath !== "string" || ffprobePath.length === 0) {
    throw new TypeError("ffmpegPath and ffprobePath must be non-empty strings");
  }
  const analysisGate = createAnalysisGate(maxConcurrentAnalyses);
  const indexGate = createConcurrencyGate(maxConcurrentIndexes, {
    code: "INDEX_CAPACITY_EXHAUSTED",
    message: "streaming index capacity is exhausted",
  });
  const mediaGate = createConcurrencyGate(4, {
    code: "MEDIA_CAPACITY_EXHAUSTED",
    message: "media decoding capacity is exhausted",
  });
  const snapshotRoot = snapshotDirectory === null ? null : path.resolve(snapshotDirectory);
  const nativeDemuxWorker = nativeDemuxWorkerExecutable === null
    ? null
    : path.resolve(nativeDemuxWorkerExecutable);
  const nativeInspectionWorker = nativeInspectionWorkerExecutable === null
    ? null
    : path.resolve(nativeInspectionWorkerExecutable);
  const h264Inspector = h264InspectorExecutable === null
    ? null
    : path.resolve(h264InspectorExecutable);
  const ffBlockInspector = ffBlockInspectorExecutable === null
    ? null
    : path.resolve(ffBlockInspectorExecutable);
  const hevcInspector = hevcInspectorExecutable === null
    ? null
    : path.resolve(hevcInspectorExecutable);
  const vp9Inspector = vp9InspectorExecutable === null
    ? null
    : path.resolve(vp9InspectorExecutable);
  const mediaSessions = new Map();
  const MAX_MEDIA_SESSIONS = 4;
  const registerMediaSession = (session) => {
    const id = randomBytes(16).toString("hex");
    mediaSessions.set(id, { ...session, id, createdAt: Date.now() });
    while (mediaSessions.size > MAX_MEDIA_SESSIONS) {
      const oldestId = mediaSessions.keys().next().value;
      const oldest = mediaSessions.get(oldestId);
      mediaSessions.delete(oldestId);
      if (oldest?.directory) rm(oldest.directory, { recursive: true, force: true }).catch(() => {});
    }
    return id;
  };
  const cleanupAllMediaSessions = () => {
    for (const session of mediaSessions.values()) {
      if (session?.directory) rm(session.directory, { recursive: true, force: true }).catch(() => {});
    }
    mediaSessions.clear();
  };
  const resolveSessionFilePath = (sessionId, { windowId = null, preferFull = false } = {}) => {
    const session = mediaSessions.get(sessionId);
    if (!session) {
      throw analysisControlError("media session not found or expired", "MEDIA_SESSION_NOT_FOUND", 404);
    }
    if (windowId && session.windows?.has(windowId)) {
      return session.windows.get(windowId).clipPath;
    }
    if (preferFull && session.inputPath) {
      return session.inputPath;
    }
    return session.clipPath || session.inputPath;
  };
  const resolveMediaRequestInput = async (request, url) => {
    const sessionId = url.searchParams.get("session");
    if (sessionId) {
      request.resume();
      const windowId = url.searchParams.get("window");
      const preferFull = url.searchParams.get("source") === "full";
      return resolveSessionFilePath(sessionId, { windowId, preferFull });
    }
    return readRequestBody(request);
  };
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      if (request.method === "GET" && url.pathname === "/api/health") {
        sendJson(response, 200, {
          status: "ok",
          service: "open-video-analyzer-gui",
          uploadLimitBytes: MAX_UPLOAD_BYTES,
          analysisTimeoutMs: GUI_ANALYSIS_TIMEOUT_MS,
          analysisWorkers: {
            active: analysisGate.active,
            limit: analysisGate.limit,
          },
          indexWorkers: {
            active: indexGate.active,
            limit: indexGate.limit,
          },
          streamingIndexUploadLimitBytes: streamUploadLimitBytes,
          analysisBudgets: {
            frames: MAX_GUI_FRAMES,
            obus: MAX_GUI_OBUS,
            syntaxNodes: MAX_GUI_SYNTAX_NODES,
          },
          containerDemux: nativeDemuxWorker === null
            ? { implementation: "ffprobe-reference", isolatedProcess: true }
            : { implementation: "ova-native-worker-v1", isolatedProcess: true },
          blockInspection: nativeInspectionWorker === null
            ? { enabled: false }
            : { enabled: true, implementation: "ova-native-inspection-worker-v2", isolatedProcess: true },
          blockInspectionCodecs: {
            av1: nativeInspectionWorker !== null,
            h264: h264Inspector !== null || ffBlockInspector !== null || Boolean(ffmpegPath),
            hevc: hevcInspector !== null,
            vp9: vp9Inspector !== null,
          },
          onDemandBlockInspectionCodecs: {
            av1: false,
            h264: h264Inspector !== null || ffBlockInspector !== null || Boolean(ffmpegPath),
            hevc: hevcInspector !== null,
            vp9: vp9Inspector !== null,
          },
          snapshotStore: {
            enabled: snapshotRoot !== null,
            cacheGcMinimumAgeMs: DEFAULT_CACHE_GC_MINIMUM_AGE_MS,
          },
          preflight,
          capabilities: preflight?.capabilities ?? null,
        });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/index") {
        if (snapshotRoot === null) {
          sendJson(response, 409, {
            error: "snapshot store is disabled",
            code: "SNAPSHOT_STORE_DISABLED",
          });
          return;
        }
        const result = await indexGate.run(async () => {
          const controller = new AbortController();
          const abort = () => controller.abort("client-disconnected");
          const close = () => {
            if (!response.writableEnded) abort();
          };
          request.once("aborted", abort);
          response.once?.("close", close);
          let staged = null;
          try {
            staged = await stageGuiUpload(request, {
              signal: controller.signal,
              limit: streamUploadLimitBytes,
              temporaryDirectory,
              fileName: url.searchParams.get("name"),
            });
            return await indexFileToSnapshot(
              staged.inputPath,
              url.searchParams.get("name"),
              {
                snapshotDirectory: snapshotRoot,
                signal: controller.signal,
                ffprobePath,
              },
            );
          } finally {
            request.removeListener("aborted", abort);
            response.removeListener?.("close", close);
            if (staged) await rm(staged.directory, { recursive: true, force: true });
          }
        });
        sendJson(response, result.created ? 201 : 200, result);
        return;
      }
      if ((request.method === "GET" || request.method === "POST") &&
          url.pathname === "/api/cache-gc") {
        if (snapshotRoot === null) {
          sendJson(response, 404, {
            error: "snapshot store is disabled",
            code: "SNAPSHOT_STORE_DISABLED",
          });
          return;
        }
        let minimumAgeMs = Number(
          url.searchParams.get("minimumAgeMs") ?? DEFAULT_CACHE_GC_MINIMUM_AGE_MS,
        );
        let expectedPlanId = null;
        if (request.method === "POST") {
          let input;
          try {
            input = JSON.parse((await readRequestBody(
              request, MAX_SNAPSHOT_INSPECTION_JSON_BYTES,
            )).toString("utf8"));
          } catch (error) {
            if (error.statusCode) throw error;
            sendJson(response, 400, {
              error: "cache GC body must be valid JSON",
              code: "CACHE_GC_INVALID",
            });
            return;
          }
          if (!input || typeof input !== "object" || Array.isArray(input)) {
            sendJson(response, 400, {
              error: "cache GC body must be an object",
              code: "CACHE_GC_INVALID",
            });
            return;
          }
          minimumAgeMs = input.minimumAgeMs;
          expectedPlanId = input.planId;
        }
        if (!Number.isSafeInteger(minimumAgeMs) || minimumAgeMs < 0 ||
            (request.method === "POST" &&
              (typeof expectedPlanId !== "string" || !/^[0-9a-f]{64}$/.test(expectedPlanId)))) {
          sendJson(response, 400, {
            error: "cache GC requires a non-negative minimumAgeMs and current planId",
            code: "CACHE_GC_INVALID",
          });
          return;
        }
        try {
          sendJson(response, 200, await garbageCollectSnapshotCache(snapshotRoot, {
            apply: request.method === "POST",
            expectedPlanId,
            minimumAgeMs,
          }));
        } catch (error) {
          if (error.code !== "CACHE_GC_PLAN_STALE") throw error;
          sendJson(response, 409, { error: error.message, code: error.code });
        }
        return;
      }
      const snapshotQueryMatch = url.pathname.match(
        /^\/api\/snapshots\/([0-9a-f]{64})\/query$/,
      );
      if (request.method === "POST" && snapshotQueryMatch) {
        if (snapshotRoot === null) {
          sendJson(response, 404, {
            error: "snapshot store is disabled",
            code: "SNAPSHOT_STORE_DISABLED",
          });
          return;
        }
        let input;
        try {
          input = JSON.parse((await readRequestBody(
            request, MAX_SNAPSHOT_QUERY_JSON_BYTES,
          )).toString("utf8"));
        } catch (error) {
          if (error.statusCode) throw error;
          sendJson(response, 400, {
            error: "snapshot query body must be valid JSON",
            code: "SNAPSHOT_QUERY_INVALID",
          });
          return;
        }
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          sendJson(response, 400, {
            error: "snapshot query body must be an object",
            code: "SNAPSHOT_QUERY_INVALID",
          });
          return;
        }
        try {
          const queryResult = await withClientAbort(request, response, async (controller) => {
            const timeout = setTimeout(() => controller.abort("timeout"), SNAPSHOT_QUERY_TIMEOUT_MS);
            try {
              return await querySnapshot(
                snapshotRoot, snapshotQueryMatch[1], input, { signal: controller.signal },
              );
            } finally {
              clearTimeout(timeout);
            }
          });
          sendJson(response, 200, queryResult);
        } catch (error) {
          if (error.code === "ENOENT") {
            sendJson(response, 404, {
              error: "snapshot not found",
              code: "SNAPSHOT_NOT_FOUND",
            });
            return;
          }
          if (error instanceof TypeError || error instanceof RangeError ||
              /snapshot query pageToken|projection paths must be unique/.test(error.message)) {
            sendJson(response, 400, {
              error: error.message,
              code: "SNAPSHOT_QUERY_INVALID",
            });
            return;
          }
          if (error.code === "SNAPSHOT_QUERY_CANCELLED" ||
              error.code === "SNAPSHOT_QUERY_TIMEOUT") {
            sendJson(response, error.statusCode, { error: error.message, code: error.code });
            return;
          }
          throw error;
        }
        return;
      }
      const snapshotMatch = url.pathname.match(
        /^\/api\/snapshots\/([0-9a-f]{64})\/(manifest|frames|obus|syntaxNodes|diagnostics)$/,
      );
      if (request.method === "GET" && snapshotMatch) {
        if (snapshotRoot === null) {
          sendJson(response, 404, {
            error: "snapshot store is disabled",
            code: "SNAPSHOT_STORE_DISABLED",
          });
          return;
        }
        const [, snapshotId, collection] = snapshotMatch;
        try {
          if (collection === "manifest") {
            sendJson(response, 200, await readSnapshotManifest(snapshotRoot, snapshotId));
            return;
          }
          const offset = Number(url.searchParams.get("offset") ?? 0);
          const limit = Number(url.searchParams.get("limit") ?? 1_000);
          if (!Number.isSafeInteger(offset) || offset < 0 ||
              !Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
            sendJson(response, 400, {
              error: "snapshot page requires offset >= 0 and limit between 1 and 10000",
              code: "SNAPSHOT_PAGE_INVALID",
            });
            return;
          }
          sendJson(response, 200, await readSnapshotPage(
            snapshotRoot, snapshotId, collection, { offset, limit },
          ));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          sendJson(response, 404, {
            error: "snapshot not found",
            code: "SNAPSHOT_NOT_FOUND",
          });
        }
        return;
      }
      const derivedSyntaxPageMatch = url.pathname.match(
        /^\/api\/snapshots\/([0-9a-f]{64})\/derived-syntax$/,
      );
      if (request.method === "GET" && derivedSyntaxPageMatch) {
        if (snapshotRoot === null) {
          sendJson(response, 404, {
            error: "snapshot store is disabled",
            code: "SNAPSHOT_STORE_DISABLED",
          });
          return;
        }
        const offset = Number(url.searchParams.get("offset") ?? 0);
        const limit = Number(url.searchParams.get("limit") ?? 1_000);
        if (!Number.isSafeInteger(offset) || offset < 0 ||
            !Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
          sendJson(response, 400, {
            error: "derived syntax page requires offset >= 0 and limit between 1 and 10000",
            code: "DERIVED_SYNTAX_PAGE_INVALID",
          });
          return;
        }
        try {
          sendJson(response, 200, await listDerivedSyntaxSnapshots(
            snapshotRoot, derivedSyntaxPageMatch[1], { offset, limit },
          ));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          sendJson(response, 404, {
            error: "snapshot not found",
            code: "SNAPSHOT_NOT_FOUND",
          });
        }
        return;
      }
      const syntaxOverlayCreateMatch = url.pathname.match(
        /^\/api\/snapshots\/([0-9a-f]{64})\/syntax-overlays$/,
      );
      if (request.method === "POST" && syntaxOverlayCreateMatch) {
        if (snapshotRoot === null) {
          sendJson(response, 404, {
            error: "snapshot store is disabled",
            code: "SNAPSHOT_STORE_DISABLED",
          });
          return;
        }
        let input;
        try {
          input = JSON.parse((await readRequestBody(
            request, MAX_SNAPSHOT_INSPECTION_JSON_BYTES,
          )).toString("utf8"));
        } catch (error) {
          if (error.statusCode) throw error;
          sendJson(response, 400, {
            error: "syntax overlay body must be valid JSON",
            code: "SYNTAX_OVERLAY_INVALID",
          });
          return;
        }
        if (!input || typeof input !== "object" || Array.isArray(input) ||
            !Array.isArray(input.derivedSnapshotIds)) {
          sendJson(response, 400, {
            error: "syntax overlay requires derivedSnapshotIds",
            code: "SYNTAX_OVERLAY_INVALID",
          });
          return;
        }
        try {
          const result = await writeSyntaxOverlaySnapshot(snapshotRoot, {
            parentSnapshotId: syntaxOverlayCreateMatch[1],
            derivedSnapshotIds: input.derivedSnapshotIds,
          });
          sendJson(response, 200, syntaxOverlayHeader(
            result.storageManifest, { created: result.created },
          ));
        } catch (error) {
          if (error.code === "ENOENT") {
            sendJson(response, 404, {
              error: "snapshot or derived syntax input not found",
              code: "SYNTAX_OVERLAY_INPUT_NOT_FOUND",
            });
            return;
          }
          if (error instanceof TypeError || error instanceof RangeError ||
              /multiple results|different parent|must be unique/.test(error.message)) {
            sendJson(response, 409, {
              error: error.message,
              code: "SYNTAX_OVERLAY_CONFLICT",
            });
            return;
          }
          throw error;
        }
        return;
      }
      const snapshotInspectionMatch = url.pathname.match(
        /^\/api\/snapshots\/([0-9a-f]{64})\/inspect\/(\d+)$/,
      );
      if (request.method === "POST" && snapshotInspectionMatch) {
        if (snapshotRoot === null) {
          sendJson(response, 404, {
            error: "snapshot store is disabled",
            code: "SNAPSHOT_STORE_DISABLED",
          });
          return;
        }
        const [, snapshotId, rawObuId] = snapshotInspectionMatch;
        const obuId = Number(rawObuId);
        if (!Number.isSafeInteger(obuId)) {
          sendJson(response, 400, {
            error: "snapshot OBU ID must be a safe integer",
            code: "SNAPSHOT_INSPECTION_INVALID",
          });
          return;
        }
        try {
          const encoded = await readRequestBody(request, MAX_SNAPSHOT_INSPECTION_JSON_BYTES);
          let input;
          try {
            input = JSON.parse(encoded.toString("utf8"));
          } catch {
            throw snapshotInspectionError(
              "snapshot inspection body must be valid JSON",
              "SNAPSHOT_INSPECTION_INVALID",
            );
          }
          const details = await inspectSnapshotRequest(
            snapshotRoot, snapshotId, obuId, input, { returnDetails: true },
          );
          const derived = await writeDerivedSyntaxSnapshot(snapshotRoot, {
            parentSnapshotId: snapshotId,
            obuId,
            payload: details.payload,
            sequenceObuId: details.sequenceObuId,
            sequencePayload: details.sequencePayload,
            frameHeaderObuId: details.frameHeaderObuId,
            frameHeaderPayload: details.frameHeaderPayload,
            inspection: details.inspection,
          });
          sendJson(response, 200, {
            ...details.inspection,
            derivedSnapshot: {
              id: derived.derivedSnapshotId,
              created: derived.created,
            },
          });
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          sendJson(response, 404, {
            error: "snapshot not found",
            code: "SNAPSHOT_NOT_FOUND",
          });
        }
        return;
      }
      const derivedSyntaxMatch = url.pathname.match(
        /^\/api\/derived-syntax\/([0-9a-f]{64})$/,
      );
      if (request.method === "GET" && derivedSyntaxMatch) {
        if (snapshotRoot === null) {
          sendJson(response, 404, {
            error: "snapshot store is disabled",
            code: "SNAPSHOT_STORE_DISABLED",
          });
          return;
        }
        try {
          sendJson(response, 200, await readDerivedSyntaxSnapshot(
            snapshotRoot, derivedSyntaxMatch[1],
          ));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          sendJson(response, 404, {
            error: "derived syntax snapshot not found",
            code: "DERIVED_SYNTAX_NOT_FOUND",
          });
        }
        return;
      }
      const syntaxOverlayMatch = url.pathname.match(
        /^\/api\/syntax-overlays\/([0-9a-f]{64})(?:\/(manifest|syntaxNodes|diagnostics))?$/,
      );
      if (request.method === "GET" && syntaxOverlayMatch) {
        if (snapshotRoot === null) {
          sendJson(response, 404, {
            error: "snapshot store is disabled",
            code: "SNAPSHOT_STORE_DISABLED",
          });
          return;
        }
        try {
          const collection = syntaxOverlayMatch[2];
          if (!collection) {
            sendJson(response, 200, await readSyntaxOverlaySnapshot(
              snapshotRoot, syntaxOverlayMatch[1],
            ));
            return;
          }
          if (collection === "manifest") {
            sendJson(response, 200, syntaxOverlayHeader(
              await readSyntaxOverlayManifest(snapshotRoot, syntaxOverlayMatch[1]),
            ));
            return;
          }
          const offset = Number(url.searchParams.get("offset") ?? 0);
          const limit = Number(url.searchParams.get("limit") ?? 200);
          if (!Number.isSafeInteger(offset) || offset < 0 ||
              !Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
            sendJson(response, 400, {
              error: "syntax overlay page requires offset >= 0 and limit between 1 and 10000",
              code: "SYNTAX_OVERLAY_PAGE_INVALID",
            });
            return;
          }
          sendJson(response, 200, await readSyntaxOverlayPage(
            snapshotRoot, syntaxOverlayMatch[1], collection, { offset, limit },
          ));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          sendJson(response, 404, {
            error: "syntax overlay snapshot not found",
            code: "SYNTAX_OVERLAY_NOT_FOUND",
          });
        }
        return;
      }
      const blockOverlayListMatch = url.pathname.match(
        /^\/api\/snapshots\/([0-9a-f]{64})\/block-overlays$/,
      );
      if (request.method === "GET" && blockOverlayListMatch) {
        if (snapshotRoot === null) {
          sendJson(response, 404, {
            error: "snapshot store is disabled",
            code: "SNAPSHOT_STORE_DISABLED",
          });
          return;
        }
        let overlays;
        try {
          overlays = await listBlockOverlaySnapshots(snapshotRoot, blockOverlayListMatch[1]);
        } catch (error) {
          if (error.code === "ENOENT") {
            sendJson(response, 404, { error: "snapshot not found", code: "SNAPSHOT_NOT_FOUND" });
            return;
          }
          if (error instanceof RangeError || error instanceof TypeError) {
            sendJson(response, 400, { error: error.message, code: "SNAPSHOT_REQUEST_INVALID" });
            return;
          }
          throw error;
        }
        sendJson(response, 200, {
          schemaVersion: 1,
          kind: "ova-block-overlay-list",
          parentSnapshotId: blockOverlayListMatch[1],
          overlays: overlays.map((manifest) => ({
            blockOverlaySnapshotId: manifest.blockOverlaySnapshotId,
            summary: manifest.summary,
            provenance: manifest.provenance,
          })),
        });
        return;
      }
      const snapshotFrameInspectionMatch = url.pathname.match(
        /^\/api\/snapshots\/([0-9a-f]{64})\/inspect-frames\/(\d+)$/,
      );
      if ((request.method === "GET" || request.method === "POST")
          && snapshotFrameInspectionMatch) {
        if (snapshotRoot === null) {
          sendJson(response, 404, {
            error: "snapshot store is disabled",
            code: "SNAPSHOT_STORE_DISABLED",
          });
          return;
        }
        if (nativeInspectionWorker === null) {
          sendJson(response, 409, {
            error: "native block inspection is disabled",
            code: "NATIVE_INSPECTION_DISABLED",
          });
          return;
        }
        const snapshotId = snapshotFrameInspectionMatch[1];
        const targetFrameId = Number(snapshotFrameInspectionMatch[2]);
        let plan;
        try {
          plan = await planSnapshotFrameInspection(
            snapshotRoot, snapshotId, targetFrameId,
          );
        } catch (error) {
          if (error.code === "ENOENT") {
            sendJson(response, 404, { error: "snapshot not found", code: "SNAPSHOT_NOT_FOUND" });
            return;
          }
          if (error instanceof RangeError || error instanceof TypeError) {
            sendJson(response, 400, { error: error.message, code: "SNAPSHOT_INSPECTION_INVALID" });
            return;
          }
          throw error;
        }
        if (request.method === "GET") {
          sendJson(response, 200, plan);
          return;
        }
        const expectedFingerprint = plan.sourceFingerprint?.digest ?? null;
        const suppliedFingerprint = request.headers["x-ova-source-fingerprint"]
          ?? request.headers["x-av1scope-source-fingerprint"];
        if (expectedFingerprint !== null && suppliedFingerprint !== expectedFingerprint) {
          sendJson(response, 409, {
            error: "bound source fingerprint does not match the snapshot",
            code: "SNAPSHOT_SOURCE_FINGERPRINT_MISMATCH",
          });
          return;
        }
        const result = await analysisGate.run(async () => {
          const controller = new AbortController();
          const abort = () => controller.abort("client-disconnected");
          const close = () => {
            if (!response.writableEnded) abort();
          };
          request.once("aborted", abort);
          response.once?.("close", close);
          try {
            const input = await readRequestBody(request, plan.inputByteLength);
            return inspectSnapshotFrame(
              snapshotRoot,
              snapshotId,
              targetFrameId,
              input,
              { executable: nativeInspectionWorker, signal: controller.signal },
            );
          } finally {
            request.removeListener("aborted", abort);
            response.removeListener?.("close", close);
          }
        });
        sendJson(response, result.stored.created ? 201 : 200, {
          schemaVersion: 1,
          kind: "ova-snapshot-frame-inspection-result",
          parentSnapshotId: snapshotId,
          blockOverlaySnapshotId: result.stored.blockOverlaySnapshotId,
          created: result.stored.created,
          plan: result.plan,
          summary: result.stored.manifest.summary,
          provenance: result.stored.manifest.provenance,
        });
        return;
      }
      const blockOverlayMatch = url.pathname.match(
        /^\/api\/block-overlays\/([0-9a-f]{64})(?:\/(manifest|frames|blocks))?$/,
      );
      if (request.method === "GET" && blockOverlayMatch) {
        if (snapshotRoot === null) {
          sendJson(response, 404, {
            error: "snapshot store is disabled",
            code: "SNAPSHOT_STORE_DISABLED",
          });
          return;
        }
        try {
          const collection = blockOverlayMatch[2];
          if (collection === undefined || collection === "manifest") {
            sendJson(response, 200, await readBlockOverlayManifest(
              snapshotRoot, blockOverlayMatch[1],
            ));
            return;
          }
          const offset = Number(url.searchParams.get("offset") ?? 0);
          const limit = Number(url.searchParams.get("limit") ?? 200);
          if (!Number.isSafeInteger(offset) || offset < 0
              || !Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
            sendJson(response, 400, {
              error: "block overlay page requires offset >= 0 and limit between 1 and 10000",
              code: "BLOCK_OVERLAY_PAGE_INVALID",
            });
            return;
          }
          sendJson(response, 200, await readBlockOverlayPage(
            snapshotRoot, blockOverlayMatch[1], collection, { offset, limit },
          ));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          sendJson(response, 404, {
            error: "block overlay snapshot not found",
            code: "BLOCK_OVERLAY_NOT_FOUND",
          });
        }
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/analyze") {
        const result = await analysisGate.run(async () => {
          const controller = new AbortController();
          const abort = () => controller.abort("client-disconnected");
          const close = () => {
            if (!response.writableEnded) abort();
          };
          request.once("aborted", abort);
          response.once?.("close", close);
          try {
            const input = await readRequestBody(request);
            return await analyzeInWorker(input, url.searchParams.get("name"), {
              signal: controller.signal,
              snapshotDirectory: snapshotRoot,
              nativeDemuxWorkerExecutable: nativeDemuxWorker,
              nativeInspectionWorkerExecutable: nativeInspectionWorker,
              ffprobePath,
              returnDetails: true,
            });
          } finally {
            request.removeListener("aborted", abort);
            response.removeListener?.("close", close);
          }
        });
        const headers = {
          "content-type": "application/json; charset=utf-8",
          "content-length": Buffer.byteLength(result.json),
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        };
        if (result.snapshot?.snapshotId) {
          headers["x-ova-snapshot-id"] = result.snapshot.snapshotId;
        }
        if (result.snapshot?.blockOverlaySnapshotId) {
          headers["x-ova-block-overlay-id"] = result.snapshot.blockOverlaySnapshotId;
        }
        response.writeHead(200, headers);
        response.end(result.json);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/analyze-stream") {
        const rawName = url.searchParams.get("name");
        const windowFramesParam = Number(url.searchParams.get("windowFrames") ?? 0);
        const frameLimitOverride = Number.isInteger(windowFramesParam) && windowFramesParam >= 5 && windowFramesParam <= 300
          ? windowFramesParam
          : null;
        const result = await analysisGate.run(async () => {
          const controller = new AbortController();
          const abort = () => controller.abort("client-disconnected");
          const close = () => {
            if (!response.writableEnded) abort();
          };
          request.once("aborted", abort);
          response.once?.("close", close);
          let staged = null;
          let keepSession = false;
          try {
            staged = await stageGuiUpload(request, {
              signal: controller.signal,
              limit: streamUploadLimitBytes,
              temporaryDirectory,
              fileName: rawName,
            });
            const [extracted, rawProbe] = await Promise.all([
              extractLargeFileAnalysisClip(
                staged.inputPath,
                staged.directory,
                {
                  fileName: rawName || "upload.media",
                  fileSize: staged.received,
                  ffmpegPath,
                  signal: controller.signal,
                  frameLimitOverride,
                },
              ),
              probeMediaFilePackets(staged.inputPath, {
                ffprobePath,
                signal: controller.signal,
                timeoutMs: 25_000,
              }).catch(() => null),
            ]);
            const probed = rawProbe ? normalizeProbePackets(rawProbe) : null;
            const analyzed = await analyzeInWorker(extracted.clipBuffer, extracted.clipName, {
              signal: controller.signal,
              snapshotDirectory: snapshotRoot,
              nativeDemuxWorkerExecutable: nativeDemuxWorker,
              nativeInspectionWorkerExecutable: nativeInspectionWorker,
              ffprobePath,
              returnDetails: true,
            });
            let jsonText = analyzed.json;
            let loadedCount = 0;
            try {
              const parsed = JSON.parse(jsonText);
              if (parsed && typeof parsed === "object") {
                if (parsed.source && typeof parsed.source === "object") {
                  parsed.source.name = safeSourceName(rawName);
                  parsed.source.size = staged.received;
                }
                loadedCount = Array.isArray(parsed.frames) ? parsed.frames.length : 0;
                if (extracted.windowed && probed?.packets?.length) {
                  appendLazyTimelinePlaceholders(parsed, probed);
                } else if (Array.isArray(parsed.frames)) {
                  for (let i = 0; i < parsed.frames.length; i += 1) {
                    parsed.frames[i].windowLoaded = true;
                    parsed.frames[i].windowId = "w0";
                    parsed.frames[i].localFrameIndex = i;
                  }
                  for (const obu of parsed.obus ?? []) {
                    obu.windowId = "w0";
                  }
                }
                if (extracted.windowed) {
                  const sizeMb = (staged.received / (1024 * 1024)).toFixed(1);
                  const totalFrames = parsed.summary?.frameCount ?? loadedCount;
                  const note = diagnostic(
                    "LARGE_FILE_WINDOWED_ANALYSIS",
                    Severity.INFO,
                    `Large file (${sizeMb} MB): indexed all ${totalFrames} timeline frames; decoded first ${loadedCount} frames initially (click any later frame to decode its 30-frame window on demand)`,
                  );
                  parsed.diagnostics = [note, ...(Array.isArray(parsed.diagnostics) ? parsed.diagnostics : [])];
                }
                jsonText = JSON.stringify(parsed);
              }
            } catch {
              // Keep raw JSON if parsing fails unexpectedly.
            }
            const windows = new Map();
            windows.set("w0", {
              windowId: "w0",
              startFrame: 0,
              endFrame: Math.max(0, loadedCount - 1),
              clipPath: extracted.clipPath,
              clipSize: extracted.clipBuffer.length,
            });
            const mediaSessionId = registerMediaSession({
              directory: staged.directory,
              inputPath: staged.inputPath,
              clipPath: extracted.clipPath,
              fileName: safeSourceName(rawName),
              size: staged.received,
              packets: probed?.packets ?? [],
              timeBaseSeconds: probed?.timeBaseSeconds ?? null,
              windows,
            });
            keepSession = true;
            return { json: jsonText, snapshot: analyzed.snapshot ?? null, mediaSessionId };
          } finally {
            request.removeListener("aborted", abort);
            response.removeListener?.("close", close);
            if (staged && !keepSession) {
              await rm(staged.directory, { recursive: true, force: true }).catch(() => {});
            }
          }
        });
        const headers = {
          "content-type": "application/json; charset=utf-8",
          "content-length": Buffer.byteLength(result.json),
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-ova-media-session-id": result.mediaSessionId,
        };
        if (result.snapshot?.snapshotId) {
          headers["x-ova-snapshot-id"] = result.snapshot.snapshotId;
        }
        if (result.snapshot?.blockOverlaySnapshotId) {
          headers["x-ova-block-overlay-id"] = result.snapshot.blockOverlaySnapshotId;
        }
        response.writeHead(200, headers);
        response.end(result.json);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/session-upload") {
        const rawName = url.searchParams.get("name");
        const uploaded = await withClientAbort(request, response, async (controller) => {
          const staged = await stageGuiUpload(request, {
            signal: controller.signal,
            limit: streamUploadLimitBytes,
            temporaryDirectory,
            fileName: rawName,
          });
          const sessionId = registerMediaSession({
            directory: staged.directory,
            inputPath: staged.inputPath,
            clipPath: null,
            fileName: safeSourceName(rawName),
            size: staged.received,
            packets: [],
            timeBaseSeconds: null,
            windows: new Map(),
          });
          return { sessionId, fileName: safeSourceName(rawName), size: staged.received };
        });
        sendJson(response, 200, uploaded);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/session-window") {
        request.resume();
        const sessionId = url.searchParams.get("session");
        const startFrame = Number(url.searchParams.get("start") ?? 0);
        const count = Math.max(1, Math.min(60, Number(url.searchParams.get("count") ?? LAZY_WINDOW_FRAMES)));
        if (!sessionId) {
          sendJson(response, 400, { error: "session parameter is required", code: "MEDIA_SESSION_REQUIRED" });
          return;
        }
        if (!Number.isInteger(startFrame) || startFrame < 0) {
          sendJson(response, 400, { error: "start frame must be a non-negative integer", code: "INVALID_FRAME_INDEX" });
          return;
        }
        const session = mediaSessions.get(sessionId);
        if (!session) {
          throw analysisControlError("media session not found or expired", "MEDIA_SESSION_NOT_FOUND", 404);
        }
        const payload = await analysisGate.run(() => withClientAbort(request, response, async (controller) => {
          const extracted = await extractSessionWindowClip(session, startFrame, count, {
            ffmpegPath,
            signal: controller.signal,
          });
          const analyzed = await analyzeInWorker(extracted.clipBuffer, extracted.clipName, {
            signal: controller.signal,
            snapshotDirectory: null,
            nativeDemuxWorkerExecutable: nativeDemuxWorker,
            nativeInspectionWorkerExecutable: nativeInspectionWorker,
            ffprobePath,
            returnDetails: true,
          });
          const parsed = JSON.parse(analyzed.json);
          const analyzedFrames = Array.isArray(parsed?.frames) ? parsed.frames : [];
          const actualStart = findMatchingGlobalStartFrame(
            session.packets,
            analyzedFrames,
            extracted.expectedKfIdx,
            startFrame,
          );
          const windowId = `w${actualStart}_${Date.now().toString(36)}`;
          const endFrame = actualStart + Math.max(0, analyzedFrames.length - 1);
          if (!session.windows) session.windows = new Map();
          session.windows.set(windowId, {
            windowId,
            startFrame: actualStart,
            endFrame,
            clipPath: extracted.clipPath,
            clipSize: extracted.clipBuffer.length,
          });
          // Evict oldest non-w0 windows if more than 8 cached per session
          while (session.windows.size > 9) {
            const evictKey = [...session.windows.keys()].find((k) => k !== "w0");
            if (!evictKey) break;
            const evicted = session.windows.get(evictKey);
            session.windows.delete(evictKey);
            if (evicted?.clipPath && evicted.clipPath !== session.inputPath) {
              rm(evicted.clipPath, { force: true }).catch(() => {});
            }
          }
          return {
            windowId,
            startFrame: actualStart,
            endFrame,
            clipSize: extracted.clipBuffer.length,
            frames: analyzedFrames,
            obus: Array.isArray(parsed?.obus) ? parsed.obus : [],
            syntaxNodes: Array.isArray(parsed?.syntaxNodes) ? parsed.syntaxNodes : [],
          };
        }));
        sendJson(response, 200, payload);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/session-bytes") {
        const sessionId = url.searchParams.get("session");
        if (!sessionId) {
          sendJson(response, 400, { error: "session parameter is required", code: "MEDIA_SESSION_REQUIRED" });
          return;
        }
        const windowId = url.searchParams.get("window");
        const preferFull = url.searchParams.get("source") === "full";
        const filePath = resolveSessionFilePath(sessionId, { windowId, preferFull });
        const start = Number(url.searchParams.get("start") ?? 0);
        const length = Number(url.searchParams.get("length") ?? 4096);
        const slice = await readSessionByteSlice(filePath, start, length);
        sendJson(response, 200, slice);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/preview") {
        const input = await resolveMediaRequestInput(request, url);
        const frameIndex = Number(url.searchParams.get("frame") ?? 0);
        const overlay = url.searchParams.get("overlay") === "mv" ? "mv" : null;
        const png = await mediaGate.run(() => withClientAbort(request, response, async (controller) => {
          try {
            return await decodeFramePreview(input, frameIndex, {
              ffmpegPath, signal: controller.signal, temporaryDirectory, overlay,
            });
          } catch (error) {
            throw wrapMediaToolError(error, "frame preview decoding failed");
          }
        }));
        response.writeHead(200, {
          "content-type": "image/png",
          "content-length": png.length,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        response.end(png);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/block-inspect") {
        const input = await resolveMediaRequestInput(request, url);
        const frameIndex = Number(url.searchParams.get("frame") ?? 0);
        const codec = url.searchParams.get("codec") ?? "auto";
        const widthParam = url.searchParams.get("width");
        const heightParam = url.searchParams.get("height");
        const width = widthParam ? Number(widthParam) : null;
        const height = heightParam ? Number(heightParam) : null;
        const result = await mediaGate.run(() => withClientAbort(request, response, async (controller) => {
          try {
            return await inspectFrameBlocks(input, frameIndex, {
              codec,
              width: Number.isInteger(width) && width > 0 ? width : null,
              height: Number.isInteger(height) && height > 0 ? height : null,
              ffmpegPath,
              h264InspectorPath: h264Inspector,
              ffBlockInspectorPath: ffBlockInspector,
              hevcInspectorPath: hevcInspector,
              vp9InspectorPath: vp9Inspector,
              signal: controller.signal,
              temporaryDirectory,
            });
          } catch (error) {
            throw wrapMediaToolError(error, "block inspection failed");
          }
        }));
        sendJson(response, 200, result);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/thumbnails") {
        const input = await resolveMediaRequestInput(request, url);
        const count = Number(url.searchParams.get("count") ?? 60);
        const width = Number(url.searchParams.get("width") ?? 144);
        const totalFrames = Number(url.searchParams.get("totalFrames") ?? 0) || null;
        const thumbnails = await mediaGate.run(() => withClientAbort(request, response, async (controller) => {
          try {
            return await decodeFrameThumbnails(input, {
              count, width, totalFrames, ffmpegPath, signal: controller.signal, temporaryDirectory,
            });
          } catch (error) {
            throw wrapMediaToolError(error, "frame thumbnail decoding failed");
          }
        }));
        sendJson(response, 200, thumbnails);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/frame-stats") {
        const input = await resolveMediaRequestInput(request, url);
        const frameIndex = Number(url.searchParams.get("frame") ?? 0);
        const stats = await mediaGate.run(() => withClientAbort(request, response, async (controller) => {
          try {
            return await analyzeFrameLuma(input, frameIndex, {
              ffmpegPath, signal: controller.signal, temporaryDirectory,
            });
          } catch (error) {
            throw wrapMediaToolError(error, "frame luma analysis failed");
          }
        }));
        sendJson(response, 200, stats);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/validate-overlay") {
        let input;
        try {
          input = JSON.parse((await readRequestBody(request, MAX_OVERLAY_JSON_BYTES)).toString("utf8"));
        } catch (error) {
          if (error.statusCode) throw error;
          sendJson(response, 400, { error: "invalid JSON body", code: "OVERLAY_JSON_INVALID" });
          return;
        }
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          sendJson(response, 400, { error: "overlay validation body must be an object", code: "OVERLAY_JSON_INVALID" });
          return;
        }
        sendJson(response, 200, validateBlockOverlayDocument(input.overlay, input.report));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/header-trace") {
        const resolved = await resolveMediaRequestInput(request, url);
        const input = typeof resolved === "string" ? await readFile(resolved) : resolved;
        const trace = await mediaGate.run(() => withClientAbort(request, response, async (controller) => {
          try {
            return await traceAv1Headers(input, {
              ffmpegPath, signal: controller.signal,
            });
          } catch (error) {
            throw wrapMediaToolError(error, "FFmpeg header trace failed");
          }
        }));
        sendJson(response, 200, trace);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/compare-frame") {
        const refSessionId = url.searchParams.get("session");
        const candSessionId = url.searchParams.get("candidateSession");
        let reference;
        let candidate;
        const frameIndex = Number(url.searchParams.get("frame") ?? 0);
        const refFrameIndex = url.searchParams.has("localFrame")
          ? Number(url.searchParams.get("localFrame"))
          : frameIndex;
        const candFrameIndex = url.searchParams.has("candidateFrame")
          ? Number(url.searchParams.get("candidateFrame"))
          : frameIndex;
        if (refSessionId || candSessionId) {
          if (!refSessionId) {
            sendJson(response, 400, { error: "session parameter is required for session comparison", code: "MEDIA_SESSION_REQUIRED" });
            return;
          }
          const refWindow = url.searchParams.get("window");
          const refPreferFull = url.searchParams.get("source") === "full";
          reference = resolveSessionFilePath(refSessionId, { windowId: refWindow, preferFull: refPreferFull });
          if (candSessionId) {
            request.resume();
            const candWindow = url.searchParams.get("candidateWindow");
            const candPreferFull = url.searchParams.get("candidateSource") === "full" || !candWindow;
            candidate = resolveSessionFilePath(candSessionId, { windowId: candWindow, preferFull: candPreferFull });
          } else {
            candidate = await readRequestBody(request, MAX_UPLOAD_BYTES);
          }
        } else {
          const input = await readRequestBody(request, MAX_UPLOAD_BYTES * 2 + 1024);
          try {
            [reference, candidate] = splitComparisonBody(input);
          } catch (error) {
            sendJson(response, 400, { error: error.message, code: "COMPARE_PAYLOAD_INVALID" });
            return;
          }
        }
        const comparison = await mediaGate.run(() => withClientAbort(request, response, async (controller) => {
          try {
            return await compareVideoFrames(reference, candidate, refFrameIndex, {
              candidateFrameIndex: candFrameIndex,
              ffmpegPath,
              signal: controller.signal,
            });
          } catch (error) {
            throw wrapMediaToolError(error, "frame comparison failed");
          }
        }));
        sendJson(response, 200, { ...comparison, frameIndex });
        return;
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        sendJson(response, 405, { error: "method not allowed" });
        return;
      }
      await serveStatic(url.pathname, response, publicDirectory, request.method);
    } catch (error) {
      if (response.destroyed || response.writableEnded) return;
      if (!response.headersSent) {
        const body = {
          error: error.statusCode ? error.message : "internal server error",
        };
        if (typeof error.code === "string") body.code = error.code;
        sendJson(response, error.statusCode ?? 500, body);
      } else {
        response.destroy(error);
      }
    }
  });
  server.on("close", cleanupAllMediaSessions);
  return server;
}

export async function startGuiServer(options = {}) {
  const runtimeOptions = await resolveGuiNativeWorkers(options);
  const host = runtimeOptions.host ?? "127.0.0.1";
  const port = runtimeOptions.port ?? 4173;
  const preflight = runtimeOptions.preflight ?? await inspectGuiPreflight(runtimeOptions);
  if (!preflight.ok) {
    throw new Error(`GUI preflight failed: ${preflightFailureMessage(preflight)}`);
  }
  if (runtimeOptions.snapshotDirectory) {
    const cleanupOptions = {
      minimumAgeMs: runtimeOptions.snapshotStagingMinimumAgeMs ?? 60 * 60 * 1_000,
    };
    await Promise.all([
      cleanupSnapshotStaging(runtimeOptions.snapshotDirectory, cleanupOptions),
      cleanupDerivedSyntaxStaging(runtimeOptions.snapshotDirectory, cleanupOptions),
      cleanupSyntaxOverlayStaging(runtimeOptions.snapshotDirectory, cleanupOptions),
      cleanupBlockOverlayStaging(runtimeOptions.snapshotDirectory, cleanupOptions),
    ]);
  }
  const server = createGuiServer({ ...runtimeOptions, preflight });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const actualHost = address.address.includes(":") ? `[${address.address}]` : address.address;
  return { server, url: `http://${actualHost}:${address.port}` };
}

export async function readGuiAsset(name) {
  return readFile(path.join(DEFAULT_PUBLIC_DIRECTORY, name), "utf8");
}
