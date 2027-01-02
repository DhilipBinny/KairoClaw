import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { GatewayConfig, InboundMessage } from '@agw/types';
import { createTestDb, type TestDb } from '../../db/__tests__/test-db.js';
import { SessionRepository, type SessionRow } from '../../db/repositories/session.js';
import { UsageRepository } from '../../db/repositories/usage.js';
import { imageSpendGuard } from '../../image-generation/spend-guard.js';
import { handleSlashCommand } from '../slash-commands.js';
import { derivePrivateActor, type TurnIdentity } from '../private-actor.js';

const TENANT = 'test-tenant';
const OWNER = { id: 'user-owner', role: 'user' };
const config = {
  model: { primary: 'test/model' }, agent: { workspace: '' }, tools: { imageGeneration: { perUserDailyLimit: 10 } },
} as unknown as GatewayConfig;

let db: TestDb;
let session: SessionRow;

const inbound = (channel: string, chatId: string): InboundMessage => ({ text: '/status', channel, chatId, userId: '111' });

async function runStatus(identity: TurnIdentity, msg: InboundMessage): Promise<string | undefined> {
  const result = await handleSlashCommand('/status', '', {
    db: db as never, config, session, tenantId: TENANT, userId: identity.userId, actor: derivePrivateActor(identity, msg),
  });
  return result?.text;
}

beforeEach(async () => {
  db = createTestDb();
  await db.run('INSERT INTO users (id, tenant_id, name, role) VALUES (?, ?, ?, ?)', [OWNER.id, TENANT, 'Owner', OWNER.role]);
  const sessions = new SessionRepository(db as never);
  await sessions.create({ id: 'owner-dm', tenantId: TENANT, userId: OWNER.id, channel: 'telegram', chatId: 'telegram:111' });
  session = (await sessions.getById('owner-dm'))!;
  const usage = new UsageRepository(db as never);
  const image = { tenantId: TENANT, userId: OWNER.id, model: 'm', provider: 'openai:image', inputTokens: 0, outputTokens: 0 };
  await Promise.all([usage.record(image), usage.record(image), usage.record(image)]);
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

describe('/status daily image count', () => {
  it('shows the linked account\'s images today in a private chat', async () => {
    const text = await runStatus({ userId: OWNER.id, user: OWNER }, inbound('telegram', 'telegram:111'));

    expect(text).toContain('- Images today: 3/10 (UTC)\n');
  });

  it('leaves the count out of a group chat', async () => {
    const text = await runStatus({ userId: OWNER.id, user: OWNER }, inbound('telegram', 'telegram:-100222'));

    expect(text).not.toContain('Images today');
  });

  it('leaves the count out of a scheduled run for the account', async () => {
    const text = await runStatus({ userId: OWNER.id, user: OWNER }, inbound('cron', 'cron:job'));

    expect(text).not.toContain('Images today');
  });

  it('leaves the count out for the system principal', async () => {
    const text = await runStatus({ userId: 'system', user: { id: 'system', role: 'admin' } }, inbound('cron', 'cron:job'));

    expect(text).not.toContain('Images today');
  });

  it('still renders the rest of the status when the count cannot be read', async () => {
    vi.spyOn(imageSpendGuard, 'dailyUsage').mockRejectedValueOnce(new Error('database unavailable'));

    const text = await runStatus({ userId: OWNER.id, user: OWNER }, inbound('telegram', 'telegram:111'));

    expect([text?.includes('Images today'), text?.includes('- Model: Auto (`test/model`)')]).toEqual([false, true]);
  });
});
