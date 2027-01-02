import { describe, it, expect, vi } from 'vitest';
import type { GatewayConfig } from '@agw/types';
import { forcedModel, readModelOverride, selectableModels, selectModel } from '../model-selection.js';
import { runModelCommand, type ModelCommandContext } from '../model-command.js';

const PRIMARY = 'anthropic/sonnet';
const FAST = 'anthropic/haiku';
const OTHER = 'openai/gpt';

function config(routing?: Record<string, unknown>): GatewayConfig {
  return {
    model: { primary: PRIMARY, fallbackChain: [OTHER, PRIMARY] },
    agent: routing ? { routing: { enabled: true, fastModel: FAST, ...routing } } : {},
    providers: {},
  } as unknown as GatewayConfig;
}

const meta = (value: unknown) => JSON.stringify({ model_override: value });
const anthropicOnly = (prefix: string) => prefix === 'anthropic';
const everything = () => true;

describe('selectableModels', () => {
  it('lists primary, fallbacks and routing models once each, in config order', () => {
    expect(selectableModels(config({ powerfulModel: ' anthropic/opus ' }))).toEqual([PRIMARY, OTHER, FAST, 'anthropic/opus']);
  });

  it('includes a single configured fallback when there is no chain', () => {
    const cfg = { model: { primary: PRIMARY, fallback: OTHER, fallbackChain: [] }, agent: {}, providers: {} } as unknown as GatewayConfig;

    expect(selectableModels(cfg)).toEqual([PRIMARY, OTHER]);
  });

  it('uses the chain, not the single fallback, when both are set', () => {
    const cfg = { model: { primary: PRIMARY, fallback: 'anthropic/old', fallbackChain: [OTHER] }, agent: {}, providers: {} } as unknown as GatewayConfig;

    expect(selectableModels(cfg)).toEqual([PRIMARY, OTHER]);
  });
});

describe('forcedModel', () => {
  it('ignores a force model while routing is off', () => {
    expect(forcedModel(config({ enabled: false, forceModel: OTHER }))).toBeNull();
  });

  it('ignores a blank force model', () => {
    expect(forcedModel(config({ forceModel: '   ' }))).toBeNull();
  });
});

describe('readModelOverride', () => {
  it.each([
    ['corrupt JSON', '{not json'],
    ['a non-string value', meta(42)],
    ['a blank value', meta('  ')],
    ['a JSON array', '[1]'],
    ['no metadata', null],
  ])('returns nothing for %s', (_label, value) => {
    expect(readModelOverride(value)).toBeNull();
  });
});

describe('selectModel', () => {
  it('uses a configured choice whose provider is reachable', () => {
    expect(selectModel(config(), meta(OTHER), everything)).toEqual({ source: 'session', model: OTHER });
  });

  it('reports a choice whose provider has no credentials and uses Auto', () => {
    expect(selectModel(config(), meta(OTHER), anthropicOnly)).toEqual({ source: 'auto', staleOverride: OTHER });
  });

  it('reports a choice that is no longer configured and uses Auto', () => {
    expect(selectModel(config(), meta('anthropic/retired'), everything)).toEqual({ source: 'auto', staleOverride: 'anthropic/retired' });
  });

  it('puts the force model above a valid choice', () => {
    expect(selectModel(config({ forceModel: FAST }), meta(OTHER), everything)).toEqual({ source: 'forced', model: FAST });
  });
});

function command(overrides: Partial<ModelCommandContext> = {}): ModelCommandContext & { mutateMetadata: ReturnType<typeof vi.fn> } {
  const stored: Record<string, unknown> = {};
  const mutateMetadata = vi.fn(async (_id: string, mutate: (m: Record<string, unknown>) => void) => { mutate(stored); });
  return {
    config: config(), sessionId: 's1', sessionMetadata: null, mutateMetadata,
    isProviderAvailable: everything, canChangeModel: true, choiceAllowed: true, ...overrides,
  } as ModelCommandContext & { mutateMetadata: ReturnType<typeof vi.fn> };
}

describe('/model command', () => {
  it('shows Auto with the primary and the choices when nothing is chosen', async () => {
    const result = await runModelCommand('', command());

    expect(result.text).toBe([
      `Current model: Auto (\`${PRIMARY}\`)`,
      `Available: \`${PRIMARY}\`, \`${OTHER}\`, \`auto\``,
      'Usage: `/model provider/model-name` or `/model auto`',
    ].join('\n'));
  });

  it('says when the chosen model is unavailable', async () => {
    const result = await runModelCommand('', command({ sessionMetadata: meta(OTHER), isProviderAvailable: anthropicOnly }));

    expect(result.text.split('\n')[0]).toBe(`Current model: Auto (\`${PRIMARY}\`); the chosen \`${OTHER}\` is not available right now`);
  });

  it('refuses a change while the administrator forces a model', async () => {
    const ctx = command({ config: config({ forceModel: FAST }) });

    const result = await runModelCommand(OTHER, ctx);

    expect([result.text.includes('fixed the model'), ctx.mutateMetadata.mock.calls.length]).toEqual([true, 0]);
  });

  it('refuses a change from a caller the host does not allow', async () => {
    const ctx = command({ canChangeModel: false });

    await runModelCommand(OTHER, ctx);

    expect(ctx.mutateMetadata).not.toHaveBeenCalled();
  });

  it('refuses an unknown model and names the choices', async () => {
    const result = await runModelCommand('anthropic/made-up', command());

    expect(result).toEqual({ text: `Unknown model: \`anthropic/made-up\`\nAvailable: \`${PRIMARY}\`, \`${OTHER}\`, \`auto\``, refused: true });
  });

  it('refuses a configured model whose provider has no credentials', async () => {
    const ctx = command({ isProviderAvailable: anthropicOnly });

    const result = await runModelCommand(OTHER, ctx);

    expect([result.modelChanged, ctx.mutateMetadata.mock.calls.length]).toEqual([undefined, 0]);
  });

  it('stores a valid choice and reports the change', async () => {
    const ctx = command();

    const result = await runModelCommand(OTHER, ctx);

    expect(result).toEqual({ text: `Model switched for this chat: \`${OTHER}\``, modelChanged: true });
  });

  it('accepts auto in any letter case', async () => {
    const result = await runModelCommand('AUTO', command({ sessionMetadata: meta(OTHER) }));

    expect(result.modelChanged).toBe(true);
  });

  it('leaves an unchanged choice alone', async () => {
    const ctx = command({ sessionMetadata: meta(OTHER) });

    const result = await runModelCommand(OTHER, ctx);

    expect([result.modelChanged, ctx.mutateMetadata.mock.calls.length]).toEqual([undefined, 0]);
  });

  it('leaves a chat already on auto alone', async () => {
    const ctx = command();

    const result = await runModelCommand('auto', ctx);

    expect([result.modelChanged, ctx.mutateMetadata.mock.calls.length]).toEqual([undefined, 0]);
  });

  it('reports a write that did not happen and leaves routing memory alone', async () => {
    const ctx = command({ mutateMetadata: vi.fn(async () => false) });

    const result = await runModelCommand(OTHER, ctx);

    expect([result.text.startsWith('This chat changed'), result.modelChanged]).toEqual([true, undefined]);
  });

  it('reports a failed clear back to auto', async () => {
    const ctx = command({ sessionMetadata: meta(OTHER), mutateMetadata: vi.fn(async () => false) });

    const result = await runModelCommand('auto', ctx);

    expect([result.text.startsWith('This chat changed'), result.modelChanged]).toEqual([true, undefined]);
  });
});
