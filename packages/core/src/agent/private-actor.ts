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

/**
 * Whether this turn may change the conversation's persistent model: the
 * verified owner of a private chat, or a linked admin account in a group
 * (whose choice applies to everyone in it). Unlinked senders never can.
 */
export function mayChangeSessionModel(
  identity: TurnIdentity,
  inbound: Pick<InboundMessage, 'channel' | 'chatId' | 'chatType'>,
): boolean {
  if (derivePrivateActor(identity, inbound)) return true;
  if (!INTERACTIVE_CHANNELS.includes(inbound.channel)) return false;
  const isGroup = inbound.chatType === 'group' || isGroupChatId(String(inbound.chatId));
  return isGroup && identity.user?.role === 'admin';
}

/**
 * Whether a private chat's stored session belongs to a different account than
 * the one now behind the sender (the sender was relinked). That account's
 * settings, such as its model choice, must not apply to or be changed by this
 * turn. Group sessions have no owner and never count as foreign.
 */
export function isForeignPrivateSession(
  session: { user_id?: string | null },
  identity: TurnIdentity,
  inbound: Pick<InboundMessage, 'chatId' | 'chatType'>,
): boolean {
  if (inbound.chatType === 'group' || isGroupChatId(String(inbound.chatId))) return false;
  return !!session.user_id && session.user_id !== identity.userId;
}
