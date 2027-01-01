/**
 * Width and height of a PNG, JPEG, GIF or WebP image, read from its header.
 * Returns null for anything else or a header too short to read, so callers
 * can refuse images whose size they cannot confirm.
 */
export interface ImageDimensions {
  width: number;
  height: number;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** JPEG start-of-frame markers, which carry the image size (not DHT, JPG or DAC). */
const JPEG_SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

/** PNG IHDR data is always 13 bytes; a full header with CRC ends at byte 33. */
const PNG_IHDR_LENGTH = 13;
const PNG_HEADER_END = 33;
/** GIF header plus logical screen descriptor. */
const GIF_HEADER_END = 13;
/** Start code at the beginning of every VP8 key frame. */
const VP8_FRAME_START = Buffer.from([0x9d, 0x01, 0x2a]);

function pngDimensions(buf: Buffer): ImageDimensions | null {
  if (buf.length < PNG_HEADER_END || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (buf.readUInt32BE(8) !== PNG_IHDR_LENGTH || buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function gifDimensions(buf: Buffer): ImageDimensions | null {
  if (buf.length < GIF_HEADER_END || !/^GIF8[79]a$/.test(buf.toString('ascii', 0, 6))) return null;
  return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
}

function webpDimensions(buf: Buffer): ImageDimensions | null {
  if (buf.length < 30 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null;
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X') return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
  if (chunk === 'VP8 ') {
    if (!buf.subarray(23, 26).equals(VP8_FRAME_START)) return null;
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L' && buf[20] === 0x2f) {
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return null;
}

function jpegDimensions(buf: Buffer): ImageDimensions | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  // Each segment is 0xFF, a marker byte and a big-endian length that includes itself.
  while (offset + 9 <= buf.length) {
    if (buf[offset] !== 0xff) return null;
    const marker = buf[offset + 1]!;
    if (marker === 0xff) { offset++; continue; }
    const length = buf.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > buf.length) return null;
    if (JPEG_SOF_MARKERS.has(marker)) {
      // A frame header holds precision, height, width and component count: at least 8 bytes.
      if (length < 8) return null;
      return { width: buf.readUInt16BE(offset + 7), height: buf.readUInt16BE(offset + 5) };
    }
    offset += 2 + length;
  }
  return null;
}

export function imageDimensions(buf: Buffer): ImageDimensions | null {
  const dims = pngDimensions(buf) ?? jpegDimensions(buf) ?? gifDimensions(buf) ?? webpDimensions(buf);
  // An image with no width or height is malformed.
  return dims && dims.width > 0 && dims.height > 0 ? dims : null;
}
