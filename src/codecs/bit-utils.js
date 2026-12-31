import { BitReader } from "../bit-reader.js";
import { byteRange } from "../model.js";

/**
 * Strips H.264 / H.265 emulation prevention bytes (`0x00 0x00 0x03`) from a NALU
 * slice and builds a byte-index mapping back to absolute offsets in the raw buffer.
 */
export function removeEmulationPreventionBytes(buffer, start, length) {
  const end = Math.min(buffer.length, start + length);
  const bytes = [];
  const rbspToRawOffset = [];
  let zeroCount = 0;
  for (let i = start; i < end; i += 1) {
    const value = buffer[i];
    if (zeroCount === 2 && value === 0x03) {
      zeroCount = 0;
      continue;
    }
    bytes.push(value);
    rbspToRawOffset.push(i);
    if (value === 0x00) {
      zeroCount += 1;
    } else {
      zeroCount = 0;
    }
  }
  return {
    rbsp: Buffer.from(bytes),
    rbspToRawOffset,
  };
}

/**
 * BitReader extended with ITU-T H.264/H.265 Exp-Golomb (`ue(v)` / `se(v)`),
 * `byteAlign()`, and `moreRbspData()` helpers.
 */
export class ExpGolombBitReader {
  #reader;
  #buffer;
  #startByte;
  #lengthBytes;

  constructor(buffer, { startByte = 0, lengthBytes = buffer.length - startByte } = {}) {
    this.#buffer = buffer;
    this.#startByte = startByte;
    this.#lengthBytes = lengthBytes;
    this.#reader = new BitReader(buffer, { startByte, lengthBytes });
  }

  get position() {
    return this.#reader.position;
  }

  get remaining() {
    return this.#reader.remaining;
  }

  readBit() {
    return this.#reader.readBit();
  }

  readBits(count) {
    return this.#reader.readBits(count);
  }

  skipBits(count) {
    return this.#reader.skipBits(count);
  }

  readUe() {
    let leadingZeros = 0;
    while (this.remaining > 0 && this.readBit() === 0) {
      leadingZeros += 1;
      if (leadingZeros > 31) {
        throw new RangeError("Exp-Golomb ue(v) exceeds 32-bit bound");
      }
    }
    if (leadingZeros === 0) return 0;
    if (this.remaining < leadingZeros) {
      throw new RangeError("unexpected end of bit range in ue(v)");
    }
    const suffix = this.readBits(leadingZeros);
    return ((1 << leadingZeros) - 1) + suffix;
  }

  readSe() {
    const codeNum = this.readUe();
    if (codeNum === 0) return 0;
    const magnitude = Math.ceil(codeNum / 2);
    return codeNum % 2 === 1 ? magnitude : -magnitude;
  }

  byteAlign() {
    const rem = this.position % 8;
    if (rem !== 0) {
      const pad = 8 - rem;
      if (this.remaining >= pad) this.skipBits(pad);
    }
  }

