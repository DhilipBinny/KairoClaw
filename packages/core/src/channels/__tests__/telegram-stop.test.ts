/**
 * Telegram: a message handler returns once its reply is queued, so a typed
 * /stop is read while the reply runs and stops it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Context } from 'grammy';
import type { AgentCallbacks, GatewayConfig, InboundMessage } from '@agw/types';
import { NOTHING_TO_STOP_TEXT, STOP_REQUESTED_TEXT } from '@agw/agent-core';
import { createTelegramChannel } from '../telegram.js';
import type { AgentRunner } from '../types.js';

type Internals = {
  runner: AgentRunner;
  bot: unknown;
  handleMessage(ctx: Context, text?: string, images?: unknown[]): Promise<void>;
  admitChat: ReturnType<typeof vi.fn>;
  downloadFileAsBase64: ReturnType<typeof vi.fn>;
  bufferMediaGroupImage(id: string, ctx: Context, image: { fileId: string; mimeType: string }, caption: string): void;
  flushAlbumsFrom(ctx: Context): Promise<void>;
  deliverReply: ReturnType<typeof vi.fn>;
  stop(): Promise<void>;
};

const GROUP = -100;

let signals: Array<AbortSignal | undefined>;
/** Set after each test: later runs (queued behind held ones) end at once. */
let finishing = false;
let made: Internals[] = [];
let texts: string[];
let releases: Array<() => void>;
let started: Array<Promise<void>>;
let markStarted: Array<() => void>;

function expectTurns(count: number): void {
  started = []; markStarted = [];
  for (let i = 0; i < count; i++) started.push(new Promise<void>((r) => { markStarted.push(r); }));
}

const runner = vi.fn<AgentRunner>(async (inbound: InboundMessage, callbacks?: AgentCallbacks) => {
  if (finishing) return { text: 'done' } as Awaited<ReturnType<AgentRunner>>;
  const index = signals.length;
  signals.push(callbacks?.signal);
  texts.push(inbound.text);
  const released = new Promise<void>((r) => { releases[index] = r; });
  markStarted[index]?.();
  const stopped = new Promise<void>((r) => callbacks?.signal?.addEventListener('abort', () => r(), { once: true }));
  await Promise.race([released, stopped]);
  return (callbacks?.signal?.aborted ? { text: 'partial', aborted: true } : { text: 'done' }) as Awaited<ReturnType<AgentRunner>>;
});

function channel(): Internals {
  const ch = createTelegramChannel({ channels: { telegram: {} }, agent: { workspace: '/tmp' } } as unknown as GatewayConfig, {} as never, 't1') as unknown as Internals;
  ch.runner = runner;
  ch.bot = { botInfo: { id: 99, username: 'kairo_bot' }, stop: vi.fn() };
  ch.admitChat = vi.fn(async (c: Context) => ({
    chatType: c.chat!.id < 0 ? 'group' : 'private', chatId: `telegram:${c.chat!.id}`, senderId: String(c.from!.id), senderName: 'Sam',
  }));
  ch.deliverReply = vi.fn(async () => {});
  ch.downloadFileAsBase64 = vi.fn(async () => 'aW1n');
  made.push(ch);
  return ch;
}

function ctx(text: string, opts: { chatId?: number; senderId?: number; senderChat?: boolean } = {}): Context & { reply: ReturnType<typeof vi.fn> } {
  const chat = { id: opts.chatId ?? 1, type: (opts.chatId ?? 1) < 0 ? 'supergroup' : 'private' };
  return {
    chat, from: { id: opts.senderId ?? 1, first_name: 'Sam' },
    message: { message_id: 5, date: 0, chat, text, ...(opts.senderChat ? { sender_chat: { id: chat.id, type: 'supergroup', title: 'Team' } } : {}) },
    reply: vi.fn(async () => ({ message_id: 6 })),
    replyWithChatAction: vi.fn(async () => true),
    api: { editMessageText: vi.fn(async () => true) },
  } as unknown as Context & { reply: ReturnType<typeof vi.fn> };
}

const replied = (c: { reply: ReturnType<typeof vi.fn> }) => c.reply.mock.calls.map((call) => call[0]);

beforeEach(() => {
  signals = []; texts = []; releases = [];
  expectTurns(3);
  runner.mockClear();
  finishing = false;
  made = [];
});

afterEach(async () => {
  // The turn queue is shared across channel instances: let every held or
  // queued turn finish so the next test starts on an empty queue.
  finishing = true;
  releases.forEach((r) => r?.());
  await Promise.all(made.map((c) => (c as unknown as { turns: { drain(ms: number): Promise<void> } }).turns.drain(2_000)));
});

