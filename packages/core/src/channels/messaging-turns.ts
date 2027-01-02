/**
 * Turn dispatch for messaging channels (Telegram, WhatsApp).
 *
 * A message handler queues its turn and returns at once; the reply is
 * produced and delivered in the background. The transport therefore keeps
 * reading updates while a reply runs, so a typed `/stop` is seen straight
 * away instead of after the reply it should cancel.
 *
 * Order: turns are queued synchronously in the order they were dispatched,
 * and replies to one conversation are presented one after another (a reply
 * starts showing only once the previous one was delivered or failed), so a
 * short later answer never overtakes a long earlier one.
 *
 * Lifetime: `close()` stops admission; queued turns that have not started
 * never run; `drain()` waits for the rest and, at its deadline, signals the
 * turns still running. The turn queue is shared by every instance of a
 * channel, so a replacement (hot reload) waits for an old turn on the same
 * conversation to actually settle.
 */

import type { AgentResult } from '@agw/types';
import type { AgentQueue } from '../queue/index.js';
import { ActiveTurns, TurnCancellation, type StopOutcome } from './active-turns.js';
import { MESSAGING_MAX_PENDING_TURNS } from '../constants.js';

/** What the runner call receives to observe a stop. */
export interface TurnStopHooks {
  signal: AbortSignal;
  closeCancellation: () => boolean;
}

/**
 * Which conversation a turn answers and who asked. `actorId` is null when the
 * transport cannot tell who sent the message (an anonymous group admin, a
 * group message without a participant): the turn runs, but no typed /stop can
 * claim it.
 */
export interface MessagingTurnOwner {
  channel: string;
  chatId: string;
  actorId: string | null;
}

export type DispatchOutcome = 'queued' | 'full' | 'closed';

export interface MessagingTurnsOptions {
  /** Shared by every instance of the channel (see the file comment). */
  queue: AgentQueue;
  activeTurns: ActiveTurns;
  /** Reports a presentation failure (the presenter should handle its own errors). */
  onError: (err: unknown) => void;
  maxPending?: number;
}

export class MessagingTurns {
  /** Dispatched turns until both their run and their presentation settled. */
  private readonly tasks = new Set<Promise<unknown>>();
  /** Turns of this instance that are running now. */
  private readonly running = new Set<TurnCancellation>();
  /** Conversation → tail of its presentation chain. */
  private readonly presenting = new Map<string, Promise<void>>();
  private readonly maxPending: number;
  private closed = false;

  constructor(private readonly opts: MessagingTurnsOptions) {
    this.maxPending = opts.maxPending ?? MESSAGING_MAX_PENDING_TURNS;
  }

  /**
   * Queue a turn on its conversation and hand its eventual result to
   * `present`, without waiting for either. `present` starts once the
   * conversation's previous reply was presented.
   */
  dispatch(
    owner: MessagingTurnOwner,
    run: (hooks: TurnStopHooks) => Promise<AgentResult>,
    present: (result: Promise<AgentResult>) => Promise<void>,
  ): DispatchOutcome {
    if (this.closed) return 'closed';
    if (this.tasks.size >= this.maxPending) return 'full';
    const cancel = new TurnCancellation();
    const result = this.opts.queue.enqueue(owner.chatId, async (): Promise<AgentResult> => {
      // Stopped while it waited, or the channel shut down: it never runs.
      if (cancel.signal.aborted || this.closed) return { text: null, aborted: true };
      const active = owner.actorId ? this.opts.activeTurns.start({ ...owner, actorId: owner.actorId }, cancel) : null;
      this.running.add(cancel);
      try {
        return await run({ signal: cancel.signal, closeCancellation: () => cancel.close() });
      } finally {
        this.running.delete(cancel);
        active?.release();
      }
    });

    const previous = this.presenting.get(owner.chatId) ?? Promise.resolve();
    const presented: Promise<void> = previous
      .then(() => present(result))
      .catch((err: unknown) => this.opts.onError(err));
    this.presenting.set(owner.chatId, presented);
    void presented.then(() => {
      if (this.presenting.get(owner.chatId) === presented) this.presenting.delete(owner.chatId);
    });

    // Counted until the run and its presentation have both settled.
    const task = Promise.allSettled([result, presented]);
    this.tasks.add(task);
    void task.then(() => { this.tasks.delete(task); });
    return 'queued';
  }

  /** Stop the sender's running reply in this conversation (typed /stop). */
  stop(channel: string, chatId: string, actorId: string | null): StopOutcome {
    if (!actorId) return 'none';
    return this.opts.activeTurns.stop(channel, chatId, actorId);
  }

  /** Replies queued, running or being delivered. */
  get pending(): number {
    return this.tasks.size;
  }

  /** Accept no more turns; queued ones that have not started never run. */
  close(): void {
    this.closed = true;
  }

  /**
   * Wait for pending replies, at most `timeoutMs`; then signal the turns still
   * running (they keep their queue slot until they actually settle).
   */
  async drain(timeoutMs: number): Promise<void> {
    if (this.tasks.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); });
      try {
        await Promise.race([Promise.allSettled([...this.tasks]).then(() => undefined), timeout]);
      } finally {
        clearTimeout(timer);
      }
    }
    for (const cancel of this.running) cancel.stop();
  }
}
