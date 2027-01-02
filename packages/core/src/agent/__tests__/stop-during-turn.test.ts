/**
 * A turn stopped while it runs: it starts no more tools, delivers no files as
 * results, and a stop once it commits its result changes nothing.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAgent, type AgentContext } from '../loop.js';
import type { InboundMessage, GatewayConfig, ProviderResponse } from '@agw/types';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const DONE = { text: 'done', usage: { inputTokens: 1, outputTokens: 1 } } as unknown as ProviderResponse;
const INBOUND = { text: 'send it', channel: 'web', chatId: 'web:test:main', chatType: 'private' } as InboundMessage;

let workspace: string;

afterEach(() => { fs.rmSync(workspace, { recursive: true, force: true }); });

function context(overrides: Partial<AgentContext>): AgentContext {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-turn-'));
  const config = {
    model: { primary: 'anthropic/claude-sonnet-4-20250514', fallback: '', fallbackChain: [] },
    agent: {
      name: 'Test', workspace, maxToolRounds: 5,
      compactionThreshold: 0.75, softCompactionThreshold: 0.5, keepRecentMessages: 10,
      routing: { enabled: false }, sessionMemory: { enabled: false },
    },
    gateway: { port: 3000, host: '0.0.0.0', token: '' },
    providers: {}, _stateDir: workspace,
  } as unknown as GatewayConfig;
  const session = {
    id: 'sess-test', tenant_id: 'default', user_id: null, channel: 'web', chat_id: 'web:test:main',
    model: 'anthropic/claude-sonnet-4-20250514', input_tokens: 0, output_tokens: 0, turns: 0, metadata: '{}',
    created_at: new Date(0).toISOString(), updated_at: new Date(0).toISOString(), expires_at: null,
  } as unknown as AgentContext['session'];
  return {
    db: {} as never, config, session, tenantId: 'default', scopeKey: 'user-1',
    model: 'anthropic/claude-sonnet-4-20250514', ephemeral: true, tools: [],
    callLLM: async () => DONE,
    ...overrides,
  };
}

/** A file the conversation may deliver, as a tool result would name it. */
function mediaResult() {
  const file = path.join(workspace, 'scopes', 'user-1', 'out.png');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, PNG);
  return { success: true, _media: [{ type: 'image', filePath: file, fileName: 'out.png', mimeType: 'image/png' }] };
}

type Sdk = { _executeTool: (n: string, a: Record<string, unknown>) => Promise<string> };

describe('a stop while the turn runs', () => {
  it('returns no files a tool produced before the stop', async () => {
    const stop = new AbortController();
    const toolRound = { text: '', usage: { inputTokens: 1, outputTokens: 1 }, toolCalls: [{ id: 't1', type: 'function', function: { name: 'send_file', arguments: '{}' } }] } as unknown as ProviderResponse;
    const callLLM = vi.fn()
      .mockResolvedValueOnce(toolRound)
      .mockImplementationOnce(async () => { stop.abort(); throw new Error('aborted'); });
    const ctx = context({ signal: stop.signal, callLLM } as Partial<AgentContext>);

    const result = await runAgent(INBOUND, {}, { ...ctx, executeTool: async () => mediaResult() } as AgentContext);

    expect([result.aborted, result.media]).toEqual([true, undefined]);
  });

  it('returns the files a tool produced when nothing stops the turn', async () => {
    const toolRound = { text: '', usage: { inputTokens: 1, outputTokens: 1 }, toolCalls: [{ id: 't1', type: 'function', function: { name: 'send_file', arguments: '{}' } }] } as unknown as ProviderResponse;
    const callLLM = vi.fn().mockResolvedValueOnce(toolRound).mockResolvedValue(DONE);
    const ctx = context({ callLLM } as Partial<AgentContext>);

    const result = await runAgent(INBOUND, {}, { ...ctx, executeTool: async () => mediaResult() } as AgentContext);

    expect(result.media?.map((m) => m.fileName)).toEqual(['out.png']);
  });

  it('starts no tool from a provider callback that arrives after the stop', async () => {
    const stop = new AbortController();
    const executeTool = vi.fn(async () => 'ran');
    const callLLM = vi.fn(async (args: Sdk) => { stop.abort(); await args._executeTool('send_file', {}); return DONE; });

    await runAgent(INBOUND, {}, context({ signal: stop.signal, callLLM, executeTool } as unknown as Partial<AgentContext>));

    expect(executeTool).not.toHaveBeenCalled();
  });

  it('gives a tool run by the provider the turn\'s stop signal', async () => {
    const stop = new AbortController();
    const seen: Array<AbortSignal | undefined> = [];
    const executeTool = vi.fn(async (_n: string, _a: unknown, ctx: { signal?: AbortSignal }) => { seen.push(ctx.signal); return 'ok'; });
    const callLLM = vi.fn(async (args: Sdk) => { await args._executeTool('lookup', {}); return DONE; });

    await runAgent(INBOUND, {}, context({ signal: stop.signal, callLLM, executeTool } as unknown as Partial<AgentContext>));

    expect(seen).toEqual([stop.signal]);
  });

  it('finishes as stopped when the stop lands just before the result is committed', async () => {
    const result = await runAgent(INBOUND, {}, context({ closeCancellation: () => false }));

    expect(result.aborted).toBe(true);
  });

  it('commits a completed result once the stop window is closed', async () => {
    const close = vi.fn(() => true);

    const result = await runAgent(INBOUND, {}, context({ closeCancellation: close }));

    expect([result.aborted, result.text, close.mock.calls.length]).toEqual([undefined, 'done', 1]);
  });
});
