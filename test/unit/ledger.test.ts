import { promises as fs } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'bun:test';
import { Ledger } from '../../src/ledger/db.js';
import { migrate, schemaVersion, MIGRATIONS } from '../../src/ledger/migrations.js';
import { ChatThreadsRepository } from '../../src/ledger/chat.js';
import { makeTempDir } from '../fixtures/tmp-repo.js';

const cleanups: Array<() => Promise<void>> = [];
const ledgers: Ledger[] = [];

afterEach(async () => {
  for (const ledger of ledgers.splice(0)) {
    try {
      ledger.close();
    } catch {
      // already closed
    }
  }
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function ledgerPath(): Promise<string> {
  const dir = await makeTempDir('itsaplan-ledger-');
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'ledger.db');
}

function open(file: string): Ledger {
  const ledger = new Ledger(file);
  ledgers.push(ledger);
  return ledger;
}

function seedRun(ledger: Ledger, id = 'run_1') {
  return ledger.createRun({
    id,
    issueRef: 'test/APP:1',
    source: 'board',
    trigger: 'unit-test',
    agent: 'claude',
  });
}

describe('ledger migrations', () => {
  it('retains unscoped legacy sessions without assigning them to any instance', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(MIGRATIONS[0]!.sql);
      db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)");
      db.exec("INSERT INTO schema_migrations VALUES (1, 'initial', 0)");
      db.exec("INSERT INTO chat_threads VALUES ('thread-1', 'legacy-session', 'claude', 0)");
      expect(migrate(db)).toBe(2);
      const sessions = new ChatThreadsRepository(db);
      expect(sessions.get('work', 'thread-1')).toBeNull();
      expect(sessions.list()[0]).toMatchObject({ instanceName: '', acpSessionId: 'legacy-session' });
      sessions.set('work', 'thread-1', 'work-session', 'claude');
      sessions.set('personal', 'thread-1', 'personal-session', 'claude');
      expect(sessions.get('work', 'thread-1')?.acpSessionId).toBe('work-session');
      expect(sessions.get('personal', 'thread-1')?.acpSessionId).toBe('personal-session');
      expect(migrate(db)).toBe(2);
    } finally {
      db.close();
    }
  });

  it('is idempotent across reopens and repeated migrate calls', async () => {
    const file = await ledgerPath();
    const first = open(file);
    expect(first.schemaVersion).toBe(2);
    expect(migrate(first.db)).toBe(2);
    first.close();
    ledgers.splice(ledgers.indexOf(first), 1);

    const second = open(file);
    expect(second.schemaVersion).toBe(2);
    expect(migrate(second.db)).toBe(2);
    const versions = second.db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{
      version: number;
    }>;
    expect(versions.map((row) => Number(row.version))).toEqual([1, 2]);
    expect(schemaVersion(second.db)).toBe(2);
  });
});

