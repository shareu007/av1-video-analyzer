import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";

const MB_TYPE_CHARS = new Set(["i", "I", "P", "S", "d", "D", ">", "<", "X", "A", "g", "?"]);
const MB_PART_CHARS = new Set([" ", "-", "|", "+", "=", ":"]);

/**
 * Parse FFmpeg `-threads 1 -loglevel debug -debug +mb_type+qp` stderr output
 * into per-frame macroblock grids.
 */
export function parseFfmpegH264MbDebug(stderrText) {
  const frames = [];
  let current = null;
  const lines = stderrText.split(/\r?\n/u);
  for (const rawLine of lines) {
    const markerIdx = rawLine.indexOf("New frame, type: ");
    if (markerIdx !== -1) {
      if (current && current.rows.length > 0) frames.push(current);
      const frameType = rawLine.slice(markerIdx + "New frame, type: ".length).trim().charAt(0) || "?";
      current = { frameType, mbCols: 0, rows: [] };
      continue;
    }
    if (!current) continue;
    const closeBracket = rawLine.indexOf("] ");
    if (closeBracket === -1) continue;
    const prefix = rawLine.slice(0, closeBracket);
    if (!prefix.includes("h264")) continue;
    const payload = rawLine.slice(closeBracket + 2).replace(/\s+$/u, "");
    if (payload.length < 3) continue;

    const row = [];
    let valid = true;
    const rowPrefixLength = payload.search(/(?:\s\d|\d{2}|-\d)[iIPSDd><XAg?]/u);
    if (rowPrefixLength < 0 || !/^[\s\d]*$/u.test(payload.slice(0, rowPrefixLength))) continue;
    for (let pos = rowPrefixLength; pos + 3 <= payload.length; pos += 5) {
      const c0 = payload[pos];
      const c1 = payload[pos + 1];
      const c2 = payload[pos + 2];
      const c3 = pos + 3 < payload.length ? payload[pos + 3] : " ";
      if (!((c0 === " " || c0 === "-" || (c0 >= "0" && c0 <= "9")) && (c1 >= "0" && c1 <= "9"))) {
        valid = false;
        break;
      }
      if (!MB_TYPE_CHARS.has(c2) || !MB_PART_CHARS.has(c3)) {
        valid = false;
        break;
      }
      const qp = c0 === "-"
        ? -(c1.charCodeAt(0) - 48)
        : (c0 === " " ? 0 : (c0.charCodeAt(0) - 48) * 10) + (c1.charCodeAt(0) - 48);
      row.push({ qp, typeCh: c2, partCh: c3 });
    }
    if (!valid || row.length === 0) continue;
    if (current.mbCols === 0) current.mbCols = row.length;
    if (row.length !== current.mbCols) continue;
    current.rows.push(row);
  }
  if (current && current.rows.length > 0) frames.push(current);
  return frames;
}

/**
 * Convert a parsed macroblock debug frame into standardized BlockOverlay blocks.
 */
