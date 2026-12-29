#!/usr/bin/env node
/**
 * Smoke-tests the bundled Windows FFmpeg binary against OpenVideoAnalyzer's
 * decodeFramePreview and analyzeFrameLuma paths before packaging.
 */

import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { demoSampleBytes } from "../../public/demo-sample.js";
import { analyzeFrameLuma, decodeFramePreview } from "../../src/gui-server.js";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(SCRIPT_DIR, "..");
const ffmpegBin = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
const ffmpegPath = path.join(DESKTOP_DIR, "src-tauri", "resources", "runtime", "ffmpeg", "bin", ffmpegBin);

const sample = Buffer.from(demoSampleBytes());
const png = await decodeFramePreview(sample, 0, { ffmpegPath });
assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "expected valid PNG signature");

const luma = await analyzeFrameLuma(sample, 0, { ffmpegPath });
assert.ok(luma.sampleCount > 0, "expected non-empty luma samples");

process.stdout.write(
  `Bundled FFmpeg preview smoke passed: ${png.length} bytes PNG, ${luma.sampleCount} luma samples (${ffmpegPath})\n`,
);