describe('Telegram ingress', () => {
  it('returns from the handler while the reply is still running', async () => {
    const ch = channel();

    await ch.handleMessage(ctx('long task'));
    await started[0];

    expect(ch.deliverReply).not.toHaveBeenCalled();
  });

  it('keeps replies to consecutive messages in order', async () => {
    const ch = channel();
    await ch.handleMessage(ctx('first'));
    await ch.handleMessage(ctx('second'));
    await started[0];

    releases[0]!();
    await started[1];

    expect(texts).toEqual(['first', 'second']);
  });

  it('queues an album before a message sent right after it', async () => {
    const ch = channel();
    const album = ctx('');
    ch.bufferMediaGroupImage('g1', album, { fileId: 'f1', mimeType: 'image/jpeg' }, '');
    const followUp = ctx('what is in them?');

    await ch.flushAlbumsFrom(followUp);
    await ch.handleMessage(followUp);
    await started[0];
    releases[0]!();
    await started[1];

    expect(texts).toEqual(["What's in this image?", 'what is in them?']);
  });

  it('accepts no message once the channel is stopping', async () => {
    const ch = channel();
    const stopping = ch.stop();

    await ch.handleMessage(ctx('late'));
    await stopping;

    expect(runner).not.toHaveBeenCalled();
  });

  it('waits for replies under way when the channel stops', async () => {
    const ch = channel();
    await ch.handleMessage(ctx('long task'));
    await started[0];

    const stopping = ch.stop();
    releases[0]!();
    await stopping;

    expect(ch.deliverReply).toHaveBeenCalledTimes(1);
  });
});

describe('Telegram typed /stop', () => {
  it('stops the running reply', async () => {
    const ch = channel();
    await ch.handleMessage(ctx('long task'));
    await started[0];
    const stop = ctx('/stop');

    await ch.handleMessage(stop);

    expect([replied(stop), signals[0]?.aborted]).toEqual([[STOP_REQUESTED_TEXT], true]);
  });

  it('says nothing is running when idle, and runs no turn', async () => {
    const ch = channel();
    const stop = ctx('/stop');

    await ch.handleMessage(stop);

    expect([replied(stop), runner.mock.calls.length]).toEqual([[NOTHING_TO_STOP_TEXT], 0]);
  });

  it('accepts the form addressed to this bot', async () => {
    const ch = channel();
    await ch.handleMessage(ctx('long task'));
    await started[0];

    await ch.handleMessage(ctx('/stop@kairo_bot'));

    expect(signals[0]?.aborted).toBe(true);
  });

  it('ignores the form addressed to another bot', async () => {
    const ch = channel();
    await ch.handleMessage(ctx('long task'));
    await started[0];

    await ch.handleMessage(ctx('/stop@other_bot'));

    expect(signals[0]?.aborted).toBe(false);
  });

  it('never treats a caption as a stop', async () => {
    const ch = channel();
    await ch.handleMessage(ctx('long task'));
    await started[0];

    await ch.handleMessage(ctx(''), '/stop', [{ data: 'x', mimeType: 'image/jpeg' }]);

    expect(signals[0]?.aborted).toBe(false);
  });

  it('cannot stop another group member\'s reply', async () => {
    const ch = channel();
    await ch.handleMessage(ctx('long task', { chatId: GROUP, senderId: 1 }));
    await started[0];
    const stop = ctx('/stop', { chatId: GROUP, senderId: 2 });

    await ch.handleMessage(stop);

    expect([replied(stop), signals[0]?.aborted]).toEqual([[NOTHING_TO_STOP_TEXT], false]);
  });

  it('accepts /stop after a mention of this bot', async () => {
    const ch = channel();
    await ch.handleMessage(ctx('long task'));
    await started[0];

    await ch.handleMessage(ctx('@Kairo_Bot /stop'));

    expect(signals[0]?.aborted).toBe(true);
  });

  it('lets no message sent on behalf of the group stop a reply', async () => {
    const ch = channel();
    await ch.handleMessage(ctx('long task', { chatId: GROUP, senderId: 1087968824, senderChat: true }));
    await started[0];
    const stop = ctx('/stop', { chatId: GROUP, senderId: 1087968824, senderChat: true });

    await ch.handleMessage(stop);

    expect([replied(stop), signals[0]?.aborted]).toEqual([[NOTHING_TO_STOP_TEXT], false]);
  });

  it('lets the group member who asked stop their reply', async () => {
    const ch = channel();
    await ch.handleMessage(ctx('long task', { chatId: GROUP, senderId: 1 }));
    await started[0];

    await ch.handleMessage(ctx('/stop', { chatId: GROUP, senderId: 1 }));

    expect(signals[0]?.aborted).toBe(true);
  });
});
