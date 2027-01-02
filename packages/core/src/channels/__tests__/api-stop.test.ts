/**
 * REST chat: typed /stop and client disconnects cancel the running reply,
 * over a real loopback connection.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { NOTHING_TO_STOP_TEXT, STOP_REQUESTED_TEXT } from '@agw/agent-core';
import type { AgentCallbacks } from '@agw/types';
import { registerChatRoutes } from '../api.js';
import { ActiveTurns } from '../active-turns.js';
import type { AgentRunner } from '../types.js';

type RunnerResult = Awaited<ReturnType<AgentRunner>>;

let app: FastifyInstance;
let port: number;
let runner: ReturnType<typeof vi.fn<AgentRunner>>;
let started: Array<{ signal: AbortSignal | undefined }>;
let release: () => void;
let turnStarted: Promise<void>;

/** Runner that holds each turn open until released or stopped. */
function holdingRunner(): ReturnType<typeof vi.fn<AgentRunner>> {
  let markStarted!: () => void;
  turnStarted = new Promise<void>((r) => { markStarted = r; });
  let releaseTurn!: () => void;
  const released = new Promise<void>((r) => { releaseTurn = r; });
  release = releaseTurn;
  return vi.fn<AgentRunner>(async (_inbound, callbacks?: AgentCallbacks) => {
    const signal = callbacks?.signal;
    started.push({ signal });
    markStarted();
    const stopped = new Promise<void>((r) => signal?.addEventListener('abort', () => r(), { once: true }));
    await Promise.race([released, stopped]);
    return (signal?.aborted ? { text: 'partial', aborted: true } : { text: 'done' }) as RunnerResult;
  });
}

let credentialValid: boolean;
let reachedHandler: string[];
let extraApps: FastifyInstance[];

/** A chat app on a loopback port; `validator: null` registers none. */
async function startApp(validator: ((u: unknown) => Promise<boolean>) | null): Promise<{ app: FastifyInstance; port: number }> {
  const instance = Fastify();
  instance.decorateRequest('user', undefined);
  instance.addHook('onRequest', async (request) => {
    request.user = { id: 'user-1', tenantId: 'test-tenant', name: 'u', role: 'user', elevated: false, credentialHash: 'h' };
  });
  instance.addHook('preHandler', async (request) => {
    reachedHandler.push(String((request.body as { message?: string } | undefined)?.message));
  });
  await instance.register(registerChatRoutes, {
    runner, tenantId: 'test-tenant', activeTurns: sharedTurns,
    ...(validator ? { isCredentialCurrent: validator } : {}),
    isModelAvailable: async () => true,
    checkModelChoice: async () => null,
  });
  await instance.listen({ port: 0, host: '127.0.0.1' });
  return { app: instance, port: (instance.server.address() as AddressInfo).port };
}

let sharedTurns: ActiveTurns;

beforeEach(async () => {
  started = [];
  credentialValid = true;
  reachedHandler = [];
  extraApps = [];
  sharedTurns = new ActiveTurns();
  runner = holdingRunner();
  ({ app, port } = await startApp(async () => credentialValid));
});

afterEach(async () => {
  release();
  await Promise.all([app, ...extraApps].map((a) => a.close()));
});

/** POST over a real socket; `request` can be destroyed to disconnect. */
function post(path: string, body: Record<string, unknown>, toPort = port) {
  const payload = JSON.stringify(body);
  let request!: http.ClientRequest;
  const response = new Promise<{ status: number; body: string }>((resolve) => {
    request = http.request({
      host: '127.0.0.1', port: toPort, path, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
      res.on('error', () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    request.on('error', () => resolve({ status: 0, body: '' }));
    request.end(payload);
  });
  return { request, response };
}

/** Wait until `check` holds (polling briefly), to sequence against server-side steps. */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
}

/** Resolve once `signal` aborts (or after a short wait, to fail clearly). */
function abortedSoon(signal: AbortSignal | undefined): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(true);
    const timer = setTimeout(() => resolve(false), 1000);
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(true); }, { once: true });
  });
}

