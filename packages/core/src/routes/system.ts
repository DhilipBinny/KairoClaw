/**
 * System diagnostics and provider test routes.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyPluginAsync } from 'fastify';
import type { GatewayConfig, TokenRates } from '@agw/types';
import { requireRole } from '../auth/middleware.js';
import { modelRolesUsing } from '../providers/model-roles.js';
import { capabilityLocation, displayCapabilities } from '../providers/compatible-models.js';
import { createModuleLogger } from '../observability/logger.js';
import { getConfig, atomicWriteJson, configFilePath } from './utils.js';
import { GEMINI_SECRETS_NAMESPACE, getModelCapabilities, inheritCacheRates, isOpenAIImageModelId, validTokenRates } from '@agw/provider-bridge';
import { geminiChatModels, geminiDoctorCheck, geminiErrorText, listGeminiModels, savedGeminiKey } from '../providers/gemini.js';
import { withProviderLock } from '../providers/provider-lock.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { SecretsStore } from '../secrets/store.js';
import { resolveMasterKey, readEncryptedStore, decryptStore, encryptStore, writeEncryptedStore } from '../secrets/crypto.js';
import { ANTHROPIC_API_VERSION } from '../constants.js';
import {
  credentialChangeError, describeBaseUrl, resolveProviderEndpoint, sameDestination, savedApiKey, savedBaseUrl, storedBaseUrl, usable,
  type KeyedProviderId, type ProviderEndpoint,
} from '../providers/endpoints.js';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

const startTime = Date.now();

const PROVIDER_TEST_TIMEOUT_MS = 10_000;

/**
 * Whether a model listing proves the key works. Official APIs reject listing
 * without a key. Some compatible endpoints list models for anyone, so for them
 * the same listing is requested once without the key: if that is refused, the
 * successful keyed listing did check the key.
 */
async function listingNeedsKey(url: string, headersWithoutKey: Record<string, string>, endpoint: ProviderEndpoint): Promise<boolean> {
  if (endpoint.official) return true;
  try {
    const resp = await fetch(url, { headers: headersWithoutKey, redirect: 'error', signal: AbortSignal.timeout(PROVIDER_TEST_TIMEOUT_MS) });
    await resp.body?.cancel();
    return resp.status === 401 || resp.status === 403;
  } catch {
    return false;
  }
}

const log = createModuleLogger('system');

const GEMINI_NO_ADDRESS = 'Gemini always uses Google\'s API; there is no address to set';

/**
 * Why a Gemini key update cannot be saved, or null. The key is checked against
 * Google before saving, so a mistyped key is never stored.
 */
async function geminiKeyProblem(body: { apiKey?: string; baseUrl?: string; authToken?: string }): Promise<string | null> {
  if (body.baseUrl !== undefined || body.authToken !== undefined) return GEMINI_NO_ADDRESS;
  const key = body.apiKey?.trim();
  if (!key) return 'Enter the Gemini API key';
  try {
    await listGeminiModels(key);
    return null;
  } catch (e) {
    return geminiErrorText(e);
  }
}

/** Providers whose saved key and/or address can be removed from the Providers page. */
const REMOVABLE_PROVIDERS = ['openai', 'anthropic', 'ollama', 'gemini'] as const;
type RemovableProvider = typeof REMOVABLE_PROVIDERS[number];

function isRemovableProvider(id: string): id is RemovableProvider {
  return (REMOVABLE_PROVIDERS as readonly string[]).includes(id);
}

/**
 * True when a save would point the OpenAI card at a non-OpenAI address for the
 * first time. Other services belong under OpenAI-compatible endpoints; a setup
 * that already uses a custom address keeps working and can still be edited.
 */
function newOpenAICustomAddress(baseUrl: string | undefined, config: GatewayConfig, secrets: SecretsStore): boolean {
  if (baseUrl === undefined || describeBaseUrl('openai', baseUrl).official || !baseUrl.trim()) return false;
  return resolveProviderEndpoint('openai', config, secrets).official;
}

/**
 * Blank a provider's key and address in config.json so they stay removed after
 * a restart. Blank rather than delete: a missing field is refilled from the
 * built-in defaults, which point at environment variables such as OPENAI_API_KEY.
 * Returns false when the file could not be updated.
 */
function removeProviderCredentialsFromFile(config: GatewayConfig, id: RemovableProvider): boolean {
  if (id === 'gemini') return true; // its key is only in the secrets store
  const configPath = configFilePath(config);
  if (!configPath) return true;
  try {
    if (!fs.existsSync(configPath)) return true;
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { providers?: Record<string, Record<string, unknown>> };
    raw.providers ??= {};
    const entry = (raw.providers[id] ??= {});
    if (id !== 'ollama') entry.apiKey = '';
    entry.baseUrl = '';
    atomicWriteJson(configPath, raw);
    return true;
  } catch (e) {
    log.error({ provider: id, err: e instanceof Error ? e.message : String(e) }, 'Failed to remove provider credentials from config.json');
    return false;
  }
}

