# OpenVideoAnalyzer 测试与问题分析报告

- **测试日期**：2026-12-31
- **测试重点**：
  1. 码流解析出的流/帧/语法信息是否正确；
  2. Frame Preview（解码画面预览、块级覆盖层、时间线/Inspector/Byte View 联动）是否正确、是否易读。
- **测试对象**：
  - **运行中的已安装桌面版**：`C:\Users\Administrator\AppData\Local\OpenVideoAnalyzer\open-video-analyzer-desktop.exe`（PID 7788，后端 PID 9752，端口 `127.0.0.1:56215`，后端文件部署于 10:45）。
  - **仓库工作区代码快照**：`D:\open-video-analyzer`，于 **11:13** 冻结拷贝至临时目录后启动独立 GUI 服务（端口 `4190`），后端和前端均来自同一冻结快照，用于排除并发修改干扰。
- **版本并发变动说明（重要）**：测试期间有另一会话在持续修改工作区代码。最关键的一处变动是 H.264 `pred_weight_table` 的解析位置：
  - 已安装桌面版（10:45 后端）以及 11:13 冻结快照中，`pred_weight_table` 被放在 `dec_ref_pic_marking` / `slice_qp_delta` / `slice_qs_delta` **之后**（错误位置）；
  - 当前磁盘 `src/codecs/h264-parser.js` 已于 **11:20:55** 将其移回规范位置（在 `dec_ref_pic_marking` 之前），并已同步修改对应单测名称；用 11:20:55 后的源码实测 `small_bunny.mp4` 前 16 个 slice 的 `slice_qp_delta` 与 `cabac_init_idc` 已 **0 错配**。
  - 本报告对每条问题均标注其影响的是「运行中的桌面版」「当前磁盘源码」还是「两者」。
- **测试过程对仓库的影响**：测试未修改任何仓库源码，未关闭或重启用户正在运行的桌面应用。所有测试脚本、原始 JSON 报告、FFmpeg trace 和两份差分子报告均保留在系统临时目录（见附录 B）。仅本报告文件及插图目录为按用户要求新增的文档产物。

---

## 1. 执行摘要

### 1.1 总体结论

1. **基础语法解析底子较好，但几条高频路径存在「静默错值」**：
   - 非加权 H.264 slice header 的全部核心字段（`first_mb_in_slice`、`slice_type` 归一化、`frame_num`、`poc_lsb`、参考计数与列表修改、非加权下的 `cabac_init_idc`、`slice_qp_delta`、`disable_deblocking_filter_idc`、alpha/beta offset 及结束位偏移）与 `trace_headers` **100% 一致**；SPS/PPS/VUI/SAR/裁剪尺寸/多 slice 分组/MP4·MKV 时间戳与 `byteRange` 也核对正确。
   - 但一旦开启 **加权预测（`weighted_pred_flag=1` 的 P slice，x264 默认常见配置）**，已安装桌面版会整段错位并给出明显非法值（如 `cabac_init_idc=14`）却报告 `complete: true`。最新源码已修正顺序，但**当前正在运行的桌面版仍带着这个 bug，需重新打包安装才能消除**。
   - 非 H.264 编码同样存在多处确定性解析错误：AV1 Superres 编码宽度/tile 几何、AV1 IVF 多画面帧概要锁死隐藏帧、AV1 裸 `.obu` 误报参考槽位错误导致 0 帧、AV1 IVF 缺 `keyframe`、HEVC 多 `stsd` SPS 变更忽略、HEVC alpha 层 slice 混并、VP9 loop filter delta 持久化错误。
   - 工作区新接入的 POC 推导模块 `src/codecs/reference-pictures.js` 在 POC type 1（含多个真实流 IDR 帧 POC≠0）、POC type 2 非参考帧、MMCO 5、场图像等场景不符合 H.264 §8.2.1，会产生重复 POC 或大段错误的 POC 序列。
   - **H.264 / HEVC / VP9 的 `syntaxNodes.bitRange` schema 与前端不兼容**（`{start, length}` vs `{startBit, lengthBits}`），使这三种编码的语法字段十六进制高亮和位条带全部失效，并显示 `undefined` 文案。

2. **Frame Preview 正确性在「常规容器整文件」场景表现良好，但在「无真实 PTS 裸流含 B 帧」和「大文件懒加载非初始窗口」两个场景会显示错画面**：
   - 裸流 `.h265` 填伪时间戳（`pts = frameId` 解码序号）、`.h264` `pts = null`，导致前端按解码序请求预览，而后端 `ffmpeg select=eq(n,k)` 按**显示序**出图。像素级实测选中 P 帧（应显示输出第 16 帧）实际显示第 1 输出帧的 B 帧画面（与请求帧 MAE=0.0000，与正确画面 MAE 最高 26.28）。
   - 懒加载窗口回退到关键帧切切片，与旧窗口重叠的 pre-roll 帧保留旧 `windowId`，前端却只用新 `windowId` 的帧算窗口内显示序排名，导致序号整体前移。实测目标帧 F31 请求成窗口帧 `1`，预览图与目标帧像素 MAE 高达 **81.73**。

3. **H.264 块级覆盖层与真实宏块类型有明显偏差**：桌面 H.264 动态块检查默认落到 `ova-ff-block-inspector.exe`，其内部解析 FFmpeg 8 宏块 debug 行格式失败，导致 **I 帧 95% 的 `I_4x4` 被画成 16×16 `I_16x16`**、**P 帧 2072 个 Skip MB 全部被标成 `inter` 且 `skip:false`**。无原生 inspector exe 的纯 `npm run gui` 环境下，H.264 块检查 fallback 直接报「parsed 0 frames」失败。

4. **预览可读性的主要短板集中在 Motion vectors、默认模式与图例位置、滚轮交互和 Inspector 信息层级**：1080p Fit 下 Motion vectors 默认参数把近万个箭头叠成一整块不透明青色涂抹；默认进入的是 `Partitions` 叠加视图而非纯 YUV；Prediction/QP 默认透明度过低且首屏没有图例、QP 模式下连数值 Labels 下拉都禁用；在图上滚轮会把图缩到 6.1% 而不是滚动到下方图例/统计控件；点击 slice 后 Inspector 首屏展开的却是 SPS/VPS/PPS。

5. **常规大文件 AV1 存在 OOM 与超大 JSON 风险**：21.1 MB 的 300 帧 640×360 AV1 MP4 单次成功分析耗时约 32 秒并返回约 **469.7 MB** 的 JSON（内嵌 53.9 万块的完整 `blockOverlay`），另有两次复现直接触发 **HTTP 500 `ERR_WORKER_OUT_OF_MEMORY`**。

### 1.2 关键问题一览（按优先级）

| 编号 | 维度 | 严重度 | 问题摘要 | 运行中桌面版 | 最新源码（约 11:20 后） |
| --- | --- | --- | --- | --- | --- |
| S-01 | 解析 | 严重 | H.264 `pred_weight_table` 顺序错位，P 帧 QP/cabac/去块字段全错 | **存在** | 顺序已修复；权重内部字段仍缺 `syntaxNodes` |
| P-02 | 解析/UI | 严重 | `syntaxNodes.bitRange` 格式与前端不符，H.264/HEVC/VP9 十六进制/位高亮失效 | 存在 | **存在** |
| P-03 | 解析 | 高 | `reference-pictures.js` POC type 1/2、MMCO 5、场图像 POC 计算错误 | 未含该新模块（已安装旧代码） | **存在** |
| P-04 | 解析 | 高 | AV1 Superres 编码宽度与 SB/tile 几何算错，与 `blockOverlay` 矛盾 | 存在 | **存在** |
| P-05 | 解析 | 高 | AV1 IVF 多画面 record 的 `frame.headerSummary` 锁死隐藏帧；缺 `keyframe` | 存在 | **存在** |
| P-06 | 解析 | 高 | TS/FLV/AVI 重封装分支丢 PTS/DTS，字节区间指向临时裸流而非原文件 | 存在 | **存在** |
| P-07 | 解析 | 高 | AV1 裸 `.obu` 流误报 `SHOW_EXISTING_REFERENCE_MISSING`，0 帧且 `complete:false` | 存在 | **存在** |
| P-08 | 解析 | 中高 | HEVC 多 `stsd` New Extradata SPS 忽略（尺寸不更新）；alpha 层 slice 混进 base 层 | 存在 | **存在** |
| P-09 | 解析 | 中 | VP9 `loopFilterRefDeltas`/`ModeDeltas` 出 `null` 且不跨帧持久化；AV1 `forceIntegerMv` 语义混用 | 存在 | **存在** |
| P-10 | 性能 | 高 | 21 MB AV1 MP4 返回 ~470 MB JSON，触发 Worker OOM（500 `ERR_WORKER_OUT_OF_MEMORY`） | 存在 | **存在** |
| F-01 | 预览正确性 | 严重 | 裸流 `.h265`/`.h264` 含 B 帧（及隔行重排）预览显示错帧（像素级验证） | 存在 | **存在** |
| F-02 | 预览正确性 | 严重 | 懒加载非初始窗口因 pre-roll `windowId` 过滤导致预览/缩略图整体错位 | 存在 | **存在** |
| F-03 | 字节溯源 | 中高 | 懒加载窗口 `sampleRange` 与 Byte View 读的是重封装切片字节而非原文件 | 存在 | **存在** |
| F-04 | 覆盖层正确性 | 高 | H.264 `ova-ff-block-inspector`：I 帧全画成 `I_16x16`，P-skip 全丢成 `inter` | 存在 | **存在**（代码未改） |
| F-05 | 覆盖层可用性 | 高 | 无原生 inspector exe 的 `npm run gui` 下 H.264 CLI 块检查 fallback 解析 0 帧报错 | 不影响桌面（有 exe） | **存在** |
| F-06 | 数据可读性 | 中 | AV1 块 `filter` 为打包整数却显示 `FILTER_134912`；模式/尺寸枚举显示裸数字 | 存在 | **存在** |
| U-01 | 预览易读性 | 高 | Motion vectors 默认视图糊成实心青色块，不可读 | 存在 | **存在**（截图） |
| U-02 | 预览易读性 | 中高 | 默认进 Partitions；Prediction/QP 太淡、首屏无图例、QP 禁用 Labels | 存在 | **存在**（截图） |
| U-03 | 预览交互 | 中高 | 预览区滚轮只缩放图像（可缩到 6.1%），下方控件/图例很难滚到 | 存在 | **存在**（截图） |
| U-04 | Inspector 易读性 | 中高 | 选中 slice 默认展开 SPS/VPS/PPS，Slice Header 被压在折叠/滚动区下方 | 存在 | **存在**（截图） |
| U-05 | 时间线/缩略图 | 中 | 时间线按解码序排卡而预览按显示序；缩略图只生成前 60 帧；参考弧标签挤叠 | 存在 | **存在**（截图） |

---

## 2. 测试范围与参考基准

### 2.1 环境

- 操作系统：Windows（Git Bash 执行 shell）。
- 便携参考解码/封装工具（桌面版 runtime 自带）：
  - `ffmpeg` / `ffprobe`：`n8.1.4-54-gc9f829d653-20261229`（含 `libdav1d`、`libvpx`、`libde265`、原生 h264/hevc 解码器，`trace_headers` bitstream filter；编译配置 **`--disable-libx264`、`--disable-libx265`**，有 `libopenh264`、`libkvazaar`、编码器 `libaom-av1`、`libsvtav1`、`libvpx-vp9`）。
- 原生检查器（桌面 runtime `native/`）：`ova_ff_block_inspector.exe`、`ova_hevc_inspector.exe`、`ova_vp9_inspector.exe`、`ova_inspection_worker.exe`（及 `ova_libaom_inspection.dll`）。**无** `ova_h264_inspector.exe`。
- 浏览器验收：内置 Chromium 浏览器，1440×900 固定缩放 1.0 桌面视口（另观察过约 585 CSS px 窄面板下的纵向堆叠布局）。
  - 为在浏览器里自动加载本地测试文件，使用了一个只读同源代理 harness：原样托管前端静态文件、转发所有 `/api` 到真实后端，并模拟拖放 `File` 走 app 自己的 `analyzeFile` 流程，其余帧跳转、标签切换、下拉切换均通过真实 DOM 控件操作。

### 2.2 测试素材

