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
  ImageProviderError, IMAGE_EXTENSION, IMAGE_MAX_PROMPT_CHARS, IMAGE_REQUEST_TIMEOUT_MS, IMAGE_SIZES,
  type GeneratedImage, type ImageBackground, type ImageCapabilities, type ImageUsage, type ImageFormat, type ImageInput,
  type ImageQuality, type ImageSize, type ImageResult,
} from '@agw/provider-bridge';
import type { GatewayConfig, ImageGenerationToolConfig, ToolExecutionContext } from '@agw/types';
import {
  IMAGE_GEN_MAX_CONCURRENT, IMAGE_GEN_MAX_INPUT_IMAGES, IMAGE_GEN_MAX_TOTAL_INPUT_BYTES, IMAGE_GEN_TOOL_NAME,
  IMAGE_GEN_TOOL_TIMEOUT_MARGIN_MS, MEDIA_DIR_NAME, SHARED_DIR,
} from '../../constants.js';
import { UsageRepository } from '../../db/repositories/usage.js';
import type { DatabaseAdapter } from '../../db/index.js';
import { resolveImageProvider, type ResolvedImageProvider, type SecretsReader } from '../../image-generation/provider.js';
import { ImageSpendGuard, IMAGE_USAGE_PROVIDER_SUFFIX, type SpendReservation } from '../../image-generation/spend-guard.js';
import type { UsageOutcome } from '../../constants.js';
import { loadImageInput, totalInputBytes, ImageInputError } from '../../image-generation/inputs.js';
import { imageGenerationLimits } from '../../image-generation/limits.js';
import { createModuleLogger } from '../../observability/logger.js';
import { resolveMediaDir, scopeMediaRelDir } from '../../agent/media-refs.js';

const log = createModuleLogger('image-gen');

const QUALITIES: readonly ImageQuality[] = ['low', 'medium', 'high'];
const FORMATS: readonly ImageFormat[] = ['png', 'jpeg', 'webp'];
const BACKGROUNDS: readonly ImageBackground[] = ['auto', 'opaque', 'transparent'];
const OUTPUT_FILE_PREFIX = 'image-';
const SAFETY_ID_HEX_CHARS = 32;

/** One guard per process so concurrent calls share the in-flight reservations. */
const spendGuard = new ImageSpendGuard();
/** Generations running now in this process (bounded by IMAGE_GEN_MAX_CONCURRENT). */
let activeGenerations = 0;

const MSG_NOT_CONFIGURED = 'Image generation is not configured. An admin can choose an image model on the Providers & Models page.';
const MSG_SETUP = 'Image generation is not set up correctly. Ask an admin to check the image model and provider key.';
const MSG_NO_ACCESS = 'Image generation is limited to admins and power users.';
const MSG_NO_ACCOUNT = 'Image generation needs a linked user account so its cost can be tracked.';
const MSG_BUSY = 'Several images are being generated right now. Try again in a minute.';
const MSG_MAYBE_BILLED = 'The image provider did not return the image, but the request may still have been charged. '
  + 'Do not retry automatically; tell the user and let them decide whether to try again.';
const MSG_SAVE_FAILED = 'The image was generated but could not be saved. Tell the user; do not retry automatically.';
const MSG_UNEXPECTED = 'Image generation failed unexpectedly. Tell the user; do not retry automatically.';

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
  /** Only set when a supported format was asked for; otherwise the provider's default. */
  format?: ImageFormat;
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
    size: pick(args.size, IMAGE_SIZES, 'auto'),
    quality: capQuality(requested, limits.maxQuality),
    format: (FORMATS as readonly unknown[]).includes(args.format) ? args.format as ImageFormat : undefined,
    background: pick(args.background, BACKGROUNDS, 'auto'),
  };
}

