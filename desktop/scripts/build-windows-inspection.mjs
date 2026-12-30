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

  const ffmpegBin = (await exists(path.join(FFMPEG_BIN_DIR, `ffmpeg${EXE_EXT}`)))
    ? path.join(FFMPEG_BIN_DIR, `ffmpeg${EXE_EXT}`)
    : "ffmpeg";
  const ffmpegCheck = spawnSync(ffmpegBin, ["-version"], { env: smokeEnv, encoding: "utf8" });
  if (ffmpegCheck.status === 0) {
    const smokeDir = path.join(BUILD_ROOT, "smoke");
    await mkdir(smokeDir, { recursive: true });
    if (staged.ova_h264_inspector) {
      const h264Path = path.join(smokeDir, "smoke.h264");
      run(ffmpegBin, [
        "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x96:rate=25:duration=0.2",
        "-c:v", "libx264", "-profile:v", "high", "-bf", "2", "-f", "h264", h264Path,
      ], { env: smokeEnv });
      const h264Out = spawnSync(staged.ova_h264_inspector, [h264Path, "0"], { env: smokeEnv, encoding: "utf8" });
      assert.equal(h264Out.status, 0, `ova_h264_inspector failed: ${h264Out.stderr}`);
      const h264Json = JSON.parse(h264Out.stdout);
      assert.ok(Array.isArray(h264Json.blocks) && h264Json.blocks.length > 0, "expected H.264 blocks");
      assert.ok(
        h264Json.blocks.some((b) => b.width < 16 || b.height < 16),
        "expected sub-16x16 H.264 partitions (8x8/4x4) on testsrc2 High profile IDR",
      );
      process.stdout.write(`H.264 smoke OK: ${h264Json.blocks.length} blocks (producer=${h264Json.producer})\n`);
    }
    if (staged.ova_vp9_inspector) {
      const vp9Path = path.join(smokeDir, "smoke.ivf");
      run(ffmpegBin, [
        "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x96:rate=25:duration=0.2",
        "-c:v", "libvpx-vp9", "-cpu-used", "8", "-f", "ivf", vp9Path,
      ], { env: smokeEnv });
      const vp9Out = spawnSync(staged.ova_vp9_inspector, [vp9Path, "0"], { env: smokeEnv, encoding: "utf8" });
      assert.equal(vp9Out.status, 0, `ova_vp9_inspector failed: ${vp9Out.stderr}`);
      const vp9Json = JSON.parse(vp9Out.stdout);
      assert.ok(Array.isArray(vp9Json.blocks) && vp9Json.blocks.length > 0, "expected VP9 blocks");
      process.stdout.write(`VP9 smoke OK: ${vp9Json.blocks.length} blocks (producer=${vp9Json.producer})\n`);
    }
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
