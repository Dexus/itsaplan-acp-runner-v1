import type { DatabaseSync } from 'node:sqlite';
import type { LeaseOptions, LeaseRecord } from './types.js';

export const DEFAULT_LEASE_TTL_MS = 60_000;
export const LEASE_RENEW_INTERVAL_MS = 20_000;

interface LeaseRow {
  resource: string;
  owner_pid: number;
  run_id: string;
  acquired_at: number;
  expires_at: number;
}

function toRecord(row: LeaseRow): LeaseRecord {
  return {
    resource: row.resource,
    ownerPid: Number(row.owner_pid),
    runId: row.run_id,
    acquiredAt: Number(row.acquired_at),
    expiresAt: Number(row.expires_at),
  };
}

/**
 * Resource leases. A lease is valid until `expires_at`; the scheduler renews
 * every 20s with a 60s TTL. Acquisition is a single atomic UPSERT, so two
 * connections racing for the same resource have exactly one winner.
 */
export class LeasesRepository {
  constructor(private readonly db: DatabaseSync) {}

  acquire(resource: string, runId: string, options: LeaseOptions = {}): boolean {
    const now = options.now ?? Date.now();
    const ttlMs = options.ttlMs ?? DEFAULT_LEASE_TTL_MS;
    const ownerPid = options.ownerPid ?? process.pid;
    const result = this.db
      .prepare(
        `INSERT INTO leases (resource, owner_pid, run_id, acquired_at, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(resource) DO UPDATE SET
           owner_pid = excluded.owner_pid,
           run_id = excluded.run_id,
           acquired_at = excluded.acquired_at,
           expires_at = excluded.expires_at
         WHERE leases.expires_at <= ? OR
           (leases.run_id = excluded.run_id AND leases.owner_pid = excluded.owner_pid)`,
      )
      .run(resource, ownerPid, runId, now, now + ttlMs, now);
    return Number(result.changes) > 0;
  }

  renew(resource: string, runId: string, options: LeaseOptions = {}): boolean {
    const now = options.now ?? Date.now();
    const ttlMs = options.ttlMs ?? DEFAULT_LEASE_TTL_MS;
    const result = this.db
      .prepare('UPDATE leases SET expires_at = ? WHERE resource = ? AND run_id = ?')
      .run(now + ttlMs, resource, runId);
    return Number(result.changes) > 0;
  }

  release(resource: string, runId?: string): boolean {
    const result = runId
      ? this.db.prepare('DELETE FROM leases WHERE resource = ? AND run_id = ?').run(resource, runId)
      : this.db.prepare('DELETE FROM leases WHERE resource = ?').run(resource);
    return Number(result.changes) > 0;
  }

  get(resource: string): LeaseRecord | null {
    const row = this.db.prepare('SELECT * FROM leases WHERE resource = ?').get(resource) as LeaseRow | undefined;
    return row ? toRecord(row) : null;
  }

  list(): LeaseRecord[] {
    const rows = this.db.prepare('SELECT * FROM leases ORDER BY acquired_at ASC').all() as unknown as LeaseRow[];
    return rows.map(toRecord);
  }

  /** Delete every expired lease; returns the number removed. */
  reap(now: number = Date.now()): number {
    const result = this.db.prepare('DELETE FROM leases WHERE expires_at <= ?').run(now);
    return Number(result.changes);
  }
}
