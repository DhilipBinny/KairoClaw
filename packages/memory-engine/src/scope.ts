/**
 * Scope — per-user memory isolation.
 *
 * Each user gets their own directory under workspace/scopes/{channel:userId}/
 * with isolated memory (PROFILE.md, sessions/) and optional
 * overrides (USER.md).
 *
 * Resolution order:
 *   1. scopes/{scopeKey}/{file} — if exists, use it
 *   2. workspace/{file} — global fallback
 *
 * Global-only files (RULES.md, IDENTITY.md, SOUL.md) always resolve to
 * the workspace root, never scoped.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseAdapter } from '@agw/types';
import { plainDirExistsSync, resolvePlainDirSync } from './plain-dirs.js';
import { DAILY_SESSION_FILE, SCOPE_DOCUMENTS_DIR, SCOPE_SESSIONS_DIR, SCOPE_MEDIA_DIR, SCOPE_SUBDIRS } from './constants.js';

// ── Inlined constants (previously from core/constants.ts) ─────
const SCOPE_DIR_NAME = 'scopes';
const NOT_MERGEABLE = 'Scope entry is a link, a hard-linked file, or not a plain file or folder';

/**
 * A scope key is used as a single path segment under scopes/. It must not be
 * able to escape that directory. deriveScopeKey already enforces this when a key
 * is created, but values that reach the filesystem from elsewhere (e.g. DB rows
 * during migration) are validated here too — a stored "../" must never let an
 * fs operation touch a path outside the scopes directory.
 */
export function isSafeScopeKey(key: string): boolean {
  // Reject empty, null bytes, separators, ".." traversal, and the bare "."
  // (which would collapse scopes/<key>/ back to the scopes/ root).
  return !!key && key !== '.' && !key.includes('\0') && !/[/\\]|\.\./.test(key);
}
const GLOBAL_ONLY_FILES = ['RULES.md', 'IDENTITY.md', 'SOUL.md'];
const GROUP_CAPABLE_CHANNELS = ['telegram', 'whatsapp', 'web'];
const SHARED_DIR = 'shared';
const GROUP_SCOPE_PREFIX = 'group_';

/**
 * Derive the scope key for per-user isolation.
 *
 * Priority:
 *   1. resolvedUserId (user UUID from DB) — one scope per user, all channels share it
 *   2. channel:senderId fallback — for unlinked senders before they get a user account
 *
 * Returns null for channels that should use global scope.
 */
export function deriveScopeKey(
  channel: string,
  userId?: string | number,
  resolvedUserId?: string,
): string | null {
  if (!userId && !resolvedUserId) return null;

  // Prefer resolved user UUID — one scope across all channels
  if (resolvedUserId) {
    const uid = resolvedUserId.trim();
    if (uid && uid !== 'system' && uid !== 'anonymous' && !/[/\\]|\.\./.test(uid)) {
      return uid;
    }
  }

  // Fallback to channel:senderId for unlinked senders
  const id = String(userId).trim();
  if (!id || id === 'system' || id === 'anonymous') return null;
  if (/[/\\]|\.\./.test(id) || /[/\\]|\.\./.test(channel)) return null;

  return `${channel}:${id}`;
}

/**
 * Derive scope key for a group chat.
 * Groups get their own memory scope: group:{channel}:{chatId}
 * Returns null for non-group or non-scoped channels.
 */
export function deriveGroupScopeKey(
  channel: string,
  chatId: string,
): string | null {
  if (!GROUP_CAPABLE_CHANNELS.includes(channel)) return null;
  // Sanitize chatId — remove the channel: prefix if present, block traversal
  const raw = chatId.replace(/^(telegram|whatsapp):/, '');
  if (!raw || /[/\\]|\.\./.test(raw)) return null;
  return `${GROUP_SCOPE_PREFIX}${channel}_${raw.replace(/[^a-zA-Z0-9@._-]/g, '_')}`;
}

