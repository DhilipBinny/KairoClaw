/**
 * The scope a channel conversation belongs to.
 *
 * A group chat uses the group's scope whoever is speaking. A private chat uses
 * the sender's account when the sender is linked to an active account in the
 * same tenant, and the channel sender's own scope otherwise. The runner and the
 * channels that save inbound files both use these functions, so a saved file
 * always lands in the scope of the conversation it arrived in.
 */
import { deriveGroupScopeKey, deriveScopeKey } from '@agw/memory-engine';
import type { AgentResult, InboundMessage } from '@agw/types';
import type { DatabaseAdapter } from '../db/index.js';
import { ATTACHMENT_SCOPE_CHANGED_REPLY } from '../constants.js';
import { isGroupChatId } from './session-lifecycle.js';
import { resolveTurnAccount } from '../auth/turn-account.js';

/** Outcome of a sender-link lookup: a lookup that found no link is distinct from one that failed. */
export type ChannelAccountLookup =
  | { ok: true; accountId: string | null }
  | { ok: false };

/** A channel conversation as the channel sees it before the turn runs. */
export interface ChannelConversation {
  channel: string;
  /** Prefixed chat ID, exactly as the turn will carry it (e.g. `telegram:123`). */
  chatId: string;
  /** Normalized sender ID, exactly as the turn will carry it. */
  senderId?: string;
  /** What the channel reports; must agree with the chat ID. */
  isGroup: boolean;
  /** Sender's display name, recorded when a private scope is first created. */
  senderName?: string;
}

/**
 * The active account linked to a channel sender in this tenant, resolved the
 * same way the runner resolves the turn's account. A raw channel ID never
 * matches an account ID.
 */
export async function resolveChannelAccount(
  db: DatabaseAdapter,
  tenantId: string,
  channel: string,
  senderId: string,
): Promise<ChannelAccountLookup> {
  try {
    const account = await resolveTurnAccount(db, tenantId, { channel, userId: senderId });
    return { ok: true, accountId: account?.id ?? null };
  } catch {
    return { ok: false };
  }
}

/**
 * Scope key of a conversation: the group's scope in a group chat, otherwise
 * the account's scope, otherwise the channel sender's. Null when none applies.
 */
export function conversationScopeKey(
  channel: string,
  chatId: string,
  senderId: string | number | undefined,
  accountId: string | undefined,
): string | null {
  return isGroupChatId(chatId)
    ? deriveGroupScopeKey(channel, chatId)
    : deriveScopeKey(channel, senderId, accountId);
}

/**
 * Scope an inbound channel file should be saved in, or null when it must not
 * be saved: a group flag that disagrees with the chat ID, a private chat with
 * no sender, or a failed account lookup.
 */
export async function resolveConversationScope(
  db: DatabaseAdapter | undefined,
  tenantId: string,
  conversation: ChannelConversation,
): Promise<string | null> {
  const { channel, chatId, senderId, isGroup } = conversation;
  if (isGroup !== isGroupChatId(chatId)) return null;
  if (isGroup) return conversationScopeKey(channel, chatId, undefined, undefined);
  if (!senderId || !db) return null;
  const lookup = await resolveChannelAccount(db, tenantId, channel, senderId);
  if (!lookup.ok) return null;
  return conversationScopeKey(channel, chatId, senderId, lookup.accountId ?? undefined);
}

/**
 * True when a turn carries a file saved in a scope other than the one the
 * conversation now resolves to (the sender was linked, relinked, unlinked or
 * deactivated while the message waited). Such a turn must not run.
 */
export function attachmentScopeChanged(attachmentScope: string | undefined, scopeKey: string | null): boolean {
  return attachmentScope !== undefined && attachmentScope !== scopeKey;
}

/**
 * The runner's scope gate, applied right after the turn's account is resolved
 * and before anything is stored or sent to a model: the conversation's scope,
 * and a refusal when the turn's saved file belongs to a different scope.
 */
export function gateTurnScope(
  inbound: Pick<InboundMessage, 'channel' | 'chatId' | 'userId' | 'attachmentScope'>,
  accountId: string | undefined,
): { scopeKey: string | null; refusal: AgentResult | null } {
  const scopeKey = conversationScopeKey(inbound.channel, String(inbound.chatId), inbound.userId, accountId);
  const refusal = attachmentScopeChanged(inbound.attachmentScope, scopeKey)
    ? { text: ATTACHMENT_SCOPE_CHANGED_REPLY, error: true }
    : null;
  return { scopeKey, refusal };
}
