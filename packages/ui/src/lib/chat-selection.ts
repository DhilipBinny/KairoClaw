/**
 * Which conversation the chat view shows, and whether it may send there.
 *
 * Every switch (sidebar pick, New chat, reconnect) starts a selection with a
 * fresh id. The server confirms it with `chat.selected` echoing that id, and
 * only then may the view send. Replies carrying an older id, history for
 * another conversation and run events of a conversation left behind are
 * ignored, so a slow answer can never paint the wrong chat.
 */

export type SelectionStatus = 'pending' | 'ready' | 'failed';

export interface Selection {
  id: string;
  sessionKey: string;
  /** Stored session being viewed; null for the account's own chat by key. */
  sessionId: string | null;
  status: SelectionStatus;
  /** Confirmed by the server: this view may continue the conversation. */
  writable: boolean;
  /** The conversation's stored messages are shown (or it is confirmed new). */
  historyLoaded: boolean;
}

let counter = 0;

export function beginSelection(sessionKey: string, sessionId: string | null): Selection {
  counter += 1;
  return { id: `sel-${counter}`, sessionKey, sessionId, status: 'pending', writable: false, historyLoaded: false };
}

/** The selection after a `chat.selected` reply, or null when the reply is stale. */
export function applySelected(current: Selection, msg: Record<string, unknown>): Selection | null {
  if (msg.selectionId !== current.id) return null;
  const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : current.sessionId;
  return {
    ...current,
    sessionId,
    status: 'ready',
    writable: msg.writable === true,
    // A key with no stored session yet is a new chat: nothing to load.
    historyLoaded: current.historyLoaded || sessionId === null,
  };
}

/** The same conversation, selected again (reconnect): a fresh id, confirmation and load. */
export function reselect(current: Selection): Selection {
  return beginSelection(current.sessionKey, current.sessionId);
}

/** The selection after a `chat.select.error` reply, or null when the reply is stale. */
export function applySelectError(current: Selection, msg: Record<string, unknown>): Selection | null {
  if (msg.selectionId !== current.id) return null;
  return { ...current, status: 'failed', writable: false };
}

export function canSend(selection: Selection, connected: boolean, streaming: boolean): boolean {
  return connected && selection.status === 'ready' && selection.writable && selection.historyLoaded && !streaming;
}

/**
 * Whether a run event (ack, delta, tool, done, error) belongs in this view.
 * It must name the open conversation and the view must be writable (read-only
 * views share a bare key with the viewer's own chat). An acknowledgement is
 * accepted only while this view awaits one; other run events only for the run
 * the view follows. Events without a run id are refusals of a send.
 */
export function acceptsRunEvent(
  selection: Selection,
  currentRunId: string | null,
  awaitingAck: boolean,
  msg: Record<string, unknown>,
): boolean {
  if (!selection.writable) return false;
  if (typeof msg.sessionKey === 'string' && msg.sessionKey !== selection.sessionKey) return false;
  if (msg.type === 'chat.ack') return awaitingAck;
  if (typeof msg.runId === 'string') return msg.runId === currentRunId;
  return true;
}

/**
 * Whether socket history answers the read the view is waiting for: the
 * latest history request, for the open conversation.
 */
export function acceptsHistory(selection: Selection, historyId: string | null, msg: Record<string, unknown>): boolean {
  if (historyId === null || msg.historyId !== historyId) return false;
  if (msg.sessionKey !== selection.sessionKey) return false;
  // A failure or "not found" answers the read whatever session it named.
  if (msg.failed === true || msg.found === false) return true;
  return selection.sessionId === null || msg.sessionId === selection.sessionId;
}
