/**
 * Messages the browser sent and replies the server is running for them.
 *
 * Every send carries a client message id. The server echoes it on the
 * acknowledgement (which names the run) or on a refusal. Tracking by that id,
 * per conversation, lets several chats have a message in flight at once:
 * switching views never loses a pending message, a refusal gives back exactly
 * its own draft, and a dropped connection returns every unacknowledged draft
 * to the conversation it came from.
 */

import type { Attachment } from './attachments';

/** What the user sent, as needed to put it back in the composer. */
export interface SentDraft {
  text: string;
  files?: Array<{ path: string; name: string }>;
  /** Picked size and kind per file (same order), kept locally for limit hints. */
  fileMeta?: Array<{ size?: number; isImage?: boolean }>;
  /** Files the server could not use, by position in `files`, with its reason. */
  rejected?: Array<{ index: number; reason: string }>;
  /**
   * The composer's settled chips, exactly as left when switching chats
   * (failed ones included, with their bytes for retry). Memory only; cleared
   * with the account.
   */
  parked?: Attachment[];
}

export interface PendingSend {
  clientMsgId: string;
  sessionKey: string;
  /** Id of the optimistic bubble shown for it. */
  bubbleId: string;
  draft: SentDraft;
}

export class SendTracker {
  private readonly pending = new Map<string, PendingSend>();
  /** Conversation key → id of the run answering it. */
  private readonly runs = new Map<string, string>();
  /** Conversation key → draft handed back after a refusal or lost connection. */
  private readonly drafts = new Map<string, SentDraft>();
  /** Run id → the accepted message it answers, until the run ends. */
  private readonly accepted = new Map<string, PendingSend>();

  start(send: PendingSend): void {
    this.pending.set(send.clientMsgId, send);
  }

  /** A message in this conversation still waits for the server's answer. */
  isSending(sessionKey: string): boolean {
    for (const send of this.pending.values()) {
      if (send.sessionKey === sessionKey) return true;
    }
    return false;
  }

  runFor(sessionKey: string): string | null {
    return this.runs.get(sessionKey) ?? null;
  }

  /** The server accepted the message and started `runId`. */
  acknowledge(clientMsgId: unknown, runId: unknown): PendingSend | null {
    const send = typeof clientMsgId === 'string' ? this.pending.get(clientMsgId) : undefined;
    if (!send || typeof runId !== 'string') return null;
    this.pending.delete(send.clientMsgId);
    this.runs.set(send.sessionKey, runId);
    this.accepted.set(runId, send);
    return send;
  }

  /**
   * An accepted message whose run did no work (refused before any model call)
   * goes back to its conversation as a draft, unless one is already waiting
   * there. Ends the run. Returns the message, if it was known.
   */
  returnAccepted(runId: unknown): PendingSend | null {
    if (typeof runId !== 'string') return null;
    const send = this.accepted.get(runId) ?? null;
    this.endRun(runId);
    if (send && !this.drafts.has(send.sessionKey)) this.drafts.set(send.sessionKey, send.draft);
    return send;
  }

  /**
   * The server answered the message directly (a control command such as a
   * typed /stop): nothing runs and no draft is kept.
   */
  settle(clientMsgId: unknown): PendingSend | null {
    const send = typeof clientMsgId === 'string' ? this.pending.get(clientMsgId) : undefined;
    if (!send) return null;
    this.pending.delete(send.clientMsgId);
    return send;
  }

  /** The server refused the message: keep its draft (and which files it rejected) for its conversation. */
  refuse(clientMsgId: unknown, rejected?: Array<{ index: number; reason: string }>): PendingSend | null {
    const send = typeof clientMsgId === 'string' ? this.pending.get(clientMsgId) : undefined;
    if (!send) return null;
    this.pending.delete(send.clientMsgId);
    this.drafts.set(send.sessionKey, rejected?.length ? { ...send.draft, rejected } : send.draft);
    return send;
  }

  /** A run finished or failed. Returns the conversation it answered, if known. */
  endRun(runId: unknown): string | null {
    if (typeof runId !== 'string') return null;
    this.accepted.delete(runId);
    for (const [key, id] of this.runs) {
      if (id === runId) {
        this.runs.delete(key);
        return key;
      }
    }
    return null;
  }

  /**
   * The connection dropped: the server cancelled its runs, and unacknowledged
   * messages may never have arrived. Their drafts go back to their chats.
   */
  connectionLost(): PendingSend[] {
    const lost = [...this.pending.values()];
    for (const send of lost) this.drafts.set(send.sessionKey, send.draft);
    this.pending.clear();
    this.runs.clear();
    this.accepted.clear();
    return lost;
  }

  /** Keep composer contents for this conversation while another is open. */
  park(sessionKey: string, draft: SentDraft): void {
    this.drafts.set(sessionKey, draft);
  }

  /** The draft returned to this conversation, once. */
  takeDraft(sessionKey: string): SentDraft | null {
    const draft = this.drafts.get(sessionKey) ?? null;
    this.drafts.delete(sessionKey);
    return draft;
  }

  hasDraft(sessionKey: string): boolean {
    return this.drafts.has(sessionKey);
  }

  clear(): void {
    this.pending.clear();
    this.runs.clear();
    this.accepted.clear();
    this.drafts.clear();
  }
}
