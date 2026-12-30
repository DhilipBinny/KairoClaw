/**
 * Load the agent's input images (references, edit source, mask) from the
 * caller's workspace. Paths go through scopedSafePath, so a user can only read
 * files in their own scope or shared folders. The check runs again on the
 * resolved real path, so a symlink in the user's folder cannot point into
 * another user's scope. The image type comes from the file's bytes, never from
 * its extension.
 */
import fs from 'node:fs';
import path from 'node:path';
import { scopedSafePath } from '@agw/tools-common';
import { IMAGE_MAX_INPUT_BYTES, sniffImageMime, type ImageInput } from '@agw/provider-bridge';
import type { ToolExecutionContext } from '@agw/types';

export class ImageInputError extends Error {}

const BYTES_PER_MB = 1_000_000;

/** Resolve the path and confirm both the requested path and its real target are inside the caller's scope. */
async function authorizedPath(relPath: string, workspace: string, ctx: ToolExecutionContext): Promise<string> {
  try {
    const requested = scopedSafePath(relPath, workspace, ctx);
    const real = await fs.promises.realpath(requested);
    const realWorkspace = await fs.promises.realpath(workspace);
    scopedSafePath(path.relative(realWorkspace, real), realWorkspace, ctx);
    return real;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new ImageInputError(`Image not found: ${relPath}`);
    throw new ImageInputError(`Cannot read image "${relPath}": access denied`);
  }
}

export async function loadImageInput(relPath: string, workspace: string, ctx: ToolExecutionContext): Promise<ImageInput> {
  const filePath = await authorizedPath(relPath, workspace, ctx);
  const stats = await fs.promises.stat(filePath);
  if (!stats.isFile()) throw new ImageInputError(`Not a file: ${relPath}`);
  if (stats.size > IMAGE_MAX_INPUT_BYTES) {
    throw new ImageInputError(`Image "${relPath}" is larger than ${IMAGE_MAX_INPUT_BYTES / BYTES_PER_MB} MB`);
  }
  const data = await fs.promises.readFile(filePath);
  const mimeType = sniffImageMime(data);
  if (!mimeType) throw new ImageInputError(`"${relPath}" is not a PNG, JPEG or WebP image`);
  return { data, mimeType };
}

/** Total size of the files, read from disk metadata, so an oversized request is refused before anything is loaded. */
export async function totalInputBytes(relPaths: string[], workspace: string, ctx: ToolExecutionContext): Promise<number> {
  const sizes = await Promise.all(relPaths.map(async p => (await fs.promises.stat(await authorizedPath(p, workspace, ctx))).size));
  return sizes.reduce((sum, size) => sum + size, 0);
}
