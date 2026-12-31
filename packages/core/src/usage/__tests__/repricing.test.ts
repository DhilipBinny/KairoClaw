import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { GatewayConfig } from '@agw/types';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { UsageRepository } from '../../db/repositories/usage.js';
import { priceUnpricedUsage } from '../repricing.js';

const TENANT = 'test-tenant';
const OTHER_TENANT = 'other-tenant';
const AT = '2026-12-30T09:00:00.000Z';
const PRICED_MODEL = 'kairo-premium/claude-opus-5-6';
let db: TestDb;
let repo: UsageRepository;

function configWith(capabilities: Record<string, unknown> = {}): GatewayConfig {
  return { models: { capabilities } } as unknown as GatewayConfig;
}

async function unpriced(model: string, tokens: { input?: number; output?: number; cacheRead?: number } = {}, tenantId = TENANT) {
  await repo.record({
    tenantId, model, provider: model.split('/')[0], inputTokens: tokens.input ?? 1_000_000,
    outputTokens: tokens.output ?? 0, cacheReadTokens: tokens.cacheRead ?? 0, priced: false, createdAt: AT,
  });
}

async function rows(): Promise<Array<{ model: string; tenant_id: string; cost_usd: number; priced: number }>> {
  return db.query('SELECT model, tenant_id, cost_usd, priced FROM usage_records ORDER BY id');
}

beforeEach(() => {
  db = createTestDb();
  repo = new UsageRepository(db as never);
});

afterEach(() => db.close());

describe('pricing unpriced usage', () => {
  it('leaves calls from a removed compatible endpoint unpriced', async () => {
    await unpriced('nvidia/gpt-4o-mini');

    const result = await priceUnpricedUsage(repo, configWith(), TENANT);

    expect([result.priced, result.modelsNeedingPrice]).toEqual([0, ['nvidia/gpt-4o-mini']]);
  });

  it('prices an unfamiliar provider by its exact-name price, not a shared bare-id price', async () => {
    await unpriced('nvidia/gpt-4o-mini', { input: 1_000_000 });
    const config = configWith({ 'gpt-4o-mini': { costPer1M: { input: 9, output: 9 } }, 'nvidia/gpt-4o-mini': { costPer1M: { input: 3, output: 6 } } });

    await priceUnpricedUsage(repo, config, TENANT);

    expect((await rows())[0]).toMatchObject({ cost_usd: 3, priced: 1 });
  });

  it('prices calls from a current compatible endpoint at its own price', async () => {
    await unpriced('nvidia/gpt-4o-mini', { input: 1_000_000 });
    const config = {
      providers: { compatible: [{ id: 'nvidia', name: 'NVIDIA' }] },
      models: { capabilities: {}, compatibleCapabilities: { nvidia: { 'gpt-4o-mini': { costPer1M: { input: 2, output: 4 } } } } },
    } as unknown as GatewayConfig;

    await priceUnpricedUsage(repo, config, TENANT);

    expect((await rows())[0]).toMatchObject({ cost_usd: 2, priced: 1 });
  });

  it('prices calls from their stored tokens at the current rates', async () => {
    await unpriced(PRICED_MODEL, { input: 1_000_000, output: 1_000_000 });

    const result = await priceUnpricedUsage(repo, configWith(), TENANT);

    expect(result).toEqual({ priced: 1, remaining: 0, modelsNeedingPrice: [], withoutTokens: 0 });
    expect((await rows())[0]).toMatchObject({ cost_usd: 24, priced: 1 });
  });

  it('prices cached input at the cache read rate', async () => {
    await unpriced(PRICED_MODEL, { input: 1_000_000, cacheRead: 1_000_000 });

    await priceUnpricedUsage(repo, configWith(), TENANT);

    expect((await rows())[0].cost_usd).toBeCloseTo(0.2);
  });

  it('leaves calls unpriced when their model still has no price', async () => {
    await unpriced('acme/mystery-model');

    const result = await priceUnpricedUsage(repo, configWith(), TENANT);

    expect(result).toEqual({ priced: 0, remaining: 1, modelsNeedingPrice: ['acme/mystery-model'], withoutTokens: 0 });
  });

  it('uses a price an admin set for the model', async () => {
    await unpriced('acme/mystery-model', { input: 2_000_000 });

    await priceUnpricedUsage(repo, configWith({ 'acme/mystery-model': { costPer1M: { input: 3, output: 6 } } }), TENANT);

    expect((await rows())[0]).toMatchObject({ cost_usd: 6, priced: 1 });
  });

  it('keeps calls without token counts unpriced', async () => {
    await unpriced(PRICED_MODEL, { input: 0, output: 0 });

    const result = await priceUnpricedUsage(repo, configWith(), TENANT);

    expect(result).toEqual({ priced: 0, remaining: 1, modelsNeedingPrice: [], withoutTokens: 1 });
  });

  it('never touches another workspace', async () => {
    await db.run(`INSERT INTO tenants (id, name, slug) VALUES (?, 'Other', 'other')`, [OTHER_TENANT]);
    await unpriced(PRICED_MODEL, {}, OTHER_TENANT);

    await priceUnpricedUsage(repo, configWith(), TENANT);

    expect((await rows())[0]).toMatchObject({ tenant_id: OTHER_TENANT, priced: 0 });
  });

  it('does not re-price image calls from tokens', async () => {
    await repo.record({
      tenantId: TENANT, model: PRICED_MODEL, provider: 'openai:image', operation: 'image',
      inputTokens: 1_000_000, outputTokens: 0, priced: false, createdAt: AT,
    });

    const result = await priceUnpricedUsage(repo, configWith(), TENANT);

    expect([result.priced, (await rows())[0].priced]).toEqual([0, 0]);
  });

  it('treats an unpriced local model as free', async () => {
    await unpriced('ollama/llama3');

    await priceUnpricedUsage(repo, configWith(), TENANT);

    expect((await rows())[0]).toMatchObject({ cost_usd: 0, priced: 1 });
  });
});