describe('ledger issues', () => {
  it('upserts API and identifier issues and lists them', async () => {
    const ledger = open(await ledgerPath());
    const apiIssue = ledger.upsertIssue({
      projectRef: 'test/APP',
      issueId: 42,
      identifier: 'APP-42',
      title: 'API issue',
      url: 'https://example.test/APP-42',
    });
    expect(apiIssue.id).toBe('test/APP:42');
    expect(apiIssue.issueId).toBe(42);

    const identIssue = ledger.upsertIssue({
      projectRef: 'test/APP',
      issueId: null,
      identifier: 'APP-99',
      title: 'Manual issue',
    });
    expect(identIssue.id).toBe('test/APP:ident:APP-99');

    const updated = ledger.upsertIssue({
      projectRef: 'test/APP',
      issueId: null,
      identifier: 'APP-99',
      branch: 'itsaplan/APP-99',
      worktreePath: '/tmp/wt/APP-99',
    });
    expect(updated.branch).toBe('itsaplan/APP-99');
    expect(updated.title).toBe('Manual issue');

    const listed = ledger.listIssues({ projectRef: 'test/APP' });
    expect(listed.map((issue) => issue.identifier).sort()).toEqual(['APP-42', 'APP-99']);
    expect(ledger.getIssueByIdentifier('test/APP', 'APP-42')?.id).toBe('test/APP:42');
  });

  it('promotes an identifier-only issue to an API id', async () => {
    const ledger = open(await ledgerPath());
    ledger.upsertIssue({ projectRef: 'test/APP', issueId: null, identifier: 'APP-7', title: 'before' });
    const promoted = ledger.upsertIssue({
      projectRef: 'test/APP',
      issueId: 7,
      identifier: 'APP-7',
      title: 'after',
    });
    expect(promoted.id).toBe('test/APP:7');
    expect(promoted.title).toBe('after');
    expect(ledger.getIssue('test/APP:ident:APP-7')).toBeNull();
  });

  it('keeps an API-id issue id on an identifier-only write', async () => {
    const ledger = open(await ledgerPath());
    ledger.upsertIssue({ projectRef: 'test/APP', issueId: 7, identifier: 'APP-7' });
    const same = ledger.upsertIssue({ projectRef: 'test/APP', issueId: null, identifier: 'APP-7', branch: 'b' });
    expect(same.id).toBe('test/APP:7');
    expect(ledger.getIssue('test/APP:ident:APP-7')).toBeNull();
  });

  it('refuses a rekey onto an issue ref a live lease already holds, keeping the identifier row', async () => {
    const ledger = open(await ledgerPath());
    ledger.upsertIssue({ projectRef: 'test/APP', issueId: null, identifier: 'APP-7' });
    ledger.acquireLease('issue:test/APP:ident:APP-7', 'run_a');
    ledger.acquireLease('issue:test/APP:7', 'run_b');

    expect(() => ledger.upsertIssue({ projectRef: 'test/APP', issueId: 7, identifier: 'APP-7' })).toThrow();
    expect(ledger.getIssue('test/APP:ident:APP-7')).not.toBeNull();
    expect(ledger.leases.get('issue:test/APP:ident:APP-7')).not.toBeNull();
  });

  it('moves a live issue lease with the issue when its identifier row gains an API id', async () => {
    const ledger = open(await ledgerPath());
    ledger.upsertIssue({ projectRef: 'test/APP', issueId: null, identifier: 'APP-7' });
    ledger.acquireLease('issue:test/APP:ident:APP-7', 'run_live');
    ledger.upsertIssue({ projectRef: 'test/APP', issueId: 7, identifier: 'APP-7' });
    expect(ledger.leases.get('issue:test/APP:ident:APP-7')).toBeNull();
    expect(ledger.leases.get('issue:test/APP:7')).not.toBeNull();
  });
});

describe('ledger runs and events', () => {
  it('tracks the run lifecycle and filters lists', async () => {
    const ledger = open(await ledgerPath());
    const created = seedRun(ledger);
    expect(created.status).toBe('pending');
    expect(created.attempt).toBe(1);
    expect(created.cancelRequested).toBe(false);

    const running = ledger.updateRun(created.id, { status: 'running', startedAt: Date.now() })!;
    expect(running.status).toBe('running');
    expect(running.startedAt).not.toBeNull();

    const finished = ledger.updateRun(created.id, {
      status: 'success',
      endedAt: Date.now(),
      resultJson: JSON.stringify({ status: 'success', summary: 'done' }),
      acpSessionId: 'session-1',
    })!;
    expect(finished.status).toBe('success');
    expect(finished.endedAt).not.toBeNull();
    expect(JSON.parse(finished.resultJson!).summary).toBe('done');
    expect(finished.acpSessionId).toBe('session-1');

    ledger.createRun({ issueRef: 'test/APP:2', source: 'queue', trigger: 'q', agent: 'codex' });
    expect(ledger.listRuns({ status: 'success' })).toHaveLength(1);
    expect(ledger.listRuns({ source: 'queue' })).toHaveLength(1);
    expect(ledger.listRuns({ issueRef: 'test/APP:1' })).toHaveLength(1);
    expect(ledger.listRuns({ limit: 1 })).toHaveLength(1);

    // The per-issue helpers dedupe and board attempts rely on: newest row
    // without loading the issue's whole history, and a count with no rows.
    const newest = ledger.createRun({
      issueRef: 'test/APP:1',
      source: 'board',
      trigger: 'board',
      agent: 'claude',
    });
    expect(ledger.latestRunFor('test/APP:1')?.id).toBe(newest.id);
    expect(ledger.latestRunFor('test/APP:none')?.id ?? null).toBeNull();
    expect(ledger.countRunsFor('test/APP:1')).toBe(2);
    expect(ledger.countRunsFor('test/APP:none')).toBe(0);
  });

  it('marks cancellation requests', async () => {
    const ledger = open(await ledgerPath());
    const run = seedRun(ledger, 'run_cancel');
    expect(ledger.markCancelRequested(run.id)).toBe(true);
    expect(ledger.getRun(run.id)?.cancelRequested).toBe(true);
    expect(ledger.runs.isCancelRequested(run.id)).toBe(true);
    expect(ledger.markCancelRequested('missing')).toBe(false);
  });

  it('orders events by sequence and supports afterSeq pagination', async () => {
    const ledger = open(await ledgerPath());
    seedRun(ledger, 'run_events');
    const first = ledger.appendEvent('run_events', 'message', { text: 'one' }, 1000);
    const second = ledger.appendEvent('run_events', 'tool_call', { toolCallId: 't1' }, 1001);
    const third = ledger.appendEvent('run_events', 'status', undefined, 1002);
    expect(first).toBeLessThan(second);
    expect(second).toBeLessThan(third);

    const events = ledger.listEvents('run_events');
    expect(events.map((event) => event.kind)).toEqual(['message', 'tool_call', 'status']);
    expect(events[0]!.payload).toEqual({ text: 'one' });
    expect(events[2]!.payload).toBeUndefined();
    expect(ledger.listEvents('run_events', second).map((event) => event.seq)).toEqual([third]);
    expect(ledger.events.latestSeq('run_events')).toBe(third);
  });
});