/** True for a scope key made by deriveGroupScopeKey (a shared group chat, not one person). */
export function isGroupScopeKey(key: string): boolean {
  return key.startsWith(GROUP_SCOPE_PREFIX);
}

/**
 * Resolve a workspace file with scope cascading.
 *
 * - Global-only files: always workspace/{file}
 * - Cascading files: scopes/{key}/{file} if exists, else workspace/{file}
 */
export function resolveScopedFile(
  workspace: string,
  filename: string,
  scopeKey: string | null,
): string {
  // Global-only files never cascade
  if (GLOBAL_ONLY_FILES.includes(filename)) {
    return path.join(workspace, filename);
  }

  // No scope (or an unsafe key that must never hit the filesystem) — use global
  if (!scopeKey || !isSafeScopeKey(scopeKey)) {
    return path.join(workspace, filename);
  }

  // Check for scoped override
  const scopedPath = path.join(workspace, SCOPE_DIR_NAME, scopeKey, filename);
  if (fs.existsSync(scopedPath)) {
    return scopedPath;
  }

  // Fallback to global
  return path.join(workspace, filename);
}

/**
 * Get the memory directory for a scope.
 * Memory is always isolated — no fallback to global when scoped.
 */
/** Every scope that has a directory in the workspace (unsafe names are skipped). */
export function listScopeKeys(workspace: string): string[] {
  const scopesDir = path.join(workspace, SCOPE_DIR_NAME);
  if (!fs.existsSync(scopesDir)) return [];
  return fs.readdirSync(scopesDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && isSafeScopeKey(entry.name))
    .map(entry => entry.name);
}

export function getScopedMemoryDir(
  workspace: string,
  scopeKey: string | null,
): string {
  if (!scopeKey) {
    return path.join(workspace, 'memory');
  }
  // Never silently fall back to global memory for a malformed key — that would
  // leak one scope's memory into another. A safe key is guaranteed by callers.
  if (!isSafeScopeKey(scopeKey)) {
    throw new Error('Unsafe scope key');
  }
  return path.join(workspace, SCOPE_DIR_NAME, scopeKey, 'memory');
}

/**
 * Ensure the scope directory structure exists.
 * On first creation, seeds a USER.md with the sender's info so
 * the agent knows who it's talking to from the very first message.
 */