- **H.264**：`D:\openh264\res\`（去除故意损坏样本后的正常样本及 SVC/POC 特殊样本）、`D:\FFmpeg\fate-suite\h264-conformance\`（含 `.jsv`）、`D:\vaapi-fits (2)\assets\assets\avc\`（含隔行 `QVGA_i_tff.h264`）、`D:\h264bitstream\samples\`（含 `x264_test.264`、`riverbed-II-360p-48961.264`）、`D:\ffmpeg-libav-tutorial\small_bunny_1080p_60fps.mp4`（x264 B 帧、weighted pred）及其 `.ts` 重封装，派生的 MKV 容器，以及按 ITU H.264 §8.2.1 和 `trace_headers` 核验过 slice header 的合成 POC type 1/2、field picture、SP/SI 基准码流。
- **HEVC**：`D:\vaapi-fits (2)\assets\assets\hevc\`（QCIF/QVGA/720p/1080p）、`D:\FFmpeg\fate-suite\hevc\`（`alpha.mp4`、`two_first_slice.mp4`、`extradata-reload-multi-stsd.mov`、`dv84.mov` 等）、libkvazaar 生成的 B 帧 MP4/裸流及 4-slice tiles 多 slice 样本。
- **VP9**：vaapi `QCIF/QVGA/720p/1080p.webm`、libvpx-vp9 2-pass lag 生成含 8 个 superframe（隐藏 alt-ref 子帧 + 可见子帧）的 IVF、Profile 0/1/2/3（8/10/12-bit、4:2:0 与 4:4:4）样本、合成 `show_existing_frame` 样本（对照 FFmpeg `cbs_vp9` 语义）。
- **AV1**：BBB 640×360/720p/1080p MP4 与 WebM、SVT-AV1 / libaom 生成的含 alt-ref 隐藏帧、`show_existing_frame`、superres（denom 12/16）、多 tile（2×2）、无 `enable_order_hint`、TD-less、10-bit 样本，3 个真实 film-grain IVF，以及 `.obu` 低开销裸流。

### 2.3 核验方法

- **包/帧级**：帧数与 `ffprobe -show_packets` 对比；`pts`/`dts`/`keyframe`/`pos`/`size` 逐项比对；访问单元与多 slice 合并核对；`ffprobe -show_frames`（及 `-count_frames`）核对解码器输出画面数和裁剪尺寸。
- **语法字段级**：`ffmpeg -c:v copy -bsf:v trace_headers -f null -` 提取 SPS/PPS/Slice/Frame Header 真实字段值与位偏移，对照 app `syntaxNodes`（`value`、`bitRange`）与 `headerSummary`/`frameHeaderSummary`。
- **预览正确性**：
  - 直接调用当前前端 `public/reference-state.js` 的 `buildPictureStateIndex` 与 `presentationOrderedFrames`，精确复现前端 `picturePreviewTarget` 算出的 `requestFrameIndex`；
  - 调真实 `/api/preview` 取 PNG，与 FFmpeg `select=eq(n,目标显示序)` 的 ground-truth 帧解码为 `rgb24` 后计算**全分辨率像素 MAE**；同时计算 app 预览图与「FFmpeg 在 `n = reqIdx` 处输出帧」的 MAE（若后者为 0.0000，证明预览确实展示了输出第 `reqIdx` 帧）。
- **覆盖层几何/模式**：在降采样像素网格上算块覆盖率与重叠面积；用 `ffmpeg -threads 1 -flags2 +export_mvs -debug +mb_type+qp` 导出真实宏块网格作为 ground truth 对比块模式与 QP。
- **性能/稳定性**：测量 HTTP 端到端耗时、响应 JSON 字节数、Worker OOM 错误码。

---

## 3. 码流解析正确性问题（详细）

### S-01（严重，已安装桌面版必现；最新源码顺序已修）H.264 `pred_weight_table` 解析位置错误

- **规范依据**：ITU-T H.264 §7.3.3.1（以及 FFmpeg `cbs_h264_syntax_template.c`）规定 `slice_header()` 语法顺序为：
  `ref_pic_list_modification()` → **`pred_weight_table()`** → **`dec_ref_pic_marking()`** → `cabac_init_idc` → `slice_qp_delta` → `sp_for_switch_flag`（SP）→ `slice_qs_delta`（SP/SI）→ 去块滤波参数。
  - 注意：`slice_qp_delta` → `sp_for_switch_flag` → `slice_qs_delta` 这一段原有顺序是正确的（已在合成 SP/SI 流上对照 `trace_headers` 验证，不要误改）。
- **已安装桌面版 / 11:13 快照代码位置**：`src/codecs/h264-parser.js` 先解析 `dec_ref_pic_marking`（约 1657 行）、`cabac_init_idc`（约 1720 行）、`slice_qp_delta`（约 1723 行）、`slice_qs_delta`（约 1735 行），然后才解析 `pred_weight_table`（约 1738 行）。
- **触发条件**：P/SP slice 且 `pps.weightedPredFlag = 1`；或 B slice 且 `pps.weightedBipredIdc = 1`。x264 默认 `weightp` 会开启加权 P 预测，因此大量常见 MP4 都会触发。
- **实测证据**：
  - `trace_headers` 在 `small_bunny.mp4` 的 P slice（obu 4）上的真实位序：`bit28 luma_log2_weight_denom`、`bit29 chroma_log2_weight_denom`、`bit32 adaptive_ref_pic_marking_mode_flag`、`bit33 cabac_init_idc = 0`、`bit34 slice_qp_delta = 0`、`bit35 disable_deblocking_filter_idc = 0`。
  - 桌面版/冻结快照解析结果：`cabac_init_idc = 14`（规范合法值仅 0–2）、`disable_deblocking_filter_idc = 2`、`slice_alpha_c0_offset_div2 = 3`。前 41 个 slice 中 **11 个 P slice 全部有错（11/11）**，其中 `slice_qp_delta` 10 个错（如真实 `-10` 读成 `3`）、`cabac_init_idc` 11 个全错；B slice 0 错。在 app UI 的 Slice Header 卡片中可直接看到 `cabac_init_idc 14 ue(v) · 7b`。
  - 其他样本（均在 `complete: true`、0 诊断下静默错值）：
    - `VID_1280x544_cabac_temporal_direct.264`：38 个 P slice `sliceQp` 错（如 obu 4 `sliceQp` 23 应为 27、`cabac_init_idc` 7 应为 0）；
    - `VID_1920x1080_cavlc_temporal_direct.264`：`sliceQp` 8 应为 22，`disableDeblockingFilterIdc` 52（合法 0–2），`sliceAlphaC0OffsetDiv2` 258（合法 -6–6）；13 个 slice 错；
    - `VID_1280x720_cavlc_temporal_direct.264`：`sliceQp` -20 应为 28，`sliceQp` 最大偏差数十；69 个 slice 错；
    - `D:\h264bitstream\samples\x264_test.264`：错位读出越界 Exp-Golomb，误报 `H264_SLICE_HEADER_PARSE_ERROR`（`summary.complete=false`、`errorCount=1`），另有 obu 4 `sliceQp` 22 应为 10。
- **最新源码状态**：当前磁盘 `src/codecs/h264-parser.js`（mtime 11:20:55）已把 `pred_weight_table` 移回 `dec_ref_pic_marking` 之前，用当前磁盘 `analyzeMediaBuffer` 实测 `small_bunny.mp4` 前 16 个 slice `slice_qp_delta`/`cabac_init_idc` **0 错配**；单测也改名为 `weighted-prediction P slices read pred_weight_table before reference marking and slice_qp_delta`。
- **最新源码仍未修的子问题**：`pred_weight_table` 内的 `luma_weight_l0_flag`、`luma_weight_l0`、`luma_offset_l0` 及 chroma 对应项、L1 对应项均用裸 `readU`/`readSe` 读取（现约 1662–1695 行），未调用 `builder.add`。结果 `syntaxNodes` 里没有权重/偏移节点，Inspector 无法查看这些字段值，位/字节区间也出现空洞。建议为每个 flag/weight/offset 补 `addU`/`addSe` 节点。

### P-02（严重，两者都有）`syntaxNodes.bitRange` schema 不一致，非 AV1 编码语法高亮与位条带失效

- **代码位置**：
  - 产出端：`src/codecs/bit-utils.js` `createSyntaxNodeBuilder`（约 354 行）输出 `bitRange: { start: bitStart, length: bitLength }`。该 builder 被 H.264（6 处）、HEVC（2 处）、VP9 共用。且这里的 `start` 是相对 RBSP payload 起点的位偏移，而 `byteRange` 是绝对文件字节区间，同一节点内部坐标系也不统一。
  - AV1 产出端（`src/frame-header-parser.js` 等）输出 `bitRange: { startBit, lengthBits }`。
  - 消费端（`public/app.js`）：
    - `2203-2211` `byteClasses`：`node.bitRange.startBit` 为 `undefined` → `Math.floor(undefined/8)` 为 `NaN`；**`NaN ?? fallback` 结果仍是 `NaN`**（空值合并只在 `null`/`undefined` 时回退）→ `index >= selectedStart` 恒为 false → 连回退到 `obu.byteRange` 都不生效，**十六进制 `.selected` 高亮一个字节都不会出现**。
    - `4181-4190` `renderBitStrip`：`Math.min(64, undefined)` 为 `NaN`，循环 0 次 → 输出空 `<div class="bit-strip"></div>`（此外该函数直接读 `state.bytes`，在 mediaSession 模式下 `state.bytes` 为 null，也会跳过位条带）。
    - `2768`、`2934`：树节点渲染 `absolute bit undefined + undefined`。
    - `4650`：Inspector 属性显示 `undefined + undefined bits`。
  - 快照查询索引 `src/snapshot-query-index.js:29-30` 同样读取 `bitRange.startBit` / `bitRange.lengthBits`，H.264/HEVC/VP9 节点索引不到位区间。
- **实测确认**：4190 后端返回的 H.264 `slice_header.slice_type` 节点为 `{"bitRange":{"length":7,"start":1},"byteRange":{"length":1,"start":29}}`（`startBit`/`lengthBits` 键不存在）。
- **建议**：统一 `bitRange` 契约为 `{ startBit, lengthBits }`（或在序列化出口集中归一化并同时给出相对/绝对坐标字段名），并在 `byteClasses` 里对非有限数做 `Number.isFinite` 判断后回退到 `byteRange`。补充非 AV1 编码点击语法字段后 `.hex-byte.selected` 非空、bit-strip 子节点数 > 0 的回归测试（现有 `gui-client` 模拟 DOM 测试覆盖了 AV1，未覆盖到这一契约差异）。

### P-03（高，当前源码仍有）`reference-pictures.js` 的 POC / 场图像推导错误

- **代码位置**：`src/codecs/reference-pictures.js`（11:04 版本）已由 `src/codecs/h264-parser.js` 调用，写入 `headerSummary.picOrderCnt`、`dpbBefore/dpbAfter`、参考列表等字段。以下结论经 `trace_headers` 切片值 + ITU H.264 §8.2.1 + FFmpeg `ff_h264_init_poc` 对照验证（并在冻结快照 4190 API 上复现）：

1. **POC type 1 在 `absFrameNum == 0` 时多加 `offset_for_ref_frame[0]`，非参考帧 `absFrameNum` 递减缺少正数保护**（约 185–191 行）：
   - 规范式 (8-10) 在 `absFrameNum == 0` 时 `expectedPicOrderCnt = 0`；代码取 `cycleIndex = 0` 并求和 `offsets.slice(0, cycleIndex + 1)`，把 `offset_for_ref_frame[0]` 加进去了。
   - 代码 `if (summary.nalRefIdc === 0 && offsets.length) absFrameNum -= 1;` 缺少规范式 (8-7) 的 `absFrameNum > 0` 前置条件。
   - 真实文件实测（`picOrderCnt` 序列）：
     - `BAMQ1_JVC_C.264`：`[1, 1, 2, 3, 4...]`（应为 `[0, 2, 4, 6, 8...]`，IDR POC 必须为 0）；
     - `BAMQ2_JVC_C.264`、`NLMQ1_JVC_C.264`、`NLMQ2_JVC_C.264`、多文件同类偏移；
     - `LS_SVA_D.264`：`[2, 2, 4, 6, 8...]`（`offsetForRefFrame[0] = 2`），**前两帧 POC 都是 2，且后续 POC 整体偏移**；
     - `MR1_BT_A.h264` IDR POC 报 1（应为 0）。
2. **POC type 2 非参考帧减 2 而不是减 1**（约 194 行 `if (nalRefIdc === 0) poc -= 2`）：
   - 规范式 (8-13) 为 `2*(FrameNumOffset + frame_num) - 1`，FFmpeg 是 `poc--`。
   - 基准合成流（slice header 与 trace 完全一致）上：app `picOrderCnt` 为 `[0, 2, 0, 4, 2]`，规范/FFmpeg 为 `[0, 2, 1, 4, 3]`，非参考帧与参考帧 POC 冲突。
3. **MMCO 5 未重置 POC / frame_num 历史状态与当前帧偏移**（约 125–128、163–195、234–235 行）：
   - `MR2_TANDBERG_E.264` 第 26 帧 `mmco=[5]`，app 给出 `picOrderCnt`：**F26 = 52**（规范要求 MMCO 5 后当前帧经移位后为 0），**F27..F299 = 514, 516, …**（因 `frame_num=1 < previousFrameNum=26` 触发 `FrameNumOffset += MaxFrameNum(512)`，实际应从 ~2 重新计起）。连续 273 帧 POC 和 `picNum` 参考列表排序依据错误。
4. **场图像（`field_pic_flag = 1`）处理**（约 176 行及 `h264-parser.js` `buildFrameHeaderSummary` 约 2091–2116 行）：
   - `poc = summary.idrPicFlag ? 0 : ...` 把 IDR **底场**的 POC 也强制为 0。规范式 (8-5) 中底场为 `PicOrderCntMsb + pic_order_cnt_lsb`（只有 Min(Top, Bottom)=0）。基准场流（顶场 lsb=0、底场 lsb=2）app 报 `[0, 0]`，应为 `[0, 2]`。
   - `headerSummary.frameHeight`/`mbRows` 对场图像报整帧值（288 / 18）而非场值（144 / 9）；`headerSummary` 有 `fieldPicFlag` 缺 `bottomFieldFlag`。
   - 次要边界：`deltaPicOrderCntBottom` 直接加在 `poc` 上而非取 `Min(Top, Bottom)`（当 `deltaPicOrderCntBottom > 0` 会错）；POC type 1 未处理 `offsetForTopToBottomField`（在测试样本中这些项为 0，暂未放大影响）。

### P-04（高，两者都有）AV1 Superres 编码宽度与 tile/SB 几何算错

- **代码位置**：`src/frame-header-parser.js:591` 执行 `coded("frame_header.coded_denom", 3, ...)` 读取了 `coded_denom` 但**没有接收/使用其返回值**；随后约 634–641 行用未缩放的 `frameWidth`（即 `upscaled_width`）计算 `miCols`/`sbCols`。
- **规范/参考公式**：`superres_denom = coded_denom + SUPERRES_DENOM_MIN(9)`，`coded_width = (upscaled_width * 8 + denom / 2) / denom`。FFmpeg 原生 AV1 解码器 debug 输出亦确认 `size <coded>x<h> upscaled <up>x<h>`。
- **实测证据**：
  - `svt_superres.ivf`（`upscaled_width=640`，`coded_denom=3` → denom 12）：真实编码宽 **427**（FFmpeg 打印 `size 427x360 upscaled 640`），app 的 `obus[].frameHeaderSummary.frameWidth` 和 `frames[].headerSummary.frameWidth` 都报 **640**，`tileWidthsSb` 报 `[10]`（64px SB 下 SB 列数应为 **7**，即 `tileWidthsSb` 之和应为 7）。同文件 `blockOverlay` 的块右边界最大只到 **`x + width = 427`**——解析概要宽度与自己的块覆盖层宽度直接冲突。
  - `svt_superres16.ivf`（denom 16）：真实编码宽 **320**（`size 320x360 upscaled 640`），app 报 **640**、`tileWidthsSb: [10]`（应为 **5**）。
  - 由于 `sbCols` 参与 `minLog2TileCols/maxLog2TileCols` 和 tile 宽推导，在同时开启 superres 和多 tile 的流上还会进一步读错位流位位置（测试用的 SVT 编码器在 superres 下自动关闭多 tile，未能实测非平凡多 tile superres）。
- **建议**：解析并保存 `superres_denom` / `coded_denom`，用 `upscaled_width` 保留渲染/显示宽（`renderWidth`/`frameWidth` 字段语义需明确），同时单独输出编码宽 `codedWidth`（或让 `frameWidth` 表示编码宽、`upscaledWidth` 表示显示宽），并用编码后的 `sbCols` 驱动 tile 计算。预览缩放尺寸与覆盖层坐标系也要同步明确使用编码坐标还是放大后坐标。

### P-05（高，两者都有）AV1 IVF 多画面分组的 `headerSummary` 锁死隐藏帧；IVF `keyframe` 缺失

- **AV1 IVF `headerSummary` 锁死第一个子帧**：
  - 代码：`src/analyzer.js` `analyzeIvf`（约 375–433 行）每个 IVF record 只建 1 个 `frame`；`parseSyntaxPayloads`（`src/analyzer.js:170`）写 `if (isFrameHeader && frame && !frame.headerSummary) frame.headerSummary = parsed.summary`，只保留遇到的第一个 frame header，不优先选择 `showFrame`/`showExistingFrame` 的显示画面。
  - 真实案例（3 个真实 film-grain IVF 及 SVT IVF 均复现）：以 `av1_svt.ivf` 第 2 个 IVF record 为例，包含 **4 个 `OBU_FRAME`**：obu 4（Hidden H1，`show_frame=0`）、obu 5（Hidden H2，`sf=0`）、obu 6（Hidden H3，`sf=0`）、obu 7（Shown，`show_frame=1`）。`frames[1].headerSummary` 是 obu 4 的隐藏帧信息（如 `showFrame: 0`、对应隐藏帧的 QP），而真正显示的图像和 `blockOverlay.frames[1]` 的块属于 obu 7。在 film-grain 样本 `av1-film_grain.ivf` 第 1 帧上，`headerSummary` 为 `{orderHint:8, baseQIdx:37, showFrame:0}`，而显示图像/`blockOverlay` 对应 `{orderHint:1, baseQIdx:80, showFrame:1}`。
  - 对比：`public/preview-model.js` 的 `displayedFrameSummary` 会挑最后一个 `showFrame || showExistingFrame` 的 summary，前端部分地方做了补救，但 `report.frames[].headerSummary` 本身（以及任何直接消费它的导出/分析/统计路径）仍与显示画面不一致。建议比照 VP9 `processVp9Packet` 的做法，优先取 `showFrame || showExistingFrame` 的子帧 summary 作为帧级 `headerSummary`（或明确区分 `primaryCodedSummary` 与 `displayedSummary`）。
- **IVF `keyframe` 字段缺失**：
  - AV1 `analyzeIvf` 的 frame 字面量（`src/analyzer.js:405-421`）没有 `keyframe` 字段：实测 AV1 IVF 所有帧（包括第 0 帧 `KEY_FRAME`、`refreshFrameFlags=255`、ffprobe `key_frame=1` 且包带 `K`）的 `keyframe` 均为 `undefined`。同一码流封装成 MP4 后 `keyframe` 为正常布尔值。
  - VP9 `processVp9Packet`（`src/codecs/vp9-parser.js:1245-1247`）只在 `anyKeyframe` 时赋 `true`，非关键帧为 `undefined`（未显式置 `false`）。
  - 影响：前端表格行 `row.keyframe` 高亮、`keyframe` 过滤与 `frame-statistics.js` 关键帧/GOP 统计退化（测试输出中出现 `source: "assumed-first"` 猜测源）。

### P-06（高，两者都有）MPEG-TS / FLV / AVI 重封装分支丢时间戳且字节区间坐标系错位

- **代码位置**：`src/analyzer.js:963-1010`（`analyzeMediaBuffer` 对 `MPEGTS`、`FLV`、`AVI` 的处理）与 `extractElementaryStreamWithFfmpeg`（约 864–934 行）。
- **问题机制**：这些容器被 ffmpeg `-c:v copy` 重封装成临时裸流（H.264/HEVC Annex-B，其余 IVF），再调用 `analyzeH264AnnexB`/`analyzeHevcAnnexB`/`analyzeIvf` 解析。结果：
  - **时间戳全丢**：H.264 裸流解析器给 `pts/dts = null`；`probed` 的 packet 列表没有回填到帧上。实测 `remuxed_small_bunny_1080p_60fps.ts`：120 帧 `pts/dts` 全为 `null`，`timestamp` 为 `"0".."119"`，而 ffprobe 读原 TS 包得到 `pts = 129000, 135000...`、`dts = 126000...`，`timebase` 仍为原容器 `1/90000`（时间戳 `null` 配上 90kHz 容器 timebase，时间轴显示自相矛盾）。帧级语法节点里 slice type 字段在 `slices[].sliceType` 而 `headerSummary.frameTypeName` 对部分帧缺失，上层按 `frameTypeName` 读取时拿到 `undefined`。
  - **字节区间指向临时裸流而非原文件**：`sampleRange` 第 0 帧 `start: 0`、`length: 100385`，`byteRange.start: 0`、`headerRange.start: 4`，这些都是临时 Annex-B 流里的位置；但 `report.source.size` 又被改写成原始 TS 的字节大小（1,349,088），而末帧 `sampleRange` 末端只有 1,194,233。按这些偏移去读原 TS 文件，第 0 字节是 `0x47` TS 同步字节，其他位置落在 TS 包载荷中间，完全对不上 NALU。Byte View、语法字节高亮（非窗口模式直接切 `state.bytes` 原文件字节数组！）都会因此**高亮/显示错误字节**。
  - **影响面补充**：由于非窗口模式下 Byte View 直接用原文件 `state.bytes` 按这些 ES 偏移切片，TS/FLV/AVI 的 Byte View 不只是导出元数据错，而是**直接显示错字节位置**。
- **建议**：对这三类容器，优先用 `ffprobe` packet `pos`/`size` 或带字节偏移映射的 demux 回填时间戳和原始字节区间；若实现成本高，至少回填 `pts/dts/duration`（从 `probe` 的 packet 按解码序对齐），并在 `byteRange` 旁明确标注 `coordinateSpace: "extracted-es"`，同时禁止前端拿它去索引原文件 `state.bytes`。

### P-07（高，两者都有）AV1 裸 `.obu` 流误报 `SHOW_EXISTING_REFERENCE_MISSING` 并输出 0 帧

- **实测文件**：`aom_lag16.obu`（由正常 `aom_lag16.ivf` 通过 `ffmpeg -c:v copy -f obu` 抽取的合法低开销 AV1 流）。FFmpeg 原生解码该文件输出 **60 帧、0 错误**。
- **app 输出**：`frames: []`（0 帧）、`summary.complete: false`、`summary.errorCount: 3`，3 个 `severity: "error"` 诊断 `SHOW_EXISTING_REFERENCE_MISSING`（`obuId` 105、111、118，分别报 slot 4、slot 0、slot 4 为空）；`blockInspection.status = "unavailable"`。
- **原因**：
  - `src/analyzer.js:211-242` `analyzeRawObu` 给 OBU 分配的 `frameId` 为 `null`，并把 `frames: []` 传给后续处理；
  - `src/analyzer.js:174` 更新 `referenceSlots` 的条件包含 `obu.frameId !== null`——`frameId` 全为 `null` 时槽位表永远是全 `null`；
  - `src/frame-header-parser.js:323-329` 校验 `show_existing_frame` 时看到目标槽位为 `null`，便判定参考槽位缺失并报错。
- 另外 `.obu` 上因为没有任何 `frame` 分组结果，整个文件在时间线上不可见（左侧能看到 OBU 结构，但没有帧预览可用）。`.obu` 在 README 和 `src/codecs/registry.js` 的扩展名列表（`.obu`）中被明确列为支持格式，因此这是公开宣称能力的实际缺陷。

### P-08（中高，两者都有）HEVC 参数集动态更新与多层样本处理错误

1. **多 `stsd` / `New Extradata` SPS 变更被忽略**：
   - 文件：`D:\FFmpeg\fate-suite\hevc\extradata-reload-multi-stsd.mov`（4 个包，4 帧）。
   - 证据：第 2 个包带 `side_data_list: [{side_data_type: "New Extradata"}]`（来自第二个 `stsd`），内含 `sps_seq_parameter_set_id = 0`、`pic_width_in_luma_samples = 128`、`pic_height_in_luma_samples = 256` 的新 SPS。ffprobe 解码帧 2、3 为 **128×256**，`trace_headers` 也解析到新 SPS 尺寸 128×256。
   - app 帧 2、3 仍报 `frameWidth=128, frameHeight=128`（`spsId: 0`）、`complete: true`、**0 诊断**。
   - 原因：`src/codecs/hevc-parser.js` `analyzeHevcContainerPackets`（约 2321–2353 行）在 `hvcC` 循环中遇到第一个有效 `hvcC` 就 `break`，参数集只在包循环前解析一次；既不把后续 `stsd` 映射到样本，也不处理 packet 携带的 `New Extradata`。建议在容器 packet 解析里跟踪参数集 NAL（in-band SPS）和 ffprobe `New Extradata` 变化并按时间/包序刷新 SPS map（同时 PPS 解析也要能引用新 SPS）。
2. **多层（alpha 层）slice 混进 base 层的 `slices` 列表**：
   - 文件：`D:\FFmpeg\fate-suite\hevc\alpha.mp4`（480×270，50 帧）。
   - 帧 0 `headerSummary.slices`：
     - `sliceIndex 0`：`obuId 7`（`nuh_layer_id=0`、PPS 0、QP 20、`sliceSegmentAddress=0`）；
     - `sliceIndex 1`：`obuId 9`（`nuh_layer_id=1`、PPS 1、QP 33、`first_slice_segment_in_pic_flag=1`、`sliceSegmentAddress=0`）。
   - 第 2 项是 alpha 增强层的独立图像，不是 base 层的第二个 slice 分片（两者 `first_slice_segment_in_pic_flag` 都是 1、地址都是 0，只是层 ID 不同）。代码（`hevc-parser.js` 容器 packet 组装处，约 2429–2449 行）把所有编码 slice NAL 不加区分地塞进同一个 `slices` 数组，且只给 `primarySlice` 所在 OBU 写 `frameHeaderSummary`，导致 layer-1 slice 没有 header summary。
   - 影响：slice 计数、多 slice 边界覆盖层、`slices[].sliceQp` 分布会混入 alpha 层的值。建议按 `(frame, nuh_layer_id, pps_id 对应的 SPS)` 分组，或明确只处理 base layer 并标注跳过了其他层。

### P-09（中，两者都有）VP9 环路滤波 delta 与 AV1 `forceIntegerMv` 等字段语义/状态错误

1. **VP9 `loopFilterRefDeltas` / `loopFilterModeDeltas` 错误且不持久**（`src/codecs/vp9-parser.js:437, 845-856`）：
   - 解析器初始把它们设为 `null`；`loop_filter_delta_update` 为 1 时新建 `Array(4).fill(null)` / `Array(2).fill(null)`，某一项的 update flag 为 0（本帧不更新）时不写该位，留下 `null` 而不是保留旧值；`loop_filter_delta_update` 为 0 时直接返回 `null` 数组。
   - 规范与 FFmpeg（`vp9.c` / `cbs_vp9`）：这些 delta 是跨帧持久状态，初始默认 `ref = [1, 0, -1, -1]`、`mode = [0, 0]`；未置 update flag 的元素保持前一次的值。
   - 实测 `vp9_lag10.ivf`：帧 0（keyframe）`loopFilterRefDeltas = [1, null, -1, -1]`、`loopFilterModeDeltas = [null, null]`（trace 对应 update 位均为 0，期望 `[1,0,-1,-1]` 与 `[0,0]`）；帧 1–4（inter 且 `loop_filter_delta_update=0`）返回 `null`，期望继承 `[1,0,-1,-1]`。Profile 1/2/3 样本同样复现。
2. **AV1 `headerSummary.forceIntegerMv` 与 syntaxNodes 不一致**（`src/frame-header-parser.js:415-424`）：
   - 代码在 `frameIsIntra` 时把 summary 的 `forceIntegerMv` 覆写为 `1`（这是 intra 推导出的「有效」行为值，不是语法元素 `force_integer_mv` 的编码值；代码自己又另外输出了 `frame_header.effective_force_integer_mv` 节点）。
   - 实测 `aom_no_oh.ivf`（`enable_order_hint=0`）帧 0：`headerSummary.forceIntegerMv = 1`，同一 OBU 的 syntaxNodes `frame_header.force_integer_mv = 0`，`trace_headers` 也是 `force_integer_mv = 0`。建议 summary 字段保持语法原值（`force_integer_mv`），另设 `effectiveForceIntegerMv` 放派生值。
3. **AV1 `headerSummary` 流属性字段偏少**：AV1 帧级 `headerSummary` 不含 `bitDepth`、profile、chroma subsampling 格式、色彩矩阵/原色（sequence header OBU 也没有 summary 对象），只存在于 `sequence_header.*` syntaxNodes 中；VP9 则在 `headerSummary` 暴露了 `profile`、`bitDepth`、`colorSpace` 等。做 10-bit / 色彩信息概览时口径不一致。另外 HEVC 的 `showFrame`/`showExistingFrame` 是常量占位 `true`/`false`（含 RASL 帧也报 `showFrame: true`），`frameTypeName` 用 NAL 类型名（`IDR`/`CRA`/`BLA`）而 `slices[].sliceType` 用 `I/P/B`（如 `CRA` 在 ffprobe 是 `I`），使用方需要知道这是两套粒度。

### P-10（高，两者都有）AV1 常规文件触发 Worker OOM 与超大 JSON 响应

- **测试样本**：`D:\测试视频\Administrator\Videos\AV1\Big_Buck_Bunny_640x360_30fps_av1.mp4`（21,107,620 字节 ≈ 21.1 MB，300 帧，远低于 128 MB 内联上传上限）。
- **实测表现**：
  - 单次顺利执行时：`/api/analyze` 耗时 **31,978 ms**，返回 HTTP 200，JSON 体积 **469,679,506 字节（约 469.7 MB / 448 MiB）**，其中 `blockInspection` 为 `status: "ready"`、含 **539,701** 个块记录，`blockOverlay` 全量内嵌在顶层报告字段中。
  - 并发负载下（本机同时有其他分析任务时）同一文件返回非报告错误；差分子任务在顺序单独请求下也 **2/2 复现 HTTP 500**，错误体为 `{"error":"internal server error","code":"ERR_WORKER_OUT_OF_MEMORY"}`（约 21.5s 失败，早于 60s 服务器超时）。
- **规模与超时根因**：
  - `src/analyze-worker.js:74-77` 把完整 `blockOverlay` 放进报告对象再整体 `JSON.stringify` 成一个大字符串，块对象图（几十万块，每块几十个属性字段）在 Worker 堆内膨胀到超过 `maxOldGenerationSizeMb: 1024`（`src/gui-server.js:71-75`）的上限，同时还要在同一 Worker 内写 Snapshot。
  - libaom 原生 inspection 子进程还有硬编码的 **10 秒超时**（`src/analyze-worker.js:42`），嵌在 60 秒服务器分析超时之内。高分辨率或块数更多的文件会在 10s 处失败并降级（报 `BLOCK_INSPECTION_FAILED`），或 JSON 序列化阶段直接 OOM。
- **前端连带影响**：浏览器 `await response.json()` 要同步解析近 500 MB 字符串，主线程会长时间无响应，前端同时再持有 `state.report` 和解析后的块数组，内存占用翻倍。
- **建议**：默认 `/api/analyze` 只返回轻量 `report` 与块覆盖层的分页/快照句柄（如 `blockOverlaySnapshotId`），前端切到对应帧时再按需拉取该帧块记录；或直接在 Worker 中流式分块输出而非构建巨型对象图再 stringify。同时按分辨率/块预算缩放超时与内存预算。

### P-11（中，流格式边角）其他已核实的解析边角问题

- **SPS subset / SVC（NAL type 15/20）不在支持范围，但空流/前缀处理易误导**：`h264-parser.js` 只把类型 7 当 SPS（type 15 `subset_sps` 保持 `not_applicable`），`VCL_NALU_TYPES` 不含 type 20。`sps_subsetsps_bothVUI.264`（只含 SPS/subset SPS/PPS/type-20 slice）app 返回 `frames = 0`、`diagnostics = []` 且所有 5 个 OBU（包括普通 SPS/PPS）的 `frameId` 都是 `null`（`pendingPrefix` 只有遇到基本层 slice 才排空，`flushCurrentAu` 在无基本层 slice 时直接返回）。若不支持 SVC，至少应给出明确诊断（如 `SVC_STREAM_UNSUPPORTED`）而不是静默 0 帧、SPS 也挂空帧号。
- **H.264 Annex-B 文件末尾单独一个 start code 产生幽灵 NALU**：`D:\h264bitstream\samples\riverbed-II-360p-48961.264` 最后 4 字节是 `00 00 00 01`，`scanAnnexBNalus`（`src/codecs/bit-utils.js`）为它生成一个空记录，`createNaluObu` 建出 `nalUnitType:0, headerByte=0, complete:false` 的 OBU 31 并挂到帧 5，使帧 5 和整个报告 `complete` 变 false，而 `diagnostics` 为空（0 error 0 warning）。末尾没有任何头字节跟随时应忽略该 start code 或给明确的尾部填充/空 NAL 处理。
- **Annex-B `keyframe` 只认 IDR，与容器 K 标志口径不一致**：裸流 `.jsv` 全 I 非 IDR 样本（`BA1_Sony_D.jsv` 等）在 app 里只有 1 个 keyframe，而 `ffprobe -show_packets` 给全部 I 帧标 `K`（如 50 个 K）。MP4 路径则是 OR 了 packet K 标志，两种封装同一内容 keyframe 数不同。建议在文档/字段名上明确 `keyframe` 是 IDR 还是随机访问关键帧，或结合非 IDR I slice 判断。

### P-12（中，块语法/覆盖层数据可读性）AV1 libaom 块枚举命名与 `filter` 打包整数外露

- **位置**：`src/native-inspection-worker.js:277-284` 与 `native/libaom_builtin_inspection_patch.c` 的 `pack_filter_summary`（约 161–177 行）。
- **实测值**：在 `av1_svt.ivf` 的 `blockOverlay` 中采集到：
  - `filters`: `["FILTER_134912", "FILTER_0", "FILTER_134929", "FILTER_2048", "FILTER_131072"]`；
  - `interModes`: `["INTER_13", "INTER_14", "INTER_16", "INTER_17", "INTER_18", "INTER_24"]`；
  - `intraModes`: `["INTRA_0", "INTRA_1", ..., "INTRA_11"]`；
  - `txSizes`: `["TX_SIZE_1", "TX_SIZE_2", ...]`，`compoundType` 为 `COMPOUND_0` 等。
- **原因**：`pack_filter_summary` 把 4 个字段位打包进一个 int32：`filter_0`（低 4 位）、`filter_1`（4–7 位）、`cdef_level`（8–15 位）、`cdef_strength`（16–23 位）。例如 `134912 = 0x20E00` 实际是 `filter0=0, filter1=0, cdef_level=14, cdef_strength=2`。但 JS 解码器没有拆包，直接输出模板字符串 `` `FILTER_${filterSummary}` ``。
- **影响**：
  - Inspector 块属性 `Filter`（`public/app.js` 约 4613 行）直接显示 `FILTER_134912`，人类无法解读；
  - 块统计里的 Filter 分布（若按 `block.filter` 分类）按打包后的整数分桶，**滤波器组合相同但 CDEF 强度/档位不同的块被错误拆成不同桶**，或者本应聚合的维度混进了无关维度；
  - `INTRA_10`、`INTER_17`、`TX_SIZE_2` 这类纯序号标签对编码工程师不直观，建议映射为标准 AV1 名称（如 `DC_PRED`/`V_PRED`/`SMOOTH_PRED`，`NEARESTMV`/`NEWMV`/`NEAR_NEWMV`，`8x8` 等）并另附数值 code 字段。

---

## 4. Frame Preview 正确性问题（详细）

### F-01（严重，两者都有）裸流含 B 帧 / 重排时预览显示错误帧的画面

- **根因链**：
  1. 后端 `/api/preview` 调用 `decodeFramePreview`（`src/gui-server.js` 约 1065–1085 行）执行：
     `ffmpeg -noautorotate -i <input> -vf "select=eq(n\,<frameIndex>)" -fps_mode passthrough -frames:v 1`。
     `select=eq(n,k)` 中的 `n` 是 **FFmpeg 解码器输出的第 n 个画面（显示序序号，从 0 开始）**，不是输入包的解码序序号。
  2. 前端预览目标 `picturePreviewTarget` 取 `resolvedPreviewIndex` / `requestFrameIndex`：
     - 对 h264/hevc 若 `presentationOrderedFrames` 能工作，则返回该帧按 `pts` 排好的显示序位置（正确）；
     - 否则 `buildPictureStateIndex` 里 `previewIndex` 只是按流中出现的显示事件计数（`showFrame || showExistingFrame` 递增），对没有 `show_existing` 的普通 B 帧裸流来说这个计数就是**解码序序号 0,1,2...**。
  3. 裸流 `pts` 情况：
     - H.264 Annex-B：`src/codecs/h264-parser.js:2298` 写死 `pts: null` → `presentationOrderedFrames` 因存在 `pts === null` 直接返回 `null` → 前端退回解码序 `previewIndex`。
     - HEVC Annex-B：`src/codecs/hevc-parser.js:2155` 写 `pts: String(frameId)` → `pts` 被伪造成 `0,1,2...` 的**解码序号**（ffprobe 对裸流包 `pts` 显示 `N/A`）→ `presentationOrderedFrames` 检查 `pts` 有限且非 null 全部通过，按伪 `pts` 排序等于**没排**，同样返回解码序序号。
- **像素级实测证据**（在冻结仓库快照 4190 和前端 `reference-state.js` 上计算，并用 ffmpeg 解码 PNG 对比像素）：

  **案例 A：`hevc_b.h265`（libkvazaar 编码 192×128，30fps，`bframes=3`，POC type 0，maxPocLsb=32768，SPS/PPS/slice 与 trace 一致）**
  - app 解码序前若干帧 `pocLsb`（此处等于真实 POC）序列为：`0, 16, 8, 4, 2, 1, 3, 6, 5, 7, ...`，`pts` 为 app 自填的 `"0", "1", "2", "3"...`。
  - 因此按 POC 排序后，F1（P 帧，POC=16）的真实显示序排名是 **16**（输出第 16 帧），而 app 给它的预览序号是 **1**。

  | 选中 app 帧 | 真实帧信息（POC / sliceType） | 正确显示位置 `expectedOutputIdx` | app 计算的 `reqIdx` | `MAE(app预览图, FFmpeg输出第reqIdx帧)` | `MAE(app预览图, 正确目标帧)` |
  | --- | --- | --- | --- | --- | --- |
  | F1 | P，POC=16，`pts="1"` | 16 | **1** | **0.0000** | **26.278** |
  | F2 | B，POC=8，`pts="2"` | 8 | **2** | **0.0000** | **17.108** |
  | F3 | B，POC=4，`pts="3"` | 4 | **3** | **0.0000** | **3.152** |
  | F5 | B，POC=1，`pts="5"` | 1 | **5** | **0.0000** | **11.710** |
  | F10 | B，POC=12，`pts="10"` | 12 | **10** | **0.0000** | **7.237** |

  （`MAE = 0.0000` 说明返回的预览图与 FFmpeg 显示序第 `reqIdx` 帧逐像素完全相同——预览后端没有问题，是前端传错了序号；而它与该选中帧的真实显示图像相差巨大。）

  **案例 B：`D:\vaapi-fits (2)\assets\assets\avc\QVGA_i_tff.h264`（320×240 隔行 MBAFF 裸流，`pic_order_cnt_type=1`，`pts` 全为 `null`）**
  - `ffprobe -show_frames` 输出前 5 帧类型序为 `I, B, B, B, P`（显示序），而 app `frames` 前 5 帧解码序类型为 `I, P, B, B, B`（F1 是 P 帧）。
  - app 对 F1（P 帧）给出 `reqIdx=1`，`/api/preview?frame=1` 返回的图与 FFmpeg 输出第 1 帧（ffprobe 标为 **B**）像素 MAE = **0.0000**，与对应 P 帧图像（`n=8` 处）MAE = 5.251。即选 P 帧显示 B 帧画面。F2–F5 同理全部错配。

- **附带正确性关联**：在裸流重排场景下，动态块覆盖层 `/api/block-inspect?frame=requestFrameIndex` 也会收到同一个错误的 `requestFrameIndex`（显示序语义还是解码序语义在 preview 与 block inspector 间也不一致），即使预览问题修了也要同步核对块索引口径。
- **建议**：
  - HEVC Annex-B 不要伪造 `pts = frameId`（裸流包 `pts` 应与 ffprobe 一致置 `null`，避免把假时间戳当真时间戳用）；
  - 前端在 h264/hevc `pts` 不可用时，用解析器已经读出的 POC（或 `picOrderCnt`）推导**显示序排名**，而不是直接退回解码序号；POC 计算错误（P-03）修好前若直接依赖 `picOrderCnt` 需要先在可信流上验证；
  - 对 `field_pic_flag` 或场/帧混合流（ffprobe 输出帧数与 AU 数可能不同），需要明确 `select=n` 的计数单位与 app `frameId` 单位是否一致。
- **附带预览性能风险**：`decodeFramePreview` 没有任何关键帧快速 seek（`ffmpeg -ss ... -i ...`），每次预览第 k 帧都从文件第 0 帧顺序解码到第 k 帧。实测 120 帧的 1080p `small_bunny.mp4` 抽 `frame=0/60/110` 单次耗时约 387–476 ms（其中固定进程启动与 PNG 编码开销占大头）；如果非窗口模式载入一个数千帧甚至数万帧的 50–90 MB 文件并跳到高帧号，每次预览都要重解数千帧，很容易触发 30s 预览超时（或让 `mediaGate` 串行队列长时间拥堵）。

### F-02（严重，两者都有）大文件懒加载模式下，非初始窗口合并后预览和缩略图整体错位

- **涉及代码**：
  - 服务端 `extractSessionWindowClip`（`src/gui-server.js:735-830`）与 `/api/session-window`（`src/gui-server.js:2370-2438`）；
  - 前端 `mergeSessionWindowPayload`（`public/app.js` 约 1153–1230 行）与 `frameMediaLocation`（`public/app.js:1126-1138`），以及 `loadWindowThumbnails`（`public/app.js:1240-1260`）。
- **机制**：
  1. 前端请求 `/api/session-window?start=<frameId>&count=30`（`frameId` 是全局未加载帧的序号）。服务端找最近的关键帧 `kfIdx <= safeTarget`，从 `kfIdx` 对应的 DTS 位置 `-ss` seek 输入并 `-c:v copy` 切出一个窗口切片，以容纳目标帧及其参考 pre-roll 帧；为解码尾部参考再额外多切 `+4` 帧。
  2. 切片被重新分析后，`analyzedFrames` 的第一帧全局序号经 `findMatchingGlobalStartFrame` 算为 `actualStart`（通常就是 `kfIdx`），`windowId` 新建，`session.windows` 登记 `startFrame=actualStart`。
  3. 前端合并时遍历 `localFrames`，映射到 `globalFrameId = startFrame + localIdx`；但如果 `targetFrame.windowLoaded === true`（**这些 pre-roll 帧已经在初始 `w0` 或更早的窗口里加载过了**），代码直接 `continue`：
     - 这些重叠帧**保留旧的 `windowId`**（如 `"w0"`）；
     - 只有未加载过的新帧被写上新的 `windowId` 和 `localFrameIndex`。
  4. 后续预览该窗口里某个新帧 F 时，`frameMediaLocation` 计算：
     `windowFrames = report.frames.filter(c => c.windowId === windowId && c.windowLoaded !== false)`
     `presentationFrames = presentationOrderedFrames(windowFrames, "h264")`
     `localPreviewIndex = presentationIndex >= 0 ? presentationIndex : localFrameIndex`。
     由于 `windowFrames` 只包含**打了新 `windowId` 的那部分帧**（不含被保留旧 `windowId` 的 pre-roll 帧），`localPreviewIndex` 是 F 在「非重叠帧子集」里的显示序排名，**而不是 F 在整个窗口切片里的显示序序号**。而 `/api/preview?session=...&window=<windowId>&frame=<localPreviewIndex>` 在窗口切片文件上执行 `select=eq(n, localPreviewIndex)` 时，是从切片第 0 帧（包括全部 pre-roll 帧）开始计数的。
- **实测证据**（`small_bunny.mp4`，120 个包，关键帧仅在 frameId 0；用 `windowFrames=30` 触发窗口模式）：
  - `/api/analyze-stream` 初始返回：`totalFrames=120`、初始已加载 `w0` 为 30 帧（frameId 0..29）。
  - 请求 `/api/session-window?start=31&count=30` 返回：`windowId = "w0_..."`（注意与实际前缀同名但字符串不同于 `"w0"`）、`startFrame = 0`、`endFrame = 64`、`localFrames = 65`（窗口切片包含全局 0..64）。
  - 按前端 `mergeSessionWindowPayload` 逻辑合并：`keptOldOverlap = 30`（0..29 保留 `windowId="w0"`）、`assignedNew = 35`（30..64 获得 `windowId="w0_..."`）。窗口切片实际有 65 帧，但前端按新 `windowId` 只能筛出 **35 帧**。
  - 对 F31 与 F36 按真实 `picturePreviewTarget` 逻辑计算并请求预览：

  | 选中帧 | 全局 PTS | 在窗口切片中的 `localFrameIndex` | 前端算出的 `requestFrameIndex` | 全片该帧真实显示序 | 预览图 vs 全片正确帧像素 MAE |
  | --- | --- | --- | --- | --- | --- |
  | F31 | 7936 | 31 | **1** | 31 | **81.73（完全不同画面）** |
  | F36 | 8704 | 36 | **4** | 34 | **82.54（完全不同画面）** |

- **为什么连无 B 帧的流也会受影响**：即使是没有重排的编码，只要 pre-roll 与旧窗口重叠，第一个非重叠帧的 `localFrameIndex` 是 `k`（预卷长度），但它在子集里的 `presentationIndex` 却是 `0`——它会请求到窗口切片的第 0 帧（那个关键帧 `K`）的画面。所以**这个 bug 对懒加载下的 H.264/HEVC/AV1/VP9 非初始窗口是普遍性的**，只要发生窗口重叠就会错。
- **对照验证**：初始窗口 `w0` 本身表现正常。在同一 `small_bunny.mp4` 的 `w0` 内抽查显示序第 0, 1, 25, 26, 27, 28, 29 帧（含 P/B 帧重排），`window="w0"` 返回的预览图与全片对应显示序帧的像素 MAE 全部为 **0.000**。说明根因确实在后续窗口合并时的 `windowId` 划分，而不是窗口解码本身。
- **建议修复方向**（任选其一，优先 A）：
  - A. 前端 `frameMediaLocation` 和 `loadWindowThumbnails` 计算窗口切片内预览序号时，不要用「当前 `windowId` 标签过滤后的帧」做排序，而是使用该窗口返回的全部 `localFrames`（或直接用每个帧保留下来的、对应窗口切片输出序的 `localPreviewIndex`）。合并时把本窗口覆盖的帧统一记录其在该窗口切片中的位置，或者让切片/包映射表按窗口维度单独存储（一个全局帧允许属于多个窗口）。
  - B. 合并时把重叠 pre-roll 帧的归属也更新到新窗口（但要注意别破坏仍在引用旧窗口的视图缓存），更稳妥的做法是窗口成员关系与窗口对象分离，而不是在全局帧上只挂一个 `windowId` 标量。
  - 同时缩略图加载（`loadWindowThumbnails`）必须使用同一套完整的窗口成员列表来映射 `item.index`，否则会映射到错误的 frameId。

### F-03（中高，两者都有）懒加载模式下 Byte View 与 `sampleRange` 读的是重封装切片字节而非原文件

- **实测**：
  - 在 `/api/analyze-stream` 窗口模式下，初始帧 `f0.sampleRange` 为 `{start: 1523, length: 100339}`。
  - 调 `/api/session-bytes?session=...&window=w0&start=1523&length=32` 返回的前 16 字节 hex 为 `000002ae0605ffffaadc45e9bde6d948`；而原 MP4 文件偏移 1523 处的字节是 `87b240cd7c4c0040c43e675944a65c1a`。
- **原因**：`sampleRange` 来自对 `clip` 切片缓冲的 `analyzeIsoBmffPackets`（或合并时用 `localFrame.sampleRange` 覆盖），`session-bytes` 又通过 `resolveSessionFilePath(windowId)` 去读切片文件，因此**切片内部是自洽的**；但问题是：
  1. `sampleRange`/`byteRange` 字段在报告和导出中代表的含义变成了切片文件偏移，不再是 `source`（原始文件，`source.size` 还是原文件大小）里的字节偏移。报告导出的字节溯源（source byte range）失真。
  2. 切片经 ffmpeg `-c:v copy` 重新封装，NAL 单元顺序/头封装（如 Annex-B vs AVCC 长度前缀、AUD 插入、SPS/PPS 位置）可能与原容器 sample 内部结构不同（上述 `000002ae...` 是 686 字节长度的 SEI NAL，而不是原 sample 第一个 NAL）。
  3. 跨窗口重叠帧保留旧 `sampleRange` 和旧 `windowId` 的行为与新写入的帧不一致，导出报告里混有来自不同坐标系的偏移。
- **建议**：明确区分 `sourceRange`（原文件 packet 字节区间，懒加载索引阶段已有 `probed.packets[i].pos/size`，应保留不被覆盖）和 `clipSampleRange`（窗口切片内部偏移，仅供内部预览/解码使用），前端 Byte View 的偏移标签和导出字段使用 `sourceRange` 或明确标注来源容器。

### F-04（高，两者都有）H.264 块级覆盖层：I 帧块形失真（全画成 16×16）且 P-skip 丢失

- **桌面 H.264 块检查路径**：`/api/block-inspect?codec=h264`（`src/block-inspector.js:172-235`）：
  - 先尝试 `h264InspectorPath`（Tauri 桌面只在环境变量 `OVA_H264_INSPECTOR` 指向文件时才传入；runtime `native/` 里没有 `ova_h264_inspector.exe`，所以为空）；
  - 落到 `ffBlockInspectorPath`（`ova_ff_block_inspector.exe`，C 程序，通过 libavcodec `AVMotionVector` side-data + 捕获 `-debug +mb_type` 日志构建块）；
  - 若两者都没有，走 `inspectH264FrameViaFfmpegCli`（见 F-05）。
- **根因（`native/ova_ff_block_inspector.c` 与 `src/codecs/h264-block-inspector.js`）**：
  - FFmpeg 8 的 `-debug +mb_type` 行格式（已用真实 stderr 按字节偏移核对）为：每行以 **5 字符行坐标前缀**（如 `"   0 "`）开头，随后每个宏块一格 **5 字符**（`"%2d%c  "`，两位 QP + 类型字符 `c2` + 2 个空格，例如 `"24i  "`），**没有旧格式的 partition 分隔字符**。
  - C 端 `parse_debug_line`（约 145–175 行）从 `pos = 0` 开始按 `c0,c1,c2,c3,c4` 解析并 `pos += 5`：首格读到的是行坐标（空格+空格+数字），`isdigit(c1)` 失败直接 `return` → 一整行解析为 0 列 → 整个 debug 帧无法匹配（`df_matches = false` 或 `row_count = 0`）。
  - JS 端 `parseFfmpegH264MbDebug`（`src/codecs/h264-block-inspector.js:20-70`）同样从 `payload[0]` 起按 `pos += 5` 解析，还要求第 4 个字符属于 `MB_PART_CHARS`，用真实 FFmpeg 8 stderr 测试返回 **`frames.length === 0`**。
  - 后果链：
    - I 帧：`type_ch` 解析不到 → 落到 `else if (is_intra_frame) type_ch = 'I'` 兜底 → 所有 MB 被当成 `I_16x16` 单个 16×16 块输出；
    - P/B 帧：无 MV side-data 条目的 MB 被 `inferred_intra` 兜底为 `mode:"intra", intraMode:"INTRA"` 的 16×16 块（这批样本上恰好与真实 intra MB 吻合，但这是未经分块语法验证的启发式）；而有 MV 的 MB 因 `type_ch` 缺失（`'?'`）无法识别 `'S'`（skip）/`'d'`/`'D'` 等，导致 `is_skip` 全为 false、inter mode 标签也退化成笼统的 `L0`/`BI`（拿不到 `B_DIRECT_*`、`SKIP_*` 等真实类型）。
- **与 FFmpeg ground truth 定量对比**（`small_bunny_1080p_60fps.mp4`，单线程 `-debug +mb_type+qp` 真值网格，每帧 68×120 = 8160 MB）：

  | 帧（预览显示序 k） | 类型 | GT 真实 MB 构成 | app `/api/block-inspect` 返回 |
  | --- | --- | --- | --- |
  | F0 | I | `intra 8160`（其中 **`I_4x4` 字符 `i` = 7763**、`I` = 397） | 8160 个块**全部**是 `16×16, intraMode="I_16x16"`；`I_4x4` 为 **0** |
  | F1 | B | `intra 20, inter 8140, skip 0` | MB 主导模式 `intra 20, inter 8140`（数量吻合）；`INTRA` 兜底块 20 个 |
  | F4 | P | **`intra 1904, inter 4184, skip 2072`** | MB 主导模式 **`intra 1904, inter 6256, skip 0`**（2072 个 Skip 全部并入 inter，且 `skip:false`） |

  - 注：上表「MB 主导模式」按块数投票，块面积覆盖层面 app 所有块的几何覆盖率是 100%、重叠 0，说明**块的位置/大小来自 MV side-data 的部分是对的，错的是 skip/inter/direct/intra 的语义标签和 intra 子分块粒度**。
- **前端连锁影响**（浏览器实测截图验证）：
  - `Filter` 下拉中 `Skip (0)` 被禁用，`Prediction modes` 覆盖层里 Skip 颜色（黄色）永远不会出现，与真实 P-skip 大量存在的事实不符；
  - `Block statistics` 里的模式分布/Skip 过滤统计失真；
  - I 帧 Partition / Prediction 覆盖层显示一大片整齐的 16×16 方块，掩盖了真实的 4×4 精细预测结构。

### F-05（高，无原生块检查器环境）纯 `npm run gui` 下 H.264 块检查 fallback 直接报错

- **代码位置**：`src/block-inspector.js` 的 `inspectH264FrameViaFfmpegCli`（使用 `parseFfmpegH264MbDebug`）及 `inspectFrameBlocks` fallback 分支。
- **复现**：用便携 FFmpeg 完整路径调用，传 `h264InspectorPath: null, ffBlockInspectorPath: null`（即用户在普通 Node 环境执行 `npm run gui`、且没有构建 `ova_ff_block_inspector.exe` / `ova_h264_inspector.exe` 时的真实路径），对 `small_bunny.mp4` `frameIndex=1` 调用：
  - 抛出错误：`H.264 macroblock debug data unavailable for frame 1 (parsed 0 frames)`。
- 前端表现为块覆盖层退化成「header-derived 结构网格」，并显示 `Showing header-derived structure only. Block inspection: H.264 macroblock debug data unavailable...`。
- 修复 F-04 的 `parseFfmpegH264MbDebug` 行格式解析后，需要同时考虑 FFmpeg 8 debug 行**不再输出 partition 字符**这一事实：partition 维度可从 MV side-data 块尺寸恢复，但 intra 的 `I_4x4`/`I_8x8` 细分在纯文本 debug 输出里已不可直接读到，避免用假数据冒充精确 partition。

### F-06（中）非 AV1 编码动态块检查的帧序号与预览的跨模式一致性

- **核对结论（供排障时参考，避免误改正确部分）**：
  - 在**有真实 PTS 的非窗口 MP4**（H.264 `small_bunny` 和 HEVC `hevc_b.mp4`）上，`requestFrameIndex` 是**显示序序号**，`/api/preview` 与 `/api/block-inspect` 也**都按解码输出（显示）序的第 `frameIndex` 帧**返回数据：
    - HEVC `blockInspect[1]` 返回 `frameType=B, baseQp=29`，与按 PTS 排序后的显示序第 1 帧 `pres[1]`（B、QP 29）完全相等（解码序 `dec[1]` 是 P、QP 23，说明不是解码序）。
    - H.264 `ova-ff-block-inspector` C 代码里的 `decoded_index` 在每次 `avcodec_receive_frame` 出帧时递增，也是显示输出序。
  - 所以非窗口 MP4 B 帧场景下「预览图与动态块数据」是同一帧（对齐正确）。错位出在裸流时 `requestFrameIndex` 本身是解码序号（F-01），以及懒加载窗口时 `requestFrameIndex` 是错误序号（F-02）——这两处修好序号即可同时修好预览与覆盖层的对齐。

---

## 5. Frame Preview 与 Inspector 易读性问题（含浏览器截图证据）

以下截图均在当前前端 UI（1440×900 视口、浅色主题）下通过真实点击标签/下拉/滚轮操作后截取。

### U-01（高）Motion vectors 默认视图叠成一整块实心青色涂抹，不可读

![H.264 Motion vectors 默认视图](assets/analysis-2026-12-31/h264-motion-vectors-blob.png)

- **现象**：1080p 视频在 `Fit` 缩放（约 0.46×）下打开 `Motion vectors` 标签，画面绝大部分区域被大片相连的青色三角/条状图形覆盖（兔子轮廓完全看不清），只能看到零星原始画面碎片，无法分辨单个宏块的运动方向和起点。
- **代码与参数原因**（`public/block-renderer.js` 与 `public/app.js`）：
  - 进入 `simple-motion` 模式时 `state.showMotionVectors = true`，并且图层 `layer` 仍是 `"motion"`（同时画带颜色的块矩形和矢量箭头）。
  - `motionVectorOpacity` 默认 **0.85**（很浓），`motionVectorScale` 默认 `1`，`motionVectorMinimumMagnitude` 默认 `0`，`motionVectorComponent` 默认 `"all"`（B 帧双向预测的 L0 和 L1 两个 MV 同时画）。
  - 顶点着色器（`block-renderer.js:77-85`）里：
    - `thickness = 1.25 * u_css_pixel`；
    - `arrow_length = clamp(magnitude * 0.30, 4.0 * u_css_pixel, 10.0 * u_css_pixel)`——**即使位移只有 0.25–0.5 px，也强制画至少 4 CSS px 长的箭头**；
    - 箭头头宽度 `arrow_width = arrow_length * 0.58` 也跟着最小长度放大。
    结果是大量微小位移箭头都画成了约 4–10 px 长、2–6 px 宽的小飞镖，在 ~880px 宽的显示区域内近万个飞镖互相覆盖，alpha 混合迅速饱和成实心青色（`REFERENCE_COLORS[0]` 为青色 `[0.208, 0.831, 0.729]`）。
  - 另外 `motionVectorReferenceColor` 用 `block.refs[index]` 当 `REFERENCE_COLORS` 下标：对 H.264 来说 `refs` 是 `0`（L0）或 `1`（L1），着色按 L0/L1 列表索引，但提示文案（`Motion vector guide`）又是按 DPB 槽位/参考组解释，非 AV1 参考颜色语义容易混淆。
- **改进建议**：
  - 默认开启最小位移过滤（如 `Min magnitude = 1 px`），`Vectors` 默认 `MV 1`（或提供 L0/L1 明显区分的虚线/颜色）；
  - 箭头长度按真实像素位移线性绘制（或只做温和下限，如最小 2 px），箭头头尺寸上限固定（不要因位移小而画出一个大头）；
  - Fit/低缩放倍率下按屏幕密度抽稀绘制（例如只画屏幕间隔 ≥ 8–12 px 的块的代表箭头，其余块仍保留颜色层），或根据显示块边长限制线条粗细。

### U-02（中高）默认模式是叠加视图；Prediction/QP 偏淡、首屏无图例、QP 不能显示数值标签

1. **默认模式**：
   - `public/app.js:160` 初始状态为 `analysisMode: "coding-flow"`。用户打开文件进入 Frame preview 时，默认激活的是 `Partitions` 标签而不是 `Decoded picture (YUV)`，画面直接盖一层分区覆盖与标签（在已安装桌面版的默认截图里还叠加了密集白网格，视觉噪声较大）。
   - 这与 `docs/GUI_QUICK_CHECK.md` 中「服务支持预览时默认显示画面」「帧预览默认关闭 SB 网格」的描述不一致。若默认模式已决定改为 Partitions，应同步更新文档；否则建议恢复默认 `yuv`。

   ![已安装桌面版默认 Partition 覆盖视图](assets/analysis-2026-12-31/h264-partitions-default-installed.png)

2. **Prediction modes 对比度低、颜色相近**：
   - 下图是点击 `Prediction modes` 后的效果。默认块不透明度约 0.28，底色没有压暗（`Dim picture in analysis modes` 默认不勾），Intra 的青色和 Inter 的蓝色在半透明叠加在绿色草地上后都变成相近的浅青绿色，难以一眼区分；左上 `S0 · P · QP 23` slice 徽标悬在画面上，首屏里看不到 Intra/Inter/Skip 的颜色图例。

   ![Prediction modes 覆盖层偏淡且首屏无颜色图例](assets/analysis-2026-12-31/h264-prediction-overlay-low-contrast.png)

3. **QP 覆盖层更难看出数值分布，且不能开数值标签**：
   - QP 标签说明写「colors compare blocks within this picture」，但默认不透明度下 QP 色块几乎融进原图，整体画面看起来跟原视频差别很小（下图）。
   - 在 QP 模式下，`Labels` 下拉框是**禁用状态**（`public/app.js` 中 `Labels` 的可用层白名单只有 `["mode", "coefficients", "motion"]`，不包含 `"qindex"`），导致用户无法像 Prediction/Motion 模式那样把 QP 数字标在块上，只能逐个块点击或悬停去看 QP。QP 恰恰是最需要标数字的视图之一。

   ![QP 模式覆盖层颜色对比过弱](assets/analysis-2026-12-31/h264-qp-overlay-pale.png)

4. **图例位置靠后且 QP 色标形式不清晰**：
   - 滚到下方控件区（下图）可见 QP 图例仅为一行文字加两个孤立小方块：`QP 0 ■(青) QP 51 ■(红) Not available ■(灰)`。
     - 色块在文字后面，读者第一眼不易判断青色块对应「QP 0」还是「QP 51」（如果按色块归属其后文字，顺序就反了）；
     - 只有两个离散端点方块，没有连续渐变条，也没有中值刻度，无法从图例看出 0→51 之间的颜色过渡；
     - `Labels` 下拉在该截图里的视觉禁用态与普通下拉差异很弱，用户容易反复尝试点击。

   ![下方图例与控件位置](assets/analysis-2026-12-31/qp-controls-legend-below-fold.png)

- **改进建议**：
  - 把关键图例（模式三色、QP 渐变 ramp + min/max 数值、slice/tile 边界色）放在模式标签栏右侧或紧贴预览图下方的常驻一行，不要放到 1–2 屏高度之外的统计区；
  - 分析覆盖模式默认提高块不透明度（或默认轻度压暗底图，如 30%），让用户一眼看出分布；
  - 把 `"qindex"` 加入 `Labels` 可用图层列表，QP 模式默认提供 `Auto` 数值标签；
  - QP 图例改为真正的 CSS 渐变条（`linear-gradient`）并标注左右端值与中值，或采用统一的「色块在前、文字在后」图例组件；
  - 单 slice 的 H.264（`sliceList.length === 1`）不必默认开启 `Slices (1)` 和左上角 `S0` 徽标，或仅在多 slice 时默认显示；多 slice 超过 32 个时也应给出「仅显示前 32/共 N 个 slice 标签」提示，避免用户以为只有 32 个 slice。

### U-03（中高）预览区滚轮缩放劫持了页面纵向滚动，底部控件难以到达

- **实测过程**：在 QP 模式下鼠标指针位于预览图中央（x≈700, y≈600）向下滚动滚轮（`deltaY = 650`）：
  - 预期是把 `.viewport-content` 或窗口向下滚动，露出图片下方的 `Overlay`、图例和统计面板；
  - 实际发生的是 `preview-pan` 的滚轮缩放把图像从 `Fit` 缩到了 **`6.1%`**（下拉框直接多出 `6.1%` 选项），图像变成正中央一张约 100×60 px 的小缩略图，而面板内容并没有往下滚多少。

  ![滚轮缩放后预览变成 6.1% 小图、面板留白](assets/analysis-2026-12-31/qp-wheel-zoom-6pct.png)

- **原因与体验问题**：
  - `attachPreviewPan` 在 `.preview-scroll` 上监听 wheel 并 `preventDefault` 直接缩放（而且没有任何 Ctrl 修饰键门控），没有给纵向页面滚动留出自然通道；
  - 预览图在 Fit 下已经占满了 `.preview-scroll` 的可视高度，而图层控制、Overlay settings、图例、`Block statistics · luma` 全排在预览图下方——用户只要把鼠标放在画面上（这是用户最自然的鼠标位置），就永远只能缩放图片、滚不到下面的控件，必须刻意把鼠标移到图像外的窄边或容器边界上滚动；
  - 缩放变小后内层 `.preview-scroll` 仍保持固定的大高度，内层外又有外层滚动，造成大面积空白留白和双层滚动条。

- **改进建议**：
  - 更常见的查看器交互是 **滚轮默认纵向滚动容器，Ctrl+滚轮（或按住某键）才缩放**；或者在图外/工具栏提供缩放控件时，让 `.preview-scroll` 高度受视口约束（固定最大高度）并且下方控制区始终可见（sticky 底栏）；
  - 若保留「滚轮即缩放」，至少应在预览区下方提供常驻可见的折叠图例条/工具条，且缩放时限制最小缩放下限不要小于有意义的阅读尺寸（或在大幅缩小后显示明显的「Fit 复原」悬浮提示）。

### U-04（中高）Inspector 信息层级颠倒：选中 slice 默认展示 SPS/VPS，且右栏排版拥挤

1. **字段组顺序与展开状态**：
   - 实测在 `small_bunny.mp4` 选中左侧 `non idr slice · Shown`（顶部 chip 为 `FRAME 1 · NALU 4`，标题为 `non idr slice`），Field inspector 首屏出现的第一个展开卡片却是 **`SPS (Sequence Parameter Set)`**，下面连续列出 `Basic & Profile`（15 行）、`Dimensions & Cropping`（11 行）等几十个 SPS 字段；PPS 和 `Slice Header` 被推到很下面的位置。
   - HEVC 同样如此：选中 `idr w radl` slice，Inspector 首屏展开的是 `VPS`（29 项 `vps.*` 参数，含大量 `general_profile_...` 标志位）。
   - 用户点一个 slice，最直接想看的 `slice_type`、`slice_qp`、`poc`、`first_mb_in_slice`、参考列表和去块参数反而要滚过一整个 SPS 才能找到。我的实测中必须借助 Inspector 顶部的 `Filter syntax` 输入框输入 `slice_`，才在首屏直接看到 Slice Header 字段。
   - 建议：Inspector 组顺序按「**当前选中单元的自身 Header 优先**」排列并默认展开（选 slice → `Slice Header` 置顶展开；选 SPS → SPS 展开），关联的 SPS/PPS/VPS 放在下方并默认折叠（只保留一行摘要，如现有的 `PPS #0 · CABAC · Init QP 23 · Weighted Pred` 摘要条就很好用，默认折叠展开即可）。
   - 另外语法过滤框过滤 `slice_` 时，仅 PPS 内一个名字含 `slice` 的 `num_slice_groups_minus1` 匹配项也会把 PPS 整组撑开放在 Slice Header 上面，过滤模式下建议按匹配度或直接扁平列出匹配字段（或隐藏展开后的无关字段组头）。

