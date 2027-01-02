/**
 * Model choice for a web conversation, shown and changed by the chat page's
 * model picker. It reads and writes the same per-chat choice as `/model`.
 *
 * Only the connection's own writable conversation, as confirmed by its latest
 * selection, is served: an admin viewing someone else's chat, a failed or
 * pending switch, or a row owned by another account gets no picker.
 *
 * Every web message carries the model the picker showed (`expectedModel`).
 * The runner refuses the turn, before any model call, when the chat's actual
 * choice differs (changed in another tab, a change still in flight, or the
 * session expired and its choice is gone), so a turn never runs on a model
 * the user did not see. A chat that has not started stores the shown model
 * when its first message creates the session; a choice shown for a session
 * that has since expired is not carried into the new one.
 *
 * The workspace's model choice setting applies to the chat's owner (the
 * connection's account): an owner who may not choose gets no picker
 * (`managed`), and a choice they stored earlier is paused, not applied.
 */

import type { GatewayConfig, SessionConfig } from '@agw/types';
import {
  forcedModel,
  isModelUsable,
  roleMayChooseModel,
  runModelCommand,
  selectableModels,
  selectModel,
  storeModelChoice,
  type ProviderAvailability,
} from '@agw/agent-core';
import type { SessionRepository, SessionRow } from '../db/repositories/session.js';
import { isSessionExpired } from '../agent/session-lifecycle.js';
import { routingMemoryKey, routingTierMemory } from '../agent/routing-memory.js';
import { webChatId } from './webchat-session.js';

/** Picker value meaning "no per-chat choice". */
export const WEB_MODEL_AUTO = 'auto';
/** Longest model value a browser may send. */
export const WEB_MODEL_MAX_LENGTH = 200;

/** What the model picker needs from the server. */
export interface WebModelDeps {
  config: GatewayConfig;
  sessions: Pick<SessionRepository, 'findByChat' | 'mutateMetadata'>;
  tenantId: string;
  isProviderAvailable?: ProviderAvailability;
  /** The account's current stored role while active, or null (see `activeAccountRole`). */
  roleOf: (userId: string) => Promise<string | null>;
}

/** The connection asking, as the socket knows it. */
export interface WebModelCaller {
  clientId: string;
  /** Signed in with an account (not the shared gateway token). */
  signedIn: boolean;
  /**
   * The conversation this connection may write to, or null: read-only view,
   * failed or superseded selection, or a request naming another selection.
   */
  boundSessionKey: string | null;
}

/** The picker's view of one conversation. */
export type WebModelState =
  | { sessionKey: string; available: false }
  | {
      sessionKey: string;
      available: true;
      /** Session the next message continues; null when it starts a new one. */
      sessionId: string | null;
      canChange: boolean;
      /** The model choice setting does not let this account choose: no picker is shown. */
      managed: boolean;
      /** Model fixed by the administrator, if any: the picker is locked. */
      forced: string | null;
      options: Array<{ id: string; available: boolean }>;
      selection: { source: 'forced' | 'session' | 'auto'; model?: string; staleOverride?: string; pausedOverride?: string };
    };

const unavailable = (sessionKey: unknown): WebModelState => ({ sessionKey: String(sessionKey ?? ''), available: false });

/** The live session the next message would continue, or null (none, or expired so it starts fresh). */
export function liveSession(row: SessionRow | undefined | null, config: GatewayConfig): SessionRow | null {
  if (!row) return null;
  const sessionConfig = config.session as SessionConfig | undefined;
  if (sessionConfig && isSessionExpired(row, sessionConfig, config.agent?.timezone)) return null;
  return row;
}

async function currentSession(deps: WebModelDeps, caller: WebModelCaller, sessionKey: string): Promise<SessionRow | null> {
  return liveSession(await deps.sessions.findByChat(deps.tenantId, 'web', webChatId(caller.clientId, sessionKey)), deps.config);
}

/** A row in the caller's namespace but owned by another account: nothing of it is shown or changed. */
function foreign(caller: WebModelCaller, session: SessionRow | null): boolean {
  return !!session?.user_id && session.user_id !== caller.clientId;
}

/** Whether the connection's account may choose a model under the workspace setting (signed in, allowed role). */
async function callerMayChoose(deps: WebModelDeps, caller: WebModelCaller): Promise<boolean> {
  return caller.signedIn && roleMayChooseModel(deps.config, await deps.roleOf(caller.clientId));
}

function describe(caller: WebModelCaller, sessionKey: string, session: SessionRow | null, deps: WebModelDeps, mayChoose: boolean): WebModelState {
  if (foreign(caller, session)) return unavailable(sessionKey);
  const { config, isProviderAvailable } = deps;
  const selection = selectModel(config, session?.metadata ?? null, isProviderAvailable, mayChoose);
  // A model fixed by the administrator leaves nothing to choose.
  const canChange = mayChoose && !forcedModel(config) && (!session || session.user_id === caller.clientId);
  return {
    sessionKey,
    available: true,
    sessionId: session?.id ?? null,
    canChange,
    managed: !mayChoose,
    forced: forcedModel(config),
    // The configured models are shown only to someone who may choose one.
    options: canChange ? selectableModels(config).map((id) => ({ id, available: isModelUsable(id, config, isProviderAvailable) })) : [],
    selection: selection.source === 'auto'
      ? {
          source: 'auto',
          ...(selection.staleOverride ? { staleOverride: selection.staleOverride } : {}),
          ...(selection.pausedOverride ? { pausedOverride: selection.pausedOverride } : {}),
        }
      : { source: selection.source, model: selection.model },
  };
}

