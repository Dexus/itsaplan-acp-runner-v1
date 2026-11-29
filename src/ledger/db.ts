import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ChatThreadsRepository } from './chat.js';
import { EventsRepository } from './events.js';
import { IssuesRepository } from './issues.js';
import { LeasesRepository } from './leases.js';
import { migrate, schemaVersion } from './migrations.js';
import { RunsRepository } from './runs.js';
import type {
  CreateRunInput,
  IssueFilter,
  IssueRecord,
  IssueUpsert,
  LeaseOptions,
  LeaseRecord,
  ProjectRecord,
  RunEventRecord,
  RunFilter,
  RunRecord,
  UpdateRunPatch,
} from './types.js';

export interface LedgerOptions {
  path: string;
  busyTimeoutMs?: number;
  migrate?: boolean;
}

/**
 * SQLite ledger (node:sqlite, WAL). One connection per process is normal;
 * tests open two connections against the same file to verify lease races.
 */
export class Ledger {
  readonly db: DatabaseSync;
  readonly path: string;
  readonly issues: IssuesRepository;
  readonly runs: RunsRepository;
  readonly leases: LeasesRepository;
  readonly events: EventsRepository;
  readonly chatThreads: ChatThreadsRepository;

  constructor(pathOrOptions: string | LedgerOptions) {
    const options: LedgerOptions = typeof pathOrOptions === 'string' ? { path: pathOrOptions } : pathOrOptions;
    this.path = options.path;
    if (options.path !== ':memory:') {
      mkdirSync(path.dirname(path.resolve(options.path)), { recursive: true });
    }
    this.db = new DatabaseSync(options.path);
    this.db.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs ?? 5000}`);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec('PRAGMA synchronous = NORMAL');
    if (options.migrate !== false) migrate(this.db);

    this.issues = new IssuesRepository(this.db);
    this.runs = new RunsRepository(this.db);
    this.leases = new LeasesRepository(this.db);
    this.events = new EventsRepository(this.db);
    this.chatThreads = new ChatThreadsRepository(this.db);
  }

  static open(path: string): Ledger {
    return new Ledger(path);
  }

  get schemaVersion(): number {
    return schemaVersion(this.db);
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
  }

  // --- issues -------------------------------------------------------------

  upsertIssue(input: IssueUpsert): IssueRecord {
    return this.issues.upsert(input);
  }

  getIssue(id: string): IssueRecord | null {
    return this.issues.get(id);
  }

  getIssueByIdentifier(projectRef: string, identifier: string): IssueRecord | null {
    return this.issues.getByIdentifier(projectRef, identifier);
  }

  listIssues(filter: IssueFilter = {}): IssueRecord[] {
    return this.issues.list(filter);
  }

  // --- runs ---------------------------------------------------------------

  createRun(input: CreateRunInput): RunRecord {
    return this.runs.create(input);
  }

  getRun(id: string): RunRecord | null {
    return this.runs.get(id);
  }

  updateRun(id: string, patch: UpdateRunPatch): RunRecord | null {
    return this.runs.update(id, patch);
  }

  listRuns(filter: RunFilter = {}): RunRecord[] {
    return this.runs.list(filter);
  }

  markCancelRequested(id: string): boolean {
    return this.runs.markCancelRequested(id);
  }

  deleteRun(id: string): boolean {
    return this.runs.delete(id);
  }

  // --- leases -------------------------------------------------------------

  acquireLease(resource: string, runId: string, options: LeaseOptions = {}): boolean {
    return this.leases.acquire(resource, runId, options);
  }

  renewLease(resource: string, runId: string, options: LeaseOptions = {}): boolean {
    return this.leases.renew(resource, runId, options);
  }

  releaseLease(resource: string, runId?: string): boolean {
    return this.leases.release(resource, runId);
  }

  reapExpiredLeases(now: number = Date.now()): number {
    return this.leases.reap(now);
  }

  listLeases(): LeaseRecord[] {
    return this.leases.list();
  }

  // --- events -------------------------------------------------------------

  appendEvent(runId: string, kind: string, payload?: unknown, at?: number): number {
    return this.events.append(runId, kind, payload, at);
  }

  listEvents(runId: string, afterSeq = 0, limit?: number): RunEventRecord[] {
    return this.events.list(runId, afterSeq, limit);
  }

  // --- chat sessions ------------------------------------------------------

  getChatSession(threadId: string): string | null {
    return this.chatThreads.get(threadId)?.acpSessionId ?? null;
  }

  setChatSession(threadId: string, acpSessionId: string | null, agent: string | null = null): void {
    this.chatThreads.set(threadId, acpSessionId, agent);
  }

  // --- instance/project registry -----------------------------------------

  upsertInstance(input: { name: string; url: string; project: string; repo: string }): void {
    this.db
      .prepare(
        `INSERT INTO instances (name, url, project, repo, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           url = excluded.url, project = excluded.project, repo = excluded.repo, updated_at = excluded.updated_at`,
      )
      .run(input.name, input.url, input.project, input.repo, Date.now());
  }

  upsertProject(input: { projectRef: string; instanceName: string; projectKey: string }): ProjectRecord {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO projects (project_ref, instance_name, project_key, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(project_ref) DO UPDATE SET
           instance_name = excluded.instance_name,
           project_key = excluded.project_key,
           updated_at = excluded.updated_at`,
      )
      .run(input.projectRef, input.instanceName, input.projectKey, now);
    return { ...input, updatedAt: now };
  }
}

export { migrate, schemaVersion, LEDGER_SCHEMA_VERSION } from './migrations.js';
export * from './types.js';
export { IssuesRepository } from './issues.js';
export { RunsRepository, newRunId, localRunId, serverRunIdFromLocal } from './runs.js';
export { LeasesRepository, DEFAULT_LEASE_TTL_MS, LEASE_RENEW_INTERVAL_MS } from './leases.js';
export { EventsRepository } from './events.js';
export { ChatThreadsRepository } from './chat.js';
