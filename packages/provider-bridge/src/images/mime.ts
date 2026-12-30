import type { ImageMimeType } from './types.js';

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_MAGIC = [0xff, 0xd8, 0xff];
const RIFF = 'RIFF';
const WEBP = 'WEBP';
const WEBP_HEADER_BYTES = 12;

function startsWith(buf: Buffer, magic: readonly number[]): boolean {
  return buf.length >= magic.length && magic.every((byte, i) => buf[i] === byte);
}

/** Image type from the file's leading bytes, or null when it is not PNG, JPEG or WebP. */
export function sniffImageMime(buf: Buffer): ImageMimeType | null {
  if (startsWith(buf, PNG_MAGIC)) return 'image/png';
  if (startsWith(buf, JPEG_MAGIC)) return 'image/jpeg';
  if (
    buf.length >= WEBP_HEADER_BYTES
    && buf.toString('ascii', 0, 4) === RIFF
    && buf.toString('ascii', 8, 12) === WEBP
  ) return 'image/webp';
  return null;
}

export const IMAGE_EXTENSION: Record<ImageMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};
