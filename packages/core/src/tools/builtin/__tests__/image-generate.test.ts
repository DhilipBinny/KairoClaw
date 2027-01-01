import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestDb, type TestDb } from '../../../db/__tests__/test-db.js';
import { imageGenerateTools, parseArgs, capQuality } from '../image-generate.js';
import { IMAGE_GEN_DEFAULTS } from '../../../constants.js';
import { SessionRepository } from '../../../db/repositories/session.js';
import { UserRepository } from '../../../db/repositories/user.js';
import { IMAGE_REQUEST_TIMEOUT_MS } from '@agw/provider-bridge';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const KEY = 'sk-test-key';
const tool = imageGenerateTools[0]!;

let db: TestDb;
let workspace: string;

function ctx(overrides: Record<string, unknown> = {}) {
  return {
    db,
    tenantId: 'test-tenant',
    workspace,
    user: { id: 'user-1', role: 'user', elevated: true },
    scopeKey: 'user-1',
    session: { id: 'session-1' },
    config: {
      model: { primary: 'anthropic/claude-sonnet-4-6', fallback: '', image: 'openai/gpt-image-2.6-flare' },
      providers: { openai: { apiKey: '', baseUrl: '', defaultModel: 'gpt-4o' } },
      tools: { imageGeneration: { ...IMAGE_GEN_DEFAULTS } },
    },
    secretsStore: { get: (ns: string, key: string) => (ns === 'providers.openai' && key === 'apiKey' ? KEY : undefined) },
    ...overrides,
  };
}

function stubOpenAI(status = 200) {
  const body = status === 200
    ? { data: [{ b64_json: PNG.toString('base64') }], model: 'gpt-image-2.6-flare', usage: { input_tokens: 10, output_tokens: 1000 } }
    : { error: { message: `Incorrect API key provided: ${KEY}` } };
  const fn = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fn);
  return fn;
}

beforeEach(async () => {
  db = createTestDb();
  await db.run(`INSERT INTO users (id, tenant_id, name, role) VALUES ('user-1', 'test-tenant', 'U', 'user')`);
  await db.run(`INSERT INTO sessions (id, tenant_id, user_id) VALUES ('session-1', 'test-tenant', 'user-1')`);
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'image-gen-'));
});

