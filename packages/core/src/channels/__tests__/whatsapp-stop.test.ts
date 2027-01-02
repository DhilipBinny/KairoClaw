/**
 * WhatsApp: a message handler returns once its reply is queued, so a typed
 * /stop later in the same batch is read while the reply runs and stops it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import type { WAMessage, proto } from 'baileys';
import type { AgentCallbacks, GatewayConfig, InboundMessage } from '@agw/types';
import { NOTHING_TO_STOP_TEXT, STOP_REQUESTED_TEXT } from '@agw/agent-core';
import type { AgentRunner } from '../types.js';

vi.mock('baileys', async (importOriginal) => ({ ...(await importOriginal<object>()), downloadContentFromMessage: vi.fn(), downloadMediaMessage: vi.fn() }));

const { createWhatsAppChannel } = await import('../whatsapp.js');

const OWN_PHONE = '6500000001';
const SENDER = '6500000002';
const PEER = '6500000003';
const SENDER_LID = '300000000000002';
const GROUP = '120363000000000001@g.us';

type Internals = {
  sock: { sendMessage: ReturnType<typeof vi.fn> } & Record<string, unknown>;
  runner: AgentRunner;
  connectedPhone: string;
  ownJid: string;
  handleMessage(msg: WAMessage, text?: string, images?: unknown[]): Promise<void>;
  rememberLidMappings(contacts: Array<Record<string, string>>): void;
  bufferImage(key: string, msg: WAMessage, image: { data: string; mimeType: string }, caption: string): void;
  deliverReply: ReturnType<typeof vi.fn>;
  stop(): Promise<void>;
};

let signals: Array<AbortSignal | undefined>;
let texts: string[];
/** Set after each test: later runs (queued behind held ones) end at once. */
let finishing = false;
let made: Internals[] = [];
let releases: Array<() => void>;
let started: Array<Promise<void>>;
let markStarted: Array<() => void>;

const runner = vi.fn<AgentRunner>(async (inbound: InboundMessage, callbacks?: AgentCallbacks) => {
  texts.push(inbound.text);
  if (finishing) return { text: 'done' } as Awaited<ReturnType<AgentRunner>>;
  const index = signals.length;
  signals.push(callbacks?.signal);
  const released = new Promise<void>((r) => { releases[index] = r; });
  markStarted[index]?.();
  const stopped = new Promise<void>((r) => callbacks?.signal?.addEventListener('abort', () => r(), { once: true }));
  await Promise.race([released, stopped]);
  return (callbacks?.signal?.aborted ? { text: 'partial', aborted: true } : { text: 'done' }) as Awaited<ReturnType<AgentRunner>>;
});

function channel(): Internals {
  const config = {
    channels: { whatsapp: { allowFrom: [], groupAllowFrom: [], groupsEnabled: true, groupRequireMention: false, groupRequireAllowFrom: false, sendReadReceipts: false } },
    agent: { workspace: os.tmpdir() },
  } as unknown as GatewayConfig;
  const ch = createWhatsAppChannel(config, {} as never, 't1') as unknown as Internals;
  ch.sock = { user: { id: `${OWN_PHONE}:3@s.whatsapp.net` }, sendPresenceUpdate: vi.fn(async () => {}), sendMessage: vi.fn(async () => ({})), readMessages: vi.fn(), end: vi.fn() };
  ch.runner = runner;
  ch.connectedPhone = OWN_PHONE;
  ch.ownJid = `${OWN_PHONE}@s.whatsapp.net`;
  ch.deliverReply = vi.fn(async () => {});
  made.push(ch);
  return ch;
}

function text(body: string, from: { jid?: string; participant?: string } = {}): WAMessage {
  const content: proto.IMessage = { conversation: body };
  return { key: { remoteJid: from.jid ?? `${SENDER}@s.whatsapp.net`, participant: from.participant, fromMe: false, id: 'M1' }, pushName: 'Sam', message: content } as WAMessage;
}

const sentTexts = (ch: Internals) => ch.sock.sendMessage.mock.calls.map((call) => (call[1] as { text?: string }).text);

