import { coefficientActivity, intraPredictionName, motionVectorToPixels } from "./block-renderer.js";
import { pictureLabel, samePacketReference } from "./reference-state.js";

const signed = (value) => `${value > 0 ? "+" : ""}${Number(value.toFixed(3))}`;

export function predictionReferenceLabel(reference, codec = "av1") {
  if (!Number.isInteger(reference)) return codec === "h264" || codec === "hevc" ? "L?" : "R?";
  if (codec === "h264" || codec === "hevc") return reference === 0 ? "L0[?]" : reference === 1 ? "L1[?]" : `L${reference}[?]`;
  return `R${Math.max(0, reference - 1)}`;
}

const reference = (block, index, codec) => predictionReferenceLabel(block.refs?.[index], codec);

// These are base-direction symbols, not angle-delta-adjusted prediction rays.
const INTRA_SYMBOLS = { Vertical: "↕", Horizontal: "↔", D45: "╱", D135: "╲", D113: "╲", D157: "╲", D203: "╱", D67: "╱" };

export function blockAnnotationContent(block, layer, options = {}) {
  if (layer === "mode") {
    const intra = block.intraMode != null || block.mode === "intra";
    if (!intra && block.interMode == null && block.mode !== "inter") return { tone: "unknown", compact: "", suppressLabel: true, lines: ["Prediction ?", block.skip ? "Transform skipped" : "Not available"], detail: ["Prediction mode unavailable", ...(block.skip ? ["Transform skipped"] : [])] };
    const name = intra ? intraPredictionName(block.intraMode) : block.interMode ?? "Inter";
    const short = { Vertical: "V", Horizontal: "H", "Smooth V": "SM-V", "Smooth H": "SM-H", Smooth: "SM", Paeth: "PTH", Unavailable: "?" }[name] ?? name;
    const bindings = (block.refs ?? []).map((id, index) => {
      const binding = options.referenceState?.bindings.find((entry) => entry.reference === id);
      return { ...binding, reference: reference(block, index, options.referenceState?.codec) };
    });
    const sourceNames = [...new Set(bindings.map((binding) => binding.picture
      ? pictureLabel(binding.picture, { compact: true }) : binding.reference.replace("[?]", "")))];
    const source = sourceNames.join(" + ");
    const routes = bindings.map((binding) => `${binding.reference} → cache slot ${binding.slot ?? "?"} → ${pictureLabel(binding.picture, { frameId: binding.frameId })}`);
    const samePacket = bindings.some((binding) => samePacketReference(binding.picture, options.referenceState));
    return {
      tone: intra ? "intra" : "inter",
      compact: intra ? short : block.refs?.length > 1 ? "BI" : source ? `←${source}` : "INTER",
      lines: intra ? [`INTRA ${INTRA_SYMBOLS[name] ?? ""} ${name}`.replace(/ +/g, " "), block.skip ? "Transform skipped" : "Spatial prediction"]
        : [`INTER ← ${source || "unresolved source"}`, block.refs?.length > 1 ? "Compound · 2 predictors" : samePacket ? "Same packet · different picture" : "From another coded picture"],
      detail: intra ? [`Base mode: ${name}`, "Uses same-picture neighbours", ...(INTRA_SYMBOLS[name] ? ["Symbol indicates base direction; angle delta unavailable"] : []), ...(block.skip ? ["Transform skipped (not a prediction mode)"] : [])]
        : ["INTER: samples from another coded picture", ...routes, ...(samePacket ? ["Same frame packet, different picture: still INTER"] : []), ...(block.refs?.length > 1 ? ["Compound prediction combines two predictors"] : []), `Coded mode: ${name}`, ...(block.skip ? ["Transform skipped"] : [])],
    };
  }
  if (layer === "coefficients") {
    const activity = coefficientActivity(block);
    const { density, label, symbol, percent, cssColor, bar } = activity;
    if (density === null) return { tone: "unknown", compact: "?", lines: ["No data", "NZ unavailable"], accent: cssColor,
      detail: ["Coefficient data unavailable; not equivalent to zero"] };
    const count = block.coeffNonZero, area = block.width * block.height;
    if (density > 1) return { tone: "unknown", compact: "!", lines: ["Area mismatch", `NZ ${count}`], accent: cssColor,
      detail: [`Non-zero coefficients: ${count}`, `Count / displayed block area: ${count} / ${area} = ${percent}`,
        "Count exceeds displayed area; clipped geometry or mismatched data may be responsible. Density grading is unavailable."] };
    return {
      tone: density === 0 ? "zero" : "residual",
      compact: symbol, accent: cssColor, bar,
      lines: [density === 0 ? "Zero coefficients" : `${label} · ${percent}`, `NZ ${count} / ${area}`],
      // Intermediate variants expose meaning before falling back to the legend
      // symbol. Even moderately zoomed blocks can show more than a bare count.
      variants: [[label, `${percent} · NZ ${count}`], [label, `NZ ${count}`, percent], [label, percent], [`${symbol} ${percent}`]],
      detail: [`Coefficient density: ${label} · ${percent}`, `Non-zero coefficients: ${count}`,
        `Count / block area: ${count} / ${area} = ${percent}`,
        ...(density === 0 ? ["No non-zero coefficients were recorded for this block."] : []),
        ...(block.txSize ? [`Transform: ${block.txSize}${block.txType ? ` · ${block.txType}` : ""}`] : []),
        "NZ counts transform coefficients; it does not measure residual brightness or prediction error.",
        ...(block.skip ? ["Transform skipped"] : [])],
    };
  }
  if (layer === "motion") {
    const component = options.component ?? "all";
    const minimum = Number.isFinite(options.minimumMagnitudePixels) ? Math.max(0, options.minimumMagnitudePixels) : 0;
    const vectors = (block.mv ?? []).flatMap((raw, index) => {
      if (component === "primary" && index !== 0 || component === "secondary" && index !== 1) return [];
      const mv = motionVectorToPixels(raw);
      return [{ raw, mv, index }];
    });
    const prefix = ({ index }) => `MV${index + 1} ${reference(block, index, options.referenceState?.codec)}`;
    const detail = vectors.map((entry) => {
      const { mv, raw } = entry;
      return mv ? `${prefix(entry)}: Δx ${signed(mv.x)}, Δy ${signed(mv.y)} px · |MV| ${Number(mv.magnitude.toFixed(3))} px`
        : `${prefix(entry)}: raw (${raw.x}, ${raw.y}); pixel precision unavailable`;
    });
    const shown = vectors.filter(({ mv }) => !mv || mv.magnitude >= minimum);
    const lines = shown.map((entry) => !entry.mv ? `${prefix(entry)} ? px`
      : entry.mv.magnitude === 0 ? `${prefix(entry)} • 0 px`
        : `${prefix(entry)} (${signed(entry.mv.x)}, ${signed(entry.mv.y)}) px`);
    const fallback = block.mode === "intra" || block.intraMode != null ? "INTRA · no temporal MV" : vectors.length ? "Below MV threshold" : component === "secondary" ? "No MV2" : "No MV data";
    const suppressLabel = options.showMotionVectors !== false && shown.length === 0;
    return {
      tone: "motion", compact: suppressLabel ? "" : options.showMotionVectors === false ? "OFF" : shown.every(({ mv }) => mv?.magnitude === 0) ? "0px" : shown.map(({ index, mv }) => `${reference(block, index, options.referenceState?.codec)}${mv ? "" : "?"}`).join("/"),
      suppressLabel,
      lines: options.showMotionVectors === false ? ["Vectors hidden"] : lines.length ? lines : [fallback],
      detail: [...(detail.length ? detail : [fallback]), "Δx: right + / left − · Δy: down + / up −", ...(options.showMotionVectors === false ? ["Vector display is switched off"] : vectors.length !== shown.length ? [`Vectors below ${minimum} px are hidden`] : [])],
    };
  }
  return null;
}

