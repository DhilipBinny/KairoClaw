/**
 * Which files a reply may carry to a messaging channel, read safely.
 *
 * One decision serves the agent loop (when a tool attaches a file), send_file
 * (before it reports success) and channel delivery (before reading bytes). A
 * file qualifies when it lies inside the folder of the conversation scope the
 * turn ran in (`scopes/<scopeKey>/`, sub-folders included; attachment.scopeKey
 * is set by the agent loop) or is a server-issued `<uuid>.<ext>` file directly
 * in the media store under the state directory. The workspace and the state
 * directory are separate trusted roots. The supplied path's own components are
 * walked from the real root without following any link; the file must be a
 * regular, single-link file within the size limit, and its canonical path must
 * equal the walked path. Shared files and other scopes are never sent.
 * Delivery then reads the bytes through a verified handle (readOwnFile), so
 * the path is not trusted again after the check.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { MediaAttachment } from '@agw/types';
import { isSafeScopeKey } from '@agw/memory-engine';
import { MEDIA_DIR_NAME, MEDIA_STORE_FILE_NAME, REPLY_ATTACHMENT_MAX_BYTES, SCOPE_DIR_NAME } from '../constants.js';
import { readOwnFile } from './own-file.js';

export interface AttachmentRoots {
  workspace: string;
  /** State directory holding the media store; empty when unknown. */
  stateDir: string;
}

/** The path's components below root (as configured or as its real path), or null when outside. */
async function componentsUnder(filePath: string, root: string): Promise<{ realRoot: string; parts: string[] } | null> {
  const realRoot = await fs.promises.realpath(root);
  const target = path.resolve(filePath);
  for (const form of new Set([path.resolve(root), realRoot])) {
    const rel = path.relative(form, target);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return { realRoot, parts: rel.split(path.sep) };
  }
  return null;
}

/**
 * Walk the components from the real root without following links. Every
 * folder must be a real folder and the leaf a single-link regular file within
 * the limit. Returns the walked path when it is also the canonical path.
 */
async function walkPlain(realRoot: string, parts: string[]): Promise<string | null> {
  let current = realRoot;
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    const st = await fs.promises.lstat(current).catch(() => null);
    if (!st) return null;
    const ok = i === parts.length - 1
      ? st.isFile() && st.nlink === 1 && st.size <= REPLY_ATTACHMENT_MAX_BYTES
      : st.isDirectory();
    if (!ok) return null;
  }
  return await fs.promises.realpath(current) === current ? current : null;
}

async function inScope(filePath: string, scopeKey: unknown, workspace: string): Promise<string | null> {
  if (typeof scopeKey !== 'string' || !isSafeScopeKey(scopeKey)) return null;
  const under = await componentsUnder(filePath, workspace);
  if (!under || under.parts.length < 3 || under.parts[0] !== SCOPE_DIR_NAME || under.parts[1] !== scopeKey) return null;
  return walkPlain(under.realRoot, under.parts);
}

async function inMediaStore(filePath: string, stateDir: string): Promise<string | null> {
  if (!stateDir) return null;
  const under = await componentsUnder(filePath, stateDir);
  if (!under || under.parts.length !== 2 || under.parts[0] !== MEDIA_DIR_NAME || !MEDIA_STORE_FILE_NAME.test(under.parts[1]!)) return null;
  return walkPlain(under.realRoot, under.parts);
}

/** The verified real path of a deliverable attachment, or null (never throws). */
export async function authorizeAttachment(a: Pick<MediaAttachment, 'filePath' | 'scopeKey'>, roots: AttachmentRoots): Promise<string | null> {
  if (typeof a.filePath !== 'string' || !a.filePath) return null;
  try {
    return await inScope(a.filePath, a.scopeKey, roots.workspace) ?? await inMediaStore(a.filePath, roots.stateDir);
  } catch {
    return null;
  }
}

/** The attachment's bytes when it may be delivered, else null (never throws). */
export async function readReplyAttachment(a: MediaAttachment, roots: AttachmentRoots): Promise<Buffer | null> {
  try {
    const expected = await authorizeAttachment(a, roots);
    return expected ? await readOwnFile(expected, REPLY_ATTACHMENT_MAX_BYTES) : null;
  } catch {
    return null;
  }
}