/** Opaque, stable per-user id for the provider's abuse tracking. Never the user's name or email. */
function safetyIdentifier(tenantId: string, userId: string | undefined): string | undefined {
  if (!userId) return undefined;
  return crypto.createHash('sha256').update(`${tenantId}:${userId}`).digest('hex').slice(0, SAFETY_ID_HEX_CHARS);
}

/**
 * Save into the caller's scope (or shared) media folder, where scoped file tools
 * can read it back for follow-up edits. The folder's real path must be exactly
 * that folder, so a symlink cannot redirect a private image elsewhere
 * (including into shared storage).
 */
async function saveOutput(image: GeneratedImage, workspace: string, ctx: Ctx): Promise<{ filePath: string; relPath: string; fileName: string }> {
  const relDir = ctx.scopeKey ? scopeMediaRelDir(ctx.scopeKey) : path.join(SHARED_DIR, MEDIA_DIR_NAME);
  const realDir = await resolveMediaDir(workspace, relDir);
  const fileName = `${OUTPUT_FILE_PREFIX}${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${IMAGE_EXTENSION[image.mimeType]}`;
  const filePath = path.join(realDir, fileName);
  await fs.promises.writeFile(filePath, new Uint8Array(image.data), { mode: 0o600, flag: 'wx' });
  return { filePath, relPath: path.join(relDir, fileName), fileName };
}

async function loadInputs(parsed: ParsedArgs, workspace: string, ctx: Ctx): Promise<{ images: ImageInput[]; mask?: ImageInput }> {
  const all = parsed.maskPath ? [...parsed.imagePaths, parsed.maskPath] : parsed.imagePaths;
  if (await totalInputBytes(all, workspace, ctx) > IMAGE_GEN_MAX_TOTAL_INPUT_BYTES) {
    throw new ImageInputError(`Input images together must be under ${IMAGE_GEN_MAX_TOTAL_INPUT_BYTES / 1_000_000} MB`);
  }
  const images = await Promise.all(parsed.imagePaths.map(p => loadImageInput(p, workspace, ctx)));
  const mask = parsed.maskPath ? await loadImageInput(parsed.maskPath, workspace, ctx) : undefined;
  return { images, mask };
}

function failureMessage(e: ImageProviderError): string {
  if (e.code === 'auth' || e.code === 'not_configured') return MSG_SETUP;
  // A safety block is final whatever it cost; retrying the same request will not help.
  if (e.code === 'content_blocked') return e.message;
  return e.maybeBilled ? MSG_MAYBE_BILLED : e.message;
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
  // Only a rule naming this tool counts: a wildcard "allow" (e.g. from an older install) must not open a paid tool.
  const rule = await db.get<{ permission: string }>(
    'SELECT permission FROM tool_permissions WHERE tenant_id = ? AND role = ? AND tool_pattern = ?',
    [tenantId, role, IMAGE_GEN_TOOL_NAME],
  );
  return rule?.permission === 'allow' || rule?.permission === 'confirm';
}

/** The caller's user id if it has an account row (so usage can be tied to it), else undefined. */
async function accountUserId(ctx: Ctx, db: DatabaseAdapter, tenantId: string): Promise<string | undefined> {
  const id = ctx.user?.id;
  if (!id) return undefined;
  const row = await db.get<{ id: string }>('SELECT id FROM users WHERE id = ? AND tenant_id = ?', [id, tenantId]);
  return row?.id;
}

/** Options the chosen model cannot honour, refused before any money is reserved. */
function unsupportedOption(parsed: ParsedArgs, caps: ImageCapabilities): string | null {
  if (parsed.maskPath && !caps.supportsMask) return 'The image model does not support masks';
  if (parsed.background === 'transparent' && !caps.supportsTransparentBackground) return 'The image model does not support transparent backgrounds';
  if (parsed.format && caps.formats.length > 0 && !caps.formats.includes(parsed.format)) return `The image model cannot produce ${parsed.format}`;
  if (parsed.imagePaths.length > caps.maxInputImages) return `The image model accepts at most ${caps.maxInputImages} images`;
  return null;
}

