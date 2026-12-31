import { describe, it, expect, vi } from 'vitest';
import type { ChatArgs, GatewayConfig, ProviderResponse } from '@agw/types';
import { createRecordingCaller, type RecordingDependencies, type UsageContext } from '../recording.js';

const CONFIG = {} as GatewayConfig;
const ARGS: ChatArgs = { model: 'anthropic/claude-sonnet-4-6', messages: [], systemPrompt: '' };
const CONTEXT: UsageContext = { tenantId: 't1', billingUserId: 'u1', sessionId: 's1', defaultPurpose: 'chat' };

function response(overrides: Partial<ProviderResponse> = {}): ProviderResponse {
  return { text: 'ok', toolCalls: null, usage: { inputTokens: 1_000_000, outputTokens: 0 }, ...overrides };
}

function setup(reply: ProviderResponse | Error = response()) {
  const record = vi.fn().mockResolvedValue(undefined);
  const call = vi.fn(async (_args: ChatArgs) => {
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const deps: RecordingDependencies = { call, usage: { record }, config: CONFIG };
  return { deps, call, record };
}

describe('createRecordingCaller', () => {
  it('records one row per call with the server-resolved billing identity', async () => {
    const { deps, record } = setup();
    const callLLM = createRecordingCaller(deps, CONTEXT);

    await callLLM(ARGS);

    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0]).toMatchObject({
      tenantId: 't1', userId: 'u1', sessionId: 's1', operation: 'chat',
      model: 'anthropic/claude-sonnet-4-6', provider: 'anthropic', priced: true, costUsd: 3,
    });
  });

  it('records the purpose a call states instead of the default, without sending it to the provider', async () => {
    const { deps, call, record } = setup();
    const callLLM = createRecordingCaller(deps, { ...CONTEXT, defaultPurpose: 'subagent' });

    await callLLM({ ...ARGS, purpose: 'compaction' });

    expect(record.mock.calls[0][0].operation).toBe('compaction');
    expect(call.mock.calls[0][0]).not.toHaveProperty('purpose');
  });

  it('attributes the call to the model that served it after a failover', async () => {
    const { deps, record } = setup(response({ servedModel: 'openai/gpt-4o' }));
    const callLLM = createRecordingCaller(deps, CONTEXT);

    await callLLM(ARGS);

    expect(record.mock.calls[0][0]).toMatchObject({ model: 'openai/gpt-4o', provider: 'openai', costUsd: 2.5 });
  });

  it('stores cache token counts and prices them', async () => {
    const { deps, record } = setup(response({ usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 1_000_000 } }));
    const callLLM = createRecordingCaller(deps, CONTEXT);

    await callLLM(ARGS);

    expect(record.mock.calls[0][0]).toMatchObject({ cacheReadTokens: 1_000_000, cacheWriteTokens: 0 });
    expect(record.mock.calls[0][0].costUsd).toBeCloseTo(0.3);
  });

  it('marks a model without a price as unpriced', async () => {
    const { deps, record } = setup(response({ servedModel: 'someprovider/unknown-model' }));
    const callLLM = createRecordingCaller(deps, CONTEXT);

    await callLLM(ARGS);

    expect(record.mock.calls[0][0]).toMatchObject({ priced: false, costUsd: 0 });
  });

  it('marks a response without token usage as unpriced', async () => {
    const { deps, record } = setup(response({ usage: { inputTokens: 0, outputTokens: 0 } }));
    const callLLM = createRecordingCaller(deps, CONTEXT);

    await callLLM(ARGS);

    expect(record.mock.calls[0][0]).toMatchObject({ priced: false, costUsd: 0 });
  });

  it('records local Ollama models as free', async () => {
    const { deps, record } = setup(response({ servedModel: 'ollama/llama3' }));
    const callLLM = createRecordingCaller(deps, CONTEXT);

    await callLLM(ARGS);

    expect(record.mock.calls[0][0]).toMatchObject({ priced: true, costUsd: 0, provider: 'ollama' });
  });

  it('charges an Ollama model an admin has given a price', async () => {
    const { deps, record } = setup(response({ servedModel: 'ollama/llama3' }));
    deps.config = { models: { capabilities: { llama3: { costPer1M: { input: 1, output: 1 } } } } } as unknown as GatewayConfig;
    const callLLM = createRecordingCaller(deps, CONTEXT);

    await callLLM(ARGS);

    expect(record.mock.calls[0][0]).toMatchObject({ priced: true, costUsd: 1 });
  });

  it('returns the response and does not repeat the call when recording fails', async () => {
    const { deps, call, record } = setup();
    record.mockRejectedValue(new Error('database locked'));
    const callLLM = createRecordingCaller(deps, CONTEXT);

    const result = await callLLM(ARGS);

    expect(result.text).toBe('ok');
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('records nothing when the provider call fails', async () => {
    const { deps, record } = setup(new Error('provider down'));
    const callLLM = createRecordingCaller(deps, CONTEXT);

    await expect(callLLM(ARGS)).rejects.toThrow('provider down');
    expect(record).not.toHaveBeenCalled();
  });

  it('refuses to wrap a caller that already records, which would count calls twice', () => {
    const { deps } = setup();
    const inner = createRecordingCaller(deps, CONTEXT);

    expect(() => createRecordingCaller({ ...deps, call: inner }, CONTEXT)).toThrow(/twice/);
  });

  it('stores the same normalised token counts it prices', async () => {
    const { deps, record } = setup(response({ usage: { inputTokens: 5, outputTokens: -3, cacheReadTokens: 50 } }));
    const callLLM = createRecordingCaller(deps, CONTEXT);

    await callLLM(ARGS);

    expect(record.mock.calls[0][0]).toMatchObject({ inputTokens: 5, outputTokens: 0, cacheReadTokens: 5, cacheWriteTokens: 0 });
  });

  it('records workspace-only spend when no account is billed', async () => {
    const { deps, record } = setup();
    const callLLM = createRecordingCaller(deps, { tenantId: 't1', defaultPurpose: 'memory' });

    await callLLM(ARGS);

    expect(record.mock.calls[0][0]).toMatchObject({ userId: undefined, sessionId: undefined, operation: 'memory' });
  });
});