describe('ledger leases', () => {
  it('allows reentry only for the same run and process', async () => {
    const ledger = open(await ledgerPath());
    expect(ledger.acquireLease('issue:test/APP:1', 'run_a', { ownerPid: 100 })).toBe(true);
    expect(ledger.acquireLease('issue:test/APP:1', 'run_a', { ownerPid: 100 })).toBe(true);
    expect(ledger.acquireLease('issue:test/APP:1', 'run_a', { ownerPid: 101 })).toBe(false);
    expect(ledger.acquireLease('issue:test/APP:1', 'run_b', { ownerPid: 100 })).toBe(false);
  });

  it('expires and reaps leases, then allows a new owner', async () => {
    const ledger = open(await ledgerPath());
    // A 1ms TTL races with scheduler jitter under parallel test load; use a
    // short-but-safe TTL and poll for the reap instead of a fixed sleep.
    expect(ledger.acquireLease('issue:test/APP:1', 'run_a', { ttlMs: 40 })).toBe(true);
    expect(ledger.acquireLease('issue:test/APP:1', 'run_b', { ttlMs: 60_000 })).toBe(false);
    const deadline = Date.now() + 5_000;
    while (ledger.reapExpiredLeases() !== 1) {
      if (Date.now() > deadline) throw new Error('lease never expired');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(ledger.acquireLease('issue:test/APP:1', 'run_b', { ttlMs: 60_000 })).toBe(true);
    expect(ledger.listLeases()).toHaveLength(1);
  });

  it('renews and releases only the owning run', async () => {
    const ledger = open(await ledgerPath());
    expect(ledger.acquireLease('worktree:/tmp/wt', 'run_a')).toBe(true);
    expect(ledger.renewLease('worktree:/tmp/wt', 'run_b')).toBe(false);
    expect(ledger.renewLease('worktree:/tmp/wt', 'run_a', { ttlMs: 5_000 })).toBe(true);
    expect(ledger.releaseLease('worktree:/tmp/wt', 'run_b')).toBe(false);
    expect(ledger.releaseLease('worktree:/tmp/wt', 'run_a')).toBe(true);
    expect(ledger.listLeases()).toHaveLength(0);
  });

  it('has exactly one winner when two connections race', async () => {
    const file = await ledgerPath();
    const first = open(file);
    const second = open(file);
    expect(first.acquireLease('issue:test/APP:9', 'run_first')).toBe(true);
    expect(second.acquireLease('issue:test/APP:9', 'run_second')).toBe(false);
    expect(first.releaseLease('issue:test/APP:9', 'run_first')).toBe(true);
    expect(second.acquireLease('issue:test/APP:9', 'run_second')).toBe(true);
    expect(second.getRun('run_second')).toBeNull();
  });
});

describe('ledger chat sessions', () => {
  it('stores and retrieves ACP sessions per chat thread', async () => {
    const ledger = open(await ledgerPath());
    ledger.chatThreads.set('work', 'thread-1', 'session-1', 'claude');
    expect(ledger.chatThreads.get('work', 'thread-1')?.agent).toBe('claude');
    ledger.chatThreads.set('work', 'thread-1', 'session-2', 'codex');
    expect(ledger.chatThreads.list()).toHaveLength(1);
  });
});
