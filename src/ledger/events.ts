import type { DatabaseSync } from 'node:sqlite';
import type { RunEventRecord } from './types.js';

interface EventRow {
  seq: number;
  run_id: string;
  at: number;
  kind: string;
  payload_json: string | null;
}

function parsePayload(value: string | null): unknown {
  if (value === null) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function toRecord(row: EventRow): RunEventRecord {
  return {
    seq: Number(row.seq),
    runId: row.run_id,
    at: Number(row.at),
    kind: row.kind,
    payload: parsePayload(row.payload_json),
  };
}

export class EventsRepository {
  constructor(private readonly db: DatabaseSync) {}

  append(runId: string, kind: string, payload?: unknown, at: number = Date.now()): number {
    const result = this.db
      .prepare('INSERT INTO events (run_id, at, kind, payload_json) VALUES (?, ?, ?, ?)')
      .run(runId, at, kind, payload === undefined ? null : JSON.stringify(payload));
    return Number(result.lastInsertRowid);
  }

  list(runId: string, afterSeq = 0, limit = 10_000): RunEventRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM events WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
      .all(runId, afterSeq, limit) as unknown as EventRow[];
    return rows.map(toRecord);
  }

  latestSeq(runId: string): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE run_id = ?').get(runId) as
      | { seq: number }
      | undefined;
    return Number(row?.seq ?? 0);
  }

  count(runId: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM events WHERE run_id = ?').get(runId) as
      | { n: number }
      | undefined;
    return Number(row?.n ?? 0);
  }
}