2. **右栏宽度和数值列折行错位**：
   - 右侧 Inspector 宽约 280px：字段名列较长时出现省略号截断（如 `pred_weight_table.chroma_log2_weight...`、`dec_ref_pic_marking.mmco[0].memory_...`），只能悬停看全名；
   - 右侧值区域同时塞「数值 + `(进制/枚举说明)` + `coding` + `bitLength` + `inferred`」多个片段，导致大量折行：例如 `0 (1)` 在一行，`1b` 偏右，`inferred` 掉到下一行（在 AV1/HEVC 多字段行里尤其明显，像 `render_and_frame_size_different` 显示成三行错位文本）。`bitLength` 本来已被单位括号 `(1)` 表达了一次，又单独显示 `1b`，信息重复加剧拥挤。
   - 建议把 `coding` 和 `bitLength` 合并成简洁的右侧小徽标（如 `f(1)·1b` 或精简格式），`inferred` 用小色点/图标 title 提示，或让值区域独占第二行（`dt` 一行、`dd` 一行），避免半行塞四段文字折行。
   - `disable_deblocking_filter_idc = 2` 的注释文案 `2 (disabled across slices)` 语义生硬（H.264 中 `1` 为禁用滤波、`0` 为开启、`2` 的含义应准确对照标准措辞），且这里它本来显示出来就是 S-01 错位把真实值 `0` 误读成了 `2`。