// Pack only labels which fit inside their blocks. Use CSS pixels so zoom reveals
// detail without enlarging the text; reject collisions across overlapping planes.
export function layoutBlockAnnotations(blocks, { layer, width, height, bounds, viewport = bounds, selectedBlockId = null, labels = "auto", ...options }) {
  if (!["mode", "coefficients", "motion"].includes(layer) || labels !== "auto" || !(width > 0 && height > 0 && bounds.width > 0 && bounds.height > 0)) return [];
  const sx = bounds.width / width, sy = bounds.height / height;
  const offsetX = (bounds.left ?? 0) - (viewport.left ?? 0);
  const offsetY = (bounds.top ?? 0) - (viewport.top ?? 0);
  const candidates = [];
  for (const block of blocks) {
    const bw = block.width * sx, bh = block.height * sy;
    if (bw < 12 || bh < 12) continue;
    if (block.x * sx + offsetX + bw < 0 || block.y * sy + offsetY + bh < 0 || block.x * sx + offsetX > viewport.width || block.y * sy + offsetY > viewport.height) continue;
    const content = blockAnnotationContent(block, layer, options);
    if (!content || content.suppressLabel) continue;
    const roomy = bw >= 130 && bh >= 50;
    const residual = layer === "coefficients";
    const variants = [...(roomy || residual ? [{ lines: content.lines, fontSize: 11, padding: 12 }] : []),
      ...(content.variants ?? []).map((lines) => ({ lines, fontSize: 10, padding: 8 })),
      { lines: [content.lines[0]], fontSize: 11, padding: 12 }, { lines: [content.compact], fontSize: 10, padding: 4 }, { lines: [content.compact], fontSize: 9, padding: 2 }];
    const fit = variants.map(({ lines, fontSize, padding }) => ({
      lines, fontSize, labelWidth: Math.max(...lines.map((line) => line.length * fontSize * 0.61)) + padding,
      labelHeight: lines.length * (fontSize + 2) + 2 + (lines.length > 1 && content.bar != null ? 4 : 0),
    })).find(({ labelWidth, labelHeight }) => labelWidth <= bw - 1 && labelHeight <= bh - 1);
    if (!fit) continue;
    const { lines, fontSize, labelWidth, labelHeight } = fit;
    const left = block.x * sx + (bw - labelWidth) / 2;
    const top = block.y * sy + (layer === "motion" ? 2 : (bh - labelHeight) / 2);
    if (left + offsetX + labelWidth < 0 || top + offsetY + labelHeight < 0 || left + offsetX > viewport.width || top + offsetY > viewport.height) continue;
    candidates.push({ blockId: block.blockId, left, top, width: labelWidth, height: labelHeight, lines, fontSize, tone: content.tone,
      accent: content.accent, bar: lines.length > 1 ? content.bar : null });
  }
  candidates.sort((a, b) => Number(b.blockId === selectedBlockId) - Number(a.blockId === selectedBlockId) || b.width * b.height - a.width * a.height);
  const cells = new Map(), result = [];
  for (const item of candidates) {
    const keys = [];
    let overlaps = false;
    for (let y = Math.floor(item.top / 64); y <= Math.floor((item.top + item.height) / 64); y++) {
      for (let x = Math.floor(item.left / 64); x <= Math.floor((item.left + item.width) / 64); x++) {
        const key = `${x}:${y}`;
        keys.push(key);
        if ((cells.get(key) ?? []).some((other) => item.left < other.left + other.width + 2 && item.left + item.width + 2 > other.left && item.top < other.top + other.height + 2 && item.top + item.height + 2 > other.top)) overlaps = true;
      }
    }
    if (overlaps) continue;
    result.push(item);
    for (const key of keys) { if (!cells.has(key)) cells.set(key, []); cells.get(key).push(item); }
    if (result.length >= 500) break;
  }
  return result;
}

