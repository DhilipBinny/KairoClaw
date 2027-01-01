import Anthropic from '@anthropic-ai/sdk';
import type { ProviderInterface, ProviderResponse, ChatArgs } from './types.js';
import type { ProviderOptions } from './types.js';
import type { GatewayConfig, ToolCall, ThinkingBlock, StructuredSystemPrompt, AgwLogger } from '@agw/types';
import { noopLogger } from '@agw/types';
import { getModelCapabilities } from './models.js';
import { createStreamingTimeout } from './streaming-timeout.js';
import { effectiveThinkingBudget } from './output-reserve.js';

export class AnthropicProvider implements ProviderInterface {
  readonly name = 'anthropic';
  private client: Anthropic;
  private defaultModel: string;
  readonly authType: string;
  private config?: GatewayConfig;
  private log: AgwLogger;

  constructor(options: ProviderOptions, config?: GatewayConfig, logger?: AgwLogger) {
    const { apiKey, baseUrl, defaultModel } = options;
    this.config = config;
    this.log = logger ?? noopLogger;

    const clientOpts: Record<string, unknown> = {};

    if (apiKey) {
      clientOpts.apiKey = apiKey;
      this.authType = 'api-key';
    } else {
      this.authType = 'unknown';
    }

    if (baseUrl) {
      clientOpts.baseURL = baseUrl;
    }

    this.client = new Anthropic(clientOpts as ConstructorParameters<typeof Anthropic>[0]);
    this.defaultModel = defaultModel || 'claude-sonnet-4-6';
  }

