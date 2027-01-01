/**
 * Reading files the server itself saved (uploads, generated images) without
 * being redirected: no symlink is followed, no FIFO is waited on, and the
 * opened file must be the one at the expected real path.
 */
import fs from 'node:fs';
import { CHAT_IMAGE_EXTENSIONS, REPLAY_IMAGE_MAX_DIMENSION } from '../constants.js';
import { sniffBase64Mime } from './store.js';
import { imageDimensions } from './image-dimensions.js';

export type ChatImage = { data: string; mimeType: string };

async function descriptorPath(fd: number): Promise<string | null> {
  try {
    return await fs.promises.readlink(`/proc/self/fd/${fd}`);
  } catch {
    return null;
  }
}

/**
 * Whether an open file is the one at filePath (an expected real path). On
 * Linux the kernel reports the opened file's own location, which no later
 * change to the folders can alter. Elsewhere the path is resolved again and
 * must still lead to the same file, which is a best-effort check.
 */
async function isOpenedAt(fd: number, opened: fs.Stats, filePath: string): Promise<boolean> {
  const actual = await descriptorPath(fd);
  if (actual !== null) return actual === filePath;
  if (await fs.promises.realpath(filePath) !== filePath) return false;
  const onDisk = await fs.promises.stat(filePath);
  return onDisk.ino === opened.ino && onDisk.dev === opened.dev;
}

/**
 * Read a regular file of at most maxBytes, or null. The open does not follow a
 * symlink or wait on a FIFO, and the opened file must be the one at the
 * expected real path, so a folder swapped for a symlink is refused. Files with
 * more than one hard link are refused too: the server writes these files once,
 * so an extra link means the same contents also live somewhere else.
 */
export async function readOwnFile(filePath: string, maxBytes: number): Promise<Buffer | null> {
  const handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.size > maxBytes) return null;
    if (!await isOpenedAt(handle.fd, opened, filePath)) return null;
    // Read one byte past the size seen, so a file that grew is refused rather than read in full.
    const buf = Buffer.alloc(opened.size + 1);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > opened.size) return null;
    }
    return buf.subarray(0, total);
  } finally {
    await handle.close();
  }
}

/**
 * The bytes as an image a vision model accepts (JPEG, PNG, GIF or WebP by
 * content, within the pixel limit), or null.
 */
export function toChatImage(buf: Buffer): ChatImage | null {
  const dims = imageDimensions(buf);
  if (!dims || dims.width > REPLAY_IMAGE_MAX_DIMENSION || dims.height > REPLAY_IMAGE_MAX_DIMENSION) return null;
  const data = buf.toString('base64');
  const mime = sniffBase64Mime(data)?.mime;
  return mime && Object.hasOwn(CHAT_IMAGE_EXTENSIONS, mime) ? { data, mimeType: mime } : null;
}
