import type { GatewayConfig } from '@agw/types';
import type { DatabaseAdapter } from '../db/index.js';
import type { CallLLMFn } from '@agw/agent-core';
import { withSessionExtraction, extractAndSaveSessionMemory } from './session-memory.js';
import { maybeExtractToProfile } from './auto-memory.js';
import { createModuleLogger } from '../observability/logger.js';
import { estimateMessageTokens } from '@agw/memory-engine';
import { MessageRepository } from '../db/repositories/message.js';

const log = createModuleLogger('memory');

const MIN_TURNS_FOR_PROFILE = 2;

export interface SessionEndExtractionOptions {
  sessionId: string;
  channel: string;
  scopeKey: string;
  db: DatabaseAdapter;
  config: GatewayConfig;
  /** Records spending for the expired session; see usage/recording.ts. */
  callLLM: CallLLMFn;
}

/**
 * Trigger memory extraction for a session that just expired.
 *
 * Runs async (fire-and-forget) so the user's new session isn't blocked.
 * Extracts session memory (structured notes) and then attempts profile
 * extraction (daily notes → PROFILE.md). This is the session-end flush
 * that bridges knowledge between sessions.
 */
export function triggerSessionEndExtraction(opts: SessionEndExtractionOptions): void {
  runSessionEndExtraction(opts).catch((e) => {
    const err = e instanceof Error ? e.message : String(e);
    log.error({ sessionId: opts.sessionId, err }, 'Session-end extraction: unexpected failure');
  });
}

/** The session-end flush itself. Resolves when both extraction steps have finished. */
export async function runSessionEndExtraction(opts: SessionEndExtractionOptions): Promise<void> {
  const { sessionId, channel, db } = opts;
  const isCron = channel === 'cron' || channel === 'internal';
  const messages = await new MessageRepository(db).listBySession(sessionId);
  if (messages.length === 0) return;

  // Cron jobs with few turns don't need LLM-based memory extraction —
  // the cron output history file already captures what was generated.
  // Only run the expensive extraction for interactive sessions or
  // cron sessions with substantial conversation (multi-tool rounds).
  const userMessages = messages.filter(m => m.role === 'user');
  if (isCron && userMessages.length <= 1) {
    log.info({ sessionId, channel }, 'Session-end extraction: skipped for short cron session (output history handles it)');
    return;
  }

  await extractSessionNotes(opts, estimateMessageTokens(messages));
  await extractProfile(opts);
}

/**
 * Step 1: session memory (structured notes file). Continues from the session's
 * saved cursor, waits for any turn-end extraction still running, and is skipped
 * when session memory is disabled. The profile step below does not depend on
 * that setting and runs either way.
 */
async function extractSessionNotes(opts: SessionEndExtractionOptions, currentTokens: number): Promise<void> {
  const { sessionId, channel, scopeKey, db, config, callLLM } = opts;
  try {
    const saved = await withSessionExtraction(sessionId, () => extractAndSaveSessionMemory({
      sessionId, scopeKey, db, config, currentTokens, callLLM,
    }));
    if (saved) log.info({ sessionId, channel, advanced: saved.advanced, pending: saved.state.pending ?? false }, 'Session-end extraction: session memory written');
  } catch (e) {
    const err = e instanceof Error ? e.message : String(e);
    log.warn({ sessionId, err }, 'Session-end extraction: session memory failed');
  }
}

/** Step 2: daily notes + PROFILE.md. */
async function extractProfile(opts: SessionEndExtractionOptions): Promise<void> {
  const { sessionId, channel, scopeKey, db, config, callLLM } = opts;
  try {
    await maybeExtractToProfile({
      sessionId,
      channel,
      scopeKey,
      db,
      config,
      callLLM,
      minTurns: MIN_TURNS_FOR_PROFILE,
      skipChannelCheck: true,
    });
    log.info({ sessionId, channel }, 'Session-end extraction: profile extraction complete');
  } catch (e) {
    const err = e instanceof Error ? e.message : String(e);
    log.warn({ sessionId, err }, 'Session-end extraction: profile extraction failed');
  }
}
