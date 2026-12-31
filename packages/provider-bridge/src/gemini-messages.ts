/**
 * Conversion between the gateway's message format and Gemini `generateContent`
 * request contents.
 *
 * Gemini rules this follows (checked against the live API):
 * - Roles are `user` and `model` only; tool results go back in a `user` turn as
 *   `functionResponse` parts, all results of one step in the same turn.
 * - Thinking models sign the first function call of each step. A call in the
 *   current step (after the last real user message) must carry its signature
 *   or the request is rejected. Calls made by another provider (after a
 *   failover) have none, so for those models such steps are replayed as plain
 *   text. Gemini 2.5 signs nothing and accepts unsigned calls.
 * - Gemini 2.5 returns calls without ids; generated ids are never sent back.
 */
import type { Message, MessageContentPart, ToolCall, ToolDefinition } from '@agw/types';

export interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { name: string; args?: Record<string, unknown>; id?: string };
  functionResponse?: { name: string; response: Record<string, unknown>; id?: string };
}

export interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

/** Prefix of ids generated for calls Gemini returned without one. */
export const GENERATED_CALL_ID_PREFIX = 'gemini-call-';

/** Key a non-object tool result is wrapped under (functionResponse.response must be an object). */
const RESULT_KEY = 'result';

/** Tool definitions in Gemini's format; JSON Schema is passed as-is. */
export function toGeminiTools(tools: ToolDefinition[] | undefined): Array<{ functionDeclarations: unknown[] }> | undefined {
  if (!tools?.length) return undefined;
  return [{
    functionDeclarations: tools.map((t) => ({
      name: t.name,
      description: t.description,
      parametersJsonSchema: t.parameters,
    })),
  }];
}

function contentText(content: Message['content']): string {
  if (typeof content === 'string') return content;
  return content.filter((p): p is Extract<MessageContentPart, { type: 'text' }> => p.type === 'text').map((p) => p.text).join('\n');
}

function userParts(content: Message['content']): GeminiPart[] {
  if (typeof content === 'string') return content ? [{ text: content }] : [];
  return content.map((part) => part.type === 'image'
    ? { inlineData: { mimeType: part.source.media_type, data: part.source.data } }
    : { text: part.text });
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** A tool result as the JSON object Gemini requires. */
function resultObject(content: Message['content']): Record<string, unknown> {
  const text = contentText(content);
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* plain-text result */ }
  return { [RESULT_KEY]: text };
}

function sentId(id: string): string | undefined {
  return id && !id.startsWith(GENERATED_CALL_ID_PREFIX) ? id : undefined;
}

function callPart(call: ToolCall): GeminiPart {
  const id = sentId(call.id);
  return {
    functionCall: { name: call.function.name, args: parseArgs(call.function.arguments), ...(id ? { id } : {}) },
    ...(call.thoughtSignature ? { thoughtSignature: call.thoughtSignature } : {}),
  };
}

function callAsText(call: ToolCall): string {
  return `[Called tool ${call.function.name} with ${call.function.arguments || '{}'}]`;
}

function resultAsText(name: string, content: Message['content']): string {
  return `[Result of ${name}: ${contentText(content)}]`;
}

/** Index of the last user-authored message; steps after it form the current turn. */
function currentTurnStart(messages: Message[]): number {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user') return i;
  return -1;
}

/** Append, merging into the previous content when the role repeats (Gemini expects alternating turns). */
function push(contents: GeminiContent[], role: GeminiContent['role'], parts: GeminiPart[]): void {
  if (!parts.length) return;
  const last = contents[contents.length - 1];
  if (last?.role === role) last.parts.push(...parts);
  else contents.push({ role, parts });
}

export interface ContentOptions {
  /** The target model rejects unsigned function calls in the current step (Gemini 3 and later). */
  signaturesRequired: boolean;
}

/** Gateway messages as Gemini contents (system messages are sent separately). */
export function toGeminiContents(messages: Message[], options: ContentOptions): GeminiContent[] {
  const contents: GeminiContent[] = [];
  const turnStart = currentTurnStart(messages);
  const callNames = new Map<string, string>();
  const textCalls = new Set<string>();

  messages.forEach((m, index) => {
    if (m.role === 'system') return;
    if (m.role === 'user') return push(contents, 'user', userParts(m.content));
    if (m.role === 'tool') {
      const id = m.tool_call_id ?? '';
      const name = callNames.get(id) ?? 'tool';
      if (textCalls.has(id)) return push(contents, 'user', [{ text: resultAsText(name, m.content) }]);
      const sent = sentId(id);
      return push(contents, 'user', [{ functionResponse: { name, response: resultObject(m.content), ...(sent ? { id: sent } : {}) } }]);
    }
    const parts: GeminiPart[] = [];
    const text = contentText(m.content);
    if (text) parts.push({ text });
    const calls = m.tool_calls ?? [];
    const asText = options.signaturesRequired && index > turnStart && calls.length > 0 && !calls[0].thoughtSignature;
    for (const call of calls) {
      callNames.set(call.id, call.function.name);
      if (asText) {
        textCalls.add(call.id);
        parts.push({ text: callAsText(call) });
      } else {
        parts.push(callPart(call));
      }
    }
    push(contents, 'model', parts);
  });
  return contents;
}
