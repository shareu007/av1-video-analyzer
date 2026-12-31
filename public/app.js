import {
  BlockOverlayRenderer,
  BlockSpatialIndex,
  motionVectorReferenceColor,
  motionVectorToPixels,
  blockLayerLegend,
  intraPredictionName,
  coefficientDensity,
} from "./block-renderer.js";
import { filterBlockRecords, summarizeBlockStatistics } from "./block-statistics.js";
import { buildNativeTraceFieldMap, compareTraceEntry } from "./trace-compare.js";
import { nextNavigationIndex } from "./keyboard-navigation.js";
import { csvRow, timelineCsvRows } from "./csv.js";
import {
  DEFAULT_FRAME_TABLE_FILTERS,
  buildFrameTableRows,
  filterFrameTableRows,
  frameTableCsvRows,
  pageFrameTableRows,
  sortFrameTableRows,
} from "./frame-table.js";
import { DEMO_SAMPLE_NAME, demoSampleBytes } from "./demo-sample.js";
import { computeTileGridLayout, displayedFrameSummary, resolveTileSummary, sourcePointFromClient } from "./preview-model.js";
import { analysisModes } from "./analysis-modes.js";
import { attachPreviewPan } from "./preview-pan.js";
import { frameReferenceTargets } from "./frame-references.js";
import { blockAnnotationContent, layoutBlockAnnotations, paintBlockAnnotationElements, predictionReferenceLabel } from "./block-annotations.js";
import { buildPictureStateIndex, blockPredictionSources, timelineReferenceArcs, pictureLabel, currentPictureDescription, samePacketReference, referenceBlockUsage, REFERENCE_NAMES, codecReferenceBindings, referenceUsageTone, referenceTimelineTargets, presentationOrderedFrames } from "./reference-state.js";
import { buildH264InspectorModel, computeH264SliceGridLayout, detectH264RateControl } from "./codecs/h264-view.js";
import { buildHevcInspectorModel, computeHevcGridLayout, detectHevcRateControl } from "./codecs/hevc-view.js";
import { buildVp9InspectorModel, computeVp9TileGridLayout, detectVp9RateControl } from "./codecs/vp9-view.js";

function reportCodec(report = state.report) {
  const raw = String(report?.source?.codec ?? report?.container?.codec ?? "av1").trim().toLowerCase();
  if (raw === "h264" || raw === "avc" || raw === "avc1" || raw === "avc3" || raw === "v_mpeg4/iso/avc") return "h264";
  if (raw === "hevc" || raw === "h265" || raw === "hvc1" || raw === "hev1" || raw === "v_mpegh/iso/hevc") return "hevc";
  if (raw === "vp9" || raw === "vp90" || raw === "vp09" || raw === "v_vp9") return "vp9";
  return "av1";
}

function codecDisplayName(codec) {
  return { av1: "AV1", h264: "H.264", hevc: "H.265", vp9: "VP9" }[codec] ?? "AV1";
}

function codecUnitLabel(codec) {
  return { av1: "OBU", h264: "NALU", hevc: "NALU", vp9: "Frame" }[codec] ?? "OBU";
}

function isIntraFrameType(name) {
  return ["KEY", "KEY_FRAME", "INTRA_ONLY", "INTRA_ONLY_FRAME", "IDR", "I", "CRA", "BLA", "IRAP"].includes(name);
}

const elements = {
  openButton: document.querySelector("#open-button"),
  emptyOpenButton: document.querySelector("#empty-open-button"),
  demoButton: document.querySelector("#demo-button"),
  fileInput: document.querySelector("#file-input"),
  fileSummary: document.querySelector("#file-summary"),
  serviceStatus: document.querySelector("#service-status"),
  themeButton: document.querySelector("#theme-button"),
  exportButton: document.querySelector("#export-button"),
  csvButton: document.querySelector("#csv-button"),
  pngButton: document.querySelector("#png-button"),
  overlayButton: document.querySelector("#overlay-button"),
  overlayInput: document.querySelector("#overlay-input"),
  compareButton: document.querySelector("#compare-button"),
  cacheGcButton: document.querySelector("#cache-gc-button"),
  cacheGcDialog: document.querySelector("#cache-gc-dialog"),
  cacheGcAgeInput: document.querySelector("#cache-gc-age-input"),
  cacheGcResults: document.querySelector("#cache-gc-results"),
  cacheGcPreview: document.querySelector("#cache-gc-preview"),
  cacheGcApply: document.querySelector("#cache-gc-apply"),
  snapshotButton: document.querySelector("#snapshot-button"),
  snapshotDialog: document.querySelector("#snapshot-dialog"),
  snapshotForm: document.querySelector("#snapshot-form"),
  snapshotIdInput: document.querySelector("#snapshot-id-input"),
  derivedSyntaxIdInput: document.querySelector("#derived-syntax-id-input"),
  syntaxOverlayIdInput: document.querySelector("#syntax-overlay-id-input"),
  snapshotSourceInput: document.querySelector("#snapshot-source-input"),
  compareInput: document.querySelector("#compare-input"),
  structureCount: document.querySelector("#structure-count"),
  structureFilter: document.querySelector("#structure-filter"),
  structureTree: document.querySelector("#structure-tree"),
  structureAllFrames: document.querySelector("#structure-all-frames"),
  structureScopeLabel: document.querySelector("#structure-scope-label"),
  previousFrame: document.querySelector("#previous-frame"),
  nextFrame: document.querySelector("#next-frame"),
  framePosition: document.querySelector("#frame-position"),
  frameJumpForm: document.querySelector("#frame-jump-form"),
  frameJumpInput: document.querySelector("#frame-jump-input"),
  diagnosticsPanel: document.querySelector("#diagnostics-panel"),
  diagnosticToggle: document.querySelector("#diagnostic-toggle"),
  diagnosticToggleLabel: document.querySelector("#diagnostic-toggle-label"),
  workspace: document.querySelector("#workspace"),
  timeline: document.querySelector("#timeline"),
  viewportContent: document.querySelector("#viewport-content"),
  selectionChip: document.querySelector("#selection-chip"),
  inspector: document.querySelector("#inspector"),
  diagnosticsList: document.querySelector("#diagnostic-list"),
  diagnosticsStats: document.querySelector("#diagnostic-stats"),
  busyOverlay: document.querySelector("#busy-overlay"),
  busyFilename: document.querySelector("#busy-filename"),
  cancelAnalysisButton: document.querySelector("#cancel-analysis-button"),
  toast: document.querySelector("#toast"),
  hexTab: document.querySelector("#hex-tab"),
  overviewTab: document.querySelector("#overview-tab"),
  frameTableTab: document.querySelector("#frame-table-tab"),
  frameTab: document.querySelector("#frame-tab"),
  traceTab: document.querySelector("#trace-tab"),
  compareTab: document.querySelector("#compare-tab"),
};

const state = {
  file: null,
  bytes: null,
  mediaSessionId: null,
  report: null,
  snapshotId: null,
  snapshotManifest: null,
  snapshotPage: null,
  snapshotQuery: null,
  snapshotOnly: false,
  snapshotSourceFile: null,
  snapshotSelection: null,
  derivedInspection: null,
  derivedSyntaxPage: null,
  derivedSelection: new Set(),
  derivedSelectionInitialized: false,
  pendingDerivedSelection: null,
  syntaxOverlay: null,
  syntaxOverlayPage: null,
  selection: null,
  selectedFrameId: null,
  view: "hex",
  filter: "",
  showAllFrames: false,
  inspectorSections: new Map(),
  inspectorFilter: "",
  showSuperblockGrid: false,
  showTileGrid: true,
  showTileGridInYuv: false,
  previews: new Map(),
  dynamicBlocks: new Map(),
  thumbnails: new Map(),
  frameStats: new Map(),
  sessionBytesCache: new Map(),
  loadingWindows: new Set(),
  mediaWindows: new Map(),
  blockStatisticsCache: new WeakMap(),
  referenceStateCache: new WeakMap(),
  referenceStateOpen: false,
  overlay: null,
  blockOverlaySnapshotId: null,
  blockOverlayStore: null,
  storedBlockFrames: new Map(),
  headerTrace: null,
  comparison: null,
  comparisonMetrics: new Map(),
  comparisonPreviews: new Map(),
  controllers: new Map(),
  overlayLayer: "partition",
  analysisMode: "yuv",
  previewView: {},
  showBlockBorders: true,
  blockLabels: "auto",
  dimAnalysisPicture: true,
  previewZoom: "fit",
  blockResizeObserver: null,
  blockAnimationFrame: null,
  blockVisibilityFilter: "all",
  showMotionVectors: false,
  motionVectorComponent: "primary",
  motionVectorScale: 1,
  motionVectorMinimumMagnitude: 1,
  motionVectorOpacity: 0.55,
  frameChartMetric: "size",
  frameTableFilters: { ...DEFAULT_FRAME_TABLE_FILTERS },
  frameTableSort: { key: "frameId", direction: "ascending" },
  frameTablePage: 0,
  overlayOpacity: 0.55,
  selectedBlock: null,
  blockRenderer: null,
  cacheGcPlan: null,
  busyOperationKey: null,
  busyPreviousFocus: null,
  health: null,
};

function replaceController(key) {
  state.controllers.get(key)?.abort();
  const controller = new AbortController();
  state.controllers.set(key, controller);
  return controller;
}

function abortOperations(...keys) {
  const targets = keys.length ? keys : [...state.controllers.keys()];
  for (const key of targets) {
    state.controllers.get(key)?.abort();
    state.controllers.delete(key);
    const pendingCache = key === "preview" ? state.previews : key === "luma" ? state.frameStats : null;
    if (pendingCache) {
      for (const [id, record] of pendingCache) {
        if (record.status === "loading") pendingCache.delete(id);
      }
    }
  }
}

function releaseBlockRenderer() {
  state.blockAnnotationCleanup?.();
  state.blockAnnotationCleanup = null;
  state.previewPanCleanup?.();
  state.previewPanCleanup = null;
  state.blockResizeObserver?.disconnect();
  state.blockResizeObserver = null;
  if (state.blockAnimationFrame !== null) cancelAnimationFrame(state.blockAnimationFrame);
  state.blockAnimationFrame = null;
  state.blockRenderer?.destroy();
  state.blockRenderer = null;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function formatSyntaxValue(value) {
  return value !== null && typeof value === "object" ? JSON.stringify(value) : String(value);
}

function formatBytes(value) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KiB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
  return `${(value / 1024 ** 3).toFixed(1)} GiB`;
}

function formatDuration(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (value < 0.001) return `${(value * 1_000_000).toFixed(1)} µs`;
  if (value < 1) return `${(value * 1_000).toFixed(2)} ms`;
  if (value < 60) return `${value.toFixed(3)} s`;
  const minutes = Math.floor(value / 60);
  return `${minutes}m ${(value - minutes * 60).toFixed(1)}s`;
}

function formatBitrate(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (value < 1_000) return `${value.toFixed(0)} bit/s`;
  if (value < 1_000_000) return `${(value / 1_000).toFixed(1)} kbit/s`;
  if (value < 1_000_000_000) return `${(value / 1_000_000).toFixed(2)} Mbit/s`;
  return `${(value / 1_000_000_000).toFixed(2)} Gbit/s`;
}

function formatMotionPixels(value) {
  if (!Number.isFinite(value)) return "—";
  return `${Math.abs(value) >= 10 ? value.toFixed(1) : value.toFixed(3).replace(/\.?0+$/, "")} px`;
}

function motionVectorColorCss(referenceSlot, vectorIndex = 0) {
  return `rgb(${motionVectorReferenceColor(referenceSlot, vectorIndex)
    .map((component) => Math.round(component * 255)).join(" ")})`;
}

function frameStatisticsPoint(frameId) {
  return state.report?.frameStatistics?.points?.find((point) => point.frameId === frameId) ?? null;
}

function sampleChartPoints(points, metric, maximum = 512) {
  if (points.length <= maximum) return points;
  const bucketCount = Math.max(1, Math.floor(maximum / 4));
  const value = (point) => metric === "bitrate"
    ? point.bitrateBitsPerSecond ?? 0
    : metric === "duration" ? point.durationSeconds ?? 0 : point.sizeBytes;
  const selected = [];
  for (let bucket = 0; bucket < bucketCount; bucket += 1) {
    const start = Math.floor(bucket * points.length / bucketCount);
    const end = Math.floor((bucket + 1) * points.length / bucketCount);
    const items = points.slice(start, end);
    if (items.length === 0) continue;
    let minimum = items[0];
    let maximumPoint = items[0];
    for (const point of items) {
      if (value(point) < value(minimum)) minimum = point;
      if (value(point) > value(maximumPoint)) maximumPoint = point;
    }
    selected.push(items[0], minimum, maximumPoint, items.at(-1));
  }
  return [...new Map(selected.map((point) => [point.frameId, point])).values()]
    .sort((left, right) => left.frameId - right.frameId);
}

function formatRange(range) {
  if (!range) return "—";
  return `0x${range.start.toString(16).padStart(8, "0")} · ${range.length} B`;
}

// CSP uses `style-src 'self'`, which blocks HTML `style="..."` attributes in
// innerHTML templates. Apply dynamic layout/chart custom properties via CSSOM.
function applyDataStyles(root) {
  if (!root?.querySelectorAll) return;
  for (const el of root.querySelectorAll("[data-css-bar-px]")) {
    el.style?.setProperty?.("--bar-px", el.dataset.cssBarPx);
  }
  for (const el of root.querySelectorAll("[data-css-height]")) {
    el.style?.setProperty?.("--height", el.dataset.cssHeight);
  }
  for (const el of root.querySelectorAll("[data-css-bar]")) {
    el.style?.setProperty?.("--bar", el.dataset.cssBar);
  }
  for (const el of root.querySelectorAll("[data-css-wipe]")) {
    el.style?.setProperty?.("--wipe", el.dataset.cssWipe);
  }
  for (const el of root.querySelectorAll("[data-css-mv-color]")) {
    el.style?.setProperty?.("--mv-color", el.dataset.cssMvColor);
  }
  for (const el of root.querySelectorAll("[data-css-color]")) {
    el.style?.setProperty?.("--legend-color", el.dataset.cssColor);
  }
  for (const el of root.querySelectorAll("[data-css-thumb]")) {
    el.style?.setProperty?.("--thumb", `url("${el.dataset.cssThumb}")`);
  }
  for (const el of root.querySelectorAll("[data-css-width]")) {
    if (el.style) el.style.width = el.dataset.cssWidth;
  }
  for (const el of root.querySelectorAll("[data-css-margin-left]")) {
    if (el.style) el.style.marginLeft = el.dataset.cssMarginLeft;
  }
  for (const el of root.querySelectorAll("[data-css-left]")) {
    if (el.style) el.style.left = el.dataset.cssLeft;
  }
  for (const el of root.querySelectorAll("[data-css-top]")) {
    if (el.style) el.style.top = el.dataset.cssTop;
  }
}

function setBusy(active, filename = "", operationKey = null) {
  elements.busyFilename.textContent = filename;
  elements.busyOverlay.hidden = !active;
  elements.workspace.setAttribute("aria-busy", String(active));
  if (active) {
    state.busyOperationKey = operationKey;
    state.busyPreviousFocus = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    elements.cancelAnalysisButton.disabled = false;
    elements.cancelAnalysisButton.textContent = "Cancel analysis";
    queueMicrotask(() => elements.cancelAnalysisButton.focus());
  } else {
    state.busyOperationKey = null;
    const previousFocus = state.busyPreviousFocus;
    state.busyPreviousFocus = null;
    if (previousFocus?.isConnected) queueMicrotask(() => previousFocus.focus());
  }
}

function cancelBusyAnalysis() {
  const controller = state.controllers.get(state.busyOperationKey);
  if (!controller || controller.signal.aborted) return;
  elements.cancelAnalysisButton.disabled = true;
  elements.cancelAnalysisButton.textContent = "Cancelling…";
  controller.abort("user-cancelled");
}

function bindRovingNavigation(container, selector, orientation) {
  for (const item of container.querySelectorAll(selector)) {
    if (item.dataset.rovingBound === "true") continue;
    item.dataset.rovingBound = "true";
    item.addEventListener("keydown", (event) => {
      const items = [...container.querySelectorAll(selector)].filter(({ disabled }) => !disabled);
      const currentIndex = items.indexOf(event.currentTarget);
      const nextIndex = nextNavigationIndex({
        key: event.key,
        currentIndex,
        itemCount: items.length,
        orientation,
      });
      if (nextIndex === null) return;
      event.preventDefault();
      items[nextIndex].focus();
      items[nextIndex].click();
    });
  }
}

function humanType(type) {
  return type.name.replaceAll("_", " ");
}

function formatBufferRemovalTimes(summary) {
  if (!summary.bufferRemovalTimePresent) return "not present";
  const times = Array.from(summary.bufferRemovalTimes ?? [], (value, index) =>
    value === undefined ? null : `OP${index}=${value}`,
  ).filter(Boolean);
  return times.join(" · ") || "present, no matching layer";
}

function summarizeGlobalMotion(summary) {
  const active = (summary.globalMotionTypes ?? [])
    .map((type, index) => type && type !== "IDENTITY" ? `${REFERENCE_NAMES[index] ?? `REF${index}`}:${type}` : null)
    .filter(Boolean);
  return active.join(" · ") || "all identity";
}

function summarizeSegmentation(summary) {
  if (!summary.segmentationEnabled) return "disabled";
  const active = (summary.segmentation ?? []).flat().filter(({ enabled } = {}) => enabled);
  const altQ = (summary.segmentation ?? [])
    .map((features) => features?.[0])
    .filter(({ enabled } = {}) => enabled)
    .map(({ value }) => value);
  return `${active.length} active feature${active.length === 1 ? "" : "s"}${altQ.length ? ` · ALT_Q ${Math.min(...altQ)}…${Math.max(...altQ)}` : ""}`;
}

function summarizeFilmGrain(summary) {
  const grain = summary.filmGrain;
  if (!grain?.applyGrain) return "not applied";
  const points = `${grain.yPoints?.length ?? 0}/${grain.cbPoints?.length ?? 0}/${grain.crPoints?.length ?? 0}`;
  const source = grain.updateGrain === false ? `ref slot ${grain.referenceIndex}` : "updated";
  return `seed ${grain.grainSeed} · Y/Cb/Cr ${points} · ${source}`;
}

const INSPECTION_FEATURE_FLAGS = Object.freeze({
  partition: 1,
  mode: 2,
  "motion-vector": 4,
  transform: 8,
  coefficient: 16,
  qindex: 32,
  filter: 64,
});

const INSPECTION_FEATURE_LABELS = Object.freeze({
  partition: "Partition",
  mode: "Prediction mode",
  "motion-vector": "Motion vectors",
  transform: "Transform",
  coefficient: "Coefficient counts",
  qindex: "Q index",
  filter: "Loop filter",
});

function overlaySupportsFeature(feature) {
  const provenance = state.overlay?.provenance;
  if (provenance && Number.isInteger(provenance.featureFlags)) {
    return (provenance.featureFlags & INSPECTION_FEATURE_FLAGS[feature]) !== 0;
  }
  const activeDynamic = state.selectedFrameId !== null ? selectedPictureOverlay(state.selectedFrameId) : null;
  if (Array.isArray(activeDynamic?.features)) {
    return activeDynamic.features.includes(feature);
  }
  return true;
}

function unavailableInspectionValue(feature, value) {
  return overlaySupportsFeature(feature) ? value : null;
}

function inspectionCapabilitySummary() {
  const provenance = state.overlay?.provenance;
  if (!provenance || !Number.isInteger(provenance.featureFlags)) return null;
  const missing = Array.isArray(provenance.missingFeatures)
    ? provenance.missingFeatures
    : Object.keys(INSPECTION_FEATURE_FLAGS)
      .filter((feature) => !overlaySupportsFeature(feature));
  return {
    complete: missing.length === 0,
    missing,
    label: missing.length === 0
      ? "complete inspection feature set"
      : `partial inspection · missing ${missing.map((feature) => (
        INSPECTION_FEATURE_LABELS[feature] ?? feature
      )).join(", ")}`,
  };
}

function showToast(message) {
  elements.toast.textContent = message;
  elements.toast.hidden = false;
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => (elements.toast.hidden = true), 5000);
}

function applyServiceCapabilities() {
  const capabilities = state.health?.capabilities;
  if (!capabilities) return;
  elements.snapshotButton.disabled = !capabilities.snapshotStore;
  elements.cacheGcButton.disabled = !capabilities.snapshotStore;
  if (!capabilities.framePreview) {
    elements.frameTab.disabled = true;
    elements.pngButton.disabled = true;
  }
  if (!capabilities.headerTrace) elements.traceTab.disabled = true;
  if (!capabilities.pixelComparison) {
    elements.compareTab.disabled = true;
    elements.compareButton.disabled = true;
  }
}

async function loadServiceHealth() {
  try {
    const response = await fetch("/api/health", { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const value = await response.json();
    const preflight = value.preflight;
    state.health = {
      status: preflight?.status ?? "ready",
      capabilities: value.capabilities ?? preflight?.capabilities ?? null,
      blockInspection: value.blockInspection ?? { enabled: false },
      streamingIndexUploadLimitBytes: value.streamingIndexUploadLimitBytes ?? null,
    };
    const status = state.health.status;
    const labels = { ready: "Service ready", degraded: "Limited functionality", error: "Service error" };
    elements.serviceStatus.className = `service-status ${status}`;
    elements.serviceStatus.textContent = labels[status] ?? "Service online";
    const unavailable = preflight?.checks
      ?.filter((item) => item.status === "warning" || item.status === "error")
      .map((item) => item.id)
      .join(", ");
    elements.serviceStatus.title = unavailable
      ? `Unavailable: ${unavailable}`
      : `Node ${preflight?.runtime?.node ?? "local"} · Local service ready`;
    applyServiceCapabilities();
  } catch (error) {
    state.health = { status: "error", capabilities: null };
    elements.serviceStatus.className = "service-status error";
    elements.serviceStatus.textContent = "Service error";
    elements.serviceStatus.title = `Health check failed: ${error.message}`;
  }
}

function cacheGcMinimumAge() {
  const value = Number(elements.cacheGcAgeInput.value);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("Minimum transaction age must be a non-negative integer");
  }
  return value;
}

function renderCacheGcPlan(plan, message = null) {
  if (message) {
    elements.cacheGcResults.innerHTML = `<strong>Plan unavailable</strong>${escapeHtml(message)}`;
    elements.cacheGcApply.disabled = true;
    return;
  }
  const references = plan.references;
  const candidates = plan.candidates.slice(0, 50).map((candidate) =>
    `<li>${escapeHtml(candidate.category)} · ${escapeHtml(candidate.relativePath)}</li>`,
  ).join("");
  const overflow = plan.candidates.length > 50
    ? `<li>…More: ${plan.candidates.length - 50} items</li>`
    : "";
  elements.cacheGcResults.innerHTML = `<strong>${plan.summary.candidateCount} rebuildable cache candidates</strong><span class="safe">Content Snapshot deletions: ${plan.summary.contentSnapshotDeletionCount}</span><br>Parent ${references.parents.count} · Derived ${references.derivedSyntax.count} (Overlay references: ${references.derivedSyntax.referencedByOverlayCount})· Overlay ${references.syntaxOverlays.count}<br>Plan ${escapeHtml(plan.planId.slice(0, 16))}${candidates ? `<ul>${candidates}${overflow}</ul>` : "<br>No cleanup needed"}`;
  elements.cacheGcApply.disabled = plan.summary.candidateCount === 0;
}

async function previewCacheGc() {
  const controller = replaceController("cache-gc");
  elements.cacheGcPreview.disabled = true;
  elements.cacheGcApply.disabled = true;
  elements.cacheGcResults.textContent = "Scanning references and rebuildable caches…";
  try {
    const minimumAgeMs = cacheGcMinimumAge();
    const response = await fetch(`/api/cache-gc?minimumAgeMs=${minimumAgeMs}`, {
      signal: controller.signal,
    });
    const value = await response.json().catch(() => ({ error: response.statusText }));
    if (!response.ok) throw apiError(response, value);
    if (state.controllers.get("cache-gc") !== controller) return;
    state.cacheGcPlan = value;
    renderCacheGcPlan(value);
  } catch (error) {
    if (error.name !== "AbortError") {
      state.cacheGcPlan = null;
      renderCacheGcPlan(null, error.message);
    }
  } finally {
    if (state.controllers.get("cache-gc") === controller) {
      state.controllers.delete("cache-gc");
      elements.cacheGcPreview.disabled = false;
    }
  }
}

async function applyCacheGc() {
  const plan = state.cacheGcPlan;
  if (!plan || !window.confirm(
    `Delete ${plan.summary.candidateCount} rebuildable caches/expired transactions? Content Snapshots will not be deleted.`,
  )) return;
  const controller = replaceController("cache-gc");
  elements.cacheGcPreview.disabled = true;
  elements.cacheGcApply.disabled = true;
  try {
    const response = await fetch("/api/cache-gc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        planId: plan.planId,
        minimumAgeMs: cacheGcMinimumAge(),
      }),
      signal: controller.signal,
    });
    const value = await response.json().catch(() => ({ error: response.statusText }));
    if (!response.ok) throw apiError(response, value);
    if (state.controllers.get("cache-gc") !== controller) return;
    state.cacheGcPlan = null;
    elements.cacheGcResults.innerHTML = `<strong>Maintenance complete</strong><span class="safe">Removed ${value.removedCount} items; parent Snapshots, Derived Syntax, and Syntax Overlay content were preserved.</span>`;
    elements.cacheGcApply.disabled = true;
    showToast(`Storage maintenance complete: removed ${value.removedCount} items; content Snapshots preserved`);
  } catch (error) {
    if (error.name !== "AbortError") {
      state.cacheGcPlan = null;
      renderCacheGcPlan(null, error.code === "CACHE_GC_PLAN_STALE"
        ? "Disk state changed; preview again before executing"
        : error.message);
    }
  } finally {
    if (state.controllers.get("cache-gc") === controller) {
      state.controllers.delete("cache-gc");
      elements.cacheGcPreview.disabled = false;
    }
  }
}

function apiError(response, failure) {
  const error = new Error(failure?.error ?? `HTTP ${response.status}`);
  if (typeof failure?.code === "string") error.code = failure.code;
  return error;
}

function analysisErrorMessage(error) {
  if (error.code === "ANALYSIS_CAPACITY_EXHAUSTED") return "Analysis service is busy; try again later";
  if (error.code === "INDEX_CAPACITY_EXHAUSTED") return "A large file is already being indexed; try again later";
  if (error.code === "ANALYSIS_TIMEOUT") return "Analysis exceeded 60 seconds and was safely terminated";
  if (error.code === "ANALYSIS_CANCELLED" || error.code === "INDEX_CANCELLED" || error.name === "AbortError") return null;
  return error.message;
}

async function loadSnapshotPage(collection, offset = 0) {
  if (!state.snapshotId) return;
  const controller = replaceController("snapshot-page");
  const limit = 100;
  state.snapshotPage = { status: "loading", collection, offset, limit };
  if (state.snapshotOnly && state.snapshotManifest?.status === "ready") {
    renderSnapshotWorkspace(state.snapshotManifest.value);
  } else if (state.view === "overview") renderSelection();
  try {
    const response = await fetch(
      `/api/snapshots/${state.snapshotId}/${collection}?offset=${offset}&limit=${limit}`,
      { signal: controller.signal },
    );
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw apiError(response, failure);
    }
    const value = await response.json();
    if (state.controllers.get("snapshot-page") !== controller) return;
    state.snapshotPage = { status: "ready", collection, offset, limit, value };
  } catch (error) {
    if (error.name !== "AbortError") {
      state.snapshotPage = { status: "error", collection, offset, limit, message: error.message };
    }
  } finally {
    if (state.controllers.get("snapshot-page") === controller) {
      state.controllers.delete("snapshot-page");
      if (state.snapshotOnly && state.snapshotManifest?.status === "ready") {
        renderSnapshotWorkspace(state.snapshotManifest.value);
      } else if (state.view === "overview") renderSelection();
    }
  }
}

function rerenderSnapshotSurface() {
  if (state.snapshotOnly && state.snapshotManifest?.status === "ready") {
    renderSnapshotWorkspace(state.snapshotManifest.value);
  } else if (state.view === "overview") {
    renderSelection();
  }
}

function parseSnapshotQueryValue(raw, operator) {
  const value = raw.trim();
  if (operator === "exists") {
    if (value === "true") return true;
    if (value === "false") return false;
    throw new Error("The exists operator value must be true or false");
  }
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null") return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return Number(value);
  return value;
}

function snapshotQueryRequestFromForm(form) {
  const data = new FormData(form);
  const path = String(data.get("path") ?? "").trim();
  const operator = String(data.get("operator") ?? "eq");
  const projectionText = String(data.get("projection") ?? "").trim();
  return {
    collection: String(data.get("collection") ?? "obus"),
    filter: path ? {
      path,
      op: operator,
      value: parseSnapshotQueryValue(String(data.get("value") ?? ""), operator),
    } : null,
    projection: projectionText
      ? projectionText.split(",").map((item) => item.trim()).filter(Boolean)
      : null,
    limit: 50,
  };
}

