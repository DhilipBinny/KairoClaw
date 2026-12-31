import OpenAI, { type ClientOptions } from 'openai';
import type { ProviderInterface, ProviderResponse, ChatArgs } from './types.js';
import type { ProviderOptions } from './types.js';
import type { ToolCall, AgwLogger } from '@agw/types';
import { noopLogger } from '@agw/types';
import { createStreamingTimeout } from './streaming-timeout.js';

/** A redirect could send the request (and its key) somewhere the admin never approved. */
const fetchWithoutRedirects = (url: string | URL | Request, init?: RequestInit): Promise<Response> =>
  fetch(url, { ...init, redirect: 'error' });

export class OpenAIProvider implements ProviderInterface {
  readonly name: string;
  private client: OpenAI;
  private defaultModel: string;
  private log: AgwLogger;

  constructor(options: ProviderOptions, _config?: unknown, logger?: AgwLogger) {
    const { apiKey, baseUrl, defaultModel } = options;
    this.log = logger ?? noopLogger;

    this.client = new OpenAI({
      apiKey: apiKey || 'ollama',
      ...(baseUrl ? { baseURL: baseUrl } : {}),
      ...(options.rejectRedirects ? { fetch: fetchWithoutRedirects as unknown as ClientOptions['fetch'] } : {}),
    });
    this.defaultModel = defaultModel || 'gpt-4o';
    this.name = options.name || (baseUrl ? 'ollama' : 'openai');
  }

  async chat(args: ChatArgs): Promise<ProviderResponse> {
    const { messages, tools, model, systemPrompt, onDelta, signal } = args;
    const modelId = model || this.defaultModel;

    const apiMessages: OpenAI.ChatCompletionMessageParam[] = [];
    const flatPrompt = typeof systemPrompt === 'object' && systemPrompt !== null && 'cached' in systemPrompt
      ? (systemPrompt as { cached: string; dynamic: string }).cached +
        ((systemPrompt as { cached: string; dynamic: string }).dynamic
          ? '\n\n' + (systemPrompt as { cached: string; dynamic: string }).dynamic
          : '')
      : systemPrompt as string;
    if (flatPrompt) {
      apiMessages.push({ role: 'system', content: flatPrompt });
    }

    for (const m of messages) {
      if (m.role === 'system') continue;
      if (m.role === 'tool') {
        apiMessages.push({
          role: 'tool',
          tool_call_id: m.tool_call_id!,
          content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
        });
      } else if (m.role === 'assistant' && m.tool_calls) {
        apiMessages.push({
          role: 'assistant',
          content: (typeof m.content === 'string' ? m.content : '') || null,
          tool_calls: m.tool_calls.map((tc) => ({
            id: tc.id,
            type: 'function' as const,
            function: { name: tc.function.name, arguments: tc.function.arguments },
          })),
        });
      } else if (Array.isArray(m.content)) {
        const parts: OpenAI.ChatCompletionContentPart[] = m.content.map((part) => {
          if (part.type === 'image') {
            return {
              type: 'image_url' as const,
              image_url: { url: `data:${part.source.media_type};base64,${part.source.data}` },
            };
          }
          return { type: 'text' as const, text: part.text };
        });
        apiMessages.push({ role: 'user' as const, content: parts });
      } else {
        apiMessages.push({ role: m.role as 'user' | 'assistant', content: m.content });
      }
    }

    const openaiTools: OpenAI.ChatCompletionTool[] = (tools || []).map((t) => ({
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters as unknown as Record<string, unknown>,
      },
    }));

    const params: OpenAI.ChatCompletionCreateParamsStreaming = {
      model: modelId,
      messages: apiMessages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (openaiTools.length > 0) {
      params.tools = openaiTools;
    }

    if (args.responseFormat) {
      if (args.responseFormat.type === 'json_schema') {
        (params as any).response_format = {
          type: 'json_schema',
          json_schema: {
            name: args.responseFormat.name,
            schema: args.responseFormat.schema,
            strict: args.responseFormat.strict !== false,
          },
        };
      } else if (args.responseFormat.type === 'json_object') {
        (params as any).response_format = { type: 'json_object' };
      }
    }

    const streamTimeout = createStreamingTimeout({ signal });

    try {
      const stream = await this.client.chat.completions.create(params, {
        signal: streamTimeout.signal,
      });
      let text = '';
      const toolCalls: ToolCall[] = [];
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let thinkingText = '';

      for await (const chunk of stream) {
        streamTimeout.onActivity();
        // The usage chunk (stream_options.include_usage) arrives last with an
        // empty choices array, so read it before skipping chunks without a delta.
        if (chunk.usage) {
          inputTokens = chunk.usage.prompt_tokens || 0;
          outputTokens = chunk.usage.completion_tokens || 0;
          // Cached prompt tokens are already counted inside prompt_tokens.
          cacheReadTokens = chunk.usage.prompt_tokens_details?.cached_tokens || 0;
        }
        const delta = chunk.choices?.[0]?.delta;
        if (!delta) continue;

        const reasoningContent = (delta as any).reasoning_content as string | undefined;
        if (reasoningContent) {
          thinkingText += reasoningContent;
          if (args.onThinkingDelta) args.onThinkingDelta(reasoningContent);
        }

        if (delta.content) {
          text += delta.content;
          if (onDelta) onDelta(delta.content);
        }

        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            if (tc.index !== undefined) {
              while (toolCalls.length <= tc.index) {
                toolCalls.push({ id: '', function: { name: '', arguments: '' } });
              }
              if (tc.id) toolCalls[tc.index].id = tc.id;
              if (tc.function?.name) toolCalls[tc.index].function.name += tc.function.name;
              if (tc.function?.arguments) toolCalls[tc.index].function.arguments += tc.function.arguments;
            }
          }
        }
      }

      streamTimeout.clear();

      let parsedOutput: unknown;
      if (args.responseFormat && text) {
        try { parsedOutput = JSON.parse(text); } catch { /* raw text preserved */ }
      }

      return {
        text: text || null,
        toolCalls: toolCalls.length > 0 ? toolCalls : null,
        usage: { inputTokens, outputTokens, cacheReadTokens },
        thinkingText: thinkingText || null,
        ...(parsedOutput !== undefined ? { parsedOutput } : {}),
      };
    } catch (e: unknown) {
      streamTimeout.clear();
      const err = e as Error & { status?: number };
      if (err.name === 'AbortError') throw new Error('Request timed out');
      this.log.error({ err: err.message, model: modelId }, 'OpenAI API error');
      throw e;
    }
  }
}