  /**
   * Returns true if unread RBSP data exists before the trailing `1` stop bit
   * and subsequent zero padding bits.
   */
  moreRbspData() {
    if (this.remaining <= 0) return false;
    const totalBits = this.#lengthBytes * 8;
    let lastOneBit = -1;
    for (let bit = totalBits - 1; bit >= this.position; bit -= 1) {
      const byteIdx = this.#startByte + (bit >> 3);
      const bitIdx = 7 - (bit & 7);
      if (((this.#buffer[byteIdx] >> bitIdx) & 1) === 1) {
        lastOneBit = bit;
        break;
      }
    }
    if (lastOneBit < 0) return false;
    return this.position < lastOneBit;
  }
}

/**
 * Scans Annex-B start codes (`0x00 0x00 0x01` or `0x00 0x00 0x00 0x01`) inside
 * `buffer[start..end]` and returns each NALU's exact byte boundaries.
 */
export function scanAnnexBNalus(buffer, { start = 0, end = buffer.length, maxNalus = 250_000 } = {}) {
  let limit = Math.min(buffer.length, end);
  const starts = [];
  let i = Math.max(0, start);
  while (i + 2 < limit) {
    if (buffer[i] === 0x00 && buffer[i + 1] === 0x00) {
      if (buffer[i + 2] === 0x01) {
        starts.push({ startCodeStart: i, startCodeLength: 3, nalStart: i + 3 });
        i += 3;
        if (starts.length > maxNalus) {
          limit = starts.pop().startCodeStart;
          break;
        }
        continue;
      }
      if (i + 3 < limit && buffer[i + 2] === 0x00 && buffer[i + 3] === 0x01) {
        starts.push({ startCodeStart: i, startCodeLength: 4, nalStart: i + 4 });
        i += 4;
        if (starts.length > maxNalus) {
          limit = starts.pop().startCodeStart;
          break;
        }
        continue;
      }
    }
    i += 1;
  }
  const nalus = [];
  for (let idx = 0; idx < starts.length; idx += 1) {
    const cur = starts[idx];
    const nextStart = idx + 1 < starts.length ? starts[idx + 1].startCodeStart : limit;
    // Trim trailing zero bytes before the next start code only for nalEnd, keep full unit span
    let nalEnd = nextStart;
    while (nalEnd > cur.nalStart && buffer[nalEnd - 1] === 0x00 && idx + 1 < starts.length) {
      nalEnd -= 1;
    }
    const nalLength = Math.max(0, nalEnd - cur.nalStart);
    if (nalLength === 0) continue;
    nalus.push({
      startCodeStart: cur.startCodeStart,
      startCodeLength: cur.startCodeLength,
      nalStart: cur.nalStart,
      nalLength,
      byteRange: byteRange(cur.startCodeStart, Math.max(0, nextStart - cur.startCodeStart)),
    });
  }
  return nalus;
}

/**
 * Scans MP4/MKV length-prefixed NALUs (AVCC / HVCC framing) inside `buffer[start..end]`.
 */
export function scanLengthPrefixedNalus(
  buffer,
  { start = 0, end = buffer.length, lengthSize = 4, maxNalus = 250_000 } = {},
) {
  const limit = Math.min(buffer.length, end);
  const nalus = [];
  let cursor = Math.max(0, start);
  let truncated = false;
  while (cursor + lengthSize <= limit && nalus.length < maxNalus) {
    let nalLength = 0;
    for (let b = 0; b < lengthSize; b += 1) {
      nalLength = nalLength * 256 + buffer[cursor + b];
    }
    const nalStart = cursor + lengthSize;
    if (nalLength === 0) {
      cursor = nalStart;
      continue;
    }
    if (nalStart + nalLength > limit) {
      truncated = true;
      const available = Math.max(0, limit - nalStart);
      if (available > 0) {
        nalus.push({
          startCodeStart: cursor,
          startCodeLength: lengthSize,
          nalStart,
          nalLength: available,
          declaredLength: nalLength,
          truncated: true,
          byteRange: byteRange(cursor, limit - cursor),
        });
      }
      break;
    }
    nalus.push({
      startCodeStart: cursor,
      startCodeLength: lengthSize,
      nalStart,
      nalLength,
      declaredLength: nalLength,
      truncated: false,
      byteRange: byteRange(cursor, lengthSize + nalLength),
    });
    cursor = nalStart + nalLength;
  }
  return { nalus, truncated };
}

const CONTAINER_BOX_TYPES = new Set([
  "moov", "trak", "mdia", "minf", "stbl", "edts", "dinf", "udta", "meta",
]);
const SAMPLE_ENTRY_BOX_TYPES = new Set([
  "avc1", "avc2", "avc3", "avc4",
  "hvc1", "hvc2", "hev1", "hev2",
  "dvh1", "dvhe", "dvav", "dva1",
  "vp09", "av01", "encv",
]);

/**
 * Walks an ISO BMFF (MP4 / MOV) buffer and locates all boxes of a given 4-char type
 * (e.g. `avcC`, `hvcC`, `vpcC`) with exact raw buffer offsets.
 */
export function findIsoBmffBoxes(buffer, targetType, { start = 0, end = buffer.length, maxDepth = 10 } = {}) {
  const results = [];
  function walk(offset, limit, depth) {
    if (depth > maxDepth) return;
    let cursor = offset;
    while (cursor + 8 <= limit) {
      let size = buffer.readUInt32BE(cursor);
      const type = buffer.toString("ascii", cursor + 4, cursor + 8);
      let headerSize = 8;
      if (size === 1) {
        if (cursor + 16 > limit) break;
        const hi = buffer.readUInt32BE(cursor + 8);
        const lo = buffer.readUInt32BE(cursor + 12);
        size = hi * 0x100000000 + lo;
        headerSize = 16;
      } else if (size === 0) {
        size = limit - cursor;
      }
      if (size < headerSize || cursor + size > limit) break;
      const payloadStart = cursor + headerSize;
      const boxEnd = cursor + size;
      if (type === targetType) {
        results.push({
          type,
          start: cursor,
          length: size,
          payloadStart,
          payloadLength: boxEnd - payloadStart,
        });
      }
      if (type === "stsd") {
        // FullBox: 4 bytes version/flags + 4 bytes entry_count
        if (payloadStart + 8 <= boxEnd) walk(payloadStart + 8, boxEnd, depth + 1);
      } else if (SAMPLE_ENTRY_BOX_TYPES.has(type)) {
        // VisualSampleEntry has 78 bytes of fixed fields before child boxes
        if (payloadStart + 78 <= boxEnd) walk(payloadStart + 78, boxEnd, depth + 1);
      } else if (type === "meta") {
        if (payloadStart + 4 <= boxEnd) walk(payloadStart + 4, boxEnd, depth + 1);
      } else if (CONTAINER_BOX_TYPES.has(type)) {
        walk(payloadStart, boxEnd, depth + 1);
      }
      cursor = boxEnd;
    }
  }
  walk(Math.max(0, start), Math.min(buffer.length, end), 0);
  return results;
}

/**
 * Finds Matroska/WebM CodecPrivate (EBML element ID `0x63A2`) payloads in a buffer.
 */
export function findMatroskaCodecPrivate(buffer) {
  const results = [];
  for (let i = 0; i + 3 < buffer.length; i += 1) {
    if (buffer[i] === 0x63 && buffer[i + 1] === 0xa2) {
      const first = buffer[i + 2];
      if (first === 0) continue;
      let vintLen = 1;
      while (vintLen <= 4 && (first & (0x80 >> (vintLen - 1))) === 0) vintLen += 1;
      if (vintLen > 4 || i + 2 + vintLen > buffer.length) continue;
      let length = first & (0xff >> vintLen);
      for (let b = 1; b < vintLen; b += 1) length = length * 256 + buffer[i + 2 + b];
      const payloadStart = i + 2 + vintLen;
      if (length > 0 && length < 65536 && payloadStart + length <= buffer.length) {
        results.push({ start: payloadStart, length });
      }
    }
  }
  return results;
}

/**
 * Creates a SyntaxNode builder consistent with AV1's SyntaxNode schema so
 * the Inspector, Byte View highlight, and exports work uniformly across codecs.
 */
export function createSyntaxNodeBuilder({
  nextSyntaxNodeId = 0,
  obuId,
  frameId = null,
  payloadStart = 0,
  rbspToRawOffset = null,
  maxNodes = 50_000,
} = {}) {
  const nodes = [];
  let nodeId = nextSyntaxNodeId;

  function mapByteRange(bitStart, bitLength) {
    if (bitLength <= 0) {
      const rbspByte = Math.floor(bitStart / 8);
      const rawStart = rbspToRawOffset
        ? (rbspToRawOffset[rbspByte] ?? rbspToRawOffset[rbspToRawOffset.length - 1] ?? payloadStart)
        : payloadStart + rbspByte;
      return byteRange(rawStart, 0);
    }
    const startByte = Math.floor(bitStart / 8);
    const endByte = Math.floor((bitStart + bitLength - 1) / 8);
    if (rbspToRawOffset && rbspToRawOffset.length > 0) {
      const rawStart = rbspToRawOffset[Math.min(startByte, rbspToRawOffset.length - 1)] ?? payloadStart;
      const rawEnd = rbspToRawOffset[Math.min(endByte, rbspToRawOffset.length - 1)] ?? rawStart;
      return byteRange(rawStart, Math.max(1, rawEnd - rawStart + 1));
    }
    return byteRange(payloadStart + startByte, Math.max(1, endByte - startByte + 1));
  }

  function add(path, value, { bitStart = 0, bitLength = 0, coding = "inferred", description = null } = {}) {
    if (nodes.length >= maxNodes) return null;
    const sourceByteRange = mapByteRange(bitStart, bitLength);
    const bitOffset = bitStart % 8;
    const node = {
      nodeId,
      obuId,
      frameId,
      path,
      value,
      coding,
      bitRange: {
        startBit: sourceByteRange.start * 8 + bitOffset,
        lengthBits: bitLength > 0 && rbspToRawOffset
          ? Math.max(bitLength, sourceByteRange.length * 8 - bitOffset)
          : bitLength,
      },
      byteRange: sourceByteRange,
      ...(description ? { description } : {}),
    };
    nodeId += 1;
    nodes.push(node);
    return node;
  }

  return {
    nodes,
    add,
    get nextSyntaxNodeId() {
      return nodeId;
    },
  };
}