interface RunState {
  ctx: Ctx;
  workspace: string;
  usage: UsageRepository;
  reservation: SpendReservation;
  resolved: ResolvedImageProvider;
  accountId: string | undefined;
}

/** Check access, arguments, provider support and limits; on success the call holds a spend reservation. */
async function admit(args: Record<string, unknown>, ctx: Ctx): Promise<{ error: string } | { state: RunState; parsed: ParsedArgs }> {
  const resolved = ctx.config ? resolveImageProvider(ctx.config, ctx.secretsStore) : null;
  if (!resolved || !ctx.db || !ctx.tenantId) return { error: MSG_NOT_CONFIGURED };
  if (!await hasImageAccess(ctx, ctx.db, ctx.tenantId)) return { error: MSG_NO_ACCESS };
  const accountId = await accountUserId(ctx, ctx.db, ctx.tenantId);
  // Without an account row the daily limit cannot be tracked; only admins (e.g. system cron jobs) may proceed.
  if (!accountId && ctx.user?.role !== 'admin') return { error: MSG_NO_ACCOUNT };
  const limits = imageGenerationLimits(ctx.config);
  const requested = parseArgs(args, limits);
  if ('error' in requested) return requested;
  const caps = resolved.provider.capabilitiesFor(resolved.ref.model);
  const unsupported = unsupportedOption(requested, caps);
  if (unsupported) return { error: unsupported };
  // A model that picks its own format ignores the request; the result reports the real type.
  const parsed: ParsedArgs = caps.formats.length > 0 ? requested : { ...requested, format: undefined };

  const estimateUsd = resolved.provider.estimateCostUsd({
    model: resolved.ref.model,
    quality: parsed.quality,
    inputImageCount: parsed.imagePaths.length + (parsed.maskPath ? 1 : 0),
    promptChars: parsed.prompt.length,
  });
  const usage = new UsageRepository(ctx.db);
  const reserved = await spendGuard.reserve(usage, ctx.tenantId, accountId, estimateUsd, limits);
  if (!reserved.ok) return { error: reserved.message };
  const workspace = getWorkspace(ctx as Record<string, unknown>);
  return { parsed, state: { ctx, workspace, usage, reservation: reserved.reservation, resolved, accountId } };
}

async function execute(args: Record<string, unknown>, ctx: Ctx): Promise<Record<string, unknown>> {
  if (activeGenerations >= IMAGE_GEN_MAX_CONCURRENT) return { error: MSG_BUSY };
  activeGenerations++;
  try {
    const admitted = await admit(args, ctx);
    if ('error' in admitted) return admitted;
    const { state, parsed } = admitted;
    let inputs: { images: ImageInput[]; mask?: ImageInput };
    try {
      inputs = await loadInputs(parsed, state.workspace, ctx);
    } catch (e) {
      spendGuard.release(state.reservation);
      if (e instanceof ImageInputError) return { error: e.message };
      log.error({ err: (e as Error).message }, 'Failed to load image inputs');
      return { error: MSG_UNEXPECTED };
    }
    return await generateAndSettle(parsed, inputs, state);
  } catch (e) {
    log.error({ err: (e as Error).message }, 'Image generation failed before reaching the provider');
    return { error: MSG_UNEXPECTED };
  } finally {
    activeGenerations--;
  }
}

/** Write the cost and drop the reservation together; a failed write keeps the reservation counted. */
async function settle(state: RunState, model: string, usage: ImageUsage, costUsd: number, outcome: UsageOutcome = 'success'): Promise<void> {
  const recorded = await spendGuard.settle(state.reservation, () => state.usage.record({
    tenantId: state.reservation.tenantId,
    userId: state.accountId,
    // Ties the image charge to the chat that asked for it (usage drill-down by session).
    // The loop passes the session row (key `id`, same cast as subagent.ts); the
    // declared Session type names it `sessionId`.
    sessionId: (state.ctx.session as { id?: string } | undefined)?.id ?? state.ctx.session?.sessionId,
    model,
    provider: `${state.resolved.ref.providerId}${IMAGE_USAGE_PROVIDER_SUFFIX}`,
    operation: 'image',
    outcome,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    costUsd,
    // Same period as the reservation, even if the call finished after midnight UTC.
    createdAt: state.reservation.admittedAt,
  }));
  if (!recorded) log.error({ model, costUsd }, 'Failed to record image generation cost; it stays counted until restart');
}

