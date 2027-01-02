/**
 * Model picker state for the open chat, as the server reports it in
 * `chat.model.result`. Pure helpers; the socket wiring is in
 * stores/chat-model.svelte.ts.
 */

import { CHAT_MODEL_AUTO } from './constants';

export interface ModelOption {
  id: string;
  available: boolean;
}

export type ModelSource = 'forced' | 'session' | 'auto';

/** The picker's view of one conversation. */
export interface ModelView {
  sessionKey: string;
  /** Selection this state was read for: it applies only while that selection is open. */
  selectionId: string | null;
  /** Session the next message continues; null when it starts a new one. */
  sessionId: string | null;
  /** A session exists; false for a chat whose first message has not been sent. */
  started: boolean;
  canChange: boolean;
  /** The workspace's model choice setting does not let this account choose: no picker. */
  managed: boolean;
  /** Model fixed by the administrator, if any. */
  forced: string | null;
  options: ModelOption[];
  source: ModelSource;
  /** The chat's chosen model (source `session`) or the forced one. */
  model: string | null;
  /** A stored choice that cannot be used right now (the chat runs on Auto meanwhile). */
  staleOverride: string | null;
}

function parseOptions(raw: unknown): ModelOption[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((o): o is { id: string; available?: unknown } => typeof o?.id === 'string')
    .map((o) => ({ id: o.id, available: o.available === true }));
}

/** A server reply as a view, or null when the picker does not apply (read-only view, malformed). */
export function parseModelResult(msg: Record<string, unknown>): ModelView | null {
  if (msg.available !== true || typeof msg.sessionKey !== 'string') return null;
  const sel = msg.selection && typeof msg.selection === 'object' ? msg.selection as Record<string, unknown> : {};
  const source: ModelSource = sel.source === 'forced' || sel.source === 'session' ? sel.source : 'auto';
  const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : null;
  return {
    sessionKey: msg.sessionKey,
    selectionId: typeof msg.selectionId === 'string' ? msg.selectionId : null,
    sessionId,
    started: sessionId !== null,
    canChange: msg.canChange === true,
    // Missing means an older server: it had no setting, so nothing is managed.
    managed: msg.managed === true,
    forced: typeof msg.forced === 'string' ? msg.forced : null,
    options: parseOptions(msg.options),
    source,
    model: typeof sel.model === 'string' ? sel.model : null,
    staleOverride: typeof sel.staleOverride === 'string' ? sel.staleOverride : null,
  };
}

/** The value the picker shows: forced model, the chat's choice, a draft for a new chat, or Auto. */
export function pickerValue(view: ModelView, draft: string | null): string {
  if (view.source === 'forced' && view.forced) return view.forced;
  if (view.source === 'session' && view.model) return view.model;
  if (!view.started && draft) return draft;
  return CHAT_MODEL_AUTO;
}

/**
 * What a message carries as its model check: the chat's choice, a new chat's
 * explicit pick, or `auto`. A model fixed by the administrator is sent as
 * `auto`: it was never the user's choice, so it must not become a stored pin
 * if the force is lifted before the message arrives.
 */
export function wireModel(view: ModelView, draft: string | null): { model: string; sessionId: string | null } {
  const model = view.source === 'forced' ? CHAT_MODEL_AUTO : pickerValue(view, draft);
  return { model, sessionId: view.sessionId };
}

/**
 * Whether the picker is left out of the header: the workspace setting does not
 * let this account choose, or the administrator fixed the model. Either way
 * every chat runs on what the administrator configured.
 */
export function isPickerHidden(view: ModelView): boolean {
  return view.managed || view.source === 'forced';
}

/** Whether the picker can be used at all. */
export function isPickerLocked(view: ModelView): boolean {
  return view.source === 'forced' || !view.canChange;
}

/** A short label for a `provider/model` reference. */
export function modelLabel(id: string): string {
  const slash = id.indexOf('/');
  return slash >= 0 ? id.slice(slash + 1) : id;
}

/**
 * Labels for a list of models: the short name, or the full reference where two
 * providers serve the same name (they can differ in cost and where data goes).
 */
export function optionLabels(ids: string[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const id of ids) counts.set(modelLabel(id), (counts.get(modelLabel(id)) ?? 0) + 1);
  return new Map(ids.map((id) => [id, (counts.get(modelLabel(id)) ?? 0) > 1 ? id : modelLabel(id)]));
}

/**
 * A draft is only kept for a chat that has not started: once a session
 * exists, its stored choice is what counts. Returns the draft to keep.
 */
export function keepDraft(view: ModelView, draft: string | null): string | null {
  if (view.started || !draft) return null;
  const option = view.options.find((o) => o.id === draft);
  return option?.available && view.source !== 'forced' ? draft : null;
}