function served(caller: WebModelCaller, sessionKey: unknown): sessionKey is string {
  return typeof sessionKey === 'string' && caller.boundSessionKey !== null && sessionKey === caller.boundSessionKey;
}

/** The picker state for the connection's own open conversation. */
export async function readWebModelState(deps: WebModelDeps, caller: WebModelCaller, sessionKey: unknown): Promise<WebModelState> {
  if (!served(caller, sessionKey)) return unavailable(sessionKey);
  return describe(caller, sessionKey, await currentSession(deps, caller, sessionKey), deps, await callerMayChoose(deps, caller));
}

/** Result of a change: the fresh state, plus a message when nothing changed. */
export interface WebModelChange {
  state: WebModelState;
  refused: boolean;
  message?: string;
}

const CANNOT_CHANGE = 'This chat cannot change its model here.';
const NOT_STARTED = 'Send the first message to start this chat.';
const CHAT_CHANGED = 'This chat changed meanwhile. Check the model and try again.';

/**
 * Change a started conversation's model (or back to Auto). The same checks as
 * `/model` apply. `expectedSessionId` is the session the picker showed: a
 * change never lands on a different (newer) session of the same key.
 */
export async function changeWebModel(
  deps: WebModelDeps,
  caller: WebModelCaller,
  sessionKey: unknown,
  model: unknown,
  expectedSessionId: unknown,
): Promise<WebModelChange> {
  if (!served(caller, sessionKey) || typeof model !== 'string' || !model.trim() || model.length > WEB_MODEL_MAX_LENGTH) {
    return { state: unavailable(sessionKey), refused: true, message: CANNOT_CHANGE };
  }
  const session = await currentSession(deps, caller, sessionKey);
  if (foreign(caller, session)) return { state: unavailable(sessionKey), refused: true, message: CANNOT_CHANGE };
  const mayChoose = await callerMayChoose(deps, caller);
  if (!session) return { state: describe(caller, sessionKey, null, deps, mayChoose), refused: true, message: NOT_STARTED };
  if (session.id !== expectedSessionId) return { state: describe(caller, sessionKey, session, deps, mayChoose), refused: true, message: CHAT_CHANGED };
  const result = await runModelCommand(model, {
    config: deps.config,
    sessionId: session.id,
    sessionMetadata: session.metadata,
    mutateMetadata: (id, mutate, opts) => deps.sessions.mutateMetadata(id, mutate, opts),
    isProviderAvailable: deps.isProviderAvailable,
    canChangeModel: caller.signedIn && session.user_id === caller.clientId,
    choiceAllowed: mayChoose,
    pinApplies: mayChoose,
  });
  // A re-pointed conversation must not carry the old task's routing tier.
  if (result.modelChanged) routingTierMemory.clear(routingMemoryKey(deps.tenantId, session.id));
  return {
    state: describe(caller, sessionKey, await currentSession(deps, caller, sessionKey), deps, mayChoose),
    refused: !!result.refused,
    ...(result.refused ? { message: result.text } : {}),
  };
}

/** The shown model a browser sent with a message, or undefined when absent or malformed (no check). */
export function readExpectedModel(
  value: unknown,
  sessionId: unknown,
  signedIn: boolean,
): { model: string; sessionId: string | null } | undefined {
  if (!signedIn || typeof value !== 'string' || !value || value.length > WEB_MODEL_MAX_LENGTH) return undefined;
  return { model: value, sessionId: typeof sessionId === 'string' && sessionId ? sessionId : null };
}

/** The outcome of comparing the shown model with the chat's actual one. */
export type ExpectedModelCheck =
  | { ok: true; /** Choice to store on the session this message creates. */ store?: string }
  | { ok: false };

/**
 * Whether a turn may run given the model the picker showed. An administrator's
 * force model always applies (the picker showed it locked). A live session
 * must run on exactly what was shown (a choice the owner may no longer make
 * counts as Auto). A new session stores the shown model if it is usable now,
 * the session has an owner and the owner may choose (`mayChoose`), but only
 * when the picker showed a chat not yet started: a pin shown for a session
 * that has since expired is not carried over (the new session starts on Auto,
 * after the sender sees that).
 */
export function checkExpectedModel(
  expected: { model: string; sessionId: string | null } | undefined,
  session: SessionRow | null,
  owner: { id: string | undefined; mayChoose: boolean },
  config: GatewayConfig,
  isProviderAvailable?: ProviderAvailability,
): ExpectedModelCheck {
  if (expected === undefined || forcedModel(config)) return { ok: true };
  if (session) {
    const selection = selectModel(config, session.metadata, isProviderAvailable, owner.mayChoose);
    const actual = selection.source === 'session' ? selection.model : WEB_MODEL_AUTO;
    return actual === expected.model ? { ok: true } : { ok: false };
  }
  if (expected.model === WEB_MODEL_AUTO) return { ok: true };
  if (expected.sessionId !== null || !owner.id || !owner.mayChoose) return { ok: false };
  return isModelUsable(expected.model, config, isProviderAvailable) ? { ok: true, store: expected.model } : { ok: false };
}

/** New-session metadata with the choice `checkExpectedModel` asked to store. */
export function withModelChoice(meta: Record<string, unknown>, store: string | undefined): Record<string, unknown> {
  if (!store) return meta;
  const next = { ...meta };
  storeModelChoice(next, store);
  return next;
}
