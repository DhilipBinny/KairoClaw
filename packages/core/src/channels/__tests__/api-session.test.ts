/**
 * REST chat: conversation keys and per-request model choice.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { GatewayConfig } from '@agw/types';
import { modelChoiceRefusal, registerChatRoutes } from '../api.js';
import type { AgentRunner } from '../types.js';
import { INPUT_MAX_LENGTH } from '@agw/security';

const AVAILABLE = 'openai/gpt-4o-mini';

let app: FastifyInstance;
let runner: ReturnType<typeof vi.fn<AgentRunner>>;
let credentialValid: boolean;
let modelCheck: (model: string) => Promise<boolean>;
let policy: GatewayConfig;
/** The account's role as the database has it now (the request snapshot says 'user'). */
let currentRole: string;
/** Holds a model choice check open when a test needs to (resolves at once otherwise). */
let choiceGate: () => Promise<void>;

beforeEach(async () => {
  credentialValid = true;
  modelCheck = async (m) => m === AVAILABLE;
  // These tests cover model requests from a user who may choose; the setting itself is tested below.
  policy = { agent: { modelChoice: 'all' } } as unknown as GatewayConfig;
  currentRole = 'user';
  choiceGate = async () => undefined;
  runner = vi.fn<AgentRunner>(async () => ({ text: 'ok', model: AVAILABLE }) as Awaited<ReturnType<AgentRunner>>);
  app = Fastify();
  app.decorateRequest('user', undefined);
  app.addHook('onRequest', async (request) => {
    request.user = { id: 'user-1', tenantId: 'test-tenant', name: 'u', role: 'user', elevated: false, credentialHash: 'h' };
  });
  await app.register(registerChatRoutes, {
    runner, tenantId: 'test-tenant',
    isCredentialCurrent: async () => credentialValid,
    isModelAvailable: (m) => modelCheck(m),
    checkModelChoice: async (_user, model) => {
      await choiceGate();
      return modelChoiceRefusal(policy, currentRole, model);
    },
  });
  await app.ready();
});

