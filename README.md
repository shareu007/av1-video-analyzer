<p align="center">
  <img src="desktop/src-tauri/icons/icon.svg" alt="OpenVideoAnalyzer" width="84" height="84" />
</p>

<h1 align="center">OpenVideoAnalyzer</h1>

<p align="center">
  A local desktop and browser video bitstream analyzer for codec development and media debugging, inspired by Intel Video Pro Analyzer.
</p>

---

## Codec Support

OpenVideoAnalyzer natively parses and visualizes **AV1**, **H.264 / AVC**, **H.265 / HEVC**, and **VP9** bitstreams across standard containers and elementary formats:

| Codec | Status | Containers / Formats | Capabilities |
| --- | --- | --- | --- |
| **AV1** | **Supported** | MP4, WebM, IVF, raw low-overhead OBU | Full structural & header parsing, top-down Syntax Inspector (`Sequence Header → Metadata → Frame Header → Tile Group`), 8-slot DPB & reference tracking, YUV frame preview, Tile & Superblock Partition overlays, full block-level overlays (Partition / Prediction / Motion Vectors / QP / Residuals via instrumented `libaom`), GOP & bitrate overview, FFmpeg `trace_headers`, dual-stream comparison |
| **H.264 / AVC** | **Supported** | MP4, MKV, MOV, raw Annex-B (`.h264`/`.264`) | Full NAL/RBSP/Exp-Golomb parsing (`SPS`, `PPS`, `SEI`, `AUD`, `Slice Header`, `avcC`/Matroska `CodecPrivate`, VUI & HRD), top-down Syntax Inspector, 16×16 Macroblock & multi-slice Partition overlay, FFmpeg `codecview` Motion Vector (`MV`) preview, factual rate-control & Base QP readout, GOP & bitrate overview, dual-stream comparison |
| **H.265 / HEVC** | **Supported** | MP4, MKV, MOV, raw Annex-B (`.h265`/`.hevc`) | Full 2-byte NAL/RBSP parsing (`VPS`, `SPS`, `PPS`, `SEI`, `Slice Segment Header`, `hvcC`/Matroska `CodecPrivate`, Profile/Tier/Level, SAO, WPP, VUI/HRD), top-down Syntax Inspector, CTU (16/32/64) grid + uniform/non-uniform HEVC Tile & multi-slice Partition overlay, factual rate-control & Base QP readout, GOP & bitrate overview, dual-stream comparison |
| **VP9** | **Supported** | WebM, MKV, MP4, IVF (`VP90`) | Full VP9 uncompressed header parsing across Profiles 0–3 (8/10/12-bit), superframe unpacking (hidden alt-ref + `show_existing_frame`), 8-slot virtual DPB (`LAST`/`GOLDEN`/`ALTREF`) tracking, top-down Syntax Inspector + clickable syntax fields, 64×64 Superblock & Tile Partition overlay, factual rate-control & Base Q index readout, GOP & bitrate overview, dual-stream comparison |

## Features

- **Multi-Codec Bitstream Structure & Top-Down Syntax Inspector**: Browse frames, OBUs/NALUs/VP9 frames, byte ranges, and searchable top-down syntax trees (`VPS → SPS → PPS → SEI → Slice Header` for HEVC, `SPS → PPS → SEI → Slice Header` for H.264, `Sequence Header → Metadata → Frame Header → Tile Group` for AV1, and `Frame & Display → 8-Slot DPB → Quantization → Loop Filter & Segmentation → Tile Layout → Superframe` for VP9). Clicking any syntax field highlights its exact byte/bit span in Byte View.
- **Frame Timeline & Reference Graph**: Thumbnail-backed frame timeline with keyframe/GOP badges, forward/backward reference arcs, and 8-slot virtual DPB tracking.
- **Frame Preview & Partition / Motion Overlays**: WebGL2/Canvas viewer with VPA-style mode tabs (`YUV`, `Partition`, `Prediction`, `Motion (MV)`, `QP`, `Residuals`), zoom/pan, codec-aware Partition overlays (AV1 Superblocks & Tiles, H.264 16×16 Macroblocks & multi-slice boundaries, HEVC CTUs & Tiles/Slices, VP9 64×64 Superblocks & Tiles), H.264 FFmpeg `codecview` motion vectors, and AV1 block-level inspection via instrumented `libaom` (bundled in standalone Windows desktop builds).
- **Structure Overview & Frame Analysis**: Interactive per-frame size/bitrate/duration chart, GOP breakdown, strictly factual rate-control & HRD readout (`Unknown` when absent in bitstream/metadata), and sortable/filterable frame table.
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

Open **http://127.0.0.1:4173**, then drop an AV1, H.264, H.265/HEVC, or VP9 file or click **Open sample**.

```bash
# Analyze an AV1, H.264, H.265, or VP9 stream
node bin/open-video-analyzer.mjs analyze input.mp4 --output report.json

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

- **Block-level decode inspection**: Full per-block Prediction/QP/Residuals/MV inspection currently uses the instrumented `libaom` native worker (AV1). H.264 provides FFmpeg `codecview` motion vectors alongside structural 16×16 MB & slice overlays; H.265/HEVC and VP9 provide full header/syntax parsing and CTU/Superblock/Tile/Slice structural overlays.
- **Runtime architecture**: The runnable application is a zero-dependency Node.js backend with optional C11 native workers (FFmpeg demux & instrumented `libaom` block inspection) and a Rust workspace under development.
- **Local-only GUI**: The browser/desktop backend binds to loopback (`127.0.0.1`) with no built-in authentication and is intended for local analysis only.

## License

Currently `UNLICENSED`; no open-source license has been granted.
