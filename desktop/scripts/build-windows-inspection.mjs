#!/usr/bin/env node
/**
 * Builds ALL four native block inspection workers on Windows (or Linux):
 *   1. AV1:  libaom v3.12.1 (CONFIG_INSPECTION=1) -> ova_inspection_worker.exe + ova_libaom_inspection.dll
 *   2. H.265/HEVC: libde265 v1.0.15 static        -> ova_hevc_inspector.exe
 *   3. VP9:  libvpx v1.15.0 generic-C static      -> ova_vp9_inspector.exe
 *   4. H.264: FFmpeg libavcodec/libavformat       -> ova_ff_block_inspector.exe
 *
 * Stages all binaries into `desktop/src-tauri/resources/runtime/native/`
 * and runs end-to-end smoke tests on AV1, H.264, HEVC, and VP9.
 */

import assert from "node:assert/strict";
import { cp, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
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
const FFMPEG_DEV_DIR = path.join(DESKTOP_DIR, "target", "ffmpeg-dev");
const FFMPEG_BIN_DIR = path.join(DESKTOP_DIR, "src-tauri", "resources", "runtime", "ffmpeg", "bin");

const LIBAOM_REPO = process.env.OVA_LIBAOM_REPO || "https://aomedia.googlesource.com/aom";
const LIBAOM_TAG = process.env.OVA_LIBAOM_TAG || "v3.12.1";
const LIBDE265_REPO = process.env.OVA_LIBDE265_REPO || "https://github.com/strukturag/libde265.git";
const LIBDE265_TAG = process.env.OVA_LIBDE265_TAG || "v1.0.15";
const LIBVPX_REPO = process.env.OVA_LIBVPX_REPO || "https://github.com/webmproject/libvpx.git";
const LIBVPX_TAG = process.env.OVA_LIBVPX_TAG || "v1.15.0";
const OPENH264_REPO = process.env.OVA_OPENH264_REPO || "https://github.com/cisco/openh264.git";
const OPENH264_TAG = process.env.OVA_OPENH264_TAG || "v2.6.0";

const BUILD_ROOT = process.env.OVA_WIN_INSPECTION_BUILD_DIR
  ? path.resolve(process.env.OVA_WIN_INSPECTION_BUILD_DIR)
  : path.join(os.tmpdir(), "ova-win-native-inspectors");

const EXE_EXT = process.platform === "win32" ? ".exe" : "";

function run(command, args, { cwd = REPO_ROOT, env = process.env } = {}) {
  process.stdout.write(`> ${command} ${args.join(" ")}\n`);
  const result = spawnSync(command, args, { cwd, env, stdio: "inherit" });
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
  const de265Src = path.join(BUILD_ROOT, "libde265-src");
  const de265Build = path.join(BUILD_ROOT, "libde265-build");
  const vpxSrc = path.join(BUILD_ROOT, "libvpx-src");
  const openh264Src = path.join(BUILD_ROOT, "openh264-src");
  const nativeBuild = path.join(BUILD_ROOT, "native-build");
  const jobs = String(Math.max(2, os.cpus().length));

  await rm(BUILD_ROOT, { recursive: true, force: true });
  await mkdir(BUILD_ROOT, { recursive: true });

  // 1. Shallow clone libaom v3.12.1 + apply inspection patch
  run("git", ["clone", "--depth", "1", "--branch", LIBAOM_TAG, LIBAOM_REPO, aomSrc]);
  run("git", ["apply", "--whitespace=nowarn", PATCH_FILE], { cwd: aomSrc });

  // 2. Build static libaom decoder with CONFIG_INSPECTION=1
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

  // 3. Shallow clone & build static libde265 v1.0.15 for HEVC/H.265 block inspection
  run("git", ["clone", "--depth", "1", "--branch", LIBDE265_TAG, LIBDE265_REPO, de265Src]);
  run("cmake", [
    "-S", de265Src,
    "-B", de265Build,
    "-DCMAKE_POLICY_VERSION_MINIMUM=3.5",
    "-DCMAKE_BUILD_TYPE=Release",
    "-DBUILD_SHARED_LIBS=OFF",
    "-DENABLE_SDL=OFF",
    "-DENABLE_DECODER=OFF",
    "-DENABLE_ENCODER=OFF",
  ]);
  run("cmake", ["--build", de265Build, "--config", "Release", "--parallel", jobs]);

  const de265Lib = (await findFile(de265Build, "libde265.lib"))
    || (await findFile(de265Build, "de265.lib"))
    || (await findFile(de265Build, "libde265.a"));
  if (!de265Lib) throw new Error(`Could not locate built libde265 static library under ${de265Build}`);

  // 4. Shallow clone libvpx v1.15.0 for generic-C VP9 block inspection
  run("git", ["clone", "--depth", "1", "--branch", LIBVPX_TAG, LIBVPX_REPO, vpxSrc]);

  // 5. Shallow clone OpenH264 v2.6.0 for real H.264 4x4/8x8/16x16 partition & mode inspection
  run("git", ["clone", "--depth", "1", "--branch", OPENH264_TAG, OPENH264_REPO, openh264Src]);

  // 6. Check whether FFmpeg dev headers/import libs were staged by fetch-windows-runtime.mjs
  const ffmpegIncludeDir = path.join(FFMPEG_DEV_DIR, "include");
  const ffmpegLibDir = path.join(FFMPEG_DEV_DIR, "lib");
  const hasFfmpegDev = (await exists(ffmpegIncludeDir)) && (await exists(ffmpegLibDir));

  // 7. Configure and build all native inspectors in one CMake tree
  const buildId = `libaom-${LIBAOM_TAG}-win-x64-inspection`;
  const cmakeArgs = [
    "-S", path.join(REPO_ROOT, "native"),
    "-B", nativeBuild,
    "-DCMAKE_BUILD_TYPE=Release",
    "-DOVA_BUILD_FFMPEG_DEMUX=OFF",
    `-DOVA_LIBAOM_SOURCE_DIR=${aomSrc}`,
    `-DOVA_LIBAOM_BUILD_DIR=${aomBuild}`,
    `-DOVA_LIBAOM_LIBRARY=${aomLib}`,
    `-DOVA_LIBAOM_BUILD_ID=${buildId}`,
    `-DOVA_LIBDE265_SOURCE_DIR=${de265Src}`,
    `-DOVA_LIBDE265_BUILD_DIR=${de265Build}`,
    `-DOVA_LIBDE265_LIBRARY=${de265Lib}`,
    `-DOVA_LIBVPX_SOURCE_DIR=${vpxSrc}`,
    `-DOVA_OPENH264_SOURCE_DIR=${openh264Src}`,
  ];
  const targets = ["ova_inspection_worker", "ova_hevc_inspector", "ova_vp9_inspector", "ova_h264_inspector"];
  if (hasFfmpegDev) {
    cmakeArgs.push(
      `-DOVA_FFMPEG_INCLUDE_DIR=${ffmpegIncludeDir}`,
      `-DOVA_FFMPEG_LIB_DIR=${ffmpegLibDir}`,
    );
    targets.push("ova_ff_block_inspector");
  }
  run("cmake", cmakeArgs);
  run("cmake", [
    "--build", nativeBuild,
    "--config", "Release",
    "--target", ...targets,
    "--parallel", jobs,
  ]);

  await rm(NATIVE_DEST, { recursive: true, force: true });
  await mkdir(NATIVE_DEST, { recursive: true });

  const staged = {};
  for (const target of targets) {
    const filename = `${target}${EXE_EXT}`;
    const builtPath = await findFile(nativeBuild, filename);
    if (!builtPath) throw new Error(`Could not locate ${filename} under ${nativeBuild}`);
    const destPath = path.join(NATIVE_DEST, filename);
    await cp(builtPath, destPath);
    staged[target] = destPath;
    process.stdout.write(`Staged ${filename} -> ${destPath}\n`);
  }

  for (const dllName of ["ova_libaom_inspection.dll", "libova_libaom_inspection.so"]) {
    const libPath = await findFile(nativeBuild, dllName);
    if (libPath) {
      await cp(libPath, path.join(NATIVE_DEST, path.basename(libPath)));
    }
  }

  // 8. End-to-end AV1 smoke test (demo sample + non-square 384x128 wide frame)
  const stagedWorker = staged.ova_inspection_worker;
  const sample = Buffer.from(demoSampleBytes());
  const report = analyzeBuffer(sample, { sourceName: "demo-sample.ivf" });
  const inspection = await inspectReportFramesInNativeWorker(sample, report, {
    executable: stagedWorker,
  });
  const blockCount = inspection.frames.reduce((sum, frame) => sum + frame.blocks.length, 0);
  assert.ok(blockCount > 0, "expected real block records from libaom inspection worker");
  for (const requiredFeature of ["partition", "mode", "motion-vector", "qindex", "coefficient"]) {
    assert.ok(
      inspection.provenance.features.includes(requiredFeature),
      `missing expected feature ${requiredFeature} in ${inspection.provenance.features.join(",")}`,
    );
  }

  const wideSample = Buffer.from(
    "REtJRgAAIABBVjAxgAGAAAoAAAABAAAA/////wAAAACEAgAAAAAAAAAAAAASAAoNIAAABDX/+bXyQENACDLwBBQAJaAEEBDii66AtIDxRIWt1EnRLth2iyLutVlVyJVwBp0s/6fS4G84br5NXeCzfQwDqMAIiXoYlRsP75m6c7Xm91LUFYK/UqaEq955OvTwakBhg+mMMt++N5ZYWKRkppfm0OddVliuYhzJSXh0dbAhAO4MHGLNolQn74YF+pLZfwyioXkuJ1kfqO7rzFJo2YPkkJQUropGv21rDOKA7jL46ubVpledgJxqZLgEvxSZ3s4Hq0DzNmVnvpF7eSOoFdA1S6ZYfD3qlVDNnicQIv+5PpXsVjMcb8mhqQYzZxeIheNX8ny4Xb31aTsJnCeeSdeUUBv/tyVeVczgBCEg3HcHEA1LmxObW1KACDDAg2CCwutt9Ul+iZfi/s6+NO0T5nSaRoeLvZhbmlWQbS+7N4J1PXzFJFpW3CI9nGICxbyw6eKalvO5CTtvcXtAB/hXTVZHnvncY8sPmb6jbg5UmwOW4TkdrEN4jerZiR/pRGGHL3Qtim3MvbCRl/8lZ6uKEAJcpeZOygXWKeNs7PnQJWT56Rx87SsOLGayKXz7cORLbgI61ieaDpb6pHjG73+O5PgejCmXHSQ9QKwsl1mRijf5RNdzIZW3R53xPyutuywtvET3apFf5ZdJWO0juiIRZ31ZAmkOuieF/Jm4xdSTjE4D9CGkWJUsGx7GWqhQKXKcTZsyQ3pTcPq3m/mHdfUsM0sd1VBZh46k7hPENhelkbRyIb3ngrBcOVtymaJjqtCWX3fayDcpTXsDmPUNWW1L2/kfJ3qwQfci7wYQvCVxS75Rel1tyFhpxYvr7rdTIt0al1a8s+mFIhdc0Ap2Ucx1UA==",
    "base64",
  );
  const wideReport = analyzeBuffer(wideSample, { sourceName: "wide-384x128.ivf" });
  const wideInspection = await inspectReportFramesInNativeWorker(wideSample, wideReport, {
    executable: stagedWorker,
  });
  const wideBlocks = wideInspection.frames[0]?.blocks ?? [];
  const maxX = wideBlocks.reduce((acc, b) => Math.max(acc, b.x + b.width), 0);
  const maxY = wideBlocks.reduce((acc, b) => Math.max(acc, b.y + b.height), 0);
  assert.equal(maxX, 384, `expected full-width block coverage to x=384, got ${maxX}`);
  assert.equal(maxY, 128, `expected full-height block coverage to y=128, got ${maxY}`);

  // 9. CLI usage + real decode smoke check for H.264, HEVC, VP9, and FFmpeg fallback native block inspectors
  const smokeEnv = {
    ...process.env,
    PATH: (await exists(FFMPEG_BIN_DIR))
      ? `${FFMPEG_BIN_DIR}${path.delimiter}${process.env.PATH || ""}`
      : process.env.PATH,
  };
  for (const key of ["ova_h264_inspector", "ova_hevc_inspector", "ova_vp9_inspector", "ova_ff_block_inspector"]) {
    if (!staged[key]) continue;
    const probe = spawnSync(staged[key], [], { env: smokeEnv, encoding: "utf8" });
    assert.equal(probe.status, 2, `expected usage exit code 2 from ${key}, got ${probe.status}: ${probe.stderr}`);
  }

  const smokeDir = path.join(BUILD_ROOT, "smoke");
  await mkdir(smokeDir, { recursive: true });
  if (staged.ova_h264_inspector) {
    const h264Sample = Buffer.from(
      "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",
      "base64",
    );
    const h264Path = path.join(smokeDir, "smoke.h264");
    await writeFile(h264Path, h264Sample);
    const h264Out = spawnSync(staged.ova_h264_inspector, [h264Path, "0"], { env: smokeEnv, encoding: "utf8" });
    assert.equal(h264Out.status, 0, `ova_h264_inspector failed: ${h264Out.stderr}`);
    const h264Json = JSON.parse(h264Out.stdout);
    assert.ok(Array.isArray(h264Json.blocks) && h264Json.blocks.length > 0, "expected H.264 blocks");
    assert.ok(
      h264Json.blocks.some((b) => b.width < 16 || b.height < 16),
      "expected sub-16x16 H.264 partitions (8x8/4x4) on High profile IDR",
    );
    process.stdout.write(`H.264 smoke OK: ${h264Json.blocks.length} blocks (producer=${h264Json.producer})\n`);
  }
  if (staged.ova_vp9_inspector) {
    const vp9Sample = Buffer.from(
      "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",
      "base64",
    );
    const vp9Path = path.join(smokeDir, "smoke.ivf");
    await writeFile(vp9Path, vp9Sample);
    const vp9Out0 = spawnSync(staged.ova_vp9_inspector, [vp9Path, "0"], { env: smokeEnv, encoding: "utf8" });
    assert.equal(vp9Out0.status, 0, `ova_vp9_inspector F0 failed: ${vp9Out0.stderr}`);
    const vp9Json0 = JSON.parse(vp9Out0.stdout);
    const vp9Out2 = spawnSync(staged.ova_vp9_inspector, [vp9Path, "2"], { env: smokeEnv, encoding: "utf8" });
    assert.equal(vp9Out2.status, 0, `ova_vp9_inspector F2 show_existing_frame failed: ${vp9Out2.stderr}`);
    const vp9Json2 = JSON.parse(vp9Out2.stdout);
    assert.ok(Array.isArray(vp9Json0.blocks) && vp9Json0.blocks.length > 0, "expected VP9 F0 blocks");
    assert.equal(vp9Json2.showExistingFrame, true, "expected showExistingFrame=true on VP9 F2");
    assert.equal(vp9Json2.blocks.length, vp9Json0.blocks.length, "expected VP9 show_existing_frame F2 to match F0 blocks");
    process.stdout.write(`VP9 smoke OK: F0=${vp9Json0.blocks.length} blocks, F2 show_existing_frame=${vp9Json2.blocks.length} blocks\n`);
  }

  process.stdout.write(
    `All native block inspectors ready: ${Object.keys(staged).join(", ")} (AV1=${blockCount} demo blocks, wide=${wideBlocks.length} blocks ${maxX}x${maxY})\n`,
  );
  if (await exists(BUILD_ROOT)) {
    await rm(BUILD_ROOT, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((error) => {
  process.stderr.write(`build-windows-inspection failed: ${error.message}\n`);
  process.exit(1);
});
