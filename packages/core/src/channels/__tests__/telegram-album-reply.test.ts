import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Context } from 'grammy';
import type { GatewayConfig } from '@agw/types';
import { createTelegramChannel } from '../telegram.js';

type Buffering = {
  bufferMediaGroupImage(id: string, ctx: Context, image: { fileId: string; mimeType: string }, caption: string): void;
  handleMessage: ReturnType<typeof vi.fn>;
  admitChat: ReturnType<typeof vi.fn>;
  downloadFileAsBase64: ReturnType<typeof vi.fn>;
};

const IMG = { fileId: 'f1', mimeType: 'image/jpeg' };
const ADMITTED = { chatType: 'private', chatId: 'telegram:1', senderId: '1', senderName: 'Sam' };
const REPLY = { message_id: 1, date: 0, chat: { id: 1, type: 'private' }, text: 'Which one?' };

function inChat(chatId: number, senderId: number, message: Record<string, unknown>): Context {
  const chat = { id: chatId, type: chatId < 0 ? 'supergroup' : 'private' };
  return { chat, from: { id: senderId }, message: { message_id: 2, date: 0, chat, media_group_id: 'g1', ...message } } as unknown as Context;
}

function ctx(message: Record<string, unknown>): Context {
  return inChat(1, 1, message);
}

function channel(): Buffering {
  const ch = createTelegramChannel({ channels: { telegram: {} }, agent: { workspace: '/tmp' } } as unknown as GatewayConfig, {} as never, 't1') as unknown as Buffering;
  ch.handleMessage = vi.fn(async () => {});
  ch.admitChat = vi.fn(async () => ADMITTED);
  ch.downloadFileAsBase64 = vi.fn(async () => 'x');
  return ch;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('album replies', () => {
  it('passes a reply carried by any album item, handled through the captioned item', async () => {
    const ch = channel();
    const first = ctx({ reply_to_message: REPLY });
    const second = ctx({ caption: 'these two' });

    ch.bufferMediaGroupImage('g1', first, IMG, '');
    ch.bufferMediaGroupImage('g1', second, IMG, 'these two');
    await vi.runAllTimersAsync();

    const [usedCtx, text, images, replyMessage, admitted] = ch.handleMessage.mock.calls[0]!;
    expect([usedCtx, text, images.length, replyMessage, admitted]).toEqual([second, 'these two', 2, first.message, ADMITTED]);
  });

  it('passes no reply when no album item is a reply', async () => {
    const ch = channel();

    ch.bufferMediaGroupImage('g1', ctx({}), IMG, '');
    await vi.runAllTimersAsync();

    expect(ch.handleMessage.mock.calls[0]![3]).toBeUndefined();
  });
});

describe('album admission', () => {
  it('admits the album through its captioned item and reply', async () => {
    const ch = channel();
    const first = ctx({ reply_to_message: REPLY });
    const second = ctx({ caption: 'these two' });

    ch.bufferMediaGroupImage('g1', first, IMG, '');
    ch.bufferMediaGroupImage('g1', second, IMG, 'these two');
    await vi.runAllTimersAsync();

    expect(ch.admitChat.mock.calls).toEqual([[second, first.message]]);
  });

  it('fetches no album image before the album is admitted', async () => {
    const ch = channel();
    ch.admitChat.mockResolvedValue(null);

    ch.bufferMediaGroupImage('g1', ctx({ caption: 'hi' }), IMG, 'hi');
    ch.bufferMediaGroupImage('g1', ctx({}), IMG, '');
    await vi.runAllTimersAsync();

    expect([ch.downloadFileAsBase64.mock.calls.length, ch.handleMessage.mock.calls.length]).toEqual([0, 0]);
  });

  it('fetches every image of an admitted album, uncaptioned items included', async () => {
    const ch = channel();

    ch.bufferMediaGroupImage('g1', ctx({ caption: 'hi' }), { fileId: 'a', mimeType: 'image/jpeg' }, 'hi');
    ch.bufferMediaGroupImage('g1', ctx({}), { fileId: 'b', mimeType: 'image/png' }, '');
    await vi.runAllTimersAsync();

    expect(ch.downloadFileAsBase64.mock.calls.map((c) => c[0])).toEqual(['a', 'b']);
  });

  it('keeps the same album ID from two chats apart and fetches only the admitted one', async () => {
    const ch = channel();
    ch.admitChat.mockImplementation(async (c: Context) => (c.chat!.id === 1 ? ADMITTED : null));

    ch.bufferMediaGroupImage('g1', ctx({ caption: 'mine' }), { fileId: 'a', mimeType: 'image/jpeg' }, 'mine');
    ch.bufferMediaGroupImage('g1', inChat(2, 7, { caption: 'theirs' }), { fileId: 'b', mimeType: 'image/jpeg' }, 'theirs');
    await vi.runAllTimersAsync();

    expect([ch.downloadFileAsBase64.mock.calls.map((c) => c[0]), ch.handleMessage.mock.calls.map((c) => c[1])]).toEqual([['a'], ['mine']]);
  });

  it('keeps two senders\' albums with the same ID in one group apart', async () => {
    const ch = channel();

    ch.bufferMediaGroupImage('g1', inChat(-100, 7, { caption: 'first' }), { fileId: 'a', mimeType: 'image/jpeg' }, 'first');
    ch.bufferMediaGroupImage('g1', inChat(-100, 8, { caption: 'second' }), { fileId: 'b', mimeType: 'image/jpeg' }, 'second');
    await vi.runAllTimersAsync();

    expect(ch.handleMessage.mock.calls.map((c) => [c[1], c[2].length])).toEqual([['first', 1], ['second', 1]]);
  });

  it('buffers nothing from an album item with no sender', async () => {
    const ch = channel();
    const noSender = { chat: { id: 1, type: 'private' }, message: { message_id: 2, date: 0, chat: { id: 1, type: 'private' } } } as unknown as Context;

    ch.bufferMediaGroupImage('g1', noSender, IMG, 'hi');
    await vi.runAllTimersAsync();

    expect([ch.admitChat.mock.calls.length, ch.handleMessage.mock.calls.length]).toEqual([0, 0]);
  });
});
