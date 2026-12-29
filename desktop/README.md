# OpenVideoAnalyzer Windows Desktop (Tauri 2)

基于 **Tauri 2 + WebView2** 的 Windows 桌面客户端，托管 OpenVideoAnalyzer 的 Node.js 分析服务与 WebGL2 前端，完整提供结构解析、自顶向下语法检查器、帧预览、Partition / Tile / Slice / 运动矢量与 AV1 块级叠加（Partition / Prediction / Motion Vectors / QP / Residuals）、双码流对比与大文件 Snapshot 查询能力。

> **当前编码支持**：支持 **AV1**（MP4 / WebM / IVF / 裸 OBU）、**H.264 / AVC**（MP4 / MKV / MOV / Annex-B）、**H.265 / HEVC**（MP4 / MKV / MOV / Annex-B）以及 **VP9**（WebM / MKV / MP4 / IVF）。

## 架构特点

- **独立随机本地端口**：启动时在后台拉起 `bin/open-video-analyzer-gui.mjs --host 127.0.0.1 --port 0`，解析实际监听地址并校验 `/api/health` 后，主窗口导航至同源回环服务。
- **Windows Job Object 进程树托管**（`src-tauri/src/job_object.rs`）：为 Node.js 后端进程绑定 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`，即使桌面端异常崩溃，Windows 内核也会自动回收 Node、worker threads、FFmpeg 与 Native Worker 进程，不留孤儿进程。
- **无控制台闪屏**：Rust 侧使用 `CREATE_NO_WINDOW`，Node 侧 FFmpeg/ffprobe 子进程统一启用 `windowsHide: true`。
- **运行时优先内嵌、缺失回退 PATH**（`src-tauri/src/backend.rs`）：
  1. `node.exe`：优先 `OVA_NODE_BIN`（兼容旧 `AV1SCOPE_NODE_BIN`）→ 安装包内 `resources/runtime/node/node.exe` → 系统 `PATH`
  2. `ffmpeg.exe` / `ffprobe.exe`：优先安装包内 `resources/runtime/ffmpeg/bin/` → 系统 `PATH`
  3. C11 Native Worker：自动探测安装包内 `resources/runtime/native/ova_inspection_worker.exe`（基于插桩版 `libaom v3.12.1`）与 `ova_ffmpeg_demux_worker.exe`
- **原生文件拖拽与可写缓存目录**：`tauri.conf.json` 关闭 Tauri 拖拽拦截以直通 HTML5 拖放区；快照缓存自动写入 `%LOCALAPPDATA%\io.openvideoanalyzer.desktop\cache\snapshots`，适配只读的 `Program Files` 安装目录。

## 在 Windows 上本地开发

前置工具：Rust 1.80+（MSVC 工具链）、Node.js 20+、WebView2（Windows 10/11 默认内置）。

```powershell
cd desktop
npm install
npm run dev
```

开发模式会自动探测仓库根目录下的 `bin/`、`src/`、`public/` 并使用系统 `PATH` 中的 Node.js / FFmpeg。

## 在 Windows 上打包安装包（NSIS `.exe` + WiX `.msi`）

### 方式 A：独立离线安装包（内嵌便携版 Node.js 22 + LGPL FFmpeg + 插桩版 libaom）

```powershell
cd desktop
npm install
node scripts/fetch-windows-runtime.mjs
node scripts/build-windows-inspection.mjs
node scripts/stage-resources.mjs
npm run build:win
```

### 方式 B：轻量安装包（复用用户系统 PATH 中的 Node.js / FFmpeg）

```powershell
cd desktop
npm install
npm run build:win
```

产物位于：
- `desktop/src-tauri/target/release/bundle/nsis/OpenVideoAnalyzer_*_x64-setup.exe`
- `desktop/src-tauri/target/release/bundle/msi/OpenVideoAnalyzer_*_x64_en-US.msi`

## 通过 GitHub Actions 自动构建 Windows 安装包

仓库已配置 `.github/workflows/build-windows-desktop.yml`：
- 推送到 `main` / `feat/**`、发布 Release，或在 GitHub Actions 页面手动触发 **Build Windows Desktop (Tauri)** 时自动构建；
- 手动触发时可勾选 `bundle_runtime`（默认 `true`）控制是否内嵌便携版 Node.js + LGPL FFmpeg + 插桩版 `libaom`；
- 构建完成后直接从 Workflow Artifacts 下载 `OpenVideoAnalyzer-Windows-x64-standalone` 压缩包（含 `.exe` 与 `.msi` 安装包）。