async function runSnapshotQuery(request, {
  pageToken = null,
  pageIndex = 0,
  tokens = [null],
} = {}) {
  if (!state.snapshotId) return;
  const controller = replaceController("snapshot-query");
  state.snapshotQuery = { status: "loading", request, pageIndex, tokens };
  rerenderSnapshotSurface();
  try {
    const response = await fetch(`/api/snapshots/${state.snapshotId}/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...request, pageToken }),
      signal: controller.signal,
    });
    const value = await response.json().catch(() => ({ error: response.statusText }));
    if (!response.ok) throw apiError(response, value);
    if (state.controllers.get("snapshot-query") !== controller) return;
    const nextTokens = [...tokens];
    if (value.nextPageToken) nextTokens[pageIndex + 1] = value.nextPageToken;
    else nextTokens.length = pageIndex + 1;
    state.snapshotQuery = {
      status: "ready",
      request,
      value,
      pageIndex,
      tokens: nextTokens,
    };
  } catch (error) {
    if (error.name !== "AbortError") {
      state.snapshotQuery = {
        status: "error",
        request,
        message: error.message,
        pageIndex,
        tokens,
      };
    }
  } finally {
    if (state.controllers.get("snapshot-query") === controller) {
      state.controllers.delete("snapshot-query");
      rerenderSnapshotSurface();
    }
  }
}

async function loadDerivedSyntaxPage(offset = 0) {
  if (!state.snapshotId) return;
  const controller = replaceController("derived-syntax-page");
  const limit = 1_000;
  state.derivedSyntaxPage = { status: "loading", offset, limit };
  try {
    const response = await fetch(
      `/api/snapshots/${state.snapshotId}/derived-syntax?offset=${offset}&limit=${limit}`,
      { signal: controller.signal },
    );
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw apiError(response, failure);
    }
    const value = await response.json();
    if (state.controllers.get("derived-syntax-page") !== controller) return;
    state.derivedSyntaxPage = { status: "ready", offset, limit, value };
    const available = new Set(value.records.map(({ derivedSnapshotId }) => derivedSnapshotId));
    for (const id of state.derivedSelection) {
      if (!available.has(id) && value.total <= limit) state.derivedSelection.delete(id);
    }
    if (!state.derivedSelectionInitialized) {
      const selectedObus = new Set();
      for (const record of value.records) {
        if (selectedObus.has(record.obuId)) continue;
        selectedObus.add(record.obuId);
        state.derivedSelection.add(record.derivedSnapshotId);
      }
      state.derivedSelectionInitialized = true;
    }
    if (state.pendingDerivedSelection) {
      const selected = value.records.find(({ derivedSnapshotId }) =>
        derivedSnapshotId === state.pendingDerivedSelection);
      if (selected) {
        for (const record of value.records) {
          if (record.obuId === selected.obuId) {
            state.derivedSelection.delete(record.derivedSnapshotId);
          }
        }
        state.derivedSelection.add(selected.derivedSnapshotId);
      }
      state.pendingDerivedSelection = null;
    }
  } catch (error) {
    if (error.name !== "AbortError") {
      state.derivedSyntaxPage = { status: "error", message: error.message };
    }
  } finally {
    if (state.controllers.get("derived-syntax-page") === controller) {
      state.controllers.delete("derived-syntax-page");
      if (state.snapshotOnly && state.snapshotManifest?.status === "ready") {
        renderSnapshotWorkspace(state.snapshotManifest.value);
      } else if (state.view === "overview") renderSelection();
    }
  }
}

async function loadSnapshotManifest(snapshotId) {
  const controller = replaceController("snapshot-manifest");
  try {
    const response = await fetch(`/api/snapshots/${snapshotId}/manifest`, {
      signal: controller.signal,
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw apiError(response, failure);
    }
    const value = await response.json();
    if (state.controllers.get("snapshot-manifest") !== controller || state.snapshotId !== snapshotId) return;
    state.snapshotManifest = { status: "ready", value };
    if (state.snapshotOnly) renderSnapshotWorkspace(value);
    void loadBlockOverlayStore(snapshotId);
    void loadDerivedSyntaxPage(0);
    const derivedObuId = state.syntaxOverlay?.status === "ready"
      ? state.syntaxOverlay.value.provenance.contributors[0]?.obuId ?? 0
      : state.derivedInspection?.status === "ready"
        ? state.derivedInspection.value.request.obuId
        : 0;
    await loadSnapshotPage("obus", Math.floor(derivedObuId / 100) * 100);
  } catch (error) {
    if (error.name !== "AbortError") {
      state.snapshotManifest = { status: "error", message: error.message };
      if (state.snapshotOnly) {
        elements.viewportContent.innerHTML = `<div class="preview-error">Failed to open Snapshot<br><small>${escapeHtml(error.message)}</small></div>`;
      } else if (state.view === "overview") renderSelection();
    }
  } finally {
    if (state.controllers.get("snapshot-manifest") === controller) {
      state.controllers.delete("snapshot-manifest");
    }
  }
}

async function loadBlockOverlayPage(blockOverlaySnapshotId, offset = 0) {
  const controller = replaceController("block-overlay-page");
  try {
    const response = await fetch(
      `/api/block-overlays/${blockOverlaySnapshotId}/blocks?offset=${offset}&limit=200`,
      { signal: controller.signal },
    );
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw apiError(response, failure);
    }
    const page = await response.json();
    if (state.controllers.get("block-overlay-page") !== controller) return;
    state.blockOverlayStore = {
      ...state.blockOverlayStore,
      status: "ready",
      page,
    };
  } catch (error) {
    if (error.name !== "AbortError") {
      state.blockOverlayStore = { status: "error", message: error.message };
    }
  } finally {
    if (state.controllers.get("block-overlay-page") === controller) {
      state.controllers.delete("block-overlay-page");
      if (state.snapshotOnly && state.snapshotManifest?.status === "ready") {
        renderSnapshotWorkspace(state.snapshotManifest.value);
      } else if (state.view === "overview") renderSelection();
    }
  }
}

async function loadBlockOverlayStore(snapshotId) {
  const controller = replaceController("block-overlay-store");
  state.blockOverlayStore = { status: "loading" };
  try {
    const response = await fetch(`/api/snapshots/${snapshotId}/block-overlays`, {
      signal: controller.signal,
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw apiError(response, failure);
    }
    const list = await response.json();
    if (state.controllers.get("block-overlay-store") !== controller || state.snapshotId !== snapshotId) return;
    const selected = list.overlays.find(({ blockOverlaySnapshotId }) => (
      blockOverlaySnapshotId === state.blockOverlaySnapshotId
    )) ?? list.overlays[0] ?? null;
    if (selected === null) {
      state.blockOverlayStore = { status: "ready", list, manifest: null, page: null };
      return;
    }
    const manifestResponse = await fetch(
      `/api/block-overlays/${selected.blockOverlaySnapshotId}/manifest`,
      { signal: controller.signal },
    );
    if (!manifestResponse.ok) {
      const failure = await manifestResponse.json().catch(() => ({ error: manifestResponse.statusText }));
      throw apiError(manifestResponse, failure);
    }
    const manifest = await manifestResponse.json();
    if (state.controllers.get("block-overlay-store") !== controller || state.snapshotId !== snapshotId) return;
    state.blockOverlaySnapshotId = selected.blockOverlaySnapshotId;
    state.blockOverlayStore = { status: "loading", list, manifest, page: null };
    void loadBlockOverlayPage(selected.blockOverlaySnapshotId, 0);
  } catch (error) {
    if (error.name !== "AbortError") {
      state.blockOverlayStore = { status: "error", message: error.message };
    }
  } finally {
    if (state.controllers.get("block-overlay-store") === controller) {
      state.controllers.delete("block-overlay-store");
      if (state.snapshotOnly && state.snapshotManifest?.status === "ready") {
        renderSnapshotWorkspace(state.snapshotManifest.value);
      } else if (state.view === "overview") renderSelection();
    }
  }
}

function bindSnapshotControls() {
  elements.viewportContent.querySelectorAll("[data-snapshot-collection]").forEach((button) => {
    button.addEventListener("click", () => {
      state.derivedInspection = null;
      state.syntaxOverlay = null;
      loadSnapshotPage(button.dataset.snapshotCollection, 0);
    });
  });
  elements.viewportContent.querySelectorAll("[data-snapshot-page]").forEach((button) => {
    button.addEventListener("click", () => {
      const current = state.snapshotPage;
      if (current?.status !== "ready") return;
      state.derivedInspection = null;
      state.syntaxOverlay = null;
      const delta = button.dataset.snapshotPage === "next" ? current.limit : -current.limit;
      loadSnapshotPage(current.collection, Math.max(0, current.offset + delta));
    });
  });
  elements.viewportContent.querySelectorAll("[data-block-overlay-page]").forEach((button) => {
    button.addEventListener("click", () => {
      const current = state.blockOverlayStore?.page;
      if (!current || !state.blockOverlaySnapshotId) return;
      const delta = button.dataset.blockOverlayPage === "next" ? current.limit : -current.limit;
      void loadBlockOverlayPage(
        state.blockOverlaySnapshotId,
        Math.max(0, current.offset + delta),
      );
    });
  });
  elements.viewportContent.querySelector("[data-attach-snapshot-source]")?.addEventListener(
    "click", () => elements.snapshotSourceInput.click(),
  );
  elements.viewportContent.querySelectorAll("[data-snapshot-record]").forEach((button) => {
    button.addEventListener("click", () => {
      const current = state.snapshotPage;
      if (current?.status !== "ready") return;
      state.derivedInspection = null;
      state.syntaxOverlay = null;
      const record = current.value.records[Number(button.dataset.snapshotRecord)];
      state.snapshotSelection = { record, collection: current.collection };
      inspectSnapshotRecord(record, current.collection);
    });
  });
  elements.viewportContent.querySelectorAll("[data-derived-select]").forEach((input) => {
    input.addEventListener("change", () => {
      const page = state.derivedSyntaxPage?.value;
      const selected = page?.records.find(({ derivedSnapshotId }) =>
        derivedSnapshotId === input.dataset.derivedSelect);
      if (!selected) return;
      if (input.checked) {
        for (const record of page.records) {
          if (record.obuId === selected.obuId) {
            state.derivedSelection.delete(record.derivedSnapshotId);
            const peer = elements.viewportContent.querySelector(
              `[data-derived-select="${record.derivedSnapshotId}"]`,
            );
            if (peer && peer !== input) peer.checked = false;
          }
        }
        state.derivedSelection.add(selected.derivedSnapshotId);
      } else {
        state.derivedSelection.delete(selected.derivedSnapshotId);
      }
      updateDerivedSelectionControls();
    });
  });
  elements.viewportContent.querySelector("[data-build-syntax-overlay]")?.addEventListener(
    "click", () => buildSyntaxOverlay(),
  );
  elements.viewportContent.querySelector("[data-snapshot-query-form]")?.addEventListener(
    "submit",
    (event) => {
      event.preventDefault();
      try {
        void runSnapshotQuery(snapshotQueryRequestFromForm(event.currentTarget));
      } catch (error) {
        showToast(`Invalid query parameters: ${error.message}`);
      }
    },
  );
  elements.viewportContent.querySelectorAll("[data-snapshot-query-page]").forEach((button) => {
    button.addEventListener("click", () => {
      const current = state.snapshotQuery;
      if (current?.status !== "ready") return;
      const pageIndex = current.pageIndex +
        (button.dataset.snapshotQueryPage === "next" ? 1 : -1);
      if (pageIndex < 0 || pageIndex >= current.tokens.length) return;
      void runSnapshotQuery(current.request, {
        pageToken: current.tokens[pageIndex],
        pageIndex,
        tokens: current.tokens,
      });
    });
  });
}

function updateDerivedSelectionControls() {
  const button = elements.viewportContent.querySelector("[data-build-syntax-overlay]");
  if (!button) return;
  button.disabled = state.derivedSelection.size === 0;
  button.textContent = `Build Syntax Overlay · ${state.derivedSelection.size}`;
}

function renderSnapshotWorkspace(manifest) {
  state.timelineCleanup?.();
  elements.timeline.parentElement?.querySelector(".frame-reference-map")?.remove();
  const header = manifest.header;
  state.report = { ...header, frames: [], obus: [], syntaxNodes: [], diagnostics: [] };
  state.file = { name: header.source.name };
  updateFrameNavigation();
  setDiagnosticsExpanded(header.summary.errorCount > 0 || header.summary.warningCount > 0);
  if (state.view !== "overview" && state.view !== "frame-table") state.view = "overview";
  elements.fileSummary.innerHTML = `<strong>${escapeHtml(header.source.name)}</strong><span>${escapeHtml(header.source.format)} · ${formatBytes(header.source.size)} · ${manifest.collections.frames.count} frames</span>`;
  elements.structureCount.textContent = manifest.collections.obus.count;
  elements.structureTree.innerHTML = `<div class="panel-empty compact"><span class="empty-icon">◫</span><p>${manifest.collections.obus.count} OBUs persisted; browse with the paginated overview</p></div>`;
  elements.timeline.innerHTML = `<div class="timeline-empty">Snapshot index · ${manifest.collections.frames.count} frame records</div>`;
  elements.diagnosticsStats.innerHTML = `<span class="stat good"><b>${header.summary.errorCount}</b> errors</span><span class="stat neutral"><b>${header.summary.warningCount}</b> warnings</span>`;
  elements.diagnosticsList.innerHTML = `<div class="diagnostic-ok"><span>◫</span> View diagnostic records in the paginated Snapshot cards</div>`;
  elements.inspector.innerHTML = `<div class="panel-empty"><span class="empty-icon">◫</span><p>Paginated Snapshot mode does not load the full report into memory</p></div>`;
  elements.exportButton.disabled = true;
  elements.csvButton.disabled = true;
  elements.pngButton.disabled = true;
  elements.overlayButton.disabled = true;
  elements.compareButton.disabled = true;
  elements.selectionChip.textContent = `Snapshot ${state.snapshotId.slice(0, 12)}`;
  if (state.view === "frame-table") renderFrameTable();
  else elements.viewportContent.innerHTML = `<div class="overview">${renderFrameStatisticsSummary(header.frameStatistics)}${renderSnapshotStore()}</div>`;
  for (const [button, view] of [[elements.hexTab, "hex"], [elements.frameTab, "frame"], [elements.overviewTab, "overview"], [elements.frameTableTab, "frame-table"], [elements.traceTab, "trace"], [elements.compareTab, "compare"]]) {
    const active = view === state.view;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
    button.tabIndex = active ? 0 : -1;
    button.disabled = view !== "overview" && view !== "frame-table";
  }
  elements.viewportContent.setAttribute("aria-labelledby", state.view === "frame-table" ? "frame-table-tab" : "overview-tab");
  bindSnapshotControls();
  if (state.syntaxOverlay?.status === "ready") {
    renderSyntaxOverlayReplay(state.syntaxOverlay.value);
  } else if (state.derivedInspection?.status === "ready") {
    renderDerivedSyntaxReplay(state.derivedInspection.value);
  }
}

function openSnapshot(
  snapshotId,
  { derivedInspection = null, syntaxOverlay = null, sourceFile = null } = {},
) {
  if (!/^[0-9a-f]{64}$/.test(snapshotId)) {
    showToast("Snapshot ID must be a 64-character lowercase SHA-256 hash");
    return;
  }
  abortOperations();
  releaseBlockRenderer();
  state.snapshotOnly = true;
  state.view = "overview";
  state.snapshotId = snapshotId;
  state.snapshotManifest = { status: "loading" };
  state.snapshotPage = null;
  state.snapshotQuery = null;
  state.frameTableFilters = { ...DEFAULT_FRAME_TABLE_FILTERS };
  state.frameTableSort = { key: "frameId", direction: "ascending" };
  state.frameTablePage = 0;
  state.snapshotSourceFile = sourceFile;
  state.snapshotSelection = null;
  state.derivedInspection = derivedInspection;
  state.derivedSyntaxPage = null;
  state.derivedSelection = new Set();
  state.derivedSelectionInitialized = false;
  state.pendingDerivedSelection = null;
  state.syntaxOverlay = syntaxOverlay;
  state.syntaxOverlayPage = null;
  state.blockOverlaySnapshotId = null;
  state.blockOverlayStore = null;
  state.bytes = null;
  state.mediaSessionId = null;
  state.report = null;
  elements.viewportContent.innerHTML = `<div class="preview-loading"><span class="spinner"></span><p>Opening Snapshot ${snapshotId.slice(0, 12)}</p></div>`;
  void loadSnapshotManifest(snapshotId);
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function hasMediaSource() {
  return Boolean(state.bytes || state.mediaSessionId);
}

function frameMediaLocation(frameId) {
  const frame = state.report?.frames?.find((candidate) => candidate.frameId === frameId) ?? null;
  const windowId = frame?.windowId ?? null;
  const localFrameIndex = Number.isInteger(frame?.localFrameIndex) ? frame.localFrameIndex : null;
  const windowFrames = windowId
    ? state.mediaWindows.get(windowId)
      ?? state.report.frames.filter((candidate) => candidate.windowId === windowId && candidate.windowLoaded !== false)
    : [];
  const presentationFrames = presentationOrderedFrames(windowFrames, reportCodec());
  const presentationIndex = presentationFrames
    ? presentationFrames.findIndex((candidate) => candidate.frameId === frameId)
    : -1;
  const localPreviewIndex = presentationIndex >= 0 ? presentationIndex : localFrameIndex;
  return { frame, windowId, localFrameIndex, localPreviewIndex };
}

function mediaFetchUrl(baseUrl, { windowId = null, source = null } = {}) {
  if (!state.mediaSessionId) return baseUrl;
  let url = `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}session=${encodeURIComponent(state.mediaSessionId)}`;
  if (windowId) url += `&window=${encodeURIComponent(windowId)}`;
  if (source) url += `&source=${encodeURIComponent(source)}`;
  return url;
}

function mediaFetchBody() {
  return state.mediaSessionId ? "" : state.bytes;
}

function remapWindowHeaderSummary(summary, startFrame) {
  if (!summary) return summary;
  const remapId = (frameId) => Number.isInteger(frameId) ? frameId + startFrame : frameId;
  const remapDpb = (entries) => entries?.map((entry) => entry ? { ...entry, frameId: remapId(entry.frameId) } : entry);
  return {
    ...summary,
    referenceFrameIds: summary.referenceFrameIds?.map(remapId),
    dpbBefore: remapDpb(summary.dpbBefore),
    dpbAfter: remapDpb(summary.dpbAfter),
    refFrameBindings: summary.refFrameBindings?.map((binding) => ({ ...binding, frameId: remapId(binding.frameId) })),
  };
}

function mergeSessionWindowPayload(payload) {
  const report = state.report;
  if (!report || !payload || !Array.isArray(payload.frames)) return;
  const { windowId, startFrame, frames: localFrames, obus: localObus = [], syntaxNodes: localNodes = [] } = payload;
  state.mediaWindows.set(windowId, localFrames.map((frame, localFrameIndex) => ({
    ...frame,
    frameId: startFrame + localFrameIndex,
    localFrameIndex,
    windowId,
    windowLoaded: true,
  })));

  let nextObuId = 0;
  for (const obu of report.obus ?? []) {
    if (Number.isInteger(obu.obuId) && obu.obuId >= nextObuId) nextObuId = obu.obuId + 1;
  }
  let nextNodeId = 0;
  for (const node of report.syntaxNodes ?? []) {
    if (Number.isInteger(node.nodeId) && node.nodeId >= nextNodeId) nextNodeId = node.nodeId + 1;
  }

  const obusByLocalFrame = new Map();
  for (const obu of localObus) {
    if (obu.frameId === null || obu.frameId === undefined) continue;
    const list = obusByLocalFrame.get(obu.frameId) ?? [];
    list.push(obu);
    obusByLocalFrame.set(obu.frameId, list);
  }
  const nodesByLocalObu = new Map();
  for (const node of localNodes) {
    const list = nodesByLocalObu.get(node.obuId) ?? [];
    list.push(node);
    nodesByLocalObu.set(node.obuId, list);
  }

  const frameById = new Map(report.frames.map((frame) => [frame.frameId, frame]));
  let newlyLoaded = 0;
  for (let localIdx = 0; localIdx < localFrames.length; localIdx += 1) {
    const localFrame = localFrames[localIdx];
    const globalFrameId = startFrame + localIdx;
    const targetFrame = frameById.get(globalFrameId);
    if (!targetFrame || targetFrame.windowLoaded === true) continue;

    const frameObus = obusByLocalFrame.get(localFrame.frameId) ?? [];
    const newObuIds = [];
    for (const localObu of frameObus) {
      const globalObuId = nextObuId++;
      const childNodes = nodesByLocalObu.get(localObu.obuId) ?? [];
      const newNodeIds = [];
      for (const localNode of childNodes) {
        const globalNodeId = nextNodeId++;
        newNodeIds.push(globalNodeId);
        report.syntaxNodes.push({
          ...localNode,
          nodeId: globalNodeId,
          obuId: globalObuId,
          frameId: globalFrameId,
        });
      }
      newObuIds.push(globalObuId);
      report.obus.push({
        ...localObu,
        obuId: globalObuId,
        frameId: globalFrameId,
        windowId,
        frameHeaderSummary: remapWindowHeaderSummary(localObu.frameHeaderSummary, startFrame),
        syntaxNodeIds: newNodeIds,
      });
    }

    targetFrame.obuIds = newObuIds;
    targetFrame.headerSummary = remapWindowHeaderSummary(localFrame.headerSummary, startFrame) ?? targetFrame.headerSummary;
    targetFrame.keyframe = Boolean(localFrame.keyframe);
    targetFrame.complete = localFrame.complete ?? true;
    targetFrame.sourceRange ??= targetFrame.sampleRange ?? null;
    targetFrame.sourcePayloadRange ??= targetFrame.payloadRange ?? null;
    targetFrame.clipSampleRange = localFrame.sampleRange ?? null;
    targetFrame.clipPayloadRange = localFrame.payloadRange ?? null;
    targetFrame.sampleRange = targetFrame.sourceRange ?? localFrame.sampleRange ?? targetFrame.sampleRange;
    targetFrame.payloadRange = targetFrame.sourcePayloadRange ?? localFrame.payloadRange ?? targetFrame.payloadRange;
    if (localFrame.superframe) targetFrame.superframe = localFrame.superframe;
    targetFrame.windowLoaded = true;
    targetFrame.windowId = windowId;
    targetFrame.localFrameIndex = localIdx;
    newlyLoaded += 1;
  }

  if (report.lazyWindow) {
    report.lazyWindow.loadedFrames = (report.lazyWindow.loadedFrames ?? 0) + newlyLoaded;
    report.lazyWindow.loadedRanges = [...(report.lazyWindow.loadedRanges ?? []), [startFrame, startFrame + Math.max(0, localFrames.length - 1)]];
  }
  if (report.summary) {
    report.summary.obuCount = report.obus.length;
    report.summary.syntaxNodeCount = report.syntaxNodes.length;
  }
  state.referenceStateCache.delete(report);
}

async function loadWindowThumbnails(windowId, startFrame, frameCount) {
  if (!state.mediaSessionId || !windowId || !(frameCount > 0)) return;
  const count = Math.min(frameCount, 40);
  try {
    const response = await fetch(mediaFetchUrl(`/api/thumbnails?count=${count}&width=144&totalFrames=${frameCount}`, { windowId }), {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: "",
    });
    if (!response.ok) return;
    const payload = await response.json();
    const thumbnailFrames = presentationOrderedFrames(
      state.mediaWindows.get(windowId) ?? state.report.frames.filter((frame) => frame.windowId === windowId),
      reportCodec(),
    );
    for (const item of payload?.thumbnails ?? []) {
      if (Number.isInteger(item?.index) && typeof item?.dataUrl === "string") {
        state.thumbnails.set(thumbnailFrames?.[item.index]?.frameId ?? startFrame + item.index, item.dataUrl);
      }
    }
    applyTimelineThumbnails();
  } catch {
    // Progressive enhancement only.
  }
}

async function ensureFrameWindowLoaded(frameId) {
  if (!state.mediaSessionId || !state.report?.lazyWindow?.enabled) return true;
  const frame = state.report.frames.find((candidate) => candidate.frameId === frameId);
  if (!frame || frame.windowLoaded !== false) return true;
  const bucketKey = Math.floor(frameId / 30);
  if (state.loadingWindows.has(bucketKey)) return false;
  state.loadingWindows.add(bucketKey);
  const controller = replaceController("session-window");
  try {
    const url = `/api/session-window?session=${encodeURIComponent(state.mediaSessionId)}&start=${frameId}&count=30`;
    const response = await fetch(url, { method: "POST", signal: controller.signal });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw new Error(failure.error ?? `HTTP ${response.status}`);
    }
    const payload = await response.json();
    if (state.controllers.get("session-window") !== controller) return false;
    mergeSessionWindowPayload(payload);
    void loadWindowThumbnails(payload.windowId, payload.startFrame, payload.frames?.length ?? 0);
    if (state.selectedFrameId === frameId) {
      const refreshed = state.report.frames.find((candidate) => candidate.frameId === frameId);
      if (refreshed?.obuIds?.length) {
        state.selection = { kind: "obu", id: pictureStateIndex()?.frames.get(frameId)?.obuId ?? refreshed.obuIds[0] };
      }
      renderTimeline();
      renderStructure();
      renderSelection();
    } else {
      renderTimeline();
    }
    return true;
  } catch (error) {
    if (error.name !== "AbortError") {
      showToast(`Failed to decode frame ${frameId} window: ${error.message}`);
    }
    return false;
  } finally {
    state.loadingWindows.delete(bucketKey);
    if (state.controllers.get("session-window") === controller) state.controllers.delete("session-window");
  }
}

async function analyzeFile(file) {
  const inlineLimit = state.health?.uploadLimitBytes ?? (128 * 1024 * 1024);
  const useStreaming = file.size > inlineLimit;
  if (useStreaming) {
    const streamLimit = state.health?.streamingIndexUploadLimitBytes;
    if (Number.isSafeInteger(streamLimit) && file.size > streamLimit) {
      showToast(`File exceeds the GUI streaming limit of ${formatBytes(streamLimit)}`);
      return;
    }
  }
  if (/\.(?:mp4|m4v|webm|mkv|mov|ts|m2ts|flv|avi)$/i.test(file.name) &&
      state.health?.capabilities?.containerAnalysis === false) {
    showToast("Container analysis requires ffprobe or Native Demux Worker; run npm run --silent gui:check");
    return;
  }
  abortOperations();
  const controller = replaceController("analysis");
  setBusy(true, useStreaming ? `${file.name} · Streaming Analysis` : file.name, "analysis");
  try {
    releaseBlockRenderer();
    state.selectedBlock = null;
    for (const preview of state.previews.values()) {
      if (preview.status === "ready") URL.revokeObjectURL(preview.url);
    }
    state.previews.clear();
    state.dynamicBlocks.clear();
    state.storedBlockFrames.clear();
    state.thumbnails.clear();
    state.sessionBytesCache.clear();
    state.loadingWindows.clear();
    state.mediaWindows.clear();
    abortOperations("thumbnails", "block-inspect", "session-window", "session-bytes");
    state.previewView = {};
    state.previewZoom = "fit";
    state.frameStats.clear();
    let bytes = null;
    let response;
    if (useStreaming) {
      response = await fetch(`/api/analyze-stream?name=${encodeURIComponent(file.name)}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: file,
        signal: controller.signal,
      });
    } else {
      bytes = await file.arrayBuffer();
      response = await fetch(`/api/analyze?name=${encodeURIComponent(file.name)}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: bytes,
        signal: controller.signal,
      });
    }
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw apiError(response, failure);
    }
    const report = await response.json();
    const snapshotId = response.headers.get("x-ova-snapshot-id");
    const blockOverlaySnapshotId = response.headers.get("x-ova-block-overlay-id");
    const mediaSessionId = response.headers.get("x-ova-media-session-id");
    if (state.controllers.get("analysis") !== controller) return;
    state.file = file;
    state.bytes = bytes ? new Uint8Array(bytes) : null;
    state.mediaSessionId = mediaSessionId || null;
    state.report = report;
    state.overlay = report.blockOverlay ?? null;
    delete report.blockOverlay;
    state.snapshotId = snapshotId;
    state.blockOverlaySnapshotId = blockOverlaySnapshotId;
    state.snapshotManifest = snapshotId ? { status: "loading" } : null;
    state.snapshotPage = null;
    state.snapshotQuery = null;
    state.frameTableFilters = { ...DEFAULT_FRAME_TABLE_FILTERS };
    state.frameTableSort = { key: "frameId", direction: "ascending" };
    state.frameTablePage = 0;
    state.snapshotOnly = false;
    state.snapshotSourceFile = null;
    state.snapshotSelection = null;
    state.derivedInspection = null;
    state.derivedSyntaxPage = null;
    state.derivedSelection = new Set();
    state.derivedSelectionInitialized = false;
    state.pendingDerivedSelection = null;
    state.syntaxOverlay = null;
    state.syntaxOverlayPage = null;
    const initialFrame = state.report.frames.find(
      (frame) => frame.headerSummary?.showFrame || frame.headerSummary?.showExistingFrame,
    ) ?? state.report.frames.find((frame) => frame.headerSummary) ?? state.report.frames[0];
    state.selectedFrameId = initialFrame?.frameId ?? null;
    state.view = state.selectedFrameId !== null && state.health?.capabilities?.framePreview === true
      ? "frame" : "overview";
    for (const button of [elements.hexTab, elements.frameTab, elements.overviewTab, elements.frameTableTab, elements.traceTab, elements.compareTab]) {
      button.disabled = false;
    }
    elements.exportButton.disabled = false;
    elements.csvButton.disabled = false;
    elements.pngButton.disabled = state.selectedFrameId === null;
    elements.overlayButton.disabled = false;
    elements.compareButton.disabled = false;
    applyServiceCapabilities();
    state.headerTrace = null;
    state.comparison = null;
    state.comparisonMetrics.clear();
    for (const preview of state.comparisonPreviews.values()) {
      if (preview.status === "ready") {
        URL.revokeObjectURL(preview.referenceUrl);
        URL.revokeObjectURL(preview.candidateUrl);
      }
    }
    state.comparisonPreviews.clear();
    state.selection = state.report.obus[0]
      ? { kind: "obu", id: state.report.obus[0].obuId }
      : null;
    setDiagnosticsExpanded(report.summary.errorCount > 0 || report.summary.warningCount > 0);
    renderAll();
    if (snapshotId) void loadSnapshotManifest(snapshotId);
    if (state.report.frames.length > 0 && state.health?.capabilities?.framePreview === true) {
      void loadTimelineThumbnails();
    }
  } catch (error) {
    const message = analysisErrorMessage(error);
    if (message) showToast(`Analysis failed: ${message}`);
  } finally {
    if (state.controllers.get("analysis") === controller) {
      state.controllers.delete("analysis");
      setBusy(false);
    }
  }
}

async function indexLargeFile(file) {
  if (state.health?.capabilities?.streamingIndex === false) {
    showToast("Large-file indexing requires Snapshot Store; remove --no-snapshot and restart the GUI");
    return;
  }
  if (/\.(?:mp4|webm|mkv|mov)$/i.test(file.name) &&
      state.health?.capabilities?.containerAnalysis === false) {
    showToast("Container indexing requires ffprobe or a Native Demux Worker");
    return;
  }
  const uploadLimit = state.health?.streamingIndexUploadLimitBytes;
  if (Number.isSafeInteger(uploadLimit) && file.size > uploadLimit) {
    showToast(`File exceeds the GUI streaming index limit of ${formatBytes(uploadLimit)}`);
    return;
  }
  abortOperations();
  const controller = replaceController("index");
  setBusy(true, `${file.name} · Streaming Snapshot`, "index");
  let completed = null;
  try {
    const response = await fetch(`/api/index?name=${encodeURIComponent(file.name)}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: file,
      signal: controller.signal,
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw apiError(response, failure);
    }
    const result = await response.json();
    if (state.controllers.get("index") !== controller) return;
    let sourceFile = null;
    let sourceWarning = "";
    if (result.source?.fingerprint?.digest) {
      try {
        const digest = await fingerprintBrowserFile(file);
        if (digest === result.source.fingerprint.digest) sourceFile = file;
        else sourceWarning = "Source fingerprint mismatch. Attach the original file again";
      } catch (error) {
        // Indexing has already succeeded. A browser-side binding failure must
        // not discard the snapshot or leave the workspace on the empty screen.
        sourceWarning = `Source not attached: ${error.message}`;
      }
    }
    if (state.controllers.get("index") !== controller || controller.signal.aborted) return;
    completed = { result, sourceFile, sourceWarning };
  } catch (error) {
    const message = analysisErrorMessage(error);
    if (message) showToast(`Large-file indexing failed: ${message}`);
  } finally {
    if (state.controllers.get("index") === controller) {
      state.controllers.delete("index");
      setBusy(false);
    }
  }
  if (completed) {
    openSnapshot(completed.result.snapshotId, { sourceFile: completed.sourceFile });
    showToast(`Indexing complete: ${completed.result.summary.frameCount} frames · ${completed.result.summary.obuCount} units${completed.sourceWarning ? `. ${completed.sourceWarning}` : ""}`);
  }
}

function renderAll() {
  const { report, file } = state;
  const codec = reportCodec(report);
  const blockSummary = report.blockInspection?.status === "ready"
    ? ` · ${report.blockInspection.blockCount} blocks` : "";
  elements.fileSummary.innerHTML = `<strong>${escapeHtml(file.name)}</strong><span>${escapeHtml(codecDisplayName(codec))} · ${escapeHtml(report.source.format)} · ${formatBytes(report.source.size)} · ${report.summary.frameCount} frames${escapeHtml(blockSummary)}</span>`;
  elements.structureCount.textContent = report.summary.obuCount;
  renderTimeline();
  renderStructure();
  renderDiagnostics();
  renderSelection();
}

function diagnosticsForFrame(frameId) {
  return state.report.diagnostics.filter(({ frameId: value }) => value === frameId);
}

function selectFrame(frameId) {
  if (!state.report || state.snapshotOnly) return;
  const frame = state.report.frames.find((candidate) => candidate.frameId === frameId);
  if (!frame) return;
  state.selectedFrameId = frameId;
  state.selectedBlock = null;
  abortOperations("preview", "luma", "compare", "compare-preview");
  state.selection = frame.obuIds.length ? { kind: "obu", id: pictureStateIndex()?.frames.get(frameId)?.obuId ?? frame.obuIds[0] } : null;
  renderTimeline();
  renderStructure();
  renderSelection();
  if (frame.windowLoaded === false && state.mediaSessionId) {
    void ensureFrameWindowLoaded(frameId);
  }
}

function updateFrameNavigation() {
  const frames = state.snapshotOnly ? [] : state.report?.frames ?? [];
  const index = frames.findIndex(({ frameId }) => frameId === state.selectedFrameId);
  elements.previousFrame.disabled = index <= 0;
  elements.nextFrame.disabled = index < 0 || index >= frames.length - 1;
  elements.frameJumpInput.disabled = frames.length === 0;
  const frameJumpSubmit = elements.frameJumpForm?.querySelector?.('button[type="submit"]');
  if (frameJumpSubmit) frameJumpSubmit.disabled = frames.length === 0;
  elements.frameJumpInput.max = String(Math.max(0, frames.length - 1));
  elements.frameJumpInput.value = index < 0 ? "" : String(index);
  elements.framePosition.textContent = index < 0
    ? state.snapshotOnly ? "Browse the frame table" : "No frame selected"
    : `Frame ${index} / ${frames.length - 1}`;
  elements.structureAllFrames.disabled = state.snapshotOnly;
}

function moveFrame(delta) {
  if (state.snapshotOnly) return;
  const frames = state.report?.frames ?? [];
  const index = frames.findIndex(({ frameId }) => frameId === state.selectedFrameId);
  const frame = frames[index + delta];
  if (index >= 0 && frame) selectFrame(frame.frameId);
}

function setDiagnosticsExpanded(expanded) {
  elements.workspace.classList.toggle("diagnostics-collapsed", !expanded);
  elements.diagnosticsPanel.classList.toggle("diagnostics-collapsed", !expanded);
  elements.diagnosticToggle.setAttribute("aria-expanded", String(expanded));
  elements.diagnosticToggleLabel.textContent = expanded ? "Collapse" : "Expand";
  elements.diagnosticsList.hidden = !expanded;
}

function frameTableSourceRows() {
  if (!state.snapshotOnly) {
    return buildFrameTableRows(
      state.report?.frames ?? [],
      state.report?.frameStatistics,
      state.report?.diagnostics ?? [],
    );
  }
  const current = state.snapshotPage;
  if (current?.status !== "ready" || current.collection !== "frames") return [];
  return buildFrameTableRows(
    current.value.records,
    state.snapshotManifest?.value?.header?.frameStatistics,
  ).map((row, index) => ({
    ...row,
    diagnosticCount: null,
    hasDiagnostic: null,
    snapshotRecord: current.value.records[index],
  }));
}

function filteredFrameTableRows() {
  return sortFrameTableRows(
    filterFrameTableRows(frameTableSourceRows(), state.frameTableFilters),
    state.frameTableSort,
  );
}

function frameTableSortHeader(key, label) {
  const active = state.frameTableSort.key === key;
  const direction = active ? state.frameTableSort.direction : "none";
  const arrow = active ? (direction === "ascending" ? " ↑" : " ↓") : "";
  return `<th scope="col" aria-sort="${direction}"><button type="button" data-frame-table-sort="${key}">${label}${arrow}</button></th>`;
}

function frameTableFilterInput(name, label, { placeholder = "—", min = null } = {}) {
  const value = state.frameTableFilters[name] ?? "";
  return `<label>${label}<input type="number" name="${name}" value="${escapeHtml(value)}" placeholder="${placeholder}" ${min === null ? "" : `min="${min}"`}></label>`;
}

function renderFrameTable() {
  const snapshotPage = state.snapshotPage;
  if (state.snapshotOnly && (snapshotPage?.collection !== "frames" || snapshotPage.status !== "ready")) {
    const failure = snapshotPage?.collection === "frames" && snapshotPage.status === "error"
      ? `<div class="preview-error">Failed to load frame page<br><small>${escapeHtml(snapshotPage.message)}</small></div>`
      : `<div class="preview-loading"><span class="spinner"></span><p>Loading frame index page</p></div>`;
    elements.viewportContent.innerHTML = `<div class="frame-table-workbench">${failure}</div>`;
    return;
  }

  const sourceRows = frameTableSourceRows();
  const frameTypes = [...new Set(sourceRows.map(({ frameType }) => frameType))].sort();
  const filteredRows = filteredFrameTableRows();
  const page = state.snapshotOnly
    ? pageFrameTableRows(filteredRows, { page: 0, pageSize: Math.max(1, filteredRows.length || 1) })
    : pageFrameTableRows(filteredRows, { page: state.frameTablePage });
  state.frameTablePage = page.page;
  const filter = state.frameTableFilters;
  const activeFilterCount = Object.keys(DEFAULT_FRAME_TABLE_FILTERS)
    .filter((key) => filter[key] !== DEFAULT_FRAME_TABLE_FILTERS[key]).length;
  const snapshotScope = state.snapshotOnly
    ? `Snapshot local batch filter · source records ${snapshotPage.value.offset + (snapshotPage.value.records.length ? 1 : 0)}–${snapshotPage.value.offset + snapshotPage.value.records.length} / ${snapshotPage.value.total} · diagnostic counts unavailable in frame pages`
    : `All frames · ${page.pageSize} rows per page`;
  const rows = page.rows.map((row) => {
    const active = row.frameId === state.selectedFrameId;
    const classes = [active ? "active" : "", row.keyframe ? "keyframe" : "", row.hasDiagnostic ? "diagnostic" : ""].filter(Boolean).join(" ");
    const refs = row.references.length ? row.references.map((id) => `#${id}`).join(" ") : "—";
    const gop = row.gopIndex === null ? "—" : `${row.gopIndex}:${row.gopFrameIndex ?? "—"}`;
    return `<tr class="${classes}" data-frame-table-row="${row.frameId}" tabindex="${active ? 0 : -1}" aria-selected="${active}" aria-label="Frame ${row.frameId}, ${escapeHtml(row.frameType)}, ${row.sizeBytes ?? "size unavailable"} bytes">
      <td><b>${row.frameId}</b><small>D${row.decodeIndex ?? "—"}</small></td>
      <td><span class="frame-type-pill">${escapeHtml(row.frameType)}</span></td>
      <td title="PTS / DTS"><b>${escapeHtml(row.pts ?? "—")}</b><small>${escapeHtml(row.dts ?? "—")}</small></td>
      <td>${formatDuration(row.durationSeconds)}</td>
      <td>${row.sizeBytes === null ? "—" : formatBytes(row.sizeBytes)}</td>
      <td>${formatBitrate(row.bitrateBitsPerSecond)}</td>
      <td>${row.qindex ?? "—"}</td>
      <td>${gop}</td>
      <td>${escapeHtml(refs)}</td>
      <td>${row.obuCount}</td>
      <td class="${row.hasDiagnostic ? "warning" : ""}">${row.diagnosticCount ?? "—"}</td>
    </tr>`;
  }).join("");
  const typeOptions = frameTypes.map((type) => `<option value="${escapeHtml(type)}" ${filter.frameType === type ? "selected" : ""}>${escapeHtml(type)}</option>`).join("");
  const localPager = state.snapshotOnly ? "" : `<div class="frame-table-pager"><button type="button" data-frame-table-page="prev" ${page.page === 0 ? "disabled" : ""}>Previous</button><span>Page ${page.page + 1} / ${page.pageCount} · ${page.start + (page.rows.length ? 1 : 0)}–${page.end}</span><button type="button" data-frame-table-page="next" ${page.page + 1 >= page.pageCount ? "disabled" : ""}>Next</button></div>`;
  const snapshotPager = state.snapshotOnly ? `<div class="frame-table-pager"><button type="button" data-frame-snapshot-page="prev" ${snapshotPage.value.offset === 0 ? "disabled" : ""}>Previous batch: 100 frames</button><span>Stable server pagination</span><button type="button" data-frame-snapshot-page="next" ${snapshotPage.value.offset + snapshotPage.value.records.length >= snapshotPage.value.total ? "disabled" : ""}>Next batch: 100 frames</button></div>` : "";

  elements.viewportContent.innerHTML = `<div class="frame-table-workbench">
    <section class="frame-table-toolbar">
      <header><div><span class="eyebrow">FRAME ANALYSIS</span><h3>Frame analysis</h3></div><div><button type="button" data-frame-export="csv">Export ${state.snapshotOnly ? "batch" : "filtered"} CSV</button><button type="button" data-frame-export="json">Export ${state.snapshotOnly ? "batch" : "filtered"} JSON</button></div></header>
      <details class="analysis-disclosure"${activeFilterCount ? " open" : ""}><summary>Filters${activeFilterCount ? ` · ${activeFilterCount} active` : ""}</summary><form data-frame-table-filter>
        ${frameTableFilterInput("frameIdMin", "Frame ≥", { min: 0 })}
        ${frameTableFilterInput("frameIdMax", "Frame ≤", { min: 0 })}
        <label>Frame type<select name="frameType"><option value="all">All</option>${typeOptions}</select></label>
        ${frameTableFilterInput("gopIndex", "GOP", { min: 0 })}
        <label>Diagnostics<select name="diagnostic" ${state.snapshotOnly ? "disabled" : ""}><option value="all" ${filter.diagnostic === "all" ? "selected" : ""}>All</option><option value="with" ${filter.diagnostic === "with" ? "selected" : ""}>With issues</option><option value="without" ${filter.diagnostic === "without" ? "selected" : ""}>Without issues</option></select></label>
        ${frameTableFilterInput("qindexMin", "Q ≥", { min: 0 })}
        ${frameTableFilterInput("qindexMax", "Q ≤", { min: 0 })}
        ${frameTableFilterInput("sizeMin", "Bytes ≥", { min: 0 })}
        ${frameTableFilterInput("sizeMax", "Bytes ≤", { min: 0 })}
        ${frameTableFilterInput("bitrateMin", "bit/s ≥", { min: 0 })}
        ${frameTableFilterInput("bitrateMax", "bit/s ≤", { min: 0 })}
        <div class="frame-filter-actions"><button type="submit">Apply</button><button type="button" data-frame-filter-reset>Reset</button></div>
      </form></details>
      <div class="frame-table-status"><span>${snapshotScope}</span><b>Matched ${filteredRows.length} / ${sourceRows.length}</b></div>
    </section>
    <div class="frame-table-scroll"><table role="grid" aria-label="Frame analysis results" aria-rowcount="${filteredRows.length}"><thead><tr>
      ${frameTableSortHeader("frameId", "Frame")}${frameTableSortHeader("frameType", "Type")}${frameTableSortHeader("pts", "PTS / DTS")}
      ${frameTableSortHeader("durationSeconds", "Duration")}${frameTableSortHeader("sizeBytes", "Size")}${frameTableSortHeader("bitrateBitsPerSecond", "Bitrate")}
      ${frameTableSortHeader("qindex", "Q")}${frameTableSortHeader("gopIndex", "GOP:Pos")}<th class="frame-table-static" scope="col">Refs</th><th class="frame-table-static" scope="col">OBUs</th>${frameTableSortHeader("diagnosticCount", "Diag")}
    </tr></thead><tbody>${rows || `<tr><td colspan="11" class="frame-table-empty">No matching frames</td></tr>`}</tbody></table></div>
    ${localPager}${snapshotPager}
  </div>`;

  const form = elements.viewportContent.querySelector("[data-frame-table-filter]");
  form?.addEventListener("submit", (event) => {
    event.preventDefault();
    const values = new FormData(form);
    state.frameTableFilters = Object.fromEntries(
      Object.keys(DEFAULT_FRAME_TABLE_FILTERS).map((key) => [key, String(values.get(key) ?? (key === "frameType" || key === "diagnostic" ? "all" : ""))]),
    );
    state.frameTablePage = 0;
    renderFrameTable();
  });
  elements.viewportContent.querySelector("[data-frame-filter-reset]")?.addEventListener("click", () => {
    state.frameTableFilters = { ...DEFAULT_FRAME_TABLE_FILTERS };
    state.frameTablePage = 0;
    renderFrameTable();
  });
  elements.viewportContent.querySelectorAll("[data-frame-table-sort]").forEach((button) => {
    button.addEventListener("click", () => {
      const key = button.dataset.frameTableSort;
      state.frameTableSort = state.frameTableSort.key === key
        ? { key, direction: state.frameTableSort.direction === "ascending" ? "descending" : "ascending" }
        : { key, direction: "ascending" };
      state.frameTablePage = 0;
      renderFrameTable();
    });
  });
  elements.viewportContent.querySelectorAll("[data-frame-table-page]").forEach((button) => {
    button.addEventListener("click", () => {
      state.frameTablePage += button.dataset.frameTablePage === "next" ? 1 : -1;
      renderFrameTable();
    });
  });
  elements.viewportContent.querySelectorAll("[data-frame-snapshot-page]").forEach((button) => {
    button.addEventListener("click", () => {
      const delta = button.dataset.frameSnapshotPage === "next" ? snapshotPage.limit : -snapshotPage.limit;
      void loadSnapshotPage("frames", Math.max(0, snapshotPage.offset + delta));
    });
  });
  elements.viewportContent.querySelectorAll("[data-frame-export]").forEach((button) => {
    button.addEventListener("click", () => exportFilteredFrameTable(button.dataset.frameExport));
  });
  elements.viewportContent.querySelectorAll("[data-frame-table-row]").forEach((row) => {
    const activate = () => {
      const frameId = Number(row.dataset.frameTableRow);
      if (state.snapshotOnly) {
        const record = frameTableSourceRows().find((candidate) => candidate.frameId === frameId)?.snapshotRecord;
        if (!record) return;
        state.selectedFrameId = frameId;
        state.snapshotSelection = { record, collection: "frames" };
        inspectSnapshotRecord(record, "frames");
        renderFrameTable();
      } else selectFrame(frameId);
    };
    row.addEventListener("click", activate);
    row.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      activate();
    });
  });
  bindRovingNavigation(elements.viewportContent, "[data-frame-table-row]", "vertical");
}

