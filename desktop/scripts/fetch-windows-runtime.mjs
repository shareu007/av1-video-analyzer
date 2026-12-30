#!/usr/bin/env node
/**
 * Downloads portable Windows x64 Node.js (with official SHA-256 verification)
 * and LGPL FFmpeg (ffmpeg.exe + ffprobe.exe) into
 * `desktop/src-tauri/resources/runtime/` for standalone Windows installer builds.
 */

import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(SCRIPT_DIR, "..");
const RUNTIME_DEST = path.join(DESKTOP_DIR, "src-tauri", "resources", "runtime");

const DEFAULT_NODE_VERSION = process.env.OVA_NODE_VERSION || process.env.AV1SCOPE_NODE_VERSION || "22.14.0";
const DEFAULT_FFMPEG_URL = process.env.OVA_FFMPEG_URL
  || process.env.AV1SCOPE_FFMPEG_URL
  || "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-n8.1-latest-win64-lgpl-shared-8.1.zip";
const FFMPEG_DEV_DEST = path.join(DESKTOP_DIR, "target", "ffmpeg-dev");

function parseArgs(argv) {
  const options = {
    nodeVersion: DEFAULT_NODE_VERSION,
    ffmpegUrl: DEFAULT_FFMPEG_URL,
    skipNode: false,
    skipFfmpeg: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--node-version") {
      options.nodeVersion = argv[++i];
    } else if (arg === "--ffmpeg-url") {
      options.ffmpegUrl = argv[++i];
    } else if (arg === "--skip-node") {
      options.skipNode = true;
    } else if (arg === "--skip-ffmpeg") {
      options.skipFfmpeg = true;
    } else if (arg === "--help") {
      process.stdout.write(
        "Usage: node desktop/scripts/fetch-windows-runtime.mjs [--node-version 22.14.0] [--ffmpeg-url URL] [--skip-node] [--skip-ffmpeg]\n",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

async function downloadFile(url, destination) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok || !response.body) {
    throw new Error(`Download failed (${response.status} ${response.statusText}): ${url}`);
  }
  const hasher = createHash("sha256");
  const fileStream = createWriteStream(destination);
  const webStream = Readable.fromWeb(response.body);
  webStream.on("data", (chunk) => hasher.update(chunk));
  await pipeline(webStream, fileStream);
  return hasher.digest("hex");
}

function extractZip(zipPath, targetDir) {
  if (process.platform === "win32") {
    // Windows 10/11/Server ships bsdtar in System32, which extracts .zip
    // cleanly without PowerShell 5.1 / 7 module conflicts.
    const tarResult = spawnSync("tar.exe", ["-xf", zipPath, "-C", targetDir], {
      stdio: "inherit",
    });
    if (tarResult.status === 0) {
      return;
    }
    const pwshResult = spawnSync(
      "pwsh",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Expand-Archive -LiteralPath '${zipPath.replaceAll("'", "''")}' -DestinationPath '${targetDir.replaceAll("'", "''")}' -Force`,
      ],
      { stdio: "inherit" },
    );
    if (pwshResult.status !== 0) {
      throw new Error(
        `Zip extraction failed (tar=${tarResult.status}, pwsh=${pwshResult.status})`,
      );
    }
    return;
  }
  const result = spawnSync("unzip", ["-q", "-o", zipPath, "-d", targetDir], { stdio: "inherit" });
  if (result.status !== 0) {
    throw new Error(`unzip failed with code ${result.status}`);
  }
}

async function findFileRecursive(root, filename) {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      const nested = await findFileRecursive(full, filename);
      if (nested) return nested;
    } else if (entry.name.toLowerCase() === filename.toLowerCase()) {
      return full;
    }
  }
  return null;
}

async function fetchPortableNode(version, workDir) {
  const archiveName = `node-v${version}-win-x64.zip`;
  const baseUrl = `https://nodejs.org/dist/v${version}`;
  const sumsResponse = await fetch(`${baseUrl}/SHASUMS256.txt`);
  if (!sumsResponse.ok) {
    throw new Error(`Failed to fetch Node.js SHASUMS256.txt (${sumsResponse.status})`);
  }
  const sumsText = await sumsResponse.text();
  const expectedLine = sumsText
    .split(/\r?\n/)
    .find((line) => line.trim().endsWith(` ${archiveName}`));
  if (!expectedLine) {
    throw new Error(`Could not find ${archiveName} in Node.js SHASUMS256.txt`);
  }
  const expectedSha256 = expectedLine.trim().split(/\s+/)[0].toLowerCase();

  const zipPath = path.join(workDir, archiveName);
  process.stdout.write(`Downloading ${archiveName}...\n`);
  const actualSha256 = await downloadFile(`${baseUrl}/${archiveName}`, zipPath);
  if (actualSha256 !== expectedSha256) {
    throw new Error(
      `SHA-256 mismatch for ${archiveName}: expected ${expectedSha256}, got ${actualSha256}`,
    );
  }

  const extractDir = path.join(workDir, "node-extract");
  await mkdir(extractDir, { recursive: true });
  extractZip(zipPath, extractDir);

  const nodeExe = await findFileRecursive(extractDir, "node.exe");
  if (!nodeExe) throw new Error("node.exe not found inside Node.js archive");

  const nodeDest = path.join(RUNTIME_DEST, "node");
  await rm(nodeDest, { recursive: true, force: true });
  await mkdir(nodeDest, { recursive: true });
  await cp(nodeExe, path.join(nodeDest, "node.exe"));

  const licenseFile = await findFileRecursive(extractDir, "LICENSE");
  if (licenseFile) {
    await cp(licenseFile, path.join(nodeDest, "LICENSE.txt"));
  }
  process.stdout.write(`Bundled Node.js v${version} (SHA-256 verified) -> ${nodeDest}\n`);
}

async function fetchWindowsFfmpeg(ffmpegUrl, workDir) {
  const zipPath = path.join(workDir, "ffmpeg-win64.zip");
  process.stdout.write(`Downloading FFmpeg Windows LGPL build from ${ffmpegUrl}...\n`);
  const sha256 = await downloadFile(ffmpegUrl, zipPath);

  const extractDir = path.join(workDir, "ffmpeg-extract");
  await mkdir(extractDir, { recursive: true });
  extractZip(zipPath, extractDir);

  const ffmpegExe = await findFileRecursive(extractDir, "ffmpeg.exe");
  const ffprobeExe = await findFileRecursive(extractDir, "ffprobe.exe");
  if (!ffmpegExe || !ffprobeExe) {
    throw new Error("ffmpeg.exe or ffprobe.exe not found inside FFmpeg archive");
  }

  const ffmpegBinDir = path.dirname(ffmpegExe);
  const ffmpegRootDir = path.dirname(ffmpegBinDir);
  const ffmpegBinDest = path.join(RUNTIME_DEST, "ffmpeg", "bin");
  await rm(path.join(RUNTIME_DEST, "ffmpeg"), { recursive: true, force: true });
  await mkdir(ffmpegBinDest, { recursive: true });
  await cp(ffmpegExe, path.join(ffmpegBinDest, "ffmpeg.exe"));
  await cp(ffprobeExe, path.join(ffmpegBinDest, "ffprobe.exe"));
  const binEntries = await readdir(ffmpegBinDir, { withFileTypes: true });
  for (const entry of binEntries) {
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".dll")) {
      await cp(path.join(ffmpegBinDir, entry.name), path.join(ffmpegBinDest, entry.name));
    }
  }

  // Stage include/ and lib/ outside resources/ for building ova_ff_block_inspector.exe
  const rootEntries = await readdir(ffmpegRootDir, { withFileTypes: true });
  const hasInclude = rootEntries.some((e) => e.isDirectory() && e.name === "include");
  const hasLib = rootEntries.some((e) => e.isDirectory() && e.name === "lib");
  if (hasInclude && hasLib) {
    await rm(FFMPEG_DEV_DEST, { recursive: true, force: true });
    await mkdir(FFMPEG_DEV_DEST, { recursive: true });
    await cp(path.join(ffmpegRootDir, "include"), path.join(FFMPEG_DEV_DEST, "include"), { recursive: true });
    await cp(path.join(ffmpegRootDir, "lib"), path.join(FFMPEG_DEV_DEST, "lib"), { recursive: true });
    process.stdout.write(`Staged FFmpeg dev headers & import libs -> ${FFMPEG_DEV_DEST}\n`);
  }

  const licenseFile = (await findFileRecursive(extractDir, "LICENSE.txt"))
    || (await findFileRecursive(extractDir, "LICENSE"));
  if (licenseFile) {
    await cp(licenseFile, path.join(RUNTIME_DEST, "ffmpeg", "LICENSE.txt"));
  }
  process.stdout.write(`Bundled FFmpeg LGPL (SHA-256 ${sha256.slice(0, 12)}...) -> ${ffmpegBinDest}\n`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const workDir = await mkdtemp(path.join(os.tmpdir(), "ova-win-runtime-"));
  try {
    await mkdir(RUNTIME_DEST, { recursive: true });
    if (!options.skipNode) {
      await fetchPortableNode(options.nodeVersion, workDir);
    }
    if (!options.skipFfmpeg) {
      await fetchWindowsFfmpeg(options.ffmpegUrl, workDir);
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stderr.write(`fetch-windows-runtime failed: ${error.message}\n`);
  process.exit(1);
});
