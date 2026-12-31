/**
 * Admin routes for OpenAI-compatible endpoints (NVIDIA, OpenRouter, vLLM...).
 * Each endpoint is its own provider: models are referenced as `<id>/<model>`.
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { CompatibleEndpointConfig, GatewayConfig } from '@agw/types';
import { compatibleSecretsNamespace, findCompatibleEndpoint } from '@agw/provider-bridge';
import { requireRole } from '../auth/middleware.js';
import { getConfig, getTenantId } from './utils.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { SecretsStore } from '../secrets/store.js';
import type { AuditService } from '../security/audit.js';
import { createModuleLogger } from '../observability/logger.js';
import { compatibleAddressProblem } from '../providers/compatible-address.js';
import { fetchCompatibleModelIds } from '../providers/compatible-models.js';
import {
  endpointIdCollides, endpointSummary, removeEndpoint, saveEndpointConfig, saveEndpointSecrets,
} from '../providers/compatible-store.js';
import { normalizeBaseUrl } from '../providers/endpoints.js';
import { modelRolesUsing } from '../providers/model-roles.js';
import { withProviderLock } from '../providers/provider-lock.js';
import { refreshModelCapabilities } from '../models/refresh.js';
import {
  COMPATIBLE_ENDPOINT_ID_PATTERN, COMPATIBLE_ENDPOINT_NAME_MAX, COMPATIBLE_ENDPOINTS_MAX, RESERVED_PROVIDER_IDS,
} from '../constants.js';

const log = createModuleLogger('system');
const BASE = '/api/v1/admin/providers/compatible';

const apiKeyField = z.string().trim().max(4096).optional();
const baseUrlField = z.string().trim().min(1).max(2048);

const testBody = z.object({
  baseUrl: baseUrlField,
  apiKey: apiKeyField,
  localNetwork: z.boolean().default(false),
  /** Test with this endpoint's saved key (only while the address is unchanged). */
  endpointId: z.string().optional(),
}).strict();

const createBody = z.object({
  id: z.string().regex(COMPATIBLE_ENDPOINT_ID_PATTERN, 'Use 2–24 lowercase letters, digits or dashes, starting with a letter'),
  name: z.string().trim().min(1).max(COMPATIBLE_ENDPOINT_NAME_MAX),
  baseUrl: baseUrlField,
  apiKey: apiKeyField,
  localNetwork: z.boolean().default(false),
}).strict();

const updateBody = z.object({
  name: z.string().trim().min(1).max(COMPATIBLE_ENDPOINT_NAME_MAX).optional(),
  baseUrl: baseUrlField.optional(),
  /** New key; '' removes the saved key. Omitted keeps it unless the address changes. */
  apiKey: z.string().trim().max(4096).optional(),
  localNetwork: z.boolean().optional(),
}).strict().refine(b => !b.apiKey || b.baseUrl !== undefined, {
  // The key is then used only at the address the admin saw when entering it.
  message: 'Send the Base URL together with a new API key',
});

interface Options { providerRegistry?: ProviderRegistry; secretsStore?: SecretsStore; auditService?: AuditService }

function badRequest(reply: FastifyReply, error: z.ZodError): FastifyReply {
  return reply.code(400).send({ error: error.issues[0]?.message ?? 'Invalid request' });
}

/** Test an address (and key) by listing its models; the result says why it failed. */
async function probe(baseUrl: string, localNetwork: boolean, apiKey?: string): Promise<{ models: string[] } | { error: string }> {
  const problem = await compatibleAddressProblem(baseUrl, localNetwork);
  if (problem) return { error: problem };
  try {
    return { models: await fetchCompatibleModelIds(normalizeBaseUrl(baseUrl), apiKey || undefined) };
  } catch (e) {
    return { error: `Could not list models at this address (${e instanceof Error ? e.message : 'request failed'})` };
  }
}

/** Why a new endpoint with this id cannot be added, or null. */
function createConflict(config: GatewayConfig, id: string): string | null {
  if (findCompatibleEndpoint(id, config)) return 'An endpoint with this id already exists';
  if ((config.providers.compatible ?? []).length >= COMPATIBLE_ENDPOINTS_MAX) {
    return `At most ${COMPATIBLE_ENDPOINTS_MAX} endpoints can be added`;
  }
  if (endpointIdCollides(config, id)) return `Models named ${id}/… already exist on another provider; choose another id`;
  return null;
}

interface UpdatePlan { baseUrl: string; apiKey?: string; localNetwork: boolean; moving: boolean; connectionChanged: boolean }

/** The connection an update leads to. A saved key never follows the endpoint to a new address. */
function planUpdate(existing: CompatibleEndpointConfig, body: z.infer<typeof updateBody>, secrets: SecretsStore): UpdatePlan {
  const namespace = compatibleSecretsNamespace(existing.id);
  const savedUrl = normalizeBaseUrl(secrets.get(namespace, 'baseUrl') ?? '');
  const baseUrl = body.baseUrl !== undefined ? normalizeBaseUrl(body.baseUrl) : savedUrl;
  const localNetwork = body.localNetwork ?? existing.localNetwork ?? false;
  const moving = baseUrl !== savedUrl;
  const apiKey = body.apiKey !== undefined ? body.apiKey : moving ? undefined : secrets.get(namespace, 'apiKey');
  const connectionChanged = moving || body.apiKey !== undefined || localNetwork !== (existing.localNetwork ?? false);
  return { baseUrl, apiKey, localNetwork, moving, connectionChanged };
}

