#!/usr/bin/env node
/**
 * Stages the OpenVideoAnalyzer Node.js backend payload (bin/, src/, public/, package.json)
 * and optional bundled runtimes (Node.js, FFmpeg, native workers) into
 * `desktop/src-tauri/resources/` before `tauri build`.
 */

import { cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(SCRIPT_DIR, "..");
const REPO_ROOT = path.resolve(DESKTOP_DIR, "..");
const RESOURCES_DIR = path.join(DESKTOP_DIR, "src-tauri", "resources");
const BACKEND_DEST = path.join(RESOURCES_DIR, "backend");
const RUNTIME_DEST = path.join(RESOURCES_DIR, "runtime");

function parseArgs(argv) {
  const options = {
    clean: false,
    nodeBin: process.env.OVA_BUNDLE_NODE_BIN || null,
    ffmpegDir: process.env.OVA_BUNDLE_FFMPEG_DIR || null,
    nativeDir: process.env.OVA_BUNDLE_NATIVE_DIR || null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--clean") {
      options.clean = true;
    } else if (arg === "--node-bin") {
      options.nodeBin = argv[++i];
    } else if (arg === "--ffmpeg-dir") {
      options.ffmpegDir = argv[++i];
    } else if (arg === "--native-dir") {
      options.nativeDir = argv[++i];
    } else if (arg === "--help") {
      process.stdout.write(
        "Usage: node desktop/scripts/stage-resources.mjs [--clean] [--node-bin PATH] [--ffmpeg-dir DIR] [--native-dir DIR]\n",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

async function clearDirectoryPreservingGitkeep(dir) {
  await mkdir(dir, { recursive: true });
  const entries = await readdir(dir);
  for (const entry of entries) {
    if (entry === ".gitkeep") continue;
    await rm(path.join(dir, entry), { recursive: true, force: true });
  }
}

async function exists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function stageBackend() {
  await clearDirectoryPreservingGitkeep(BACKEND_DEST);

  await cp(path.join(REPO_ROOT, "package.json"), path.join(BACKEND_DEST, "package.json"));
  await mkdir(path.join(BACKEND_DEST, "bin"), { recursive: true });
  await cp(
    path.join(REPO_ROOT, "bin", "open-video-analyzer-gui.mjs"),
    path.join(BACKEND_DEST, "bin", "open-video-analyzer-gui.mjs"),
  );
  await cp(
    path.join(REPO_ROOT, "bin", "open-video-analyzer.mjs"),
    path.join(BACKEND_DEST, "bin", "open-video-analyzer.mjs"),
  );
  await cp(path.join(REPO_ROOT, "src"), path.join(BACKEND_DEST, "src"), { recursive: true });
  await cp(path.join(REPO_ROOT, "public"), path.join(BACKEND_DEST, "public"), { recursive: true });
}

async function stageOptionalRuntime(options) {
  await mkdir(RUNTIME_DEST, { recursive: true });

  if (options.nodeBin) {
    const src = path.resolve(options.nodeBin);
    if (!(await exists(src))) throw new Error(`--node-bin not found: ${src}`);
    const destDir = path.join(RUNTIME_DEST, "node");
    await mkdir(destDir, { recursive: true });
    await cp(src, path.join(destDir, path.basename(src)));
  }

  if (options.ffmpegDir) {
    const src = path.resolve(options.ffmpegDir);
    if (!(await exists(src))) throw new Error(`--ffmpeg-dir not found: ${src}`);
    const destDir = path.join(RUNTIME_DEST, "ffmpeg", "bin");
    await rm(path.join(RUNTIME_DEST, "ffmpeg"), { recursive: true, force: true });
    await mkdir(destDir, { recursive: true });
    await cp(src, destDir, { recursive: true });
  }

  if (options.nativeDir) {
    const src = path.resolve(options.nativeDir);
    if (!(await exists(src))) throw new Error(`--native-dir not found: ${src}`);
    const destDir = path.join(RUNTIME_DEST, "native");
    await rm(destDir, { recursive: true, force: true });
    await mkdir(destDir, { recursive: true });
    await cp(src, destDir, { recursive: true });
  }
}

async function summarizeRuntime() {
  const hasNode = (await exists(path.join(RUNTIME_DEST, "node", "node.exe")))
    || (await exists(path.join(RUNTIME_DEST, "node", "node")))
    || (await exists(path.join(RUNTIME_DEST, "node", "bin", "node")));
  const hasFfmpeg = (await exists(path.join(RUNTIME_DEST, "ffmpeg", "bin", "ffmpeg.exe")))
    || (await exists(path.join(RUNTIME_DEST, "ffmpeg", "ffmpeg.exe")))
    || (await exists(path.join(RUNTIME_DEST, "ffmpeg", "bin", "ffmpeg")));
  const hasNativeDemux = (await exists(path.join(RUNTIME_DEST, "native", "ova_ffmpeg_demux_worker.exe")))
    || (await exists(path.join(RUNTIME_DEST, "native", "ova_ffmpeg_demux_worker")));
  const hasNativeInspection = (await exists(path.join(RUNTIME_DEST, "native", "ova_inspection_worker.exe")))
    || (await exists(path.join(RUNTIME_DEST, "native", "ova_inspection_worker")));
  const hasH264Inspector = (await exists(path.join(RUNTIME_DEST, "native", "ova_h264_inspector.exe")))
    || (await exists(path.join(RUNTIME_DEST, "native", "ova_h264_inspector")));
  const hasFfBlockInspector = (await exists(path.join(RUNTIME_DEST, "native", "ova_ff_block_inspector.exe")))
    || (await exists(path.join(RUNTIME_DEST, "native", "ova_ff_block_inspector")));
  const hasHevcInspector = (await exists(path.join(RUNTIME_DEST, "native", "ova_hevc_inspector.exe")))
    || (await exists(path.join(RUNTIME_DEST, "native", "ova_hevc_inspector")));
  const hasVp9Inspector = (await exists(path.join(RUNTIME_DEST, "native", "ova_vp9_inspector.exe")))
    || (await exists(path.join(RUNTIME_DEST, "native", "ova_vp9_inspector")));

  return {
    backendRoot: BACKEND_DEST,
    bundledNode: hasNode,
    bundledFfmpeg: hasFfmpeg,
    bundledNativeDemux: hasNativeDemux,
    bundledNativeInspection: hasNativeInspection,
    bundledH264Inspector: hasH264Inspector,
    bundledFfBlockInspector: hasFfBlockInspector,
    bundledHevcInspector: hasHevcInspector,
    bundledVp9Inspector: hasVp9Inspector,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.clean) {
    await clearDirectoryPreservingGitkeep(BACKEND_DEST);
    await clearDirectoryPreservingGitkeep(RUNTIME_DEST);
    process.stdout.write("Cleaned desktop/src-tauri/resources/ (preserved .gitkeep)\n");
    return;
  }

  await stageBackend();
  await stageOptionalRuntime(options);
  const summary = await summarizeRuntime();
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`stage-resources failed: ${error.message}\n`);
  process.exit(1);
});
