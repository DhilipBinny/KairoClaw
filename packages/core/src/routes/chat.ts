/**
 * Chat route registration.
 *
 * Wires up the REST chat endpoints under /api/v1.
 */

import type { FastifyPluginAsync } from 'fastify';
import type { ChatApiOptions } from '../channels/api.js';
import { registerChatRoutes } from '../channels/api.js';

export interface ChatRoutesOptions {
  runner: ChatApiOptions['runner'];
  tenantId: ChatApiOptions['tenantId'];
  isCredentialCurrent?: ChatApiOptions['isCredentialCurrent'];
  isModelAvailable?: ChatApiOptions['isModelAvailable'];
  checkModelChoice?: ChatApiOptions['checkModelChoice'];
  activeTurns?: ChatApiOptions['activeTurns'];
}

export const chatRoutes: FastifyPluginAsync<ChatRoutesOptions> = async (app, opts) => {
  await app.register(registerChatRoutes, {
    runner: opts.runner,
    tenantId: opts.tenantId,
    isCredentialCurrent: opts.isCredentialCurrent,
    isModelAvailable: opts.isModelAvailable,
    checkModelChoice: opts.checkModelChoice,
    activeTurns: opts.activeTurns,
  });
};
