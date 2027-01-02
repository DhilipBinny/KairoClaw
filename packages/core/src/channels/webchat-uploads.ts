/**
 * Turning a web chat message's images and attached uploads into model input.
 *
 * The browser sends workspace-relative paths returned by the upload route.
 * Only files the signed-in user uploaded themselves are accepted: a direct
 * child of `scopes/<userId>/media/`. Images go to the model as images; other
 * files become a text preview built from the same verified bytes. Inline and
 * uploaded images share one per-message count and byte budget.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isSafeScopeKey } from '@agw/memory-engine';
import {
  REPLAY_IMAGE_MAX_BYTES, WEBCHAT_ATTACHMENTS_MAX, WEBCHAT_ATTACHMENT_MAX_BYTES,
  WEBCHAT_IMAGES_MAX, WEBCHAT_IMAGE_BYTES_TOTAL_MAX,
} from '../constants.js';
import { readOwnFile, toChatImage, type ChatImage } from '../media/own-file.js';
import { generateFilePreview } from '../media/file-preview.js';
import { imageDimensions } from '../media/image-dimensions.js';

const SCOPES_DIR = 'scopes';
const MEDIA_DIR = 'media';
const SAFE_FILE_NAME = /^[A-Za-z0-9._-]+$/;
const DISPLAY_NAME_MAX = 120;

export type WebchatImage = ChatImage & { filename?: string };

/** Why one attached file could not be used. */
export type WebchatFileRejection = 'unavailable' | 'too_many' | 'sign_in_required' | 'image_limit';

export interface WebchatMedia {
  images: WebchatImage[];
  /** Text placed before the message: file previews and notices. */
  notes: string[];
  /**
   * Attached files that could not be used, by position in the message's file
   * list. Files past the per-message limit are one `too_many` entry at the
   * first extra position, so a flood of entries gives a bounded reply.
   * Dropped inline images are one entry at index -1.
   */
  rejected: Array<{ index: number; name: string; reason: WebchatFileRejection }>;
}

interface Budget { count: number; bytes: number }

const asRecord = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' ? v as Record<string, unknown> : {});
const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Decoded size of base64 text, padding excluded. */
function base64Bytes(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.floor(data.length * 3 / 4) - padding;
}