3. **`bitRange` 相关文案与位条带失效**：见 P-02。点击 H.264/HEVC/VP9 语法字段时，Bit range 行显示 `undefined + undefined bits`，`bit-strip` 空白，十六进制没有高亮字节——这直接破坏了「点语法字段 → 看对应原始比特/字节」的核心可读性闭环（AV1 因 schema 是 `startBit/lengthBits` 所以该链路正常）。

### U-05（中）时间线顺序、参考依赖标签与缩略图覆盖

1. **时间线按解码序排卡，预览按显示序出图，左右浏览不符合播放直觉**：
   - 以 `small_bunny.mp4` 为例，时间线前 6 张卡片依次是：`0 · IDR`、`1 · P (PTS 1024)`、`2 · B (PTS 512)`、`3 · B (PTS 256)`、`4 · B (PTS 768)`、`5 · P (PTS 2048)`。从左到右点击卡片时，PTS 是 `0 → 1024 → 512 → 256 → 768 → 2048`（非单调）。
   - 选中第 2 张卡 `1 · P` 时，界面显示 `Frame 1 / 119`、`FRAME 1 · PTS 1024`，预览区显示该 P 帧的画面（显示序中的第 5 张图），标签也写 `Frame 1 · shown picture`。字面上自洽（Frame 编号确实对应解码序 `frameId`），但对不熟悉解码序/显示序区别的用户，「左边第二张是第 2 帧，画面却是播放第 5 帧」容易误读为预览错帧（尤其刚经历过 F-01 裸流 B 帧确实错帧时更难分辨）。
   - 建议：时间线在 B 帧流上提供「显示序 (PTS) / 解码序 (DTS)」切换，或者卡片主标题直接标显示帧序号、副标题标 `DTS#`；至少让 `Frame position` 文案与卡片序号规则明确一致。
