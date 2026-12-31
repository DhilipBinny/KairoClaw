/**
 * Native Gemini API chat provider (generateContent over server-sent events).
 * Plain fetch, no SDK: the request and response shapes are small and the
 * message rules live in gemini-messages.ts.
 */
import { randomUUID } from 'node:crypto';
import type { AgwLogger, ChatArgs, ProviderInterface, ProviderResponse, StructuredSystemPrompt, ToolCall } from '@agw/types';
import { noopLogger } from '@agw/types';
import type { ProviderOptions } from './types.js';
import { createStreamingTimeout } from './streaming-timeout.js';
import { GENERATED_CALL_ID_PREFIX, toGeminiContents, toGeminiTools, type GeminiPart } from './gemini-messages.js';
import { readSseData } from './sse.js';

export const GEMINI_PROVIDER_ID = 'gemini';
/** Secrets-store namespace holding the Gemini API key. */
export const GEMINI_SECRETS_NAMESPACE = 'providers.gemini';
export const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const GEMINI_API_KEY_HEADER = 'x-goog-api-key';
export const GEMINI_DEFAULT_MODEL = 'gemini-3.8-flash';
const JSON_MIME_TYPE = 'application/json';
/** Google error reasons that mean the key itself is wrong. */
const INVALID_KEY_REASONS = new Set(['API_KEY_INVALID', 'API_KEY_EXPIRED']);
const HTTP_UNAUTHORIZED = 401;
const HTTP_BAD_GATEWAY = 502;
/** Finish reasons that still mean a normal answer. */
const NORMAL_FINISH_REASONS = new Set(['STOP', 'MAX_TOKENS', 'FINISH_REASON_UNSPECIFIED']);
/**
 * An API key is printable ASCII without spaces. Anything else (a pasted line
 * break, say) would make the HTTP header itself fail, with an error message
 * that repeats the key.
 */
const API_KEY_PATTERN = /^[\x21-\x7e]{1,256}$/;
/** Gemini 1.x and 2.x accept unsigned function calls; later models require signatures. */
const UNSIGNED_CALL_MODELS = /^gemini-[12][.-]/;

export function isValidGeminiKeyFormat(key: string): boolean {
  return API_KEY_PATTERN.test(key);
}

interface GeminiUsage {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  toolUsePromptTokenCount?: number;
  cachedContentTokenCount?: number;
}

interface GeminiErrorDetail {
  code?: number;
  message?: string;
  status?: string;
  details?: Array<{ reason?: string }>;
}

interface GeminiChunk {
  candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: string }>;
  promptFeedback?: { blockReason?: string };
  usageMetadata?: GeminiUsage;
  error?: GeminiErrorDetail;
}

interface GeminiErrorBody {
  error?: GeminiErrorDetail;
}

/** An HTTP error from Gemini, with the status the shared error classifier reads. */
export class GeminiApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'GeminiApiError';
    this.status = status;
  }
}

/** Build an error from a failed response; an invalid key is reported as 401 (Gemini answers 400). */
export async function geminiError(resp: Response): Promise<GeminiApiError> {
  let body: GeminiErrorBody = {};
  try { body = await resp.json() as GeminiErrorBody; } catch { /* non-JSON error body */ }
  const reasons = (body.error?.details ?? []).map((d) => d.reason ?? '');
  const status = reasons.some((r) => INVALID_KEY_REASONS.has(r)) ? HTTP_UNAUTHORIZED : resp.status;
  const message = body.error?.message || `HTTP ${resp.status}`;
  return new GeminiApiError(status, `Gemini API error (${status}): ${message}`);
}

function flattenSystemPrompt(prompt: string | StructuredSystemPrompt): string {
  if (typeof prompt === 'string') return prompt;
  return prompt.dynamic ? `${prompt.cached}\n\n${prompt.dynamic}` : prompt.cached;
}

/** Gemini chunks from the event stream; an error event ends the stream with an error. */
async function* readChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<GeminiChunk> {
  for await (const data of readSseData(body)) {
    const chunk = JSON.parse(data) as GeminiChunk;
    if (chunk.error) {
      const status = chunk.error.code ?? HTTP_BAD_GATEWAY;
      throw new GeminiApiError(status, `Gemini API error (${status}): ${chunk.error.message ?? 'stream failed'}`);
    }
    yield chunk;
  }
}

export class GeminiProvider implements ProviderInterface {
  readonly name: string;
  private apiKey: string;
  private defaultModel: string;
  private log: AgwLogger;