export function paintBlockAnnotationElements(root, items, document) {
  root.innerHTML = "";
  for (const item of items) {
    const label = document.createElement("span");
    label.className = `block-label tone-${item.tone}${item.fontSize < 11 ? " compact-label" : ""}`;
    label.textContent = item.lines.join("\n");
    // CSSOM assignment is allowed by style-src 'self'. HTML style attributes
    // are blocked by that policy and would stack every label at the origin.
    Object.assign(label.style, { left: `${item.left}px`, top: `${item.top}px`, width: `${item.width}px`, height: `${item.height}px`, fontSize: `${item.fontSize}px`, lineHeight: `${item.fontSize + 2}px` });
    if (item.accent) {
      label.style.boxShadow = `inset 2px 0 ${item.accent}`;
      // Symbol-only labels need the same colour key as larger labels.
      if (item.lines.length === 1) label.style.color = item.tone === "zero" ? "#dce5ed" : item.accent;
    }
    if (item.bar != null) {
      const meter = document.createElement("i"), fill = document.createElement("i");
      meter.className = "coefficient-meter";
      fill.style.width = `${item.bar * 100}%`;
      if (item.accent) fill.style.backgroundColor = item.accent;
      meter.append(fill); label.append(meter);
    }
    root.append(label);
  }
}
