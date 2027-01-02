import type { GatewayConfig, InboundMessage } from '@agw/types';
import { forcedModel, hasModelOverridePrefix, MODEL_CHOICE_MANAGED_TEXT, modelChoiceMode, roleMayChooseModel, type PinRule } from '@agw/agent-core';
import type { SessionActor } from '../db/repositories/session.js';
import { INTERACTIVE_CHANNELS, REQUESTED_MODEL_FIXED_TEXT, SYSTEM_PRINCIPAL_ID } from '../constants.js';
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
 * Whether this turn may choose a model (change the chat's choice, use an inline
 * tier such as `@opus`, or name a model over REST): it may change the chat's
 * model (see `mayChangeSessionModel`) and its account's role is allowed by the
 * workspace's model choice setting.
 */
export function mayChooseModel(
  config: GatewayConfig,
  identity: TurnIdentity,
  inbound: Pick<InboundMessage, 'channel' | 'chatId' | 'chatType'>,
): boolean {
  return mayChangeSessionModel(identity, inbound) && roleMayChooseModel(config, identity.user?.role);
}

/**
 * Why this turn may not make the explicit model choice it carries, or null:
 * a REST request naming a model, or an inline tier (`@opus`, read only while
 * routing is on). Naming a model other than the administrator's fixed one is
 * refused too (naming the fixed one is fine). In chats the sender must be
 * allowed to choose (see `mayChooseModel`). A scheduled job's inline tier
 * follows its owner's current role; jobs of the system itself are exempt.
 * A model pinned by internal work (`pinnedModel`) is never a choice.
 */
export function explicitModelChoiceRefusal(
  config: GatewayConfig,
  identity: TurnIdentity,
  inbound: Pick<InboundMessage, 'channel' | 'chatId' | 'chatType' | 'text' | 'requestedModel'>,
  pinnedModel?: string,
): string | null {
  if (pinnedModel) return null;
  const forced = forcedModel(config);
  const requested = inbound.requestedModel;
  if (requested && forced) return requested === forced ? null : REQUESTED_MODEL_FIXED_TEXT;
  const inlineTier = !forced && !!config.agent?.routing?.enabled && hasModelOverridePrefix(inbound.text);
  if (!requested && !inlineTier) return null;
  if (INTERACTIVE_CHANNELS.includes(inbound.channel)) return mayChooseModel(config, identity, inbound) ? null : MODEL_CHOICE_MANAGED_TEXT;
  if (identity.user?.id === SYSTEM_PRINCIPAL_ID) return null;
  return roleMayChooseModel(config, identity.user?.role) ? null : MODEL_CHOICE_MANAGED_TEXT;
}

/**
 * Whether the chat's stored model choice counts for this turn under the model
 * choice setting. A private chat's choice counts while its verified owner may
 * choose. A group's counts while choice is not off, and only if it was saved
 * under the current rules (by a linked admin): a group choice saved before that
 * stays dormant. An unlinked or anonymous private sender's chat never uses one.
 */
export function sessionPinApplies(
  config: GatewayConfig,
  identity: TurnIdentity,
  inbound: Pick<InboundMessage, 'channel' | 'chatId' | 'chatType'>,
): PinRule {
  if (inbound.chatType === 'group' || isGroupChatId(String(inbound.chatId))) return modelChoiceMode(config) === 'off' ? false : 'if-confirmed';
  const actor = derivePrivateActor(identity, inbound);
  return !!actor && roleMayChooseModel(config, actor.role);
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
