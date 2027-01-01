/**
 * Create folders inside the workspace one level at a time, refusing symlinks.
 *
 * Agent tools can write in the workspace, so any folder on the way to a scope
 * directory could have been replaced by a symlink pointing elsewhere (outside
 * the workspace, or into another user's scope). Each level is created or
 * checked with lstat before anything is made inside it.
 *
 * This is best effort against symlinks that already exist. Node has no
 * mkdirat/openat, so a process racing to swap a folder between the check and
 * the next step is out of scope.
 */
import fs from 'node:fs';
import path from 'node:path';

const NOT_PLAIN = 'Workspace folder path is not a plain folder';

function splitRelative(relDir: string): string[] {
  const segments = relDir.split(/[\\/]/);
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) throw new Error('Invalid workspace folder');
  return segments;
}

function assertPlainDir(stat: fs.Stats): void {
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(NOT_PLAIN);
}

function ensurePlainDirSync(dir: string): void {
  try {
    fs.mkdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  assertPlainDir(fs.lstatSync(dir));
}

async function ensurePlainDir(dir: string): Promise<void> {
  try {
    await fs.promises.mkdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  assertPlainDir(await fs.promises.lstat(dir));
}

/** Create `relDir` under the real workspace path, level by level; returns its real path. */
export function resolvePlainDirSync(workspace: string, relDir: string): string {
  let current = fs.realpathSync(workspace);
  for (const segment of splitRelative(relDir)) {
    current = path.join(current, segment);
    ensurePlainDirSync(current);
  }
  return current;
}

/** Async form of {@link resolvePlainDirSync}. */
export async function resolvePlainDir(workspace: string, relDir: string): Promise<string> {
  let current = await fs.promises.realpath(workspace);
  for (const segment of splitRelative(relDir)) {
    current = path.join(current, segment);
    await ensurePlainDir(current);
  }
  return current;
}

/**
 * Whether `relDir` exists under the workspace. Throws if any existing level is
 * a symlink or not a folder, so callers never treat a redirected path as theirs.
 */
export function plainDirExistsSync(workspace: string, relDir: string): boolean {
  let current = fs.realpathSync(workspace);
  for (const segment of splitRelative(relDir)) {
    current = path.join(current, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw e;
    }
    assertPlainDir(stat);
  }
  return true;
}
