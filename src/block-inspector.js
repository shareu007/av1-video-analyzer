import { spawn } from "node:child_process";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { detectInputFormat } from "./analyzer.js";
import { inspectH264FrameViaFfmpegCli } from "./codecs/h264-block-inspector.js";
import { InputFormat } from "./model.js";

const MAX_INSPECTOR_JSON_BYTES = 128 * 1024 * 1024;

async function readFilePrefix(filePath, maxBytes = 4096) {
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function runBinaryJson(executable, args, { timeoutMs = 30000, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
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
      finish(new Error(`${path.basename(executable)} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    const onAbort = () => {
      child.kill("SIGKILL");
      finish(new Error("Block inspection cancelled"));
    };
    if (signal?.aborted) onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (err) => finish(err));
    child.stdout.on("data", (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_INSPECTOR_JSON_BYTES) {
        child.kill("SIGKILL");
        finish(new Error("Block inspection output exceeded safety limit"));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      if (stderrBytes < 65536) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });
    child.on("close", (code) => {
      if (code !== 0) {
        const message = Buffer.concat(stderrChunks).toString("utf8").trim()
          || `${path.basename(executable)} failed with exit code ${code}`;
        finish(new Error(message));
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(stdoutChunks).toString("utf8"));
        finish(null, parsed);
      } catch (err) {
        finish(new Error(`Invalid block inspector JSON: ${err.message}`));
      }
    });
  });
}

function runFfmpegRemux(ffmpegPath, args, { timeoutMs = 30000, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    const stderrChunks = [];
    let stderrBytes = 0;
    let settled = false;

    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error); else resolve();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`FFmpeg remux timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    const onAbort = () => {
      child.kill("SIGKILL");
      finish(new Error("Block inspection remux cancelled"));
    };
    if (signal?.aborted) onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (err) => finish(err));
    child.stderr.on("data", (chunk) => {
      if (stderrBytes < 65536) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });
    child.on("close", (code) => {
      if (code !== 0) {
        const msg = Buffer.concat(stderrChunks).toString("utf8").trim()
          || `FFmpeg remux exited with code ${code}`;
        finish(new Error(msg));
        return;
      }
      finish(null);
    });
  });
}

/**
 * Extract real decoded coding blocks, partitions, prediction modes,
 * motion vectors, and per-block QP / QIndex for a single display frame
 * of an H.264, H.265/HEVC, or VP9 bitstream or container.
 */
export async function inspectFrameBlocks(
  inputSource,
  frameIndex,
  {
    codec = "auto",
    width = null,
    height = null,
    ffmpegPath = "ffmpeg",
    h264InspectorPath = null,
    ffBlockInspectorPath = null,
    hevcInspectorPath = null,
    vp9InspectorPath = null,
    timeoutMs = 30000,
    signal = null,
    temporaryDirectory = os.tmpdir(),
  } = {},
) {
  const isFilePath = typeof inputSource === "string" && inputSource.length > 0;
  if (!Buffer.isBuffer(inputSource) && !isFilePath) {
    throw new TypeError("inspectFrameBlocks expects a Buffer or file path");
  }
  if (!Number.isInteger(frameIndex) || frameIndex < 0) {
    throw new RangeError("frameIndex must be a non-negative integer");
  }
  const normalizedCodec = String(codec || "auto").toLowerCase();
  const tempDir = await mkdtemp(path.join(temporaryDirectory, "ova-blkinspect-"));
  const inputPath = isFilePath ? inputSource : path.join(tempDir, "input.media");

  try {
    if (!isFilePath) {
      await writeFile(inputPath, inputSource);
    }
    const prefix = isFilePath ? await readFilePrefix(inputPath, 4096) : inputSource;
    const inputFormat = detectInputFormat(prefix);
    const remuxFrameLimit = String(frameIndex + 64);

    if (normalizedCodec === "h264" || normalizedCodec === "avc") {
      if (h264InspectorPath) {
        try {
          let annexbPath = inputPath;
          if (inputFormat !== InputFormat.H264_ANNEXB) {
            annexbPath = path.join(tempDir, "stream.h264");
            const args = [
              "-hide_banner", "-loglevel", "error", "-y",
              "-i", inputPath,
              "-map", "0:V:0",
              "-c:v", "copy",
              "-frames:v", remuxFrameLimit,
              ...(inputFormat === InputFormat.MPEGTS ? [] : ["-bsf:v", "h264_mp4toannexb"]),
              "-f", "h264",
              annexbPath,
            ];
            try {
              await runFfmpegRemux(ffmpegPath, args, { timeoutMs, signal });
            } catch {
              await runFfmpegRemux(ffmpegPath, [
                "-hide_banner", "-loglevel", "error", "-y",
                "-i", inputPath,
                "-map", "0:V:0",
                "-c:v", "copy",
                "-frames:v", remuxFrameLimit,
                "-f", "h264",
                annexbPath,
              ], { timeoutMs, signal });
            }
          }
          const result = await runBinaryJson(h264InspectorPath, [annexbPath, String(frameIndex)], {
            timeoutMs,
            signal,
          });
          if (Array.isArray(result.blocks) && result.blocks.length > 0) {
            return result;
          }
        } catch (ohErr) {
          if (signal?.aborted) throw ohErr;
          // Fall through to FFmpeg libavcodec inspector for 10-bit / 4:2:2 / 4:4:4 / interlaced H.264
        }
      }
      if (ffBlockInspectorPath) {
        try {
          const result = await runBinaryJson(
            ffBlockInspectorPath,
            [inputPath, String(frameIndex), "--codec", "h264"],
            { timeoutMs, signal },
          );
          if (Array.isArray(result.blocks) && result.blocks.length > 0) {
            return result;
          }
        } catch (nativeErr) {
          if (signal?.aborted) throw nativeErr;
          // Fall through to pure-FFmpeg CLI H.264 MB debug fallback
        }
      }
      return await inspectH264FrameViaFfmpegCli(inputPath, frameIndex, {
        ffmpegPath,
        width,
        height,
        timeoutMs,
        signal,
      });
    }

    if (normalizedCodec === "hevc" || normalizedCodec === "h265") {
      if (!hevcInspectorPath) {
        throw new Error("HEVC native block inspector (ova_hevc_inspector) is unavailable");
      }
      let annexbPath = inputPath;
      if (inputFormat !== InputFormat.HEVC_ANNEXB) {
        annexbPath = path.join(tempDir, "stream.hevc");
        const args = [
          "-hide_banner", "-loglevel", "error", "-y",
          "-i", inputPath,
          "-map", "0:V:0",
          "-c:v", "copy",
          "-frames:v", remuxFrameLimit,
          ...(inputFormat === InputFormat.MPEGTS ? [] : ["-bsf:v", "hevc_mp4toannexb"]),
          "-f", "hevc",
          annexbPath,
        ];
        try {
          await runFfmpegRemux(ffmpegPath, args, { timeoutMs, signal });
        } catch {
          // Retry without hevc_mp4toannexb in case stream is already Annex-B inside MKV/AVI
          await runFfmpegRemux(ffmpegPath, [
            "-hide_banner", "-loglevel", "error", "-y",
            "-i", inputPath,
            "-map", "0:V:0",
            "-c:v", "copy",
            "-frames:v", remuxFrameLimit,
            "-f", "hevc",
            annexbPath,
          ], { timeoutMs, signal });
        }
      }
      return await runBinaryJson(hevcInspectorPath, [annexbPath, String(frameIndex)], {
        timeoutMs,
        signal,
      });
    }

    if (normalizedCodec === "vp9") {
      if (!vp9InspectorPath) {
        throw new Error("VP9 native block inspector (ova_vp9_inspector) is unavailable");
      }
      let ivfPath = inputPath;
      if (inputFormat !== InputFormat.IVF) {
        ivfPath = path.join(tempDir, "stream.ivf");
        const vp9RemuxLimit = String(Math.max(frameIndex + 128, Math.ceil(frameIndex * 1.25) + 64));
        await runFfmpegRemux(ffmpegPath, [
          "-hide_banner", "-loglevel", "error", "-y",
          "-i", inputPath,
          "-map", "0:V:0",
          "-c:v", "copy",
          "-frames:v", vp9RemuxLimit,
          "-f", "ivf",
          ivfPath,
        ], { timeoutMs, signal });
      }
      return await runBinaryJson(vp9InspectorPath, [ivfPath, String(frameIndex)], {
        timeoutMs,
        signal,
      });
    }

    throw new Error(`On-demand block inspection is not supported for codec "${normalizedCodec}"`);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
