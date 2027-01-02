import { describe, it, expect, vi } from 'vitest';
import type { AgentResult } from '@agw/types';
import { AgentQueue } from '../../queue/index.js';
import { ActiveTurns } from '../active-turns.js';
import { MessagingTurns } from '../messaging-turns.js';

const OWNER = { channel: 'telegram', chatId: 'telegram:1', actorId: '1' };
const never = () => new Promise<AgentResult>(() => undefined);

function turns(maxPending?: number, onError = vi.fn()) {
  return new MessagingTurns({ queue: new AgentQueue(), activeTurns: new ActiveTurns(), onError, ...(maxPending ? { maxPending } : {}) });
}

describe('MessagingTurns', () => {
  it('turns a message away once the pending limit is reached', () => {
    const t = turns(1);
    t.dispatch(OWNER, never, async () => undefined);

    expect(t.dispatch(OWNER, never, async () => undefined)).toBe('full');
  });

  it('keeps a reply whose presenter returned early counted until its run ends', async () => {
    const t = turns(1);
    t.dispatch(OWNER, never, async () => undefined);
    await new Promise((r) => setTimeout(r, 0));

    expect(t.dispatch(OWNER, never, async () => undefined)).toBe('full');
  });

  it('accepts nothing after it is closed', () => {
    const t = turns();
    t.close();

    expect(t.dispatch(OWNER, never, async () => undefined)).toBe('closed');
  });

  it('presents replies to one conversation in the order they were queued', async () => {
    const t = turns();
    const shown: string[] = [];
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((r) => { releaseFirst = r; });
    t.dispatch(OWNER, async () => ({ text: 'one' }), async (result) => { await firstHeld; shown.push((await result).text ?? ''); });
    t.dispatch(OWNER, async () => ({ text: 'two' }), async (result) => { shown.push((await result).text ?? ''); });
    await new Promise((r) => setTimeout(r, 0));

    releaseFirst();
    await t.drain(1_000);

    expect(shown).toEqual(['one', 'two']);
  });

  it('presents the next reply after one whose presentation failed', async () => {
    const t = turns();
    const shown: string[] = [];
    t.dispatch(OWNER, async () => ({ text: 'one' }), async () => { throw new Error('send failed'); });
    t.dispatch(OWNER, async () => ({ text: 'two' }), async (result) => { shown.push((await result).text ?? ''); });

    await t.drain(1_000);

    expect(shown).toEqual(['two']);
  });

  it('never starts a queued turn once closed', async () => {
    const t = turns();
    let releaseFirst!: () => void;
    const run = vi.fn(async () => ({ text: 'late' }));
    t.dispatch(OWNER, () => new Promise<AgentResult>((r) => { releaseFirst = () => r({ text: 'first' }); }), async (result) => { await result; });
    t.dispatch(OWNER, run, async (result) => { await result; });
    await new Promise((r) => setTimeout(r, 0));

    t.close();
    releaseFirst();
    await t.drain(1_000);

    expect(run).not.toHaveBeenCalled();
  });

  it('signals a turn still running at the drain limit', async () => {
    const t = turns();
    let seen: AbortSignal | undefined;
    t.dispatch(OWNER, async ({ signal }) => { seen = signal; return never(); }, async (result) => { await result; });
    await new Promise((r) => setTimeout(r, 0));

    await t.drain(10);

    expect(seen?.aborted).toBe(true);
  });

  it('refuses a stop from an unidentified sender', () => {
    const t = turns();
    t.dispatch({ ...OWNER, actorId: null }, never, async () => undefined);

    expect(t.stop('telegram', 'telegram:1', null)).toBe('none');
  });

  it('counts a reply as pending until it has been presented', async () => {
    const t = turns();
    t.dispatch(OWNER, async () => ({ text: 'ok' }), async (result) => { await result; });

    await t.drain(1_000);

    expect(t.pending).toBe(0);
  });

  it('reports a presentation failure instead of leaving it unhandled', async () => {
    const onError = vi.fn();
    const t = turns(undefined, onError);
    t.dispatch(OWNER, async () => ({ text: 'ok' }), async () => { throw new Error('send failed'); });

    await t.drain(1_000);

    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('stops waiting at the drain limit', async () => {
    const t = turns();
    t.dispatch(OWNER, never, async (result) => { await result; });

    await t.drain(10);

    expect(t.pending).toBe(1);
  });

  it('stops the running reply of the actor who started it', async () => {
    const t = turns();
    let seen: AbortSignal | undefined;
    let markStarted!: () => void;
    const startedRun = new Promise<void>((r) => { markStarted = r; });
    t.dispatch(OWNER, async ({ signal }) => { seen = signal; markStarted(); return never(); }, async () => undefined);
    await startedRun;

    const outcome = t.stop('telegram', 'telegram:1', '1');

    expect([outcome, seen?.aborted]).toEqual(['stopping', true]);
  });
});