function exportFilteredFrameTable(format) {
  const rows = filteredFrameTableRows().map(({ snapshotRecord, ...row }) => row);
  const stem = state.file?.name?.replace(/\.[^.]+$/, "") || "analysis";
  const scope = state.snapshotOnly ? "snapshot-page" : "filtered";
  if (format === "json") {
    downloadBlob(new Blob([`${JSON.stringify(rows, null, 2)}\n`], { type: "application/json" }), `${stem}.frames.${scope}.json`);
  } else {
    downloadBlob(new Blob([`${frameTableCsvRows(rows).join("\n")}\n`], { type: "text/csv" }), `${stem}.frames.${scope}.csv`);
  }
  showToast(`Exported ${rows.length} ${state.snapshotOnly ? "batch" : "filtered"} frames`);
}

async function loadTimelineThumbnails() {
  if (!hasMediaSource() || !state.report?.frames?.length) return;
  const controller = replaceController("thumbnails");
  const isLazy = Boolean(state.report.lazyWindow?.enabled);
  const count = isLazy
    ? Math.min(state.report.lazyWindow.loadedFrames ?? 30, 30)
    : Math.min(state.report.frames.length, 60);
  try {
    const response = await fetch(mediaFetchUrl(`/api/thumbnails?count=${count}&width=144${isLazy ? "" : `&totalFrames=${state.report.frames.length}`}`, isLazy ? { windowId: "w0" } : {}), {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: mediaFetchBody(),
      signal: controller.signal,
    });
    if (!response.ok || state.controllers.get("thumbnails") !== controller) return;
    const payload = await response.json();
    if (state.controllers.get("thumbnails") !== controller) return;
    const thumbnailFrames = presentationOrderedFrames(
      isLazy ? state.report.frames.filter((frame) => frame.windowId === "w0") : state.report.frames,
      reportCodec(),
    );
    for (const item of payload?.thumbnails ?? []) {
      if (Number.isInteger(item?.index) && typeof item?.dataUrl === "string") {
        state.thumbnails.set(thumbnailFrames?.[item.index]?.frameId ?? item.index, item.dataUrl);
      }
    }
    applyTimelineThumbnails();
  } catch {
    // Thumbnails are progressive visual enhancement; ignore cancellation or errors.
  } finally {
    if (state.controllers.get("thumbnails") === controller) state.controllers.delete("thumbnails");
  }
}

function frameThumbnailUrl(frame) {
  if (state.thumbnails.has(frame.frameId)) return state.thumbnails.get(frame.frameId);
  const framePicture = pictureStateIndex()?.frames.get(frame.frameId)?.picture;
  const previewIndex = framePicture?.previewIndex ?? framePicture?.previewFrameId ?? frame.decodeIndex;
  if (previewIndex == null) return null;
  if (!["h264", "hevc"].includes(reportCodec()) && state.thumbnails.has(previewIndex)) {
    return state.thumbnails.get(previewIndex);
  }
  const previewCacheKey = framePicture?.obuId != null ? `picture:${framePicture.obuId}` : frame.frameId;
  const readyPreview = state.previews.get(previewCacheKey);
  if (readyPreview?.status === "ready") return readyPreview.url;
  return null;
}

function applyTimelineThumbnails() {
  if (!state.report?.frames?.length) return;
  const frameById = new Map(state.report.frames.map((frame) => [frame.frameId, frame]));
  elements.timeline.querySelectorAll("[data-frame-id]").forEach((button) => {
    const frame = frameById.get(Number(button.dataset.frameId));
    if (!frame) return;
    const thumb = frameThumbnailUrl(frame);
    if (thumb) {
      button.classList.add("has-thumb");
      button.style.setProperty("--thumb", `url("${thumb}")`);
    }
  });
}