2. **参考依赖弧线标签拥挤重叠**：
   - 时间线缩略图下方的参考弧区域，在 F0/F1 附近出现 `F0 ↔ L0` 文字叠在卡片底边与弧线交汇处（字号小、与缩略图边缘紧贴），多帧参考时很难看清弧线起点和终点。建议在窄间距下隐藏文字标签只留线/箭头，悬停或点击再展开文字，或加高参考弧专用行高避免文字压到缩略图。
3. **缩略图只覆盖前 60 帧，后半段无预生成缩略图**：
   - `/api/thumbnails`（`src/gui-server.js:1274-1298`）的 ffmpeg 参数只有 `-vf scale=... -fps_mode passthrough -frames:v <count>`——它输出的是**从第 1 帧开始的前 `count` 个输出帧**（默认 `count=60`），并不是均匀分布在整个时间线上的 60 个采样帧！
   - 前端 `loadTimelineThumbnails` 再把 `item.index`（0..59）映射到 `presentationOrderedFrames(...)[item.index]`——所以前 60 个显示序帧被一一填上了缩略图，**第 60 个显示帧之后的卡片没有任何预生成缩略图**（实测 120 帧的 `small_bunny.mp4` 时间线第 10 张卡仍有图，但第 60 张以后只有文字和大小；后续只能等用户逐个点开某帧、拿到 `state.previews` 缓存后，`frameThumbnailUrl` 才会补图）。
   - 影响：100 帧以上的视频拖到时间线后半段全是纯文字卡片，时间线的视觉缩略导航作用大幅缩水；并且非 B 帧编码走的是 `state.thumbnails.get(previewIndex)`，AV1 多画面场景 `previewIndex` 与 packet `frameId` 不同时还要依赖 `presentationOrderedFrames` 映射是否匹配。
   - 建议：后端 thumbnails 用 `select`/`fps` 按全片总帧数均匀抽样（例如返回 `{ sourceOutputIndex, dataUrl }` 而不是只有局部序号 `index`），前端按返回的真实源帧输出序号映射到对应 `frameId`；对于懒加载窗口，缩略图接口在窗口切片上抽样时也要把切片内 `item.index` 正确映射到该窗口的完整成员帧（并修复 F-02 的 `windowId` 过滤问题）。

