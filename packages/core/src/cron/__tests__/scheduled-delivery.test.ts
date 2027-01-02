import { describe, it, expect, vi } from 'vitest';
import type { MediaAttachment } from '@agw/types';
import { createScheduledDeliverer, missingRecipientError, type ScheduledDeliveryDeps } from '../scheduled-delivery.js';

const IMAGE: MediaAttachment = { type: 'image', filePath: '/ws/scopes/u1/media/a.png', fileName: 'a.png', mimeType: 'image/png', scopeKey: 'u1' };

function deps(allowed = true) {
  const target = { sendToChat: vi.fn(async () => {}), sendMediaToChat: vi.fn(async () => {}) };
  const d = {
    checkOutbound: vi.fn(async () => (allowed ? { allowed: true } : { allowed: false, reason: 'not on the allowlist' })),
    messaging: vi.fn(() => target),
    broadcastToUser: vi.fn(),
    broadcastToAdmins: vi.fn(),
    warn: vi.fn(),
  } satisfies ScheduledDeliveryDeps;
  return { d, target };
}

describe('scheduled delivery to messaging channels', () => {
  it.each(['telegram', 'whatsapp'])('refuses %s output without a recipient before any policy check or send', async (channel) => {
    const { d, target } = deps();

    await expect(createScheduledDeliverer(d)('report', channel, undefined, [IMAGE], 'u1')).rejects.toThrow(missingRecipientError(channel as 'telegram'));

    expect([d.checkOutbound.mock.calls.length, target.sendToChat.mock.calls.length, target.sendMediaToChat.mock.calls.length]).toEqual([0, 0, 0]);
  });

  it('refuses a blank Telegram recipient for text output', async () => {
    const { d, target } = deps();

    await expect(createScheduledDeliverer(d)('report', 'telegram', '   ', undefined, 'u1')).rejects.toThrow(/explicit recipient/);

    expect([d.checkOutbound.mock.calls.length, target.sendToChat.mock.calls.length]).toEqual([0, 0]);
  });

  it('sends nothing to a recipient the outbound policy denies', async () => {
    const { d, target } = deps(false);

    await expect(createScheduledDeliverer(d)('report', 'telegram', '1001', [IMAGE], 'u1')).rejects.toThrow(/outbound policy/);

    expect([target.sendToChat.mock.calls.length, target.sendMediaToChat.mock.calls.length]).toEqual([0, 0]);
  });

  it('sends media to an allowed explicit recipient', async () => {
    const { d, target } = deps();

    await createScheduledDeliverer(d)('report', 'telegram', ' 1001 ', [IMAGE], 'u1');

    expect(target.sendMediaToChat.mock.calls).toEqual([[[IMAGE], 'report', '1001']]);
  });

  it('sends text to an allowed explicit recipient', async () => {
    const { d, target } = deps();

    await createScheduledDeliverer(d)('report', 'telegram', '1001', undefined, 'u1');

    expect(target.sendToChat.mock.calls).toEqual([['report', '1001']]);
  });

  it('routes web output to the job owner only', async () => {
    const { d } = deps();

    await createScheduledDeliverer(d)('report', 'web', undefined, undefined, 'u1');

    expect([d.broadcastToUser.mock.calls[0]![0], d.broadcastToAdmins.mock.calls.length]).toEqual(['u1', 0]);
  });
});