export const registerSystemRoutes: FastifyPluginAsync<{ providerRegistry?: ProviderRegistry; secretsStore?: SecretsStore }> = async (app, opts) => {
  const providerRegistry = opts?.providerRegistry;
  const secretsStore = opts?.secretsStore;
  // GET /api/v1/admin/system — system info
  app.get('/api/v1/admin/system', { preHandler: [requireRole('admin')] }, async (request) => {
    const config = getConfig(request);
    const stateDir = config._stateDir || '';
    const mem = process.memoryUsage();
    const osMem = { total: os.totalmem(), free: os.freemem() };

    return {
      uptime: process.uptime(),
      startedAt: new Date(startTime).toISOString(),
      nodeVersion: process.version,
      platform: `${os.platform()} ${os.arch()}`,
      hostname: os.hostname(),
      cpus: os.cpus().length,
      memory: {
        rss: mem.rss,
        heapUsed: mem.heapUsed,
        heapTotal: mem.heapTotal,
        external: mem.external,
        rssFormatted: formatBytes(mem.rss),
        heapUsedFormatted: formatBytes(mem.heapUsed),
      },
      osMemory: {
        total: osMem.total,
        free: osMem.free,
        used: osMem.total - osMem.free,
        totalFormatted: formatBytes(osMem.total),
        freeFormatted: formatBytes(osMem.free),
      },
      stateDir,
      workspace: config.agent.workspace,
      pid: process.pid,
    };
  });

  // GET /api/v1/admin/doctor — run diagnostic checks
  app.get('/api/v1/admin/doctor', { preHandler: [requireRole('admin')] }, async (request) => {
    const config = getConfig(request);
    const stateDir = config._stateDir || '';
    const checks: { name: string; status: string; message: string }[] = [];

    // 1. Check Anthropic connectivity (API key only — OAuth goes through Kairo Premium)
    const anthropicKey = secretsStore?.get('providers.anthropic', 'apiKey') || config.providers.anthropic?.apiKey;
    if (anthropicKey) {
      try {
        const headers: Record<string, string> = {
          'anthropic-version': ANTHROPIC_API_VERSION,
          'content-type': 'application/json',
          'x-api-key': anthropicKey,
        };
        const authLabel = 'API Key';
        const resp = await fetch(
          `${resolveProviderEndpoint('anthropic', config, secretsStore).baseUrl}/v1/models?limit=1`,
          { headers, redirect: 'error', signal: AbortSignal.timeout(10000) },
        );
        if (resp.ok) {
          checks.push({ name: 'Anthropic API', status: 'ok', message: `Connected (${authLabel})` });
        } else if (resp.status === 401) {
          checks.push({ name: 'Anthropic API', status: 'error', message: `Invalid ${authLabel} (401)` });
        } else if (resp.status === 429) {
          checks.push({ name: 'Anthropic API', status: 'warn', message: `Rate limited (429) — ${authLabel} is valid` });
        } else {
          checks.push({ name: 'Anthropic API', status: 'error', message: `HTTP ${resp.status} (${authLabel})` });
        }
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        checks.push({ name: 'Anthropic API', status: 'error', message: `Connection failed: ${msg}` });
      }
    } else {
      checks.push({ name: 'Anthropic API', status: 'skip', message: 'No API key or OAuth token configured' });
    }

    // 2. Check OpenAI connectivity (check secrets store + config)
    const openaiKey = secretsStore?.get('providers.openai', 'apiKey') || config.providers.openai?.apiKey;
    const openaiEndpoint = resolveProviderEndpoint('openai', config, secretsStore);
    const openaiModelsUrl = `${openaiEndpoint.baseUrl}/models`;
    const openaiLabel = openaiEndpoint.official ? 'OpenAI API' : `OpenAI-Compatible API (${openaiEndpoint.host})`;
    if (openaiKey || openaiEndpoint.custom) {
      try {
        const headers: Record<string, string> = {};
        if (openaiKey) headers.Authorization = `Bearer ${openaiKey}`;
        const resp = await fetch(openaiModelsUrl, {
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(10000),
        });
        if (resp.ok) {
          checks.push({ name: openaiLabel, status: 'ok', message: 'Connected' });
        } else if (resp.status === 401) {
          checks.push({ name: openaiLabel, status: 'error', message: 'Invalid API key (401)' });
        } else {
          checks.push({ name: openaiLabel, status: 'error', message: `HTTP ${resp.status}` });
        }
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        checks.push({ name: openaiLabel, status: 'error', message: `Connection failed: ${msg}` });
      }
    } else {
      checks.push({ name: 'OpenAI API', status: 'skip', message: 'No API key or base URL configured' });
    }

    checks.push(await geminiDoctorCheck(secretsStore));

    // 3. Check Ollama connectivity
    try {
      const ollamaUrl = secretsStore?.get('providers.ollama', 'baseUrl') || config.providers.ollama?.baseUrl || 'http://localhost:11434';
      const resp = await fetch(ollamaUrl + '/api/tags', {
        signal: AbortSignal.timeout(5000),
      });
      if (resp.ok) {
        const data = (await resp.json()) as { models?: { name: string }[] };
        const models = (data.models || []).map((m) => m.name);
        checks.push({
          name: 'Ollama',
          status: 'ok',
          message: `Connected — ${models.length} model(s): ${models.slice(0, 5).join(', ')}`,
        });
      } else {
        checks.push({ name: 'Ollama', status: 'error', message: `HTTP ${resp.status}` });
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      checks.push({ name: 'Ollama', status: 'warn', message: `Not reachable: ${msg.split('\n')[0]}` });
    }

    // 4. Check Kairo Premium
    if (config.providers?.kairoPremium?.enabled) {
      try {
        const { isKairoPremiumAvailable, testKairoPremiumConnection } = await import('../providers/kairo-premium.js');
        if (!await isKairoPremiumAvailable()) {
          checks.push({ name: 'Kairo Premium', status: 'error', message: 'Enterprise package not installed' });
        } else {
          const kAuthToken = secretsStore?.get('kairo.providers.anthropic', 'authToken') || '';
          const kMode = (config.providers.kairoPremium.mode || 'oauth') as 'oauth' | 'sdk';
          const result = await testKairoPremiumConnection({ authToken: kAuthToken, mode: kMode });
          if (result.success) {
            const configuredModel = config.model?.primary || config.providers?.kairoPremium?.defaultModel || 'unknown';
            checks.push({ name: 'Kairo Premium', status: 'ok', message: `Connected (${kMode}) — ${configuredModel}` });
          } else {
            checks.push({ name: 'Kairo Premium', status: 'error', message: result.error || 'Connection failed' });
          }
        }
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        checks.push({ name: 'Kairo Premium', status: 'error', message: `Check failed: ${msg}` });
      }
    } else {
      checks.push({ name: 'Kairo Premium', status: 'skip', message: 'Not enabled' });
    }

    // 5. Check Telegram (renumbered from 4)
    if (config.channels.telegram?.enabled) {
      const tgBotToken = secretsStore?.get('channels.telegram', 'botToken') || config.channels.telegram?.botToken;
      if (tgBotToken && !tgBotToken.startsWith('${')) {
        try {
          const resp = await fetch(
            `https://api.telegram.org/bot${tgBotToken}/getMe`,
            { signal: AbortSignal.timeout(5000) },
          );
          if (resp.ok) {
            const data = (await resp.json()) as { result?: { username?: string } };
            checks.push({
              name: 'Telegram Bot',
              status: 'ok',
              message: `Connected as @${data.result?.username || '?'}`,
            });
          } else {
            checks.push({ name: 'Telegram Bot', status: 'error', message: `HTTP ${resp.status} — invalid token?` });
          }
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          checks.push({ name: 'Telegram Bot', status: 'error', message: `Connection failed: ${msg}` });
        }
      } else {
        checks.push({ name: 'Telegram Bot', status: 'error', message: 'Enabled but no bot token set' });
      }
    } else {
      checks.push({ name: 'Telegram Bot', status: 'skip', message: 'Not enabled' });
    }

    // 5. Check disk space
    try {
      const stats = fs.statfsSync(stateDir || '/tmp');
      const freeGB = (stats.bfree * stats.bsize) / 1024 ** 3;
      const totalGB = (stats.blocks * stats.bsize) / 1024 ** 3;
      const usedPct = ((1 - stats.bfree / stats.blocks) * 100).toFixed(1);
      if (freeGB < 1) {
        checks.push({
          name: 'Disk Space',
          status: 'error',
          message: `Low: ${freeGB.toFixed(2)} GB free (${usedPct}% used)`,
        });
      } else {
        checks.push({
          name: 'Disk Space',
          status: 'ok',
          message: `${freeGB.toFixed(1)} GB free of ${totalGB.toFixed(1)} GB (${usedPct}% used)`,
        });
      }
    } catch {
      checks.push({ name: 'Disk Space', status: 'skip', message: 'Could not check' });
    }

    // 6. State directory writable
    try {
      const testFile = path.join(stateDir || '/tmp', '.write-test-' + Date.now());
      fs.writeFileSync(testFile, 'test');
      fs.unlinkSync(testFile);
      checks.push({ name: 'State Directory', status: 'ok', message: `Writable: ${stateDir}` });
    } catch {
      checks.push({ name: 'State Directory', status: 'error', message: `Not writable: ${stateDir}` });
    }

    const allOk = checks.every((c) => c.status === 'ok' || c.status === 'skip');
    const hasErrors = checks.some((c) => c.status === 'error');

    return {
      overall: hasErrors ? 'unhealthy' : allOk ? 'healthy' : 'degraded',
      checks,
      timestamp: new Date().toISOString(),
    };
  });

  // POST /api/v1/admin/providers/test — test provider credentials
  app.post(
    '/api/v1/admin/providers/test',
    { preHandler: [requireRole('admin')] },
    async (request, reply) => {
      const config = getConfig(request);
      const {
        provider,
        apiKey: reqApiKey,
        authToken: reqAuthToken,
        baseUrl,
        useExisting,
      } = request.body as {
        provider?: string;
        apiKey?: string;
        authToken?: string;
        baseUrl?: string;
        useExisting?: boolean;
      };

      if (!provider) {
        return reply.code(400).send({ error: 'Missing provider' });
      }
      if ([reqApiKey, reqAuthToken, baseUrl].some(v => v !== undefined && typeof v !== 'string')) {
        return reply.code(400).send({ error: 'apiKey, baseUrl and authToken must be strings' });
      }

      // A saved key may only be tested against its saved address.
      // '' means the official API, the same as when saving credentials.
      if ((provider === 'openai' || provider === 'anthropic') && baseUrl !== undefined && !reqApiKey
        && !sameDestination(provider, baseUrl, savedBaseUrl(provider, config, secretsStore))) {
        return reply.code(400).send({ error: 'Enter the API key to test a different Base URL' });
      }

      const apiKey =
        reqApiKey ||
        (useExisting && provider === 'anthropic' ? (secretsStore?.get('providers.anthropic', 'apiKey') || config.providers.anthropic?.apiKey) : null) ||
        (useExisting && provider === 'openai' ? (secretsStore?.get('providers.openai', 'apiKey') || config.providers.openai?.apiKey) : null) ||
        reqApiKey;

      if (provider === 'anthropic') {
        if (!apiKey) return reply.code(400).send({ error: 'No API key provided. For OAuth, use the Kairo Premium test.' });

        const headers: Record<string, string> = {
          'anthropic-version': ANTHROPIC_API_VERSION,
          'content-type': 'application/json',
          'x-api-key': apiKey,
        };

        const endpoint = baseUrl !== undefined ? describeBaseUrl('anthropic', baseUrl) : resolveProviderEndpoint('anthropic', config, secretsStore);
        let models: { id: string; name: string; created?: string; capabilities?: unknown }[] = [];
        try {
          const modelsResp = await fetch(
            `${endpoint.baseUrl}/v1/models?limit=100`,
            { headers, redirect: 'error', signal: AbortSignal.timeout(10000) },
          );
          if (modelsResp.ok) {
            const data = (await modelsResp.json()) as {
              data?: { id: string; display_name?: string; created_at?: string }[];
            };
            models = (data.data || []).map((m) => ({
              id: m.id,
              name: m.display_name || m.id,
              created: m.created_at,
              capabilities: getModelCapabilities(m.id, config),
            }));
          }
        } catch {
          /* models listing not available */
        }

        if (models.length === 0) {
          return { success: false, endpoint, error: `Could not list models from ${endpoint.host} — check credentials` };
        }

        const keyVerified = await listingNeedsKey(
          `${endpoint.baseUrl}/v1/models?limit=100`, { 'anthropic-version': ANTHROPIC_API_VERSION }, endpoint,
        );
        return {
          success: true,
          endpoint,
          keyVerified,
          authType: 'api-key',
          models: models.sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id)),
        };
      } else if (provider === 'openai') {
        const endpoint = baseUrl !== undefined ? describeBaseUrl('openai', baseUrl) : resolveProviderEndpoint('openai', config, secretsStore);
        const testModelsUrl = `${endpoint.baseUrl}/models`;
        if (!apiKey && !endpoint.custom) return reply.code(400).send({ error: 'No API key or base URL provided' });
        const headers: Record<string, string> = {};
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
        const resp = await fetch(testModelsUrl, {
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(PROVIDER_TEST_TIMEOUT_MS),
        });
        if (!resp.ok) {
          return { success: false, endpoint, error: `HTTP ${resp.status} from ${endpoint.host} — invalid key or unreachable endpoint?` };
        }
        const data = (await resp.json()) as { data?: { id: string }[] };
        const keyVerified = !!apiKey && await listingNeedsKey(testModelsUrl, {}, endpoint);
        const isCustomEndpoint = !endpoint.official;
        const seen = new Set<string>();
        const chatModels = (data.data || [])
          .filter((m) => {
            if (seen.has(m.id)) return false;
            seen.add(m.id);
            if (isOpenAIImageModelId(m.id)) return false;
            return isCustomEndpoint ||
              m.id.includes('gpt') ||
              m.id.includes('o1') ||
              m.id.includes('o3') ||
              m.id.includes('o4');
          })
          .map((m) => ({ id: m.id, name: m.id, capabilities: getModelCapabilities(m.id, config) }))
          .sort((a, b) => a.id.localeCompare(b.id));
        return { success: true, models: chatModels, endpoint, keyVerified };
      } else if (provider === 'ollama') {
        const url = baseUrl
          || (useExisting ? (secretsStore?.get('providers.ollama', 'baseUrl') || config.providers?.ollama?.baseUrl) : null)
          || 'http://localhost:11434';
        const resp = await fetch(url + '/api/tags', {
          signal: AbortSignal.timeout(5000),
        });
        if (!resp.ok) {
          return { success: false, error: `HTTP ${resp.status}` };
        }
        const data = (await resp.json()) as { models?: { name: string }[] };
        const modelList = (data.models || []).slice(0, 30);

        // Auto-discover capabilities via /api/show for each model
        const models = await Promise.all(modelList.map(async (m) => {
          const fallback = getModelCapabilities(m.name, config);
          try {
            const showResp = await fetch(url + '/api/show', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ name: m.name }),
              signal: AbortSignal.timeout(3000),
            });
            if (showResp.ok) {
              const info = await showResp.json() as {
                model_info?: Record<string, unknown>;
                capabilities?: string[];
              };
              const caps = info.capabilities || [];
              // Extract context_length from model_info (key varies by architecture)
              let contextWindow = fallback.contextWindow;
              if (info.model_info) {
                for (const [key, val] of Object.entries(info.model_info)) {
                  if (key.endsWith('.context_length') && typeof val === 'number') {
                    contextWindow = val;
                    break;
                  }
                }
              }
              return {
                id: m.name,
                name: m.name,
                capabilities: {
                  ...fallback,
                  contextWindow,
                  supportsVision: caps.includes('vision'),
                  supportsToolCalling: caps.includes('tools'),
                  provider: 'ollama',
                },
              };
            }
          } catch { /* fall back to registry defaults */ }
          return { id: m.name, name: m.name, capabilities: fallback };
        }));
        return { success: true, models };
      } else if (provider === 'kairo-premium') {
        // Test Kairo Premium via @bsigma-ai/kairo-enterprise package
        const { isKairoPremiumAvailable, testKairoPremiumConnection } = await import('../providers/kairo-premium.js');
        if (!await isKairoPremiumAvailable()) {
          return { success: false, error: 'Kairo Enterprise package not installed.' };
        }
        const kAuthToken = secretsStore?.get('kairo.providers.anthropic', 'authToken') || reqAuthToken || '';
        const kMethod = (config.providers?.kairoPremium?.mode || 'oauth') as 'oauth' | 'sdk';
        if (!kAuthToken && kMethod === 'oauth') return { success: false, error: 'No auth token configured' };

        const { listKairoPremiumModels } = await import('../providers/kairo-premium.js');
        const result = await testKairoPremiumConnection({ authToken: kAuthToken, mode: kMethod });
        if (result.success) {
          // Fetch models using OAuth token if available (works for both modes — same account)
          const tokenForModels = secretsStore?.get('kairo.providers.anthropic', 'authToken') || '';
          if (tokenForModels) {
            const apiModels = await listKairoPremiumModels(tokenForModels);
            if (apiModels.length > 0) {
              return {
                ...result,
                authType: kMethod,
                models: apiModels.map(m => ({ id: m.id, name: m.displayName })),
              };
            }
          }
          // No OAuth token (SDK-only user) — show the tested model at minimum
          if (result.model) {
            return { ...result, authType: kMethod, models: [{ id: result.model, name: result.model }] };
          }
        }
        return { ...result, authType: kMethod };
      } else if (provider === 'gemini') {
        if (baseUrl !== undefined) return reply.code(400).send({ error: GEMINI_NO_ADDRESS });
        const key = reqApiKey?.trim() || (useExisting ? savedGeminiKey(secretsStore) : '');
        if (!key) return reply.code(400).send({ error: 'No API key provided' });
        try {
          return { success: true, keyVerified: true, authType: 'api-key', models: await geminiChatModels(key, config) };
        } catch (e) {
          return { success: false, error: geminiErrorText(e) };
        }
      } else {
        return reply.code(400).send({ error: `Unknown provider: ${provider}` });
      }
    },
  );

  /** Key presence and the address requests go to (no credential values). */
  function keyedProviderStatus(id: KeyedProviderId, config: ReturnType<typeof getConfig>) {
    const hasApiKey = savedApiKey(id, config, secretsStore) !== '';
    const endpoint = resolveProviderEndpoint(id, config, secretsStore);
    return { hasApiKey, configured: hasApiKey, endpoint };
  }

  /** Ollama has no key; its saved server address is shown so the form can start from it. */
  function ollamaStatus(config: ReturnType<typeof getConfig>) {
    const baseUrl = usable(secretsStore?.get('providers.ollama', 'baseUrl')) || usable(config.providers?.ollama?.baseUrl);
    return { hasBaseUrl: baseUrl !== '', configured: baseUrl !== '', baseUrl };
  }

  // GET /api/v1/admin/providers/status — credential status for each provider
  app.get('/api/v1/admin/providers/status', { preHandler: [requireRole('admin')] }, async (request) => {
    const config = getConfig(request);
    const hasVal = (v: unknown) => typeof v === 'string' && v !== '' && !v.startsWith('${');

    const { isKairoPremiumAvailable } = await import('../providers/kairo-premium.js');
    const premiumAvailable = await isKairoPremiumAvailable();
    return {
      anthropic: keyedProviderStatus('anthropic', config),
      openai: keyedProviderStatus('openai', config),
      ollama: ollamaStatus(config),
      gemini: { hasApiKey: savedGeminiKey(secretsStore) !== '', configured: savedGeminiKey(secretsStore) !== '' },
      kairoPremium: {
        available: premiumAvailable,
        hasAuthToken: hasVal(secretsStore?.get('kairo.providers.anthropic', 'authToken')),
        configured: (config.providers?.kairoPremium?.mode || 'oauth') === 'sdk'
          || hasVal(secretsStore?.get('kairo.providers.anthropic', 'authToken')),
        enabled: config.providers?.kairoPremium?.enabled ?? false,
        mode: config.providers?.kairoPremium?.mode || 'oauth',
      },
    };
  });

  // PATCH /api/v1/admin/providers/:id/credentials — save provider secrets
  app.patch('/api/v1/admin/providers/:id/credentials', { preHandler: [requireRole('admin')] }, async (request, reply) => {
    const config = getConfig(request);
    const { id } = request.params as { id: string };
    const body = request.body as { apiKey?: string; authToken?: string; baseUrl?: string };

    const knownProviders = ['anthropic', 'openai', 'ollama', 'kairo-premium', 'gemini'];
    if (!knownProviders.includes(id)) {
      return reply.code(400).send({ error: `Unknown provider: ${id}` });
    }

    if (!secretsStore) {
      return reply.code(500).send({ error: 'Secrets store not available' });
    }

    if (!body || typeof body !== 'object'
      || [body.apiKey, body.baseUrl, body.authToken].some(v => v !== undefined && typeof v !== 'string')) {
      return reply.code(400).send({ error: 'apiKey, baseUrl and authToken must be strings' });
    }

    // Clearing goes through DELETE, which checks that no model still needs the provider.
    const clearsKey = (id === 'openai' || id === 'anthropic' || id === 'gemini') && typeof body.apiKey === 'string' && body.apiKey.trim() === '';
    const clearsOllama = id === 'ollama' && typeof body.baseUrl === 'string' && body.baseUrl.trim() === '';
    if (clearsKey || clearsOllama) {
      return reply.code(400).send({ error: `Use Remove ${clearsOllama ? 'address' : 'key'} to clear saved credentials` });
    }

    if (id === 'openai' && newOpenAICustomAddress(body.baseUrl, config, secretsStore)) {
      return reply.code(400).send({ error: 'Add other OpenAI-compatible services under OpenAI-compatible endpoints; this card is for the OpenAI API.' });
    }
    if (id === 'openai' || id === 'anthropic') {
      const problem = credentialChangeError(id, body, savedBaseUrl(id, config, secretsStore));
      if (problem) return reply.code(400).send({ error: problem });
    }

    if (id === 'gemini') {
      const problem = await withProviderLock(async () => {
        const found = await geminiKeyProblem(body);
        if (!found) secretsStore.set(GEMINI_SECRETS_NAMESPACE, 'apiKey', body.apiKey!.trim());
        return found;
      });
      if (problem) return reply.code(400).send({ error: problem });
    }

    const namespace = `providers.${id}`;
    let changed = false;

    if (id === 'anthropic' || id === 'openai') {
      // Key and address are saved in one write so a key is never stored paired
      // with an address it was not entered for. Choosing the official API stores
      // its address explicitly so an older config or environment address cannot
      // take over. (Anthropic OAuth goes through Kairo Premium.)
      const pair: Record<string, string> = {};
      if (body.apiKey !== undefined) pair.apiKey = body.apiKey.trim();
      if (body.baseUrl !== undefined) pair.baseUrl = storedBaseUrl(id, body.baseUrl);
      if (Object.keys(pair).length > 0) {
        secretsStore.setAll(namespace, pair);
        changed = true;
      }
    } else if (id === 'ollama') {
      if (body.baseUrl !== undefined) {
        secretsStore.set(namespace, 'baseUrl', body.baseUrl || '');
        changed = true;
      }
    } else if (id === 'gemini') {
      changed = true; // saved above, after the key was checked
    } else if (id === 'kairo-premium') {
      const kairoPremiumBody = body as { authToken?: string; licenseKey?: string };
      if (kairoPremiumBody.authToken !== undefined) {
        secretsStore.set('kairo.providers.anthropic', 'authToken', kairoPremiumBody.authToken || '');
        changed = true;
      }
      // Auto-enable/disable based on credential state
      const hasToken = !!secretsStore.get('kairo.providers.anthropic', 'authToken');
      const mode = config.providers?.kairoPremium?.mode || 'oauth';
      if (config.providers.kairoPremium) {
        const shouldEnable = mode === 'sdk' || hasToken;
        config.providers.kairoPremium.enabled = shouldEnable;
        // Persist enabled state to disk so it survives restarts
        try {
          const stateDir = config._stateDir;
          if (stateDir) {
            const configPath = path.join(stateDir, 'config.json');
            if (fs.existsSync(configPath)) {
              const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
              if (!raw.providers) raw.providers = {};
              if (!raw.providers.kairoPremium) raw.providers.kairoPremium = {};
              raw.providers.kairoPremium.enabled = shouldEnable;
              atomicWriteJson(configPath, raw);
            }
          }
        } catch { /* non-critical — config will be correct in memory */ }
      }
    }

    if (!changed) {
      return reply.code(400).send({ error: 'No credentials provided' });
    }

    // Update in-memory config
    const cfg = config.providers;
    if (id === 'anthropic' || id === 'openai') {
      if (body.apiKey !== undefined) cfg[id].apiKey = body.apiKey.trim();
      if (body.baseUrl !== undefined) cfg[id].baseUrl = storedBaseUrl(id, body.baseUrl);
    } else if (id === 'ollama' && body.baseUrl !== undefined) {
      cfg.ollama.baseUrl = body.baseUrl;
    }

    // Reinitialize provider registry
    if (providerRegistry) {
      await providerRegistry.reinitProviders();
    }

    // Refresh model capabilities in background (new credentials may access new models)
    import('../models/refresh.js').then(({ refreshModelCapabilities }) =>
      refreshModelCapabilities(config, secretsStore).catch(() => { /* non-critical */ })
    );

    return { success: true };
  });

  // DELETE /api/v1/admin/providers/:id/credentials — remove a saved key and/or address
  app.delete('/api/v1/admin/providers/:id/credentials', { preHandler: [requireRole('admin')] }, async (request, reply) => {
    const config = getConfig(request);
    const { id } = request.params as { id: string };
    if (!isRemovableProvider(id)) {
      return reply.code(400).send({ error: `Credentials cannot be removed for provider: ${id}` });
    }
    if (!secretsStore) {
      return reply.code(500).send({ error: 'Secrets store not available' });
    }
    const roles = modelRolesUsing(id, config);
    if (roles.length > 0) {
      return reply.code(409).send({ error: `Choose another ${roles.join(' and ')} model first; it uses this provider.` });
    }

    // The file goes first: if it cannot be updated nothing is changed, so the
    // admin is never told a key is gone while it would return on restart.
    if (!removeProviderCredentialsFromFile(config, id)) {
      return reply.code(500).send({ error: 'The configuration file could not be updated; nothing was removed.' });
    }
    // Gemini has no key or address in config, only the secrets-store key.
    const runtime = id === 'gemini' ? undefined : config.providers?.[id] as { apiKey?: string; baseUrl?: string } | undefined;
    if (id === 'ollama') {
      secretsStore.set('providers.ollama', 'baseUrl', '');
    } else if (id === 'gemini') {
      // Checked again under the lock: a role may have switched to Gemini while this waited.
      const usedBy = await withProviderLock(async () => {
        const current = modelRolesUsing(id, config);
        if (current.length === 0) secretsStore.set(GEMINI_SECRETS_NAMESPACE, 'apiKey', '');
        return current;
      });
      if (usedBy.length > 0) {
        return reply.code(409).send({ error: `Choose another ${usedBy.join(' and ')} model first; it uses this provider.` });
      }
    } else {
      secretsStore.setAll(`providers.${id}`, { apiKey: '', baseUrl: '' });
      if (runtime) runtime.apiKey = '';
    }
    if (runtime) runtime.baseUrl = '';

    if (providerRegistry) await providerRegistry.reinitProviders();
    return { success: true };
  });

  // PATCH /api/v1/admin/channels/:id/credentials — save channel secrets (bot tokens)
  app.patch('/api/v1/admin/channels/:id/credentials', { preHandler: [requireRole('admin')] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as { botToken?: string };

    if (!secretsStore) {
      return reply.code(500).send({ error: 'Secrets store not available' });
    }

    if (id === 'telegram') {
      if (!body.botToken) {
        return reply.code(400).send({ error: 'botToken is required' });
      }
      secretsStore.set('channels.telegram', 'botToken', body.botToken);
      return { success: true };
    }

    return reply.code(400).send({ error: `Unknown channel: ${id}. Supported: telegram` });
  });

  // PATCH /api/v1/admin/tools/email/credentials — save SMTP credentials
  app.patch('/api/v1/admin/tools/email/credentials', { preHandler: [requireRole('admin')] }, async (request, reply) => {
    const body = request.body as { user?: string; pass?: string };

    if (!secretsStore) {
      return reply.code(500).send({ error: 'Secrets store not available' });
    }

    if (!body.user && !body.pass) {
      return reply.code(400).send({ error: 'user or pass is required' });
    }

    if (body.user) secretsStore.set('tools.email', 'user', body.user);
    if (body.pass) secretsStore.set('tools.email', 'pass', body.pass);

    return { success: true };
  });

  // GET /api/v1/admin/tools/email/test — verify SMTP connection
  app.post('/api/v1/admin/tools/email/test', { preHandler: [requireRole('admin')] }, async (request) => {
    const config = getConfig(request);
    const emailConfig = config.tools?.email;
    const host = (emailConfig?.host as string) || '';
    const port = (emailConfig?.port as number) || 587;
    const secure = (emailConfig?.secure as boolean) || false;

    // Allow body to override for testing before save
    const body = (request.body as { user?: string; pass?: string }) || {};
    const user = body.user || secretsStore?.get('tools.email', 'user') || '';
    const pass = body.pass || secretsStore?.get('tools.email', 'pass') || '';

    if (!host) return { success: false, error: 'SMTP host not configured' };
    if (!user || !pass) return { success: false, error: 'SMTP credentials not set' };

    try {
      const nodemailer = await import('nodemailer');
      const transporter = nodemailer.default.createTransport({
        host, port, secure,
        auth: { user, pass },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
      });
      await transporter.verify();
      transporter.close();
      return { success: true };
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      return { success: false, error: message };
    }
  });

  // GET /api/v1/admin/model — current model configuration and capabilities
  app.get('/api/v1/admin/model', { preHandler: [requireRole('admin')] }, async (request) => {
    const config = getConfig(request);
    const primaryRef = config.model?.primary || 'anthropic/claude-sonnet-4-6';
    const fallbackRef = config.model?.fallback || '';

    function resolveModelInfo(ref: string) {
      const [providerName, ...modelParts] = ref.split('/');
      const modelId = modelParts.join('/') || providerName;
      const caps = getModelCapabilities(ref, config);
      return {
        id: ref,
        provider: caps.provider !== 'unknown' ? caps.provider : providerName,
        modelId,
        capabilities: {
          contextWindow: caps.contextWindow,
          maxOutputTokens: caps.maxOutputTokens,
          supportsVision: caps.supportsVision,
          supportsToolCalling: caps.supportsToolCalling,
          supportsStreaming: caps.supportsStreaming,
          costPer1M: caps.costPer1M,
          timeoutMs: caps.timeoutMs,
        },
      };
    }

    return {
      primary: resolveModelInfo(primaryRef),
      fallback: fallbackRef ? resolveModelInfo(fallbackRef) : null,
    };
  });

  // PATCH /api/v1/admin/models/capabilities — save capability overrides for a model
  app.patch('/api/v1/admin/models/capabilities', { preHandler: [requireRole('admin')] }, async (request, reply) => {
    const config = getConfig(request);
    const stateDir = config._stateDir || '';
    const body = request.body as {
      modelId: string;
      capabilities: Partial<{
        contextWindow: number;
        maxOutputTokens: number;
        supportsVision: boolean;
        supportsToolCalling: boolean;
        supportsStreaming: boolean;
        timeoutMs: number;
        costPer1M: TokenRates | null;
        provider: string;
      }>;
    };

    if (!body.modelId || !body.capabilities) {
      return reply.code(400).send({ error: 'modelId and capabilities are required' });
    }
    const cost = body.capabilities.costPer1M;
    if (cost != null && (typeof cost !== 'object' || !validTokenRates(cost) || cost.input === undefined || cost.output === undefined)) {
      return reply.code(400).send({ error: 'Prices must be non-negative numbers' });
    }

    // Read raw config from disk to avoid saving resolved env vars
    const configPath = path.join(stateDir, 'config.json');
    let rawConfig: Record<string, unknown>;
    try {
      rawConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch {
      return reply.code(500).send({ error: 'Failed to read config file' });
    }

    // Compatible endpoint models are saved in their endpoint's own map.
    if (!rawConfig.models) rawConfig.models = {};
    const fileEntry = capabilityLocation(rawConfig.models as Record<string, never>, body.modelId, config, body.capabilities.provider);
    // The price editor saves input/output only; keep explicit cache rates
    // saved earlier while the input price is unchanged.
    const update = { ...body.capabilities };
    const existingCost = fileEntry.map[fileEntry.key]?.costPer1M as TokenRates | null | undefined;
    if (update.costPer1M && existingCost) update.costPer1M = inheritCacheRates(update.costPer1M, existingCost);
    fileEntry.map[fileEntry.key] = { ...(fileEntry.map[fileEntry.key] || {}), ...update, source: 'manual' };

    // Write back
    try {
      atomicWriteJson(configPath, rawConfig);
    } catch {
      return reply.code(500).send({ error: 'Failed to write config file' });
    }

    // Update in-memory config
    if (!config.models) (config as any).models = { capabilities: {} };
    const memoryEntry = capabilityLocation(config.models, body.modelId, config, body.capabilities.provider);
    memoryEntry.map[memoryEntry.key] = { ...(memoryEntry.map[memoryEntry.key] || {}), ...update, source: 'manual' };

    return { success: true, modelId: body.modelId, capabilities: fileEntry.map[fileEntry.key] };
  });

  // POST /api/v1/admin/models/refresh — auto-fetch capabilities from all provider APIs
  app.post('/api/v1/admin/models/refresh', { preHandler: [requireRole('admin')] }, async (request) => {
    const config = getConfig(request);
    const { refreshModelCapabilities } = await import('../models/refresh.js');
    const result = await refreshModelCapabilities(config, secretsStore);
    return { success: true, ...result, capabilities: displayCapabilities(config) };
  });

  // GET /api/v1/admin/models/capabilities — get all model capabilities
  app.get('/api/v1/admin/models/capabilities', { preHandler: [requireRole('admin')] }, async (request) => {
    const config = getConfig(request);
    return { capabilities: displayCapabilities(config) };
  });

  // ── Export/Import state directory ──────────────────────

  // GET /api/v1/admin/export — download state directory as tar.gz
  app.get('/api/v1/admin/export', { preHandler: [requireRole('admin')] }, async (request, reply) => {
    const config = getConfig(request);
    const db = (request as unknown as { ctx: { db: { pragma: (s: string) => unknown } } }).ctx.db;
    const stateDir = config._stateDir || '';

    if (!stateDir || !fs.existsSync(stateDir)) {
      return reply.code(500).send({ error: 'State directory not found' });
    }

    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);
    const tmpFile = path.join(os.tmpdir(), `kairo-export-${Date.now()}.tar.gz`);

    try {
      // Flush WAL to main DB file before export so no data is lost
      try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* non-critical */ }

      await execFileAsync('tar', [
        '-czf', tmpFile, '-C', stateDir,
        '--exclude', '*.sqlite-wal', '--exclude', '*.sqlite-shm',
        '--exclude', 'logs', '--exclude', 'lost+found',
        '.',
      ], { timeout: 30_000 });

      const stream = fs.createReadStream(tmpFile);
      const stat = fs.statSync(tmpFile);

      reply
        .header('Content-Type', 'application/gzip')
        .header('Content-Disposition', `attachment; filename="kairo-export-${new Date().toISOString().slice(0, 10)}.tar.gz"`)
        .header('Content-Length', stat.size);

      stream.on('end', () => { try { fs.unlinkSync(tmpFile); } catch {} });
      stream.on('error', () => { try { fs.unlinkSync(tmpFile); } catch {} });

      return reply.send(stream);
    } catch (e: unknown) {
      try { fs.unlinkSync(tmpFile); } catch {}
      const message = e instanceof Error ? e.message : String(e);
      return reply.code(500).send({ error: `Export failed: ${message}` });
    }
  });

  // POST /api/v1/admin/import — upload and restore state directory from tar.gz
  app.post('/api/v1/admin/import', { preHandler: [requireRole('admin')] }, async (request, reply) => {
    const config = getConfig(request);
    const stateDir = config._stateDir || '';

    if (!stateDir) {
      return reply.code(500).send({ error: 'State directory not configured' });
    }

    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);
    const tmpFile = path.join(os.tmpdir(), `kairo-import-${Date.now()}.tar.gz`);

    try {
      const data = await request.file();
      if (!data) {
        return reply.code(400).send({ error: 'No file uploaded' });
      }

      const writable = fs.createWriteStream(tmpFile);
      for await (const chunk of data.file) {
        writable.write(chunk);
      }
      await new Promise<void>((resolve, reject) => {
        writable.end(() => resolve());
        writable.on('error', reject);
      });

      // Verify it's a valid tar.gz and check for path traversal
      try {
        const { stdout } = await execFileAsync('tar', ['-tzf', tmpFile], { timeout: 10_000 });
        const entries = stdout.split('\n').filter(Boolean);
        const hasTraversal = entries.some(e => e.startsWith('/') || e.includes('..'));
        if (hasTraversal) {
          fs.unlinkSync(tmpFile);
          return reply.code(400).send({ error: 'Archive contains unsafe paths (absolute or ..). Rejected.' });
        }
      } catch {
        try { fs.unlinkSync(tmpFile); } catch {}
        return reply.code(400).send({ error: 'Invalid archive. Must be a .tar.gz file.' });
      }

      // Extract to a temporary staging directory first to avoid overwriting the live DB
      const stagingDir = path.join(os.tmpdir(), `kairo-staging-${Date.now()}`);
      fs.mkdirSync(stagingDir, { recursive: true });

      try {
        await execFileAsync('tar', ['-xzf', tmpFile, '--no-same-owner', '-C', stagingDir], { timeout: 30_000 });
      } catch (_extractErr) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        fs.unlinkSync(tmpFile);
        return reply.code(400).send({ error: 'Failed to extract archive to staging directory' });
      }

      // Backup current state before overwriting
      const backupFile = path.join(os.tmpdir(), `kairo-backup-${Date.now()}.tar.gz`);
      try {
        await execFileAsync('tar', ['-czf', backupFile, '-C', stateDir, '.'], { timeout: 30_000 });
      } catch { /* backup is best-effort */ }

      // Copy staged files into stateDir (DB file is overwritten only after staging succeeds)
      fs.mkdirSync(stateDir, { recursive: true });
      await execFileAsync('cp', ['-a', `${stagingDir}/.`, stateDir], { timeout: 30_000 });

      // Set safe permissions on sensitive files
      for (const secFile of ['secrets.json', 'secrets.enc', 'master.key']) {
        const secPath = path.join(stateDir, secFile);
        if (fs.existsSync(secPath)) {
          fs.chmodSync(secPath, 0o600);
        }
      }

      // Re-encrypt imported secrets with this deployment's master key
      // This makes exports portable across deployments automatically
      const importedEncPath = path.join(stateDir, 'secrets.enc');
      const importedKeyPath = path.join(stateDir, 'master.key');
      let reEncrypted = false;

      if (fs.existsSync(importedEncPath)) {
        // Resolve THIS deployment's master key (env var first, then existing keyfile)
        const localKey = resolveMasterKey(stateDir);

        if (localKey) {
          // Try to decrypt with local key first (same deployment restore)
          const encStore = readEncryptedStore(importedEncPath);
          if (encStore) {
            let needsReEncrypt = false;
            try {
              decryptStore(encStore, localKey);
              // Local key works — no re-encryption needed (same-deployment restore)
            } catch {
              // Local key doesn't work — archive used a different key
              needsReEncrypt = true;
            }

            if (needsReEncrypt && fs.existsSync(importedKeyPath)) {
              // Decrypt with archive's key, re-encrypt with local key
              try {
                const archiveKey = fs.readFileSync(importedKeyPath);
                if (archiveKey.length === 32) {
                  const plainSecrets = decryptStore(encStore, archiveKey);
                  const reEncStore = encryptStore(plainSecrets, localKey);
                  writeEncryptedStore(importedEncPath, reEncStore);
                  reEncrypted = true;
                }
              } catch (reEncErr) {
                const msg = reEncErr instanceof Error ? reEncErr.message : String(reEncErr);
                console.error(`[import] Failed to re-encrypt secrets: ${msg}`);
              }
            }

            // Replace archive's master.key with this deployment's key
            if (reEncrypted && fs.existsSync(importedKeyPath)) {
              const archiveKeyBuf = fs.readFileSync(importedKeyPath);
              if (!localKey.every((b, i) => b === archiveKeyBuf[i]) || localKey.length !== archiveKeyBuf.length) {
                fs.unlinkSync(importedKeyPath);
                fs.writeFileSync(importedKeyPath, new Uint8Array(localKey.buffer, localKey.byteOffset, localKey.byteLength), { mode: 0o600 });
              }
            }
          }
        }
      }

      // Cleanup
      fs.rmSync(stagingDir, { recursive: true, force: true });
      fs.unlinkSync(tmpFile);

      return {
        success: true,
        message: reEncrypted
          ? 'Import complete. Secrets re-encrypted with this deployment\'s key. Restart to apply.'
          : 'Import complete. Restart the server to apply changes.',
        backup: backupFile,
      };
    } catch (e: unknown) {
      try { fs.unlinkSync(tmpFile); } catch {}
      const message = e instanceof Error ? e.message : String(e);
      return reply.code(500).send({ error: `Import failed: ${message}` });
    }
  });

  // GET /api/v1/admin/extension — download browser extension as ZIP
  app.get('/api/v1/admin/extension', { preHandler: [requireRole('admin')] }, async (_request, reply) => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);
    const extensionDir = path.resolve(process.cwd(), 'packages', 'extension');

    if (!fs.existsSync(path.join(extensionDir, 'manifest.json'))) {
      return reply.code(404).send({ error: 'Browser extension not bundled in this deployment' });
    }

    const tmpZip = path.join(os.tmpdir(), `kairoclaw-extension-${Date.now()}.zip`);
    try {
      await execFileAsync('zip', ['-r', tmpZip, '.', '-x', '*.DS_Store'], { cwd: extensionDir, timeout: 10_000 });
      const stream = fs.createReadStream(tmpZip);
      const stat = fs.statSync(tmpZip);

      stream.on('close', () => { try { fs.unlinkSync(tmpZip); } catch {} });

      return reply
        .header('Content-Type', 'application/zip')
        .header('Content-Disposition', 'attachment; filename="kairoclaw-browser-bridge.zip"')
        .header('Content-Length', stat.size)
        .send(stream);
    } catch {
      try { fs.unlinkSync(tmpZip); } catch {}
      return reply.code(500).send({ error: 'Failed to package extension' });
    }
  });
};
