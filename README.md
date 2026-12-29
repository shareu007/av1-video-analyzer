<p align="center">
  <img src="desktop/src-tauri/icons/icon.svg" alt="OpenVideoAnalyzer" width="84" height="84" />
</p>

<h1 align="center">OpenVideoAnalyzer</h1>

<p align="center">
  A local desktop and browser video bitstream analyzer for codec development and media debugging, inspired by Intel Video Pro Analyzer.
</p>

---

## Codec Support

> **Note:** OpenVideoAnalyzer currently supports **AV1** only. H.264, H.265/HEVC, and VP9 support are on the roadmap and not yet implemented.

| Codec | Status | Containers / Formats | Capabilities |
| --- | --- | --- | --- |
| **AV1** | **Supported** | MP4, WebM, IVF, raw low-overhead OBU | Full structural & header parsing, top-down Syntax Inspector, 8-slot DPB & reference tracking, YUV frame preview, block-level overlays (Partition / Prediction / Motion Vectors / QP / Residuals via instrumented `libaom`), GOP & bitrate overview, FFmpeg `trace_headers`, dual-stream quality comparison (MAE / PSNR / SSIM) |
| **H.264 / AVC** | Planned | MP4, MKV, MPEG-TS, Annex-B | Not yet implemented |
| **H.265 / HEVC** | Planned | MP4, MKV, MPEG-TS, Annex-B | Not yet implemented |
| **VP9** | Planned | WebM, MKV, IVF, MP4 | Not yet implemented |

## Features (AV1)

- **Bitstream Structure & Top-Down Syntax Inspector**: Browse frames, OBUs, byte ranges, and searchable hierarchical syntax fields (`Sequence Header`, `Metadata`, `Frame Header`, `Tile Group`, `OBU Header`).
- **Frame Timeline & Reference Graph**: Thumbnail-backed frame timeline with forward/backward reference arcs, 7 named AV1 reference roles (`LAST`–`ALTREF`), and 8-slot virtual DPB state inspection.
- **Frame Preview & Block Overlays**: WebGL2/Canvas viewer with VPA-style mode tabs (`YUV`, `Partition`, `Prediction`, `Motion (MV)`, `QP`, `Residuals`), superblock grid, zoom/pan, and block-level statistics (requires the instrumented `libaom` inspection worker, bundled in standalone Windows desktop builds).
- **Structure Overview & Frame Analysis**: Interactive per-frame size/bitrate/duration chart, GOP breakdown, factual rate-control metadata readout, and filterable frame table.
- **FFmpeg Trace & Dual-Stream Comparison**: Side-by-side FFmpeg `trace_headers` diffing and frame-aligned luma quality comparison (MAE, MSE, Y-PSNR, SSIM, difference heatmap).
- **Large File Snapshots & Exports**: Paginated snapshot indexing for multi-GB streams, plus JSON, CSV, and frame PNG exports.
- **Light & Dark Themes + Keyboard Shortcuts**: `Ctrl/⌘+O` open file, `/` filter structure, `[` / `]` step previous/next frame, `1–6` switch views, `Esc` close menus/cancel busy tasks.

## Quick Start

### Option 1: Windows Desktop App (Tauri 2)

Standalone Windows installers (`.exe` NSIS / `.msi`) bundle portable Node.js 22, LGPL FFmpeg, and the instrumented `libaom v3.12.1` inspection worker out of the box. See [desktop/README.md](desktop/README.md) for local desktop development and packaging instructions.

### Option 2: Local Browser GUI & CLI

Requires **Node.js 20+** and **FFmpeg / ffprobe** on `PATH` for container analysis, frame previews, and comparisons. The core Node.js application has zero third-party npm dependencies.

```bash
npm run gui
```

Open **http://127.0.0.1:4173**, then drop an AV1 file or click **Open sample**.

```bash
# Analyze an AV1 stream
node bin/open-video-analyzer.mjs analyze input.ivf --output report.json

# Index a large file into a paginated snapshot store
node bin/open-video-analyzer.mjs index large.webm --snapshot-dir .ova-cache

# Compare two streams
node bin/open-video-analyzer.mjs compare reference.ivf candidate.ivf --output metrics.json
```

> Configuration environment variables use the `OVA_*` prefix (legacy `AV1SCOPE_*` variables remain supported as fallbacks).

## Development & Verification

```bash
npm run check       # Syntax checks, GUI smoke, native C ABI/sandbox checks, Rust baseline
npm test            # Full Node.js test suite
npm run ci          # Run check + test
npm run check:rust  # Rust workspace fmt, clippy, and unit tests (requires Rust toolchain)
```

See [desktop/README.md](desktop/README.md), [native/README.md](native/README.md), [rust/README.md](rust/README.md), and [docs/GUI_QUICK_CHECK.md](docs/GUI_QUICK_CHECK.md) for component-specific documentation.

## Status and Limitations

- **Current codec scope**: Only **AV1** is currently supported. Multi-codec metadata scaffolding (`src/codecs/registry.js`) is in place for future H.264, H.265/HEVC, and VP9 decoders.
- **Runtime architecture**: The runnable application is a zero-dependency Node.js backend with optional C11 native workers (FFmpeg demux & instrumented `libaom` block inspection) and a Rust workspace under development.
- **Local-only GUI**: The browser/desktop backend binds to loopback (`127.0.0.1`) with no built-in authentication and is intended for local analysis only.

## License

Currently `UNLICENSED`; no open-source license has been granted.