function renderTimeline() {
  const { report } = state;
  const codec = reportCodec(report);
  state.timelineCleanup?.();
  elements.timeline.parentElement?.querySelector(".frame-reference-map")?.remove();
  updateFrameNavigation();
  if (report.frames.length === 0) {
    elements.timeline.innerHTML = `<div class="timeline-empty">Raw OBU streams have no container frame timeline</div>`;
    return;
  }
  const statisticPoints = new Map(
    (report.frameStatistics?.points ?? []).map((point) => [point.frameId, point]),
  );
  const pictureIndex = pictureStateIndex();
  const presentationPositions = new Map((presentationOrderedFrames(report.frames, codec) ?? [])
    .map((frame, index) => [frame.frameId, index]));
  const selectedIndex = Math.max(0, report.frames.findIndex(({ frameId }) => frameId === state.selectedFrameId));
  const windowStart = Math.max(0, Math.min(selectedIndex - 30, report.frames.length - 80));
  const selectedFrame = report.frames[selectedIndex];
  const referenceState = referenceStateFor(selectedFrame.frameId);
  const summary = referenceState?.summary ?? displayedFrameSummary(report, selectedFrame);
  const usage = !summary.showExistingFrame && overlaySupportsFeature("motion-vector")
    ? referenceBlockUsage(selectedPictureOverlay(selectedFrame.frameId)?.blocks, codec) : null;
  const { targets, unresolvedSlots } = frameReferenceTargets(report, selectedFrame, summary);
  const visibleIds = new Set(report.frames.slice(windowStart, windowStart + 80).map((frame) => frame.frameId));
  for (const target of targets) visibleIds.add(target.frameId);
  const timelineFrames = report.frames.filter((frame) => visibleIds.has(frame.frameId));
  elements.timeline.innerHTML = `<div class="timeline-track"><div class="timeline-cards">${timelineFrames
    .map((frame) => {
      const hasDiagnostic = diagnosticsForFrame(frame.frameId).some(({ severity }) => severity === "error" || severity === "fatal" || severity === "warning");
      const frameType = displayedFrameSummary(report, frame)?.frameTypeName?.replace("_FRAME", "") ?? "FRAME";
      const packetPictures = pictureIndex?.frames.get(frame.frameId)?.packetPictures ?? [];
      const picTag = packetPictures.length > 1 ? ` · ${packetPictures.length}p` : "";
      const references = [...new Set(displayedFrameSummary(report, frame)?.referenceFrameIds?.filter((id) => id !== null) ?? [])];
      const relation = references.length ? `Refs: ${references.map((id) => `F${id}`).join(", ")}` : "Intra";
      const active = frame.frameId === state.selectedFrameId;
      const referenceTone = referenceUsageTone(referenceState?.bindings?.filter((entry) => entry.frameId === frame.frameId), usage);
      const point = statisticPoints.get(frame.frameId);
      const timing = point?.durationSeconds === null || point?.durationSeconds === undefined
        ? "" : ` · ${formatDuration(point.durationSeconds)}`;
      const bitrate = point?.bitrateBitsPerSecond === null || point?.bitrateBitsPerSecond === undefined
        ? "" : ` · ${formatBitrate(point.bitrateBitsPerSecond)}`;
      const thumb = frameThumbnailUrl(frame);
      const thumbAttr = thumb ? ` data-css-thumb="${escapeHtml(thumb)}"` : "";
      return `<button type="button" class="frame-card ${thumb ? "has-thumb" : ""} ${active ? "active" : ""} ${targets.some((target) => target.frameId === frame.frameId) ? "is-reference" : ""} ${referenceTone ? `reference-${referenceTone}` : ""} ${hasDiagnostic ? "error" : ""} ${point?.keyframe ? "keyframe" : ""}" data-frame-id="${frame.frameId}" aria-pressed="${active}" tabindex="${active ? 0 : -1}"${thumbAttr} title="${escapeHtml(`Packet F${frame.decodeIndex} · PTS ${frame.timestamp}${timing} · ${relation}${bitrate}${packetPictures.length > 1 ? ` · ${packetPictures.length} coded pictures` : ""}${hasDiagnostic ? " · Issues found" : ""}`)}"><b>D${frame.decodeIndex} · ${escapeHtml(frameType)}</b><span>${presentationPositions.has(frame.frameId) ? `P${presentationPositions.get(frame.frameId)} · ` : ""}${formatBytes(frame.declaredSize)}${picTag}${hasDiagnostic ? " · !" : ""}</span></button>`;
    })
    .join("")}</div><svg class="timeline-reference-arcs" preserveAspectRatio="none" aria-label="Reference candidate packets"></svg></div>`;
  applyDataStyles(elements.timeline);
  elements.timeline.querySelectorAll("[data-frame-id]").forEach((button) => {
    button.addEventListener("click", () => selectFrame(Number(button.dataset.frameId)));
  });
  bindRovingNavigation(elements.timeline, "[data-frame-id]", "horizontal");
  const referenceMap = document.createElement("div");
  referenceMap.className = "frame-reference-map";
  referenceMap.setAttribute("aria-label", "Selected frame reference relationships");
  const namedBindings = codecReferenceBindings(referenceState, codec);
  const dpbSlotCount = referenceState?.summary?.dpbSlotCount ?? (codec === "av1" || codec === "vp9" ? 8 : 0);
  const referenceTableTitle = codec === "av1" ? "Named references · 7 fixed entries"
    : codec === "vp9" ? "Prediction references · LAST / GOLDEN / ALTREF"
      : "Reference lists · active entries";
  const pictureLink = (picture, frameId) => {
    if (!picture) return frameId == null ? "Empty / unknown" : escapeHtml(pictureLabel(null, { frameId }));
    const label = escapeHtml(pictureLabel(picture, { compact: true }));
    const dpbDescription = picture.dpb ? `${picture.dpb.poc != null ? ` · POC ${picture.dpb.poc}` : ""}${picture.dpb.referenceType ? ` · ${picture.dpb.referenceType}` : ""}` : "";
    const description = `${pictureLabel(picture)} · Header ${codecUnitLabel(codec)} ${picture.obuId ?? "?"}${dpbDescription}${samePacketReference(picture, referenceState) ? " · same packet, different picture" : ""}`;
    const view = picture.previewFrameId == null ? `<span title="${escapeHtml(`${description} · Preview unavailable`)}">${label}</span>`
      : `<button class="dpb-picture-link" type="button" data-reference-frame="${picture.previewFrameId}" title="${escapeHtml(`${description} · View in F${picture.previewFrameId}`)}">${label}</button>`;
    return `${view}<small>${picture.dpb?.poc != null ? `POC ${picture.dpb.poc} · ` : ""}${picture.dpb?.referenceType ? `${escapeHtml(picture.dpb.referenceType)} · ` : ""}Header ${codecUnitLabel(codec)} ${picture.obuId ?? "?"}</small>`;
  };
  const usageCell = (entry) => {
    if (!usage || entry.status !== "mapped") return "—";
    if (usage.listCounts) {
      const list = entry.direction === "backward" ? "L1" : "L0";
      return `${usage.listCounts[entry.direction === "backward" ? 1 : 0]} ${list} blocks<small>Exact picture usage unavailable</small>`;
    }
    const count = usage.counts[entry.reference] ?? 0;
    const value = usage.unknownBlocks ? count ? `≥${count}` : "?" : count ? String(count) : "0 · unused";
    return `${value}${count ? `<small class="reference-use-label">${entry.direction === "backward" ? "BWD" : "FWD"} · used</small>` : ""}`;
  };
  const usageNote = summary.showExistingFrame ? "Displays an already decoded picture; no new prediction blocks."
    : usage?.listCounts ? `Prediction blocks: ${usage.listCounts[0]} L0 / ${usage.listCounts[1]} L1. L0/L1 arrows come from the slice reference lists; block-level counts do not identify one exact picture within each list.`
      : usage ? `Usage: ${usage.interBlocks} inter / ${usage.totalBlocks} luma blocks. ${usage.unknownBlocks ? `${usage.unknownBlocks} blocks have unknown reference usage. ` : ""}Compound blocks count toward both references.`
        : ["h264", "hevc"].includes(codec) ? "Arrows and DPB entries are resolved from slice headers and reference-picture-set state. Block-level usage is unavailable."
          : "Block usage unavailable.";
  const referenceLegend = ["h264", "hevc"].includes(codec)
    ? `<span class="reference-forward">● L0 reference list</span><span class="reference-backward">● L1 reference list</span><span>Solid = confirmed block usage; dashed = header dependency</span>`
    : `<span class="reference-forward" title="Forward reference group">● FWD used</span><span class="reference-backward" title="Backward reference group">● BWD used</span><span>Dashed outline = selected mapping, not block usage</span>`;
  referenceMap.innerHTML = `<details class="reference-state-panel"${state.referenceStateOpen ? " open" : ""}><summary>References &amp; DPB · selected F${selectedFrame.decodeIndex}${unresolvedSlots.length ? ` · ${unresolvedSlots.length} unresolved` : ""}</summary>
    <p class="reference-context">${escapeHtml(currentPictureDescription(referenceState))}${summary.picOrderCnt != null ? ` POC ${summary.picOrderCnt}.` : ""}</p>
    <p class="reference-usage-legend">${referenceLegend}</p>
    <div class="reference-tables"><section><h4>${escapeHtml(referenceTableTitle)}</h4><table><thead><tr><th>Reference</th><th>DPB mapping</th><th>Prediction</th></tr></thead><tbody>${namedBindings.length ? namedBindings.map((entry) => `<tr data-named-reference="${entry.reference ?? entry.name}" class="${usage?.counts?.[entry.reference] && entry.status === "mapped" ? `reference-used reference-${entry.direction}` : ""}"><td>${entry.status === "mapped" ? `<button class="reference-name" type="button" data-reference-binding="${entry.reference ?? entry.name}" data-reference-slot="${entry.slot}" aria-pressed="false">${entry.name}</button>` : `<span class="reference-name">${entry.name}</span>`}${entry.reference != null ? `<small>${predictionReferenceLabel(entry.reference, codec)}</small>` : ""}</td><td>${entry.slot == null ? entry.status === "not-applicable" ? "Not used" : "Unresolved" : `→ DPB[${entry.slot}]`}</td><td>${usageCell(entry)}</td></tr>`).join("") : `<tr><td colspan="3">No temporal reference for this intra / random-access picture.</td></tr>`}</tbody></table></section>
    <section><h4>DPB · ${dpbSlotCount} storage slots</h4><table><thead><tr><th>Slot</th><th>Before decode</th><th>After decode</th></tr></thead><tbody>${Array.from({ length: dpbSlotCount }, (_, slot) => {
      const before = referenceState?.before?.[slot], after = referenceState?.after?.[slot];
      const refreshed = Number.isInteger(summary.refreshFrameFlags) && Boolean(summary.refreshFrameFlags & (1 << slot));
      const unchanged = !refreshed && before && after && before.frameId === after.frameId && before.dpb?.poc === after.dpb?.poc;
      const tone = referenceUsageTone(namedBindings.filter((entry) => entry.slot === slot), usage);
      const usedLabel = tone === "mixed" ? "FWD + BWD used" : tone === "backward" ? "BWD used" : "FWD used";
      return `<tr data-dpb-row="${slot}" class="${refreshed ? "dpb-refreshed" : ""} ${tone ? `reference-used reference-${tone}` : ""}"><td><button class="dpb-slot" type="button" data-dpb-slot="${slot}" aria-pressed="false">DPB[${slot}]</button>${tone ? `<small class="reference-use-label">${usedLabel}</small>` : ""}</td><td>${pictureLink(before, before?.frameId)}</td><td>${unchanged ? `<span class="dpb-unchanged">Unchanged</span>` : `${refreshed ? '<span class="dpb-refresh-label">↻ Updated</span>' : ""}${pictureLink(after, after?.frameId)}`}</td></tr>`;
    }).join("")}</tbody></table></section></div>
    <output class="dpb-focus-readout" data-dpb-focus="" aria-live="polite">${summary.showExistingFrame ? "Display source · no new prediction" : "Select a reference or DPB slot to inspect its picture mapping."}</output>
    <p class="reference-note">${escapeHtml(usageNote)}</p></details>`;
  elements.timeline.after(referenceMap);
  const referenceDetails = referenceMap.querySelector(".reference-state-panel");
  referenceDetails?.addEventListener?.("toggle", () => {
    state.referenceStateOpen = Boolean(referenceDetails.open);
  });
  referenceMap.querySelectorAll("[data-reference-frame]").forEach((button) => button.addEventListener("click", () => selectFrame(Number(button.dataset.referenceFrame))));
  const highlightDpb = (slot, scroll = false) => {
    const aliases = namedBindings.filter((entry) => entry.slot === slot);
    referenceMap.querySelectorAll("[data-reference-binding]").forEach((button) => {
      const active = Number(button.dataset.referenceSlot) === slot;
      button.setAttribute("aria-pressed", String(active));
      button.closest?.("tr")?.classList.toggle("dpb-linked", active);
    });
    referenceMap.querySelectorAll("[data-dpb-slot]").forEach((button) => {
      const active = Number(button.dataset.dpbSlot) === slot;
      button.setAttribute("aria-pressed", String(active));
      button.closest?.("tr")?.classList.toggle("dpb-linked", active);
      if (active && scroll) button.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    const focus = referenceMap.querySelector("[data-dpb-focus]");
    if (focus) focus.textContent = `Selected mapping: ${summary.showExistingFrame && summary.frameToShowMapIdx === slot ? "Display source (show_existing_frame)" : aliases.length ? aliases.map((entry) => entry.name).join(" / ") : "No named reference"} → DPB[${slot}] → ${pictureLabel(referenceState?.before?.[slot])} (before decode)`;
  };
  referenceMap.querySelectorAll("[data-reference-binding]").forEach((button) => button.addEventListener("click", () => highlightDpb(Number(button.dataset.referenceSlot), true)));
  referenceMap.querySelectorAll("[data-dpb-slot]").forEach((button) => button.addEventListener("click", () => highlightDpb(Number(button.dataset.dpbSlot))));
  const initialBinding = namedBindings.find((entry) => entry.slot != null && usage?.counts[entry.reference] > 0) ?? namedBindings.find((entry) => entry.slot != null);
  if (summary.showExistingFrame && Number.isInteger(summary.frameToShowMapIdx)) highlightDpb(summary.frameToShowMapIdx);
  else if (initialBinding) highlightDpb(initialBinding.slot);
  elements.timeline.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  const track = elements.timeline.querySelector(".timeline-track");
  const svg = elements.timeline.querySelector(".timeline-reference-arcs");
  const drawArrows = () => {
    if (!track || !svg) return;
    const bounds = track.getBoundingClientRect();
    const center = (frameId) => { const rect = elements.timeline.querySelector(`[data-frame-id="${frameId}"]`)?.getBoundingClientRect(); return rect ? rect.left - bounds.left + rect.width / 2 : NaN; };
    const directionalTargets = referenceTimelineTargets(targets, referenceState, usage);
    const arcs = timelineReferenceArcs(center(selectedFrame.frameId), directionalTargets.map((target) => {
      const siblings = directionalTargets.filter((entry) => entry.frameId === target.frameId);
      const offset = target.frameId === selectedFrame.frameId ? 0 : (siblings.indexOf(target) - (siblings.length - 1) / 2) * 10;
      return { ...target, x: center(target.frameId) + offset };
    }), bounds.width);
    svg.setAttribute("viewBox", `0 0 ${bounds.width} 80`);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.innerHTML = `<defs>${["forward", "backward", "unknown", "display"].map((direction) => `<marker id="timeline-ref-${direction}" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto"><path d="M0 0 L7 3.5 L0 7 Z" fill="var(--reference-${direction})"/></marker>`).join("")}</defs>${arcs.map((arc, index) => {
      const { bindings, used, verified, direction, listUsed } = arc;
      const status = summary.showExistingFrame ? "display source" : used ? "used by blocks" : listUsed ? `${direction === "backward" ? "L1" : "L0"} prediction present; exact picture usage unavailable` : verified ? "unused candidate" : "header dependency; usage unknown";
      const pictures = [...new Set(bindings.map((entry) => pictureLabel(entry.picture, { frameId: entry.frameId })))].join("; ");
      const group = ["h264", "hevc"].includes(codec) ? (direction === "backward" ? "L1" : "L0") : { forward: "FWD", backward: "BWD", display: "SHOW", unknown: "?" }[direction];
      const label = `F${arc.frame.decodeIndex} · ${group}${arc.frameId === selectedFrame.frameId ? " · other picture" : ""}`;
      const routes = bindings.map((entry) => `${entry.listName ?? REFERENCE_NAMES[entry.reference - 1] ?? "Display"} → DPB[${entry.slot}]`);
      return `<g data-reference-direction="${direction}" data-reference-target="${arc.frameId}"><title>${escapeHtml(`${pictures || label}: ${status}; ${group} group; ${routes.join(", ")}`)}</title><path d="${arc.path}" fill="none" stroke="var(--reference-${direction})" stroke-width="${used ? 2 : 1}"${used ? "" : ' stroke-dasharray="4 3"'} marker-end="url(#timeline-ref-${direction})"/><text x="${arc.end + 6}" y="${22 + index * 8}" fill="var(--reference-${direction})" font-size="10">${escapeHtml(label)}</text></g>`;
    }).join("")}${arcs.length ? "" : `<text x="12" y="25" fill="var(--muted)" font-size="11">${isIntraFrameType(summary.frameTypeName) ? "Intra frame · no temporal dependencies" : "No resolved temporal dependencies"}</text>`}`;
  };
  const arrowFrame = typeof requestAnimationFrame === "function" ? requestAnimationFrame(drawArrows) : null;
  const observer = track && typeof ResizeObserver !== "undefined" ? new ResizeObserver(drawArrows) : null;
  if (observer) observer.observe(track);
  state.timelineCleanup = () => { observer?.disconnect(); if (arrowFrame != null) cancelAnimationFrame(arrowFrame); };
}

function pictureStateIndex() {
  if (!state.report) return null;
  if (!state.referenceStateCache.has(state.report)) state.referenceStateCache.set(state.report, buildPictureStateIndex(state.report));
  return state.referenceStateCache.get(state.report);
}

function referenceStateFor(frameId) {
  const index = pictureStateIndex();
  const selected = frameId === state.selectedFrameId ? index?.obus.get(selectedObu()?.obuId) : null;
  return selected?.frameId === frameId ? selected : index?.frames.get(frameId) ?? null;
}

async function ensureStoredBlockOverlay(frameId) {
  if (!state.blockOverlaySnapshotId || state.overlay?.frames?.some((frame) => frame.frameId === frameId)) return;
  const existing = state.storedBlockFrames.get(frameId);
  if (existing) return existing;
  const task = (async () => {
    const id = state.blockOverlaySnapshotId;
    const frameResponse = await fetch(`/api/block-overlays/${id}/frames?offset=${frameId}&limit=1`);
    if (!frameResponse.ok) throw new Error(`Stored block frame lookup failed (${frameResponse.status})`);
    const framePage = await frameResponse.json();
    const descriptor = framePage.records?.find((frame) => frame.frameId === frameId);
    if (!descriptor) return null;
    const blocks = [];
    for (let offset = 0; offset < descriptor.blockCount; offset += 10_000) {
      const response = await fetch(`/api/block-overlays/${id}/blocks?offset=${descriptor.blockStart + offset}&limit=${Math.min(10_000, descriptor.blockCount - offset)}`);
      if (!response.ok) throw new Error(`Stored block loading failed (${response.status})`);
      const page = await response.json();
      blocks.push(...page.records.map(({ frameId: recordFrameId, ...block }) => block));
    }
    const summary = state.report.frames.find((frame) => frame.frameId === frameId)?.headerSummary ?? {};
    const overlay = {
      frameId,
      width: summary.codedWidth ?? summary.frameWidth,
      height: summary.codedHeight ?? summary.frameHeight,
      frameType: summary.frameTypeName,
      baseQp: summary.baseQp ?? summary.baseQIdx ?? null,
      qpMax: reportCodec() === "av1" ? 255 : 51,
      features: state.report.blockInspection?.features ?? [],
      blocks,
    };
    if (state.blockOverlaySnapshotId !== id) return null;
    state.overlay ??= { frames: [] };
    state.overlay.frames.push(overlay);
    if (state.view === "frame" && state.selectedFrameId === frameId) renderFramePreview();
    return overlay;
  })();
  state.storedBlockFrames.set(frameId, task);
  try {
    return await task;
  } catch (error) {
    state.storedBlockFrames.delete(frameId);
    showToast(`Block overlay loading failed: ${error.message}`);
    return null;
  }
}

function dynamicBlockCacheKey(codec, requestFrameIndex, windowId = null) {
  return `${codec}:${windowId ?? "base"}:${requestFrameIndex}`;
}

function selectedPictureOverlay(frameId) {
  const codec = reportCodec(state.report);
  const selected = referenceStateFor(frameId);
  // AV1 static overlays describe only the packet's newly coded displayed picture.
  // For non-AV1 codecs (e.g. VP9), dynamic native inspection snapshots per-DPB-slot
  // blocks and supports show_existing_frame directly.
  if (selected?.picture?.hidden || (codec === "av1" && selected?.summary?.showExistingFrame)) return null;
  if (codec === "av1" && selected && !selected.picture) return null;
  const displayed = pictureStateIndex()?.frames.get(frameId);
  if (displayed && selected?.obuId != null && displayed.obuId !== selected.obuId) return null;
  const staticOverlay = state.overlay?.frames?.find((frame) => frame.frameId === frameId) ?? null;
  if (staticOverlay) return staticOverlay;
  if (codec === "av1") return null;
  const target = picturePreviewTarget();
  if (target.frameId !== frameId || target.requestFrameIndex == null) return null;
  const dynamic = state.dynamicBlocks.get(dynamicBlockCacheKey(codec, target.requestFrameIndex, target.windowId));
  return dynamic?.status === "ready" ? dynamic.data : null;
}

async function ensureDynamicBlockOverlay(codec, requestFrameIndex, width, height, expectedCacheKey, windowId = null) {
  if (!["h264", "hevc", "vp9"].includes(codec) || !hasMediaSource() || requestFrameIndex == null) return;
  if ((state.health?.onDemandBlockInspectionCodecs?.[codec] ?? state.health?.blockInspectionCodecs?.[codec]) === false) return;
  const key = dynamicBlockCacheKey(codec, requestFrameIndex, windowId);
  const existing = state.dynamicBlocks.get(key);
  if (existing && (existing.status === "loading" || existing.status === "ready" || existing.status === "error")) {
    return;
  }
  state.dynamicBlocks.set(key, { status: "loading" });
  const controller = replaceController("block-inspect");
  try {
    const query = mediaFetchUrl(
      `/api/block-inspect?frame=${requestFrameIndex}&codec=${encodeURIComponent(codec)}&width=${width}&height=${height}`,
      { windowId },
    );
    const response = await fetch(query, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: mediaFetchBody(),
      signal: controller.signal,
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw new Error(failure.error ?? `HTTP ${response.status}`);
    }
    const data = await response.json();
    if (state.controllers.get("block-inspect") !== controller) return;
    if (Array.isArray(data.blocks) && data.blocks.length > 0) {
      state.dynamicBlocks.set(key, { status: "ready", data });
    } else {
      state.dynamicBlocks.set(key, { status: "error", message: "No coding blocks exported for this frame" });
    }
  } catch (error) {
    if (state.controllers.get("block-inspect") !== controller) return;
    if (error.name === "AbortError") state.dynamicBlocks.delete(key);
    else state.dynamicBlocks.set(key, { status: "error", message: error.message });
  } finally {
    if (state.controllers.get("block-inspect") === controller) state.controllers.delete("block-inspect");
  }
  if (state.view === "frame" && picturePreviewTarget().cacheKey === expectedCacheKey) {
    renderFramePreview();
  }
}

function picturePreviewTarget() {
  const frameId = state.selectedFrameId;
  const { frame, windowId, localPreviewIndex } = frameMediaLocation(frameId);
  const windowLoaded = frame?.windowLoaded !== false;
  const referenceState = referenceStateFor(frameId);
  const picture = referenceState?.picture;
  const resolvedPreviewIndex = referenceState?.displayPreviewIndex != null
    ? referenceState.displayPreviewIndex
    : picture
      ? (picture.previewIndex !== undefined ? picture.previewIndex : picture.previewFrameId)
      : (referenceState?.obuId != null ? null : frameId);
  const requestFrameIndex = (state.mediaSessionId && windowId && localPreviewIndex !== null)
    ? localPreviewIndex
    : resolvedPreviewIndex;
  const baseCacheKey = referenceState?.summary?.showExistingFrame
    ? `show-existing:${frameId}:${resolvedPreviewIndex}`
    : (picture?.obuId != null ? `picture:${picture.obuId}` : frameId);
  const cacheKey = windowId ? `${windowId}:${baseCacheKey}` : baseCacheKey;
  return { frameId, referenceState, picture, windowId, windowLoaded,
    cacheKey,
    previewIndex: resolvedPreviewIndex,
    requestFrameIndex,
    label: picture ? `${pictureLabel(picture)} · Header ${codecUnitLabel(reportCodec())} ${picture.obuId ?? "?"}` : `Frame ${frameId}` };
}

function selectPicture(obuId) {
  const selected = pictureStateIndex()?.obus.get(obuId);
  if (!selected || selected.frameId !== state.selectedFrameId) return;
  abortOperations("preview", "luma");
  state.selection = { kind: "obu", id: obuId };
  state.selectedBlock = null;
  renderTimeline();
  renderStructure();
  renderSelection();
}

function pictureControlsMarkup(target) {
  const pictures = target.referenceState?.packetPictures ?? [];
  const choices = pictures.length > 1 ? `<label>Picture <select id="preview-picture" aria-label="Picture within this packet">${pictures.map((picture) => `<option value="${picture.obuId}" ${picture.obuId === target.picture?.obuId ? "selected" : ""}>${picture.hidden ? `Hidden ${picture.hiddenIndex}` : "Shown"} · Header OBU ${picture.obuId}${picture.previewIndex === null || picture.previewIndex === undefined && picture.previewFrameId == null ? " · preview unavailable" : ""}</option>`).join("")}</select></label>` : "";
  return `<div class="preview-toolbar picture-toolbar">${choices}<span>${escapeHtml(target.label)}${target.picture?.hidden && target.picture.previewFrameId != null ? ` · Preview via F${target.picture.previewFrameId}` : ""}</span></div>`;
}

function bindPictureControl() {
  elements.viewportContent.querySelector("#preview-picture")?.addEventListener("change", (event) => selectPicture(Number(event.target.value)));
}

function previewZoomOptions() {
  const presets = [["fit", "Fit"], ["0.25", "25%"], ["0.5", "50%"], ["1", "100%"], ["2", "200%"], ["4", "400%"], ["8", "800%"], ["16", "1600%"]];
  const current = String(state.previewZoom);
  if (!presets.some(([value]) => value === current) && Number.isFinite(Number(current))) {
    presets.push([current, `${Number((Number(current) * 100).toFixed(1))}%`]);
  }
  return presets.map(([value, label]) => `<option value="${value}" ${current === value ? "selected" : ""}>${label}</option>`).join("");
}

function obuMatches(obu) {
  if (!state.filter) return true;
  const query = state.filter.toLowerCase();
  if (`${obu.type.name} ${obu.type.code} ${obu.obuId}`.includes(query)) return true;
  return state.report.syntaxNodes.some(
    (node) => node.obuId === obu.obuId && node.path.toLowerCase().includes(query),
  );
}

function obuButton(obu, pictureInfo = null) {
  const codec = reportCodec();
  const unitLabel = codecUnitLabel(codec);
  const active = state.selection?.kind === "obu" && state.selection.id === obu.obuId;
  const showPicRole = codec === "av1" || Boolean(obu.frameHeaderSummary);
  const picRole = !showPicRole
    ? ""
    : pictureInfo?.summary?.showExistingFrame
      ? " · Show Existing"
      : pictureInfo?.picture
        ? pictureInfo.picture.hidden ? ` · Hidden H${pictureInfo.picture.hiddenIndex}` : " · Shown"
        : "";
  return `<button type="button" role="option" aria-selected="${active}" tabindex="${active ? 0 : -1}" class="tree-item ${active ? "active" : ""}" data-obu-id="${obu.obuId}"><span class="node-icon">▣</span><span class="node-copy"><strong>${escapeHtml(humanType(obu.type))}${escapeHtml(picRole)}</strong><small>${escapeHtml(unitLabel)} ${obu.obuId} · ${escapeHtml(obu.syntaxStatus)}</small></span><span class="node-size">${obu.byteRange.length} B</span></button>`;
}

function renderStructure() {
  const { report } = state;
  const groups = [];
  const pictureIndex = pictureStateIndex();
  const selectedFrame = report.frames.find(({ frameId }) => frameId === state.selectedFrameId);
  const allFrames = state.showAllFrames || Boolean(state.filter) || !selectedFrame;
  elements.structureScopeLabel.textContent = state.filter ? "Search all frames" : allFrames ? "All frames" : `Frame ${selectedFrame.decodeIndex}`;
  const obuById = new Map(report.obus.map((obu) => [obu.obuId, obu]));
  if (report.frames.length) {
    for (const frame of allFrames ? report.frames : [selectedFrame]) {
      const frameObus = frame.obuIds
        .map((id) => obuById.get(id))
        .filter((obu) => obu && obuMatches(obu));
      if (frameObus.length === 0) continue;
      const packetPictures = pictureIndex?.frames.get(frame.frameId)?.packetPictures ?? [];
      const picSummary = packetPictures.length > 1 ? ` · ${packetPictures.length} pictures` : "";
      groups.push(`<section class="tree-group"><div class="tree-label">Frame ${frame.decodeIndex} · PTS ${escapeHtml(frame.timestamp)}${picSummary}</div>${frameObus.map((obu) => obuButton(obu, pictureIndex?.obus.get(obu.obuId) ?? null)).join("")}</section>`);
    }
  } else {
    const obus = report.obus.filter(obuMatches);
    if (obus.length) groups.push(`<section class="tree-group"><div class="tree-label">Raw ${escapeHtml(codecUnitLabel(reportCodec(report)))} sequence</div>${obus.map((obu) => obuButton(obu)).join("")}</section>`);
  }
  elements.structureTree.innerHTML = groups.join("") || `<div class="panel-empty compact"><span class="empty-icon">⌕</span><p>No matching units or fields</p></div>`;
  elements.structureTree.querySelectorAll("[data-obu-id]").forEach((button) => {
    button.addEventListener("click", () => {
      const id = Number(button.dataset.obuId);
      const obu = obuById.get(id);
      state.selection = { kind: "obu", id };
      abortOperations("preview", "luma");
      if (obu?.frameId !== null && obu?.frameId !== undefined && obu.frameId !== state.selectedFrameId) {
        state.selectedFrameId = obu.frameId;
        abortOperations("preview", "luma", "compare", "compare-preview");
      }
      state.selectedBlock = null;
      renderTimeline();
      renderStructure();
      renderSelection();
    });
  });
  const structureItems = elements.structureTree.querySelectorAll("[data-obu-id]");
  if (structureItems.length > 0 && ![...structureItems].some(({ tabIndex }) => tabIndex === 0)) {
    structureItems[0].tabIndex = 0;
  }
  bindRovingNavigation(elements.structureTree, "[data-obu-id]", "vertical");
  elements.structureTree.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

function selectedObu() {
  if (!state.report || !state.selection) return null;
  if (state.selection.kind === "obu") return state.report.obus.find(({ obuId }) => obuId === state.selection.id);
  const node = state.report.syntaxNodes.find(({ nodeId }) => nodeId === state.selection.id);
  return state.report.obus.find(({ obuId }) => obuId === node?.obuId);
}

function selectedNode() {
  if (state.selection?.kind !== "syntax") return null;
  return state.report.syntaxNodes.find(({ nodeId }) => nodeId === state.selection.id);
}

function renderSelection() {
  const obu = selectedObu();
  const node = selectedNode();
  const unitLabel = codecUnitLabel(reportCodec());
  if (!obu) {
    elements.selectionChip.textContent = "No selection";
    elements.inspector.innerHTML = `<div class="panel-empty"><p>No available fields</p></div>`;
    renderViewport(null, null);
    return;
  }
  elements.selectionChip.textContent = state.selectedBlock
    ? `Block ${state.selectedBlock.blockId} · ${state.selectedBlock.width}×${state.selectedBlock.height}`
    : node ? node.path : `${unitLabel} ${obu.obuId} / ${humanType(obu.type)}`;
  renderViewport(obu, node);
  renderInspector(obu, node, state.selectedBlock);
}

function byteClasses(index, obu, node) {
  const classes = ["hex-byte"];
  const hasBitRange = Number.isFinite(node?.bitRange?.startBit) && Number.isFinite(node?.bitRange?.lengthBits);
  const nodeStart = hasBitRange ? Math.floor(node.bitRange.startBit / 8) : null;
  const nodeEnd = hasBitRange ? Math.ceil((node.bitRange.startBit + node.bitRange.lengthBits) / 8) : null;
  const selectedStart = nodeStart ?? node?.byteRange?.start ?? obu.byteRange.start;
  const selectedEnd = nodeEnd ?? (node?.byteRange ? node.byteRange.start + node.byteRange.length : obu.byteRange.start + obu.byteRange.length);
  if (index >= selectedStart && index < selectedEnd) classes.push("selected");
  if (index >= obu.headerRange.start && index < obu.headerRange.start + obu.headerRange.length) classes.push("header");
  return classes.join(" ");
}

function decodeBase64ToUint8Array(base64) {
  if (!base64) return new Uint8Array(0);
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

async function loadSessionBytes(cacheKey, windowId, start, length) {
  if (!state.mediaSessionId) return;
  const existing = state.sessionBytesCache.get(cacheKey);
  if (existing && (existing.status === "loading" || existing.status === "ready")) return;
  state.sessionBytesCache.set(cacheKey, { status: "loading" });
  const controller = replaceController("session-bytes");
  try {
    const query = mediaFetchUrl(`/api/session-bytes?start=${start}&length=${length}`, { windowId });
    const response = await fetch(query, { signal: controller.signal });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw new Error(failure.error ?? `HTTP ${response.status}`);
    }
    const payload = await response.json();
    if (state.controllers.get("session-bytes") !== controller) return;
    state.sessionBytesCache.set(cacheKey, {
      status: "ready",
      start: payload.start,
      totalSize: payload.totalSize,
      bytes: decodeBase64ToUint8Array(payload.bytesBase64),
    });
  } catch (error) {
    if (state.controllers.get("session-bytes") !== controller) return;
    if (error.name === "AbortError") state.sessionBytesCache.delete(cacheKey);
    else state.sessionBytesCache.set(cacheKey, { status: "error", message: error.message });
  } finally {
    if (state.controllers.get("session-bytes") === controller) state.controllers.delete("session-bytes");
  }
  if (state.view === "hex") {
    const obu = selectedObu();
    if (obu) {
      elements.viewportContent.innerHTML = renderHex(obu, selectedNode());
      applyDataStyles(elements.viewportContent);
      renderInspector(obu, selectedNode(), state.selectedBlock);
    }
  }
}

function renderHexRows(readByte, totalLength, rowStart, rowEnd, obu, node, truncatedNotice = "") {
  const rows = [];
  for (let offset = rowStart; offset < rowEnd; offset += 16) {
    const cells = [];
    let ascii = "";
    for (let column = 0; column < 16; column += 1) {
      const index = offset + column;
      const byte = index < totalLength ? readByte(index) : null;
      if (byte !== null && byte !== undefined) {
        cells.push(`<span class="${byteClasses(index, obu, node)}">${byte.toString(16).padStart(2, "0")}</span>`);
        ascii += byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : ".";
      } else {
        cells.push("<span></span>");
        ascii += " ";
      }
    }
    rows.push(`<div class="hex-row"><span class="hex-offset">${offset.toString(16).padStart(8, "0")}</span>${cells.join("")}<span class="hex-ascii">${escapeHtml(ascii)}</span></div>`);
  }
  return `<div class="hex-view">${rows.join("")}${truncatedNotice}</div>`;
}

function renderHex(obu, node) {
  if (state.bytes && state.report?.source?.byteCoordinateSpace === "extracted-es") {
    const frame = state.report.frames.find((candidate) => candidate.frameId === obu.frameId);
    return `<div class="panel-empty"><p>Byte View uses extracted elementary-stream offsets for this container.</p><small>${frame?.sourceRange ? `Original packet range: ${formatRange(frame.sourceRange)}. ` : ""}NAL-level byte highlighting is unavailable because the original TS/FLV/AVI packet boundaries do not map one-to-one to the extracted stream.</small></div>`;
  }
  const maxHexSpan = 16 * 1024;
  const focusStart = Math.max(0, obu.byteRange.start - 16);
  const fullEnd = obu.byteRange.start + obu.byteRange.length + 16;
  const cappedEnd = Math.min(fullEnd, focusStart + maxHexSpan);
  const truncatedNotice = fullEnd > cappedEnd
    ? `<p class="metric-note">Showing first ${formatBytes(cappedEnd - focusStart)} of ${formatBytes(obu.byteRange.length)} for responsive inspection.</p>`
    : "";

  if (state.bytes) {
    const focusEnd = Math.min(state.bytes.length, cappedEnd);
    const rowStart = Math.floor(focusStart / 16) * 16;
    const rowEnd = Math.ceil(focusEnd / 16) * 16;
    return renderHexRows((idx) => state.bytes[idx], state.bytes.length, rowStart, rowEnd, obu, node, truncatedNotice);
  }
  if (!state.mediaSessionId) {
    return `<div class="preview-error">Hex dump unavailable<br><small>Load a media file to inspect raw bitstream bytes.</small></div>`;
  }
  const frameLoc = obu.frameId != null ? frameMediaLocation(obu.frameId) : { windowId: null };
  const windowId = obu.windowId ?? frameLoc.windowId ?? "w0";
  const rowStart = Math.floor(focusStart / 16) * 16;
  const rowEnd = Math.ceil(cappedEnd / 16) * 16;
  const length = Math.max(16, rowEnd - rowStart);
  const cacheKey = `${windowId}:${rowStart}:${length}`;
  const cached = state.sessionBytesCache.get(cacheKey);
  if (cached?.status === "ready") {
    const actualEnd = Math.min(rowEnd, Math.ceil((cached.start + cached.bytes.length) / 16) * 16);
    return renderHexRows(
      (idx) => {
        const rel = idx - cached.start;
        return rel >= 0 && rel < cached.bytes.length ? cached.bytes[rel] : null;
      },
      cached.totalSize,
      rowStart,
      Math.max(rowStart + 16, actualEnd),
      obu,
      node,
      truncatedNotice,
    );
  }
  if (cached?.status === "error") {
    return `<div class="preview-error">Failed to load byte slice<br><small>${escapeHtml(cached.message)}</small></div>`;
  }
  void loadSessionBytes(cacheKey, windowId, rowStart, length);
  return `<div class="preview-loading"><span class="spinner"></span><p>Loading bitstream bytes (${formatBytes(length)})…</p></div>`;
}

function renderFrameStatisticsSummary(statistics) {
  if (!statistics) return "";
  const gop = statistics.gop ?? {};
  const timingLabel = {
    explicit: "packet duration",
    inferred: "timestamp delta",
    "partially-defaulted": "partial fallback",
    unavailable: "unavailable",
  }[statistics.timingMode] ?? statistics.timingMode;
  const metrics = `<section class="metric-grid frame-statistics-metrics">
    <div class="metric"><span>Duration</span><b>${formatDuration(statistics.durationSeconds)}</b></div>
    <div class="metric"><span>Average bitrate</span><b>${formatBitrate(statistics.averageBitrateBitsPerSecond)}</b></div>
    <div class="metric"><span>Peak rolling bitrate</span><b>${formatBitrate(statistics.peakRollingBitrateBitsPerSecond)}</b></div>
    <div class="metric"><span>Average FPS</span><b>${statistics.averageFrameRate == null ? "—" : statistics.averageFrameRate.toFixed(3)}</b></div>
    <div class="metric"><span>GOPs</span><b>${gop.count ?? 0}</b></div>
    <div class="metric"><span>Average GOP length</span><b>${gop.averageLength === null || gop.averageLength === undefined ? "—" : gop.averageLength.toFixed(2)}</b></div>
  </section>`;
  const gopRows = (gop.records ?? []).slice(0, 20).map((record) => `<tr>
    <td>${record.index}</td><td>${record.startFrameId}–${record.endFrameId}</td>
    <td>${record.length}</td><td>${formatBytes(record.sizeBytes)}</td>
    <td>${formatDuration(record.durationSeconds)}</td>
    <td>${formatBitrate(record.averageBitrateBitsPerSecond)}</td>
  </tr>`).join("");
  const gopTable = gopRows ? `<details class="analysis-disclosure"><summary>GOP details · ${gop.count}</summary><section class="analysis-card gop-summary"><div class="statistics-table-scroll"><table><thead><tr><th>GOP</th><th>Frames</th><th>Length</th><th>Bytes</th><th>Duration</th><th>Bitrate</th></tr></thead><tbody>${gopRows}</tbody></table></div>${gop.recordsTruncated ? `<small>${gop.recordsTruncated} records truncated</small>` : ""}</section></details>` : "";
  const anomaly = statistics.anomalyCount > 0
    ? `<section class="analysis-card timing-warning"><header><h3>Timing quality</h3><span>${statistics.anomalyCount} anomalies</span></header><p>${escapeHtml(timingLabel)} · ${statistics.timedFrameCount}/${statistics.frameCount} timed frames · ${statistics.anomaliesTruncated ?? 0} anomaly records truncated</p></section>`
    : "";
  return `${metrics}${anomaly}${gopTable}`;
}

function computeCoefficientOfVariation(values) {
  if (!Array.isArray(values) || values.length < 2) return null;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  if (!(mean > 0)) return null;
  const variance = values.reduce((sum, value) => sum + ((value - mean) ** 2), 0) / values.length;
  return Math.sqrt(variance) / mean;
}

function analyzeRateControlProfile(report, statistics) {
  const codec = reportCodec(report);
  const nodes = Array.isArray(report?.syntaxNodes) ? report.syntaxNodes : [];
  const frames = Array.isArray(report?.frames) ? report.frames : [];

  let rateControlMode = "Unknown";
  let timingHrdSummary = "Not present";
  let quantizerLabel = "Base Q index";

  if (codec === "h264") {
    quantizerLabel = "Base QP";
    const rc = detectH264RateControl(report);
    rateControlMode = rc?.rateControlMode ?? "Unknown";
    const tags = [];
    if (rc?.timingInfo?.present) {
      if (Number.isFinite(rc.timingInfo.fps)) {
        tags.push(`${rc.timingInfo.fps.toFixed(2).replace(/\.00$/, "")} fps VUI`);
      } else {
        tags.push("VUI timing");
      }
      if (rc.timingInfo.fixedFrameRateFlag === 1) tags.push("CFR");
    }
    if (rc?.hrdPresent) {
      tags.push(rc.cbrFlag === 1 ? "HRD (CBR)" : "HRD");
    }
    timingHrdSummary = tags.length ? tags.join(" · ") : "Not present";
  } else if (codec === "hevc") {
    quantizerLabel = "Base QP";
    const rc = detectHevcRateControl(report);
    rateControlMode = rc?.rateControlMode ?? "Unknown";
    timingHrdSummary = rc?.timingHrdSummary || "Not present";
  } else if (codec === "vp9") {
    const rc = detectVp9RateControl(report);
    rateControlMode = rc?.rateControlMode ?? "Unknown";
    timingHrdSummary = rc?.timingHrdSummary || "Not present";
  } else {
    const findNodeValue = (path) => nodes.find((node) => node.path === path)?.value;
    const timingPresent = findNodeValue("sequence_header.timing_info_present_flag") === 1;
    const equalPictureInterval = findNodeValue("sequence_header.timing_info.equal_picture_interval") === 1;
    const decoderModelPresent = findNodeValue("sequence_header.decoder_model_info_present_flag") === 1;
    const lowDelayMode = findNodeValue("sequence_header.operating_points[0].low_delay_mode_flag") === 1;
    const initialDisplayDelay = findNodeValue("sequence_header.initial_display_delay_present_flag") === 1;

    const metadataNodes = nodes.filter((node) => typeof node.path === "string" && node.path.startsWith("metadata."));
    const rcMatch = metadataNodes
      .map((node) => String(node.value ?? "").match(/\b(cbr|vbr|crf|cqp|cq|abr)\b/i)?.[1]?.toUpperCase() ?? null)
      .find(Boolean);
    rateControlMode = rcMatch ?? "Unknown";

    const timingTags = [];
    if (timingPresent) {
      timingTags.push(equalPictureInterval ? "CFR" : "VFR");
      if (decoderModelPresent) timingTags.push(lowDelayMode ? "HRD · low-delay" : "HRD");
    }
    if (initialDisplayDelay) timingTags.push("initial_display_delay");
    timingHrdSummary = timingTags.length ? timingTags.join(" · ") : "Not present";
  }

  const frameSizes = (statistics?.points?.length
    ? statistics.points.map((point) => point.sizeBytes)
    : frames.map((frame) => frame.declaredSize)
  ).filter((value) => Number.isFinite(value) && value >= 0);
  const avgSize = frameSizes.length
    ? frameSizes.reduce((sum, value) => sum + value, 0) / frameSizes.length
    : null;
  const maxSize = frameSizes.length ? Math.max(...frameSizes) : null;
  const sizeCv = computeCoefficientOfVariation(frameSizes);
  const maxToAvgSize = avgSize && avgSize > 0 && maxSize !== null ? maxSize / avgSize : null;

  const avgBitrate = statistics?.averageBitrateBitsPerSecond ?? null;
  const peakRolling = statistics?.peakRollingBitrateBitsPerSecond ?? null;
  const peakToAvgBitrate = avgBitrate > 0 && peakRolling > 0 ? peakRolling / avgBitrate : null;

  const frameBaseQs = frames
    .map((frame) => frame.headerSummary?.baseQIdx ?? frame.headerSummary?.baseQp)
    .filter((value) => Number.isFinite(value));
  const baseQValues = frameBaseQs.length
    ? frameBaseQs
    : nodes
      .filter((node) => (node.path === "frame_header.quantization.base_q_idx" || node.path === "slice_header.slice_qp") && Number.isFinite(Number(node.value)))
      .map((node) => Number(node.value));
  const qMin = baseQValues.length ? Math.min(...baseQValues) : null;
  const qMax = baseQValues.length ? Math.max(...baseQValues) : null;
  const qSpread = qMin !== null && qMax !== null ? qMax - qMin : null;

  return {
    rateControlMode,
    timingHrdSummary,
    quantizerLabel,
    peakToAvgBitrate,
    sizeCv,
    maxToAvgSize,
    qMin,
    qMax,
    qSpread,
  };
}

function renderRateControlProfile(report, statistics) {
  const profile = analyzeRateControlProfile(report, statistics);
  const peakRatioText = profile.peakToAvgBitrate === null ? "—" : `${profile.peakToAvgBitrate.toFixed(2)}x`;
  const sizeSpreadText = profile.sizeCv === null
    ? "—"
    : `${profile.sizeCv.toFixed(2)} CV${profile.maxToAvgSize === null ? "" : ` · ${profile.maxToAvgSize.toFixed(1)}x max/avg`}`;
  const qRangeText = profile.qMin === null
    ? "—"
    : profile.qSpread === 0
      ? String(profile.qMin)
      : `${profile.qMin}–${profile.qMax}`;
  return `<section class="analysis-card rate-control-card"><header><h3>Rate control &amp; bitrate profile</h3><span class="rc-badge">${escapeHtml(profile.rateControlMode)}</span></header><div class="rc-grid">
    <div class="metric"><span>Rate control mode</span><b>${escapeHtml(profile.rateControlMode)}</b></div>
    <div class="metric"><span>Timing / HRD</span><b>${escapeHtml(profile.timingHrdSummary)}</b></div>
    <div class="metric"><span>Peak / avg bitrate</span><b>${escapeHtml(peakRatioText)}</b></div>
    <div class="metric"><span>Frame size variation</span><b>${escapeHtml(sizeSpreadText)}</b></div>
    <div class="metric"><span>${escapeHtml(profile.quantizerLabel)}</span><b>${escapeHtml(qRangeText)}</b></div>
  </div></section>`;
}

function renderOverview(obu) {
  const total = Math.max(state.report.source.size, 1);
  const frames = state.report.frames;
  const statistics = state.report.frameStatistics ?? null;
  const frameTypes = Object.entries(frames.reduce((counts, frame) => {
    const name = frame.headerSummary?.frameTypeName ?? "UNKNOWN";
    counts[name] = (counts[name] ?? 0) + 1;
    return counts;
  }, {}));
  const statisticPoints = new Map((statistics?.points ?? []).map((point) => [point.frameId, point]));
  const rawPoints = frames.map((frame) => statisticPoints.get(frame.frameId) ?? {
    frameId: frame.frameId,
    sizeBytes: frame.declaredSize ?? frame.sampleRange?.length ?? 0,
    bitrateBitsPerSecond: null,
    durationSeconds: null,
    frameType: frame.headerSummary?.frameTypeName ?? "UNKNOWN",
    keyframe: frame.keyframe ?? frame.frameId === 0,
  });
  const chartPoints = sampleChartPoints(rawPoints, state.frameChartMetric);
  const chartValue = (point) => state.frameChartMetric === "bitrate"
    ? point.bitrateBitsPerSecond ?? 0
    : state.frameChartMetric === "duration" ? point.durationSeconds ?? 0 : point.sizeBytes;
  const chartMaximum = chartPoints.reduce(
    (maximum, point) => Math.max(maximum, chartValue(point)), 0,
  ) || 1;
  const chartLabelStride = Math.max(1, Math.ceil(chartPoints.length / 60));
  const chartLabel = state.frameChartMetric === "bitrate" ? "Frame bitrate"
    : state.frameChartMetric === "duration" ? "Frame duration" : "Frame size";
  const chartSummary = state.frameChartMetric === "bitrate"
    ? `avg ${formatBitrate(statistics?.averageBitrateBitsPerSecond)}`
    : state.frameChartMetric === "duration"
      ? `total ${formatDuration(statistics?.durationSeconds)}`
      : `avg ${formatBytes(Math.round(statistics?.frameSizeBytes?.average ?? 0))}`;
  const formatChartAxis = (value) => {
    if (state.frameChartMetric === "bitrate") return formatBitrate(value);
    if (state.frameChartMetric === "duration") return formatDuration(value);
    return formatBytes(Math.round(value));
  };
  const frameChart = chartPoints.length ? `<section class="analysis-card frame-chart"><header><h3>${chartLabel}</h3><div class="chart-controls"><span>${chartSummary}${statistics?.pointsDownsampled ? " · sampled" : ""}</span><label>Metric <select data-frame-chart-metric><option value="size" ${state.frameChartMetric === "size" ? "selected" : ""}>Size</option><option value="bitrate" ${state.frameChartMetric === "bitrate" ? "selected" : ""}>Bitrate</option><option value="duration" ${state.frameChartMetric === "duration" ? "selected" : ""}>Duration</option></select></label></div></header><div class="chart-plot"><div class="chart-y-axis" aria-hidden="true"><span>${escapeHtml(formatChartAxis(chartMaximum))}</span><span>${escapeHtml(formatChartAxis(chartMaximum / 2))}</span><span>0</span></div><div class="chart-scroll"><div class="chart-bars">${chartPoints.map((point, pointIndex) => {
    const ratio = chartValue(point) / chartMaximum;
    const clampedRatio = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
    const height = Math.max(2, clampedRatio * 100);
    const barPx = Math.max(2, Math.round(clampedRatio * 120));
    const valueLabel = state.frameChartMetric === "bitrate"
      ? formatBitrate(point.bitrateBitsPerSecond)
      : state.frameChartMetric === "duration"
        ? formatDuration(point.durationSeconds)
        : formatBytes(point.sizeBytes);
    return `<button type="button" data-overview-frame="${point.frameId}" class="chart-bar ${point.keyframe ? "keyframe" : ""} ${point.frameId === state.selectedFrameId ? "active" : ""}" data-css-bar-px="${barPx}px" data-css-height="${height.toFixed(1)}%" title="${escapeHtml(`Packet F${point.frameId} · ${point.frameType ?? "UNKNOWN"} · ${valueLabel} · GOP ${point.gopIndex ?? "—"}`)}"><span class="chart-bar-track"><i></i></span><span>${pointIndex % chartLabelStride === 0 || pointIndex === chartPoints.length - 1 || point.frameId === state.selectedFrameId ? point.frameId : ""}</span></button>`;
  }).join("")}</div></div></div></section>` : "";
  const demux = state.report.provenance?.demux;
  const demuxImplementation = typeof demux === "string"
    ? demux
    : demux?.implementation ?? (state.report.container ? "legacy / unspecified" : "not applicable");
  const provenance = `<section class="analysis-card provenance-card"><header><h3>Analysis provenance</h3><span>${escapeHtml(state.report.provenance?.implementation ?? "unknown")}</span></header>${propertyRows([
    ["Parser", `${state.report.provenance?.parser ?? "unknown"} ${state.report.provenance?.parserVersion ?? ""}`.trim(), true],
    ["Container demux", demuxImplementation],
    ["Adapter", demux?.adapter ?? "—"],
    ["Adapter version", demux?.adapterVersion ?? "—"],
    ["Feature flags", demux?.featureFlags === undefined ? "—" : `0x${Number(demux.featureFlags).toString(16)}`],
    ["Worker sandbox", demux?.workerSandboxFlags === undefined
      ? "—"
      : `${(demux.workerSandboxFlags & 1) !== 0 ? "no_new_privs" : "no no_new_privs"} · ${(demux.workerSandboxFlags & 2) !== 0 ? "seccomp" : "no seccomp"} · ${(demux.workerSandboxFlags & 4) !== 0 ? "denylist" : "no denylist"} · ${(demux.workerSandboxFlags & 8) !== 0 ? "parent-death" : "no parent-death"} · ${(demux.workerSandboxFlags & 16) !== 0 ? "non-dumpable" : "dumpable"}`],
    ["Worker SHA-256", demux?.workerExecutable?.sha256 ?? "—", true],
    ["Worker binary bytes", demux?.workerExecutable?.size ?? "—"],
  ])}</section>`;
  const typeLegend = frameTypes.length ? `<section class="analysis-card type-summary"><header><h3>Frame types</h3></header><div>${frameTypes.map(([name, count]) => `<span><i></i>${escapeHtml(name)} <b>${count}</b></span>`).join("")}</div></section>` : "";
  const rateControlCard = renderRateControlProfile(state.report, statistics);
  return `<div class="overview">${frameChart}${rateControlCard}${typeLegend}${renderFrameStatisticsSummary(statistics)}<details class="analysis-disclosure"><summary>Engine and provenance</summary>${provenance}</details>${state.snapshotId ? `<details class="analysis-disclosure"><summary>Snapshots and advanced queries</summary>${renderSnapshotStore()}</details>` : ""}<details class="analysis-disclosure"><summary>OBU byte distribution</summary><section class="analysis-card"><header><h3>OBU byte map</h3><span>${formatBytes(total)}</span></header>${state.report.obus.map((record) => {
    const width = Math.max(.3, (record.byteRange.length / total) * 100);
    const active = record.obuId === obu?.obuId;
    return `<div class="range-bar ${active ? "active" : ""}"><label>OBU ${record.obuId} · ${escapeHtml(record.type.name)}</label><div class="range-track"><div class="range-fill" data-css-width="${width}%" data-css-margin-left="${(record.byteRange.start / total) * 100}%"></div></div><output>${record.byteRange.length} B</output></div>`;
  }).join("")}</section></details></div>`;
}


function snapshotRecordLabel(collection, record) {
  if (collection === "frames") return `Frame ${record.frameId} · PTS ${record.timestamp} · ${record.declaredSize} B`;
  if (collection === "obus") return `OBU ${record.obuId} · ${record.type?.name ?? "unknown"} · ${record.byteRange?.length ?? 0} B`;
  if (collection === "syntaxNodes") return `Node ${record.nodeId} · ${record.path} = ${record.value}`;
  return `${record.severity ?? "info"} · ${record.code} · ${record.message}`;
}

async function fingerprintBrowserFile(file) {
  if (!globalThis.crypto?.subtle) {
    throw new Error("Source verification requires HTTPS or localhost, use a secure URL to attach the original file");
  }
  const sampleBytes = 64 * 1024;
  const firstLength = Math.min(sampleBytes, file.size);
  const lastStart = Math.max(firstLength, file.size - sampleBytes);
  const prefix = new TextEncoder().encode(`ova-source-v1\0${file.size}\0`);
  const first = new Uint8Array(await file.slice(0, firstLength).arrayBuffer());
  const last = new Uint8Array(await file.slice(lastStart).arrayBuffer());
  const input = new Uint8Array(prefix.length + first.length + last.length);
  input.set(prefix);
  input.set(first, prefix.length);
  input.set(last, prefix.length + first.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return [...digest].map((value) => value.toString(16).padStart(2, "0")).join("");
}

function inspectSnapshotRecord(record, collection) {
  abortOperations("snapshot-inspect", "snapshot-frame-inspect");
  const rows = collection === "obus" ? [
    ["OBU ID", record.obuId], ["Type", `${record.type.code} / ${record.type.name}`],
    ["Frame", record.frameId ?? "raw stream"], ["Byte range", formatRange(record.byteRange)],
    ["Header", formatRange(record.headerRange)], ["Size field", formatRange(record.sizeFieldRange)],
    ["Payload", formatRange(record.payloadRange)], ["Complete", String(record.complete)],
  ] : Object.entries(record).slice(0, 20).map(([key, value]) => [
    key, typeof value === "object" ? JSON.stringify(value) : String(value),
  ]);
  const inspectable = collection === "obus" && [1, 3, 4, 5, 6, 7].includes(record.type?.code);
  const deepStatus = !inspectable ? "" : state.snapshotSourceFile
    ? `<section class="property-group" id="snapshot-syntax-inspection"><h4>On-demand syntax</h4><div class="preview-loading"><span class="spinner"></span><p>Reading from the attached source: payload</p></div></section>`
    : `<section class="property-group"><h4>On-demand syntax</h4><div class="preview-error">First use the Snapshot Store card to attach the verified source file</div></section>`;
  const frameInspection = collection !== "frames" ? ""
    : !state.health?.blockInspection?.enabled
      ? `<section class="property-group"><h4>Block inspection</h4><div class="preview-error">Missing Native Inspection Worker; build the pinned libaom producer or configure an explicit path</div></section>`
      : !state.snapshotSourceFile
        ? `<section class="property-group"><h4>Block inspection</h4><div class="preview-error">Attach the verified source file first</div></section>`
        : `<section class="property-group" id="snapshot-frame-inspection"><h4>Block inspection</h4><p>Decode from the nearest random-access frame to Frame ${record.frameId}, Results are saved to a paged Block Overlay Snapshot. </p><button type="button" class="secondary-button" data-inspect-snapshot-frame="${record.frameId}">Inspect Frame ${record.frameId}</button></section>`;
  elements.inspector.innerHTML = `<div class="inspector-title"><span>Snapshot ${escapeHtml(collection)}</span><h3>${escapeHtml(snapshotRecordLabel(collection, record))}</h3></div><section class="property-group"><h4>Stored record</h4>${propertyRows(rows)}</section>${deepStatus}${frameInspection}`;
  if (inspectable && state.snapshotSourceFile) void loadSnapshotSyntaxInspection(record);
  elements.inspector.querySelector("[data-inspect-snapshot-frame]")?.addEventListener(
    "click", () => inspectSnapshotFrame(record),
  );
}

async function inspectSnapshotFrame(record) {
  const target = elements.inspector.querySelector("#snapshot-frame-inspection");
  if (!target || !state.snapshotSourceFile || !state.snapshotId) return;
  const controller = replaceController("snapshot-frame-inspect");
  target.innerHTML = `<h4>Block inspection</h4><div class="preview-loading"><span class="spinner"></span><p>Planning the random-access decode window</p></div>`;
  try {
    const endpoint = `/api/snapshots/${state.snapshotId}/inspect-frames/${record.frameId}`;
    const planResponse = await fetch(endpoint, { signal: controller.signal });
    if (!planResponse.ok) {
      const failure = await planResponse.json().catch(() => ({ error: planResponse.statusText }));
      throw apiError(planResponse, failure);
    }
    const plan = await planResponse.json();
    const slices = [];
    let inputByteLength = 0;
    for (const range of plan.decoderConfigRanges ?? []) {
      if (!Number.isSafeInteger(range?.start) || range.start < 0
          || !Number.isSafeInteger(range?.length) || range.length < 1
          || range.start + range.length > state.snapshotSourceFile.size) {
        throw new Error("Sequence Header range exceeds the attached source file");
      }
      slices.push(state.snapshotSourceFile.slice(range.start, range.start + range.length));
      inputByteLength += range.length;
    }
    for (const frame of plan.frames) {
      const range = frame.payloadRange;
      if (!Number.isSafeInteger(range?.start) || range.start < 0
          || !Number.isSafeInteger(range?.length) || range.length < 1
          || range.start + range.length > state.snapshotSourceFile.size) {
        throw new Error(`Frame ${frame.frameId} payload range exceeds the attached source file`);
      }
      slices.push(state.snapshotSourceFile.slice(range.start, range.start + range.length));
      inputByteLength += range.length;
    }
    if (inputByteLength !== plan.inputByteLength) {
      throw new Error("Decode window size differs from the Snapshot plan");
    }
    target.innerHTML = `<h4>Block inspection</h4><div class="preview-loading"><span class="spinner"></span><p>Uploading ${plan.frames.length} frames / ${formatBytes(inputByteLength)} for isolated decoding${plan.sequenceHeaderFound ? "" : " (Index window has no Sequence Header)"}</p></div>`;
    const fingerprint = state.snapshotManifest?.value?.header?.source?.fingerprint?.digest;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        ...(fingerprint ? { "x-ova-source-fingerprint": fingerprint } : {}),
      },
      body: new Blob(slices, { type: "application/octet-stream" }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw apiError(response, failure);
    }
    const result = await response.json();
    if (state.controllers.get("snapshot-frame-inspect") !== controller) return;
    state.blockOverlaySnapshotId = result.blockOverlaySnapshotId;
    target.innerHTML = `<h4>Block inspection</h4>${propertyRows([
      ["Decode window", `Frame ${result.plan.randomAccessFrameId}–${result.plan.targetFrameId}`],
      ["Input", `${result.plan.frames.length} frames / ${formatBytes(result.plan.inputByteLength)}`],
      ["Blocks", result.summary.blockCount],
      ["Snapshot", result.blockOverlaySnapshotId.slice(0, 16)],
    ])}`;
    showToast(`Frame ${record.frameId} inspection complete: ${result.summary.blockCount} blocks`);
    void loadBlockOverlayStore(state.snapshotId);
  } catch (error) {
    if (error.name !== "AbortError" && target.isConnected) {
      target.innerHTML = `<h4>Block inspection</h4><div class="preview-error">${escapeHtml(error.message)}</div>`;
    }
  } finally {
    if (state.controllers.get("snapshot-frame-inspect") === controller) {
      state.controllers.delete("snapshot-frame-inspect");
    }
  }
}

function bytesToBase64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

async function readBoundPayload(record, maximumLength, requireComplete = false) {
  const range = record?.payloadRange;
  if (!Number.isSafeInteger(range?.start) || range.start < 0 ||
      !Number.isSafeInteger(range?.length) || range.length < 1 ||
      range.start + range.length > state.snapshotSourceFile.size) {
    throw new Error("Indexed payload range exceeds the attached source file");
  }
  if (requireComplete && range.length > maximumLength) {
    throw new Error(`Full payload exceeds ${formatBytes(maximumLength)} on-demand inspection limit`);
  }
  const length = Math.min(range.length, maximumLength);
  return new Uint8Array(await state.snapshotSourceFile
    .slice(range.start, range.start + length).arrayBuffer());
}

async function findEarlierSequenceHeader(obuId, signal) {
  let end = obuId;
  while (end > 0) {
    const offset = Math.max(0, end - 10_000);
    const response = await fetch(
      `/api/snapshots/${state.snapshotId}/obus?offset=${offset}&limit=${end - offset}`,
      { signal },
    );
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw apiError(response, failure);
    }
    const page = await response.json();
    const sequence = page.records.findLast?.(({ type }) => type?.code === 1)
      ?? [...page.records].reverse().find(({ type }) => type?.code === 1);
    if (sequence) return sequence;
    end = offset;
  }
  return null;
}

function sameObuLayer(left, right) {
  return left?.header?.extensionFlag === right?.header?.extensionFlag &&
    left?.header?.temporalId === right?.header?.temporalId &&
    left?.header?.spatialId === right?.header?.spatialId &&
    (left?.frameId === null || right?.frameId === null || left?.frameId === right?.frameId);
}

async function findEarlierFrameHeader(record, signal) {
  let end = record.obuId;
  while (end > 0) {
    const offset = Math.max(0, end - 10_000);
    const response = await fetch(
      `/api/snapshots/${state.snapshotId}/obus?offset=${offset}&limit=${end - offset}`,
      { signal },
    );
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw apiError(response, failure);
    }
    const page = await response.json();
    const frameHeader = [...page.records].reverse().find((candidate) =>
      [3, 7].includes(candidate.type?.code) && sameObuLayer(candidate, record));
    if (frameHeader) return frameHeader;
    end = offset;
  }
  return null;
}

function renderSnapshotSyntaxInspection(
  result,
  {
    derivedSnapshotId = null,
    sourceLabel = "sample-fingerprint-matched local file",
  } = {},
) {
  const diagnostics = result.diagnostics?.length
    ? `<div class="snapshot-syntax-diagnostics">${result.diagnostics.map((item) =>
      `<div class="diagnostic-row"><span class="severity ${escapeHtml(item.severity)}">${escapeHtml(item.severity)}</span><code>${escapeHtml(item.code)}</code><span class="message">${escapeHtml(item.message)}</span></div>`,
    ).join("")}</div>`
    : "";
  const nodes = result.nodes?.map((node) =>
    `<div class="tree-item"><span class="node-icon">ƒ</span><span class="node-copy"><strong>${escapeHtml(node.path)}</strong><small>${escapeHtml(node.coding)} · ${node.bitRange ? `absolute bit ${node.bitRange.startBit} + ${node.bitRange.lengthBits}` : "inferred"}</small></span><span class="node-size">${escapeHtml(node.value)}</span></div>`,
  ).join("") || `<div class="preview-error">The parser returned no syntax fields</div>`;
  const persisted = derivedSnapshotId
    ? `<div class="derived-syntax-reference"><span>Derived Syntax <code>${derivedSnapshotId}</code></span><div><button type="button" data-open-derived-syntax="${derivedSnapshotId}">By ID Replay</button><button type="button" data-export-derived-syntax="${derivedSnapshotId}">Export  JSON</button></div></div>`
    : "";
  return `<h4>On-demand syntax · ${result.nodes?.length ?? 0} fields</h4>${persisted}${propertyRows([
    ["Status", result.status],
    ["Coverage", `${result.parsedBitLength ?? 0} / ${(result.inspectedPayloadBytes ?? 0) * 8} inspected bits`],
    ["Source", sourceLabel],
  ])}${diagnostics}<div class="snapshot-syntax-nodes">${nodes}</div>`;
}

function renderDerivedSyntaxReplay(manifest) {
  const id = manifest.derivedSnapshotId;
  state.snapshotSelection = null;
  elements.inspector.innerHTML = `<div class="inspector-title"><span>Derived Syntax Snapshot</span><h3>${id.slice(0, 16)}</h3></div><section class="property-group">${renderSnapshotSyntaxInspection(
    manifest.inspection, {
      derivedSnapshotId: id,
      sourceLabel: "frozen client-submitted payload digest",
    },
  )}</section><section class="property-group"><h4>Immutable provenance</h4>${propertyRows([
    ["Parent snapshot", manifest.parentSnapshotId],
    ["OBU", String(manifest.request.obuId)],
    ["Payload SHA-256", manifest.request.payloadSha256],
    ["Payload transport", manifest.request.transport],
    ["Parser", `${manifest.provenance.parser} ${manifest.provenance.parserVersion}`],
    ["Verification boundary", manifest.sourceBinding.verificationBoundary],
  ])}</section>`;
  bindDerivedSyntaxButtons(elements.inspector);
}

function bindDerivedSyntaxButtons(root) {
  root.querySelectorAll("[data-open-derived-syntax]").forEach((button) => {
    button.addEventListener("click", () => openDerivedSyntax(button.dataset.openDerivedSyntax));
  });
  root.querySelectorAll("[data-export-derived-syntax]").forEach((button) => {
    button.addEventListener("click", () => exportDerivedSyntax(button.dataset.exportDerivedSyntax));
  });
}

async function exportDerivedSyntax(derivedSnapshotId) {
  const controller = replaceController("derived-export");
  try {
    const response = await fetch(`/api/derived-syntax/${derivedSnapshotId}`, {
      signal: controller.signal,
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw apiError(response, failure);
    }
    downloadBlob(
      new Blob([await response.text()], { type: "application/json" }),
      `ova-derived-syntax-${derivedSnapshotId.slice(0, 12)}.json`,
    );
  } catch (error) {
    if (error.name !== "AbortError") showToast(`Derived syntax export failed: ${error.message}`);
  } finally {
    if (state.controllers.get("derived-export") === controller) {
      state.controllers.delete("derived-export");
    }
  }
}

async function openDerivedSyntax(derivedSnapshotId) {
  if (!/^[0-9a-f]{64}$/.test(derivedSnapshotId)) {
    showToast("Derived Syntax ID must be a 64-character lowercase SHA-256 hash");
    return;
  }
  const controller = replaceController("derived-syntax");
  elements.inspector.innerHTML = `<div class="preview-loading"><span class="spinner"></span><p>Verifying derived syntax ${derivedSnapshotId.slice(0, 12)}</p></div>`;
  try {
    const response = await fetch(`/api/derived-syntax/${derivedSnapshotId}`, {
      signal: controller.signal,
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw apiError(response, failure);
    }
    const value = await response.json();
    if (state.controllers.get("derived-syntax") !== controller) return;
    openSnapshot(value.parentSnapshotId, {
      derivedInspection: { status: "ready", value },
    });
  } catch (error) {
    if (error.name !== "AbortError") showToast(`Failed to open derived syntax: ${error.message}`);
  } finally {
    if (state.controllers.get("derived-syntax") === controller) {
      state.controllers.delete("derived-syntax");
    }
  }
}

async function buildSyntaxOverlay() {
  if (!state.snapshotId || state.derivedSelection.size === 0) return;
  const controller = replaceController("syntax-overlay-build");
  const button = elements.viewportContent.querySelector("[data-build-syntax-overlay]");
  if (button) {
    button.disabled = true;
    button.textContent = "Building Syntax Overlay…";
  }
  try {
    const response = await fetch(`/api/snapshots/${state.snapshotId}/syntax-overlays`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ derivedSnapshotIds: [...state.derivedSelection] }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw apiError(response, failure);
    }
    const value = await response.json();
    if (state.controllers.get("syntax-overlay-build") !== controller) return;
    state.derivedInspection = null;
    state.syntaxOverlay = { status: "ready", value };
    state.syntaxOverlayPage = { status: "loading", collection: "syntaxNodes", offset: 0, limit: 200 };
    renderSyntaxOverlayReplay(value);
    void loadSyntaxOverlayPage(value.overlaySnapshotId, "syntaxNodes", 0);
    showToast(`Syntax Overlay ${value.overlaySnapshotId.slice(0, 12)} ${value.created ? "created" : "reused"}`);
  } catch (error) {
    if (error.name !== "AbortError") showToast(`Syntax Overlay build failed: ${error.message}`);
  } finally {
    if (state.controllers.get("syntax-overlay-build") === controller) {
      state.controllers.delete("syntax-overlay-build");
      updateDerivedSelectionControls();
    }
  }
}

async function loadSyntaxOverlayPage(
  overlaySnapshotId,
  collection = "syntaxNodes",
  offset = 0,
) {
  const controller = replaceController("syntax-overlay-page");
  const limit = 200;
  state.syntaxOverlayPage = { status: "loading", collection, offset, limit };
  if (state.syntaxOverlay?.status === "ready") renderSyntaxOverlayReplay(state.syntaxOverlay.value);
  try {
    const response = await fetch(
      `/api/syntax-overlays/${overlaySnapshotId}/${collection}?offset=${offset}&limit=${limit}`,
      { signal: controller.signal },
    );
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw apiError(response, failure);
    }
    const value = await response.json();
    if (state.controllers.get("syntax-overlay-page") !== controller) return;
    state.syntaxOverlayPage = { status: "ready", collection, offset, limit, value };
  } catch (error) {
    if (error.name !== "AbortError") {
      state.syntaxOverlayPage = { status: "error", collection, offset, limit, message: error.message };
    }
  } finally {
    if (state.controllers.get("syntax-overlay-page") === controller) {
      state.controllers.delete("syntax-overlay-page");
      if (state.syntaxOverlay?.status === "ready") renderSyntaxOverlayReplay(state.syntaxOverlay.value);
    }
  }
}

function syntaxOverlayRecord(record, collection) {
  if (collection === "diagnostics") {
    return `<div class="diagnostic-row"><span class="severity ${escapeHtml(record.severity)}">${escapeHtml(record.severity)}</span><code>${escapeHtml(record.code)}</code><span class="message">${escapeHtml(record.message)}</span></div>`;
  }
  return `<div class="tree-item"><span class="node-icon">ƒ</span><span class="node-copy"><strong>${escapeHtml(record.path)}</strong><small>OBU ${record.obuId} · ${escapeHtml(record.coding)} · ${record.bitRange ? `absolute bit ${record.bitRange.startBit} + ${record.bitRange.lengthBits}` : "inferred"}</small></span><span class="node-size">${escapeHtml(record.value)}</span></div>`;
}

function renderSyntaxOverlayReplay(manifest) {
  const id = manifest.overlaySnapshotId;
  const current = state.syntaxOverlayPage;
  let page = `<div class="preview-loading"><span class="spinner"></span><p>Loading Overlay page</p></div>`;
  if (current?.status === "error") page = `<div class="preview-error">${escapeHtml(current.message)}</div>`;
  if (current?.status === "ready") {
    const value = current.value;
    const end = value.offset + value.records.length;
    page = `<div class="snapshot-page-head"><span>${value.offset + (value.records.length ? 1 : 0)}–${end} / ${value.total}</span><div><button type="button" data-overlay-page="prev" ${value.offset === 0 ? "disabled" : ""}>Previous</button><button type="button" data-overlay-page="next" ${end >= value.total ? "disabled" : ""}>Next</button></div></div><div class="snapshot-syntax-nodes">${value.records.map((record) => syntaxOverlayRecord(record, value.collection)).join("") || "No records"}</div>`;
  }
  elements.inspector.innerHTML = `<div class="inspector-title"><span>Syntax Overlay Snapshot</span><h3>${id.slice(0, 16)}</h3></div><section class="property-group"><h4>Unified syntax view</h4><div class="derived-syntax-reference"><span>Overlay ID<code>${id}</code></span><div><button type="button" data-open-syntax-overlay="${id}">By ID Replay</button><button type="button" data-export-syntax-overlay="${id}">Export  JSON</button></div></div>${propertyRows([
    ["Parent snapshot", manifest.parentSnapshotId],
    ["Covered OBUs", String(manifest.summary.coveredObuCount)],
    ["Syntax nodes", String(manifest.summary.syntaxNodeCount)],
    ["Diagnostics", String(manifest.summary.diagnosticCount)],
    ["Complete", String(manifest.summary.complete)],
  ])}<div class="snapshot-collections overlay-collections"><button type="button" data-overlay-collection="syntaxNodes" class="snapshot-collection ${current?.collection === "syntaxNodes" ? "active" : ""}">Syntax<b>${manifest.collections.syntaxNodes.count}</b></button><button type="button" data-overlay-collection="diagnostics" class="snapshot-collection ${current?.collection === "diagnostics" ? "active" : ""}">Diagnostics<b>${manifest.collections.diagnostics.count}</b></button></div>${page}</section>`;
  bindSyntaxOverlayButtons(elements.inspector, manifest);
}

function bindSyntaxOverlayButtons(root, manifest) {
  root.querySelectorAll("[data-open-syntax-overlay]").forEach((button) => {
    button.addEventListener("click", () => openSyntaxOverlay(button.dataset.openSyntaxOverlay));
  });
  root.querySelectorAll("[data-export-syntax-overlay]").forEach((button) => {
    button.addEventListener("click", () => exportSyntaxOverlay(button.dataset.exportSyntaxOverlay));
  });
  root.querySelectorAll("[data-overlay-collection]").forEach((button) => {
    button.addEventListener("click", () => loadSyntaxOverlayPage(
      manifest.overlaySnapshotId, button.dataset.overlayCollection, 0,
    ));
  });
  root.querySelectorAll("[data-overlay-page]").forEach((button) => {
    button.addEventListener("click", () => {
      const current = state.syntaxOverlayPage;
      if (current?.status !== "ready") return;
      const delta = button.dataset.overlayPage === "next" ? current.limit : -current.limit;
      loadSyntaxOverlayPage(
        manifest.overlaySnapshotId,
        current.collection,
        Math.max(0, current.offset + delta),
      );
    });
  });
}

async function exportSyntaxOverlay(overlaySnapshotId) {
  const controller = replaceController("syntax-overlay-export");
  try {
    const response = await fetch(`/api/syntax-overlays/${overlaySnapshotId}`, {
      signal: controller.signal,
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw apiError(response, failure);
    }
    downloadBlob(
      new Blob([await response.text()], { type: "application/json" }),
      `ova-syntax-overlay-${overlaySnapshotId.slice(0, 12)}.json`,
    );
  } catch (error) {
    if (error.name !== "AbortError") showToast(`Syntax Overlay export failed: ${error.message}`);
  } finally {
    if (state.controllers.get("syntax-overlay-export") === controller) {
      state.controllers.delete("syntax-overlay-export");
    }
  }
}

async function openSyntaxOverlay(overlaySnapshotId) {
  if (!/^[0-9a-f]{64}$/.test(overlaySnapshotId)) {
    showToast("Syntax Overlay ID must be a 64-character lowercase SHA-256 hash");
    return;
  }
  const controller = replaceController("syntax-overlay-open");
  elements.inspector.innerHTML = `<div class="preview-loading"><span class="spinner"></span><p>Verifying Syntax Overlay ${overlaySnapshotId.slice(0, 12)}</p></div>`;
  try {
    const response = await fetch(`/api/syntax-overlays/${overlaySnapshotId}/manifest`, {
      signal: controller.signal,
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw apiError(response, failure);
    }
    const value = await response.json();
    if (state.controllers.get("syntax-overlay-open") !== controller) return;
    openSnapshot(value.parentSnapshotId, {
      syntaxOverlay: { status: "ready", value },
    });
    state.syntaxOverlayPage = { status: "loading", collection: "syntaxNodes", offset: 0, limit: 200 };
    void loadSyntaxOverlayPage(value.overlaySnapshotId, "syntaxNodes", 0);
  } catch (error) {
    if (error.name !== "AbortError") showToast(`Syntax Overlay failed to open: ${error.message}`);
  } finally {
    if (state.controllers.get("syntax-overlay-open") === controller) {
      state.controllers.delete("syntax-overlay-open");
    }
  }
}

async function loadSnapshotSyntaxInspection(record) {
  const controller = replaceController("snapshot-inspect");
  const target = elements.inspector.querySelector("#snapshot-syntax-inspection");
  try {
    const requireComplete = [1, 4, 5].includes(record.type.code);
    const payload = await readBoundPayload(record, 256 * 1024, requireComplete);
    const request = { payload: bytesToBase64(payload) };
    if ([3, 4, 6, 7].includes(record.type.code)) {
      let sequenceBefore = record.obuId;
      if (record.type.code === 4) {
        const frameHeader = await findEarlierFrameHeader(record, controller.signal);
        if (!frameHeader) throw new Error("No earlier same-layer Frame Header context");
        request.frameHeaderObuId = frameHeader.obuId;
        request.frameHeaderPayload = bytesToBase64(
          await readBoundPayload(frameHeader, 256 * 1024, true),
        );
        sequenceBefore = frameHeader.obuId;
      }
      const sequence = await findEarlierSequenceHeader(sequenceBefore, controller.signal);
      if (sequence) {
        request.sequenceObuId = sequence.obuId;
        request.sequencePayload = bytesToBase64(
          await readBoundPayload(sequence, 256 * 1024, true),
        );
      } else if (record.type.code === 4) {
        throw new Error("Missing Frame Header preceding Sequence Header context");
      }
    }
    const response = await fetch(
      `/api/snapshots/${state.snapshotId}/inspect/${record.obuId}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
        signal: controller.signal,
      },
    );
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw apiError(response, failure);
    }
    const result = await response.json();
    if (state.controllers.get("snapshot-inspect") !== controller || !target?.isConnected) return;
    target.innerHTML = renderSnapshotSyntaxInspection(result, {
      derivedSnapshotId: result.derivedSnapshot?.id ?? null,
    });
    bindDerivedSyntaxButtons(target);
    if (result.derivedSnapshot?.id) {
      state.pendingDerivedSelection = result.derivedSnapshot.id;
      void loadDerivedSyntaxPage(0);
    }
  } catch (error) {
    if (error.name !== "AbortError" && target?.isConnected) {
      target.innerHTML = `<h4>On-demand syntax</h4><div class="preview-error">${escapeHtml(error.message)}</div>`;
    }
  } finally {
    if (state.controllers.get("snapshot-inspect") === controller) {
      state.controllers.delete("snapshot-inspect");
    }
  }
}

