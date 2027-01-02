import type { DatabaseAdapter, InboundMessage } from '@agw/types';
import { SenderLinkRepository } from '../db/repositories/sender-link.js';
import { ACCOUNT_ID_CHANNELS } from '../constants.js';

/** Active account row the runner needs for a turn. */
export interface TurnAccountRow {
  id: string;
  role: string;
  elevated: number;
  active: number;
}

async function findActiveAccount(db: DatabaseAdapter, tenantId: string, accountId: string): Promise<TurnAccountRow | undefined> {
  return await db.get<TurnAccountRow>(
    'SELECT id, role, elevated, active FROM users WHERE id = ? AND tenant_id = ? AND active = 1',
    [accountId, tenantId],
  );
}

/**
 * Resolve the active account behind an inbound turn, within the runner's tenant.
 * Web, API and scheduled turns carry a trusted account id. Messaging senders
 * (Telegram, WhatsApp) resolve only through a sender link, so a raw phone
 * number or Telegram id can never match an account id by coincidence.
 */
export async function resolveTurnAccount(
  db: DatabaseAdapter,
  tenantId: string,
  inbound: Pick<InboundMessage, 'channel' | 'userId'>,
): Promise<TurnAccountRow | undefined> {
  if (!inbound.userId) return undefined;
  const claimed = String(inbound.userId);
  if (ACCOUNT_ID_CHANNELS.includes(inbound.channel)) return await findActiveAccount(db, tenantId, claimed);
  const link = await new SenderLinkRepository(db).findByChannelSender(tenantId, inbound.channel, claimed);
  return link ? await findActiveAccount(db, tenantId, link.user_id) : undefined;
}
