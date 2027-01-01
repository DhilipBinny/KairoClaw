import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Context } from 'grammy';
import type { GatewayConfig } from '@agw/types';
import { createTelegramChannel } from '../telegram.js';

type Buffering = {
  bufferMediaGroupImage(id: string, ctx: Context, image: { data: string; mimeType: string }, caption: string): void;
  handleMessage: ReturnType<typeof vi.fn>;
};

const IMG = { data: 'x', mimeType: 'image/jpeg' };
const REPLY = { message_id: 1, date: 0, chat: { id: 1, type: 'private' }, text: 'Which one?' };

function ctx(message: Record<string, unknown>): Context {
  return { message: { message_id: 2, date: 0, chat: { id: 1, type: 'private' }, media_group_id: 'g1', ...message } } as unknown as Context;
}

function channel(): Buffering {
  const ch = createTelegramChannel({ channels: { telegram: {} }, agent: { workspace: '/tmp' } } as unknown as GatewayConfig, {} as never, 't1') as unknown as Buffering;
  ch.handleMessage = vi.fn(async () => {});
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

    const [usedCtx, text, images, replyMessage] = ch.handleMessage.mock.calls[0]!;
    expect([usedCtx, text, images.length, replyMessage]).toEqual([second, 'these two', 2, first.message]);
  });

  it('passes no reply when no album item is a reply', async () => {
    const ch = channel();

    ch.bufferMediaGroupImage('g1', ctx({}), IMG, '');
    await vi.runAllTimersAsync();

    expect(ch.handleMessage.mock.calls[0]![3]).toBeUndefined();
  });
});