function renderSnapshotQuery() {
  const queryState = state.snapshotQuery;
  const request = queryState?.request ?? {
    collection: "obus",
    filter: { path: "type.code", op: "eq", value: 1 },
    projection: ["obuId", "type.name", "frameId", "byteRange.start", "byteRange.length"],
  };
  const selected = (value, expected) => value === expected ? "selected" : "";
  const path = request.filter?.path ?? "";
  const operator = request.filter?.op ?? "eq";
  const rawValue = request.filter === null ? "" : String(request.filter?.value ?? "");
  const projection = request.projection?.join(",") ?? "";
  let result = `<div class="snapshot-query-empty">Enter a field path and condition. Leave the path empty to match all records.</div>`;
  if (queryState?.status === "loading") {
    result = `<div class="preview-loading"><span class="spinner"></span><p>Validating and scanning Snapshot chunk</p></div>`;
  } else if (queryState?.status === "error") {
    result = `<div class="preview-error">${escapeHtml(queryState.message)}</div>`;
  } else if (queryState?.status === "ready") {
    const value = queryState.value;
    const rows = value.records.map(({ sourceOffset, record }) =>
      `<div class="snapshot-query-row"><b>#${sourceOffset}</b><code>${escapeHtml(JSON.stringify(record))}</code></div>`,
    ).join("");
    result = `<div class="snapshot-page-head"><span>Page ${queryState.pageIndex + 1} · Matched ${value.matchedCount} · scanned on this page: ${value.scannedCount} / source total: ${value.sourceTotal}</span><div><button type="button" data-snapshot-query-page="prev" ${queryState.pageIndex === 0 ? "disabled" : ""}>Previous</button><button type="button" data-snapshot-query-page="next" ${value.nextPageToken === null ? "disabled" : ""}>Next</button></div></div><div class="snapshot-query-results">${rows || "<span>No matching records</span>"}</div><small>Query ${escapeHtml(value.queryId.slice(0, 16))} · page token bound to Snapshot and the full query</small>`;
  }
  return `<div class="snapshot-query-panel"><h4>Stable Snapshot Query</h4><form data-snapshot-query-form><label>Collection<select name="collection"><option value="frames" ${selected(request.collection, "frames")}>Frames</option><option value="obus" ${selected(request.collection, "obus")}>OBUs</option><option value="syntaxNodes" ${selected(request.collection, "syntaxNodes")}>Syntax</option><option value="diagnostics" ${selected(request.collection, "diagnostics")}>Diagnostics</option></select></label><label>Field path<input name="path" value="${escapeHtml(path)}" placeholder="type.code"></label><label>Operator<select name="operator">${["eq", "ne", "lt", "lte", "gt", "gte", "contains", "exists"].map((item) => `<option value="${item}" ${selected(operator, item)}>${item}</option>`).join("")}</select></label><label>Value<input name="value" value="${escapeHtml(rawValue)}" placeholder="1 / true / text"></label><label class="snapshot-query-projection">Projected fields (comma-separated)<input name="projection" value="${escapeHtml(projection)}" placeholder="obuId,type.name"></label><button class="secondary-button" type="submit">Run query</button></form>${result}</div>`;
}

function renderSnapshotStore() {
  if (!state.snapshotId) return "";
  const manifestState = state.snapshotManifest;
  if (manifestState?.status === "error") {
    return `<section class="analysis-card snapshot-card"><header><h3>Snapshot Store</h3><span>${state.snapshotId.slice(0, 12)}</span></header><div class="preview-error">${escapeHtml(manifestState.message)}</div></section>`;
  }
  if (manifestState?.status !== "ready") {
    return `<section class="analysis-card snapshot-card"><header><h3>Snapshot Store</h3><span>${state.snapshotId.slice(0, 12)}</span></header><div class="preview-loading"><span class="spinner"></span><p>Verifying manifest</p></div></section>`;
  }
  const names = [
    ["frames", "Frames"], ["obus", "OBUs"],
    ["syntaxNodes", "Syntax"], ["diagnostics", "Diagnostics"],
  ];
  const current = state.snapshotPage;
  const controls = names.map(([name, label]) => {
    const count = manifestState.value.collections[name].count;
    return `<button type="button" class="snapshot-collection ${current?.collection === name ? "active" : ""}" data-snapshot-collection="${name}">${label}<b>${count}</b></button>`;
  }).join("");
  let page = `<div class="preview-loading"><span class="spinner"></span><p>Loading chunk</p></div>`;
  if (current?.status === "error") page = `<div class="preview-error">${escapeHtml(current.message)}</div>`;
  if (current?.status === "ready") {
    const { value } = current;
    const end = value.offset + value.records.length;
    page = `<div class="snapshot-page-head"><span>${value.offset + (value.records.length ? 1 : 0)}–${end} / ${value.total}</span><div><button type="button" data-snapshot-page="prev" ${value.offset === 0 ? "disabled" : ""}>Previous</button><button type="button" data-snapshot-page="next" ${end >= value.total ? "disabled" : ""}>Next</button></div></div><div class="snapshot-records">${value.records.map((record, index) => `<button type="button" data-snapshot-record="${index}">${escapeHtml(snapshotRecordLabel(value.collection, record))}</button>`).join("") || "<span>No records</span>"}</div>`;
  }
  const fingerprint = manifestState.value.header.source.fingerprint;
  const source = fingerprint ? `<div class="snapshot-source"><span>${state.snapshotSourceFile ? `✓ ${escapeHtml(state.snapshotSourceFile.name)}` : "Attach the original file for deep syntax inspection"}</span><button type="button" data-attach-snapshot-source>${state.snapshotSourceFile ? "Replace source" : "Attach source"}</button></div>` : "";
  const derivedState = state.derivedSyntaxPage;
  let derived = `<div class="preview-loading"><span class="spinner"></span><p>Loading derived syntax</p></div>`;
  if (derivedState?.status === "error") {
    derived = `<div class="preview-error">${escapeHtml(derivedState.message)}</div>`;
  } else if (derivedState?.status === "ready") {
    const value = derivedState.value;
    const rows = value.records.map((record) => `<label class="derived-syntax-row"><input type="checkbox" data-derived-select="${record.derivedSnapshotId}" ${state.derivedSelection.has(record.derivedSnapshotId) ? "checked" : ""}><span><b>OBU ${record.obuId} · ${escapeHtml(record.type.name)}</b><small>${record.derivedSnapshotId.slice(0, 16)} · ${record.nodeCount} fields · ${escapeHtml(record.status)}</small></span></label>`).join("");
    derived = `${rows ? `<div class="derived-syntax-list">${rows}</div><div class="derived-syntax-actions"><span>${value.total > value.records.length ? `Showing ${value.records.length} / ${value.total}` : `${value.total}  derived results`} · Per OBU select one version</span><button type="button" data-build-syntax-overlay ${state.derivedSelection.size ? "" : "disabled"}>Build Syntax Overlay · ${state.derivedSelection.size}</button></div>` : `<div class="snapshot-source"><span>No on-demand syntax results yet</span></div>`}`;
  }
  const blockState = state.blockOverlayStore;
  let blockOverlay = `<div class="snapshot-source"><span>No stored block data</span></div>`;
  if (blockState?.status === "loading") {
    blockOverlay = `<div class="preview-loading"><span class="spinner"></span><p>Loading Block Overlay</p></div>`;
  } else if (blockState?.status === "error") {
    blockOverlay = `<div class="preview-error">${escapeHtml(blockState.message)}</div>`;
  } else if (blockState?.manifest && blockState.page) {
    const value = blockState.page;
    const end = value.offset + value.records.length;
    const records = value.records.map((record) => `<div class="snapshot-query-row"><b>F${record.frameId} · B${record.blockId}</b><code>${escapeHtml(`${record.partition} / ${record.mode} / Q ${record.qindex ?? "—"} · ${record.x},${record.y} ${record.width}×${record.height}`)}</code></div>`).join("");
    blockOverlay = `<div class="snapshot-page-head"><span>${value.offset + (value.records.length ? 1 : 0)}–${end} / ${value.total}</span><div><button type="button" data-block-overlay-page="prev" ${value.offset === 0 ? "disabled" : ""}>Previous</button><button type="button" data-block-overlay-page="next" ${end >= value.total ? "disabled" : ""}>Next</button></div></div><div class="snapshot-query-results">${records || "<span>No records</span>"}</div><small>${escapeHtml(blockState.manifest.provenance.producer ?? "unknown")} · ${escapeHtml(blockState.manifest.provenance.build ?? "unknown")} · ${state.blockOverlaySnapshotId.slice(0, 16)}</small>`;
  }
  return `<section class="analysis-card snapshot-card"><header><h3>Snapshot Store · paged</h3><span title="${state.snapshotId}">${state.snapshotId.slice(0, 12)}</span></header>${source}<div class="snapshot-collections">${controls}</div>${page}${renderSnapshotQuery()}<div class="derived-syntax-panel"><h4>Derived Syntax</h4>${derived}</div><div class="derived-syntax-panel"><h4>Block Overlay · paged</h4>${blockOverlay}</div></section>`;
}

function renderViewport(obu, node) {
  if (state.view === "frame") {
    renderFramePreview();
  } else if (state.view === "frame-table") {
    renderFrameTable();
  } else if (state.view === "trace") {
    renderHeaderTrace();
  } else if (state.view === "compare") {
    renderComparison();
  } else {
    const selectedFrame = state.selectedFrameId !== null
      ? state.report?.frames?.find((candidate) => candidate.frameId === state.selectedFrameId)
      : null;
    elements.viewportContent.innerHTML = state.view === "hex"
      ? obu
        ? renderHex(obu, node)
        : selectedFrame?.windowLoaded === false && state.mediaSessionId
          ? `<div class="preview-loading"><span class="spinner"></span><p>Decoding 30-frame window around Frame ${selectedFrame.frameId}…</p></div>`
          : `<div class="panel-empty"><p>Select OBU to inspect bytes</p></div>`
      : renderOverview(obu);
    applyDataStyles(elements.viewportContent);
    const chartScroll = elements.viewportContent.querySelector(".chart-scroll");
    const activeChartBar = elements.viewportContent.querySelector(".chart-bar.active");
    if (chartScroll && activeChartBar && chartScroll.clientWidth > 0) {
      const left = activeChartBar.offsetLeft;
      const right = left + activeChartBar.offsetWidth;
      if (left < chartScroll.scrollLeft || right > chartScroll.scrollLeft + chartScroll.clientWidth) {
        chartScroll.scrollLeft = Math.max(0, left - chartScroll.clientWidth / 2 + activeChartBar.offsetWidth / 2);
      }
    }
  }
  const tabs = [
    [elements.hexTab, "hex"],
    [elements.frameTab, "frame"],
    [elements.overviewTab, "overview"],
    [elements.frameTableTab, "frame-table"],
    [elements.traceTab, "trace"],
    [elements.compareTab, "compare"],
  ];
  for (const [button, view] of tabs) {
    const active = state.view === view;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
    button.tabIndex = active ? 0 : -1;
  }
  const activeTab = tabs.find(([, view]) => state.view === view)?.[0];
  if (activeTab) elements.viewportContent.setAttribute("aria-labelledby", activeTab.id);
  elements.viewportContent.querySelectorAll("[data-overview-frame]").forEach((button) => {
    button.addEventListener("click", () => selectFrame(Number(button.dataset.overviewFrame)));
  });
  elements.viewportContent.querySelector("[data-frame-chart-metric]")?.addEventListener("change", (event) => {
    state.frameChartMetric = event.currentTarget.value;
    renderSelection();
  });
  bindSnapshotControls();
}

