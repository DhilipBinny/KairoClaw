import { describe, it, expect, vi } from 'vitest';
import type { GatewayConfig } from '@agw/types';
import type { SessionRow } from '@agw/memory-engine';
import { handleSlashCommand, type SlashCommandContext } from '../slash-commands.js';

const session: SessionRow = {
  id: 'current-session', tenant_id: 't1', user_id: 'u1', channel: 'telegram', chat_id: 'telegram:111', model: null,
  input_tokens: 0, output_tokens: 0, turns: 1, metadata: '{}',
  created_at: '2027-01-01T00:00:00.000Z', updated_at: '2027-01-01T00:00:00.000Z', expires_at: null,
};

const context = (extra: Partial<SlashCommandContext> = {}): SlashCommandContext => ({
  messageStore: { listBySession: vi.fn().mockResolvedValue([]) } as unknown as SlashCommandContext['messageStore'],
  sessionStore: { mutateMetadata: vi.fn() },
  config: { model: { primary: 'test/model' } } as GatewayConfig,
  session,
  tenantId: 't1',
  ...extra,
});

describe('/status image line', () => {
  it('shows the host-supplied daily image count', async () => {
    const imageUsageToday = vi.fn().mockResolvedValue({ count: 0, limit: 25 });

    const result = await handleSlashCommand('/status', '', context({ imageUsageToday }));

    expect(result?.text).toContain('- Images today: 0/25 (UTC)\n- Updated:');
  });

  it('omits the line when the host offers no count', async () => {
    const result = await handleSlashCommand('/status', '', context());

    expect(result?.text).not.toContain('Images today');
  });

  it('omits the line and keeps the status when the count read fails', async () => {
    const imageUsageToday = vi.fn().mockRejectedValue(new Error('read failed'));

    const result = await handleSlashCommand('/status', '', context({ imageUsageToday }));

    expect([result?.text.includes('Images today'), result?.text.startsWith('**Session Status**')]).toEqual([false, true]);
  });
});