describe('typed /stop', () => {
  it('stops the running reply without waiting behind it', async () => {
    const running = post('/api/v1/chat/sync', { message: 'long task' });
    await turnStarted;

    const stop = await post('/api/v1/chat/sync', { message: '/stop' }).response;

    expect(JSON.parse(stop.body).text).toBe(STOP_REQUESTED_TEXT);
    await running.response;
  });

  it('returns the stopped reply marked as aborted', async () => {
    const running = post('/api/v1/chat/sync', { message: 'long task' });
    await turnStarted;
    await post('/api/v1/chat/sync', { message: '/stop' }).response;

    const result = JSON.parse((await running.response).body);

    expect([result.text, result.aborted]).toEqual(['partial', true]);
  });

  it('stops a reply running on the other endpoint', async () => {
    const running = post('/api/v1/chat/sync', { message: 'long task' });
    await turnStarted;

    const stop = await post('/api/v1/chat', { message: '/stop' }).response;

    expect([stop.body.includes(STOP_REQUESTED_TEXT), started[0]!.signal?.aborted]).toEqual([true, true]);
    await running.response;
  });

  it('says nothing is running when idle, and runs no turn', async () => {
    const stop = await post('/api/v1/chat/sync', { message: '/stop' }).response;

    expect([JSON.parse(stop.body).text, runner.mock.calls.length]).toEqual([NOTHING_TO_STOP_TEXT, 0]);
  });

  it('leaves another conversation\'s reply running', async () => {
    const running = post('/api/v1/chat/sync', { message: 'long task', sessionId: 'a' });
    await turnStarted;

    const stop = await post('/api/v1/chat/sync', { message: '/stop', sessionId: 'b' }).response;

    expect([JSON.parse(stop.body).text, started[0]!.signal?.aborted]).toEqual([NOTHING_TO_STOP_TEXT, false]);
    release();
    await running.response;
  });

  it('says nothing is running when the reply is already stopping', async () => {
    const running = post('/api/v1/chat/sync', { message: 'long task' });
    await turnStarted;
    await post('/api/v1/chat/sync', { message: '/stop' }).response;

    const second = await post('/api/v1/chat/sync', { message: '/stop' }).response;

    expect(JSON.parse(second.body).text).toBe(NOTHING_TO_STOP_TEXT);
    await running.response;
  });
});

describe('client disconnect', () => {
  it('cancels a running sync reply', async () => {
    const running = post('/api/v1/chat/sync', { message: 'long task' });
    await turnStarted;

    running.request.destroy();

    expect(await abortedSoon(started[0]!.signal)).toBe(true);
  });

  it('cancels a running stream', async () => {
    const running = post('/api/v1/chat', { message: 'long task' });
    await turnStarted;

    running.request.destroy();

    expect(await abortedSoon(started[0]!.signal)).toBe(true);
  });

  it('does not cancel a reply whose request body was read normally', async () => {
    const running = post('/api/v1/chat/sync', { message: 'long task' });
    await turnStarted;
    release();

    const result = JSON.parse((await running.response).body);

    expect([result.text, started[0]!.signal?.aborted]).toEqual(['done', false]);
  });

  it('never runs a request whose client left while it was queued', async () => {
    const first = post('/api/v1/chat/sync', { message: 'long task' });
    await turnStarted;
    const queued = post('/api/v1/chat/sync', { message: 'queued' });
    await until(() => reachedHandler.includes('queued'));
    const gone = new Promise<void>((r) => queued.request.once('close', () => r()));
    queued.request.destroy();
    await gone;
    release();
    await first.response;

    // A later request on the same conversation runs only after the queue drained past the gone one.
    await post('/api/v1/chat/sync', { message: 'sentinel' }).response;

    expect(runner.mock.calls.map(([inbound]) => inbound.text)).toEqual(['long task', 'sentinel']);
  });
});

describe('typed /stop with a credential that is no longer valid', () => {
  it('is refused and leaves the running reply alone', async () => {
    const running = post('/api/v1/chat/sync', { message: 'long task' });
    await turnStarted;
    credentialValid = false;

    const stop = await post('/api/v1/chat/sync', { message: '/stop' }).response;

    expect([stop.status, started[0]!.signal?.aborted]).toEqual([401, false]);
    release();
    await running.response;
  });

  it('is refused on the stream before any event is sent', async () => {
    const running = post('/api/v1/chat/sync', { message: 'long task' });
    await turnStarted;
    credentialValid = false;

    const stop = await post('/api/v1/chat', { message: '/stop' }).response;

    expect([stop.status, stop.body.includes('event:'), started[0]!.signal?.aborted]).toEqual([401, false, false]);
    release();
    await running.response;
  });

  it('is refused when no credential check is configured', async () => {
    const running = post('/api/v1/chat/sync', { message: 'long task' });
    await turnStarted;
    const other = await startApp(null);
    extraApps.push(other.app);

    const stop = await post('/api/v1/chat/sync', { message: '/stop' }, other.port).response;

    expect([stop.status, started[0]!.signal?.aborted]).toEqual([401, false]);
    release();
    await running.response;
  });
});
