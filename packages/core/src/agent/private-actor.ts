import type { InboundMessage } from '@agw/types';
import type { SessionActor } from '../db/repositories/session.js';
import { INTERACTIVE_CHANNELS } from '../constants.js';
import { isGroupChatId } from './session-lifecycle.js';

/** The turn's identity as the runner resolved it (see `AgentContext`). */
export interface TurnIdentity {
  /** Account that owns this private chat; unset for groups and unlinked senders. */
  userId?: string;
  /** Security principal of the turn (may be `system` or `anonymous`). */
  user?: { id: string; role: string };
}

/** Verified account behind a private interactive chat turn, or null for groups, unlinked, anonymous and system callers. */
export function derivePrivateActor(
  identity: TurnIdentity,
  inbound: Pick<InboundMessage, 'channel' | 'chatId' | 'chatType'>,
): SessionActor | null {
  const { userId, user } = identity;
  if (!userId || !user?.role || user.id !== userId) return null;
  if (!INTERACTIVE_CHANNELS.includes(inbound.channel)) return null;
  if (inbound.chatType === 'group' || isGroupChatId(String(inbound.chatId))) return null;
  return { id: userId, role: user.role };
}
