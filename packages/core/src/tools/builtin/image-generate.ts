/**
 * image_generate — create or edit images with the provider chosen in
 * `model.image` (Providers & Models page). Gated as a power-user tool by a
 * tool-permission rule, limited by tools.imageGeneration (quality ceiling,
 * monthly USD cap, per-user daily count), and every image is recorded in
 * usage_records as `<provider>:image`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ToolRegistration } from '@agw/tool-platform';
import { getWorkspace } from '@agw/tools-common';
import {
  estimateImageCostUsd, recordedImageCostUsd, ImageProviderError, IMAGE_EXTENSION, IMAGE_MAX_PROMPT_CHARS, IMAGE_REQUEST_TIMEOUT_MS,
  type GeneratedImage, type ImageBackground, type ImageUsage, type ImageFormat, type ImageInput, type ImageQuality, type ImageSize,
} from '@agw/provider-bridge';
import type { GatewayConfig, ImageGenerationToolConfig, ToolExecutionContext } from '@agw/types';
import {
  IMAGE_GEN_MAX_INPUT_IMAGES, IMAGE_GEN_TOOL_NAME, IMAGE_GEN_TOOL_TIMEOUT_MARGIN_MS, SCOPE_DIR_NAME, SHARED_DIR,
} from '../../constants.js';
import { UsageRepository } from '../../db/repositories/usage.js';
import { ToolPermissionRepository } from '../../db/repositories/tool-permission.js';
import type { DatabaseAdapter } from '../../db/index.js';
import { resolveImageProvider, type SecretsReader } from '../../image-generation/provider.js';
import { ImageSpendGuard, IMAGE_USAGE_PROVIDER_SUFFIX, type SpendReservation } from '../../image-generation/spend-guard.js';
import { loadImageInput, ImageInputError } from '../../image-generation/inputs.js';
import { imageGenerationLimits } from '../../image-generation/limits.js';
import { createModuleLogger } from '../../observability/logger.js';

const log = createModuleLogger('image-gen');

const QUALITIES: readonly ImageQuality[] = ['low', 'medium', 'high'];
const SIZES: readonly ImageSize[] = ['auto', '1024x1024', '1536x1024', '1024x1536'];
const FORMATS: readonly ImageFormat[] = ['png', 'jpeg', 'webp'];
const BACKGROUNDS: readonly ImageBackground[] = ['auto', 'opaque', 'transparent'];
const OUTPUT_FILE_PREFIX = 'image-';
const SAFETY_ID_HEX_CHARS = 32;

/** One guard per process so concurrent calls share the in-flight reservations. */
const spendGuard = new ImageSpendGuard();

type Ctx = ToolExecutionContext & {
  config?: GatewayConfig;
  secretsStore?: SecretsReader;
  db?: DatabaseAdapter;
  tenantId?: string;
};

interface ParsedArgs {
  prompt: string;
  imagePaths: string[];
  maskPath?: string;
  size: ImageSize;
  quality: ImageQuality;
  format: ImageFormat;
  background: ImageBackground;
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? value as T : fallback;
}

/** The requested quality, lowered to the admin's ceiling. */
export function capQuality(requested: ImageQuality, max: ImageQuality): ImageQuality {
  return QUALITIES.indexOf(requested) > QUALITIES.indexOf(max) ? max : requested;
}

export function parseArgs(args: Record<string, unknown>, limits: ImageGenerationToolConfig): ParsedArgs | { error: string } {
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  if (!prompt) return { error: 'prompt is required' };
  if (prompt.length > IMAGE_MAX_PROMPT_CHARS) return { error: `prompt must be at most ${IMAGE_MAX_PROMPT_CHARS} characters` };
  const rawImages = args.images === undefined ? [] : args.images;
  if (!Array.isArray(rawImages) || rawImages.some(p => typeof p !== 'string' || !p)) {
    return { error: 'images must be an array of file paths' };
  }
  if (rawImages.length > IMAGE_GEN_MAX_INPUT_IMAGES) return { error: `At most ${IMAGE_GEN_MAX_INPUT_IMAGES} images are allowed` };
  if (args.mask !== undefined && (typeof args.mask !== 'string' || !args.mask)) return { error: 'mask must be a file path' };
  if (args.mask && rawImages.length === 0) return { error: 'mask needs an image to edit in images[0]' };
  const requested = pick(args.quality, QUALITIES, limits.defaultQuality);
  return {
    prompt,
    imagePaths: rawImages as string[],
    maskPath: args.mask as string | undefined,
    size: pick(args.size, SIZES, 'auto'),
    quality: capQuality(requested, limits.maxQuality),
    format: pick(args.format, FORMATS, 'png'),
    background: pick(args.background, BACKGROUNDS, 'auto'),
  };
}

