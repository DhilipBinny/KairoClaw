/**
 * Replies that are running right now, one per conversation, so a typed
 * `/stop` can cancel one without waiting behind it in the turn queue.
 *
 * One registry serves one tenant (one agent runner); conversations are keyed
 * by channel and canonical chat id, which already name their account.
 *
 * A turn is registered when it leaves the queue and is about to run, and
 * released when it settles. Stopping only signals its abort controller: the
 * turn itself keeps its queue slot until it has actually finished.
 */

/** Which conversation a turn answers and who started it. */
export interface TurnOwner {
  channel: string;
  chatId: string;
  /** Authenticated account or messaging sender that started the turn. */
  actorId: string;
}

/**
 * One turn's stop switch. Stopping signals the turn only until it starts
 * committing a completed result; after that a stop reports nothing to stop,
 * so "Stopping…" is never followed by a normal completion.
 */
export class TurnCancellation {
  private readonly controller = new AbortController();
  private committed = false;

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Signal the turn. True only for a newly stopped turn that has not begun committing. */
  stop(): boolean {
    if (this.committed || this.controller.signal.aborted) return false;
    this.controller.abort();
    return true;
  }

  /** The turn is about to commit. False when it was already stopped. */
  close(): boolean {
    if (this.controller.signal.aborted) return false;
    this.committed = true;
    return true;
  }
}

/** Handle for a registered turn. */
export interface ActiveTurn {
  /** Remove the turn; does nothing once a newer turn took its place. */
  release(): void;
}

/** Outcome of a stop request. */
export type StopOutcome = 'stopping' | 'none';

interface Entry {
  actorId: string;
  cancellation: TurnCancellation;
}

function conversationKey(channel: string, chatId: string): string {
  return `${channel}\u0000${chatId}`;
}

export class ActiveTurns {
  private readonly turns = new Map<string, Entry>();

  /** Register a turn that is starting; `cancellation` is the switch its runner observes. */
  start(owner: TurnOwner, cancellation: TurnCancellation): ActiveTurn {
    if (!owner.actorId) throw new Error('A running turn needs the actor that started it');
    const key = conversationKey(owner.channel, owner.chatId);
    const entry: Entry = { actorId: owner.actorId, cancellation };
    this.turns.set(key, entry);
    return {
      release: () => {
        if (this.turns.get(key) === entry) this.turns.delete(key);
      },
    };
  }

  /**
   * Signal the conversation's running turn if `actorId` started it.
   * `none` when nothing runs, another actor started it, it is already
   * stopping, or it has begun committing its completed result.
   */
  stop(channel: string, chatId: string, actorId: string): StopOutcome {
    const entry = this.turns.get(conversationKey(channel, chatId));
    if (!entry || !actorId || entry.actorId !== actorId) return 'none';
    return entry.cancellation.stop() ? 'stopping' : 'none';
  }

  get size(): number {
    return this.turns.size;
  }
}
