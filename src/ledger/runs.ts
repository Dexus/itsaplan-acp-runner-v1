import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { CreateRunInput, RunDbStatus, RunFilter, RunRecord, UpdateRunPatch } from './types.js';

interface RunRow {
  id: string;
  issue_ref: string;
  source: string;
  trigger: string;
  agent: string;
  attempt: number;
  status: string;
  acp_session_id: string | null;
  workspace_path: string | null;
  branch: string | null;
  started_at: number | null;
  ended_at: number | null;
  result_json: string | null;
  cancel_requested: number;
  error: string | null;
  created_at: number;
}

function toRecord(row: RunRow): RunRecord {
  return {
    id: row.id,
    issueRef: row.issue_ref,
    source: row.source as RunRecord['source'],
    trigger: row.trigger,
    agent: row.agent,
    attempt: Number(row.attempt),
    status: row.status as RunDbStatus,
    acpSessionId: row.acp_session_id,
    workspacePath: row.workspace_path,
    branch: row.branch,
    startedAt: row.started_at === null ? null : Number(row.started_at),
    endedAt: row.ended_at === null ? null : Number(row.ended_at),
    resultJson: row.result_json,
    cancelRequested: Number(row.cancel_requested) !== 0,
    error: row.error,
    createdAt: Number(row.created_at),
  };
}

export function newRunId(): string {
  return `run_${randomUUID()}`;
}

export class RunsRepository {
  constructor(private readonly db: DatabaseSync) {}

  create(input: CreateRunInput): RunRecord {
    const id = input.id ?? newRunId();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO runs
          (id, issue_ref, source, trigger, agent, attempt, status, acp_session_id, workspace_path, branch, started_at, ended_at, result_json, cancel_requested, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, ?)`,
      )
      .run(
        id,
        input.issueRef,
        input.source,
        input.trigger,
        input.agent,
        input.attempt ?? 1,
        input.status ?? 'pending',
        input.acpSessionId ?? null,
        input.workspacePath ?? null,
        input.branch ?? null,
        input.status === 'running' ? now : null,
        now,
      );
    return this.get(id)!;
  }

  get(id: string): RunRecord | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined;
    return row ? toRecord(row) : null;
  }

  list(filter: RunFilter = {}): RunRecord[] {
    const limit = Math.max(1, Math.min(filter.limit ?? 50, 1000));
    const offset = Math.max(0, filter.offset ?? 0);
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (filter.status !== undefined) {
      conditions.push('status = ?');
      params.push(filter.status);
    }
    if (filter.issueRef !== undefined) {
      conditions.push('issue_ref = ?');
      params.push(filter.issueRef);
    }
    if (filter.source !== undefined) {
      conditions.push('source = ?');
      params.push(filter.source);
    }
    if (filter.agent !== undefined) {
      conditions.push('agent = ?');
      params.push(filter.agent);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM runs ${where} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as unknown as RunRow[];
    return rows.map(toRecord);
  }

  update(id: string, patch: UpdateRunPatch): RunRecord | null {
    const assignments: string[] = [];
    const params: Array<string | number | null> = [];
    const add = (column: string, value: string | number | null): void => {
      assignments.push(`${column} = ?`);
      params.push(value);
    };

    if (patch.status !== undefined) add('status', patch.status);
    if (patch.acpSessionId !== undefined) add('acp_session_id', patch.acpSessionId);
    if (patch.workspacePath !== undefined) add('workspace_path', patch.workspacePath);
    if (patch.branch !== undefined) add('branch', patch.branch);
    if (patch.startedAt !== undefined) add('started_at', patch.startedAt);
    if (patch.endedAt !== undefined) add('ended_at', patch.endedAt);
    if (patch.resultJson !== undefined) add('result_json', patch.resultJson);
    if (patch.cancelRequested !== undefined) add('cancel_requested', patch.cancelRequested ? 1 : 0);
    if (patch.error !== undefined) add('error', patch.error);

    if (assignments.length === 0) return this.get(id);
    params.push(id);
    this.db.prepare(`UPDATE runs SET ${assignments.join(', ')} WHERE id = ?`).run(...params);
    return this.get(id);
  }

  markCancelRequested(id: string): boolean {
    const result = this.db.prepare('UPDATE runs SET cancel_requested = 1 WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  isCancelRequested(id: string): boolean {
    const row = this.db.prepare('SELECT cancel_requested FROM runs WHERE id = ?').get(id) as
      | { cancel_requested: number }
      | undefined;
    return row !== undefined && Number(row.cancel_requested) !== 0;
  }

  finish(id: string, status: Exclude<RunDbStatus, 'pending' | 'running'>, patch: UpdateRunPatch = {}): RunRecord | null {
    return this.update(id, { ...patch, status, endedAt: patch.endedAt ?? Date.now() });
  }

  count(status?: RunDbStatus): number {
    const row = status
      ? (this.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE status = ?').get(status) as { n: number } | undefined)
      : (this.db.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number } | undefined);
    return Number(row?.n ?? 0);
  }
}
