/**
 * Admin routes for the image generation setup on the Providers & Models page.
 * The image model itself is saved through the config route (`model.image`);
 * keys stay on the provider credentials endpoints. Nothing here returns a key,
 * and provider error text is never passed through.
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import {
  createImageProvider, isImageProviderId, parseImageModelRef, ImageProviderError,
  IMAGE_PROVIDER_IDS,
} from '@agw/provider-bridge';
import { requireRole } from '../auth/middleware.js';
import { getConfig, getDb, getTenantId } from './utils.js';
import { UsageRepository } from '../db/repositories/usage.js';
import { resolveImageCredentials, type SecretsReader } from '../image-generation/provider.js';
import { IMAGE_USAGE_PROVIDER_SUFFIX, startOfUtcMonth } from '../image-generation/spend-guard.js';
import { imageGenerationLimits } from '../image-generation/limits.js';
import { resolveProviderEndpoint } from '../providers/endpoints.js';

const PROVIDER_ERROR_STATUS = 502;

function providerFailure(e: unknown): { ok: false; message: string } {
  if (e instanceof ImageProviderError) return { ok: false, message: e.message };
  return { ok: false, message: 'Could not reach the image provider' };
}

type Request = FastifyRequest;

/** Current model, which providers have a key, limits and spend this month. */
async function statusHandler(request: Request, secrets: SecretsReader | undefined) {
  const config = getConfig(request);
  const providers = IMAGE_PROVIDER_IDS.map(id => {
    const creds = resolveImageCredentials(id, config, secrets);
    // An explicitly stored official address is not a custom endpoint.
    return { id, hasKey: !!creds, customBaseUrl: !resolveProviderEndpoint(id, config, secrets).official };
  });
  const spent = await new UsageRepository(getDb(request)).totalsByProviderSuffixSince(
    getTenantId(request), IMAGE_USAGE_PROVIDER_SUFFIX, startOfUtcMonth(new Date()),
  );
  return {
    model: config.model?.image || '',
    providers,
    limits: imageGenerationLimits(config),
    spentThisMonthUsd: spent.cost,
    imagesThisMonth: spent.count,
  };
}

/** Image models the provider key can use. */
async function modelsHandler(request: Request, reply: FastifyReply, secrets: SecretsReader | undefined) {
  const providerId = String((request.query as { provider?: unknown }).provider ?? '');
  if (!isImageProviderId(providerId)) return reply.code(400).send({ error: 'Unknown image provider' });
  const creds = resolveImageCredentials(providerId, getConfig(request), secrets);
  if (!creds) return reply.code(400).send({ error: 'Save an API key for this provider first' });
  try {
    return { models: await createImageProvider(providerId, creds).listModels() };
  } catch (e) {
    return reply.code(PROVIDER_ERROR_STATUS).send({ error: providerFailure(e).message });
  }
}

/**
 * Check the key can see the model. Generates nothing, so it costs nothing; it
 * does not prove a custom endpoint implements the image generation routes.
 */
async function testHandler(request: Request, secrets: SecretsReader | undefined) {
  const body = (request.body ?? {}) as { model?: unknown };
  const config = getConfig(request);
  const ref = parseImageModelRef(typeof body.model === 'string' ? body.model : config.model?.image);
  if (!ref) return { ok: false, message: 'Choose an image model first' };
  const creds = resolveImageCredentials(ref.providerId, config, secrets);
  if (!creds) return { ok: false, message: `No API key saved for ${ref.providerId}` };
  try {
    const models = await createImageProvider(ref.providerId, creds).listModels();
    return models.includes(ref.model)
      ? { ok: true, message: `${ref.model} is available with this key` }
      : { ok: false, message: `${ref.model} is not available with this key` };
  } catch (e) {
    return providerFailure(e);
  }
}

export const registerImageGenerationRoutes: FastifyPluginAsync<{ secretsStore?: SecretsReader }> = async (app, opts) => {
  const secrets = opts?.secretsStore;
  const adminOnly = { preHandler: [requireRole('admin')] };
  app.get('/api/v1/admin/image-generation', adminOnly, request => statusHandler(request, secrets));
  app.get('/api/v1/admin/image-generation/models', adminOnly, (request, reply) => modelsHandler(request, reply, secrets));
  app.post('/api/v1/admin/image-generation/test', adminOnly, request => testHandler(request, secrets));
};
