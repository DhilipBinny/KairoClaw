/**
 * Shows the model the previous turn's images again on the next message.
 *
 * History is stored as text, so after the turn an image arrived in (or was
 * generated in) the model only sees a note saying where it is saved. A
 * follow-up like "what does the sign say?" or "make the sky darker" needs the
 * pixels, so the images from the immediately preceding turn are attached
 * again, within a count, byte and dimension budget. Only images that are
 * still in the conversation's own folder and really are supported images are
 * used. Nothing here is stored.
 */
import fs from 'node:fs';
import type { InboundMessage } from '@agw/types';
import { isSafeScopeKey } from '@agw/memory-engine';
import { CHAT_IMAGE_EXTENSIONS, REPLAY_IMAGE_MAX_BYTES, REPLAY_IMAGE_MAX_DIMENSION, REPLAY_IMAGES_MAX } from '../constants.js';
import { sniffBase64Mime } from '../media/store.js';
import { imageDimensions } from '../media/image-dimensions.js';
import { expectedPath, isUsableFile, parseMediaRefs, type HistoryRow, type MediaRef, type MediaScope } from './media-refs.js';

export type ReplayImage = { data: string; mimeType: string };

/** Note added to the model's copy of the message when images are attached again. */
export const REPLAY_NOTE = '\n\n[The images from the previous turn are attached again so you can see them.]';

/** Text with the replay note removed, for when the images themselves had to be dropped. */
export function withoutReplayNote(text: string): string {
  // The note is always appended last, so only a trailing copy is removed.
  return text.endsWith(REPLAY_NOTE) ? text.slice(0, -REPLAY_NOTE.length) : text;
}

type Kind = 'turn' | 'boundary' | 'skip';

function parseMeta(metadata: string | null): Record<string, unknown> {
  if (!metadata) return {};
  try {
    const parsed: unknown = JSON.parse(metadata);
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/**
 * How a history row relates to turn boundaries. A real user message starts a
 * turn; a compaction summary ends what came before it; the file-restoration
 * note compaction adds is not a turn at all.
 */
function rowKind(row: HistoryRow): Kind {
  if (row.role !== 'user') return 'skip';
  const meta = parseMeta(row.metadata);
  if (meta.type === 'file-restoration') return 'skip';
  if (meta.compacted === true) return 'boundary';
  return 'turn';
}

/**
 * References to the images of the turn before this one: those the user sent
 * with their last message and those generated in reply to it. When compaction
 * summarised that user message away, the turn is what follows the summary.
 * The newest REPLAY_IMAGES_MAX usable images are returned, oldest first.
 */
export function previousTurnRefs(rows: readonly HistoryRow[], media: MediaScope): MediaRef[] {
  const scope = media.scopeKey;
  if (!scope || !isSafeScopeKey(scope)) return [];
  let start = rows.length - 1;
  while (start >= 0 && rowKind(rows[start]!) === 'skip') start--;
  if (start >= 0 && rowKind(rows[start]!) === 'boundary') start++;
  if (start < 0) start = 0;
  const picked: MediaRef[] = [];
  // Newest first, so only as many files are checked as are needed.
  for (let i = rows.length - 1; i >= start && picked.length < REPLAY_IMAGES_MAX; i--) {
    const row = rows[i]!;
    const origin = row.role === 'user' && rowKind(row) === 'turn' ? 'upload' : row.role === 'assistant' ? 'generated' : null;
    if (!origin) continue;
    const refs = parseMediaRefs(row.metadata).filter(r => r.origin === origin && r.scope === scope);
    for (let j = refs.length - 1; j >= 0 && picked.length < REPLAY_IMAGES_MAX; j--) {
      if (isUsableFile(media.workspace, refs[j]!)) picked.push(refs[j]!);
    }
  }
  return picked.reverse();
}

/** Where the kernel says an open file is (Linux), or null where that is not available. */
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
 * expected real path, so a folder swapped for a symlink is refused.
 */
async function readOwnFile(filePath: string, maxBytes: number): Promise<Buffer | null> {
  const handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > maxBytes) return null;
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

/** Load one referenced image if it is within budget and really is a supported image. */
export async function loadReplayImage(workspace: string, ref: MediaRef): Promise<ReplayImage | null> {
  try {
    const buf = await readOwnFile(expectedPath(workspace, ref), REPLAY_IMAGE_MAX_BYTES);
    if (!buf) return null;
    const dims = imageDimensions(buf);
    if (!dims || dims.width > REPLAY_IMAGE_MAX_DIMENSION || dims.height > REPLAY_IMAGE_MAX_DIMENSION) return null;
    const data = buf.toString('base64');
    const mime = sniffBase64Mime(data)?.mime;
    return mime && Object.hasOwn(CHAT_IMAGE_EXTENSIONS, mime) ? { data, mimeType: mime } : null;
  } catch {
    return null;
  }
}

/**
 * Images to attach again for this message, or none. Skipped when the model
 * cannot see images, or when the message already brings images of its own or
 * from a quoted reply, since those are what the user is pointing at.
 */
export async function imagesToReplay(
  inbound: InboundMessage,
  rows: readonly HistoryRow[],
  media: MediaScope,
  supportsVision: boolean,
): Promise<ReplayImage[]> {
  if (!supportsVision || inbound.images?.length || inbound.replyContext?.images?.length) return [];
  const loaded = await Promise.all(previousTurnRefs(rows, media).map(ref => loadReplayImage(media.workspace, ref)));
  return loaded.filter((img): img is ReplayImage => img !== null);
}
