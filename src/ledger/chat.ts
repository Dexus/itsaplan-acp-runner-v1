import type { DatabaseSync } from 'node:sqlite';
import type { ChatThreadRecord } from './types.js';

interface ChatRow {
  instance_name: string;
  thread_id: string;
  acp_session_id: string | null;
  agent: string | null;
  updated_at: number;
}

function toRecord(row: ChatRow): ChatThreadRecord {
  return {
    instanceName: row.instance_name,
    threadId: row.thread_id,
    acpSessionId: row.acp_session_id,
    agent: row.agent,
    updatedAt: Number(row.updated_at),
  };
}

export class ChatThreadsRepository {
  constructor(private readonly db: DatabaseSync) {}

  get(instanceName: string, threadId: string): ChatThreadRecord | null {
    const row = this.db.prepare('SELECT * FROM chat_threads WHERE instance_name = ? AND thread_id = ?').get(instanceName, threadId) as ChatRow | undefined;
    return row ? toRecord(row) : null;
  }

  set(instanceName: string, threadId: string, acpSessionId: string | null, agent: string | null): ChatThreadRecord {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO chat_threads (instance_name, thread_id, acp_session_id, agent, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(instance_name, thread_id) DO UPDATE SET
           acp_session_id = excluded.acp_session_id,
           agent = excluded.agent,
           updated_at = excluded.updated_at`,
      )
      .run(instanceName, threadId, acpSessionId, agent, now);
    return this.get(instanceName, threadId)!;
  }

  list(): ChatThreadRecord[] {
    const rows = this.db.prepare('SELECT * FROM chat_threads ORDER BY updated_at DESC').all() as unknown as ChatRow[];
    return rows.map(toRecord);
  }
}