export const registerCompatibleProviderRoutes: FastifyPluginAsync<Options> = async (app, opts) => {
  const { providerRegistry, secretsStore, auditService } = opts;
  const admin = { preHandler: [requireRole('admin')] };

  const audit = async (request: FastifyRequest, action: string, endpointId: string) => {
    try {
      await auditService?.log({ tenantId: getTenantId(request), userId: request.user?.id, action, resource: endpointId });
    } catch (e: unknown) {
      log.warn({ err: e instanceof Error ? e.message : String(e) }, 'Failed to audit OpenAI-compatible endpoint change');
    }
  };

  /** Rebuild providers, then refresh model lists (both behind the provider lock). */
  const applyProviderChange = async (request: FastifyRequest) => {
    await providerRegistry?.reinitProviders();
    refreshModelCapabilities(getConfig(request), secretsStore).catch(() => { /* logged by refresh */ });
  };

  app.get(BASE, admin, async (request, reply) => {
    if (!secretsStore) return reply.code(500).send({ error: 'Secrets store not available' });
    const config = getConfig(request);
    return {
      endpoints: (config.providers.compatible ?? []).map(e => endpointSummary(e, secretsStore, config)),
      max: COMPATIBLE_ENDPOINTS_MAX,
    };
  });

  app.post(`${BASE}/test`, admin, async (request, reply) => {
    const parsed = testBody.safeParse(request.body);
    if (!parsed.success) return badRequest(reply, parsed.error);
    const { baseUrl, localNetwork, endpointId } = parsed.data;
    let apiKey = parsed.data.apiKey;
    if (!apiKey && endpointId && secretsStore) {
      const namespace = compatibleSecretsNamespace(endpointId);
      // A saved key is only ever sent to the address it was saved with.
      if (normalizeBaseUrl(secretsStore.get(namespace, 'baseUrl') ?? '') === normalizeBaseUrl(baseUrl)) {
        apiKey = secretsStore.get(namespace, 'apiKey');
      }
    }
    const result = await probe(baseUrl, localNetwork, apiKey);
    return 'error' in result ? { success: false, error: result.error } : { success: true, models: result.models };
  });

  // Create and update run entirely under the provider lock, probe included, so
  // they never act on a state that a concurrent change has already replaced.
  app.post(BASE, admin, async (request, reply) => {
    if (!secretsStore) return reply.code(500).send({ error: 'Secrets store not available' });
    const parsed = createBody.safeParse(request.body);
    if (!parsed.success) return badRequest(reply, parsed.error);
    const { id, name, baseUrl, apiKey, localNetwork } = parsed.data;
    const config = getConfig(request);
    if (RESERVED_PROVIDER_IDS.includes(id)) return reply.code(400).send({ error: 'This id is used by a built-in provider' });

    return withProviderLock(async () => {
      const conflict = createConflict(config, id);
      if (conflict) return reply.code(409).send({ error: conflict });
      const result = await probe(baseUrl, localNetwork, apiKey);
      if ('error' in result) return reply.code(400).send({ error: result.error });
      // Secrets first: if the config write then fails, the orphaned secret is unused.
      saveEndpointSecrets(secretsStore, id, normalizeBaseUrl(baseUrl), apiKey || undefined);
      if (!saveEndpointConfig(config, { id, name, localNetwork })) {
        return reply.code(500).send({ error: 'The configuration file could not be updated; nothing was added.' });
      }
      await applyProviderChange(request);
      await audit(request, 'provider.compatible.create', id);
      return { endpoint: endpointSummary(findCompatibleEndpoint(id, config)!, secretsStore, config), models: result.models };
    });
  });

  app.patch(`${BASE}/:id`, admin, async (request, reply) => {
    if (!secretsStore) return reply.code(500).send({ error: 'Secrets store not available' });
    const { id } = request.params as { id: string };
    const parsed = updateBody.safeParse(request.body);
    if (!parsed.success) return badRequest(reply, parsed.error);
    const config = getConfig(request);

    return withProviderLock(async () => {
      const existing = findCompatibleEndpoint(id, config);
      if (!existing) return reply.code(404).send({ error: 'Endpoint not found' });
      const plan = planUpdate(existing, parsed.data, secretsStore);
      if (plan.connectionChanged) {
        const result = await probe(plan.baseUrl, plan.localNetwork, plan.apiKey);
        if ('error' in result) return reply.code(400).send({ error: result.error });
      }
      const updated = { ...existing, name: parsed.data.name ?? existing.name, localNetwork: plan.localNetwork };
      if (!saveEndpointConfig(config, updated, plan.moving)) {
        return reply.code(500).send({ error: 'The configuration file could not be updated.' });
      }
      if (plan.connectionChanged) {
        saveEndpointSecrets(secretsStore, id, plan.baseUrl, plan.apiKey || undefined);
        await applyProviderChange(request);
      }
      await audit(request, 'provider.compatible.update', id);
      return { endpoint: endpointSummary(findCompatibleEndpoint(id, config)!, secretsStore, config) };
    });
  });

  app.delete(`${BASE}/:id`, admin, async (request, reply) => {
    if (!secretsStore) return reply.code(500).send({ error: 'Secrets store not available' });
    const { id } = request.params as { id: string };
    const config = getConfig(request);
    return withProviderLock(async () => {
      if (!findCompatibleEndpoint(id, config)) return reply.code(404).send({ error: 'Endpoint not found' });
      const roles = modelRolesUsing(id, config);
      if (roles.length > 0) {
        return reply.code(409).send({ error: `Choose another ${roles.join(' and ')} model first; it uses this endpoint.` });
      }
      if (!removeEndpoint(config, secretsStore, id)) {
        return reply.code(500).send({ error: 'The configuration file could not be updated; nothing was removed.' });
      }
      await providerRegistry?.reinitProviders();
      await audit(request, 'provider.compatible.delete', id);
      return { success: true };
    });
  });
};
