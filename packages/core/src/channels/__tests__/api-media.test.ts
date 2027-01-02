import { describe, it, expect, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AgentResult } from '@agw/types';
import { registerChatRoutes } from '../api.js';

const ATTACHMENT = { type: 'image' as const, filePath: '/srv/ws/scopes/u1/media/a.png', fileName: 'a.png', mimeType: 'image/png', scopeKey: 'u1' };

let app: FastifyInstance;

afterEach(async () => {
  await app.close();
});

describe('REST chat responses', () => {
  it('leave the internal conversation scope out of returned attachments', async () => {
    app = Fastify();
    app.decorateRequest('user', undefined);
    app.addHook('onRequest', async (request) => {
      request.user = { id: 'u1', tenantId: 'test-tenant', name: 'u', role: 'user', elevated: false };
    });
    await app.register(registerChatRoutes, {
      runner: async () => ({ text: 'here', media: [ATTACHMENT] }) as AgentResult,
      tenantId: 'test-tenant',
      isCredentialCurrent: async () => true,
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/chat/sync', payload: { message: 'draw' } });

    expect(res.json().media).toEqual([{ type: 'image', filePath: ATTACHMENT.filePath, fileName: 'a.png', mimeType: 'image/png' }]);
  });
});
