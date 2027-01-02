import type { DatabaseAdapter } from '../index.js';

export interface MessageRow {
  id: number;
  session_id: string;
  tenant_id: string;
  role: string;
  content: string;
  tool_calls: string | null; // JSON
  tool_call_id: string | null;
  thinking_blocks: string | null; // JSON
  metadata: string | null; // JSON
  created_at: string;
}

export class MessageRepository {
  constructor(private db: DatabaseAdapter) {}

  async create(msg: {
    sessionId: string;
    tenantId: string;
    role: string;
    content: string;
    toolCalls?: string;
    toolCallId?: string;
    thinkingBlocks?: string;
    metadata?: string;
  }): Promise<MessageRow> {
    const now = new Date().toISOString();

    const result = await this.db.run(
      `INSERT INTO messages (session_id, tenant_id, role, content, tool_calls, tool_call_id, thinking_blocks, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        msg.sessionId,
        msg.tenantId,
        msg.role,
        msg.content,
        msg.toolCalls ?? null,
        msg.toolCallId ?? null,
        msg.thinkingBlocks ?? null,
        msg.metadata ?? null,
        now,
      ],
    );

    // Use lastInsertRowid for exact row (avoids race with concurrent inserts)
    if (result.lastInsertRowid) {
      const row = await this.db.get<MessageRow>('SELECT * FROM messages WHERE id = ?', [result.lastInsertRowid]);
      if (row) return row;
    }
    // Fallback for PG (lastInsertRowid is 0) — use ordering tiebreak
    return (await this.db.get<MessageRow>(
      'SELECT * FROM messages WHERE session_id = ? AND role = ? AND created_at = ? ORDER BY id DESC LIMIT 1',
      [msg.sessionId, msg.role, now],
    ))!;
  }

  async listBySession(sessionId: string, limit?: number, offset?: number): Promise<MessageRow[]> {
    // Tiebreak on id so messages inserted within the same millisecond (e.g. a
    // parallel tool-result batch, or an assistant turn and its tool results)
    // keep insertion order — otherwise a tool result could sort before its
    // assistant tool_use and orphan the pair on reload.
    let sql = 'SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, id ASC';
    const params: unknown[] = [sessionId];

    if (limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(limit);
    }
    if (offset !== undefined) {
      if (limit === undefined) {
        sql += ' LIMIT 2147483647'; // max int, compatible with both SQLite and PostgreSQL
      }
      sql += ' OFFSET ?';
      params.push(offset);
    }

    return await this.db.query<MessageRow>(sql, params);
  }

  /**
   * The first user message of each session, keyed by session id, in one query
   * (works on SQLite and PostgreSQL). Sessions without a user message are absent.
   */
  async firstUserMessages(sessionIds: readonly string[]): Promise<Map<string, string>> {
    const first = new Map<string, string>();
    if (sessionIds.length === 0) return first;
    const placeholders = sessionIds.map(() => '?').join(',');
    const rows = await this.db.query<{ session_id: string; content: string }>(
      `SELECT m.session_id, m.content FROM messages m
       INNER JOIN (
         SELECT session_id, MIN(id) as min_id FROM messages
         WHERE session_id IN (${placeholders}) AND role = 'user'
         GROUP BY session_id
       ) first ON m.id = first.min_id`,
      [...sessionIds],
    );
    for (const row of rows) first.set(row.session_id, row.content);
    return first;
  }

  /** The newest `limit` messages of a session, oldest first. */
  async listRecentBySession(sessionId: string, limit: number): Promise<MessageRow[]> {
    const rows = await this.db.query<MessageRow>(
      'SELECT * FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT ?',
      [sessionId, limit],
    );
    return rows.reverse();
  }

  async deleteBySession(sessionId: string): Promise<void> {
    await this.db.run('DELETE FROM messages WHERE session_id = ?', [sessionId]);
  }

  /** Update the content of a single message by id. */
  async updateContent(id: number, content: string): Promise<void> {
    await this.db.run('UPDATE messages SET content = ? WHERE id = ?', [content, id]);
  }

  /**
   * List messages in a session after a given message ID (for incremental processing).
   * Ordered by id, not time: callers keep the id of the last row they handled as a
   * cursor, so every row after it must come later in this order.
   */
  async listSinceId(sessionId: string, sinceId: number): Promise<MessageRow[]> {
    return await this.db.query<MessageRow>(
      'SELECT * FROM messages WHERE session_id = ? AND id > ? ORDER BY id ASC',
      [sessionId, sinceId],
    );
  }

  /** True when the session still has a message with this id. */
  async existsInSession(sessionId: string, id: number): Promise<boolean> {
    return (await this.db.get<{ id: number }>('SELECT id FROM messages WHERE session_id = ? AND id = ?', [sessionId, id])) !== undefined;
  }

  /** Delete a single message by id. */
  async deleteById(id: number): Promise<void> {
    await this.db.run('DELETE FROM messages WHERE id = ?', [id]);
  }

  /** Delete a message and all subsequent messages in the same session (for context cleanup). */
  async deleteFromId(sessionId: string, fromId: number): Promise<void> {
    await this.db.run('DELETE FROM messages WHERE session_id = ? AND id >= ?', [sessionId, fromId]);
  }
}
