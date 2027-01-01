import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAgent, type AgentContext } from '../loop.js';
import type { InboundMessage, GatewayConfig, ProviderResponse, Message, MediaAttachment, AgentResult } from '@agw/types';
import type { SubAgentRegistry } from '../subagent-registry.js';

const PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString('base64');
const DONE = { text: 'done', usage: { inputTokens: 1, outputTokens: 1 } } as unknown as ProviderResponse;

let workspace: string;

function context(overrides: Partial<AgentContext>): AgentContext {
  const config = {
    model: { primary: 'anthropic/claude-sonnet-4-20250514', fallback: '', fallbackChain: [] },
    agent: {
      name: 'Test', workspace, maxToolRounds: 5,
      compactionThreshold: 0.75, softCompactionThreshold: 0.5, keepRecentMessages: 10,
      routing: { enabled: false }, sessionMemory: { enabled: false },
    },
    gateway: { port: 3000, host: '0.0.0.0', token: '' },
    providers: {},
  } as unknown as GatewayConfig;
  const session = {
    id: 'sess-test', tenant_id: 'default', user_id: null, channel: 'web', chat_id: 'web:test:main',
    model: 'anthropic/claude-sonnet-4-20250514', input_tokens: 0, output_tokens: 0, turns: 0, metadata: '{}',
    created_at: new Date(0).toISOString(), updated_at: new Date(0).toISOString(), expires_at: null,
  } as unknown as AgentContext['session'];
  return {
    db: {} as never, config, session, tenantId: 'default',
    model: 'anthropic/claude-sonnet-4-20250514', ephemeral: true, tools: [],
    callLLM: async () => DONE,
    ...overrides,
  };
}

function imageMessage(): InboundMessage {
  return {
    text: 'change the background', channel: 'web', chatId: 'web:test:main', chatType: 'private',
    images: [{ data: PNG_BASE64, mimeType: 'image/png' }],
  } as InboundMessage;
}

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('image delivery through the agent loop', () => {
  it('tells the model where the user\'s attached images were saved', async () => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-images-'));
    const callLLM = vi.fn(async (_args: { messages: Message[] }) => DONE);
    await runAgent(imageMessage(), {}, context({
      user: { id: 'user-1', role: 'user', elevated: true } as never, scopeKey: 'user-1', callLLM,
    } as unknown as Partial<AgentContext>));
    expect(JSON.stringify(callLLM.mock.calls[0]![0].messages.at(-1))).toMatch(/Attached images saved at: scopes\/user-1\/media\/\d+-[a-z0-9]+\.png/);
  });

  it('saves a group chat\'s images in the group\'s folder, not the sender\'s', async () => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-images-'));
    const callLLM = vi.fn(async (_args: { messages: Message[] }) => DONE);

    await runAgent(imageMessage(), {}, context({
      user: { id: 'user-1', role: 'user', elevated: true } as never, scopeKey: 'group_telegram_-100', callLLM,
    } as unknown as Partial<AgentContext>));

    expect(JSON.stringify(callLLM.mock.calls[0]![0].messages.at(-1))).toMatch(/Attached images saved at: scopes\/group_telegram_-100\/media\/\d+-[a-f0-9]+\.png/);
    expect(fs.existsSync(path.join(workspace, 'scopes', 'user-1'))).toBe(false);
  });

  it('delivers an image produced by a sub-agent with the parent\'s reply', async () => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-subagent-'));
    const attachment: MediaAttachment = {
      type: 'image', filePath: path.join(workspace, 'image.png'), fileName: 'image.png', mimeType: 'image/png',
    } as MediaAttachment;
    const delivered: MediaAttachment[] = [];
    const inbound = { text: 'make a poster', channel: 'web', chatId: 'web:test:main', chatType: 'private' } as InboundMessage;
    const spawn = { text: '', usage: { inputTokens: 1, outputTokens: 1 }, toolCalls: [{ id: 's1', type: 'function', function: { name: 'spawn_agent', arguments: '{}' } }] } as unknown as ProviderResponse;
    const callLLM = vi.fn().mockResolvedValueOnce(spawn).mockResolvedValue(DONE);
    const result = await runAgent(inbound, { onMedia: (m: MediaAttachment) => { delivered.push(m); } }, context({
      callLLM,
      executeTool: async (_name: string, _args: unknown, ctx: { subagentRegistry: SubAgentRegistry }) => {
        ctx.subagentRegistry.register('child-1', 'poster', async () => ({ text: 'made it', media: [attachment] }) as AgentResult);
        return 'spawned child-1';
      },
    } as unknown as Partial<AgentContext>));
    expect(delivered).toEqual([attachment]);
    expect(result.media).toEqual([attachment]);
  });

  it('applies the outbound secret check and delivers media for tools run by an SDK provider', async () => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-sdk-'));
    const stateDir = workspace;
    const imagePath = path.join(workspace, 'image.png');
    fs.writeFileSync(imagePath, Buffer.from(PNG_BASE64, 'base64'));
    const attachment = { type: 'image', filePath: imagePath, fileName: 'image.png', mimeType: 'image/png' };
    const executeTool = vi.fn(async () => ({ success: true, _media: [attachment] }));
    const secretPrompt = `logo ${'ghp_'}${'0123456789abcdef'.repeat(2)}0123`;
    const sdkCalls: string[] = [];
    const callLLM = vi.fn(async (args: { _executeTool: (name: string, a: Record<string, unknown>) => Promise<string> }) => {
      sdkCalls.push(await args._executeTool('image_generate', { prompt: secretPrompt }));
      sdkCalls.push(await args._executeTool('image_generate', { prompt: 'a plain logo' }));
      return DONE;
    });
    const base = context({ executeTool, callLLM } as unknown as Partial<AgentContext>);
    const result = await runAgent(
      { text: 'logo', channel: 'web', chatId: 'web:test:main', chatType: 'private' } as InboundMessage, {},
      { ...base, config: { ...base.config, _stateDir: stateDir } as GatewayConfig },
    );
    expect(sdkCalls[0]).toContain('BLOCKED');
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(result.media).toEqual([attachment]);
  });
});
