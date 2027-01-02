/**
 * The REST chat endpoints only run the agent for accounts of the tenant the
 * runner serves.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerChatRoutes } from '../api.js';
import type { AgentRunner } from '../types.js';

let app: FastifyInstance;
let runner: ReturnType<typeof vi.fn<AgentRunner>>;

async function startAs(user: { id: string; tenantId: string } | undefined): Promise<void> {
  runner = vi.fn<AgentRunner>(async () => ({ text: 'ok' }) as Awaited<ReturnType<AgentRunner>>);
  app = Fastify();
  app.decorateRequest('user', undefined);
  app.addHook('onRequest', async (request) => {
    if (user) request.user = { ...user, name: 'u', role: 'user', elevated: false };
  });
  await app.register(registerChatRoutes, { runner, tenantId: 'test-tenant', isCredentialCurrent: async () => true });
  await app.ready();
}

function sendSync() {
  return app.inject({ method: 'POST', url: '/api/v1/chat/sync', payload: { message: 'hello' } });
}

function sendStream() {
  return app.inject({ method: 'POST', url: '/api/v1/chat', payload: { message: 'hello' } });
}

afterEach(async () => {
  await app.close();
});

describe('REST chat tenant check', () => {
  describe('with an account of the runner tenant', () => {
    beforeEach(() => startAs({ id: 'user-1', tenantId: 'test-tenant' }));

    it('runs the agent', async () => {
      const res = await sendSync();

      expect([res.statusCode, runner.mock.calls.length]).toEqual([200, 1]);
    });
  });

  describe('with an account of another tenant', () => {
    beforeEach(() => startAs({ id: 'user-2', tenantId: 'other-tenant' }));

    it('refuses without running the agent', async () => {
      const res = await sendSync();

      expect([res.statusCode, runner.mock.calls.length]).toEqual([403, 0]);
    });

    it('refuses the streaming endpoint before opening a stream', async () => {
      const res = await sendStream();

      expect([res.statusCode, res.headers['content-type'], runner.mock.calls.length]).toEqual([403, expect.stringContaining('application/json'), 0]);
    });
  });

  describe('without an account', () => {
    beforeEach(() => startAs(undefined));

    it('refuses without running the agent', async () => {
      const res = await sendSync();

      expect([res.statusCode, runner.mock.calls.length]).toEqual([401, 0]);
    });
  });
});
