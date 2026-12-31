import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const MAX_PROBE_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_PROBE_ERROR_BYTES = 64 * 1024;
const SUPPORTED_VIDEO_CODECS = new Set(["av1", "h264", "hevc", "h265", "vp9"]);

function selectPrimaryVideoStream(parsed) {
  const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
  if (streams.length <= 1) return parsed;
  const isAttachedPic = (stream) => Number(stream?.disposition?.attached_pic) === 1;
  const chosen = streams.find((s) => !isAttachedPic(s) && SUPPORTED_VIDEO_CODECS.has(String(s.codec_name ?? "").toLowerCase()))
    ?? streams.find((s) => !isAttachedPic(s))
    ?? streams[0];
  if (!chosen || chosen === streams[0]) {
    const packets = Array.isArray(parsed.packets)
      ? parsed.packets.filter((p) => p.stream_index === undefined || p.stream_index === streams[0].index)
      : [];
    return { ...parsed, streams: [streams[0], ...streams.slice(1)], packets };
  }
  const reorderedStreams = [chosen, ...streams.filter((s) => s !== chosen)];
  const packets = Array.isArray(parsed.packets)
    ? parsed.packets.filter((p) => p.stream_index === undefined || p.stream_index === chosen.index)
    : [];
  return { ...parsed, streams: reorderedStreams, packets };
}

async function runPacketProbe(
  input,
  { ffprobePath = "ffprobe", timeoutMs = 30000, signal = null, temporaryDirectory = os.tmpdir() } = {},
) {
  if (!Buffer.isBuffer(input) && (typeof input !== "string" || input.length === 0)) {
    throw new TypeError("packet probe expects a Buffer or file path");
  }
  if (signal?.aborted) throw new Error("ffprobe cancelled");
  let tempDir = null;
  let fromBuffer = Buffer.isBuffer(input);
  let inputSpec = fromBuffer ? "pipe:0" : input;
  if (fromBuffer) {
    // Always stage buffer inputs to a seekable temporary file so non-faststart MP4,
    // MOV, MKV, WebM, MPEG-TS, FLV, and AVI work reliably across Windows and Linux.
    tempDir = await mkdtemp(path.join(temporaryDirectory, "ova-probe-"));
    inputSpec = path.join(tempDir, "input.media");
    await writeFile(inputSpec, input);
    fromBuffer = false;
  }
  try {
    return await new Promise((resolve, reject) => {
      const args = [
        "-v", "error", "-select_streams", "v",
        "-show_entries", "stream=index,codec_name,width,height,time_base:stream_disposition=attached_pic:packet=stream_index,pts,dts,duration,pos,size,flags:packet_side_data=side_data_type,side_data_size",
        "-of", "json", inputSpec,
      ];
      const child = spawn(ffprobePath, args, {
        stdio: [fromBuffer ? "pipe" : "ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const output = [];
      const errors = [];
      let outputSize = 0;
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
        finish(new Error(`ffprobe timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      const abort = () => {
        child.kill("SIGKILL");
        finish(new Error("ffprobe cancelled"));
      };
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
      child.stdout.on("data", (chunk) => {
        outputSize += chunk.length;
        if (outputSize > MAX_PROBE_OUTPUT_BYTES) {
          child.kill("SIGKILL");
          finish(new Error("ffprobe output exceeds the metadata limit"));
        } else {
          output.push(chunk);
        }
      });
      child.stderr.on("data", (chunk) => {
        if (errorSize >= MAX_PROBE_ERROR_BYTES) return;
        const bounded = chunk.subarray(0, MAX_PROBE_ERROR_BYTES - errorSize);
        errors.push(bounded);
        errorSize += bounded.length;
      });
      child.on("error", (error) => finish(error));
      child.on("close", (code) => {
        if (code !== 0) {
          finish(new Error(Buffer.concat(errors).toString("utf8").trim() || `ffprobe exited with code ${code}`));
          return;
        }
        try {
          const parsed = JSON.parse(Buffer.concat(output, outputSize).toString("utf8"));
          finish(null, selectPrimaryVideoStream(parsed));
        } catch (error) {
          finish(new Error(`invalid ffprobe JSON: ${error.message}`));
        }
      });
      if (fromBuffer) {
        child.stdin.on("error", (error) => {
          if (!["EPIPE", "EOF", "ECONNRESET", "ERR_STREAM_DESTROYED", "ERR_STREAM_WRITE_AFTER_END"].includes(error.code)) {
            finish(error);
          }
        });
        child.stdin.end(input);
      }
    });
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export function probeMediaPackets(input, options = {}) {
  if (!Buffer.isBuffer(input)) throw new TypeError("probeMediaPackets expects a Buffer");
  return runPacketProbe(input, options);
}

export function probeMediaFilePackets(inputPath, options = {}) {
  if (typeof inputPath !== "string" || inputPath.length === 0) {
    throw new TypeError("probeMediaFilePackets expects a file path");
  }
  return runPacketProbe(inputPath, options);
}

export const probeIsoBmff = probeMediaPackets;