async function renderHeaderTrace() {
  if (state.headerTrace?.status === "ready") {
    const entries = state.headerTrace.value.entries.filter(({ frameIndex }) =>
      state.selectedFrameId === null || frameIndex === null || frameIndex === state.selectedFrameId,
    );
    const selectedFrame = state.report.frames.find(({ frameId }) => frameId === state.selectedFrameId);
    const selectedObuIds = new Set(selectedFrame?.obuIds ?? []);
    const nativeFields = buildNativeTraceFieldMap(state.report.syntaxNodes
      .filter(({ obuId }) => selectedObuIds.has(obuId)));
    let matches = 0;
    let mismatches = 0;
    const rows = entries.map((entry) => {
      const { comparable, match, nativeValue } = compareTraceEntry(nativeFields, entry);
      if (match) matches += 1;
      if (comparable && !match) mismatches += 1;
      const comparison = comparable ? `<span class="trace-compare ${match ? "match" : "mismatch"}" title="OpenVideoAnalyzer=${nativeValue}">${match ? "✓" : `≠ ${nativeValue}`}</span>` : "";
      return `<div class="trace-row"><span>${entry.frameIndex === null ? "extra" : `F${entry.frameIndex}`}</span><b>${escapeHtml(entry.section)}</b><code>${escapeHtml(entry.name)}</code><em>bit ${entry.bitOffset}</em><output>${entry.value}</output>${comparison}</div>`;
    }).join("");
    elements.viewportContent.innerHTML = `<div class="trace-view"><div class="trace-provenance">Supplementary comparison · ffmpeg trace_headers · bit offset uses OBU relative offsets, not absolute file offsets</div><div class="trace-summary"><span>Comparable parser fields <b>${matches + mismatches}</b></span><span class="match">Matched <b>${matches}</b></span><span class="${mismatches ? "mismatch" : "match"}">Mismatched <b>${mismatches}</b></span></div>${rows || `<div class="preview-error">No fields for this frame: trace fields</div>`}</div>`;
    return;
  }
  if (state.headerTrace?.status === "error") {
    elements.viewportContent.innerHTML = `<div class="preview-error">FFmpeg Trace unavailable<br><small>${escapeHtml(state.headerTrace.message)}</small></div>`;
    return;
  }
  elements.viewportContent.innerHTML = `<div class="preview-loading"><span class="spinner"></span><p>Running FFmpeg trace_headers</p></div>`;
  if (state.headerTrace?.status === "loading") return;
  state.headerTrace = { status: "loading" };
  const controller = replaceController("trace");
  try {
    const response = await fetch(mediaFetchUrl("/api/header-trace"), {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: mediaFetchBody(),
      signal: controller.signal,
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw new Error(failure.error ?? `HTTP ${response.status}`);
    }
    state.headerTrace = { status: "ready", value: await response.json() };
  } catch (error) {
    state.headerTrace = error.name === "AbortError"
      ? null
      : { status: "error", message: error.message };
  } finally {
    if (state.controllers.get("trace") === controller) state.controllers.delete("trace");
  }
  if (state.view === "trace") renderHeaderTrace();
}

function comparisonEnvelope(reference, candidate) {
  const magic = new TextEncoder().encode("AV1SCOPECMP1");
  const output = new Uint8Array(magic.length + 4 + reference.length + candidate.length);
  output.set(magic, 0);
  new DataView(output.buffer).setUint32(magic.length, reference.length, false);
  output.set(reference, magic.length + 4);
  output.set(candidate, magic.length + 4 + reference.length);
  return output;
}

async function renderComparison() {
  if (!hasMediaSource()) {
    elements.viewportContent.innerHTML = `<div class="preview-error">Load a media stream first to compare frames</div>`;
    return;
  }
  if (!state.comparison) {
    elements.viewportContent.innerHTML = `<div class="hero-empty"><span class="empty-icon">⇄</span><h1>Load a comparison stream</h1><p>Align by Frame ID to compare decoded luma using MAE, PSNR, SSIM, and the absolute difference distribution.</p><button class="secondary-button" id="inline-compare-button" type="button">Choose comparison stream</button></div>`;
    elements.viewportContent.querySelector("#inline-compare-button").addEventListener("click", () => elements.compareInput.click());
    return;
  }
  const frameId = state.selectedFrameId;
  if (frameId === null) {
    elements.viewportContent.innerHTML = `<div class="preview-error">This input has no comparable container frames</div>`;
    return;
  }
  const record = state.comparisonMetrics.get(frameId);
  if (record?.status === "ready") {
    const value = record.value;
    const previews = state.comparisonPreviews.get(frameId);
    if (!previews || previews.status !== "ready") {
      elements.viewportContent.innerHTML = `<div class="preview-loading"><span class="spinner"></span><p>Generating both frame previews</p></div>`;
      if (!previews) loadComparisonPreviews(frameId);
      return;
    }
    const maxCount = Math.max(...value.differenceHistogram, 1);
    const bars = value.differenceHistogram.map((count, difference) => `<i data-css-height="${Math.max(.5, count / maxCount * 100)}%" title="|ΔY|=${difference}: ${count}"></i>`).join("");
    elements.viewportContent.innerHTML = `<div class="compare-view"><div class="compare-heading"><div><span>REFERENCE</span><b>${escapeHtml(state.file.name)}</b></div><strong>Frame ${frameId}</strong><div><span>CANDIDATE</span><b>${escapeHtml(state.comparison.file.name)}</b></div></div><section class="wipe-card"><div class="wipe-stage"><img src="${previews.referenceUrl}" alt="Reference Frame ${frameId}"><div class="wipe-candidate" data-css-wipe="50%"><img src="${previews.candidateUrl}" alt="Candidate Frame ${frameId}"></div><span class="wipe-line" data-css-wipe="50%"></span></div><label>Wipe position <input id="wipe-slider" type="range" min="0" max="100" value="50"></label></section><section class="metric-grid compare-metrics"><div class="metric"><span>Y-PSNR</span><b>${value.psnr === null ? "∞" : value.psnr.toFixed(3)} dB</b></div><div class="metric"><span>Global SSIM</span><b>${value.ssim.toFixed(6)}</b></div><div class="metric"><span>MAE</span><b>${value.mae.toFixed(4)}</b></div><div class="metric"><span>Max |ΔY|</span><b>${value.maximumAbsoluteError}</b></div></section><section class="analysis-card"><header><h3>Absolute luma difference</h3><span>${value.identical ? "Identical pixels" : `${value.pixelCount} pixels`}</span></header><div class="difference-histogram">${bars}</div><div class="difference-axis"><span>0</span><span>64</span><span>128</span><span>192</span><span>255</span></div></section><p class="metric-note">SSIM uses global frame statistics. Record the metric version and color/bit-depth conversion settings for formal reports.</p></div>`;
    applyDataStyles(elements.viewportContent);
    elements.viewportContent.querySelector("#wipe-slider").addEventListener("input", (event) => {
      const wipe = `${event.target.value}%`;
      elements.viewportContent.querySelector(".wipe-candidate").style.setProperty("--wipe", wipe);
      elements.viewportContent.querySelector(".wipe-line").style.setProperty("--wipe", wipe);
    });
    return;
  }
  if (record?.status === "error") {
    elements.viewportContent.innerHTML = `<div class="preview-error">Comparison failed<br><small>${escapeHtml(record.message)}</small></div>`;
    return;
  }
  elements.viewportContent.innerHTML = `<div class="preview-loading"><span class="spinner"></span><p>Decoding and comparing Frame ${frameId}</p></div>`;
  if (record?.status === "loading") return;
  state.comparisonMetrics.set(frameId, { status: "loading" });
  const controller = replaceController("compare");
  try {
    let response;
    if (state.mediaSessionId || state.comparison.sessionId) {
      const loc = frameMediaLocation(frameId);
      const useWindow = Boolean(state.mediaSessionId && loc.windowId && loc.localFrameIndex !== null);
      const refLocal = useWindow ? loc.localFrameIndex : frameId;
      let compareUrl = `/api/compare-frame?frame=${frameId}&localFrame=${refLocal}&candidateFrame=${frameId}`;
      if (state.mediaSessionId) {
        compareUrl += `&session=${encodeURIComponent(state.mediaSessionId)}`;
        if (useWindow) compareUrl += `&window=${encodeURIComponent(loc.windowId)}`;
        else compareUrl += "&source=full";
      }
      if (state.comparison.sessionId) {
        compareUrl += `&candidateSession=${encodeURIComponent(state.comparison.sessionId)}&candidateSource=full`;
      }
      response = await fetch(compareUrl, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: state.comparison.sessionId ? "" : state.comparison.bytes,
        signal: controller.signal,
      });
    } else {
      response = await fetch(`/api/compare-frame?frame=${frameId}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: comparisonEnvelope(state.bytes, state.comparison.bytes),
        signal: controller.signal,
      });
    }
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw new Error(failure.error ?? `HTTP ${response.status}`);
    }
    state.comparisonMetrics.set(frameId, { status: "ready", value: await response.json() });
  } catch (error) {
    if (error.name === "AbortError") state.comparisonMetrics.delete(frameId);
    else state.comparisonMetrics.set(frameId, { status: "error", message: error.message });
  } finally {
    if (state.controllers.get("compare") === controller) state.controllers.delete("compare");
  }
  if (state.view === "compare" && state.selectedFrameId === frameId) renderComparison();
}

async function loadComparisonPreviews(frameId) {
  state.comparisonPreviews.set(frameId, { status: "loading" });
  const controller = replaceController("compare-preview");
  try {
    const decodeSource = async ({ bytes = null, sessionId = null, windowId = null, localFrame = frameId, preferFull = false }) => {
      let url = `/api/preview?frame=${localFrame}`;
      if (sessionId) {
        url += `&session=${encodeURIComponent(sessionId)}`;
        if (windowId) url += `&window=${encodeURIComponent(windowId)}`;
        else if (preferFull) url += "&source=full";
      }
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: sessionId ? "" : bytes,
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`preview HTTP ${response.status}`);
      return URL.createObjectURL(await response.blob());
    };
    const loc = frameMediaLocation(frameId);
    const useRefWindow = Boolean(state.mediaSessionId && loc.windowId && loc.localFrameIndex !== null);
    const [referenceUrl, candidateUrl] = await Promise.all([
      decodeSource({
        bytes: state.bytes,
        sessionId: state.mediaSessionId,
        windowId: useRefWindow ? loc.windowId : null,
        localFrame: useRefWindow ? loc.localFrameIndex : frameId,
        preferFull: Boolean(state.mediaSessionId && !useRefWindow),
      }),
      decodeSource({
        bytes: state.comparison.bytes,
        sessionId: state.comparison.sessionId ?? null,
        localFrame: frameId,
        preferFull: Boolean(state.comparison.sessionId),
      }),
    ]);
    state.comparisonPreviews.set(frameId, { status: "ready", referenceUrl, candidateUrl });
  } catch (error) {
    if (error.name === "AbortError") state.comparisonPreviews.delete(frameId);
    else {
      state.comparisonPreviews.set(frameId, { status: "error", message: error.message });
      state.comparisonMetrics.set(frameId, { status: "error", message: error.message });
    }
  } finally {
    if (state.controllers.get("compare-preview") === controller) state.controllers.delete("compare-preview");
  }
  if (state.view === "compare" && state.selectedFrameId === frameId) renderComparison();
}

function formatStatistic(value, digits = 2) {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return Number.isInteger(value) ? value.toLocaleString() : value.toFixed(digits);
}

function formatPercent(value) {
  return value === null || value === undefined || !Number.isFinite(value)
    ? "—" : `${(value * 100).toFixed(2)}%`;
}

function renderBlockDistribution(title, distribution, maximumItems = 8) {
  const items = distribution.items.slice(0, maximumItems);
  const rows = items.map((item) => `<div class="block-stat-row" title="${escapeHtml(`${item.count} records · ${formatPercent(item.areaRatio)} of known record-area`)}"><span>${escapeHtml(item.label)}</span><i><b data-css-bar="${Math.max(1, (item.areaRatio ?? 0) * 100)}%"></b></i><output>${item.count.toLocaleString()} · ${formatPercent(item.areaRatio)}</output></div>`).join("");
  const truncated = distribution.items.length > maximumItems
    ? `<small>Top ${maximumItems} / ${distribution.items.length} values</small>` : "";
  return `<section class="block-stat-card"><header><h4>${escapeHtml(title)}</h4><span>known ${distribution.knownCount.toLocaleString()} · missing ${distribution.missingCount.toLocaleString()}</span></header>${rows || `<div class="block-stat-empty">No produced values</div>`}${truncated}</section>`;
}

function renderBlockStatisticsPanel(statistics, motionLegend = "", quantizerName = "QIndex") {
  const coverage = statistics.coverage;
  const overlap = coverage.status === "exact"
    ? `${formatStatistic(coverage.overlapArea, 0)} px²`
    : `Unavailable · >${coverage.recordLimit.toLocaleString()} records`;
  const qindex = statistics.qindex;
  const coefficients = statistics.coefficients;
  const qMaximum = Math.max(...statistics.qindexHistogram.bins.map(({ area }) => area), 1);
  const qHistogram = statistics.qindexHistogram.bins.map((bin) => `<i data-css-height="${Math.max(bin.area ? 3 : 0, bin.area / qMaximum * 100)}%" title="Q ${bin.minimum}–${bin.maximum}: ${bin.count} records · ${formatPercent(bin.areaRatio)} known record-area"><b></b><span>${bin.minimum}</span></i>`).join("");
  return `<details class="block-statistics-panel"><summary><span>Block statistics · luma</span><small>Coverage, ${escapeHtml(quantizerName)} and coding distribution</small></summary>
    <div class="block-stat-metrics">
      <div><span>Luma records</span><b>${statistics.lumaRecordCount.toLocaleString()}</b><small>${statistics.nonLumaRecordCount.toLocaleString()} non-luma excluded</small></div>
      <div><span>Exact coverage</span><b>${coverage.status === "exact" ? formatPercent(coverage.coverageRatio) : "—"}</b><small>${coverage.status === "exact" ? `${formatStatistic(coverage.coveredArea, 0)} / ${formatStatistic(coverage.frameArea, 0)} px²` : coverage.status}</small></div>
      <div><span>Overlap area</span><b>${overlap}</b><small>duplicate sum ${formatStatistic(coverage.duplicateArea, 0)} px²</small></div>
      <div><span>${escapeHtml(quantizerName)}</span><b>${formatStatistic(qindex.areaWeightedMean)}</b><small>min ${formatStatistic(qindex.minimum)} · p50 ${formatStatistic(qindex.median)} · p95 ${formatStatistic(qindex.p95)} · max ${formatStatistic(qindex.maximum)} · missing ${qindex.missingCount}</small></div>
      <div><span>Non-zero coefficients</span><b>${formatStatistic(coefficients.sum, 0)}</b><small>mean ${formatStatistic(coefficients.mean)} · max ${formatStatistic(coefficients.maximum)} · missing ${coefficients.missingCount}</small></div>
      <div><span>Skip blocks</span><b>${statistics.skipCount.toLocaleString()}</b></div>
    </div>
    <section class="block-q-histogram"><header><h4>${escapeHtml(quantizerName)} distribution</h4><span>16-value bins · area weighted</span></header><div>${qHistogram}</div></section>
    <div class="block-distribution-grid">
      ${renderBlockDistribution("Prediction mode", statistics.distributions.mode)}
      ${renderBlockDistribution("Partition", statistics.distributions.partition)}
      ${renderBlockDistribution("Block size", statistics.distributions.blockSize)}
      ${renderBlockDistribution("Transform size", statistics.distributions.transformSize)}
      ${renderBlockDistribution("Segment", statistics.distributions.segment)}
    </div>
    ${motionLegend ? `<section class="block-motion-details"><h4>Motion vectors · all block records</h4>${motionLegend}</section>` : ""}
  </details>`;
}

async function renderFramePreview() {
  const target = picturePreviewTarget();
  const { frameId, cacheKey, previewIndex, windowId, windowLoaded, requestFrameIndex } = target;
  const codec = reportCodec(state.report);
  releaseBlockRenderer();
  if (frameId === null) {
    elements.viewportContent.innerHTML = `<div class="preview-error">Raw ${escapeHtml(codecUnitLabel(codec))} streams have no decodable container frames</div>`;
    return;
  }
  const pictureControls = pictureControlsMarkup(target);
  if (!windowLoaded && state.mediaSessionId) {
    elements.viewportContent.innerHTML = `${pictureControls}<div class="preview-loading"><span class="spinner"></span><p>Decoding 30-frame window around Frame ${frameId}…</p></div>`;
    bindPictureControl();
    void ensureFrameWindowLoaded(frameId);
    return;
  }
  if (previewIndex == null || requestFrameIndex == null) {
    elements.viewportContent.innerHTML = `${pictureControls}<div class="preview-error">Preview unavailable for this picture.<br><small>No mapped display event is available; direct hidden-picture decoding is not supported yet.</small></div>`;
    bindPictureControl();
    return;
  }
  if (codec === "av1" && state.blockOverlaySnapshotId) void ensureStoredBlockOverlay(frameId);
  const frameOverlay = selectedPictureOverlay(frameId);
  const hasBlocks = (frameOverlay?.blocks.length ?? 0) > 0;
  const useFfmpegMv = codec === "h264" && !hasBlocks && state.analysisMode === "simple-motion";
  const activeCacheKey = useFfmpegMv ? `mv:${cacheKey}` : cacheKey;
  const cached = state.previews.get(activeCacheKey);
  if (cached?.status === "ready") {
    const frame = state.report.frames.find(({ frameId: id }) => id === frameId);
    const displaySummary = target.picture?.summary ?? displayedFrameSummary(state.report, frame);
    const width = (Number.isInteger(frameOverlay?.width) && frameOverlay.width > 0 ? frameOverlay.width : null)
      ?? displaySummary.frameWidth ?? state.report.container?.width ?? 1;
    const height = (Number.isInteger(frameOverlay?.height) && frameOverlay.height > 0 ? frameOverlay.height : null)
      ?? displaySummary.frameHeight ?? state.report.container?.height ?? 1;
    const pictureWidth = displaySummary.upscaledWidth ?? width;
    const pictureHeight = displaySummary.upscaledHeight ?? height;

    let sbSize = 64;
    let cuLabel = "SB";
    let tileLayout = null;
    let sliceLayout = null;
    let sliceBoundaryMarkup = "";
    let sliceList = [];

    if (codec === "h264") {
      const h264Grid = computeH264SliceGridLayout(displaySummary, width, height);
      sbSize = h264Grid?.mbSize ?? 16;
      cuLabel = "MB";
      sliceLayout = h264Grid;
      sliceList = h264Grid?.slices ?? [];
      sliceBoundaryMarkup = (h264Grid?.boundaryPaths ?? []).map((path) => {
        const pts = path.points.map((pt) => `${pt.x},${pt.y}`).join(" ");
        return `<polyline points="${pts}"></polyline>`;
      }).join("");
    } else if (codec === "hevc") {
      const hevcGrid = computeHevcGridLayout(displaySummary, width, height);
      sbSize = hevcGrid?.ctuSize ?? (displaySummary.codingUnitSize ?? state.report.syntaxNodes.find(({ path }) => path === "sps.ctu_size")?.value ?? 64);
      cuLabel = "CTU";
      tileLayout = hevcGrid?.tileLayout ?? null;
      sliceList = hevcGrid?.tileLayout?.slices ?? [];
      if (sliceList.length > 1) {
        sliceBoundaryMarkup = sliceList.slice(1).map((slice) => {
          if (slice.ctuCol === 0) {
            return `<line x1="0" y1="${slice.y}" x2="${width}" y2="${slice.y}"></line>`;
          }
          const yBottom = Math.min(height, slice.y + sbSize);
          return `<polyline points="0,${yBottom} ${slice.x},${yBottom} ${slice.x},${slice.y} ${width},${slice.y}"></polyline>`;
        }).join("");
      }
    } else if (codec === "vp9") {
      sbSize = 64;
      cuLabel = "SB";
      tileLayout = computeVp9TileGridLayout(displaySummary, width, height);
    } else {
      const use128 = state.report.syntaxNodes.find(({ path }) => path === "sequence_header.use_128x128_superblock")?.value === 1;
      sbSize = use128 ? 128 : 64;
      cuLabel = "SB";
      const tileInfo = resolveTileSummary(state.report, frame, displaySummary);
      tileLayout = computeTileGridLayout(tileInfo.summary, width, height, sbSize, { tileByteSizes: tileInfo.tileByteSizes });
    }

    const hasSliceOverlay = sliceList.length > 1;
    const hasPartitionOverlay = Boolean(tileLayout || sliceLayout || codec !== "av1");
    const hasFfmpegMotion = codec === "h264" && !hasBlocks && state.health?.capabilities?.framePreview !== false;
    const modes = analysisModes(frameOverlay?.blocks ?? [], overlaySupportsFeature, {
      codec,
      hasPartitionOverlay,
      hasFfmpegMotion,
    });
    let activeMode = modes.find(({ id }) => id === state.analysisMode);
    if (!activeMode?.available) activeMode = modes.find(({ id }) => id === "yuv");
    if (activeMode.id !== "info-overlays" || !["qindex", "quant-delta"].includes(state.overlayLayer)) state.overlayLayer = activeMode.layer;
    const layerFeatures = { mode: "mode", partition: null, none: null, qindex: "qindex", "quant-delta": "qindex", coefficients: "coefficient", motion: "motion-vector" };
    if (hasBlocks && (!(state.overlayLayer in layerFeatures) || (layerFeatures[state.overlayLayer] !== null && !overlaySupportsFeature(layerFeatures[state.overlayLayer])))) {
      state.overlayLayer = "partition";
    }

    const showCuInitially = hasBlocks
      ? (state.overlayLayer !== "none" && state.showSuperblockGrid)
      : (activeMode.id === "coding-flow" ? (state.showPartitionGrid ?? true) : (activeMode.id === "yuv" && state.showSuperblockGrid));
    const lines = [];
    for (let x = sbSize; x < width; x += sbSize) lines.push(`<line x1="${x}" y1="0" x2="${x}" y2="${height}"></line>`);
    for (let y = sbSize; y < height; y += sbSize) lines.push(`<line x1="0" y1="${y}" x2="${width}" y2="${y}"></line>`);
    const grid = `<svg class="superblock-grid ${showCuInitially ? "" : "hidden"}" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true"><rect x=".5" y=".5" width="${Math.max(0, width - 1)}" height="${Math.max(0, height - 1)}"></rect>${lines.join("")}</svg>`;
    const blocks = hasBlocks ? `<canvas class="block-overlay" width="${width}" height="${height}" aria-label="Coding blocks and motion vectors"></canvas>` : "";

    const isTileGridVisible = () => Boolean(tileLayout) && !useFfmpegMv && (state.overlayLayer === "none" ? state.showTileGridInYuv : state.showTileGrid);
    const tileVisibleInitially = isTileGridVisible();
    const tileGridLines = tileLayout ? [
      ...tileLayout.verticalLines.map((x) => `<line x1="${x}" y1="0" x2="${x}" y2="${height}"></line>`),
      ...tileLayout.horizontalLines.map((y) => `<line x1="0" y1="${y}" x2="${width}" y2="${y}"></line>`),
    ] : [];
    const tileGrid = tileLayout
      ? `<svg class="tile-grid ${tileVisibleInitially ? "" : "hidden"}" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true"><rect x="1" y="1" width="${Math.max(0, width - 2)}" height="${Math.max(0, height - 2)}"></rect>${tileGridLines.join("")}</svg>`
      : "";
    const tileBadges = tileLayout
      ? `<div class="tile-badges ${tileVisibleInitially ? "" : "hidden"}" aria-hidden="true">${tileLayout.tiles.map((tile) => {
        const sizeNote = tileLayout.tileCount <= 16 && Number.isFinite(tile.byteSize) ? ` · ${formatBytes(tile.byteSize)}` : "";
        return `<span class="tile-badge" data-css-left="${(tile.x / width * 100).toFixed(4)}%" data-css-top="${(tile.y / height * 100).toFixed(4)}%">T${tile.tileIndex}${escapeHtml(sizeNote)}</span>`;
      }).join("")}</div>`
      : "";
    const tileToggleMarkup = tileLayout
      ? `<label class="overlay-toggle"><input id="tile-grid-toggle" type="checkbox" ${tileVisibleInitially ? "checked" : ""}> Tile grid (${tileLayout.tileCols}×${tileLayout.tileRows})</label>`
      : "";

    const isSliceGridVisible = () => hasSliceOverlay && !useFfmpegMv && (state.overlayLayer === "none" ? Boolean(state.showSliceGridInYuv) : (state.showSliceGrid ?? true));
    const sliceVisibleInitially = isSliceGridVisible();
    const sliceGrid = hasSliceOverlay && sliceBoundaryMarkup
      ? `<svg class="slice-grid ${sliceVisibleInitially ? "" : "hidden"}" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">${sliceBoundaryMarkup}</svg>`
      : "";
    const sliceBadges = hasSliceOverlay
      ? `<div class="slice-badges ${sliceVisibleInitially ? "" : "hidden"}" aria-hidden="true">${sliceList.slice(0, 32).map((slice) => {
        const detail = sliceList.length <= 16
          ? `${slice.sliceType ? ` · ${slice.sliceType}` : ""}${Number.isFinite(slice.sliceQp) ? ` · QP ${slice.sliceQp}` : ""}`
          : "";
        return `<span class="slice-badge" data-css-left="${(slice.x / width * 100).toFixed(4)}%" data-css-top="${(slice.y / height * 100).toFixed(4)}%">S${slice.sliceIndex}${escapeHtml(detail)}</span>`;
      }).join("")}</div>`
      : "";
    const sliceToggleMarkup = hasSliceOverlay
      ? `<label class="overlay-toggle"><input id="slice-grid-toggle" type="checkbox" ${sliceVisibleInitially ? "checked" : ""}> Slices (${sliceList.length})</label>`
      : "";

    const frameOverlayData = frameOverlay;
    const qpMax = frameOverlayData?.qpMax ?? (codec === "h264" || codec === "hevc" ? 51 : 255);
    const dynamicKey = dynamicBlockCacheKey(codec, requestFrameIndex, windowId);
    const dynamicEntry = codec !== "av1" ? state.dynamicBlocks.get(dynamicKey) : null;
    if (!hasBlocks && codec !== "av1" && !dynamicEntry) {
      void ensureDynamicBlockOverlay(codec, requestFrameIndex, width, height, cacheKey, windowId);
    }

    const layerOption = (value, label) => {
      const available = (layerFeatures[value] === null || overlaySupportsFeature(layerFeatures[value]))
        && (value !== "quant-delta" || frameOverlay?.blocks.some((block) => Number.isFinite(block.quantDelta)));
      return `<option value="${value}" ${state.overlayLayer === value ? "selected" : ""} ${available ? "" : "disabled"}>${label}${available ? "" : " (unavailable)"}</option>`;
    };
    let blockStatistics = hasBlocks ? state.blockStatisticsCache.get(frameOverlay.blocks) : null;
    if (hasBlocks && !blockStatistics) {
      blockStatistics = summarizeBlockStatistics(frameOverlay.blocks, { frameWidth: width, frameHeight: height });
      state.blockStatisticsCache.set(frameOverlay.blocks, blockStatistics);
    }
    if (blockStatistics && blockStatistics.filterCounts[state.blockVisibilityFilter] === 0) {
      state.blockVisibilityFilter = blockStatistics.filterCounts.all > 0 ? "all" : "all-planes";
    }
    const motionSummary = blockStatistics?.motion ?? null;
    const motionFeatureAvailable = overlaySupportsFeature("motion-vector");
    const hasMotionVectors = motionFeatureAvailable && (motionSummary?.vectorCount ?? 0) > 0;
    const qpLayerLabel = qpMax <= 51 ? "QP" : "QIndex";
    const layerControls = hasBlocks ? `<div class="block-controls">
      <label ${activeMode.id === "info-overlays" ? "" : "hidden"}>Overlay <select id="block-layer">${activeMode.id === "info-overlays" ? `${layerOption("qindex", qpLayerLabel)}${layerOption("quant-delta", "QP delta")}` : layerOption(activeMode.layer, activeMode.label)}</select></label>
      <label><input id="block-borders" type="checkbox" ${state.showBlockBorders ? "checked" : ""}>Block borders</label>
      <label>Labels <select id="block-labels" ${["mode", "coefficients", "motion", "qindex", "quant-delta"].includes(state.overlayLayer) ? "" : "disabled"}>${[["auto", "Auto"], ["selected", "Selected block"], ["off", "Off"]].map(([value, label]) => `<option value="${value}" ${state.blockLabels === value ? "selected" : ""}>${label}</option>`).join("")}</select></label>
      <label class="motion-toggle" title="Show prediction offsets from each block center. Expand Motion vector guide for units and reference colors."><input id="mv-toggle" type="checkbox" ${state.showMotionVectors && hasMotionVectors ? "checked" : ""} ${hasMotionVectors ? "" : "disabled"}>Motion vectors</label>
      </div>${renderMotionVectorGuide()}<details class="analysis-disclosure"${state.blockVisibilityFilter !== "all" ? " open" : ""}><summary>Overlay settings${state.blockVisibilityFilter !== "all" ? ` · Filter: ${escapeHtml(state.blockVisibilityFilter)}` : ""}</summary><div class="block-controls">
      <label>Filter <select id="block-filter">${[
        ["all", "All luma"], ["intra", "Intra"], ["inter", "Inter"], ["skip", "Skip"],
        ["compound", "Compound"], ["motion", "Has MV"], ["coeff", "Non-zero coeff"], ["all-planes", "All planes"],
      ].map(([value, label]) => `<option value="${value}" ${state.blockVisibilityFilter === value ? "selected" : ""} ${blockStatistics.filterCounts[value] === 0 ? "disabled" : ""}>${label} (${blockStatistics.filterCounts[value]})</option>`).join("")}</select></label>
      <label>Overlay opacity <input id="block-opacity" type="range" min="5" max="80" value="${Math.round(state.overlayOpacity * 100)}"></label>
      <label><input id="dim-analysis-picture" type="checkbox" ${state.dimAnalysisPicture ? "checked" : ""}>Dim picture in analysis modes</label>
      <label>Vectors <select id="mv-component" ${hasMotionVectors ? "" : "disabled"}><option value="all" ${state.motionVectorComponent === "all" ? "selected" : ""}>All</option><option value="primary" ${state.motionVectorComponent === "primary" ? "selected" : ""}>MV 1</option><option value="secondary" ${state.motionVectorComponent === "secondary" ? "selected" : ""}>MV 2</option></select></label>
      <label>MV scale <input id="mv-scale" type="range" min="1" max="16" step="1" value="${state.motionVectorScale}" ${hasMotionVectors ? "" : "disabled"}><output id="mv-scale-value">${state.motionVectorScale}×</output></label>
      <label>MV opacity <input id="mv-opacity" type="range" min="10" max="100" value="${Math.round(state.motionVectorOpacity * 100)}" ${hasMotionVectors ? "" : "disabled"}></label>
      <label>Min magnitude <select id="mv-minimum" ${hasMotionVectors ? "" : "disabled"}>${[0, 0.25, 0.5, 1, 2, 4].map((value) => `<option value="${value}" ${state.motionVectorMinimumMagnitude === value ? "selected" : ""}>${value} px</option>`).join("")}</select></label>
    </div></details>` : "";

    const structuralLegendItems = [];
    if (!hasBlocks && activeMode.id === "coding-flow") {
      if (showCuInitially) structuralLegendItems.push(`<span>${sbSize}×${sbSize} ${escapeHtml(cuLabel)} grid<i class="partition-legend-swatch cu"></i></span>`);
      if (tileLayout && tileVisibleInitially) structuralLegendItems.push(`<span>Tile boundaries (${tileLayout.tileCols}×${tileLayout.tileRows})<i class="partition-legend-swatch tile"></i></span>`);
      if (hasSliceOverlay && sliceVisibleInitially) structuralLegendItems.push(`<span>Slice boundaries (${sliceList.length})<i class="partition-legend-swatch slice"></i></span>`);
    }
    const structuralLegend = structuralLegendItems.length
      ? `<div class="block-layer-legend">${structuralLegendItems.join("")}</div>`
      : "";
    const quickLegend = state.overlayLayer === "qindex"
      ? `<div class="preview-quick-legend qp-legend"><span>${escapeHtml(qpLayerLabel)} 0</span><i class="qp-gradient" aria-hidden="true"></i><span>${escapeHtml(qpLayerLabel)} ${qpMax}</span><small>Block colors compare quantization within this picture</small></div>`
      : state.overlayLayer === "quant-delta"
        ? `<div class="preview-quick-legend qp-legend"><span>Negative Δ</span><i class="quant-delta-gradient" aria-hidden="true"></i><span>Positive Δ</span><small>Gray = zero delta</small></div>`
        : state.overlayLayer === "mode"
        ? `<div class="preview-quick-legend"><span><i data-css-color="#36d4ba"></i>Intra</span><span><i data-css-color="#4ba4ff"></i>Inter</span><span><i data-css-color="#ffb547"></i>Skip</span></div>`
        : state.overlayLayer === "motion"
          ? `<div class="preview-quick-legend"><span><i data-css-color="#35d4ba"></i>L0 / MV 1</span><span><i data-css-color="#ff6777"></i>L1 / MV 2</span><small>Small vectors below ${state.motionVectorMinimumMagnitude} px are hidden</small></div>`
          : "";

    const motionReferences = motionSummary ? Object.entries(motionSummary.referenceSlotCounts)
      .map(([slot, count], index) => `<span><i data-css-mv-color="${motionVectorColorCss(Number(slot), index)}"></i>${["h264", "hevc"].includes(codec) ? `L${slot}` : `Ref ${slot}`} <b>${count}</b></span>`).join("") : "";
    const motionLegend = hasBlocks && motionFeatureAvailable ? `<div class="motion-vector-summary"><div><span>MV <b>${motionSummary.vectorCount}</b></span><span>Compound <b>${motionSummary.compoundBlockCount}</b></span><span>Zero <b>${motionSummary.zeroVectorCount}</b></span><span>Mean <b>${formatMotionPixels(motionSummary.meanMagnitudePixels)}</b></span><span>Max <b>${formatMotionPixels(motionSummary.maximumMagnitudePixels)}</b></span>${motionSummary.unknownPrecisionCount ? `<span class="warning">Unknown precision <b>${motionSummary.unknownPrecisionCount}</b></span>` : ""}</div><div class="motion-reference-legend">${motionReferences || "No reference slots"}</div></div>` : "";
    const blockStatisticsPanel = blockStatistics ? renderBlockStatisticsPanel(blockStatistics, motionLegend, qpLayerLabel) : "";
    const visibleBlockCount = blockStatistics?.filterCounts[state.blockVisibilityFilter] ?? 0;
    const noBlocksMessage = codec !== "av1"
      ? (dynamicEntry?.status === "loading" || (!dynamicEntry && (state.health?.onDemandBlockInspectionCodecs?.[codec] ?? state.health?.blockInspectionCodecs?.[codec]) !== false))
        ? `Decoding ${codecDisplayName(codec)} block partitions, prediction modes, motion vectors, and QP…`
        : dynamicEntry?.status === "error"
          ? `Showing header-derived structure only. Block inspection: ${dynamicEntry.message}.`
          : `Header-derived ${codecDisplayName(codec)} structure${useFfmpegMv ? " · FFmpeg codecview motion vectors" : tileLayout ? ` · ${tileLayout.tileCols}×${tileLayout.tileRows} tile grid` : sliceList.length ? ` · ${sliceList.length} slice${sliceList.length === 1 ? "" : "s"}` : ""}.`
      : target.picture?.hidden
        ? "Block data unavailable for this picture. Hidden-picture overlays have not been exported."
        : state.report.blockInspection?.status === "failed"
          ? `${state.report.blockInspection.reason} (${state.report.blockInspection.code})`
          : state.report.blockInspection?.status === "ready"
            ? displaySummary.showExistingFrame
              ? `This frame reuses reference slot ${displaySummary.frameToShowMapIdx}; block records for the reused picture are unavailable.`
              : "No new block records for this frame. Select another frame to inspect coding blocks."
            : "Block inspection is disabled. Configure libaom inspection and reopen the stream, or import block data from Tools.";
    elements.viewportContent.innerHTML = `<div class="frame-preview">${pictureControls}<div class="preview-scroll"><div class="preview-stage"><img src="${cached.url}" alt="${escapeHtml(target.label)} decoded preview">${grid}${blocks}${tileGrid}${tileBadges}${sliceGrid}${sliceBadges}</div></div><div class="preview-caption"><span>${pictureWidth}×${pictureHeight}${pictureWidth !== width || pictureHeight !== height ? ` display · coded ${width}×${height}` : ""}</span><label class="overlay-toggle"><input id="sb-grid-toggle" type="checkbox" ${showCuInitially ? "checked" : ""}> ${sbSize}×${sbSize} ${escapeHtml(cuLabel)} grid</label>${tileToggleMarkup}${sliceToggleMarkup}</div>${layerControls}${structuralLegend}${quickLegend}<div class="overlay-note">${hasBlocks ? `<span id="block-visible-count">${visibleBlockCount}</span> / ${frameOverlay.blocks.length} blocks visible` : escapeHtml(noBlocksMessage)}</div>${blockStatisticsPanel}</div>`;
    applyDataStyles(elements.viewportContent);
    bindPictureControl();
    const stage = elements.viewportContent.querySelector(".preview-stage");
    stage.style.aspectRatio = `${pictureWidth} / ${pictureHeight}`;
    const fitWidth = `min(100%, ${pictureWidth / pictureHeight * 65}vh, ${pictureWidth / pictureHeight * 600}px)`;
    stage.style.width = state.previewZoom === "fit" ? fitWidth : `${pictureWidth * Number(state.previewZoom)}px`;
    const vpaTabModes = ["yuv", "coding-flow", "predictions", "simple-motion", "info-overlays", "residuals"];
    const modeById = new Map(modes.map((mode) => [mode.id, mode]));
    const modePills = `<div class="vpa-mode-tabs" role="tablist" aria-label="Picture overlay">${vpaTabModes.map((id) => {
      const mode = modeById.get(id);
      const available = Boolean(mode?.available);
      const selected = activeMode.id === id;
      const label = mode?.label ?? id;
      return `<button type="button" role="tab" class="vpa-mode-tab ${selected ? "active" : ""}" data-vpa-mode="${id}" aria-selected="${selected}" ${available ? "" : "disabled"} title="${escapeHtml(mode?.note ?? label)}">${escapeHtml(label)}</button>`;
    }).join("")}</div>`;
    stage.parentElement.insertAdjacentHTML("beforebegin", `<div class="preview-toolbar">${modePills}<label hidden>Mode <select id="analysis-mode">${modes.map((mode) => `<option value="${mode.id}" ${mode.id === activeMode.id ? "selected" : ""} ${mode.available ? "" : "disabled"} title="${escapeHtml(mode.note)}">${mode.label}${mode.available ? "" : " — unavailable"}</option>`).join("")}</select></label><label>Zoom <select id="preview-zoom" title="Ctrl + mouse wheel: zoom · Drag: pan · Double-click: fit">${previewZoomOptions()}</select></label><button id="preview-reset" class="secondary-button" type="button" title="Fit the whole picture and reset pan">Fit</button><span class="preview-gesture-hint">Ctrl + wheel: zoom · Wheel: scroll · Drag: pan · Double-click: fit</span></div><p class="mode-description"><strong>${escapeHtml(activeMode.label)}</strong> · ${escapeHtml(activeMode.note)}</p>`);
    const applyModeChange = (modeId) => {
      const mode = modes.find(({ id }) => id === modeId);
      if (!mode?.available) return;
      state.analysisMode = mode.id;
      state.showMotionVectors = mode.id === "simple-motion";
      if (mode.id === "yuv") state.selectedBlock = null;
      renderFramePreview();
      const obu = selectedObu();
      if (obu) renderInspector(obu, selectedNode(), state.selectedBlock);
    };
    elements.viewportContent.querySelector("#analysis-mode").addEventListener("change", (event) => {
      applyModeChange(event.target.value);
    });
    elements.viewportContent.querySelectorAll("[data-vpa-mode]").forEach((button) => {
      button.addEventListener("click", () => applyModeChange(button.dataset.vpaMode));
    });
    elements.viewportContent.querySelector("#preview-zoom").addEventListener("change", (event) => {
      state.previewPanCleanup?.zoomTo(event.target.value);
    });
    elements.viewportContent.querySelector("#sb-grid-toggle").addEventListener("change", (event) => {
      const checked = event.target.checked;
      if (!hasBlocks && activeMode.id === "coding-flow") state.showPartitionGrid = checked;
      else state.showSuperblockGrid = checked;
      elements.viewportContent.querySelector(".superblock-grid").classList.toggle("hidden", !checked);
    });
    const syncTileOverlayVisibility = () => {
      const visible = isTileGridVisible();
      elements.viewportContent.querySelector(".tile-grid")?.classList.toggle("hidden", !visible);
      elements.viewportContent.querySelector(".tile-badges")?.classList.toggle("hidden", !visible);
      const toggle = elements.viewportContent.querySelector("#tile-grid-toggle");
      if (toggle) toggle.checked = visible;
    };
    elements.viewportContent.querySelector("#tile-grid-toggle")?.addEventListener("change", (event) => {
      if (state.overlayLayer === "none") state.showTileGridInYuv = event.target.checked;
      else state.showTileGrid = event.target.checked;
      syncTileOverlayVisibility();
    });
    const syncSliceOverlayVisibility = () => {
      const visible = isSliceGridVisible();
      elements.viewportContent.querySelector(".slice-grid")?.classList.toggle("hidden", !visible);
      elements.viewportContent.querySelector(".slice-badges")?.classList.toggle("hidden", !visible);
      const toggle = elements.viewportContent.querySelector("#slice-grid-toggle");
      if (toggle) toggle.checked = visible;
    };
    elements.viewportContent.querySelector("#slice-grid-toggle")?.addEventListener("change", (event) => {
      if (state.overlayLayer === "none") state.showSliceGridInYuv = event.target.checked;
      else state.showSliceGrid = event.target.checked;
      syncSliceOverlayVisibility();
    });
    if (hasBlocks) setupBlockOverlay(frameOverlay.blocks, width, height, hasMotionVectors, { tileLayout, sbSize, cuLabel, codec, qpMax, syncTileOverlayVisibility });
    const previewViewport = elements.viewportContent.querySelector(".preview-scroll");
    previewViewport.tabIndex = 0;
    previewViewport.setAttribute("aria-label", "Frame viewer. Ctrl + wheel or +/- to zoom. Drag or arrow keys to pan. Home centers; 0 or double-click fits the picture.");
    state.previewPanCleanup = attachPreviewPan(previewViewport, { viewState: state.previewView,
      zoom: { sourceWidth: pictureWidth, fitWidth, onChange(value) {
        state.previewZoom = value;
        const control = elements.viewportContent.querySelector("#preview-zoom");
        if (control) { control.innerHTML = previewZoomOptions(); control.value = String(value); }
      } } });
    elements.viewportContent.querySelector("#preview-reset").addEventListener("click", () => state.previewPanCleanup?.reset());
    elements.viewportContent.querySelector(".frame-preview").insertAdjacentHTML("beforeend", `<details class="analysis-disclosure" id="luma-details"><summary>Luma statistics</summary></details>`);
    const lumaDetails = elements.viewportContent.querySelector("#luma-details");
    lumaDetails.addEventListener("toggle", () => {
      if (lumaDetails.open && !lumaDetails.dataset.loaded) {
        lumaDetails.dataset.loaded = "true";
        renderLumaStats(previewIndex, { windowId, requestFrameIndex });
      }
    });
    return;
  }
  if (cached?.status === "error") {
    elements.viewportContent.innerHTML = `${pictureControls}<div class="preview-error">Frame preview unavailable<br><small>${escapeHtml(cached.message)}</small></div>`;
    bindPictureControl();
    return;
  }
  elements.viewportContent.innerHTML = `${pictureControls}<div class="preview-loading"><span class="spinner"></span><p>Decoding ${escapeHtml(target.label)}${useFfmpegMv ? " (motion vectors)" : ""}</p></div>`;
  bindPictureControl();
  if (cached?.status === "loading") return;
  state.previews.set(activeCacheKey, { status: "loading" });
  const controller = replaceController("preview");
  try {
    const queryUrl = mediaFetchUrl(
      useFfmpegMv
        ? `/api/preview?frame=${requestFrameIndex}&overlay=mv`
        : `/api/preview?frame=${requestFrameIndex}`,
      { windowId },
    );
    const response = await fetch(queryUrl, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: mediaFetchBody(),
      signal: controller.signal,
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw new Error(failure.error ?? `HTTP ${response.status}`);
    }
    const blob = await response.blob();
    if (state.controllers.get("preview") !== controller) return;
    const url = URL.createObjectURL(blob);
    state.previews.set(activeCacheKey, { status: "ready", url });
    if (!useFfmpegMv) applyTimelineThumbnails();
  } catch (error) {
    if (state.controllers.get("preview") !== controller) return;
    if (error.name === "AbortError") state.previews.delete(activeCacheKey);
    else state.previews.set(activeCacheKey, { status: "error", message: error.message });
  } finally {
    if (state.controllers.get("preview") === controller) state.controllers.delete("preview");
  }
  if (state.view === "frame" && picturePreviewTarget().cacheKey === cacheKey) renderFramePreview();
}

function setupBlockOverlay(
  blocks,
  width,
  height,
  motionVectorsAvailable = false,
  { tileLayout = null, sbSize = 64, cuLabel = "SB", codec = "av1", qpMax = 255, syncTileOverlayVisibility = null } = {},
) {
  releaseBlockRenderer();
  const canvas = elements.viewportContent.querySelector(".block-overlay");
  if (!canvas) return;
  let visibleBlocks = filterBlockRecords(blocks, state.blockVisibilityFilter);
  let index = new BlockSpatialIndex(visibleBlocks);
  let hoveredBlock = null;
  try {
    const renderer = new BlockOverlayRenderer(canvas, width, height);
    state.blockRenderer = renderer;
    updateBlockHighlight(canvas, width, height);
    const legend = document.createElement("div");
    legend.className = "block-layer-legend";
    canvas.closest(".frame-preview").querySelector(".block-controls").after(legend);
    const annotations = document.createElement("div");
    annotations.className = "block-annotations";
    annotations.setAttribute("aria-hidden", "true");
    canvas.parentElement.append(annotations);
    const viewport = canvas.closest(".preview-scroll");
    const sourcePanel = document.createElement("div");
    sourcePanel.className = "prediction-sources";
    canvas.closest(".frame-preview").querySelector(".preview-caption").after(sourcePanel);
    let sourceKey = null, sourceController = null, sourceUrls = [];
    const clearSources = () => {
      sourceController?.abort(); sourceController = null;
      for (const url of sourceUrls) URL.revokeObjectURL(url);
      sourceUrls = [];
    };
    const paintSources = (block) => {
      const key = state.overlayLayer === "mode" && block ? `${state.selectedFrameId}:${block.blockId}` : null;
      if (sourceKey === key) return;
      sourceKey = key; clearSources(); sourcePanel.innerHTML = "";
      if (!key) return;
      const referenceState = referenceStateFor(state.selectedFrameId);
      const sources = blockPredictionSources(block, referenceState, state.overlay);
      if (!sources.length) {
        sourcePanel.innerHTML = `<p>${block.intraMode != null || block.mode === "intra" ? "Intra prediction uses neighbours in this picture, not another frame." : "No motion/reference data for this block."}</p>`;
        return;
      }
      sourceController = new AbortController();
      const controller = sourceController;
      const number = (value) => Number(value.toFixed(3));
      sourcePanel.innerHTML = `<header>Prediction sources · B${block.blockId}<small>Solid box: nominal MV source area. May overlap several coding blocks; interpolation and warping are not reconstructed.</small></header>${sources.map((source) => {
        const { picture, region } = source;
        const refWidth = picture?.summary.frameWidth, refHeight = picture?.summary.frameHeight;
        const crop = region ? `${region.x - Math.max(16, region.width / 2)} ${region.y - Math.max(16, region.height / 2)} ${region.width + Math.max(32, region.width)} ${region.height + Math.max(32, region.height)}` : null;
        const route = `${predictionReferenceLabel(source.reference, codec)} → cache slot ${source.slot ?? "?"} · header OBU ${picture?.obuId ?? "?"}`;
        return `<section class="prediction-source-card"><h4>Predictor ${source.index + 1} ← ${escapeHtml(pictureLabel(picture, { frameId: source.frameId }))}</h4><small>${escapeHtml(route)}</small>${samePacketReference(picture, referenceState) ? `<p>Same packet, different picture — still INTER.</p>` : ""}${region ? `<svg class="reference-picture" data-source-view="${source.index}" viewBox="${crop}" aria-label="Reference picture and source area"><image data-reference-image width="${refWidth}" height="${refHeight}"/><rect x="${block.x}" y="${block.y}" width="${block.width}" height="${block.height}" fill="none" stroke="#fff" stroke-dasharray="3 2" stroke-width="1" vector-effect="non-scaling-stroke"/><line x1="${block.x + block.width / 2}" y1="${block.y + block.height / 2}" x2="${region.x + region.width / 2}" y2="${region.y + region.height / 2}" stroke="#ffbf69" stroke-width="2" vector-effect="non-scaling-stroke"/><rect x="${region.x}" y="${region.y}" width="${region.width}" height="${region.height}" fill="#ffbf6930" stroke="#ffbf69" stroke-width="2" vector-effect="non-scaling-stroke"/></svg><div class="source-actions"><button type="button" data-source-full="${source.index}">Full reference</button>${picture.previewFrameId != null ? `<button type="button" data-source-jump="${picture.previewFrameId}">View picture in F${picture.previewFrameId}</button>` : ""}</div><p>Source (${number(region.x)}, ${number(region.y)}) · ${region.width}×${region.height} · Δ (${number(source.mv.x)}, ${number(source.mv.y)}) px</p><p>${source.overlaps.length ? `Overlaps ${source.overlaps.slice(0, 12).map((entry) => `B${entry.blockId}`).join(", ")}${source.overlaps.length > 12 ? ` +${source.overlaps.length - 12} more` : ""}` : picture.hidden ? "Hidden-picture coding block IDs unavailable" : "No overlapping coding block records"}</p><small data-source-status="${source.index}">${picture.previewFrameId == null ? "Decoded preview of this hidden picture is unavailable" : "Loading reference picture…"}</small>` : `<p>${escapeHtml(source.reason)}</p>`}</section>`;
      }).join("")}`;
      sourcePanel.querySelectorAll("[data-source-full]").forEach((button) => button.addEventListener("click", () => {
        const source = sources[Number(button.dataset.sourceFull)];
        const { region } = source;
        const full = button.dataset.expanded !== "true";
        button.dataset.expanded = String(full);
        button.textContent = full ? "Zoom source" : "Full reference";
        sourcePanel.querySelector(`[data-source-view="${source.index}"]`)?.setAttribute("viewBox", full ? `0 0 ${source.picture.summary.frameWidth} ${source.picture.summary.frameHeight}` : `${region.x - Math.max(16, region.width / 2)} ${region.y - Math.max(16, region.height / 2)} ${region.width + Math.max(32, region.width)} ${region.height + Math.max(32, region.height)}`);
      }));
      sourcePanel.querySelectorAll("[data-source-jump]").forEach((button) => button.addEventListener("click", () => selectFrame(Number(button.dataset.sourceJump))));
      for (const source of sources) {
        if (!source.region || source.picture?.previewFrameId == null) continue;
        const previewId = source.picture.previewIndex !== undefined ? source.picture.previewIndex : source.picture.previewFrameId;
        if (previewId == null) {
          const status = sourcePanel.querySelector(`[data-source-status="${source.index}"]`);
          if (status) status.textContent = "Display output mapping unavailable";
          continue;
        }
        (async () => {
          try {
            const cached = state.previews.get(`picture:${source.picture.obuId}`) ?? state.previews.get(previewId);
            let url = cached?.status === "ready" ? cached.url : null;
            if (!url) {
              const response = await fetch(mediaFetchUrl(`/api/preview?frame=${previewId}`), { method: "POST", headers: { "content-type": "application/octet-stream" }, body: mediaFetchBody(), signal: controller.signal });
              if (!response.ok) throw new Error(`HTTP ${response.status}`);
              const blob = await response.blob();
              if (controller.signal.aborted) return;
              url = URL.createObjectURL(blob); sourceUrls.push(url);
            }
            if (controller.signal.aborted) return;
            sourcePanel.querySelector(`[data-source-view="${source.index}"]`)?.querySelector("[data-reference-image]")?.setAttribute("href", url);
            const status = sourcePanel.querySelector(`[data-source-status="${source.index}"]`);
            if (status) status.textContent = "Dashed: current coordinates · Solid: source footprint";
          } catch (error) {
            if (controller.signal.aborted) return;
            const status = sourcePanel.querySelector(`[data-source-status="${source.index}"]`);
            if (status) status.textContent = `Reference preview unavailable: ${error.message}`;
          }
        })();
      }
    };
    const readout = document.createElement("div");
    readout.className = "block-image-readout";
    readout.setAttribute("role", "status");
    readout.setAttribute("aria-live", "polite");
    viewport.append(readout);
    const paintLabels = () => {
      if (state.blockRenderer !== renderer) return;
      const enabled = ["mode", "coefficients", "motion", "qindex", "quant-delta"].includes(state.overlayLayer);
      canvas.parentElement.classList.toggle("analysis-emphasis", enabled && state.dimAnalysisPicture);
      const labelControl = elements.viewportContent.querySelector("#block-labels");
      if (labelControl) labelControl.disabled = !enabled;
      const bounds = canvas.getBoundingClientRect();
      const options = {
        layer: state.overlayLayer, width, height, bounds,
        viewport: viewport.getBoundingClientRect?.() ?? bounds,
        selectedBlockId: state.selectedBlock?.blockId, labels: state.blockLabels,
        component: state.motionVectorComponent, minimumMagnitudePixels: state.motionVectorMinimumMagnitude,
        referenceState: referenceStateFor(state.selectedFrameId),
        showMotionVectors: state.showMotionVectors && motionVectorsAvailable,
      };
      const labels = layoutBlockAnnotations(visibleBlocks, options);
      paintBlockAnnotationElements(annotations, labels, document);
      paintSources(visibleBlocks.includes(state.selectedBlock) ? state.selectedBlock : null);
      readout.hidden = !enabled || state.blockLabels === "off";
      if (readout.hidden) { readout.innerHTML = ""; return; }
      const heading = { mode: "Predictions · source pictures", coefficients: "Residuals · coefficient density", motion: "Motion · prediction offsets" }[state.overlayLayer];
      const key = { mode: "← = INTER source · BI = two predictors · H1/H2 = hidden pictures in that packet", coefficients: "NZ = non-zero coefficients · % / bar = count ÷ block area · S/M/D = Sparse/Medium/Dense", motion: `R = reference identifier · (Δx, Δy) in pixels · Arrows ×${state.motionVectorScale}` }[state.overlayLayer];
      const selected = visibleBlocks.includes(state.selectedBlock) ? state.selectedBlock : visibleBlocks.includes(hoveredBlock) ? hoveredBlock : null;
      const content = selected && blockAnnotationContent(selected, state.overlayLayer, options);
      if (content && state.overlayLayer === "mode") {
        for (const source of blockPredictionSources(selected, options.referenceState, state.overlay)) {
          content.detail.push(`Predictor ${source.index + 1} source area: ${source.region ? `(${Number(source.region.x.toFixed(3))}, ${Number(source.region.y.toFixed(3))}) · ${source.region.width}×${source.region.height}` : source.reason}`);
        }
      }
      const currentPicture = state.overlayLayer === "mode" ? `<span>Current: ${escapeHtml(pictureLabel(options.referenceState?.picture, { frameId: state.selectedFrameId }))}</span><span>INTRA = same-picture neighbours · V/H = vertical/horizontal · SM = Smooth · PTH = Paeth</span>` : "";
      const markup = `<strong>${heading}</strong>${currentPicture}<span>${key}</span>${content ? `<div class="selected-block-readout"><b>${selected === state.selectedBlock ? "Selected" : "Hover"} B${selected.blockId} · ${selected.width}×${selected.height} · (${selected.x}, ${selected.y}) · ${escapeHtml(["Y", "U", "V"][selected.plane ?? 0] ?? selected.plane)}</b>${content.detail.map((line) => `<span>${escapeHtml(line)}</span>`).join("")}</div>` : `<small>${labels.length} / ${visibleBlocks.length} block labels · Hover to read · Click to pin · Zoom for more labels</small>`}`;
      if (readout.innerHTML !== markup) readout.innerHTML = markup;
    };
    let labelFrame = null;
    const scheduleLabels = (event) => {
      if (event?.type === "pointermove" && !event.buttons) return;
      if (labelFrame !== null) return;
      labelFrame = requestAnimationFrame(() => { labelFrame = null; paintLabels(); });
    };
    // Pan transforms do not trigger ResizeObserver. Repack after movement so
    // labels entering the viewport are never starved by the DOM label limit.
    const labelEvents = ["pointermove", "pointerup", "keydown", "dblclick", "scroll", "wheel"];
    for (const event of labelEvents) viewport.addEventListener(event, scheduleLabels);
    const resetControl = elements.viewportContent.querySelector("#preview-reset");
    resetControl?.addEventListener("click", scheduleLabels);
    const hover = (event) => {
      if (event.buttons || state.selectedBlock) return;
      const point = sourcePointFromClient(canvas.getBoundingClientRect(), event.clientX, event.clientY, width, height);
      const block = point ? index.pick(point.x, point.y) : null;
      if (block !== hoveredBlock) { hoveredBlock = block; paintLabels(); }
    };
    const leave = () => { if (hoveredBlock) { hoveredBlock = null; paintLabels(); } };
    canvas.addEventListener("pointermove", hover);
    canvas.addEventListener("pointerleave", leave);
    state.blockAnnotationCleanup = () => {
      for (const event of labelEvents) viewport.removeEventListener(event, scheduleLabels);
      resetControl?.removeEventListener("click", scheduleLabels);
      canvas.removeEventListener("pointermove", hover);
      canvas.removeEventListener("pointerleave", leave);
      if (labelFrame !== null) cancelAnimationFrame(labelFrame);
      annotations.remove();
      readout.remove();
      clearSources(); sourcePanel.remove();
    };
    const paint = () => {
      if (state.blockRenderer !== renderer) return;
      legend.innerHTML = "";
      const legendEntries = [...blockLayerLegend(state.overlayLayer, { qpMax, codec })];
      if (state.overlayLayer === "partition") {
        if (tileLayout && state.showTileGrid) {
          legendEntries.push({
            label: `Tile boundaries (${tileLayout.tileCols}×${tileLayout.tileRows})`,
            color: "#ffb703",
          });
        }
        if (state.showSuperblockGrid) {
          legendEntries.push({
            label: `${cuLabel} grid (${sbSize}×${sbSize})`,
            color: "#35d4ba",
          });
        }
      }
      for (const { label, color } of legendEntries) {
        const item = document.createElement("span");
        item.textContent = label;
        if (color) { const swatch = document.createElement("i"); swatch.style.background = color; item.append(swatch); }
        legend.append(item);
      }
      paintLabels();
      const borders = elements.viewportContent.querySelector("#block-borders");
      borders.disabled = ["partition", "none", "motion"].includes(state.overlayLayer);
      borders.checked = state.overlayLayer === "partition" || (!["none", "motion"].includes(state.overlayLayer) && state.showBlockBorders);
      const gridToggle = elements.viewportContent.querySelector("#sb-grid-toggle");
      gridToggle.disabled = state.overlayLayer === "none";
      gridToggle.checked = state.overlayLayer !== "none" && state.showSuperblockGrid;
      elements.viewportContent.querySelector(".superblock-grid").classList.toggle("hidden", state.overlayLayer === "none" || !state.showSuperblockGrid);
      syncTileOverlayVisibility?.();
      renderer.render(visibleBlocks, {
      layer: state.overlayLayer,
      qpMax,
      showBorders: state.overlayLayer === "motion" ? false : state.showBlockBorders,
      opacity: state.overlayOpacity,
      showMotionVectors: state.showMotionVectors && motionVectorsAvailable,
      motionVectorComponent: state.motionVectorComponent,
      motionVectorScale: state.motionVectorScale,
      motionVectorMinimumMagnitude: state.motionVectorMinimumMagnitude,
      motionVectorOpacity: state.motionVectorOpacity,
      selectedBlockId: state.selectedBlock?.blockId ?? null,
      });
    };
    state.blockAnimationFrame = requestAnimationFrame(paint);
    if (typeof ResizeObserver !== "undefined") {
      state.blockResizeObserver = new ResizeObserver(paint);
      state.blockResizeObserver.observe(canvas.parentElement);
    }
    elements.viewportContent.querySelector("#block-borders").addEventListener("change", (event) => {
      state.showBlockBorders = event.target.checked;
      paint();
    });
    elements.viewportContent.querySelector("#sb-grid-toggle")?.addEventListener("change", () => paint());
    elements.viewportContent.querySelector("#tile-grid-toggle")?.addEventListener("change", () => paint());
    elements.viewportContent.querySelector("#block-layer").addEventListener("change", (event) => {
      state.overlayLayer = event.target.value;
      if (state.overlayLayer === "none") {
        state.selectedBlock = null;
        elements.viewportContent.querySelector(".block-selection")?.remove();
      }
      paint();
    });
    elements.viewportContent.querySelector("#block-opacity").addEventListener("input", (event) => {
      state.overlayOpacity = Number(event.target.value) / 100;
      paint();
    });
    elements.viewportContent.querySelector("#block-labels")?.addEventListener("change", (event) => {
      state.blockLabels = event.target.value;
      paintLabels();
    });
    elements.viewportContent.querySelector("#dim-analysis-picture")?.addEventListener("change", (event) => {
      state.dimAnalysisPicture = event.target.checked;
      paintLabels();
    });
    elements.viewportContent.querySelector("#block-filter")?.addEventListener("change", (event) => {
      state.blockVisibilityFilter = event.target.value;
      visibleBlocks = filterBlockRecords(blocks, state.blockVisibilityFilter);
      index = new BlockSpatialIndex(visibleBlocks);
      const count = elements.viewportContent.querySelector("#block-visible-count");
      if (count) count.textContent = visibleBlocks.length.toLocaleString();
      if (state.selectedBlock && !visibleBlocks.includes(state.selectedBlock)) {
        state.selectedBlock = null;
        elements.viewportContent.querySelector(".block-selection")?.remove();
        const obu = selectedObu();
        if (obu) {
          elements.selectionChip.textContent = `OBU ${obu.obuId} / ${humanType(obu.type)}`;
          renderInspector(obu, selectedNode(), null);
        }
      }
      paint();
    });
    elements.viewportContent.querySelector("#mv-toggle")?.addEventListener("change", (event) => {
      state.showMotionVectors = event.target.checked;
      paint();
    });
    elements.viewportContent.querySelector("#mv-component")?.addEventListener("change", (event) => {
      state.motionVectorComponent = event.target.value;
      paint();
    });
    elements.viewportContent.querySelector("#mv-scale")?.addEventListener("input", (event) => {
      state.motionVectorScale = Number(event.target.value);
      const output = elements.viewportContent.querySelector("#mv-scale-value");
      if (output) output.textContent = `${state.motionVectorScale}×`;
      paint();
    });
    elements.viewportContent.querySelector("#mv-minimum")?.addEventListener("change", (event) => {
      state.motionVectorMinimumMagnitude = Number(event.target.value);
      paint();
    });
    elements.viewportContent.querySelector("#mv-opacity")?.addEventListener("input", (event) => {
      state.motionVectorOpacity = Number(event.target.value) / 100;
      paint();
    });
    canvas.addEventListener("click", (event) => {
      if (state.overlayLayer === "none") return;
      const point = sourcePointFromClient(canvas.getBoundingClientRect(), event.clientX, event.clientY, width, height);
      if (!point) return;
      const { x, y } = point;
      state.selectedBlock = index.pick(x, y);
      updateBlockHighlight(canvas, width, height);
      paint();
      const obu = selectedObu();
      if (obu) {
        elements.selectionChip.textContent = state.selectedBlock
          ? `Block ${state.selectedBlock.blockId} · ${state.selectedBlock.width}×${state.selectedBlock.height}`
          : `OBU ${obu.obuId} / ${humanType(obu.type)}`;
        renderInspector(obu, selectedNode(), state.selectedBlock);
      }
    });
  } catch (error) {
    canvas.replaceWith(Object.assign(document.createElement("div"), {
      className: "block-render-error",
      textContent: `Block rendering failed: ${error.message}`,
    }));
  }
}

function updateBlockHighlight(canvas, width, height) {
  elements.viewportContent.querySelector(".block-selection")?.remove();
  if (!state.selectedBlock || state.overlayLayer === "none") return;
  const highlight = document.createElement("div");
  highlight.className = "block-selection";
  highlight.setAttribute("aria-hidden", "true");
  highlight.style.left = `${state.selectedBlock.x / width * 100}%`;
  highlight.style.top = `${state.selectedBlock.y / height * 100}%`;
  highlight.style.width = `${state.selectedBlock.width / width * 100}%`;
  highlight.style.height = `${state.selectedBlock.height / height * 100}%`;
  canvas.parentElement.append(highlight);
}

async function renderLumaStats(frameId, { windowId = null, requestFrameIndex = frameId } = {}) {
  const root = elements.viewportContent.querySelector("#luma-details");
  if (!root) return;
  const record = state.frameStats.get(frameId);
  if (!record) {
    root.insertAdjacentHTML("beforeend", `<div class="luma-loading">Computing luma statistics…</div>`);
    state.frameStats.set(frameId, { status: "loading" });
    const controller = replaceController("luma");
    try {
      const response = await fetch(mediaFetchUrl(`/api/frame-stats?frame=${requestFrameIndex}`, { windowId }), {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: mediaFetchBody(),
        signal: controller.signal,
      });
      if (!response.ok) {
        const failure = await response.json().catch(() => ({ error: response.statusText }));
        throw new Error(failure.error ?? `HTTP ${response.status}`);
      }
      const value = await response.json();
      if (state.controllers.get("luma") !== controller) return;
      state.frameStats.set(frameId, { status: "ready", value });
    } catch (error) {
      if (state.controllers.get("luma") !== controller) return;
      if (error.name === "AbortError") state.frameStats.delete(frameId);
      else state.frameStats.set(frameId, { status: "error", message: error.message });
    } finally {
      if (state.controllers.get("luma") === controller) state.controllers.delete("luma");
    }
    if (state.view === "frame" && picturePreviewTarget().previewIndex === frameId) {
      const currentRoot = elements.viewportContent.querySelector("#luma-details");
      currentRoot?.querySelector(".luma-loading")?.remove();
      if (currentRoot?.open) renderLumaStats(frameId, { windowId, requestFrameIndex });
      else if (currentRoot) delete currentRoot.dataset.loaded;
    }
    return;
  }
  if (record.status === "error") {
    root.insertAdjacentHTML("beforeend", `<div class="luma-loading">Luma statistics unavailable: ${escapeHtml(record.message)}</div>`);
    return;
  }
  if (record.status !== "ready") return;
  const stats = record.value;
  const maxCount = Math.max(...stats.histogram, 1);
  const bars = stats.histogram.map((count, value) => `<i data-css-height="${Math.max(.5, count / maxCount * 100)}%" title="Y=${value}: ${count}"></i>`).join("");
  root.insertAdjacentHTML("beforeend", `<section class="luma-panel"><header><b>Luma histogram</b><span>min ${stats.minimum} · max ${stats.maximum} · mean ${stats.mean.toFixed(2)} · σ ${stats.standardDeviation.toFixed(2)}</span></header><div class="luma-histogram">${bars}</div></section>`);
  applyDataStyles(root);
}

function propertyRows(entries) {
  const meaningful = entries.filter(([, value]) => value !== null && value !== undefined && value !== "" && value !== "—");
  return `<dl>${meaningful.map(([key, value, accent = false]) => `<div class="property-row"><dt>${escapeHtml(key)}</dt><dd class="${accent ? "accent" : ""}">${escapeHtml(value)}</dd></div>`).join("")}</dl>`;
}

function renderBitStrip(node) {
  if (!node?.bitRange || (state.bytes && state.report?.source?.byteCoordinateSpace === "extracted-es")) return "";
  const firstByte = Math.floor(node.bitRange.startBit / 8);
  const lastByte = Math.ceil((node.bitRange.startBit + Math.min(64, node.bitRange.lengthBits)) / 8);
  const cached = state.bytes ? null : [...state.sessionBytesCache.values()].find((entry) => entry.status === "ready"
    && entry.start <= firstByte && entry.start + entry.bytes.length >= lastByte);
  const bytes = state.bytes ?? cached?.bytes;
  if (!bytes) return "";
  const byteOffset = state.bytes ? 0 : cached.start;
  const bits = [];
  for (let position = 0; position < Math.min(64, node.bitRange.lengthBits); position += 1) {
    const absolute = node.bitRange.startBit + position;
    const byte = bytes[Math.floor(absolute / 8) - byteOffset];
    const value = (byte >> (7 - (absolute % 8))) & 1;
    bits.push(`<span class="bit hot" title="bit ${absolute}">${value}</span>`);
  }
  return `<div class="bit-strip">${bits.join("")}</div>`;
}

function renderMotionVectorGuide() {
  return `<details class="analysis-disclosure motion-vector-guide"><summary>Motion vector guide</summary>
    <div class="motion-guide-content">
      <p>A motion vector describes a block's prediction offset in a reference picture. The arrow starts at the current block center and shows that offset: positive X points right and positive Y points down. It does not directly measure an object's speed or its motion to the next frame.</p>
      <p><b>Units:</b> Raw values use the recorded subpixel precision. For example, (8, -16) at 1/8 pel means (+1, -2) pixels: 1 pixel right and 2 pixels up. |MV| is the displacement length in pixels.</p>
      <p><b>References:</b> MV 1 and MV 2 are the first and second prediction vectors; compound prediction can use both. Their numbers do not indicate forward or backward time. ${["h264", "hevc"].includes(reportCodec()) ? "L0[?] and L1[?] identify the prediction list, but FFmpeg does not export the block's list index; compare them with L0[0], L0[1], L1[0]… in References & DPB without assuming an exact entry." : "R0, R1… identify the codec reference in zero-based display order, not a frame number."} Arrow colors follow the reference legend; vectors for a selected block are white.</p>
      <p><b>Display:</b> MV scale enlarges arrows without changing the reported values. Min magnitude filters by the original pixel displacement. Zero vectors and vectors with unknown precision have no arrow; intra blocks normally have no motion vectors. The Original picture layer hides all vectors.</p>
      <p><b>Statistics:</b> MV counts vectors with known precision, including zero vectors. Mean and Max use their unscaled lengths across the frame's block records; they do not count only the arrows currently visible.</p>
    </div></details>`;
}

const AV1_NAMED_REFERENCES = ["LAST", "LAST2", "LAST3", "GOLDEN", "BWDREF", "ALTREF2", "ALTREF"];
const AV1_PROFILE_NAMES = { 0: "Main", 1: "High", 2: "Professional" };

function formatAv1Level(levelIndex) {
  if (!Number.isInteger(levelIndex)) return null;
  if (levelIndex === 31) return "Max";
  const major = 2 + (levelIndex >> 2);
  const minor = levelIndex & 3;
  return `${major}.${minor}`;
}

function resolveInspectorContextObus(report, obu, frame) {
  const obus = report?.obus ?? [];
  let sequenceObu = obu.type.code === 1 ? obu : null;
  if (!sequenceObu) {
    for (let i = obus.length - 1; i >= 0; i -= 1) {
      if (obus[i].type.code === 1 && obus[i].obuId <= obu.obuId) {
        sequenceObu = obus[i];
        break;
      }
    }
    sequenceObu ??= obus.find((item) => item.type.code === 1) ?? null;
  }

  const frameObuIdSet = new Set(frame?.obuIds ?? []);
  const frameObus = frame ? obus.filter((item) => frameObuIdSet.has(item.obuId)) : [];

  const frameMetadata = frameObus.filter((item) => item.type.code === 5);
  const metadataObus = obu.type.code === 5
    ? [obu]
    : frameMetadata.length
      ? frameMetadata
      : obus.filter((item) => item.type.code === 5 && item.obuId <= obu.obuId).slice(-4);

  const frameHeaderObu = obu.frameHeaderSummary || [3, 6, 7].includes(obu.type.code)
    ? obu
    : frameObus.find((item) => item.frameHeaderSummary || [3, 6, 7].includes(item.type.code)) ?? null;

  const tileGroupObu = obu.tileGroupSummary || [4, 6].includes(obu.type.code)
    ? obu
    : frameObus.find((item) => item.tileGroupSummary || [4, 6].includes(item.type.code)) ?? null;

  return { sequenceObu, metadataObus, frameHeaderObu, tileGroupObu };
}

function formatSyntaxLeafLabel(path) {
  const stripped = String(path)
    .replace(/^(sequence_header|frame_header|frame_obu|tile_group|metadata)\./, "");
  const refMatch = /^ref_frame_idx\[(\d+)\]$/.exec(stripped);
  if (refMatch) {
    const name = AV1_NAMED_REFERENCES[Number(refMatch[1])];
    return name ? `${stripped} (${name})` : stripped;
  }
  return stripped;
}

function formatSyntaxCodingBadge(item) {
  if (item.presence === "inferred") return "inferred";
  if (item.coding && item.bitRange?.lengthBits) return `${item.coding} · ${item.bitRange.lengthBits}b`;
  return item.coding ?? "";
}

function classifySequenceSyntaxGroup(path) {
  const tail = path.replace(/^sequence_header\./, "");
  if (/^(seq_profile|still_picture|reduced_still_picture_header|operating_points)/.test(tail)) {
    return "Profile & Operating Points";
  }
  if (/^(timing_info|decoder_model|initial_display_delay)/.test(tail)) {
    return "Timing & Decoder Model (HRD)";
  }
  if (/^color_config\./.test(tail)) return "Color Config";
  if (/^(frame_width|frame_height|max_frame_|use_128x128_superblock|frame_id_numbers|enable_superres)/.test(tail)) {
    return "Frame Size & Superblock";
  }
  return "Sequence Coding Tools";
}

const SEQUENCE_GROUP_ORDER = [
  "Profile & Operating Points",
  "Frame Size & Superblock",
  "Color Config",
  "Timing & Decoder Model (HRD)",
  "Sequence Coding Tools",
];

function classifyFrameSyntaxGroup(path) {
  const tail = path.replace(/^(frame_header|frame_obu)\./, "");
  if (/^(quantization\.|delta_q\.|coded_lossless|all_lossless)/.test(tail)) return "Quantization & QM";
  if (/^segmentation\./.test(tail)) return "Segmentation";
  if (/^tile_info\./.test(tail)) return "Tile Info";
  if (/^(loop_filter\.|delta_lf\.|cdef\.|lr\.|loop_restoration)/.test(tail)) return "Loop Filter, CDEF & Restoration";
  if (/^(ref_frame_idx|refresh_frame_flags|primary_ref_frame|frame_refs_short_signaling|last_frame_idx|gold_frame_idx|expected_frame_id|order_hint)/.test(tail)) {
    return "References & DPB";
  }
  if (/^(tx_mode|reduced_tx_set|reference_select|skip_mode|global_motion\.|allow_warped_motion|interpolation_filter|is_filter_switchable|is_motion_mode_switchable|allow_high_precision_mv|use_ref_frame_mvs|allow_intrabc)/.test(tail)) {
    return "Prediction, Motion & Transform";
  }
  if (/^(film_grain\.|buffer_removal_time|frame_presentation_time)/.test(tail)) return "Film Grain & Timing";
  return "Basic & Display";
}

const FRAME_GROUP_ORDER = [
  "Basic & Display",
  "References & DPB",
  "Quantization & QM",
  "Segmentation",
  "Tile Info",
  "Loop Filter, CDEF & Restoration",
  "Prediction, Motion & Transform",
  "Film Grain & Timing",
];

function summarizeSequenceMeta(seqNodes) {
  if (!seqNodes.length) return "";
  const val = (path) => seqNodes.find((item) => item.path === path)?.value;
  const parts = [];
  const profile = AV1_PROFILE_NAMES[val("sequence_header.seq_profile")];
  const level = formatAv1Level(val("sequence_header.operating_points[0].seq_level_idx"));
  if (profile || level) parts.push(`${profile ?? "Profile ?"}${level ? ` L${level}` : ""}`);
  const maxW = val("sequence_header.max_frame_width_minus_1");
  const maxH = val("sequence_header.max_frame_height_minus_1");
  if (Number.isInteger(maxW) && Number.isInteger(maxH)) parts.push(`${maxW + 1}×${maxH + 1}`);
  const highBit = val("sequence_header.color_config.high_bitdepth");
  const twelveBit = val("sequence_header.color_config.twelve_bit");
  const bits = highBit ? (twelveBit ? 12 : 10) : 8;
  parts.push(`${bits}-bit`);
  const use128 = val("sequence_header.use_128x128_superblock");
  if (use128 !== undefined) parts.push(use128 ? "SB128" : "SB64");
  return parts.join(" · ");
}

function summarizeFrameMeta(summary) {
  if (!summary) return "";
  if (summary.showExistingFrame) {
    return `SHOW_EXISTING${summary.frameToShowMapIdx != null ? ` → slot ${summary.frameToShowMapIdx}` : ""}`;
  }
  const parts = [];
  if (summary.frameTypeName) parts.push(summary.frameTypeName.replace("_FRAME", ""));
  if (summary.baseQIdx !== undefined) parts.push(`Q${summary.baseQIdx}`);
  if (summary.frameWidth && summary.frameHeight) parts.push(`${summary.frameWidth}×${summary.frameHeight}`);
  return parts.join(" · ");
}

function renderSyntaxSubgroups(nodes, groupOrder, classifyFn, selectedNodeId, query, sectionPrefix, defaultOpenGroups = new Set()) {
  const lowered = query.trim().toLowerCase();
  const filtered = lowered
    ? nodes.filter((item) => {
      const label = formatSyntaxLeafLabel(item.path).toLowerCase();
      const value = formatSyntaxValue(item.value).toLowerCase();
      const coding = String(item.coding ?? "").toLowerCase();
      return item.path.toLowerCase().includes(lowered) || label.includes(lowered) || value.includes(lowered) || coding.includes(lowered);
    })
    : nodes;
  if (!filtered.length) return { html: "", matchCount: 0 };

  const buckets = new Map();
  for (const item of filtered) {
    const groupName = classifyFn(item.path);
    if (!buckets.has(groupName)) buckets.set(groupName, []);
    buckets.get(groupName).push(item);
  }
  const orderedGroups = [
    ...groupOrder.filter((name) => buckets.has(name)),
    ...[...buckets.keys()].filter((name) => !groupOrder.includes(name)),
  ];

  const html = orderedGroups.map((groupName) => {
    const items = buckets.get(groupName);
    const key = `${sectionPrefix}:${groupName}`;
    const containsSelected = selectedNodeId != null && items.some((item) => item.nodeId === selectedNodeId);
    const open = Boolean(lowered) || containsSelected || (state.inspectorSections.get(key) ?? defaultOpenGroups.has(groupName));
    const rows = items.map((item) => {
      const active = item.nodeId === selectedNodeId;
      const leaf = formatSyntaxLeafLabel(item.path);
      const value = formatSyntaxValue(item.value);
      const badge = formatSyntaxCodingBadge(item);
      return `<button type="button" class="syntax-node-row${active ? " active" : ""}" data-syntax-id="${item.nodeId}" title="${escapeHtml(`${item.path} = ${value}${badge ? ` (${badge})` : ""}`)}"><code>${escapeHtml(leaf)}</code><b>${escapeHtml(value)}</b><small>${escapeHtml(badge)}</small></button>`;
    }).join("");
    return `<details class="syntax-subgroup" data-inspector-section="${escapeHtml(key)}"${open ? " open" : ""}><summary>${escapeHtml(groupName)}<small>${items.length}</small></summary><div class="syntax-tree-list">${rows}</div></details>`;
  }).join("");

  return { html, matchCount: filtered.length };
}

function renderCodecModelGroupRows(rows, selectedNodeId, query) {
  const lowered = query.trim().toLowerCase();
  const matched = lowered
    ? rows.filter((row) => {
      const path = String(row.path ?? "").toLowerCase();
      const label = String(row.label ?? "").toLowerCase();
      const value = String(row.formattedValue ?? row.value ?? "").toLowerCase();
      const coding = String(row.codingLabel ?? row.coding ?? "").toLowerCase();
      return path.includes(lowered) || label.includes(lowered) || value.includes(lowered) || coding.includes(lowered);
    })
    : rows;
  if (!matched.length) return { html: "", matchCount: 0 };
  const html = matched.map((row) => {
    const value = row.formattedValue ?? formatSyntaxValue(row.value);
    const badge = row.codingLabel ?? "";
    if (Number.isInteger(row.nodeId)) {
      const active = row.nodeId === selectedNodeId;
      return `<button type="button" class="syntax-node-row${active ? " active" : ""}" data-syntax-id="${row.nodeId}" title="${escapeHtml(`${row.path ?? row.label} = ${value}${badge ? ` (${badge})` : ""}`)}"><code>${escapeHtml(row.label ?? formatSyntaxLeafLabel(row.path))}</code><b>${escapeHtml(value)}</b><small>${escapeHtml(badge)}</small></button>`;
    }
    return propertyRows([[row.label, value, Boolean(row.mono)]]);
  }).join("");
  return { html, matchCount: matched.length };
}

function appendMultiCodecInspectorSections(codec, report, obu, node, frame, statisticPoint, sections, query, selectedNodeId) {
  const lowered = query.trim().toLowerCase();
  const hasQuery = Boolean(lowered);
  const allNodes = report?.syntaxNodes ?? [];
  const model = codec === "h264"
    ? buildH264InspectorModel(report, obu, node)
    : codec === "hevc"
      ? buildHevcInspectorModel(report, obu, node)
      : buildVp9InspectorModel(report, obu, node);
  const selectedUnit = (sec) => sec.obuId === obu.obuId || sec.obuIds?.includes(obu.obuId);
  const orderedSections = [...(model?.sections ?? [])].sort((left, right) => Number(selectedUnit(right)) - Number(selectedUnit(left)));

  for (const sec of orderedSections) {
    const meta = sec.meta ?? sec.badge ?? "";
    const secPrefix = `${codec}:${sec.id ?? sec.title}`;
    let contentParts = [];
    let matchCount = 0;

    if (Array.isArray(sec.groups) && sec.groups.length > 0) {
      for (let gIdx = 0; gIdx < sec.groups.length; gIdx += 1) {
        const group = sec.groups[gIdx];
        const groupTitle = group.title ?? group.name ?? "Fields";
        let rows = [];
        if (Array.isArray(group.rows)) {
          rows = group.rows;
        } else if (Array.isArray(group.nodes)) {
          rows = group.nodes.map((item) => ({
            nodeId: item.nodeId,
            path: item.path,
            label: formatSyntaxLeafLabel(item.path),
            value: item.value,
            formattedValue: formatSyntaxValue(item.value),
            coding: item.coding,
            codingLabel: formatSyntaxCodingBadge(item),
          }));
        }
        const rendered = renderCodecModelGroupRows(rows, selectedNodeId, query);
        if (!rendered.matchCount) continue;
        matchCount += rendered.matchCount;
        const key = `${secPrefix}:${groupTitle}`;
        const containsSelected = selectedNodeId != null && rows.some((r) => r.nodeId === selectedNodeId);
        const open = hasQuery || containsSelected || (state.inspectorSections.get(key) ?? gIdx < 2);
        contentParts.push(`<details class="syntax-subgroup" data-inspector-section="${escapeHtml(key)}"${open ? " open" : ""}><summary>${escapeHtml(groupTitle)}<small>${rendered.matchCount}</small></summary><div class="syntax-tree-list">${rendered.html}</div></details>`);
      }
    } else if (Array.isArray(sec.rows) && sec.rows.length > 0) {
      const matchedRows = hasQuery
        ? sec.rows.filter((row) =>
          String(row.label ?? "").toLowerCase().includes(lowered)
          || String(row.value ?? "").toLowerCase().includes(lowered)
          || String(sec.title ?? "").toLowerCase().includes(lowered))
        : sec.rows;
      if (matchedRows.length > 0) {
        matchCount += matchedRows.length;
        contentParts.push(propertyRows(matchedRows.map((row) => [row.label, row.value, Boolean(row.mono)])));
      }
    }

    if (!hasQuery || matchCount > 0) {
      const defaultOpen = sec.defaultOpen !== undefined
        ? Boolean(sec.defaultOpen)
        : selectedUnit(sec);
      sections.push({
        title: sec.title,
        meta,
        defaultOpen,
        forceOpen: hasQuery && matchCount > 0,
        content: contentParts.join("") || propertyRows([["Unit", `${codecUnitLabel(codec)} ${obu.obuId} · ${obu.syntaxStatus}`]]),
      });
    }
  }

  // For VP9, also expose clickable parsed syntax nodes so users can highlight exact byte/bit ranges.
  if (codec === "vp9") {
    const vp9Nodes = allNodes.filter((item) => item.obuId === obu.obuId);
    if (vp9Nodes.length > 0) {
      const vp9Tree = renderSyntaxSubgroups(
        vp9Nodes,
        ["Frame Header", "Color & Size", "References", "Quantization", "Loop Filter & Seg", "Tiles"],
        (path) => {
          if (/color|bit_depth|subsampling|width|height|render/i.test(path)) return "Color & Size";
          if (/ref|refresh|interp|mv|context|show_existing/i.test(path)) return "References";
          if (/quant|base_q|delta_q|lossless/i.test(path)) return "Quantization";
          if (/loop_filter|seg/i.test(path)) return "Loop Filter & Seg";
          if (/tile|header_size/i.test(path)) return "Tiles";
          return "Frame Header";
        },
        selectedNodeId,
        query,
        "vp9-syntax",
        new Set(["Frame Header", "Quantization", "Tiles"]),
      );
      if (!hasQuery || vp9Tree.matchCount > 0) {
        sections.push({
          title: "Uncompressed Header Syntax",
          meta: `${vp9Nodes.length} fields`,
          defaultOpen: Boolean(node),
          forceOpen: hasQuery && vp9Tree.matchCount > 0,
          content: vp9Tree.html,
        });
      }
    }
  }

  if (!hasQuery) {
    if (frame) {
      sections.push({
        title: "Frame timing & rate",
        meta: statisticPoint ? formatBitrate(statisticPoint.bitrateBitsPerSecond) : `PTS ${frame.timestamp}`,
        defaultOpen: false,
        content: propertyRows([
          ["PTS / DTS", `${frame.pts ?? frame.timestamp} / ${frame.dts ?? "—"}`, true],
          ["Duration", statisticPoint ? `${formatDuration(statisticPoint.durationSeconds)} · ${statisticPoint.durationTicks} ticks (${statisticPoint.durationSource})` : "—"],
          ["Frame bitrate", formatBitrate(statisticPoint?.bitrateBitsPerSecond)],
          ["GOP position", statisticPoint ? `GOP ${statisticPoint.gopIndex} · ${statisticPoint.gopFrameIndex + 1}` : "—"],
          ["Random access", statisticPoint?.keyframe ? `yes · ${statisticPoint.keyframeSource}` : "no"],
        ]),
      });
    }

    const unitLabel = codecUnitLabel(codec);
    sections.push({
      title: "Source range",
      meta: formatRange(obu.byteRange),
      defaultOpen: false,
      content: propertyRows([
        [`${unitLabel} type`, `${obu.type.code} / ${obu.type.name}`, true],
        [`${unitLabel} range`, formatRange(obu.byteRange)],
        ["Header", formatRange(obu.headerRange)],
        ["Payload", formatRange(obu.payloadRange)],
        ...(frame?.sourceRange ? [["Original packet", formatRange(frame.sourceRange)]] : []),
        ...(frame?.clipSampleRange ? [["Window clip sample", formatRange(frame.clipSampleRange)]] : []),
        ["Syntax status", obu.syntaxStatus],
        ["Frame", frame ? `#${frame.decodeIndex} · PTS ${frame.timestamp}` : "raw stream"],
      ]),
    });
  }
}

function renderInspector(obu, node, block = null) {
  const frame = obu.frameId === null ? null : state.report.frames.find(({ frameId }) => frameId === obu.frameId);
  const statisticPoint = frame ? frameStatisticsPoint(frame.frameId) : null;

  // Block selection shows only the top-down block/transform hierarchy.
  if (block) {
    const vectors = block.mv.length
      ? block.mv.map((vector, index) => {
        const displacement = motionVectorToPixels(vector);
        const reference = block.refs[index] === undefined ? "ref —" : `ref ${block.refs[index]}`;
        const pixels = displacement
          ? ` → (${formatMotionPixels(displacement.x)}, ${formatMotionPixels(displacement.y)}) · |MV| ${formatMotionPixels(displacement.magnitude)}`
          : " → pixel displacement unavailable";
        const direction = displacement
          ? displacement.magnitude === 0 ? " · zero displacement"
            : ` · ${[
              displacement.x ? `${formatMotionPixels(Math.abs(displacement.x))} ${displacement.x > 0 ? "right" : "left"}` : null,
              displacement.y ? `${formatMotionPixels(Math.abs(displacement.y))} ${displacement.y > 0 ? "down" : "up"}` : null,
            ].filter(Boolean).join(", ")}`
          : "";
        return `MV${index + 1} ${reference}: raw (${vector.x}, ${vector.y}) ${vector.precision ?? "unknown precision"}${pixels}${direction}`;
      }).join(" / ")
      : "—";
    const blockSections = [
      {
        title: "Superblock & Partition",
        defaultOpen: true,
        content: propertyRows([
          ["Position", `${block.x}, ${block.y}`, true],
          ["Size", `${block.width}×${block.height}`],
          ["Plane", String(block.plane)],
          ["MI position", block.miRow === null || block.miRow === undefined ? "—" : `${block.miColumn}, ${block.miRow}`],
          ["Partition", unavailableInspectionValue("partition", block.partition)],
          ["Segment", block.segmentId],
          ["Skip", String(block.skip)],
        ]),
      },
      {
        title: "Prediction & Motion",
        defaultOpen: true,
        content: propertyRows([
          ["Mode", unavailableInspectionValue("mode", block.mode), true],
          ["Intra mode", block.intraMode == null ? null : intraPredictionName(block.intraMode)],
          ["Inter mode", unavailableInspectionValue("mode", block.interMode)],
          ["Prediction references", block.refs.map((ref) => predictionReferenceLabel(ref, reportCodec())).join(", ") || "—"],
          ["Motion vectors", unavailableInspectionValue("motion-vector", vectors)],
          ["Compound type", block.compoundType],
        ]),
      },
      {
        title: "Transform & Quantization",
        defaultOpen: true,
        content: propertyRows([
          ["Transform size", unavailableInspectionValue("transform", block.txSize), true],
          ["Transform type", unavailableInspectionValue("transform", block.txType)],
          ["Q index", unavailableInspectionValue("qindex", block.qindex)],
          ["Q delta", unavailableInspectionValue("qindex", block.quantDelta)],
          ["Non-zero coeffs", unavailableInspectionValue("coefficient", block.coeffNonZero)],
          ["Coeff count / block area", coefficientDensity(block) === null ? null : `${(coefficientDensity(block) * 100).toFixed(2)}%`],
          ["Filter", unavailableInspectionValue("filter", block.filter)],
        ]),
      },
      {
        title: "Inspection provenance",
        defaultOpen: false,
        content: propertyRows([
          ["Producer", state.overlay?.provenance?.producer ?? "external"],
          ["Build", state.overlay?.provenance?.build ?? "—"],
          ["Inspection features", inspectionCapabilitySummary()?.label ?? "unspecified"],
        ]),
      },
    ];
    elements.inspector.innerHTML = `<div class="inspector-title"><span>Block record</span><h3>Block ${block.blockId} · ${block.width}×${block.height}</h3></div>${blockSections.map((sec) => {
      const key = `block:${sec.title}`;
      const open = state.inspectorSections.get(key) ?? sec.defaultOpen;
      return `<details class="property-group" data-inspector-section="${escapeHtml(key)}"${open ? " open" : ""}><summary>${escapeHtml(sec.title)}</summary><div class="property-content">${sec.content}</div></details>`;
    }).join("")}`;
    elements.inspector.querySelectorAll("[data-inspector-section]").forEach((section) => {
      section.addEventListener("toggle", () => state.inspectorSections.set(section.dataset.inspectorSection, section.open));
    });
    return;
  }

  const codec = reportCodec(state.report);
  const unitLabel = codecUnitLabel(codec);
  const query = state.inspectorFilter ?? "";
  const hasQuery = Boolean(query.trim());
  const modePrefix = node ? "syntax" : "obu";
  const allNodes = state.report?.syntaxNodes ?? [];
  const selectedNodeId = node?.nodeId ?? null;

  const sections = [];

  if (node) {
    sections.push({
      title: "Field value",
      meta: formatSyntaxCodingBadge(node),
      defaultOpen: true,
      content: `${propertyRows([
        ["Value", formatSyntaxValue(node.value), true],
        ["Coding", node.coding],
        ["Presence", node.presence],
        ["Bit range", node.bitRange ? `${node.bitRange.startBit} + ${node.bitRange.lengthBits} bits` : "inferred / no source bits"],
        ["Spec", node.specAnchor],
      ])}${renderBitStrip(node)}`,
    });
  }

  if (codec !== "av1") {
    appendMultiCodecInspectorSections(codec, state.report, obu, node, frame, statisticPoint, sections, query, selectedNodeId);
  } else {
    const { sequenceObu, metadataObus, frameHeaderObu, tileGroupObu } = resolveInspectorContextObus(state.report, obu, frame);

    // 1. Sequence Header (AV1 equivalent of VPS + SPS)
    if (sequenceObu) {
      const seqNodes = allNodes.filter((item) => item.obuId === sequenceObu.obuId);
      const seqMeta = summarizeSequenceMeta(seqNodes);
      const seqTree = renderSyntaxSubgroups(
        seqNodes,
        SEQUENCE_GROUP_ORDER,
        classifySequenceSyntaxGroup,
        selectedNodeId,
        query,
        "seq",
        new Set(["Profile & Operating Points", "Frame Size & Superblock", "Color Config"]),
      );
      if (!hasQuery || seqTree.matchCount > 0) {
        const seqOpen = hasQuery
          ? seqTree.matchCount > 0
          : obu.obuId === sequenceObu.obuId || node?.obuId === sequenceObu.obuId;
        sections.push({
          title: "Sequence Header",
          meta: seqMeta || `OBU ${sequenceObu.obuId}`,
          defaultOpen: seqOpen,
          forceOpen: hasQuery && seqTree.matchCount > 0,
          content: seqTree.html || propertyRows([["OBU", `OBU ${sequenceObu.obuId} · ${sequenceObu.syntaxStatus}`]]),
        });
      }
    }

    // 2. Metadata OBUs (AV1 equivalent of SEI)
    if (metadataObus.length) {
      const metaIds = new Set(metadataObus.map((item) => item.obuId));
      const metaNodes = allNodes.filter((item) => metaIds.has(item.obuId));
      const metaNames = [...new Set(metadataObus.map((item) => item.metadataSummary?.metadataTypeName ?? "METADATA"))].join(", ");
      const metaTree = renderSyntaxSubgroups(
        metaNodes,
        ["Metadata"],
        () => "Metadata",
        selectedNodeId,
        query,
        "meta",
        new Set(["Metadata"]),
      );
      const summaryBlocks = metadataObus.map((item) => {
        const metadata = item.metadataSummary;
        if (!metadata) return "";
        const metadataDetails = metadata.metadataType === 3 ? [
          ["Scalability mode", metadata.scalabilityModeIdc],
          ["Spatial layers", metadata.spatialLayerCount],
          ["Temporal group", metadata.temporalGroupSize ?? "predefined / absent"],
        ] : metadata.metadataType === 5 ? [
          ["Counting type", metadata.timecode?.countingType],
          ["Frame count", metadata.timecode?.nFrames],
          ["Timestamp", metadata.timecode?.seconds === null ? "partial timestamp" : `${String(metadata.timecode?.hours ?? 0).padStart(2, "0")}:${String(metadata.timecode?.minutes ?? 0).padStart(2, "0")}:${String(metadata.timecode?.seconds ?? 0).padStart(2, "0")}`],
          ["Time offset", `${metadata.timecode?.timeOffsetValue ?? 0} (${metadata.timecode?.timeOffsetLength ?? 0} bits)`],
        ] : [];
        return propertyRows([
          ["Metadata type", `${metadata.metadataTypeName} (${metadata.metadataType})`, true],
          ...metadataDetails,
        ]);
      }).join("");
      if (!hasQuery || metaTree.matchCount > 0) {
        sections.push({
          title: "Metadata",
          meta: metaNames,
          defaultOpen: obu.type.code === 5 || (node && metaIds.has(node.obuId)),
          forceOpen: hasQuery && metaTree.matchCount > 0,
          content: `${hasQuery ? "" : summaryBlocks}${metaTree.html}`,
        });
      }
    }

    // 3. Frame Header (AV1 equivalent of PPS + Picture/Slice Header)
    if (frameHeaderObu) {
      const fhNodes = allNodes.filter((item) => item.obuId === frameHeaderObu.obuId && !item.path.startsWith("tile_group."));
      const fhMeta = summarizeFrameMeta(frameHeaderObu.frameHeaderSummary);
      const fhTree = renderSyntaxSubgroups(
        fhNodes,
        FRAME_GROUP_ORDER,
        classifyFrameSyntaxGroup,
        selectedNodeId,
        query,
        "fh",
        new Set(["Basic & Display", "Quantization & QM"]),
      );
      if (!hasQuery || fhTree.matchCount > 0) {
        sections.push({
          title: "Frame Header",
          meta: fhMeta || `OBU ${frameHeaderObu.obuId}`,
          defaultOpen: !node || node.obuId === frameHeaderObu.obuId,
          forceOpen: hasQuery && fhTree.matchCount > 0,
          content: fhTree.html || propertyRows([["Frame type", frameHeaderObu.frameHeaderSummary?.frameTypeName ?? "not parsed", true]]),
        });
      }
    }

    // 4. Tile Group (AV1 equivalent of Slice Data)
    if (tileGroupObu) {
      const tgSummary = tileGroupObu.tileGroupSummary;
      const tgNodes = allNodes.filter((item) => item.obuId === tileGroupObu.obuId && item.path.startsWith("tile_group."));
      const tgMeta = tgSummary
        ? `${tgSummary.tileCols}×${tgSummary.tileRows} · ${tgSummary.numTiles} tile${tgSummary.numTiles === 1 ? "" : "s"}`
        : `OBU ${tileGroupObu.obuId}`;
      const tgTree = renderSyntaxSubgroups(
        tgNodes,
        ["Tiles"],
        () => "Tiles",
        selectedNodeId,
        query,
        "tg",
        new Set(["Tiles"]),
      );
      const tgRows = tgSummary ? propertyRows([
        ["Tile range", `${tgSummary.tgStart} … ${tgSummary.tgEnd}`, true],
        ["Frame layout", `${tgSummary.tileCols} × ${tgSummary.tileRows} · ${tgSummary.numTiles} tiles`],
        ["Header bytes", String(tgSummary.headerByteLength)],
        ["Size-field bytes", String(tgSummary.tileSizeBytes)],
        ["Embedded OBU_FRAME", String(Boolean(tgSummary.embeddedFrame))],
      ]) : "";
      if (!hasQuery || tgTree.matchCount > 0) {
        sections.push({
          title: "Tile Group",
          meta: tgMeta,
          defaultOpen: obu.type.code === 4 || (node && node.path.startsWith("tile_group.")),
          forceOpen: hasQuery && tgTree.matchCount > 0,
          content: `${hasQuery ? "" : tgRows}${tgTree.html}`,
        });
      }
    }

    // 5. Low-level container / framing details (collapsed by default)
    if (!hasQuery) {
      sections.push({
        title: "OBU Header",
        meta: `type ${obu.type.code}${obu.header.extensionFlag ? ` · T${obu.header.temporalId ?? 0}/S${obu.header.spatialId ?? 0}` : ""}`,
        defaultOpen: false,
        content: propertyRows([
          ["forbidden_bit", String(obu.header.forbiddenBit)],
          ["extension_flag", String(obu.header.extensionFlag)],
          ["has_size_field", String(obu.header.hasSizeField)],
          ["temporal_id", String(obu.header.temporalId ?? "—")],
          ["spatial_id", String(obu.header.spatialId ?? "—")],
        ]),
      });

      if (frame) {
        sections.push({
          title: "Frame timing & rate",
          meta: statisticPoint ? formatBitrate(statisticPoint.bitrateBitsPerSecond) : `PTS ${frame.timestamp}`,
          defaultOpen: false,
          content: propertyRows([
            ["PTS / DTS", `${frame.pts ?? frame.timestamp} / ${frame.dts ?? "—"}`, true],
            ["Duration", statisticPoint ? `${formatDuration(statisticPoint.durationSeconds)} · ${statisticPoint.durationTicks} ticks (${statisticPoint.durationSource})` : "—"],
            ["Frame bitrate", formatBitrate(statisticPoint?.bitrateBitsPerSecond)],
            ["GOP position", statisticPoint ? `GOP ${statisticPoint.gopIndex} · ${statisticPoint.gopFrameIndex + 1}` : "—"],
            ["Random access", statisticPoint?.keyframe ? `yes · ${statisticPoint.keyframeSource}` : "no"],
          ]),
        });
      }

      sections.push({
        title: "Source range",
        meta: formatRange(obu.byteRange),
        defaultOpen: false,
        content: propertyRows([
          ["OBU type", `${obu.type.code} / ${obu.type.name}`, true],
          ["OBU range", formatRange(obu.byteRange)],
          ["Header", formatRange(obu.headerRange)],
          ["Size field", formatRange(obu.sizeFieldRange)],
          ["Payload", formatRange(obu.payloadRange)],
          ["Syntax status", obu.syntaxStatus],
          ["Frame", frame ? `#${frame.decodeIndex} · PTS ${frame.timestamp}` : "raw stream"],
        ]),
      });
    }
  }

  const titleLabel = node
    ? `Syntax field · ${unitLabel} ${obu.obuId}`
    : frame ? `Frame ${frame.decodeIndex} · ${unitLabel} ${obu.obuId}` : `${unitLabel} ${obu.obuId}`;
  const sectionsHtml = sections.length
    ? sections.map((sec) => {
      const key = `${modePrefix}:${sec.title}`;
      const open = sec.forceOpen || (state.inspectorSections.get(key) ?? sec.defaultOpen);
      const metaSpan = sec.meta ? `<span class="inspector-summary-meta">${escapeHtml(sec.meta)}</span>` : "";
      return `<details class="property-group" data-inspector-section="${escapeHtml(key)}"${open ? " open" : ""}><summary>${escapeHtml(sec.title)}${metaSpan}</summary><div class="property-content">${sec.content}</div></details>`;
    }).join("")
    : `<p class="syntax-empty-filter">No syntax fields match "${escapeHtml(query.trim())}".</p>`;

  const prevFilter = elements.inspector.querySelector?.("#inspector-filter");
  const keepFocus = typeof document !== "undefined" && document.activeElement === prevFilter;
  const selStart = prevFilter?.selectionStart ?? null;
  const selEnd = prevFilter?.selectionEnd ?? null;

  const filterPlaceholder = codec === "h264"
    ? "Filter syntax (sps, pps, qp, vui, slice, ref)..."
    : codec === "hevc"
      ? "Filter syntax (vps, sps, pps, ctu, sao, tile, qp)..."
      : codec === "vp9"
        ? "Filter syntax (q_idx, tile, dpb, loop, seg, color)..."
        : "Filter syntax (q_idx, qm, tile, color, ref)...";

  elements.inspector.innerHTML = `<div class="inspector-title"><span>${escapeHtml(titleLabel)}</span><h3>${escapeHtml(node?.path ?? humanType(obu.type))}</h3><input id="inspector-filter" class="inspector-filter" type="search" value="${escapeHtml(query)}" placeholder="${escapeHtml(filterPlaceholder)}" aria-label="Filter syntax fields"></div>${sectionsHtml}`;

  const filterInput = elements.inspector.querySelector?.("#inspector-filter");
  if (filterInput) {
    filterInput.addEventListener("input", (event) => {
      state.inspectorFilter = event.target.value;
      renderInspector(obu, node, null);
    });
    if (keepFocus) {
      filterInput.focus?.();
      if (selStart !== null && selEnd !== null) filterInput.setSelectionRange?.(selStart, selEnd);
    }
  }
  elements.inspector.querySelectorAll("[data-inspector-section]").forEach((section) => {
    section.addEventListener("toggle", () => state.inspectorSections.set(section.dataset.inspectorSection, section.open));
  });
  elements.inspector.querySelectorAll("[data-syntax-id]").forEach((button) => {
    button.addEventListener("click", () => {
      state.selection = { kind: "syntax", id: Number(button.dataset.syntaxId) };
      state.selectedBlock = null;
      renderSelection();
    });
  });
  bindRovingNavigation(elements.inspector, "[data-syntax-id]", "vertical");
}

function renderDiagnostics() {
  const diagnostics = state.report.diagnostics;
  const errorCount = state.report.summary.errorCount;
  const warningCount = state.report.summary.warningCount;
  elements.diagnosticsStats.innerHTML = `<span class="stat${errorCount > 0 ? " has-errors" : ""}"><b>${errorCount}</b> errors</span><span class="stat${warningCount > 0 ? " has-warnings" : ""}"><b>${warningCount}</b> warnings</span>`;
  if (diagnostics.length === 0) {
    elements.diagnosticsList.innerHTML = `<div class="diagnostic-ok"><span>✓</span> Indexing complete. No issues found.</div>`;
    return;
  }
  elements.diagnosticsList.innerHTML = diagnostics.map((item, index) => `<button type="button" class="diagnostic-row" tabindex="${index === 0 ? 0 : -1}" data-diagnostic-index="${index}" aria-label="${escapeHtml(`${item.severity} ${item.code}: ${item.message}`)}"><span class="severity ${item.severity}">${escapeHtml(item.severity)}</span><code>${escapeHtml(item.code)}</code><span class="message">${escapeHtml(item.message)}</span><span class="range">${formatRange(item.byteRange)}</span></button>`).join("");
  elements.diagnosticsList.querySelectorAll("[data-diagnostic-index]").forEach((row) => {
    const select = () => {
      const item = diagnostics[Number(row.dataset.diagnosticIndex)];
      state.selectedBlock = null;
      state.filter = "";
      elements.structureFilter.value = "";
      abortOperations("preview", "luma", "compare", "compare-preview");
      const obu = state.report.obus.find(({ obuId }) => obuId === item.obuId);
      const frameId = item.frameId ?? obu?.frameId;
      if (frameId !== null && frameId !== undefined) {
        state.selectedFrameId = frameId;
        const frame = state.report.frames.find((frame) => frame.frameId === frameId);
        state.selection = frame?.obuIds.length ? { kind: "obu", id: frame.obuIds[0] } : null;
      }
      if (obu) state.selection = { kind: "obu", id: obu.obuId };
      renderTimeline(); renderStructure(); renderSelection();
    };
    row.addEventListener("click", select);
  });
  bindRovingNavigation(elements.diagnosticsList, "[data-diagnostic-index]", "vertical");
}

function openPicker() { elements.fileInput.click(); }
function loadDemoSample() {
  const bytes = demoSampleBytes();
  void analyzeFile(new File([bytes], DEMO_SAMPLE_NAME, {
    type: "video/av1",
    lastModified: 0,
  }));
}
elements.openButton.addEventListener("click", openPicker);
elements.emptyOpenButton.addEventListener("click", openPicker);
elements.demoButton.addEventListener("click", loadDemoSample);
elements.cancelAnalysisButton.addEventListener("click", cancelBusyAnalysis);
elements.fileInput.addEventListener("change", () => {
  const [file] = elements.fileInput.files;
  if (file) analyzeFile(file);
  elements.fileInput.value = "";
});
elements.structureAllFrames.addEventListener("change", () => {
  state.showAllFrames = elements.structureAllFrames.checked;
  if (state.report && !state.snapshotOnly) renderStructure();
});
elements.previousFrame.addEventListener("click", () => moveFrame(-1));
elements.nextFrame.addEventListener("click", () => moveFrame(1));
elements.frameJumpForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (state.snapshotOnly || !state.report) return;
  const value = elements.frameJumpInput.value.trim();
  const index = Number(value);
  if (!value || !Number.isSafeInteger(index) || index < 0 || index >= state.report.frames.length) {
    showToast("Enter a valid frame number");
    return;
  }
  selectFrame(state.report.frames[index].frameId);
});
elements.diagnosticToggle.addEventListener("click", () => {
  setDiagnosticsExpanded(elements.diagnosticsList.hidden);
});
for (const menu of document.querySelectorAll(".action-menu")) {
  menu.addEventListener("click", (event) => {
    if (event.target.closest("button") && !event.target.closest("button").disabled) menu.open = false;
  });
  menu.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      menu.open = false;
      menu.querySelector("summary").focus();
    }
  });
  menu.addEventListener("toggle", () => {
    if (menu.open) {
      for (const other of document.querySelectorAll(".action-menu")) {
        if (other !== menu) other.open = false;
      }
    }
  });
}
document.addEventListener("click", (event) => {
  for (const menu of document.querySelectorAll(".action-menu[open]")) {
    if (!menu.contains(event.target)) menu.open = false;
  }
});
elements.structureFilter.addEventListener("input", () => {
  state.filter = elements.structureFilter.value.trim();
  if (state.report) renderStructure();
});
function applyTheme(isLight, { persist = true } = {}) {
  document.documentElement.classList.toggle("light", isLight);
  const meta = document.querySelector?.('meta[name="color-scheme"]');
  if (meta) meta.setAttribute("content", isLight ? "light" : "dark");
  if (elements.themeButton) {
    elements.themeButton.textContent = isLight ? "☾" : "☀";
    elements.themeButton.title = isLight ? "Switch to dark theme" : "Switch to light theme";
    elements.themeButton.setAttribute?.("aria-pressed", String(isLight));
  }
  if (persist) {
    try {
      globalThis.localStorage?.setItem("ova-theme", isLight ? "light" : "dark");
    } catch {
      // Ignore storage unavailability in restricted contexts.
    }
  }
}
try {
  const savedTheme = globalThis.localStorage?.getItem("ova-theme")
    ?? globalThis.localStorage?.getItem("av1scope-theme");
  if (savedTheme === "light") {
    applyTheme(true, { persist: false });
  } else if (savedTheme === "dark") {
    applyTheme(false, { persist: false });
  } else if (globalThis.matchMedia?.("(prefers-color-scheme: light)")?.matches) {
    applyTheme(true, { persist: false });
  }
} catch {
  // Ignore storage unavailability.
}
elements.themeButton.addEventListener("click", () => {
  applyTheme(!document.documentElement.classList.contains("light"));
});
elements.exportButton.addEventListener("click", () => {
  if (!state.report) return;
  const blob = new Blob([`${JSON.stringify(state.report, null, 2)}\n`], { type: "application/json" });
  const stem = state.file?.name?.replace(/\.[^.]+$/, "") || "analysis";
  downloadBlob(blob, `${stem}.ova.json`);
  showToast("Analysis report exported");
});
elements.csvButton.addEventListener("click", () => {
  if (!state.report) return;
  const stem = state.file?.name?.replace(/\.[^.]+$/, "") || "analysis";
  let rows;
  let suffix;
  if (state.view === "compare") {
    rows = ["frame_index,pixel_count,identical,mae,mse,psnr,ssim,max_absolute_error"];
    for (const [frameIndex, record] of [...state.comparisonMetrics.entries()].sort(([left], [right]) => left - right)) {
      if (record.status !== "ready") continue;
      const value = record.value;
      rows.push(csvRow([frameIndex, value.pixelCount, value.identical, value.mae, value.mse, value.psnr ?? "inf", value.ssim, value.maximumAbsoluteError]));
    }
    suffix = "comparison";
  } else if (state.view === "frame-table") {
    rows = frameTableCsvRows(filteredFrameTableRows());
    suffix = "frames.filtered";
  } else {
    rows = timelineCsvRows(state.report.frames, state.report.frameStatistics);
    suffix = "timeline";
  }
  downloadBlob(new Blob([`${rows.join("\n")}\n`], { type: "text/csv" }), `${stem}.${suffix}.csv`);
  showToast("CSV exported");
});
elements.pngButton.addEventListener("click", async () => {
  if (state.selectedFrameId === null) return;
  const target = picturePreviewTarget();
  if (target.requestFrameIndex == null) { showToast("PNG export unavailable for this picture"); return; }
  const stem = state.file?.name?.replace(/\.[^.]+$/, "") || "frame";
  elements.pngButton.disabled = true;
  try {
    const response = await fetch(mediaFetchUrl(`/api/preview?frame=${target.requestFrameIndex}`, { windowId: target.windowId }), {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: mediaFetchBody(),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    downloadBlob(await response.blob(), `${stem}.frame-${target.frameId}${target.picture?.obuId != null ? `.obu-${target.picture.obuId}` : ""}.png`);
    showToast("Current frame PNG exported");
  } catch (error) {
    showToast(`PNG export failed: ${error.message}`);
  } finally {
    elements.pngButton.disabled = false;
    applyServiceCapabilities();
  }
});
elements.overlayButton.addEventListener("click", () => elements.overlayInput.click());
elements.overlayInput.addEventListener("change", async () => {
  const [file] = elements.overlayInput.files;
  elements.overlayInput.value = "";
  if (!file || !state.report) return;
  try {
    const overlay = JSON.parse(await file.text());
    const response = await fetch("/api/validate-overlay", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ overlay, report: state.report }),
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({ error: response.statusText }));
      throw new Error(failure.error ?? `HTTP ${response.status}`);
    }
    state.overlay = await response.json();
    state.selectedBlock = null;
    showToast(`Imported ${state.overlay.frames.reduce((sum, frame) => sum + frame.blocks.length, 0)} block records`);
    renderTimeline();
    if (state.view === "frame") renderSelection();
  } catch (error) {
    showToast(`Block import failed: ${error.message}`);
  }
});
function switchView(view) {
  if (state.view !== view) abortOperations("preview", "luma", "trace", "compare", "compare-preview", "compare-analysis");
  if (view !== "frame") {
    releaseBlockRenderer();
    state.selectedBlock = null;
  }
  state.view = view;
  if (state.snapshotOnly && state.snapshotManifest?.status === "ready") {
    renderSnapshotWorkspace(state.snapshotManifest.value);
    if (view === "frame-table" && state.snapshotPage?.collection !== "frames") {
      void loadSnapshotPage("frames", 0);
    }
    return;
  }
  if (state.report) renderSelection();
}
elements.hexTab.addEventListener("click", () => switchView("hex"));
elements.frameTab.addEventListener("click", () => switchView("frame"));
elements.overviewTab.addEventListener("click", () => switchView("overview"));
elements.frameTableTab.addEventListener("click", () => switchView("frame-table"));
elements.traceTab.addEventListener("click", () => switchView("trace"));
elements.compareTab.addEventListener("click", () => switchView("compare"));
const viewportTablist = document.querySelector?.(".segmented") ?? document;
bindRovingNavigation(viewportTablist, '[role="tab"]', "horizontal");
for (const closeButton of document.querySelectorAll?.("[data-close-dialog]") ?? []) {
  closeButton.addEventListener("click", () => closeButton.closest?.("dialog")?.close("cancel"));
}
elements.compareButton.addEventListener("click", () => elements.compareInput.click());
elements.cacheGcButton.addEventListener("click", () => {
  abortOperations("cache-gc");
  state.cacheGcPlan = null;
  elements.cacheGcApply.disabled = true;
  elements.cacheGcResults.textContent = "Click Preview plan to scan the current store. ";
  elements.cacheGcDialog.showModal();
  void previewCacheGc();
});
elements.cacheGcPreview.addEventListener("click", () => previewCacheGc());
elements.cacheGcApply.addEventListener("click", () => applyCacheGc());
elements.cacheGcAgeInput.addEventListener("input", () => {
  abortOperations("cache-gc");
  state.cacheGcPlan = null;
  elements.cacheGcApply.disabled = true;
  elements.cacheGcResults.textContent = "Age threshold changed. Preview the plan again.";
});
elements.cacheGcDialog.addEventListener("close", () => abortOperations("cache-gc"));
elements.snapshotButton.addEventListener("click", () => {
  elements.snapshotIdInput.value = "";
  elements.derivedSyntaxIdInput.value = "";
  elements.syntaxOverlayIdInput.value = "";
  elements.snapshotDialog.showModal();
  elements.snapshotIdInput.focus();
});
elements.snapshotForm.addEventListener("submit", (event) => {
  if (event.submitter?.value === "cancel") return;
  event.preventDefault();
  const mode = event.submitter?.value;
  const input = mode === "derived"
    ? elements.derivedSyntaxIdInput
    : mode === "overlay"
      ? elements.syntaxOverlayIdInput
      : elements.snapshotIdInput;
  const value = input.value.trim();
  if (!/^[0-9a-f]{64}$/.test(value)) {
    input.setCustomValidity("Enter a 64-character lowercase SHA-256 hash ID");
    input.reportValidity();
    input.setCustomValidity("");
    return;
  }
  elements.snapshotDialog.close();
  if (mode === "derived") void openDerivedSyntax(value);
  else if (mode === "overlay") void openSyntaxOverlay(value);
  else openSnapshot(value);
});
elements.snapshotSourceInput.addEventListener("change", async () => {
  const [file] = elements.snapshotSourceInput.files;
  elements.snapshotSourceInput.value = "";
  const expected = state.snapshotManifest?.value?.header?.source;
  if (!file || !expected?.fingerprint) return;
  if (file.size !== expected.size) {
    showToast(`Source size mismatch; expected ${formatBytes(expected.size)}`);
    return;
  }
  try {
    const digest = await fingerprintBrowserFile(file);
    if (digest !== expected.fingerprint.digest) {
      showToast("Source fingerprint mismatch. Attachment rejected.");
      return;
    }
    state.snapshotSourceFile = file;
    showToast(`Verified source attached: ${file.name}`);
    const selection = state.snapshotSelection;
    if (state.snapshotOnly) renderSnapshotWorkspace(state.snapshotManifest.value);
    else if (state.view === "overview") renderSelection();
    if (selection) inspectSnapshotRecord(selection.record, selection.collection);
  } catch (error) {
    showToast(`Source fingerprint failed: ${error.message}`);
  }
});
elements.compareInput.addEventListener("change", async () => {
  const [file] = elements.compareInput.files;
  elements.compareInput.value = "";
  if (!file || !state.report) return;
  const inlineLimit = state.health?.uploadLimitBytes ?? (128 * 1024 * 1024);
  const useSessionUpload = file.size > inlineLimit || Boolean(state.mediaSessionId);
  if (useSessionUpload) {
    const streamLimit = state.health?.streamingIndexUploadLimitBytes;
    if (Number.isSafeInteger(streamLimit) && file.size > streamLimit) {
      showToast(`Comparison stream exceeds the streaming limit of ${formatBytes(streamLimit)}`);
      return;
    }
  }
  abortOperations("compare-analysis", "compare", "compare-preview");
  const controller = replaceController("compare-analysis");
  setBusy(true, file.name, "compare-analysis");
  try {
    let bytes = null;
    let sessionId = null;
    let report = null;
    if (useSessionUpload) {
      const response = await fetch(`/api/session-upload?name=${encodeURIComponent(file.name)}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: file,
        signal: controller.signal,
      });
      if (!response.ok) {
        const failure = await response.json().catch(() => ({ error: response.statusText }));
        throw apiError(response, failure);
      }
      const uploaded = await response.json();
      if (state.controllers.get("compare-analysis") !== controller) return;
      sessionId = uploaded.sessionId;
    } else {
      bytes = new Uint8Array(await file.arrayBuffer());
      const response = await fetch(`/api/analyze?name=${encodeURIComponent(file.name)}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: bytes,
        signal: controller.signal,
      });
      if (!response.ok) {
        const failure = await response.json().catch(() => ({ error: response.statusText }));
        throw apiError(response, failure);
      }
      report = await response.json();
      if (state.controllers.get("compare-analysis") !== controller) return;
      if (report.summary.frameCount === 0) throw new Error("Comparison stream has no decodable frames");
      const primary = state.report.container;
      const candidate = report.container;
      if (primary?.width && candidate?.width &&
          (primary.width !== candidate.width || primary.height !== candidate.height)) {
        throw new Error(`Dimensions differ: ${primary.width}×${primary.height} vs ${candidate.width}×${candidate.height}`);
      }
    }
    for (const preview of state.comparisonPreviews.values()) {
      if (preview.status === "ready") {
        URL.revokeObjectURL(preview.referenceUrl);
        URL.revokeObjectURL(preview.candidateUrl);
      }
    }
    state.comparisonPreviews.clear();
    state.comparison = { file, bytes, sessionId, report };
    state.comparisonMetrics.clear();
    state.view = "compare";
    renderSelection();
  } catch (error) {
    const message = analysisErrorMessage(error);
    if (message) showToast(`Failed to load comparison stream: ${message}`);
  } finally {
    if (state.controllers.get("compare-analysis") === controller) {
      state.controllers.delete("compare-analysis");
      setBusy(false);
    }
  }
});

