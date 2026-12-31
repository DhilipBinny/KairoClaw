import { describe, it, expect } from 'vitest';
import type { Message } from '@agw/types';
import { toGeminiContents as convert, toGeminiTools, GENERATED_CALL_ID_PREFIX } from '../gemini-messages.js';

/** Gemini 3 and later: unsigned calls in the current step are rejected. */
const toGeminiContents = (messages: Message[]) => convert(messages, { signaturesRequired: true });

const weather = (id: string, city: string, thoughtSignature?: string) => ({
  id, function: { name: 'get_weather', arguments: JSON.stringify({ city }) }, ...(thoughtSignature ? { thoughtSignature } : {}),
});

describe('toGeminiContents', () => {
  it('sends a signed step back as function calls with their signature and ids', () => {
    const messages: Message[] = [
      { role: 'user', content: 'Weather in Paris and Tokyo?' },
      { role: 'assistant', content: '', tool_calls: [weather('call_1', 'Paris', 'SIG'), weather('call_2', 'Tokyo')] },
      { role: 'tool', tool_call_id: 'call_1', content: 'Sunny' },
      { role: 'tool', tool_call_id: 'call_2', content: 'Rain' },
    ];

    const contents = toGeminiContents(messages);

    expect(contents).toEqual([
      { role: 'user', parts: [{ text: 'Weather in Paris and Tokyo?' }] },
      { role: 'model', parts: [
        { functionCall: { name: 'get_weather', args: { city: 'Paris' }, id: 'call_1' }, thoughtSignature: 'SIG' },
        { functionCall: { name: 'get_weather', args: { city: 'Tokyo' }, id: 'call_2' } },
      ] },
      { role: 'user', parts: [
        { functionResponse: { name: 'get_weather', response: { result: 'Sunny' }, id: 'call_1' } },
        { functionResponse: { name: 'get_weather', response: { result: 'Rain' }, id: 'call_2' } },
      ] },
    ]);
  });

  it('replays an unsigned call from another provider in the current step as text', () => {
    const messages: Message[] = [
      { role: 'user', content: 'Weather in Rome?' },
      { role: 'assistant', content: '', tool_calls: [weather('call_abc', 'Rome')] },
      { role: 'tool', tool_call_id: 'call_abc', content: 'Rainy' },
    ];

    const contents = toGeminiContents(messages);

    expect(contents.slice(1)).toEqual([
      { role: 'model', parts: [{ text: '[Called tool get_weather with {"city":"Rome"}]' }] },
      { role: 'user', parts: [{ text: '[Result of get_weather: Rainy]' }] },
    ]);
  });

  it('keeps an unsigned call from an earlier turn as a function call', () => {
    const messages: Message[] = [
      { role: 'user', content: 'Weather in Rome?' },
      { role: 'assistant', content: '', tool_calls: [weather('call_abc', 'Rome')] },
      { role: 'tool', tool_call_id: 'call_abc', content: 'Rainy' },
      { role: 'assistant', content: 'It is rainy.' },
      { role: 'user', content: 'Thanks' },
    ];

    const contents = toGeminiContents(messages);

    expect(contents[1].parts[0]).toEqual({ functionCall: { name: 'get_weather', args: { city: 'Rome' }, id: 'call_abc' } });
  });

  it('sends unsigned calls as function calls to Gemini 2.5, without generated ids', () => {
    const id = `${GENERATED_CALL_ID_PREFIX}123`;
    const messages: Message[] = [
      { role: 'user', content: 'Weather in Oslo and Rome?' },
      { role: 'assistant', content: '', tool_calls: [weather(id, 'Oslo'), weather('call_abc', 'Rome')] },
      { role: 'tool', tool_call_id: id, content: 'Snow' },
      { role: 'tool', tool_call_id: 'call_abc', content: 'Rain' },
    ];

    const contents = convert(messages, { signaturesRequired: false });

    expect(contents.slice(1)).toEqual([
      { role: 'model', parts: [
        { functionCall: { name: 'get_weather', args: { city: 'Oslo' } } },
        { functionCall: { name: 'get_weather', args: { city: 'Rome' }, id: 'call_abc' } },
      ] },
      { role: 'user', parts: [
        { functionResponse: { name: 'get_weather', response: { result: 'Snow' } } },
        { functionResponse: { name: 'get_weather', response: { result: 'Rain' }, id: 'call_abc' } },
      ] },
    ]);
  });

  it('replays a Gemini 2.5 step as text when the step continues on a model that needs signatures', () => {
    const id = `${GENERATED_CALL_ID_PREFIX}123`;
    const messages: Message[] = [
      { role: 'user', content: 'Weather in Oslo?' },
      { role: 'assistant', content: '', tool_calls: [weather(id, 'Oslo')] },
      { role: 'tool', tool_call_id: id, content: 'Snow' },
    ];

    expect(toGeminiContents(messages)[1].parts).toEqual([{ text: '[Called tool get_weather with {"city":"Oslo"}]' }]);
  });

  it('passes a JSON object tool result through and wraps arrays', () => {
    const messages: Message[] = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', tool_calls: [weather('a', 'X', 'S'), weather('b', 'Y')] },
      { role: 'tool', tool_call_id: 'a', content: '{"temp":21}' },
      { role: 'tool', tool_call_id: 'b', content: '[1,2]' },
    ];

    const responses = toGeminiContents(messages)[2].parts.map((p) => p.functionResponse?.response);

    expect(responses).toEqual([{ temp: 21 }, { result: '[1,2]' }]);
  });

  it('sends images as inline data and leaves system messages out', () => {
    const messages: Message[] = [
      { role: 'system', content: 'ignored' },
      { role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] },
    ];

    const contents = toGeminiContents(messages);

    expect(contents).toEqual([{ role: 'user', parts: [{ text: 'What is this?' }, { inlineData: { mimeType: 'image/png', data: 'AAAA' } }] }]);
  });

  it('merges consecutive messages with the same role', () => {
    const messages: Message[] = [{ role: 'user', content: 'one' }, { role: 'user', content: 'two' }];

    expect(toGeminiContents(messages)).toEqual([{ role: 'user', parts: [{ text: 'one' }, { text: 'two' }] }]);
  });

  it('sends malformed call arguments as an empty object', () => {
    const messages: Message[] = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c', function: { name: 'f', arguments: '{bad' }, thoughtSignature: 'S' }] },
    ];

    expect(toGeminiContents(messages)[1].parts[0].functionCall?.args).toEqual({});
  });
});

describe('toGeminiTools', () => {
  it('passes JSON Schema through unchanged', () => {
    const schema = { type: 'object' as const, properties: { q: { type: 'string' as const } }, required: ['q'] };

    const tools = toGeminiTools([{ name: 'search', description: 'Search', parameters: schema }]);

    expect(tools).toEqual([{ functionDeclarations: [{ name: 'search', description: 'Search', parametersJsonSchema: schema }] }]);
  });

  it('sends no tools field when there are no tools', () => {
    expect(toGeminiTools([])).toBeUndefined();
  });
});
