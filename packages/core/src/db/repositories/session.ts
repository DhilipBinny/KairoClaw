import type { DatabaseAdapter } from '../index.js';
import { HIDDEN_SESSION_CHANNELS, SUBAGENT_CHAT_PREFIX } from '../../constants.js';
import { KeyedMutex } from '../../queue/keyed-mutex.js';

/**
 * Serializes metadata read-modify-write per session across every repository
 * instance in this process, so a title rename, a model override and a
 * session-memory save cannot overwrite each other's keys.
 */
const metadataLocks = new KeyedMutex();

function parseMetadata(raw: string | null | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export interface SessionRow {
  id: string;
  tenant_id: string;
  user_id: string | null;
  channel: string;
  chat_id: string | null;
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  turns: number;
  metadata: string; // JSON
  created_at: string;
  updated_at: string;
  expires_at: string | null;
}

/** An authenticated account asking to list sessions. */
export interface SessionActor {
  id: string;
  role: string;
}

export class SessionRepository {
  constructor(private db: DatabaseAdapter) {}

  async create(session: {
    id: string;
    tenantId: string;
    userId?: string;
    channel: string;
    chatId?: string;
    model?: string;
    /** Initial metadata (defaults to empty). */
    metadata?: Record<string, unknown>;
  }): Promise<SessionRow> {
    const now = new Date().toISOString();

    await this.db.run(
      `INSERT INTO sessions (id, tenant_id, user_id, channel, chat_id, model, input_tokens, output_tokens, turns, metadata, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, NULL)`,
      [
        session.id,
        session.tenantId,
        session.userId ?? null,
        session.channel,
        session.chatId ?? null,
        session.model ?? null,
        JSON.stringify(session.metadata ?? {}),
        now,
        now,
      ],
    );

    return (await this.getById(session.id))!;
  }

  async getById(id: string, tenantId?: string): Promise<SessionRow | undefined> {
    if (tenantId) {
      return await this.db.get<SessionRow>('SELECT * FROM sessions WHERE id = ? AND tenant_id = ?', [id, tenantId]);
    }
    return await this.db.get<SessionRow>('SELECT * FROM sessions WHERE id = ?', [id]);
  }

  /**
   * Resolve the session for a chat by its key (tenant + channel + chat_id).
   * Replaces a linear scan that was capped at 500 sessions and silently forked
   * a new session past the cap, losing history (#186). Uses the idx_sessions_chat_id
   * index. If duplicates exist (e.g. from the old fork bug), returns the most
   * recently updated one so the active history is the one that continues.
   */
  async findByChat(tenantId: string, channel: string, chatId: string): Promise<SessionRow | undefined> {
    return await this.db.get<SessionRow>(
      'SELECT * FROM sessions WHERE tenant_id = ? AND channel = ? AND chat_id = ? ORDER BY updated_at DESC LIMIT 1',
      [tenantId, channel, chatId],
    );
  }

  /**
   * Most recently updated sessions. Filters are applied in SQL before the limit,
   * so retained cron and sub-agent sessions cannot push conversations out of the list.
   */
  async listByTenant(
    tenantId: string,
    limit = 100,
    filter: { excludeChannels?: string[]; channel?: string; userId?: string; withTurnsOnly?: boolean } = {},
  ): Promise<SessionRow[]> {
    const clauses = ['tenant_id = ?'];
    const params: unknown[] = [tenantId];
    if (filter.excludeChannels?.length) {
      clauses.push(`channel NOT IN (${filter.excludeChannels.map(() => '?').join(',')})`);
      params.push(...filter.excludeChannels);
    }
    if (filter.channel) { clauses.push('channel = ?'); params.push(filter.channel); }
    if (filter.userId) { clauses.push('user_id = ?'); params.push(filter.userId); }
    if (filter.withTurnsOnly) clauses.push('turns > 0');
    params.push(limit);
    return await this.db.query<SessionRow>(
      `SELECT * FROM sessions WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`,
      params,
    );
  }

  /**
   * Sessions an account may see in a list: admins see every session in the
   * tenant (ownerless ones included), anyone else only their own. Internal and
   * cron sessions are always hidden. Without an actor id and role, nothing.
   * This is the only place that turns a role into list filters.
   */
  async listVisible(tenantId: string, actor: SessionActor | null | undefined, limit?: number): Promise<SessionRow[]> {
    if (!actor?.id || !actor.role) return [];
    return await this.listByTenant(tenantId, limit, {
      excludeChannels: [...HIDDEN_SESSION_CHANNELS],
      userId: actor.role === 'admin' ? undefined : actor.id,
    });
  }

  /**
   * The caller's own sessions that have at least one turn, newest first,
   * whatever their role. Used by the `/sessions` chat command so a chat window
   * never lists other people's conversations; the admin dashboard uses
   * `listVisible` instead.
   */
  async listOwn(tenantId: string, userId: string, limit: number): Promise<SessionRow[]> {
    if (!userId) return [];
    return await this.listByTenant(tenantId, limit, {
      excludeChannels: [...HIDDEN_SESSION_CHANNELS],
      userId,
      withTurnsOnly: true,
    });
  }

  /**
   * Replace a session's metadata without touching `updated_at`.
   * `updated_at` means conversational activity: it picks which session a chat
   * continues (`findByChat`) and drives idle expiry. Background writes such as
   * session-memory bookkeeping or a title rename must not make a session look
   * recently used.
   */
  async updateMetadata(id: string, metadata: string): Promise<void> {
    await this.db.run('UPDATE sessions SET metadata = ? WHERE id = ?', [metadata, id]);
  }

  /**
   * Change some metadata keys and keep the rest. Reads the current row, applies
   * `mutate`, and writes it back under the session's metadata lock. By default
   * this is background bookkeeping (`updated_at` unchanged); pass `touch: true`
   * when the change is chat activity. Returns false when the session is gone.
   */
  async mutateMetadata(
    id: string,
    mutate: (meta: Record<string, unknown>) => void,
    opts: { touch?: boolean } = {},
  ): Promise<boolean> {
    return this.withMetadataLock(id, () => this.mutateMetadataUnlocked(id, mutate, opts));
  }

  /**
   * Run `fn` holding the session's metadata lock. Use it when a metadata change
   * must stay invisible to other writers until a surrounding transaction ends;
   * inside, write with `mutateMetadataUnlocked` (taking the lock again would wait forever).
   */
  withMetadataLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    return metadataLocks.run(id, fn);
  }

  /** `mutateMetadata` for callers already inside `withMetadataLock`. */
  async mutateMetadataUnlocked(
    id: string,
    mutate: (meta: Record<string, unknown>) => void,
    opts: { touch?: boolean } = {},
  ): Promise<boolean> {
    const row = await this.getById(id);
    if (!row) return false;
    const meta = parseMetadata(row.metadata);
    mutate(meta);
    const json = JSON.stringify(meta);
    if (opts.touch) await this.update(id, { metadata: json });
    else await this.updateMetadata(id, json);
    return true;
  }

  async update(id: string, data: Partial<{ model: string; metadata: string; updated_at: string }>): Promise<void> {
    const fields: string[] = [];
    const values: unknown[] = [];

    if (data.model !== undefined) {
      fields.push('model = ?');
      values.push(data.model);
    }
    if (data.metadata !== undefined) {
      fields.push('metadata = ?');
      values.push(data.metadata);
    }

    fields.push('updated_at = ?');
    values.push(data.updated_at ?? new Date().toISOString());
    values.push(id);

    await this.db.run(`UPDATE sessions SET ${fields.join(', ')} WHERE id = ?`, values);
  }

  async addUsage(id: string, inputTokens: number, outputTokens: number): Promise<void> {
    await this.db.run(
      `UPDATE sessions SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, updated_at = ? WHERE id = ?`,
      [inputTokens, outputTokens, new Date().toISOString(), id],
    );
  }

  async incrementTurns(id: string): Promise<void> {
    await this.db.run(
      `UPDATE sessions SET turns = turns + 1, updated_at = ? WHERE id = ?`,
      [new Date().toISOString(), id],
    );
  }

  async delete(id: string, tenantId?: string): Promise<void> {
    if (tenantId) {
      await this.db.run('DELETE FROM sessions WHERE id = ? AND tenant_id = ?', [id, tenantId]);
    } else {
      await this.db.run('DELETE FROM sessions WHERE id = ?', [id]);
    }
  }

  /**
   * Delete a session and its conversation records (tool_calls, messages).
   * Usage records are kept and only unlinked: spending is a financial record,
   * and deleting it would hand back budget and erase it from Usage.
   */
  async deleteWithCascade(id: string): Promise<void> {
    await this.db.transaction(async () => {
      await this.db.run('DELETE FROM tool_calls WHERE session_id = ?', [id]);
      await this.db.run('UPDATE usage_records SET session_id = NULL WHERE session_id = ?', [id]);
      await this.db.run('DELETE FROM messages WHERE session_id = ?', [id]);
      await this.db.run('DELETE FROM sessions WHERE id = ?', [id]);
    });
  }

  /**
   * Clean up sub-agent sessions left in the database by older versions (sub-agents
   * now run in memory). Only `subagent:` chats are touched: user-owned cron jobs
   * also run on the internal channel and their sessions must survive restarts.
   * Returns count cleaned.
   */
  async cleanupOrphans(): Promise<number> {
    const orphaned = await this.db.query<{ id: string }>(
      'SELECT id FROM sessions WHERE channel = ? AND chat_id LIKE ?',
      ['internal', `${SUBAGENT_CHAT_PREFIX}%`],
    );
    for (const { id } of orphaned) {
      await this.deleteWithCascade(id);
    }
    return orphaned.length;
  }

  /** Count sessions. */
  async count(): Promise<number> {
    const row = await this.db.get<{ c: number }>('SELECT COUNT(*) as c FROM sessions');
    return row?.c ?? 0;
  }

  /** Set the turns count for a session. */
  async setTurns(id: string, turns: number): Promise<void> {
    await this.db.run('UPDATE sessions SET turns = ?, updated_at = ? WHERE id = ?', [turns, new Date().toISOString(), id]);
  }

  /** Count user turns for a session. */
  async countUserTurns(sessionId: string): Promise<number> {
    const row = await this.db.get<{ c: number }>(
      'SELECT COUNT(*) as c FROM messages WHERE session_id = ? AND role = ?',
      [sessionId, 'user'],
    );
    return row?.c ?? 0;
  }
}