async function handleFailure(e: unknown, state: RunState): Promise<Record<string, unknown>> {
  const providerError = e instanceof ImageProviderError ? e : null;
  // Anything other than a clean provider rejection may have been charged: count the estimate.
  const maybeBilled = providerError ? providerError.maybeBilled : true;
  log.warn({ code: providerError?.code, status: providerError?.status, maybeBilled, model: state.resolved.ref.model,
    err: providerError ? undefined : (e as Error)?.message }, 'Image generation failed');
  if (maybeBilled) {
    await settle(state, state.resolved.ref.model, { inputTokens: 0, outputTokens: 0 }, state.reservation.estimateUsd, 'uncertain');
  } else {
    spendGuard.release(state.reservation);
  }
  return { error: providerError ? failureMessage(providerError) : MSG_UNEXPECTED };
}

async function generateAndSettle(
  parsed: ParsedArgs,
  inputs: { images: ImageInput[]; mask?: ImageInput },
  state: RunState,
): Promise<Record<string, unknown>> {
  const { ctx, resolved, reservation } = state;
  const started = Date.now();
  let result: ImageResult;
  try {
    result = await resolved.provider.generate({
      model: resolved.ref.model,
      prompt: parsed.prompt,
      size: parsed.size,
      quality: parsed.quality,
      format: parsed.format,
      background: parsed.background,
      images: inputs.images,
      mask: inputs.mask,
      safetyIdentifier: safetyIdentifier(reservation.tenantId, ctx.user?.id),
      signal: ctx.signal,
    });
  } catch (e) {
    return handleFailure(e, state);
  }
  const costUsd = resolved.provider.recordedCostUsd(resolved.ref.model, reservation.estimateUsd, result.usage);
  await settle(state, result.model, result.usage, costUsd);
  return deliver(result, parsed, state, { costUsd, ms: Date.now() - started });
}

async function deliver(
  result: ImageResult, parsed: ParsedArgs, state: RunState, stats: { costUsd: number; ms: number },
): Promise<Record<string, unknown>> {
  const image = result.images[0]!;
  let saved: Awaited<ReturnType<typeof saveOutput>>;
  try {
    saved = await saveOutput(image, state.workspace, state.ctx);
  } catch (e) {
    log.error({ err: (e as Error).message }, 'Generated image could not be saved');
    return { error: MSG_SAVE_FAILED };
  }
  log.info({ model: result.model, quality: parsed.quality, size: parsed.size, inputs: parsed.imagePaths.length, ...stats }, 'Image generated');
  return {
    success: true,
    path: saved.relPath,
    model: result.model,
    quality: parsed.quality,
    size: parsed.size,
    mimeType: image.mimeType,
    note: 'The image is attached to your reply automatically. To edit it further, pass this path in images.',
    _media: [{ type: 'image' as const, filePath: saved.filePath, fileName: saved.fileName, mimeType: image.mimeType }],
  };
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
          size: { type: 'string', enum: [...IMAGE_SIZES], description: 'auto, 1024x1024 (square), 1536x1024 (landscape) or 1024x1536 (portrait). Default auto' },
          quality: { type: 'string', enum: [...QUALITIES], description: 'Leave unset to use the admin default. Set it only when the user asks for a quick draft (low) or higher detail (high)' },
          format: { type: 'string', enum: [...FORMATS], description: 'Output format, where the image model offers a choice (some always return PNG or JPEG). Default png' },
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