  async chat(args: ChatArgs): Promise<ProviderResponse> {
    const { messages, tools, model, systemPrompt, onDelta, signal } = args;
    const modelId = model || this.defaultModel;

    const anthropicTools: Anthropic.Tool[] = (tools || []).map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters as Anthropic.Tool['input_schema'],
    }));

    const apiMessages: Anthropic.MessageParam[] = messages
      .filter((m) => m.role !== 'system')
      .map((m) => {
        if (m.role === 'tool') {
          return {
            role: 'user' as const,
            content: [{
              type: 'tool_result' as const,
              tool_use_id: m.tool_call_id!,
              content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
            }],
          };
        }
        if (m.role === 'assistant' && (m.tool_calls || m.thinking_blocks)) {
          const content: Anthropic.ContentBlockParam[] = [];
          if (m.thinking_blocks) {
            for (const tb of m.thinking_blocks) {
              content.push({ type: 'thinking' as any, thinking: tb.thinking, signature: tb.signature } as any);
            }
          }
          if (m.content) content.push({ type: 'text' as const, text: typeof m.content === 'string' ? m.content : '' });
          if (m.tool_calls) {
            for (const tc of m.tool_calls) {
              let input: Record<string, unknown>;
              try {
                input = JSON.parse(tc.function.arguments) as Record<string, unknown>;
              } catch {
                this.log.warn({ tool: tc.function.name, id: tc.id }, 'Malformed tool call arguments JSON, using empty object');
                input = {};
              }
              content.push({ type: 'tool_use' as const, id: tc.id, name: tc.function.name, input });
            }
          }
          return { role: 'assistant' as const, content };
        }
        if (Array.isArray(m.content)) {
          const content: Anthropic.ContentBlockParam[] = m.content.map((part) => {
            if (part.type === 'image') {
              return {
                type: 'image' as const,
                source: {
                  type: 'base64' as const,
                  media_type: part.source.media_type as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp',
                  data: part.source.data,
                },
              };
            }
            return { type: 'text' as const, text: part.text };
          });
          return { role: m.role as 'user' | 'assistant', content };
        }
        return { role: m.role as 'user' | 'assistant', content: m.content as string };
      });

    const caps = getModelCapabilities(modelId, this.config);

    const structured = typeof systemPrompt === 'object' && systemPrompt !== null && 'cached' in systemPrompt
      ? systemPrompt as StructuredSystemPrompt
      : null;

    let systemContent: string | Anthropic.TextBlockParam[];
    if (structured) {
      const blocks: Anthropic.TextBlockParam[] = [
        { type: 'text' as const, text: structured.cached, cache_control: { type: 'ephemeral' as const } },
      ];
      if (structured.dynamic) {
        blocks.push({ type: 'text' as const, text: structured.dynamic });
      }
      systemContent = blocks;
    } else if (systemPrompt) {
      systemContent = [
        { type: 'text' as const, text: systemPrompt as string, cache_control: { type: 'ephemeral' as const } },
      ];
    } else {
      systemContent = '';
    }

    const params: Anthropic.MessageCreateParams = {
      model: modelId,
      max_tokens: caps.maxOutputTokens,
      system: systemContent,
      messages: apiMessages,
    };
    if (anthropicTools.length > 0) {
      anthropicTools[anthropicTools.length - 1]!.cache_control = { type: 'ephemeral' };
      params.tools = anthropicTools;
    }

    if (args.thinkingConfig?.enabled) {
      const budgetTokens = effectiveThinkingBudget(args.thinkingConfig);
      (params as any).thinking = { type: 'enabled', budget_tokens: budgetTokens };
      params.max_tokens = Math.max(params.max_tokens, budgetTokens + caps.maxOutputTokens);
      if (params.tools) {
        params.tool_choice = { type: 'auto' };
      }
    }

    if (args.responseFormat) {
      if (args.responseFormat.type === 'json_schema') {
        (params as any).output_config = { format: { type: 'json_schema', schema: args.responseFormat.schema } };
      } else if (args.responseFormat.type === 'json_object') {
        this.log.warn('Anthropic does not support json_object mode natively — ignoring responseFormat');
      }
    }

    const systemLen = structured
      ? structured.cached.length + structured.dynamic.length
      : (typeof systemPrompt === 'string' ? systemPrompt.length : 0);
    const toolSchemaSize = JSON.stringify(anthropicTools).length;
    this.log.info({
      model: modelId,
      authType: this.authType,
      maxTokens: caps.maxOutputTokens,
      systemPromptLen: systemLen,
      messageCount: apiMessages.length,
      toolCount: anthropicTools.length,
      toolSchemaKB: (toolSchemaSize / 1024).toFixed(1),
    }, `Anthropic request: ${apiMessages.length} msgs, ${anthropicTools.length} tools (${(toolSchemaSize / 1024).toFixed(1)}KB schema)`);

    const streamTimeout = createStreamingTimeout({ signal });

    try {
      const stream = this.client.messages.stream(params, { signal: streamTimeout.signal });
      let text = '';
      const toolCalls: (ToolCall & { _rawArgs?: string })[] = [];
      let uncachedInputTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      let outputTokens = 0;

      let thinkingText = '';
      const thinkingBlocks: ThinkingBlock[] = [];
      let currentThinkingBlock: { thinking: string; signature: string } | null = null;

      for await (const event of stream) {
        streamTimeout.onActivity();
        if (event.type === 'content_block_start') {
          if (event.content_block.type === 'tool_use') {
            toolCalls.push({ id: event.content_block.id, function: { name: event.content_block.name, arguments: '' }, _rawArgs: '' });
          } else if ((event.content_block as any).type === 'thinking') {
            currentThinkingBlock = { thinking: '', signature: '' };
          }
        } else if (event.type === 'content_block_delta') {
          const delta = event.delta as any;
          if (delta.type === 'text_delta') {
            text += delta.text;
            if (onDelta) onDelta(delta.text);
          } else if (delta.type === 'input_json_delta') {
            const tc = toolCalls[toolCalls.length - 1];
            if (tc) tc._rawArgs = (tc._rawArgs || '') + delta.partial_json;
          } else if (delta.type === 'thinking_delta') {
            const chunk = delta.thinking as string;
            thinkingText += chunk;
            if (currentThinkingBlock) currentThinkingBlock.thinking += chunk;
            if (args.onThinkingDelta) args.onThinkingDelta(chunk);
          } else if (delta.type === 'signature_delta') {
            if (currentThinkingBlock) currentThinkingBlock.signature += delta.signature as string;
          }
        } else if (event.type === 'content_block_stop') {
          if (currentThinkingBlock) {
            thinkingBlocks.push({ type: 'thinking', thinking: currentThinkingBlock.thinking, signature: currentThinkingBlock.signature });
            currentThinkingBlock = null;
          }
        } else if (event.type === 'message_delta') {
          if (event.usage) {
            // Final cumulative usage; input and cache counts here, when
            // present, supersede the ones from message_start.
            const usage = event.usage as unknown as Record<string, unknown>;
            outputTokens = Number(usage.output_tokens) || 0;
            if (usage.input_tokens != null) uncachedInputTokens = Number(usage.input_tokens) || 0;
            if (usage.cache_read_input_tokens != null) cacheReadTokens = Number(usage.cache_read_input_tokens) || 0;
            if (usage.cache_creation_input_tokens != null) cacheWriteTokens = Number(usage.cache_creation_input_tokens) || 0;
          }
        } else if (event.type === 'message_start') {
          if (event.message?.usage) {
            // input_tokens excludes cached tokens; cache reads and writes are
            // reported separately and billed at their own rates.
            const usage = event.message.usage as unknown as Record<string, unknown>;
            uncachedInputTokens = Number(usage.input_tokens) || 0;
            cacheReadTokens = Number(usage.cache_read_input_tokens) || 0;
            cacheWriteTokens = Number(usage.cache_creation_input_tokens) || 0;
            if (cacheReadTokens || cacheWriteTokens) {
              const totalInput = uncachedInputTokens + cacheReadTokens + cacheWriteTokens;
              this.log.info({
                cacheReadTokens,
                cacheCreationTokens: cacheWriteTokens,
                inputTokens: totalInput,
                cacheHitRate: `${((cacheReadTokens / totalInput) * 100).toFixed(1)}%`,
                category: 'llm',
              }, `Prompt cache: ${cacheReadTokens} read, ${cacheWriteTokens} created`);
            }
          }
        }
      }

      for (const tc of toolCalls) {
        tc.function.arguments = tc._rawArgs || '{}';
        delete tc._rawArgs;
      }

      streamTimeout.clear();

      let parsedOutput: unknown;
      if (args.responseFormat && text) {
        try { parsedOutput = JSON.parse(text); } catch { /* raw text preserved */ }
      }

      return {
        text: text || null,
        toolCalls: toolCalls.length > 0 ? toolCalls : null,
        usage: {
          inputTokens: uncachedInputTokens + cacheReadTokens + cacheWriteTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
        },
        thinkingText: thinkingText || null,
        thinkingBlocks: thinkingBlocks.length > 0 ? thinkingBlocks : undefined,
        ...(parsedOutput !== undefined ? { parsedOutput } : {}),
      };
    } catch (e: unknown) {
      streamTimeout.clear();
      const err = e as Error & { status?: number };
      if (err.name === 'AbortError') throw new Error('Request timed out');

      if (err.status === 401) {
        const hint = 'API key is invalid. Check your ANTHROPIC_API_KEY.';
        this.log.error({ err: err.message, authType: this.authType }, `Anthropic auth error: ${hint}`);
        throw new Error(`Anthropic 401: ${hint}`);
      }

      const errAny = e as Record<string, unknown>;
      const status = err.status || (errAny as any)?.status;
      const errorBody = (errAny as any)?.error || (errAny as any)?.body || (errAny as any)?.response;
      const headers = (errAny as any)?.headers;
      const retryAfter = headers?.['retry-after'];
      const rateLimitRemaining = headers?.['x-ratelimit-limit-requests'] || headers?.['anthropic-ratelimit-requests-remaining'];

      this.log.error({
        status, model: modelId, authType: this.authType,
        errorMessage: err.message,
        errorBody: typeof errorBody === 'object' ? JSON.stringify(errorBody)?.slice(0, 500) : String(errorBody || ''),
        retryAfter, rateLimitRemaining,
        messageCount: apiMessages.length, toolCount: anthropicTools.length,
        toolSchemaKB: (toolSchemaSize / 1024).toFixed(1), systemPromptLen: systemLen,
      }, `Anthropic API error ${status}: ${err.message?.slice(0, 200)}`);

      throw e;
    }
  }
}
