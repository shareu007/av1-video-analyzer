// A container sample can carry several hidden coded frames before its displayed
// frame. The preview must use the displayed header, not the first packet header.
export function displayedFrameSummary(report, frame) {
  const ids = new Set(frame?.obuIds ?? []);
  let displayed = null;
  for (const obu of report?.obus ?? []) {
    if (!ids.has(obu.obuId)) continue;
    const summary = obu.frameHeaderSummary;
    if (summary?.showExistingFrame || summary?.showFrame) displayed = summary;
  }
  return displayed ?? frame?.headerSummary ?? {};
}

export function sourcePointFromClient(bounds, clientX, clientY, width, height) {
  if (!(bounds.width > 0 && bounds.height > 0)) return null;
  const x = (clientX - bounds.left) / bounds.width * width;
  const y = (clientY - bounds.top) / bounds.height * height;
  return x >= 0 && x < width && y >= 0 && y < height ? { x, y } : null;
}

function tileLog2(blkSize, target) {
  let k = 0;
  while ((blkSize << k) < target) k += 1;
  return k;
}

function uniformTileSizesSb(totalSb, count) {
  if (!Number.isSafeInteger(totalSb) || totalSb < 1) return [];
  if (!Number.isSafeInteger(count) || count < 1) return [];
  const log2 = tileLog2(1, count);
  const step = Math.max(1, Math.ceil(totalSb / (1 << log2)));
  const sizes = [];
  for (let start = 0; start < totalSb; start += step) {
    sizes.push(Math.min(step, totalSb - start));
  }
  return sizes;
}

export function resolveTileSummary(report, frame, displaySummary) {
  let summary = displaySummary ?? frame?.headerSummary ?? null;
  let sourceFrame = frame ?? null;
  const hasTileInfo = (candidate) => Boolean(
    candidate
    && ((Array.isArray(candidate.tileWidthsSb) && candidate.tileWidthsSb.length > 0)
      || (Number.isSafeInteger(candidate.tileCols) && candidate.tileCols > 0)),
  );
  if (!hasTileInfo(summary) && summary?.showExistingFrame) {
    const refId = summary.referenceFrameIds?.[0];
    if (refId !== undefined && refId !== null) {
      const refFrame = report?.frames?.find(({ frameId }) => frameId === refId) ?? null;
      if (refFrame) {
        const refSummary = displayedFrameSummary(report, refFrame);
        if (hasTileInfo(refSummary)) {
          summary = refSummary;
          sourceFrame = refFrame;
        }
      }
    }
  }
  if (!hasTileInfo(summary) && frame) {
    const ids = new Set(frame.obuIds ?? []);
    for (const obu of report?.obus ?? []) {
      if (!ids.has(obu.obuId)) continue;
      if (hasTileInfo(obu.frameHeaderSummary)) {
        summary = obu.frameHeaderSummary;
        break;
      }
    }
  }
  const tileByteSizes = new Map();
  if (sourceFrame) {
    const ids = new Set(sourceFrame.obuIds ?? []);
    for (const obu of report?.obus ?? []) {
      if (!ids.has(obu.obuId)) continue;
      const tiles = obu.tileGroupSummary?.tiles;
      if (!Array.isArray(tiles)) continue;
      for (const tile of tiles) {
        const idx = tile.tileNum ?? tile.tileIndex;
        const size = tile.tileSize ?? tile.byteRange?.length ?? tile.codedDataRange?.length ?? null;
        if (Number.isSafeInteger(idx) && Number.isFinite(size)) {
          tileByteSizes.set(idx, size);
        }
      }
    }
  }
  return { summary, tileByteSizes };
}

export function computeTileGridLayout(summary, width, height, sbSize, { tileByteSizes = null } = {}) {
  if (!summary || !(width > 0) || !(height > 0) || !(sbSize > 0)) return null;
  const sbCols = Math.max(1, Math.ceil(width / sbSize));
  const sbRows = Math.max(1, Math.ceil(height / sbSize));
  const widthsSb = Array.isArray(summary.tileWidthsSb) && summary.tileWidthsSb.length > 0
    ? summary.tileWidthsSb.filter((v) => Number.isSafeInteger(v) && v > 0)
    : Number.isSafeInteger(summary.tileCols) && summary.tileCols > 0
      ? uniformTileSizesSb(sbCols, summary.tileCols)
      : [];
  const heightsSb = Array.isArray(summary.tileHeightsSb) && summary.tileHeightsSb.length > 0
    ? summary.tileHeightsSb.filter((v) => Number.isSafeInteger(v) && v > 0)
    : Number.isSafeInteger(summary.tileRows) && summary.tileRows > 0
      ? uniformTileSizesSb(sbRows, summary.tileRows)
      : [];
  if (widthsSb.length === 0 || heightsSb.length === 0) return null;

  const colEdges = [0];
  let cursorX = 0;
  for (let i = 0; i < widthsSb.length; i += 1) {
    cursorX = i === widthsSb.length - 1 ? width : Math.min(width, cursorX + widthsSb[i] * sbSize);
    colEdges.push(cursorX);
  }

  const rowEdges = [0];
  let cursorY = 0;
  for (let i = 0; i < heightsSb.length; i += 1) {
    cursorY = i === heightsSb.length - 1 ? height : Math.min(height, cursorY + heightsSb[i] * sbSize);
    rowEdges.push(cursorY);
  }

  const verticalLines = [];
  for (let i = 1; i < colEdges.length - 1; i += 1) {
    if (colEdges[i] > 0 && colEdges[i] < width && verticalLines[verticalLines.length - 1] !== colEdges[i]) {
      verticalLines.push(colEdges[i]);
    }
  }
  const horizontalLines = [];
  for (let i = 1; i < rowEdges.length - 1; i += 1) {
    if (rowEdges[i] > 0 && rowEdges[i] < height && horizontalLines[horizontalLines.length - 1] !== rowEdges[i]) {
      horizontalLines.push(rowEdges[i]);
    }
  }

  const tiles = [];
  for (let row = 0; row < heightsSb.length; row += 1) {
    for (let col = 0; col < widthsSb.length; col += 1) {
      const tileIndex = row * widthsSb.length + col;
      const x = colEdges[col];
      const y = rowEdges[row];
      tiles.push({
        tileIndex,
        row,
        col,
        x,
        y,
        width: Math.max(0, colEdges[col + 1] - x),
        height: Math.max(0, rowEdges[row + 1] - y),
        widthSb: widthsSb[col],
        heightSb: heightsSb[row],
        byteSize: tileByteSizes?.get(tileIndex) ?? null,
      });
    }
  }

  return {
    tileCols: widthsSb.length,
    tileRows: heightsSb.length,
    tileCount: tiles.length,
    uniformTiles: Boolean(summary.uniformTiles),
    verticalLines,
    horizontalLines,
    tiles,
  };
}