### U-06 做得好的预览体验（建议保持并作为基准）

以下能力经过真实码流和浏览器截图验证，表现正确且清晰：

- **AV1 多画面 packet 展示**：左侧结构树把同一帧里的多个 frame OBU 标成 `frame · Hidden H1`、`Hidden H2`、`Hidden H3`、`frame · Shown` 并各自给出准确大小；时间线卡片上有 `· 4p` 角标提示该 packet 含 4 个画面；预览工具栏有 `Picture within this packet` 下拉（选项清楚标出 `Hidden 1 · Header OBU 4` 等）以及提示 `This packet also contains 3 hidden reference pictures.`。
- **隐藏画面预览**：把 Picture 下拉切到 `Hidden 1 · Header OBU 4` 后，提示条显示 `Preview via F8`，解码完成后展示的画面与该隐藏帧经后续 `show_existing_frame` 输出的解码结果一致（见下图）。Inspector 同步切到 `OBU 4` 的参数（`base_q_idx` 变为该隐藏帧自己的 97，而非显示帧的 140），联动正确。

![AV1 多画面结构与提示](assets/analysis-2026-12-31/av1-multi-picture-good.png)

![AV1 隐藏画面通过 show_existing 正确出图](assets/analysis-2026-12-31/av1-hidden-picture-preview-good.png)