for (const target of [document.body, elements.viewportContent]) {
  target.addEventListener("dragover", (event) => { event.preventDefault(); document.querySelector("#drop-zone")?.classList.add("dragging"); });
  target.addEventListener("dragleave", () => document.querySelector("#drop-zone")?.classList.remove("dragging"));
  target.addEventListener("drop", (event) => {
    event.preventDefault();
    event.stopPropagation();
    document.querySelector("#drop-zone")?.classList.remove("dragging");
    const [file] = event.dataTransfer.files;
    if (file) analyzeFile(file);
  });
}

document.addEventListener("keydown", (event) => {
  const target = event.target;
  const editing = target instanceof HTMLInputElement
    || target instanceof HTMLTextAreaElement
    || target instanceof HTMLSelectElement
    || target?.isContentEditable;
  if (event.key === "Escape" && state.busyOperationKey) {
    event.preventDefault();
    cancelBusyAnalysis();
    return;
  }
  if (event.key === "Escape") {
    for (const menu of document.querySelectorAll?.("details.action-menu[open]") ?? []) {
      menu.open = false;
    }
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "o") {
    event.preventDefault();
    openPicker();
    return;
  }
  if (editing || event.ctrlKey || event.metaKey || event.altKey || document.querySelector?.("dialog[open]")) {
    return;
  }
  if (event.key === "/") {
    event.preventDefault();
    elements.structureFilter.focus();
    elements.structureFilter.select();
    return;
  }
  if (event.key === "[") {
    event.preventDefault();
    moveFrame(-1);
    return;
  }
  if (event.key === "]") {
    event.preventDefault();
    moveFrame(1);
    return;
  }
  const viewByDigit = { "1": "hex", "2": "frame", "3": "overview", "4": "frame-table", "5": "trace", "6": "compare" };
  if (viewByDigit[event.key]) {
    event.preventDefault();
    switchView(viewByDigit[event.key]);
  }
});

void loadServiceHealth();
window.__OVA__ = {
  state,
  analyzeFile,
  indexLargeFile,
  loadSnapshotPage,
  openSnapshot,
};
