import { describe, it, expect, vi } from 'vitest';
import type { GatewayConfig } from '@agw/types';
import type { SessionRow } from '@agw/memory-engine';
import { handleSlashCommand, type SessionListEntry, type SlashCommandContext } from '../slash-commands.js';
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

  it('renders channel, date in the agent timezone, title and turns for each session', async () => {
    const entry: SessionListEntry = { channel: 'telegram', title: 'generate a fox image', turns: 5, updatedAt: '2027-01-02T01:40:00.000Z' };
    const config = { model: { primary: 'test/model' }, agent: { timezone: 'Asia/Singapore' } } as GatewayConfig;

    const result = await handleSlashCommand('/sessions', '', baseContext({ config, listVisibleSessions: vi.fn().mockResolvedValue([entry]) }));

    expect(result?.text).toBe('**Your Sessions** (1)\n- Telegram · 2 Jan 09:40 — "generate a fox image" (5 turns)');
  });

  it('shows dates in UTC when the configured timezone is invalid', async () => {
    const entry: SessionListEntry = { channel: 'whatsapp', title: '', turns: 1, updatedAt: '2027-01-02T01:40:00.000Z' };
    const config = { model: { primary: 'test/model' }, agent: { timezone: 'Not/AZone' } } as GatewayConfig;

    const result = await handleSlashCommand('/sessions', '', baseContext({ config, listVisibleSessions: vi.fn().mockResolvedValue([entry]) }));

    expect(result?.text).toBe('**Your Sessions** (1)\n- WhatsApp · 2 Jan 01:40 (1 turn)');
  });

  it('shows an unknown channel as stored and leaves out an unreadable date', async () => {
    const entry: SessionListEntry = { channel: 'slack', title: 'hi', turns: 2, updatedAt: 'not-a-date' };

    const result = await handleSlashCommand('/sessions', '', baseContext({ listVisibleSessions: vi.fn().mockResolvedValue([entry]) }));

    expect(result?.text).toBe('**Your Sessions** (1)\n- slack — "hi" (2 turns)');
  });

  it('reports no sessions when the caller has none', async () => {
    const listVisibleSessions = vi.fn().mockResolvedValue([]);

    const result = await handleSlashCommand('/sessions', '', baseContext({ listVisibleSessions }));

    expect(result?.text).toBe('**Your Sessions** (0)\nNone');
  });
});
