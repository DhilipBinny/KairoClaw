/**
 * REST chat: conversation keys and per-request model choice.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerChatRoutes } from '../api.js';
import type { AgentRunner } from '../types.js';
import { INPUT_MAX_LENGTH } from '@agw/security';

const AVAILABLE = 'openai/gpt-4o-mini';

let app: FastifyInstance;
let runner: ReturnType<typeof vi.fn<AgentRunner>>;
let credentialValid: boolean;
let modelCheck: (model: string) => Promise<boolean>;

beforeEach(async () => {
  credentialValid = true;
  modelCheck = async (m) => m === AVAILABLE;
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