export function buildBlocksFromH264MbDebug(debugFrame, { width, height, frameIndex = 0 } = {}) {
  const mbRows = debugFrame.rows.length;
  const mbCols = debugFrame.mbCols;
  const frameWidth = width || mbCols * 16;
  const frameHeight = height || mbRows * 16;

  let qpSum = 0;
  let qpCount = 0;
  for (const row of debugFrame.rows) {
    for (const cell of row) {
      qpSum += cell.qp;
      qpCount += 1;
    }
  }
  const baseQp = qpCount > 0 ? Math.round(qpSum / qpCount) : null;

  const blocks = [];
  const pushClipped = (x, y, w, h, fields) => {
    if (x >= frameWidth || y >= frameHeight) return;
    const cw = Math.min(w, frameWidth - x);
    const ch = Math.min(h, frameHeight - y);
    if (cw <= 0 || ch <= 0) return;
    blocks.push({
      blockId: blocks.length,
      plane: 0,
      x,
      y,
      width: cw,
      height: ch,
      refs: [],
      mv: [],
      ...fields,
    });
  };

  for (let my = 0; my < mbRows; my += 1) {
    const row = debugFrame.rows[my];
    for (let mx = 0; mx < mbCols; mx += 1) {
      const cell = row[mx];
      const x0 = mx * 16;
      const y0 = my * 16;
      const qp = Math.max(0, Math.min(51, cell.qp));
      const quantDelta = baseQp === null ? null : qp - baseQp;

      if (cell.typeCh === "i") {
        const sub = cell.partCh === "=" ? 8 : 4;
        const intraMode = sub === 8 ? "I_8x8" : "I_4x4";
        const txSize = sub === 8 ? "8x8" : "4x4";
        for (let sy = 0; sy < 16; sy += sub) {
          for (let sx = 0; sx < 16; sx += sub) {
            pushClipped(x0 + sx, y0 + sy, sub, sub, {
              partition: "split",
              mode: "intra",
              skip: false,
              intraMode,
              txSize,
              qindex: qp,
              quantDelta,
            });
          }
        }
        continue;
      }

      if (cell.typeCh === "I" || cell.typeCh === "P") {
        pushClipped(x0, y0, 16, 16, {
          partition: "none",
          mode: "intra",
          skip: false,
          intraMode: cell.typeCh === "P" ? "I_PCM" : "I_16x16",
          txSize: cell.typeCh === "P" ? null : "4x4",
          qindex: qp,
          quantDelta,
        });
        continue;
      }

      const isSkip = cell.typeCh === "S";
      const mode = isSkip ? "skip" : cell.typeCh === "?" ? "unknown" : "inter";
      const interMode = ({
        S: "SKIP",
        d: "B_DIRECT_16x16",
        D: "B_DIRECT_8x8",
        ">": "L0",
        "<": "L1",
        X: "BI",
      })[cell.typeCh] ?? null;
      const common = {
        mode,
        skip: isSkip,
        interMode,
        compoundType: cell.typeCh === "X" ? "BI" : null,
        qindex: qp,
        quantDelta,
      };

      if (cell.partCh === "-") {
        pushClipped(x0, y0, 16, 8, { ...common, partition: "horz" });
        pushClipped(x0, y0 + 8, 16, 8, { ...common, partition: "horz" });
      } else if (cell.partCh === "|") {
        pushClipped(x0, y0, 8, 16, { ...common, partition: "vert" });
        pushClipped(x0 + 8, y0, 8, 16, { ...common, partition: "vert" });
      } else if (cell.partCh === "+") {
        for (let sy = 0; sy < 16; sy += 8) {
          for (let sx = 0; sx < 16; sx += 8) {
            pushClipped(x0 + sx, y0 + sy, 8, 8, { ...common, partition: "split" });
          }
        }
      } else {
        pushClipped(x0, y0, 16, 16, { ...common, partition: "none" });
      }
    }
  }

  return {
    codec: "h264",
    producer: "ffmpeg-h264-debug",
    frameIndex,
    width: frameWidth,
    height: frameHeight,
    frameType: debugFrame.frameType,
    qpMax: 51,
    baseQp,
    features: ["partition", "mode", "qindex"],
    blocks,
  };
}

/**
 * Pure-FFmpeg CLI fallback for H.264 macroblock inspection when native
 * `ova_ff_block_inspector` is not installed.
 */
export async function inspectH264FrameViaFfmpegCli(
  inputPathOrBuffer,
  frameIndex,
  { ffmpegPath = "ffmpeg", width = null, height = null, timeoutMs = 30000, signal = null } = {},
) {
  let tempDir = null;
  let filePath = typeof inputPathOrBuffer === "string" ? inputPathOrBuffer : null;
  try {
    if (!filePath) {
      tempDir = await mkdtemp(path.join(os.tmpdir(), "ova-h264-blk-"));
      filePath = path.join(tempDir, "input.media");
      await writeFile(filePath, inputPathOrBuffer);
    }
    const maxFrames = frameIndex + 4;
    const stderr = await new Promise((resolve, reject) => {
      const child = spawn(ffmpegPath, [
        "-hide_banner",
        "-threads", "1",
        "-loglevel", "debug",
        "-debug", "+mb_type+qp",
        "-i", filePath,
        "-fps_mode", "passthrough",
        "-frames:v", String(maxFrames),
        "-f", "null", "-",
      ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });

      const chunks = [];
      let total = 0;
      const MAX_BYTES = 128 * 1024 * 1024;
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (error) reject(error); else resolve(value);
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(new Error(`FFmpeg H.264 block inspection timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      const onAbort = () => {
        child.kill("SIGKILL");
        finish(new Error("FFmpeg H.264 block inspection cancelled"));
      };
      if (signal?.aborted) onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });

      child.on("error", (err) => finish(err));
      child.stderr.on("data", (chunk) => {
        total += chunk.length;
        if (total <= MAX_BYTES) chunks.push(chunk);
      });
      child.on("close", (code) => {
        const text = Buffer.concat(chunks).toString("utf8");
        if (code !== 0 && !text.includes("New frame, type:")) {
          finish(new Error(`FFmpeg H.264 block inspection failed (exit ${code}): ${text.slice(-300)}`));
          return;
        }
        finish(null, text);
      });
    });

    const parsedFrames = parseFfmpegH264MbDebug(stderr);
    const target = parsedFrames[frameIndex] ?? null;
    if (!target) {
      throw new Error(`H.264 macroblock debug data unavailable for frame ${frameIndex} (parsed ${parsedFrames.length} frames)`);
    }
    return buildBlocksFromH264MbDebug(target, { width, height, frameIndex });
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  }
}
