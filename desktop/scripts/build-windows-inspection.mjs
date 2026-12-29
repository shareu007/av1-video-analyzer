#!/usr/bin/env node
/**
 * Builds the instrumented libaom v3.12.1 block inspection worker
 * (`av1scope_inspection_worker.exe` + `av1scope_libaom_inspection.dll`) on Windows,
 * stages both binaries into `desktop/src-tauri/resources/runtime/native/`, and
 * runs an end-to-end block inspection smoke test against the built-in AV1 sample.
 */

import assert from "node:assert/strict";
import { cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { analyzeBuffer } from "../../src/analyzer.js";
import { inspectReportFramesInNativeWorker } from "../../src/native-inspection-worker.js";
import { demoSampleBytes } from "../../public/demo-sample.js";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(SCRIPT_DIR, "..");
const REPO_ROOT = path.resolve(DESKTOP_DIR, "..");
const PATCH_FILE = path.join(REPO_ROOT, "patches", "libaom-v3.12.1-inspection.patch");
const NATIVE_DEST = path.join(DESKTOP_DIR, "src-tauri", "resources", "runtime", "native");

const LIBAOM_REPO = process.env.AV1SCOPE_LIBAOM_REPO || "https://aomedia.googlesource.com/aom";
const LIBAOM_TAG = process.env.AV1SCOPE_LIBAOM_TAG || "v3.12.1";
const BUILD_ROOT = process.env.AV1SCOPE_WIN_INSPECTION_BUILD_DIR
  ? path.resolve(process.env.AV1SCOPE_WIN_INSPECTION_BUILD_DIR)
  : path.join(os.tmpdir(), "av1scope-win-libaom-v3.12.1");

function run(command, args, { cwd = REPO_ROOT } = {}) {
  process.stdout.write(`> ${command} ${args.join(" ")}\n`);
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} exited with status ${result.status}`);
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

async function findFile(root, filename) {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      const nested = await findFile(full, filename);
      if (nested) return nested;
    } else if (entry.name.toLowerCase() === filename.toLowerCase()) {
      return full;
    }
  }
  return null;
}

async function main() {
  const aomSrc = path.join(BUILD_ROOT, "aom-src");
  const aomBuild = path.join(BUILD_ROOT, "aom-build");
  const nativeBuild = path.join(BUILD_ROOT, "native-build");

  await rm(BUILD_ROOT, { recursive: true, force: true });
  await mkdir(BUILD_ROOT, { recursive: true });

  // 1. Shallow clone libaom v3.12.1 and apply AV1Scope inspection patch
  run("git", ["clone", "--depth", "1", "--branch", LIBAOM_TAG, LIBAOM_REPO, aomSrc]);
  run("git", ["apply", "--whitespace=nowarn", PATCH_FILE], { cwd: aomSrc });

  // 2. Build static libaom decoder with CONFIG_INSPECTION=1
  const jobs = String(Math.max(2, os.cpus().length));
  run("cmake", [
    "-S", aomSrc,
    "-B", aomBuild,
    "-DCMAKE_BUILD_TYPE=Release",
    "-DCONFIG_INSPECTION=1",
    "-DCONFIG_AV1_ENCODER=0",
    "-DENABLE_DOCS=0",
    "-DENABLE_EXAMPLES=0",
    "-DENABLE_TESTS=0",
    "-DENABLE_TOOLS=0",
    "-DAOM_TARGET_CPU=generic",
    "-DBUILD_SHARED_LIBS=0",
  ]);
  run("cmake", ["--build", aomBuild, "--config", "Release", "--target", "aom", "--parallel", jobs]);

  const aomLib = (await findFile(aomBuild, "aom.lib")) || (await findFile(aomBuild, "libaom.a"));
  if (!aomLib) throw new Error(`Could not locate built libaom static library under ${aomBuild}`);

  // 3. Build av1scope_libaom_inspection + av1scope_inspection_worker
  const buildId = `libaom-${LIBAOM_TAG}-win-x64-inspection`;
  run("cmake", [
    "-S", path.join(REPO_ROOT, "native"),
    "-B", nativeBuild,
    "-DCMAKE_BUILD_TYPE=Release",
    "-DAV1SCOPE_BUILD_FFMPEG_DEMUX=OFF",
    `-DAV1SCOPE_LIBAOM_SOURCE_DIR=${aomSrc}`,
    `-DAV1SCOPE_LIBAOM_BUILD_DIR=${aomBuild}`,
    `-DAV1SCOPE_LIBAOM_LIBRARY=${aomLib}`,
    `-DAV1SCOPE_LIBAOM_BUILD_ID=${buildId}`,
  ]);
  run("cmake", [
    "--build", nativeBuild,
    "--config", "Release",
    "--target", "av1scope_inspection_worker",
    "--parallel", jobs,
  ]);

  const workerName = process.platform === "win32"
    ? "av1scope_inspection_worker.exe"
    : "av1scope_inspection_worker";
  const workerPath = await findFile(nativeBuild, workerName);
  if (!workerPath) throw new Error(`Could not locate ${workerName} under ${nativeBuild}`);

  await rm(NATIVE_DEST, { recursive: true, force: true });
  await mkdir(NATIVE_DEST, { recursive: true });
  const stagedWorker = path.join(NATIVE_DEST, workerName);
  await cp(workerPath, stagedWorker);

  for (const dllName of ["av1scope_libaom_inspection.dll", "libav1scope_libaom_inspection.so"]) {
    const libPath = await findFile(nativeBuild, dllName);
    if (libPath) {
      await cp(libPath, path.join(NATIVE_DEST, path.basename(libPath)));
    }
  }

  // 4. End-to-end smoke test on the built-in AV1 sample
  const sample = Buffer.from(demoSampleBytes());
  const report = analyzeBuffer(sample, { sourceName: "demo-sample.ivf" });
  const inspection = await inspectReportFramesInNativeWorker(sample, report, {
    executable: stagedWorker,
  });
  const blockCount = inspection.frames.reduce((sum, frame) => sum + frame.blocks.length, 0);
  assert.ok(blockCount > 0, "expected real block records from Windows libaom inspection worker");
  for (const requiredFeature of ["partition", "mode", "motion-vector", "qindex", "coefficient"]) {
    assert.ok(
      inspection.provenance.features.includes(requiredFeature),
      `missing expected feature ${requiredFeature} in ${inspection.provenance.features.join(",")}`,
    );
  }
  process.stdout.write(
    `Windows libaom inspection worker ready: ${stagedWorker} (${blockCount} blocks, features=${inspection.provenance.features.join(",")})\n`,
  );
  if (await exists(BUILD_ROOT)) {
    await rm(BUILD_ROOT, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((error) => {
  process.stderr.write(`build-windows-inspection failed: ${error.message}\n`);
  process.exit(1);
});
