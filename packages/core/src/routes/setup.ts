import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RateLimiter } from '../auth/rate-limit.js';
import type { AuditService } from '../security/audit.js';
import { redeemSetupToken, type RedeemResult } from '../auth/setup.js';
import {
  API_KEY_FORMAT,
  SETUP_ADMIN_NAME_MAX_LENGTH,
  SETUP_BODY_LIMIT_BYTES,
  SETUP_ROUTE,
  SETUP_TOKEN_MAX_LENGTH,
} from '../constants.js';
import { getDb } from './utils.js';

const INVALID_TOKEN_ERROR = 'Invalid or expired setup token';
const INVALID_REQUEST_ERROR =
  `Setup needs a token, an admin name of up to ${SETUP_ADMIN_NAME_MAX_LENGTH} characters and a generated API key`;
const SETUP_FAILED_ERROR = 'Setup failed. The setup token was not used; try again.';

/**
 * The setup token is accepted only here, in the JSON body. The permanent API
 * key is generated in the browser, so a lost response still leaves the admin
 * holding a working key; the server enforces the generated-key format.
 */
const setupBody = z.object({
  token: z.string().min(1).max(SETUP_TOKEN_MAX_LENGTH),
  name: z.string().trim().min(1).max(SETUP_ADMIN_NAME_MAX_LENGTH),
  apiKey: z.string().regex(API_KEY_FORMAT),
}).strict();

export interface SetupRouteOptions {
  /** The default tenant, resolved from server state; never taken from the client. */
  tenantId: string;
  auditService?: AuditService;
}

async function audit(
  request: FastifyRequest,
  auditService: AuditService | undefined,
  entry: { tenantId: string; userId?: string; action: string; details: Record<string, unknown> },
): Promise<void> {
  try {
    await auditService?.log({ ...entry, ipAddress: request.ip });
  } catch (e) {
    request.log.warn({ action: entry.action, err: e instanceof Error ? e.message : String(e) }, 'Setup audit write failed');
  }
}

export const registerSetupRoutes: FastifyPluginAsync<SetupRouteOptions> = async (app, opts) => {
  const { tenantId, auditService } = opts;
  const authLimiter = (app as unknown as { authFailLimiter?: RateLimiter }).authFailLimiter;

  // POST /api/v1/auth/setup — redeem the one-time setup token, create the first admin
  app.post(SETUP_ROUTE, { bodyLimit: SETUP_BODY_LIMIT_BYTES }, async (request, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store');
    // Throttled attempts are not audited, so a flood cannot fill the audit log.
    if (authLimiter && !authLimiter.record(request.ip)) {
      return reply.code(429).send({ error: 'Too many setup attempts. Try again later.' });
    }

    const parsed = setupBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: INVALID_REQUEST_ERROR });
    }

    const { token, name, apiKey } = parsed.data;
    // Audit inside the redemption queue (after its commit), so the audit
    // transaction cannot overlap another handler's redemption on SQLite.
    const auditOutcome = (outcome: RedeemResult): Promise<void> => outcome.ok
      ? audit(request, auditService, { tenantId, userId: outcome.userId, action: 'setup.redeemed', details: { role: 'admin' } })
      : audit(request, auditService, { tenantId, action: 'setup.rejected', details: { reason: outcome.reason } });
    let result: RedeemResult;
    try {
      result = await redeemSetupToken(getDb(request), { tenantId, token, name, apiKey }, auditOutcome);
    } catch (e) {
      request.log.error({ err: e instanceof Error ? e.message : String(e) }, 'Setup redemption failed');
      return reply.code(500).send({ error: SETUP_FAILED_ERROR });
    }
    if (!result.ok) return reply.code(401).send({ error: INVALID_TOKEN_ERROR });

    authLimiter?.reset(request.ip);
    return {
      user: { id: result.userId, name, role: 'admin', email: null },
      tenantId,
    };
  });
};