/** Opaque, stable per-user id for the provider's abuse tracking. Never the user's name or email. */
function safetyIdentifier(tenantId: string, userId: string | undefined): string | undefined {
  if (!userId) return undefined;
  return crypto.createHash('sha256').update(`${tenantId}:${userId}`).digest('hex').slice(0, SAFETY_ID_HEX_CHARS);
}

/** Save into the caller's scope (or shared) media folder, where scoped file tools can read it back for follow-up edits. */
function saveOutput(image: GeneratedImage, workspace: string, scopeKey: string | null | undefined): { filePath: string; relPath: string; fileName: string } {
  const dir = scopeKey
    ? path.join(workspace, SCOPE_DIR_NAME, scopeKey, 'media')
    : path.join(workspace, SHARED_DIR, 'media');
  fs.mkdirSync(dir, { recursive: true });
  const fileName = `${OUTPUT_FILE_PREFIX}${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${IMAGE_EXTENSION[image.mimeType]}`;
  const filePath = path.join(dir, fileName);
  fs.writeFileSync(filePath, new Uint8Array(image.data), { mode: 0o600 });
  return { filePath, relPath: path.relative(workspace, filePath), fileName };
}

function loadInputs(parsed: ParsedArgs, workspace: string, ctx: Ctx): { images: ImageInput[]; mask?: ImageInput } {
  const images = parsed.imagePaths.map(p => loadImageInput(p, workspace, ctx));
  const mask = parsed.maskPath ? loadImageInput(parsed.maskPath, workspace, ctx) : undefined;
  return { images, mask };
}

function failureMessage(e: ImageProviderError): string {
  if (e.code === 'auth' || e.code === 'not_configured') {
    return 'Image generation is not set up correctly. Ask an admin to check the image model and provider key.';
  }
  return e.message;
}

/**
 * Fail-closed second check behind the registry's permission check. Rules for
 * role `user` are replaced wholesale when an admin saves tool permissions, and
 * a missing rule means "allow"; if the image rule was dropped that way, this
 * still keeps the paid tool to admins and power users.
 */
async function hasImageAccess(ctx: Ctx, db: DatabaseAdapter, tenantId: string): Promise<boolean> {
  const role = ctx.user?.role ?? 'user';
  if (role === 'admin' || ctx.user?.elevated) return true;
  const rule = await new ToolPermissionRepository(db).checkPermission(tenantId, role, IMAGE_GEN_TOOL_NAME);
  return rule === 'allow' || rule === 'confirm';
}

async function execute(args: Record<string, unknown>, ctx: Ctx): Promise<Record<string, unknown>> {
  const config = ctx.config;
  const resolved = config ? resolveImageProvider(config, ctx.secretsStore) : null;
  if (!resolved || !ctx.db || !ctx.tenantId) {
    return { error: 'Image generation is not configured. An admin can choose an image model on the Providers & Models page.' };
  }
  if (!await hasImageAccess(ctx, ctx.db, ctx.tenantId)) {
    return { error: 'Image generation is limited to admins and power users.' };
  }
  const limits = imageGenerationLimits(config);
  const parsed = parseArgs(args, limits);
  if ('error' in parsed) return parsed;

  const workspace = getWorkspace(ctx as Record<string, unknown>);
  let inputs: { images: ImageInput[]; mask?: ImageInput };
  try {
    inputs = loadInputs(parsed, workspace, ctx);
  } catch (e) {
    if (e instanceof ImageInputError) return { error: e.message };
    throw e;
  }

  const inputCount = inputs.images.length + (inputs.mask ? 1 : 0);
  const estimateUsd = estimateImageCostUsd(parsed.quality, parsed.size, inputCount);
  const usage = new UsageRepository(ctx.db);
  const userId = ctx.user?.id;
  const reserved = await spendGuard.reserve(usage, ctx.tenantId, userId, estimateUsd, limits);
  if (!reserved.ok) return { error: reserved.message };

  return generateAndRecord(parsed, inputs, { ctx, workspace, usage, reservation: reserved.reservation, resolved });
}

interface RunState {
  ctx: Ctx;
  workspace: string;
  usage: UsageRepository;
  reservation: SpendReservation;
  resolved: NonNullable<ReturnType<typeof resolveImageProvider>>;
}

/**
 * The provider has already charged for the image, so a failed usage write never
 * fails the call. If the row is rejected because the user id has no matching
 * account, it is written again without it, so the monthly cap still counts the spend.
 */
