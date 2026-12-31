/**
 * Auto-fetch model capabilities from provider APIs and persist to config.
 *
 * Called on: startup, provider reinit, manual refresh button.
 * Preserves entries with source: "manual" (admin edits).
 */

import fs from 'node:fs';
import path from 'node:path';
import type { GatewayConfig, ModelCapabilities } from '@agw/types';
import type { SecretsStore } from '../secrets/store.js';
import {
  parseAnthropicModels, parseOllamaModel, parseGeminiModels, mergeCapabilities, pruneUnlistedCapabilities, isOpenAIImageModelId,
  GEMINI_PROVIDER_ID,
} from '@agw/provider-bridge';
import { listGeminiModels, savedGeminiKey } from '../providers/gemini.js';
import { createModuleLogger } from '../observability/logger.js';
import { ANTHROPIC_API_VERSION } from '../constants.js';
import { resolveProviderEndpoint } from '../providers/endpoints.js';
import { fetchAllCompatibleModels } from '../providers/compatible-models.js';
import { withProviderLock } from '../providers/provider-lock.js';

const log = createModuleLogger('system');

/** A refresh queued behind other provider work and not started yet; later callers share it. */
let queuedRefresh: Promise<RefreshResult> | null = null;

interface RefreshResult {
  fetched: number;
  providers: string[];
}

/**
 * Fetch model capabilities from all configured providers and write to config.
 * Runs behind any provider change already in progress. A call made while a
 * refresh is running queues one more refresh (shared by every caller until it
 * starts), so the latest provider setup is always the one written.
 */
export function refreshModelCapabilities(
  config: GatewayConfig,
  secretsStore?: SecretsStore,
): Promise<RefreshResult> {
  if (queuedRefresh) return queuedRefresh;
  const refresh = withProviderLock(() => {
    queuedRefresh = null;
    return doRefresh(config, secretsStore);
  });
  queuedRefresh = refresh;
  return refresh;
}

