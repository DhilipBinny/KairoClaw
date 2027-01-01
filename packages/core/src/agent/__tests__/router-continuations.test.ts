import { describe, it, expect, vi } from 'vitest';
import { classifyByRules, routeModel } from '../router.js';
import type { InboundMessage, GatewayConfig, RoutingConfig } from '@agw/types';

const inbound = (text: string, extra: Partial<InboundMessage> = {}) =>
  ({ text, channel: 'api', chatId: 'test', ...extra }) as InboundMessage;

const routing: RoutingConfig = {
  enabled: true,
  fastModel: 'anthropic/claude-haiku-4-5-20251001',
  powerfulModel: 'anthropic/claude-opus-4-6',
  llmClassifier: true,
  shortMessageThreshold: 50,
};

const config = (overrides: Partial<RoutingConfig> = {}) => ({
  model: { primary: 'anthropic/claude-sonnet-4-20250514', fallback: '', fallbackChain: [] },
  agent: { routing: { ...routing, ...overrides } },
}) as unknown as GatewayConfig;

const anthropic = (prefix: string) => prefix === 'anthropic';

describe('continuations keep the previous task tier', () => {
  it.each(['yes', 'go ahead', 'Do it!', 'continue', 'ok', 'no', '👍'])('"%s" after a powerful turn stays powerful', (text) => {
    expect(classifyByRules(text, inbound(text), routing, 'powerful')).toEqual({ tier: 'powerful', reason: 'continuation of powerful task' });
  });

  it('"continue" after a standard turn stays standard', () => {
    expect(classifyByRules('continue', inbound('continue'), routing, 'standard')?.tier).toBe('standard');
  });

  it.each(['thanks', 'hello', 'bye'])('"%s" after a powerful turn still goes to fast', (text) => {
    expect(classifyByRules(text, inbound(text), routing, 'powerful')?.tier).toBe('fast');
  });

  it('"yes" with no recent task goes to fast', () => {
    expect(classifyByRules('yes', inbound('yes'), routing)).toEqual({ tier: 'fast', reason: 'greeting/acknowledgment' });
  });

  it('"yes" after a fast turn stays fast', () => {
    expect(classifyByRules('yes', inbound('yes'), routing, 'fast')?.tier).toBe('fast');
  });

  it('never inherits a forced model as a tier', () => {
    expect(classifyByRules('yes', inbound('yes'), routing, 'forced')?.tier).toBe('fast');
  });

  it('an unrelated short statement keeps its normal classification', () => {
    expect(classifyByRules('my cat is asleep', inbound('my cat is asleep'), routing, 'powerful')).toEqual({ tier: 'fast', reason: 'short message' });
  });

  it('an explicit @haiku override beats the inherited tier', () => {
    expect(classifyByRules('@haiku yes', inbound('@haiku yes'), routing, 'powerful')?.tier).toBe('fast');
  });

  it('an admin haiku pattern beats the inherited tier', () => {
    const withPattern = { ...routing, haikuPatterns: ['^yes$'] };

    expect(classifyByRules('yes', inbound('yes'), withPattern, 'powerful')?.tier).toBe('fast');
  });

  it('an attached image still routes to standard', () => {
    const withImage = inbound('yes', { images: [{ data: 'x', mimeType: 'image/png' }] });

    expect(classifyByRules('yes', withImage, routing, 'powerful')?.tier).toBe('standard');
  });

  it('a quoted image still routes to standard', () => {
    const withQuote = inbound('yes', { replyContext: { senderName: 'a', fromAssistant: true, images: [{ data: 'x', mimeType: 'image/png' }] } });

    expect(classifyByRules('yes', withQuote, routing, 'powerful')?.tier).toBe('standard');
  });
});

describe('routeModel with a previous tier', () => {
  it('routes "yes" after a powerful turn to the powerful model without calling the classifier', async () => {
    const llm = vi.fn();

    const result = await routeModel(inbound('yes'), llm, config(), anthropic, 'powerful');

    expect(result).toMatchObject({ model: 'anthropic/claude-opus-4-6', tier: 'powerful', stage: 'rule' });
    expect(llm).not.toHaveBeenCalled();
  });

  it('a forced model still wins over the previous tier', async () => {
    const result = await routeModel(inbound('yes'), vi.fn(), config({ forceModel: 'anthropic/claude-haiku-4-5-20251001' }), anthropic, 'powerful');

    expect(result.tier).toBe('forced');
  });

  it('falls back to the primary model when the powerful provider is unavailable', async () => {
    const result = await routeModel(inbound('yes'), vi.fn(), config(), () => false, 'powerful');

    expect(result.model).toBe('anthropic/claude-sonnet-4-20250514');
  });
});