  constructor(options: ProviderOptions, _config?: unknown, logger?: AgwLogger) {
    this.name = options.name || GEMINI_PROVIDER_ID;
    // Requests always go to Google's API; there is deliberately no address option.
    this.apiKey = options.apiKey || '';
    this.defaultModel = options.defaultModel || GEMINI_DEFAULT_MODEL;
    this.log = logger ?? noopLogger;
  }

  private requestBody(args: ChatArgs): Record<string, unknown> {
    const system = flattenSystemPrompt(args.systemPrompt);
    const generationConfig: Record<string, unknown> = {};
    if (args.thinkingConfig?.enabled) {
      generationConfig.thinkingConfig = {
        includeThoughts: true,
        ...(args.thinkingConfig.budgetTokens ? { thinkingBudget: args.thinkingConfig.budgetTokens } : {}),
      };
    }
    if (args.responseFormat) {
      generationConfig.responseMimeType = JSON_MIME_TYPE;
      if (args.responseFormat.type === 'json_schema') generationConfig.responseJsonSchema = args.responseFormat.schema;
    }
    const tools = toGeminiTools(args.tools);
    return {
      contents: toGeminiContents(args.messages, { signaturesRequired: !UNSIGNED_CALL_MODELS.test(args.model || this.defaultModel) }),
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      ...(tools ? { tools } : {}),
      ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
    };
  }

  async chat(args: ChatArgs): Promise<ProviderResponse> {
    const modelId = args.model || this.defaultModel;
    if (!isValidGeminiKeyFormat(this.apiKey)) throw new GeminiApiError(HTTP_UNAUTHORIZED, 'The saved Gemini API key is not valid');
    const streamTimeout = createStreamingTimeout({ signal: args.signal });
    try {
      const resp = await fetch(`${GEMINI_API_BASE_URL}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'Content-Type': JSON_MIME_TYPE, [GEMINI_API_KEY_HEADER]: this.apiKey },
        body: JSON.stringify(this.requestBody(args)),
        redirect: 'error',
        signal: streamTimeout.signal,
      });
      if (!resp.ok) throw await geminiError(resp);
      if (!resp.body) throw new Error('Gemini API returned an empty response');
      const result = await this.collect(resp.body, args, streamTimeout.onActivity);
      streamTimeout.clear();
      return result;
    } catch (e: unknown) {
      streamTimeout.clear();
      const err = e as Error;
      if (err.name === 'AbortError') throw new Error('Request timed out');
      this.log.error({ err: err.message, model: modelId }, 'Gemini API error');
      throw e;
    }
  }

  private async collect(body: ReadableStream<Uint8Array>, args: ChatArgs, onActivity: () => void): Promise<ProviderResponse> {
    let text = '';
    let thinkingText = '';
    const toolCalls: ToolCall[] = [];
    let usage: GeminiUsage = {};
    let blockReason: string | undefined;
    let finishReason: string | undefined;

    for await (const chunk of readChunks(body)) {
      onActivity();
      if (chunk.usageMetadata) usage = chunk.usageMetadata;
      if (chunk.promptFeedback?.blockReason) blockReason = chunk.promptFeedback.blockReason;
      if (chunk.candidates?.[0]?.finishReason) finishReason = chunk.candidates[0].finishReason;
      for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
        if (part.functionCall) {
          toolCalls.push({
            id: part.functionCall.id || `${GENERATED_CALL_ID_PREFIX}${randomUUID()}`,
            function: { name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args ?? {}) },
            ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
          });
        } else if (part.text && part.thought) {
          thinkingText += part.text;
          args.onThinkingDelta?.(part.text);
        } else if (part.text) {
          text += part.text;
          args.onDelta?.(part.text);
        }
      }
    }

    if (!text && !toolCalls.length) {
      if (blockReason) throw new GeminiApiError(400, `Gemini blocked the prompt (${blockReason})`);
      // A safety stop or malformed call with nothing produced must fail, so failover can run.
      if (finishReason && !NORMAL_FINISH_REASONS.has(finishReason)) {
        throw new GeminiApiError(HTTP_BAD_GATEWAY, `Gemini returned no answer (${finishReason})`);
      }
    }

    let parsedOutput: unknown;
    if (args.responseFormat && text) {
      try { parsedOutput = JSON.parse(text); } catch { /* raw text preserved */ }
    }
    return {
      text: text || null,
      toolCalls: toolCalls.length ? toolCalls : null,
      usage: {
        // Cached tokens are already inside promptTokenCount; thinking is billed as output.
        inputTokens: (usage.promptTokenCount ?? 0) + (usage.toolUsePromptTokenCount ?? 0),
        outputTokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
        cacheReadTokens: usage.cachedContentTokenCount ?? 0,
      },
      thinkingText: thinkingText || null,
      ...(parsedOutput !== undefined ? { parsedOutput } : {}),
    };
  }
}