- **非窗口容器 B 帧预览与动态块对齐**：有真实 PTS 的 MP4（H.264 `small_bunny`、HEVC `hevc_b.mp4`）选中 B/P 帧时，预览画面（与 FFmpeg 对应显示序帧像素 MAE=0）与 `/api/block-inspect` 返回的动态块（`frameType`、QP）同属一帧。
- **VP9 superframe 与 `show_existing` 预览**：`vp9_2pass.ivf`（8 个 superframe 含隐藏 alt-ref + 可见子帧）抽查预览序号与输出画面全部对应正确；VP9 superframe 的动态块检查取的是可见子帧（`qindex` 109 而非隐藏子帧的 28）。

---

## 6. 单元测试、打包与开发环境发现的问题

1. **全量单测在桌面自带 FFmpeg 下有 3 个固定环境失败**：
   - 在 11:13 冻结快照上运行 `node --test test/*.test.js`：
     - 不带便携 FFmpeg PATH：402 个测试，368 pass、**12 fail**、22 skipped（12 个失败全是子进程 `spawnSync ffmpeg ENOENT`）；
     - 补上桌面便携 FFmpeg PATH 后：**402 个测试，381 pass、4 fail、17 skipped**。
   - 这 4 个失败中有 3 个（`createFileSnapshotInput indexes raw Annex-B...`、`POST /api/analyze-stream creates a disk-backed media session...`、`GUI large-file streaming supports 30-frame lazy windows...`）都在 `test/multi-codec-block-inspector.test.js` 中硬编码调用 `-c:v libx264` 生成测试素材，而**桌面版打包的便携 FFmpeg 编译参数是 `--disable-libx264`**，报错 `Unknown encoder 'libx264'`（退出码对应 3165764104）。
   - 建议：测试素材生成优先探测可用编码器（`libx264` 不在时回退 `libopenh264` 或复用 `test/fixtures` 内置/预生成的 CC0 H.264 码流），让安装包自带的 runtime 就能直接跑通测试；`multi-codec-block-inspector.test.js` 中有 7 个本地媒体测试在本机还因 `media/test...` 目录不存在而 `skip`，核心真实媒体路径实际上处于「CI 跑编码器、本地测又跳过」的空档。

2. **`CLI cache GC previews by default and requires explicit apply` 稳定失败（真实代码缺陷）**：
   - 位置：`src/snapshot-cache-gc.js:110`（以及 245 行同类文件检查）：
     `if (now - metadata.mtimeMs < minimumAgeMs) continue;`
   - 测试传入 `--minimum-age-ms 0`，在 `snapshotRoot` 下新建一个合法命名的 `.pending.1.<uuid>.tmp` 目录。`now` 是在扫描前一次性取的 `Date.now()`，而 Windows NTFS 的目录 `mtimeMs` 时间戳粒度约 15.6ms，`stat` 读到的目录 mtime 可能晚于前面取的 `now`（差值可达数毫秒甚至十几毫秒），于是 `now - mtimeMs` 为负数，满足 `< 0`，把这个刚创建的候选目录排除了，导致 `plan.summary.candidateCount` 为 0（断言期望 1）。单独用 `--test-name-pattern="cache GC previews"` 运行也 100% 复现。
   - 建议：`now` 在扫描开始时取（且用 `Date.now()` 与文件 mtime 同一时钟源问题，至少改为 `now + 容差` 或把年龄判断写成 `metadata.mtimeMs <= now - minimumAgeMs + 1` / 对 `minimumAgeMs <= 0` 直接跳过年龄过滤）；当 `minimumAgeMs === 0` 时语义上就不应做年龄排除。

