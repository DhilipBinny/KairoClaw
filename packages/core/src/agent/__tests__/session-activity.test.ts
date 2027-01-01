/**
 * Background metadata writes (session-memory bookkeeping, title renames) must not
 * count as conversational activity: `updated_at` decides which session a chat
 * continues and when a session expires.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { SessionRepository } from '../../db/repositories/session.js';
import { saveSessionMemoryState } from '../session-memory.js';
import { isSessionExpired } from '../session-lifecycle.js';

const TENANT = 'test-tenant';
const OLD = '2026-12-31T10:00:00.000Z';
const NEW = '2026-12-31T12:00:00.000Z';
/** Fixed "now", 90 minutes after NEW, so expiry and activity checks never depend on the real clock. */
const NOW = '2026-12-31T13:30:00.000Z';

let db: TestDb;
let repo: SessionRepository;

async function sessionAt(id: string, updatedAt: string): Promise<void> {
  await repo.create({ id, tenantId: TENANT, channel: 'telegram', chatId: 'chat-1' });
  await db.run('UPDATE sessions SET updated_at = ? WHERE id = ?', [updatedAt, id]);
}

async function updatedAtOf(id: string): Promise<string> {
  return (await repo.getById(id))!.updated_at;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
  db = createTestDb();
  repo = new SessionRepository(db as never);
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
});

describe('session metadata writes', () => {
  it('saves session-memory state without changing updated_at', async () => {
    await sessionAt('old', OLD);

    await saveSessionMemoryState('old', { lastExtractedMessageId: 7, tokensAtLastExtraction: 100, extractionCount: 1 }, repo);

    const row = await repo.getById('old');
    expect(JSON.parse(row!.metadata).sessionMemory.lastExtractedMessageId).toBe(7);
    expect(row!.updated_at).toBe(OLD);
  });

  it('keeps the newer session selected when extraction finishes late on the expired one', async () => {
    await sessionAt('old', OLD);
    await sessionAt('new', NEW);

    await saveSessionMemoryState('old', { lastExtractedMessageId: 9, tokensAtLastExtraction: 200, extractionCount: 2 }, repo);

    const selected = await repo.findByChat(TENANT, 'telegram', 'chat-1');
    expect(selected?.id).toBe('new');
  });

  it('leaves an expired session expired after a late metadata write', async () => {
    await sessionAt('old', OLD);

    await saveSessionMemoryState('old', { lastExtractedMessageId: 3, tokensAtLastExtraction: 50, extractionCount: 1 }, repo);

    const row = await repo.getById('old');
    expect(isSessionExpired(row!, { resetHour: -1, idleMinutes: 60 })).toBe(true);
  });

  it('keeps existing metadata fields when saving session-memory state', async () => {
    await sessionAt('old', OLD);
    await repo.updateMetadata('old', JSON.stringify({ title: 'Trip plan' }));

    await saveSessionMemoryState('old', { lastExtractedMessageId: 1, tokensAtLastExtraction: 10, extractionCount: 1 }, repo);

    expect(JSON.parse((await repo.getById('old'))!.metadata).title).toBe('Trip plan');
  });

  it('still advances updated_at for real turn activity', async () => {
    await sessionAt('old', OLD);

    await repo.incrementTurns('old');

    expect(await updatedAtOf('old')).toBe(NOW);
  });
});