afterEach(() => {
  vi.unstubAllGlobals();
  db.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('image_generate tool', () => {
  it('saves the image in the caller scope and returns it as media', async () => {
    stubOpenAI();
    const result = await tool.executor({ prompt: 'a lighthouse at dusk' }, ctx() as never) as Record<string, any>;
    expect(result.success).toBe(true);
    expect(result.path).toMatch(/^scopes\/user-1\/media\/image-\d+-[0-9a-f]{8}\.png$/);
    expect(fs.readFileSync(result._media[0].filePath)).toEqual(PNG);
  });

  it('records the cost as image usage for the user', async () => {
    stubOpenAI();
    await tool.executor({ prompt: 'a lighthouse' }, ctx() as never);
    const row = await db.get<{ provider: string; user_id: string; cost_usd: number }>(
      'SELECT provider, user_id, cost_usd FROM usage_records WHERE tenant_id = ?', ['test-tenant'],
    );
    expect(row).toMatchObject({ provider: 'openai:image', user_id: 'user-1' });
    expect(row!.cost_usd).toBeGreaterThan(0);
  });

  it('ties the image charge to the chat session that asked for it', async () => {
    stubOpenAI();

    await tool.executor({ prompt: 'a lighthouse' }, ctx() as never);

    const row = await db.get<{ session_id: string | null }>('SELECT session_id FROM usage_records');
    expect(row?.session_id).toBe('session-1');
  });

  it('ties a possibly billed failure to the chat session too', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('socket hang up'); }));

    await tool.executor({ prompt: 'a lighthouse' }, ctx() as never);

    const row = await db.get<{ session_id: string | null; outcome: string }>('SELECT session_id, outcome FROM usage_records');
    expect(row).toEqual({ session_id: 'session-1', outcome: 'uncertain' });
  });

  it('accepts the declared Session shape, which names the id sessionId', async () => {
    stubOpenAI();

    await tool.executor({ prompt: 'a lighthouse' }, ctx({ session: { sessionId: 'session-1' } }) as never);

    const row = await db.get<{ session_id: string | null }>('SELECT session_id FROM usage_records');
    expect(row?.session_id).toBe('session-1');
  });

  it('still records the charge when there is no session (e.g. a direct tool call)', async () => {
    stubOpenAI();

    await tool.executor({ prompt: 'a lighthouse' }, ctx({ session: undefined }) as never);

    const row = await db.get<{ session_id: string | null }>('SELECT session_id FROM usage_records');
    expect(row?.session_id).toBeNull();
  });

  it('keeps image spend and drops only the session link when the conversation is deleted', async () => {
    stubOpenAI();
    await tool.executor({ prompt: 'a lighthouse' }, ctx() as never);

    await new SessionRepository(db as never).deleteWithCascade('session-1');

    const row = await db.get<{ session_id: string | null; cost_usd: number }>('SELECT session_id, cost_usd FROM usage_records');
    expect(row?.session_id).toBeNull();
    expect(row!.cost_usd).toBeGreaterThan(0);
  });

  it('keeps image spend when the conversation is deleted', async () => {
    stubOpenAI();
    await tool.executor({ prompt: 'a lighthouse' }, ctx() as never);
    await new SessionRepository(db as never).deleteWithCascade('session-1');
    const count = await db.get<{ n: number }>('SELECT COUNT(*) as n FROM usage_records WHERE provider = ?', ['openai:image']);
    expect(count?.n).toBe(1);
  });

  it('refuses a regular user without Power User even if the permission rule was removed', async () => {
    const fetchFn = stubOpenAI();
    const result = await tool.executor({ prompt: 'x' }, ctx({ user: { id: 'user-1', role: 'user', elevated: false } }) as never);
    expect(result).toMatchObject({ error: expect.stringContaining('admins and power users') });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('allows a regular user when an admin explicitly allows the tool for the role', async () => {
    stubOpenAI();
    await db.run(`INSERT INTO tool_permissions (tenant_id, role, tool_pattern, permission) VALUES ('test-tenant', 'user', 'image_generate', 'allow')`);
    const result = await tool.executor({ prompt: 'x' }, ctx({ user: { id: 'user-1', role: 'user', elevated: false } }) as never);
    expect(result).toMatchObject({ success: true });
  });

  it('does not let a wildcard allow rule open the tool to a regular user', async () => {
    const fetchFn = stubOpenAI();
    await db.run(`INSERT INTO tool_permissions (tenant_id, role, tool_pattern, permission) VALUES ('test-tenant', 'user', '*', 'allow')`);
    const result = await tool.executor({ prompt: 'x' }, ctx({ user: { id: 'user-1', role: 'user', elevated: false } }) as never);
    expect(result).toMatchObject({ error: expect.stringContaining('admins and power users') });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('refuses to save into a private media folder that is a symlink to shared storage', async () => {
    stubOpenAI();
    const shared = path.join(workspace, 'shared', 'media');
    fs.mkdirSync(shared, { recursive: true });
    fs.mkdirSync(path.join(workspace, 'scopes', 'user-1'), { recursive: true });
    fs.symlinkSync(shared, path.join(workspace, 'scopes', 'user-1', 'media'));
    const result = await tool.executor({ prompt: 'x' }, ctx() as never);
    expect(result).toMatchObject({ error: expect.stringContaining('could not be saved') });
    expect(fs.readdirSync(shared)).toEqual([]);
  });

  it('records the cost in the period the call was admitted, even if it finishes after midnight', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-31T23:59:59Z'));
    vi.stubGlobal('fetch', vi.fn(async () => {
      vi.setSystemTime(new Date('2027-01-01T00:00:05Z'));
      return new Response(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }], usage: { input_tokens: 10, output_tokens: 1000 } }), { status: 200 });
    }));
    await tool.executor({ prompt: 'x' }, ctx() as never);
    vi.useRealTimers();
    const row = await db.get<{ created_at: string }>('SELECT created_at FROM usage_records');
    expect(row!.created_at.startsWith('2026-12-31')).toBe(true);
  });

  it('waits longer than the provider timeout so a slow paid call is not abandoned', () => {
    expect(tool.timeoutMs).toBeGreaterThan(IMAGE_REQUEST_TIMEOUT_MS);
  });

  it('refuses a non-admin whose id has no account row, so the daily limit cannot be bypassed', async () => {
    const fetchFn = stubOpenAI();
    const result = await tool.executor({ prompt: 'x' }, ctx({ user: { id: 'telegram:999', role: 'user', elevated: true } }) as never);
    expect(result).toMatchObject({ error: expect.stringContaining('linked user account') });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('lets an admin without an account row (system cron) generate and still records the cost', async () => {
    stubOpenAI();
    await tool.executor({ prompt: 'x' }, ctx({ user: { id: 'system', role: 'admin', elevated: true } }) as never);
    const row = await db.get<{ provider: string; user_id: string | null }>('SELECT provider, user_id FROM usage_records');
    expect(row).toEqual({ provider: 'openai:image', user_id: null });
  });

  it('refuses the next image once the user reaches the daily limit', async () => {
    stubOpenAI();
    const base = ctx();
    const config = { ...base.config, tools: { imageGeneration: { ...IMAGE_GEN_DEFAULTS, perUserDailyLimit: 1 } } };
    await tool.executor({ prompt: 'first' }, { ...base, config } as never);
    const second = await tool.executor({ prompt: 'second' }, { ...base, config } as never);
    expect(second).toMatchObject({ error: expect.stringContaining('daily image limit') });
  });

  it('counts the estimated cost and warns against retrying when the provider times out after the request was sent', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); }));
    const result = await tool.executor({ prompt: 'x' }, ctx() as never);
    const row = await db.get<{ cost_usd: number }>('SELECT cost_usd FROM usage_records');
    expect(result).toMatchObject({ error: expect.stringContaining('Do not retry automatically') });
    expect(row!.cost_usd).toBeGreaterThan(0);
  });

  it('keeps image spend in the monthly total when the user is permanently deleted', async () => {
    stubOpenAI();
    await tool.executor({ prompt: 'x' }, ctx() as never);
    await new UserRepository(db as never).hardDelete('user-1', 'test-tenant');
    const row = await db.get<{ n: number; user_id: string | null }>('SELECT COUNT(*) as n, MAX(user_id) as user_id FROM usage_records');
    expect(row).toEqual({ n: 1, user_id: null });
  });

  it('cannot read another user\'s image through a symlink in the caller\'s own folder', async () => {
    const fetchFn = stubOpenAI();
    const otherDir = path.join(workspace, 'scopes', 'user-2', 'media');
    const ownDir = path.join(workspace, 'scopes', 'user-1', 'media');
    fs.mkdirSync(otherDir, { recursive: true });
    fs.mkdirSync(ownDir, { recursive: true });
    fs.writeFileSync(path.join(otherDir, 'private.png'), PNG);
    fs.symlinkSync(path.join(otherDir, 'private.png'), path.join(ownDir, 'link.png'));
    const result = await tool.executor({ prompt: 'edit', images: ['scopes/user-1/media/link.png'] }, ctx() as never);
    expect(result).toMatchObject({ error: expect.stringContaining('access denied') });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('reports not configured when no image model is chosen', async () => {
    const fetchFn = stubOpenAI();
    const base = ctx();
    const result = await tool.executor({ prompt: 'x' }, { ...base, config: { ...base.config, model: { ...base.config.model, image: '' } } } as never);
    expect(result).toMatchObject({ error: expect.stringContaining('not configured') });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('refuses once the monthly budget is used up, without calling the provider', async () => {
    const fetchFn = stubOpenAI();
    const base = ctx();
    const config = { ...base.config, tools: { imageGeneration: { ...IMAGE_GEN_DEFAULTS, monthlyCapUsd: 0 } } };
    const result = await tool.executor({ prompt: 'x' }, { ...base, config } as never);
    expect(result).toMatchObject({ error: expect.stringContaining('budget') });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('cannot read another user\'s image as input', async () => {
    const fetchFn = stubOpenAI();
    const otherDir = path.join(workspace, 'scopes', 'user-2', 'media');
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(path.join(otherDir, 'private.png'), PNG);
    const result = await tool.executor({ prompt: 'edit', images: ['scopes/user-2/media/private.png'] }, ctx() as never);
    expect(result).toMatchObject({ error: expect.stringContaining('access denied') });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('rejects an input file that is not an image by content', async () => {
    stubOpenAI();
    const dir = path.join(workspace, 'scopes', 'user-1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'fake.png'), 'not an image');
    const result = await tool.executor({ prompt: 'edit', images: ['scopes/user-1/fake.png'] }, ctx() as never);
    expect(result).toMatchObject({ error: expect.stringContaining('not a PNG, JPEG or WebP') });
  });

  it('hides the provider error text and records nothing when the key is rejected', async () => {
    stubOpenAI(401);
    const result = await tool.executor({ prompt: 'x' }, ctx() as never) as { error: string };
    const count = await db.get<{ n: number }>('SELECT COUNT(*) as n FROM usage_records');
    expect(result.error).not.toContain(KEY);
    expect(count?.n).toBe(0);
  });
});

describe('parseArgs', () => {
  it('lowers a requested quality above the admin ceiling', () => {
    const parsed = parseArgs({ prompt: 'x', quality: 'high' }, { ...IMAGE_GEN_DEFAULTS, maxQuality: 'low' });
    expect(parsed).toMatchObject({ quality: 'low' });
  });

  it('uses the default quality when none is requested', () => {
    expect(parseArgs({ prompt: 'x' }, { ...IMAGE_GEN_DEFAULTS, defaultQuality: 'low' })).toMatchObject({ quality: 'low' });
  });

  it('requires a prompt', () => {
    expect(parseArgs({ prompt: '   ' }, { ...IMAGE_GEN_DEFAULTS })).toEqual({ error: 'prompt is required' });
  });

  it('rejects more than ten input images', () => {
    const images = Array.from({ length: 11 }, (_, i) => `img${i}.png`);
    expect(parseArgs({ prompt: 'x', images }, { ...IMAGE_GEN_DEFAULTS })).toMatchObject({ error: expect.stringContaining('At most') });
  });

  it('rejects a mask without an image', () => {
    expect(parseArgs({ prompt: 'x', mask: 'm.png' }, { ...IMAGE_GEN_DEFAULTS })).toMatchObject({ error: expect.stringContaining('mask') });
  });

  it('falls back to safe defaults for unknown option values', () => {
    expect(parseArgs({ prompt: 'x', size: '9999x9999', format: 'gif', background: 'rainbow' }, { ...IMAGE_GEN_DEFAULTS }))
      .toMatchObject({ size: 'auto', format: undefined, background: 'auto' });
  });
});

describe('capQuality', () => {
  it('keeps a quality at or below the ceiling', () => {
    expect([capQuality('low', 'medium'), capQuality('medium', 'medium')]).toEqual(['low', 'medium']);
  });
});

describe('image_generate with a Gemini model', () => {
  const GEMINI_KEY = 'AIza-tool-test-key';
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 1, 2]);

  function geminiCtx(model = 'gemini-3.1-flash-lite-image') {
    const base = ctx();
    return {
      ...base,
      config: { ...base.config, model: { ...base.config.model, image: `gemini/${model}` } },
      secretsStore: { get: (ns: string, key: string) => (ns === 'providers.gemini' && key === 'apiKey' ? GEMINI_KEY : undefined) },
    };
  }

  function stubGemini() {
    const body = {
      candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/jpeg', data: JPEG.toString('base64') } }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 13, candidatesTokenCount: 1481, candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 1120 }] },
      modelVersion: 'gemini-3.1-flash-lite-image',
    };
    const fn = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status: 200 }));
    vi.stubGlobal('fetch', fn);
    return fn;
  }

  it('saves the JPEG Gemini returns and reports its type', async () => {
    stubGemini();
    const result = await tool.executor({ prompt: 'an apple' }, geminiCtx() as never) as Record<string, any>;
    expect([result.success, result.mimeType, path.extname(result.path)]).toEqual([true, 'image/jpeg', '.jpg']);
  });

  it('records the cost at Gemini rates as gemini:image usage', async () => {
    stubGemini();
    await tool.executor({ prompt: 'an apple' }, geminiCtx() as never);
    const row = await db.get<{ provider: string; cost_usd: number; output_tokens: number }>(
      'SELECT provider, cost_usd, output_tokens FROM usage_records WHERE tenant_id = ?', ['test-tenant'],
    );
    expect(row).toMatchObject({ provider: 'gemini:image', output_tokens: 1481 });
    expect(row!.cost_usd).toBeCloseTo((1_120 * 30 + 361 * 1.5 + 13 * 0.25) / 1_000_000, 9);
  });

  it('ignores a requested format the model cannot choose', async () => {
    const fetchFn = stubGemini();
    const result = await tool.executor({ prompt: 'an apple', format: 'webp' }, geminiCtx() as never);
    expect(result).toMatchObject({ success: true });
    expect((fetchFn.mock.calls[0]![1] as RequestInit).body as string).not.toContain('webp');
  });

  it('refuses a transparent background on a model without it, before reserving or calling', async () => {
    const fetchFn = stubGemini();
    const result = await tool.executor({ prompt: 'an icon', background: 'transparent', format: 'png' }, geminiCtx() as never);
    expect(result).toMatchObject({ error: expect.stringContaining('transparent') });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('tells the agent a safety block happened, even when the blocked call may have been billed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      candidates: [{ content: { parts: [] }, finishReason: 'IMAGE_SAFETY' }],
      usageMetadata: { promptTokenCount: 10, thoughtsTokenCount: 300 },
    }), { status: 200 })));
    const result = await tool.executor({ prompt: 'x' }, geminiCtx() as never);
    const row = await db.get<{ outcome: string }>('SELECT outcome FROM usage_records WHERE provider = ?', ['gemini:image']);
    expect([result, row?.outcome]).toEqual([{ error: expect.stringContaining('safety') }, 'uncertain']);
  });

  it('refuses a mask, which Gemini does not support', async () => {
    const fetchFn = stubGemini();
    fs.mkdirSync(path.join(workspace, 'scopes', 'user-1', 'media'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'scopes', 'user-1', 'media', 'a.png'), PNG);
    const result = await tool.executor({ prompt: 'x', images: ['scopes/user-1/media/a.png'], mask: 'scopes/user-1/media/a.png' }, geminiCtx() as never);
    expect(result).toMatchObject({ error: expect.stringContaining('masks') });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