3. **裸命令行 `npm run gui` / `gui:check` 的 FFmpeg 依赖与桌面壳不一致**：
   - 在普通终端（PATH 中 `/d/ffmpeg-7.1.1-essentials_build/bin` 已失效不存在）里直接执行 `npm run --silent gui:check`，结果是 `status: "degraded"`：`ffprobe`/`ffmpeg` `ENOENT`，`containerAnalysis: false`、`framePreview: false`、`headerTrace: false`。
   - 双击桌面安装版（Tauri 壳会把 runtime ffmpeg 注入子进程 `PATH`）则预检为 `status: "ready"`，`containerAnalysis/framePreview/deepBlockInspection` 全部为 true。
   - 另外测试末尾内置浏览器渲染进程在静态页面上出现持续 `BROWSER_UNAVAILABLE`（renderer 5 秒无响应），之后未能再恢复控制。P-02 中语法字段点击后的 UI 高亮失效因此是依据 API 返回节点结构 + 前端代码精确语义确认的，未再补该步浏览器点击截图（其余 UI 结论均有实测截图）。

---

## 7. 建议修复优先级路线图

### 第一优先级（先保证「看到的是对的信息、对的画面」）

1. **统一 `bitRange` 数据契约并修复 `byteClasses` NaN 回退（P-02）**：
   - 改动小、收益极大：一处 builder 字段名对齐 + 前端非有限数判断回退，立即恢复 H.264/HEVC/VP9 的字节高亮、位条带和 Bit range 文案；同时修 `snapshot-query-index`。
2. **修复裸流 B 帧预览序号（F-01）与懒加载非初始窗口序号（F-02）**：
   - HEVC 裸流去掉伪造 `pts = frameId`；H.264/HEVC 在缺真实 PTS 时用经校验的 POC（先修 P-03 的 POC 推导）排序得到显示序索引。
   - 窗口成员关系不要只用一个 `windowId` 标量表示：前端计算窗口切片内预览序号时使用该窗口切片完整的成员列表（含已重叠加载的 pre-roll 帧），缩略图映射同理。
3. **修复 H.264 MB debug 行解析（F-04/F-05）**：
   - 修正行首 5 字符坐标偏移与 5 字符步长；确认 FFmpeg 8 行里无 partition 字符后，不要在 debug 不可用时把 partition/skip 伪装成精确值。
   - 对 Skip 与 intra 块形：在 `ova_ff_block_inspector` 中若无法从当前 FFmpeg 调试导出拿准确 MB 类型/partition，优先把 `h264InspectorPath`（如 OpenH264 块检查器）补齐到桌面 runtime，或用其他可验证数据源（`AV_FRAME_DATA_VIDEO_ENC_PARAMS` / 解码器侧结构导出）保证 skip 与 `I_4x4` 可信；不可靠的维度宁可标 `unknown` 也不要全标 `I_16x16` 或全标 `inter`。
4. **POC / DPB 推导修正（P-03）**：对照 ITU H.264 §8.2.1.1–8.2.1.3 和 `ff_h264_init_poc` 修正 POC type 1 `absFrameNum==0` 偏移、非参考递减保护、POC type 2 `-1`、MMCO 5 状态重置与当前帧移位、IDR 底场 POC 及场高/mbRows。用已验证的合成流 + 本报告列出的 6 个真实 POC type 1 文件建 Golden 测试（直接断言 `picOrderCnt` 数值序列）。

### 第二优先级（消除解析静默错值与大文件崩溃）

5. **AV1 解析汇总问题打包修复（P-04、P-05、P-07、P-09 的 AV1 项）**：
   - Superres 保存并使用 `coded_denom` 计算编码宽与 SB 列数，明确 `frameWidth`/`upscaledWidth` 语义并与覆盖层坐标一致；
   - `analyzeIvf` 把帧级 `headerSummary` 选为显示画面（`showFrame || showExistingFrame`）并补 `keyframe` 布尔值；VP9 非关键 IVF 帧补 `keyframe: false`；
   - `analyzeRawObu` 让 `referenceSlots` 正常随帧/OBU 更新（去掉 `frameId !== null` 限制，用独立的参考跟踪帧序或 OBU 序），消除 `.obu` 误报和 0 帧。
6. **TS/FLV/AVI 容器映射修复（P-06）**：回填 probe 的真实 `pts/dts/duration`；不能给出原文件字节偏移时明确区分 `esByteRange` 并禁止前端直接索引原文件 `state.bytes`（或实现 sample 到容器 packet 的映射）。同时修 HEVC 多 `stsd` SPS 更新与 alpha 层 slice 分组（P-08）、VP9 loop filter delta 持久化（P-09）。
7. **AV1 块检查内存与传输改造（P-10）+ 字段可读化（P-12）**：
   - 报告不再默认内嵌全量 `blockOverlay`（改为分页/按帧拉取），避免 Worker OOM 和几百 MB 的 JSON；
   - `filter` 拆包成 `loopFilter`/`cdefLevel`/`cdefStrength` 等明确字段，`INTRA_*`/`INTER_*`/`TX_SIZE_*` 映射为规范名称。

### 第三优先级（体验与可读性提升）

8. **Motion vectors 默认绘制与自适应抽稀（U-01）**：先改默认值（最小幅度过滤、L0/MV1 优先、不透明度 ~0.5、箭头头大小固定）并在大图 Fit 下做屏幕间距抽稀，投入小、效果立竿见影。
9. **默认视图与图例常驻（U-02）+ 滚轮交互（U-03）**：
   - 默认显示干净 YUV 或提供明显的一键切换；
   - Prediction/QP 提高默认可见度，把颜色图例和连续 QP 渐变条放在首屏工具栏/预览底边，QP 开启 `Labels`；
   - 滚轮改为「默认滚页面、Ctrl+滚轮缩放」或限制内层高度并做 sticky 底部控制/图例栏，修复底部控件难以滚动到的问题。
10. **Inspector 层级与排版（U-04）+ 时间线/缩略图（U-05）**：
    - 选中 slice 时 `Slice Header` 置顶默认展开，SPS/PPS/VPS 折叠在后；
    - 精简右侧位宽/编码标注排版，减少三行错位折行；
    - 缩略图改为按全片均匀抽样并返回源帧索引；时间线提供显示序/解码序切换或清晰双序号标注，参考弧标签避免与缩略图重叠。
11. **测试基建与缓存 GC（第 6 节）**：测试样本编码器自动回退（不硬编码 `libx264`），修复 `snapshot-cache-gc` 在 `minimumAgeMs=0` 下的时钟精度误排除，为上述真实复现案例补充无媒体依赖的 fixture 回归测试（避免 7 个 H.264 媒体测试长期因 `media/` 目录缺失而跳过）。

---

## 附录 A：关键复现文件与证据速查

| 问题 | 复现输入文件（本机绝对路径） | 关键复现指标 |
| --- | --- | --- |
| H.264 `pred_weight_table` 错位（桌面版） | `D:\ffmpeg-libav-tutorial\small_bunny_1080p_60fps.mp4` | 桌面版前 41 slice 中 11/11 P slice 字段错，`cabac_init_idc=14`（trace 为 0） |
| 同上（误报语法错误） | `D:\h264bitstream\samples\x264_test.264` | `H264_SLICE_HEADER_PARSE_ERROR`、`complete=false`；obu 4 `sliceQp` 22 vs 10 |
| POC type 1 IDR 多偏移 | `D:\openh264\res\BAMQ1_JVC_C.264` | app `picOrderCnt` `[1,1,2,3...]`（期望 `[0,2,4...]`） |
| POC type 1 前两帧重复 | `D:\openh264\res\LS_SVA_D.264` | app `picOrderCnt` `[2,2,4,6...]`（期望 `[0,2,4...]`） |
| MMCO 5 后 POC 错乱 | `D:\openh264\res\MR2_TANDBERG_E.264` | F26 POC 52（应 0），F27–299 POC 514,516…（应 ~2 起） |
| AV1 Superres 宽度/tile | `...\Temp\ova-audit\other\gen\svt_superres.ivf`、`svt_superres16.ivf` | 编码宽应 427 / 320，app 报 640；`tileWidthsSb` [10]（应和为 7 / 5） |
| AV1 IVF 多画面 summary 错配 | `...\media\av1_svt.ivf` 及 3 个 film-grain IVF（见下） | `frames[1].headerSummary.showFrame=0`（隐藏帧），显示与 `blockOverlay` 为 obu 7（`showFrame=1`） |
| AV1 `.obu` 误报与 0 帧 | `...\Temp\ova-audit\other\gen\aom_lag16.obu` | app `frames=[]`、3 个 `SHOW_EXISTING_REFERENCE_MISSING` error；ffmpeg 正常解 60 帧 |
| HEVC 多 stsd SPS 变更 | `D:\FFmpeg\fate-suite\hevc\extradata-reload-multi-stsd.mov` | 帧 2、3 app 128×128，ffprobe 与 trace 为 128×256，app 0 诊断 |
| HEVC alpha 层混并 | `D:\FFmpeg\fate-suite\hevc\alpha.mp4` | 帧 0 `slices` 含 layer 0（QP20, PPS0）与 layer 1（QP33, PPS1）两个地址同为 0 的独立 slice |
| VP9 loop filter delta | `...\Temp\ova-audit\other\gen\vp9_lag10.ivf` | 帧 0 `loopFilterRefDeltas=[1,null,-1,-1]`（应 `[1,0,-1,-1]`），后续 inter 帧为 `null` |
| TS 丢时间戳/错字节区间 | `D:\ffmpeg-libav-tutorial\remuxed_small_bunny_1080p_60fps.ts` | 120 帧 `pts/dts=null`；`sampleRange` 偏移读原 TS 拿到 `0x47` 同步字节 |
| 裸流 B 帧预览错帧（HEVC） | `...\Temp\ova-audit\media\hevc_b.h265` | F1（P, POC=16）预览请求 `n=1`，预览图与输出 `n=1` MAE=0.0000、与正确帧 MAE=26.278 |
| 裸流/隔行预览错帧（H.264） | `D:\vaapi-fits (2)\assets\assets\avc\QVGA_i_tff.h264` | F1（P 帧）预览显示输出第 1 帧（ffprobe 类型为 B），与输出 n=1 像素 MAE=0.0000 |
| 懒加载非初始窗口预览错帧 | `D:\ffmpeg-libav-tutorial\small_bunny_1080p_60fps.mp4`（`/api/analyze-stream?windowFrames=30` 后请求 `/api/session-window?start=31&count=30`） | 窗口切片 65 帧，只有 35 帧有新 `windowId`；F31 算出 `requestFrameIndex=1`，预览 MAE=81.73 |
| H.264 I 帧块形/Skip 失真 | `D:\ffmpeg-libav-tutorial\small_bunny_1080p_60fps.mp4` | F0 真值 7763 个 I_4x4 全变 I_16x16；F4 真值 2072 Skip 全部变 inter |
| AV1 MP4 OOM / 大 JSON | `D:\测试视频\Administrator\Videos\AV1\Big_Buck_Bunny_640x360_30fps_av1.mp4` | 300 帧返回约 469.7 MB JSON（539,701 块）；另测 2 次 HTTP 500 `ERR_WORKER_OUT_OF_MEMORY` |
| Film-grain 真实 AV1 IVF（用于多画面/headerSummary 验证） | `D:\测试视频\Administrator\WorkBuddy\2026-08-31-13-42-30\av1_film_grain\`（`av1-film_grain.ivf` 等 3 个） | 10 个 IVF record 内含多画面 OBU，`frames[].headerSummary` 取隐藏帧 |

## 附录 B：测试临时产物位置

全部位于 `C:\Users\Administrator\AppData\Local\Temp\ova-audit\`（不在仓库内，可随时清理）：

- `h264\SUMMARY.md`、`h264\reports\`、`h264\ref\`：H.264 71 文件差分报告、脚本、FFmpeg trace 与下载提取的 H.264 规范参考文本。
- `other\REPORT.md`、`other\*.json`、`other\gen\`：HEVC/VP9/AV1 解析差分子报告、各用例 app JSON / ffprobe JSON / trace 文本，以及生成的 superres、POC/VP9/AV1 边界测试码流（`.ivf`、`.obu`、`.264`、`.h265` 等）。
- `repo-snap\`：11:13 冻结的仓库 `src`/`public`/`bin`/`test` 拷贝（`pred_weight_table` 修正前的代码，用于复现旧行为）；`repo-tests-ffmpeg.log` 为带 FFmpeg PATH 的单测日志。
- 预览与懒加载验证脚本：`verify_wrong_preview_4190.mjs`、`check_lazy_window.mjs`、`check_preview_map_4190.mjs`。