async function recordUsage(state: RunState, model: string, usage: ImageUsage, costUsd: number): Promise<void> {
  const row = {
    tenantId: state.reservation.tenantId,
    model,
    provider: `${state.resolved.ref.providerId}${IMAGE_USAGE_PROVIDER_SUFFIX}`,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    costUsd,
  };
  try {
    // No session_id: deleting a conversation removes its usage rows, which would reset the spend limits.
    await state.usage.record({ ...row, userId: state.ctx.user?.id });
  } catch (e) {
    log.warn({ err: (e as Error).message }, 'Image usage row rejected; recording without user');
    try {
      await state.usage.record(row);
    } catch (retryErr) {
      log.error({ err: (retryErr as Error).message, model, costUsd }, 'Failed to record image generation usage');
    }
  }
}

async function generateAndRecord(
  parsed: ParsedArgs,
  inputs: { images: ImageInput[]; mask?: ImageInput },
  state: RunState,
): Promise<Record<string, unknown>> {
  const { ctx, resolved, reservation } = state;
  const tenantId = reservation.tenantId;
  const started = Date.now();
  try {
    const result = await resolved.provider.generate({
      model: resolved.ref.model,
      prompt: parsed.prompt,
      size: parsed.size,
      quality: parsed.quality,
      format: parsed.format,
      background: parsed.background,
      images: inputs.images,
      mask: inputs.mask,
      safetyIdentifier: safetyIdentifier(tenantId, ctx.user?.id),
      signal: ctx.signal,
    });
    const costUsd = recordedImageCostUsd(reservation.estimateUsd, result.usage);
    await recordUsage(state, result.model, result.usage, costUsd);
    const image = result.images[0]!;
    const saved = saveOutput(image, state.workspace, ctx.scopeKey);
    log.info({ model: result.model, quality: parsed.quality, size: parsed.size, inputs: inputs.images.length, costUsd, ms: Date.now() - started }, 'Image generated');
    return {
      success: true,
      path: saved.relPath,
      model: result.model,
      quality: parsed.quality,
      size: parsed.size,
      note: 'The image was delivered to the user automatically. To edit it further, pass this path in images.',
      _media: [{ type: 'image' as const, filePath: saved.filePath, fileName: saved.fileName, mimeType: image.mimeType }],
    };
  } catch (e) {
    if (e instanceof ImageProviderError) {
      log.warn({ code: e.code, status: e.status, model: resolved.ref.model }, 'Image generation failed');
      return { error: failureMessage(e) };
    }
    throw e;
  } finally {
    spendGuard.release(reservation);
  }
}

export const imageGenerateTools: ToolRegistration[] = [
  {
    definition: {
      name: IMAGE_GEN_TOOL_NAME,
      description:
        'Create or edit an image. With only a prompt it generates a new image. With images it edits images[0] '
        + 'or uses the images as references (a product, a face, a style). Add a mask to change only part of images[0]. '
        + 'The result is sent to the user automatically; do not repeat file paths to them.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'What to create, or what to change in the image' },
          images: {
            type: 'array',
            items: { type: 'string' },
            description: `Optional workspace paths of input images (PNG, JPEG or WebP), at most ${IMAGE_GEN_MAX_INPUT_IMAGES}. `
              + 'images[0] is the one edited. Use the path returned by an earlier image_generate call to keep editing it.',
          },
          mask: {
            type: 'string',
            description: 'Optional workspace path of a PNG mask the same size as images[0]; transparent pixels mark the area to change',
          },
          size: { type: 'string', enum: [...SIZES], description: 'auto, 1024x1024 (square), 1536x1024 (landscape) or 1024x1536 (portrait). Default auto' },
          quality: { type: 'string', enum: [...QUALITIES], description: 'low for drafts, high for final images. Defaults to the admin setting' },
          format: { type: 'string', enum: [...FORMATS], description: 'Output format. Default png' },
          background: { type: 'string', enum: [...BACKGROUNDS], description: 'transparent needs png or webp. Default auto' },
        },
        required: ['prompt'],
      },
    },
    executor: (args, context) => execute(args, context as Ctx),
    source: 'builtin',
    category: 'write',
    concurrencySafe: true,
    // The default tool timeout does not cancel the call; a timeout mid-generation would still be billed and the agent would retry.
    timeoutMs: IMAGE_REQUEST_TIMEOUT_MS + IMAGE_GEN_TOOL_TIMEOUT_MARGIN_MS,
    getActivityDescription: (input) => {
      const count = Array.isArray((input as { images?: unknown[] })?.images) ? (input as { images: unknown[] }).images.length : 0;
      return count > 0 ? 'Editing image' : 'Generating image';
    },
  },
];