function displayName(name: unknown): string {
  const text = typeof name === 'string' && name.trim() ? name.trim() : 'file';
  return text.replace(/["\r\n]/g, '').slice(0, DISPLAY_NAME_MAX);
}

function take(budget: Budget, size: number): boolean {
  if (budget.count >= WEBCHAT_IMAGES_MAX || budget.bytes + size > WEBCHAT_IMAGE_BYTES_TOTAL_MAX) return false;
  budget.count += 1;
  budget.bytes += size;
  return true;
}

/**
 * The real path of `relPath` if it is a file the user uploaded
 * (`scopes/<userId>/media/<name>`, nothing nested), else null.
 */
export function resolveOwnUpload(workspace: string, userId: string, relPath: unknown): string | null {
  if (typeof relPath !== 'string' || relPath.includes('\0') || !isSafeScopeKey(userId)) return null;
  const parts = relPath.split('/');
  if (parts.length !== 4) return null;
  const [scopes, owner, media, name] = parts as [string, string, string, string];
  if (scopes !== SCOPES_DIR || owner !== userId || media !== MEDIA_DIR) return null;
  if (!SAFE_FILE_NAME.test(name) || name === '.' || name === '..') return null;
  try {
    return path.join(fs.realpathSync(workspace), SCOPES_DIR, userId, MEDIA_DIR, name);
  } catch {
    return null;
  }
}

/** Preview from a private copy of verified bytes, so the preview never reopens the upload path. */
async function previewFromBytes(buf: Buffer, name: string, relPath: string): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agw-preview-'));
  try {
    const snapshot = path.join(dir, path.basename(relPath));
    await fs.promises.writeFile(snapshot, new Uint8Array(buf), { flag: 'wx' });
    return await generateFilePreview(snapshot, name, relPath);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

async function loadUpload(
  workspace: string, userId: string, entry: unknown, index: number, budget: Budget, out: WebchatMedia,
): Promise<void> {
  const file = asRecord(entry);
  const name = displayName(file.name);
  const unavailable = `[Document "${name}" — not available]`;
  const realPath = resolveOwnUpload(workspace, userId, file.path);
  const buf = realPath ? await readOwnFile(realPath, WEBCHAT_ATTACHMENT_MAX_BYTES).catch(() => null) : null;
  if (!buf) {
    out.notes.push(unavailable);
    out.rejected.push({ index, name, reason: 'unavailable' });
    return;
  }
  const image = buf.length <= REPLAY_IMAGE_MAX_BYTES ? toChatImage(buf) : null;
  if (image && take(budget, buf.length)) {
    out.images.push({ ...image, filename: name });
    return;
  }
  // A real image the model would not see as one (too large, or past the
  // per-message image count or bytes). Named sends are refused; older callers
  // get a preview as before.
  const overLimitImage = image !== null || imageDimensions(buf) !== null;
  if (overLimitImage) out.rejected.push({ index, name, reason: 'image_limit' });
  try {
    out.notes.push(await previewFromBytes(buf, name, file.path as string));
  } catch {
    out.notes.push(unavailable);
    if (!overLimitImage) out.rejected.push({ index, name, reason: 'unavailable' });
  }
}

/** Inline base64 images from the client, within the shared budget; malformed entries are skipped. */
function inlineImages(raw: unknown, budget: Budget, out: WebchatMedia): void {
  let dropped = 0;
  let malformed = 0;
  for (const entry of asList(raw)) {
    const img = asRecord(entry);
    if (typeof img.data !== 'string' || typeof img.mimeType !== 'string') {
      malformed += 1;
      continue;
    }
    if (!take(budget, base64Bytes(img.data))) {
      dropped += 1;
      continue;
    }
    out.images.push({ data: img.data, mimeType: img.mimeType, ...(typeof img.filename === 'string' ? { filename: img.filename } : {}) });
  }
  if (dropped > 0) {
    out.notes.push(`[${dropped} image(s) not included — at most ${WEBCHAT_IMAGES_MAX} images per message]`);
    // Inline images are not in the file list: index -1 marks them.
    out.rejected.push({ index: -1, name: `${dropped} inline image(s)`, reason: 'image_limit' });
  }
  // Skipped silently for older callers; a named send is refused instead.
  if (malformed > 0) out.rejected.push({ index: -1, name: `${malformed} inline image(s)`, reason: 'unavailable' });
}

/**
 * Images and attachment previews for one web chat message. Without a signed-in
 * user (gateway-token connections) uploaded files are refused, since no account
 * owns them; inline images still work.
 */
export async function prepareWebchatMedia(
  workspace: string,
  userId: string | null,
  rawImages: unknown,
  rawFiles: unknown,
): Promise<WebchatMedia> {
  const out: WebchatMedia = { images: [], notes: [], rejected: [] };
  const budget: Budget = { count: 0, bytes: 0 };
  inlineImages(rawImages, budget, out);

  const files = asList(rawFiles);
  if (files.length === 0) return out;
  if (!userId) {
    out.notes.push(`[${files.length} attachment(s) not included — attachments need a signed-in account]`);
    files.slice(0, WEBCHAT_ATTACHMENTS_MAX).forEach((f, index) => {
      out.rejected.push({ index, name: displayName(asRecord(f).name), reason: 'sign_in_required' });
    });
    return out;
  }
  for (const [index, entry] of files.slice(0, WEBCHAT_ATTACHMENTS_MAX).entries()) {
    await loadUpload(workspace, userId, entry, index, budget, out);
  }
  const extra = files.length - WEBCHAT_ATTACHMENTS_MAX;
  if (extra > 0) {
    out.notes.push(`[${extra} more attachment(s) not included — at most ${WEBCHAT_ATTACHMENTS_MAX} per message]`);
    out.rejected.push({ index: WEBCHAT_ATTACHMENTS_MAX, name: `${extra} more`, reason: 'too_many' });
  }
  return out;
}
