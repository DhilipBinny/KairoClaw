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

const extraDirs: string[] = [];

afterEach(() => {
  [workspace, ...extraDirs.splice(0)].map((d) => fs.rmSync(d, { recursive: true, force: true }));
});

/** Write a file at workspace/scopes/<scope>/<rel> and return its path. */
function scopedFile(scope: string, rel: string, root = workspace): string {
  const file = path.join(root, 'scopes', scope, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(PNG_BASE64, 'base64'));
  return file;
}

function toolCallOnce(name: string): ReturnType<typeof vi.fn> {
  const call = { text: '', usage: { inputTokens: 1, outputTokens: 1 }, toolCalls: [{ id: 't1', type: 'function', function: { name, arguments: '{}' } }] } as unknown as ProviderResponse;
  return vi.fn().mockResolvedValueOnce(call).mockResolvedValue(DONE);
}

async function runWithTool(media: unknown, stateDir: string, sdk = false): Promise<AgentResult> {
  const executeTool = async () => ({ success: true, _media: [media] });
  const callLLM = sdk
    ? vi.fn(async (args: { _executeTool: (n: string, a: Record<string, unknown>) => Promise<string> }) => { await args._executeTool('send_file', {}); return DONE; })
    : toolCallOnce('send_file');
  const base = context({ callLLM, scopeKey: 'user-1', executeTool } as unknown as Partial<AgentContext>);
  return runAgent(
    { text: 'send it', channel: 'web', chatId: 'web:test:main', chatType: 'private' } as InboundMessage, {},
    { ...base, config: { ...base.config, _stateDir: stateDir } as GatewayConfig },
  );
}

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
    expect([delivered, result.media]).toEqual([[{ ...attachment, scopeKey: null }], [{ ...attachment, scopeKey: null }]]);
  });

  it('applies the outbound secret check and delivers media for tools run by an SDK provider', async () => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-sdk-'));
    const stateDir = workspace;
    const imagePath = scopedFile('user-1', 'image.png');
    const attachment = { type: 'image', filePath: imagePath, fileName: 'image.png', mimeType: 'image/png' };
    const executeTool = vi.fn(async () => ({ success: true, _media: [attachment] }));
    const secretPrompt = `logo ${'ghp_'}${'0123456789abcdef'.repeat(2)}0123`;
    const sdkCalls: string[] = [];
    const callLLM = vi.fn(async (args: { _executeTool: (name: string, a: Record<string, unknown>) => Promise<string> }) => {
      sdkCalls.push(await args._executeTool('image_generate', { prompt: secretPrompt }));
      sdkCalls.push(await args._executeTool('image_generate', { prompt: 'a plain logo' }));
      return DONE;
    });
    const base = context({ executeTool, callLLM, scopeKey: 'user-1' } as unknown as Partial<AgentContext>);
    const result = await runAgent(
      { text: 'logo', channel: 'web', chatId: 'web:test:main', chatType: 'private' } as InboundMessage, {},
      { ...base, config: { ...base.config, _stateDir: stateDir } as GatewayConfig },
    );
    expect(sdkCalls[0]).toContain('BLOCKED');
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(result.media).toEqual([{ ...attachment, scopeKey: 'user-1' }]);
  });

  it('binds a tool attachment to the conversation scope, replacing any scope the tool supplied', async () => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-scope-'));
    const imagePath = scopedFile('user-1', 'image.png');
    const forged = { type: 'image', filePath: imagePath, fileName: 'image.png', mimeType: 'image/png', scopeKey: 'user-2', extra: 'x' };
    const toolCall = { text: '', usage: { inputTokens: 1, outputTokens: 1 }, toolCalls: [{ id: 't1', type: 'function', function: { name: 'send_file', arguments: '{}' } }] } as unknown as ProviderResponse;
    const callLLM = vi.fn().mockResolvedValueOnce(toolCall).mockResolvedValue(DONE);
    const base = context({ callLLM, scopeKey: 'user-1', executeTool: async () => ({ success: true, _media: [forged] }) } as unknown as Partial<AgentContext>);

    const result = await runAgent(
      { text: 'send it', channel: 'web', chatId: 'web:test:main', chatType: 'private' } as InboundMessage, {},
      { ...base, config: { ...base.config, _stateDir: workspace } as GatewayConfig },
    );

    expect(result.media).toEqual([{ type: 'image', filePath: imagePath, fileName: 'image.png', mimeType: 'image/png', scopeKey: 'user-1' }]);
  });

  it.each([['a tool call', false], ['an SDK provider tool call', true]])('keeps a scoped file from a workspace outside the state directory, via %s', async (_path, sdk) => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-ws-'));
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-state-'));
    extraDirs.push(stateDir);
    const doc = scopedFile('user-1', path.join('reports', 'q1.pdf'));

    const result = await runWithTool({ type: 'document', filePath: doc, fileName: 'q1.pdf', mimeType: 'application/pdf' }, stateDir, sdk as boolean);

    expect(result.media?.map((m) => m.filePath)).toEqual([doc]);
  });

  it.each([['a tool call', false], ['an SDK provider tool call', true]])('drops a file in a sibling folder that shares the state directory prefix, via %s', async (_path, sdk) => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-prefix-'));
    const stateDir = path.join(workspace, 'state');
    const sibling = path.join(workspace, 'state-evil', 'media', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png');
    fs.mkdirSync(path.join(stateDir, 'media'), { recursive: true });
    fs.mkdirSync(path.dirname(sibling), { recursive: true });
    fs.writeFileSync(sibling, 'x');

    const result = await runWithTool({ type: 'image', filePath: sibling, fileName: 'x.png', mimeType: 'image/png' }, stateDir, sdk as boolean);

    expect(result.media).toBeUndefined();
  });
});
