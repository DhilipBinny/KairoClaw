/**
 * Image references stored with chat messages.
 *
 * A message's metadata records which images it carried (uploaded by the user
 * or generated for the reply) and which scope folder holds them. When history
 * is loaded, the agent is reminded of those images and their saved paths, so
 * a later turn can refer back to them or pass them to image tools. Only images
 * in the conversation's own scope are ever mentioned, and every file is
 * checked before it is trusted.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Message } from '@agw/types';
import { isGroupScopeKey, isSafeScopeKey } from '@agw/memory-engine';
import {
  CHAT_IMAGE_EXTENSIONS,
  DEFAULT_CHAT_IMAGE_MIME,
  HISTORY_MEDIA_NOTES_MAX,
  MEDIA_DIR_NAME,
  SCOPE_DIR_NAME,
} from '../constants.js';
import { sniffBase64Mime } from '../media/store.js';

export type MediaOrigin = 'upload' | 'generated';

export interface MediaRef {
  origin: MediaOrigin;
  /** Scope key whose media folder holds the file. */
  scope: string;
  fileName: string;
  mimeType: string;
}

/** Where the media for a conversation lives, and whose history it is. */
export interface MediaScope {
  workspace: string;
  scopeKey: string | null | undefined;
}

export interface HistoryRow {
  role: string;
  metadata: string | null;
}

const MEDIA_ORIGINS: readonly MediaOrigin[] = ['upload', 'generated'];
const MEDIA_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Workspace-relative media folder of a scope. Throws for a key that could leave scopes/. */
export function scopeMediaRelDir(scopeKey: string): string {
  if (typeof scopeKey !== 'string' || !isSafeScopeKey(scopeKey)) throw new Error('Unsafe scope key');
  return path.join(SCOPE_DIR_NAME, scopeKey, MEDIA_DIR_NAME);
}

/**
 * Create a media folder one level at a time and return its real path. Every
 * level must be a real folder, not a symlink, and is checked before anything
 * is created inside it, so no folder is ever made outside the workspace.
 */
export async function resolveMediaDir(workspace: string, relDir: string): Promise<string> {
  const segments = relDir.split(path.sep);
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) throw new Error('Invalid media folder');
  let current = await fs.promises.realpath(workspace);
  for (const segment of segments) {
    current = path.join(current, segment);
    await ensurePlainDir(current);
  }
  return current;
}

