/**
 * Where inbound channel files (documents, voice notes, fallback images) are
 * saved: the media folder of the conversation's own scope. There is no shared
 * fallback; a file with no safe scope is not saved at all.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureScopeDir, isSafeScopeKey } from '@agw/memory-engine';
import { resolveMediaDir, scopeMediaRelDir } from '../agent/media-refs.js';
import {
  INBOUND_MEDIA_EXTENSION,
  INBOUND_MEDIA_FALLBACK_EXTENSION,
  INBOUND_MEDIA_FILE_MODE,
} from '../constants.js';

/** An inbound file that was saved, and the scope it was saved in. */
export interface SavedAttachment {
  path: string;
  scopeKey: string;
}

/** Who sent an inbound file; recorded in USER.md when a private scope is first created. */
export interface InboundSender {
  name?: string;
  channel: string;
  userId?: string;
}

/**
 * Real path of a scope's media folder, or null for a missing or unsafe scope
 * key, or a folder that is a symlink or not a folder. The scope is set up
 * first exactly as the runner does, so a sender whose first message is a file
 * still gets a profile (group scopes never get one).
 */
export async function getScopedMediaDir(
  workspace: string,
  scopeKey: string | null | undefined,
  sender?: InboundSender,
): Promise<string | null> {
  if (!scopeKey || !isSafeScopeKey(scopeKey)) return null;
  try {
    ensureScopeDir(workspace, scopeKey, sender);
    return await resolveMediaDir(workspace, scopeMediaRelDir(scopeKey));
  } catch {
    return null;
  }
}

/** The lower-case extension of the first file name or path whose extension is safe, else the fallback. */
export function safeInboundExtension(...candidates: Array<string | undefined>): string {
  for (const candidate of candidates) {
    const ext = path.extname(candidate ?? '').toLowerCase();
    if (INBOUND_MEDIA_EXTENSION.test(ext)) return ext;
  }
  return INBOUND_MEDIA_FALLBACK_EXTENSION;
}

/**
 * Save an inbound file in the scope's media folder under a server-generated
 * name, never the sender's file name; `extension` is used only when it is
 * safe (see safeInboundExtension). Returns the saved path, or null when the
 * scope is unusable or the write fails.
 */
export async function saveInboundMedia(
  workspace: string,
  scopeKey: string | null | undefined,
  data: Uint8Array,
  extension: string,
  sender?: InboundSender,
): Promise<string | null> {
  const dir = await getScopedMediaDir(workspace, scopeKey, sender);
  if (!dir) return null;
  const ext = INBOUND_MEDIA_EXTENSION.test(extension) ? extension : INBOUND_MEDIA_FALLBACK_EXTENSION;
  const finalPath = path.join(dir, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`);
  try {
    await fs.promises.writeFile(finalPath, data, { mode: INBOUND_MEDIA_FILE_MODE, flag: 'wx' });
    return finalPath;
  } catch {
    return null;
  }
}
