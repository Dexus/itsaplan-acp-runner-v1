import type { DatabaseSync } from 'node:sqlite';

export const LEDGER_SCHEMA_VERSION = 2;

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial',
    sql: `
      CREATE TABLE IF NOT EXISTS instances (
        name TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        project TEXT NOT NULL,
        repo TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        project_ref TEXT PRIMARY KEY,
        instance_name TEXT NOT NULL,
        project_key TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (instance_name, project_key)
      );

      CREATE TABLE IF NOT EXISTS issues (
        id TEXT PRIMARY KEY,
        project_ref TEXT NOT NULL,
        issue_id INTEGER,
        identifier TEXT NOT NULL,
        title TEXT,
        url TEXT,
        branch TEXT,
        worktree_path TEXT,
        orca_worktree_id TEXT,
        state_hash TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (project_ref, identifier)
      );
      CREATE INDEX IF NOT EXISTS idx_issues_project_ref ON issues (project_ref);

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        issue_ref TEXT NOT NULL,
        source TEXT NOT NULL,
        trigger TEXT NOT NULL,
        agent TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'running', 'success', 'failed', 'canceled')),
        acp_session_id TEXT,
        workspace_path TEXT,
        branch TEXT,
        started_at INTEGER,
        ended_at INTEGER,
        result_json TEXT,
        cancel_requested INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_runs_issue_ref ON runs (issue_ref);
      CREATE INDEX IF NOT EXISTS idx_runs_status ON runs (status);
      CREATE INDEX IF NOT EXISTS idx_runs_created_at ON runs (created_at DESC);

      CREATE TABLE IF NOT EXISTS leases (
        resource TEXT PRIMARY KEY,
        owner_pid INTEGER NOT NULL,
        run_id TEXT NOT NULL,
        acquired_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_leases_expires_at ON leases (expires_at);

      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT,
        FOREIGN KEY (run_id) REFERENCES runs (id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_events_run_seq ON events (run_id, seq);

      CREATE TABLE IF NOT EXISTS chat_threads (
        thread_id TEXT PRIMARY KEY,
        acp_session_id TEXT,
        agent TEXT,
        updated_at INTEGER NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: 'scope_chat_sessions_by_instance',
    sql: `
      ALTER TABLE chat_threads RENAME TO chat_threads_unscoped;
      CREATE TABLE chat_threads (
        instance_name TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        acp_session_id TEXT,
        agent TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (instance_name, thread_id)
      );
      -- Legacy bindings have no trustworthy instance; retain them without resuming them.
      INSERT INTO chat_threads
        SELECT '', thread_id, acp_session_id, agent, updated_at FROM chat_threads_unscoped;
      DROP TABLE chat_threads_unscoped;
    `,
  },
];

function hasVersionTable(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get() as { name?: string } | undefined;
  return row?.name === 'schema_migrations';
}

function appliedVersions(db: DatabaseSync): Set<number> {
  if (!hasVersionTable(db)) return new Set();
  const rows = db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>;
  return new Set(rows.map((row) => Number(row.version)));
}

/**
 * Apply pending migrations. Idempotent: safe to call on every open and from
 * multiple processes (WAL + busy_timeout). Each migration is transactional.
 */
export function migrate(db: DatabaseSync): number {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);

  const applied = appliedVersions(db);
  let current = 0;
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) {
      current = Math.max(current, migration.version);
      continue;
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(migration.sql);
      db.prepare('INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version,
        migration.name,
        Date.now(),
      );
      db.exec('COMMIT');
      current = Math.max(current, migration.version);
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // The transaction may already have been rolled back by SQLite.
      }
      throw error;
    }
  }
  db.exec(`PRAGMA user_version = ${Math.max(current, LEDGER_SCHEMA_VERSION)}`);
  return Math.max(current, LEDGER_SCHEMA_VERSION);
}

export function schemaVersion(db: DatabaseSync): number {
  if (!hasVersionTable(db)) return 0;
  const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get() as
    | { version?: number }
    | undefined;
  return Number(row?.version ?? 0);
}