/** A promise with its resolver, to hold a step open. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

afterEach(async () => {
  await app.close();
});

function sync(payload: Record<string, unknown>) {
  return app.inject({ method: 'POST', url: '/api/v1/chat/sync', payload: { message: 'hello', ...payload } });
}

function stream(payload: Record<string, unknown>) {
  return app.inject({ method: 'POST', url: '/api/v1/chat', payload: { message: 'hello', ...payload } });
}

describe('conversation keys', () => {
  it('runs a keyed request in its own conversation and echoes its id', async () => {
    const res = await sync({ sessionId: 'project-a' });

    expect([runner.mock.calls[0]![0].chatId, res.json().sessionId]).toEqual(['api:user-1:project-a', 'api:user-1:project-a']);
  });

  it('echoes the default id when none is sent', async () => {
    const res = await sync({});

    expect(res.json().sessionId).toBe('api:user-1');
  });

  it('refuses another account\'s conversation without running the agent', async () => {
    const res = await sync({ sessionId: 'api:user-2' });

    expect([res.statusCode, runner.mock.calls.length]).toEqual([400, 0]);
  });

  it('refuses a numeric id instead of coercing it', async () => {
    const res = await sync({ sessionId: 123 });

    expect([res.statusCode, runner.mock.calls.length]).toEqual([400, 0]);
  });

  it('refuses a bad id on the stream before any event is sent', async () => {
    const res = await stream({ sessionId: 'a b' });

    expect([res.statusCode, res.headers['content-type']?.toString().includes('event-stream')]).toEqual([400, false]);
  });

  it('includes the conversation id and model in the stream\'s done event', async () => {
    const res = await stream({ sessionId: 'project-a' });

    const done = res.body.split('\n\n').find((e) => e.startsWith('event: done'))!;
    const data = JSON.parse(done.split('data: ')[1]!);
    expect([data.sessionId, data.model]).toEqual(['api:user-1:project-a', AVAILABLE]);
  });
});

describe('requested model', () => {
  it('passes an available model to the runner', async () => {
    await sync({ model: AVAILABLE });

    expect(runner.mock.calls[0]![0].requestedModel).toBe(AVAILABLE);
  });

  it('refuses an unavailable model without running the agent', async () => {
    const res = await sync({ model: 'anthropic/not-configured' });

    expect([res.statusCode, runner.mock.calls.length]).toEqual([400, 0]);
  });

  it('refuses an unavailable model on the stream before any event is sent', async () => {
    const res = await stream({ model: 'anthropic/not-configured' });

    expect([res.statusCode, res.headers['content-type']?.toString().includes('event-stream')]).toEqual([400, false]);
  });

  it('sets no requested model when none is sent', async () => {
    await sync({});

    expect(runner.mock.calls[0]![0].requestedModel).toBeUndefined();
  });
});

describe('checks when a queued request reaches the front', () => {
  it('refuses a request whose key was revoked while it waited, without running it', async () => {
    const hold = deferred<void>();
    runner.mockImplementationOnce(async () => { await hold.promise; return { text: 'first' } as Awaited<ReturnType<AgentRunner>>; });
    const first = sync({ sessionId: 'k' });
    await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(1));
    const second = sync({ sessionId: 'k' });
    credentialValid = false;
    hold.resolve();

    const res = await second;

    await first;
    expect([res.statusCode, runner.mock.calls.length]).toEqual([401, 1]);
  });

  it('keeps two requests on one conversation in order while the first one\'s model is checked', async () => {
    const check = deferred<boolean>();
    modelCheck = () => check.promise;
    const order: string[] = [];
    runner.mockImplementation(async (inbound) => { order.push(inbound.text); return { text: 'ok' } as Awaited<ReturnType<AgentRunner>>; });
    const first = stream({ message: 'first', sessionId: 'sales', model: AVAILABLE });
    await new Promise((r) => setTimeout(r, 10));
    const second = sync({ message: 'second', sessionId: 'api:user-1:sales' });
    check.resolve(true);

    await Promise.all([first, second]);

    expect(order).toEqual(['first', 'second']);
  });

  it('refuses a model that became unavailable while the request waited, before the stream opens', async () => {
    modelCheck = async () => false;

    const res = await stream({ model: AVAILABLE });

    expect([res.statusCode, res.headers['content-type']?.toString().includes('event-stream'), runner.mock.calls.length]).toEqual([400, false, 0]);
  });
});

describe('message text', () => {
  it.each([[123], [['hello']]])('refuses a non-string message %j', async (message) => {
    const res = await sync({ message });

    expect([res.statusCode, runner.mock.calls.length]).toEqual([400, 0]);
  });

  it('refuses a message over the limit instead of cutting it', async () => {
    const res = await sync({ message: 'a'.repeat(INPUT_MAX_LENGTH + 1) });

    expect([res.statusCode, runner.mock.calls.length]).toEqual([400, 0]);
  });

  it('accepts a message at the limit unchanged', async () => {
    await sync({ message: 'a'.repeat(INPUT_MAX_LENGTH) });

    expect(runner.mock.calls[0]![0].text.length).toBe(INPUT_MAX_LENGTH);
  });

  it('refuses a message that is only zero-width characters and spaces', async () => {
    const res = await sync({ message: '\u200b \u200b' });

    expect([res.statusCode, runner.mock.calls.length]).toEqual([400, 0]);
  });
});

describe('oversized message on the stream', () => {
  it('is refused before any event is sent', async () => {
    const res = await stream({ message: 'a'.repeat(INPUT_MAX_LENGTH + 1) });

    expect([res.statusCode, res.headers['content-type']?.toString().includes('event-stream'), runner.mock.calls.length]).toEqual([400, false, 0]);
  });
});

describe('model choice setting', () => {
  it('refuses a model named by a user when only admins may choose, without running the agent', async () => {
    policy = { agent: { modelChoice: 'admin_only' } } as unknown as GatewayConfig;

    const res = await sync({ message: 'hi', model: AVAILABLE });

    expect([res.statusCode, runner.mock.calls.length]).toEqual([403, 0]);
  });

  it('refuses a model named on the stream before any event is sent', async () => {
    policy = { agent: { modelChoice: 'off' } } as unknown as GatewayConfig;

    const res = await app.inject({ method: 'POST', url: '/api/v1/chat', payload: { message: 'hi', model: AVAILABLE } });

    expect([res.statusCode, res.headers['content-type']?.toString().includes('event-stream')]).toEqual([403, false]);
  });

  it('still answers a request that names no model', async () => {
    policy = { agent: { modelChoice: 'off' } } as unknown as GatewayConfig;

    const res = await sync({ message: 'hi' });

    expect(res.statusCode).toBe(200);
  });

  it('refuses a queued request whose model choice was turned off while it waited', async () => {
    const held = deferred<Awaited<ReturnType<AgentRunner>>>();
    runner.mockImplementationOnce(() => held.promise);
    const first = sync({ message: 'first', sessionId: 'k1' });
    await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(1));
    const second = sync({ message: 'second', sessionId: 'k1', model: AVAILABLE });
    await new Promise((r) => setTimeout(r, 20));

    policy = { agent: { modelChoice: 'off' } } as unknown as GatewayConfig;
    held.resolve({ text: 'ok' } as Awaited<ReturnType<AgentRunner>>);

    expect([(await first).statusCode, (await second).statusCode, runner.mock.calls.length]).toEqual([200, 403, 1]);
  });
});

describe('model choice and the account\'s current role', () => {
  it('refuses a queued request whose account became a viewer while it waited', async () => {
    const held = deferred<Awaited<ReturnType<AgentRunner>>>();
    runner.mockImplementationOnce(() => held.promise);
    const first = sync({ message: 'first', sessionId: 'k1' });
    await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(1));
    const second = sync({ message: 'second', sessionId: 'k1', model: AVAILABLE });
    await new Promise((r) => setTimeout(r, 20));

    currentRole = 'viewer';
    held.resolve({ text: 'ok' } as Awaited<ReturnType<AgentRunner>>);

    expect([(await first).statusCode, (await second).statusCode, runner.mock.calls.length]).toEqual([200, 403, 1]);
  });

  it('refuses a viewer\'s request naming a model before anything starts', async () => {
    currentRole = 'viewer';

    const res = await app.inject({ method: 'POST', url: '/api/v1/chat', payload: { message: 'hi', model: AVAILABLE } });

    expect([res.statusCode, runner.mock.calls.length]).toEqual([403, 0]);
  });
});

describe('model choice check and conversation order', () => {
  it('keeps a later request behind an earlier one whose model check is slow', async () => {
    const gate = deferred<void>();
    choiceGate = () => gate.promise;
    const first = sync({ message: 'first', sessionId: 'k1', model: AVAILABLE });
    await new Promise((r) => setTimeout(r, 20));
    const second = sync({ message: 'second', sessionId: 'k1' });
    await new Promise((r) => setTimeout(r, 20));

    gate.resolve();
    await Promise.all([first, second]);

    expect(runner.mock.calls.map((c) => c[0].text)).toEqual(['first', 'second']);
  });

  it('keeps that order for a stream request too', async () => {
    const gate = deferred<void>();
    choiceGate = () => gate.promise;
    const first = app.inject({ method: 'POST', url: '/api/v1/chat', payload: { message: 'first', sessionId: 'k1', model: AVAILABLE } });
    await new Promise((r) => setTimeout(r, 20));
    const second = sync({ message: 'second', sessionId: 'k1' });
    await new Promise((r) => setTimeout(r, 20));

    gate.resolve();
    await Promise.all([first, second]);

    expect(runner.mock.calls.map((c) => c[0].text)).toEqual(['first', 'second']);
  });
});

describe('modelChoiceRefusal', () => {
  const cfg = (agent: Record<string, unknown>) => ({ agent } as unknown as GatewayConfig);

  it('lets an admin name a model by default', () => {
    expect(modelChoiceRefusal(cfg({}), 'admin', AVAILABLE)).toBeNull();
  });

  it('refuses a viewer even when users may choose', () => {
    expect(modelChoiceRefusal(cfg({ modelChoice: 'all' }), 'viewer', AVAILABLE)?.status).toBe(403);
  });

  it('accepts the administrator\'s fixed model and refuses any other', () => {
    const forced = cfg({ routing: { enabled: true, forceModel: AVAILABLE } });

    expect([modelChoiceRefusal(forced, 'viewer', AVAILABLE), modelChoiceRefusal(forced, 'admin', 'openai/other')?.status]).toEqual([null, 400]);
  });
});
