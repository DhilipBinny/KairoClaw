import { describe, it, expect, vi } from 'vitest';
import type { GatewayConfig } from '@agw/types';
import type { SessionRow } from '@agw/memory-engine';
import { handleSlashCommand, type SlashCommandContext } from '../slash-commands.js';
import { SESSIONS_PRIVATE_ACCOUNT_REQUIRED_TEXT } from '../constants.js';

const row = (id: string, chatId: string, input: number, output: number): SessionRow => ({
  id, tenant_id: 't1', user_id: 'u1', channel: 'telegram', chat_id: chatId, model: null,
  input_tokens: input, output_tokens: output, turns: 2, metadata: '{}',
  created_at: '2027-01-01T00:00:00.000Z', updated_at: '2027-01-01T00:00:00.000Z', expires_at: null,
});

const baseContext = (extra: Partial<SlashCommandContext> = {}): SlashCommandContext => ({
  messageStore: {} as SlashCommandContext['messageStore'],
  sessionStore: { mutateMetadata: vi.fn() },
  config: { model: { primary: 'test/model' } } as GatewayConfig,
  session: row('current', 'telegram:111', 0, 0),
  tenantId: 't1',
  ...extra,
});

describe('/sessions', () => {
  it('refuses when the host supplies no session-list capability', async () => {
    const result = await handleSlashCommand('/sessions', '', baseContext());

    expect(result?.text).toBe(SESSIONS_PRIVATE_ACCOUNT_REQUIRED_TEXT);
  });

  it('renders only the sessions the host-bound capability returns', async () => {
    const own = row('own', 'telegram:111', 10, 5);
    const listVisibleSessions = vi.fn().mockResolvedValue([own]);

    const result = await handleSlashCommand('/sessions', '', baseContext({ listVisibleSessions }));

    expect(result?.text).toBe('**Active Sessions** (1)\n- `telegram:telegram:111` — 2 turns, 15 tokens');
  });

  it('reports no sessions when the caller has none', async () => {
    const listVisibleSessions = vi.fn().mockResolvedValue([]);

    const result = await handleSlashCommand('/sessions', '', baseContext({ listVisibleSessions }));

    expect(result?.text).toBe('**Active Sessions** (0)\nNone');
  });
});
