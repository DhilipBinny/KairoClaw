/**
 * Estimates what a turn's request needs from the context window besides the
 * stored history: the system prompt, tool schemas, the incoming message with
 * any quoted reply, attached images and the reply allowance. Pre-turn
 * compaction subtracts this so a short history with a large prompt or tool
 * list is still compacted before the request overflows.
 */
import type { InboundMessage, ModelCapabilities, StructuredSystemPrompt, ThinkingConfig, ToolDefinition } from '@agw/types';
import { estimateTokens } from '@agw/agent-core';
import { requestOutputReserve } from '@agw/provider-bridge';
import { IMAGE_TOKEN_ESTIMATE } from '../constants.js';
import { previousTurnRefs } from './image-replay.js';
import type { HistoryRow, MediaScope } from './media-refs.js';
import { renderReplyContext, withQuotedImages } from './reply-context.js';

/**
 * Images this turn's request will carry: the user's own and the quoted
 * message's, or else the previous turn's images shown again. Counts the
 * replay candidates without loading them, so it may overcount slightly.
 * Zero for models that cannot see images, since none are sent.
 */
export function turnImageCount(
  inbound: InboundMessage,
  rows: readonly HistoryRow[],
  media: MediaScope,
  supportsVision: boolean,
): number {
  if (!supportsVision) return 0;
  const attached = withQuotedImages(inbound)?.length ?? 0;
  return attached > 0 ? attached : previousTurnRefs(rows, media).length;
}

export interface FixedOverheadInput {
  systemPrompt: StructuredSystemPrompt;
  tools: readonly ToolDefinition[];
  /** The quoted message; never stored, so it is overhead even once the turn is in history. */
  replyContext?: InboundMessage['replyContext'];
  caps: ModelCapabilities;
  thinking?: ThinkingConfig;
}

export interface TurnOverheadInput extends Omit<FixedOverheadInput, 'replyContext'> {
  inbound: InboundMessage;
  imageCount: number;
}

/**
 * Tokens the request needs besides stored history and optional images:
 * system prompt, tool schemas, quoted reply and the reply allowance. Used by
 * reactive recovery, where this turn's text is already stored and images have
 * been stripped.
 */
export function estimateFixedOverhead(input: FixedOverheadInput): number {
  const prompt = estimateTokens(input.systemPrompt.cached) + estimateTokens(input.systemPrompt.dynamic);
  const toolSchemas = input.tools.length > 0 ? estimateTokens(JSON.stringify(input.tools)) : 0;
  return prompt + toolSchemas + estimateTokens(renderReplyContext(input.replyContext)) + requestOutputReserve(input.caps, input.thinking);
}

/** Estimated tokens the request takes from the context window on top of stored history, before the turn is stored. */
export function estimateTurnOverhead(input: TurnOverheadInput): number {
  const { inbound, imageCount, ...fixed } = input;
  return estimateFixedOverhead({ ...fixed, replyContext: inbound.replyContext })
    + estimateTokens(inbound.text) + imageCount * IMAGE_TOKEN_ESTIMATE;
}
