/**
 * Load the agent's input images (references, edit source, mask) from the
 * caller's workspace. Paths go through scopedSafePath, so a user can only read
 * files in their own scope or shared folders, and symlinks cannot escape.
 * The image type comes from the file's bytes, never from its extension.
 */
import fs from 'node:fs';
import { scopedSafePath } from '@agw/tools-common';
import { IMAGE_MAX_INPUT_BYTES, sniffImageMime, type ImageInput } from '@agw/provider-bridge';
import type { ToolExecutionContext } from '@agw/types';

export class ImageInputError extends Error {}

export function loadImageInput(relPath: string, workspace: string, ctx: ToolExecutionContext): ImageInput {
  let filePath: string;
  try {
    filePath = scopedSafePath(relPath, workspace, ctx);
  } catch {
    throw new ImageInputError(`Cannot read image "${relPath}": access denied`);
  }
  let stats: fs.Stats;
  try {
    stats = fs.statSync(filePath);
  } catch {
    throw new ImageInputError(`Image not found: ${relPath}`);
  }
  if (!stats.isFile()) throw new ImageInputError(`Not a file: ${relPath}`);
  if (stats.size > IMAGE_MAX_INPUT_BYTES) {
    throw new ImageInputError(`Image "${relPath}" is larger than ${IMAGE_MAX_INPUT_BYTES / (1024 * 1024)} MB`);
  }
  const data = fs.readFileSync(filePath);
  const mimeType = sniffImageMime(data);
  if (!mimeType) throw new ImageInputError(`"${relPath}" is not a PNG, JPEG or WebP image`);
  return { data, mimeType };
}