export function ensureScopeDir(
  workspace: string,
  scopeKey: string,
  senderInfo?: { name?: string; channel?: string; userId?: string | number },
): void {
  // Refuse to create a directory tree from an unsafe key (path traversal).
  if (!isSafeScopeKey(scopeKey)) {
    throw new Error('Unsafe scope key');
  }
  const scopeRel = path.join(SCOPE_DIR_NAME, scopeKey);
  // Every level is created or checked without following symlinks, so a folder
  // that is already a link is refused. A swap racing this check is not covered
  // (see plain-dirs.ts).
  const isNew = !plainDirExistsSync(workspace, scopeRel);
  const scopeDir = resolvePlainDirSync(workspace, scopeRel);
  for (const sub of SCOPE_SUBDIRS) resolvePlainDirSync(workspace, path.join(scopeRel, sub));

  // Seed USER.md on first creation (skip for group scopes — groups aren't a person)
  if (isNew && senderInfo && !scopeKey.startsWith('group_')) {
    const userMd = path.join(scopeDir, 'USER.md');
    const channel = senderInfo.channel || (scopeKey.includes(':') ? scopeKey.split(':')[0] : 'web');
    const name = senderInfo.name || 'Unknown';
    const userId = senderInfo.userId || (scopeKey.includes(':') ? scopeKey.split(':')[1] : scopeKey);

    const content = `# User Profile\n\n` +
      `- **Name**: ${name}\n` +
      `- **Channel**: ${channel}\n` +
      `- **ID**: ${userId}\n` +
      `- **First seen**: ${new Date().toISOString().split('T')[0]}\n\n` +
      `_This is a new user. Learn their preferences as you chat._\n`;

    // 'wx': never follow or overwrite something already at this path.
    try {
      fs.writeFileSync(userMd, content, { encoding: 'utf8', flag: 'wx' });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
}

/**
 * Migrate old channel-based scopes (telegram:123, whatsapp:456) to user UUID scopes.
 * Only links to active accounts in this workspace's tenant count; a sender
 * linked to more than one account is skipped. Memory and other scope files are
 * merged into the account's scope (newest wins) and removed from the old scope.
 * Inbound files in the old scope's media/ folder are never moved: they stay
 * with the sender scope they were saved in. Safe to run repeatedly.
 */
export async function migrateScopesToUserUUID(
  workspace: string,
  db: DatabaseAdapter,
  tenantId: string,
): Promise<{ migrated: number; skipped: number }> {
  try {
    if (!plainDirExistsSync(workspace, SCOPE_DIR_NAME)) return { migrated: 0, skipped: 0 };
  } catch {
    // scopes/ itself is a link or not a folder: touch nothing.
    return { migrated: 0, skipped: 0 };
  }

  const links = await db.query<{ channel_type: string; sender_id: string; user_id: string }>(
    `SELECT l.channel_type, l.sender_id, l.user_id FROM sender_links l
     JOIN users u ON u.id = l.user_id AND u.tenant_id = l.tenant_id
     WHERE l.tenant_id = ? AND u.active = 1`,
    [tenantId],
  );
  const owners = new Map<string, Set<string>>();
  for (const link of links) {
    const oldKey = `${link.channel_type}:${link.sender_id}`;
    owners.set(oldKey, (owners.get(oldKey) ?? new Set()).add(link.user_id));
  }

  let migrated = 0;
  let skipped = 0;
  for (const [oldKey, userIds] of owners) {
    const [newKey] = userIds;
    if (userIds.size === 1 && newKey && migrateScopeDir(workspace, oldKey, newKey)) migrated++;
    else skipped++;
  }
  return { migrated, skipped };
}

/**
 * Merge one channel scope into an account scope, leaving its media/ folder in
 * place. The whole source tree and every destination path it maps to are
 * checked first without following links; a link or anything other than a
 * plain folder or regular file refuses the scope before anything changes.
 * Source entries are removed only after all of them were merged. Returns
 * false when the scope was skipped or had nothing to move.
 */
function migrateScopeDir(workspace: string, oldKey: string, newKey: string): boolean {
  // These come straight from DB rows (sender ids are attacker-influenceable).
  if (!isSafeScopeKey(oldKey) || !isSafeScopeKey(newKey) || oldKey === newKey) return false;
  const oldRel = path.join(SCOPE_DIR_NAME, oldKey);
  const newRel = path.join(SCOPE_DIR_NAME, newKey);
  try {
    if (!plainDirExistsSync(workspace, oldRel)) return false;
    plainDirExistsSync(workspace, newRel);
    const root = fs.realpathSync(workspace);
    const oldDir = path.join(root, oldRel);
    const newDir = path.join(root, newRel);
    const names = fs.readdirSync(oldDir).filter((name) => name !== SCOPE_MEDIA_DIR);
    if (names.length === 0) return false;
    for (const name of names) checkMergeable(path.join(oldDir, name), path.join(newDir, name));

    resolvePlainDirSync(workspace, path.join(newRel, SCOPE_SESSIONS_DIR));
    for (const name of names) mergeEntry(path.join(oldDir, name), path.join(newDir, name), name);
    for (const name of names) fs.rmSync(path.join(oldDir, name), { recursive: true, force: true });
    removeIfEmpty(path.join(oldDir, SCOPE_MEDIA_DIR));
    removeIfEmpty(oldDir);
    return true;
  } catch {
    return false;
  }
}

/** The type of whatever sits at `p` (not following a link), or null when nothing does. */
function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * Throw unless `src` is a plain folder or regular file (recursively) and each
 * matching destination is absent or of the same plain kind.
 */
function checkMergeable(src: string, dest: string): void {
  const srcStat = fs.lstatSync(src);
  const destStat = lstatOrNull(dest);
  if (srcStat.isDirectory()) {
    if (destStat && !destStat.isDirectory()) throw new Error(NOT_MERGEABLE);
    for (const name of fs.readdirSync(src)) checkMergeable(path.join(src, name), path.join(dest, name));
    return;
  }
  // A hard-linked file shares its contents with a path elsewhere; treat it like a link.
  if (!isSingleLinkFile(srcStat) || (destStat && !isSingleLinkFile(destStat))) throw new Error(NOT_MERGEABLE);
}

function isSingleLinkFile(stat: fs.Stats): boolean {
  return stat.isFile() && stat.nlink === 1;
}

/** Merge a checked entry: folders level by level, files by mergeFile. */
function mergeEntry(src: string, dest: string, name: string): void {
  if (!fs.lstatSync(src).isDirectory()) {
    mergeFile(src, dest, name);
    return;
  }
  try {
    fs.mkdirSync(dest);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  const destStat = fs.lstatSync(dest);
  if (destStat.isSymbolicLink() || !destStat.isDirectory()) throw new Error(NOT_MERGEABLE);
  for (const child of fs.readdirSync(src)) mergeEntry(path.join(src, child), path.join(dest, child), child);
}

function removeIfEmpty(dir: string): void {
  try {
    if (fs.lstatSync(dir).isDirectory() && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch { /* missing: nothing to remove */ }
}

/** Merge one checked file: daily session notes append unique content, other files keep the newer copy. */
function mergeFile(srcPath: string, destPath: string, name: string): void {
  const destStat = lstatOrNull(destPath);
  if (!destStat) {
    fs.copyFileSync(srcPath, destPath, fs.constants.COPYFILE_EXCL);
    return;
  }
  if (!destStat.isFile()) throw new Error(NOT_MERGEABLE);
  if (DAILY_SESSION_FILE.test(name)) {
    const srcContent = fs.readFileSync(srcPath, 'utf8').trim();
    const destContent = fs.readFileSync(destPath, 'utf8');
    if (srcContent && !destContent.includes(srcContent)) {
      fs.appendFileSync(destPath, '\n\n' + srcContent);
    }
  } else if (fs.lstatSync(srcPath).mtimeMs > destStat.mtimeMs) {
    // Non-session files (PROFILE.md, USER.md): keep newer
    fs.copyFileSync(srcPath, destPath);
  }
}

/**
 * Migrate old workspace/documents/ and workspace/media/ to workspace/shared/.
 * One-time on startup. Safe to run repeatedly (skips if shared/ already exists).
 */
export function migrateToSharedDir(workspace: string): { migrated: boolean } {
  const sharedDir = path.join(workspace, SHARED_DIR);
  const sharedDocs = path.join(sharedDir, SCOPE_DOCUMENTS_DIR);
  const sharedMedia = path.join(sharedDir, 'media');
  const oldDocs = path.join(workspace, SCOPE_DOCUMENTS_DIR);
  const oldMedia = path.join(workspace, 'media');

  // Skip if shared/ already has documents (already migrated)
  if (fs.existsSync(sharedDocs) && fs.readdirSync(sharedDocs).length > 0) {
    return { migrated: false };
  }

  let migrated = false;

  // Move documents/ → shared/documents/
  if (fs.existsSync(oldDocs) && fs.readdirSync(oldDocs).length > 0) {
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.renameSync(oldDocs, sharedDocs);
    migrated = true;
  }

  // Move media/ → shared/media/
  if (fs.existsSync(oldMedia) && fs.readdirSync(oldMedia).length > 0) {
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.renameSync(oldMedia, sharedMedia);
    migrated = true;
  }

  // Ensure shared dirs exist even if nothing to migrate
  fs.mkdirSync(sharedDocs, { recursive: true });
  fs.mkdirSync(sharedMedia, { recursive: true });

  return { migrated };
}