async function doRefresh(
  config: GatewayConfig,
  secretsStore?: SecretsStore,
): Promise<RefreshResult> {
  const stateDir = config._stateDir;
  if (!stateDir) return { fetched: 0, providers: [] };

  const existing = config.models?.capabilities || {};
  let allFetched: Record<string, Partial<ModelCapabilities>> = {};
  const providers: string[] = [];
  /** Model ids from each provider whose list came back complete; only these providers are pruned. */
  const listings = new Map<string, Set<string>>();

  // 1. Anthropic (API key)
  const anthropicKey = secretsStore?.get('providers.anthropic', 'apiKey')
    || config.providers?.anthropic?.apiKey;
  if (anthropicKey && !anthropicKey.startsWith('${')) {
    try {
      const baseUrl = resolveProviderEndpoint('anthropic', config, secretsStore).baseUrl;
      const headers = { 'anthropic-version': ANTHROPIC_API_VERSION, 'x-api-key': anthropicKey };
      const allModels: Array<Record<string, unknown>> = [];
      let afterId: string | undefined;
      let complete = true;

      // Paginate through all models
      do {
        const url = `${baseUrl}/v1/models?limit=100${afterId ? `&after_id=${afterId}` : ''}`;
        const resp = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(15000) });
        if (!resp.ok) { complete = false; break; }
        const page = await resp.json() as { data?: Array<Record<string, unknown>>; has_more?: boolean; last_id?: string };
        allModels.push(...(page.data || []));
        afterId = page.has_more ? page.last_id as string : undefined;
      } while (afterId);

      if (allModels.length > 0) {
        const parsed = parseAnthropicModels({ data: allModels });
        allFetched = { ...allFetched, ...parsed };
        providers.push('anthropic');
        if (complete) listings.set('anthropic', new Set(Object.keys(parsed)));
        log.info({ count: Object.keys(parsed).length }, 'Fetched Anthropic model capabilities');
      }
    } catch (e) {
      log.warn({ err: (e as Error).message }, 'Failed to fetch Anthropic models');
    }
  }

  // 2. Kairo Premium (OAuth — same Anthropic models, reuse parseAnthropicModels)
  if (config.providers?.kairoPremium?.enabled && Object.keys(allFetched).length === 0) {
    const kAuthToken = secretsStore?.get('kairo.providers.anthropic', 'authToken') || '';
    if (kAuthToken) {
      try {
        const { listKairoPremiumModels } = await import('../providers/kairo-premium.js');
        const models = await listKairoPremiumModels(kAuthToken);
        if (models.length > 0) {
          // Convert to the same format parseAnthropicModels expects
          const apiFormat = models.map(m => ({
            id: m.id,
            display_name: m.displayName,
            max_input_tokens: m.maxInputTokens || 0,
            max_tokens: m.maxOutputTokens || 0,
            capabilities: m.capabilities || {},
          }));
          const parsed = parseAnthropicModels({ data: apiFormat });
          allFetched = { ...allFetched, ...parsed };
          providers.push('kairo-premium');
          // Kairo Premium lists the same Anthropic catalogue, filed under provider "anthropic".
          listings.set('anthropic', new Set(Object.keys(parsed)));
          log.info({ count: Object.keys(parsed).length }, 'Fetched Kairo Premium model capabilities');
        }
      } catch (e) {
        log.warn({ err: (e as Error).message }, 'Failed to fetch Kairo Premium models');
      }
    }
  }

  // 3. Ollama
  const ollamaUrl = secretsStore?.get('providers.ollama', 'baseUrl')
    || config.providers?.ollama?.baseUrl;
  if (ollamaUrl && !ollamaUrl.startsWith('${')) {
    try {
      const tagsResp = await fetch(ollamaUrl + '/api/tags', { signal: AbortSignal.timeout(5000) });
      if (tagsResp.ok) {
        const tagsData = await tagsResp.json() as { models?: Array<{ name: string }> };
        const modelNames = (tagsData.models || []).map(m => m.name);

        for (const name of modelNames) {
          try {
            const showResp = await fetch(ollamaUrl + '/api/show', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ name }),
              signal: AbortSignal.timeout(5000),
            });
            if (showResp.ok) {
              const showData = await showResp.json() as Record<string, unknown>;
              allFetched[name] = parseOllamaModel(name, showData);
            }
          } catch {
            // Individual model fetch failure — skip
          }
        }
        if (modelNames.length > 0) {
          providers.push('ollama');
          listings.set('ollama', new Set(modelNames));
        }
        log.info({ count: modelNames.length }, 'Fetched Ollama model capabilities');
      }
    } catch (e) {
      log.warn({ err: (e as Error).message }, 'Failed to fetch Ollama models');
    }
  }

  // 4. OpenAI / OpenAI-compatible (API returns no capabilities — just register model IDs)
  const openaiKey = secretsStore?.get('providers.openai', 'apiKey')
    || config.providers?.openai?.apiKey;
  const openaiEndpoint = resolveProviderEndpoint('openai', config, secretsStore);
  const openaiRefreshUrl = `${openaiEndpoint.baseUrl}/models`;
  const isCustomOpenai = !openaiEndpoint.official;
  if ((openaiKey && !openaiKey.startsWith('${')) || openaiEndpoint.custom) {
    try {
      const headers: Record<string, string> = {};
      if (openaiKey && !openaiKey.startsWith('${')) headers.Authorization = `Bearer ${openaiKey}`;
      const resp = await fetch(openaiRefreshUrl, {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      if (resp.ok) {
        const data = await resp.json() as { data?: Array<{ id: string }> };
        const chatModels = (data.data || [])
          .filter(m => !isOpenAIImageModelId(m.id) && (
            isCustomOpenai ||
            m.id.startsWith('gpt-') || m.id.startsWith('o1') ||
            m.id.startsWith('o3') || m.id.startsWith('o4')
          ));
        for (const m of chatModels) {
          if (!allFetched[m.id]) {
            allFetched[m.id] = {
              provider: 'openai',
              displayName: m.id,
              supportsVision: true,
              supportsToolCalling: true,
              supportsStreaming: true,
              source: 'auto' as const,
            };
          }
        }
        if (chatModels.length > 0) {
          providers.push('openai');
          listings.set('openai', new Set(chatModels.map(m => m.id)));
        }
        log.info({ count: chatModels.length }, 'Fetched OpenAI model list');
      }
    } catch (e) {
      log.warn({ err: (e as Error).message }, 'Failed to fetch OpenAI models');
    }
  }

  // 5. Gemini (chat models only; capabilities come from models.list).
  const geminiKey = savedGeminiKey(secretsStore);
  if (geminiKey) {
    try {
      const parsed = parseGeminiModels(await listGeminiModels(geminiKey));
      // Native Gemini describes its own models best, even if another provider listed the same id.
      Object.assign(allFetched, parsed);
      if (Object.keys(parsed).length > 0) {
        providers.push('gemini');
        listings.set(GEMINI_PROVIDER_ID, new Set(Object.keys(parsed)));
      }
      log.info({ count: Object.keys(parsed).length }, 'Fetched Gemini model list');
    } catch (e) {
      log.warn({ err: (e as Error).message }, 'Failed to fetch Gemini models');
    }
  }

  // 6. OpenAI-compatible endpoints, each kept in its own namespace.
  const compatibleFetched = await fetchAllCompatibleModels(config, secretsStore);
  providers.push(...Object.keys(compatibleFetched));
  const compatibleCount = Object.values(compatibleFetched).reduce((n, m) => n + Object.keys(m).length, 0);

  const fetched = Object.keys(allFetched).length + compatibleCount;
  if (fetched === 0) return { fetched: 0, providers };

  // Merge with existing (preserves manual entries), then drop models a provider no longer lists.
  let merged = mergeCapabilities(existing, allFetched);
  for (const [provider, ids] of listings) merged = pruneUnlistedCapabilities(merged, provider, ids);
  const mergedCompatible = { ...(config.models?.compatibleCapabilities ?? {}) };
  for (const [endpointId, models] of Object.entries(compatibleFetched)) {
    const endpointMerged = mergeCapabilities(mergedCompatible[endpointId] ?? {}, models);
    const listed = new Set(Object.keys(models));
    mergedCompatible[endpointId] = listed.size > 0 ? pruneUnlistedCapabilities(endpointMerged, endpointId, listed) : endpointMerged;
  }

  persistCapabilities(stateDir, merged, mergedCompatible);

  // Update in-memory config
  if (!config.models) (config as unknown as Record<string, unknown>).models = { capabilities: {} };
  config.models.capabilities = merged;
  config.models.compatibleCapabilities = mergedCompatible;

  log.info({ total: Object.keys(merged).length, fetched, providers }, 'Model capabilities refreshed');

  return { fetched, providers };
}

type CapabilityMap = Record<string, Partial<ModelCapabilities>>;

function persistCapabilities(stateDir: string, capabilities: CapabilityMap, compatible: Record<string, CapabilityMap>): void {
  try {
    const configPath = path.join(stateDir, 'config.json');
    if (!fs.existsSync(configPath)) return;
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (!raw.models) raw.models = {};
    raw.models.capabilities = capabilities;
    raw.models.compatibleCapabilities = compatible;
    fs.writeFileSync(configPath, JSON.stringify(raw, null, 2), { mode: 0o600 });
  } catch (e) {
    log.warn({ err: (e as Error).message }, 'Failed to persist model capabilities to config');
  }
}