beforeEach(() => {
  signals = []; texts = []; releases = []; started = []; markStarted = [];
  for (let i = 0; i < 3; i++) started.push(new Promise<void>((r) => { markStarted.push(r); }));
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

describe('WhatsApp ingress', () => {
  it('returns from the handler while the reply is still running', async () => {
    const ch = channel();

    await ch.handleMessage(text('long task'));
    await started[0];

    expect(ch.deliverReply).not.toHaveBeenCalled();
  });

  it('replies to the address the message came from', async () => {
    const ch = channel();
    ch.rememberLidMappings([{ lid: `${SENDER_LID}@lid`, id: `${SENDER}@s.whatsapp.net` }]);
    await ch.handleMessage(text('long task', { jid: `${SENDER_LID}@lid` }));
    await started[0];

    releases[0]!();
    await ch.stop();

    expect(ch.deliverReply.mock.calls[0]![0]).toBe(`${SENDER_LID}@lid`);
  });

  it('queues images still being collected before a message sent right after them', async () => {
    const ch = channel();
    ch.bufferImage(`${SENDER}@s.whatsapp.net`, text(''), { data: 'aW1n', mimeType: 'image/jpeg' }, '');

    await ch.handleMessage(text('what is in it?'));
    await started[0];
    releases[0]!();
    await started[1];

    expect(texts).toEqual(["What's in this image?", 'what is in it?']);
  });

  it('makes a replacement channel wait for the old one\'s reply to the same chat', async () => {
    const old = channel();
    await old.handleMessage(text('long task'));
    await started[0];
    const replacement = channel();

    await replacement.handleMessage(text('next'));
    await new Promise((r) => setTimeout(r, 20));
    const startedEarly = runner.mock.calls.length;
    releases[0]!();
    await started[1];

    expect([startedEarly, runner.mock.calls.length]).toEqual([1, 2]);
  });

  it('delivers replies under way before closing the connection', async () => {
    const ch = channel();
    await ch.handleMessage(text('long task'));
    await started[0];
    const sock = ch.sock as unknown as { end: ReturnType<typeof vi.fn> };
    const order: string[] = [];
    ch.deliverReply.mockImplementation(async () => { order.push(sock.end.mock.calls.length ? 'after close' : 'delivered'); });

    const stopping = ch.stop();
    releases[0]!();
    await stopping;

    expect([order, sock.end.mock.calls.length]).toEqual([['delivered'], 1]);
  });

  it('accepts no message once the channel is stopping', async () => {
    const ch = channel();
    const stopping = ch.stop();

    await ch.handleMessage(text('late'));
    await stopping;

    expect(runner).not.toHaveBeenCalled();
  });
});

describe('WhatsApp typed /stop', () => {
  it('stops the running reply', async () => {
    const ch = channel();
    await ch.handleMessage(text('long task'));
    await started[0];

    await ch.handleMessage(text('/stop'));

    expect([sentTexts(ch).includes(STOP_REQUESTED_TEXT), signals[0]?.aborted]).toEqual([true, true]);
  });

  it('says nothing is running when idle, and runs no turn', async () => {
    const ch = channel();

    await ch.handleMessage(text('/stop'));

    expect([sentTexts(ch), runner.mock.calls.length]).toEqual([[NOTHING_TO_STOP_TEXT], 0]);
  });

  it('reaches a reply started from the sender\'s LID address', async () => {
    const ch = channel();
    ch.rememberLidMappings([{ lid: `${SENDER_LID}@lid`, id: `${SENDER}@s.whatsapp.net` }]);
    await ch.handleMessage(text('long task', { jid: `${SENDER_LID}@lid` }));
    await started[0];

    await ch.handleMessage(text('/stop'));

    expect(signals[0]?.aborted).toBe(true);
  });

  it('never treats a caption as a stop', async () => {
    const ch = channel();
    await ch.handleMessage(text('long task'));
    await started[0];

    await ch.handleMessage(text(''), '/stop', [{ data: 'x', mimeType: 'image/jpeg' }]);

    expect(signals[0]?.aborted).toBe(false);
  });

  it('cannot stop another group member\'s reply', async () => {
    const ch = channel();
    await ch.handleMessage(text('long task', { jid: GROUP, participant: `${SENDER}@s.whatsapp.net` }));
    await started[0];

    await ch.handleMessage(text('/stop', { jid: GROUP, participant: `${PEER}@s.whatsapp.net` }));

    expect([sentTexts(ch).includes(NOTHING_TO_STOP_TEXT), signals[0]?.aborted]).toEqual([true, false]);
  });

  it('accepts /stop after a mention of this account', async () => {
    const ch = channel();
    await ch.handleMessage(text('long task'));
    await started[0];

    await ch.handleMessage(text(`@${OWN_PHONE} /stop`));

    expect(signals[0]?.aborted).toBe(true);
  });

  it('lets no group message without a participant stop a reply', async () => {
    const ch = channel();
    await ch.handleMessage(text('long task', { jid: GROUP }));
    await started[0];

    await ch.handleMessage(text('/stop', { jid: GROUP }));

    expect([sentTexts(ch).includes(NOTHING_TO_STOP_TEXT), signals[0]?.aborted]).toEqual([true, false]);
  });

  it('lets the group member who asked stop their reply', async () => {
    const ch = channel();
    await ch.handleMessage(text('long task', { jid: GROUP, participant: `${SENDER}@s.whatsapp.net` }));
    await started[0];

    await ch.handleMessage(text('/stop', { jid: GROUP, participant: `${SENDER}@s.whatsapp.net` }));

    expect(signals[0]?.aborted).toBe(true);
  });
});