async function ensurePlainDir(dir: string): Promise<void> {
  try {
    await fs.promises.mkdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  const stat = await fs.promises.lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Media folder path is not a plain folder');
}

function isValidRef(ref: unknown): ref is MediaRef {
  if (!ref || typeof ref !== 'object') return false;
  const r = ref as Record<string, unknown>;
  return typeof r.origin === 'string' && typeof r.scope === 'string'
    && typeof r.fileName === 'string' && typeof r.mimeType === 'string'
    && MEDIA_ORIGINS.includes(r.origin as MediaOrigin)
    && isSafeScopeKey(r.scope)
    && MEDIA_FILE_NAME.test(r.fileName)
    && Object.hasOwn(CHAT_IMAGE_EXTENSIONS, r.mimeType);
}

/** The image type from the bytes when recognised, else the declared type, else JPEG. */
function uploadMimeType(data: string, declared: string | undefined): string {
  const sniffed = sniffBase64Mime(data)?.mime;
  if (sniffed && Object.hasOwn(CHAT_IMAGE_EXTENSIONS, sniffed)) return sniffed;
  return declared && Object.hasOwn(CHAT_IMAGE_EXTENSIONS, declared) ? declared : DEFAULT_CHAT_IMAGE_MIME;
}

/**
 * Save a message's attached images into the conversation's scope folder (the
 * group's folder in a group chat). Returns a reference for each saved file;
 * a failed write skips that image.
 */
export async function saveUploadedImages(
  images: ReadonlyArray<{ data: string; mimeType?: string }> | undefined,
  media: MediaScope,
): Promise<MediaRef[]> {
  const scope = media.scopeKey;
  if (!images?.length || !scope || !isSafeScopeKey(scope)) return [];
  let dir: string;
  try {
    dir = await resolveMediaDir(media.workspace, scopeMediaRelDir(scope));
  } catch {
    return [];
  }
  const refs: MediaRef[] = [];
  for (const img of images) {
    const mimeType = uploadMimeType(img.data, img.mimeType);
    const ref: MediaRef = { origin: 'upload', scope, fileName: `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${CHAT_IMAGE_EXTENSIONS[mimeType]}`, mimeType };
    try {
      await fs.promises.writeFile(path.join(dir, ref.fileName), Buffer.from(img.data, 'base64'), { mode: 0o600, flag: 'wx' });
      // Node has no directory-anchored write; re-check that the file landed where expected.
      if (isUsableFile(media.workspace, ref)) refs.push(ref);
    } catch { /* one unsaved image must not fail the message */ }
  }
  return refs;
}

/**
 * Reference for an image a tool saved, only if the file sits directly in the
 * conversation's scope media folder.
 */
export function generatedMediaRef(
  file: { filePath: string; fileName: string; mimeType: string },
  media: MediaScope,
): MediaRef | null {
  const scope = media.scopeKey;
  if (!scope || !isSafeScopeKey(scope)) return null;
  const ref = { origin: 'generated', scope, fileName: file.fileName, mimeType: file.mimeType };
  if (!isValidRef(ref) || !isUsableFile(media.workspace, ref)) return null;
  try {
    return fs.realpathSync(file.filePath) === expectedPath(media.workspace, ref) ? ref : null;
  } catch {
    return null;
  }
}

/** Where a referenced image is saved, as a real path under the workspace. */
export function expectedPath(workspace: string, ref: MediaRef): string {
  return path.join(fs.realpathSync(workspace), scopeMediaRelDir(ref.scope), ref.fileName);
}

/** True when the referenced file is a regular file at exactly its expected real path. */
export function isUsableFile(workspace: string, ref: MediaRef): boolean {
  try {
    const expected = expectedPath(workspace, ref);
    return fs.realpathSync(expected) === expected && fs.lstatSync(expected).isFile();
  } catch {
    return false;
  }
}

/**
 * Image references in a message's metadata. Older messages list only file
 * names under `images`; those are read as uploads in `legacyScope`, which the
 * caller sets only where the old folder is the conversation's own.
 */
export function parseMediaRefs(metadata: string | null | undefined, legacyScope?: string): MediaRef[] {
  if (!metadata) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(metadata); } catch { return []; }
  if (!parsed || typeof parsed !== 'object') return [];
  const meta = parsed as { mediaRefs?: unknown; images?: unknown };
  if (Array.isArray(meta.mediaRefs)) {
    return meta.mediaRefs.filter(isValidRef)
      .map(r => ({ origin: r.origin, scope: r.scope, fileName: r.fileName, mimeType: r.mimeType }));
  }
  if (!legacyScope || !Array.isArray(meta.images)) return [];
  return meta.images.filter((n): n is string => typeof n === 'string')
    .map(fileName => ({ origin: 'upload' as const, scope: legacyScope, fileName, mimeType: mimeForFileName(fileName) }))
    .filter(isValidRef);
}

function mimeForFileName(fileName: string): string {
  const ext = path.extname(fileName).slice(1).toLowerCase();
  const match = Object.entries(CHAT_IMAGE_EXTENSIONS).find(([, e]) => e === ext);
  return match ? match[0] : DEFAULT_CHAT_IMAGE_MIME;
}

/** The model-only note listing where a message's images are saved. */
export function mediaNote(refs: readonly MediaRef[]): string {
  if (refs.length === 0) return '';
  const paths = refs.map(r => path.join(scopeMediaRelDir(r.scope), r.fileName)).join(', ');
  return refs[0]!.origin === 'generated'
    ? `\n\n[Images sent with this reply, saved at: ${paths}]`
    : `\n\n[Attached images saved at: ${paths}]`;
}

/**
 * Append a saved-path note to history messages that carried images, newest
 * first, up to HISTORY_MEDIA_NOTES_MAX images. `messages` must map one-to-one
 * to `rows`. Only images in the conversation's scope that still exist are
 * listed. The notes are never persisted.
 */
export function addHistoryMediaNotes(rows: readonly HistoryRow[], messages: Message[], media: MediaScope): void {
  const scope = media.scopeKey;
  if (!scope || !isSafeScopeKey(scope) || rows.length !== messages.length) return;
  // Before refs were recorded, uploads went to the sender's own folder, which is
  // the conversation's folder only outside group chats.
  const legacyScope = isGroupScopeKey(scope) ? undefined : scope;
  let remaining = HISTORY_MEDIA_NOTES_MAX;
  for (let i = rows.length - 1; i >= 0 && remaining > 0; i--) {
    const row = rows[i]!;
    const origin: MediaOrigin | null = row.role === 'user' ? 'upload' : row.role === 'assistant' ? 'generated' : null;
    const msg = messages[i]!;
    if (!origin || typeof msg.content !== 'string') continue;
    const refs: MediaRef[] = [];
    for (const r of parseMediaRefs(row.metadata, origin === 'upload' ? legacyScope : undefined)) {
      if (refs.length >= remaining) break;
      if (r.origin === origin && r.scope === scope && isUsableFile(media.workspace, r)) refs.push(r);
    }
    if (refs.length === 0) continue;
    msg.content += mediaNote(refs);
    remaining -= refs.length;
  }
}
